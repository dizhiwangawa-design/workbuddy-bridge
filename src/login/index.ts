/**
 * 登录域的唯一公开边界：CLI / MCP / REST 都只从这里取用登录能力。
 */

export { LoginSession, getSession, latestSession, listSessions, startLogin } from './session.ts';
export { normalizePhone, sendSmsCode, startSmsLogin, verifySmsLogin } from './sms.ts';
export type {
  HandoffStart,
  LoginRequestContext,
  LoginSessionOptions,
  LoginSessionSnapshot,
  LoginStatus,
  LoginToken,
  SmsLoginResult,
  SmsSendResult,
} from './types.ts';
