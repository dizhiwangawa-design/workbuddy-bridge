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
const pool = await import('../../src/accounts/index.ts');
const POOL_FILE = path.join(process.env.WB_BRIDGE_HOME, 'pool.json');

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

test('积分刷新历史立即落盘，刷新后立刻重启也能恢复', async () => {
  writeCredential('persist-history');
  const response = await credits.refreshCredits({
    accounts: ['persist-history'],
    force: true,
    fetchImpl: fakeFetch(personalResponses()),
  });
  assert.equal(response.accounts[0].ok, true);
  const persisted = JSON.parse(fs.readFileSync(POOL_FILE, 'utf8'));
  assert.equal(persisted.series.creditHistory.last['persist-history'].used, 2);
  assert.equal(persisted.series.creditHistory.last['persist-history'].left, 8);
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

test('force 在已有 in-flight 查询时也必须发起新请求，不能复用旧请求', async () => {
  writeCredential('force-inflight');
  let releaseFirst;
  let summaryCalls = 0;
  const fetchImpl = async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname.endsWith('summary')) {
      summaryCalls += 1;
      const call = summaryCalls;
      if (call === 1) await new Promise((resolve) => { releaseFirst = resolve; });
      return {
        status: 200,
        async text() {
          return JSON.stringify(ok({
            Packages: [{ CycleRemainCapacity: call, CycleTotalCapacity: 10, CycleUsedCapacity: 1 }],
            IsPaidUser: false,
            SubscriptionPackageCode: 'TCACA_code_001_PqouKr6QWV',
          }).body);
        },
      };
    }
    return { status: 200, async text() { return JSON.stringify(ok({ Accounts: [] }).body); } };
  };

  const first = credits.refreshCredits({ accounts: ['force-inflight'], fetchImpl, force: true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const forced = credits.refreshCredits({ accounts: ['force-inflight'], fetchImpl, force: true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(summaryCalls >= 2, 'force 不能复用已有 in-flight');
  releaseFirst();
  const [firstResult, forcedResult] = await Promise.all([first, forced]);
  assert.equal(firstResult.accounts[0].usageLeft, 1);
  assert.equal(forcedResult.accounts[0].usageLeft, 2, '强制刷新必须拿到新的上游结果');
});

test('refresh 进行时普通读取不能复用更早的 in-flight', async () => {
  writeCredential('force-then-normal');
  const releases = [];
  let summaryCalls = 0;
  const fetchImpl = async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname.endsWith('summary')) {
      summaryCalls += 1;
      const call = summaryCalls;
      await new Promise((resolve) => { releases[call] = resolve; });
      return {
        status: 200,
        async text() {
          return JSON.stringify(ok({
            Packages: [{ CycleRemainCapacity: call, CycleTotalCapacity: 10, CycleUsedCapacity: 1 }],
            IsPaidUser: false,
            SubscriptionPackageCode: 'TCACA_code_001_PqouKr6QWV',
          }).body);
        },
      };
    }
    return { status: 200, async text() { return JSON.stringify(ok({ Accounts: [] }).body); } };
  };

  const old = credits.refreshCredits({ accounts: ['force-then-normal'], fetchImpl });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const refreshed = credits.refreshCredits({ accounts: ['force-then-normal'], fetchImpl, force: true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const normal = credits.refreshCredits({ accounts: ['force-then-normal'], fetchImpl });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(summaryCalls, 2, '普通读取应复用强制刷新，而不是更早的请求');
  releases[2]();
  assert.equal((await normal).accounts[0].usageLeft, 2);
  assert.equal((await refreshed).accounts[0].usageLeft, 2);
  releases[1]();
  const oldResult = await old;
  assert.equal(oldResult.accounts[0].usageLeft, 1);
  assert.equal(oldResult.accounts[0].stale, true, '被代替的旧查询应明确标记为 stale');
});

test('force 开始时撤掉旧 TTL 条目，并发普通读取等待最新结果', async () => {
  writeCredential('force-cache-race');
  let releaseRefresh;
  let summaryCalls = 0;
  const fetchImpl = async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname.endsWith('summary')) {
      summaryCalls += 1;
      const call = summaryCalls;
      if (call === 2) await new Promise((resolve) => { releaseRefresh = resolve; });
      return {
        status: 200,
        async text() {
          return JSON.stringify(ok({
            Packages: [{ CycleRemainCapacity: call, CycleTotalCapacity: 10, CycleUsedCapacity: 1 }],
            IsPaidUser: false,
            SubscriptionPackageCode: 'TCACA_code_001_PqouKr6QWV',
          }).body);
        },
      };
    }
    return { status: 200, async text() { return JSON.stringify(ok({ Accounts: [] }).body); } };
  };

  const seeded = await credits.refreshCredits({ accounts: ['force-cache-race'], fetchImpl, force: true });
  assert.equal(seeded.accounts[0].usageLeft, 1);
  const refreshing = credits.refreshCredits({ accounts: ['force-cache-race'], fetchImpl, force: true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const concurrent = credits.refreshCredits({ accounts: ['force-cache-race'], fetchImpl });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(summaryCalls, 2, '强制刷新进行中不能再被旧缓存短路');
  releaseRefresh();
  const [fresh, concurrentResult] = await Promise.all([refreshing, concurrent]);
  assert.equal(fresh.accounts[0].usageLeft, 2);
  assert.equal(concurrentResult.accounts[0].usageLeft, 2);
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

test('较晚完成的旧查询不得覆盖强制刷新写入的新缓存', async () => {
  writeCredential('stale-race');
  let releaseOld;
  let summaryCalls = 0;
  const fetchImpl = async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname.endsWith('summary')) {
      summaryCalls += 1;
      const call = summaryCalls;
      if (call === 1) await new Promise((resolve) => { releaseOld = resolve; });
      return {
        status: 200,
        async text() {
          return JSON.stringify(ok({
            Packages: [{ CycleRemainCapacity: call, CycleTotalCapacity: 10, CycleUsedCapacity: 1 }],
            IsPaidUser: false,
            SubscriptionPackageCode: 'TCACA_code_001_PqouKr6QWV',
          }).body);
        },
      };
    }
    return { status: 200, async text() { return JSON.stringify(ok({ Accounts: [] }).body); } };
  };

  const old = credits.refreshCredits({ accounts: ['stale-race'], fetchImpl });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const fresh = await credits.refreshCredits({ accounts: ['stale-race'], fetchImpl, force: true });
  assert.equal(fresh.accounts[0].usageLeft, 2);
  releaseOld();
  const oldResult = await old;
  assert.equal(oldResult.accounts[0].usageLeft, 1);
  let report = credits.buildCreditUsageReport(pool.loadPool().series.creditHistory, 'today');
  assert.equal(report.accounts['stale-race'].refreshes, 1, '迟到旧查询不能写入积分历史');
  assert.equal(report.accounts['stale-race'].resets, 0);
  const after = await credits.refreshCredits({ accounts: ['stale-race'], fetchImpl });
  assert.equal(after.accounts[0].usageLeft, 2, '旧请求晚到时不能把新缓存覆盖回去');
  report = credits.buildCreditUsageReport(pool.loadPool().series.creditHistory, 'today');
  assert.equal(report.accounts['stale-race'].refreshes, 1, 'TTL 缓存命中不能虚增刷新次数');
});


test('失效缓存后，旧 in-flight 响应仍不能覆盖新查询结果', async () => {
  writeCredential('invalidate-race');
  let releaseOld;
  let calls = 0;
  const fetchImpl = async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname.endsWith('summary')) {
      calls += 1;
      const call = calls;
      if (call === 1) await new Promise((resolve) => { releaseOld = resolve; });
      return {
        status: 200,
        async text() {
          return JSON.stringify(ok({
            Packages: [{ CycleRemainCapacity: call, CycleTotalCapacity: 10, CycleUsedCapacity: 1 }],
            IsPaidUser: false,
            SubscriptionPackageCode: 'TCACA_code_001_PqouKr6QWV',
          }).body);
        },
      };
    }
    return { status: 200, async text() { return JSON.stringify(ok({ Accounts: [] }).body); } };
  };
  const old = credits.refreshCredits({ accounts: ['invalidate-race'], fetchImpl });
  await new Promise((resolve) => setTimeout(resolve, 5));
  credits.invalidateAccountCredits('invalidate-race');
  const fresh = await credits.refreshCredits({ accounts: ['invalidate-race'], fetchImpl, force: true });
  assert.equal(fresh.accounts[0].usageLeft, 2);
  releaseOld();
  await old;
  const after = await credits.refreshCredits({ accounts: ['invalidate-race'], fetchImpl });
  assert.equal(after.accounts[0].usageLeft, 2, '失效后旧响应不能重新写回缓存');
});
