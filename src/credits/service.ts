/**
 * 积分编排与短缓存：账号 → 凭据 → 上游三路/企业请求 → 归一化 → 聚合。
 *
 * 缓存只存在于当前服务进程内，TTL 默认 30s；重启后自然清空，下一次读取重建。
 * 同账号并发读取复用同一个 in-flight Promise，避免页面轮询叠加请求。
 * 自动停用是显式 opt-in，默认关闭；只有成功的个人积分查询结果为 0 才触发。
 */

import { readAccountCredentials, refreshAccountCredentials } from '../auth-store.js';
import { createUpstreamClient } from '../upstream-client.js';
import { poolView, updateAccount } from '../accounts/index.ts';
import {
  DEFAULT_TIMEOUT_MS,
  FREE_PACKAGE_CODES,
  fetchEnterpriseUsage,
  fetchFreePackages,
  fetchPaidPackages,
  fetchResourceSummary,
} from './client.ts';
import type {
  AccountCredits,
  CreditCredentials,
  CreditPackage,
  CreditRawResponse,
  CreditRefreshOptions,
  CreditRequestContext,
  CreditsSnapshot,
} from './types.ts';
import {
  aggregateCredits,
  mergePackages,
  parseEnterpriseUsage,
  parseFreePackages,
  parsePaidPackages,
  parseSummary,
  summarizePackages,
} from './result.ts';

export type CreditsOptions = CreditRefreshOptions;

const DEFAULT_CACHE_TTL_MS = 30_000;
const MAX_PAGES = 10;
const PAGE_SIZE = 200;
const FREE_CODE_SET = new Set(FREE_PACKAGE_CODES);

function toCredentials(found: any): CreditCredentials {
  return {
    accessToken: found.accessToken,
    uid: found.uid,
    enterpriseId: found.enterpriseId || found.enterprise_id || undefined,
    domain: found.domain || undefined,
    accountType: found.accountType || undefined,
  };
}

function requestContext(options: CreditsOptions): CreditRequestContext {
  return {
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs || DEFAULT_TIMEOUT_MS,
    baseUrl: options.baseUrl,
  };
}

function isAuth(raw: CreditRawResponse): boolean {
  return raw.status === 401 || Number(raw.body?.code) === 401;
}

function isFreeOnlySummary(raw: CreditRawResponse): boolean {
  const data = raw?.body?.data;
  const subscription = String(data?.SubscriptionPackageCode || '');
  const packages = Array.isArray(data?.Packages) ? data.Packages : [];
  if (!data || data.IsPaidUser !== false || packages.length === 0) return false;
  if (subscription && !FREE_CODE_SET.has(subscription)) return false;
  return packages.every((p: any) => FREE_CODE_SET.has(String(p?.PackageCode || '')));
}

function cleanError(error: any): string {
  const text = String(error?.message || '积分查询失败');
  if (/token|authorization|bearer/i.test(text)) return '鉴权凭证不可用';
  return text.slice(0, 120);
}

function invalidResult(account: string, kind: 'personal' | 'enterprise', message: string): AccountCredits {
  return {
    account,
    ok: false,
    usageLeft: null,
    usageTotal: null,
    usageUsed: null,
    refreshAt: null,
    expireAt: null,
    packages: [],
    kind,
    unlimited: false,
    message,
  };
}

interface PageResult {
  ok: boolean;
  authFailure: boolean;
  packages: CreditPackage[];
  totalCount: number;
}

async function fetchAllPages(
  fetchPage: (page: number) => Promise<CreditRawResponse>,
  parsePage: (raw: CreditRawResponse) => { ok: boolean; packages: CreditPackage[]; totalCount: number },
): Promise<PageResult> {
  const packages: CreditPackage[] = [];
  let totalCount = 0;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const raw = await fetchPage(page);
    if (isAuth(raw)) return { ok: false, authFailure: true, packages: [], totalCount };
    const result = parsePage(raw);
    if (!result.ok) return { ok: false, authFailure: false, packages: [], totalCount };
    packages.push(...result.packages);
    totalCount = Math.max(totalCount, result.totalCount);
    // 原始客户端每页最多 200 条；不足一页或已覆盖 TotalCount 就停。
    if (result.packages.length < PAGE_SIZE || packages.length >= totalCount) break;
  }
  return { ok: true, authFailure: false, packages, totalCount };
}

interface PersonalAttempt {
  result: AccountCredits;
  authFailure: boolean;
}

async function fetchPersonalOnce(
  account: string,
  credentials: CreditCredentials,
  context: CreditRequestContext,
): Promise<PersonalAttempt> {
  const summaryRaw = await fetchResourceSummary(credentials, context);
  if (isAuth(summaryRaw)) return { result: invalidResult(account, 'personal', '鉴权失效'), authFailure: true };
  const summary = parseSummary(summaryRaw);

  // 纯免费账号跳过 paid 请求（客户端 skipPaidForFreeUser），paid 不算失败。
  const skipPaid = isFreeOnlySummary(summaryRaw);
  const paidPromise: Promise<PageResult> = skipPaid
    ? Promise.resolve({ ok: true, authFailure: false, packages: [], totalCount: 0 })
    : fetchAllPages(
        (page) => fetchPaidPackages(credentials, context, page),
        parsePaidPackages,
      );
  const freePromise = fetchAllPages(
    (page) => fetchFreePackages(credentials, context, page),
    parseFreePackages,
  );
  const [paid, free] = await Promise.all([paidPromise, freePromise]);
  if (paid.authFailure || free.authFailure) {
    return { result: invalidResult(account, 'personal', '鉴权失效'), authFailure: true };
  }
  if (!summary.ok || !paid.ok || !free.ok) {
    const missing: string[] = [];
    if (!summary.ok) missing.push('summary');
    if (!paid.ok) missing.push('paid');
    if (!free.ok) missing.push('free');
    return {
      result: invalidResult(account, 'personal', `积分来源不完整：${missing.join(' / ')}`),
      authFailure: false,
    };
  }

  // 三路来源是同一个余额口径的三个视图；任何一路失败都不能拿另外两路
  // 拼出一个看似可信的数字，否则页面会把不完整余额显示成真实余额。
  if (!summary.ok) {
    return { result: invalidResult(account, 'personal', '积分来源不完整：summary'), authFailure: false };
  }
  const packages = mergePackages(paid.packages, free.packages);
  const derived = summarizePackages(packages);
  return {
    authFailure: false,
    result: {
      account,
      ok: true,
      usageLeft: summary.usageLeft,
      usageTotal: summary.usageTotal,
      usageUsed: summary.usageUsed,
      refreshAt: derived.refreshAt,
      expireAt: derived.expireAt,
      packages,
      kind: 'personal',
      unlimited: false,
    },
  };
}

/** 401 只刷新一次、整组来源重试一次；刷新仍走 auth-store 的共享锁。 */
async function fetchPersonal(
  account: string,
  options: CreditsOptions,
  initial: CreditCredentials,
): Promise<AccountCredits> {
  const context = requestContext(options);
  try {
    const first = await fetchPersonalOnce(account, initial, context);
    if (!first.authFailure) return first.result;
    const refreshed = await refreshAccountCredentials(
      account,
      options.refreshClient || createUpstreamClient(),
      { now: (options.now || Date.now)() },
    );
    if (!refreshed.ok) return invalidResult(account, 'personal', '登录凭证刷新失败');
    const second = await fetchPersonalOnce(account, toCredentials(refreshed), context);
    if (second.authFailure) return invalidResult(account, 'personal', '鉴权凭证不可用');
    return second.result;
  } catch (error: any) {
    return invalidResult(account, 'personal', cleanError(error));
  }
}

async function fetchEnterprise(
  account: string,
  options: CreditsOptions,
  credentials: CreditCredentials,
): Promise<AccountCredits> {
  const context = requestContext(options);
  try {
    const first = await fetchEnterpriseUsage(credentials, context);
    if (!isAuth(first)) return { ...parseEnterpriseUsage(first), account };
    const refreshed = await refreshAccountCredentials(
      account,
      options.refreshClient || createUpstreamClient(),
      { now: (options.now || Date.now)() },
    );
    if (!refreshed.ok) return invalidResult(account, 'enterprise', '登录凭证刷新失败');
    const second = await fetchEnterpriseUsage(toCredentials(refreshed), context);
    if (isAuth(second)) return invalidResult(account, 'enterprise', '鉴权凭证不可用');
    return { ...parseEnterpriseUsage(second), account };
  } catch (error: any) {
    return invalidResult(account, 'enterprise', cleanError(error));
  }
}

async function queryAccount(account: string, options: CreditsOptions): Promise<AccountCredits> {
  const found = readAccountCredentials(account);
  if (!found.ok) return invalidResult(account, 'personal', found.reason || '未登录');
  const credentials = toCredentials(found);
  // 企业分流与注册页一致：有企业 ID 即走企业用量接口；没有 ID 时兼容旧
  // 凭据里的账号类型，避免企业账号误掉进个人积分口径。
  const enterprise = Boolean(
    credentials.enterpriseId
    || (credentials.accountType && credentials.accountType !== 'personal')
  );
  return enterprise
    ? fetchEnterprise(account, options, credentials)
    : fetchPersonal(account, options, credentials);
}

function accountNames(): string[] {
  return poolView().accounts.map((row: any) => String(row.name));
}

interface CacheEntry {
  at: number;
  value: AccountCredits;
}

/** 仅当前进程内存态：重启自动清空；ttl 内命中不触碰上游。 */
const cache = new Map<string, CacheEntry>();
/** 同账号查询复用：键是账号名，调用方不需要感知内部 Promise。 */
const inflight = new Map<string, Promise<AccountCredits>>();

export function invalidateAccountCredits(account: string): void {
  cache.delete(account);
  inflight.delete(account);
}

export function invalidateAllCredits(): void {
  cache.clear();
  inflight.clear();
}

export async function queryAccountCredits(account: string, options: CreditsOptions = {}): Promise<AccountCredits> {
  const now = (options.now || Date.now)();
  const ttl = Number(options.cacheTtlMs) > 0 ? Number(options.cacheTtlMs) : DEFAULT_CACHE_TTL_MS;
  if (!options.force) {
    const hit = cache.get(account);
    if (hit && now - hit.at < ttl) return { ...hit.value, stale: false };
    const pending = inflight.get(account);
    if (pending) return pending;
  }

  const task = queryAccount(account, options).then((value) => {
    // 慢请求不能用发起时刻当缓存起点，否则实际 TTL 会被上游耗时吃掉。
    cache.set(account, { at: (options.now || Date.now)(), value });
    // 自动停用：默认关闭，且只对成功、非不限量、余额严格为 0 的个人账号生效。
    if (options.autoDisableOnZero === true && value.ok && value.kind === 'personal'
        && !value.unlimited && value.usageLeft === 0) {
      const disable = options.disableAccount || ((name: string) => updateAccount(name, { enabled: false }));
      // 停用可能落盘失败，也可能返回 rejected Promise；两种失败都不能改变查询结果，
      // 更不能留下未处理 rejection 拖垮进程。
      try {
        Promise.resolve(disable(account)).catch(() => {});
      } catch {
        /* 停用失败不改变本次查询结果 */
      }
    }
    return value;
  }).finally(() => {
    if (inflight.get(account) === task) inflight.delete(account);
  });
  inflight.set(account, task);
  return task;
}

/** 查询所有账号并聚合；单账号失败不影响其余账号。 */
export async function refreshCredits(options: CreditsOptions = {}): Promise<CreditsSnapshot> {
  const names = options.accounts?.length ? options.accounts.slice() : accountNames();
  const concurrency = Math.max(1, Math.min(Number(options.concurrency) || 4, 8));
  const results: AccountCredits[] = new Array(names.length);
  let cursor = 0;
  const workers = new Array(Math.min(concurrency, Math.max(names.length, 1))).fill(0).map(async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= names.length) return;
      results[index] = await queryAccountCredits(names[index], options);
    }
  });
  await Promise.all(workers);
  const aggregate = aggregateCredits(results);
  return {
    ok: true,
    updatedAt: (options.now || Date.now)(),
    total: aggregate.total,
    complete: aggregate.complete,
    accounts: results,
    failedAccounts: aggregate.failedAccounts,
    autoDisableOnZero: options.autoDisableOnZero === true,
    ttlMs: Number(options.cacheTtlMs) > 0 ? Number(options.cacheTtlMs) : DEFAULT_CACHE_TTL_MS,
  };
}
