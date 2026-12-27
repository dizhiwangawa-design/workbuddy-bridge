import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-pool-lease-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');

const pool = await import('../../src/pool.js');
const accounts = await import('../../src/accounts.js');

function entry(name) {
  return pool.poolView().accounts.find((row) => row.name === name);
}

/** 建号并写一份隔离凭证：调度会先过 quickAuthCheck，没有凭证的号一律不可用。 */
function loginAccount(name) {
  accounts.ensureAccount(name);
  const dir = accounts.accountAuthDir(name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth_fixture.info'), JSON.stringify({
    account: { uid: `uid-${name}`, nickname: name },
    auth: {
      accessToken: `token-${name}`,
      refreshToken: `token-${name}-refresh`,
      expiresAt: Date.now() + 3_600_000,
      refreshExpiresAt: Date.now() + 7_200_000,
    },
    accounts: [],
  }), { mode: 0o600 });
}

test('租约：release 幂等，重复释放不重复记账', () => {
  loginAccount('lease-idem');
  pool.updateAccount('lease-idem', { maxConcurrency: 2 });

  const lease = pool.beginLease('lease-idem');
  assert.equal(lease.released, false);
  assert.equal(entry('lease-idem').inflight, 1);

  const result = { ok: true, durationMs: 5, meta: { usage: { input_tokens: 7, output_tokens: 3 } } };
  assert.equal(lease.release(result), true, '第一次释放必须结算');
  assert.equal(lease.released, true);
  assert.equal(lease.release(result), false, '重复释放必须返回 false');

  const e = entry('lease-idem');
  assert.equal(e.inflight, 0, '并发占位必须归零');
  assert.equal(e.today.req, 1, '一次租约只记一次请求');
  assert.equal(e.today.tokens, 10, '用量只累计一次');
});

test('租约：占满并发槽位后不再被调度', () => {
  loginAccount('lease-busy');
  pool.updateAccount('lease-busy', { maxConcurrency: 1 });

  const lease = pool.beginLease('lease-busy');
  // 另一个用例的账号也登录着，先排除掉，确保这里只看 lease-busy 的槽位。
  const picked = pool.acquire({ exclude: ['lease-idem'] });
  assert.equal(picked.lease, null, '唯一账号占满时不应再选到它');
  assert.match(String(picked.reason), /并发已满/);

  lease.release({ ok: true, durationMs: 1, meta: { usage: {} } });
  const next = pool.acquire({ exclude: ['lease-idem'] });
  assert.ok(next.lease, '释放后必须重新可调度');
  assert.equal(next.lease.account, 'lease-busy');
  next.lease.release({ ok: true, durationMs: 1, meta: { usage: {} } });
});

test('租约：异常路径按失败结算一次', () => {
  accounts.ensureAccount('lease-fail');
  pool.updateAccount('lease-fail', { maxConcurrency: 1 });

  const lease = pool.beginLease('lease-fail');
  assert.equal(lease.release(), true, '无结果时按失败结算，且只结算一次');
  assert.equal(lease.release(), false);

  const e = entry('lease-fail');
  assert.equal(e.today.req, 1);
  assert.equal(e.today.fail, 1);
  assert.equal(e.inflight, 0);
});

test('兼容入口 beginTask/endTask 与租约走同一套结算', () => {
  accounts.ensureAccount('lease-compat');
  pool.updateAccount('lease-compat', { maxConcurrency: 1 });

  pool.beginTask('lease-compat');
  pool.endTask('lease-compat', {
    ok: true,
    durationMs: 2,
    meta: { usage: { input_tokens: 4 } },
  });

  const e = entry('lease-compat');
  assert.equal(e.today.req, 1);
  assert.equal(e.today.tokens, 4);
  assert.equal(e.inflight, 0);
});
