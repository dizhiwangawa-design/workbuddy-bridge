/**
 * 账号运行状态。
 *
 * 一份 `AccountEntry` 既是统计容器又是调度状态：当日/累计计数、冷却、并发占位、
 * 最近使用。这里只做**纯状态整形**——不读磁盘、不写磁盘、不选号。
 *
 * 进程内状态（inflightByAccount）刻意放在这里而不是落盘：并发占位只在当前进程
 * 有意义，重启后必须归零。
 */

import { dayKey, emptySeries, normalizeSeries } from '../stats.js';
import { activeCooldownFor, normalizeCooldowns, syncCooldownState } from './cooldown.ts';
import { tokensToday } from './usage.ts';

const HISTORY_DAYS = 7;

/** 单号并发槽位上限：实测到 8 未触发限流，但不建议把 8 当默认值。 */
export const MAX_CONCURRENCY = 10;

export const STRATEGIES: Record<string, string> = {
  balanced: '均衡（按 token 用量 + 权重 + 空闲优先）',
  'round-robin': '加权轮询（按权重轮流）',
};

// inflight 属于进程运行态，不能跟号池统计一起从磁盘重载。
const inflightByAccount = new Map<string, number>();

export function inflightOf(name: string): number {
  return inflightByAccount.get(name) || 0;
}

export function incrementInflight(name: string): number {
  const next = (inflightByAccount.get(name) || 0) + 1;
  inflightByAccount.set(name, next);
  return next;
}

export function decrementInflight(name: string): number {
  const next = Math.max(0, (inflightByAccount.get(name) || 0) - 1);
  if (next) inflightByAccount.set(name, next);
  else inflightByAccount.delete(name);
  return next;
}

export function forgetInflight(name: string): void {
  inflightByAccount.delete(name);
}

export function emptyToday(): any {
  return {
    req: 0,
    ok: 0,
    fail: 0,
    tokensIn: 0,
    tokensOut: 0,
    cacheRead: 0,
    cacheWrite: 0,
    ms: 0,
    // 观测：没有这两项就不要放开并发（峰值帮忙判断槽位够不够，429 次数帮忙回滚）
    peakInflight: 0,
    rateLimited: 0,
  };
}

export function emptyTotal(): any {
  return { ...emptyToday() };
}

export function emptyEntry(name: string): any {
  return {
    name,
    enabled: true,
    weight: 1,
    maxConcurrency: 1,
    budgetTokens: 0,
    day: dayKey(),
    today: emptyToday(),
    days: {},
    total: emptyTotal(),
    status: 'ready',
    cooldownUntil: 0,
    cooldowns: Object.create(null),
    failures: 0,
    lastUsedAt: 0,
    lastError: '',
    lastLatencyMs: 0,
    model: '',
    inflight: 0,
  };
}

export function emptyPool(): any {
  return {
    version: 2,
    strategy: 'balanced',
    maxAttempts: 3,
    // 新账号的并发槽位默认值。默认保守，按号放开（单号实测安全到 3，不建议把 8 当默认）
    defaultMaxConcurrency: 1,
    rrCursor: 0,
    accounts: {},
    series: emptySeries(),
  };
}

/** 把磁盘/缓存里的一条账号记录补成完整形状（含跨天归档与冷却对齐）。 */
export function normalizeEntry(name: string, e: any): any {
  const base = emptyEntry(name);
  const now = Date.now();
  const cooldowns = normalizeCooldowns(e?.cooldowns, now);
  // v2 只保存账号级冷却。升级后按“所有模型”处理，避免旧状态提前失效。
  if (!Object.hasOwn(e || {}, 'cooldowns') && Number(e?.cooldownUntil) > now) {
    cooldowns['*'] = {
      until: Number(e.cooldownUntil),
      failures: Math.max(1, Number(e.failures) || 1),
    };
  }
  const entry = {
    ...base,
    ...e,
    cooldowns,
    // 老版本的 today/total 没有缓存字段，逐项补齐
    today: { ...emptyToday(), ...(e?.today || {}) },
    total: { ...emptyTotal(), ...(e?.total || {}) },
    inflight: inflightOf(name),
    name,
  };
  syncCooldownState(entry, now);
  rollDay(entry);
  return entry;
}

/** 就地刷新每个账号条目：规范化、同步 inflight、跨天归档。 */
export function refreshEntries(pool: any): any {
  pool.series = normalizeSeries(pool.series);
  for (const [name, e] of Object.entries(pool.accounts)) {
    pool.accounts[name] = normalizeEntry(name, e);
  }
  return pool;
}

/** 跨天时把 today 归档进 days，保证面板上的「今日」是真的今日。 */
export function rollDay(entry: any, now = Date.now()): any {
  const today = dayKey(now);
  if (!entry.day) entry.day = today;
  if (entry.day === today) return entry;

  if (entry.today && entry.today.req > 0) {
    entry.days = entry.days || {};
    entry.days[entry.day] = { ...entry.today };
  }
  entry.day = today;
  entry.today = emptyToday();

  const keys = Object.keys(entry.days || {}).sort();
  while (keys.length > HISTORY_DAYS) {
    delete entry.days[keys.shift() as string];
  }
  return entry;
}

/** 账号在 accounts.json 里存在、且池里有记录；没有就补一条。 */
export function entryFor(pool: any, name: string): any {
  const key = name;
  if (!pool.accounts[key]) {
    pool.accounts[key] = emptyEntry(key);
    pool.accounts[key].maxConcurrency = clampConcurrency(pool.defaultMaxConcurrency);
  }
  rollDay(pool.accounts[key]);
  return pool.accounts[key];
}

/** 并发槽位只允许 1..MAX_CONCURRENCY 的整数，越小越保守。 */
export function clampConcurrency(value: any): number {
  const n = Math.round(Number(value) || 0);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(n, MAX_CONCURRENCY);
}

/** 账号能否接活；不能时给出可读原因，面板直接用这句话。 */
export function availability(
  entry: any,
  { auth, now = Date.now(), model }: { auth?: any; now?: number; model?: string | null } = {},
): any {
  if (!entry.enabled) return { ok: false, reason: '已停用', kind: 'disabled' };
  // 凭证文件还在、但 CLI 已经报过未登录（例如 token 过期）——以运行态为准
  if (entry.status === 'unauthorized') {
    return { ok: false, reason: '登录已失效', kind: 'unauthorized' };
  }
  if (auth && !auth.loggedIn) return { ok: false, reason: auth.reason || '未登录', kind: 'unauthorized' };
  const cooldown = activeCooldownFor(entry, { model, now });
  if (cooldown) {
    return { ok: false, reason: '冷却中', kind: 'cooling', until: cooldown.until, model: cooldown.model };
  }
  if ((entry.inflight || 0) >= (entry.maxConcurrency || 1)) {
    return { ok: false, reason: '并发已满', kind: 'busy' };
  }
  if (entry.budgetTokens > 0 && tokensToday(entry) >= entry.budgetTokens) {
    return { ok: false, reason: '额度用尽', kind: 'exhausted' };
  }
  return { ok: true, reason: '可用', kind: 'ready' };
}
