/**
 * Responses WebSocket 会话：一条连接上串行执行 response.create。
 *
 * 这里只做会话编排：替换旧响应前必须先让旧租约结算，超时则关连接；命令串行排队，
 * 取消走 attempt.cancel 而不是直接 abort，保证号池记账与终态事件都不丢。
 * 上游采样与流式交付仍由 setupAttempt 负责，通过依赖注入传入——这样本模块不依赖
 * api-responses.js，也不会形成环。
 */

import { withClientKeyAttribution } from '../api-attribution.js';
import { warn } from '../log.js';
import { withTimeout } from '../stream-control.js';
import { runtimeError } from './errors.ts';

export interface WsSessionDeps {
  setupAttempt: (args: any) => Promise<any>;
  /** 选号并占位；返回租约，结算由 setupAttempt 里的 release 完成。 */
  acquire: (input: { exclude?: string[]; model?: string }) => {
    lease: any;
    reason?: string;
    retryAt?: number;
  };
  loadHistory: (id: any, persistence: any) => Promise<{ messages: any[]; prior: any[] }>;
  prepareRequest: (body: any, options: any) => any;
  cancelWaitMs: number;
}

/**
 * WebSocket 的会话范围。
 *
 * 这里拿不到握手请求头（http.js 只把 { ws, send, config, clientKey } 交给会话），
 * 所以只能取 API key 这个**客户端级**身份：它跨连接不变，重连之后仍能和旧绑定
 * 对上；同一个 key 的两条连接指向同一段对话，也正合 previous_response_id 的语义。
 * 前缀 ws: 保证 WS 范围永远不会碰巧等于某个 HTTP 的 session_id。
 * 没有 key（未启用鉴权）时返回空串，走"空范围"兼容路径：不伪造一个范围出来。
 */
function wsSessionScope(clientKey: any): string {
  const id = String(clientKey?.id || clientKey?.name || '').trim();
  return id ? 'ws:' + id : '';
}

export function createWsSessionFactory({
  setupAttempt,
  acquire,
  loadHistory,
  prepareRequest,
  cancelWaitMs,
}: WsSessionDeps) {
  return function wsSession({ ws = null, send, config, onResponse, clientKey = null }: any) {
    let controller: AbortController | null = null;
    let attempt: any = null;
    let running: any = null;
    let closed = false;
    let parent: Promise<any> = Promise.resolve();
    // 一条连接一个范围：同一条 WS 连接内的多个命令共享它。
    const scope = wsSessionScope(clientKey);

    async function waitForAttempt(): Promise<boolean> {
      if (!running) return true;
      try {
        await withTimeout(running, cancelWaitMs, 'WS response cancellation timed out');
        return true;
      } catch (error: any) {
        warn(`WS response cancellation did not settle: ${error.message}`);
        return false;
      }
    }

    async function interrupt(reason = 'response.interrupt', kind = 'interrupt'): Promise<boolean> {
      const hasActiveRequest = Boolean(controller || attempt || running);
      const cancellation = attempt?.cancel(kind, runtimeError(
        String(reason),
        kind === 'backpressure' ? 'BACKPRESSURE_OVERFLOW' : 'CANCELED',
      ));
      // Signal setup before the attempt exists as well as the active request.
      // Cancel first so abort listeners observe the precise cancellation kind.
      if (hasActiveRequest) {
        controller?.abort({ cancelKind: kind, message: String(reason) });
      }
      void cancellation;
      const settled = await waitForAttempt();
      if (settled && !running) controller = null;
      return settled;
    }

    async function executeCommand(command: any): Promise<void> {
      if (closed) return;
      if (running && !(await interrupt('replaced response'))) {
        closed = true;
        send({
          type: 'error',
          error: {
            code: 'cancellation_timeout',
            message: 'previous response cancellation did not settle',
          },
        });
        ws?.close?.(1011, 'cancellation timeout');
        return;
      }
      controller = new AbortController();
      let history;
      try {
        history = await loadHistory(command.previous_response_id, config.responsesPersistence);
      } catch (error: any) {
        send({ type: 'error', error: { code: error.code || 'invalid_request', message: error.message } });
        return;
      }
      if (closed) return;
      let prepared;
      try {
        prepared = prepareRequest(command, {
          config,
          history: history.messages,
          websocket: true,
        });
      } catch (error: any) {
        send({ type: 'error', error: { code: error.code || 'invalid_request', message: error.message } });
        return;
      }
      const picked = acquire({ exclude: [], model: prepared.model });
      if (!picked.lease) {
        send({
          type: 'error',
          error: {
            code: 'POOL_EMPTY',
            message: picked.reason ? `号池没有可用账号（${picked.reason}）` : '号池没有可用账号',
          },
        });
        return;
      }
      let current;
      try {
        current = await setupAttempt({
          body: command,
          config,
          lease: picked.lease,
          prepared,
          previousResponseId: command.previous_response_id || null,
          prior: history.prior,
          history: history.messages,
          clientKey,
          transport: 'ws',
          // 交给回合域的会话范围：WS 上没有 req，回合键不能只由文本决定，
          // 否则同首句的两个连接会撞进同一个回合。
          scope,
          interruptSignal: controller.signal,
          sendWs: send,
          onDone: (result: any) => onResponse?.(result),
        });
      } catch (error: any) {
        picked.lease.release(withClientKeyAttribution({
          ok: false,
          code: error?.code || 'SETUP_ERROR',
          error: error?.message || 'Responses WebSocket setup failed',
          durationMs: 0,
          meta: { model: prepared.model, usage: {} },
        }, clientKey, 'openai_responses'));
        throw error;
      }
      attempt = current;
      const currentRun = current.run();
      running = currentRun.then((result: any) => {
        if (running === settled) running = null;
        if (attempt === current) attempt = null;
        return result;
      }).catch((error: any) => {
        send({ type: 'error', error: { code: error.code || 'internal_error', message: error.message } });
        if (running === settled) running = null;
        if (attempt === current) attempt = null;
      });
      const settled = running;
      await running;
    }

    function enqueue(command: any): Promise<any> {
      const next = parent.then(() => executeCommand(command)).catch((error: any) => {
        if (!closed) send({
          type: 'error',
          error: { code: error.code || 'internal_error', message: error.message },
        });
      });
      parent = next;
      return next;
    }

    return {
      create(command: any) {
        if (closed) return;
        if (!command || typeof command !== 'object') {
          send({ type: 'error', error: { code: 'invalid_command', message: 'JSON object required' } });
          return;
        }
        const type = command.type || 'response.create';
        if (type !== 'response.create') {
          send({ type: 'error', error: { code: 'unsupported_command', message: `unknown command ${type}` } });
          return;
        }
        void interrupt('replaced response').then((settled) => {
          if (!settled) {
            closed = true;
            send({
              type: 'error',
              error: {
                code: 'cancellation_timeout',
                message: 'previous response cancellation did not settle',
              },
            });
            ws?.close?.(1011, 'cancellation timeout');
            return;
          }
          return enqueue(command);
        }).catch((error: any) => {
          send({
            type: 'error',
            error: { code: error.code || 'internal_error', message: error.message },
          });
        });
      },
      interrupt() {
        void interrupt().then((settled) => {
          if (!settled) {
            closed = true;
            send({
              type: 'error',
              error: {
                code: 'cancellation_timeout',
                message: 'response cancellation did not settle',
              },
            });
            ws?.close?.(1011, 'cancellation timeout');
          }
        });
      },
      async close(info: any = {}) {
        closed = true;
        if (info.kind === 'heartbeat_timeout' && attempt?.fail) {
          const failure = runtimeError(
            'WebSocket heartbeat timed out',
            'WEB_SOCKET_HEARTBEAT_TIMEOUT',
            { status: 504 },
          );
          await attempt.fail('heartbeat_timeout', failure);
          await waitForAttempt();
          if (!running) controller = null;
          return;
        }
        const kind = info.kind === 'peer_close' ? 'ws_close' : 'network_disconnect';
        await interrupt('ws close', kind);
      },
    };
  };
}
