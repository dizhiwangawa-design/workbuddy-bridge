/**
 * WorkBuddy 积分 HTTP 客户端：只负责请求、超时、请求头与请求体。
 *
 * 凭据只在这里用于构造请求头，不进入日志、错误或返回结果。
 */

import { loadConfig } from '../paths.js';
import type { CreditCredentials, CreditRawResponse, CreditRequestContext } from './types.ts';

export const DEFAULT_CREDITS_BASE_URL = 'https://www.workbuddy.cn';
export const DEFAULT_TIMEOUT_MS = 15000;

/** 包码表取自逆向文档 §8.1；分组与服务端筛选共用这一份，避免漂移。 */
export const PAID_PACKAGE_CODES = [
  'TCACA_code_002_AkiJS3ZHF5',
  'TCACA_code_005_maRGyrHhw1',
  'TCACA_code_003_FAnt7lcmRT',
  'TCACA_code_023_4xbGhMrE6q',
  'TCACA_code_026_BaESVICNoi',
  'TCACA_code_027_0FCGVA6vSa',
  'TCACA_code_043_6oIkxT7Z0S',
  'TCACA_code_009_0XmEQc2xOf',
  'TCACA_code_038_OhvqZtiPKr',
  'TCACA_code_036_lupO5WgNdG',
];

export const FREE_PACKAGE_CODES = [
  'TCACA_code_001_PqouKr6QWV',
  'TCACA_code_008_cfWoLwvjU4',
  'TCACA_code_035_ArVxJcGDsm',
  'TCACA_code_006_DbXS0lrypC',
  'TCACA_code_039_KRcQj7wUat',
  'TCACA_code_040_mi9rCYg46x',
  'TCACA_code_007_nzdH5h4Nl0',
  'TCACA_code_028_NtpWi0jzXs',
  'TCACA_code_037_WxOD3MpI2o',
  'TCACA_code_029_6wCGEWquYy',
  'TCACA_code_030_BjSt89qTvr',
];

export function creditsBaseUrl(): string {
  const live: any = loadConfig().apiCompat || {};
  return String(live.creditsBaseUrl || live.checkinBaseUrl || DEFAULT_CREDITS_BASE_URL).replace(/\/+$/, '');
}

function buildHeaders(credentials: CreditCredentials, personal: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/json',
    authorization: 'Bearer ' + credentials.accessToken,
    'x-user-id': String(credentials.uid || ''),
  };
  if (credentials.enterpriseId) {
    headers['x-enterprise-id'] = String(credentials.enterpriseId);
    headers['x-tenant-id'] = String(credentials.enterpriseId);
  }
  if (credentials.domain) headers['x-domain'] = String(credentials.domain);
  if (personal) headers['accept-language'] = 'zh';
  return headers;
}

async function post(
  pathname: string,
  body: unknown,
  credentials: CreditCredentials,
  context: CreditRequestContext,
  personal: boolean,
): Promise<CreditRawResponse> {
  const fetchImpl = context.fetchImpl || globalThis.fetch;
  const timeoutMs = Number(context.timeoutMs) > 0 ? Number(context.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const base = context.baseUrl ? String(context.baseUrl).replace(/\/+$/, '') : creditsBaseUrl();

  const controller = new AbortController();
  const onAbort = () => controller.abort(context.signal?.reason);
  if (context.signal?.aborted) controller.abort(context.signal.reason);
  else context.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error('credits timeout')), timeoutMs);
  try {
    const response = await fetchImpl(base + pathname, {
      method: 'POST',
      headers: buildHeaders(credentials, personal),
      body: JSON.stringify(body ?? {}),
      signal: controller.signal,
    });
    const text = await response.text();
    let payload: any = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = null;
    }
    return { status: response.status, body: payload };
  } finally {
    clearTimeout(timer);
    context.signal?.removeEventListener('abort', onAbort);
  }
}

export function fetchResourceSummary(credentials: CreditCredentials, context: CreditRequestContext = {}) {
  return post('/billing/meter/get-user-resource-summary', {}, credentials, context, true);
}

export function fetchPaidPackages(
  credentials: CreditCredentials,
  context: CreditRequestContext = {},
  page = 1,
) {
  return post('/billing/meter/get-user-resource-paid-packages', {
    PageNumber: page,
    PageSize: 200,
    PackageCodes: PAID_PACKAGE_CODES,
    Status: [0, 3],
    NeedRenewInfo: true,
  }, credentials, context, true);
}

export function fetchFreePackages(
  credentials: CreditCredentials,
  context: CreditRequestContext = {},
  page = 1,
  now = new Date(),
) {
  const p = (n: number) => String(n).padStart(2, '0');
  const day = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
  return post('/billing/meter/get-user-resource-free-packages', {
    PageNumber: page,
    PageSize: 200,
    PackageCodes: FREE_PACKAGE_CODES,
    Status: [0, 3],
    SlicePeriodStartTime: day + ' 00:00:00',
    SlicePeriodEndTime: day + ' 23:59:59',
  }, credentials, context, true);
}

export function fetchEnterpriseUsage(credentials: CreditCredentials, context: CreditRequestContext = {}) {
  return post('/v2/billing/meter/get-enterprise-user-usage', {}, credentials, context, false);
}
