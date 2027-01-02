/**
 * 纯格式化函数：数字、时长、时间、HTML 转义与环比徽标。
 *
 * 不依赖 DOM、状态或网络，供浏览器模块与 Node 单测共用。
 */
function num(n: unknown): string {
  if (n === null || n === undefined) return '—';
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  if (a >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return (v / 1e6).toFixed(1) + 'M';
  if (a >= 1e4) return (v / 1e3).toFixed(1) + 'K';
  if (a >= 1e3) return (v / 1e3).toFixed(2) + 'K';
  if (a > 0 && a < 10 && v % 1 !== 0) return v.toFixed(1);
  return String(Math.round(v));
}
function int(n: unknown): string { return Math.round(Number(n) || 0).toLocaleString('zh-CN'); }
function pct(v: number | null | undefined, d?: number): string { return v === null || v === undefined ? '—' : (v * 100).toFixed(d === undefined ? 1 : d) + '%'; }
function dur(ms: number | null | undefined): string {
  if (!ms) return '0s';
  if (ms < 1000) return Math.round(ms) + 'ms';
  if (ms < 60000) return (ms / 1000).toFixed(1) + 's';
  return Math.round(ms / 60000) + 'm';
}
function pad2(n: number): string { return String(n).padStart(2, '0'); }
function clock(ts: number): string {
  const d = new Date(ts);
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}
function hhmm(ts: number): string {
  const d = new Date(ts);
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}
function mmdd(ts: number): string {
  const d = new Date(ts);
  return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}
function fullDate(ts: number): string {
  const d = new Date(ts);
  return (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日';
}
function ago(ts: number): string {
  if (!ts) return '';
  const d = Date.now() - ts;
  if (d < 60000) return '刚刚用过';
  if (d < 3600000) return Math.floor(d / 60000) + ' 分钟前用过';
  if (d < 86400000) return Math.floor(d / 3600000) + ' 小时前用过';
  return Math.floor(d / 86400000) + ' 天前用过';
}
function initials(name: unknown): string {
  const s = String(name || '?').trim();
  return (s[0] || '?').toUpperCase();
}
function h(s: unknown): string {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function(c: string) {
    return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as Record<string, string>)[c];
  });
}
function deltaHtml(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '<span class="kpi-d flat">环比 —</span>';
  if (Math.abs(v) < 0.0005) return '<span class="kpi-d flat">— 持平</span>';
  const up = v >= 0;
  return '<span class="kpi-d ' + (up ? 'up' : 'down') + '">' + (up ? '▲' : '▼') + ' ' + Math.abs(v * 100).toFixed(1) + '%</span>';
}
function clamp(v: number, lo: number, hi: number): number { return Math.max(lo, Math.min(hi, v)); }
function deltaText(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return (v >= 0 ? '↑ ' : '↓ ') + Math.abs(v * 100).toFixed(1) + '%';
}
function deltaClass(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || Math.abs(v) < 0.0005) return 'flat';
  return v > 0 ? 'up' : 'down';
}
function smoothPath(points: number[][]): string {
  if (!points || !points.length) return '';
  // 单点（如零点~1点的「今日」只有一个小时桶）也必须以 M 开头，否则闭合面积路径缺 moveto 触发 SVG 报错。
  if (points.length === 1) return 'M' + points[0][0].toFixed(1) + ',' + points[0][1].toFixed(1);
  const n = points.length;
  // Fritsch–Carlson 单调三次插值：每段先求割线斜率，再给每个顶点一个「左右共享」的切线。
  // 旧实现逐段独立钳制控制点，导致同一顶点两侧切线不相等——看起来就是折角（真实 14 点序列 4 处、
  // 31 点序列 12 处，最大切线跳变 48px）。共享切线保证 C1 连续，同时只在单调段内升降，不会越过相邻点。
  const dx: number[] = new Array(n - 1);
  const slope: number[] = new Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    dx[i] = points[i + 1][0] - points[i][0] || 1e-6;
    slope[i] = (points[i + 1][1] - points[i][1]) / dx[i];
  }
  const tangent: number[] = new Array(n);
  tangent[0] = slope[0];
  tangent[n - 1] = slope[n - 2];
  for (let i = 1; i < n - 1; i++) {
    const a = slope[i - 1], b = slope[i];
    // 局部极值（含平台段）：切线取 0，峰顶/谷底/平台都水平收口，不造出伪尖峰。
    if (a * b <= 0) tangent[i] = 0;
    else {
      // 调和平均比算术平均更保守；再按单调约束夹到 3×较小割线斜率内，杜绝过冲。
      const hm = (2 * a * b) / (a + b);
      const limit = 3 * Math.min(Math.abs(a), Math.abs(b));
      tangent[i] = Math.sign(hm) * Math.min(Math.abs(hm), limit);
    }
  }
  let d = 'M' + points[0][0].toFixed(1) + ',' + points[0][1].toFixed(1);
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i] / 3;
    const p1 = points[i], p2 = points[i + 1];
    // 三次 Hermite → SVG C（控制点落在 1/3 与 2/3 处保证对称）。把控制点 y 仍夹在两点区间内，
    // 保留「全 0 / 平台后突变不掉到基线下」的既有约束；单调段本就在区间内，这里只挡舍入噪声。
    const lo = Math.min(p1[1], p2[1]), hi = Math.max(p1[1], p2[1]);
    const c1y = Math.max(lo, Math.min(hi, p1[1] + tangent[i] * h));
    const c2y = Math.max(lo, Math.min(hi, p2[1] - tangent[i + 1] * h));
    d += ' C' + (p1[0] + h).toFixed(1) + ',' + c1y.toFixed(1) + ' ' + (p2[0] - h).toFixed(1) + ',' + c2y.toFixed(1) + ' ' + p2[0].toFixed(1) + ',' + p2[1].toFixed(1);
  }
  return d;
}

/**
 * 时间轴刻度稀疏化：从右往左保留与右侧已保留刻度至少相隔 minGap 像素的采样点。
 * 末点必须保留（它是「现在/最新」），而它可能离中段刻度只差半个步长，
 * 两个 10.5px 等宽标签会直接叠字；由近到远丢弃靠左的那一个即可。
 */
function pickTicks(xs: number[], minGap: number): number[] {
  const kept: number[] = [];
  for (let i = xs.length - 1; i >= 0; i--) {
    if (!kept.length || xs[kept[0]] - xs[i] >= minGap) kept.unshift(i);
  }
  return kept;
}

function sparkSvg(vals: number[], color: string): string {
  if (!vals || !vals.length) return '';
  // viewBox 高度与 .kpi-spark 实际高度严格 1:1（纵向不缩放），
  // 仅横向随卡片宽度伸缩；此前 240×54 被压进 160×38 导致曲线与圆点明显变扁。
  const w = 160, hh = 48, padT = 4, padB = 3, baseY = hh - padB;
  // 与时序图保持同一口径：一律以 0 为基线，全 0 序列贴合底部而不是悬在半空。
  // 留出约 18% 顶部余量让峰值不被裁切；用 smoothPath 做单调钳制的平滑曲线。
  const max = Math.max(1, Math.max.apply(null, vals)) * 1.18;
  const usable = baseY - padT;
  const pts = vals.map(function(v, i) {
    return [(i / Math.max(1, vals.length - 1)) * w, baseY - (Math.max(0, v) / max) * usable];
  });
  const line = smoothPath(pts);
  const area = line + ' L' + w + ',' + baseY + ' L0,' + baseY + ' Z';
  const last = pts[pts.length - 1];
  const gid = 'sp-' + Math.random().toString(36).slice(2, 9);
  return '<svg viewBox="0 0 ' + w + ' ' + hh + '" preserveAspectRatio="none">' +
    '<defs><linearGradient id="' + gid + '" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0%" stop-color="' + color + '" stop-opacity="0.28"/>' +
      '<stop offset="100%" stop-color="' + color + '" stop-opacity="0"/>' +
    '</linearGradient></defs>' +
    '<line x1="0" y1="' + baseY + '" x2="' + w + '" y2="' + baseY + '" stroke="var(--line)" stroke-width="1" vector-effect="non-scaling-stroke"/>' +
    '<path d="' + area + '" fill="url(#' + gid + ')"/>' +
    '<path d="' + line + '" fill="none" stroke="' + color + '" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>' +
    '<circle cx="' + last[0].toFixed(1) + '" cy="' + last[1].toFixed(1) + '" r="3" fill="' + color + '" stroke="var(--surface)" stroke-width="1.4" vector-effect="non-scaling-stroke"/></svg>';
}

export { num, int, pct, dur, clock, hhmm, mmdd, fullDate, ago, initials, h, deltaHtml,
  clamp, deltaText, deltaClass, smoothPath, pickTicks, sparkSvg };
