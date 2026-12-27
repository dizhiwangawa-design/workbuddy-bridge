/**
 * 积分响应的纯归一化：不碰网络、磁盘与 DOM。
 *
 * 三个个人积分来源（summary / paid / free）必须全部成功才给出可信余额；
 * 失败时用 ok:false 表达，不能伪装成 0。资源按 ResourceId 去重，
 * paid 在前、free 在后，和客户端口径一致。
 */

import type { AccountCredits, CreditPackage, CreditRawResponse } from './types.ts';

export const DAILY_PACKAGE_CODE = 'TCACA_code_001_PqouKr6QWV';

export function finiteNumber(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function parseTimestamp(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return undefined;
    return value < 1e11 ? value * 1000 : value;
  }
  const text = String(value).trim();
  if (!text) return undefined;
  if (/^\d+$/.test(text)) return parseTimestamp(Number(text));
  const parsed = Date.parse(text.includes('T') ? text : text.replace(' ', 'T'));
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isAuthFailure(raw: CreditRawResponse): boolean {
  return raw.status === 401 || Number(raw.body?.code) === 401;
}

function okEnvelope(raw: CreditRawResponse): boolean {
  // 原始客户端只看 HTTP 与 data 是否存在，code/msg 仅作诊断；401 单独判失败。
  if (raw.status < 200 || raw.status >= 300) return false;
  if (!raw.body || typeof raw.body !== 'object') return false;
  return Boolean(raw.body.data && typeof raw.body.data === 'object');
}

export function parseSummary(raw: CreditRawResponse): {
  ok: boolean;
  usageLeft: number;
  usageTotal: number;
  usageUsed: number;
  subscriptionName?: string;
  isPaidUser?: boolean;
} {
  if (!okEnvelope(raw) || isAuthFailure(raw)) {
    return { ok: false, usageLeft: 0, usageTotal: 0, usageUsed: 0 };
  }
  const data = raw.body.data;
  if (!Array.isArray(data.Packages)) {
    return { ok: false, usageLeft: 0, usageTotal: 0, usageUsed: 0 };
  }
  // 三项容量是余额口径的最小完整单元；缺任意一项都不能用 0 补齐，
  // 否则页面会把残缺/恶意响应显示成可信余额。
  const packages = data.Packages;
  for (const item of packages) {
    if (!item || typeof item !== 'object') {
      return { ok: false, usageLeft: 0, usageTotal: 0, usageUsed: 0 };
    }
    if (finiteNumber(item.CycleTotalCapacity) === null
        || finiteNumber(item.CycleRemainCapacity) === null
        || finiteNumber(item.CycleUsedCapacity) === null) {
      return { ok: false, usageLeft: 0, usageTotal: 0, usageUsed: 0 };
    }
  }
  const sum = (key: string) => packages.reduce((total: number, item: any) => {
    return total + (finiteNumber(item[key]) as number);
  }, 0);
  return {
    ok: true,
    usageLeft: sum('CycleRemainCapacity'),
    usageTotal: sum('CycleTotalCapacity'),
    usageUsed: sum('CycleUsedCapacity'),
    subscriptionName: typeof data.SubscriptionPackageName === 'string' ? data.SubscriptionPackageName : undefined,
    isPaidUser: data.IsPaidUser === true ? true : data.IsPaidUser === false ? false : undefined,
  };
}

function parsePackage(item: any): CreditPackage | null {
  if (!item || typeof item !== 'object') return null;
  const packageCode = String(item.PackageCode || '');
  const id = String(item.ResourceId || '');
  if (!packageCode) return null;
  const isDaily = packageCode === DAILY_PACKAGE_CODE;
  const capacityType = Number(item.CapacityType);
  const slice = Array.isArray(item.SlicePeriodUsageDetails) ? item.SlicePeriodUsageDetails[0] : null;
  const useSlice = capacityType === 4 && slice && typeof slice === 'object';
  const rawTotal = finiteNumber(useSlice ? slice.SlicePeriodCapacitySizePrecise : item.CycleCapacitySizePrecise);
  const rawLeft = finiteNumber(useSlice ? slice.SlicePeriodCapacityRemainPrecise : item.CycleCapacityRemainPrecise);
  const total = rawTotal ?? finiteNumber(item.CapacitySizePrecise) ?? 0;
  const left = rawLeft ?? finiteNumber(item.CapacityRemainPrecise) ?? 0;
  const explicitUsed = finiteNumber(useSlice ? undefined : item.CycleCapacityUsedPrecise);
  const used = explicitUsed ?? finiteNumber(item.CapacityUsedPrecise) ?? Math.max(0, total - left);
  const cycleEnd = parseTimestamp(item.CycleEndTime);
  const deductionEnd = parseTimestamp(item.DeductionEndTime);
  const fallbackEnd = parseTimestamp(item.ExpiredTime);
  const expireAt = isDaily ? cycleEnd : (deductionEnd ?? fallbackEnd ?? cycleEnd);
  const refreshAt = isDaily ? undefined : (cycleEnd === undefined ? undefined : cycleEnd + 1000);
  return {
    id,
    packageCode,
    name: String(item.PackageName || packageCode || '积分包'),
    status: Number.isFinite(Number(item.Status)) ? Number(item.Status) : 0,
    isDaily,
    total,
    used,
    left,
    expireAt,
    refreshAt,
  };
}

function parsePackageList(raw: CreditRawResponse): { ok: boolean; packages: CreditPackage[]; totalCount: number } {
  if (!okEnvelope(raw) || isAuthFailure(raw)) return { ok: false, packages: [], totalCount: 0 };
  const data = raw.body.data;
  // 有些租户会以 null / 缺省表示没有资源包；有 data 就按空列表成功，
  // 不能把合法的“没有积分包”误报成查询失败。
  const accounts = Array.isArray(data.Accounts) ? data.Accounts : [];
  const packages = accounts
    .map((item: any) => parsePackage(item))
    .filter((p: CreditPackage | null): p is CreditPackage => p !== null);
  return {
    ok: true,
    packages,
    totalCount: Math.max(0, Number(data.TotalCount) || packages.length),
  };
}

export function parsePaidPackages(raw: CreditRawResponse) {
  return parsePackageList(raw);
}

export function parseFreePackages(raw: CreditRawResponse) {
  return parsePackageList(raw);
}

export function mergePackages(paid: CreditPackage[], free: CreditPackage[]): CreditPackage[] {
  const seen = new Set<string>();
  const merged: CreditPackage[] = [];
  for (const item of [...paid, ...free]) {
    if (item.id) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
    }
    merged.push(item);
  }
  return merged;
}

export function summarizePackages(packages: CreditPackage[]) {
  const earliest = (values: Array<number | undefined>) => {
    const list = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    return list.length ? Math.min(...list) : null;
  };
  return {
    usageLeft: packages.reduce((sum, p) => sum + p.left, 0),
    usageTotal: packages.reduce((sum, p) => sum + p.total, 0),
    usageUsed: packages.reduce((sum, p) => sum + p.used, 0),
    refreshAt: earliest(packages.map((p) => p.refreshAt)),
    expireAt: earliest(packages.map((p) => p.expireAt)),
    packages,
  };
}

function enterpriseFailure(message: string): AccountCredits {
  return {
    account: '',
    ok: false,
    usageLeft: null,
    usageTotal: null,
    usageUsed: null,
    refreshAt: null,
    expireAt: null,
    packages: [],
    kind: 'enterprise',
    unlimited: false,
    message,
  };
}

/** 企业账号响应兼容 data.data.data / data.data / data 三层。 */
export function parseEnterpriseUsage(raw: CreditRawResponse): AccountCredits {
  if (!okEnvelope(raw) || isAuthFailure(raw)) return enterpriseFailure('企业积分查询失败');
  const root = raw.body.data;
  const data = root?.data?.data ?? root?.data ?? root;
  if (!data || typeof data !== 'object') return enterpriseFailure('企业积分响应为空');
  const limit = finiteNumber(data.limitNum);
  const credit = finiteNumber(data.credit);
  const refreshAt = parseTimestamp(data.cycleResetTime) ?? null;
  if (credit === null) return enterpriseFailure('企业积分响应缺少 credit');
  if (limit === -1) {
    return {
      account: '',
      ok: true,
      usageLeft: null,
      usageTotal: null,
      usageUsed: credit,
      refreshAt,
      expireAt: null,
      packages: [],
      kind: 'enterprise',
      unlimited: true,
    };
  }
  if (limit === null) return enterpriseFailure('企业积分响应缺少 limitNum');
  return {
    account: '',
    ok: true,
    usageLeft: limit - credit,
    usageTotal: limit,
    usageUsed: credit,
    refreshAt,
    expireAt: null,
    packages: [],
    kind: 'enterprise',
    unlimited: false,
  };
}

/** 总积分只累计查询成功且可量化的账号；失败/不限量不混入，complete 另行标记。 */
export function aggregateCredits(accounts: AccountCredits[]): {
  total: number | null;
  complete: boolean;
  failedAccounts: string[];
} {
  const usable = accounts.filter((a) => a.ok && !a.unlimited && typeof a.usageLeft === 'number');
  const failedAccounts = accounts.filter((a) => !a.ok).map((a) => a.account);
  // complete 描述的是“有限总额是否覆盖全部账号”，不能只看是否失败：
  // 不限量账号和成功但余额未知的账号都没有贡献数值，混进来就不完整。
  return {
    total: usable.length ? usable.reduce((sum, a) => sum + (a.usageLeft as number), 0) : null,
    complete: accounts.length > 0 && usable.length === accounts.length,
    failedAccounts,
  };
}
