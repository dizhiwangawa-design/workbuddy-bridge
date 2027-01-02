/**
 * 顶栏、总览 KPI Bento 与刷新标记。
 *
 * 所有数字来自 /api/stats 与 /api/credits 的快照；总积分走 summaryView，
 * 失败、不限量与未查询都不能伪装成 0，并展示积分周期用量条与本区间积分消耗。
 */
import { $, state, VIEW_TITLES, num, int, pct, dur, clock, h, clamp, deltaText, deltaClass } from './core.ts';
import { sparkline } from './charts.ts';
import { summaryView, exactCredits } from './credits-render.ts';

let firstPaint = true;

function renderHead(): void {
  const s = state.stats;
  if (!s) return;
  const t = s.totals || {};
  const titleEl = $('topbar-title');
  if (titleEl) titleEl.textContent = VIEW_TITLES[state.view] || '总览';
  const sub = $('topbar-sub');
  if (sub) sub.innerHTML = '区间 <b>' + num(t.tokens) + '</b> tokens · <b>' + int(t.req) + '</b> 次请求 · 更新于 <b>' + clock(s.generatedAt) + '</b>';
  const origin = $('brand-origin');
  if (origin) origin.textContent = location.host || 'Bridge Console';

  const accounts: any[] = (state.pool && state.pool.accounts) || [];
  const cooling = accounts.filter(function(a: any) { return a.status === 'cooling'; }).length;
  const ready = accounts.filter(function(a: any) { return a.enabled && a.status === 'ready'; }).length;
  const pb = $('nav-pool-badge');
  if (pb) { pb.textContent = ready + '/' + accounts.length; pb.className = 'nav-badge ' + (cooling > 0 ? 'warn' : 'ok'); }

  const g = state.api || {};
  const protos = g.enabled ? ((g.anthropic ? 1 : 0) + (g.openai ? 1 : 0)) : 0;
  const gb = $('nav-gw-badge'); if (gb) gb.textContent = protos + ' 协议';
  const lb = $('nav-log-badge'); if (lb) lb.textContent = String((s.events || []).length);
}

function renderKpis(): void {
  const s = state.stats;
  if (!s) return;
  const t = s.totals || {};
  const d = s.deltas || {};
  const pts: any[] = s.series || [];
  const credit = summaryView(state.credits);
  const rate = t.successRate;
  const rateColor = rate === null || rate === undefined ? 'var(--warn)' : rate >= 0.98 ? 'var(--ok)' : rate >= 0.9 ? 'var(--warn)' : 'var(--bad)';
  const circ = 2 * Math.PI * 20;
  const dashOff = circ * (1 - (rate === null || rate === undefined ? 0 : rate));
  const denominator = Math.max(1, (t.freshIn || 0) + (t.tout || 0));
  const total = (t.tin || 0) + (t.tout || 0);
  const pCache = total ? clamp(((t.cacheRead || 0) / denominator) * 100, 0, 100) : 0;
  const pIn = total ? clamp(((t.freshIn || 0) / denominator) * 100, 0, 100) : 0;
  const pOut = Math.max(0, 100 - pCache - pIn);
  const rangeEl = document.querySelector('#ranges .on');
  const rangeLabel = (rangeEl && rangeEl.textContent) || '今日';

  const usage = s.creditUsage;
  let meter = '';
  const lines: string[] = (credit.lines || []).slice();
  if (credit.state === 'complete' || credit.state === 'partial') {
    // 只汇总真正参与总余额的同一批账号；失败、不限量和缺值账号不能用 0 补齐。
    const rows = (state.credits && state.credits.accounts) || [];
    const valid = rows.filter(function(a: any) {
      return a && a.ok !== false && !a.unlimited
        && a.usageLeft !== null && a.usageLeft !== undefined && Number.isFinite(Number(a.usageLeft))
        && a.usageUsed !== null && a.usageUsed !== undefined && Number.isFinite(Number(a.usageUsed))
        && a.usageTotal !== null && a.usageTotal !== undefined && Number.isFinite(Number(a.usageTotal));
    });
    const used = valid.reduce(function(sum: number, a: any) { return sum + Number(a.usageUsed); }, 0);
    const cap = valid.reduce(function(sum: number, a: any) { return sum + Number(a.usageTotal); }, 0);
    if (valid.length && cap > 0) {
      const pctUsed = clamp((used / cap) * 100, 0, 100);
      meter = '<div class="credit-total-meter" title="周期已用 ' + exactCredits(used) + ' / ' + exactCredits(cap) + '"><span style="width:' + pctUsed.toFixed(1) + '%"></span></div>';
    }
  }
  if (usage && usage.available) {
    lines.push('本区间消耗 ' + exactCredits(usage.totalConsumed || 0) + ' 积分 · 重置 ' + int(usage.resets) + ' 次');
    lines.push('刷新 ' + int(usage.refreshes) + ' 次 · 失败 ' + int(usage.failed) + ' 个');
  }
  const creditKpi = { label:'总积分', value: credit.value, lines: lines, meter: meter };

  const html =
    '<div class="surface kpi-hero">' +
      '<div class="kpi-hero-top">' +
        '<span class="kpi-label">Token 总消耗 · ' + h(rangeLabel) + '</span>' +
        '<span class="delta ' + deltaClass(d.tokens) + '">' + deltaText(d.tokens) + '</span>' +
      '</div>' +
      '<div>' +
        '<div class="kpi-hero-num">' + num(t.tokens) + '<small>tokens</small></div>' +
        '<div class="token-split-bar">' +
          '<span style="width:' + pCache.toFixed(1) + '%;background:var(--accent)" title="缓存读取"></span>' +
          '<span style="width:' + pIn.toFixed(1) + '%;background:var(--cyan)" title="新输入"></span>' +
          '<span style="width:' + pOut.toFixed(1) + '%;background:var(--violet)" title="模型输出"></span>' +
        '</div>' +
        '<div class="token-split-legend">' +
          '<span><i style="background:var(--accent)"></i>缓存读 <b class="mono">' + num(t.cacheRead) + '</b></span>' +
          '<span><i style="background:var(--cyan)"></i>新输入 <b class="mono">' + num(t.freshIn) + '</b></span>' +
          '<span><i style="background:var(--violet)"></i>输出 <b class="mono">' + num(t.tout) + '</b></span>' +
        '</div>' +
      '</div>' +
    '</div>' +

    '<div class="surface kpi-card">' +
      '<div class="kpi-label"><span>请求量 & 成功率</span></div>' +
      '<div class="ring-mini-wrap">' +
        '<svg class="ring-svg" viewBox="0 0 52 52">' +
          '<circle class="ring-track" cx="26" cy="26" r="20"/>' +
          '<circle class="ring-fill" cx="26" cy="26" r="20" stroke="' + rateColor + '" stroke-dasharray="' + circ.toFixed(1) + '" stroke-dashoffset="' + dashOff.toFixed(1) + '"/>' +
        '</svg>' +
        '<div>' +
          '<div class="kpi-val" style="font-size:24px">' + int(t.req) + '<small>次</small></div>' +
          '<div class="kpi-sub"><b style="color:' + rateColor + '">' + (rate === null || rate === undefined ? '—' : (rate * 100).toFixed(2) + '%') + '</b> 成功 · 失败 <b>' + int(t.fail) + '</b></div>' +
        '</div>' +
      '</div>' +
      '<div class="kpi-spark">' + sparkline(pts, 'req', 'var(--ok)') + '</div>' +
    '</div>' +

    '<div class="surface kpi-card">' +
      '<div class="kpi-label"><span>解码吞吐</span><span class="tag">实测</span></div>' +
      '<div class="kpi-val-row"><div class="kpi-val">' + (t.decodeThroughput === null || t.decodeThroughput === undefined ? '—' : t.decodeThroughput.toFixed(1)) + '<small>tok/s</small></div></div>' +
      '<div class="kpi-sub">首字 TTFT <b>' + (t.ttftMs === null || t.ttftMs === undefined ? '—' : dur(t.ttftMs)) + '</b> · 端到端 <b>' + (t.throughput || 0).toFixed(1) + '</b> tok/s</div>' +
      '<div class="kpi-spark">' + sparkline(pts, 'decodeThroughput', 'var(--accent)') + '</div>' +
    '</div>' +

    '<div class="surface kpi-card">' +
      '<div class="kpi-label"><span>缓存命中率</span><span class="delta ' + deltaClass(d.cacheHitRate) + '">' + deltaText(d.cacheHitRate) + '</span></div>' +
      '<div class="kpi-val-row"><div class="kpi-val">' + pct(t.cacheHitRate, 1) + '</div></div>' +
      '<div class="kpi-sub">复用 <b>' + num(t.cacheRead) + '</b> · 新写 <b>' + num(t.cacheWrite) + '</b></div>' +
      '<div class="kpi-spark">' + sparkline(pts, 'cacheHitRate', 'var(--violet)') + '</div>' +
    '</div>' +

    '<div class="surface kpi-card">' +
      '<div class="kpi-label"><span>' + creditKpi.label + '</span><span class="pill ' + (credit.state === 'error' ? 'error' : 'ready') + '" style="padding:1px 6px;font-size:10px"><i></i>' + h(credit.label) + '</span></div>' +
      '<div class="kpi-val-row"><div class="kpi-val">' + h(creditKpi.value) + '</div></div>' +
      '<div class="kpi-sub">' + creditKpi.lines.map(h).join('<br/>') + '</div>' +
      creditKpi.meter +
    '</div>';

  const el = $('kpi-bento');
  if (el) el.innerHTML = html;
}

/** 首屏渲染结束后调用：之后的请求流变化才播放入场动画。 */
export function markPainted(): void { firstPaint = false; }
export function isFirstPaint(): boolean { return firstPaint; }

export { renderHead, renderKpis };
