import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-login-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');
process.env.WB_ALLOW_PRIVATE_UPSTREAM = '1';

const paths = await import('../../src/paths.js');
const accounts = await import('../../src/accounts.js');
const auth = await import('../../src/auth-store.js');
const login = await import('../../src/login/index.ts');
const servers = new Set();

after(async () => {
  for (const server of servers) await server.close();
});

function pointConfig(baseUrl) {
  const cfg = paths.loadConfig();
  cfg.apiCompat = {
    ...cfg.apiCompat,
    upstreamBaseUrl: baseUrl,
    checkinBaseUrl: baseUrl,
    loginBaseUrl: baseUrl,
  };
  paths.saveConfig(cfg);
}

function fakeJwt({
  sub = 'uid-1',
  exp = Math.floor(Date.now() / 1000) + 3600,
  iss = 'https://www.codebuddy.cn/auth/realms/copilot',
} = {}) {
  const encode = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode({ sub, exp, iss })}.sig`;
}

async function createUpstream(routes) {
  const calls = [];
  const counts = new Map();
  const server = http.createServer(async (req, res) => {
    let rawBody = '';
    for await (const chunk of req) rawBody += chunk;
    const url = new URL(req.url, 'http://127.0.0.1');
    const key = `${req.method} ${url.pathname}`;
    calls.push({
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      body: rawBody ? JSON.parse(rawBody) : null,
    });
    const handler = routes[key];
    if (!handler) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 404, msg: `no route ${key}` }));
      return;
    }
    const count = (counts.get(key) || 0) + 1;
    counts.set(key, count);
    const out = await handler({ url, req, body: rawBody ? JSON.parse(rawBody) : null, count });
    res.writeHead(out.status || 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out.body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  let closed = false;
  const handle = {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    close: () => {
      if (closed) return Promise.resolve();
      closed = true;
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(resolve));
    },
  };
  servers.add(handle);
  return handle;
}

function accountProfile(uid, nickname = '测试号') {
  return { code: 0, data: { allAccounts: [{ uid, nickname, type: 'personal', lastLogin: true }] } };
}

test('plugin handoff：轮询拿到 token 后写入账号隔离目录', async () => {
  const token = fakeJwt({ sub: 'uid-handoff' });
  const upstream = await createUpstream({
    'POST /v2/plugin/auth/state': () => ({
      body: {
        code: 0,
        data: {
          state: 'state-handoff',
          authUrl: 'https://copilot.tencent.com/login?platform=CLI&state=state-handoff',
        },
      },
    }),
    'GET /v2/plugin/auth/token': ({ count }) => ({
      body: count === 1
        ? { code: 11217, msg: 'waiting for scan' }
        : {
            code: 0,
            data: {
              accessToken: token,
              refreshToken: 'refresh-handoff',
              expiresIn: 7200,
              refreshExpiresIn: 86400,
            },
          },
    }),
    'GET /v2/plugin/accounts': () => ({ body: accountProfile('uid-handoff', '小A') }),
  });
  pointConfig(upstream.baseUrl);

  const session = await login.startLogin({
    account: 'handoff-a',
    site: 'cn',
    timeoutMs: 5000,
    pollIntervalMs: 20,
  });
  assert.equal(session.status, 'waiting_scan');
  assert.ok(session.url, '应拿到官方登录链接');
  assert.ok(session.url.includes('platform=CLI'), 'authUrl 应保留原查询串');
  assert.ok(session.url.includes('version=5.5.6'), '应补齐 version 参数');
  assert.ok(session.qrPath, '二维码路径应生成');
  const qrDeadline = Date.now() + 2000;
  while (!fs.existsSync(session.qrPath) && Date.now() < qrDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(fs.existsSync(session.qrPath), '二维码应落盘');

  const snap = await session.wait();
  assert.equal(snap.status, 'authorized');
  assert.equal(snap.error, null);
  assert.equal(login.latestSession()?.id, session.id);
  assert.ok(login.listSessions().some((item) => item.id === session.id));

  const stateCall = upstream.calls.find((call) => call.path === '/v2/plugin/auth/state');
  assert.equal(stateCall.headers['x-no-authorization'], 'true');
  assert.equal(stateCall.headers['x-product-version'], '5.5.6');
  assert.equal(stateCall.query.platform, 'workbuddy');
  const tokenCalls = upstream.calls.filter((call) => call.path === '/v2/plugin/auth/token');
  assert.ok(tokenCalls.length >= 2, '应至少经历一次 pending 再成功');
  assert.ok(tokenCalls.every((call) => call.query.state === 'state-handoff'));
  const accountsCall = upstream.calls.find((call) => call.path === '/v2/plugin/accounts');
  assert.equal(accountsCall.headers.authorization, `Bearer ${token}`);
  assert.equal(accountsCall.headers['x-domain'], '127.0.0.1');

  const found = auth.readAccountCredentials('handoff-a');
  assert.equal(found.ok, true);
  assert.equal(found.accessToken, token);
  assert.equal(found.refreshToken, 'refresh-handoff');
  assert.equal(found.uid, 'uid-handoff');
  assert.equal(found.filePath, path.join(accounts.accountAuthDir('handoff-a'), 'Tencent-Cloud.coding-copilot.info'));
  const doc = JSON.parse(fs.readFileSync(found.filePath, 'utf8'));
  assert.equal(doc.account.uid, 'uid-handoff');
  assert.equal(doc.account.nickname, '小A');
  assert.equal(doc.auth.domain, 'www.codebuddy.cn');
  assert.equal(typeof doc.auth.expiresAt, 'number');
  assert.equal(typeof doc.auth.refreshExpiresAt, 'number');
  assert.equal(Array.isArray(doc.accounts), true);
  assert.ok(accounts.getAccount('handoff-a').lastLoginAt, '登录成功后账号应记录 lastLoginAt');

  await upstream.close();
});

test('申请登录链接失败会进入 failed，且错误里不包含令牌', async () => {
  const upstream = await createUpstream({
    'POST /v2/plugin/auth/state': () => ({
      status: 401,
      body: { code: 401, msg: 'unauthorized' },
    }),
  });
  pointConfig(upstream.baseUrl);

  const session = await login.startLogin({ account: 'fail-a', timeoutMs: 1000, pollIntervalMs: 20 });
  assert.equal(session.status, 'failed');
  assert.ok(session.error && session.error.includes('申请登录链接失败'), '错误应说明失败阶段');
  assert.ok(session.error.includes('unauthorized'), '错误应带上服务端原因');
  assert.equal(JSON.stringify(session.snapshot()).includes('refresh-secret-value'), false);

  await upstream.close();
});

test('用户一直不授权时按超时结束并清理定时器', async () => {
  const upstream = await createUpstream({
    'POST /v2/plugin/auth/state': () => ({
      body: { code: 0, data: { state: 'state-timeout', authUrl: 'https://copilot.tencent.com/login?state=timeout' } },
    }),
    'GET /v2/plugin/auth/token': () => ({ body: { code: 11217, msg: 'waiting' } }),
  });
  pointConfig(upstream.baseUrl);

  const session = await login.startLogin({
    account: 'timeout-a',
    timeoutMs: 80,
    pollIntervalMs: 20,
  });
  const snap = await session.wait();
  assert.equal(snap.status, 'timeout');
  assert.equal(session.pollTimer, null);
  assert.equal(session.deadlineTimer, null);

  await upstream.close();
});

test('手机号验证码登录：校验通过后换 token 并写入凭证', async () => {
  const token = fakeJwt({ sub: 'uid-sms' });
  const upstream = await createUpstream({
    'GET /auth-v2/realms/copilot/signin/phone/login': () => ({ body: { session_state: 'sms-state-1' } }),
    'POST /auth-v2/realms/copilot/signin/phone/sms': () => ({ body: { status: 'ok' } }),
    'POST /auth-v2/realms/copilot/signin/phone/verify': () => ({
      body: { status: 'ready_to_login', ticket: 'ticket-1' },
    }),
    'GET /auth-v2/realms/copilot/signin/finalize': () => ({
      body: {
        data: {
          access_token: token,
          refresh_token: 'sms-refresh',
          expires_in: 3600,
          refresh_expires_in: 7200,
        },
      },
    }),
    'GET /v2/plugin/accounts': () => ({ body: accountProfile('uid-sms', '短信号') }),
  });
  pointConfig(upstream.baseUrl);

  const { sessionState } = await login.startSmsLogin();
  assert.equal(sessionState, 'sms-state-1');
  const sent = await login.sendSmsCode(sessionState, '13800138000');
  assert.equal(sent.status, 'ok');
  const result = await login.verifySmsLogin({
    account: 'sms-a',
    sessionState,
    phone: '13800138000',
    code: '123456',
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.account, 'sms-a');

  const loginCall = upstream.calls.find((call) => call.path.endsWith('/phone/login'));
  assert.equal(loginCall.query.platform, 'web');
  const sendCall = upstream.calls.find((call) => call.path.endsWith('/phone/sms'));
  assert.equal(sendCall.body.phone, '+8613800138000');
  assert.equal(sendCall.body.session_state, 'sms-state-1');
  const verifyCall = upstream.calls.find((call) => call.path.endsWith('/phone/verify'));
  assert.equal(verifyCall.body.sms_code, '123456');
  assert.equal(verifyCall.body.skip_enterprise, true);
  const finalizeCall = upstream.calls.find((call) => call.path.endsWith('/finalize'));
  assert.equal(finalizeCall.query.ticket, 'ticket-1');
  assert.equal(finalizeCall.query.response_type, 'token');
  assert.equal(finalizeCall.query.session_state, 'sms-state-1');

  const found = auth.readAccountCredentials('sms-a');
  assert.equal(found.ok, true);
  assert.equal(found.accessToken, token);
  assert.equal(found.refreshToken, 'sms-refresh');
  assert.equal(found.uid, 'uid-sms');

  await upstream.close();
});

test('手机号登录遇到 confirm_bind 会先确认再换 token', async () => {
  const token = fakeJwt({ sub: 'uid-sms-bind' });
  const upstream = await createUpstream({
    'GET /auth-v2/realms/copilot/signin/phone/login': () => ({ body: { session_state: 'sms-state-2' } }),
    'POST /auth-v2/realms/copilot/signin/phone/verify': () => ({
      body: { status: 'confirm_bind', confirm_token: 'confirm-1' },
    }),
    'POST /auth-v2/realms/copilot/signin/phone/confirm': () => ({
      body: { status: 'ready_to_login', ticket: 'ticket-bind' },
    }),
    'GET /auth-v2/realms/copilot/signin/finalize': () => ({
      body: { data: { access_token: token, refresh_token: 'bind-refresh', expires_in: 3600 } },
    }),
    'GET /v2/plugin/accounts': () => ({ body: accountProfile('uid-sms-bind') }),
  });
  pointConfig(upstream.baseUrl);

  const result = await login.verifySmsLogin({
    account: 'sms-bind',
    sessionState: 'sms-state-2',
    phone: '13800138001',
    code: '654321',
  });
  assert.equal(result.ok, true, result.error);
  const confirmCall = upstream.calls.find((call) => call.path.endsWith('/phone/confirm'));
  assert.equal(confirmCall.body.confirm_token, 'confirm-1');
  assert.equal(confirmCall.body.skip_enterprise, true);
  const finalizeCall = upstream.calls.find((call) => call.path.endsWith('/finalize'));
  assert.equal(finalizeCall.query.ticket, 'ticket-bind');
  assert.equal(auth.readAccountCredentials('sms-bind').ok, true);

  await upstream.close();
});

test('手机号登录的状态错误映射为可读提示', async () => {
  const upstream = await createUpstream({
    'GET /auth-v2/realms/copilot/signin/phone/login': () => ({ body: { session_state: 'sms-state-3' } }),
    'POST /auth-v2/realms/copilot/signin/phone/verify': () => ({ body: { status: 'oneid_required' } }),
  });
  pointConfig(upstream.baseUrl);
  const result = await login.verifySmsLogin({
    account: 'sms-oneid',
    sessionState: 'sms-state-3',
    phone: '13800138002',
    code: '000000',
  });
  assert.equal(result.ok, false);
  assert.ok(result.error.includes('OneID'), result.error);
  assert.equal(upstream.calls.some((call) => call.path.endsWith('/finalize')), false);
  await upstream.close();

  const captchaUpstream = await createUpstream({
    'POST /auth-v2/realms/copilot/signin/phone/sms': () => ({
      body: { status: 'captcha_required', captcha_appid: 'cap-1' },
    }),
  });
  pointConfig(captchaUpstream.baseUrl);
  const sent = await login.sendSmsCode('sms-state-3', '13800138002');
  assert.equal(sent.status, 'captcha_required');
  assert.equal(sent.captchaAppId, 'cap-1');
  await captchaUpstream.close();
});
