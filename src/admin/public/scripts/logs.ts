/**
 * 请求流与追踪抽屉：把 /api/stats 的真实 events / recentAttempts 归一化后渲染。
 *
 * 速度只认 decodeTokens / decodeMs（首增量 → 结束）。后端 events 未采样到解码窗口时
 * 一律显示「—」，绝不拿 tout / 端到端 ms 冒充解码速度。
 *
 * Trace 追踪四要素：
 * 1. 初始化值：抽屉未打开时无选中 trace；事件流不带 traceId 时按独立单尝试处理。
 * 2. 更新时机：渲染抽屉时按 traceId 从 recentAttempts（含换号/续跑各次尝试）聚合，缺失时退回当前 events 快照。
 * 3. 过期/清理：只读 stats 内存快照，不单独缓存跨会话状态；关闭抽屉即结束查看。
 * 4. 恢复语义：页面重载/刷新后按最新 /api/stats 重建；超过展示窗口的旧尝试不再可追。
 */
import { $, state, num, int, pct, dur, clock, h, protoKey, PROTO_META, copyText, toast } from './core.ts';
import type { Dict } from './core.ts';
import { isFirstPaint } from './statistics.ts';

interface LogRow {
  id: string;
  traceId: string;
  seq: number;
  at: number;
  proto: string;
  model: string;
  account: string;
  freshIn: number;
  cacheRead: number;
  cacheWrite: number;
  tin: number;
  tout: number;
  ms: number;
  ttftMs: number | null;
  decodeMs: number | null;
  decodeTps: number | null;
  code: string;
  status: 'ok' | 'rl' | 'fail';
  keyName: string;
  attempt: number;
  summary: Dict | null;
  raw: Dict;
}

interface TraceGroup {
  traceId: string;
  attempts: LogRow[];
  totalMs: number;
  spanMs: number;
  switched: boolean;
  summary: Dict | null;
}

let lastEventSeq = 0;

function positiveOrNull(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function normalizeLogEvent(e: Dict): LogRow {
  const cacheRead = e.cacheRead || 0;
  const tin = e.tin || 0;
  const freshIn = Math.max(0, tin - cacheRead);
  const code = String(e.code || '');
  const status: LogRow['status'] = e.ok ? 'ok' : (/429|RATE/i.test(code) ? 'rl' : 'fail');
  const ttftMs = positiveOrNull(e.ttftMs);
  const decodeMs = positiveOrNull(e.decodeMs);
  const tout = e.tout || 0;
  const decodeTps = decodeMs !== null ? tout / (decodeMs / 1000) : null;
  const traceId = String(e.traceId || '');
  const seq = Number(e.seq) || 0;
  return {
    id: 'req_' + seq,
    traceId: traceId,
    seq: seq,
    at: Number(e.at) || 0,
    proto: protoKey(e.apiProtocol),
    model: e.model || 'auto',
    account: e.account || '—',
    freshIn: freshIn,
    cacheRead: cacheRead,
    cacheWrite: e.cacheWrite || 0,
    tin: tin,
    tout: tout,
    ms: e.ms || 0,
    ttftMs: ttftMs,
    decodeMs: decodeMs,
    decodeTps: decodeTps,
    code: code || (e.ok ? 'OK' : 'ERROR'),
    status: status,
    keyName: e.clientKeyName || '本机免 Key',
    attempt: Number(e.attempt) > 0 ? Number(e.attempt) : 1,
    summary: e.summary && typeof e.summary === 'object' ? e.summary : null,
    raw: e,
  };
}

function rawEventPool(): Dict[] {
  // 只在确实处于暂停态时使用冻结快照：避免 logPaused 恢复后残留 logFrozen 让表格/抽屉继续读旧数据。
  if (state.logPaused && state.logFrozen) return state.logFrozen;
  return (state.stats && state.stats.events) || [];
}

function events(): LogRow[] {
  return rawEventPool().map(normalizeLogEvent);
}

function statusPill(l: LogRow): string {
  if (l.status === 'ok') return '<span class="pill ready"><i></i>200 OK</span>';
  if (l.status === 'rl') return '<span class="pill cooling"><i></i>429 限流</span>';
  return '<span class="pill error"><i></i>' + h(l.code) + '</span>';
}

/**
 * 把同一 traceId 的多次租约尝试聚成一个追踪组（纯函数，Node 可直接测）。
 * 排序按开始时间升序；换号重试、同号重试或探针多轮都串在同一条时间线上。
 */
export function groupTraceAttempts(allEvents: Dict[], target: LogRow): TraceGroup {
  const list = (allEvents || []).map(normalizeLogEvent);
  let matched: LogRow[] = [];
  if (target.traceId) {
    matched = list.filter(function(e) { return e.traceId === target.traceId; });
  }
  if (!matched.length) {
    // 不在 recentAttempts 展示窗口内（例如超出窗口或暂停快照的旧数据）：仍展示本事件本身。
    matched = [target];
  }
  matched.sort(function(a, b) {
    if (a.at !== b.at) return a.at - b.at;
    return a.seq - b.seq;
  });
  const seenAccount = new Set<string>();
  let diffAccount = false;
  for (const a of matched) {
    if (seenAccount.has(a.account) && seenAccount.size < matched.length && a.account !== matched[0].account) diffAccount = true;
    seenAccount.add(a.account);
  }
  const switched = new Set(matched.map(function(a) { return a.account; })).size > 1 || (diffAccount && matched.length > 1);
  let summary: Dict | null = null;
  for (let i = matched.length - 1; i >= 0; i--) {
    if (matched[i].summary) { summary = matched[i].summary; break; }
  }
  const firstAt = matched[0] ? matched[0].at : target.at;
  const lastEnd = matched.reduce(function(max, a) { return Math.max(max, a.at + a.ms); }, firstAt);
  return {
    traceId: target.traceId || target.id,
    attempts: matched,
    totalMs: matched.reduce(function(s, a) { return s + a.ms; }, 0),
    spanMs: Math.max(0, lastEnd - firstAt),
    switched: switched || matched.length > 1,
    summary: summary,
  };
}

function renderOverviewFeed(): void {
  const rows = events().slice(0, 9);
  const el = $('overview-feed');
  if (!el) return;
  if (!rows.length) {
    el.innerHTML = '<div class="feed-empty">这个区间还没有调用记录<br/>把任务交给 WorkBuddy 后会实时出现在这里</div>';
    return;
  }
  const newest = rows[0].seq;
  const animate = !isFirstPaint() && newest > lastEventSeq;
  lastEventSeq = Math.max(lastEventSeq, newest);
  el.innerHTML = rows.map(function(e: LogRow) {
    const pm = PROTO_META[e.proto];
    return '<div class="feed-item' + (animate && e.seq === newest ? ' fresh' : '') + '" data-trace="' + h(e.id) + '">' +
      '<span class="feed-time">' + clock(e.at) + '</span>' +
      '<span class="proto-tag ' + e.proto + '">' + pm.label + '</span>' +
      '<div class="feed-main">' +
        '<div class="feed-model">' + h(e.model) + '</div>' +
        '<div class="feed-acc"><i class="' + (e.status === 'ok' ? '' : e.status === 'rl' ? 'rl' : 'bad') + '"></i>' + h(e.account) + '</div>' +
      '</div>' +
      '<div class="feed-right"><b>' + num(e.freshIn + e.cacheRead + e.tout) + '</b><div>' + dur(e.ms) + '</div></div>' +
    '</div>';
  }).join('');
}

/**
 * 渲染日志表。force=false 时尊重「暂停实时」：表格保持暂停瞬间的画面；
 * 用户主动搜索、改筛选或恢复实时时传 force=true 立即重绘。
 */
function renderLogs(force = false): void {
  if (state.logPaused && !force) return;
  const q = state.logQuery.trim().toLowerCase();
  const filtered = events().filter(function(l: LogRow) {
    if (state.logProto !== 'all' && l.proto !== state.logProto) return false;
    if (state.logStatus === 'ok' && l.status !== 'ok') return false;
    if (state.logStatus === 'fail' && l.status === 'ok') return false;
    if (q && !(l.model + ' ' + l.account + ' ' + l.id + ' ' + l.traceId + ' ' + l.keyName).toLowerCase().includes(q)) return false;
    return true;
  }).slice(0, 60);

  const msList = filtered.map(function(l: LogRow) { return l.ms; }).concat([0]);
  const maxMs = Math.max(2000, Math.max.apply(null, msList));
  // 统计每个 traceId 的尝试次数：让用户一眼看出哪些请求发生过换号或重试，点开可看完整时间线。
  const traceCounts: Record<string, number> = {};
  const traceSource = (state.logPaused && state.logFrozen)
    ? state.logFrozen
    : ((state.stats && (state.stats.recentAttempts || state.stats.events)) || []);
  (traceSource as Dict[]).forEach(function(e: Dict) {
    if (e.traceId) traceCounts[e.traceId] = (traceCounts[e.traceId] || 0) + 1;
  });
  const body = $('log-tbody');
  if (!body) return;
  body.innerHTML = filtered.map(function(l: LogRow) {
    const pm = PROTO_META[l.proto];
    const hit = l.cacheRead / Math.max(1, l.cacheRead + l.freshIn);
    const totalPct = Math.max(4, Math.round((l.ms / maxMs) * 100));
    let bar: string;
    if (l.ttftMs !== null && l.decodeMs !== null && l.ttftMs + l.decodeMs > 0) {
      const windowPct = Math.min(1, (l.ttftMs + l.decodeMs) / Math.max(1, l.ms));
      const ttftShare = l.ttftMs / (l.ttftMs + l.decodeMs);
      bar = '<span class="wf-ttft" style="width:' + (totalPct * windowPct * ttftShare).toFixed(1) + '%" title="首字 ' + dur(l.ttftMs) + '"></span>' +
        '<span class="wf-decode" style="width:' + (totalPct * windowPct * (1 - ttftShare)).toFixed(1) + '%" title="解码 ' + dur(l.decodeMs) + '"></span>';
    } else {
      bar = '<span class="wf-decode" style="width:' + totalPct + '%"></span>';
    }
    const speed = l.decodeTps !== null ? l.decodeTps.toFixed(1) + ' t/s' : '—';
    const speedTitle = l.decodeTps !== null
      ? '解码窗口 ' + dur(l.decodeMs) + ' 内输出 ' + l.tout + ' tok'
      : '未采样到首增量/解码窗口，不以端到端耗时冒充解码速度';
    return '<tr data-trace="' + h(l.id) + '" title="点击查看完整请求追踪">' +
      '<td class="mono" style="color:var(--ink-3)">' + clock(l.at) + '</td>' +
      '<td><span class="proto-tag ' + l.proto + '">' + pm.label + '</span></td>' +
      '<td class="mono" style="font-weight:550">' + h(l.model) + (l.traceId && (traceCounts[l.traceId] || 0) > 1
        ? ' <span class="trace-retry-badge" title="本次请求共尝试 ' + traceCounts[l.traceId] + ' 次（含换号/重试），点击查看时间线">↻ ×' + traceCounts[l.traceId] + '</span>'
        : '') + '</td>' +
      '<td style="color:var(--ink-2)">' + h(l.account) + '</td>' +
      '<td class="mono">' + num(l.freshIn + l.cacheRead) + ' / <b>' + num(l.tout) + '</b></td>' +
      '<td class="mono" style="color:var(--accent-bright)">' + pct(hit, 0) + '</td>' +
      '<td><div style="display:flex;align-items:center;gap:8px">' +
        '<div class="wf-bar" title="端到端 ' + dur(l.ms) + (l.ttftMs !== null ? ' · 首字 ' + dur(l.ttftMs) : '') + '">' + bar + '</div>' +
        '<span class="mono" style="font-size:11px;color:var(--ink-3)">' + dur(l.ms) + '</span></div></td>' +
      '<td class="mono" title="' + h(speedTitle) + '">' + speed + '</td>' +
      '<td>' + statusPill(l) + '</td>' +
    '</tr>';
  }).join('') || '<tr><td colspan="9" style="text-align:center;padding:34px;color:var(--ink-3)">没有匹配的请求记录</td></tr>';
}

function traceStatusMeta(g: TraceGroup): { title: string; sub: string; cls: string; badge: string } {
  const last = g.attempts[g.attempts.length - 1] || g.attempts[0];
  if (last.status === 'ok') {
    return {
      title: g.attempts.length > 1 ? (g.switched ? '重试 / 换号后成功' : '重试后成功完成') : '请求成功完成',
      sub: g.attempts.length > 1 ? ('共 ' + g.attempts.length + ' 次上游采样，最终由 ' + last.account + ' 完成交付') : ('由账号 ' + last.account + ' 一次完成交付'),
      cls: 'ok',
      badge: '200 OK',
    };
  }
  return {
    title: last.status === 'rl' ? '请求被上游限流（429）' : '请求未完成',
    sub: '最后一次尝试返回 ' + last.code + (g.attempts.length > 1 ? '，此前已尝试 ' + (g.attempts.length - 1) + ' 次' : '') + '，未继续换号',
    cls: 'fail',
    badge: last.code,
  };
}

function timingSegmentHtml(l: LogRow): string {
  const preMs = l.ttftMs !== null ? l.ttftMs : Math.max(0, l.ms - (l.decodeMs || 0));
  const decodeMs = l.decodeMs !== null ? l.decodeMs : 0;
  const tailMs = l.ttftMs !== null && l.decodeMs !== null ? Math.max(0, l.ms - l.ttftMs - l.decodeMs) : 0;
  const denom = Math.max(1, l.ms, preMs + decodeMs + tailMs);
  const p1 = (preMs / denom) * 100, p2 = (decodeMs / denom) * 100, p3 = (tailMs / denom) * 100;
  return '<div class="trace-bar">' +
      (p1 > 0 ? '<span class="seg-pre" style="width:' + p1.toFixed(2) + '%"></span>' : '') +
      (p2 > 0 ? '<span class="seg-decode" style="width:' + p2.toFixed(2) + '%"></span>' : '') +
      (p3 > 0 ? '<span class="seg-tail" style="width:' + p3.toFixed(2) + '%"></span>' : '') +
      (p1 + p2 + p3 === 0 ? '<span class="seg-pre" style="width:100%"></span>' : '') +
    '</div>' +
    '<div class="trace-bar-legend">' +
      '<span><i class="dot-pre"></i>' + (l.ttftMs !== null ? '首字延迟 ' + dur(l.ttftMs) : '首字前（含排队/上游处理）' + dur(preMs)) + '</span>' +
      (l.decodeMs !== null ? '<span><i class="dot-decode"></i>解码输出 ' + dur(l.decodeMs) + '</span>' : '<span class="muted">未采样解码窗口</span>') +
      (tailMs > 0 ? '<span><i class="dot-tail"></i>收尾/交付 ' + dur(tailMs) + '</span>' : '') +
    '</div>';
}

function summaryCardHtml(s: Dict | null): string {
  if (!s) {
    return '<div class="trace-empty-note">这条记录来自旧版本或未经过入站路由（例如内部探针），没有保存请求结构摘要。<br/>新发起的客户端请求会自动记录消息条数、角色分布与工具声明。</div>';
  }
  const roles = s.roles || {};
  const roleText = Object.keys(roles).map(function(r) { return r + ' ×' + roles[r]; }).join(' · ') || '—';
  const tools = Array.isArray(s.toolNames) ? s.toolNames : [];
  const toolTags = tools.length
    ? '<div class="trace-tool-tags">' + tools.map(function(t: string) { return '<code>' + h(t) + '</code>'; }).join('') + (s.toolCount > tools.length ? '<span class="muted">等 ' + s.toolCount + ' 个</span>' : '') + '</div>'
    : '<span class="muted">未声明工具（纯文本对话）</span>';
  const chars = Number(s.promptChars) || 0;
  return '<div class="kv-grid">' +
      '<div class="kv"><span>输入消息</span><b>' + int(s.messageCount) + ' 条</b></div>' +
      '<div class="kv"><span>提示词规模</span><b>' + (chars >= 1000 ? (chars / 1000).toFixed(1) + 'K' : int(chars)) + ' 字符</b></div>' +
      '<div class="kv"><span>max_tokens</span><b>' + (s.maxTokens ? int(s.maxTokens) : '默认') + '</b></div>' +
      '<div class="kv"><span>客户端模式</span><b>' + (s.stream ? 'SSE 流式' : '非流式') + (s.reasoningEffort ? ' · 推理 ' + h(s.reasoningEffort) : '') + '</b></div>' +
    '</div>' +
    '<div class="trace-sub-block"><span class="trace-label">角色分布</span><div class="trace-value mono">' + h(roleText) + '</div></div>' +
    '<div class="trace-sub-block"><span class="trace-label">声明工具（' + int(s.toolCount || 0) + '）</span>' + toolTags + '</div>' +
    (s.historyToolCalls > 0 ? '<div class="trace-sub-block"><span class="trace-label">上下文携带历史工具调用块</span><div class="trace-value mono">' + int(s.historyToolCalls) + ' 个</div></div>' : '') +
    '<div class="trace-privacy-note">隐私保护：只记录结构统计，不采集或保存消息正文与工具入参内容。</div>';
}

function openTrace(id: string): void {
  const all = events();
  const match = all.filter(function(l: LogRow) { return l.id === id; })[0];
  if (!match) return;

  // 聚合源：优先用后端返回的 recentAttempts（160 条尝试窗口，含换号失败记录）；
  // 暂停实时时严格遵守 logFrozen 快照。
  let poolRaw: Dict[] = rawEventPool();
  if (!state.logPaused && state.stats && Array.isArray(state.stats.recentAttempts)) {
    poolRaw = state.stats.recentAttempts;
  }
  const hasMatch = poolRaw.some(function(r: Dict) { return ('req_' + r.seq) === match.id; });
  const groupSource: Dict[] = hasMatch ? poolRaw : poolRaw.concat([match.raw]);
  const g = groupTraceAttempts(groupSource, match);
  const pm = PROTO_META[match.proto];
  const st = traceStatusMeta(g);
  const finalAttempt = g.attempts[g.attempts.length - 1] || match;

  const totalTokens = finalAttempt.freshIn + finalAttempt.cacheRead + finalAttempt.tout;
  const kvHtml =
    '<div class="kv-grid trace-kv">' +
      '<div class="kv"><span>模型</span><b>' + h(match.model) + '</b></div>' +
      '<div class="kv"><span>协议</span><b><span class="proto-tag ' + match.proto + '">' + pm.label + '</span></b></div>' +
      '<div class="kv"><span>末次尝试耗时</span><b>' + dur(finalAttempt.ms) + '</b></div>' +
      '<div class="kv"><span>客户端 Key</span><b>' + h(match.keyName) + '</b></div>' +
      '<div class="kv" style="grid-column:1/-1"><span>Trace ID</span><b class="mono" style="font-size:11.5px;word-break:break-all">' + h(g.traceId) + '</b></div>' +
    '</div>';

  const timingHtml =
    '<section class="trace-section">' +
      '<div class="trace-section-head"><b>耗时分解</b><span>' + (g.attempts.length > 1 ? '展示最后一次尝试 · ' + h(finalAttempt.account) : '端到端总耗时 ' + dur(finalAttempt.ms)) + '</span></div>' +
      '<div class="trace-timing-box">' +
        timingSegmentHtml(finalAttempt) +
        '<div class="trace-speed-row">' +
          '<div><span>真实解码速度</span><b>' + (finalAttempt.decodeTps !== null ? finalAttempt.decodeTps.toFixed(1) + ' tok/s' : '—') + '</b></div>' +
          '<div><span>端到端吞吐</span><b>' + (finalAttempt.ms > 0 ? (finalAttempt.tout / (finalAttempt.ms / 1000)).toFixed(1) + ' tok/s' : '—') + '</b></div>' +
          '<div><span>采样时间</span><b class="mono" style="font-size:11.5px">' + new Date(finalAttempt.at).toLocaleTimeString('zh-CN', { hour12: false }) + '</b></div>' +
        '</div>' +
      '</div>' +
    '</section>';

  const stepsHtml = g.attempts.map(function(a, idx) {
    const isLast = idx === g.attempts.length - 1;
    const okStep = a.status === 'ok';
    const badgeCls = okStep ? 'ok' : (a.status === 'rl' ? 'warn' : 'bad');
    const tagText = idx === 0 ? '首次尝试' : (a.account !== g.attempts[idx - 1].account ? '切换账号重试' : '同号重试/续跑');
    return '<div class="trace-step' + (isLast ? ' last' : '') + '">' +
      '<div class="trace-step-rail"><i class="' + badgeCls + '"></i></div>' +
      '<div class="trace-step-card">' +
        '<div class="trace-step-top">' +
          '<b>尝试 ' + (idx + 1) + ' · ' + h(a.account) + '</b>' +
          '<span class="step-pill ' + badgeCls + '">' + (okStep ? '成功' : h(a.code)) + '</span>' +
        '</div>' +
        '<div class="trace-step-meta">' +
          '<span class="tag">' + tagText + '</span>' +
          '<span>' + clock(a.at) + '</span>' +
          '<span>耗时 <b class="mono">' + dur(a.ms) + '</b></span>' +
          '<span>' + int(a.freshIn + a.cacheRead) + ' / ' + int(a.tout) + ' tok</span>' +
        '</div>' +
        (a.decodeTps !== null ? '<div class="trace-step-extra">解码 ' + a.decodeTps.toFixed(1) + ' tok/s · 首字 ' + dur(a.ttftMs || 0) + '</div>' : '') +
      '</div>' +
    '</div>';
  }).join('');

  const dispatchTitle = g.attempts.length > 1 ? '调度与尝试时间线（' + g.attempts.length + ' 次）' : '调度记录';
  const dispatchSub = g.attempts.length > 1 ? '换号或续跑均各计一次租约与请求记账' : '本次请求仅 1 次租约采样';

  const tokenHit = finalAttempt.cacheRead / Math.max(1, finalAttempt.cacheRead + finalAttempt.freshIn);
  const tokensHtml =
    '<section class="trace-section">' +
      '<div class="trace-section-head"><b>Token 与缓存</b><span>最终尝试统计</span></div>' +
      '<div class="trace-token-grid">' +
        '<div class="tk"><span>新输入</span><b>' + int(finalAttempt.freshIn) + '</b></div>' +
        '<div class="tk"><span>缓存读</span><b style="color:var(--accent-bright)">' + int(finalAttempt.cacheRead) + '</b></div>' +
        '<div class="tk"><span>缓存写</span><b>' + int(finalAttempt.cacheWrite) + '</b></div>' +
        '<div class="tk"><span>输出</span><b>' + int(finalAttempt.tout) + '</b></div>' +
      '</div>' +
      '<div class="trace-cache-foot">' +
        '<span>输入缓存命中率 <b>' + pct(tokenHit, 1) + '</b></span>' +
        '<span>合计 <b class="mono">' + int(totalTokens) + '</b> tok</span>' +
      '</div>' +
    '</section>';

  const body = $('dr-body'), idEl = $('dr-id');
  if (idEl) idEl.textContent = match.id + (g.attempts.length > 1 ? ' · ' + g.attempts.length + ' 次尝试' : '');
  if (body) body.innerHTML =
    '<div class="trace-banner ' + st.cls + '">' +
      '<div class="trace-banner-icon">' + (st.cls === 'ok' ? '✓' : '!') + '</div>' +
      '<div class="trace-banner-text"><b>' + h(st.title) + '</b><span>' + h(st.sub) + '</span></div>' +
      '<span class="trace-banner-code mono">' + h(st.badge) + '</span>' +
    '</div>' +
    kvHtml +
    '<section class="trace-section">' +
      '<div class="trace-section-head"><b>请求结构摘要</b><span>不含正文</span></div>' +
      summaryCardHtml(g.summary) +
    '</section>' +
    timingHtml +
    '<section class="trace-section">' +
      '<div class="trace-section-head"><b>' + dispatchTitle + '</b><span>' + dispatchSub + '</span></div>' +
      '<div class="trace-timeline">' + stepsHtml + '</div>' +
    '</section>' +
    tokensHtml +
    '<div class="trace-actions">' +
      '<button class="btn btn-sm btn-primary" id="dr-copy-id">复制 Trace ID</button>' +
      '<button class="btn btn-sm" id="dr-filter-acc">在日志中筛选「' + h(finalAttempt.account) + '」</button>' +
    '</div>';

  const btn = $('dr-copy-id');
  if (btn) btn.onclick = function() { copyText(g.traceId, 'Trace ID 已复制'); };
  const filterBtn = $('dr-filter-acc');
  if (filterBtn) filterBtn.onclick = function() {
    window.dispatchEvent(new CustomEvent('wb:filter-logs', { detail: { account: finalAttempt.account } }));
    toast('已在实时请求中筛选账号 ' + finalAttempt.account);
  };
  const backdrop = $('backdrop'), drawer = $('drawer');
  if (backdrop) backdrop.classList.add('open');
  if (drawer) drawer.classList.add('open');
}

export { renderOverviewFeed, renderLogs, openTrace, normalizeLogEvent };
