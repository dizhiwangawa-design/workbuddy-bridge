/**
 * WorkBuddy 网页登录 HTTP 客户端：只发请求、解析响应，不做会话状态机。
 *
 * 登录不再经过 codebuddy CLI 的 Ink TUI：CLI 每次启动都会立刻触发一次
 * AuthRefresh，而 WorkBuddy 的 refresh token 是一次性轮换的，TUI 与桥接同时
 * 持有同一登录态时后刷新的一方会被上游判成重放并吊销整条令牌链（12153）。
 *
 * 这里直接走官方登录接口：
 *   - 扫码/浏览器：/v2/plugin/auth/state 拿 authUrl（官方登录页同时支持微信扫码
 *     与手机号短信），再轮询 /v2/plugin/auth/token 换 token；
 *   - 手机验证码：/auth-v2/realms/copilot/signin/phone/* + /finalize 换 token。
 *
 * 端点、请求头与字段形态对齐官方客户端与 reverse-proxy 的登录实现。
 */

import { loadConfig } from '../paths.js';
import type { HandoffStart, LoginRequestContext, LoginToken, SmsSendResult } from './types.ts';

const DEFAULT_UPSTREAM_BASE_URL = 'https://copilot.tencent.com';
const DEFAULT_LOGIN_BASE_URL = 'https://www.workbuddy.cn';
const PRODUCT_VERSION = '5.5.6';
const PRODUCT = 'WorkBuddy';
const USER_AGENT = 'WorkBuddy/5.5.6 (CLI/2.137.1)';
const DEFAULT_TIMEOUT_MS = 15000;
const PENDING_CODE = 11217;

function liveApiCompat(): Record<string, any> {
  return loadConfig().apiCompat || {};
}

/** 插件登录接口与聊天上游同源，基址与 upstream-client 保持一致。 */
export function loginPluginBaseUrl(): string {
  return String(liveApiCompat().upstreamBaseUrl || DEFAULT_UPSTREAM_BASE_URL).replace(/\/+$/, '');
}

/** 官方网页登录（手机号验证码）与签到同属 www.workbuddy.cn，可用 loginBaseUrl 单独覆盖。 */
export function loginWebBaseUrl(): string {
  const live = liveApiCompat();
  return String(live.loginBaseUrl || live.checkinBaseUrl || DEFAULT_LOGIN_BASE_URL).replace(/\/+$/, '');
}

function pickString(source: any, ...keys: string[]): string | undefined {
  if (!source || typeof source !== 'object') return undefined;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

function toOptionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/** 只取服务端约定好的错误字段，避免把响应体里的令牌回显进日志或界面。 */
function errorMessageFromBody(body: any, fallback: string): string {
  const nested = body?.error && typeof body.error === 'object' ? body.error : null;
  const message = pickString(body, 'msg', 'message', 'error_description')
    || pickString(nested, 'message', 'msg');
  return message ? message.slice(0, 300) : fallback;
}

function pluginHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    accept: 'application/json',
    'x-no-authorization': 'true',
    'x-no-user-id': 'true',
    'x-no-enterprise-id': 'true',
    'x-no-department-info': 'true',
    'x-product-version': PRODUCT_VERSION,
    'x-product': PRODUCT,
    'x-ide-type': 'WorkBuddy',
    'x-ide-name': 'WorkBuddy',
    'x-ide-version': PRODUCT_VERSION,
    'user-agent': USER_AGENT,
    ...extra,
  };
}

function signinHeaders(loginBase: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    accept: 'application/json',
    origin: loginBase,
    referer: `${loginBase}/login/`,
    'user-agent': USER_AGENT,
    ...extra,
  };
}

interface RawResponse {
  status: number;
  body: any;
}

async function requestJson(
  operation: string,
  url: string,
  init: RequestInit,
  ctx: LoginRequestContext,
): Promise<RawResponse> {
  const fetchImpl = ctx.fetchImpl || globalThis.fetch;
  const timeoutMs = Number(ctx.timeoutMs) > 0 ? Number(ctx.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal });
    const text = await response.text();
    let body: any = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    return { status: response.status, body };
  } catch (error: any) {
    if (controller.signal.aborted) {
      throw Object.assign(new Error(`${operation}超时`), { status: 0 });
    }
    throw Object.assign(new Error(`${operation}失败：${error?.message || error}`), { status: 0 });
  } finally {
    clearTimeout(timer);
  }
}

function requireOk(operation: string, raw: RawResponse): any {
  if (raw.status < 200 || raw.status >= 300) {
    const detail = errorMessageFromBody(raw.body, `HTTP ${raw.status}`);
    throw Object.assign(new Error(`${operation}失败：${detail}`), {
      status: raw.status,
      fatal: raw.status >= 400 && raw.status < 500,
    });
  }
  return raw.body;
}

function parseToken(document: any): LoginToken | null {
  const body = document?.data ?? document;
  if (!body || typeof body !== 'object') return null;
  const accessToken = pickString(body, 'accessToken', 'access_token');
  if (!accessToken) return null;
  const token: LoginToken = { accessToken };
  const refreshToken = pickString(body, 'refreshToken', 'refresh_token');
  if (refreshToken) token.refreshToken = refreshToken;
  const expiresIn = toOptionalNumber(body.expiresIn ?? body.expires_in);
  if (expiresIn !== undefined) token.expiresIn = expiresIn;
  const refreshExpiresIn = toOptionalNumber(body.refreshExpiresIn ?? body.refresh_expires_in);
  if (refreshExpiresIn !== undefined) token.refreshExpiresIn = refreshExpiresIn;
  const enterpriseId = pickString(body, 'enterpriseId', 'enterprise_id');
  if (enterpriseId) token.enterpriseId = enterpriseId;
  return token;
}

function endpointOf(ctx: LoginRequestContext): string {
  return String(ctx.endpoint || loginPluginBaseUrl()).replace(/\/+$/, '');
}

function webBaseOf(ctx: LoginRequestContext): string {
  return String(ctx.loginBaseUrl || loginWebBaseUrl()).replace(/\/+$/, '');
}

/** 申请一次性外部登录：返回需要用户打开的官方登录页地址与轮询用 state。 */
export async function startHandoff(ctx: LoginRequestContext = {}): Promise<HandoffStart> {
  const raw = await requestJson(
    '申请登录链接',
    `${endpointOf(ctx)}/v2/plugin/auth/state?platform=workbuddy`,
    {
      method: 'POST',
      headers: pluginHeaders({ 'content-type': 'application/json' }),
      body: '{}',
    },
    ctx,
  );
  const body = requireOk('申请登录链接', raw);
  const data = body?.data ?? body ?? {};
  const state = typeof data.state === 'string' ? data.state : '';
  let authUrl = pickString(data, 'authUrl', 'auth_url') || '';
  if (!state || !authUrl) {
    throw Object.assign(new Error('申请登录链接失败：响应缺少 state 或 authUrl'), { fatal: true });
  }
  try {
    const url = new URL(authUrl);
    if (!url.searchParams.has('version')) {
      url.searchParams.append('version', PRODUCT_VERSION);
      authUrl = url.toString();
    }
  } catch {
    /* 不是绝对 URL 时原样保留，交给二维码与页面展示 */
  }
  return { state, authUrl };
}

/** 轮询外部登录结果：code=11217 表示用户还没完成授权。 */
export async function pollHandoff(
  state: string,
  ctx: LoginRequestContext = {},
): Promise<LoginToken | null> {
  const raw = await requestJson(
    '查询登录状态',
    `${endpointOf(ctx)}/v2/plugin/auth/token?state=${encodeURIComponent(state)}`,
    { method: 'GET', headers: pluginHeaders() },
    ctx,
  );
  const body = requireOk('查询登录状态', raw);
  const code = Number(body?.code);
  if (code === PENDING_CODE) return null;
  const token = parseToken(body);
  if (!token) {
    const message = errorMessageFromBody(body, '登录接口没有返回 accessToken');
    throw Object.assign(new Error(`查询登录状态失败：${message}`), { status: 200, fatal: true });
  }
  return token;
}

/** 用刚拿到的 accessToken 读取账号资料；失败时调用方回退到 JWT 里的显示名。 */
export async function fetchLoginAccounts(
  accessToken: string,
  ctx: LoginRequestContext = {},
): Promise<any> {
  const webBase = webBaseOf(ctx);
  let domain = '';
  try {
    domain = new URL(webBase).hostname;
  } catch {
    domain = '';
  }
  const headers: Record<string, string> = {
    accept: 'application/json',
    authorization: `Bearer ${accessToken}`,
    'x-no-user-id': 'true',
    'x-no-enterprise-id': 'true',
    'x-no-department-info': 'true',
    'x-product-version': PRODUCT_VERSION,
    'x-product': PRODUCT,
    'x-ide-type': 'WorkBuddy',
    'x-ide-name': 'WorkBuddy',
    'x-ide-version': PRODUCT_VERSION,
    'user-agent': USER_AGENT,
  };
  if (domain) headers['x-domain'] = domain;
  const raw = await requestJson(
    '读取登录账号',
    `${endpointOf(ctx)}/v2/plugin/accounts`,
    { method: 'GET', headers },
    ctx,
  );
  return requireOk('读取登录账号', raw);
}

// ------------------------------------------------------------ 手机号验证码登录

function signinPath(ctx: LoginRequestContext, pathname: string): string {
  return `${webBaseOf(ctx)}/auth-v2/realms/copilot/signin${pathname}`;
}

/** 创建一个手机号登录会话，返回后续发送/校验验证码用的 session_state。 */
export async function startPhoneLogin(ctx: LoginRequestContext = {}): Promise<string> {
  const loginBase = webBaseOf(ctx);
  const raw = await requestJson(
    '发起手机登录',
    signinPath(ctx, '/phone/login?platform=web'),
    { method: 'GET', headers: signinHeaders(loginBase) },
    ctx,
  );
  const body = requireOk('发起手机登录', raw);
  const state = pickString(body, 'session_state');
  if (!state) throw new Error('发起手机登录失败：响应缺少 session_state');
  return state;
}

export async function sendPhoneSms(
  sessionState: string,
  phone: string,
  ctx: LoginRequestContext = {},
): Promise<SmsSendResult> {
  const raw = await requestJson(
    '发送验证码',
    signinPath(ctx, '/phone/sms'),
    {
      method: 'POST',
      headers: signinHeaders(webBaseOf(ctx), { 'content-type': 'application/json' }),
      body: JSON.stringify({ session_state: sessionState, phone }),
    },
    ctx,
  );
  const body = raw.body;
  const status = typeof body?.status === 'string' ? body.status : '';
  const error = typeof body?.error === 'string' ? body.error : '';
  if (error === 'captcha_required' || status === 'captcha_required') {
    const captchaAppId = pickString(body, 'captcha_appid') || null;
    return { status: 'captcha_required', captchaAppId };
  }
  if (raw.status < 200 || raw.status >= 300) {
    const detail = errorMessageFromBody(body, `HTTP ${raw.status}`);
    throw Object.assign(new Error(`发送验证码失败：${detail}`), { status: raw.status });
  }
  if (status === 'ok' || status === 'cooldown') {
    return {
      status,
      retryAfter: toOptionalNumber(body?.retry_after) ?? null,
      captchaAppId: null,
    };
  }
  throw new Error(`发送验证码返回了未知状态：${status || '空'}`);
}

export async function verifyPhone(
  sessionState: string,
  phone: string,
  code: string,
  ctx: LoginRequestContext = {},
): Promise<any> {
  const raw = await requestJson(
    '校验验证码',
    signinPath(ctx, '/phone/verify'),
    {
      method: 'POST',
      headers: signinHeaders(webBaseOf(ctx), { 'content-type': 'application/json' }),
      body: JSON.stringify({
        session_state: sessionState,
        phone,
        sms_code: code,
        skip_enterprise: true,
      }),
    },
    ctx,
  );
  return requireOk('校验验证码', raw);
}

export async function confirmPhone(
  sessionState: string,
  confirmToken: string,
  ctx: LoginRequestContext = {},
): Promise<any> {
  const raw = await requestJson(
    '确认绑定手机号',
    signinPath(ctx, '/phone/confirm'),
    {
      method: 'POST',
      headers: signinHeaders(webBaseOf(ctx), { 'content-type': 'application/json' }),
      body: JSON.stringify({
        session_state: sessionState,
        confirm_token: confirmToken,
        skip_enterprise: true,
      }),
    },
    ctx,
  );
  return requireOk('确认绑定手机号', raw);
}

/** 用一次性 ticket 换 WorkBuddy 的 access/refresh token。 */
export async function finalizePhone(
  sessionState: string,
  ticket: string,
  ctx: LoginRequestContext = {},
): Promise<LoginToken> {
  const query = new URLSearchParams({
    ticket,
    response_type: 'token',
    session_state: sessionState,
    mfa_required: 'true',
  });
  const raw = await requestJson(
    '完成登录',
    `${signinPath(ctx, '/finalize')}?${query}`,
    { method: 'GET', headers: signinHeaders(webBaseOf(ctx)) },
    ctx,
  );
  const body = requireOk('完成登录', raw);
  const token = parseToken(body);
  if (!token) {
    const detail = pickString(body?.data, 'reason')
      || pickString(body, 'reason', 'error_description')
      || errorMessageFromBody(body, '登录接口没有返回 token');
    throw new Error(`完成登录失败：${detail}`);
  }
  return token;
}
