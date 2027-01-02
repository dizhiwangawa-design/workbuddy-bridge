/**
 * 号池视图：调度流水线、筛选条与账号卡片（卡片纯渲染在 accounts-render.ts）。
 * 接入 creditUsage 按账号区间消耗，并在签到成功后立即刷新积分与签到态。
 */
import { $, state, api, toast, hooks, h } from './core.ts';
import type { Dict } from './core.ts';
import { card } from './accounts-render.ts';

function renderPool(): void {
  const p = state.pool;
  if (!p) return;
  const accounts: Dict[] = p.accounts || [];
  const ready = accounts.filter(function(a: Dict) { return a.enabled && a.status === 'ready'; }).length;
  const cooling = accounts.filter(function(a: Dict) { return a.status === 'cooling'; }).length;
  const disabled = accounts.filter(function(a: Dict) { return !a.enabled; }).length;
  const counts: Record<string, number> = { all: accounts.length, ready: ready, cooling: cooling, disabled: disabled };
  Object.keys(counts).forEach(function(k: string) {
    const el = $('pf-' + k); if (el) el.textContent = String(counts[k]);
  });

  const strategyText = p.strategy === 'round-robin' ? '加权轮询' : '空闲 → 权重归一最小用量';
  const pipe = $('pipeline-strip');
  if (pipe) pipe.innerHTML =
    '<span class="pipe-step">总账号 <b>' + accounts.length + '</b></span>' +
    '<span class="pipe-arrow">→</span>' +
    '<span class="pipe-step">排除不可用 <b>' + (cooling + disabled) + '</b></span>' +
    '<span class="pipe-arrow">→</span>' +
    '<span class="pipe-step">就绪候选 <b style="color:var(--ok)">' + ready + '</b></span>' +
    '<span class="pipe-arrow">→</span>' +
    '<span class="pipe-step">策略 <b>' + h(strategyText) + '</b></span>' +
    '<span class="pipe-arrow">→</span>' +
    '<span class="pipe-step">失败自动换号 <b>×3</b></span>';

  document.querySelectorAll('#strategy-seg button').forEach(function(b: any) {
    b.classList.toggle('on', b.getAttribute('data-strategy') === p.strategy);
  });

  const list = accounts.filter(function(a: Dict) {
    if (state.poolFilter === 'ready') return a.enabled && a.status === 'ready';
    if (state.poolFilter === 'cooling') return a.status === 'cooling';
    if (state.poolFilter === 'disabled') return !a.enabled;
    return true;
  });
  const credits: Dict[] = state.credits && Array.isArray(state.credits.accounts) ? state.credits.accounts : [];
  const byName: Dict = {};
  credits.forEach(function(c: Dict) { if (c && c.account) byName[c.account] = c; });
  const creditError = state.credits && state.credits.ok === false ? String(state.credits.message || '') : '';
  const creditUsage = state.stats && state.stats.creditUsage ? state.stats.creditUsage.accounts || {} : {};
  const grid = $('pool-grid');
  if (grid) grid.innerHTML = list.map(function(a: Dict) {
    const ck = state.checkins[a.name];
    const row = Object.assign({}, a, {
      todayCheckedInKnown: !!ck,
      todayCheckedIn: !!(ck && ck.checkedIn),
      checkinStreakDays: ck && ck.streakDays !== undefined ? ck.streakDays : null,
    });
    return card(row as any, byName[a.name] || (creditError ? { account: a.name, ok: false, message: creditError } : null), state.credits === null, creditUsage);
  }).join('') || '<div class="feed-empty">当前筛选下没有账号</div>';
}

/**
 * 签到：把 REST 结果折成一句 toast，缓存每个账号「今日已签到」状态供卡片展示，
 * 并在签到成功后立即触发一次积分刷新（refreshCredits 内部穿透 30s TTL）。
 */
function doCheckin(names?: string[]): Promise<any> {
  const scope = names && names.length ? names[0] : '全部账号';
  return api('/api/checkin', { method: 'POST', body: JSON.stringify(names && names.length ? { accounts: names } : {}) })
    .then(function(r: Dict) {
      const s = r.summary || {};
      const failed = (r.accounts || []).filter(function(a: Dict) { return !a.ok; });
      (r.accounts || []).forEach(function(item: Dict) {
        if (!item || !item.account || !item.ok) return;
        const checkedIn = item.outcome === 'claimed' || item.outcome === 'already_claimed'
          || !!(item.status && item.status.todayCheckedIn);
        state.checkins[item.account] = {
          checkedIn,
          streakDays: item.streakDays !== undefined ? item.streakDays : item.status && item.status.streakDays,
          at: Date.now(),
        };
      });
      let msg = scope + ' · 领取 ' + (s.claimed || 0) + ' · 今日已领 ' + (s.already || 0) + ' · 共 +' + (s.credit || 0) + ' 积分';
      if (failed.length) msg += ' · 失败 ' + failed.length + '（' + failed.map(function(a: Dict) { return a.account; }).join('、') + '）';
      toast(msg, failed.length > 0);
      if (hooks.refreshCredits) {
        return hooks.refreshCredits().then(function() { return r; }, function() { return r; });
      }
      return r;
    });
}

export { renderPool, doCheckin };
