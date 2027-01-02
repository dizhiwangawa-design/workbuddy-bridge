import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-login-sms-api-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');
process.env.WB_ADMIN_TOKEN = 'sms-api-admin-token';
process.env.WB_ALLOW_PRIVATE_UPSTREAM = '1';

const paths = await import('../../src/paths.js');
const accounts = await import('../../src/accounts.js');
const auth = await import('../../src/auth-store.js');
const { startHttpServer } = await import('../../src/http.js');

const ACCESS_MARK = 'access-sms-secret-TOKEN-001';
const REFRESH_MARK = 'refresh-sms-secret-TOKEN-001';

function fakeJwt(sub = 'uid-sms-api', name = 'smsuser') {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, preferred_username: name, iss: 'https://www.workbuddy.cn/auth', exp: Math.floor(Date.now() / 1000) + 7200 })}.sig`;
}

after(async () => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function withUpstream(handler, fn) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://127.0.0.1');
    calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body: raw ? JSON.parse(raw) : null });
    const out = handler({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body: raw ? JSON.parse(raw) : null });
    res.writeHead(out.status || 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out.body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const cfg = paths.loadConfig();
  cfg.apiCompat = { ...cfg.apiCompat, upstreamBaseUrl: baseUrl, loginBaseUrl: baseUrl, checkinBaseUrl: baseUrl };
  paths.saveConfig(cfg);
  try {
    return await fn(baseUrl, calls);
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

function call(baseUrl, pathname, { method = 'POST', token = process.env.WB_ADMIN_TOKEN, body } = {}) {
  const headers = {};
  if (token !== null) headers['x-wb-token'] = token;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return fetch(baseUrl + pathname, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}

test('短信登录 REST：鉴权、方法限制与必填字段校验', async () => {
  await withUpstream(() => ({ body: { session_state: 'should-not-be-called' } }), async (_upBase, calls) => {
    await withServer(async (baseUrl) => {
      for (const p of ['/api/login/sms/start', '/api/login/sms/send', '/api/login/sms/verify']) {
        const noAuth = await call(baseUrl, p, { token: null, body: {} });
        assert.equal(noAuth.status, 401, `${p} 无令牌应 401`);
        const badAuth = await call(baseUrl, p, { token: 'wrong-token', body: {} });
        assert.equal(badAuth.status, 401, `${p} 错令牌应 401`);

        const getResp = await call(baseUrl, p, { method: 'GET' });
        assert.equal(getResp.status, 405, `${p} GET 应 405`);
      }
      assert.equal(calls.length, 0, '鉴权/方法不通过时不应请求上游');

      const noState = await call(baseUrl, '/api/login/sms/send', { body: { phone: '13800138000' } });
      assert.equal(noState.status, 400);
      assert.equal((await noState.json()).ok, false);

      const noPhone = await call(baseUrl, '/api/login/sms/send', { body: { sessionState: 'ss' } });
      assert.equal(noPhone.status, 400);

      const noCode = await call(baseUrl, '/api/login/sms/verify', { body: { sessionState: 'ss', phone: '13800138000' } });
      assert.equal(noCode.status, 400);
      assert.equal(calls.length, 0, '参数校验失败不应请求上游');
    });
  });
});

test('短信登录 REST：发码 ok / cooldown / captcha_required 透传上游状态与原因', async () => {
  let mode = 'ok';
  await withUpstream(({ path, body }) => {
    if (path === '/auth-v2/realms/copilot/signin/phone/login') {
      return { body: { session_state: 'ss-send-1' } };
    }
    if (path === '/auth-v2/realms/copilot/signin/phone/sms') {
      assert.equal(body.session_state, 'ss-send-1');
      assert.match(body.phone, /^\+86/, '应规范化为带 + 区号的手机号');
      if (mode === 'captcha') return { body: { status: 'captcha_required', captcha_appid: '189000123' } };
      if (mode === 'cooldown') return { body: { status: 'cooldown', retry_after: 42 } };
      if (mode === 'upstream_fail') return { status: 429, body: { msg: '发送太频繁' } };
      return { body: { status: 'ok' } };
    }
    return { status: 404, body: { msg: 'not found' } };
  }, async (_upBase, calls) => {
    await withServer(async (baseUrl) => {
      const started = await (await call(baseUrl, '/api/login/sms/start', { body: {} })).json();
      assert.equal(started.ok, true);
      assert.equal(started.sessionState, 'ss-send-1');

      const okRes = await call(baseUrl, '/api/login/sms/send', { body: { sessionState: 'ss-send-1', phone: '13800138000' } });
      const okJson = await okRes.json();
      assert.equal(okRes.status, 200);
      assert.equal(okJson.status, 'ok');

      mode = 'captcha';
      const capJson = await (await call(baseUrl, '/api/login/sms/send', { body: { sessionState: 'ss-send-1', phone: '13800138000' } })).json();
      assert.equal(capJson.status, 'captcha_required');
      assert.equal(capJson.captchaAppId, '189000123');

      mode = 'cooldown';
      const coolJson = await (await call(baseUrl, '/api/login/sms/send', { body: { sessionState: 'ss-send-1', phone: '13800138000' } })).json();
      assert.equal(coolJson.status, 'cooldown');
      assert.equal(coolJson.retryAfter, 42);

      mode = 'upstream_fail';
      const failRes = await call(baseUrl, '/api/login/sms/send', { body: { sessionState: 'ss-send-1', phone: '13800138000' } });
      assert.equal(failRes.status, 429, '上游 4xx 状态码应透传给管理页');
      const failJson = await failRes.json();
      assert.equal(failJson.ok, false);
      assert.ok(failJson.error.includes('发送太频繁'));

      assert.ok(calls.filter((c) => c.path.endsWith('/phone/sms')).length === 4);
    });
  });
});

test('短信登录 REST：confirm_bind 自动确认、0600 凭证落盘、响应不泄露 token', async () => {
  const jwt = fakeJwt('uid-bind-1', 'binduser');
  await withUpstream(({ path, query }) => {
    if (path === '/auth-v2/realms/copilot/signin/phone/verify') {
      return { body: { status: 'confirm_bind', confirm_token: 'confirm-tok-xyz' } };
    }
    if (path === '/auth-v2/realms/copilot/signin/phone/confirm') {
      return { body: { status: 'ready_to_login', ticket: 'ticket-bind-001' } };
    }
    if (path === '/auth-v2/realms/copilot/signin/finalize') {
      assert.equal(query.ticket, 'ticket-bind-001');
      return { body: { code: 0, data: { access_token: jwt, refresh_token: REFRESH_MARK, expires_in: 7200, refresh_expires_in: 86400 } } };
    }
    if (path === '/v2/plugin/accounts') {
      return { body: { code: 0, data: { allAccounts: [{ uid: 'uid-bind-1', nickname: '绑定测试号', type: 'personal' }] } } };
    }
    if (path === '/billing/meter/get-user-resource-summary') {
      return { body: { code: 0, msg: 'OK', data: { Packages: [{ CycleRemainCapacity: 88, CycleTotalCapacity: 100, CycleUsedCapacity: 12 }] } } };
    }
    return { status: 404, body: { msg: 'unexpected ' + path } };
  }, async (_upBase, calls) => {
    await withServer(async (baseUrl) => {
      const res = await call(baseUrl, '/api/login/sms/verify', {
        body: { account: 'sms-bound', sessionState: 'ss-bind', phone: '13800138000', code: '654321' },
      });
      const rawText = await res.text();
      assert.equal(res.status, 200, rawText);
      const json = JSON.parse(rawText);
      assert.equal(json.ok, true);
      assert.equal(json.account, 'sms-bound');
      assert.ok(!rawText.includes(ACCESS_MARK) && !rawText.includes(REFRESH_MARK) && !rawText.includes(jwt), 'HTTP 响应不得回显 access/refresh token');

      assert.ok(calls.some((c) => c.path.endsWith('/phone/confirm') && c.body.confirm_token === 'confirm-tok-xyz'), 'confirm_bind 应自动调 confirm');

      const file = path.join(accounts.accountAuthDir('sms-bound'), 'Tencent-Cloud.coding-copilot.info');
      assert.ok(fs.existsSync(file), '凭证文件已写入');
      assert.equal((fs.statSync(file).mode & 0o777), 0o600, '凭证权限必须是 0600');
      const cred = auth.readAccountCredentials('sms-bound');
      assert.equal(cred.ok, true);
      assert.equal(cred.accessToken, jwt);
      assert.equal(cred.refreshToken, REFRESH_MARK);
      assert.equal(cred.uid, 'uid-bind-1');
    });
  });
});

test('短信登录 REST：OneID / 未注册 / 未知状态返回可读错误且不写凭证', async () => {
  let verifyStatus = 'oneid_required';
  await withUpstream(({ path }) => {
    if (path === '/auth-v2/realms/copilot/signin/phone/verify') {
      if (verifyStatus === 'account_unavailable') return { body: { status: 'account_unavailable', reason: '账号被冻结' } };
      return { body: { status: verifyStatus } };
    }
    return { status: 500, body: { msg: 'should not continue after verify failure' } };
  }, async () => {
    await withServer(async (baseUrl) => {
      const oneid = await (await call(baseUrl, '/api/login/sms/verify', {
        body: { account: 'sms-oneid', sessionState: 'ss-oneid', phone: '13800138000', code: '111111' },
      })).json();
      assert.equal(oneid.ok, false);
      assert.ok(oneid.error.includes('OneID') || oneid.error.includes('企业微信'));

      verifyStatus = 'register_required';
      const reg = await (await call(baseUrl, '/api/login/sms/verify', {
        body: { account: 'sms-reg', sessionState: 'ss-reg', phone: '13800138000', code: '111111' },
      })).json();
      assert.equal(reg.ok, false);
      assert.ok(reg.error.includes('尚未注册'));

      verifyStatus = 'account_unavailable';
      const unavail = await (await call(baseUrl, '/api/login/sms/verify', {
        body: { account: 'sms-unavail', sessionState: 'ss-u', phone: '13800138000', code: '111111' },
      })).json();
      assert.equal(unavail.ok, false);
      assert.ok(unavail.error.includes('账号被冻结'));

      for (const name of ['sms-oneid', 'sms-reg', 'sms-unavail']) {
        assert.equal(fs.existsSync(path.join(accounts.accountAuthDir(name), 'Tencent-Cloud.coding-copilot.info')), false);
      }
    });
  });
});
