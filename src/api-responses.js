import { randomUUID } from 'node:crypto';
import { ApiError } from './api-errors.js';
import { withClientKeyAttribution } from './api-attribution.js';
import {
  readAccountCredentials,
  refreshAccountCredentials,
} from './auth-store.js';
import {
  acquire as acquireLeaseDefault,
  beginTask,
  createLeaseAcquirer,
  endTask,
  loadPool,
  markPoolDirty,
  pickAccount,
  waitForBusyAccount,
} from './pool.js';
import { recordContinuation, recordWithholdReason } from './stats.js';
import { createUpstreamClient } from './upstream-client.js';
import { createSseParser } from './sse.js';
import {
  createDsmlScanner,
  structuredToolArgumentLimit,
} from './tool-calls.js';
import { createStructuredToolAssembler, arbitrateToolCalls } from './protocols/normalize.js';
import { conservativeTokenEstimate } from './protocols/anthropic.js';
import { detectAgentClient } from './continuation-nudge.js';
import {
  CONTINUATION_RETRY_PROMPT,
  announcesCompletion,
  announcesNextStep,
  awaitsConfirmation,
  continuationRetryEnabled,
  stallDiagnostic,
} from './continuation-retry.js';
import {
  CONTINUATION_INSTRUCTION_HEAD,
  blockingDetailsOf,
  blockingMessage,
  callSignature,
  resolveAllowedCalls,
  createDeclarationStreamFilter,
  createTurnController,
  createTurnLedger,
  joinVisible,
} from './turn/index.ts';
import {
  alignLiveOutputIds,
  appendResponseText,
  buildCancelEvents,
  buildProtocolEvents,
  createDeadlineTimers,
  createHistoryLoader,
  createResponseTextCache,
  createWsSessionFactory,
  mergeContinuationRounds,
  prepareResponseRequest,
  runtimeError,
  settleRoundResult,
} from './responses/index.ts';
import {
  baseResponse,
  completedResponseBody,
  createResponsesStreamEncoder,
  responseEvents,
  responseUsage,
} from './protocols/responses.js';
import {
  PRODUCTION_KEEPALIVE_MS,
  canWriteHttp,
  createHttpEventWriter,
  withTimeout,
} from './stream-control.js';
import {
  createResponsesStore,
  mergePartialOutput,
} from './responses-store.js';
import { debug, warn } from './log.js';
import { applyEffortToBody } from './reasoning-effort.js';

/**
 * 会话身份：同一段用户文本在不同客户端会话里必须是不同回合。
 *
 * 只用内容做键会让两个互不相关的会话（相同的首条与末条 user 文本、相同下标）
 * 共享一份台账，等待状态就会串台。客户端给什么就用什么，拿不到就退回纯内容键。
 */
function sessionScope(headers) {
  if (!headers) return '';
  const read = (name) => {
    if (typeof headers.get === 'function') return String(headers.get(name) || '');
    return String(headers[name] ?? headers[name.toLowerCase()] ?? '');
  };
  for (const name of ['session_id', 'x-session-id', 'x-codex-window-id', 'conversation_id']) {
    const value = read(name).trim();
    if (value) return value;
  }
  return '';
}

function streamHeaders() {
  return {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  };
}

async function upstreamDetail(response) {
  try {
    const raw = (await response.text()).slice(0, 16 * 1024);
    const document = JSON.parse(raw);
    return String(
      document?.error?.message || document?.msg || document?.message || '',
    ).slice(0, 300);
  } catch {
    return '';
  }
}

function parseOptions(options) {
  const config = {
    enabled: options.enabled === true || options.openai === true || options.anthropic === true,
    openai: options.openai === true,
    streaming: options.streaming !== false,
    tools: options.tools !== false,
    responsesPersistence: options.responsesPersistence !== false,
    responsesNudge: options.responsesNudge === true,
    // 环境变量覆盖在判定点（continuationRetryEnabled）里做，这里只做类型归一。
    continuationRetry: typeof options.continuationRetry === 'boolean'
      ? options.continuationRetry
      : true,
    requireApiKey: options.requireApiKey === true,
    remoteRequireKey: options.remoteRequireKey === true,
    trustProxy: options.trustProxy === true,
    channelSanitize: options.channelSanitize !== false,
    defaultModel: String(options.defaultModel || 'deepseek-v4.1-flash'),
    dsmlMaxBufferBytes: Number(options.dsmlMaxBufferBytes || 2 * 1024 * 1024),
    firstByteTimeoutMs: Number(options.firstByteTimeoutMs || 60000),
    idleTimeoutMs: Number(options.idleTimeoutMs || 120000),
    finishGraceMs: Number(options.finishGraceMs || 5000),
    totalTimeoutMs: Number(options.totalTimeoutMs || 600000),
  };
  return config;
}

/**
 * 影子写入的开关（§6 S3a：默认关闭，显式试点）。
 *
 * 判定只写这一处：持久化开关没被关掉，且客户端**显式** `store:true`。
 * 取消、失败、`store:false`、`responsesPersistence=false` 全都不写——其中取消与失败
 * 不需要各自判断一次，因为影子只在正常 finalize 那个点提交，而所有取消/超时都提前
 * return 了。判定散成好几份之后，早晚有一份会漂移。
 */
function turnShadowEnabled(config, body) {
  return config.responsesPersistence !== false && body?.store === true;
}

/**
 * 运行时自建 store 时的影子试点开关：默认关闭，只能显式打开。
 *
 * 外部注入的 store 自己持有 shadow 门（见 responses-store.js），这里不覆盖它；
 * 这条只决定 createResponsesRuntime 自己创建 store 时传什么。环境变量优先于
 * 构造参数，和续跑应急开关同一口径：进程启动时不方便改调用方，但能明确关回。
 */
function turnShadowPilotEnabled(options = {}) {
  const override = String(process.env.WB_TURN_SHADOW ?? '').trim();
  if (/^(0|false|no|off)$/i.test(override)) return false;
  if (/^(1|true|yes|on)$/i.test(override)) return true;
  return options.turnShadow === true;
}

export function createResponsesRuntime(options = {}) {
  const {
    upstreamClient = createUpstreamClient(),
    reasoningCatalogue = null,
    readCredentials = readAccountCredentials,
    poolLoader = loadPool,
    now = Date.now,
    keepaliveMs: injectedKeepaliveMs,
    softBytes = 256 * 1024,
    hardBytes = 1024 * 1024,
    writerFactory = createHttpEventWriter,
    persistTimeoutMs = 2000,
    wsCancelWaitMs = 5000,
  } = options;
  // 新路径统一走租约；测试仍可注入旧的 pick/begin/end，适配层保证
  // begin 与 end 各被调用一次，且 release 幂等。
  const acquireAccount = options.acquire
    || (options.pick || options.begin || options.end
      ? createLeaseAcquirer({
          pick: options.pick || pickAccount,
          begin: options.begin || beginTask,
          end: options.end || endTask,
        })
      : acquireLeaseDefault);
  // 显式 account（HEAD 时代 execute({ account }) 的兼容面）：旧版把它直接交给
  // begin/end 占位结算，给定账号就用它、不重新选号，也不做额外的存在性校验。
  const beginExplicit = options.begin || beginTask;
  const endExplicit = options.end || endTask;

  function leaseForAccount(name) {
    beginExplicit(name);
    let released = false;
    return {
      account: name,
      model: '',
      startedAt: now(),
      get released() {
        return released;
      },
      // 与 accounts/lease.ts 的 createLeaseAcquirer 同口径：只结算一次。
      release(result) {
        if (released) return false;
        released = true;
        endExplicit(name, result ?? { ok: false, code: 'DISPATCH_ERROR', durationMs: 0 });
        return true;
      },
    };
  }
  const keepaliveMs = injectedKeepaliveMs === undefined
    ? PRODUCTION_KEEPALIVE_MS
    : Number(injectedKeepaliveMs);
  const cancelWaitMs = Math.max(1, Number(wsCancelWaitMs) || 5000);
  const store = options.store || options.cancelPersistence
    || createResponsesStore({ now, shadow: turnShadowPilotEnabled(options) });
  let retriedDeadLetters = false;

  /**
   * 影子计数器基线。
   *
   * store.shadowStats() 报的是**累计值**，而 stats.js 的 shadowDropped / versionConflict
   * 记的是"这一次新增多少"。把累计值整个加进去，每个请求都会把历史重复加一遍——
   * 计数器只会恶性增长，反而看不出到底丢了多少。所以只交出差值，并立刻推进基线。
   */
  const shadowSeen = { dropped: 0, stale: 0 };

  function countShadowDelta() {
    try {
      const stats = typeof store.shadowStats === 'function' ? store.shadowStats() : null;
      if (!stats) return;
      const dropped = Number(stats.dropped) || 0;
      const stale = Number(stats.stale) || 0;
      const deltaDropped = Math.max(0, dropped - shadowSeen.dropped);
      const deltaStale = Math.max(0, stale - shadowSeen.stale);
      shadowSeen.dropped = dropped;
      shadowSeen.stale = stale;
      if (deltaDropped || deltaStale) {
        countContinuation({ shadowDropped: deltaDropped, versionConflict: deltaStale });
      }
    } catch (error) {
      // 影子是旁路：读数失败同样只是旁路噪声，不能冒泡进请求。
      debug(`turn shadow counter read failed: ${error.message}`);
    }
  }


  /**
   * 回合台账：桥接自己持有「当前用户回合」。
   *
   * 这是唯一能放行"在同一用户回合继续"的地方。放在 runtime 上而不是单次请求里，
   * 因为无进展预算必须跨请求累计——Codex 再发一次请求不等于有了进展。
   */
  const turnLedger = createTurnLedger({ now, maxNoProgress: 1 });

  // 回合控制器：观察与提交的顺序只在这里维护，运行时不再自己拼台账调用。
  const turnController = createTurnController({ ledger: turnLedger });

  /**
   * 记一次「回合被截停」的计数。
   *
   * 三个数缺一不可：cut（判定为截停）/ retried（真的又发了一轮）/ rescued
   * （续跑后拿到了工具调用）。没有 rescued/retried 这个比值，就无从判断这次修复
   * 到底有没有用——这正是上一轮误修三次都没发现的原因。
   */
  function countContinuation(delta) {
    try {
      recordContinuation(poolLoader(), delta);
      markPoolDirty();
    } catch (error) {
      // 计数失败不能影响请求本身。
      debug(`continuation counter failed: ${error.message}`);
    }
  }

  /**
   * 记一次扣留原因。原因由 stats.js 的白名单收敛，白名单外归 other——
   * 面板要的是"为什么被拦"的分布，不是某一次的正文。
   */
  function countWithholdReason(reason) {
    try {
      recordWithholdReason(poolLoader(), reason);
      markPoolDirty();
    } catch (error) {
      debug(`withhold reason counter failed: ${error.message}`);
    }
  }

  function applyReasoningEffort(prepared, account, credentials) {
    const declaration = reasoningCatalogue?.getDeclaration({
      accountId: account,
      credentials,
      model: prepared.model,
    }) || null;
    const applied = applyEffortToBody(
      prepared.body,
      prepared.requestedEffort,
      declaration,
    );
    prepared.forwardedEffort = applied.forwardedEffort;
    // 客户端**显式**要求 none，上游却仍返回 reasoning_content（CHANGELOG 的
    // 已知限制）——此时正文不该透给客户端，与 Anthropic 路径对齐。
    // 只认显式意图：没声明档位（source: 'default'）不是「要求关闭思考」，
    // 那种情况照常透出推理，否则会静默砍掉既有功能。
    prepared.reasoningSuppressed = applied.suppressed;
    return applied.forwardedEffort;
  }

  async function ensureDeadLetterRetry() {
    if (retriedDeadLetters) return;
    retriedDeadLetters = true;
    try {
      await store.retryDeadLetters?.();
    } catch (error) {
      warn(`dead-letter startup retry failed: ${error.code || error.message}`);
    }
  }

  async function refresh(account, credentials) {
    if (!credentials?.refreshToken) return credentials;
    try {
      const refreshed = await refreshAccountCredentials(account, upstreamClient, {
        now: now(),
        refreshSkewMs: 0,
      });
      if (refreshed?.ok) return refreshed;
      debug(`Responses credential refresh failed: ${refreshed?.reason || 'unknown error'}`);
      return credentials;
    } catch (error) {
      debug(`Responses credential refresh failed: ${error.message}`);
      return credentials;
    }
  }

  const loadHistory = createHistoryLoader({ store, ensureDeadLetterRetry });

  async function setupAttempt({
    req,
    res,
    body,
    config: rawConfig,
    lease,
    prepared,
    previousResponseId,
    prior,
    history = [],
    clientKey = null,
    transport = 'http',
    // WebSocket 会话层给的会话范围。HTTP 有会话头时以会话头为准（见 turnScope），
    // 拿不到请求头时（WS 只交出 clientKey）才用它——回合域不许自己猜会话身份。
    scope = '',
    interruptSignal = null,
    sendWs = null,
    onAttempt = null,
    onDone = null,
  }) {
    const config = parseOptions(rawConfig || {});
    const account = lease.account;
    const requestStarted = now();
    const responseId = `resp_${randomUUID().replaceAll('-', '')}`;
    // end_turn=false 只在已用探针验证过的客户端上下发。codex 0.160.0 读到它会
    // 在同一回合再发一次请求；dsh 0.2.1-rc.5 忽略它，所以对它下发只是噪音。
    const codexClient = detectAgentClient({ headers: req?.headers || null, body }) === 'codex';
    const createdAt = Math.floor(now() / 1000);
    const controller = new AbortController();
    // 定时器板：clear 之后必须置空，这条不变量封在 responses/deadlines.ts 里。
    const timers = createDeadlineTimers({
      config,
      now,
      onTimeout: (kind, error) => timeout(kind, error),
    });
    const writer = transport === 'http'
      ? writerFactory(res, {
          protocol: 'responses',
          // The HTTP stream may already be ended when a queued cancel is
          // observed. The writer must stay one terminal resource per request.
          canWrite: () => canWriteHttp(res),
          softBytes,
          hardBytes,
          onOverflow: (error) => cancel('backpressure', error, { forceWriter: false }),
          onWriteFailure: (error) => {
            if (!finished && !canceling) {
              void cancel('network_disconnect', error instanceof ApiError
                ? error
                : runtimeError(
                    error?.message || 'client response write failed',
                    'CLIENT_DISCONNECTED',
                    { status: 499 },
                  ));
            }
          },
        })
      : null;
    let reader = null;
    let readerDone = false;
    let readerCancellation = null;
    let response = null;
    let upstreamAccepted = false;
    let downstreamStarted = false;
    let leaseReleased = false;
    let cancelPromise = null;
    // 续跑丢弃的上一轮 reader：关闭动作是异步的，必须留引用等到 finally 再结算，
    // 否则「发出关闭」和「请求返回」会赛跑，测试里看到的就是连接仍然开着。
    const retiredReaders = [];
    let cancelKind = null;
    let canceling = false;
    let finished = false;
    let sequence = 0;
    let finishReason = null;
    let usage = null;
    let phase = 'opening';
    let sawDone = false;
    let warnedReasoningWhileDisabled = false;
    // 首个「可见」增量的时刻（正文/推理/工具调用任一）。decode 窗口从这里算起，
    // 与 dsh 的 t_firstToken 同口径。
    let firstVisibleAt = 0;
    const markVisible = () => { if (!firstVisibleAt) firstVisibleAt = now(); };
    let parser = null;
    let liveEncoder = null;
    // 声明过滤器按请求创建：压住的尾巴属于本轮流，跨请求复用会把上一轮的字漏进来。
    // 上游把状态声明和正文放在同一条增量里，只有在这里就剥掉，客户端看到的流才
    // 等于终态正文——终态的剥离发生在 observeRound，回不到已经发出去的字节。
    const liveDeclarationFilter = createDeclarationStreamFilter();
    const priorIds = new Set(prior.map((item) => item?.id));

    // 一轮上游请求的累加器：正文/推理缓存、结构化调用装配器、DSML 扫描器。
    // 截停续跑会把它们整组重建（见 resetRound），所以是 let 而不是 const。
    let visibleText = createResponseTextCache({ hardBytes });
    let reasoningText = createResponseTextCache({ hardBytes });
    let structured = createStructuredToolAssembler({
      maxBytes: structuredToolArgumentLimit(config.dsmlMaxBufferBytes, hardBytes),
    });
    let scanner = createDsmlScanner({
      maxBufferBytes: config.dsmlMaxBufferBytes,
    });
    // 推理通道单独一把扫描器：模型常把工具调用写进思考里，那条通道以前不过扫描器，
    // 于是原始标记既泄漏给用户，又少执行一次本该发生的调用。
    let reasoningScanner = createDsmlScanner({
      maxBufferBytes: config.dsmlMaxBufferBytes,
    });
    let dsmlCalls = [];

    /**
     * 重置成「一轮全新的上游请求」。
     *
     * 上面这些累加器原本按「一次请求」写死。截停续跑要再要一轮，而第二轮必须从零
     * 累积（否则 `scanner.finish()` 已经被调用过、正文会被拼进第一轮的缓存里，
     * 去重就无从下手）。第一轮在 `snapshot(true)` 里定格成 `firstResult` 之后调它。
     */
    function resetRound() {
      // 丢弃旧 reader 之前必须真的把它关掉。consumeSse 在 [DONE] 处退出时**不设**
      // readerDone，唯一的兜底是 finally 里的 `if (reader && !readerDone) cancelReader`，
      // 而它只看**当前** reader。这里一旦把引用置空，第一轮的上游 socket 就再没有
      // 任何代码能关，只能等内核回收。cancel 的 promise 单独收着，finally 里一并等待。
      if (reader && !readerDone) {
        const stale = reader;
        retiredReaders.push(
          Promise.resolve().then(() => stale.cancel('continuation round finished')).catch(() => {}),
        );
      }
      continuationRound = true;
      visibleText = createResponseTextCache({ hardBytes });
      reasoningText = createResponseTextCache({ hardBytes });
      structured = createStructuredToolAssembler({
        maxBytes: structuredToolArgumentLimit(config.dsmlMaxBufferBytes, hardBytes),
      });
      scanner = createDsmlScanner({ maxBufferBytes: config.dsmlMaxBufferBytes });
      reasoningScanner = createDsmlScanner({ maxBufferBytes: config.dsmlMaxBufferBytes });
      dsmlCalls = [];
      finishReason = null;
      usage = null;
      sawDone = false;
      parser = null;
      // 上一轮的 reader 已经读完；这一轮会新建一个，所以必须回到「未读完」，
      // 否则 cancelReader 会因为 readerDone 提前返回，取消时上游请求悬挂不关。
      reader = null;
      readerCancellation = null;
      readerDone = false;
    }

    // 已经续跑过的次数。上限 1：第二次仍是纯文字就必须收尾，否则就是死循环。
    let continuationCount = 0;
    /**
     * 当前这一轮是不是「续跑轮」。
     *
     * 续跑轮里正文**不**发 live 增量：第一轮的正文已经逐字流给客户端了，第二轮
     * 又要跟它去重合并（joinContinuationText），逐字再流一遍就是把同一句话发两遍，
     * 而且 settleRound 随后会用「更长的 live」覆盖终态，把去重结果又冲掉。
     * 所以续跑轮里终态是正文的唯一权威来源，由 cancelEvents 一次性补齐
     * （finalDeltas:false 会按 live 已发长度裁剪，这里正好只剩去重后的增量）。
     */
    let continuationRound = false;
    const resumedRecord = config.responsesNudge && previousResponseId
      ? await store.get(previousResponseId).catch(() => null)
      : null;
    const canResume = resumedRecord?.status === 'incomplete'
      && resumedRecord.body?.incomplete_details?.reason === 'canceled';
    const persistedPrompt = canResume
      ? [
          '[Responses continuation] The previous response was truncated by cancellation.',
          'Continue from the persisted context without repeating completed work.',
        ].join(' ')
      : null;
    if (persistedPrompt) {
      prepared.body.messages ??= [];
      prepared.body.messages.push({ role: 'system', content: persistedPrompt });
    }

    function release(result) {
      if (leaseReleased) return;
      leaseReleased = true;
      lease.release(withClientKeyAttribution(result, clientKey, 'openai_responses'));
    }

    function cancelReader(reason) {
      if (!reader || readerDone) return;
      if (!readerCancellation) {
        readerCancellation = Promise.resolve()
          .then(() => reader.cancel(reason))
          .catch(() => {});
      }
    }

    function transform(event) {
      const copy = (value) => {
        if (Array.isArray(value)) return value.map(copy);
        if (!value || typeof value !== 'object') return value;
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copy(item)]));
      };
      const data = copy(event.data);
      if (data.response && ![
        'response.completed',
        'response.incomplete',
        'response.failed',
        'response.created',
        'response.in_progress',
      ].includes(event.type)) {
        data.response.output = data.response.output?.filter((item) => (
          item?.id && !priorIds.has(item.id)
        )) || [];
      }
      return {
        type: event.type,
        data: { ...data, sequence_number: sequence++ },
      };
    }

    function emit(events) {
      if (!writer || writer.ended || writer.failed) return false;
      return writer.writeEvents((events || []).map(transform));
    }

    function publishWs(events) {
      if (transport !== 'ws' || typeof sendWs !== 'function') return false;
      for (const event of (events || []).map(transform)) {
        try {
          if (!sendWs(event)) return false;
        } catch (error) {
          if (['ERR_STREAM_WRITE_AFTER_END', 'EPIPE', 'ECONNRESET'].includes(error?.code)) {
            return false;
          }
          return false;
        }
      }
      return true;
    }

    function publishLive(events) {
      if (!events?.length) return true;
      if (transport === 'http') return emit(events);
      if (transport !== 'ws') return true;
      const published = publishWs(events);
      if (!published && !canceling) {
        void cancel('network_disconnect', runtimeError(
          'client websocket stopped accepting Responses events',
          'CLIENT_DISCONNECTED',
          { status: 499 },
        ));
      }
      return published;
    }

    function pushStructured(deltas) {
      try {
        structured.push(deltas);
      } catch (error) {
        throw runtimeError(
          error?.message || 'structured tool arguments are invalid',
          error?.code || 'UPSTREAM_INVALID_TOOL_CALL',
        );
      }
      // 工具调用同样是「可见内容」：dsh 的首 token 判定把它算在内。
      if (Array.isArray(deltas) ? deltas.length : Boolean(deltas)) markVisible();
    }

    function snapshot(final = false) {
      const snapshotValue = final ? structured.finish() : structured.snapshot();
      const calls = Array.isArray(snapshotValue) ? snapshotValue : (snapshotValue.calls || []);
      const invalidCalls = Array.isArray(snapshotValue) ? [] : (snapshotValue.invalid || []);
      const scanned = final ? scanner.finish() : { visibleText: '', calls: [], error: null };
      const scannedReasoning = final
        ? reasoningScanner.finish()
        : { visibleText: '', calls: [], error: null };
      const truncation = scanned.error?.code === 'DSML_TRUNCATED';
      if (scanned.error && !truncation) {
        throw runtimeError('upstream DSML tool call is malformed', scanned.error.code);
      }
      if (final) {
        // 推理通道的收尾与正文同口径：把缓冲里的可见尾巴补回去，把调用交给仲裁。
        if (scannedReasoning.calls.length) dsmlCalls.push(...scannedReasoning.calls);
        if (scannedReasoning.error) {
          warn(`Responses reasoning channel ended with ${scannedReasoning.error.code}`);
        } else if (scannedReasoning.visibleText && !prepared.reasoningSuppressed) {
          appendResponseText(reasoningText, scannedReasoning.visibleText);
        }
      }
      if (
        final
        && invalidCalls.length
        && (calls.length || !dsmlCalls.length)
      ) {
        throw runtimeError(
          'upstream produced an invalid structured tool call',
          'UPSTREAM_INVALID_TOOL_CALL',
        );
      }
      const arbitration = arbitrateToolCalls({
        structured: { calls, invalid: invalidCalls },
        dsml: [...dsmlCalls, ...(scanned.calls || [])],
        toolsDeclared: prepared.toolsDeclared,
        toolChoice: prepared.toolChoice,
        model: prepared.model,
        requestId: responseId,
        account,
        allowedToolNames: prepared.toolNames,
      });
      const selectedCalls = prepared.parallelToolCalls === false
        ? arbitration.calls.slice(0, 1)
        : arbitration.calls;
      if (final && scanned.visibleText) {
        appendResponseText(visibleText, scanned.visibleText);
      }
      const content = visibleText.value();
      const completion = conservativeTokenEstimate({
        text: content,
        tools: selectedCalls.map((call) => call.input),
      });
      return {
        content,
        reasoning: reasoningText.value(),
        calls: selectedCalls,
        callsComplete: !invalidCalls.length,
        usage: {
          prompt_tokens: Number(usage?.prompt_tokens ?? usage?.input_tokens ?? inputTokens),
          completion_tokens: Number(
            usage?.completion_tokens ?? usage?.output_tokens ?? completion,
          ),
          reasoning_tokens: Number(
            usage?.completion_tokens_details?.reasoning_tokens
              ?? usage?.reasoning_tokens
              ?? 0,
          ),
          // 上游把缓存命中放在两个位置之一，取第一个有值的。
          cached_tokens: Number(
            usage?.prompt_cache_hit_tokens
              ?? usage?.prompt_tokens_details?.cached_tokens
              ?? 0,
          ),
        },
        // 信封被截断时仍报 length：半截参数不构成可执行调用，客户端必须看到
        // incomplete 而不是「任务正常完成」——这是既有契约（见 responses.test.mjs
        // 「Responses DSML 流只发送完整工具调用」）。
        // 但 length 会被续跑判定挡在门外（它只认 stop），于是「模型把信封写进正文
        // 却没写完」这条最常见的截停路径既不续跑、又让用户以为回合正常结束。
        // 所以额外把截断这个事实传给判定层，由它决定要不要再要一轮。
        finishReason: truncation ? 'length' : finishReason,
        dsmlTruncated: truncation,
      };
    }

    const inputTokens = conservativeTokenEstimate(prepared.body);

    function keepalive() {
      if (finished || writer?.failed || writer?.ended) return;
      const snapshotValue = snapshot(false);
      emit([{
        type: 'response.in_progress',
        data: {
          type: 'response.in_progress',
          response: baseResponse({
            id: responseId,
            model: prepared.model,
            createdAt,
            output: prior,
            store: body.store === true,
            previousResponseId,
            request: prepared,
            status: 'in_progress',
            usage: responseUsage(
              snapshotValue.usage.prompt_tokens,
              snapshotValue.usage.completion_tokens,
            ),
          }),
        },
      }]);
    }

    function protocolEvents(finalBody, retainItemIdentity = true) {
      return buildProtocolEvents(finalBody, { prior, retainItemIdentity });
    }

    function cancelEvents(finalBody, options = {}) {
      return buildCancelEvents(finalBody, {
        prior,
        live: liveEncoder?.snapshot(),
        closedTypes: liveEncoder?.closedItemTypes?.() || [],
        ...options,
      });
    }

    async function terminalFailure(kind, error) {
      if (finished) return cancelPromise;
      finished = true;
      canceling = true;
      cancelKind = kind;
      controller.abort(error);
      timers.clear();
      cancelReader(error);
      cancelPromise = (async () => {
        const live = liveEncoder?.snapshot();
        if (live?.content) visibleText.set(live.content);
        if (live?.reasoning) reasoningText.set(live.reasoning);
        let retained = {
          content: visibleText.value(),
          reasoning: reasoningText.value(),
          calls: [],
          usage: {},
        };
        try {
          retained = snapshot(false);
        } catch (snapshotError) {
          debug(`Responses terminal snapshot failed: ${snapshotError.message}`);
        }
        release({
          ok: false,
          code: error.code || 'UPSTREAM_ERROR',
          error: `${kind} ${error.message || ''}`.trim(),
          durationMs: now() - requestStarted,
          meta: { model: prepared.model, usage: {} },
        });
        const failed = completedResponseBody({
          id: responseId,
          model: prepared.model,
          createdAt,
          prior,
          reasoning: retained.reasoning,
          content: retained.content,
          calls: retained.calls,
          registry: prepared.tools,
          error: { code: error.code || 'UPSTREAM_ERROR', message: error.message },
          previousResponseId,
          request: prepared,
        });
        failed.status = 'failed';
        if (transport === 'http' && body.stream === true) {
          if (downstreamStarted && writer && !writer.failed) {
            emit(cancelEvents(failed, {
              finalDeltas: !live?.content,
              finalReasoningDeltas: !live?.reasoning,
            }));
            if (!writer.end()) writer.fail(error);
          } else {
            writer?.fail(error);
          }
        } else if (transport === 'ws') {
          if (ensureWsLifecycle()) {
            publishWs(cancelEvents(failed, {
              finalDeltas: !live?.content,
              finalReasoningDeltas: !live?.reasoning,
            }));
          }
        }
        return {
          ok: false,
          error,
          failure: true,
          started: transport === 'http' ? Boolean(res?.headersSent) : Boolean(response),
          responseId,
        };
      })();
      return cancelPromise;
    }

    function start() {
      if (downstreamStarted) return true;
      const isStream = body.stream === true || transport === 'ws';
      // ServerResponse emits 'close' once after the request has been read,
      // even when the client is still connected. Only a response that has
      // entered its writable lifecycle can indicate a lost downstream.
      if (transport === 'http') res?.on('close', onClose);
      response ||= initialResponse();
      if (!upstreamAccepted) return false;
      if (transport === 'ws') {
        if (!ensureWsLifecycle()) {
          void cancel('network_disconnect', runtimeError(
            'client websocket closed before Responses lifecycle events',
            'CLIENT_DISCONNECTED',
            { status: 499 },
          ));
          return false;
        }
        liveEncoder = createResponsesStreamEncoder({
          response,
          maxBytes: hardBytes,
          retain: 'error',
        });
        return true;
      }
      if (transport === 'http' && isStream) {
        // Do not commit a success status until the upstream has accepted the
        // request. Before this point a retryable account failure can still be
        // transparently retried by create().
        if (!upstreamAccepted) return;
        if (!canWriteHttp(res)) {
          void cancel('network_disconnect', runtimeError(
            'client disconnected before SSE response',
            'CLIENT_DISCONNECTED',
            { status: 499 },
          ));
          return false;
        }
        try {
          res.writeHead(200, streamHeaders());
        } catch (error) {
          void cancel('network_disconnect', runtimeError(
            error.message || 'client SSE response failed',
            'CLIENT_DISCONNECTED',
            { status: 499 },
          ));
          return false;
        }
        downstreamStarted = true;
        if (!emit(responseEvents({ response }).slice(0, 2))) {
          return false;
        }
        if (writer?.failed || writer?.ended || canceling) return false;
        liveEncoder = createResponsesStreamEncoder({
          response,
          maxBytes: hardBytes,
          retain: 'error',
        });
        timers.startKeepalive(keepaliveMs, keepalive);
        return true;
      }
      downstreamStarted = true;
      return true;
    }

    function initialResponse() {
      return baseResponse({
        id: responseId,
        model: prepared.model,
        createdAt,
        output: prior,
        store: body.store === true,
        previousResponseId,
        request: prepared,
      });
    }

    function ensureWsLifecycle() {
      if (transport !== 'ws') return false;
      if (downstreamStarted) return true;
      response ||= initialResponse();
      if (!publishWs(responseEvents({ response }).slice(0, 2))) return false;
      downstreamStarted = true;
      return true;
    }

    function timeout(kind, error) {
      if (cancelKind) return;
      void terminalFailure(kind, error);
    }

    async function persistFinal(finalBody, result, canceled = false) {
      if (!config.responsesPersistence || body.store === false) {
        return { ok: false, skipped: true };
      }
      const storedInput = Array.isArray(history) ? [...history] : [];
      if (typeof body.instructions === 'string' && body.instructions) {
        storedInput.unshift({
          type: 'message',
          role: 'system',
          content: [{ type: 'input_text', text: body.instructions }],
        });
      }
      if (typeof body.input === 'string') {
        storedInput.push({
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: body.input }],
        });
      } else if (Array.isArray(body.input)) {
        storedInput.push(...body.input);
      }
      const saveOptions = {
        timeoutMs: persistTimeoutMs,
        marker: body.input,
        ...(canceled ? {
          cancelInfo: { reason: cancelKind, phase },
          partial: { content: result.content, toolCalls: result.calls },
        } : {}),
      };
      const persisted = await store.save({
        id: responseId,
        createdAt: requestStarted,
        status: finalBody.status,
        body: {
          ...finalBody,
          store: true,
          _bridgeInput: storedInput,
          _bridgeMeta: { version: 1, outputOffset: prior.length },
        },
        usage: result.usage,
        partial: { content: result.content, toolCalls: result.calls },
      }, saveOptions);
      return canceled ? {
        ok: persisted.ok,
        ...(persisted.error ? { error: persisted.error } : {}),
        deadLetterWritten: persisted.deadLetterWritten === true,
      } : persisted;
    }

    async function cancel(kind, reason, { forceWriter = true } = {}) {
      if (canceling) return cancelPromise;
      if (kind === 'backpressure') {
        canceling = true;
        cancelKind = kind;
        finishReason = 'cancel';
        controller.abort(reason);
        timers.clear();
        cancelReader(reason);
        const live = liveEncoder?.snapshot();
        if (live?.content) visibleText.set(live.content);
        if (live?.reasoning) reasoningText.set(live.reasoning);
        release({
          ok: false,
          code: 'BACKPRESSURE_OVERFLOW',
          error: `${kind} ${reason?.message || reason || ''}`.trim(),
          durationMs: now() - requestStarted,
          meta: { model: prepared.model, usage: {} },
        });
        cancelPromise = (async () => {
          try {
            const retained = snapshot(false);
            const partial = {
              content: retained.content,
              toolCalls: retained.callsComplete ? retained.calls : [],
            };
            let cancelBody = completedResponseBody({
              id: responseId,
              model: prepared.model,
              createdAt,
              prior,
              reasoning: retained.reasoning,
              content: retained.content,
              calls: retained.calls,
              registry: prepared.tools,
              usage: retained.usage,
              canceled: true,
              previousResponseId,
              request: prepared,
            });
            cancelBody.output = mergePartialOutput(cancelBody.output, partial);
            alignLiveOutputIds(cancelBody, liveEncoder?.snapshot(), prior.length);
            const persisted = await persistFinal(cancelBody, retained, true);
            if (persisted.deadLetterWritten) {
              warn(`canceled Responses fragment written to dead letter: ${responseId}`);
            }
            finished = true;
            writer?.fail(reason || writer?.failed);
            return {
              ok: false,
              canceled: true,
              responseId,
              kind,
              persistence: persisted,
            };
          } catch (error) {
            warn(`Responses backpressure persistence failed: ${error.message}`);
            finished = true;
            writer?.fail(error);
            return {
              ok: false,
              canceled: true,
              responseId,
              kind,
              persistence: { ok: false, error },
            };
          }
        })();
        return cancelPromise;
      }
      canceling = true;
      cancelKind = kind;
      finishReason = 'cancel';
      // Network disconnects must stop future writes but a realtime terminal
      // event is only sent after cancellation persistence succeeds. Other
      // explicit interrupts keep the writer usable for the same contract.
      // Abort the upstream first, but keep the writer open until persistence
      // has produced either a durable incomplete record or a failed terminal.
      if (forceWriter && kind === 'backpressure') writer?.fail(reason);
      controller.abort(reason);
      timers.clear();
      cancelPromise = (async () => {
        let persisted = { ok: false, skipped: true };
        try {
          cancelReader(reason);
          release({
            ok: false,
            code: kind === 'backpressure' ? 'BACKPRESSURE_OVERFLOW' : 'CANCELED',
            error: `${kind} ${reason?.message || reason || ''}`.trim(),
            durationMs: now() - requestStarted,
            meta: { model: prepared.model, usage: {} },
          });
          const retained = snapshot(false);
          const partial = {
            content: retained.content,
            toolCalls: retained.callsComplete ? retained.calls : [],
          };
          let cancelBody = completedResponseBody({
            id: responseId,
            model: prepared.model,
            createdAt,
            prior,
            reasoning: retained.reasoning,
            content: retained.content,
            calls: retained.calls,
            registry: prepared.tools,
            usage: retained.usage,
            canceled: true,
            previousResponseId,
            request: prepared,
          });
          cancelBody.reasoning = retained.reasoning || '';
          cancelBody.calls = retained.calls || [];
          cancelBody.output = mergePartialOutput(cancelBody.output, partial);
          alignLiveOutputIds(cancelBody, liveEncoder?.snapshot(), prior.length);
          persisted = await persistFinal(cancelBody, retained, true);
          if (!persisted.ok && !persisted.skipped) {
            finished = true;
            const failed = completedResponseBody({
              id: responseId,
              model: prepared.model,
              createdAt,
              prior,
              reasoning: retained.reasoning,
              content: retained.content,
              calls: retained.callsComplete ? retained.calls : [],
              registry: prepared.tools,
              usage: retained.usage,
              error: {
                code: 'CANCELLATION_PERSISTENCE_FAILED',
                message: persisted.error?.message || 'cancellation persistence failed',
              },
              previousResponseId,
              request: prepared,
            });
            failed.status = 'failed';
            if (transport === 'ws') {
              const live = liveEncoder?.snapshot();
              publishWs(cancelEvents(failed, {
                finalDeltas: !live?.content,
                finalReasoningDeltas: !live?.reasoning,
              }));
            } else if (downstreamStarted && canWriteHttp(res)) {
              const failedEvents = protocolEvents(failed, false).slice(2);
              for (const event of failedEvents) {
                emit([event]);
              }
              if (!writer.end()) writer.fail(persisted.error);
            } else {
              writer?.fail(persisted.error);
            }
            return {
              ok: false,
              canceled: true,
              responseId,
              kind,
              persistence: persisted,
            };
          }
          cancelBody = {
            ...cancelBody,
            store: persisted.ok === true,
          };
          if (persisted.deadLetterWritten) {
            warn(`canceled Responses fragment written to dead letter: ${responseId}`);
          }
          finished = true;
          if (transport === 'ws') {
            const live = liveEncoder?.snapshot();
            if (ensureWsLifecycle()) {
              publishWs(cancelEvents(cancelBody, {
                finalDeltas: !live?.content,
                finalReasoningDeltas: !live?.reasoning,
              }));
            }
          } else if (downstreamStarted && writer && !writer.failed && canWriteHttp(res)) {
            emit(cancelEvents(cancelBody, { finalDeltas: true }));
            if (!writer.end()) writer.fail(reason);
          } else {
            writer?.fail(reason);
          }
          const callback = {
            ok: false,
            canceled: true,
            responseId,
            kind,
            persistence: persisted,
          };
          try {
            onDone?.(callback);
          } catch (error) {
            warn(`Responses cancel callback failed: ${error.message}`);
          }
          return callback;
        } catch (error) {
          warn(`Responses cancellation persistence failed: ${error.message}`);
          finished = true;
          const callback = {
            ok: false,
            canceled: true,
            responseId,
            kind,
            persistence: { ok: false, error },
          };
          if (transport === 'http' && body.stream === true) writer?.end();
          return callback;
        }
      })();
      return cancelPromise;
    }

    const onClose = () => {
      if (finished) return;
      if (!res?.headersSent && !res?.destroyed) return;
      if (res?.writableEnded) return;
      void cancel('network_disconnect', runtimeError(
        'client disconnected',
        'CLIENT_DISCONNECTED',
        { status: 499 },
      ));
    };
    const onAbort = () => {
      if (finished) return;
      const signalReason = interruptSignal?.reason;
      const kind = signalReason?.cancelKind || 'interrupt';
      const message = signalReason?.message || 'response interrupted';
      void cancel(kind, runtimeError(String(message), 'CANCELED'));
    };
    req?.once('aborted', onClose);
    interruptSignal?.addEventListener('abort', onAbort, { once: true });
    if (interruptSignal?.aborted) onAbort();

    async function consumeSse(upstream) {
      if (!upstream.body) throw runtimeError('upstream response has no body', 'UPSTREAM_PROTOCOL_ERROR');
      reader = upstream.body.getReader();
      timers.resetIdle();
      parser = createSseParser();
      while (!sawDone && !cancelKind && !writer?.failed) {
        const pending = reader.read();
        const outcome = await Promise.race([
          pending.then((value) => ({ value })),
          new Promise((resolve) => controller.signal.addEventListener(
            'abort',
            () => resolve({ canceled: true }),
            { once: true },
          )),
        ]);
        if (outcome.canceled) {
          void pending.catch(() => {});
          return;
        }
        const read = outcome.value;
        if (controller.signal.aborted || cancelKind) {
          readerDone = true;
          return;
        }
        if (read.done) {
          readerDone = true;
          for (const event of parser.finished()) {
            if (event.data === '[DONE]') sawDone = true;
            else applyDocument(event.data);
          }
          return;
        }
        timers.clearFirstByte();
        timers.resetIdle();
        for (const event of parser.feed(read.value)) {
          if (event.data === '[DONE]') {
            sawDone = true;
            break;
          }
          applyDocument(event.data);
        }
      }
    }

    /**
     * 推理通道的清洗：只把可见文本交出去，DSML 调用合并进 dsmlCalls。
     *
     * 与正文通道的差别在于失败策略——推理是辅助通道，畸形片段只丢不判整轮失败，
     * 否则一段跑偏的思考会把本来能成功的回合打成 502。
     */
    function applyReasoningDocument(text) {
      if (!text) return;
      if (prepared.reasoningSuppressed && !warnedReasoningWhileDisabled) {
        warnedReasoningWhileDisabled = true;
        warn(
          `Responses request ${responseId} received reasoning content while `
          + 'reasoning_effort was none; the model may not honor none',
        );
      }
      const scannedReasoning = reasoningScanner.push(text);
      if (scannedReasoning.calls.length) {
        dsmlCalls.push(...scannedReasoning.calls);
        phase = 'tool_call';
      }
      if (scannedReasoning.error) {
        warn(`Responses reasoning channel carried malformed DSML: ${scannedReasoning.error.code}`);
        return;
      }
      if (prepared.reasoningSuppressed || !scannedReasoning.visibleText) return;
      markVisible();
      appendResponseText(reasoningText, scannedReasoning.visibleText);
      // 与正文同口径：续跑轮不发 live 增量，终态是唯一权威来源。
      // 不这样做的话，两轮的推理被 live 首尾相接发出去，而终态是「第一轮\n\n第二轮」，
      // cancelEvents 按 live 长度裁剪终态增量，拼起来就是「…乙。乙。」——增量与终态
      // 对不上，而且 mergeReasoning 那一侧还要再拼一次分隔符。
      if (!continuationRound) {
        publishLive(liveEncoder?.reasoningDelta(scannedReasoning.visibleText));
      }
    }

    function applyDocument(rawDocument) {
      let document = rawDocument;
      if (typeof document === 'string') {
        try {
          document = JSON.parse(document);
        } catch {
          throw runtimeError('upstream returned malformed SSE JSON', 'UPSTREAM_PROTOCOL_ERROR');
        }
      }
      if (!document || typeof document !== 'object' || Array.isArray(document)) {
        throw runtimeError('upstream returned invalid Responses chat data', 'UPSTREAM_PROTOCOL_ERROR');
      }
      if (document.error) throw runtimeError(
        String(document.error.message || 'WorkBuddy error').slice(0, 300),
        'UPSTREAM_ERROR',
      );
      if (document.usage) usage = document.usage;
      const choice = Array.isArray(document.choices) ? document.choices[0] : null;
      if (!choice) return;
      finishReason = choice.finish_reason || finishReason;
      phase = 'generation';
      const payload = choice.delta || choice.message || {};
      if (typeof payload.reasoning_content === 'string') {
        applyReasoningDocument(payload.reasoning_content);
      }
      if (Array.isArray(payload.tool_calls)) {
        pushStructured(payload.tool_calls);
        phase = 'tool_call';
      }
      const content = typeof payload.content === 'string'
        ? payload.content
        : Array.isArray(payload.content)
          ? payload.content.map((part) => part?.type === 'text' ? part.text || '' : '').join('')
          : '';
      if (content) {
        const scanned = scanner.push(content);
        if (scanned.error) throw runtimeError(
          'upstream DSML tool call is malformed',
          scanned.error.code,
        );
        if (scanned.calls.length) {
          dsmlCalls.push(...scanned.calls);
          phase = 'tool_call';
          markVisible();
        }
        if (scanned.visibleText) {
          markVisible();
          appendResponseText(visibleText, scanned.visibleText);
          // 续跑轮次不发正文 live 增量：第二轮与第一轮的正文要去重合并，逐字流出
          // 会重复，而且会让 settleRound 用更长的 live 覆盖掉去重后的终态。
          if (liveEncoder && !continuationRound) {
            // 状态声明不得出现在增量里：过滤器在这里逐块比对载波，比对未定的尾巴
            // 先压住，声明闭合就整段丢弃（与终态同一个载波定义）。
            const visible = liveDeclarationFilter.push(scanned.visibleText);
            if (visible) publishLive(liveEncoder.textDelta(visible));
          }
        }
      }
      if (finishReason) {
        timers.armFinishGrace(() => {
          void reader?.cancel('finish grace').catch(() => {});
        });
      }
    }

    async function run() {
      try {
        if (cancelKind || controller.signal.aborted) {
          return await (cancelPromise || cancel('interrupt', runtimeError(
            'response canceled before startup',
            'CANCELED',
          )));
        }
        let credentials = readCredentials(account, { now: now() });
        if (!credentials?.ok) throw runtimeError(
          'WorkBuddy account has no usable credentials',
          'AUTH_REQUIRED',
          { status: 401, type: 'authentication_error', retryable: true },
        );
        if (credentials.needsRefresh) credentials = await refresh(account, credentials);
        applyReasoningEffort(prepared, account, credentials);
        timers.armTotal();

        /**
         * 发一轮上游请求并把它读完。
         *
         * 续跑复用这里：**同一账号、同一租约**，绝不重新 pick（那会让号池算错账）。
         * 总预算每一轮都重新武装，但**截止时刻固定**（totalDeadline 只取一次），
         * 所以续跑花的是同一个 totalTimeoutMs 里剩下的时间，而不是一份新预算。
         */
        async function requestRound(body) {
          timers.armFirstByte();
          timers.armTotal();
          let upstream = await upstreamClient.chat({
            accountId: account,
            credentials,
            model: prepared.model,
            body,
            sanitize: config.channelSanitize,
            signal: controller.signal,
          });
          if (upstream.status === 401 && credentials.refreshToken) {
            credentials = await refresh(account, credentials);
            // 换号后目录可能完全不同，档位必须按新账号的模型声明重解析。
            applyReasoningEffort(prepared, account, credentials);
            upstream = await upstreamClient.chat({
              accountId: account,
              credentials,
              model: prepared.model,
              body,
              sanitize: config.channelSanitize,
              signal: controller.signal,
            });
          }
          if (!upstream.ok) {
            const detail = await upstreamDetail(upstream);
            throw runtimeError(
              detail || `WorkBuddy upstream HTTP ${upstream.status}`,
              upstream.status === 429 ? 'RATE_LIMITED' : 'UPSTREAM_ERROR',
              {
                status: upstream.status === 429 ? 429 : 502,
                type: upstream.status === 429 ? 'rate_limit_error' : 'api_error',
                retryable: upstream.status === 429 || upstream.status >= 500,
              },
            );
          }
          upstreamAccepted = true;
          // A streaming HTTP response becomes visible only after the upstream
          // accepted the request, preserving pre-header failover semantics.
          start();
          if (String(upstream.headers.get('content-type') || '').includes('text/event-stream')) {
            await consumeSse(upstream);
          } else {
            timers.clearFirstByte();
            let document;
            try {
              document = await upstream.json();
            } catch {
              throw runtimeError(
                'upstream returned invalid completion JSON',
                'UPSTREAM_PROTOCOL_ERROR',
              );
            }
            applyDocument(document);
          }
          if (cancelKind) return 'canceled';
          if (!finishReason && !sawDone) {
            throw runtimeError('upstream ended without a finish reason', 'UPSTREAM_TRUNCATED');
          }
          return 'ok';
        }

        if (await requestRound(prepared.body) === 'canceled') return await cancelPromise;
        timers.clear();
        /**
         * 定稿一轮：scanner.finish() 收尾，取 live 里更长的正文，
         * 再按 parallel_tool_calls 截断。
         */
        function settleRound() {
          const settled = snapshot(true);
          // 这一轮不会再有正文增量了：过滤器压住的残段必须现在放行。未闭合的声明
          // 在终态里同样不会被剥掉，扣着它就等于让流比正文少一段。
          if (liveEncoder && !continuationRound) {
            const tail = liveDeclarationFilter.finish();
            if (tail) publishLive(liveEncoder.textDelta(tail));
          }
          return settleRoundResult(settled, {
            live: liveEncoder?.snapshot(),
            continuationRound,
            parallelToolCalls: prepared.parallelToolCalls !== false,
          });
        }

        let result = settleRound();

        // ------------------------------------------------------------ 回合台账
        //
        // 「有文字、零调用」这一种上游结尾对应两种完全不同的用户意图：已授权的
        // 下一步还没做（要继续），或者到达用户选择点（必须停）。判据不能是末句
        // 措辞——实测同一个上游帧只改末句标点就能翻转 10/10。这里读的是宿主持有的
        // 回合状态：用户的授予范围、待办步骤、已执行过的往返、无进展预算。
        //
        // 认身份、观察选择点、首轮观测与绑定 response 的顺序全部收在
        // turn/controller.ts 里；运行时只持有一个请求范围内的回合视图。
        // 会话范围：HTTP 用请求头里的会话身份，WS 没有 req 时用会话层给的客户端范围。
        const turnScope = sessionScope(req?.headers) || String(scope || '');
        const turnRound = turnController.begin({
          body,
          scope: turnScope,
          // response id 由运行时生成，但"它属于哪个回合"只有回合域知道：
          // 不在这里交出去，回合域就只能靠猜（首句哈希/输入长度）恢复授权。
          responseId,
          previousResponseId,
        });

        /** 把一轮的产物折进台账：剥声明、登记选择点、展示动作都在控制器里。 */
        function observeRound(value) {
          value.content = turnRound.observe({ content: value.content }).content;
        }

        // 运维应急开关：只关「内部救援」这条路。等待与去重属于安全语义，不随它关，
        // 所以判定拿到的 rescueEnabled 与客户端宽限共用这一个值（R8）。
        const rescueEnabled = continuationRetryEnabled(config);
        // 调用方这一轮是否禁用了工具。归一化之后 'none' 只会是字符串（协议层已把
        // 对象形态的 tool_choice 统一成 {type:'function'} 或直接拒绝），所以这里只比
        // 字符串；判定与客户端宽限共用这一份事实，避免两处各读一次 body 而漂移。
        const toolChoiceNone = prepared.toolChoice === 'none';

        /** 本轮判定。模型措辞只以「只能否决」的身份进入，放行只来自台账。 */
        function decideFor(value) {
          return turnRound.decide({
            content: value.content,
            calls: value.calls,
            denyPhrase: awaitsConfirmation(value.content) || announcesCompletion(value.content),
            toolsDeclared: prepared.toolsDeclared,
            rescueEnabled,
            envelopeTruncated: value.dsmlTruncated === true,
            // 终止原因与工具策略是回合域看不到的结构事实：不交出去，普通长度截断
            // 就会被当成"还有待办"再要一轮，调用方禁用了工具也照旧被续跑（R6/R7）。
            finishReason: value.finishReason ?? null,
            toolChoiceNone,
          });
        }

        observeRound(result);
        let decision = decideFor(result);
        let sentinelUsed = false;
        let continuationCount = 0;
        // 是否是**本次请求**实际发放的一次性续跑宽限。end_turn=false 只能跟着它走：
        // 跟着"回合里还有步骤"走会让 Codex 在收尾之后继续要请求，撞成无限续跑。
        let grantedFollowUp = false;
        // 发布闸门的观测量：候选在进闸门时定，扣留/预留在闸门里定，写出数要等
        // 交付真的没有被取消才算。取消与超时的请求一个都不进这四个数——它们记的
        // 是"这次交付到底发出去了什么"。
        const publishCounters = { candidate: 0, withheld: 0, reserved: 0, written: 0 };

        if (decision.action === 'continue') {
          // 同一用户回合内继续。**不**替用户追加授权（不注入 user 身份的「继续」），
          // **不**强制 tool_choice，**不**暴露桥接私有工具。做法只有一条：把刚刚
          // 展示过的 assistant 进度原样放回历史，让模型在同一轮里补上那一步。
          continuationCount += 1;
          countContinuation({ cut: 1 });
          debug(`Responses ${responseId} continues turn: ${decision.reason}`);
          const first = result;
          resetRound();
          prepared.body.messages ??= [];
          if (first.content.trim()) {
            // 带回刚展示的报告。丢掉它（#5 的 probe 就是这样）模型会重写报告或
            // 直接重复上一轮，用户就看不到"接着做"的效果。
            prepared.body.messages.push({ role: 'assistant', content: first.content });
          }
          prepared.body.messages.push({
            role: 'system',
            content: CONTINUATION_INSTRUCTION_HEAD
              + ' 只执行当前用户回合里尚未完成的那一步，'
              + CONTINUATION_RETRY_PROMPT,
          });
          countContinuation({ retried: 1 });
          const outcome = await requestRound(prepared.body);
          if (outcome === 'canceled') return await cancelPromise;
          timers.clear();
          const second = settleRound();
          // 续跑轮与首轮走**同一个**观测入口：剥声明、登记选择点、展示待确认
          // 动作、用同一个观测键推进预算，全都在 observeRound 里。这里另写一遍
          // 就必然漏项（漏掉的就是选择点、动作展示和 inputItemCount），
          // 两套逻辑随即分叉。
          observeRound(second);
          // 第一轮零调用正是续跑的前提，所以不需要合并调用表。
          // 拼接用 observeRound 处理过的正文：声明已剥掉，若本轮是等待点，
          // 待确认动作也已经展示在 second.content 尾部。
          result = mergeContinuationRounds(first, second);
          decision = decideFor(result);
          if (second.calls.length) countContinuation({ rescued: 1 });
          // 一次请求内部只续跑一次。第二轮仍然是纯正文，就不能把"还需要继续"
          // 原样丢给客户端——客户端会当成任务结束，用户还是收不到下文。
          // 转成可恢复的阻塞交付，把待办写清楚。
          if (decision.action === 'continue') {
            decision = {
              ...decision,
              action: 'block',
              reason: 'continuation_budget_spent',
              // 四要素文案：已完成 / 最后失败 / 剩余步骤 / 恢复方式都从台账整理好的事实来，
              // 这里只做交接，不在运行时里另拼一份标签。
              blocking: blockingMessage(decision.pending, blockingDetailsOf(turnRound.state)),
            };
          }
        }

        // 等待与阻塞必须在**发布之前**落定：函数调用还没进终态，就不会有
        // output_item.done 发给客户端，断线重放同样拿不到。报告与工具同批返回、
        // 并行调用，都在这一个点上被拦。
        // 候选在这里记：拦在闸门外面的调用也是候选，判完再数就永远数不到它们。
        publishCounters.candidate = result.calls.length;
        // 发布闸门（§6 S2）：本批允许发布哪些调用只由 decision.allowedCalls 一份列表
        // 给出——运行时不再读 withhold / keepSignatures，也**不**回落到"没有列表就
        // 全部放行"。列表按**次数**消费：同一签名在列表里出现两次，才允许发布两个同签
        // 名调用。边界坏输入（缺失、非数组、含非字符串、含本批候选之外的签名）在
        // resolveAllowedCalls 里一律扣留本批全部调用并给出原因，不抛错。
        if (result.calls.length) {
          const outcome = resolveAllowedCalls({
            allowedCalls: decision.allowedCalls,
            candidates: result.calls.map((call) => callSignature(call)),
            // 合法的空列表就是判定自己说了"这批不许发"，原因照抄那里的 reason。
            emptyReason: decision.reason,
            action: decision.action,
          });
          if (outcome.dropped.length) {
            debug(`Responses ${responseId} withheld ${outcome.dropped.length} call(s): ${outcome.reason}`);
            publishCounters.withheld = outcome.dropped.length;
            // 原因只记白名单里的有限枚举，正文与参数不进计数。
            countWithholdReason(outcome.reason);
          }
          // 预留命中数只记"列表比本批候选更窄"的一次筛选：两者等长时它就是 written，
          // 再记一遍没有信息量。
          if (outcome.keep.length < result.calls.length) {
            publishCounters.reserved = outcome.keep.length;
          }
          // 只把过滤后的结果交给编码、存储与重放：三条传输看到的是同一份 calls。
          result.calls = outcome.keep.map((index) => result.calls[index]);
        }

        // 上游答非所选：必须让用户看见"我没有执行它"，否则这一轮就是一片空白。
        if (decision.choiceNote) {
          result.content = joinVisible(result.content, decision.choiceNote);
        }

        // 桥接临时展示的待确认动作必须**先写进台账**，下一条确认才能与它绑定。
        if (decision.recordShown?.length) {
          turnRound.recordShown(decision.recordShown);
        }

        // 还授权着、还有待办，但无进展预算已经用完：交付可恢复的阻塞原因。
        // Codex 把未知 incomplete 原因当错误退出（exit 1），所以这里用正常
        // completed + 正文，让用户看得懂、一句话就能恢复。
        if (decision.action === 'block') {
          // 支持 end_turn 的客户端（已用探针验证 codex 0.160.0 会据此在同一回合
          // 再发一次请求）先走一轮由客户端发起的续跑；不支持的客户端（dsh 忽略
          // end_turn）直接看到阻塞原因。两条路都由同一个跨请求预算收敛。
          // 应急开关关掉时不再交宽限：宽限就是让客户端在同一回合再要一次，
          // 内部救援已停、客户端还在自动续跑，等于开关没生效。
          // tool_choice:'none' 时不交宽限：宽限就是让客户端自动再要一轮，与"本回合
          // 不许用工具"的授予直接冲突——内部救援已经停了，客户端还在续跑等于没停（R6）。
          const graceful = codexClient && rescueEnabled && !toolChoiceNone
            && !turnRound.state?.graceUsed;
          if (graceful) {
            turnRound.noteGrace();
            grantedFollowUp = true;
            // 宽限与阻塞是同一个预算的两条出口，分开计数才能看出宽限有没有被
            // 客户端真的用掉（grace 高而 blocked 不降 = 宽限在空转）。
            countContinuation({ grace: 1 });
            debug(`Responses ${responseId} hands back with end_turn=false`);
          } else {
            result.content = joinVisible(result.content, decision.blocking);
            turnRound.noteBlocked(decision.reason);
            countContinuation({ blocked: 1 });
          }
        }
        if (decision.action === 'dispatch' && result.calls.length) {
          // 两种身份一起交出去，各就各位（§4.11）：signature 是动作身份（去重），
          // callId 是调用身份（回执要能对应回到"这一次发布"），不互相代用。
          const dispatched = result.calls.map((call) => ({
            signature: callSignature(call),
            callId: call.id ?? null,
          }));
          turnRound.noteDispatch(
            dispatched,
            turnRound.state?.wait ? [turnRound.state.wait.choiceId] : [],
          );
          // 记在**选择点**上：同一确认、后续请求、重放都不得再下发第二次。
          turnRound.noteChoiceDispatch(dispatched.map((item) => item.signature));
        }
        if (prepared.toolsDeclared) {
          debug(stallDiagnostic({
            proto: 'openai_responses',
            finishReason: result.finishReason,
            retryReason: decision.reason,
            visibleBytes: Buffer.byteLength(result.content || ''),
            callCount: result.calls.length,
            prevRole: prepared.body?.messages?.at(-1)?.role ?? null,
            // 措辞判据只留档做对比，不参与判定。
            announce: announcesNextStep(result.content),
            completion: announcesCompletion(result.content),
            sentinel: sentinelUsed,
          }));
        }

        const finalBody = completedResponseBody({
          id: responseId,
          model: prepared.model,
          createdAt,
          prior,
          reasoning: result.reasoning,
          content: result.content,
          calls: result.calls,
          registry: prepared.tools,
          usage: result.usage,
          finishReason: result.finishReason,
          requestedMax: prepared.requestedMax,
          actuallyLimited: result.usage.completion_tokens >= Number(prepared.maxOutputTokens),
          // 不再使用 turn_cut_exhausted：Codex 会把它当成未知 incomplete 原因
          // 直接报错退出（实测 exit 1）。预算耗尽改由 blockingMessage 以正常
          // completed + 正文交付，用户看得懂、能一句话恢复。
          turnCutExhausted: false,
          // 只有被探针验证支持该字段的客户端才下发。codex 0.160.0 读它决定是否
          // 在同一回合再发一次请求；dsh 忽略它（实测仍是同一步）。
          endTurn: grantedFollowUp && codexClient ? false : undefined,
          // 判定确认过"这一轮被输出上限掐断"时才有原因；也只有客户端真的设了上限，
          // max_output_tokens 才是对这一轮的解释——没设上限却说成达到上限就是替上游
          // 编理由，那种情况继续沿用既有的 upstream_length_limit 口径。
          incompleteReason: decision.incompleteReason === 'max_output_tokens' && prepared.requestedMax
            ? decision.incompleteReason
            : null,
          previousResponseId,
          request: prepared,
        });
        // 先关闭 live 的推理块，再对齐终态；终态里同源的 done 事件由 cancelEvents 去掉。
        publishLive(liveEncoder?.reasoningSummaryDone());
        alignLiveOutputIds(finalBody, liveEncoder?.snapshot(), prior.length);
        release({
          ok: true,
          code: 'OK',
          durationMs: now() - requestStarted,
          meta: {
            model: prepared.model,
            // 与 dsh 的 decodeTokens/decodeMs 同口径：首增量 → 结束。
            ttftMs: firstVisibleAt ? firstVisibleAt - requestStarted : 0,
            decodeMs: firstVisibleAt ? now() - firstVisibleAt : 0,
            usage: {
              input_tokens: result.usage.prompt_tokens,
              output_tokens: result.usage.completion_tokens,
              // 号池按 cache_read_input_tokens / cache_creation_input_tokens 记账；
              // 这里不漏字段，面板的缓存命中率才不会恒为 0。
              cache_read_input_tokens: Math.max(0, Number(result.usage.cached_tokens) || 0),
              cache_creation_input_tokens: 0,
            },
          },
        });
        if (body.store && config.responsesPersistence) {
          const persisted = await persistFinal(finalBody, result, false);
          if (persisted.ok) finalBody.store = true;
          else if (persisted.skipped) finalBody.store = false;
          else warn(`Responses fragment persistence failed: ${persisted.error?.code || ''}`);
        }
        if (transport === 'http') {
          if (body.stream === true) {
            const emitted = emit(cancelEvents(finalBody, {
              finalDeltas: false,
              finalReasoningDeltas: false,
            }));
            if (cancelKind || canceling) return cancelPromise;
            if (!emitted) {
              return cancel('network_disconnect', runtimeError(
                writer?.failed?.message || 'client disconnected during SSE finish',
                'CLIENT_DISCONNECTED',
                { status: 499 },
              ));
            }
            if (!writer?.end()) {
              if (writer?.failed || !canWriteHttp(res)) {
                return cancel('network_disconnect', runtimeError(
                  writer?.failed?.message || 'client disconnected during SSE finish',
                  'CLIENT_DISCONNECTED',
                  { status: 499 },
                ));
              }
            }
          } else {
            if (!res.writable || res.destroyed || res.writableEnded) return await cancel(
              'network_disconnect',
              runtimeError('client disconnected before JSON response', 'CLIENT_DISCONNECTED'),
            );
            res.writeHead(200, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            });
            res.end(JSON.stringify(finalBody));
          }
        } else {
          publishWs(cancelEvents(finalBody, {
            finalDeltas: false,
            finalReasoningDeltas: false,
          }));
        }
        // 写出数到这里才成立：上面每一处取消/超时都提前返回了，没有真的写进终态
        // 的调用不能计入 written，否则取消会被记成"写出过一次"。
        publishCounters.written = result.calls.length;
        // 两个回执观测量只在这里发射：上面的每条取消/超时都提前返回了，所以它们记的是
        // "这次正常收尾的请求看过多少条能归属的回执、其中多少条真的验证了进展"。
        // 两项只装结构事实：不带 call_id、工具参数或正文。
        countContinuation({ ...publishCounters, ...turnRound.counters });
        // 影子提交点（§6 S3a）：只有正常收尾会走到这里——上面每一处取消/超时都提前
        // return 了，所以"取消不写影子"是位置给的，不是又加了一个判据。
        // store 侧同步返回（只做投影 + 入队），**不 await**：等磁盘就等于把 §7 实测的
        // 430ms 尾延迟搬进请求路径，而响应在这一行之前已经发出去了。
        if (turnShadowEnabled(config, body) && turnRound.turn?.key) {
          try {
            // 控制器交出的 state 是"上一次观测"的副本：本请求的 noteDispatch /
            // noteChoiceDispatch 只写台账、不回写它。影子要跟的是台账当前版本，
            // 所以重读一次（只读；判定与已交付的响应都不受影响）。
            const observed = turnRound.state;
            const shadowState = turnRound.reload() || observed;
            // 只交身份与台账状态：正文、工具参数、原始 callSignature 一律不进投影，
            // 步骤 / 待确认动作 / 已分派签名由 projectTurnSnapshot 收成摘要。
            store.shadowTurnSnapshot?.({
              turnKey: turnRound.turn.key,
              conversationKey: turnRound.turn.conversationKey,
              version: shadowState?.version,
              state: shadowState?.status,
              steps: shadowState?.steps,
              pendingChoice: shadowState?.wait,
              dispatchedSigs: shadowState?.dispatchedActions
                ? [...shadowState.dispatchedActions]
                : [],
              noProgressBudgetUsed: shadowState?.noProgress,
            });
            // 饱和丢弃是同步发生的，先读一次；stale 要等落盘才知道，所以等影子泵排空
            // 后再读一次——同样是 fire-and-forget，不挂在请求的关键路径上。
            countShadowDelta();
            Promise.resolve(typeof store.shadowFlush === 'function' ? store.shadowFlush() : null)
              .then(countShadowDelta)
              .catch(() => {});
          } catch (error) {
            // 影子是旁路：写不进去不能改变任何响应字段与状态码，只留一条 debug。
            debug(`Responses ${responseId} turn shadow skipped: ${error.message}`);
          }
        }
        finished = true;
        const callback = { ok: true, response: finalBody, responseId };
        try {
          onDone?.(callback);
        } catch (error) {
          warn(`Responses completion callback failed: ${error.message}`);
        }
        return callback;
      } catch (error) {
        if (cancelKind) return cancelPromise;
        if (
          error?.code === 'OUTPUT_TOO_LARGE'
          && (transport === 'ws' || body.stream === true)
        ) {
          return cancel('backpressure', runtimeError(
            'Responses output exceeded the hard send budget',
            'BACKPRESSURE_OVERFLOW',
          ));
        }
        const failureCode = ['SSE_BUFFER_LIMIT', 'OUTPUT_TOO_LARGE', 'TOOL_ARGUMENT_LIMIT']
          .includes(error?.code)
          ? error.code
          : 'INTERNAL_ERROR';
        const failure = error instanceof ApiError
          ? error
          : runtimeError(error.message || 'internal error', failureCode);
        finished = true;
        timers.clear();
        release({
          ok: false,
          code: failure.code || 'INTERNAL_ERROR',
          error: `${failure.message} ${failure.code || ''}`,
          durationMs: now() - requestStarted,
          meta: { model: prepared.model, usage: {} },
        });
        if (upstreamAccepted && body.stream === true && res?.headersSent) {
          const failed = completedResponseBody({
            id: responseId,
            model: prepared.model,
            createdAt,
            prior,
            error: { code: failure.code || 'internal_error', message: failure.message },
            previousResponseId,
            request: prepared,
          });
          failed.status = 'failed';
          // 这里必须走 cancelEvents 而不是裸的 protocolEvents：live 增量早就把
          // output_item.added / content_part.added 发出去了，整段重放会让同一个
          // output_index 出现两次 added（Responses SSE 的不变量要求每个 index 只有
          // 一次），严格客户端会挂两个 item 或直接报协议错。cancelEvents 已有
          // 对 live 已发帧的去重与 output_index 对齐，错误收尾复用同一套。
          emit(cancelEvents(failed, {
            finalDeltas: !liveEncoder?.snapshot().content,
            finalReasoningDeltas: !liveEncoder?.snapshot().reasoning,
          }));
        }
        if (transport === 'ws') {
          const failed = completedResponseBody({
            id: responseId,
            model: prepared.model,
            createdAt,
            prior,
            error: { code: failure.code || 'internal_error', message: failure.message },
            previousResponseId,
            request: prepared,
          });
          failed.status = 'failed';
          publishWs(cancelEvents(failed, {
            finalDeltas: !liveEncoder?.snapshot().content,
            finalReasoningDeltas: !liveEncoder?.snapshot().reasoning,
          }));
        }
        if (res?.headersSent) {
          if (writer?.failed) writer.fail(failure);
          else writer?.end();
        }
        return {
          ok: false,
          error: failure,
          started: transport === 'http' ? Boolean(res?.headersSent) : Boolean(response),
          responseId,
        };
      } finally {
        timers.clear();
        req?.off('aborted', onClose);
        res?.off('close', onClose);
        interruptSignal?.removeEventListener?.('abort', onAbort);
        if (reader && !readerDone) cancelReader(controller.signal.reason || 'request finished');
        await withTimeout(readerCancellation, 1000, 'upstream reader close timed out').catch(() => {});
        // 续跑丢掉的旧 reader 也要结算，否则第一轮的上游连接会活过这次请求。
        await withTimeout(
          Promise.all(retiredReaders),
          1000,
          'retired upstream reader close timed out',
        ).catch(() => {});
        if (!leaseReleased) release({
          ok: false,
          code: 'ABORTED',
          error: 'request did not complete',
          durationMs: now() - requestStarted,
          meta: { model: prepared.model, usage: {} },
        });
      }
    }

    return {
      run,
      writer,
      streamStats: () => writer?.stats() || null,
      cancel,
      fail: terminalFailure,
      responseId,
    };
  }

  async function execute({
    req,
    res,
    body,
    config,
    lease = null,
    account = null,
    clientKey = null,
    previousResponseId = null,
    prior = [],
    history = [],
    transport = 'http',
    interruptSignal = null,
    onAttempt = null,
    onDone = null,
    sendWs = null,
  }) {
    // 取号优先级：调用方传入的 lease > 显式 account（旧版兼容，占位语义不变）
    // > acquireAccount 自动选号。准备阶段一起纳入异常释放范围：调用方已经传了
    // 租约但请求体非法时，同样要结算，否则这次请求的租约永远不会 release。
    let prepared;
    let attempt;
    try {
      prepared = prepareResponseRequest(body, { config, history, headers: req?.headers || null });
      // 独立调用 execute 时也要有租约：请求结束前由 attempt 或下面的 catch 释放。
      if (!lease) {
        if (account) {
          lease = leaseForAccount(account);
        } else {
          let acquired = acquireAccount({ model: prepared.model });
          // 并发满时排队等一会儿再判失败；有号路径不同让微任务。
          if (!acquired.lease && acquired.retryableNow) {
            acquired = await waitForBusyAccount(acquireAccount, { model: prepared.model }, {
              initial: acquired,
              queueWaitMs: config?.queueWaitMs,
            });
          }
          // 选号失败时还没持有租约，不能凭空 release。
          if (!acquired.lease) throw new ApiError(503, '号池没有可用账号', {
            type: 'service_unavailable',
            code: 'POOL_EMPTY',
          });
          lease = acquired.lease;
        }
      }
      attempt = await setupAttempt({
        onAttempt,
        req,
        res,
        body,
        config,
        lease,
        prepared,
        previousResponseId,
        prior,
        history,
        clientKey,
        transport,
        interruptSignal,
        sendWs,
        onDone,
      });
    } catch (error) {
      lease?.release(withClientKeyAttribution({
        ok: false,
        code: error?.code || 'SETUP_ERROR',
        error: error?.message || 'Responses attempt setup failed',
        durationMs: 0,
        meta: { model: prepared?.model || config?.defaultModel || '', usage: {} },
      }, clientKey, 'openai_responses'));
      throw error;
    }

    return attempt.run();
  }

  async function create({ req, res, body, config, clientKey = null }) {
    await ensureDeadLetterRetry();
    const persistence = Boolean(config.responsesPersistence);
    const previous = await loadHistory(body?.previous_response_id, persistence);
    const prepared = prepareResponseRequest(body, { config, history: previous.messages, headers: req?.headers || null });
    if (body?.stream === true && !config.streaming) {
      throw new ApiError(400, 'streaming is disabled', { code: 'streaming_disabled' });
    }
    const pool = poolLoader();
    const tried = [];
    let last = null;
    for (let attempt = 0; attempt < Math.max(1, Math.min(pool.maxAttempts || 3, 5)); attempt += 1) {
      let acquired = acquireAccount({ exclude: tried, model: prepared.model });
      if (!acquired.lease && acquired.retryableNow) {
        acquired = await waitForBusyAccount(acquireAccount, {
          exclude: tried,
          model: prepared.model,
        }, { initial: acquired, queueWaitMs: config?.queueWaitMs });
      }
      const { lease } = acquired;
      if (!lease) {
        if (!tried.length) throw new ApiError(503, '号池没有可用账号', {
          type: 'service_unavailable',
          code: 'POOL_EMPTY',
        });
        break;
      }
      tried.push(lease.account);
      let attempt = null;
      const result = await execute({
        req,
        res,
        body,
        config,
        lease,
        previousResponseId: body?.previous_response_id || null,
        prior: previous.prior,
        history: previous.messages,
        clientKey,
        onAttempt: (value) => {
          attempt = value;
        },
      });
      if (result.ok || result.started || result.canceled) {
        return {
          ...result,
          streamStats: attempt?.streamStats?.() || null,
        };
      }
      last = result.error;
        if (result.failure || !last?.retryable) break;
    }
    throw last || new ApiError(502, 'all account attempts failed', { code: 'UPSTREAM_ERROR' });
  }

  async function retrieve({ id, config }) {
    if (!config.responsesPersistence) throw new ApiError(404, 'Responses persistence is disabled', {
      code: 'persistence_disabled',
    });
    await ensureDeadLetterRetry();
    const record = await store.get(id);
    if (!record) throw new ApiError(404, 'response not found', { code: 'not_found' });
    const { _bridgeInput, _bridgeMeta, ...body } = record.body || {};
    return body;
  }

  async function destroy() {
    await store.close?.();
  }

  // WebSocket 会话只是编排：上游采样与流式交付由 setupAttempt 注入。
  const wsSession = createWsSessionFactory({
    setupAttempt,
    acquire: acquireAccount,
    loadHistory,
    prepareRequest: prepareResponseRequest,
    cancelWaitMs,
  });

  return {
    create,
    retrieve,
    store,
    destroy,
    wsSession,
    execute,
    ensureDeadLetterRetry,
  };
}
