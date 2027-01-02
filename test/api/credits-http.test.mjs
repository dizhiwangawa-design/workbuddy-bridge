import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-credits-http-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');
process.env.WB_ADMIN_TOKEN = 'credits-admin-token';
process.env.WB_ALLOW_PRIVATE_UPSTREAM = '1';

const accounts = await import('../../src/accounts.js');
const settings = await import('../../src/api-settings.js');
const { startHttpServer } = await import('../../src/http.js');

function writeCredential(name) {
  accounts.ensureAccount(name);
  const dir = accounts.accountAuthDir(name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'fixture.info'), JSON.stringify({
    account: { uid: 'uid-' + name, nickname: name, type: 'personal' },
    auth: {
      accessToken: 'access-' + name,
      refreshToken: 'refresh-' + name,
      expiresAt: 2000000000,
      refreshExpiresAt: 2100000000,
      domain: 'www.codebuddy.cn',
    },
  }), { mode: 0o600 });
}

function ok(data) {
  return { status: 200, body: { code: 0, msg: 'OK', data } };
}

async function withServer(fn) {
  const server = await startHttpServer({ port: 0, host: '127.0.0.1' });
  try {
    return await fn('http://127.0.0.1:' + server.port);
  } finally {
    await server.close({ graceMs: 500 });
  }
}

function adminFetch(baseUrl, pathname, options = {}) {
  return fetch(baseUrl + pathname, {
    ...options,
    headers: {
      'content-type': 'application/json',
      'x-wb-token': 'credits-admin-token',
      ...(options.headers || {}),
    },
  });
}

async function withUpstream(fn) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
      calls.push({ pathname, token: req.headers.authorization, body: raw });
      const response = pathname === '/billing/meter/get-user-resource-summary'
        ? ok({
            Packages: [{ CycleRemainCapacity: 9, CycleTotalCapacity: 10, CycleUsedCapacity: 1 }],
            IsPaidUser: false,
            SubscriptionPackageName: '个人版',
          })
        : ok({ Accounts: [] });
      res.writeHead(response.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(response.body));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  settings.updateApiSettings({ checkinBaseUrl: baseUrl });
  try {
    return await fn(baseUrl, calls);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('管理积分 API 要求管理令牌，拒绝非 GET，并返回完整快照字段', async () => {
  writeCredential('http-good');
  await withUpstream(async (upstreamBase, calls) => {
    await withServer(async (baseUrl) => {
      const denied = await fetch(baseUrl + '/api/credits');
      assert.equal(denied.status, 401);

      const wrongMethod = await adminFetch(baseUrl, '/api/credits', { method: 'POST', body: '{}' });
      assert.equal(wrongMethod.status, 405);

      const response = await adminFetch(baseUrl, '/api/credits?refresh=1');
      assert.equal(response.status, 200);
      const snapshot = await response.json();
      assert.equal(snapshot.ok, true);
      assert.equal(snapshot.total, 9);
      assert.equal(snapshot.complete, true);
      assert.equal(snapshot.autoDisableOnZero, false);
      assert.ok(snapshot.updatedAt > 0);
      assert.ok(Array.isArray(snapshot.accounts));
      assert.ok(calls.length >= 2);
      const statsResponse = await adminFetch(baseUrl, '/api/stats?range=today');
      assert.equal(statsResponse.status, 200);
      const stats = await statsResponse.json();
      assert.equal(stats.ok, true);
      assert.equal(stats.creditUsage.available, true, '积分刷新后统计接口应看到历史点');
      assert.equal(stats.creditUsage.refreshes >= 1, true);
      assert.equal(typeof stats.creditUsage.accounts['http-good'], 'object');
      const serialized = JSON.stringify(snapshot);
      assert.equal(serialized.includes('access-http-good'), false, '凭据 token 不能进入 API 响应');
      assert.equal(serialized.includes('refresh-http-good'), false, 'refresh token 不能进入 API 响应');
      assert.equal(upstreamBase.startsWith('http://127.0.0.1:'), true);
    });
  });
});

test('管理页不再包含 API 等价费用换算或价格提示，页脚说明官方积分口径', async () => {
  await withServer(async (baseUrl) => {
    const response = await adminFetch(baseUrl, '/admin');
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.doesNotMatch(html, /API 等价/);
    assert.doesNotMatch(html, /WB_PRICE_IN|WB_PRICE_OUT|WB_USD_CNY|PRICE_TIP/);
    assert.match(html, /官方积分每 30 秒刷新/);
    assert.match(html, /总积分只累加查询成功且可量化的官方余额/);
    assert.match(html, /查询失败或未知显示失败\/<b>—<\/b>/);
    assert.match(html, /不做费用换算/);
    assert.match(html, /零积分自动停用能力默认关闭，页面不提供开关/);
  });
});

test('上游查询失败时快照明确失败，不把总积分伪装成 0', async () => {
  writeCredential('http-fail');
  const failing = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 500, msg: 'upstream unavailable' }));
    });
  });
  await new Promise((resolve) => failing.listen(0, '127.0.0.1', resolve));
  settings.updateApiSettings({ creditsBaseUrl: 'http://127.0.0.1:' + failing.address().port });
  try {
    await withServer(async (baseUrl) => {
      const response = await adminFetch(baseUrl, '/api/credits?refresh=1');
      assert.equal(response.status, 200);
      const snapshot = await response.json();
      assert.equal(snapshot.ok, true);
      assert.equal(snapshot.total, null, '失败账号不能按 0 分汇总');
      assert.equal(snapshot.ttlMs, 30000);
      assert.equal(snapshot.autoDisableOnZero, false);
      assert.equal(snapshot.complete, false);
      assert.ok(snapshot.accounts.some((item) => item.account === 'http-fail' && item.ok === false));
      assert.equal(snapshot.accounts.find((item) => item.account === 'http-fail').usageLeft, null);
      assert.equal(JSON.stringify(snapshot).includes('access-http-fail'), false);
    });
  } finally {
    await new Promise((resolve) => failing.close(resolve));
  }
});
