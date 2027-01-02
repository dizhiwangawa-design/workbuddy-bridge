/**
 * 管理页控制器：数据加载、总渲染与事件委派。
 *
 * 保持单一 load() 刷新入口与统一的 observe 顺序：所有动作先提交真实管理 API，
 * 再由 hooks.reload 拉回号池/统计/配置快照，不在事件分支里手写第二套状态更新。
 * 并发区间切换通过 statsSeq 单调序列号防止迟到的旧响应覆盖新区间。
 */
import { $, state, api, TOKEN, toast, act, hooks, closeOverlays, copyText, switchView, toggleTheme, h, num } from './core.ts';
import type { Dict } from './core.ts';
import { renderHead, renderKpis, markPainted } from './statistics.ts';
import { renderMainChart } from './charts.ts';
import { renderOverviewFeed, renderLogs, openTrace } from './logs.ts';
import { renderOverviewBottom, renderHeatmap } from './heat.ts';
import { renderPool, doCheckin } from './accounts.ts';
import { renderApi, renderClassifierPolicy } from './settings.ts';
import { openAdd, openLogin, openBudget, openConcurrency, openCreateApiKey, openApiKey,
  openCmd, renderCmdList, runSelectedCommand } from './dialogs.ts';
import { createCreditsLoader } from './credits-loader.ts';

function render(): void {
  if (!state.stats || !state.pool || !state.api) return;
  renderHead();
  renderKpis();
  renderMainChart();
  renderOverviewFeed();
  renderOverviewBottom();
  renderPool();
  renderApi();
  // 未暂停时刷新冻结源为最新 events；暂停时保持暂停瞬间的快照不动。
  if (!state.logPaused) state.logFrozen = (state.stats && state.stats.events) || [];
  renderLogs();
  renderHeatmap();
  markPainted();
}

function renderCredits(): void {
  if (!state.stats || !state.pool) return;
  renderKpis();
  renderMainChart();
  renderPool();
}

let statsSeq = 0;
let committedStatsRange: string | null = null;

function requestStats(range: string): Promise<Dict> {
  const seq = ++statsSeq;
  return api('/api/stats?range=' + encodeURIComponent(range)).then(function(value: Dict) {
    return { range: range, seq: seq, value: value };
  });
}

function commitStats(result: Dict | null | undefined): boolean {
  if (!result || result.seq !== statsSeq || result.range !== state.range) return false;
  state.stats = result.value;
  committedStatsRange = result.range;
  return true;
}

/**
 * 积分刷新写历史是在 /api/credits 内完成的；紧随其后的 stats 请求必须带同一
 * 区间重新读，否则旧响应会让积分趋势与分账号统计停在上一轮。
 */
function refreshStatsAfterCredits(): Promise<any> {
  return requestStats(state.range).then(function(result) {
    if (!commitStats(result)) return;
    if (state.pool && state.api) render();
    else renderCredits();
  }).catch(function() { /* 后台补读失败交给下一轮轮询 */ });
}

const creditsLoader = createCreditsLoader({
  request: function(path: string) { return api(path); },
  isPaused: function() {
    const backdrop = $('backdrop');
    return document.hidden || !!(backdrop && backdrop.classList.contains('open'));
  },
  onUpdate: function(credit: Dict, meta: Dict) {
    state.credits = credit;
    state.creditsLoading = !!(meta && meta.loading);
    renderCredits();
    if (meta && meta.started && !meta.loading) void refreshStatsAfterCredits();
  },
});

hooks.refreshCredits = function() { return creditsLoader.refresh(); };

function load(forceCredits?: boolean): Promise<any> {
  const btn = $('btn-refresh');
  if (btn) btn.classList.add('spinning');
  const range = state.range;
  const core = Promise.all([
    api('/api/pool'),
    requestStats(range),
    api('/api/api-compat'),
  ]).then(function(res: any[]) {
    state.pool = res[0];
    state.api = res[2];
    commitStats(res[1]);
    if (range === state.range && committedStatsRange === range && state.stats) render();
  }).catch(function(e: Error) {
    toast('加载失败：' + e.message, true);
  });
  // 只有手动刷新按钮显式强制积分刷新；5 秒轮询复用 load()，
  // 若在这里无条件 refresh 会把 30 秒积分周期变成 5 秒。
  const credits = forceCredits === true ? creditsLoader.refresh() : Promise.resolve();
  return Promise.all([core, credits]).then(function(result: any[]) {
    if (btn) btn.classList.remove('spinning');
    return result;
  });
}

export function startCredits(): void {
  creditsLoader.start();
}

function patchApi(patch: Dict, message?: string): Promise<any> {
  return act(function() {
    return api('/api/api-compat', { method: 'PATCH', body: JSON.stringify(patch) })
      .then(function() { if (message) toast(message); });
  });
}

/** 滑块拨动：立即提交单项布尔配置；乐观更新本地 aria-checked，失败由 reload 恢复真实值。 */
function toggleConfigSwitch(field: string, btn: any): Promise<any> {
  const nextOn = btn.getAttribute('aria-checked') !== 'true';
  btn.setAttribute('aria-checked', nextOn ? 'true' : 'false');
  if (btn.classList) btn.classList.toggle('on', nextOn);
  btn.disabled = true;
  return patchApi({ [field]: nextOn }, labelOfConfigSwitch(field) + (nextOn ? '已开启' : '已关闭'))
    .then(function() { btn.disabled = false; }, function() { btn.disabled = false; });
}

let classifierModelsLoaded = false;

/** 独立保存安全审核两个输入：只提交 classifierModel 与 classifierFallbackModel 两个字段（留空合法）。 */
function saveClassifierSettings(el: any): Promise<any> {
  const cm = document.querySelector('[data-api-field="classifierModel"]');
  const fb = document.querySelector('[data-api-field="classifierFallbackModel"]');
  const patch = {
    classifierModel: cm ? String(cm.value || '').trim() : '',
    classifierFallbackModel: fb ? String(fb.value || '').trim() : '',
  };
  el.disabled = true;
  return patchApi(patch, '安全审核配置已保存')
    .then(function() {
      [cm, fb].forEach(function(input: any) {
        if (input && input.dataset) delete input.dataset.dirty;
      });
      if (state.api) renderClassifierPolicy(state.api);
    })
    .then(function() { el.disabled = false; }, function() { el.disabled = false; });
}

/** 候选模型列表只用于输入联想（datalist），失败静默使用默认候选，不阻塞保存或弹错误。 */
function ensureClassifierModelOptions(): void {
  if (classifierModelsLoaded) return;
  classifierModelsLoaded = true;
  api('/v1/models').then(function(j: Dict) {
    const dl = $('clf-model-suggestions');
    if (!dl) return;
    const names: string[] = [];
    (j && j.data || []).forEach(function(m: Dict) {
      if (m && typeof m.id === 'string' && m.id && !names.includes(m.id)) names.push(m.id);
    });
    if (state.api && state.api.defaultModel && !names.includes(state.api.defaultModel)) names.unshift(state.api.defaultModel);
    ['deepseek-v4.1-flash', 'hy4.1-flash', 'hy4.1-flash-paid', 'glm-5.3-flash'].forEach(function(id) {
      if (!names.includes(id)) names.push(id);
    });
    dl.innerHTML = names.map(function(n) { return '<option value="' + h(n) + '"></option>'; }).join('');
  }).catch(function() { classifierModelsLoaded = false; });
}

function labelOfConfigSwitch(field: string): string {
  const map: Record<string, string> = {
    enabled: 'API 总开关', anthropic: 'Anthropic 协议', openai: 'OpenAI 协议',
    streaming: '流式响应', tools: '工具调用', channelSanitize: '通道兼容清洗',
    requireApiKey: '所有连接要求 API Key', remoteRequireKey: '远程连接要求 API Key', trustProxy: '信任反向代理',
  };
  return map[field] || field;
}

interface ProbeCardInput {
  protocol: 'openai' | 'anthropic';
  result: Dict | null;
  error?: string | null;
  startedAt: number;
}

const PROBE_HINTS: Record<string, string> = {
  tools_disabled: '工具调用开关未开启。请在下方「兼容策略」中打开「工具调用」滑块（工具探针需要声明并调用工具）。',
  api_disabled: 'API 总开关处于关闭状态。请先打开页面顶部的「API 总开关」。',
  protocol_disabled: '对应协议子开关未启用。可在协议卡片右上角或下方兼容策略中打开。',
  AUTH_REQUIRED: '号池内账号凭证失效或未登录。请到「账号池」对失效账号重新扫码登录。',
  RATE_LIMITED: '上游触发限流或账号正在冷却。可在账号池查看冷却剩余时间或稍后重试。',
  POOL_EMPTY: '号池当前没有可派发的就绪账号（可能全部冷却、停用或未登录）。',
  TIMEOUT: '上游响应超时。请检查下方上游地址是否可达、首字节超时是否过短。',
  UPSTREAM_TIMEOUT: '上游响应超时。请检查网络连通性与超时参数。',
};

function probeErrorHint(code: string, message?: string | null): string {
  const upper = String(code || '').toUpperCase();
  for (const key of Object.keys(PROBE_HINTS)) {
    const uk = key.toUpperCase();
    if (upper === uk || upper.indexOf(uk) >= 0) return PROBE_HINTS[key];
  }
  if (/TIMEOUT|ETIMEDOUT|ABORT/i.test(upper)) return PROBE_HINTS.TIMEOUT;
  return message || '上游未返回成功结果；可结合右侧错误码与「实时请求」日志排查。';
}

function renderProbeCard(targetId: string, stateName: 'testing' | 'done', data: ProbeCardInput): void {
  const el = $(targetId);
  if (!el) return;
  const isAnt = data.protocol === 'anthropic';
  const protoLabel = isAnt ? 'Anthropic Messages' : 'OpenAI Chat';
  const endpoint = isAnt ? '/v1/messages' : '/v1/chat/completions';

  if (stateName === 'testing') {
    el.innerHTML =
      '<div class="probe-card testing">' +
        '<div class="probe-card-top">' +
          '<span class="probe-status testing"><i class="probe-spinner"></i>探测中</span>' +
          '<span class="probe-endpoint">' + endpoint + '</span>' +
        '</div>' +
        '<div class="probe-card-sub">正在通过号池租约直连上游' + (isAnt ? '，执行「工具声明 → tool_use → 结果回填」链路…' : '，请求一次最小文本补全…') + '</div>' +
      '</div>';
    return;
  }

  const r = data.result || {};
  const ok = !data.error && r.ok === true;
  const code = String(data.error ? 'REQUEST_FAILED' : (r.code || (ok ? 'OK' : 'ERROR')));
  const account = r.account || (data.error ? '—' : '—');
  const durMs = Number(r.durationMs || 0);
  const durText = durMs >= 1000 ? (durMs / 1000).toFixed(2) + ' s' : Math.round(durMs) + ' ms';
  const durLevel = durMs <= 0 ? '—' : durMs < 800 ? '极快' : durMs < 2500 ? '正常' : durMs < 6000 ? '偏慢' : '缓慢';
  const finishedClock = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const apiCfg = state.api || {};
  const protoOpen = data.protocol === 'anthropic'
    ? !!(apiCfg.anthropic !== false && apiCfg.anthropicEnabled !== false)
    : !!apiCfg.openai;

  const metricsHtml = ok
    ? '<div class="probe-metrics">' +
        '<div class="probe-metric"><span>往返耗时</span><b>' + h(durText) + '</b><small>' + durLevel + '</small></div>' +
        '<div class="probe-metric"><span>命中账号</span><b class="acc" title="' + h(account) + '">' + h(account) + '</b><small>号池租约派发</small></div>' +
        '<div class="probe-metric"><span>返回码</span><b class="ok">OK</b><small>' + (isAnt ? '2 轮工具往返' : '非流式直连') + '</small></div>' +
      '</div>'
    : '<div class="probe-fail-box">' +
        '<div class="probe-fail-line"><span class="probe-code-pill">' + h(code) + '</span><b>' + (account !== '—' ? '最后命中：' + h(account) : '未分配可用账号') + '</b></div>' +
        '<p class="probe-fail-reason">' + h(probeErrorHint(code, data.error)) + '</p>' +
      '</div>';

  el.innerHTML =
    '<div class="probe-card ' + (ok ? 'ok' : 'fail') + '">' +
      '<div class="probe-card-top">' +
        '<span class="probe-status ' + (ok ? 'ok' : 'fail') + '"><i></i>' + (ok ? protoLabel + ' · 连接正常' : protoLabel + ' · 探测未通过') + '</span>' +
        '<span class="probe-time mono">' + h(finishedClock) + '</span>' +
      '</div>' +
      metricsHtml +
      '<div class="probe-card-foot">' +
        '<span>范围：<code>' + endpoint + '</code>' + (isAnt ? ' · 工具调用与回填' : ' · 文本补全') + '</span>' +
        (apiCfg.enabled === false ? '<span class="warn">网关总开关已关（内部探测仍可测上游）</span>' : (!protoOpen ? '<span class="warn">对应协议外部访问未开放</span>' : '')) +
      '</div>' +
    '</div>';
}

function runApiTest(protocol: 'openai' | 'anthropic', el: any): Promise<any> {
  const targetId = protocol === 'anthropic' ? 'smoke-ant-res' : 'smoke-oai-res';
  const startedAt = Date.now();
  el.disabled = true;
  el.classList.add('is-loading');
  renderProbeCard(targetId, 'testing', { protocol, result: null, startedAt });
  // 注意不能走通用 api()：它会把 { ok:false, code:'tools_disabled', ... } 当成接口异常 throw 掉，
  // 丢掉 code / account / durationMs。探测端点 HTTP 200 的 ok:false 是正常业务结果，必须原样交给探测卡。
  const headers: Dict = { 'content-type': 'application/json' };
  if (TOKEN) headers['x-wb-token'] = TOKEN;
  return fetch('/api/api-compat/test', { method: 'POST', headers, body: JSON.stringify({ protocol: protocol }) })
    .then(function(resp: any) {
      return resp.json().then(function(j: Dict) {
        if (!resp.ok) throw new Error((j && j.error) || ('HTTP ' + resp.status));
        return j || {};
      });
    })
    .then(function(result: Dict) {
      renderProbeCard(targetId, 'done', { protocol, result, startedAt });
      toast((protocol === 'anthropic' ? 'Anthropic 工具链路' : 'OpenAI 文本链路') + (result.ok ? ' 连接测试通过' : ' 连接测试失败：' + (result.code || 'ERROR')), !result.ok);
    })
    .catch(function(e: Error) {
      renderProbeCard(targetId, 'done', { protocol, result: null, error: e.message, startedAt });
      toast(protocol + ' 探测失败：' + e.message, true);
    })
    .then(function() { el.disabled = false; el.classList.remove('is-loading'); });
}

function handleAct(el: any): any {
  const a = el.getAttribute('data-act');
  const name = el.getAttribute('data-name');
  if (a === 'add') return openAdd();
  if (a === 'checkin-all' || a === 'checkin') {
    const targets = a === 'checkin' && name ? [name] : undefined;
    el.disabled = true;
    return act(function() { return doCheckin(targets); })
      .then(function() { el.disabled = false; }, function() { el.disabled = false; });
  }
  if (a === 'api-master-toggle') {
    const on = el.getAttribute('aria-checked') === 'true';
    return patchApi({ enabled: !on }, !on ? 'API 总开关已启用' : 'API 总开关已关闭');
  }
  if (a === 'api-toggle') {
    const on = el.getAttribute('aria-checked') === 'true';
    return patchApi({ anthropic: !on }, !on ? 'Anthropic API 已启用' : 'Anthropic API 已关闭');
  }
  if (a === 'api-openai-toggle') {
    const on = el.getAttribute('aria-checked') === 'true';
    return patchApi({ openai: !on }, !on ? 'OpenAI API 已启用' : 'OpenAI API 已关闭');
  }
  if (a === 'api-responses-persistence-toggle') {
    const on = el.getAttribute('aria-checked') === 'true';
    return patchApi({ responsesPersistence: !on }, !on ? 'Responses 持久化已启用' : 'Responses 持久化已关闭');
  }
  if (a === 'api-responses-nudge-toggle') {
    const on = el.getAttribute('aria-checked') === 'true';
    return patchApi({ responsesNudge: !on }, !on ? 'Responses 续跑提示已启用' : 'Responses 续跑提示已关闭');
  }
  if (a === 'api-continuation-nudge-toggle') {
    const on = el.getAttribute('aria-checked') === 'true';
    return patchApi({ continuationNudge: !on }, !on ? '回合续跑约束已启用' : '回合续跑约束已关闭');
  }
  if (a === 'api-continuation-retry-toggle') {
    const on = el.getAttribute('aria-checked') === 'true';
    return patchApi({ continuationRetry: !on }, !on ? '截停续跑已启用' : '截停续跑已关闭');
  }
  if (a === 'classifier-save') return saveClassifierSettings(el);
  if (a === 'cfg-switch-toggle') {
    const field = el.getAttribute('data-cfg-field') || el.getAttribute('data-api-config');
    return toggleConfigSwitch(field, el);
  }
  if (a === 'api-save-settings') {
    const patch: Dict = {};
    document.querySelectorAll('[data-api-config]').forEach(function(input: any) {
      // 真实页面是 <button role="switch" aria-checked>，测试桩或旧表单可能是 <input type="checkbox">：两者都认。
      patch[input.getAttribute('data-api-config')] = typeof input.checked === 'boolean'
        ? input.checked
        : input.getAttribute('aria-checked') === 'true';
    });
    document.querySelectorAll('[data-api-field]').forEach(function(input: any) {
      const field = input.getAttribute('data-api-field');
      let value: any = input.value.trim();
      if (/Ms$/.test(field)) value = Number(value);
      patch[field] = value;
    });
    el.disabled = true;
    return patchApi(patch, 'API 配置已保存')
      .then(function() {
        document.querySelectorAll('[data-api-field]').forEach(function(input: any) {
          if (input.dataset) delete input.dataset.dirty;
        });
        if (state.api) renderClassifierPolicy(state.api);
        el.disabled = false;
      }, function() { el.disabled = false; });
  }
  if (a === 'api-test-openai') return runApiTest('openai', el);
  if (a === 'api-test-anthropic') return runApiTest('anthropic', el);
  if (a === 'api-key-create') return openCreateApiKey();
  if (a === 'api-key-reset') {
    if (!confirm('重置全部客户端 Key？现有客户端会立即无法访问 API。')) return;
    el.disabled = true;
    return api('/api/api-compat/keys/reset', { method: 'POST', body: JSON.stringify({ name: 'dashboard-reset' }) })
      .then(function(j: Dict) { return load().then(function() { openApiKey(j.key, (j.record && j.record.name) || 'dashboard-reset'); }); })
      .catch(function(e: Error) { toast(e.message, true); })
      .then(function() { el.disabled = false; });
  }
  if (a === 'api-key-delete') {
    const keyId = el.getAttribute('data-id');
    if (!confirm('删除这个客户端 Key？使用它的客户端会立即无法访问 API。')) return;
    return act(function() {
      return api('/api/api-compat/keys/' + encodeURIComponent(keyId), { method: 'DELETE' })
        .then(function() { toast('客户端 Key 已删除'); });
    });
  }
  if (a === 'api-copy-endpoint' || a === 'api-copy-openai-endpoint') {
    return copyText(location.origin + (el.getAttribute('data-url') || '/v1/chat/completions'), '接口地址已复制');
  }
  if (a === 'toggle') {
    const cur = el.getAttribute('aria-checked') === 'true';
    return act(function() { return api('/api/pool/' + encodeURIComponent(name), { method: 'PATCH', body: JSON.stringify({ enabled: !cur }) }); });
  }
  if (a === 'w+' || a === 'w-') {
    const acc = ((state.pool && state.pool.accounts) || []).filter(function(x: Dict) { return x.name === name; })[0];
    const delta = a === 'w+' ? 1 : -1;
    const w = Math.max(1, Math.min(20, (acc ? Number(acc.weight) : 1) + delta));
    return act(function() { return api('/api/pool/' + encodeURIComponent(name), { method: 'PATCH', body: JSON.stringify({ weight: w }) }); });
  }
  if (a === 'reset') {
    return act(function() {
      return api('/api/pool/' + encodeURIComponent(name) + '/action', { method: 'POST', body: JSON.stringify({ action: 'reset' }) })
        .then(function() { toast('已重置 ' + name); });
    });
  }
  if (a === 'test') {
    el.disabled = true;
    return act(function() {
      return api('/api/pool/' + encodeURIComponent(name) + '/action', { method: 'POST', body: JSON.stringify({ action: 'test' }) })
        .then(function(j: Dict) { toast(j.message || ((j.result && j.result.ok) ? '可用' : '失败'), !(j.result && j.result.ok)); });
    }).then(function() { el.disabled = false; });
  }
  if (a === 'login') return openLogin(name);
  if (a === 'budget') return openBudget(name);
  if (a === 'concurrency') return openConcurrency(name);
  if (a === 'remove') {
    if (!confirm('删除账号「' + name + '」？其本地凭证目录也会一并删除，需要重新登录。')) return;
    return act(function() { return api('/api/pool/' + encodeURIComponent(name), { method: 'DELETE' }).then(function() { toast('已删除 ' + name); }); });
  }
  return undefined;
}

export function registerEvents(): void {
  const backdrop = $('backdrop'), drClose = $('dr-close');
  if (backdrop) backdrop.onclick = closeOverlays;
  if (drClose) drClose.onclick = closeOverlays;
  const themeBtn = $('theme-toggle');
  if (themeBtn) themeBtn.onclick = toggleTheme;
  const cmdBtn = $('btn-cmd'), cmdRail = $('btn-cmd-rail');
  if (cmdBtn) cmdBtn.onclick = openCmd;
  if (cmdRail) cmdRail.onclick = openCmd;
  const menuToggle = $('menu-toggle');
  if (menuToggle) menuToggle.onclick = function() { $('sidebar').classList.toggle('mobile-open'); };
  const pollSwitch = $('poll-switch');
  if (pollSwitch) pollSwitch.onclick = function() {
    state.pollOn = !state.pollOn;
    pollSwitch.setAttribute('aria-checked', state.pollOn ? 'true' : 'false');
    const dot = $('poll-dot'); if (dot) dot.classList.toggle('pulse', state.pollOn);
    toast(state.pollOn ? '已开启 5 秒自动刷新' : '已暂停自动刷新');
  };
  const logSearch = $('log-search');
  if (logSearch) logSearch.oninput = function(e: any) { state.logQuery = e.target.value; renderLogs(true); };
  const cmInput = document.querySelector('[data-api-field="classifierModel"]');
  const fbInput = document.querySelector('[data-api-field="classifierFallbackModel"]');
  [cmInput, fbInput].forEach(function(input: any) {
    if (!input) return;
    input.addEventListener('input', function() {
      if (input.dataset) input.dataset.dirty = '1';
      if (state.api) renderClassifierPolicy(state.api);
    });
  });
  const logPause = $('btn-log-pause');
  if (logPause) logPause.onclick = function(e: any) {
    state.logPaused = !state.logPaused;
    const label = (e && e.currentTarget) || logPause;
    label.textContent = state.logPaused ? '恢复实时' : '暂停实时';
    if (state.logPaused) {
      state.logFrozen = ((state.stats && state.stats.events) || []).slice();
    } else {
      state.logFrozen = null;
      renderLogs(true);
    }
  };
  const cmdInput = $('cmd-input');
  if (cmdInput) cmdInput.oninput = function(e: any) { renderCmdList(e.target.value); };

  window.addEventListener('wb:filter-logs', function(ev: any) {
    const detail = (ev && ev.detail) || {};
    closeOverlays();
    if (detail.account) state.logQuery = String(detail.account);
    state.logStatus = 'all';
    state.logProto = 'all';
    const input = $('log-search');
    if (input) input.value = state.logQuery;
    switchView('logs');
    renderLogs(true);
  });

  document.addEventListener('click', function(ev: any) {
    const navBtn = ev.target.closest('.nav-item');
    if (navBtn) {
      const targetView = navBtn.getAttribute('data-view');
      const p = switchView(targetView);
      if (targetView === 'logs') void load();
      if (targetView === 'gateway') ensureClassifierModelOptions();
      return p;
    }
    const goBtn = ev.target.closest('[data-goto]');
    if (goBtn) return switchView(goBtn.getAttribute('data-goto'));

    const rangeBtn = ev.target.closest('#ranges button');
    if (rangeBtn) {
      document.querySelectorAll('#ranges button').forEach(function(b: any) { b.classList.toggle('on', b === rangeBtn); });
      state.range = rangeBtn.getAttribute('data-range');
      load();
      return;
    }
    const metricBtn = ev.target.closest('#metrics button');
    if (metricBtn) {
      document.querySelectorAll('#metrics button').forEach(function(b: any) { b.classList.toggle('on', b === metricBtn); });
      state.metric = metricBtn.getAttribute('data-metric');
      renderMainChart();
      return;
    }
    const pf = ev.target.closest('#pool-filters .filter-pill');
    if (pf) {
      document.querySelectorAll('#pool-filters .filter-pill').forEach(function(b: any) { b.classList.toggle('on', b === pf); });
      state.poolFilter = pf.getAttribute('data-filter');
      renderPool();
      return;
    }
    const strat = ev.target.closest('#strategy-seg button');
    if (strat) {
      const v = strat.getAttribute('data-strategy');
      return act(function() { return api('/api/pool', { method: 'PATCH', body: JSON.stringify({ strategy: v }) }).then(function() { toast('策略已切换'); }); });
    }
    const lpf = ev.target.closest('#log-proto-filters .filter-pill');
    if (lpf) {
      document.querySelectorAll('#log-proto-filters .filter-pill').forEach(function(b: any) { b.classList.toggle('on', b === lpf); });
      state.logProto = lpf.getAttribute('data-lproto');
      renderLogs(true);
      return;
    }
    const lsf = ev.target.closest('#log-status-filters .filter-pill');
    if (lsf) {
      document.querySelectorAll('#log-status-filters .filter-pill').forEach(function(b: any) { b.classList.toggle('on', b === lsf); });
      state.logStatus = lsf.getAttribute('data-lstatus');
      renderLogs(true);
      return;
    }
    const cp = ev.target.closest('[data-copy]');
    if (cp) return copyText(location.origin + cp.getAttribute('data-copy'), '接口地址已复制');
    const tr = ev.target.closest('[data-trace]');
    if (tr) return openTrace(tr.getAttribute('data-trace'));
    const modalClose = ev.target.closest('[data-x="close"]');
    if (modalClose) return closeOverlays();
    const el = ev.target.closest('[data-act]');
    if (el) return handleAct(el);
  });

  const heatTip = $('heat-tip');
  document.addEventListener('mousemove', function(ev: any) {
    const cell = ev.target.closest && ev.target.closest('.heat-cell');
    if (!cell || !heatTip) { if (heatTip) heatTip.classList.remove('show'); return; }
    heatTip.innerHTML = '<div class="mono" style="font-weight:600">' + h(cell.getAttribute('data-hkey')) + '</div>' +
      '<div style="color:var(--ink-2)">' + num(Number(cell.getAttribute('data-htok'))) + ' tokens · ' + h(cell.getAttribute('data-hreq')) + ' 次</div>';
    heatTip.style.left = Math.min(window.innerWidth - 210, ev.clientX + 12) + 'px';
    heatTip.style.top = (ev.clientY - 46) + 'px';
    heatTip.classList.add('show');
  });

  document.addEventListener('keydown', function(ev: any) {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') {
      ev.preventDefault();
      const cmdModal = $('cmd-modal');
      if (cmdModal && cmdModal.classList.contains('open')) closeOverlays(); else openCmd();
    } else if (ev.key === 'Escape') {
      closeOverlays();
    } else if (ev.key === 'Enter') {
      const cmdModal = $('cmd-modal');
      if (cmdModal && cmdModal.classList.contains('open')) {
        ev.preventDefault();
        runSelectedCommand();
      }
    }
  });

  let rzTimer: any;
  window.addEventListener('resize', function() {
    clearTimeout(rzTimer);
    rzTimer = setTimeout(function() { if (state.view === 'overview') renderMainChart(); }, 100);
  });

  // 冷却倒计时只改文案，不触发网络请求
  setInterval(function() {
    document.querySelectorAll('.cd[data-until]').forEach(function(el: any) {
      const left = Number(el.getAttribute('data-until')) - Date.now();
      el.textContent = left <= 0 ? '冷却结束' : Math.ceil(left / 1000) + 's';
    });
  }, 1000);

  try {
    const saved = localStorage.getItem('wb-admin-theme');
    if (saved === 'light' || saved === 'dark') {
      document.documentElement.setAttribute('data-theme', saved);
      const label = $('theme-label');
      if (label) label.textContent = saved === 'dark' ? '浅色' : '深色';
    }
  } catch (_) { /* 忽略存储不可用 */ }
}

export { load, render, renderCredits, hooks };
