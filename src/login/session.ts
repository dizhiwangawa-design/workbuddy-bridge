/**
 * 网页登录会话：只负责一次外部登录的状态机与生命周期，不启动任何子进程。
 *
 * 申请 authUrl 后轮询官方 token 接口；拿到 token 就写入账号隔离目录并进入
 * authorized。会话状态（starting / waiting_scan / authorized / failed / timeout /
 * cancelled）是给登录页、CLI 与 MCP 工具共用的唯一事实来源。
 */

import { EventEmitter } from 'node:events';
import path from 'node:path';
import { ensureAccount, resolveAccountName } from '../accounts.js';
import { loginLog } from '../log.js';
import { BRIDGE_HOME, ensureDir } from '../paths.js';
import { pngFile } from '../qr.js';
import { pollHandoff, startHandoff } from './client.ts';
import { writeLoginCredentials } from './credentials.ts';
import type {
  LoginSessionOptions,
  LoginSessionSnapshot,
  LoginStatus,
  LoginToken,
} from './types.ts';

const TERMINAL_STATUSES: LoginStatus[] = ['authorized', 'failed', 'timeout', 'cancelled'];
let counter = 0;

export class LoginSession extends EventEmitter {
  id: string;
  account: string;
  site: string;
  timeoutMs: number;
  pollIntervalMs: number;
  fetchImpl?: typeof fetch;
  status: LoginStatus;
  url: string | null;
  qrPath: string | null;
  error: string | null;
  createdAt: number;
  startedAt: number;
  finishedAt: number | null;
  state: string | null;
  lastPollError: string | null;
  pollTimer: ReturnType<typeof setInterval> | null;
  deadlineTimer: ReturnType<typeof setTimeout> | null;
  polling: boolean;

  constructor(opts: LoginSessionOptions = {}) {
    super();
    this.id = `login-${Date.now()}-${++counter}`;
    this.account = resolveAccountName(opts.account);
    this.site = opts.site || 'cn';
    this.timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 300000;
    this.pollIntervalMs = Number(opts.pollIntervalMs) > 0 ? Number(opts.pollIntervalMs) : 1500;
    this.fetchImpl = opts.fetchImpl;
    this.status = 'starting';
    this.url = null;
    this.qrPath = null;
    this.error = null;
    this.createdAt = Date.now();
    this.startedAt = this.createdAt;
    this.finishedAt = null;
    this.state = null;
    this.lastPollError = null;
    this.pollTimer = null;
    this.deadlineTimer = null;
    this.polling = false;
  }

  snapshot(): LoginSessionSnapshot {
    return {
      id: this.id,
      account: this.account,
      site: this.site,
      status: this.status,
      url: this.url,
      qrPath: this.qrPath,
      error: this.error,
      elapsedMs: (this.finishedAt || Date.now()) - this.startedAt,
      nextStep: this.nextStep(),
    };
  }

  nextStep(): string {
    switch (this.status) {
      case 'starting':
        return '正在向 WorkBuddy 申请登录链接…';
      case 'waiting_scan':
        return '用手机扫码，或打开链接在官方登录页输入手机号验证码；完成后状态会自动变成 authorized';
      case 'authorized':
        return '已完成，可以直接调用 workbuddy_task';
      case 'failed':
        return '查看下方错误详情后重新发起登录';
      case 'timeout':
        return '登录链接已过期，请重新发起登录';
      case 'cancelled':
        return '已取消';
      default:
        return '';
    }
  }

  isTerminal(): boolean {
    return TERMINAL_STATUSES.includes(this.status);
  }

  setStatus(status: LoginStatus, error: string | null = null): void {
    this.status = status;
    this.error = error;
    loginLog(`[${this.id}] status=${status}${this.url ? ' url-set' : ''}${error ? ' err=' + error : ''}`);
    this.emit('update', this.snapshot());
    if (this.isTerminal()) {
      this.finishedAt = Date.now();
      this.cleanup();
      this.emit('done', this.snapshot());
    }
  }

  async start(): Promise<this> {
    ensureAccount(this.account);
    this.deadlineTimer = setTimeout(() => {
      if (this.isTerminal()) return;
      const suffix = this.lastPollError ? `（最近错误：${this.lastPollError}）` : '';
      this.setStatus(
        'timeout',
        `登录超时（${Math.round(this.timeoutMs / 1000)}s）。登录链接可能已过期，重新执行即可${suffix}`,
      );
    }, this.timeoutMs);
    this.deadlineTimer.unref?.();

    try {
      const started = await startHandoff({ fetchImpl: this.fetchImpl });
      if (this.isTerminal()) return this;
      this.state = started.state;
      this.url = started.authUrl;
      try {
        const dir = ensureDir(path.join(BRIDGE_HOME, 'login'));
        this.qrPath = path.join(dir, `${this.id}.png`);
        // 二维码落盘失败不影响登录：页面/终端仍然能拿到链接。
        pngFile(this.qrPath, this.url).catch(() => {});
      } catch {
        /* 忽略落盘异常 */
      }
      this.setStatus('waiting_scan');
      this.startPolling();
    } catch (error: any) {
      if (this.isTerminal()) return this;
      this.setStatus('failed', String(error?.message || error));
    }
    return this;
  }

  startPolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      void this.poll();
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  async poll(): Promise<void> {
    if (this.isTerminal() || this.polling || !this.state) return;
    this.polling = true;
    try {
      const token = await pollHandoff(this.state, { fetchImpl: this.fetchImpl });
      if (token && !this.isTerminal()) await this.complete(token);
    } catch (error: any) {
      this.lastPollError = String(error?.message || error);
      const status = Number(error?.status);
      const fatal = error?.fatal === true || (status >= 400 && status < 500);
      if (fatal && !this.isTerminal()) {
        this.setStatus('failed', this.lastPollError);
      } else if (!this.isTerminal()) {
        loginLog(`[${this.id}] poll retry: ${this.lastPollError}`);
      }
    } finally {
      this.polling = false;
    }
  }

  async complete(token: LoginToken): Promise<void> {
    try {
      await writeLoginCredentials({
        account: this.account,
        token,
        site: this.site,
        fetchImpl: this.fetchImpl,
      });
      if (!this.isTerminal()) this.setStatus('authorized');
    } catch (error: any) {
      if (!this.isTerminal()) {
        this.setStatus('failed', `保存登录凭证失败：${error?.message || error}`);
      }
    }
  }

  cancel(): LoginSessionSnapshot {
    if (!this.isTerminal()) this.setStatus('cancelled', '已取消');
    return this.snapshot();
  }

  cleanup(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.deadlineTimer) {
      clearTimeout(this.deadlineTimer);
      this.deadlineTimer = null;
    }
  }

  wait(): Promise<LoginSessionSnapshot> {
    if (this.isTerminal()) return Promise.resolve(this.snapshot());
    return new Promise((resolve) => {
      this.once('done', (snap: LoginSessionSnapshot) => resolve(snap));
    });
  }
}

const sessions = new Map<string, LoginSession>();

export async function startLogin(opts: LoginSessionOptions = {}): Promise<LoginSession> {
  const session = new LoginSession(opts);
  sessions.set(session.id, session);
  session.on('done', () => {
    // 保留 30 分钟供 MCP 工具与页面查询状态，之后清理。
    setTimeout(() => sessions.delete(session.id), 30 * 60 * 1000).unref?.();
  });
  await session.start();
  return session;
}

export function getSession(id: string): LoginSession | null {
  return sessions.get(id) || null;
}

export function latestSession(): LoginSession | null {
  const all = [...sessions.values()].sort((a, b) => b.createdAt - a.createdAt);
  return all[0] || null;
}

export function listSessions(): LoginSessionSnapshot[] {
  return [...sessions.values()].map((s) => s.snapshot());
}
