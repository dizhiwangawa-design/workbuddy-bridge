/**
 * 签到 HTTP 客户端：只负责发请求与构造请求头，不含任何业务分支。
 *
 * 为什么不复用 upstream-client：它绑定的是聊天上游（/v2/chat/completions、
 * 事件流、x-model-id 等），签到打的是另一套 billing 端点，两者的请求头与
 * 超时语义都不一样；硬塞进去只会让改聊天链路时误伤签到。
 */

import { loadConfig } from '../paths.js';

export const DEFAULT_CHECKIN_BASE_URL = 'https://www.workbuddy.cn';
export const DEFAULT_TIMEOUT_MS = 15000;

export interface CheckinCredentials {
  accessToken: string;
  uid: string;
  domain?: string;
  enterpriseId?: string;
}

export interface CheckinRequestContext {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** 未归一化的原始响应：业务判定在 result.ts，这里只交出 body 与状态码。 */
export interface CheckinRawResponse {
  status: number;
  body: any;
}

/**
 * 基址每次都现读配置，不固化进闭包：管理页改完立刻生效。
 * 实测 workbuddy.cn / copilot.tencent.com / codebuddy.cn 三个主机都能返回
 * code:0，说明服务端并不按 Host 隔离账号，所以基址只作为可配置项，不参与判定。
 */
export function checkinBaseUrl(): string {
  const live = loadConfig().apiCompat || {};
  return String(live.checkinBaseUrl || DEFAULT_CHECKIN_BASE_URL).replace(/\/+$/, '');
}

/** 请求头照客户端 buildHeaders 的字段来，只带服务端实际会校验的那几个。 */
export function buildCheckinHeaders(credentials: CheckinCredentials): Record<string, string> {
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
  return headers;
}

async function post(
  pathname: string,
  credentials: CheckinCredentials,
  context: CheckinRequestContext,
): Promise<CheckinRawResponse> {
  const fetchImpl = context.fetchImpl || globalThis.fetch;
  const timeoutMs = Number(context.timeoutMs) > 0 ? Number(context.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const base = context.baseUrl ? String(context.baseUrl).replace(/\/+$/, '') : checkinBaseUrl();

  // 超时与调用方取消合并成一个 signal：两者都必须能打断在途请求，
  // 否则一次卡住的签到会把整批拖到 HTTP 层超时。
  const controller = new AbortController();
  const onAbort = () => controller.abort(context.signal?.reason);
  if (context.signal?.aborted) controller.abort(context.signal.reason);
  else context.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error('checkin timeout')), timeoutMs);

  try {
    const response = await fetchImpl(base + pathname, {
      method: 'POST',
      headers: buildCheckinHeaders(credentials),
      body: '{}',
      signal: controller.signal,
    });
    const text = await response.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null; // 非 JSON 响应按「无 body」处理，由 result.ts 归为失败
    }
    return { status: response.status, body };
  } finally {
    clearTimeout(timer);
    context.signal?.removeEventListener('abort', onAbort);
  }
}

export function fetchCheckinStatus(
  credentials: CheckinCredentials,
  context: CheckinRequestContext = {},
): Promise<CheckinRawResponse> {
  return post('/v2/billing/meter/checkin-activity-status', credentials, context);
}

export function claimDailyCheckin(
  credentials: CheckinCredentials,
  context: CheckinRequestContext = {},
): Promise<CheckinRawResponse> {
  return post('/v2/billing/meter/daily-checkin', credentials, context);
}
