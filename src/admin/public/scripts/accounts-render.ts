/**
 * 账号卡片渲染：纯函数，不碰 DOM/网络，Node 单测可直接 import。
 *
 * 设计原则（v2）：
 * - 去掉卡片顶部 2px 状态色装饰条（多余且割裂）；状态只通过右上角状态 pill 与开关表达。
 * - 积分区做清晰三级层次：主余额（大数字 + 周期用量条） → 签到/区间消耗/到期（3 项内联状态） → 补充明细。
 * - 指标区用 4×2 细分隔线网格（原 3×3 八格会空出一格且碎框过多），标签与数值严格对齐。
 * - 底部拆成「并发/权重调节条」+「操作按钮行」，避免 8 个按钮挤作一团。
 * 保留既有测试与控制器依赖的全部 data-act / role="switch" / credit-value / credit-bar 契约。
 */

import { pct, num, dur, ago, initials, h, clamp } from './format.ts';
import { accountCreditText, creditTimes, exactCredits } from './credits-render.ts';
import type { CreditAccountRow } from './credits-render.ts';

interface AccountToday {
  req?: number;
  ok?: number;
  fail?: number;
  tokens?: number;
  cacheHitRate?: number | null;
  avgMs?: number | null;
  peakInflight?: number | null;
  rateLimited?: number | null;
  successRate?: number | null;
}

interface AccountModel {
  name: string;
  model?: string;
  isDefault?: boolean;
  status: string;
  statusText: string;
  enabled: boolean;
  auth?: string;
  inflight?: number;
  maxConcurrency?: number;
  weight?: number;
  lastUsedAt?: number;
  budgetTokens?: number;
  cooldownLeftMs?: number;
  cooldownModels?: string[];
  lastError?: string;
  todayCheckedIn?: boolean;
  todayCheckedInKnown?: boolean;
  checkinStreakDays?: number | null;
  quota?: { limit?: number; used?: number; remaining?: number | null; percent?: number | null };
  today: AccountToday;
}

interface CreditUsageAccount {
  consumed?: number;
  resets?: number;
  refreshes?: number;
}

function ringColor(a: AccountModel): string {
  if (a.status === 'cooling') return 'var(--warn)';
  if (a.status !== 'ready') return 'var(--idle)';
  const p = a.quota && a.quota.percent;
  if (p === null || p === undefined) return 'var(--brand)';
  if (p >= 90) return 'var(--bad)';
  if (p >= 70) return 'var(--warn)';
  return 'var(--ok)';
}

function pill(a: AccountModel): string {
  const cls = !a.enabled ? 'disabled' : a.status === 'cooling' ? 'cooling' : a.status === 'ready' ? 'ready' : 'disabled';
  return '<span class="pill ' + cls + '"><i></i>' + h(a.statusText) + '</span>';
}

function resolveUsage(creditUsage: unknown, name: string): CreditUsageAccount | undefined {
  if (!creditUsage || typeof creditUsage !== 'object') return undefined;
  const obj = creditUsage as Record<string, any>;
  if (obj.accounts && typeof obj.accounts === 'object') {
    return obj.accounts[name];
  }
  // 调用方常直接传 creditUsage.accounts（按账号名索引的 map），此时 obj 本身没有 consumed 字段。
  if (obj[name] && typeof obj[name] === 'object') return obj[name] as CreditUsageAccount;
  if ('consumed' in obj || 'refreshes' in obj) return obj as CreditUsageAccount;
  return undefined;
}

function creditBox(a: AccountModel, credit: CreditAccountRow | null | undefined, loading: boolean | undefined, usage?: CreditUsageAccount): string {
  const view = accountCreditText(credit, loading);
  const times = creditTimes(credit || {});
  const left = credit && credit.usageLeft !== null && credit.usageLeft !== undefined ? Number(credit.usageLeft) : NaN;
  const used = Number(credit && credit.usageUsed);
  const total = Number(credit && credit.usageTotal);
  let pctLeft = 0;
  let barCol = 'var(--accent)';
  if (credit && credit.unlimited) {
    pctLeft = 100;
    barCol = 'var(--ok)';
  } else if (Number.isFinite(left) && Number.isFinite(total) && total > 0) {
    pctLeft = clamp(Math.round((left / total) * 100), 0, 100);
    barCol = pctLeft < 20 ? 'var(--bad)' : pctLeft < 45 ? 'var(--warn)' : 'var(--accent)';
  } else if (Number.isFinite(left)) {
    barCol = view.state === 'error' ? 'var(--bad)' : 'var(--idle)';
  }

  // credit-bar 类保留给用量条语义；label 与 <b class="credit-value"> 紧邻以满足既有断言与读屏。
  const meter = Number.isFinite(used) && Number.isFinite(total) && total > 0 && credit && credit.ok !== false && !credit.unlimited
    ? '<div class="acc-progress credit-bar" title="周期已用 ' + h(exactCredits(used)) + ' / ' + h(exactCredits(total)) + '"><span style="width:' + clamp((used / total) * 100, 0, 100).toFixed(1) + '%;background:' + barCol + '"></span></div>'
    : '<div class="acc-progress"><span style="width:' + pctLeft + '%;background:' + barCol + '"></span></div>';

  const totalSuffix = view.state === 'ok' && Number.isFinite(total) && total > 0
    ? '<span class="acc-credit-total">/ ' + h(exactCredits(total)) + '</span>'
    : '';

  let signHtml: string;
  if (a.todayCheckedInKnown && a.todayCheckedIn) {
    signHtml = '<span class="sign-chip ok"><i>✓</i>今日已签到</span>';
  } else if (a.todayCheckedInKnown) {
    signHtml = '<span class="sign-chip todo"><i>○</i>待签到</span>';
  } else {
    signHtml = '<span class="sign-chip muted">未查签到</span>';
  }

  const periodText = usage && (usage.refreshes || usage.consumed)
    ? '区间消耗 ' + h(exactCredits(usage.consumed || 0)) + '<small> · 刷新 ' + h(String(usage.refreshes)) + (usage.resets ? ' · 重置 ' + h(String(usage.resets)) : '') + '</small>'
    : '<span class="muted">区间消耗 —</span>';
  const expireText = times.expire !== '—' ? h(times.expire) : '未提供';

  // detail 里包含「个人/企业 · 最近用量 x / y」，作为底部弱化辅助信息展示，不抢主余额视线。
  return '<div class="acc-credit-box ' + view.state + '">' +
    '<div class="acc-credit-top">' +
      '<span class="acc-credit-label">' + h(view.label) + '</span>' +
      '<b class="credit-value">' + h(view.value) + '</b>' +
      totalSuffix +
    '</div>' +
    meter +
    '<div class="acc-credit-facts">' +
      signHtml +
      '<span class="fact-sep"></span>' +
      '<span class="acc-fact-consumed">' + periodText + '</span>' +
      '<span class="acc-fact-expire" title="积分周期到期/重置时间">过期 ' + expireText + '</span>' +
    '</div>' +
    (view.detail
      ? '<div class="acc-credit-detail">' + h(view.detail || '') + (times.refresh !== '—' ? '<span> · 刷新 ' + h(times.refresh) + '</span>' : '') + '</div>'
      : '') +
  '</div>';
}

function metricCell(valueHtml: string, label: string, title?: string): string {
  return '<div class="acc-metric"' + (title ? ' title="' + h(title) + '"' : '') + '><b>' + valueHtml + '</b><span>' + label + '</span></div>';
}

function card(a: AccountModel, credit?: CreditAccountRow | null, loading?: boolean, creditUsage?: unknown): string {
  const budget = a.budgetTokens || 0;
  const usedTokens = num(a.today.tokens);
  const tokenBudget = budget > 0 ? usedTokens + ' / ' + num(budget) : usedTokens + ' / —';
  const cdLeftMs = a.cooldownLeftMs || 0;
  const cdLeft = cdLeftMs > 0 ? Math.ceil(cdLeftMs / 1000) : 0;
  const cdModels = (a.cooldownModels || []).filter(Boolean).map(function(m) { return m === '*' ? '全部模型' : m; }).join(', ');
  const maxConc = a.maxConcurrency === null || a.maxConcurrency === undefined ? 0 : Number(a.maxConcurrency);
  const inflight = a.inflight === null || a.inflight === undefined ? 0 : Number(a.inflight);
  const pips: string[] = [];
  for (let i = 0; i < maxConc; i++) {
    pips.push('<span class="conc-pip ' + (i < inflight ? (inflight >= maxConc ? 'busy' : 'on') : '') + '"></span>');
  }
  const sub = a.lastUsedAt ? ('最近调用 ' + ago(a.lastUsedAt)) : (a.auth || '已就绪');
  const cacheRate = a.today.cacheHitRate;
  const peak = a.today.peakInflight;
  const rateLimited = a.today.rateLimited;
  const usage = resolveUsage(creditUsage, a.name);
  const streak = a.checkinStreakDays ? '连续 ' + a.checkinStreakDays + ' 天' : '';

  const banner = cdLeft > 0
    ? '<div class="cooldown-banner">' +
        '<span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" width="13" height="13" style="vertical-align:-2px;margin-right:4px"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>冷却剩余 <b class="cd" data-until="' + (Date.now() + cdLeftMs) + '">' + cdLeft + 's</b>' + (cdModels ? ' · ' + h(cdModels) : '') + '</span>' +
        '<button class="btn btn-sm" data-act="reset" data-name="' + h(a.name) + '">立即重置</button>' +
      '</div>'
    : '';

  const errHtml = a.lastError && a.status !== 'cooling' ? '<div class="acc-error-note">' + h(String(a.lastError)) + '</div>' : '';

  return '<div class="surface acc-card' + (a.enabled ? '' : ' off') + '">' +
    '<div class="acc-head">' +
      '<div class="acc-avatar">' + h(initials(a.name)) + '</div>' +
      '<div class="acc-who">' +
        '<div class="acc-name">' + h(a.name) +
          (a.isDefault ? '<span class="tag default-tag">默认</span>' : '') +
          (a.model ? '<span class="tag">' + h(a.model) + '</span>' : '') +
        '</div>' +
        '<div class="acc-meta">' + h(sub) + ' · 权重 ×' + h(a.weight) + '</div>' +
      '</div>' +
      pill(a) +
      '<button class="switch" role="switch" aria-checked="' + (a.enabled ? 'true' : 'false') + '" data-act="toggle" data-name="' + h(a.name) + '" title="启用/停用"></button>' +
    '</div>' +

    creditBox(a, credit, loading, usage) +

    '<div class="acc-metrics">' +
      metricCell(h(a.today.req), '今日请求', '今日号池记账请求次数') +
      metricCell(h(pct(a.today.successRate)), '成功率') +
      metricCell(cacheRate === null || cacheRate === undefined ? '—' : h(pct(cacheRate, 0)), '缓存命中') +
      metricCell(h(tokenBudget), '今日 token / 预算') +
      metricCell(a.today.avgMs === null || a.today.avgMs === undefined || a.today.avgMs === 0 ? '—' : h(dur(a.today.avgMs)), '均耗时') +
      metricCell(peak === null || peak === undefined ? '—' : h(peak) + '/' + h(maxConc), '峰值并发') +
      metricCell(rateLimited === null || rateLimited === undefined ? '—' : h(rateLimited) + ' 次', '今日 429') +
      metricCell(h(inflight) + '/' + h(maxConc), '并发槽位') +
    '</div>' +

    banner +
    errHtml +

    '<div class="acc-tune">' +
      '<button class="tune-btn" data-act="concurrency" data-name="' + h(a.name) + '" title="单号并发槽位：默认 1，建议不超过 3">' +
        '<span>并发</span><b>' + h(a.maxConcurrency) + '</b>' +
      '</button>' +
      '<div class="conc-pips" title="当前并发占用 ' + h(inflight) + '/' + h(maxConc) + '">' + pips.join('') + '</div>' +
      '<span class="tune-spacer"></span>' +
      '<span class="tune-label">调度权重</span>' +
      '<span class="stepper">' +
        '<button data-act="w-" data-name="' + h(a.name) + '" aria-label="降低权重">−</button>' +
        '<span class="val">×' + h(a.weight) + '</span>' +
        '<button data-act="w+" data-name="' + h(a.name) + '" aria-label="提高权重">+</button>' +
      '</span>' +
    '</div>' +

    '<div class="acc-foot">' +
      '<div class="acc-actions">' +
        '<button class="btn btn-sm" data-act="checkin" data-name="' + h(a.name) + '" title="先查状态，未领取则领取今日积分">' + (a.todayCheckedInKnown && a.todayCheckedIn ? '已签到' : '签到') + '</button>' +
        '<button class="btn btn-ghost btn-sm" data-act="test" data-name="' + h(a.name) + '" title="直连上游探测该账号，不启动 CLI">测试</button>' +
        '<button class="btn btn-ghost btn-sm" data-act="login" data-name="' + h(a.name) + '">登录</button>' +
        '<button class="btn btn-ghost btn-sm" data-act="budget" data-name="' + h(a.name) + '">预算</button>' +
      '</div>' +
      '<button class="btn btn-ghost btn-sm acc-del" data-act="remove" data-name="' + h(a.name) + '" title="删除账号">删除</button>' +
    '</div>' +
    (streak ? '<span class="sr-only">' + h(streak) + '</span>' : '') +
  '</div>';
}

export { ringColor, pill, card };
