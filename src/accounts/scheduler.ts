/**
 * 调度：从号池里选一个账号。
 *
 * 参考了 teamclaude-rs（最少使用轮转）、GPT-Load（权重 + 冷却 + 故障切换）、
 * 以及号池实践中「按 token 而不是请求数均衡」的经验，取其中最小可用的部分：
 *   1. 硬过滤：停用 / 未登录 / 冷却中 / 并发打满 / 当日额度用尽 → 不参与调度
 *   2. 排序：突发避让（先给空闲账号）→ 权重归一后的当日 token → 最久未使用
 *
 * 选号不占位；占位与结算属于租约（lease.ts）。两者分开是为了让「看一眼池子」
 * 这种只读路径（面板）不会悄悄改变并发。
 */

import { listAccounts } from '../accounts.js';
import { debug } from '../log.js';
import { quickAuthCheck } from '../runner.js';
import { availability, emptyEntry, forgetInflight } from './account-state.ts';
import { loadPool, markPoolDirty, savePool } from './pool-store.ts';
import { tokensToday } from './usage.ts';

/** 保证池里能覆盖 accounts.json 中已有的账号（扫码后自动入池）。 */
export function syncPool(): any {
  const pool = loadPool();
  const names = listAccounts().map((a: any) => a.name);
  let changed = false;
  for (const n of names) {
    if (!pool.accounts[n]) {
      pool.accounts[n] = emptyEntry(n);
      changed = true;
    }
  }
  // accounts.json 里已删除的，池里也清掉
  for (const n of Object.keys(pool.accounts)) {
    if (!names.includes(n)) {
      delete pool.accounts[n];
      forgetInflight(n);
      changed = true;
    }
  }
  if (changed) savePool(pool);
  return pool;
}

/** 候选排序。返回选中的账号名，或一份「为什么没人可用」。 */
export function pickAccount(
  {
    exclude = [],
    strategy,
    now = Date.now(),
    model,
  }: { exclude?: string[]; strategy?: string; now?: number; model?: string } = {},
): { name: string | null; reason?: string; retryAt?: number; retryableNow?: boolean; strategy?: string } {
  const pool = syncPool();
  const strat = strategy || pool.strategy;
  const rows: any[] = [];

  for (const [name, e] of Object.entries(pool.accounts)) {
    if (exclude.includes(name)) continue;
    const auth = quickAuthCheck(name);
    const avail = availability(e, { auth, now, model });
    if (!avail.ok) {
      rows.push({ name, avail, e });
      continue;
    }
    const weight = Math.max(1, Number((e as any).weight) || 1);
    const tokens = tokensToday(e);
    rows.push({
      name,
      avail,
      e,
      score: {
        inflight: (e as any).inflight || 0,
        load: tokens / weight,
        lastUsedAt: (e as any).lastUsedAt || 0,
      },
    });
  }

  const usable = rows.filter((r) => r.avail.ok);

  if (!usable.length) {
    const blocked = rows.filter((r) => r.name !== undefined && !r.avail.ok);
    const cooling = blocked.filter((r) => r.avail.kind === 'cooling').map((r) => r.avail.until);
    return {
      name: null,
      reason: blocked.map((r) => `${r.name}: ${r.avail.reason}`).join('；') || '池中没有账号',
      retryAt: cooling.length ? Math.min(...cooling) : 0,
      // 「并发满」会自己结束，等一会儿可能就有号；冷却和未登录不会因为等待而变好。
      // 用 some 而不是 every：池里同时混着冷却账号时，忙完的那个仍然值得等。
      retryableNow: blocked.some((r) => r.avail.kind === 'busy'),
    };
  }

  if (strat === 'round-robin') {
    // 按权重展开成一条环形队列，游标持久化，跨进程也能保持大致均匀
    const ring: string[] = [];
    for (const r of usable.slice().sort((a, b) => a.name.localeCompare(b.name))) {
      for (let i = 0; i < Math.min(20, Math.max(1, r.e.weight || 1)); i++) ring.push(r.name);
    }
    const cursor = pool.rrCursor % ring.length;
    for (let i = 0; i < ring.length; i++) {
      const name = ring[(cursor + i) % ring.length];
      const hit = usable.find((r) => r.name === name);
      if (!hit) continue;
      // 游标是调度态：只更新缓存里的那一份，落盘跟着统计一起合并写。
      // 跨进程的轮询精度会略降（最多差一个窗口），换来的是每次选号不写 100 KB。
      pool.rrCursor = (cursor + i + 1) % ring.length;
      markPoolDirty();
      return { name, strategy: strat };
    }
  }

  // balanced：先避开正在跑的号（突发流量不叠到同一个号上），再比权重归一后的 token，最后 LRU
  usable.sort(
    (a, b) =>
      a.score.inflight - b.score.inflight ||
      a.score.load - b.score.load ||
      a.score.lastUsedAt - b.score.lastUsedAt,
  );
  debug(`pick: ${usable.map((r) => `${r.name}(${Math.round(r.score.load)})`).join(' < ')}`);
  return { name: usable[0].name, strategy: strat };
}
