/**
 * 官方积分展示纯函数：只把快照折成文案与 KPI 内容，不碰 DOM、状态或网络。
 *
 * 四个状态要分开：成功且可量化、查询失败、不限量、还没有可量化余额。
 * 失败与不限量都不能被算成 0；`ok:false` 优先于数值字段。
 */
import { h } from './format.ts';

export interface CreditAccountRow {
  account?: string;
  ok?: boolean;
  unlimited?: boolean;
  usageLeft?: number | null;
  usageUsed?: number | null;
  usageTotal?: number | null;
  expireAt?: number | null;
  refreshAt?: number | null;
  kind?: string;
  message?: string;
}

export interface CreditSnapshot {
  ok?: boolean;
  total?: number | null;
  complete?: boolean;
  updatedAt?: number;
  failedAccounts?: string[];
  accounts?: CreditAccountRow[];
  message?: string;
}

interface CreditView {
  state: string;
  label: string;
  value: string;
  detail?: string;
  lines?: string[];
  updatedAt?: number | null;
}

/** 积分是精确余额，不用 K/M/B 截断；千分位完整显示，小数保留到可读精度。 */
function exactCredits(value: unknown): string {
  if (value === null || value === undefined) return '—';
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  const abs = Math.abs(n);
  const digits = abs > 0 && abs < 10 && n % 1 !== 0 ? 1 : (n % 1 !== 0 ? 2 : 0);
  return n.toLocaleString('zh-CN', { minimumFractionDigits: 0, maximumFractionDigits: digits });
}

function accountCreditText(credit?: CreditAccountRow | null, loading?: boolean): CreditView {
  if (!credit && loading) return { state: 'loading', label: '积分加载中', value: '—', detail: '正在查询官方积分' };
  if (!credit) return { state: 'unknown', label: '未查询', value: '—', detail: '积分尚未查询' };
  const kind = credit.kind === 'enterprise' ? '企业' : '个人';
  if (credit.ok === false) {
    return { state: 'error', label: '查询失败', value: '—', detail: kind + ' · ' + (credit.message || '官方积分查询失败') };
  }
  if (credit.unlimited) {
    return { state: 'unlimited', label: '不限量', value: '不限量', detail: kind + ' · 官方不计入有限积分汇总' };
  }
  if (credit.usageLeft === null || credit.usageLeft === undefined || !Number.isFinite(Number(credit.usageLeft))) {
    return { state: 'unknown', label: '未知', value: '—', detail: kind + ' · 没有可量化的官方余额' };
  }
  return {
    state: 'ok',
    label: '官方可用积分',
    value: exactCredits(credit.usageLeft),
    detail: kind + ' · 最近用量 ' + exactCredits(credit.usageUsed) + ' / ' + exactCredits(credit.usageTotal),
  };
}

/** 总积分 KPI 与单账号卡共用同一口径：只累加成功、有限且数值可信的余额。 */
function summaryView(credits?: CreditSnapshot | null, loading?: boolean): CreditView {
  if (!credits) {
    if (loading === false) {
      return { state: 'unknown', value: '—', label: '未查询', lines: ['尚未查询官方积分', '每 30 秒刷新一次'] };
    }
    return { state: 'loading', value: '—', label: '加载中', lines: ['官方积分查询中', '每 30 秒刷新一次'] };
  }
  if (credits.ok === false) {
    return {
      state: 'error', value: '—', label: '查询失败',
      lines: [h(String(credits.message || '官方积分查询失败').slice(0, 120)), '失败不会按 0 分计入'],
    };
  }
  const accounts = Array.isArray(credits.accounts) ? credits.accounts : [];
  const failed = Array.isArray(credits.failedAccounts) ? credits.failedAccounts : [];
  const failedRows = accounts.filter(function(a) { return a && a.ok === false; }).length;
  const failedCount = Math.max(failed.length, failedRows);
  const unlimited = accounts.filter(function(a) { return a && a.ok !== false && a.unlimited; }).length;
  const unknown = accounts.filter(function(a) {
    return !a || (a.ok !== false && !a.unlimited && (a.usageLeft === null || a.usageLeft === undefined || !Number.isFinite(Number(a.usageLeft))));
  }).length;
  const hasQuantifiable = accounts.some(function(a) {
    return a && a.ok !== false && !a.unlimited && a.usageLeft !== null && a.usageLeft !== undefined && Number.isFinite(Number(a.usageLeft));
  });
  const value = exactCredits(credits.total);
  const notes: string[] = [];
  if (!accounts.length) {
    return {
      state: 'unknown', value: '—', label: '无账号',
      lines: ['号池里还没有账号', '官方积分无可查询对象'],
      updatedAt: credits.updatedAt || null,
    };
  }
  if (failedCount === accounts.length) {
    return {
      state: 'error', value: '—', label: '全部失败',
      lines: [failedCount + ' 个账号均查询失败', '失败不会按 0 分计入'],
      updatedAt: credits.updatedAt || null,
    };
  }
  if (!hasQuantifiable && unlimited === accounts.length) {
    return {
      state: 'unlimited', value: '—', label: '全部不限量',
      lines: [unlimited + ' 个账号不限量，未计入有限积分', '有限总量仍显示为 —'],
      updatedAt: credits.updatedAt || null,
    };
  }
  if (failedCount) notes.push('失败 ' + failedCount + ' 个（' + failed.slice(0, 3).map(h).join('、') + (failed.length > 3 ? ' 等' : '') + '）');
  if (unlimited) notes.push('不限量 ' + unlimited + ' 个（未计入）');
  if (unknown) notes.push('未知 ' + unknown + ' 个（未计入）');
  const complete = credits.complete === true && failedCount === 0 && unknown === 0;
  const label = !hasQuantifiable ? '暂无可量化余额' : (complete ? '完整' : '部分汇总');
  if (!notes.length) notes.push(accounts.length + ' 个账号 · 每 30 秒刷新');
  return {
    state: hasQuantifiable ? (complete ? 'complete' : 'partial') : 'unknown',
    value: value, label: label, lines: notes,
    updatedAt: credits.updatedAt || null,
  };
}

function isoTimestamp(ts: unknown): string {
  if (ts === null || ts === undefined || !Number.isFinite(Number(ts))) return '';
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return '';
  const p = function(n: number) { return String(n).padStart(2, '0'); };
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function creditTimes(credit?: CreditAccountRow | null): { expire: string; refresh: string } {
  return {
    expire: isoTimestamp(credit && credit.expireAt) || '—',
    refresh: isoTimestamp(credit && credit.refreshAt) || '—',
  };
}

export { accountCreditText, summaryView, isoTimestamp, creditTimes, exactCredits };
