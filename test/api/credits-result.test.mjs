import test from 'node:test';
import assert from 'node:assert/strict';

const result = await import('../../src/credits/index.ts');

const okBody = (data) => ({ status: 200, body: { code: 0, msg: 'OK', data } });

test('个人 summary 按 Packages 累加剩余/总量/已用，并保留付费标记', () => {
  const parsed = result.parseSummary(okBody({
    Packages: [
      { CycleRemainCapacity: 120.5, CycleTotalCapacity: 500, CycleUsedCapacity: 379.5 },
      { CycleRemainCapacity: 20, CycleTotalCapacity: 100, CycleUsedCapacity: 80 },
    ],
    SubscriptionPackageName: '个人版',
    IsPaidUser: true,
  }));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.usageLeft, 140.5);
  assert.equal(parsed.usageTotal, 600);
  assert.equal(parsed.usageUsed, 459.5);
  assert.equal(parsed.subscriptionName, '个人版');
  assert.equal(parsed.isPaidUser, true);
});

test('个人 summary 的坏响应不能被当成 0 积分成功', () => {
  for (const raw of [
    { status: 500, body: { data: {} } },
    { status: 200, body: { code: 401, data: {} } },
    { status: 200, body: { code: 0 } },
    { status: 200, body: { code: 0, data: 'bad' } },
  ]) {
    assert.equal(result.parseSummary(raw).ok, false);
  }
});

test('summary 缺少 Packages 或字段畸形时失败，合法空包才是 0', () => {
  for (const data of [
    { IsPaidUser: false },
    { IsPaidUser: false, Packages: 'bad' },
    { IsPaidUser: false, Packages: [{ CycleTotalCapacity: 10 }] },
  ]) {
    assert.equal(result.parseSummary(okBody(data)).ok, false, JSON.stringify(data));
  }
  const empty = result.parseSummary(okBody({ IsPaidUser: false, Packages: [] }));
  assert.equal(empty.ok, true);
  assert.equal(empty.usageLeft, 0);
});

test('企业响应缺少 credit 不能被当成 0 已用', () => {
  for (const data of [{ limitNum: 100 }, { limitNum: -1 }, { limitNum: 100, credit: 'bad' }]) {
    assert.equal(result.parseEnterpriseUsage(okBody({ data })).ok, false, JSON.stringify(data));
  }
});

test('个人资源包按 CapacityType=4 取切片容量，其他情况回退常规容量', () => {
  const slice = result.parsePaidPackages(okBody({
    Accounts: [{
      ResourceId: 'r1',
      PackageCode: 'p1',
      PackageName: '切片包',
      Status: 0,
      CapacityType: 4,
      SlicePeriodUsageDetails: [{ SlicePeriodCapacitySizePrecise: '30', SlicePeriodCapacityRemainPrecise: '12' }],
      CycleEndTime: '2026-12-31 00:00:00',
    }],
    TotalCount: 1,
  }));
  assert.equal(slice.ok, true);
  assert.equal(slice.packages.length, 1);
  assert.equal(slice.packages[0].total, 30);
  assert.equal(slice.packages[0].left, 12);
  assert.equal(slice.packages[0].used, 18);
  assert.equal(slice.packages[0].expireAt, Date.parse('2026-12-31T00:00:00'));

  const regular = result.parseFreePackages(okBody({
    Accounts: [{
      ResourceId: 'r2',
      PackageCode: 'p2',
      PackageName: '普通包',
      CycleCapacitySizePrecise: '100',
      CycleCapacityRemainPrecise: '40',
      CycleEndTime: 1767225600,
    }],
  }));
  assert.equal(regular.ok, true);
  assert.equal(regular.packages[0].total, 100);
  assert.equal(regular.packages[0].used, 60);
  assert.equal(typeof regular.packages[0].refreshAt, 'number');
});

test('日包不返回刷新时间，到期时间按包类型选择', () => {
  const parsed = result.parseFreePackages(okBody({
    Accounts: [{
      ResourceId: 'daily',
      PackageCode: 'TCACA_code_001_PqouKr6QWV',
      CapacitySizePrecise: 100,
      CapacityRemainPrecise: 90,
      CycleEndTime: '2026-12-17 23:59:59',
      DeductionEndTime: '2026-12-18 23:59:59',
    }],
  }));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.packages[0].refreshAt, undefined);
  assert.equal(parsed.packages[0].expireAt, Date.parse('2026-12-17T23:59:59'));

  const regular = result.parsePaidPackages(okBody({
    Accounts: [{
      ResourceId: 'regular',
      PackageCode: 'p3',
      CapacitySizePrecise: 10,
      CapacityRemainPrecise: 5,
      CycleEndTime: '2026-12-31 00:00:00',
      DeductionEndTime: '2027-01-01 00:00:00',
    }],
  }));
  assert.equal(regular.packages[0].expireAt, Date.parse('2027-01-01T00:00:00'));
  assert.equal(regular.packages[0].refreshAt, Date.parse('2026-12-31T00:00:00') + 1000);
});

test('mergePackages 按 ResourceId 去重且 paid 优先', () => {
  const merged = result.mergePackages(
    [{ id: 'dup', left: 2 }, { id: 'paid', left: 3 }],
    [{ id: 'dup', left: 9 }, { id: 'free', left: 4 }],
  );
  assert.deepEqual(merged.map((p) => [p.id, p.left]), [['dup', 2], ['paid', 3], ['free', 4]]);
});

test('企业用量兼容三种层级，limitNum=-1 为不限量，缺 limitNum 为失败', () => {
  const unlimited = result.parseEnterpriseUsage(okBody({ data: { limitNum: -1, credit: 30 } }));
  assert.equal(unlimited.ok, true);
  assert.equal(unlimited.unlimited, true);
  assert.equal(unlimited.usageLeft, null);

  const regular = result.parseEnterpriseUsage(okBody({ data: { limitNum: 200, credit: 80, cycleResetTime: 1767225600 } }));
  assert.equal(regular.ok, true);
  assert.equal(regular.usageLeft, 120);
  assert.equal(regular.usageTotal, 200);
  assert.equal(regular.usageUsed, 80);

  const deep = result.parseEnterpriseUsage(okBody({ data: { data: { limitNum: 5, credit: 1 } } }));
  assert.equal(deep.ok, true);
  assert.equal(deep.usageLeft, 4);

  const missing = result.parseEnterpriseUsage(okBody({ data: { credit: 2 } }));
  assert.equal(missing.ok, false);
  assert.equal(missing.usageLeft, null);
});

test('aggregateCredits 不把失败或不限量混入总积分', () => {
  const complete = result.aggregateCredits([
    { account: 'a', ok: true, usageLeft: 10, unlimited: false },
    { account: 'b', ok: true, usageLeft: 2.5, unlimited: false },
  ]);
  assert.equal(complete.total, 12.5);
  assert.equal(complete.complete, true);

  const mixed = result.aggregateCredits([
    { account: 'a', ok: true, usageLeft: 10, unlimited: false },
    { account: 'u', ok: true, usageLeft: null, unlimited: true },
    { account: 'f', ok: false, usageLeft: null, unlimited: false },
  ]);
  assert.equal(mixed.total, 10);
  assert.equal(mixed.complete, false);
  assert.deepEqual(mixed.failedAccounts, ['f']);

  const unlimitedOnly = result.aggregateCredits([
    { account: 'u', ok: true, usageLeft: null, unlimited: true },
  ]);
  assert.equal(unlimitedOnly.total, null);
  assert.equal(unlimitedOnly.complete, false, '全部不限量时有限总额不完整，不能标成 complete');
  const empty = result.aggregateCredits([]);
  assert.equal(empty.total, null, '空号池没有可量化余额，不能伪装成 0');
  assert.equal(empty.complete, false, '空号池不能被标成完整汇总');
});
