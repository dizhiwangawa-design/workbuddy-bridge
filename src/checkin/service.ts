/**
 * 签到的编排层：账号 → 凭据 → 请求 → 归一化结果。
 *
 * 三条边界必须守住：
 *   1. 与号池调度正交 —— 签到不是「用这个号跑任务」，绝不占用租约、绝不改
 *      enabled / weight / cooldown / 统计。否则签到失败会把可用号打进冷却。
 *   2. 结果里不得出现任何 token —— 这条链路的结果会直接进 MCP 输出和管理页
 *      HTML，泄漏一次就等于把账号交出去。
 *   3. 单账号失败只影响自己那一行 —— 批量签到的价值就是「其余号照样领」。
 */

import { readAccountCredentials, refreshAccountCredentials } from '../auth-store.js';
import { createUpstreamClient } from '../upstream-client.js';
import {
  claimDailyCheckin,
  fetchCheckinStatus,
  checkinBaseUrl,
  DEFAULT_TIMEOUT_MS,
  type CheckinCredentials,
} from './client.ts';
import { classifyClaim, classifyStatus } from './result.ts';
import type { CheckinOutcome, CheckinStatus, CheckinRawResponse } from './result.ts';

const DEFAULT_CONCURRENCY = 4;

export interface AccountCheckinResult {
  account: string;
  /** 本次是否成功结束：claimed 与 already_claimed 都算成功。 */
  ok: boolean;
  outcome: CheckinOutcome;
  credit?: number;
  streakDays?: number;
  status?: CheckinStatus;
  message?: string;
  code?: number;
  ms: number;
}

export interface CheckinSummary {
  total: number;
  claimed: number;
  already: number;
  failed: number;
  credit: number;
}

export interface CheckinRunResult {
  startedAt: number;
  finishedAt: number;
  ms: number;
  accounts: AccountCheckinResult[];
  summary: CheckinSummary;
}

export interface CheckinOptions {
  accounts?: string[];
  /** false 时只查状态不领取，用于排障与看板预览。默认领取。 */
  claim?: boolean;
  concurrency?: number;
  timeoutMs?: number;
  now?: () => number;
  fetchImpl?: typeof fetch;
  /** 覆盖签到基址：测试与排障要用它指向假上游，不设则读配置。 */
  baseUrl?: string;
  /**
   * 刷新 token 用的上游客户端。默认用配置里的聊天上游 —— 那是账号鉴权服务所在
   * 的同一套端；测试要把它指向假上游，所以留一个注入位而不是另写一条刷新链路。
   */
  refreshClient?: { refresh: (credentials: any) => Promise<any> };
}

/** 同账号在途请求复用：连点两次按钮不该发两次领取，那是被服务端记为重复的作品。 */
const inflight = new Map<string, Promise<AccountCheckinResult>>();

function toCredentials(found: any): CheckinCredentials {
  return {
    accessToken: found.accessToken,
    uid: found.uid,
    domain: found.domain || undefined,
  };
}

/**
 * 401 只刷新一次、重试一次。
 *
 * 刷新本身也走 createUpstreamClient().refresh —— 不复用号池的
 * refreshAccountCredentials 之外的任何东西，因为它已经把「同账号并发刷新共享
 * 一次在途请求」和「别把更新的 token 用旧响应覆盖」两件事做对了。
 */
async function withAuthRetry(
  account: string,
  call: (credentials: CheckinCredentials) => Promise<CheckinRawResponse>,
  options: CheckinOptions,
): Promise<{ raw?: CheckinRawResponse; authFailed?: true }> {
  const first = readAccountCredentials(account);
  if (!first.ok) return { authFailed: true };

  const firstRaw = await call(toCredentials(first));
  // 只有鉴权过期才刷新：别的错误刷新 token 既没用又多打一次鉴权服务
  if (firstRaw.status !== 401 && Number(firstRaw.body?.code) !== 401) return { raw: firstRaw };

  // auth-store 的 now 参数在类型上是毫秒数（它内部再包一层取值函数），
  // 这里现取一次即可：刷新只用一次时间戳。
  const refreshed = await refreshAccountCredentials(
    account,
    options.refreshClient || createUpstreamClient(),
    { now: (options.now || Date.now)() },
  );
  if (!refreshed.ok) return { authFailed: true };
  return { raw: await call(toCredentials(refreshed)) };
}

function failed(account: string, outcome: CheckinOutcome, ms: number, message: string): AccountCheckinResult {
  return { account, ok: false, outcome, ms, message };
}

export async function checkinForAccount(
  account: string,
  options: CheckinOptions = {},
): Promise<AccountCheckinResult> {
  const existing = inflight.get(account);
  if (existing) return existing;

  const task = runOne(account, options).finally(() => {
    inflight.delete(account);
  });
  inflight.set(account, task);
  return task;
}

async function runOne(account: string, options: CheckinOptions): Promise<AccountCheckinResult> {
  const now = options.now || Date.now;
  const startedAt = now();
  const context = {
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs || DEFAULT_TIMEOUT_MS,
    baseUrl: options.baseUrl || checkinBaseUrl(),
    signal: undefined as AbortSignal | undefined,
  };
  const claim = options.claim !== false;
  const elapsed = () => now() - startedAt;

  const credential = readAccountCredentials(account);
  if (!credential.ok) {
    return failed(account, 'auth_required', elapsed(), credential.reason || '未登录');
  }
  // 客户端对企业账号根本不显示签到入口；照样发请求只会拿到 not_eligible 噪声
  if (credential.accountType && credential.accountType !== 'personal') {
    return failed(account, 'unsupported_account', elapsed(), '企业账号不参与个人签到活动');
  }

  try {
    const statusAttempt = await withAuthRetry(
      account,
      (credentials) => fetchCheckinStatus(credentials, context),
      options,
    );
    if (statusAttempt.authFailed) {
      return failed(account, 'auth_required', elapsed(), '登录凭证不可用或刷新失败');
    }

    const statusResult = classifyStatus(statusAttempt.raw as CheckinRawResponse);
    if (!statusResult.ok) {
      return {
        account,
        ok: false,
        outcome: statusResult.outcome,
        code: statusResult.code,
        message: statusResult.message,
        ms: elapsed(),
      };
    }
    const status = statusResult.status;
    if (!status?.active) {
      return { account, ok: false, outcome: 'inactive', status, ms: elapsed(), message: '签到活动未开放' };
    }

    // 已知今天领过就不再发请求：服务端虽会给 1001，但少一次写请求少一次风控计数
    if (!claim || status.todayCheckedIn) {
      return {
        account,
        ok: true,
        // 三种情况必须各自有不同的 outcome：已领、只查未领、真正领取
        outcome: status.todayCheckedIn ? 'already_claimed' : claim ? 'claimed' : 'preview',
        status,
        streakDays: status.streakDays,
        ms: elapsed(),
        message: claim ? undefined : '仅查询，未领取',
      };
    }

    const claimAttempt = await withAuthRetry(
      account,
      (credentials) => claimDailyCheckin(credentials, context),
      options,
    );
    if (claimAttempt.authFailed) {
      return failed(account, 'auth_required', elapsed(), '登录凭证不可用或刷新失败');
    }

    const claimResult = classifyClaim(claimAttempt.raw as CheckinRawResponse);
    return {
      account,
      ok: claimResult.ok,
      outcome: claimResult.outcome,
      credit: claimResult.credit,
      streakDays: claimResult.streakDays ?? status.streakDays,
      status: { ...status, todayCheckedIn: claimResult.outcome === 'claimed' ? true : status.todayCheckedIn },
      code: claimResult.code,
      message: claimResult.message,
      ms: elapsed(),
    };
  } catch (error: any) {
    // 网络异常兜底：这里只带脱敏文案，绝不把可能含 token 的原始错误对象串出去
    const message = String(error?.message || '请求失败').slice(0, 160);
    return failed(account, 'failed', elapsed(), message);
  }
}

/** 有界并发：签到是外部写操作，无界 fan-out 等于自找限流。 */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const workers = new Array(Math.max(1, Math.min(limit, items.length || 1))).fill(0).map(async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function runCheckin(options: CheckinOptions = {}): Promise<CheckinRunResult> {
  const now = options.now || Date.now;
  const startedAt = now();
  const targets = options.accounts?.length ? options.accounts.slice() : [];
  const list = targets.length ? targets : await listTargets();

  const settled = await mapLimit(
    list,
    Number(options.concurrency) > 0 ? Number(options.concurrency) : DEFAULT_CONCURRENCY,
    (account) => checkinForAccount(account, options),
  );

  const summary: CheckinSummary = { total: settled.length, claimed: 0, already: 0, failed: 0, credit: 0 };
  for (const item of settled) {
    if (item.outcome === 'claimed') summary.claimed += 1;
    else if (item.outcome === 'already_claimed' || item.outcome === 'preview') summary.already += 1;
    else summary.failed += 1;
    summary.credit += item.credit || 0;
  }

  const finishedAt = now();
  return { startedAt, finishedAt, ms: finishedAt - startedAt, accounts: settled, summary };
}

/** 默认签到范围是号池里的全部账号；由入口层显式传入时以它为准。 */
async function listTargets(): Promise<string[]> {
  const { poolView } = await import('../accounts/index.ts');
  return poolView().accounts.map((row: any) => row.name);
}

export { checkinBaseUrl };
export type { CheckinOutcome, CheckinStatus } from './result.ts';
