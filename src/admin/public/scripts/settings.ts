/**
 * API 网关视图：拓扑状态、协议开关、连接配置、客户端密钥与探测结果。
 * 只读 state.api / state.stats，所有变更由控制器事件委派提交到后端。
 *
 * 关键口径：协议卡片上的「生效开关」（ant-switch / oai-switch）表示 master && proto，
 * 而配置表单里的 [data-api-config] 滑块代表「配置里该开关本身的布尔值」，
 * 必须与总开关解耦——否则关掉总开关会把 anthropic/openai 误读成 false。
 * 滑块统一用 <button role="switch" aria-checked> 渲染，无 checkbox 勾选态。
 */
import { $, state, h, int, num } from './core.ts';
import type { Dict } from './core.ts';
import { defaultKeyName, usageLine } from './endpoints.ts';

function setSwitch(id: string, on: boolean, disabled?: boolean): void {
  const el = $(id);
  if (!el) return;
  el.setAttribute('aria-checked', on ? 'true' : 'false');
  if (disabled !== undefined) el.disabled = !!disabled;
}
function setPill(id: string, on: boolean, onText: string, offText: string): void {
  const el = $(id);
  if (!el) return;
  el.className = 'pill ' + (on ? 'ready' : 'disabled');
  el.innerHTML = '<i></i>' + (on ? onText : offText);
}

function protocolTagBadges(apis: Dict): string {
  const defs = [
    { key: 'anthropic', label: 'Anthropic', cls: 'anthropic' },
    { key: 'openai_chat', label: 'Chat', cls: 'chat' },
    { key: 'openai_responses', label: 'Responses', cls: 'responses' },
  ];
  const active = defs.filter(function(d) { return apis[d.key] && apis[d.key].req > 0; });
  if (!active.length) return '<span class="key-badge muted">暂无调用</span>';
  return active.map(function(d) {
    return '<span class="key-badge ' + d.cls + '">' + d.label + ' <b>' + int(apis[d.key].req) + '</b></span>';
  }).join('');
}

function renderKeys(s: Dict): void {
  const keys: Dict[] = Array.isArray(s.keys) ? s.keys : [];
  const list = $('key-list');
  if (!list) return;
  if (!keys.length) {
    list.innerHTML = '<div class="key-empty">' +
      '<div class="key-empty-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="7.5" cy="15.5" r="4.5"/><path d="m10.5 12.5 9-9"/><path d="m15 7 3 3"/><path d="m18 4 2 2"/></svg></div>' +
      '<b>还没有客户端密钥</b>' +
      '<p>本机回环访问可免 Key 调试；开放远程访问前建议生成 Key 并开启鉴权。</p>' +
    '</div>';
    return;
  }
  list.innerHTML = keys.map(function(k: Dict) {
    const usage: Dict = (state.stats && state.stats.byKey && state.stats.byKey[k.id]) || {};
    const created = k.createdAt ? new Date(k.createdAt).toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' }) : '';
    const totalReq = Number(usage.req || 0);
    return '<div class="key-card">' +
      '<div class="key-card-main">' +
        '<span class="key-glyph"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="7.5" cy="15.5" r="4.5"/><path d="m10.5 12.5 9-9"/><path d="m15 7 3 3"/></svg></span>' +
        '<div class="key-card-id">' +
          '<div class="key-name">' + h(k.name || 'default') + '</div>' +
          '<div class="key-mask">sk-wb_••••••••</div>' +
        '</div>' +
      '</div>' +
      '<div class="key-card-usage">' +
        '<div class="key-badges">' + protocolTagBadges(usage.apis || {}) + '</div>' +
        '<div class="key-meta-line">' +
          '<span>' + (created ? h(created) + ' 创建' : '客户端密钥') + '</span>' +
          '<span>区间 ' + int(totalReq) + ' 次 · ' + num(usage.tokens || 0) + ' tok</span>' +
        '</div>' +
      '</div>' +
      '<button class="btn btn-ghost btn-sm key-del-btn" data-act="api-key-delete" data-id="' + h(k.id) + '" title="删除此客户端密钥">删除</button>' +
    '</div>';
  }).join('');
}

function renderApi(): void {
  const s = state.api;
  if (!s) return;
  const byApi: Dict = (state.stats && state.stats.byApi) || {};
  const accounts: Dict[] = (state.pool && state.pool.accounts) || [];
  const ready = accounts.filter(function(a: Dict) { return a.enabled && a.status === 'ready'; }).length;
  const master = !!s.enabled;
  const antConfig = !!(s.anthropic !== false && s.anthropicEnabled !== false);
  const oaiConfig = !!s.openai;
  const antOn = master && antConfig;
  const oaiOn = master && oaiConfig;
  const persistOn = oaiOn && !!s.responsesPersistence;
  const nudgeOn = persistOn && !!s.responsesNudge;
  const contNudgeOn = master && !!s.continuationNudge;
  const contRetryOn = master && s.continuationRetry !== false;

  const topo = $('topo-pool-count'); if (topo) topo.textContent = ready + '/' + accounts.length + ' 可用';
  setPill('gw-master-pill', master, '总开关已启用', '总开关已关闭');
  setSwitch('gw-master-switch', master);
  setPill('ant-pill', antOn, antConfig ? '已启用' : '已关闭', master ? '已关闭' : '随总开关停用');
  setSwitch('ant-switch', antOn);
  setPill('oai-pill', oaiOn, oaiConfig ? '已启用' : '已关闭', master ? '已关闭' : '随总开关停用');
  setSwitch('oai-switch', oaiOn);
  setSwitch('api-responses-persistence-switch', persistOn, !oaiOn);
  setSwitch('api-responses-nudge-switch', nudgeOn, !persistOn);
  setSwitch('api-continuation-nudge-switch', contNudgeOn, !master);
  setSwitch('api-continuation-retry-switch', contRetryOn, !master);

  document.querySelectorAll('[data-endpoint-path]').forEach(function(el: any) {
    el.textContent = location.origin + el.getAttribute('data-endpoint-path');
  });
  const antUsage = $('ant-usage'); if (antUsage) antUsage.textContent = '当前区间 · ' + usageLine(byApi.anthropic);
  const chatUsage = $('chat-usage'); if (chatUsage) chatUsage.textContent = '当前区间 · ' + usageLine(byApi.openai_chat);
  const rspUsage = $('rsp-usage'); if (rspUsage) rspUsage.textContent = '当前区间 · ' + usageLine(byApi.openai_responses);
  const antMeta = $('api-meta');
  if (antMeta) antMeta.innerHTML =
    '<span class="tag">鉴权：' + (s.requireApiKey ? '强制 Key' : s.remoteRequireKey ? '回环免 Key · 远程需 Key' : '免 Key') + '</span>' +
    '<span class="tag">空闲超时 ' + Math.round((s.idleTimeoutMs || 120000) / 1000) + 's</span>' +
    '<span class="tag">Tools ' + (s.tools ? '开放' : '关闭') + '</span>';
  const oaiMeta = $('api-openai-meta');
  if (oaiMeta) oaiMeta.innerHTML =
    '<span class="tag">Chat SSE / JSON</span>' +
    '<span class="tag">Responses HTTP / WS</span>' +
    '<span class="tag">Tools ' + (s.tools ? '已开放' : '已关闭') + '</span>';

  // [data-api-config] 统一是 button[role="switch"] 滑块：用 aria-checked 表达，不碰 checkbox 的 checked。
  document.querySelectorAll('[data-api-config]').forEach(function(el: any) {
    const field = el.getAttribute('data-api-config');
    let on: boolean;
    if (field === 'enabled') on = master;
    else if (field === 'anthropic') on = antConfig;
    else if (field === 'openai') on = oaiConfig;
    else on = !!s[field];
    el.setAttribute('aria-checked', on ? 'true' : 'false');
    if (el.classList) el.classList.toggle('on', on);
    const card = el.closest ? el.closest('.cfg-switch-item') : null;
    if (card && card.classList) card.classList.toggle('is-on', on);
  });
  document.querySelectorAll('[data-api-field]').forEach(function(el: any) {
    const field = el.getAttribute('data-api-field');
    const dirty = el.dataset ? el.dataset.dirty === '1' : false;
    // 未保存的分类器输入不被 5 秒后台轮询冲掉；非聚焦的未改字段正常同步最新服务端值。
    if (document.activeElement !== el && !dirty) {
      el.value = s[field] === undefined || s[field] === null ? '' : s[field];
    }
  });

  renderClassifierPolicy(s);
  renderKeys(s);
}

/** 渲染「安全审核」面板的策略徽标、未保存提示与右侧生效链路预览（纯读 DOM 值 + state.api）。 */
function renderClassifierPolicy(s: Dict): void {
  const cmEl = document.querySelector('[data-api-field="classifierModel"]');
  const fbEl = document.querySelector('[data-api-field="classifierFallbackModel"]');
  const cmDirty = !!(cmEl && cmEl.dataset && cmEl.dataset.dirty === '1');
  const fbDirty = !!(fbEl && fbEl.dataset && fbEl.dataset.dirty === '1');
  const cm = cmEl ? String(cmEl.value || '').trim() : String(s.classifierModel || '');
  const fb = fbEl ? String(fbEl.value || '').trim() : String(s.classifierFallbackModel || '');
  const savedCm = String(s.classifierModel || '');
  const savedFb = String(s.classifierFallbackModel || '');
  const isDirty = cmDirty || fbDirty || cm !== savedCm || fb !== savedFb;

  const pillEl = $('clf-status-pill');
  if (pillEl) {
    let cls = 'ready', text = '跟随请求模型';
    if (cm && fb) { cls = 'ready'; text = '指定模型 + 触限兜底已启用'; }
    else if (cm) { cls = 'ready'; text = '审核专用模型已指定'; }
    else if (fb) { cls = 'cooling'; text = '兜底已配 · 跟随主模型'; }
    pillEl.className = 'pill ' + cls;
    pillEl.innerHTML = '<i></i>' + text;
  }

  const dirtyHint = $('clf-dirty-hint');
  if (dirtyHint) dirtyHint.style.display = isDirty ? '' : 'none';

  document.querySelectorAll('.clf-badge').forEach(function(b: any) {
    if (!b.closest || !b.closest('.clf-field-card')) return;
    const input = b.closest('.clf-field-card').querySelector('[data-api-field]');
    const hasVal = !!(input && String(input.value || '').trim());
    if (b.classList) b.classList.toggle('active', hasVal);
  });

  const flowEl = $('clf-flow');
  if (flowEl) {
    const mainText = cm ? h(cm) : '跟随客户端请求模型';
    const mainCls = cm ? 'accent' : 'muted';
    let flowHtml =
      '<div class="clf-node"><span>审核请求模型</span><b class="' + mainCls + '">' + mainText + '</b></div>' +
      '<div class="clf-edge">推理思考关闭 · effort = none</div>' +
      '<div class="clf-node"><span>直接产出审核结论</span><b>&lt;block&gt; / &lt;severity&gt;</b></div>';
    if (fb) {
      flowHtml +=
        '<div class="clf-edge warn-edge">若 429 限流或主模型冷却</div>' +
        '<div class="clf-node fb"><span>自动切换兜底模型</span><b>' + h(fb) + '</b></div>';
    } else {
      flowHtml +=
        '<div class="clf-edge">若 429 限流</div>' +
        '<div class="clf-node"><span>兜底策略</span><b class="muted">不切换模型 · 常规换号重试</b></div>';
    }
    flowEl.innerHTML = flowHtml;
  }
}

export { renderClassifierPolicy };

export { renderApi, defaultKeyName };
