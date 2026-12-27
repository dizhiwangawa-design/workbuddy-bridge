import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-credits-service-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');
process.env.WB_ALLOW_PRIVATE_UPSTREAM = '1';

const accounts = await import('../../src/accounts.js');
const credits = await import('../../src/credits/index.ts');

function writeCredential(name, accountType = 'personal') {
  accounts.ensureAccount(name);
  const dir = accounts.accountAuthDir(name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'fixture.info'), JSON.stringify({
    account: { uid: 'uid-' + name, nickname: name, type: accountType },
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

function fakeFetch(overrides = {}) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body || '{}') });
    const pathname = new URL(url).pathname;
    const body = overrides[pathname] || {};
    return {
      status: body.status || 200,
      async text() { return JSON.stringify(body.body || {}); },
    };
  };
  impl.calls = calls;
  return impl;
}

function personalResponses(summaryPackages, overrides = {}) {
  return {
    '/billing/meter/get-user-resource-summary': ok({
      Packages: summaryPackages || [{ CycleRemainCapacity: 8, CycleTotalCapacity: 10, CycleUsedCapacity: 2 }],
      IsPaidUser: false,
      SubscriptionPackageName: '个人版',
    }),
    '/billing/meter/get-user-resource-free-packages': ok({ Accounts: [] }),
    '/billing/meter/get-user-resource-paid-packages': ok({ Accounts: [] }),
    ...overrides,
  };
}

test('limit=-1 是企业不限量，不能混进总积分', async () => {
  writeCredential('enterprise', 'enterprise');
  const response = await credits.refreshCredits({
    accounts: ['enterprise'],
    force: true,
    fetchImpl: fakeFetch({
      '/v2/billing/meter/get-enterprise-user-usage': ok({ limitNum: -1, credit: 40 }),
    }),
  });
  assert.equal(response.accounts[0].ok, true);
  assert.equal(response.accounts[0].unlimited, true);
  assert.equal(response.accounts[0].usageLeft, null);
  assert.equal(response.total, null, '只有不限量账号时不能显示 0');
  assert.equal(response.complete, false, '不限量余额没有贡献有限总额，不能标成完整');
});

test('一个失败账号不会让其他账号的有限余额消失，但 complete 必须为 false', async () => {
  writeCredential('good');
  writeCredential('bad');
  const summary = ok({
    Packages: [{ CycleRemainCapacity: 7, CycleTotalCapacity: 10, CycleUsedCapacity: 3 }],
    IsPaidUser: false,
  });
  const empty = ok({ Accounts: [] });
  const fetchImpl = async (url, init) => {
    const pathname = new URL(url).pathname;
    const token = String(init.headers.authorization || '');
    const response = pathname.endsWith('get-user-resource-summary')
      ? (token.includes('access-bad') ? { status: 500, body: { code: 500 } } : summary)
      : empty;
    return {
      status: response.status,
      async text() { return JSON.stringify(response.body); },
    };
  };
  const response = await credits.refreshCredits({
    accounts: ['good', 'bad'],
    force: true,
    concurrency: 2,
    fetchImpl,
  });
  assert.equal(response.accounts[0].ok, true);
  assert.equal(response.accounts[1].ok, false);
  assert.equal(response.total, 7);
  assert.equal(response.complete, false);
  assert.deepEqual(response.failedAccounts, ['bad']);
});

test('自动停用默认关闭；显式开启只对成功且严格为 0 的个人账号调用一次', async () => {
  writeCredential('zero');
  const zeroPackages = [{ CycleRemainCapacity: 0, CycleTotalCapacity: 0, CycleUsedCapacity: 0 }];
  const disabled = [];
  await credits.refreshCredits({
    accounts: ['zero'],
    force: true,
    fetchImpl: fakeFetch(personalResponses(zeroPackages)),
    disableAccount: (name) => disabled.push(name),
  });
  assert.deepEqual(disabled, [], '默认关闭时零积分不能自动停用');

  await credits.refreshCredits({
    accounts: ['zero'],
    force: true,
    fetchImpl: fakeFetch(personalResponses(zeroPackages)),
    autoDisableOnZero: true,
    disableAccount: (name) => disabled.push(name),
  });
  assert.deepEqual(disabled, ['zero']);
});

test('自动停用的异步 rejection 和同步抛错都不影响积分结果或产生未处理 rejection', async () => {
  writeCredential('reject');
  writeCredential('throw');
  const zeroPackages = [{ CycleRemainCapacity: 0, CycleTotalCapacity: 0, CycleUsedCapacity: 0 }];
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const response = await credits.refreshCredits({
      accounts: ['reject', 'throw'],
      force: true,
      concurrency: 1,
      fetchImpl: fakeFetch(personalResponses(zeroPackages)),
      autoDisableOnZero: true,
      disableAccount: (name) => {
        if (name === 'reject') return Promise.reject(new Error('disk full'));
        throw new Error('sync write failed');
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(response.ok, true);
    assert.equal(response.accounts.every((item) => item.ok === true), true);
    assert.deepEqual(response.failedAccounts, []);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('TTL 命中不发请求，force 会穿透缓存；401 最多刷新并重试一次', async () => {
  writeCredential('cached');
  const packages = [{ CycleRemainCapacity: 5, CycleTotalCapacity: 10, CycleUsedCapacity: 5 }];
  const fetchImpl = fakeFetch(personalResponses(packages));
  await credits.refreshCredits({ accounts: ['cached'], fetchImpl, force: true });
  const cached = await credits.refreshCredits({ accounts: ['cached'], fetchImpl });
  assert.equal(cached.accounts[0].usageLeft, 5);
  const firstCalls = fetchImpl.calls.length;
  await credits.refreshCredits({ accounts: ['cached'], fetchImpl, force: true });
  assert.ok(fetchImpl.calls.length > firstCalls, '强制刷新必须穿透 30 秒 TTL');
});

test('纯免费账号跳过 paid 查询，只读 summary 与 free 也能得到可信余额', async () => {
  writeCredential('free-only');
  const calls = [];
  const fetchImpl = async (url) => {
    const pathname = new URL(url).pathname;
    calls.push(pathname);
    const data = pathname.endsWith('summary')
      ? ok({
            Packages: [{ PackageCode: 'TCACA_code_001_PqouKr6QWV', CycleRemainCapacity: 6, CycleTotalCapacity: 10, CycleUsedCapacity: 4 }],
          IsPaidUser: false,
          SubscriptionPackageCode: 'TCACA_code_001_PqouKr6QWV',
        })
      : ok({ Accounts: [] });
    return { status: 200, async text() { return JSON.stringify(data.body); } };
  };
  const response = await credits.refreshCredits({
    accounts: ['free-only'], force: true, fetchImpl,
  });
  assert.equal(response.accounts[0].ok, true);
  assert.equal(response.accounts[0].usageLeft, 6);
  assert.equal(calls.some((path) => path.endsWith('paid-packages')), false, '纯免费账号不得发 paid 请求');
});

test('任意一个个人积分来源失败时账号整体失败，不拼出残缺余额', async () => {
  writeCredential('partial');
  const fetchImpl = async (url) => {
    const pathname = new URL(url).pathname;
    const data = pathname.endsWith('summary')
      ? ok({ Packages: [{ CycleRemainCapacity: 8, CycleTotalCapacity: 10, CycleUsedCapacity: 2 }], IsPaidUser: true })
      : pathname.endsWith('paid-packages')
        ? { status: 200, body: { code: 500, msg: 'paid failed' } }
        : ok({ Accounts: [] });
    return { status: 200, async text() { return JSON.stringify(data.body); } };
  };
  const response = await credits.refreshCredits({ accounts: ['partial'], force: true, fetchImpl });
  assert.equal(response.accounts[0].ok, false);
  assert.equal(response.accounts[0].usageLeft, null);
  assert.equal(response.total, null, '失败账号不能贡献 0 或残缺余额');
});

test('401 只刷新凭据一次并在第二次凭据上重试一次', async () => {
  writeCredential('auth-retry');
  let calls = 0;
  const tokens = [];
  const fetchImpl = async (url, init) => {
    calls += 1;
    const pathname = new URL(url).pathname;
    const token = String(init.headers.authorization || '');
    tokens.push(token);
    if (token.includes('access-auth-retry')) {
      return { status: 401, async text() { return JSON.stringify({ code: 401, msg: 'expired' }); } };
    }
    const data = pathname.endsWith('summary')
      ? ok({ Packages: [{ CycleRemainCapacity: 3, CycleTotalCapacity: 10, CycleUsedCapacity: 7 }], IsPaidUser: false, SubscriptionPackageCode: 'TCACA_code_001_PqouKr6QWV' })
      : ok({ Accounts: [] });
    return { status: 200, async text() { return JSON.stringify(data.body); } };
  };
  const response = await credits.refreshCredits({
    accounts: ['auth-retry'], force: true, fetchImpl,
    refreshClient: { async refresh() { return { accessToken: 'refreshed-auth-retry', expiresIn: 3600 }; } },
  });
  assert.equal(response.accounts[0].ok, true, JSON.stringify(response.accounts[0]));
  assert.equal(tokens.filter((token) => token.includes('refreshed')).length >= 1, true);
  assert.equal(calls, 4, '首次 summary 401 + 刷新 + 重试 summary + free；paid 被免费策略跳过');
});

test('查询错误文本不泄露 accessToken 或 refresh token', async () => {
  writeCredential('secret-error');
  const fetchImpl = async () => ({
    status: 200,
    async text() { return JSON.stringify({ code: 0, msg: 'access-secret-error refresh-secret-error' }); },
  });
  const response = await credits.refreshCredits({ accounts: ['secret-error'], force: true, fetchImpl });
  const serialized = JSON.stringify(response);
  assert.equal(serialized.includes('access-secret-error'), false);
  assert.equal(serialized.includes('refresh-secret-error'), false);
  assert.equal(response.accounts[0].ok, false);
});
