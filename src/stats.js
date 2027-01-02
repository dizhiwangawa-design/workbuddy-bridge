/**
 * 用量时序：把每次任务的结果落进「小时桶 / 天桶」，再按任意区间聚合。
 *
 * 为什么要单独一层：
 *   - 号池卡片只关心「今日已用」，一个数字就够；
 *   - 看板要的是区间曲线、环比、缓存命中率、年度热力图，需要历史明细。
 * 两套口径共用同一份 sample，避免面板和额度判断对不上。
 *
 * token 口径（实测 CLI 0.2.x）：usage.input_tokens 已经包含 cache_read_input_tokens，
 * 所以总输入就是 input_tokens，不能再加一次缓存，否则用量会虚高。
 *   新输入 = input_tokens - cache_read_input_tokens
 *   缓存命中率 = cache_read_input_tokens / input_tokens
 */

export const HOUR_MS = 3600000;
export const DAY_MS = 86400000;

const KEEP_HOUR_DAYS = 16;
const KEEP_DAY_DAYS = 400;
const MAX_EVENTS = 160;

export const RANGES = {
  today: '今日',
  '3d': '近 3 日',
  week: '本周',
  month: '本月',
  '30d': '近 30 天',
  all: '全部',
};

// ------------------------------------------------------------------ 时间键

export function dayKey(ts = Date.now()) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function hourKey(ts = Date.now()) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}`;
}

export function startOfDay(ts = Date.now()) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function startOfHour(ts = Date.now()) {
  const d = new Date(ts);
  d.setMinutes(0, 0, 0);
  return d.getTime();
}

/** 把 YYYY-MM-DD 解析成本地时区的当天 0 点（不要用 Date.parse，UTC 会偏一天）。 */
export function parseDayKey(key) {
  const [y, m, d] = String(key).split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1).getTime();
}

// ------------------------------------------------------------------ 桶

// ttftMs / decodeMs 与 ms 三者口径不同，别混用：
//   ms      = 整个请求的墙钟（含排队、上游首字节、慢客户端写）
//   ttftMs  = 请求发出 → 首个可见增量，只回答「首字多慢」
//   decodeMs= 首个可见增量 → 结束，只回答「生成多快」
// tok/s 只有除以 decodeMs 才是解码速度；除以 ms 得到的是端到端吞吐。
export function emptyMetrics() {
  return {
    req: 0,
    ok: 0,
    fail: 0,
    tin: 0,
    tout: 0,
    cacheRead: 0,
    cacheWrite: 0,
    ms: 0,
    ttftMs: 0,
    ttftReq: 0,
    decodeMs: 0,
    decodeTokens: 0,
  };
}

export function emptyBucket() {
  return {
    ...emptyMetrics(),
    apis: Object.create(null),
    keys: Object.create(null),
  };
}

function addMetrics(target, src) {
  target.req += src?.req || 0;
  target.ok += src?.ok || 0;
  target.fail += src?.fail || 0;
  target.tin += src?.tin || 0;
  target.tout += src?.tout || 0;
  target.cacheRead += src?.cacheRead || 0;
  target.cacheWrite += src?.cacheWrite || 0;
  target.ms += src?.ms || 0;
  target.ttftMs += src?.ttftMs || 0;
  target.ttftReq += src?.ttftReq || 0;
  target.decodeMs += src?.decodeMs || 0;
  target.decodeTokens += src?.decodeTokens || 0;
  return target;
}

export function addBucket(target, src) {
  addMetrics(target, src);
  target.apis ||= Object.create(null);
  target.keys ||= Object.create(null);
  for (const [api, metrics] of Object.entries(src?.apis || {})) {
    target.apis[api] ||= emptyMetrics();
    addMetrics(target.apis[api], metrics);
  }
  for (const [keyId, source] of Object.entries(src?.keys || {})) {
    if (!target.keys[keyId]) {
      target.keys[keyId] = {
        name: source?.name || '',
        apis: Object.create(null),
      };
    }
    if (source?.name) target.keys[keyId].name = source.name;
    for (const [api, metrics] of Object.entries(source?.apis || {})) {
      target.keys[keyId].apis[api] ||= emptyMetrics();
      addMetrics(target.keys[keyId].apis[api], metrics);
    }
  }
  return target;
}

/**
 * 「回合被截停 / 被扣留」的累计计数（不是区间统计，跟着 series 一起落盘）。
 *
 *   cut       判定为截停的次数：正文在宣布下一步，但这一轮没有工具调用
 *   retried   真的向上游又发了一轮续跑请求的次数
 *   rescued   续跑之后当轮拿到了工具调用的次数
 *   candidate 进入发布闸门的调用数
 *   withheld  发布闸门按 allowedCalls 扣留、没有进终态的调用数
 *   reserved  白名单比本批候选更窄时，被单项确认放行的调用数（两者等长时不重复记）
 *   written   真正写进终态的调用数
 *   blocked   以阻塞原因交付的次数
 *   grace     发放一次性续跑宽限的次数
 *   receiptMatched / progressVerified / shadowDropped / versionConflict 见下方说明
 *
 * 没有 rescued / retried 这个比值就无从判断这次修复是否有效，所以三个数都要记。
 * 后加的键同理：只有知道"候选多少、扣留多少、写出多少"，才能判断闸门是在拦
 * 该拦的东西，还是把正常交付也一起拦掉了。
 */
export const CONTINUATION_KEYS = [
  'cut',
  'retried',
  'rescued',
  'candidate',
  'withheld',
  'reserved',
  'written',
  'receiptMatched',
  'progressVerified',
  'blocked',
  'grace',
  'shadowDropped',
  'versionConflict',
];

/**
 * 扣留原因的白名单（有限枚举）。
 *
 * 取值就是回合判定里 withhold 的那几个固定原因；白名单外一律并进 other。
 * 这些计数跟着 pool.json 落盘、又会出现在聚合面上，所以模型正文、工具参数、
 * response id 之类的自由文本一个都不许从这里进来。
 */
export const WITHHOLD_REASONS = [
  'awaiting_choice',
  'pending_choice_unanswered',
  'choice_ambiguous',
  'no_binding',
  'choice_no_binding',
  'choice_binding_tool_mismatch',
  'choice_binding_call_mismatch',
  'choice_binding_field_mismatch',
  'choice_binding_scope_expanded',
  'duplicate_request',
  'duplicate_choice_action',
  'duplicate_chosen_step',
  'choice_gate_budget_spent',
  'choice_gate_after_delivery',
  // 每步救援上限：branch 5d 以 withhold: true 返回，漏登记就会被并进 other——
  // "为什么这一步不发了"正是面板要回答的问题，不能没有桶。
  'step_rescue_exhausted',
  // 完成声明与调用同批（§6 S2 的冲突规则）：这一批调用被扣留、并把冲突说明交给用户。
  'declared_final',
  // 请求明确禁止工具调用时，模型仍返回调用；不能混进 other 掩盖判定层闸门。
  'tool_choice_none',
  // 发布白名单的边界（§6 S2）：缺列表不等于没有限制，四种坏输入各自留一个桶，
  // 面板上才能看出是执行器漏给、形状错了，还是列表里混进了本批之外的动作。
  'allowed_calls_missing',
  'allowed_calls_not_array',
  'allowed_calls_not_string',
  'allowed_calls_unknown_signature',
  // 列表合法但不够用：没在列表里的候选，或同签名的配额已经按次用完。
  'allowed_calls_excess',
  // dispatch 却列不出任何候选：判定与事实自相矛盾，单独一条，别混进正常等待。
  'allowed_calls_empty_on_dispatch',
];

// 这四项字段先于发射点存在：receiptMatched / progressVerified 的信号要到
// 回执匹配与进展验证那一步才有，shadowDropped / versionConflict 要等影子写入
// 与状态版本冲突落地。先把 schema、落盘兼容和 buildStats 铺平，后续阶段只加
// 发射点；反过来的话，每加一个计数器都要再兼容一次旧 pool.json。
export function emptyContinuation() {
  const counters = {};
  for (const key of CONTINUATION_KEYS) counters[key] = 0;
  return { ...counters, withholdReasons: {} };
}

/** 白名单外的原因并进 other：计数里只留有限枚举。 */
export function withholdReasonKey(reason) {
  const key = String(reason ?? '');
  return WITHHOLD_REASONS.includes(key) ? key : 'other';
}

/**
 * 把累计计数收敛到当前 schema：旧快照缺的键补 0，未知旧键丢弃，
 * 原因桶只留白名单与 other。丢弃未知键是刻意的——聚合面只该承载固定枚举，
 * 不认识的旧键继续传播下去等于把来源不明的文本留在落盘数据里。
 */
export function normalizeContinuation(raw) {
  const out = emptyContinuation();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const key of CONTINUATION_KEYS) {
    const value = Number(raw[key]);
    if (Number.isFinite(value) && value > 0) out[key] = value;
  }
  const reasons = raw.withholdReasons && typeof raw.withholdReasons === 'object'
    && !Array.isArray(raw.withholdReasons)
    ? raw.withholdReasons
    : {};
  for (const [reason, value] of Object.entries(reasons)) {
    const count = Number(value);
    if (!Number.isFinite(count) || count <= 0) continue;
    const key = withholdReasonKey(reason);
    out.withholdReasons[key] = (out.withholdReasons[key] || 0) + count;
  }
  return out;
}

/** 计数一律挂在 pool.series.continuation 上，先补齐形状再改值。 */
function ensureContinuation(pool) {
  if (!pool.series) pool.series = emptySeries();
  pool.series.continuation = normalizeContinuation(pool.series.continuation);
  return pool.series.continuation;
}

export function emptySeries() {
  return {
    version: 1,
    seq: 0,
    hours: {},
    days: {},
    events: [],
    continuation: emptyContinuation(),
    // 积分查询是低频率的余额快照，不混进 token 的 hours/days 桶。
    // 只有成功、可量化的官方面值变化才会成为 consumed；失败/周期补齐见 credits/history.ts。
    creditHistory: { version: 1, lastAt: 0, last: {}, hours: {}, days: {} },
  };
}

/**
 * 累加全部回合计数。请求路径上直接调用它，避免为一次计数伪造一条 sample。
 *
 * 只认 CONTINUATION_KEYS 里的键：调用方写错键名不会被静默当成新字段写进
 * 落盘数据，也不会抛错影响请求本身。
 *
 * @param {object} pool 号池对象
 * @param {Record<string, number>} delta
 * @returns {object} 更新后的计数
 */
export function recordContinuation(pool, delta = {}) {
  const continuation = ensureContinuation(pool);
  for (const key of CONTINUATION_KEYS) {
    const value = Number(delta[key]);
    if (Number.isFinite(value) && value > 0) continuation[key] += value;
  }
  return continuation;
}

/**
 * 记一次扣留原因。原因走 WITHHOLD_REASONS 白名单，其余并进 other。
 *
 * 为什么单独开一个接口而不是塞进 recordContinuation：原因是有界的键值对，
 * 混进数值键的遍历里就会把"未知键忽略"的规则破坏掉。
 */
export function recordWithholdReason(pool, reason) {
  const continuation = ensureContinuation(pool);
  const key = withholdReasonKey(reason);
  continuation.withholdReasons[key] = (continuation.withholdReasons[key] || 0) + 1;
  return continuation;
}

/** 兼容旧 pool.json：缺字段补齐，别让面板因为一个 undefined 整块空白。 */
export function normalizeSeries(raw) {
  const base = emptySeries();
  if (!raw || typeof raw !== 'object') return base;
  return {
    ...base,
    ...raw,
    hours: raw.hours && typeof raw.hours === 'object' ? raw.hours : {},
    days: raw.days && typeof raw.days === 'object' ? raw.days : {},
    events: Array.isArray(raw.events) ? raw.events.slice(0, MAX_EVENTS) : [],
    // 旧 pool.json 没有这个字段：缺了就补齐，不能让面板因为一个 undefined 空白。
    // 走 normalizeContinuation 而不是对象展开：旧快照里的未知键与超范围原因
    // 都要在重载时收敛掉，否则一份旧文件能把自由文本带进聚合面。
    continuation: normalizeContinuation(raw.continuation),
    // 旧 pool.json 没有积分历史；数组是早期占位，全部收敛为空桶。
    creditHistory: raw.creditHistory && typeof raw.creditHistory === 'object' && !Array.isArray(raw.creditHistory)
      ? raw.creditHistory
      : { version: 1, lastAt: 0, last: {}, hours: {}, days: {} },
    seq: Number(raw.seq || 0) || 0,
  };
}

/**
 * 记一次任务。
 * sample: { at, account, model, ok, code, tin, tout, cacheRead, cacheWrite, ms }
 */
export function recordSample(pool, sample, now = Date.now()) {
  if (!pool.series) pool.series = emptySeries();
  const s = pool.series;
  const at = sample.at || now;
  const ok = sample.ok ? 1 : 0;
  const apiProtocol = normalizeApiProtocol(sample.apiProtocol);
  const clientKeyId = String(sample.clientKeyId || 'anonymous').slice(0, 100) || 'anonymous';
  const clientKeyName = String(
    sample.clientKeyName || (apiProtocol === 'unknown' ? '其他来源' : '本机免 Key'),
  ).slice(0, 80);

  const one = {
    req: 1,
    ok,
    fail: ok ? 0 : 1,
    tin: sample.tin || 0,
    tout: sample.tout || 0,
    cacheRead: sample.cacheRead || 0,
    cacheWrite: sample.cacheWrite || 0,
    ms: sample.ms || 0,
    // 只有上游真的给出过首个增量与结束时刻时才有解码窗口，否则留 0 不污染均值。
    ttftMs: sample.ttftMs || 0,
    ttftReq: sample.ttftMs > 0 ? 1 : 0,
    decodeMs: sample.decodeMs || 0,
    decodeTokens: sample.decodeMs > 0 ? (sample.tout || 0) : 0,
  };

  for (const [map, key] of [
    [s.hours, hourKey(at)],
    [s.days, dayKey(at)],
  ]) {
    if (!map[key]) map[key] = emptyBucket();
    addBucket(map[key], one);
    map[key].apis[apiProtocol] ||= emptyMetrics();
    addMetrics(map[key].apis[apiProtocol], one);
    map[key].keys[clientKeyId] ||= { name: clientKeyName, apis: Object.create(null) };
    map[key].keys[clientKeyId].name = clientKeyName;
    map[key].keys[clientKeyId].apis[apiProtocol] ||= emptyMetrics();
    addMetrics(map[key].keys[clientKeyId].apis[apiProtocol], one);
  }

  s.seq = (Number(s.seq) || 0) + 1;
  s.events.unshift({
    seq: s.seq,
    at,
    account: sample.account || '',
    model: sample.model || '',
    ok,
    code: sample.code || '',
    tin: one.tin,
    tout: one.tout,
    cacheRead: one.cacheRead,
    ms: one.ms,
    // 单请求保留首字与解码窗口：日志「解码速度」只能除以 decodeMs，
    // 未采样记 0（前端显示 —），绝不拿端到端 ms 冒充解码速度。
    ttftMs: sample.ttftMs > 0 ? Math.round(Number(sample.ttftMs)) : 0,
    decodeMs: one.decodeMs,
    apiProtocol,
    clientKeyId,
    clientKeyName,
    // 追踪字段：traceId 串起一次客户端请求的多次租约尝试（换号/工具续跑），summary 只含结构计数不含正文。
    traceId: sample.traceId ? String(sample.traceId).slice(0, 64) : '',
    attempt: Number(sample.attempt) > 0 ? Number(sample.attempt) : 1,
    summary: sample.summary && typeof sample.summary === 'object' ? sample.summary : null,
  });
  if (s.events.length > MAX_EVENTS) s.events.length = MAX_EVENTS;

  // 截停计数是累计值，不进时间桶：它回答的是「这个修复到底救回了多少回合」，
  // 与区间无关。请求路径直接调 recordContinuation，这里只兜住 sample 形态。
  if (sample.continuation && typeof sample.continuation === 'object') {
    recordContinuation(pool, sample.continuation);
  }

  pruneSeries(pool, now);
  return s;
}

function normalizeApiProtocol(value) {
  const api = String(value || '').trim().toLowerCase();
  if (api === 'anthropic') return 'anthropic';
  if (api === 'openai' || api === 'openai_chat' || api === 'openai-chat') return 'openai_chat';
  if (api === 'responses' || api === 'openai_responses' || api === 'openai-responses') {
    return 'openai_responses';
  }
  return 'unknown';
}

/** 只保留窗口内的桶，避免 pool.json 无限膨胀。 */
export function pruneSeries(pool, now = Date.now()) {
  const s = pool.series;
  if (!s) return;
  const hourCut = hourKey(now - KEEP_HOUR_DAYS * DAY_MS);
  const dayCut = dayKey(now - KEEP_DAY_DAYS * DAY_MS);

  for (const k of Object.keys(s.hours)) if (k < hourCut) delete s.hours[k];
  for (const k of Object.keys(s.days)) if (k < dayCut) delete s.days[k];
}

// ------------------------------------------------------------------ 区间

export function rangeWindow(range, now = Date.now()) {
  const d0 = startOfDay(now);
  switch (range) {
    case '3d':
      return { from: d0 - 2 * DAY_MS, to: now, label: RANGES['3d'] };
    case 'week': {
      const wd = (new Date(now).getDay() + 6) % 7; // 周一 = 0
      return { from: d0 - wd * DAY_MS, to: now, label: RANGES.week };
    }
    case 'month': {
      const d = new Date(now);
      return { from: new Date(d.getFullYear(), d.getMonth(), 1).getTime(), to: now, label: RANGES.month };
    }
    case '30d':
      return { from: d0 - 29 * DAY_MS, to: now, label: RANGES['30d'] };
    case 'all':
      return { from: 0, to: now, label: RANGES.all };
    case 'today':
    default:
      return { from: d0, to: now, label: RANGES.today };
  }
}

/** 生成连续的时间点，中间没有数据的小时/天也要占位，曲线才不会被压扁。 */
export function seriesPoints(pool, from, to, granularity) {
  const s = pool.series || emptySeries();
  const unit = granularity === 'hour' ? HOUR_MS : DAY_MS;
  const start = granularity === 'hour' ? startOfHour(from) : startOfDay(from);
  const end = granularity === 'hour' ? startOfHour(to) : startOfDay(to);
  const out = [];

  // 上限保护：异常参数不至于把内存打满
  const maxPoints = granularity === 'hour' ? 24 * 32 : 500;
  let guard = 0;
  for (let t = start; t <= end && guard < maxPoints; t += unit, guard++) {
    const key = granularity === 'hour' ? hourKey(t) : dayKey(t);
    const b = (granularity === 'hour' ? s.hours[key] : s.days[key]) || emptyBucket();
    out.push({ ts: t, key, ...b, tokens: (b.tin || 0) + (b.tout || 0) });
  }
  return out;
}

export function summarize(points) {
  const b = emptyBucket();
  for (const p of points) addBucket(b, p);

  const summary = summarizeMetrics(b);
  let peakThroughput = 0;
  for (const point of points) {
    const value = point.ms ? (point.tout || 0) / (point.ms / 1000) : 0;
    if (value > peakThroughput) peakThroughput = value;
  }
  summary.peakThroughput = peakThroughput;
  const byApi = Object.fromEntries(
    Object.entries(b.apis).map(([api, metrics]) => [api, summarizeMetrics(metrics)]),
  );
  const byKey = Object.fromEntries(
    Object.entries(b.keys).map(([keyId, entry]) => [
      keyId,
      {
        name: entry.name,
        ...summarizeMetrics(entry),
        apis: Object.fromEntries(
          Object.entries(entry.apis).map(([api, metrics]) => [api, summarizeMetrics(metrics)]),
        ),
      },
    ]),
  );
  return { ...summary, byApi, byKey };
}

/** 缓存读不可能超过总输入；越界说明上游换了口径，夹住比让面板显示 180% 诚实。 */
function cacheReadSafe(b) {
  const read = Math.max(0, Number(b.cacheRead) || 0);
  const tin = Math.max(0, Number(b.tin) || 0);
  return Math.min(read, tin);
}

function summarizeMetrics(b) {
  let peakThroughput = 0;
  const v = b.ms ? (b.tout || 0) / (b.ms / 1000) : 0;
  if (v > peakThroughput) peakThroughput = v;

  const tokens = b.tin + b.tout;

  const decodeMs = b.decodeMs || 0;
  const decodeTokens = b.decodeTokens || 0;

  return {
    req: b.req,
    ok: b.ok,
    fail: b.fail,
    tin: b.tin,
    tout: b.tout,
    cacheRead: b.cacheRead,
    cacheWrite: b.cacheWrite,
    freshIn: Math.max(0, b.tin - cacheReadSafe(b)),
    tokens,
    ms: b.ms,
    avgMs: b.req ? Math.round(b.ms / b.req) : 0,
    avgTokens: b.req ? Math.round(tokens / b.req) : 0,
    successRate: b.req ? b.ok / b.req : null,
    // 命中率的分母是「总输入」（缓存读已含在其中），与 dsh 的 formatCacheHitPercent 同口径。
    // 上游偶尔会回一个比 input 还大的 cached（原生 Anthropic 口径），这里夹住不让它超过 100%。
    cacheHitRate: b.tin ? cacheReadSafe(b) / b.tin : null,
    // 端到端吞吐：把排队、首字节、慢客户端全算进分母。回答「这个客户端有多快」。
    throughput: b.ms ? b.tout / (b.ms / 1000) : 0,
    peakThroughput,
    // 首字延迟：只有真的观测到首增量才有样本。
    ttftMs: b.ttftReq ? b.ttftMs / b.ttftReq : null,
    ttftReq: b.ttftReq || 0,
    // 解码速度：与 dsh 的 decodeTokens/decodeMs 同口径，回答「模型本身多快」。
    decodeMs,
    decodeTokens,
    decodeThroughput: decodeMs ? decodeTokens / (decodeMs / 1000) : null,
  };
}

function delta(cur, prev) {
  if (!prev || !prev.req || !cur) return null;
  if (!prev.tokens) return null;
  return cur.tokens / prev.tokens - 1;
}

/** 按自然周/自然月取上一段，其他区间取紧邻的等长一段。 */
function previousWindow(range, win) {
  if (range === 'week') {
    return { from: win.from - 7 * DAY_MS, to: win.to - 7 * DAY_MS };
  }
  if (range === 'month') {
    const shiftMonth = (ts) => {
      const d = new Date(ts);
      const targetMonth = d.getMonth() - 1;
      const lastDay = new Date(d.getFullYear(), targetMonth + 1, 0).getDate();
      return new Date(
        d.getFullYear(),
        targetMonth,
        Math.min(d.getDate(), lastDay),
        d.getHours(),
        d.getMinutes(),
        d.getSeconds(),
        d.getMilliseconds(),
      ).getTime();
    };
    return { from: shiftMonth(win.from), to: shiftMonth(win.to) };
  }
  const span = Math.max(win.to - win.from, HOUR_MS);
  return { from: win.from - span, to: win.from - 1 };
}

/** 主入口：区间聚合 + 环比 + 时序点 + 最近请求 + 年度热力图。 */
export function buildStats(pool, range = 'today', { now = Date.now() } = {}) {
  const win = rangeWindow(range, now);

  let from = win.from;
  if (range === 'all') {
    const keys = Object.keys(pool.series?.days || {}).sort();
    from = keys.length ? parseDayKey(keys[0]) : startOfDay(now) - 29 * DAY_MS;
  }

  const span = Math.max(win.to - from, HOUR_MS);
  const granularity = span <= 3 * DAY_MS + HOUR_MS ? 'hour' : 'day';
  const points = seriesPoints(pool, from, win.to, granularity);
  const totals = summarize(points);
  const { byApi, byKey, ...totalValues } = totals;

  // 环比：等长的前一段。全部区间没有「上一段」，返回 null 让前端不显示箭头
  let prev = null;
  if (range !== 'all' && from - span > 0) {
    const previous = previousWindow(range, win);
    const prevPoints = seriesPoints(pool, previous.from, previous.to, granularity);
    prev = summarize(prevPoints);
  }

  const rangeEvents = (pool.series?.events || []).filter((e) => e.at >= from && e.at <= win.to);
  const events = rangeEvents.slice(0, 60);
  // 追踪抽屉用的原始尝试明细（最多 160 条，含同一 traceId 的换号/续跑各轮），不改动 events 的 60 条契约。
  const recentAttempts = rangeEvents.slice(0, MAX_EVENTS);
  // 按账号聚合当前区间请求指标：卡片「区间请求/成功率/缓存命中」直接读这里，和顶部区间统计同口径。
  const byAccount = Object.create(null);
  for (const e of rangeEvents) {
    if (!e.account) continue;
    const b = byAccount[e.account] || (byAccount[e.account] = emptyBucket());
    addBucket(b, e);
  }
  const accountMetrics = Object.fromEntries(Object.entries(byAccount).map(([name, b]) => [name, summarizeMetrics(b)]));
  // 近 24 小时按自然小时槽位统计调用次数（供热力页「24 小时调用节律」使用，
  // 不依赖只有 60 条的展示用 events 列表）。
  const hourlyCalls24h = new Array(24).fill(0);
  const hourStart = startOfHour(now);
  for (let i = 0; i < 24; i++) {
    const bucket = pool.series?.hours?.[hourKey(hourStart - (23 - i) * HOUR_MS)];
    if (bucket) hourlyCalls24h[i] = bucket.req || 0; // i=0 最早（23 小时前），i=23 当前小时
  }
  const accounts = new Set(rangeEvents.map((e) => e.account).filter(Boolean));

  return {
    range,
    label: win.label,
    from,
    to: win.to,
    granularity,
    totals: { ...totalValues, activeAccounts: accounts.size },
    byApi,
    byKey,
    prev,
    deltas: prev
      ? {
          tokens: delta(totals, prev),
          req: prev.req ? totals.req / prev.req - 1 : null,
          cacheHitRate:
            prev.cacheHitRate && totals.cacheHitRate
              ? totals.cacheHitRate / prev.cacheHitRate - 1
              : null,
        }
      : null,
    series: points.map((p) => ({
      ts: p.ts,
      key: p.key,
      tokens: p.tokens,
      tin: p.tin,
      tout: p.tout,
      req: p.req,
      ok: p.ok,
      fail: p.fail,
      cacheRead: p.cacheRead,
      ms: p.ms,
      throughput: p.ms ? p.tout / (p.ms / 1000) : 0,
      ttftMs: p.ttftReq ? p.ttftMs / p.ttftReq : null,
      decodeThroughput: p.decodeMs ? p.decodeTokens / (p.decodeMs / 1000) : null,
    })),
    events,
    recentAttempts,
    byAccount: accountMetrics,
    hourlyCalls24h,
    // 累计值，不随 range 变化；面板据此显示「截停 → 已续跑 → 救回」，
    // 以及发布闸门的「候选 → 扣留 → 预留 → 写出」。
    continuation: normalizeContinuation(pool.series?.continuation),
    heatmap: buildHeatmap(pool, now),
    generatedAt: now,
  };
}

/**
 * 年度热力图：按周分列，周一到周日 7 行。
 * 色阶按非零值的 p90 归一，避免某一天的峰值把其余全压成最浅色。
 */
export function buildHeatmap(pool, now = Date.now()) {
  const end = startOfDay(now);
  const start = end - 364 * DAY_MS;
  const startOffset = (new Date(start).getDay() + 6) % 7; // 周一 = 0
  const alignedStart = start - startOffset * DAY_MS;

  const cells = [];
  const pad = startOffset;
  for (let i = 0; i < pad; i++) cells.push(null);

  let cursor = alignedStart + pad * DAY_MS;
  while (cursor <= end) {
    const key = dayKey(cursor);
    const b = pool.series?.days?.[key] || emptyBucket();
    cells.push({
      key,
      ts: cursor,
      tokens: (b.tin || 0) + (b.tout || 0),
      req: b.req || 0,
      ok: b.ok || 0,
    });
    cursor += DAY_MS;
  }
  // 尾部补齐整周，前端网格不会缺角
  while (cells.length % 7 !== 0) cells.push(null);

  const active = cells.filter((c) => c && c.tokens > 0);
  const scaleList = active.map((c) => c.tokens).sort((a, b) => a - b);
  const p90 = scaleList.length ? scaleList[Math.floor(scaleList.length * 0.9)] : 0;
  const max = scaleList.length ? scaleList[scaleList.length - 1] : 0;
  const scale = p90 || max || 1;

  const weeks = [];
  for (let i = 0; i < cells.length; i += 7) {
    weeks.push(cells.slice(i, i + 7));
  }

  const totalReq = active.reduce((s, c) => s + c.req, 0);
  const totalTokens = active.reduce((s, c) => s + c.tokens, 0);
  const peak = active.reduce((best, c) => (!best || c.tokens > best.tokens ? c : best), null);

  return {
    weeks,
    scale,
    max,
    activeDays: active.length,
    totalReq,
    totalTokens,
    peak: peak ? { key: peak.key, tokens: peak.tokens, req: peak.req } : null,
    from: cells.find(Boolean)?.key || null,
    to: dayKey(end),
  };
}
