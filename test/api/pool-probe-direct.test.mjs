import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-probe-direct-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');
process.env.WB_ADMIN_TOKEN = 'probe-direct-token';
process.env.WB_ALLOW_PRIVATE_UPSTREAM = '1';
// 把 PATH 指向空目录并放一个必炸的假 codebuddy：若探测退回 CLI 路径会立刻 SPAWN_FAILED。
const emptyBin = path.join(tmp, 'empty-bin');
fs.mkdirSync(emptyBin, { recursive: true });
fs.writeFileSync(path.join(emptyBin, 'codebuddy'), '#!/bin/sh\necho "CLI MUST NOT RUN" >&2\nexit 99\n', { mode: 0o755 });
process.env.PATH = emptyBin;

const paths = await import('../../src/paths.js');
const accounts = await import('../../src/accounts.js');
const { startHttpServer } = await import('../../src/http.js');

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writeCredential(name, token) {
  accounts.ensureAccount(name);
  const dir = accounts.accountAuthDir(name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'Tencent-Cloud.coding-copilot.info'), JSON.stringify({
    account: { uid: 'uid-' + name, nickname: name, type: 'personal' },
    auth: {
      accessToken: token,
      refreshToken: 'rt-' + name,
      tokenType: 'Bearer',
      expiresAt: Date.now() + 3600_000,
      expiresIn: 3600,
      domain: 'www.codebuddy.cn',
    },
  }), { mode: 0o600 });
}

function writeSse(res, content = 'ok') {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const chunk = (delta, finish_reason = null) => 'data: ' + JSON.stringify({
    id: 'chatcmpl-probe',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'deepseek-v4.1-flash',
    choices: [{ index: 0, delta, finish_reason }],
  }) + '\n\n';
  res.write(chunk({ role: 'assistant', content: '' }));
  res.write(chunk({ content }));
  res.write(chunk({}, 'stop'));
  res.write('data: [DONE]\n\n');
  res.end();
}

async function withUpstream(fn) {
  const calls = [];
  let failTokens = new Set();
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://127.0.0.1');
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    calls.push({ path: url.pathname, token, body: raw ? JSON.parse(raw) : null });
    if (url.pathname === '/v2/chat/completions') {
      if (failTokens.has(token)) {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 429, msg: 'rate limited for this account' }));
        return;
      }
      writeSse(res, 'ok');
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 404, msg: 'not found' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const cfg = paths.loadConfig();
  cfg.apiCompat = {
    ...cfg.apiCompat,
    upstreamBaseUrl: baseUrl,
    checkinBaseUrl: baseUrl,
    loginBaseUrl: baseUrl,
    enabled: true,
    openai: true,
    anthropic: true,
    defaultModel: 'deepseek-v4.1-flash',
  };
  paths.saveConfig(cfg);
  try {
    return await fn({ calls, failTokensFor: (list) => { failTokens = new Set(list); } });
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

function testAccount(baseUrl, name) {
  return fetch(baseUrl + '/api/pool/' + encodeURIComponent(name) + '/action', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-wb-token': process.env.WB_ADMIN_TOKEN },
    body: JSON.stringify({ action: 'test' }),
  }).then((r) => r.json());
}

test('账号「测试」直连上游：不启动 codebuddy CLI、只打目标账号', async () => {
  writeCredential('probe-alpha', 'tok-alpha-direct');
  writeCredential('probe-beta', 'tok-beta-direct');
  await withUpstream(async (up) => {
    await withServer(async (baseUrl) => {
      const r = await testAccount(baseUrl, 'probe-alpha');
      assert.equal(r.ok, true);
      assert.equal(r.result.ok, true, JSON.stringify(r.result));
      assert.equal(r.result.direct, true);
      assert.equal(r.result.code, 'OK');
      assert.ok(r.message.includes('可用'));

      const chatCalls = up.calls.filter((c) => c.path === '/v2/chat/completions');
      assert.ok(chatCalls.length >= 1, '上游应收到聊天请求');
      assert.ok(chatCalls.every((c) => c.token === 'tok-alpha-direct'), '只允许使用目标账号 token');
      assert.ok(chatCalls.every((c) => c.token !== 'tok-beta-direct'), '绝不能调用到备用账号');
      assert.ok(chatCalls.every((c) => c.body && c.body.stream === true), 'upstream-client 走流式 SSE');
    });
  });
});

test('账号「测试」失败时不偷偷换号；未登录账号返回 AUTH_REQUIRED 且上游零调用', async () => {
  writeCredential('probe-limited', 'tok-limited-429');
  writeCredential('probe-healthy', 'tok-healthy-ok');
  accounts.ensureAccount('probe-nologin');
  await withUpstream(async (up) => {
    up.failTokensFor(['tok-limited-429']);
    await withServer(async (baseUrl) => {
      const limited = await testAccount(baseUrl, 'probe-limited');
      assert.equal(limited.ok, true, 'REST 外壳保持 ok:true，结果放 result');
      assert.equal(limited.result.ok, false, '目标账号 429 时应如实报失败，不能换健康号');
      assert.equal(limited.result.direct, true);
      assert.ok(limited.result.code, '失败应带错误码');
      assert.ok(!up.calls.some((c) => c.token === 'tok-healthy-ok'), '备用健康号不能被探测消耗');
      assert.ok(up.calls.every((c) => c.token === 'tok-limited-429'));

      const before = up.calls.length;
      const nologin = await testAccount(baseUrl, 'probe-nologin');
      assert.equal(nologin.result.ok, false);
      assert.equal(nologin.result.code, 'AUTH_REQUIRED');
      assert.equal(nologin.result.direct, true);
      assert.ok(nologin.result.error, '应给出可读原因');
      assert.equal(up.calls.length, before, '无凭证账号在预检阶段直接返回，不请求上游');

      const ghost = await testAccount(baseUrl, 'probe-not-exists-at-all');
      assert.equal(ghost.result.ok, false);
      assert.equal(ghost.result.code, 'AUTH_REQUIRED');
      assert.equal(up.calls.length, before);
    });
  });
});
