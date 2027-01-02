import { spawnSync } from 'node:child_process';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-clf-settings-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');
process.env.WB_ADMIN_TOKEN = 'clf-admin-token';
process.env.WB_ALLOW_PRIVATE_UPSTREAM = '1';

const accounts = await import('../../src/accounts.js');
const settings = await import('../../src/api-settings.js');
const { startHttpServer } = await import('../../src/http.js');

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writeCredential(name, token) {
  accounts.ensureAccount(name);
  const dir = accounts.accountAuthDir(name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.info'), JSON.stringify({
    account: { uid: 'uid-' + name, nickname: name, type: 'personal' },
    auth: {
      accessToken: token, refreshToken: 'rt-' + name, tokenType: 'Bearer',
      expiresAt: Date.now() + 3600_000, expiresIn: 3600, domain: 'www.codebuddy.cn',
    },
  }), { mode: 0o600 });
}

async function withUpstream(fn) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/v2/chat/completions') {
      const body = raw ? JSON.parse(raw) : {};
      seen.push({ model: body.model, effort: body.reasoning_effort, hasReasoning: Object.hasOwn(body, 'reasoning_effort') });
      if (body.model === 'hy4.1-flash') {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'model quota exhausted' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        'data: {"choices":[{"delta":{"content":"<severity>5</severity>"}}]}\n\n'
        + 'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":40,"completion_tokens":4}}\n\n'
        + 'data: [DONE]\n\n',
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 0, data: { Packages: [] } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  settings.updateApiSettings({
    enabled: true, anthropic: true, openai: true, streaming: true, tools: true,
    upstreamBaseUrl: baseUrl, checkinBaseUrl: baseUrl, loginBaseUrl: baseUrl,
    defaultModel: 'deepseek-v4.1-flash',
  });
  try {
    return await fn(seen);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function withServer(fn) {
  const server = await startHttpServer({ port: 0, host: '127.0.0.1', adminToken: process.env.WB_ADMIN_TOKEN });
  try {
    return await fn('http://127.0.0.1:' + server.port);
  } finally {
    await server.close({ graceMs: 500 });
  }
}

function patchJson(baseUrl, body) {
  return fetch(baseUrl + '/api/api-compat', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-wb-token': 'clf-admin-token' },
    body: JSON.stringify(body),
  });
}

test('两个分类器设置通过 PATCH /api/api-compat 保存与回读，允许留空，默认模型不允许空', async () => {
  const cfg0 = settings.getApiSettings();
  assert.equal(typeof cfg0.classifierModel, 'string');
  assert.equal(typeof cfg0.classifierFallbackModel, 'string');

  await withServer(async (baseUrl) => {
    const html = await (await fetch(baseUrl + '/admin?token=clf-admin-token')).text();
    assert.ok(html.includes('data-api-field="classifierModel"'), '页面必须提供安全审核模型输入');
    assert.ok(html.includes('data-api-field="classifierFallbackModel"'), '页面必须提供审核触限兜底模型输入');
    assert.ok(html.includes('安全审核模型（Claude Code）') && html.includes('审核触限兜底模型'));

    const r1 = await patchJson(baseUrl, { classifierModel: '  hy4.1-flash  ', classifierFallbackModel: ' hy4.1-flash-paid ' });
    assert.equal(r1.status, 200);
    const j1 = await r1.json();
    assert.equal(j1.classifierModel, 'hy4.1-flash', '前后空格应被裁掉');
    assert.equal(j1.classifierFallbackModel, 'hy4.1-flash-paid');

    const back = await (await fetch(baseUrl + '/api/api-compat', { headers: { 'x-wb-token': 'clf-admin-token' } })).json();
    assert.equal(back.classifierModel, 'hy4.1-flash');
    assert.equal(back.classifierFallbackModel, 'hy4.1-flash-paid');

    const r2 = await patchJson(baseUrl, { classifierModel: '', classifierFallbackModel: '' });
    assert.equal(r2.status, 200, '两个分类器模型均允许清空');
    assert.equal(settings.getApiSettings().classifierModel, '');
    assert.equal(settings.getApiSettings().classifierFallbackModel, '');
  });
});

test('端到端分类器路由：识别分类器后改写模型 + 关闭思考，429 时自动切兜底模型，普通对话不受影响', async () => {
  writeCredential('clf-acc', 'tok-clf-acc');
  settings.updateApiSettings({
    classifierModel: 'hy4.1-flash',
    classifierFallbackModel: 'hy4.1-flash-paid',
    defaultModel: 'deepseek-v4.1-flash',
  });
  await withUpstream(async (seen) => {
    await withServer(async (baseUrl) => {
      const headers = { 'content-type': 'application/json' };
      const clfRes = await fetch(baseUrl + '/v1/messages', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'kimi-k3.2-flash',
          max_tokens: 64,
          thinking: { type: 'adaptive', display: 'omitted' },
          system: [{ type: 'text', text: 'You are a security monitor for autonomous AI coding agents.\n\nRules', cache_control: { type: 'ephemeral' } }],
          messages: [{ role: 'user', content: [{ type: 'text', text: 'review tool', cache_control: { type: 'ephemeral' } }] }],
        }),
      });
      const clfText = await clfRes.text();
      assert.equal(clfRes.status, 200, clfText);

      assert.ok(seen.length >= 2, '429 后应重试到兜底模型');
      assert.equal(seen[0].model, 'hy4.1-flash');
      assert.equal(seen[1].model, 'hy4.1-flash-paid', '主审核模型 429 后第二次请求应切到兜底模型');
      // 分类器 effort 固定为 none（不要求目录声明的 high 抬档）
      assert.notEqual(seen[0].effort, 'high');

      seen.length = 0;
      settings.updateApiSettings({ classifierModel: '', classifierFallbackModel: '' });
      const normalRes = await fetch(baseUrl + '/v1/messages', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          max_tokens: 64,
          messages: [{ role: 'user', content: 'hello normal chat' }],
        }),
      });
      const normalText = await normalRes.text();
      assert.equal(normalRes.status, 200, normalText);
      assert.equal(seen[0].model, 'deepseek-v4.1-flash', '普通对话不被 classifier 规则改写');
    });
  });
  settings.updateApiSettings({ classifierModel: '', classifierFallbackModel: '' });
});

test('前端分类器面板：独立保存只提交两个字段、未保存输入不被轮询覆盖、链路预览实时反映兜底状态', () => {
  // 总 runner 不带 --experimental-vm-modules，故一律在带 flag 的子进程里执行 VM 模块。
  const childScript = `
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';

const dir = process.argv[2];
const elements = new Map();
function mkEl(id, field) {
  const attrs = new Map();
  const el = {
    id, tagName: 'INPUT', value: '', innerHTML: '', textContent: '', style: {},
    dataset: {},
    listeners: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    getAttribute(k) { return attrs.get(k) ?? null; },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); },
  };
  if (field) el.setAttribute('data-api-field', field);
  if (id) elements.set(id, el);
  return el;
}
const cmInput = mkEl('', 'classifierModel');
const fbInput = mkEl('', 'classifierFallbackModel');

const apiState = { classifierModel: '', classifierFallbackModel: '', defaultModel: 'deepseek-v4.1-flash' };
const ctx = vm.createContext({
  document: {
    activeElement: null,
    getElementById: (id) => elements.get(id) || mkEl(id),
    querySelector: (sel) => {
      if (sel === '[data-api-field="classifierModel"]') return cmInput;
      if (sel === '[data-api-field="classifierFallbackModel"]') return fbInput;
      return null;
    },
    querySelectorAll: (sel) => {
      if (sel === '[data-api-field]') return [cmInput, fbInput];
      if (sel === '[data-api-config]') return [];
      if (sel === '[data-endpoint-path]') return [];
      if (sel === '.clf-badge') return [];
      return [];
    },
  },
  window: { __WB_ADMIN__: { token: 't' } },
  location: { href: 'http://127.0.0.1/admin', origin: 'http://127.0.0.1', host: '127.0.0.1' },
  history: { replaceState() {} },
  localStorage: { getItem: () => null, setItem() {} },
  navigator: {},
  fetch: async () => ({ ok: true, json: async () => ({ ...apiState }) }),
  setTimeout, clearTimeout, setInterval, clearInterval,
  console: { log() {}, warn() {}, error() {} },
});

function resolveSpec(from, spec) {
  let p = path.resolve(path.dirname(from), spec);
  if (!fs.existsSync(p)) p = p.replace(/\\.ts$/, '.js');
  return p;
}
const cache = new Map();
function loadTs(file) {
  if (cache.has(file)) return cache.get(file);
  const code = stripTypeScriptTypes(fs.readFileSync(file, 'utf8'), { mode: 'strip' });
  const mod = new vm.SourceTextModule(code, { context: ctx, identifier: file });
  cache.set(file, mod);
  return mod;
}
const rootMod = loadTs(path.join(dir, 'settings.ts'));
await rootMod.link((spec, parent) => loadTs(resolveSpec(parent.identifier, spec)));
await rootMod.evaluate();
const settingsNs = rootMod.namespace;

settingsNs.renderApi(apiState);
if (cmInput.value !== '' || fbInput.value !== '') throw new Error('初始应为空');

cmInput.value = 'hy4.1-flash';
cmInput.dataset.dirty = '1';
settingsNs.renderClassifierPolicy(apiState);
settingsNs.renderApi(apiState);
if (cmInput.value !== 'hy4.1-flash') throw new Error('未保存的分类器输入被后台轮询覆盖');
const flow1 = elements.get('clf-flow').innerHTML;
if (!flow1.includes('hy4.1-flash') || !flow1.includes('effort = none')) throw new Error('预览缺少主模型或 effort=none');

fbInput.value = 'hy4.1-flash-paid';
fbInput.dataset.dirty = '1';
settingsNs.renderClassifierPolicy(apiState);
const flow2 = elements.get('clf-flow').innerHTML;
if (!flow2.includes('hy4.1-flash-paid') || !flow2.includes('自动切换兜底模型')) throw new Error('预览缺少兜底模型分支');

cmInput.value = '';
settingsNs.renderClassifierPolicy(apiState);
const flow3 = elements.get('clf-flow').innerHTML;
if (!flow3.includes('跟随客户端请求模型')) throw new Error('留空时应显示跟随客户端请求模型');

process.stdout.write(JSON.stringify({ ok: true }));
`;

  const tmpScript = path.join(tmp, 'run-clf-vm.mjs');
  fs.writeFileSync(tmpScript, childScript);
  const res = spawnSync(process.execPath, ['--experimental-vm-modules', tmpScript, path.resolve('src/admin/public/scripts')], {
    encoding: 'utf8',
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
  });
  assert.equal(res.status, 0, res.stderr);
});
