/**
 * 号池对外兼容入口。
 *
 * 职责已经按 `pool-store / scheduler / lease / cooldown / usage / account-state`
 * 拆开；这里只保留：
 *   - 配置类写：updateAccount / setStrategy / noteAuth / resetCooldown
 *   - 只读视图：poolView
 *   - 兼容再导出：老的 `src/pool.js` 调用方（含测试）不需要改 import
 *
 * 新代码优先使用租约（lease.ts），而不是 beginTask/endTask 两个自由函数。
 */

import { getAccount, resolveAccountName } from '../accounts.js';
import { quickAuthCheck } from '../runner.js';
import { dayKey } from '../stats.js';
import {
  MAX_CONCURRENCY,
  STRATEGIES,
  availability,
  clampConcurrency,
  entryFor,
  rollDay,
} from './account-state.ts';
import { normalizeCooldowns } from './cooldown.ts';
import { loadPool, savePool } from './pool-store.ts';
import { syncPool } from './scheduler.ts';
import { externalQuota, historySeries, quotaOf, tokensToday } from './usage.ts';

export { dayKey };
export { MAX_CONCURRENCY, STRATEGIES, availability, clampConcurrency, entryFor, rollDay };
export { isQuotaError } from './cooldown.ts';
export {
  flushPool,
  loadPool,
  markPoolDirty,
  savePool,
} from './pool-store.ts';
export { acquire, beginLease, beginTask, createLeaseAcquirer, endTask, waitForBusyAccount, withAccountLease } from './lease.ts';
export type {
  AccountAcquireOptions,
  AccountAcquireResult,
  AccountAcquirer,
  AccountLease,
  AccountReacquireOptions,
  AccountReacquireResult,
  TaskResult,
} from './lease.ts';
export { pickAccount, syncPool } from './scheduler.ts';
export { externalQuota, quotaOf, tokensToday, historySeries } from './usage.ts';

export function updateAccount(name: string, patch: any = {}): any {
  const pool = loadPool();
  const e = entryFor(pool, resolveAccountName(name));
  for (const k of ['enabled', 'weight', 'budgetTokens']) {
    if (patch[k] !== undefined) e[k] = patch[k];
  }
  // 并发槽位是唯一会被 clamp 的字段：手滑写 999 不该把号池打穿
  if (patch.maxConcurrency !== undefined) e.maxConcurrency = clampConcurrency(patch.maxConcurrency);
  savePool(pool);
  return e;
}

export function setStrategy(strategy: string): string {
  if (!STRATEGIES[strategy]) throw new Error(`未知策略：${strategy}`);
  const pool = loadPool();
  pool.strategy = strategy;
  savePool(pool);
  return pool.strategy;
}

/** 登录状态变化：成功就把未登录/冷却清掉，失败只标未登录。 */
export function noteAuth(name: string, loggedIn: boolean): void {
  const pool = loadPool();
  const e = entryFor(pool, name);
  if (loggedIn) {
    if (e.status === 'unauthorized') e.status = 'ready';
    e.failures = 0;
    e.cooldownUntil = 0;
    e.cooldowns = Object.create(null);
  } else {
    e.status = 'unauthorized';
  }
  savePool(pool);
}

/** 手动把某个号拉回可用（面板上的「重置冷却」）。 */
export function resetCooldown(name: string): any {
  const pool = loadPool();
  const e = entryFor(pool, name);
  e.cooldownUntil = 0;
  e.cooldowns = Object.create(null);
  e.failures = 0;
  e.lastError = '';
  if (e.status !== 'disabled' && e.status !== 'unauthorized') e.status = 'ready';
  savePool(pool);
  return e;
}

/** 运行时状态：把落盘数据 + 实时登录检查 + 额度拼成一份可直接渲染的视图。 */
export function poolView(): any {
  const pool = syncPool();
  const now = Date.now();
  const defaultName = resolveAccountName();
  const rows = Object.keys(pool.accounts).map((name) => {
    const e = pool.accounts[name];
    const auth = quickAuthCheck(name);
    const avail = availability(e, { auth, now });
    const cooldowns = normalizeCooldowns(e.cooldowns, now);
    const cooldownModels = Object.keys(cooldowns);
    // 有官方额度接口就用真数据，否则退回本地计量（口径见 README）
    const quota = externalQuota(name) || quotaOf(e);
    const status = !e.enabled
      ? 'disabled'
      : e.status === 'unauthorized' || !auth.loggedIn
        ? 'unauthorized'
        : cooldownModels.length
          ? 'cooling'
          : 'ready';

    return {
      name,
      isDefault: name === defaultName,
      status,
      statusText: {
        ready: '可用',
        cooling: '冷却中',
        unauthorized: '未登录',
        disabled: '已停用',
        busy: '忙碌',
        exhausted: '额度用尽',
      }[status === 'ready' ? (avail.kind === 'busy' ? 'busy' : avail.kind === 'exhausted' ? 'exhausted' : 'ready') : status],
      available: avail.ok,
      reason: avail.reason,
      enabled: e.enabled,
      weight: e.weight,
      maxConcurrency: e.maxConcurrency,
      inflight: e.inflight || 0,
      budgetTokens: e.budgetTokens || 0,
      maxConcurrencyMax: MAX_CONCURRENCY,
      cooldownUntil: e.cooldownUntil || 0,
      cooldownLeftMs: Math.max(0, (e.cooldownUntil || 0) - now),
      cooldownModels,
      lastUsedAt: e.lastUsedAt || 0,
      lastError: e.lastError || '',
      lastLatencyMs: e.lastLatencyMs || 0,
      model: e.model || '',
      auth: auth.reason,
      quota,
      today: {
        req: e.today.req,
        ok: e.today.ok,
        fail: e.today.fail,
        // 始终用本地计量：外部额度探针的 used 单位未必是 token
        tokens: tokensToday(e),
        cacheRead: e.today.cacheRead || 0,
        cacheWrite: e.today.cacheWrite || 0,
        cacheHitRate: e.today.tokensIn ? (e.today.cacheRead || 0) / e.today.tokensIn : null,
        throughput: e.today.ms ? (e.today.tokensOut || 0) / (e.today.ms / 1000) : 0,
        avgMs: e.today.req ? Math.round(e.today.ms / e.today.req) : 0,
        successRate: e.today.req ? e.today.ok / e.today.req : null,
        // 放开并发必须能看见这两项，否则回滚没有依据
        peakInflight: e.today.peakInflight || 0,
        rateLimited: e.today.rateLimited || 0,
      },
      total: {
        req: e.total.req,
        ok: e.total.ok,
        fail: e.total.fail,
        tokens: (e.total.tokensIn || 0) + (e.total.tokensOut || 0),
        cacheRead: e.total.cacheRead || 0,
        throughput: e.total.ms ? (e.total.tokensOut || 0) / (e.total.ms / 1000) : 0,
        avgMs: e.total.req ? Math.round(e.total.ms / e.total.req) : 0,
        successRate: e.total.req ? e.total.ok / e.total.req : null,
      },
      history: historySeries(e),
      profileDir: getAccount(name)?.profileDir || '',
    };
  });

  rows.sort((a, b) => Number(b.available) - Number(a.available) || a.name.localeCompare(b.name));

  const okCount = rows.filter((r) => r.available).length;
  const totalReq = rows.reduce((s, r) => s + r.today.req, 0);
  const totalOk = rows.reduce((s, r) => s + r.today.ok, 0);
  const totalTokens = rows.reduce((s, r) => s + r.today.tokens, 0);

  return {
    strategy: pool.strategy,
    strategyText: STRATEGIES[pool.strategy],
    maxAttempts: pool.maxAttempts,
    defaultMaxConcurrency: pool.defaultMaxConcurrency || 1,
    maxConcurrencyMax: MAX_CONCURRENCY,
    accounts: rows,
    summary: {
      total: rows.length,
      available: okCount,
      cooling: rows.filter((r) => r.status === 'cooling').length,
      unauthorized: rows.filter((r) => r.status === 'unauthorized').length,
      disabled: rows.filter((r) => r.status === 'disabled').length,
      todayReq: totalReq,
      todayTokens: totalTokens,
      successRate: totalReq ? totalOk / totalReq : null,
      inflight: rows.reduce((s, r) => s + r.inflight, 0),
    },
    updatedAt: now,
  };
}
