/**
 * 把刚换到的 token 写成账号隔离目录里的 `.info` 凭据文件。
 *
 * 文件形状沿用 CodeBuddy CLI 写出的结构（account/auth/accounts），这样
 * auth-store 的读取/刷新路径与后续 `wb task` 的 CLI 都能直接复用同一份凭证；
 * 写入失败或缺少 uid 时必须明确报错，不能留下半份可用假象。
 */

import fs from 'node:fs';
import path from 'node:path';
import { accountAuthDir, ensureAccount, resolveAccountName } from '../accounts.js';
import { noteAuth } from '../accounts/index.ts';
import { loginLog } from '../log.js';
import { writeJson } from '../paths.js';
import { fetchLoginAccounts } from './client.ts';
import type { LoginToken } from './types.ts';

const CREDENTIAL_FILE = 'Tencent-Cloud.coding-copilot.info';
const SECONDS_CUTOFF = 100_000_000_000;
const FALLBACK_DOMAIN = 'www.codebuddy.cn';

interface JwtClaims {
  sub?: string;
  preferred_username?: string;
  email?: string;
  iss?: string;
  exp?: number;
  [key: string]: unknown;
}

function decodeClaims(token: string): JwtClaims | null {
  try {
    const payload = token.split('.')[1];
    if (!payload) return null;
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as JwtClaims;
  } catch {
    return null;
  }
}

function normalizeEpochMs(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n < SECONDS_CUTOFF ? n * 1000 : n;
}

function maskedPhone(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  const local = digits.length === 13 && digits.startsWith('86') ? digits.slice(2) : digits;
  if (local.length === 11) return `${local.slice(0, 3)}****${local.slice(7)}`;
  return raw;
}

function displayNameFromClaims(claims: JwtClaims | null): string {
  const username = typeof claims?.preferred_username === 'string' ? claims.preferred_username.trim() : '';
  if (username) {
    const digits = username.replace(/\D/g, '');
    return digits.length >= 11 && !/[a-zA-Z@]/.test(username) ? maskedPhone(username) : username;
  }
  const email = typeof claims?.email === 'string' ? claims.email.trim() : '';
  return email || 'WorkBuddy';
}

function domainFromClaims(claims: JwtClaims | null): string {
  const issuer = typeof claims?.iss === 'string' ? claims.iss : '';
  if (issuer) {
    try {
      const host = new URL(issuer).hostname;
      if (host) return host;
    } catch {
      /* 非法 issuer 回退到官方默认域 */
    }
  }
  return FALLBACK_DOMAIN;
}

function profileList(payload: any): any[] {
  const data = payload?.data ?? payload;
  const list = data?.allAccounts ?? data?.accounts;
  if (Array.isArray(list)) return list;
  return Array.isArray(data) ? data : [];
}

function pickProfile(accounts: any[], uid: string): any | null {
  if (!accounts.length) return null;
  if (uid) {
    const matched = accounts.find((item) => item && item.uid === uid);
    if (matched) return matched;
  }
  return accounts.find((item) => item && item.lastLogin === true) || accounts[0];
}

function pickName(profile: any): string {
  for (const key of ['nickname', 'nickName', 'name']) {
    const value = profile?.[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function pickEnterpriseId(profile: any): string {
  for (const key of ['enterpriseId', 'enterprise_id']) {
    const value = profile?.[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

export interface WriteLoginCredentialsInput {
  account: string;
  token: LoginToken;
  site?: string;
  fetchImpl?: typeof fetch;
}

export interface WriteLoginCredentialsResult {
  ok: true;
  account: string;
  uid: string;
}

export async function writeLoginCredentials({
  account,
  token,
  site,
  fetchImpl,
}: WriteLoginCredentialsInput): Promise<WriteLoginCredentialsResult> {
  const claims = decodeClaims(token.accessToken);
  let profilePayload: any = null;
  try {
    profilePayload = await fetchLoginAccounts(token.accessToken, { fetchImpl });
  } catch (error: any) {
    // 昵称/企业资料只是补充信息，失败时仍可用 JWT 里的 uid 写完凭证。
    loginLog(`login profile fetch failed: ${error?.message || error}`);
  }
  const accounts = profileList(profilePayload);
  let uid = typeof claims?.sub === 'string' ? claims.sub.trim() : '';
  if (!uid) {
    const guessed = pickProfile(accounts, '');
    if (typeof guessed?.uid === 'string') uid = guessed.uid.trim();
  }
  if (!uid) throw new Error('登录响应里没有账号 UID');

  const matched = pickProfile(accounts, uid);
  const enterpriseId = token.enterpriseId || pickEnterpriseId(matched);
  const nickname = pickName(matched) || displayNameFromClaims(claims);
  const now = Date.now();
  const expiresAt = Number.isFinite(token.expiresIn) && Number(token.expiresIn) > 0
    ? now + Number(token.expiresIn) * 1000
    : normalizeEpochMs(claims?.exp);
  const refreshExpiresAt = Number.isFinite(token.refreshExpiresIn) && Number(token.refreshExpiresIn) > 0
    ? now + Number(token.refreshExpiresIn) * 1000
    : null;

  const accountDoc = matched
    ? {
        ...matched,
        ...(enterpriseId ? { enterpriseId } : {}),
        ...(pickName(matched) ? {} : { nickname }),
      }
    : {
        uid,
        nickname,
        type: enterpriseId ? 'enterprise' : 'personal',
        ...(enterpriseId ? { enterpriseId } : {}),
      };

  const auth: Record<string, unknown> = {
    accessToken: token.accessToken,
    tokenType: 'Bearer',
    domain: domainFromClaims(claims),
    lastRefreshTime: now,
  };
  if (token.refreshToken) auth.refreshToken = token.refreshToken;
  if (Number.isFinite(token.expiresIn)) auth.expiresIn = Number(token.expiresIn);
  if (Number.isFinite(token.refreshExpiresIn)) auth.refreshExpiresIn = Number(token.refreshExpiresIn);
  if (expiresAt) auth.expiresAt = expiresAt;
  if (refreshExpiresAt) auth.refreshExpiresAt = refreshExpiresAt;
  if (enterpriseId) auth.enterpriseId = enterpriseId;

  const document = {
    account: accountDoc,
    auth,
    accounts: accounts.length ? accounts : [accountDoc],
  };

  const key = resolveAccountName(account);
  const target = path.join(accountAuthDir(key), CREDENTIAL_FILE);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  writeJson(target, document, 0o600);

  ensureAccount(key, {
    lastLoginAt: new Date(now).toISOString(),
    status: 'active',
    ...(site ? { site } : {}),
  });
  try {
    noteAuth(key, true);
  } catch {
    /* 号池未初始化时忽略 */
  }
  return { ok: true, account: key, uid };
}
