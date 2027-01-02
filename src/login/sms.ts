/**
 * 手机号验证码登录编排：创建会话 → 发码 → 校验 → 必要时确认绑定 → 换 token。
 *
 * 业务状态判定集中在 verifySmsLogin，底层请求与凭证写入复用 client/credentials，
 * 这样 CLI 与未来管理页入口共享同一套状态语义。
 */

import { confirmPhone, finalizePhone, sendPhoneSms, startPhoneLogin, verifyPhone } from './client.ts';
import { writeLoginCredentials } from './credentials.ts';
import type { LoginRequestContext, SmsLoginResult, SmsSendResult } from './types.ts';

const ONEID_HINT = '该账号需要使用企业微信 / OneID 登录，请使用二维码或浏览器登录方式';

export function normalizePhone(raw: string): string {
  const cleaned = String(raw || '').split('').filter((ch) => /[0-9+]/.test(ch)).join('');
  if (!cleaned) return '';
  return cleaned.startsWith('+') ? cleaned : `+86${cleaned}`;
}

export async function startSmsLogin(ctx: LoginRequestContext = {}): Promise<{ sessionState: string }> {
  return { sessionState: await startPhoneLogin(ctx) };
}

export async function sendSmsCode(
  sessionState: string,
  phone: string,
  ctx: LoginRequestContext = {},
): Promise<SmsSendResult> {
  const normalized = normalizePhone(phone);
  if (!normalized) throw new Error('手机号格式不正确');
  return sendPhoneSms(sessionState, normalized, ctx);
}

export interface VerifySmsLoginInput {
  account: string;
  sessionState: string;
  phone: string;
  code: string;
  site?: string;
  fetchImpl?: typeof fetch;
}

function str(source: any, key: string): string {
  const value = source?.[key];
  return typeof value === 'string' ? value.trim() : '';
}

async function finishWithTicket(
  account: string,
  sessionState: string,
  ticket: string,
  site: string | undefined,
  fetchImpl: typeof fetch | undefined,
): Promise<SmsLoginResult> {
  if (!ticket) return { ok: false, error: '登录确认没有返回 ticket' };
  const token = await finalizePhone(sessionState, ticket, { fetchImpl });
  const written = await writeLoginCredentials({ account, token, site, fetchImpl });
  return { ok: true, account: written.account };
}

export async function verifySmsLogin({
  account,
  sessionState,
  phone,
  code,
  site = 'cn',
  fetchImpl,
}: VerifySmsLoginInput): Promise<SmsLoginResult> {
  const normalized = normalizePhone(phone);
  if (!normalized) return { ok: false, error: '手机号格式不正确' };
  try {
    const verify = await verifyPhone(sessionState, normalized, String(code || '').trim(), { fetchImpl });
    const status = str(verify, 'status');
    if (status === 'confirm_bind') {
      const confirmToken = str(verify, 'confirm_token');
      if (!confirmToken) return { ok: false, error: '该手机号需要绑定确认，但上游未返回确认信息' };
      const confirmed = await confirmPhone(sessionState, confirmToken, { fetchImpl });
      const confirmedStatus = str(confirmed, 'status');
      if (confirmedStatus === 'ready_to_login') {
        return finishWithTicket(account, sessionState, str(confirmed, 'ticket'), site, fetchImpl);
      }
      if (confirmedStatus === 'oneid_required') return { ok: false, error: ONEID_HINT };
      return { ok: false, error: `绑定确认返回了未知状态：${confirmedStatus || '空'}` };
    }
    if (status === 'ready_to_login') {
      return finishWithTicket(account, sessionState, str(verify, 'ticket'), site, fetchImpl);
    }
    if (status === 'oneid_required') return { ok: false, error: ONEID_HINT };
    if (status === 'account_unavailable') {
      return { ok: false, error: str(verify, 'reason') || '账号当前不可用' };
    }
    if (status === 'register_required') {
      return { ok: false, error: '该手机号尚未注册 WorkBuddy，无法直接登录' };
    }
    return { ok: false, error: `登录返回了未知状态：${status || '空'}` };
  } catch (error: any) {
    return { ok: false, error: String(error?.message || error) };
  }
}
