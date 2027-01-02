import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const scriptsDir = path.join(repoRoot, 'src/admin/public/scripts');

// VM 中把浏览器 ES 模块图（入口 app.js + 全部 .ts）真实链接并执行：
// 字符串断言只能证明源码里写了某行字，只有真实链接才能证明 import 的符号存在、
// 顶层代码跑完后 DOM 真的渲染出预期结构。
const childScript = String.raw`
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { stripTypeScriptTypes } from 'node:module';

const dir = process.argv[2];

class FakeEl {
  constructor(id = '', tag = 'div') {
    this.id = id;
    this.tagName = tag.toUpperCase();
    this.innerHTML = '';
    this.textContent = '';
    this.value = '';
    if (String(tag).toLowerCase() === 'input') this.checked = false;
    this.disabled = false;
    this.clientWidth = 800;
    this.style = {};
    this.children = [];
    this.attrs = new Map();
    this.listeners = {};
    this.classList = {
      _set: new Set(),
      add: (...c) => c.forEach((x) => this.classList._set.add(x)),
      remove: (...c) => c.forEach((x) => this.classList._set.delete(x)),
      contains: (c) => this.classList._set.has(c),
      toggle: (c, force) => {
        const on = force === undefined ? !this.classList._set.has(c) : !!force;
        if (on) this.classList._set.add(c); else this.classList._set.delete(c);
        return on;
      },
    };
  }
  get className() { return [...this.classList._set].join(' '); }
  set className(v) { this.classList._set = new Set(String(v).split(/\s+/).filter(Boolean)); }
  setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'class') this.className = v; }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : (k === 'class' ? this.className : null); }
  removeAttribute(k) { this.attrs.delete(k); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  removeEventListener() {}
  appendChild(c) { this.children.push(c); return c; }
  remove() {}
  focus() {}
  select() {}
  querySelector() { return null; }
  querySelectorAll() { return []; }
  getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: 274 }; }
  closest() { return null; }
}

const ids = new Map();
const $ = (id) => {
  if (!ids.has(id)) ids.set(id, new FakeEl(id));
  return ids.get(id);
};
// 与真实页面一致：[data-api-config] 全部是 <button class="switch" role="switch" aria-checked> 滑块，没有 checked 属性。
const CONFIG_FIELDS = ['enabled', 'anthropic', 'openai', 'streaming', 'tools', 'channelSanitize', 'requireApiKey', 'remoteRequireKey', 'trustProxy'];
const configEls = CONFIG_FIELDS.map((k) => {
  const el = new FakeEl('cfg-' + k, 'button');
  el.setAttribute('class', 'switch');
  el.setAttribute('role', 'switch');
  el.setAttribute('data-api-config', k);
  el.setAttribute('data-cfg-field', k);
  el.setAttribute('data-act', 'cfg-switch-toggle');
  return el;
});
const saveBtn = new FakeEl('api-save-btn', 'button');
saveBtn.setAttribute('data-act', 'api-save-settings');
const testOaiBtn = new FakeEl('btn-smoke-oai', 'button');
testOaiBtn.setAttribute('data-act', 'api-test-openai');
const testAntBtn = new FakeEl('btn-smoke-ant', 'button');
testAntBtn.setAttribute('data-act', 'api-test-anthropic');

const historyCalls = [];
const location = new URL('http://127.0.0.1:7666/admin?token=secret-tok-xyz');
const unrefTimer = (fn, ms, ...a) => {
  const t = setTimeout(fn, ms, ...a);
  if (t && typeof t.unref === 'function') t.unref();
  return t;
};

const poolPayload = {
  ok: true, strategy: 'balanced',
  accounts: [{
    name: 'alpha', enabled: true, status: 'ready', statusText: '就绪', weight: 1,
    maxConcurrency: 2, inflight: 0,
    today: { req: 3, tokens: 1000, successRate: 1, cacheHitRate: 0.5, avgMs: 1200, peakInflight: 1, rateLimited: 0 },
    auth: '已登录',
  }],
};
const baseEvents = [
  { seq: 2, at: Date.now(), apiProtocol: 'anthropic', model: 'unsampled-model', account: 'alpha', tin: 500, cacheRead: 0, tout: 350, ms: 10000, ok: true, code: '200', ttftMs: 0, decodeMs: 0 },
  { seq: 1, at: Date.now() - 1000, apiProtocol: 'anthropic', model: 'deepseek-v4.1-flash', account: 'alpha', tin: 1000, cacheRead: 200, tout: 50, ms: 35000, ok: true, code: '200', ttftMs: 500, decodeMs: 2500 },
];
let currentEvents = baseEvents.slice();
const makeStats = (range) => ({
  ok: true, generatedAt: Date.now(), range,
  totals: { tokens: 12345, req: 42, fail: 1, tin: 9000, tout: 3345, cacheRead: 3000, freshIn: 6000, successRate: 0.976, decodeThroughput: 58.3, ttftMs: 320, throughput: 12.3, cacheHitRate: 0.4, cacheWrite: 100 },
  deltas: {},
  series: [
    { key: '10:00', ts: Date.now() - 3600000, req: 10, tin: 100, tout: 50, tokens: 150, cacheRead: 20 },
    { key: '11:00', ts: Date.now(), req: 32, tin: 200, tout: 100, tokens: 300, cacheRead: 40 },
  ],
  events: currentEvents,
  byApi: { anthropic: { req: 42 } },
  heatmap: { weeks: [], scale: 1, to: '2027-01-01' },
  hourlyCalls24h: Array(24).fill(2),
  creditUsage: {
    available: true, granularity: 'hour', totalConsumed: 88, resets: 0, refreshes: 4, failed: 0,
    series: [{ ts: Date.now(), key: 'h', consumed: 88, refreshes: 2, resets: 0 }],
    accounts: { alpha: { consumed: 88, refreshes: 2, resets: 0 } },
  },
});
const apiSettings = { enabled: false, anthropic: true, anthropicEnabled: true, openai: true, responsesPersistence: true, continuationNudge: true, continuationRetry: true, keys: [], tools: true };
const creditsPayload = {
  ok: true, total: 1234, complete: true, updatedAt: Date.now(), ttlMs: 30000, autoDisableOnZero: false,
  accounts: [{ account: 'alpha', ok: true, usageLeft: 800, usageUsed: 200, usageTotal: 1000 }],
  failedAccounts: [],
};

const fetchCalls = [];
const pendingStats = [];
let delayNext7d = false;
const fetchStub = async (url, opts = {}) => {
  const u = String(url);
  fetchCalls.push({ url: u, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null, headers: opts.headers || {} });
  if (u.startsWith('/api/stats')) {
    const range = new URL(u, 'http://x').searchParams.get('range') || 'today';
    if (delayNext7d && range === '7d') {
      delayNext7d = false;
      return await new Promise((resolve) => {
        pendingStats.push(() => resolve({ ok: true, status: 200, json: async () => makeStats('7d') }));
      });
    }
    return { ok: true, status: 200, json: async () => makeStats(range) };
  }
  if (u.startsWith('/api/pool')) return { ok: true, status: 200, json: async () => poolPayload };
  if (u === '/api/api-compat/test' && (opts.method || 'GET') === 'POST') {
    const proto = opts.body ? JSON.parse(opts.body).protocol : 'openai';
    return { ok: true, status: 200, json: async () => proto === 'anthropic'
      ? { ok: false, protocol: 'anthropic', account: null, durationMs: 38, code: 'tools_disabled' }
      : { ok: true, protocol: 'openai', account: 'alpha', durationMs: 640, code: 'OK' } };
  }
  if (u.startsWith('/api/api-compat')) {
    if ((opts.method || 'GET') === 'PATCH' && opts.body) {
      Object.assign(apiSettings, JSON.parse(opts.body));
    }
    return { ok: true, status: 200, json: async () => apiSettings };
  }
  if (u.startsWith('/api/credits')) return { ok: true, status: 200, json: async () => creditsPayload };
  if (u === '/api/checkin') {
    return { ok: true, status: 200, json: async () => ({
      ok: true,
      summary: { claimed: 1, already: 0, credit: 100 },
      accounts: [{ account: 'alpha', ok: true, outcome: 'claimed', streakDays: 6 }],
    }) };
  }
  return { ok: true, status: 200, json: async () => ({ ok: true }) };
};

const documentListeners = {};
const document = {
  hidden: false,
  activeElement: null,
  documentElement: new FakeEl('html', 'html'),
  body: new FakeEl('body', 'body'),
  getElementById: $,
  createElement: (tag) => new FakeEl('', tag),
  querySelector: () => null,
  querySelectorAll: (sel) => {
    if (sel === '[data-api-config]') return configEls;
    if (sel === '[data-api-field]') return [];
    if (sel === '.cd[data-until]') return [];
    return [];
  },
  addEventListener(type, fn) { (documentListeners[type] ||= []).push(fn); },
};

const windowObj = { __WB_ADMIN__: { token: 'secret-tok-xyz' }, innerWidth: 1280, listeners: {}, addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }, removeEventListener() {}, dispatchEvent(ev) { (this.listeners[ev.type] || []).forEach((fn) => fn(ev)); } };
const context = vm.createContext({
  window: windowObj,
  document,
  location,
  history: { replaceState: (a, b, url) => { historyCalls.push(String(url)); } },
  navigator: {},
  localStorage: { getItem: () => null, setItem() {} },
  fetch: fetchStub,
  URL, Date, Math, JSON, Number, String, Boolean, Array, Object, RegExp, Map, Set, Promise, Error, TypeError, CustomEvent,
  console: { log() {}, warn() {}, error() {} },
  setTimeout: unrefTimer, clearTimeout: (t) => clearTimeout(t),
  setInterval: unrefTimer, clearInterval: (t) => clearTimeout(t),
});

const cache = new Map();
function resolveFile(spec, parentFile) {
  const base = path.resolve(path.dirname(parentFile), spec);
  if (fs.existsSync(base) && fs.statSync(base).isFile()) return base;
  if (base.endsWith('.ts') && fs.existsSync(base.slice(0, -3) + '.js')) return base.slice(0, -3) + '.js';
  if (base.endsWith('.js') && fs.existsSync(base.slice(0, -3) + '.ts')) return base.slice(0, -3) + '.ts';
  throw new Error('cannot resolve ' + spec + ' from ' + parentFile);
}
function getModule(file) {
  if (cache.has(file)) return cache.get(file);
  let code = fs.readFileSync(file, 'utf8');
  if (file.endsWith('.ts')) code = stripTypeScriptTypes(code, { mode: 'strip' });
  const m = new vm.SourceTextModule(code, { context, identifier: file });
  cache.set(file, m);
  return m;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const entry = getModule(path.join(dir, 'app.js'));
await entry.link((spec, parent) => getModule(resolveFile(spec, parent.identifier)));
await entry.evaluate();
await sleep(120);

const core = cache.get(path.join(dir, 'core.ts')).namespace;
const controller = cache.get(path.join(dir, 'controller.ts')).namespace;
const logs = cache.get(path.join(dir, 'logs.ts')).namespace;
const accountsMod = cache.get(path.join(dir, 'accounts.ts')).namespace;

const out = {};
// 1. URL token 引导后立即抹掉，API 走请求头而不是查询串。
out.tokenInQueryAfterBoot = new URL(historyCalls[0] || location.href, 'http://x').searchParams.get('token');
out.replacedUrl = historyCalls[0] || '';
out.fetchHasTokenHeader = fetchCalls.length > 0 && fetchCalls.every((c) => c.headers['x-wb-token'] === 'secret-tok-xyz');

// 2. KPI 总积分与 creditUsage 本区间消耗、账号 .acc-card。
const kpiHtml = $('kpi-bento').innerHTML;
out.kpiHasTotalCredit = kpiHtml.includes('总积分') && kpiHtml.includes('1,234');
out.kpiHasUsage = kpiHtml.includes('本区间消耗 88 积分') && kpiHtml.includes('credit-total-meter');
const poolHtml = $('pool-grid').innerHTML;
out.cardStructure = poolHtml.includes('surface acc-card') && poolHtml.includes('acc-credit-box') && poolHtml.includes('credit-value');
out.cardCreditUsage = poolHtml.includes('区间消耗 88');

// 3. 网关总开关关闭：协议卡片开关为 off，但 [data-api-config] 复选框保持各自配置值。
out.masterSwitchOff = $('gw-master-switch').getAttribute('aria-checked') === 'false';
out.antSwitchOff = $('ant-switch').getAttribute('aria-checked') === 'false';
out.oaiSwitchOff = $('oai-switch').getAttribute('aria-checked') === 'false';
out.cfgAnthropicChecked = configEls.find((e) => e.getAttribute('data-api-config') === 'anthropic').getAttribute('aria-checked') === 'true';
out.cfgOpenaiChecked = configEls.find((e) => e.getAttribute('data-api-config') === 'openai').getAttribute('aria-checked') === 'true';
out.allCfgAreSwitchButtons = configEls.every((e) => e.tagName === 'BUTTON' && e.getAttribute('role') === 'switch' && typeof e.checked === 'undefined');
out.cfgEnabledAria = configEls.find((e) => e.getAttribute('data-api-config') === 'enabled').getAttribute('aria-checked');

const patchMark = fetchCalls.length;
await new Promise((r) => {
  const clickEl = (el) => ({ target: { closest: (sel) => (sel === '[data-act]' ? el : null) } });
  documentListeners.click.forEach((fn) => fn(clickEl(saveBtn)));
  setTimeout(r, 80);
});
const saveCall = fetchCalls.slice(patchMark).find((c) => c.method === 'PATCH' && c.url.startsWith('/api/api-compat'));
out.savePatchBody = saveCall ? saveCall.body : null;

// 4. 日志速度：有 decodeMs 用真实解码窗口（50 / 2.5s = 20.0 t/s），未采样显示 —（绝不显示 350/10=35.0 或 50/35=1.4）。
out.normalizeUnsampledTps = logs.normalizeLogEvent(baseEvents[0]).decodeTps;
out.normalizeSampledTps = logs.normalizeLogEvent(baseEvents[1]).decodeTps;
const logBeforePause = $('log-tbody').innerHTML;
out.logHasRealDecodeSpeed = logBeforePause.includes('20.0 t/s');
out.logUnsampledDash = logBeforePause.includes('>—</td>');
out.logNoFakeSpeed = !logBeforePause.includes('1.4 t/s') && !logBeforePause.includes('35.0 t/s');
out.logTpsCount = (logBeforePause.match(/ t\/s/g) || []).length;

// 5. logPaused：暂停期间即使 load()/render() 拉到新事件，表格也一字不动；恢复后立即刷新。
$('btn-log-pause').onclick({ currentTarget: $('btn-log-pause') });
out.pausedFlag = core.state.logPaused;
out.pauseBtnLabel = $('btn-log-pause').textContent;
currentEvents = [{
  seq: 99, at: Date.now(), apiProtocol: 'openai', model: 'brand-new-after-pause', account: 'alpha',
  tin: 10, cacheRead: 0, tout: 10, ms: 100, ok: true, code: '200', ttftMs: 20, decodeMs: 50,
}, ...currentEvents];
await controller.load();
controller.hooks.render();
await sleep(50);
out.logUnchangedWhilePaused = $('log-tbody').innerHTML === logBeforePause;
$('btn-log-pause').onclick({ currentTarget: $('btn-log-pause') });
out.logUpdatedAfterResume = $('log-tbody').innerHTML.includes('brand-new-after-pause') && !$('log-tbody').innerHTML.includes('20.0 t/s') === false;

// 6. 积分视图切换与签到后立刻刷新积分 + 刷新签到态。
core.state.metric = 'credit';
controller.hooks.render();
out.creditChartSub = $('chart-sub').textContent;
core.state.metric = 'tokens';

const creditMark = fetchCalls.length;
await accountsMod.doCheckin(['alpha']);
await sleep(80);
const afterCheckinUrls = fetchCalls.slice(creditMark).map((c) => c.url);
out.checkinForcedCreditRefresh = afterCheckinUrls.includes('/api/credits?refresh=1');
out.cardCheckedInAfterCheckin = $('pool-grid').innerHTML.includes('今日已签到');

// 7. statsSeq 防乱序：先发的 7d 慢响应晚于后发的 today 到达时，不能覆盖新区间。
delayNext7d = true;
core.state.range = '7d';
const pSlow = controller.load();
core.state.range = 'today';
const pFast = controller.load();
await pFast;
await sleep(20);
pendingStats.forEach((release) => release());
await pSlow;
await sleep(30);
out.committedRangeAfterRace = core.state.stats.range;

// 8. 滑块即拨即存：总开关开启后 anthropic 子滑块保持 true；再单独拨动 tools 子滑块发出独立 PATCH { tools: ... }。
const masterBtn = configEls.find((e) => e.getAttribute('data-api-config') === 'enabled');
await (async () => {
  const before = fetchCalls.length;
  documentListeners.click.forEach((fn) => fn({ target: { closest: (sel) => (sel === '[data-act]' ? masterBtn : null) } }));
  await sleep(80);
  out.masterTogglePatch = fetchCalls.slice(before).find((c) => c.method === 'PATCH' && c.url.startsWith('/api/api-compat'))?.body || null;
})();
out.anthropicAfterMasterOn = configEls.find((e) => e.getAttribute('data-api-config') === 'anthropic').getAttribute('aria-checked') === 'true';

const toolsBtn = configEls.find((e) => e.getAttribute('data-api-config') === 'tools');
const toolsBefore = toolsBtn.getAttribute('aria-checked');
await (async () => {
  const before = fetchCalls.length;
  documentListeners.click.forEach((fn) => fn({ target: { closest: (sel) => (sel === '[data-act]' ? toolsBtn : null) } }));
  await sleep(80);
  out.toolTogglePatch = fetchCalls.slice(before).find((c) => c.method === 'PATCH' && c.url.startsWith('/api/api-compat'))?.body || null;
})();
out.toolToggleFlipped = (toolsBefore === 'true' && toolsBtn.getAttribute('aria-checked') === 'false') || (toolsBefore === 'false' && toolsBtn.getAttribute('aria-checked') === 'true');

// 9. 探测卡：OpenAI 成功卡与 Anthropic 失败卡（tools_disabled 可读指引）。
for (const pair of [[testOaiBtn, 'smoke-oai-res'], [testAntBtn, 'smoke-ant-res']]) {
  documentListeners.click.forEach((fn) => fn({ target: { closest: (sel) => (sel === '[data-act]' ? pair[0] : null) } }));
  await sleep(100);
}
const oaiProbeHtml = $('smoke-oai-res').innerHTML;
const antProbeHtml = $('smoke-ant-res').innerHTML;
out.oaiProbeCardOk = oaiProbeHtml.includes('probe-card ok') && oaiProbeHtml.includes('连接正常') && oaiProbeHtml.includes('640 ms') && oaiProbeHtml.includes('alpha');
out.antProbeCardFail = antProbeHtml.includes('probe-card fail') && antProbeHtml.includes('tools_disabled') && antProbeHtml.includes('工具调用');

// 10. Trace 抽屉：同一 traceId 的换号尝试（bob 429 -> alice 200）聚合在一条时间线上，正文不泄露。
core.state.logPaused = false;
const traceEvents = [
  { seq: 502, traceId: 'trace-e2e-1', attempt: 2, at: Date.now(), apiProtocol: 'anthropic', model: 'claude-sonnet-4', account: 'alice', tin: 500, cacheRead: 100, tout: 40, ms: 1200, ok: true, code: '200', ttftMs: 300, decodeMs: 600,
    summary: { messageCount: 3, promptChars: 420, roles: { user: 2, system: 1 }, hasTools: true, toolCount: 1, toolNames: ['Bash'], toolCallCount: 1, maxTokens: 1024, stream: true } },
  { seq: 501, traceId: 'trace-e2e-1', attempt: 1, at: Date.now() - 900, apiProtocol: 'anthropic', model: 'claude-sonnet-4', account: 'bob', tin: 500, cacheRead: 0, tout: 0, ms: 120, ok: false, code: '429', ttftMs: 0, decodeMs: 0, summary: null },
];
core.state.stats.recentAttempts = traceEvents;
core.state.stats.events = traceEvents.slice(0, 60);
const grp = logs.groupTraceAttempts(traceEvents, { id: 'req_502', traceId: 'trace-e2e-1' });
out.groupAttempts = grp.attempts.length;
out.groupFirstAccount = grp.attempts[0].account;
out.groupSwitched = grp.switched;
logs.openTrace('req_502');
const drHtml = $('dr-body').innerHTML;
out.traceDrawerShowsSwitch = drHtml.includes('重试 / 换号后成功') && drHtml.includes('切换账号重试') && drHtml.includes('Bash') && drHtml.includes('真实解码速度');
out.traceDrawerNoSecret = !drHtml.includes('SECRET');
out._drDbg = ['重试 / 换号后成功', '切换账号重试', 'Bash', '真实解码速度'].map((k) => [k, drHtml.includes(k)]);
out._drSnippet = drHtml.slice(0, 400);
core.state.stats.recentAttempts = undefined;

process.stdout.write(JSON.stringify(out));
`;

test('管理页真实模块图在 VM 中执行：token 抹除、creditUsage KPI、网关解耦、解码速度、日志暂停与防乱序', () => {
  const probe = spawnSync(process.execPath, ['--experimental-vm-modules', '-e', 'process.exit(typeof require("node:vm").SourceTextModule === "function" ? 0 : 1)'], { encoding: 'utf8' });
  if (probe.status !== 0) return; // 极老 Node 不支持 vm.SourceTextModule 时跳过

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-vm-graph-'));
  try {
    const scriptPath = path.join(tmp, 'run-graph.mjs');
    fs.writeFileSync(scriptPath, childScript, 'utf8');
    const res = spawnSync(process.execPath, ['--experimental-vm-modules', scriptPath, scriptsDir], {
      encoding: 'utf8',
      timeout: 20000,
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    });
    assert.equal(res.status, 0, `VM 模块图执行失败：\n${res.stderr}\n${res.stdout}`);
    const out = JSON.parse(res.stdout.trim().split('\n').pop());

    assert.equal(out.tokenInQueryAfterBoot, null, 'token 应从地址栏 URL 中抹除');
    assert.equal(out.replacedUrl, '/admin', 'replaceState 应保留路径并去掉 ?token=');
    assert.equal(out.fetchHasTokenHeader, true, '所有 API 请求都应通过 x-wb-token 请求头鉴权');

    assert.equal(out.kpiHasTotalCredit, true, 'KPI 应展示真实总积分');
    assert.equal(out.kpiHasUsage, true, 'KPI 应展示 creditUsage 本区间消耗与用量条');
    assert.equal(out.cardStructure, true, '账号卡应为原稿 .acc-card / .acc-credit-box 结构');
    assert.equal(out.cardCreditUsage, true, '账号卡应展示 creditUsage 区间消耗');

    assert.equal(out.masterSwitchOff, true);
    assert.equal(out.antSwitchOff, true, '总开关关闭时协议卡片开关显示关闭');
    assert.equal(out.oaiSwitchOff, true);
    assert.equal(out.cfgAnthropicChecked, true, '总开关关闭时 anthropic 配置 checkbox 不被改成 false');
    assert.equal(out.cfgOpenaiChecked, true, '总开关关闭时 openai 配置 checkbox 不被改成 false');
    assert.equal(out.savePatchBody && out.savePatchBody.anthropic, true, '保存配置不能把 anthropic 覆盖为 false');
    assert.equal(out.savePatchBody && out.savePatchBody.openai, true, '保存配置不能把 openai 覆盖为 false');

    assert.equal(out.normalizeUnsampledTps, null, '未采样 decodeMs 的事件 decodeTps 必须为 null');
    assert.ok(Math.abs(out.normalizeSampledTps - 20) < 1e-9, '解码速度 = tout / (decodeMs/1000)');
    assert.equal(out.logHasRealDecodeSpeed, true, '表格应显示真实解码速度 20.0 t/s');
    assert.equal(out.logUnsampledDash, true, '无解码采样的行速度列应显示 —');
    assert.equal(out.logNoFakeSpeed, true, '不得用 tout/ms 硬算速度');
    assert.equal(out.logTpsCount, 1, '两行中只有一行有解码采样速度');

    assert.equal(out.pausedFlag, true);
    assert.equal(out.pauseBtnLabel, '恢复实时');
    assert.equal(out.logUnchangedWhilePaused, true, '暂停实时后表格内容必须保持不变');
    assert.equal(out.logUpdatedAfterResume, true, '恢复实时后应立即渲染最新事件');

    assert.ok(out.creditChartSub.includes('区间消耗 88 积分'), `积分图副标题不对：${out.creditChartSub}`);
    assert.equal(out.checkinForcedCreditRefresh, true, '签到成功后应立即穿透 TTL 刷新积分');
    assert.equal(out.cardCheckedInAfterCheckin, true, '签到后账号卡应显示今日已签到');

    assert.equal(out.committedRangeAfterRace, 'today', '迟到的旧区间 stats 响应不得覆盖当前区间');

    assert.equal(out.allCfgAreSwitchButtons, true, '所有 [data-api-config] 必须是 button[role=switch] 滑块');
    assert.equal(out.masterTogglePatch && out.masterTogglePatch.enabled, true, '拨动总开关滑块立即 PATCH enabled:true');
    assert.equal(out.anthropicAfterMasterOn, true, '打开总开关后 anthropic 滑块仍为 true');
    assert.equal(out.toolToggleFlipped, true, '子滑块点击后状态翻转');
    assert.ok(out.toolTogglePatch && Object.keys(out.toolTogglePatch).length === 1 && Object.hasOwn(out.toolTogglePatch, 'tools'), '子滑块拨动只提交自身字段');
    assert.equal(out.oaiProbeCardOk, true, 'OpenAI 探测卡应展示成功状态、耗时与命中账号');
    assert.equal(out.antProbeCardFail, true, 'Anthropic 探测失败卡应展示错误码与可读排查建议');

    assert.equal(out.groupAttempts, 2, '同一 traceId 的两次尝试应聚合为一组');
    assert.equal(out.groupFirstAccount, 'bob');
    assert.equal(out.groupSwitched, true, '跨账号重试标记为已换号');
    assert.equal(out.traceDrawerShowsSwitch, true, 'Trace 抽屉应展示重试换号结论、调度时间线、工具名与解码速度');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('stats：events 携带 ttftMs/decodeMs 原始窗口，hourlyCalls24h 覆盖全部小时桶且不受 60 条展示上限截断', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-stats-24h-'));
  process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');
  const stats = await import('../../src/stats.js');
  try {
    const pool = { series: stats.emptySeries() };
    // 固定在一个中午时间（远离跨午夜边界，避免样本落到昨天后被 range 过滤）
    const now = stats.startOfDay(Date.now()) + 12 * stats.HOUR_MS + 30 * 60_000;
    // 当前小时写 75 条（超过 MAX_EVENTS=60），23 小时前写 4 条无解码窗口的样本。
    for (let i = 0; i < 75; i++) {
      stats.recordSample(pool, { at: now - 1000, ok: true, tout: 100, ms: 3000, ttftMs: 400, decodeMs: 2000, apiProtocol: 'anthropic' }, now);
    }
    for (let i = 0; i < 4; i++) {
      stats.recordSample(pool, { at: now - 23 * stats.HOUR_MS - 1000, ok: true, tout: 50, ms: 5000, ttftMs: 0, decodeMs: 0, apiProtocol: 'openai' }, now);
    }
    const built = stats.buildStats(pool, 'today', { now });
    assert.equal(built.events.length, 60, '展示用 events 仍截断到 60 条');
    const sampledEvent = built.events.find((e) => e.decodeMs === 2000);
    assert.ok(sampledEvent, '应有带解码窗口的事件进入 events');
    assert.equal(sampledEvent.ttftMs, 400);
    assert.equal(sampledEvent.decodeMs, 2000);
    assert.equal(built.hourlyCalls24h.length, 24);
    assert.equal(built.hourlyCalls24h[23], 75, '当前小时请求数不能被 events 截断影响');
    assert.equal(built.hourlyCalls24h[0], 4, '23 小时前槽位（即使落在昨天）也应取对应小时桶');

    const allEvents = stats.buildStats(pool, 'all', { now }).events;
    assert.ok(allEvents.some((e) => e.decodeMs === 0), '无解码窗口的事件应记 decodeMs=0');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('adminAsset：.ts 源码剥类型下发、dist 编译后的 .js ↔ .ts 同名回退，并继续拒绝路径穿越', async () => {
  const { adminAsset } = await import('../../src/admin/routes.ts');
  // 源码形态：请求 .ts 直接返回剥掉 interface 后的 JS（含 text/javascript MIME）
  const coreTs = adminAsset('/admin/assets/scripts/core.ts');
  assert.ok(coreTs, 'core.ts 应可读');
  assert.match(coreTs.type, /javascript/);
  assert.ok(!coreTs.body.toString('utf8').includes('interface AdminState'), '下发的 JS 不得残留 TS interface');
  assert.ok(coreTs.body.toString('utf8').includes('export { $, state }'), '剥类型后保留运行时导出');

  // 源码形态：请求不存在的 core.js 时回退到同名 core.ts（若存在 core.js 则读 core.js）
  const appTs = adminAsset('/admin/assets/scripts/logs.js');
  assert.ok(appTs, 'logs.js 在源码目录下应回退到 logs.ts');
  assert.ok(appTs.body.toString('utf8').includes('normalizeLogEvent'));
  assert.ok(!appTs.body.toString('utf8').includes('interface LogRow'));

  // 路径穿越与目录请求一律 404（返回 null）
  for (const bad of [
    '/admin/assets/../index.html',
    '/admin/assets/%2e%2e/routes.ts',
    '/admin/assets/scripts/%2e%2e/%2e%2e/routes.ts',
    '/admin/assets/..\\package.json',
    '/admin/assets/scripts/core.ts%00.js',
    '/admin/assets/scripts/',
    '/admin/assets/../package.json',
  ]) {
    assert.equal(adminAsset(bad), null, `应拒绝 ${bad}`);
  }
});

test('format.smoothPath：单桶区间（如零点~1点的今日）单点也返回 M 指令，不产生非法 SVG path', async () => {
  const { smoothPath } = await import('../../src/admin/public/scripts/format.ts');
  const single = smoothPath([[48, 244]]);
  assert.ok(single.startsWith('M'), '单点路径必须以 M 开头，实际：' + single);
  assert.equal(smoothPath([]), '');
  assert.ok(smoothPath([[0, 10], [10, 20]]).startsWith('M'));
});

test('smoothPath 使用单调三次插值：相邻段在同一顶点处切线一致（C1 连续，无折角）', async () => {
  const { smoothPath } = await import('../../src/admin/public/scripts/format.ts');
  // 真实「今日」序列形状：高位 → 长平台 → 单峰 → 回落。
  const raw = [29203008, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 35054848, 64484672, 15917888];
  const pts = raw.map((v, i) => [48 + (i / (raw.length - 1)) * 836, 208 - (v / (Math.max(...raw) * 1.25)) * 180]);
  const d = smoothPath(pts);
  const segs = [...d.matchAll(/C([-\d.]+),([-\d.]+) ([-\d.]+),([-\d.]+) ([-\d.]+),([-\d.]+)/g)].map((m) => {
    const [c1x, c1y, c2x, c2y, px, py] = m.slice(1).map(Number);
    return { c1x, c1y, c2x, c2y, px, py };
  });
  assert.equal(segs.length, pts.length - 1);
  const inSlopes = [null];
  for (let i = 0; i < segs.length; i++) {
    const fromX = i === 0 ? pts[0][0] : segs[i - 1].px;
    const fromY = i === 0 ? pts[0][1] : segs[i - 1].py;
    inSlopes.push((segs[i].c1y - fromY) / (segs[i].c1x - fromX));
    const outSlope = (segs[i].py - segs[i].c2y) / (segs[i].px - segs[i].c2x);
    if (i + 1 < segs.length) {
      const nextIn = (segs[i + 1].c1y - segs[i].py) / (segs[i + 1].c1x - segs[i].px);
      assert.ok(Math.abs(outSlope - nextIn) < 0.02, `顶点 ${i + 1} 两侧切线跳变 ${Math.abs(outSlope - nextIn).toFixed(3)}`);
    }
  }
});

test('时间轴刻度稀疏化：末点与相邻中段刻度过近时不再叠字', async () => {
  const { pickTicks } = await import('../../src/admin/public/scripts/format.ts');
  // 30 天窗口：中段刻度落在 i=28，末点 i=29 与它仅隔约 29px。
  const xs = Array.from({ length: 30 }, (_, i) => i * 29.1);
  const candidates = xs.map((_, i) => i).filter((i) => i % 4 === 0 || i === 29);
  const picked = pickTicks(candidates.map((i) => xs[i]), 52).map((idx) => candidates[idx]);
  assert.equal(picked[picked.length - 1], 29, '必须保留末点');
  // 末点必留但与前一个候选中段刻度只隔 29.1px → 它被淘汰，最近保留的是 i=24。
  assert.equal(picked[picked.length - 2], 24, '与末点过近的前一个刻度必须被淘汰');
  for (let i = 1; i < picked.length; i++) {
    assert.ok(xs[picked[i]] - xs[picked[i - 1]] >= 52, '保留刻度间距必须 >= 最小间隔');
  }
});

test('图表曲线与迷你线不过冲基线：全 0 与平台后突变都不掉到 x 轴下方', async () => {
  const { smoothPath, sparkSvg } = await import('../../src/admin/public/scripts/format.ts');
  const base = 244;
  const cases = [
    ['全 0', [[48, base], [100, base], [150, base], [200, base], [250, base], [300, base]]],
    ['平台后突变', [[48, base], [100, base], [150, base], [200, base], [250, base], [300, 100]]],
    ['中段尖峰', [[48, base], [100, base], [150, 60], [200, base], [250, base], [300, base]]],
  ];
  for (const [name, pts] of cases) {
    const d = smoothPath(pts);
    const ys = [...d.matchAll(/[-,](\d+\.\d)/g)].map((m) => Number(m[1]));
    const lo = Math.min(...pts.map((p) => p[1])), hi = Math.max(...pts.map((p) => p[1]));
    assert.ok(ys.every((y) => y >= lo - 0.2 && y <= hi + 0.2), `${name} 曲线越过数据范围 [${lo}, ${hi}]：${d}`);
  }
  const spark = sparkSvg([0, 0, 0, 0], 'var(--ok)');
  const line = (spark.match(/<path d="(M[^"]+)" fill="none"/) || [])[1] || '';
  assert.ok(line.includes(' C'), '迷你线应使用平滑贝塞尔曲线而非折线');
  const sparkYs = [...line.matchAll(/[-,](\d+\.\d)/g)].map((m) => Number(m[1]));
  assert.ok(sparkYs.length >= 8 && sparkYs.every((y) => y >= 44 && y <= 45), '全 0 迷你线应贴合底部基线：' + line);
  assert.ok(spark.includes('viewBox="0 0 160 48"'), '迷你图 viewBox 高度应与卡片绘图区 1:1，避免纵向压缩');
  const css = fs.readFileSync(path.join(repoRoot, 'src/admin/public/styles/dashboard.css'), 'utf8');
  assert.ok(/\.kpi-spark \{[\s\S]*?padding-top: 12px;[\s\S]*?height: 60px;/.test(css), '小图容器内容区应恰为 48px');
});

test('主趋势图与 KPI 迷你图视觉一致：渐变面积、实线基线、平滑曲线与末端高亮点', () => {
  const charts = fs.readFileSync(path.join(repoRoot, 'src/admin/public/scripts/charts.ts'), 'utf8');
  const css = fs.readFileSync(path.join(repoRoot, 'src/admin/public/styles/dashboard.css'), 'utf8');
  assert.ok(charts.includes("stop-opacity=\"' + topOpacity"), '主趋势图面积使用渐变填充');
  assert.ok(charts.includes('stroke="var(--line)" stroke-width="1"/>\' +\n    xLabels'), '底部绘制独立实线基线');
  assert.ok(charts.includes("stroke-linejoin=\"round\""), '曲线转角圆滑衔接');
  assert.ok(charts.includes('r="3.4" fill="\' + d.color'),'末端高亮点与 KPI 小图一致');
  assert.ok(css.includes('min-height: 300px'), '空态与 300px 图表高度一致');
});

test('柱状图 0 值不画可见柱体，避免空桶被误读为微量数据', () => {
  const heat = fs.readFileSync(path.join(repoRoot, 'src/admin/public/scripts/heat.ts'), 'utf8');
  assert.ok(heat.includes('const bh = d.val > 0 ? Math.max(3, (d.val / max) * ch) : 0;'), '0 值柱高必须为 0');
  assert.ok(heat.includes("fill=\"transparent\""), '0 值应保留透明命中区供 title 提示');
});

test('时序图 tooltip 跟随鼠标平滑位移，不固定在同一行', () => {
  const charts = fs.readFileSync(path.join(repoRoot, 'src/admin/public/scripts/charts.ts'), 'utf8');
  const css = fs.readFileSync(path.join(repoRoot, 'src/admin/public/styles/dashboard.css'), 'utf8');
  assert.ok(charts.includes('moveTip(tip, pointer ? pointer.x'), 'tooltip 应按指针坐标定位');
  assert.ok(charts.includes('showAt(idx, { x: ev.clientX - rect.left, y: ev.clientY - rect.top })'), 'mousemove 应传入相对指针坐标');
  assert.ok(css.includes('transform: translate3d(var(--tip-x'), 'tooltip 应以 transform 位移');
  assert.ok(/transition:\s*transform\s+140ms/.test(css), 'tooltip 位移应有平滑过渡');
  assert.ok(!charts.includes("tip.style.top = '18px'"), 'tooltip 不应固定 top');
});

test('网关静态契约：9 个 [data-api-config] 全部是滑块（无 checkbox），保留 CSS 顺序', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'src/admin/public/index.html'), 'utf8');
  const cssLinks = ['base.css', 'dashboard.css', 'responsive.css'].map((n) => html.indexOf('/admin/assets/styles/' + n));
  assert.ok(cssLinks.every((i) => i >= 0) && cssLinks[0] < cssLinks[1] && cssLinks[1] < cssLinks[2], '样式顺序必须保持 base → dashboard → responsive');
  assert.ok(!/<input[^>]+data-api-config/.test(html), '不得再出现 data-api-config 的 <input> 复选框');
  const fields = [...html.matchAll(/<button[^>]+data-api-config="([^"]+)"[^>]*>/g)].map((m) => ({ tag: m[0], field: m[1] }));
  assert.equal(fields.length, 9);
  assert.deepEqual(fields.map((f) => f.field).sort(), ['anthropic', 'channelSanitize', 'enabled', 'openai', 'remoteRequireKey', 'requireApiKey', 'streaming', 'tools', 'trustProxy']);
  for (const f of fields) {
    assert.ok(f.tag.includes('role="switch"'), `${f.field} 必须是 role=switch`);
    assert.ok(f.tag.includes('aria-checked='), `${f.field} 必须带 aria-checked`);
  }
});

test('账号卡去装饰线并保留完整契约；请求结构摘要只记结构不泄露正文', async () => {
  const css = fs.readFileSync(path.join(repoRoot, 'src/admin/public/styles/dashboard.css'), 'utf8');
  assert.ok(css.includes('.acc-card::before { display: none !important; content: none !important; }'), 'CSS 必须显式移除账号卡顶部装饰线');

  const accountsRender = await import('../../src/admin/public/scripts/accounts-render.ts');
  const cardHtml = accountsRender.card({
    name: 'demo', model: '', isDefault: true, status: 'ready', statusText: '可用', enabled: true,
    auth: '已登录', inflight: 0, maxConcurrency: 2, weight: 3, today: { req: 5, tokens: 120, successRate: 1 },
  });
  assert.ok(!cardHtml.includes('--st-color'), '卡片不再携带顶部装饰条颜色变量');
  assert.ok(cardHtml.includes('acc-tune') && cardHtml.includes('acc-foot'), '底部拆成调节条与操作行');
  assert.equal((cardHtml.match(/class="acc-metric"/g) || []).length, 8);

  const { summarizeTraceBody } = await import('../../src/trace-context.js');
  const summary = summarizeTraceBody({
    model: 'deepseek-v4.1-flash',
    stream: true,
    max_tokens: 2048,
    reasoning_effort: 'high',
    system: 'MY_SECRET_SYSTEM_PROMPT',
    messages: [{ role: 'user', content: 'SECRET_USER_PROMPT_12345' }],
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { secret: 'do-not-leak' } } }],
  });
  const str = JSON.stringify(summary);
  assert.ok(!str.includes('MY_SECRET_SYSTEM_PROMPT') && !str.includes('SECRET_USER_PROMPT_12345') && !str.includes('do-not-leak'), '摘要绝不能包含正文、工具入参或 secret');
  assert.ok(summary.toolNames.includes('read_file'), '保留工具名以便调试调度问题');
  assert.equal(summary.messageCount, 1);
  assert.equal(summary.roles.system, 1);
  assert.equal(summary.reasoningEffort, 'high');
  assert.equal(summary.maxTokens, 2048);
});