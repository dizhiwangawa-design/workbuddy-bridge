import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-checkin-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');
// 假上游就起在 127.0.0.1，必须显式放行内网地址（生产默认禁止，见 api-settings）
process.env.WB_ALLOW_PRIVATE_UPSTREAM = '1';

const accounts = await import('../../src/accounts.js');
const checkin = await import('../../src/checkin/index.ts');

const STATUS_PATH = '/v2/billing/meter/checkin-activity-status';
const CLAIM_PATH = '/v2/billing/meter/daily-checkin';
const REFRESH_PATH = '/v2/plugin/auth/token/refresh';

/** 造一份与真实 .info 同形的凭据文件（字段名不能自创，auth-store 按原名读）。 */
function writeCredential(name, { accountType, domain } = {}) {
  accounts.ensureAccount(name);
  const dir = accounts.accountAuthDir(name);
  fs.mkdirSync(dir, { recursive: true });
  const doc = {
    account: { uid: 'uid-' + name, nickname: name, type: accountType || 'personal' },
    auth: {
      accessToken: 'access-' + name,
      refreshToken: 'refresh-' + name,
      expiresAt: 2000000000,
      refreshExpiresAt: 2100000000,
      domain: domain || 'www.codebuddy.cn',
    },
    accounts: [],
  };
  fs.writeFileSync(path.join(dir, 'fixture.info'), JSON.stringify(doc), { mode: 0o600 });
}

/** 假上游：按 pathname 分发，并把每次请求（含已消费的 token 头）记进 seen。 */
async function withUpstream(handlers, fn) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      seen.push({ path: url.pathname, headers: req.headers, body });
      const handler = handlers[url.pathname];
      const reply = handler ? handler(seen) : { status: 404, body: {} };
      if (reply.abort) {
        req.socket.destroy(); // 模拟网络层中断
        return;
      }
      res.writeHead(reply.status || 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.body || {}));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  try {
    return await fn(baseUrl, seen);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function statusBody(data = {}) {
  return {
    status: 200,
    body: {
      code: 0, msg: 'OK', requestId: 'r',
      data: {
        active: true, today_checked_in: false, streak_days: 3,
        daily_credit: 100, today_credit: 100, total_credits: 300,
        checkin_dates: ['2026-12-01'], start_time: '2026-12-01', end_time: '2026-12-31',
        theme_name: 'T', activity_name: 'A', claim_button_text: '领取',
        // 实测多出来的字段：缺失/存在都不能让映射崩
        cumulative_days: 5, week_checkin_days: 2,
        ...data,
      },
    },
  };
}

const creditBody = (credit = 100, streak = 4) => ({
  status: 200,
  body: { code: 0, msg: 'ok', data: { credit, streak_days: streak, is_streak_day: false } },
});

test('状态查询成功时字段被正确映射', async () => {
  writeCredential('st-a');
  await withUpstream({ [STATUS_PATH]: () => statusBody() }, async (baseUrl, seen) => {
    const got = await checkin.checkinForAccount('st-a', { baseUrl, claim: false });
    assert.equal(got.ok, true);
    assert.equal(got.outcome, 'preview', '只查状态不能说成已领取');
    assert.equal(got.status.active, true);
    assert.equal(got.status.todayCheckedIn, false);
    assert.equal(got.status.streakDays, 3);
    assert.equal(got.status.dailyCredit, 100);
    assert.equal(got.status.totalCredits, 300);
    // 请求头必须带 uid 与 domain：漏了 domain 在自定义域账号上会被判成未授权
    assert.equal(seen[0].headers['x-user-id'], 'uid-st-a');
    assert.equal(seen[0].headers['x-domain'], 'www.codebuddy.cn');
    assert.equal(seen[0].body, '{}', '请求体固定空对象');
  });
});

test('领取成功返回 claimed 与本次到账积分', async () => {
  writeCredential('cl-a');
  await withUpstream({
    [STATUS_PATH]: () => statusBody(),
    [CLAIM_PATH]: () => creditBody(100, 4),
  }, async (baseUrl) => {
    const got = await checkin.checkinForAccount('cl-a', { baseUrl });
    assert.equal(got.ok, true);
    assert.equal(got.outcome, 'claimed');
    assert.equal(got.credit, 100);
    assert.equal(got.streakDays, 4);
    assert.equal(got.status.todayCheckedIn, true, '领取成功后本地状态应乐观合并为已签');
  });
});

test('业务码 1001 视为今日已领，不是失败', async () => {
  writeCredential('al-a');
  await withUpstream({
    [STATUS_PATH]: () => statusBody(),
    [CLAIM_PATH]: () => ({ status: 200, body: { code: 1001, msg: 'already claimed', requestId: 'r' } }),
  }, async (baseUrl) => {
    const got = await checkin.checkinForAccount('al-a', { baseUrl });
    assert.equal(got.outcome, 'already_claimed');
    assert.equal(got.ok, true, '已领不该被当成失败，否则看板会把正常账号标红');
    assert.equal(got.code, 1001);
  });
});

test('线上实测形态：HTTP 400 + code 10001 也视为今日已领', async () => {
  // 规格文档写的是 1001，但真实响应是 HTTP 400 / code 10001
  // 「今天已签到，请明天再来」。已签到是正常终态，不能因为 HTTP 400 就被判成失败。
  writeCredential('ac-a');
  await withUpstream({
    [STATUS_PATH]: () => statusBody(),
    [CLAIM_PATH]: () => ({ status: 400, body: { code: 10001, msg: '今天已签到，请明天再来' } }),
  }, async (baseUrl) => {
    const got = await checkin.checkinForAccount('ac-a', { baseUrl });
    assert.equal(got.outcome, 'already_claimed');
    assert.equal(got.ok, true, '已签到是正常终态，不是失败');
    assert.equal(got.code, 10001);
  });
});

test('业务码 1002 与 1003 映射为对应失败状态', async () => {
  writeCredential('ne-a');
  await withUpstream({
    [STATUS_PATH]: () => statusBody(),
    [CLAIM_PATH]: () => ({ status: 200, body: { code: 1002, msg: 'not eligible' } }),
  }, async (baseUrl) => {
    const got = await checkin.checkinForAccount('ne-a', { baseUrl });
    assert.equal(got.ok, false);
    assert.equal(got.outcome, 'not_eligible');
  });

  writeCredential('ee-a');
  await withUpstream({
    [STATUS_PATH]: () => statusBody(),
    [CLAIM_PATH]: () => ({ status: 200, body: { code: 1003, msg: 'event ended' } }),
  }, async (baseUrl) => {
    const got = await checkin.checkinForAccount('ee-a', { baseUrl });
    assert.equal(got.ok, false);
    assert.equal(got.outcome, 'event_ended');
  });
});

test('401 只刷新一次并重试一次（请求头序判定）', async () => {
  writeCredential('rf-b');
  let refreshCount = 0;
  const seenTokens = [];
  const refreshClient = {
    async refresh() { refreshCount += 1; return { accessToken: 'refreshed-rf-b', expiresIn: 3600 }; },
  };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const token = String(req.headers.authorization || '');
      if (url.pathname === STATUS_PATH) seenTokens.push(token);
      const reply = token === 'Bearer access-rf-b'
        ? { status: 401, body: { code: 401, msg: 'expired' } }
        : statusBody();
      res.writeHead(reply.status || 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.body || {}));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  try {
    const got = await checkin.checkinForAccount('rf-b', { baseUrl, claim: false, refreshClient });
    assert.equal(refreshCount, 1, '刷新只允许一次，实际 ' + refreshCount + ' 次');
    assert.equal(seenTokens.length, 2, '刷新后只重试一次，实际 ' + seenTokens.length + ' 次');
    assert.equal(seenTokens[0], 'Bearer access-rf-b');
    assert.equal(seenTokens[1], 'Bearer refreshed-rf-b', '重试必须带刷新后的 token');
    assert.equal(got.ok, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('刷新也失败时收敛为 auth_required，不再尝试第二次', async () => {
  writeCredential('rf-c');
  let refreshCount = 0;
  const refreshClient = {
    async refresh() { refreshCount += 1; throw new Error('refresh rejected'); },
  };
  const server = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 401, msg: 'expired' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  try {
    const got = await checkin.checkinForAccount('rf-c', { baseUrl, refreshClient });
    assert.equal(got.outcome, 'auth_required');
    assert.equal(refreshCount, 1, '刷新失败后不得反复刷新');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('企业账号不发请求，直接判为不支持', async () => {
  writeCredential('ent-a', { accountType: 'enterprise' });
  await withUpstream({}, async (baseUrl, seen) => {
    const got = await checkin.checkinForAccount('ent-a', { baseUrl });
    assert.equal(got.outcome, 'unsupported_account');
    assert.equal(seen.length, 0, '企业账号在客户端就没有签到入口，不该发请求');
  });
});

test('单账号失败不影响同批其他账号，且结果不含任何 token', async () => {
  writeCredential('ok-a');
  writeCredential('bad-a');
  writeCredential('ok-b');
  await withUpstream({
    [STATUS_PATH]: (seen) => {
      const last = seen[seen.length - 1];
      if (last.headers.authorization === 'Bearer access-bad-a') return { abort: true };
      return statusBody();
    },
    [CLAIM_PATH]: () => creditBody(100, 2),
  }, async (baseUrl) => {
    const run = await checkin.runCheckin({
      accounts: ['ok-a', 'bad-a', 'ok-b'],
      concurrency: 2,
      baseUrl,
    });
    assert.equal(run.summary.total, 3);
    assert.equal(run.accounts.filter((a) => a.ok).length, 2, '两个好号必须仍然成功');
    assert.equal(run.summary.claimed, 2);
    assert.equal(run.summary.credit, 200);

    const serialized = JSON.stringify(run);
    assert.equal(serialized.includes('access-'), false, '结果里不得出现 token');
    assert.equal(serialized.includes('refresh-'), false, '结果里不得出现 refresh token');
  });
});

test('已签到的账号不会再发领取请求', async () => {
  writeCredential('done-a');
  await withUpstream({
    [STATUS_PATH]: () => statusBody({ today_checked_in: true }),
    [CLAIM_PATH]: () => creditBody(),
  }, async (baseUrl, seen) => {
    const got = await checkin.checkinForAccount('done-a', { baseUrl });
    assert.equal(got.outcome, 'already_claimed');
    assert.equal(got.ok, true);
    assert.equal(seen.filter((s) => s.path === CLAIM_PATH).length, 0, '已知已签就不该再打领取接口');
  });
});

test('只查状态（claim:false）必须报 preview 而不是 claimed', async () => {
  // 这是一个真实踩过的坑：dry-run 曾显示「已领取」，看板上就是一句假话
  writeCredential('pv-a');
  await withUpstream({
    [STATUS_PATH]: () => statusBody(),
    [CLAIM_PATH]: () => creditBody(),
  }, async (baseUrl, seen) => {
    const got = await checkin.checkinForAccount('pv-a', { baseUrl, claim: false });
    assert.equal(got.outcome, 'preview');
    assert.equal(got.ok, true, '只查状态本身不是失败');
    assert.equal(seen.filter((s) => s.path === CLAIM_PATH).length, 0, '不得调用领取接口');
  });
});

test('活动未开放时判为 inactive 且不领取', async () => {
  writeCredential('off-a');
  await withUpstream({
    [STATUS_PATH]: () => statusBody({ active: false }),
    [CLAIM_PATH]: () => creditBody(),
  }, async (baseUrl, seen) => {
    const got = await checkin.checkinForAccount('off-a', { baseUrl });
    assert.equal(got.outcome, 'inactive');
    assert.equal(got.ok, false);
    assert.equal(seen.filter((s) => s.path === CLAIM_PATH).length, 0);
  });
});
