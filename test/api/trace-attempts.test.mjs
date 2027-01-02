import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-trace-attempts-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');
process.env.WB_ADMIN_TOKEN = 'trace-admin-token';
process.env.WB_ALLOW_PRIVATE_UPSTREAM = '1';

const accounts = await import('../../src/accounts.js');
const pool = await import('../../src/pool.js');
const settings = await import('../../src/api-settings.js');
const { startHttpServer } = await import('../../src/http.js');

const SECRET_TEXT = 'SUPER_SECRET_USER_MESSAGE_DO_NOT_PERSIST_9911';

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
      accessToken: token,
      refreshToken: 'rt-' + name,
      tokenType: 'Bearer',
      expiresAt: Date.now() + 3600_000,
      expiresIn: 3600,
      domain: 'www.codebuddy.cn',
    },
  }), { mode: 0o600 });
}

function sseResponse(res, text = 'ok') {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const frame = (delta, finish = null) => 'data: ' + JSON.stringify({
    id: 'chatcmpl-trace', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'deepseek-v4.1-flash',
    choices: [{ index: 0, delta, finish_reason: finish }],
  }) + '\n\n';
  res.write(frame({ role: 'assistant', content: '' }));
  res.write(frame({ content: text }));
  res.write(frame({}, 'stop'));
  res.end('data: ' + JSON.stringify({ id: 'chatcmpl-trace', choices: [], usage: { prompt_tokens: 200, completion_tokens: 12, total_tokens: 212, prompt_tokens_details: { cached_tokens: 80 } } }) + '\n\ndata: [DONE]\n\n');
}

async function withUpstream(fn) {
  const chatTokens = [];
  let rateLimitToken = 'tok-trace-rl';
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/v2/chat/completions') {
      const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      chatTokens.push(tok);
      if (tok === rateLimitToken) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '30' });
        res.end(JSON.stringify({ code: 429, msg: 'rate limited' }));
        return;
      }
      sseResponse(res, 'ok');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 0, msg: 'OK', data: { Packages: [] } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  settings.updateApiSettings({
    enabled: true, anthropic: true, openai: true, streaming: true, tools: true,
    upstreamBaseUrl: baseUrl, checkinBaseUrl: baseUrl, loginBaseUrl: baseUrl,
    defaultModel: 'deepseek-v4.1-flash', requireApiKey: false,
  });
  try {
    return await fn({ chatTokens, blockToken: (t) => { rateLimitToken = t; } });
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

test('换号重试在 stats.recentAttempts 中以同一 traceId 串起两次尝试，且 summary 不泄露正文或 Key', async () => {
  writeCredential('trace-rl', 'tok-trace-rl');
  writeCredential('trace-ok', 'tok-trace-ok');
  pool.updateAccount('trace-rl', { enabled: true, weight: 100 });
  pool.updateAccount('trace-ok', { enabled: true, weight: 1 });

  await withUpstream(async () => {
    await withServer(async (baseUrl) => {
      // 通过权重差确保第一次选到 trace-rl 的概率足够高；若偶发没选到则多打几次凑出一组换号
      let group = null;
      for (let round = 0; round < 8 && !group; round++) {
        pool.updateAccount('trace-rl', { weight: 1000 });
        pool.updateAccount('trace-ok', { weight: 1 });
        pool.resetCooldown('trace-rl');
        const r = await fetch(baseUrl + '/v1/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'deepseek-v4.1-flash',
            stream: true,
            messages: [{ role: 'system', content: 'be concise' }, { role: 'user', content: SECRET_TEXT }],
          }),
        });
        assert.equal(r.status, 200);
        await r.text();
        await new Promise((res) => setTimeout(res, 150));

        const st = await (await fetch(baseUrl + '/api/stats?range=today', {
          headers: { 'x-wb-token': process.env.WB_ADMIN_TOKEN },
        })).json();

        assert.equal(JSON.stringify(st).includes(SECRET_TEXT), false, 'stats 响应绝不能包含用户提示词正文');
        assert.equal(JSON.stringify(st).includes('tok-trace-ok'), false, 'stats 响应绝不能包含 accessToken');

        const byTrace = new Map();
        for (const e of st.recentAttempts || []) {
          if (!e.traceId) continue;
          if (!byTrace.has(e.traceId)) byTrace.set(e.traceId, []);
          byTrace.get(e.traceId).push(e);
        }
        for (const arr of byTrace.values()) {
          if (arr.length >= 2) {
            arr.sort((a, b) => a.seq - b.seq);
            group = arr;
            break;
          }
        }
      }
      assert.ok(group, '应至少观测到一组包含换号重试的多尝试 Trace');
      assert.equal(Number(group[0].ok), 0, '第一次尝试应记录失败');
      assert.equal(Number(group[group.length - 1].ok), 1, '最后一次尝试成功');
      assert.notEqual(group[0].account, group[group.length - 1].account, '两次尝试命中不同账号');
      assert.equal(group[group.length - 1].attempt, 2, '第二次结算 attempt 应为 2');
      const summary = group[group.length - 1].summary;
      assert.ok(summary && summary.messageCount === 2, '摘要记录消息条数');
      assert.ok(Array.isArray(summary.roles ? Object.keys(summary.roles) : []), '摘要带角色分布');
      assert.ok(!summary.promptChars || summary.promptChars < 100);
    });
  });
});

test('探测端点即使失败也保持脱敏契约字段（不抛内部堆栈或提示词）', async () => {
  settings.updateApiSettings({ enabled: true, anthropic: true, openai: true, tools: false });
  await withServer(async (baseUrl) => {
    const r = await fetch(baseUrl + '/api/api-compat/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wb-token': process.env.WB_ADMIN_TOKEN },
      body: JSON.stringify({ protocol: 'anthropic' }),
    });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.ok, false);
    assert.equal(j.protocol, 'anthropic');
    assert.equal(j.code, 'tools_disabled');
    assert.deepEqual(Object.keys(j).sort(), ['account', 'code', 'durationMs', 'ok', 'protocol']);
  });
});
