/**
 * 单账号直连上游连通性探测（管理页账号卡「测试」按钮）。
 *
 * 历史实现走 dispatch.js → codebuddy CLI 子进程：在没有安装 CLI 的部署里
 * 一律报 SPAWN_FAILED。API 直连已经不需要 CLI，这里复用 OpenAI 运行时，
 * 通过注入的 acquire 把选号范围锁定为指定账号本身（不可用也不偷偷换号）。
 */
import { getApiSettings } from '../api-settings.js';
import { createOpenAIRuntime } from '../api-runtime.js';
import { readAccountCredentials } from '../auth-store.js';
import { acquire as defaultAcquire } from '../accounts/index.ts';
import { createResponsesStore } from '../responses-store.js';

function fakeReq() {
  return { headers: {}, on() {}, once() {}, off() {} };
}

function fakeRes() {
  return {
    headersSent: false,
    writable: true,
    destroyed: false,
    writableEnded: false,
    writableLength: 0,
    on() {},
    off() {},
    once() {},
    writeHead() { this.headersSent = true; return this; },
    flushHeaders() {},
    write() { return true; },
    end() { this.writableEnded = true; },
    destroy() { this.destroyed = true; },
  };
}

export interface DirectProbeResult {
  ok: boolean;
  account: string;
  durationMs: number;
  code: string;
  error?: string;
  direct: true;
}

export async function probeDirectAccount(accountName: string, deps: { runtime?: any; config?: any } = {}): Promise<DirectProbeResult> {
  const startedAt = Date.now();
  const target = String(accountName || '').trim();
  if (!target) {
    return { ok: false, account: target, durationMs: 0, code: 'INVALID_ACCOUNT', error: '缺少账号名', direct: true };
  }
  const cred = readAccountCredentials(target);
  if (!cred.ok) {
    return {
      ok: false,
      account: target,
      durationMs: Date.now() - startedAt,
      code: 'AUTH_REQUIRED',
      error: cred.reason || '账号未登录，请先完成官方授权登录',
      direct: true,
    };
  }

  const config = deps.config || getApiSettings();
  // 只占用 target 本身：若目标账号并发已满/冷却/停用，返回失败原因而不是换号。
  const acquireForTarget = Object.assign(
    () => defaultAcquire.forAccount(target),
    {
      forAccount: (_account: string, opts?: { model?: string }) =>
        defaultAcquire.forAccount(target, { model: opts?.model }),
    },
  );
  const runtime = deps.runtime || createOpenAIRuntime({
    acquire: acquireForTarget,
    cancelPersistence: createResponsesStore(),
  });
  try {
    const result = await runtime.chatWithCancellation({
      req: fakeReq(),
      res: fakeRes(),
      body: {
        model: config.defaultModel || 'deepseek-v4.1-flash',
        max_tokens: 16,
        stream: false,
        messages: [{ role: 'user', content: 'Reply with exactly: ok' }],
      },
      config: { ...config, enabled: true, openai: true },
    });
    const durationMs = Date.now() - startedAt;
    if (result && result.ok) {
      return { ok: true, account: target, durationMs, code: 'OK', direct: true };
    }
    const err = (result && result.error) || {};
    return {
      ok: false,
      account: target,
      durationMs,
      code: err.code || 'UPSTREAM_ERROR',
      error: String(err.message || '上游请求失败'),
      direct: true,
    };
  } catch (error: any) {
    return {
      ok: false,
      account: target,
      durationMs: Date.now() - startedAt,
      code: error?.code || 'UPSTREAM_ERROR',
      error: String(error?.message || error),
      direct: true,
    };
  }
}
