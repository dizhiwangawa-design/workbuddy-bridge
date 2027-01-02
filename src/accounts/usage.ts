/**
 * 用量与预算。
 *
 * 口径（见 README）：剩余额度 = 每日预算（可配）− 本地计量 token；
 * 没配预算时只显示用量，不把「未知」写成 0。
 *
 * 记账只发生在一次租约结算时（见 lease.ts），这里只做纯计算与落样本。
 */

import { execFileSync } from 'node:child_process';
import { getAccount } from '../accounts.js';
import { warn } from '../log.js';
import { dayKey, recordSample } from '../stats.js';
import { applyCooldown, isQuotaError, syncCooldownState } from './cooldown.ts';

const DAY_MS = 86400000;

export function tokensToday(entry: any): number {
  return (entry.today?.tokensIn || 0) + (entry.today?.tokensOut || 0);
}

/** 剩余额度：只有设了每日预算才算得出来，否则返回 null（不明说成 0）。 */
export function quotaOf(entry: any): any {
  const used = tokensToday(entry);
  const limit = Number(entry.budgetTokens || 0);
  if (!limit) {
    return { source: 'local', limit: 0, used, remaining: null, percent: null };
  }
  const remaining = Math.max(0, limit - used);
  return {
    source: 'local',
    limit,
    used,
    remaining,
    percent: Math.min(100, Math.round((used / limit) * 100)),
  };
}

/** 面板的 7 日走势：今日取实时计数，往日取归档。 */
export function historySeries(entry: any, days = 7, now = Date.now()): any[] {
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const key = dayKey(now - i * DAY_MS);
    if (key === entry.day) {
      out.push({ day: key, tokens: tokensToday(entry), req: entry.today.req });
    } else {
      const d = entry.days?.[key];
      out.push({
        day: key,
        tokens: d ? (d.tokensIn || 0) + (d.tokensOut || 0) : 0,
        req: d?.req || 0,
      });
    }
  }
  return out;
}

/**
 * 把一次请求的结果折进账号条目：计数、成功/失败、限流冷却。
 *
 * @returns 是否需要同步落盘（只有会让这个号立刻停派的变化才 urgent）
 */
export function applyRequestUsage(e: any, result: any, at: number): boolean {
  const usage = result?.meta?.usage || {};
  // CLI 的 input_tokens 已包含 cache_read_input_tokens（0.2.x 实测），
  // 这里不能再加缓存，否则号池记账和面板曲线都会虚高近一倍。
  const tin = Number(usage.input_tokens || 0);
  const tout = Number(usage.output_tokens || 0);
  const cacheRead = Number(usage.cache_read_input_tokens || 0);
  const cacheWrite = Number(usage.cache_creation_input_tokens || 0);
  const ms = Number(result?.durationMs || 0);

  e.total.req += 1;
  e.today.req += 1;
  e.total.tokensIn += tin;
  e.today.tokensIn += tin;
  e.total.tokensOut += tout;
  e.today.tokensOut += tout;
  e.total.cacheRead = (e.total.cacheRead || 0) + cacheRead;
  e.today.cacheRead = (e.today.cacheRead || 0) + cacheRead;
  e.total.cacheWrite = (e.total.cacheWrite || 0) + cacheWrite;
  e.today.cacheWrite = (e.today.cacheWrite || 0) + cacheWrite;
  e.total.ms += ms;
  e.today.ms += ms;
  e.lastLatencyMs = ms;
  if (result?.meta?.model) e.model = result.meta.model;

  // 只有「会让这个号立刻停派」的变化才值得同步落盘：统计丢了只是少一个计数，
  // 冷却丢了会立刻再撞一次 429。
  let urgent = false;

  if (result?.ok) {
    e.total.ok += 1;
    e.today.ok += 1;
    e.failures = 0;
    e.status = 'ready';
    const previousLastError = e.lastError;
    const requestModel = String(result?.meta?.model || '');
    if (!requestModel) e.cooldowns = Object.create(null);
    else delete e.cooldowns[requestModel];
    e.lastError = Object.keys(e.cooldowns).length ? previousLastError : '';
  } else {
    e.total.fail += 1;
    e.today.fail += 1;
    e.lastError = String(result?.error || result?.code || '').slice(0, 300);

    if (result?.code === 'AUTH_REQUIRED') {
      e.status = 'unauthorized';
      urgent = true;
    } else if (isQuotaError(result)) {
      e.today.rateLimited = (e.today.rateLimited || 0) + 1;
      applyCooldown(e, result?.meta?.model, at, result?.meta?.resetAt);
      urgent = true;
    } else {
      e.failures += 1;
    }
  }
  syncCooldownState(e, at);
  return urgent;
}

/** 记一条统计样本（面板曲线与 decode/ttft 口径）。 */
export function recordUsageSample(pool: any, account: string, e: any, result: any, at: number): void {
  const usage = result?.meta?.usage || {};
  const tin = Number(usage.input_tokens || 0);
  const tout = Number(usage.output_tokens || 0);
  recordSample(
    pool,
    {
      at,
      account,
      model: result?.meta?.model || e.model || '',
      ok: Boolean(result?.ok),
      code: result?.code || '',
      tin,
      tout,
      cacheRead: Number(usage.cache_read_input_tokens || 0),
      cacheWrite: Number(usage.cache_creation_input_tokens || 0),
      ms: Number(result?.durationMs || 0),
      // 时间口径由 runtime 提供；缺失时保持 0，stats 会把它们当作「无样本」。
      ttftMs: Number(result?.meta?.ttftMs) || 0,
      decodeMs: Number(result?.meta?.decodeMs) || 0,
      apiProtocol: result?.meta?.apiProtocol || '',
      clientKeyId: result?.meta?.clientKeyId || '',
      clientKeyName: result?.meta?.clientKeyName || '',
      traceId: result?.meta?.traceId || '',
      attempt: result?.meta?.attempt || 1,
      summary: result?.meta?.summary || null,
    },
    at,
  );
}

// ---------------------------------------------------------------- 外部额度探针

const quotaCache = new Map<string, { at: number; value: any }>();

/** 外部额度探针：给有官方额度接口的部署留的口子（可选）。 */
export function externalQuota(name: string, { ttlMs = 60000 }: { ttlMs?: number } = {}): any {
  const cmd = process.env.WB_QUOTA_CMD;
  if (!cmd) return null;
  const hit = quotaCache.get(name);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;

  const env = {
    ...process.env,
    WB_ACCOUNT: name,
    WB_PROFILE_DIR: getAccount(name)?.profileDir || '',
  };

  let value = null;
  try {
    const out = execSyncSafe(cmd, env);
    const parsed = JSON.parse(out);
    value = {
      source: 'external',
      limit: Number(parsed.limit || 0),
      used: Number(parsed.used || 0),
      remaining: parsed.remaining === undefined ? null : Number(parsed.remaining),
      unit: parsed.unit || 'tokens',
      resetAt: parsed.resetAt || null,
    };
  } catch (err: any) {
    warn(`WB_QUOTA_CMD 执行失败（${name}）：${err.message}`);
  }
  quotaCache.set(name, { at: Date.now(), value });
  return value;
}

function execSyncSafe(cmd: string, env: any): string {
  // 用 shell 执行，用户可以写 `wb-quota --json` 这种带参数的命令
  if (process.platform === 'win32') {
    return execFileSync('cmd', ['/c', cmd], { env, encoding: 'utf8', timeout: 8000 }) as string;
  }
  return execFileSync('/bin/sh', ['-c', cmd], { env, encoding: 'utf8', timeout: 8000 }) as string;
}
