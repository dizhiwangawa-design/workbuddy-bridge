/**
 * 官方积分历史：只接受成功的有限余额快照。
 *
 * 每条快照按账号独立比较，余额下降（或周期已用上升）才记成 consumed；
 * 余额回补/周期刷新记 reset，绝不记成负数消耗。历史按小时和天分桶落盘，
 * 30 秒刷新不会把 400 天的趋势撑成一串原始样本。纯计算模块，不做 I/O。
 */

import { DAY_MS, HOUR_MS, dayKey, hourKey, parseDayKey, rangeWindow, startOfDay, startOfHour } from '../stats.js';
import type { AccountCredits, CreditsSnapshot } from './types.ts';

export const CREDIT_HISTORY_DAYS = 400;
export const CREDIT_HISTORY_HOUR_DAYS = 16;
const EPSILON = 0.005;

export interface CreditAccountState {
  at: number;
  left: number;
  total: number;
  used: number;
}

export interface CreditAccountBucket {
  at: number;
  consumed: number;
  resets: number;
  refreshes: number;
  left: number;
  total: number;
  used: number;
}

export interface CreditUsageBucket {
  at: number;
  consumed: number;
  resets: number;
  refreshes: number;
  completeRefreshes: number;
  failed: number;
  left: number;
  total: number;
  used: number;
  accounts: Record<string, CreditAccountBucket>;
}

export interface CreditUsageHistory {
  version: 1;
  lastAt: number;
  last: Record<string, CreditAccountState>;
  hours: Record<string, CreditUsageBucket>;
  days: Record<string, CreditUsageBucket>;
}

export interface CreditUsagePoint {
  ts: number;
  key: string;
  consumed: number;
  left: number | null;
  total: number | null;
  used: number | null;
  resets: number;
  refreshes: number;
  complete: boolean;
  failed: number;
}

export interface CreditUsageAccountReport {
  consumed: number;
  resets: number;
  refreshes: number;
  left: number | null;
  total: number | null;
  used: number | null;
  at: number | null;
}

export interface CreditUsageReport {
  available: boolean;
  from: number;
  to: number;
  granularity: 'hour' | 'day';
  balance: { left: number; total: number; used: number; at: number } | null;
  totalConsumed: number | null;
  resets: number;
  refreshes: number;
  completeRefreshes: number;
  failed: number;
  complete: boolean;
  latestAt: number;
  accounts: Record<string, CreditUsageAccountReport>;
  series: CreditUsagePoint[];
}

function finite(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, n) : null;
}

function emptyBucket(at = 0): CreditUsageBucket {
  return {
    at, consumed: 0, resets: 0, refreshes: 0, completeRefreshes: 0, failed: 0,
    left: 0, total: 0, used: 0, accounts: {},
  };
}

export function emptyCreditHistory(): CreditUsageHistory {
  return { version: 1, lastAt: 0, last: {}, hours: {}, days: {} };
}

function normalizeBucket(raw: any, at: number): CreditUsageBucket {
  const accounts: Record<string, CreditAccountBucket> = {};
  for (const [name, row] of Object.entries(raw?.accounts || {})) {
    const value: any = row;
    accounts[name] = {
      at: Number(value?.at) || at,
      consumed: Math.max(0, Number(value?.consumed) || 0),
      resets: Math.max(0, Math.floor(Number(value?.resets) || 0)),
      refreshes: Math.max(0, Math.floor(Number(value?.refreshes) || 0)),
      left: Math.max(0, Number(value?.left) || 0),
      total: Math.max(0, Number(value?.total) || 0),
      used: Math.max(0, Number(value?.used) || 0),
    };
  }
  return {
    at: Number(raw?.at) || at,
    consumed: Math.max(0, Number(raw?.consumed) || 0),
    resets: Math.max(0, Math.floor(Number(raw?.resets) || 0)),
    refreshes: Math.max(0, Math.floor(Number(raw?.refreshes) || 0)),
    completeRefreshes: Math.max(0, Math.floor(Number(raw?.completeRefreshes) || 0)),
    failed: Math.max(0, Math.floor(Number(raw?.failed) || 0)),
    left: Math.max(0, Number(raw?.left) || 0),
    total: Math.max(0, Number(raw?.total) || 0),
    used: Math.max(0, Number(raw?.used) || 0),
    accounts,
  };
}

/** 读取旧 pool.json 时只收敛形状与时间窗口；未知/损坏点会被丢弃。 */
export function normalizeCreditHistory(raw: unknown, now = Date.now()): CreditUsageHistory {
  // 旧版本 series.creditHistory 曾是空数组；这里统一迁移成带桶对象，不能丢掉
  // 已经是新形状的数据。两个入口共用，避免 service 与统计聚合口径分叉。
  if (Array.isArray(raw)) return emptyCreditHistory();
  const out = emptyCreditHistory();
  if (!raw || typeof raw !== 'object') return out;
  const source: any = raw;
  out.lastAt = Math.max(0, Number(source.lastAt) || 0);
  const hourCut = hourKey(now - CREDIT_HISTORY_HOUR_DAYS * DAY_MS);
  const dayCut = dayKey(now - CREDIT_HISTORY_DAYS * DAY_MS);

  for (const [name, value] of Object.entries(source.last || {})) {
    const row: any = value;
    const at = Number(row?.at);
    if (!name || !Number.isFinite(at) || at <= 0) continue;
    out.last[name] = {
      at,
      left: Math.max(0, Number(row?.left) || 0),
      total: Math.max(0, Number(row?.total) || 0),
      used: Math.max(0, Number(row?.used) || 0),
    };
  }
  for (const [key, value] of Object.entries(source.hours || {})) {
    if (key < hourCut) continue;
    const ts = parseDayKey(key.slice(0, 10)) + (Number(key.slice(11, 13)) || 0) * HOUR_MS;
    if (!Number.isFinite(ts)) continue;
    out.hours[key] = normalizeBucket(value, ts);
  }
  for (const [key, value] of Object.entries(source.days || {})) {
    if (key < dayCut) continue;
    const ts = parseDayKey(key);
    if (!Number.isFinite(ts)) continue;
    out.days[key] = normalizeBucket(value, ts);
  }
  return out;
}

function validAccount(row: AccountCredits): boolean {
  return Boolean(row && row.ok && !row.unlimited && finite(row.usageLeft) !== null);
}

function cloneBucket(bucket: CreditUsageBucket): CreditUsageBucket {
  const accounts: Record<string, CreditAccountBucket> = {};
  for (const [name, row] of Object.entries(bucket.accounts)) accounts[name] = { ...row };
  return { ...bucket, accounts };
}

/**
 * 把一次刷新并入历史。同 timestamp 的重放直接忽略；失败账号不更新 last，
 * 因而下一次成功快照仍能正确承接它在上一次成功快照之后产生的消耗。
 */
export function recordCreditSnapshot(
  previous: CreditUsageHistory | null | undefined,
  snapshot: CreditsSnapshot,
  { scopeComplete = true }: { scopeComplete?: boolean } = {},
): CreditUsageHistory {
  const at = Number(snapshot?.updatedAt);
  if (!snapshot || snapshot.ok === false || !Array.isArray(snapshot.accounts)
      || !Number.isFinite(at) || at <= 0) return normalizeCreditHistory(previous);
  const normalized = normalizeCreditHistory(previous, at);
  // 时间戳是历史点的幂等键；同一毫秒的重放/重试不再重复记账。
  if (at <= normalized.lastAt) return normalized;
  const base = normalized;

  const next: CreditUsageHistory = {
    version: 1,
    lastAt: at,
    last: { ...base.last },
    hours: { ...base.hours },
    days: { ...base.days },
  };
  const hKey = hourKey(at);
  const dKey = dayKey(at);
  const hour = cloneBucket(next.hours[hKey] || emptyBucket(startOfHour(at)));
  const day = cloneBucket(next.days[dKey] || emptyBucket(startOfDay(at)));
  hour.at = at;
  day.at = at;

  let failed = 0;
  for (const row of snapshot.accounts) {
    if (!row || row.ok === false) {
      failed += 1;
      continue;
    }
    if (!validAccount(row)) continue;
    const name = String(row.account || '');
    if (!name) continue;
    const left = finite(row.usageLeft) as number;
    const total = finite(row.usageTotal) ?? 0;
    const used = finite(row.usageUsed) ?? Math.max(0, total - left);
    const prev = next.last[name];
    // 已用量是官方口径，不受续期抬高可用余额的影响；它增加多少就是本段消费。
    // 只有已用量回零/减少，或额度池整体刷新且已用量没增长时，才记 reset。
    const added = prev ? Math.max(0, used - prev.used) : 0;
    const balanceDrop = prev ? Math.max(0, prev.left - left) : 0;
    const usedReset = Boolean(prev && used + EPSILON < prev.used);
    const grew = Boolean(prev && left > prev.left + EPSILON);
    const totalAdded = Boolean(prev && total > prev.total + EPSILON);
    // 续期/回补通常会把可用余额抬高；但如果同时消费了积分，已用量仍增长，
    // 这一定是真实消耗，不能因为余额上升就误记成 reset。只有已用量下降，
    // 或额度池扩张且没有可归属给本区间的消费时，才归为周期重置。
    const reset = usedReset || (Boolean(prev) && (grew || totalAdded) && added <= EPSILON && balanceDrop <= EPSILON);
    // 优先信任已用量差值；若一个租户只报了剩余额度而 usageUsed 停更，
    // 用余额差补上，但仍以“本段新增额”为上限，避免周期续期把真实消耗吞掉。
    const consumed = !prev || reset ? 0 : (added > EPSILON ? added : balanceDrop);

    const state = { at, left, total, used };
    next.last[name] = state;
    for (const bucket of [hour, day]) {
      const rowBucket = bucket.accounts[name] || {
        at, consumed: 0, resets: 0, refreshes: 0, left, total, used,
      };
      rowBucket.at = at;
      rowBucket.consumed += consumed;
      rowBucket.resets += reset ? 1 : 0;
      rowBucket.refreshes += 1;
      rowBucket.left = left;
      rowBucket.total = total;
      rowBucket.used = used;
      bucket.accounts[name] = rowBucket;
    }
  }
  // 桶级总量始终由账号分账重算：同一小时内多次刷新只累加差值，
  // 不会因为前一次桶级 consumed 已存在而再次叠加。
  for (const bucket of [hour, day]) {
    bucket.consumed = Object.values(bucket.accounts).reduce((sum, row) => sum + row.consumed, 0);
    bucket.resets = Object.values(bucket.accounts).reduce((sum, row) => sum + row.resets, 0);
    bucket.left = Object.values(bucket.accounts).reduce((sum, row) => sum + row.left, 0);
    bucket.total = Object.values(bucket.accounts).reduce((sum, row) => sum + row.total, 0);
    bucket.used = Object.values(bucket.accounts).reduce((sum, row) => sum + row.used, 0);
  }
  // 只记录整池刷新覆盖率，局部查询仍保留分账号消耗，但不能冒充全池覆盖。
  if (scopeComplete) {
    hour.failed += failed;
    day.failed += failed;
    hour.refreshes += 1;
    day.refreshes += 1;
    if (failed === 0 && snapshot.complete === true) {
      hour.completeRefreshes += 1;
      day.completeRefreshes += 1;
    }
  }
  next.hours[hKey] = hour;
  next.days[dKey] = day;

  // 清理与 stats 同口径，避免 pool.json 被长期增长撑大。
  // normalizeCreditHistory 的 now=at 会把窗口外旧桶丢掉；显式保留本次刚写入的桶，
  // 其余窗口按 400 天/16 天收敛，不能用系统当前时间去裁测试里的历史日期。
  const hourCut = hourKey(at - CREDIT_HISTORY_HOUR_DAYS * DAY_MS);
  for (const key of Object.keys(next.hours)) if (key < hourCut) delete next.hours[key];
  const dayCut = dayKey(at - CREDIT_HISTORY_DAYS * DAY_MS);
  for (const key of Object.keys(next.days)) if (key < dayCut) delete next.days[key];
  return next;
}

function bucketAt(history: CreditUsageHistory, key: string, granularity: 'hour' | 'day'): CreditUsageBucket | null {
  return (granularity === 'hour' ? history.hours[key] : history.days[key]) || null;
}

/** 按管理页当前区间聚合积分消耗；空窗口返回 null 总量，明确区别于真实 0。 */
export function buildCreditUsageReport(
  rawHistory: unknown,
  range = 'today',
  now = Date.now(),
): CreditUsageReport {
  const history = normalizeCreditHistory(rawHistory, now);
  const win = rangeWindow(range, now);
  let from = win.from;
  if (range === 'all') {
    const keys = Object.keys(history.days).sort();
    from = keys.length ? parseDayKey(keys[0]) : startOfDay(now);
  }
  const span = Math.max(win.to - from, HOUR_MS);
  const granularity = span <= 3 * DAY_MS + HOUR_MS ? 'hour' : 'day';
  const start = granularity === 'hour' ? startOfHour(from) : startOfDay(from);
  const end = granularity === 'hour' ? startOfHour(win.to) : startOfDay(win.to);
  const unit = granularity === 'hour' ? HOUR_MS : DAY_MS;
  const series: CreditUsagePoint[] = [];
  let totalConsumed = 0;
  let resets = 0;
  let refreshes = 0;
  let completeRefreshes = 0;
  let failed = 0;
  let available = false;
  let balance: CreditUsageReport['balance'] = null;
  const accounts: Record<string, CreditUsageAccountReport> = {};

  for (let ts = start, guard = 0; ts <= end && guard < 500; ts += unit, guard += 1) {
    const key = granularity === 'hour' ? hourKey(ts) : dayKey(ts);
    const bucket = bucketAt(history, key, granularity);
    if (bucket) {
      available = true;
      balance = { left: bucket.left, total: bucket.total, used: bucket.used, at: bucket.at };
      totalConsumed += bucket.consumed;
      resets += bucket.resets;
      refreshes += bucket.refreshes;
      completeRefreshes += bucket.completeRefreshes;
      failed += bucket.failed;
      for (const [name, row] of Object.entries(bucket.accounts)) {
        const current = accounts[name] || {
          consumed: 0, resets: 0, refreshes: 0,
          left: null, total: null, used: null, at: null,
        };
        current.consumed += row.consumed;
        current.resets += row.resets;
        current.refreshes += row.refreshes;
        current.left = row.left;
        current.total = row.total;
        current.used = row.used;
        current.at = row.at;
        accounts[name] = current;
      }
    }
    series.push({
      ts,
      key,
      consumed: bucket?.consumed || 0,
      left: bucket ? bucket.left : null,
      total: bucket ? bucket.total : null,
      used: bucket ? bucket.used : null,
      resets: bucket?.resets || 0,
      refreshes: bucket?.refreshes || 0,
      complete: Boolean(bucket && bucket.refreshes > 0 && bucket.completeRefreshes === bucket.refreshes && bucket.failed === 0),
      failed: bucket?.failed || 0,
    });
  }

  return {
    available,
    from,
    to: win.to,
    granularity,
    balance,
    totalConsumed: available ? totalConsumed : null,
    resets,
    refreshes,
    completeRefreshes,
    failed,
    complete: available && refreshes > 0 && completeRefreshes === refreshes && failed === 0,
    latestAt: history.lastAt,
    accounts,
    series,
  };
}
