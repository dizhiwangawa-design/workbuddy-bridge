/**
 * 总览底栏与年度热力视图：基于 /api/stats 的 heatmap、byApi、hourlyCalls24h。
 * 色阶沿用服务端的 p90 归一化口径，避免单日峰值把全年压平。
 */
import { $, state, num, int, dur, h, initials, protoKey, PROTO_META } from './core.ts';
import type { Dict } from './core.ts';

function flattenWeeks(weeks: Dict[][]): Dict[] {
  const out: Dict[] = [];
  (weeks || []).forEach(function(w: Dict[]) {
    w.forEach(function(c: Dict | null) { if (c) out.push(c); });
  });
  return out;
}
function levelOf(cell: Dict | null, scale: number): number {
  if (!cell || !(cell.tokens > 0)) return 0;
  const r = cell.tokens / Math.max(1, scale || 1);
  return r < 0.25 ? 1 : r < 0.55 ? 2 : r < 0.9 ? 3 : 4;
}

function renderOverviewBottom(): void {
  const accounts: Dict[] = (state.pool && state.pool.accounts) || [];
  const fleet = $('fleet-mini');
  if (fleet) {
    fleet.innerHTML = accounts.slice(0, 5).map(function(a: Dict) {
      const max = Number(a.maxConcurrency) || 0, inflight = Number(a.inflight) || 0;
      let pips = '';
      for (let i = 0; i < max; i++) pips += '<span class="conc-pip ' + (i < inflight ? (inflight >= max ? 'busy' : 'on') : '') + '"></span>';
      const stCls = a.status === 'cooling' ? 'cooling' : !a.enabled ? 'disabled' : '';
      return '<div class="fleet-mini-row">' +
        '<div class="avatar-sm ' + stCls + '">' + h(initials(a.name)) + '</div>' +
        '<div style="min-width:0">' +
          '<div style="font-size:12.5px;font-weight:600;display:flex;align-items:center;gap:6px">' +
            '<span>' + h(a.name) + '</span>' + (a.isDefault ? '<span class="tag" style="font-size:9.5px">默认</span>' : '') +
          '</div>' +
          '<div style="font-size:11px;color:var(--ink-3);font-family:var(--font-mono)">权重 ×' + h(a.weight) + ' · 均耗时 ' + (a.today && a.today.avgMs ? dur(a.today.avgMs) : '—') + '</div>' +
        '</div>' +
        '<div class="conc-pips" title="并发槽位 ' + inflight + '/' + max + '">' + pips + '</div>' +
        '<span class="mono" style="font-size:11.5px;color:var(--ink-2)">' + num(a.today && a.today.tokens) + '</span>' +
      '</div>';
    }).join('') || '<div class="feed-empty">号池还没有账号</div>';
  }

  const byApi: Dict = (state.stats && state.stats.byApi) || {};
  const order = ['anthropic', 'chat', 'responses', 'mcp'];
  const mix: Record<string, number> = { anthropic: 0, chat: 0, responses: 0, mcp: 0 };
  Object.keys(byApi).forEach(function(api: string) {
    mix[protoKey(api)] += (byApi[api] && byApi[api].req) || 0;
  });
  const tot = order.reduce(function(s: number, k: string) { return s + mix[k]; }, 0) || 1;
  const totalEl = $('mix-total'); if (totalEl) totalEl.textContent = int(tot) + ' 次请求';
  const bar = $('proto-dist-bar'), list = $('proto-dist-list');
  if (bar) bar.innerHTML = order.map(function(k: string) {
    return '<span style="width:' + ((mix[k] / tot) * 100).toFixed(1) + '%;background:' + PROTO_META[k].color + '"></span>';
  }).join('');
  if (list) list.innerHTML = order.map(function(k: string) {
    return '<div class="dist-row">' +
      '<div class="dist-row-left"><i style="background:' + PROTO_META[k].color + '"></i>' + PROTO_META[k].name + '</div>' +
      '<div class="dist-row-right">' + int(mix[k]) + '<span>' + Math.round((mix[k] / tot) * 100) + '%</span></div>' +
    '</div>';
  }).join('');

  const hm: Dict = (state.stats && state.stats.heatmap) || { weeks: [], scale: 1 };
  const recent = flattenWeeks(hm.weeks).slice(-110);
  const activeCnt = recent.filter(function(c: Dict) { return c.tokens > 0; }).length;
  const sumTok = recent.reduce(function(s: number, c: Dict) { return s + c.tokens; }, 0);
  const sub = $('mini-heat-sub');
  if (sub) sub.textContent = '近 ' + recent.length + ' 天活跃 ' + activeCnt + ' 天 · 累计 ' + num(sumTok) + ' tok';
  const cells = $('mini-heat');
  if (cells) cells.innerHTML = recent.map(function(c: Dict) {
    return '<i style="background:var(--h' + levelOf(c, hm.scale) + ')" title="' + h(c.key) + ': ' + num(c.tokens) + ' tok"></i>';
  }).join('');
  const all = flattenWeeks(hm.weeks);
  let streak = 0;
  for (let i = all.length - 1; i >= 0; i--) {
    if (all[i].tokens > 0) streak++; else break;
  }
  const streakEl = $('mini-heat-streak'); if (streakEl) streakEl.textContent = '当前连续 ' + streak + ' 天';
}

function renderBarChartSvg(id: string, data: { label: string; val: number }[], color: string, fmt: (v: number) => string): void {
  const svg = $(id);
  if (!svg) return;
  const W = 540, HH = 210, pad = { l: 12, r: 12, t: 18, b: 28 };
  const cw = W - pad.l - pad.r, ch = HH - pad.t - pad.b;
  const vals = data.map(function(d) { return d.val; }).concat([0]);
  const max = Math.max(1, Math.max.apply(null, vals));
  const bw = cw / Math.max(1, data.length);
  svg.setAttribute('viewBox', '0 0 ' + W + ' ' + HH);
  svg.innerHTML = data.map(function(d, i: number) {
    const bh = d.val > 0 ? Math.max(3, (d.val / max) * ch) : 0;
    const x = pad.l + i * bw + bw * 0.16, y = pad.t + ch - bh, rw = Math.max(3, bw * 0.68);
    // 0 值只保留底部透明命中区与标签，不画柱体，避免把空桶误读成微量数据。
    const rect = bh > 0
      ? '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + rw.toFixed(1) + '" height="' + bh.toFixed(1) + '" rx="3.5" fill="' + color + '" fill-opacity="' + (0.45 + (d.val / max) * 0.55).toFixed(2) + '">'
      : '<rect x="' + x.toFixed(1) + '" y="' + (pad.t + ch - 3).toFixed(1) + '" width="' + rw.toFixed(1) + '" height="3" fill="transparent">';
    return '<g>' + rect +
      '<title>' + h(d.label || (i + '时')) + ': ' + fmt(d.val) + '</title></rect>' +
      (d.label ? '<text x="' + (x + rw / 2).toFixed(1) + '" y="' + (HH - 9) + '" text-anchor="middle" font-size="10.5" fill="var(--ink-3)" font-family="var(--font-mono)">' + h(d.label) + '</text>' : '') +
    '</g>';
  }).join('');
}

function renderHeatmap(): void {
  const hm: Dict = (state.stats && state.stats.heatmap) || { weeks: [], scale: 1 };
  const weeks: Dict[][] = hm.weeks || [];
  const days = flattenWeeks(weeks);
  const totalTok = days.reduce(function(s: number, c: Dict) { return s + c.tokens; }, 0);
  const totalReq = days.reduce(function(s: number, c: Dict) { return s + c.req; }, 0);
  const active = days.filter(function(c: Dict) { return c.tokens > 0; }).length;
  const peak = days.reduce(function(best: Dict | null, c: Dict) { return (!best || c.tokens > best.tokens) ? c : best; }, null);
  let cur = 0, best = 0, run = 0;
  days.forEach(function(c: Dict) { if (c.tokens > 0) { run++; best = Math.max(best, run); } else run = 0; });
  for (let i = days.length - 1; i >= 0; i--) { if (days[i].tokens > 0) cur++; else break; }

  const kpis = $('heat-kpis');
  if (kpis) kpis.innerHTML =
    '<div class="surface kpi-card" style="min-height:112px"><div class="kpi-label">年度 Token</div><div class="kpi-val" style="margin-top:12px">' + num(totalTok) + '</div><div class="kpi-sub">共 <b>' + int(totalReq) + '</b> 次请求</div></div>' +
    '<div class="surface kpi-card" style="min-height:112px"><div class="kpi-label">活跃天数</div><div class="kpi-val" style="margin-top:12px">' + active + '<small>/ ' + days.length + '</small></div><div class="kpi-sub">活跃率 <b>' + (days.length ? Math.round((active / days.length) * 100) : 0) + '%</b></div></div>' +
    '<div class="surface kpi-card" style="min-height:112px"><div class="kpi-label">最长连续</div><div class="kpi-val" style="margin-top:12px">' + best + '<small>天</small></div><div class="kpi-sub">当前连续 <b>' + cur + '</b> 天</div></div>' +
    '<div class="surface kpi-card" style="min-height:112px"><div class="kpi-label">单日峰值</div><div class="kpi-val" style="margin-top:12px">' + num(peak ? peak.tokens : 0) + '</div><div class="kpi-sub mono">' + (peak ? peak.key : '—') + '</div></div>';
  const sub = $('heat-sub');
  if (sub) sub.textContent = (hm.from || '') + ' — ' + (hm.to || '') + ' · 共 ' + int(totalReq) + ' 次调用 · 悬浮格子查看每日详情';

  // 周列数由服务端 weeks 决定（53 或 52 周）；月份标签与格子用同一套 grid-template-columns，
  // 按 grid-column-start 对齐，不再用固定 13px 像素偏移（格子随宽度拉伸时会挤成一团）。
  const weekCount = Math.max(1, weeks.length);
  const months: { i: number; label: string }[] = [];
  let last = -1;
  weeks.forEach(function(w: Dict[], i: number) {
    let first: Dict | null = null;
    for (let k = 0; k < w.length; k++) if (w[k]) { first = w[k]; break; }
    if (!first) return;
    const m = new Date(first.ts).getMonth();
    if (m !== last) { months.push({ i: i, label: (m + 1) + '月' }); last = m; }
  });
  const visibleMonths = months.filter(function(x, idx: number) {
    return idx === months.length - 1 || months[idx + 1].i - x.i >= 3;
  });
  const colTemplate = 'repeat(' + weekCount + ', minmax(11px, 1fr))';
  const monthsEl = $('heat-months');
  if (monthsEl) {
    monthsEl.style.gridTemplateColumns = colTemplate;
    monthsEl.innerHTML = visibleMonths.map(function(m) {
      return '<span style="grid-column-start:' + (m.i + 1) + '">' + m.label + '</span>';
    }).join('');
  }
  const cellsEl = $('heat-cells');
  if (cellsEl) {
    cellsEl.style.gridTemplateColumns = colTemplate;
    cellsEl.innerHTML = weeks.map(function(w: Dict[]) {
      return w.map(function(c: Dict | null) {
        if (!c) return '<i class="heat-cell null"></i>';
        return '<i class="heat-cell" style="background:var(--h' + levelOf(c, hm.scale) + ')" ' +
          'data-hkey="' + h(c.key) + '" data-htok="' + c.tokens + '" data-hreq="' + c.req + '"></i>';
      }).join('');
    }).join('');
  }

  // 近 12 个自然月（而不是本年度 1~12 月），跨年不会把 12 月放在最右。
  const now = new Date(hm.to ? new Date(hm.to + 'T12:00:00').getTime() : Date.now());
  const mBuckets: { label: string; val: number; year: number; month: number }[] = [];
  for (let k = 11; k >= 0; k--) {
    const d = new Date(now.getFullYear(), now.getMonth() - k, 1);
    const label = d.getMonth() === 0 ? String(d.getFullYear()).slice(2) + '/1月' : (d.getMonth() + 1) + '月';
    mBuckets.push({ label, val: 0, year: d.getFullYear(), month: d.getMonth() });
  }
  days.forEach(function(c: Dict) {
    const d = new Date(c.ts);
    const bucket = mBuckets.find(function(b) { return b.year === d.getFullYear() && b.month === d.getMonth(); });
    if (bucket) bucket.val += c.tokens;
  });
  renderBarChartSvg('monthly-chart', mBuckets.map(function(b) { return { label: b.label, val: b.val }; }), 'var(--accent)', function(v: number) { return num(v) + ' tok'; });

  const hBuckets = Array.from({ length: 24 }, function(_, hr: number) {
    return { label: hr % 3 === 0 ? String(hr).padStart(2, '0') + 'h' : '', val: 0 };
  });
  // 优先用服务端按小时桶聚合的近 24 小时真实调用次数；旧快照缺失时才退回 events 近似。
  const st = state.stats;
  if (st && Array.isArray(st.hourlyCalls24h) && st.hourlyCalls24h.length === 24) {
    st.hourlyCalls24h.forEach(function(v: number, hr: number) { hBuckets[hr].val = Number(v) || 0; });
  } else {
    ((state.stats && state.stats.events) || []).forEach(function(e: Dict) {
      hBuckets[new Date(e.at).getHours()].val += 1;
    });
  }
  renderBarChartSvg('hourly-chart', hBuckets, 'var(--ok)', function(v: number) { return int(v) + ' 次'; });
}

export { renderOverviewBottom, renderHeatmap, renderBarChartSvg };
