import { randomUUID } from 'node:crypto';
import {
  anthropicToOpenAI,
  conservativeTokenEstimate,
  createAnthropicEncoder,
  normalizeAnthropicRequest,
} from './protocols/anthropic.js';
import {
  mapModelCatalogue,
  prepareOpenAIRequest,
  toOpenAIResponse,
} from './protocols/openai.js';
import {
  arbitrateToolCalls,
  createStructuredToolAssembler,
} from './protocols/normalize.js';
import {
  createDsmlScanner,
  structuredToolArgumentLimit,
} from './tool-calls.js';
import {
  anthropicHasToolLoop,
  chatHasToolLoop,
  continuationNudgeApplies,
  continuationNudgeMode,
} from './continuation-nudge.js';
// 「回合被截停」的判定与续跑工具：判定谓词、续跑指令、调用去重与 usage 合并
// 都归它管（纯函数，网络与状态机留在本文件里）。
import {
  CONTINUATION_RETRY_PROMPT,
  continuationRetryEnabled,
  mergeToolCalls,
  mergeUsage,
  shouldContinueTurn,
  stallDiagnostic,
} from './continuation-retry.js';
import { createSseParser, encodeSseEvent } from './sse.js';
import { ApiError, sendApiError } from './api-errors.js';
import { withClientKeyAttribution } from './api-attribution.js';
import { resetAtFromResponse } from './rate-limit.js';
import {
  readAccountCredentials,
  refreshAccountCredentials,
} from './auth-store.js';
import {
  acquire as acquireLeaseDefault,
  beginLease,
  beginTask,
  createLeaseAcquirer,
  endTask,
  loadPool,
  markPoolDirty,
  pickAccount,
  waitForBusyAccount,
} from './pool.js';
import { recordContinuation } from './stats.js';
import { createUpstreamClient } from './upstream-client.js';
import { debug, warn } from './log.js';
import {
  HARD_WRITE_BYTES,
  PRODUCTION_KEEPALIVE_MS,
  UPSTREAM_LENGTH_LIMIT,
  canWriteHttp,
  createHttpEventWriter,
  createTextCache,
  isWriteError,
  withTimeout,
} from './stream-control.js';
import { createDeadLetter, createResponsesStore } from './responses-store.js';
import { createChatEncoder } from './protocols/openai.js';
import { applyEffortToBody } from './reasoning-effort.js';

const ANTHROPIC_ESTIMATOR = 'wb-conservative-v1';
const PING_INTERVAL_MS = PRODUCTION_KEEPALIVE_MS;

/** The runtime keeps the production interval unless a test fixture explicitly replaces it. */
export function effectiveKeepaliveMs(injected) {
  return injected === undefined || injected === null ? PING_INTERVAL_MS : Number(injected);
}

class RuntimeFailure extends Error {
  constructor(message, {
    status = 502,
    type = 'api_error',
    code = 'upstream_error',
    retryable = false,
    usage = null,
  } = {}) {
    super(message);
    this.status = status;
    this.type = type;
    this.code = code;
    this.retryable = retryable;
    this.usage = usage;
  }
}

class TimeoutFailure extends RuntimeFailure {
  constructor(kind, message) {
    super(message, {
      status: 504,
      type: 'api_error',
      code: `${kind}_timeout`,
      retryable: false,
    });
    this.timeoutKind = kind;
  }
}

function clientWriteFailure(error) {
  if (error instanceof RuntimeFailure) return error;
  return new RuntimeFailure('client response write failed', {
    code: 'ABORTED',
    retryable: false,
  });
}

function createRuntimeTextCache({ hardBytes = HARD_WRITE_BYTES } = {}) {
  return createTextCache({
    // Keep the complete successful output only up to the same hard bound as
    // the socket queue. This prevents a fast reader from receiving deltas that
    // disappear from the terminal response while still bounding memory.
    maxBytes: Math.max(1, Number(hardBytes) || HARD_WRITE_BYTES),
    retain: 'error',
  });
}

function appendRuntimeText(cache, delta) {
  try {
    cache.append(delta);
  } catch (error) {
    throw new RuntimeFailure(error.message, {
      status: 502,
      type: 'api_error',
      code: error.code || 'OUTPUT_TOO_LARGE',
      retryable: false,
    });
  }
}

function structuredRuntimeFailure(error) {
  if (error instanceof RuntimeFailure) return error;
  return new RuntimeFailure(error?.message || 'structured tool arguments are invalid', {
    status: 502,
    type: 'api_error',
    code: error?.code || 'UPSTREAM_INVALID_TOOL_CALL',
    retryable: false,
  });
}

/**
 * 记一次「回合被截停」的计数：cut（判定为截停）/ retried（真的又发了一轮）/
 * rescued（续跑真的拿到了工具调用）。
 *
 * 与 api-responses.js 同一套三个数：没有 rescued/retried 这个比值，就无从判断
 * 续跑到底救了谁。计数失败绝不能影响请求本身，所以整段吞掉异常。
 */
function countContinuation(poolLoader, delta) {
  try {
    recordContinuation(poolLoader(), delta);
    markPoolDirty();
  } catch (error) {
    debug(`continuation counter failed: ${error.message}`);
  }
}

function sendJson(res, status, body, headers = {}) {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(JSON.stringify(body));
}

function sendSseEvents(res, events) {
  if (res.writableEnded || res.destroyed) return;
  for (const event of events) {
    res.write(encodeSseEvent(event.type, event.data));
  }
}

function mapStopReason(finishReason, hasTools, canceled = false) {
  if (canceled) return 'canceled';
  if (hasTools) return 'tool_use';
  if (finishReason === 'length') return 'max_tokens';
  if (finishReason === 'refusal' || finishReason === 'content_filter') return 'refusal';
  return 'end_turn';
}

function textDelta(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((item) => {
      if (typeof item === 'string') return item;
      if (item?.type === 'text' && typeof item.text === 'string') return item.text;
      return '';
    })
    .join('');
}

function usageFromChunk(chunk, usage) {
  const source = chunk?.usage || chunk?.message?.usage;
  if (!source) return usage;
  const reasoning = source.completion_tokens_details?.reasoning_tokens
    ?? source.reasoning_tokens
    ?? usage.reasoningTokens
    ?? 0;
  // 上游把 prompt 缓存命中放在两个位置之一；缓存读与写入是 Anthropic 的原生字段。
  const cacheRead = source.prompt_cache_hit_tokens
    ?? source.prompt_tokens_details?.cached_tokens
    ?? source.cache_read_input_tokens
    ?? usage.cacheReadTokens
    ?? 0;
  const cacheWrite = source.prompt_cache_write_tokens
    ?? source.cache_creation_input_tokens
    ?? usage.cacheWriteTokens
    ?? 0;
  return {
    inputTokens: Number(source.prompt_tokens ?? source.input_tokens ?? usage.inputTokens ?? 0),
    outputTokens: Number(source.completion_tokens ?? source.output_tokens ?? usage.outputTokens ?? 0),
    reasoningTokens: Math.max(0, Number(reasoning) || 0),
    cacheReadTokens: Math.max(0, Number(cacheRead) || 0),
    cacheWriteTokens: Math.max(0, Number(cacheWrite) || 0),
  };
}

/**
 * 把内部驼峰 usage 抹成 mergeUsage 认识的蛇形键。
 *
 * mergeUsage 的签名是固定的纯函数（用 `prompt_tokens` 等 OpenAI 口径），而本文件
 * 一路用 `inputTokens`/`outputTokens`。转换只放在调用点，不动它的签名。
 */
function anthropicUsageForMerge(usage) {
  return {
    prompt_tokens: Number(usage?.inputTokens) || 0,
    completion_tokens: Number(usage?.outputTokens) || 0,
    reasoning_tokens: Number(usage?.reasoningTokens) || 0,
    cached_tokens: Number(usage?.cacheReadTokens) || 0,
  };
}

/**
 * 合并续跑两轮的 usage 再转回内部驼峰形状。
 *
 * 输入侧取两轮较大值、输出侧相加，口径由 mergeUsage 决定（见它的注释）：第二轮
 * 把全部上下文重发了一遍，把两次输入相加会凭空占掉一倍上下文窗口。缓存写入
 * 同样是输入侧的一部分，同口径取较大值。
 */
function mergeAnthropicUsage(first, second) {
  const merged = mergeUsage(
    anthropicUsageForMerge(first),
    anthropicUsageForMerge(second),
  );
  return {
    inputTokens: merged.prompt_tokens,
    outputTokens: merged.completion_tokens,
    reasoningTokens: merged.reasoning_tokens,
    cacheReadTokens: merged.cached_tokens,
    cacheWriteTokens: Math.max(
      Number(first?.cacheWriteTokens) || 0,
      Number(second?.cacheWriteTokens) || 0,
    ),
  };
}

const RETRY_STATUS = new Set([401, 402, 403, 429, 500, 502, 503, 504]);

function upstreamError(status, detail = '') {
  if (detail) debug(`WorkBuddy upstream HTTP ${status}: ${String(detail).slice(0, 500)}`);
  if (status === 401) {
    return new RuntimeFailure('WorkBuddy account authorization failed', {
      status: 401,
      type: 'authentication_error',
      code: 'AUTH_REQUIRED',
      retryable: true,
    });
  }
  if (status === 429) {
    return new RuntimeFailure('WorkBuddy upstream rate limit or quota exceeded (429)', {
      status: 429,
      type: 'rate_limit_error',
      code: 'RATE_LIMITED',
      retryable: true,
    });
  }
  if (status === 402 || status === 403) {
    return new RuntimeFailure(`WorkBuddy upstream forbidden or quota exhausted (${status})`, {
      status,
      type: status === 402 ? 'insufficient_quota' : 'permission_error',
      code: 'RATE_LIMITED',
      retryable: true,
    });
  }
  if (status >= 500 || RETRY_STATUS.has(status)) {
    return new RuntimeFailure(`WorkBuddy upstream HTTP ${status}`, {
      status: 502,
      type: 'api_error',
      code: 'UPSTREAM_ERROR',
      retryable: true,
    });
  }
  return new RuntimeFailure(`WorkBuddy upstream HTTP ${status}`, {
    status: status === 400 ? 400 : 502,
    type: status === 400 ? 'invalid_request_error' : 'api_error',
    code: 'UPSTREAM_ERROR',
    retryable: false,
  });
}

/**
 * 还有没有别的号能接这个模型。
 *
 * 单号部署下 429 换号就是原地重试：同一个号刚被打上冷却，pick 只会返回空，
 * 循环白跑一轮再把同样的错误抛出去。这里提前判定，省掉那次无用重试。
 */
function hasAnotherAccount(tried, model) {
  return Boolean(pickAccount({ exclude: tried, model })?.name);
}

/**
 * 429 会带「什么时候能再来」。把这句解析成 resetAt 挂在失败对象上，
 * endTask 会用它打冷却：按上游给的时刻等，而不是拿指数退避去猜。
 */
function withResetHint(failure, headers, detail = '') {
  const resetAt = resetAtFromResponse(headers, detail);
  if (resetAt) failure.resetAt = resetAt;
  return failure;
}

async function upstreamErrorDetail(response) {
  try {
    const raw = await response.text();
    if (!raw || raw.length > 16 * 1024) return '';
    try {
      const document = JSON.parse(raw);
      const value = document?.error?.message
        || document?.msg
        || document?.message
        || document?.error?.code
        || document?.code
        || document?.displayMsg?.zh;
      return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
    } catch {
      return '';
    }
  } catch {
    return '';
  }
}

function anthropicErrorBody(error) {
  return {
    type: 'error',
    error: {
      type: error.type || 'api_error',
      message: error.message || 'internal error',
    },
  };
}

function streamHeaders() {
  return {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  };
}

function normalizeBody(body, config, headers = null) {
  if (body?.stream === true && config.streaming === false) {
    throw new ApiError(400, 'streaming is disabled', { code: 'streaming_disabled' });
  }
  const candidate = {
    ...body,
    model: body?.model || config.defaultModel,
  };
  const converted = anthropicToOpenAI(candidate, {
    continuationNudge: continuationNudgeApplies({
      mode: continuationNudgeMode(config),
      headers,
      body,
      hasToolLoop: anthropicHasToolLoop(body),
    }),
    classifierModel: config.classifierModel,
  });
  for (const warning of converted.warnings) {
    warn(
      `Anthropic request warning: ${warning.code}`
      + (Number.isInteger(warning.messageIndex)
        ? ` at messages[${warning.messageIndex}]`
        : ''),
    );
  }
  if (converted.normalized.tools.length && !config.tools) {
    throw new ApiError(400, 'tool support is disabled', {
      code: 'tools_disabled',
    });
  }
  return {
    ...converted,
    // 分类器改写模型后，requestBody.model 与出站 body 同步，保证选号、目录与上游请求一致。
    requestBody: { ...candidate, model: converted.normalized.model ?? candidate.model },
    isClassifierRequest: Boolean(converted.normalized.isClassifierRequest),
    stream: body?.stream === true,
  };
}

export function estimateAnthropicInputTokens(body) {
  return conservativeTokenEstimate(body);
}

export function createAnthropicRuntime({
  upstreamClient = createUpstreamClient(),
  reasoningCatalogue = null,
  logWarn = warn,
  readCredentials = readAccountCredentials,
  acquire = acquireLeaseDefault,
  pick = pickAccount,
  begin = beginTask,
  end = endTask,
  poolLoader = loadPool,
  now = Date.now,
  keepaliveMs: injectedKeepaliveMs,
  softBytes,
  hardBytes,
  cancelPersistence = createResponsesStore({ now }),
} = {}) {
  const keepaliveMs = effectiveKeepaliveMs(injectedKeepaliveMs);
  // 新路径统一走租约；测试注入旧的 pick/begin/end 时用适配层包一层。
  const acquireAccount = acquire !== acquireLeaseDefault
    ? acquire
    : ((pick !== pickAccount || begin !== beginTask || end !== endTask)
      ? createLeaseAcquirer({ pick, begin, end })
      : acquireLeaseDefault);

  /**
   * 探针第二轮是同一账号的独立计费请求，记账来源必须与第一轮相同。
   *
   * 注入 pick/begin/end 或自建 acquire 时走它的 forAccount，占位/结算才仍然落在
   * 注入的 begin/end 上；若这里直接 beginLease，就会绕过注入，把默认号池额外记
   * 一次账。老的自定义 acquire 是纯函数、没有 forAccount，只能退化为默认租约：
   * 差别只是本进程多记一笔，不值得让一次连通性测试失败，所以只记日志不抛错。
   */
  function acquireProbeContinuationLease(account, model) {
    if (typeof acquireAccount.forAccount === 'function') {
      return acquireAccount.forAccount(account, { model });
    }
    debug('anthropic probe: acquire 未提供 forAccount，第二轮退化为默认租约（' + account + '）');
    return { lease: beginLease(account, { model }) };
  }

  async function executeAttempt({
    req,
    res,
    body,
    config,
    stream,
    lease,
    clientKey = null,
    interruptSignal = null,
  }) {
    const account = lease.account;
    const requestId = `msg_${randomUUID()}`;
    // body 是 normalizeBody 的返回值，同时挂着 outbound body 与 requestBody 两份请求体；
    // 整个信封序列化会把同一份请求体算两遍，估算值虚高。只估真正发出去的那一份。
    const inputEstimate = estimateAnthropicInputTokens(body.body);
    const controller = new AbortController();
    let reader = null;
    let readerDone = false;
    let timeoutKind = null;
    let firstByteTimer = null;
    let idleTimer = null;
    let totalTimer = null;
    let graceTimer = null;
    let pingTimer = null;
    let downstreamStarted = false;
    let responseEnded = false;
    let cancelKind = null;
    let cancelReason = null;
    let cancelPersisted = false;
    let cancelPersistenceResult = null;
    let cancelPromise = null;
    let leaseReleased = false;
    const visibleText = createRuntimeTextCache({ hardBytes });
    const reasoningText = createRuntimeTextCache({ hardBytes });
    let dsmlCalls = [];
    let structured;
    let scanner;
    let encoder;
    let usage = { inputTokens: inputEstimate, outputTokens: 0 };
    // 已经续跑过的次数。上限由 shouldContinueTurn 的 maxRetries 管，这里只记次数。
    let continuationCount = 0;
    let warnedThinkingWhileDisabled = false;
    // 首个「可见」增量的时刻（正文或推理，非空）。decode 窗口从这里算起，
    // 与 dsh 的 t_firstToken 同口径；工具调用本身也算可见内容。
    let firstVisibleAt = 0;
    const markVisible = () => { if (!firstVisibleAt) firstVisibleAt = now(); };
    // 推理通道单独一把扫描器：模型常把工具调用写进思考里，那条通道以前不过扫描器，
    // 于是原始标记既泄漏给客户端，又少执行一次本该发生的调用。
    // 续跑的第二轮会整把重建（见 resetResponseRound），所以是 let。
    let reasoningScanner = createDsmlScanner({ maxBufferBytes: config.dsmlMaxBufferBytes });
    let finishReason = null;
    let sawDone = false;
    let leaseResult = {
      ok: false,
      code: 'ABORTED',
      error: 'client disconnected',
      durationMs: 0,
    };
    const startedAt = now();
    const pendingWrites = [];
    const writer = stream
      ? createHttpEventWriter(res, {
          protocol: 'anthropic',
          softBytes,
          hardBytes,
          onOverflow: (error) => terminate('backpressure', error),
          onWriteFailure: (error) => {
            if (!responseEnded) terminate('client', clientWriteFailure(error));
          },
        })
      : null;

    function releaseLease(result) {
      if (leaseReleased) return;
      leaseReleased = true;
      lease.release(withClientKeyAttribution(result, clientKey, 'anthropic'));
    }

    function write(events) {
      if (!stream || !events.length || responseEnded) return false;
      return writer.writeEvents(events);
    }

    function ensureStarted({ allowCanceled = false } = {}) {
      if (downstreamStarted) return;
      if (!stream || responseEnded || (cancelKind && !allowCanceled)) return;
      if (!canWriteHttp(res)) {
        terminate('client', clientWriteFailure());
        return;
      }
      try {
        res.writeHead(200, streamHeaders());
        res.flushHeaders?.();
      } catch (error) {
        terminate('client', clientWriteFailure(error));
        return;
      }
      downstreamStarted = true;
      encoder = createAnthropicEncoder({
        id: requestId,
        model: body.model,
        inputTokens: inputEstimate,
        thinkingEnabled: body.normalized.thinkingEnabled,
      });
      write(encoder.start());
      if (writer?.failed || writer?.ended || cancelKind) return;
      pingTimer = setInterval(() => write(encoder.ping()), keepaliveMs);
      pingTimer.unref?.();
    }

    function closeWriter(error = null) {
      if (!writer) return true;
      if (writer.failed) {
        writer.fail(error || writer.failed);
        return false;
      }
      if (writer.ended) return true;
      if (!writer.end()) {
        writer.fail(error || clientWriteFailure());
        return false;
      }
      return true;
    }

    function stopTimers() {
      clearTimeout(firstByteTimer);
      clearTimeout(idleTimer);
      clearTimeout(totalTimer);
      clearTimeout(graceTimer);
      clearInterval(pingTimer);
    }

    function terminate(kind, error) {
      if (timeoutKind) return;
      timeoutKind = kind;
      if (['interrupt', 'client', 'backpressure'].includes(kind)) cancelKind = kind;
      if (kind === 'client' && !cancelReason) cancelReason = 'network_disconnect';
      const reason = error || new TimeoutFailure(
        kind,
        kind === 'first_byte'
          ? 'upstream first byte timed out'
          : kind === 'idle'
            ? 'upstream stream became idle'
            : kind === 'total'
              ? 'upstream request exceeded the total timeout'
              : 'upstream finish grace expired',
      );
      if (reader && !readerDone) {
        readerDone = true;
        pendingWrites.push(Promise.resolve(reader.cancel(reason)).catch(() => {}));
      }
      controller.abort(reason);
      if (['interrupt', 'client', 'backpressure'].includes(kind)) {
        releaseLease({
          ok: false,
          code: kind === 'backpressure' ? 'BACKPRESSURE_OVERFLOW' : 'CANCELED',
          error: kind,
          durationMs: now() - startedAt,
          meta: { model: body.requestBody.model, usage: {} },
        });
      }
    }

    function resetIdle() {
      clearTimeout(idleTimer);
      if (!config.idleTimeoutMs) return;
      idleTimer = setTimeout(() => terminate(
        'idle',
        new TimeoutFailure('idle', 'upstream stream became idle'),
      ), config.idleTimeoutMs);
      idleTimer.unref?.();
    }

    function armFirstByte() {
      clearTimeout(firstByteTimer);
      if (!config.firstByteTimeoutMs) return;
      firstByteTimer = setTimeout(() => terminate(
        'first_byte',
        new TimeoutFailure('first_byte', 'upstream first byte timed out'),
      ), config.firstByteTimeoutMs);
      firstByteTimer.unref?.();
    }

    // 整个请求的总预算到期时刻。续跑复用它，**不是**给第二轮一份新预算：
    // 一次客户端请求只有一个 totalTimeoutMs（handoff §4.2）。
    let totalDeadline = 0;

    function armTotal() {
      if (!config.totalTimeoutMs) return;
      clearTimeout(totalTimer);
      totalTimer = null;
      totalDeadline ||= now() + config.totalTimeoutMs;
      totalTimer = setTimeout(() => terminate(
        'total',
        new TimeoutFailure('total', 'upstream request exceeded the total timeout'),
      ), Math.max(0, totalDeadline - now()));
      totalTimer.unref?.();
    }

    // 可续期：上游发了 finish_reason 之后常常还会补 usage 帧和 [DONE]，
    // 只按「首个 finish_reason 之后固定 N 毫秒」切断，会把还在供数的尾巴截断，
    // token 记账因此退化成 bytes/3 估算。只要还有 chunk 到达就重新计时。
    function armFinishGrace() {
      if (timeoutKind || !config.finishGraceMs) return;
      clearTimeout(graceTimer);
      graceTimer = setTimeout(() => terminate('finish_grace'), config.finishGraceMs);
      graceTimer.unref?.();
    }

    function onClientDisconnect() {
      if (responseEnded || cancelKind) {
        return;
      }
      cancelKind = 'network_disconnect';
      cancelReason = 'network_disconnect';
      const reason = new RuntimeFailure('client disconnected', {
        code: 'ABORTED',
        retryable: false,
      });
      terminate('client', reason);
    }

    function onAborted() {
      onClientDisconnect();
    }

    function onInterrupt() {
      if (!responseEnded) {
        terminate('interrupt', new RuntimeFailure('client requested cancellation', {
          code: 'CANCELED',
          retryable: false,
        }));
      }
    }

    req.once('aborted', onAborted);
    res.on('close', onClientDisconnect);
    interruptSignal?.addEventListener('abort', onInterrupt, { once: true });

    function throwScannerError(error) {
      throw new RuntimeFailure(`DSML normalization failed: ${error.message}`, {
        status: 502,
        type: 'api_error',
        code: error.code,
      });
    }

    function pushStructured(deltas) {
      try {
        structured.push(deltas);
      } catch (error) {
        throw structuredRuntimeFailure(error);
      }
    }

    function feedContent(content) {
      const text = textDelta(content);
      if (!text) return;
      ensureStarted();
      const scanned = scanner.push(text);
      if (scanned.error) throwScannerError(scanned.error);
      if (scanned.calls.length) {
        dsmlCalls.push(...scanned.calls);
        markVisible();
      }
      if (scanned.visibleText && stream) {
        markVisible();
        appendRuntimeText(visibleText, scanned.visibleText);
        write(encoder.textDelta(scanned.visibleText));
      } else if (scanned.visibleText) {
        markVisible();
        appendRuntimeText(visibleText, scanned.visibleText);
      }
    }

    function processDocument(document) {
      if (!document || typeof document !== 'object') {
        throw new RuntimeFailure('upstream returned an invalid SSE JSON document', {
          code: 'UPSTREAM_PROTOCOL_ERROR',
        });
      }
      if (document.error) {
        const message = String(document.error.message || 'WorkBuddy upstream error').slice(0, 300);
        throw new RuntimeFailure(message, {
          status: 502,
          type: 'api_error',
          code: 'UPSTREAM_ERROR',
          retryable: false,
        });
      }

      usage = usageFromChunk(document, usage);
      const choice = Array.isArray(document.choices) ? document.choices[0] : null;
      if (choice) {
        const delta = choice.delta || choice.message || {};
        const messageTools = choice.message?.tool_calls;
        if (Array.isArray(messageTools)) pushStructured(messageTools);
        if (Array.isArray(delta.tool_calls)) pushStructured(delta.tool_calls);
        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
          applyReasoningDocument(delta.reasoning_content);
        }
        if (delta.content !== undefined) feedContent(delta.content);
        if (choice.finish_reason) {
          finishReason = choice.finish_reason;
          armFinishGrace();
        }
      }
    }

    /**
     * 推理通道的清洗：只把可见文本交给 thinking 块，DSML 调用合并进 dsmlCalls。
     *
     * 与正文通道的差别在于失败策略——推理是辅助通道，畸形片段只丢不判整轮失败。
     */
    function applyReasoningDocument(text) {
      if (!text) return;
      if (!body.normalized.thinkingEnabled && !warnedThinkingWhileDisabled) {
        warnedThinkingWhileDisabled = true;
        logWarn(
          `Anthropic request ${requestId} received reasoning content while thinking `
          + 'was disabled; the model may not honor none',
        );
      }
      const scannedReasoning = reasoningScanner.push(text);
      if (scannedReasoning.calls.length) dsmlCalls.push(...scannedReasoning.calls);
      if (scannedReasoning.error) {
        logWarn(
          `Anthropic reasoning channel carried malformed DSML: ${scannedReasoning.error.code}`,
        );
        return;
      }
      if (!body.normalized.thinkingEnabled || !scannedReasoning.visibleText) return;
      markVisible();
      appendRuntimeText(reasoningText, scannedReasoning.visibleText);
      ensureStarted();
      if (encoder && !cancelKind) {
        write(encoder.thinkingDelta(scannedReasoning.visibleText));
      }
    }

    function processSseEvents(events) {
      for (const item of events) {
        const data = item.data;
        if (data === '[DONE]') {
          sawDone = true;
          continue;
        }
        if (typeof data === 'string') {
          try {
            processDocument(JSON.parse(data));
          } catch (error) {
            if (error instanceof RuntimeFailure) throw error;
            throw new RuntimeFailure('upstream returned malformed SSE JSON', {
              code: 'UPSTREAM_PROTOCOL_ERROR',
            });
          }
        } else {
          processDocument(data);
        }
      }
    }

    async function refreshCredentials(credentials) {
      if (!credentials.refreshToken) return credentials;
      try {
        const refreshed = await refreshAccountCredentials(account, upstreamClient, {
          now: now(),
          refreshSkewMs: 0,
        });
        if (refreshed?.ok) return refreshed;
        debug(`credential refresh failed: ${refreshed?.reason || 'unknown error'}`);
        return credentials;
      } catch (error) {
        debug(`credential refresh failed: ${error.message}`);
        return credentials;
      }
    }

    async function requestUpstream(credentials) {
      return upstreamClient.chat({
        accountId: account,
        credentials,
        model: body.normalized.model || body.requestBody.model,
        body: body.body,
        sanitize: config.channelSanitize,
        signal: controller.signal,
      });
    }

    /**
     * 发一轮上游请求并把它读完。
     *
     * 第一轮与续跑的第二轮都走这里：读流到 [DONE]、清首字节计时、刷新 idle。
     * 续跑复用它是刻意的——第二轮的读法必须与第一轮逐字相同，复制一份迟早走偏。
     */
    async function consumeResponse(response) {
      if (!response.body) throw new RuntimeFailure('upstream response has no body');
      reader = response.body.getReader();
      resetIdle();
      const parser = createSseParser();
      let cleanEof = false;
      while (!sawDone) {
        const read = await reader.read();
        if (read.done) {
          readerDone = true;
          cleanEof = true;
          if (!cancelKind) processSseEvents(parser.finished());
          break;
        }
        if (cancelKind) break;
        clearTimeout(firstByteTimer);
        resetIdle();
        processSseEvents(parser.feed(read.value));
        // 尾巴还在供数就续期，避免把 trailing usage 帧切掉。
        if (finishReason) armFinishGrace();
      }
      return cleanEof;
    }

    /**
     * 把「本轮解析状态」重置成一轮全新的上游响应。
     *
     * 只重置解析状态。正文/推理缓存与 encoder **绝对不重置**：
     *   - 正文已经逐字流给客户端了，缓存一清，终态就比流少一截（流与终态不一致
     *     是比重复更贵的问题，见本文件续跑处的注释）；
     *   - encoder 已经发过 message_start，重建会发出第二个开始帧，协议违规。
     * 同理不动 downstreamStarted / responseEnded / cancelKind / writer / 租约。
     */
    function resetResponseRound() {
      // 丢弃旧 reader 之前必须真的把它关掉：consumeResponse 在 [DONE] 处退出时
      // **不设** readerDone，finally 里只看**当前** reader——引用一置空，第一轮的
      // 上游 socket 就再没有代码能关（Responses 上踩过：CHANGELOG「续跑泄漏第一轮
      // 上游连接」）。cancel 的 promise 收进 pendingWrites，finally 里一并等待。
      if (reader && !readerDone) {
        const stale = reader;
        pendingWrites.push(
          Promise.resolve(stale.cancel('continuation round finished')).catch(() => {}),
        );
      }
      structured = createStructuredToolAssembler({
        maxBytes: structuredToolArgumentLimit(
          config.dsmlMaxBufferBytes,
          hardBytes || HARD_WRITE_BYTES,
        ),
      });
      scanner = createDsmlScanner({ maxBufferBytes: config.dsmlMaxBufferBytes });
      reasoningScanner = createDsmlScanner({ maxBufferBytes: config.dsmlMaxBufferBytes });
      dsmlCalls = [];
      finishReason = null;
      sawDone = false;
      // 只 clearTimeout 而不置 null，会让下一轮的 armFinishGrace 以为 grace 还在
      // 武装，于是**永不武装**（Responses 上踩过：CHANGELOG「续跑第二轮不武装
      // finishGrace」）。
      clearTimeout(graceTimer);
      graceTimer = null;
      // 旧 reader 已经读完；这一轮会新建一个，所以必须回到「未读完」，否则
      // terminate/finally 会因为 readerDone 提前返回，取消时上游请求悬挂不关。
      reader = null;
      readerDone = false;
    }

    /**
     * 收尾「一轮」上游响应：取消判定 → 超时判定 → 扫描器收尾 → 工具调用仲裁。
     *
     * 抽成函数是为了让第二轮的收尾与第一轮**完全相同**：第二轮同样可能中途被
     * 客户端断开、同样有扫描器缓冲尾巴要补发、同样要走仲裁。
     */
    async function settleResponseRound() {
      if (cancelKind) {
        ensureStarted({ allowCanceled: true });
        const outputTokens = conservativeTokenEstimate(visibleText.value());
        const reasoningTokens = Math.max(0, Number(usage.reasoningTokens) || 0);
        const persisted = await cancelPersistence.save({
          id: requestId,
          createdAt: startedAt,
          status: 'incomplete',
          body: {
            id: requestId,
            status: 'incomplete',
            incomplete_details: { reason: 'canceled' },
            output: visibleText.value() ? [{
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: visibleText.value() }],
            }] : [],
          },
          usage: {
            input_tokens: usage.inputTokens || inputEstimate,
            output_tokens: outputTokens,
            output_tokens_details: { reasoning_tokens: reasoningTokens },
          },
          partial: { content: visibleText.value() },
        }, {
          cancelInfo: { reason: cancelKind, phase: 'generation' },
          partial: { content: visibleText.value() },
        });
        cancelPersisted = true;
        cancelPersistenceResult = persisted;
        if (!persisted.ok) debug(`cancel fragment not durable (${persisted.error?.message || 'storage error'})`);
        if (persisted.ok) {
          ensureStarted({ allowCanceled: true });
          if (encoder && writer && !writer.failed) {
            writer.writeComment('bridge-anthropic-canceled');
            write(encoder.cancel({
              outputTokens,
              reasoningTokens,
            }));
          }
        } else if (!persisted.ok) {
          writer?.fail(persisted.error);
        }
        responseEnded = true;
        closeWriter(cancelKind === 'backpressure' ? controller.signal.reason : null);
        leaseResult = {
          ok: false,
          code: cancelKind === 'backpressure' ? 'BACKPRESSURE_OVERFLOW' : 'ABORTED',
          error: cancelKind,
          durationMs: now() - startedAt,
          meta: { model: body.requestBody.model, usage: {} },
        };
        return {
          canceled: true,
          result: {
            ok: false,
            started: true,
            canceled: true,
            kind: cancelKind,
            persistence: persisted,
          },
        };
      }

      if (timeoutKind && timeoutKind !== 'finish_grace') {
        throw controller.signal.reason instanceof RuntimeFailure
          ? controller.signal.reason
          : new TimeoutFailure(timeoutKind, `upstream ${timeoutKind} timeout`);
      }

      const scannedEnd = scanner.finish();
      if (scannedEnd.error) throwScannerError(scannedEnd.error);
      if (scannedEnd.calls.length) dsmlCalls.push(...scannedEnd.calls);
      if (scannedEnd.visibleText) {
        if (!downstreamStarted) ensureStarted();
        appendRuntimeText(visibleText, scannedEnd.visibleText);
        if (stream) write(encoder.textDelta(scannedEnd.visibleText));
      }
      // 推理通道的收尾与正文同口径：补回缓冲里的可见尾巴，把调用交给仲裁。
      const scannedReasoningEnd = reasoningScanner.finish();
      if (scannedReasoningEnd.calls.length) dsmlCalls.push(...scannedReasoningEnd.calls);
      if (scannedReasoningEnd.error) {
        logWarn(`Anthropic reasoning channel ended with ${scannedReasoningEnd.error.code}`);
      } else if (scannedReasoningEnd.visibleText && body.normalized.thinkingEnabled) {
        appendRuntimeText(reasoningText, scannedReasoningEnd.visibleText);
        ensureStarted();
        if (stream) write(encoder.thinkingDelta(scannedReasoningEnd.visibleText));
      }
      const structuredEnd = structured.finish();
      if (
        structuredEnd.invalid.length > 0
        && (structuredEnd.calls.length > 0 || dsmlCalls.length === 0)
      ) {
        throw new RuntimeFailure('upstream produced an invalid structured tool call', {
          code: 'UPSTREAM_INVALID_TOOL_CALL',
        });
      }
      if (
        !finishReason
        && !sawDone
        && structuredEnd.invalid.length
        && dsmlCalls.length === 0
      ) {
        throw new RuntimeFailure('upstream ended with an incomplete tool call', {
          code: 'UPSTREAM_TRUNCATED_TOOL_CALL',
        });
      }
      const arbitration = arbitrateToolCalls({
        structured: structuredEnd,
        dsml: dsmlCalls,
        toolsDeclared: body.normalized.tools.length > 0,
        toolChoice: body.normalized.toolChoice || 'auto',
        model: body.requestBody.model,
        requestId,
        account,
        allowedToolNames: body.normalized.toolNames,
      });
      if (arbitration.warning) warn(`duplicate tool formats: ${JSON.stringify(arbitration.warning)}`);
      return { canceled: false, arbitration };
    }

    function applyReasoningEffort(credentials) {
      // 分类器固定 requestedEffort='none'，resolveRequestedEffort 对显式 none 不会走目录映射，
      // 但仍要保留目录声明：目录明确声明不支持推理（form:none,known:true）时应删掉字段而非发 none。
      const declaration = reasoningCatalogue?.getDeclaration({
        accountId: account,
        credentials,
        model: body.normalized.model || body.requestBody.model,
      }) || null;
      const applied = applyEffortToBody(
        body.body,
        body.normalized.requestedEffort,
        declaration,
      );
      // 实际转发值：客户端回显与排查都读它，而不是读请求里的原始值。
      body.forwardedEffort = applied.forwardedEffort;
      body.reasoningSuppressed = applied.suppressed;
    }

    try {
      structured = createStructuredToolAssembler({
        maxBytes: structuredToolArgumentLimit(
          config.dsmlMaxBufferBytes,
          hardBytes || HARD_WRITE_BYTES,
        ),
      });
      scanner = createDsmlScanner({ maxBufferBytes: config.dsmlMaxBufferBytes });
      let credentials = readCredentials(account, { now: now() });
      if (!credentials?.ok) {
        throw new RuntimeFailure('WorkBuddy account has no usable credentials', {
          status: 401,
          type: 'authentication_error',
          code: 'AUTH_REQUIRED',
          retryable: true,
        });
      }
      if (credentials.needsRefresh) credentials = await refreshCredentials(credentials);
      applyReasoningEffort(credentials);

      armTotal();
      armFirstByte();
      let response = await requestUpstream(credentials);
      if (response.status === 401 && credentials.refreshToken) {
        credentials = await refreshCredentials(credentials);
        applyReasoningEffort(credentials);
        response = await requestUpstream(credentials);
      }
      if (!response.ok) {
        const detail = await upstreamErrorDetail(response);
        throw withResetHint(upstreamError(response.status, detail), response.headers, detail);
      }
      await consumeResponse(response);

      const round = await settleResponseRound();
      if (round.canceled) return round.result;
      let calls = round.arbitration.calls;
      ensureStarted();

      // ---------------------------------------------------------------- 截停续跑
      //
      // 到这里 finish_reason / 正文 / 工具调用都齐了。模型只宣布了下一步却没发工具
      // 调用时，客户端会把这一轮当作任务结束；判定层级能做的补救就是**再要一轮**。
      // 判定刻意保守（见 continuation-retry.js）：误续只多一轮，误判不续用户就永远
      // 收不到最终答复。
      const continuation = shouldContinueTurn({
        enabled: continuationRetryEnabled(config),
        finishReason,
        toolsDeclared: body.normalized.tools.length > 0,
        toolChoice: body.normalized.toolChoice || 'auto',
        callCount: calls.length,
        content: visibleText.value(),
        retries: continuationCount,
        maxRetries: 1,
      });
      if (body.normalized.tools.length > 0) {
        debug(stallDiagnostic({
          proto: 'anthropic',
          finishReason,
          retryReason: continuation.reason,
          visibleBytes: Buffer.byteLength(visibleText.value()),
          callCount: calls.length,
          prevRole: body.body?.messages?.at(-1)?.role ?? null,
        }));
      }
      if (continuation.retry) {
        continuationCount += 1;
        countContinuation(poolLoader, { cut: 1 });
        debug(`Anthropic ${requestId} turn cut after "${visibleText.value().slice(-80)}"; retrying`);
        const firstCalls = calls;
        const firstUsage = { ...usage };
        resetResponseRound();
        // usage 已备份，第二轮从零记账，收尾再用 mergeUsage 合并（输入侧取较大值、
        // 输出侧相加）。不重置会让第二轮缺的字段回填成第一轮的数，一相加就多账。
        usage = { inputTokens: 0, outputTokens: 0 };
        body.body.messages ??= [];
        body.body.messages.push({ role: 'user', content: CONTINUATION_RETRY_PROMPT });
        countContinuation(poolLoader, { retried: 1 });
        // 同一账号、同一租约：**绝不重新 pick**（那会让号池算错账）。续跑花的是同一份
        // totalTimeoutMs 预算里剩下的时间——armTotal 的截止时刻只取一次。
        armFirstByte();
        armTotal();
        let secondResponse = await requestUpstream(credentials);
        // 与第一轮同口径：令牌过期就刷新**同一个账号**再发一次，绝不重新 pick。
        if (secondResponse.status === 401 && credentials.refreshToken) {
          credentials = await refreshCredentials(credentials);
          applyReasoningEffort(credentials);
          secondResponse = await requestUpstream(credentials);
        }
        if (!secondResponse.ok) {
          const detail = await upstreamErrorDetail(secondResponse);
          throw withResetHint(
            upstreamError(secondResponse.status, detail),
            secondResponse.headers,
            detail,
          );
        }
        await consumeResponse(secondResponse);
        const second = await settleResponseRound();
        if (second.canceled) return second.result;
        // 第一轮的调用一条都不能丢：第二轮没拿到调用时，它仍是本回合的结果。
        calls = mergeToolCalls(firstCalls, second.arbitration.calls, { requestId });
        if (second.arbitration.calls.length) countContinuation(poolLoader, { rescued: 1 });
        usage = mergeAnthropicUsage(firstUsage, usage);
      }


      const outputTokens = usage.outputTokens
        || conservativeTokenEstimate({
          text: visibleText.value(),
          tools: calls.map((call) => call.input),
        });
      const reasoningTokens = Math.max(0, Number(usage.reasoningTokens) || 0);
      const stopReason = mapStopReason(finishReason, calls.length > 0);
      const responseBody = {
        id: requestId,
        type: 'message',
        role: 'assistant',
        model: body.requestBody.model,
        content: [],
        stop_reason: stopReason,
        stop_sequence: null,
        usage: {
          input_tokens: usage.inputTokens || inputEstimate,
          output_tokens: Math.max(0, outputTokens),
          output_tokens_details: {
            reasoning_tokens: reasoningTokens,
          },
          // Anthropic 的原生缓存字段；只在非零时输出，保持既有响应形状。
          ...(Number(usage.cacheReadTokens) > 0
            ? { cache_read_input_tokens: Math.max(0, Number(usage.cacheReadTokens)) }
            : {}),
          ...(Number(usage.cacheWriteTokens) > 0
            ? { cache_creation_input_tokens: Math.max(0, Number(usage.cacheWriteTokens)) }
            : {}),
        },
      };
      if (body.normalized.thinkingEnabled && reasoningText.value()) {
        responseBody.content.push({
          type: 'thinking',
          thinking: reasoningText.value(),
          signature: '',
        });
      }
      if (visibleText.value()) {
        responseBody.content.push({ type: 'text', text: visibleText.value() });
      }
      for (const call of calls) {
        responseBody.content.push({
          type: 'tool_use',
          id: call.id,
          name: call.name,
          input: call.input,
        });
      }
      if (stream) {
        write(encoder.finalize({
          calls,
          finishReason,
          outputTokens: Math.max(0, outputTokens),
          reasoningTokens,
          cacheReadTokens: Math.max(0, Number(usage.cacheReadTokens) || 0),
          cacheWriteTokens: Math.max(0, Number(usage.cacheWriteTokens) || 0),
          // 上游已经报了真实的 prompt_tokens 就用它收尾，不要再让客户端停在
          // message_start 的 bytes/3 估算上。
          inputTokens: Number.isFinite(Number(usage.inputTokens)) && Number(usage.inputTokens) > 0
            ? Number(usage.inputTokens)
            : null,
        }));
        if (!cancelKind && !writer?.failed && writer?.ended) {
          terminate('client', clientWriteFailure());
        }
        if (cancelKind) {
          throw controller.signal.reason instanceof RuntimeFailure
            ? controller.signal.reason
            : clientWriteFailure();
        }
        if (!writer?.end()) {
          terminate('client', clientWriteFailure(writer?.failed));
          throw controller.signal.reason instanceof RuntimeFailure
            ? controller.signal.reason
            : clientWriteFailure();
        }
        responseEnded = true;
      } else {
        sendJson(res, 200, responseBody);
        responseEnded = true;
      }
      if (cancelKind) {
        throw controller.signal.reason instanceof RuntimeFailure
          ? controller.signal.reason
          : clientWriteFailure();
      }

      leaseResult = {
        ok: true,
        code: 'OK',
        durationMs: now() - startedAt,
        meta: {
          model: body.requestBody.model,
          // 与 dsh 的 decodeTokens/decodeMs 同口径：首增量 → 结束。
          ttftMs: firstVisibleAt ? firstVisibleAt - startedAt : 0,
          decodeMs: firstVisibleAt ? now() - firstVisibleAt : 0,
          usage: {
            // usage.inputTokens 来自上游 prompt_tokens；只有上游完全没报时才退回估算。
            input_tokens: usage.inputTokens || inputEstimate,
            output_tokens: Math.max(0, outputTokens),
            // 号池按 cache_read_input_tokens / cache_creation_input_tokens 记账；
            // 这里不漏字段，面板的缓存命中率才不会恒为 0。
            cache_read_input_tokens: Math.max(0, Number(usage.cacheReadTokens) || 0),
            cache_creation_input_tokens: Math.max(0, Number(usage.cacheWriteTokens) || 0),
          },
        },
      };
      return {
        ok: true,
        account,
        durationMs: now() - startedAt,
        responseBody,
      };
    } catch (error) {
      if (cancelKind) {
        const outputTokens = conservativeTokenEstimate(visibleText.value());
        const reasoningTokens = Math.max(0, Number(usage.reasoningTokens) || 0);
        if (stream) ensureStarted({ allowCanceled: true });
        const persisted = await cancelPersistence.save({
          id: requestId,
          createdAt: startedAt,
          status: 'incomplete',
          body: {
            id: requestId,
            status: 'incomplete',
            incomplete_details: { reason: 'canceled' },
            output: visibleText.value() ? [{
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: visibleText.value() }],
            }] : [],
          },
          usage: {
            input_tokens: usage.inputTokens || inputEstimate,
            output_tokens: outputTokens,
            output_tokens_details: { reasoning_tokens: reasoningTokens },
          },
          partial: { content: visibleText.value() },
        }, {
          cancelInfo: { reason: cancelReason || cancelKind, phase: 'generation' },
          partial: { content: visibleText.value() },
        });
        cancelPersisted = true;
        cancelPersistenceResult = persisted;
        if (!persisted.ok) debug(`cancel fragment not durable (${persisted.error?.message || 'storage error'})`);
        if (stream && persisted.ok) {
          ensureStarted({ allowCanceled: true });
          if (encoder && writer && !writer.failed) {
            writer.writeComment('bridge-anthropic-canceled');
            write(encoder.cancel({
              outputTokens,
              reasoningTokens,
              cacheReadTokens: Math.max(0, Number(usage.cacheReadTokens) || 0),
              cacheWriteTokens: Math.max(0, Number(usage.cacheWriteTokens) || 0),
            }));
          }
        } else if (stream && !persisted.ok) {
          writer?.fail(persisted.error);
        }
        if (!responseEnded) {
          responseEnded = true;
          closeWriter(cancelKind === 'backpressure' ? controller.signal.reason : null);
        }
        leaseResult = {
          ok: false,
          code: cancelKind === 'backpressure' ? 'BACKPRESSURE_OVERFLOW' : 'ABORTED',
          error: cancelKind,
          durationMs: now() - startedAt,
          meta: { model: body.requestBody.model, usage: {} },
        };
        return {
          ok: false,
          started: true,
          canceled: true,
          kind: cancelReason || cancelKind,
          persistence: persisted,
        };
      }
      const failure = error instanceof RuntimeFailure
        ? error
        : new RuntimeFailure(error.message || 'internal error', {
            code: error?.code || 'INTERNAL_ERROR',
          });
      if (error instanceof ApiError) {
        failure.status = error.status;
        failure.type = error.type;
        failure.code = error.code;
      }
      leaseResult = {
        ok: false,
        code: failure.code,
        error: `${failure.message} ${failure.code}`,
        durationMs: now() - startedAt,
        meta: { model: body.requestBody.model, usage: {}, resetAt: failure.resetAt || 0 },
      };
      if (downstreamStarted && stream && failure.code !== 'ABORTED') {
        if (!responseEnded) {
          write(encoder.error({ type: failure.type || 'api_error', message: failure.message }));
          responseEnded = true;
          closeWriter(failure);
        }
        return { ok: false, started: true, error: failure };
      }
      return { ok: false, started: false, error: failure };
    } finally {
      stopTimers();
      req.off('aborted', onAborted);
      res.off('close', onClientDisconnect);
      interruptSignal?.removeEventListener?.('abort', onInterrupt);
      if (reader && !readerDone) {
        try {
          await reader.cancel(controller.signal.reason || 'request finished');
        } catch {
          // Best effort.
        }
      }
      await Promise.allSettled(pendingWrites);
      if (cancelKind && !cancelPersisted) {
        const outputTokens = conservativeTokenEstimate(visibleText.value());
        await cancelPersistence.save({
          id: requestId,
          createdAt: startedAt,
          status: 'incomplete',
          body: {
            id: requestId,
            status: 'incomplete',
            incomplete_details: { reason: 'canceled' },
          output: visibleText.value() ? [{
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: visibleText.value() }],
          }] : [],
          },
          usage: { input_tokens: inputEstimate, output_tokens: outputTokens },
          partial: { content: visibleText.value() },
        }, {
          cancelInfo: { reason: cancelReason || cancelKind, phase: 'generation' },
          partial: { content: visibleText.value() },
        });
      }
      releaseLease(leaseResult);
    }
  }

  function probeRequest() {
    return {
      headers: {},
      on() {},
      once() {},
      off() {},
    };
  }

  function switchClassifierModel(targetBody, model) {
    targetBody.requestBody.model = model;
    targetBody.normalized.model = model;
    targetBody.normalized.requestedEffort = 'none';
    if (targetBody.body && typeof targetBody.body === 'object') targetBody.body.model = model;
  }

  function probeResponse() {
    return {
      headersSent: false,
      writable: true,
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
      on() {},
      off() {},
      once() {},
      writeHead(status) {
        this.headersSent = true;
        this.statusCode = status;
        return this;
      },
      flushHeaders() {},
      write() {
        return true;
      },
      end() {
        this.writableEnded = true;
        this.destroyed = true;
      },
      destroy() {
        this.destroyed = true;
      },
    };
  }

  function probeTools() {
    return [{
      name: 'probe_echo',
      description: 'Return the provided value unchanged.',
      input_schema: {
        type: 'object',
        properties: { value: { type: 'number' } },
        required: ['value'],
      },
    }];
  }

  async function probeTool(config) {
    if (!config.tools) {
      throw new ApiError(400, 'tool support is disabled', { code: 'tools_disabled' });
    }
    const startedAt = now();
    const pool = poolLoader();
    const maxAttempts = Math.max(1, Math.min(Number(pool.maxAttempts) || 3, 5));
    const tried = [];
    let lastFailure = null;
    const probeModel = config.defaultModel || 'deepseek-v4.1-flash';

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const { lease } = acquireAccount({ exclude: tried, model: probeModel });
      if (!lease) break;
      tried.push(lease.account);
      let first;
      try {
        const firstBody = normalizeBody({
          model: probeModel,
          max_tokens: 64,
          stream: false,
          messages: [{ role: 'user', content: 'Use the probe_echo tool with value 7.' }],
          tools: probeTools(),
          tool_choice: { type: 'tool', name: 'probe_echo' },
        }, config);
        first = await executeAttempt({
          req: probeRequest(),
          res: probeResponse(),
          body: firstBody,
          config,
          stream: false,
          lease,
        });
        if (!first.ok || !first.responseBody) {
          lastFailure = first.error || new Error('Anthropic probe returned no response');
          if (!lastFailure.retryable) break;
          continue;
        }
        // executeAttempt owns and releases the lease for each attempt. The
        // continuation is a separate billable probe request.
        const toolUse = first.responseBody.content?.find((item) => item?.type === 'tool_use');
        if (!toolUse || toolUse.name !== 'probe_echo') {
          lastFailure = new RuntimeFailure('Anthropic probe did not call the probe tool', {
            code: 'PROBE_TOOL_MISSING',
            retryable: false,
          });
          break;
        }

        const secondBody = normalizeBody({
          model: probeModel,
          max_tokens: 64,
          stream: false,
          messages: [
            { role: 'user', content: 'Use the probe_echo tool with value 7.' },
            { role: 'assistant', content: first.responseBody.content },
            {
              role: 'user',
              content: [{
                type: 'tool_result',
                tool_use_id: toolUse.id,
                content: '7',
              }],
            },
          ],
          tools: probeTools(),
        }, config);
        // 第二次探针是一次独立的计费请求：同一账号重新占位，且与第一轮同一个记账来源。
        const secondLease = acquireProbeContinuationLease(lease.account, probeModel).lease;
        const second = await executeAttempt({
          req: probeRequest(),
          res: probeResponse(),
          body: secondBody,
          config,
          stream: false,
          lease: secondLease,
        });
        if (!second.ok) {
          lastFailure = second.error || new Error('Anthropic probe continuation failed');
          if (!lastFailure.retryable) break;
          continue;
        }
        return {
          ok: true,
          account: lease.account,
          durationMs: now() - startedAt,
          code: 'OK',
        };
      } catch (error) {
        lastFailure = error;
        if (!error?.retryable) break;
      }
    }

    const failure = lastFailure || new ApiError(503, 'no usable account', {
      code: 'POOL_EMPTY',
    });
    failure.account = failure.account || tried.at(-1) || null;
    throw failure;
  }

  async function messages({ req, res, body, config, clientKey = null, interruptSignal = null }) {
    const normalized = normalizeBody(body, config, req?.headers || null);
    const pool = poolLoader();
    const maxAttempts = Math.max(1, Math.min(Number(pool.maxAttempts) || 3, 5));
    const tried = [];
    let lastFailure = null;

    const classifierFallbackModel = normalized.isClassifierRequest
      ? String(config.classifierFallbackModel || '').trim()
      : '';
    let classifierModelSwitched = false;
    const attemptLimit = maxAttempts + (classifierFallbackModel ? 4 : 0);

    for (let attempt = 0; attempt < attemptLimit; attempt += 1) {
      let acquired = acquireAccount({ exclude: tried, model: normalized.requestBody.model });
      if (!acquired.lease && acquired.retryableNow) {
        acquired = await waitForBusyAccount(acquireAccount, {
          exclude: tried,
          model: normalized.requestBody.model,
        }, { initial: acquired, queueWaitMs: config?.queueWaitMs });
      }
      const { lease, reason } = acquired;
      if (!lease) {
        // 主审核模型在冷却期拿不到号时先切兜底模型，不能因没发起过请求就直接 503。
        if (classifierFallbackModel && !classifierModelSwitched
          && classifierFallbackModel !== normalized.requestBody.model
          && (lastFailure?.code === 'RATE_LIMITED' || !tried.length)) {
          switchClassifierModel(normalized, classifierFallbackModel);
          classifierModelSwitched = true;
          continue;
        }
        if (!tried.length) {
          throw new ApiError(503, `号池里没有可用账号（${reason}）`, {
            type: 'overloaded_error',
            code: 'POOL_EMPTY',
          });
        }
        break;
      }
      tried.push(lease.account);
      debug(`anthropic api → ${lease.account}（第 ${attempt + 1} 次，model=${normalized.requestBody.model}）`);
      const result = await executeAttempt({
        req,
        res,
        body: normalized,
        config,
        stream: normalized.stream,
        lease,
        clientKey,
        interruptSignal,
      });
      if (result.ok) return result;
      if (result.started) return result;
      lastFailure = result.error;
      if (!result.error?.retryable) break;
      if (lastFailure.code === 'RATE_LIMITED' && classifierFallbackModel
        && !classifierModelSwitched
        && classifierFallbackModel !== normalized.requestBody.model) {
        switchClassifierModel(normalized, classifierFallbackModel);
        classifierModelSwitched = true;
        tried.length = 0;
        continue;
      }
      // 限流且没有别的号可用：换号等于原地重试，只会把 429 放大。
      // 直接把 429 和 Retry-After 透给客户端。
      if (lastFailure.code === 'RATE_LIMITED' && !hasAnotherAccount(tried, normalized.requestBody.model)) break;
    }

    const failure = lastFailure || new RuntimeFailure('all account attempts failed');
    if (!res.headersSent && !res.writableEnded) sendApiError(res, failure, 'anthropic');
    return { ok: false, started: false, error: failure };
  }

  function countTokens({ res, body }) {
    normalizeAnthropicRequest(body, { requireMaxTokens: false });
    const inputTokens = estimateAnthropicInputTokens(body);
    sendJson(res, 200, {
      input_tokens: inputTokens,
      estimated: true,
      estimator: ANTHROPIC_ESTIMATOR,
    }, {
      'x-wb-token-estimate': ANTHROPIC_ESTIMATOR,
    });
    return inputTokens;
  }

  return {
    messages,
    countTokens,
    probeTool,
    cancelStore: cancelPersistence,
  };
}

function openAIUsage(source, fallbackInput = 0, fallbackOutput = 0) {
  const prompt = Number(source?.prompt_tokens ?? source?.input_tokens);
  const completion = Number(source?.completion_tokens ?? source?.output_tokens);
  const total = Number(source?.total_tokens);
  const promptTokens = Number.isFinite(prompt) ? prompt : fallbackInput;
  const completionTokens = Number.isFinite(completion) ? completion : fallbackOutput;
  const reasoning = source?.completion_tokens_details?.reasoning_tokens;
  const reasoningTokens = Number(reasoning);
  // 上游把 prompt 缓存命中放在两个位置之一；只在非零时输出，保持旧响应形状。
  const cached = Number(
    source?.prompt_cache_hit_tokens
    ?? source?.prompt_tokens_details?.cached_tokens
    ?? 0,
  );
  return {
    prompt_tokens: Math.max(0, promptTokens),
    completion_tokens: Math.max(0, completionTokens),
    total_tokens: Number.isFinite(total)
      ? Math.max(0, total)
      : Math.max(0, promptTokens + completionTokens),
    ...(reasoning !== undefined && reasoning !== null && Number.isFinite(reasoningTokens)
      ? {
          completion_tokens_details: {
            reasoning_tokens: Math.max(0, reasoningTokens),
          },
        }
      : {}),
    ...(Number.isFinite(cached) && cached > 0
      ? { prompt_tokens_details: { cached_tokens: Math.max(0, cached) } }
      : {}),
  };
}

/** 把 OpenAI 口径 usage（含嵌套明细）抹平成 mergeUsage 认识的键。 */
function openAIUsageForMerge(usage) {
  return {
    prompt_tokens: Number(usage?.prompt_tokens) || 0,
    completion_tokens: Number(usage?.completion_tokens) || 0,
    reasoning_tokens: Number(usage?.completion_tokens_details?.reasoning_tokens) || 0,
    cached_tokens: Number(usage?.prompt_tokens_details?.cached_tokens) || 0,
  };
}

/** 合并续跑两轮的 Chat usage，产出与 openAIUsage 同形状的对象。 */
function mergeOpenAIUsage(first, second) {
  const merged = mergeUsage(
    openAIUsageForMerge(first),
    openAIUsageForMerge(second),
  );
  return {
    prompt_tokens: merged.prompt_tokens,
    completion_tokens: merged.completion_tokens,
    total_tokens: merged.prompt_tokens + merged.completion_tokens,
    ...(merged.reasoning_tokens > 0
      ? { completion_tokens_details: { reasoning_tokens: merged.reasoning_tokens } }
      : {}),
    ...(merged.cached_tokens > 0
      ? { prompt_tokens_details: { cached_tokens: merged.cached_tokens } }
      : {}),
  };
}

export function createOpenAIRuntime({
  upstreamClient = createUpstreamClient(),
  reasoningCatalogue = null,
  readCredentials = readAccountCredentials,
  acquire = acquireLeaseDefault,
  pick = pickAccount,
  begin = beginTask,
  end = endTask,
  poolLoader = loadPool,
  now = Date.now,
  keepaliveMs: injectedKeepaliveMs,
  softBytes,
  hardBytes,
  cancelPersistence = createResponsesStore({ now }),
} = {}) {
  const keepaliveMs = effectiveKeepaliveMs(injectedKeepaliveMs);
  // 新路径统一走租约；测试注入旧的 pick/begin/end 时用适配层包一层。
  const acquireAccount = acquire !== acquireLeaseDefault
    ? acquire
    : ((pick !== pickAccount || begin !== beginTask || end !== endTask)
      ? createLeaseAcquirer({ pick, begin, end })
      : acquireLeaseDefault);

  async function executeAttempt({
    req,
    res,
    body,
    config,
    lease,
    clientKey = null,
    interruptSignal = null,
  }) {
    const account = lease.account;
    const startedAt = now();
    const inputEstimate = conservativeTokenEstimate(body.body);
    const controller = new AbortController();
    const pendingWrites = [];
    let reader = null;
    let readerDone = false;
    let firstByteTimer = null;
    let idleTimer = null;
    let totalTimer = null;
    let timeoutKind = null;
    let cancelKind = null;
    let cancelReason = null;
    let cancelPersisted = false;
    let cancelPersistenceResult = null;
    let finishReason = null;
    let upstreamId = null;
    let chatResponseId = `chatcmpl-${randomUUID().replaceAll('-', '')}`;
    let upstreamCreated = null;
    let upstreamUsage = null;
    let sawDone = false;
    let structured = createStructuredToolAssembler({
      maxBytes: structuredToolArgumentLimit(
        config.dsmlMaxBufferBytes,
        hardBytes || HARD_WRITE_BYTES,
      ),
    });
    let dsmlCalls = [];
    // 已经续跑过的次数。上限由 shouldContinueTurn 的 maxRetries 管，这里只记次数。
    let continuationCount = 0;
    // 正文/推理/拒答缓存与 encoder 跨轮保留：正文已经流出去了，清掉会让终态比流
    // 少一截；encoder 已经发过 role 帧，重建会发出第二个开始帧（协议违规）。
    const visibleText = createRuntimeTextCache({ hardBytes });
    const reasoningText = createRuntimeTextCache({ hardBytes });
    const refusalText = createRuntimeTextCache({ hardBytes });
    // 续跑的第二轮会整把重建（见 resetChatRound），所以是 let。
    let scanner = createDsmlScanner({ maxBufferBytes: config.dsmlMaxBufferBytes });
    // 推理通道单独一把扫描器：模型常把工具调用写进思考里，那条通道以前不过扫描器，
    // 于是原始标记既泄漏给用户，又少执行一次本该发生的调用。
    let reasoningScanner = createDsmlScanner({ maxBufferBytes: config.dsmlMaxBufferBytes });
    const writer = body.stream
      ? createHttpEventWriter(res, {
          protocol: 'openai',
          softBytes,
          hardBytes,
          onOverflow: (error) => terminate('backpressure', error),
          onWriteFailure: (error) => {
            if (!responseEnded) terminate('client', clientWriteFailure(error));
          },
        })
      : null;
    let encoder = null;
    let pingTimer = null;
    let responseEnded = false;
    let warnedReasoningWhileDisabled = false;
    // 首个「可见」增量的时刻（正文/推理/工具调用任一）。decode 窗口从这里算起。
    let firstVisibleAt = 0;
    const markVisible = () => { if (!firstVisibleAt) firstVisibleAt = now(); };
    let leaseResult = {
      ok: false,
      code: 'ABORTED',
      error: 'client disconnected',
      durationMs: 0,
    };
    let leaseReleased = false;

    function terminate(kind, error) {
      if (timeoutKind) return;
      timeoutKind = kind;
      if (['interrupt', 'client', 'backpressure'].includes(kind)) cancelKind = kind;
      if (kind === 'client' && !cancelReason) cancelReason = 'network_disconnect';
      const reason = error || new TimeoutFailure(
        kind,
        kind === 'first_byte'
          ? 'upstream first byte timed out'
          : kind === 'idle'
            ? 'upstream stream became idle'
            : 'upstream request exceeded the total timeout',
      );
      if (reader && !readerDone) {
        readerDone = true;
        pendingWrites.push(Promise.resolve(reader.cancel(reason)).catch(() => {}));
      }
      controller.abort(reason);
      req.unpipe?.(res);
      if (['interrupt', 'client', 'backpressure'].includes(kind)) {
        releaseLease({
          ok: false,
          code: kind === 'backpressure' ? 'BACKPRESSURE_OVERFLOW' : 'CANCELED',
          error: kind,
          durationMs: now() - startedAt,
          meta: { model: body.model, usage: {} },
        });
      }
    }

    function releaseLease(result) {
      if (leaseReleased) return;
      leaseReleased = true;
      lease.release(withClientKeyAttribution(result, clientKey, 'openai_chat'));
    }

    function onClientDisconnect() {
      if (!cancelKind) {
        terminate('client', new RuntimeFailure('client disconnected', {
          code: 'ABORTED',
          retryable: false,
        }));
      }
    }

    function onAborted() {
      onClientDisconnect();
    }

    function onInterrupt() {
      if (!responseEnded) {
        terminate('interrupt', new RuntimeFailure('client requested cancellation', {
          code: 'CANCELED',
          retryable: false,
        }));
      }
    }

    function stopTimers() {
      clearTimeout(firstByteTimer);
      clearTimeout(idleTimer);
      clearTimeout(totalTimer);
      clearInterval(pingTimer);
    }

    function emit(events) {
      if (!writer || responseEnded || !events?.length || writer.failed) return false;
      return writer.writeEvents(events);
    }

    function ensureStreamStarted({ allowCanceled = false } = {}) {
      if (!body.stream || encoder || responseEnded || (cancelKind && !allowCanceled)) return;
      if (!canWriteHttp(res)) {
        terminate('client', clientWriteFailure());
        return;
      }
      try {
        res.writeHead(200, streamHeaders());
        res.flushHeaders?.();
      } catch (error) {
        terminate('client', clientWriteFailure(error));
        return;
      }
      encoder = createChatEncoder({
        id: upstreamId || undefined,
        model: body.model,
        created: upstreamCreated || Math.floor(now() / 1000),
      });
      emit(encoder.start());
      if (writer?.failed || writer?.ended || cancelKind) return;
      pingTimer = setInterval(() => emit(encoder.ping()), keepaliveMs);
      pingTimer.unref?.();
    }

    function closeWriter(error = null) {
      if (!writer) return true;
      if (writer.failed) {
        writer.fail(error || writer.failed);
        return false;
      }
      if (writer.ended) return true;
      if (!writer.end()) {
        writer.fail(error || clientWriteFailure());
        return false;
      }
      return true;
    }

    function resetIdle() {
      clearTimeout(idleTimer);
      if (!config.idleTimeoutMs) return;
      idleTimer = setTimeout(() => terminate(
        'idle',
        new TimeoutFailure('idle', 'upstream stream became idle'),
      ), config.idleTimeoutMs);
      idleTimer.unref?.();
    }

    function armFirstByte() {
      // 续跑时按「新一轮」重新武装：上一轮的首字节计时早就清掉了，不清也一样，
      // 但清掉才能保证两轮之间的 setTimeout 不会堆积。
      clearTimeout(firstByteTimer);
      firstByteTimer = null;
      if (!config.firstByteTimeoutMs) return;
      firstByteTimer = setTimeout(() => terminate(
        'first_byte',
        new TimeoutFailure('first_byte', 'upstream first byte timed out'),
      ), config.firstByteTimeoutMs);
      firstByteTimer.unref?.();
    }

    // 整个请求的总预算到期时刻。续跑复用它，**不是**给第二轮一份新预算：
    // 一次客户端请求只有一个 totalTimeoutMs（handoff §4.2）。
    let totalDeadline = 0;

    function armTotal() {
      if (!config.totalTimeoutMs) return;
      clearTimeout(totalTimer);
      totalTimer = null;
      totalDeadline ||= now() + config.totalTimeoutMs;
      totalTimer = setTimeout(() => terminate(
        'total',
        new TimeoutFailure('total', 'upstream request exceeded the total timeout'),
      ), Math.max(0, totalDeadline - now()));
      totalTimer.unref?.();
    }

    function scannerError(error) {
      throw new RuntimeFailure(`DSML normalization failed: ${error.message}`, {
        status: 502,
        type: 'api_error',
        code: error.code,
      });
    }

    function pushStructured(deltas) {
      try {
        structured.push(deltas);
      } catch (error) {
        throw structuredRuntimeFailure(error);
      }
      // 工具调用同样是「可见内容」：dsh 的首 token 判定把它算在内。
      if (Array.isArray(deltas) ? deltas.length : Boolean(deltas)) markVisible();
    }

    function feedContent(content) {
      const text = textDelta(content);
      if (!text) return '';
      const scanned = scanner.push(text);
      if (scanned.error) scannerError(scanned.error);
      if (scanned.calls.length) {
        dsmlCalls.push(...scanned.calls);
        markVisible();
      }
      if (scanned.visibleText) {
        markVisible();
        appendRuntimeText(visibleText, scanned.visibleText);
      }
      return scanned.visibleText;
    }

    /**
     * 推理通道的清洗：只把可见文本交出去，DSML 调用合并进 dsmlCalls。
     *
     * 与正文通道的差别在于失败策略——推理是辅助通道，畸形片段只丢不判整轮失败，
     * 否则一段跑偏的思考会把本来能成功的回合打成错误。
     */
    function applyReasoningDocument(text) {
      if (!text) return;
      if (body.reasoningSuppressed && !warnedReasoningWhileDisabled) {
        warnedReasoningWhileDisabled = true;
        warn(
          `Chat request ${chatResponseId} received reasoning content while `
          + 'reasoning_effort was none; the model may not honor none',
        );
      }
      const scannedReasoning = reasoningScanner.push(text);
      if (scannedReasoning.calls.length) dsmlCalls.push(...scannedReasoning.calls);
      if (scannedReasoning.error) {
        warn(`Chat reasoning channel carried malformed DSML: ${scannedReasoning.error.code}`);
        return;
      }
      if (body.reasoningSuppressed || !scannedReasoning.visibleText) return;
      markVisible();
      appendRuntimeText(reasoningText, scannedReasoning.visibleText);
      if (body.stream) {
        ensureStreamStarted();
        if (!encoder || cancelKind) return;
        emit(encoder.reasoningDelta(scannedReasoning.visibleText));
      }
    }

    function processDocument(document) {
      if (!document || typeof document !== 'object' || Array.isArray(document)) {
        throw new RuntimeFailure('upstream returned an invalid OpenAI SSE document', {
          code: 'UPSTREAM_PROTOCOL_ERROR',
        });
      }
      if (document.error) {
        throw new RuntimeFailure(
          String(document.error.message || 'WorkBuddy upstream error').slice(0, 300),
          { code: 'UPSTREAM_ERROR' },
        );
      }
      upstreamId ||= document.id;
      if (upstreamId) chatResponseId = upstreamId;
      if (upstreamCreated === null && Number.isFinite(Number(document.created))) {
        upstreamCreated = Number(document.created);
      }
      if (document.usage) upstreamUsage = document.usage;

      const choice = Array.isArray(document.choices) ? document.choices[0] : null;
      if (!choice) return;
      finishReason = choice.finish_reason || finishReason;
      const payload = choice.delta || choice.message || {};
      if (typeof payload.reasoning_content === 'string') {
        applyReasoningDocument(payload.reasoning_content);
      }
      if (typeof payload.refusal === 'string') {
        appendRuntimeText(refusalText, payload.refusal);
      }
      // 上游这条路径是「一次性返回完整 JSON 文档」，工具调用没有增量可言：
      // 统一交给装配器收下，由 finalize 按仲裁结果发一次。
      // 在这里再 emit 一次 toolDelta 会让同一条调用拿到两个 index（toolIndex 自增），
      // 客户端会执行两次；顺带也避免了在此裸 JSON.parse（参数被截断时抛错泄给客户端）。
      if (Array.isArray(payload.tool_calls)) pushStructured(payload.tool_calls);
      if (payload.content !== undefined) {
        ensureStreamStarted();
        if (body.stream && (!encoder || cancelKind)) return;
        const emittedText = feedContent(payload.content);
        if (body.stream && emittedText) {
          emit(encoder.textDelta(emittedText));
        }
      }
    }

    async function refreshCredentials(credentials) {
      if (!credentials.refreshToken) return credentials;
      try {
        const refreshed = await refreshAccountCredentials(account, upstreamClient, {
          now: now(),
          refreshSkewMs: 0,
        });
        if (refreshed?.ok) return refreshed;
        debug(`OpenAI credential refresh failed: ${refreshed?.reason || 'unknown error'}`);
        throw new RuntimeFailure('WorkBuddy account authorization failed', {
          status: 401,
          type: 'authentication_error',
          code: 'AUTH_REQUIRED',
          retryable: true,
        });
      } catch (error) {
        if (error instanceof RuntimeFailure) throw error;
        debug(`OpenAI credential refresh failed: ${error.message}`);
        throw new RuntimeFailure('WorkBuddy account authorization failed', {
          status: 401,
          type: 'authentication_error',
          code: 'AUTH_REQUIRED',
          retryable: true,
        });
      }
    }

    /**
     * 发一轮上游请求并把它读完：SSE 流与一次性 JSON 两条分支都在这里。
     *
     * 第一轮与续跑的第二轮都走它——第二轮的读法必须与第一轮逐字相同。
     */
    async function consumeUpstream(upstream) {
      const contentType = String(upstream.headers.get('content-type') || '');
      if (!contentType.includes('text/event-stream')) {
        clearTimeout(firstByteTimer);
        let payload;
        try {
          payload = await upstream.json();
        } catch {
          throw new RuntimeFailure('upstream returned a non-JSON completion', {
            code: 'UPSTREAM_PROTOCOL_ERROR',
          });
        }
        processDocument(payload);
        return;
      }
      if (!upstream.body) throw new RuntimeFailure('upstream response has no body');
      reader = upstream.body.getReader();
      resetIdle();
      const parser = createSseParser();
      while (!sawDone) {
        const read = await reader.read();
        if (read.done) {
          readerDone = true;
          if (!cancelKind) {
            for (const event of parser.finished()) processDocument(event.data);
          }
          break;
        }
        if (cancelKind) break;
        clearTimeout(firstByteTimer);
        resetIdle();
        for (const event of parser.feed(read.value)) {
          if (event.data === '[DONE]') {
            sawDone = true;
            continue;
          }
          let document = event.data;
          if (typeof document === 'string') {
            try {
              document = JSON.parse(document);
            } catch {
              throw new RuntimeFailure('upstream returned malformed OpenAI SSE JSON', {
                code: 'UPSTREAM_PROTOCOL_ERROR',
              });
            }
          }
          processDocument(document);
        }
      }
    }

    /**
     * 把「本轮解析状态」重置成一轮全新的上游响应。
     *
     * 只重置解析状态。正文/推理/拒答缓存与 encoder **绝对不重置**：正文已经逐字
     * 流给客户端，清缓存会让终态比流少一截；encoder 已经发过 role 帧，重建会发出
     * 第二个开始帧（协议违规）。downstreamStarted / responseEnded / cancelKind /
     * writer / 租约一概不动。本路径没有 finish grace 计时器（只有 Anthropic 与
     * Responses 有），所以这里没有「clearTimeout 之后忘置 null」那个坑。
     *
     * 丢弃旧 reader 之前必须真的把它关掉：consumeUpstream 在 [DONE] 处退出时
     * **不设** readerDone，finally 里只看**当前** reader——引用一置空，第一轮的上游
     * socket 就再没有代码能关（Responses 上踩过：CHANGELOG「续跑泄漏第一轮上游
     * 连接」）。cancel 的 promise 收进 pendingWrites，finally 里一并等待。
     */
    function resetChatRound() {
      if (reader && !readerDone) {
        const stale = reader;
        pendingWrites.push(
          Promise.resolve(stale.cancel('continuation round finished')).catch(() => {}),
        );
      }
      structured = createStructuredToolAssembler({
        maxBytes: structuredToolArgumentLimit(
          config.dsmlMaxBufferBytes,
          hardBytes || HARD_WRITE_BYTES,
        ),
      });
      scanner = createDsmlScanner({ maxBufferBytes: config.dsmlMaxBufferBytes });
      reasoningScanner = createDsmlScanner({ maxBufferBytes: config.dsmlMaxBufferBytes });
      dsmlCalls = [];
      finishReason = null;
      sawDone = false;
      // 上游用量按轮记账：不置空会让第二轮缺的字段回填成第一轮的数，合并就多账。
      upstreamUsage = null;
      // 旧 reader 已经读完；这一轮会新建一个，所以必须回到「未读完」，否则
      // terminate/finally 会因为 readerDone 提前返回，取消时上游请求悬挂不关。
      reader = null;
      readerDone = false;
    }

    /**
     * 收尾「一轮」上游响应：扫描器收尾 → 取消判定 → 超时/截断判定 → 调用仲裁。
     *
     * 抽成函数是为了让第二轮的收尾与第一轮**完全相同**：第二轮同样可能中途被
     * 客户端断开、同样有扫描器缓冲尾巴要补发、同样要走仲裁。
     */
    async function settleChatRound() {
      const scannedEnd = scanner.finish();
      if (scannedEnd.error) scannerError(scannedEnd.error);
      dsmlCalls.push(...scannedEnd.calls);
      // 缓冲里可能留着一截「看着像 DSML 开头」的可见尾巴（例如正文以 "<" 结尾）。
      // 非流式靠 visibleText 收尾即可，流式必须把它补发一次，否则客户端字面上丢字符。
      if (scannedEnd.visibleText) {
        appendRuntimeText(visibleText, scannedEnd.visibleText);
        if (body.stream && encoder && !cancelKind) {
          ensureStreamStarted();
          emit(encoder.textDelta(scannedEnd.visibleText));
        }
      }
      // 推理通道的收尾与正文同口径：补回缓冲里的可见尾巴，把调用交给仲裁。
      const scannedReasoningEnd = reasoningScanner.finish();
      if (scannedReasoningEnd.calls.length) dsmlCalls.push(...scannedReasoningEnd.calls);
      if (scannedReasoningEnd.error) {
        warn(`Chat reasoning channel ended with ${scannedReasoningEnd.error.code}`);
      } else if (scannedReasoningEnd.visibleText && !body.reasoningSuppressed) {
        appendRuntimeText(reasoningText, scannedReasoningEnd.visibleText);
        if (body.stream && encoder && !cancelKind) {
          ensureStreamStarted();
          emit(encoder.reasoningDelta(scannedReasoningEnd.visibleText));
        }
      }
      if (cancelKind) {
        const outputTokens = conservativeTokenEstimate(visibleText.value());
        const usage = openAIUsage(upstreamUsage, inputEstimate, outputTokens);
        const persisted = await cancelPersistence.save({
          id: chatResponseId,
          createdAt: startedAt,
          status: 'incomplete',
          body: {
            id: chatResponseId,
            status: 'incomplete',
            incomplete_details: { reason: 'canceled' },
            output: visibleText.value() ? [{
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: visibleText.value() }],
            }] : [],
          },
          usage,
          partial: { content: visibleText.value() },
        }, {
          cancelInfo: { reason: cancelReason || cancelKind, phase: 'generation' },
          partial: { content: visibleText.value() },
        });
        cancelPersisted = true;
        cancelPersistenceResult = persisted;
        if (!persisted.ok) debug(`cancel fragment not durable (${persisted.error?.message || 'storage error'})`);
        if (body.stream && persisted.ok) {
          ensureStreamStarted({ allowCanceled: true });
          if (encoder && !writer.failed) {
            writer?.writeComment('bridge-chat-canceled');
            emit(encoder.finalize({ finishReason, canceled: true }));
          }
          if (!responseEnded) {
            responseEnded = true;
            closeWriter(controller.signal.reason);
          }
        } else if (body.stream && !persisted.ok) {
          writer?.fail(persisted.error);
          if (!responseEnded) {
            responseEnded = true;
            closeWriter(persisted.error);
          }
        }
        leaseResult = {
          ok: false,
          code: cancelKind === 'backpressure' ? 'BACKPRESSURE_OVERFLOW' : 'ABORTED',
          error: cancelKind,
          durationMs: now() - startedAt,
          meta: { model: body.model, usage: {} },
        };
        return {
          canceled: true,
          result: {
            ok: false,
            started: true,
            canceled: true,
            kind: cancelReason || cancelKind,
            persistence: persisted,
          },
        };
      }
      if (timeoutKind) {
        throw controller.signal.reason instanceof RuntimeFailure
          ? controller.signal.reason
          : new TimeoutFailure(timeoutKind, `upstream ${timeoutKind} timeout`);
      }
      if (!finishReason) {
        const completedTool = structured.hasPending() || dsmlCalls.length > 0;
        if (!completedTool) {
          throw new RuntimeFailure('upstream ended without a finish reason', {
            code: 'UPSTREAM_TRUNCATED',
          });
        }
      }
      const structuredEnd = structured.finish();
      if (
        structuredEnd.invalid.length > 0
        && (structuredEnd.calls.length > 0 || dsmlCalls.length === 0)
      ) throw scannerError({
        code: 'UPSTREAM_INVALID_TOOL_CALL',
        message: 'upstream returned an invalid structured tool call',
      });
      const arbitration = arbitrateToolCalls({
        structured: structuredEnd,
        dsml: dsmlCalls,
        toolsDeclared: body.toolsDeclared,
        toolChoice: body.toolChoice,
        model: body.model,
        requestId: upstreamId || `chatcmpl-${randomUUID()}`,
        account,
        allowedToolNames: body.toolNames,
      });
      if (arbitration.warning) {
        warn(`duplicate tool formats: ${JSON.stringify(arbitration.warning)}`);
      }
      return { canceled: false, arbitration };
    }


    async function requestUpstream(credentials) {
      return upstreamClient.chat({
        accountId: account,
        credentials,
        model: body.model,
        body: body.body,
        sanitize: config.channelSanitize,
        signal: controller.signal,
      });
    }

    req.once('aborted', onAborted);
    res.on('close', onClientDisconnect);
    interruptSignal?.addEventListener('abort', onInterrupt, { once: true });

    try {
      let credentials = readCredentials(account, { now: now() });
      if (!credentials?.ok) {
        throw new RuntimeFailure('WorkBuddy account has no usable credentials', {
          status: 401,
          type: 'authentication_error',
          code: 'AUTH_REQUIRED',
          retryable: true,
        });
      }
      if (credentials.needsRefresh) credentials = await refreshCredentials(credentials);
      const applyChatEffort = () => {
        const declaration = reasoningCatalogue?.getDeclaration({
          accountId: account,
          credentials,
          model: body.model,
        }) || null;
        const applied = applyEffortToBody(body.body, body.requestedEffort, declaration);
        body.forwardedEffort = applied.forwardedEffort;
        // 客户端**显式**要求 none，上游却仍返回 reasoning_content（CHANGELOG 的
        // 已知限制）——此时正文不该透给客户端，与 Anthropic 路径对齐。
        // 只认显式意图：没声明档位（source: 'default'）不是「要求关闭思考」，
        // 那种情况照常透出推理，否则会静默砍掉既有功能。
        body.reasoningSuppressed = applied.suppressed;
      };
      applyChatEffort();

      armTotal();
      armFirstByte();
      let response = await requestUpstream(credentials);
      if (response.status === 401 && credentials.refreshToken) {
        credentials = await refreshCredentials(credentials);
        // 换号后目录可能完全不同（另一个账号的模型声明），档位必须按新目录重解析。
        applyChatEffort();
        response = await requestUpstream(credentials);
      }
      if (!response.ok) {
        const detail = await upstreamErrorDetail(response);
        throw withResetHint(upstreamError(response.status, detail), response.headers, detail);
      }

      await consumeUpstream(response);

      const round = await settleChatRound();
      if (round.canceled) return round.result;
      let calls = round.arbitration.calls;

      // ---------------------------------------------------------------- 截停续跑
      //
      // 到这里 finish_reason / 正文 / 工具调用都齐了。模型只宣布了下一步却没发工具
      // 调用时，客户端会把这一轮当作任务结束；判定层级能做的补救就是**再要一轮**。
      // 判定刻意保守（见 continuation-retry.js）：误续只多一轮，误判不续用户就永远
      // 收不到最终答复。
      const continuation = shouldContinueTurn({
        enabled: continuationRetryEnabled(config),
        finishReason,
        toolsDeclared: body.toolsDeclared,
        toolChoice: body.toolChoice,
        callCount: calls.length,
        content: visibleText.value(),
        retries: continuationCount,
        maxRetries: 1,
      });
      if (body.toolsDeclared) {
        debug(stallDiagnostic({
          proto: 'openai_chat',
          finishReason,
          retryReason: continuation.reason,
          visibleBytes: Buffer.byteLength(visibleText.value()),
          callCount: calls.length,
          prevRole: body.body?.messages?.at(-1)?.role ?? null,
        }));
      }
      let mergedUsage = null;
      if (continuation.retry) {
        continuationCount += 1;
        countContinuation(poolLoader, { cut: 1 });
        debug(`Chat ${chatResponseId} turn cut after "${visibleText.value().slice(-80)}"; retrying`);
        const firstCalls = calls;
        // 第一轮的正文长度先记下来：两轮的输出估算口径以它为界。
        const firstTextLength = visibleText.value().length;
        const firstUsage = openAIUsage(upstreamUsage, inputEstimate, conservativeTokenEstimate({
          text: visibleText.value(),
          tools: firstCalls.map((call) => call.input),
        }));
        resetChatRound();
        body.body.messages ??= [];
        body.body.messages.push({ role: 'user', content: CONTINUATION_RETRY_PROMPT });
        countContinuation(poolLoader, { retried: 1 });
        // 同一账号、同一租约：**绝不重新 pick**（那会让号池算错账）。续跑花的是同一份
        // totalTimeoutMs 预算里剩下的时间——armTotal 的截止时刻只取一次。
        armFirstByte();
        armTotal();
        let secondResponse = await requestUpstream(credentials);
        // 与第一轮同口径：令牌过期就刷新**同一个账号**再发一次，绝不重新 pick。
        if (secondResponse.status === 401 && credentials.refreshToken) {
          credentials = await refreshCredentials(credentials);
          // 换令牌后目录可能不同，档位按新目录重解析（同第一轮）。
          applyChatEffort();
          secondResponse = await requestUpstream(credentials);
        }
        if (!secondResponse.ok) {
          const detail = await upstreamErrorDetail(secondResponse);
          throw withResetHint(
            upstreamError(secondResponse.status, detail),
            secondResponse.headers,
            detail,
          );
        }
        await consumeUpstream(secondResponse);
        const second = await settleChatRound();
        if (second.canceled) return second.result;
        // 第一轮的调用一条都不能丢：第二轮没拿到调用时，它仍是本回合的结果。
        calls = mergeToolCalls(firstCalls, second.arbitration.calls, {
          requestId: upstreamId || chatResponseId,
        });
        if (second.arbitration.calls.length) countContinuation(poolLoader, { rescued: 1 });
        // 第二轮只按它自己新增的正文估输出：visibleText 是两轮的累积，整段拿去估
        // 会把第一轮的输出再数一遍。
        const secondUsage = openAIUsage(upstreamUsage, inputEstimate, conservativeTokenEstimate({
          text: visibleText.value().slice(firstTextLength),
          tools: second.arbitration.calls.map((call) => call.input),
        }));
        mergedUsage = mergeOpenAIUsage(firstUsage, secondUsage);
      }


      const usage = mergedUsage || openAIUsage(
        upstreamUsage,
        inputEstimate,
        conservativeTokenEstimate({
          text: visibleText.value(),
          tools: calls.map((call) => call.input),
        }),
      );
      const responseBody = toOpenAIResponse({
        id: upstreamId,
        created: upstreamCreated,
        content: visibleText.value(),
        reasoning: reasoningText.value(),
        refusal: refusalText.value(),
        toolCalls: new Map(calls.map((call, index) => [
          index,
          {
            id: call.id,
            name: call.name,
            arguments: JSON.stringify(call.input),
          },
        ])),
        finishReason,
        usage,
      }, body.model, { now });
      if (body.stream) {
        ensureStreamStarted();
        if (!encoder || cancelKind) {
          throw controller.signal.reason instanceof RuntimeFailure
            ? controller.signal.reason
            : clientWriteFailure();
        }
        emit(encoder.finalize({
          calls,
          finishReason,
          usage,
        }));
        if (!cancelKind && !writer?.failed && writer?.ended) {
          terminate('client', clientWriteFailure());
        }
        if (cancelKind) {
          throw controller.signal.reason instanceof RuntimeFailure
            ? controller.signal.reason
            : clientWriteFailure();
        }
        if (!writer.end()) {
          terminate('client', clientWriteFailure(writer?.failed));
          throw controller.signal.reason instanceof RuntimeFailure
            ? controller.signal.reason
            : clientWriteFailure();
        }
        responseEnded = true;
      } else {
        sendJson(res, 200, responseBody);
      }

      leaseResult = {
        ok: true,
        code: 'OK',
        durationMs: now() - startedAt,
        meta: {
          model: body.model,
          // 与 dsh 的 decodeTokens/decodeMs 同口径：首增量 → 结束。
          ttftMs: firstVisibleAt ? firstVisibleAt - startedAt : 0,
          decodeMs: firstVisibleAt ? now() - firstVisibleAt : 0,
          usage: {
            input_tokens: usage.prompt_tokens,
            output_tokens: usage.completion_tokens,
            // 号池按 cache_read_input_tokens / cache_creation_input_tokens 记账；
            // 这里不漏字段，面板的缓存命中率才不会恒为 0。
            cache_read_input_tokens: Math.max(0, Number(usage.prompt_tokens_details?.cached_tokens) || 0),
            cache_creation_input_tokens: 0,
          },
        },
      };
      return {
        ok: true,
        started: body.stream,
        account,
        durationMs: now() - startedAt,
        code: 'OK',
        responseBody,
      };
    } catch (error) {
      const failure = error instanceof RuntimeFailure
        ? error
        : new RuntimeFailure(error.message || 'internal error', {
            code: error?.code || 'INTERNAL_ERROR',
          });
      if (error instanceof ApiError) {
        failure.status = error.status;
        failure.type = error.type;
        failure.code = error.code;
      }
      leaseResult = {
        ok: false,
        code: failure.code,
        error: `${failure.message} ${failure.code}`,
        durationMs: now() - startedAt,
        meta: { model: body.model, usage: {}, resetAt: failure.resetAt || 0 },
      };
      if (cancelKind) {
        leaseResult = {
          ok: false,
          code: cancelKind === 'backpressure' ? 'BACKPRESSURE_OVERFLOW' : 'ABORTED',
          error: cancelKind,
          durationMs: now() - startedAt,
          meta: { model: body.model, usage: {} },
        };
        return {
          ok: false,
          started: true,
          canceled: true,
          kind: cancelReason || cancelKind,
        };
      }
      if (body.stream && res.headersSent && !responseEnded && failure.code !== 'ABORTED') {
        emit(encoder?.error(failure));
        responseEnded = true;
        closeWriter(failure);
        return { ok: false, started: true, error: failure };
      }
      return { ok: false, started: false, error: failure };
    } finally {
      stopTimers();
      req.off('aborted', onAborted);
      res.off('close', onClientDisconnect);
      interruptSignal?.removeEventListener('abort', onInterrupt);
      if (reader && !readerDone) {
        try {
          await reader.cancel(controller.signal.reason || 'request finished');
        } catch {
          // Best effort.
        }
      }
      await Promise.allSettled(pendingWrites);
      if (cancelKind && !cancelPersisted) {
        const output = visibleText.value() ? [{
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: visibleText.value() }],
        }] : [];
        const persisted = await cancelPersistence.save({
          id: chatResponseId,
          createdAt: startedAt,
          status: 'incomplete',
          body: {
            id: chatResponseId,
            status: 'incomplete',
            incomplete_details: { reason: 'canceled' },
            output,
          },
          partial: { content: visibleText.value() },
        }, {
          cancelInfo: { reason: cancelReason || cancelKind, phase: 'generation' },
          partial: { content: visibleText.value() },
        });
        cancelPersisted = true;
        cancelPersistenceResult = persisted;
        if (body.stream && !responseEnded) {
          if (persisted.ok) {
            ensureStreamStarted({ allowCanceled: true });
            if (encoder && !writer.failed) {
              writer?.writeComment('bridge-chat-canceled');
              emit(encoder.finalize({ finishReason, canceled: true }));
            }
          } else if (!persisted.ok) {
            writer?.fail(persisted.error);
          }
          responseEnded = true;
          closeWriter(cancelKind === 'backpressure' ? controller.signal.reason : null);
        }
      }
      if (cancelPersistenceResult?.deadLetterWritten) {
        warn(`canceled Chat fragment written to dead letter: ${chatResponseId}`);
      }
      releaseLease(leaseResult);
    }
  }

  async function chat({ req, res, body, config, clientKey = null }) {
    return chatWithCancellation({ req, res, body, config, clientKey });
  }

  async function chatWithCancellation({
    req,
    res,
    body,
    config,
    clientKey = null,
    interruptSignal = null,
  }) {
    if (body?.stream === true && config.streaming === false) {
      throw new ApiError(400, 'streaming is disabled', { code: 'streaming_disabled' });
    }
    const normalized = prepareOpenAIRequest(body, {
      defaultModel: config.defaultModel,
      toolsEnabled: config.tools,
      continuationNudge: continuationNudgeApplies({
        mode: continuationNudgeMode(config),
        headers: req?.headers || null,
        body,
        hasToolLoop: chatHasToolLoop(body),
      }),
    });
    const pool = poolLoader();
    const maxAttempts = Math.max(1, Math.min(Number(pool.maxAttempts) || 3, 5));
    const tried = [];
    let lastFailure = null;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      let acquired = acquireAccount({ exclude: tried, model: normalized.model });
      if (!acquired.lease && acquired.retryableNow) {
        acquired = await waitForBusyAccount(acquireAccount, {
          exclude: tried,
          model: normalized.model,
        }, { initial: acquired, queueWaitMs: config?.queueWaitMs });
      }
      const { lease, reason } = acquired;
      if (!lease) {
        if (!tried.length) {
          throw new ApiError(503, `号池里没有可用账号（${reason}）`, {
            type: 'service_unavailable',
            code: 'POOL_EMPTY',
          });
        }
        break;
      }
      tried.push(lease.account);
      debug(`openai api → ${lease.account}（第 ${attempt + 1} 次）`);
      const result = await executeAttempt({
        interruptSignal,
        req,
        res,
        body: normalized,
        config,
        lease,
        clientKey,
      });
      if (result.ok || result.started) return result;
      lastFailure = result.error;
      if (!result.error?.retryable) break;
      // 见 anthropic 同名逻辑：只有一个号时限流不该触发换号重试
      if (lastFailure.code === 'RATE_LIMITED' && !hasAnotherAccount(tried, normalized.model)) break;
    }

    const failure = lastFailure || new RuntimeFailure('all account attempts failed');
    if (!res.headersSent && !res.writableEnded) sendApiError(res, failure, 'openai');
    return { ok: false, error: failure };
  }

  async function catalogue(config, { refresh = false } = {}) {
    const pool = poolLoader();
    const maxAttempts = Math.max(1, Math.min(Number(pool.maxAttempts) || 3, 5));
    const tried = [];

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const { lease } = acquireAccount({ exclude: tried });
      if (!lease) break;
      tried.push(lease.account);
      const startedAt = now();
      try {
        let credentials = readCredentials(lease.account, { now: now() });
        if (!credentials?.ok) throw new Error('no credentials');
        if (credentials.needsRefresh) {
          const refreshed = await refreshAccountCredentials(lease.account, upstreamClient, {
            now: now(),
            refreshSkewMs: 0,
          });
          if (refreshed?.ok) credentials = refreshed;
        }
        const snapshot = reasoningCatalogue
          ? await reasoningCatalogue.snapshot({
              accountId: lease.account,
              credentials,
              refresh,
            })
          : null;
        const payload = snapshot ? { models: snapshot.models } : await upstreamClient.models(credentials);
        const models = mapModelCatalogue(payload, {
          defaultModel: config.defaultModel,
        });
        lease.release({
          ok: true,
          code: 'OK',
          durationMs: now() - startedAt,
          meta: { model: '', usage: {} },
        });
        return {
          models,
          source: models.some((model) => model.wb_source === 'fallback')
            ? 'fallback'
            : snapshot?.stale
              ? 'stale'
              : 'upstream',
        };
      } catch (error) {
        debug(`OpenAI model catalogue from ${lease.account} failed: ${error.message}`);
        lease.release({
          ok: false,
          code: 'UPSTREAM_ERROR',
          error: error.message,
          durationMs: now() - startedAt,
          meta: { model: '', usage: {} },
        });
      }
    }

    return {
      models: mapModelCatalogue(null, { defaultModel: config.defaultModel }),
      source: 'fallback',
    };
  }

  async function models({ res, config, refresh = false }) {
    const result = await catalogue(config, { refresh });
    sendJson(res, 200, {
      object: 'list',
      data: result.models,
    }, {
      'x-wb-model-source': result.source,
    });
  }

  async function model({ res, config, id, refresh = false }) {
    const result = await catalogue(config, { refresh });
    const modelId = decodeURIComponent(String(id || ''));
    const found = result.models.find((item) => item.id === modelId);
    if (!found) {
      throw new ApiError(404, `model not found: ${modelId}`, {
        type: 'invalid_request_error',
        code: 'model_not_found',
      });
    }
    sendJson(res, 200, found);
  }

  return {
    chat,
    chatWithCancellation,
    cancelStore: cancelPersistence,
    models,
    model,
  };
}
