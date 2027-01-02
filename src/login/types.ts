/**
 * 登录域的共享类型：只描述状态与数据形状，不做 I/O。
 */

export type LoginStatus =
  | 'starting'
  | 'waiting_scan'
  | 'authorized'
  | 'failed'
  | 'timeout'
  | 'cancelled';

export interface LoginToken {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  refreshExpiresIn?: number;
  enterpriseId?: string;
}

export interface HandoffStart {
  state: string;
  authUrl: string;
}

export interface LoginRequestContext {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** 覆盖插件登录接口基址（默认取 apiCompat.upstreamBaseUrl）。 */
  endpoint?: string;
  /** 覆盖官方网页登录基址（默认取 apiCompat.loginBaseUrl / checkinBaseUrl）。 */
  loginBaseUrl?: string;
}

export interface SmsSendResult {
  status: 'ok' | 'cooldown' | 'captcha_required';
  retryAfter?: number | null;
  captchaAppId?: string | null;
}

export interface SmsLoginResult {
  ok: boolean;
  account?: string;
  error?: string;
}

export interface LoginSessionSnapshot {
  id: string;
  account: string;
  site: string;
  status: LoginStatus;
  url: string | null;
  qrPath: string | null;
  error: string | null;
  elapsedMs: number;
  nextStep: string;
}

export interface LoginSessionOptions {
  account?: string;
  site?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  fetchImpl?: typeof fetch;
}
