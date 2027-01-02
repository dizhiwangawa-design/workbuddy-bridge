/**
 * 管理页共享内核：注入的令牌、DOM 助手、状态、fetch 封装与提示。
 *
 * 视图切换/浮层关闭由这里统一提供；各视图模块只通过 hooks 回叫总渲染，
 * 避免脚本之间形成静态环。
 */
export const TOKEN: string = (window.__WB_ADMIN__ && window.__WB_ADMIN__.token) || '';

/* 首次引导可以带 ?token=，但它不该留在地址栏（历史、截图、反代日志都会记下来）。
   读进内存后立刻用 replaceState 抹掉；之后的请求一律走 x-wb-token 请求头。 */
const TOKEN_STORE_KEY = 'wb-admin-token';

(function(): void {
  try {
    const u = new URL(location.href);
    if (u.searchParams.has('token')) {
      u.searchParams.delete('token');
      history.replaceState(null, '', u.pathname + (u.searchParams.toString() ? '?' + u.searchParams : '') + u.hash);
    }
    // 首次凭 ?token= 进入后，在当前浏览器记住令牌（不种 Cookie、不写回地址栏），
    // 解决「F5 刷新或直接访问 /admin 变成裸请求被 401 拒绝」的问题。
    if (TOKEN) localStorage.setItem(TOKEN_STORE_KEY, TOKEN);
  } catch (_) {
    // 非标准 URL 或禁用本地存储时忽略即可，不影响当前页面
  }
})();

export type Dict = Record<string, any>;

export interface AdminState {
  view: string;
  range: string;
  metric: string;
  poolFilter: string;
  logProto: string;
  logStatus: string;
  logQuery: string;
  logPaused: boolean;
  pollOn: boolean;
  seriesVisible: Record<string, boolean>;
  pool: Dict | null;
  stats: Dict | null;
  api: Dict | null;
  credits: Dict | null;
  creditsLoading: boolean;
  checkins: Record<string, { checkedIn: boolean; streakDays?: number; at: number }>;
  logFrozen: Dict[] | null;
}

const $ = function(id: string): any { return document.getElementById(id); };
const state: AdminState = {
  view: 'overview', range: 'today', metric: 'tokens',
  poolFilter: 'all', logProto: 'all', logStatus: 'all', logQuery: '', logPaused: false,
  pollOn: true, seriesVisible: { cache: true, input: true, output: true },
  pool: null, stats: null, api: null, credits: null, creditsLoading: false,
  checkins: {},
  logFrozen: null,
};

export const hooks: {
  reload: (() => Promise<any>) | null;
  render: (() => void) | null;
  renderCredits: (() => void) | null;
  refreshCredits: (() => Promise<any>) | null;
} = { reload: null, render: null, renderCredits: null, refreshCredits: null };

export * from './format.ts';
import { h } from './format.ts';

export const VIEW_TITLES: Record<string, string> = {
  overview: '总览', pool: '账号池', gateway: 'API 网关', logs: '实时请求', heat: '活跃热力',
};

export const PROTO_META: Record<string, { label: string; name: string; color: string }> = {
  anthropic: { label: 'ANT', name: 'Anthropic Messages', color: 'var(--accent)' },
  chat: { label: 'CHT', name: 'OpenAI Chat', color: 'var(--ok)' },
  responses: { label: 'RSP', name: 'OpenAI Responses', color: 'var(--violet)' },
  mcp: { label: 'MCP', name: '其他 / MCP', color: 'var(--cyan)' },
};

/** 后端 stats 的 apiProtocol 枚举与视图筛选值对齐；unknown 归到「其他 / MCP」。 */
export function protoKey(value: unknown): string {
  const api = String(value || '').toLowerCase();
  if (api === 'anthropic') return 'anthropic';
  if (api === 'openai' || api === 'openai_chat' || api === 'openai-chat') return 'chat';
  if (api === 'responses' || api === 'openai_responses' || api === 'openai-responses') return 'responses';
  return 'mcp';
}

export function api(path: string, opts: Dict = {}): Promise<any> {
  opts.headers = Object.assign({ 'content-type': 'application/json' }, opts.headers || {});
  if (TOKEN) opts.headers['x-wb-token'] = TOKEN;
  return fetch(path, opts).then(function(r: any) {
    return r.json().then(function(j: Dict) {
      if (!r.ok || j.ok === false) throw new Error(j.error || ('HTTP ' + r.status));
      return j;
    }, function() {
      throw new Error('HTTP ' + r.status);
    });
  });
}

export function toast(msg: string, bad?: boolean): void {
  const stack = $('toasts');
  if (!stack) return;
  const el = document.createElement('div');
  el.className = 'toast' + (bad ? ' err' : '');
  el.innerHTML = '<i></i><span>' + h(msg) + '</span>';
  stack.appendChild(el);
  setTimeout(function() {
    el.style.transition = 'opacity 220ms ease, transform 220ms ease';
    el.style.opacity = '0';
    el.style.transform = 'translateY(8px)';
    setTimeout(function() { el.remove(); }, 240);
  }, 2600);
}

function fallbackCopy(text: string, label: string): void {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); toast(label); }
  catch (_) { toast('复制失败，请手动复制', true); }
  ta.remove();
}

export function copyText(text: string, label?: string): void {
  const tip = label || '已复制到剪贴板';
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(function() { toast(tip); }, function() { fallbackCopy(text, tip); });
  } else fallbackCopy(text, tip);
}

export function closeOverlays(): void {
  ['backdrop', 'drawer', 'modal', 'cmd-modal'].forEach(function(id: string) {
    const el = $(id);
    if (el) el.classList.remove('open');
  });
  // 离开弹窗时通知登录模块停止轮询，避免后台继续打 /api/status。
  if (typeof window !== 'undefined' && typeof window.__wbStopLoginPoll === 'function') {
    window.__wbStopLoginPoll();
  }
}

export function switchView(view: string): void {
  if (!VIEW_TITLES[view]) return;
  state.view = view;
  document.querySelectorAll('.nav-item').forEach(function(b: any) {
    b.classList.toggle('active', b.getAttribute('data-view') === view);
  });
  document.querySelectorAll('.view').forEach(function(v: any) {
    v.classList.toggle('active', v.id === 'view-' + view);
  });
  const sb = $('sidebar');
  if (sb) sb.classList.remove('mobile-open');
  if (hooks.render) hooks.render();
}

export function toggleTheme(): void {
  const html = document.documentElement;
  const next = html.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  html.setAttribute('data-theme', next);
  try { localStorage.setItem('wb-admin-theme', next); } catch (_) { /* 存储不可用时只保留内存态 */ }
  const label = $('theme-label');
  if (label) label.textContent = next === 'dark' ? '浅色' : '深色';
  toast(next === 'dark' ? '已切换至深色主题' : '已切换至浅色主题');
  if (hooks.render) hooks.render();
}

/** 执行一次动作后统一刷新；reload 由控制器在启动时注入，避免模块环。 */
export function act(fn: () => Promise<any>): Promise<any> {
  return fn().then(function() { return hooks.reload && hooks.reload(); }).catch(function(e: Error) { toast(e.message, true); });
}

export { $, state };
