/**
 * 总览时序图与迷你 sparkline：Token / 请求数 / 吞吐量 / 缓存率 / 积分。
 * 所有点都来自 /api/stats 的真实聚合；积分曲线读 creditUsage.series，
 * 并按积分自身的小时/天粒度格式化时间轴（不沿用 token 的小时标签）。
 */
import { $, state, num, int, clamp, smoothPath, sparkSvg, h } from './core.ts';
import { hhmm, mmdd, pickTicks } from './format.ts';
import type { Dict } from './core.ts';

const CHART_H = 300;
const PAD = { l: 48, r: 16, t: 24, b: 30 };

interface SeriesDef {
  key: string;
  name: string;
  color: string;
  get: (p: Dict) => number;
}

interface ChartGeom {
  W: number;
  pts: Dict[];
  metric: string;
  activeDefs: SeriesDef[];
  xOf: (i: number) => number;
  yOf: (v: number) => number;
}

let geom: ChartGeom | null = null;
let activeChartIdx = -1;

function sparkline(pts: Dict[], field: string, color: string): string {
  // series 点不直接带 cacheHitRate，按与时序图同一口径从 cacheRead/tin 计算（百分比）。
  const vals = (pts || []).map(function(p: Dict) {
    if (field === 'cacheHitRate') return p.tin ? ((Number(p.cacheRead) || 0) / p.tin) * 100 : 0;
    return Number(p[field]) || 0;
  });
  return sparkSvg(vals, color);
}

function pointLabel(key: unknown): string {
  const k = String(key || '');
  if (k.length >= 13 && k[10] === 'T') return k.slice(11, 13) + ':00';
  if (k.length >= 10) return k.slice(5, 10);
  return k;
}

function seriesDefs(metric: string): SeriesDef[] {
  if (metric === 'tokens') {
    return [
      { key: 'cache', name: '缓存读取', color: 'var(--accent)', get: function(x: Dict) { return x.cacheRead || 0; } },
      { key: 'input', name: '新输入', color: 'var(--cyan)', get: function(x: Dict) { return Math.max(0, (x.tin || 0) - (x.cacheRead || 0)); } },
      { key: 'output', name: '输出 Token', color: 'var(--violet)', get: function(x: Dict) { return x.tout || 0; } },
    ];
  }
  if (metric === 'req') {
    return [{ key: 'req', name: '请求数', color: 'var(--ok)', get: function(x: Dict) { return x.req || 0; } }];
  }
  if (metric === 'throughput') {
    return [{ key: 'throughput', name: '解码速度 (tok/s)', color: 'var(--accent)',
      get: function(x: Dict) { return x.decodeThroughput ? +Number(x.decodeThroughput).toFixed(1) : 0; } }];
  }
  if (metric === 'credit') {
    return [{ key: 'credit', name: '积分消耗', color: 'var(--warn)', get: function(x: Dict) { return Number(x.consumed) || 0; } }];
  }
  return [{ key: 'cacheRate', name: '缓存命中率 (%)', color: 'var(--violet)',
    get: function(x: Dict) { return x.tin ? +(((x.cacheRead || 0) / x.tin) * 100).toFixed(1) : 0; } }];
}

function activeDefsFor(metric: string): SeriesDef[] {
  const defs = seriesDefs(metric);
  if (metric !== 'tokens') return defs;
  const on = defs.filter(function(d: SeriesDef) { return state.seriesVisible[d.key] !== false; });
  return on.length ? on : [defs[0]];
}

function formatValue(v: number, metric: string): string {
  if (metric === 'tokens') return num(v);
  if (metric === 'req') return int(v) + ' 次';
  if (metric === 'throughput') return v + ' tok/s';
  if (metric === 'credit') return num(v) + ' 积分';
  return v + '%';
}

/** 把浮层目标位置夹在图表容器内，并按指针所在半区自动左右翻转。 */
function moveTip(tip: any, pointerX: number, pointerY: number, anchorX: number): void {
  const wrap = $('chart-wrap');
  const W = Math.max(1, wrap ? wrap.clientWidth : (geom ? geom.W : 720));
  const H = CHART_H;
  const tw = tip.offsetWidth || 184, th = tip.offsetHeight || 96;
  const gap = 14;
  // 首次显示时（尚未 show）关掉过渡，避免从 (0,0) 飞入；随后恢复跟随动画。
  const first = !tip.classList.contains('show');
  if (first) tip.style.transition = 'none';
  let x = pointerX + gap;
  if (x + tw > W - 6) x = pointerX - tw - gap;
  x = clamp(x, 6, Math.max(6, W - tw - 6));
  let y = pointerY - th / 2;
  y = clamp(y, 6, Math.max(6, H - th - 6));
  tip.style.setProperty('--tip-x', x.toFixed(1) + 'px');
  tip.style.setProperty('--tip-y', y.toFixed(1) + 'px');
  if (first) {
    // 强制回流后恢复过渡，下一次 mousemove 就开始平滑跟随。
    void tip.offsetWidth;
    tip.style.transition = '';
  }
}

function showAt(idx: number, pointer?: { x: number; y: number }): void {
  if (!geom) return;
  const pts = geom.pts;
  if (idx < 0 || idx >= pts.length) return;
  activeChartIdx = idx;
  const p = pts[idx], cx = geom.xOf(idx), defs = geom.activeDefs;
  const cross = $('chart-cross'), dots = $('chart-dots'), tip = $('chart-tip');
  if (!cross || !dots || !tip) return;
  cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.setAttribute('opacity', '1');
  dots.innerHTML = defs.map(function(d: SeriesDef) {
    return '<circle cx="' + cx + '" cy="' + geom!.yOf(d.get(p)) + '" r="5" fill="var(--surface)" stroke="' + d.color + '" stroke-width="2.2"/>';
  }).join('');
  const rows = defs.map(function(d: SeriesDef) {
    return '<div class="tt-row"><span><i style="background:' + d.color + '"></i>' + h(d.name) + '</span><b>' + formatValue(d.get(p), geom!.metric) + '</b></div>';
  }).join('');
  const meta = geom.metric === 'credit'
    ? '刷新 ' + int(p.refreshes) + ' 次' + (p.resets ? ' · 重置 ' + int(p.resets) + ' 次' : '')
    : int(p.req) + ' 次请求';
  const nextHtml = '<div class="tt-head">' + h(pointLabel(p.key)) + ' · ' + meta + '</div>' + rows;
  // 内容变化会引起宽高变化，先写内容再算边界，避免翻转抖动。
  if (tip.innerHTML !== nextHtml) tip.innerHTML = nextHtml;
  moveTip(tip, pointer ? pointer.x : cx, pointer ? pointer.y : PAD.t + 24, cx);
  tip.classList.add('show');
}

function renderMainChart(): void {
  const s = state.stats;
  if (!s) return;
  const metric = state.metric;
  const credit = s.creditUsage;
  const creditHasData = Boolean(credit && credit.available);
  const pts: Dict[] = metric === 'credit' ? (creditHasData ? (credit.series || []) : []) : (s.series || []);
  const mainEl = $('main-chart');
  if (!pts.length) {
    geom = null;
    if (mainEl) {
      mainEl.innerHTML = '<div class="chart-empty">' + (metric === 'credit'
        ? '<b>还没有积分历史</b>完成一次积分刷新后，这里会显示消耗趋势'
        : '这个区间还没有调用记录') + '</div>';
    }
    const legendEmpty = $('chart-legend');
    if (legendEmpty) legendEmpty.innerHTML = '';
    return;
  }
  const wrap = $('chart-wrap');
  const W = Math.max(460, wrap && wrap.clientWidth ? wrap.clientWidth : 720);
  const cw = W - PAD.l - PAD.r, ch = CHART_H - PAD.t - PAD.b;
  const defs = seriesDefs(metric);
  const activeDefs = activeDefsFor(metric);
  const allVals: number[] = [];
  activeDefs.forEach(function(d: SeriesDef) { pts.forEach(function(p: Dict) { allVals.push(d.get(p)); }); });

  const maxVal = metric === 'cache' ? 100 : Math.max(1, Math.max.apply(null, allVals)) * 1.25;
  const minVal = 0, span = maxVal - minVal || 1;
  const xOf = function(i: number): number { return PAD.l + (i / Math.max(1, pts.length - 1)) * cw; };
  const yOf = function(v: number): number { return PAD.t + ch - ((v - minVal) / span) * ch; };
  geom = { W: W, pts: pts, metric: metric, activeDefs: activeDefs, xOf: xOf, yOf: yOf };

  let grid = '';
  for (let i = 0; i <= 4; i++) {
    const val = minVal + (span * i) / 4, y = yOf(val);
    const label = metric === 'tokens' ? num(val) : metric === 'cache' ? Math.round(val) + '%' : metric === 'credit' ? num(val) : Math.round(val);
    // 0 刻度单独用实线基线绘制，这里只画 1~4 档虚线网格与全部刻度文字。
    if (i > 0) grid += '<line x1="' + PAD.l + '" y1="' + y.toFixed(1) + '" x2="' + (W - PAD.r) + '" y2="' + y.toFixed(1) + '" stroke="var(--line)" stroke-dasharray="3 4"/>';
    grid += '<text x="' + (PAD.l - 9) + '" y="' + (y + 3.5).toFixed(1) + '" text-anchor="end" font-size="10.5" fill="var(--ink-3)" font-family="var(--font-mono)">' + label + '</text>';
  }

  // 积分图可以按天聚合，此时不能沿用 token 统计的小时粒度格式化时间轴。
  var chartGran=metric==='credit'?(credit&&credit.granularity):s.granularity;
  const step = pts.length > 16 ? Math.ceil(pts.length / 8) : pts.length > 10 ? 2 : 1;
  const candidates: number[] = [];
  pts.forEach(function(_p: Dict, i: number) { if (i % step === 0 || i === pts.length - 1) candidates.push(i); });
  // 末点必留，但它可能离前一个刻度只差半个步长（30 天窗口里 28/29 仅隔 29px），
  // 相邻标签会叠字；按像素距离从右往左淘汰过近的候选。
  const ticks = pickTicks(candidates.map(function(k: number) { return xOf(k); }), 52).map(function(n: number) { return candidates[n]; });
  let xLabels = '';
  ticks.forEach(function(k: number) {
    const lab=chartGran==='hour'?hhmm(pts[k].ts):mmdd(pts[k].ts);
    xLabels += '<text x="' + xOf(k).toFixed(1) + '" y="' + (CHART_H - 8) + '" text-anchor="middle" font-size="10.5" fill="var(--ink-3)" font-family="var(--font-mono)">' + h(lab) + '</text>';
  });

  const baseY = PAD.t + ch;
  let paths = '', gradients = '';
  activeDefs.forEach(function(d: SeriesDef, idx: number) {
    const coords = pts.map(function(p: Dict, i: number): number[] { return [xOf(i), yOf(d.get(p))]; });
    const lp = smoothPath(coords);
    const gid = 'mg-' + metric + '-' + idx;
    // 与 KPI 迷你图同一套渐变语言：首条曲线更饱满，叠加序列依次收敛，避免多序列互相盖色。
    const topOpacity = activeDefs.length === 1 ? 0.30 : (idx === 0 ? 0.26 : 0.16);
    gradients += '<linearGradient id="' + gid + '" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0%" stop-color="' + d.color + '" stop-opacity="' + topOpacity + '"/>' +
      '<stop offset="100%" stop-color="' + d.color + '" stop-opacity="0"/></linearGradient>';
    const area = lp + ' L' + xOf(pts.length - 1).toFixed(1) + ',' + baseY.toFixed(1) + ' L' + PAD.l + ',' + baseY.toFixed(1) + ' Z';
    const last = coords[coords.length - 1];
    if (pts.length === 1) {
      // 单桶窗口（例如刚过零点的「今日」）只有一个采样时刻：画圆点，不画面积为 0 的多边形。
      paths += '<circle cx="' + last[0].toFixed(1) + '" cy="' + last[1].toFixed(1) + '" r="5" fill="' + d.color + '" stroke="var(--surface)" stroke-width="2.2"/>';
    } else {
      paths += '<path d="' + area + '" fill="url(#' + gid + ')"/>';
      paths += '<path d="' + lp + '" fill="none" stroke="' + d.color + '" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>';
      paths += '<circle cx="' + last[0].toFixed(1) + '" cy="' + last[1].toFixed(1) + '" r="3.4" fill="' + d.color + '" stroke="var(--surface)" stroke-width="1.6"/>';
    }
  });

  if (mainEl) mainEl.innerHTML = '<svg id="chart-svg" viewBox="0 0 ' + W + ' ' + CHART_H + '">' +
    '<defs>' + gradients + '</defs>' + grid +
    '<line x1="' + PAD.l + '" y1="' + baseY.toFixed(1) + '" x2="' + (W - PAD.r) + '" y2="' + baseY.toFixed(1) + '" stroke="var(--line)" stroke-width="1"/>' +
    xLabels + paths +
    '<line id="chart-cross" x1="0" y1="' + PAD.t + '" x2="0" y2="' + baseY.toFixed(1) + '" stroke="var(--line-strong)" stroke-width="1" stroke-dasharray="3 3" opacity="0"/>' +
    '<g id="chart-dots"></g></svg>';

  const legendEl = $('chart-legend');
  if (legendEl) {
    legendEl.innerHTML = defs.map(function(d: SeriesDef) {
      const off = metric === 'tokens' && state.seriesVisible[d.key] === false;
      return '<button class="legend-pill' + (off ? ' off' : '') + '" data-series="' + d.key + '"><i style="background:' + d.color + '"></i>' + h(d.name) + '</button>';
    }).join('');
    legendEl.querySelectorAll('[data-series]').forEach(function(btn: any) {
      btn.onclick = function() {
        if (metric !== 'tokens') return;
        const k = btn.getAttribute('data-series');
        state.seriesVisible[k] = state.seriesVisible[k] === false;
        if (!Object.keys(state.seriesVisible).some(function(x: string) { return state.seriesVisible[x]; })) state.seriesVisible[k] = true;
        renderMainChart();
      };
    });
  }

  const sub = $('chart-sub');
  if (metric === 'credit') {
    if (sub) {
      sub.textContent = (chartGran === 'hour' ? mmdd(pts[0].ts) + ' ' + hhmm(pts[0].ts) : mmdd(pts[0].ts)) + ' — ' +
        (chartGran === 'hour' ? mmdd(pts[pts.length - 1].ts) + ' ' + hhmm(pts[pts.length - 1].ts) : mmdd(pts[pts.length - 1].ts)) +
        ' · ' + (chartGran === 'hour' ? '小时' : '每天') + '粒度 · 区间消耗 ' + num((credit && credit.totalConsumed) || 0) + ' 积分';
    }
  } else if (sub) {
    const sumTokens = pts.reduce(function(acc: number, p: Dict) { return acc + (p.tokens || ((p.tin || 0) + (p.tout || 0))); }, 0);
    const sumReq = pts.reduce(function(acc: number, p: Dict) { return acc + (p.req || 0); }, 0);
    sub.textContent = pointLabel(pts[0].key) + ' — ' + pointLabel(pts[pts.length - 1].key) + ' · 共 ' + num(sumTokens) + ' tok / ' + int(sumReq) + ' 次请求';
  }

  let peakPt = pts[0], peakDef = activeDefs[0];
  activeDefs.forEach(function(d: SeriesDef) {
    pts.forEach(function(p: Dict) {
      if (d.get(p) > peakDef.get(peakPt)) { peakPt = p; peakDef = d; }
    });
  });
  const peak = $('chart-peak');
  if (peak) peak.textContent = '峰值 ' + formatValue(peakDef.get(peakPt), metric) + ' · ' + pointLabel(peakPt.key);

  if (wrap) {
    wrap.onmousemove = function(ev: any) {
      const rect = wrap.getBoundingClientRect();
      const relX = ev.clientX - rect.left - PAD.l;
      const idx = clamp(Math.round((relX / cw) * (pts.length - 1)), 0, pts.length - 1);
      showAt(idx, { x: ev.clientX - rect.left, y: ev.clientY - rect.top });
    };
    wrap.onmouseleave = function() {
      const cross = $('chart-cross'), dots = $('chart-dots'), tip = $('chart-tip');
      if (cross) cross.setAttribute('opacity', '0');
      if (dots) dots.innerHTML = '';
      if (tip) tip.classList.remove('show');
    };
    wrap.onkeydown = function(ev: any) {
      if (ev.key === 'ArrowRight') { ev.preventDefault(); showAt(clamp(activeChartIdx < 0 ? 0 : activeChartIdx + 1, 0, pts.length - 1)); }
      if (ev.key === 'ArrowLeft') { ev.preventDefault(); showAt(clamp(activeChartIdx < 0 ? pts.length - 1 : activeChartIdx - 1, 0, pts.length - 1)); }
    };
  }
}

export { sparkline, renderMainChart, renderMainChart as renderChart };
