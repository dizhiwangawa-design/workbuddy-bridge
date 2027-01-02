import test from 'node:test';
import assert from 'node:assert/strict';

const history = await import('../../src/credits/index.ts');
const at = (h, m = 0) => new Date(2026, 11, 31, h, m, 0, 0).getTime();
const snapshot = (ts, left, total, used, account = 'a', complete = true) => ({
  ok: true,
  updatedAt: ts,
  total: left,
  complete,
  accounts: [{
    account,
    ok: true,
    unlimited: false,
    usageLeft: left,
    usageTotal: total,
    usageUsed: used,
    kind: 'personal',
  }],
  failedAccounts: [],
});

test('积分历史只把成功余额下降记为消耗，并保留周期重置为空消耗', () => {
  const t0 = at(10);
  let state = history.recordCreditSnapshot(null, snapshot(t0, 100, 100, 0));
  state = history.recordCreditSnapshot(state, snapshot(at(11), 82, 100, 18));
  state = history.recordCreditSnapshot(state, snapshot(at(11, 1), 100, 100, 0));
  assert.equal(state.hours['2026-12-31T11'].consumed, 18, '余额下降记为消耗');
  assert.equal(state.hours['2026-12-31T11'].resets, 1, '周期回补单独记 reset');
  assert.equal(state.days['2026-12-31'].consumed, 18);
  assert.equal(state.last.a.left, 100);
});

test('失败、未知、不限量与重复时间戳不制造积分消耗', () => {
  const t0 = at(10);
  let state = history.recordCreditSnapshot(null, snapshot(t0, 100, 100, 0));
  state = history.recordCreditSnapshot(state, {
    ok: true, updatedAt: at(11), total: null, complete: false, failedAccounts: ['a'],
    accounts: [{ account: 'a', ok: false, unlimited: false, usageLeft: null, usageTotal: null, usageUsed: null }],
    autoDisableOnZero: false, ttlMs: 30000,
  });
  assert.equal(state.hours['2026-12-31T11'].consumed, 0, '失败刷新不能写成消耗');
  state = history.recordCreditSnapshot(state, snapshot(at(11, 1), 70, 100, 30));
  assert.equal(state.hours['2026-12-31T11'].consumed, 30, '失败后的成功要承接上次成功余额');
  const replay = history.recordCreditSnapshot(state, snapshot(at(11, 1), 10, 100, 90));
  assert.equal(replay.hours['2026-12-31T11'].consumed, 30, '同时间戳重放必须幂等');
});

test('续期和消费同时发生时不吞掉真实消费', () => {
  const t0 = at(10);
  let state = history.recordCreditSnapshot(null, snapshot(t0, 100, 100, 0));
  // 余额因续期回到 95，但周期已用量从 0 涨到 5：这 5 分必须算消费。
  state = history.recordCreditSnapshot(state, snapshot(at(11), 95, 100, 5));
  assert.equal(state.hours['2026-12-31T11'].consumed, 5);
  assert.equal(state.hours['2026-12-31T11'].resets, 0);
});

test('同余额快照仍保留刷新观测，不因没有变化丢覆盖率', () => {
  const t0 = at(10);
  let state = history.recordCreditSnapshot(null, snapshot(t0, 100, 100, 0));
  state = history.recordCreditSnapshot(state, snapshot(t0 + 60000, 100, 100, 0));
  const report = history.buildCreditUsageReport(state, 'today', t0 + 120000);
  assert.equal(report.totalConsumed, 0);
  assert.equal(report.refreshes, 2);
  assert.equal(report.completeRefreshes, 2);
  assert.equal(report.complete, true);
});

test('按账号分别累计，并支持区间、小时/天粒度和重置统计', () => {
  const t0 = at(10);
  let state = history.recordCreditSnapshot(null, snapshot(t0, 100, 100, 0, 'a'));
  state = history.recordCreditSnapshot(state, snapshot(t0 + 10 * 60000, 80, 100, 20, 'a'));
  state = history.recordCreditSnapshot(state, snapshot(t0 + 20 * 60000, 50, 100, 50, 'a'));
  state = history.recordCreditSnapshot(state, snapshot(t0 + 30 * 60000, 40, 100, 60, 'b'));
  const report = history.buildCreditUsageReport(state, 'today', t0 + 40 * 60000);
  assert.equal(report.totalConsumed, 50);
  assert.equal(report.accounts.a.consumed, 50);
  assert.equal(report.accounts.b.consumed, 0);
  assert.equal(report.complete, true);
  assert.equal(report.series.some((p) => p.consumed === 50), true);
});

test('局部账号查询不冒充整池完整刷新，但分账号消耗仍可统计', () => {
  const t0 = at(10);
  let state = history.recordCreditSnapshot(null, snapshot(t0, 100, 100, 0, 'a'));
  state = history.recordCreditSnapshot(state, snapshot(t0 + 60000, 90, 100, 10, 'a'), { scopeComplete: false });
  const report = history.buildCreditUsageReport(state, 'today', t0 + 120000);
  assert.equal(report.accounts.a.consumed, 10);
  assert.equal(report.refreshes, 1, '局部刷新不增加全量刷新覆盖率');
  assert.equal(report.complete, true, '本次 range 内首次为完整首查');
  const next = history.recordCreditSnapshot(state, snapshot(t0 + 120000, 80, 100, 20, 'a'), { scopeComplete: false });
  const after = history.buildCreditUsageReport(next, 'today', t0 + 180000);
  assert.equal(after.accounts.a.consumed, 20, '同一小时多次局部刷新必须累加账号消耗');
  assert.equal(after.refreshes, 1, '后续局部刷新仍不计入整池覆盖率');
});

test('一个账号周期刷新不会抹掉同批另一个账号的真实消耗', () => {
  const t0 = at(10);
  const two = (ts, a, b) => ({
    ok: true, updatedAt: ts, total: a.left + b.left, complete: true, failedAccounts: [],
    accounts: [
      { account: 'a', ok: true, unlimited: false, usageLeft: a.left, usageTotal: 100, usageUsed: a.used, kind: 'personal' },
      { account: 'b', ok: true, unlimited: false, usageLeft: b.left, usageTotal: 100, usageUsed: b.used, kind: 'personal' },
    ],
  });
  let state = history.recordCreditSnapshot(null, two(t0, { left: 100, used: 0 }, { left: 100, used: 0 }));
  state = history.recordCreditSnapshot(state, two(t0 + 60000, { left: 100, used: 0 }, { left: 90, used: 10 }));
  const report = history.buildCreditUsageReport(state, 'today', t0 + 120000);
  assert.equal(report.accounts.a.resets, 0);
  assert.equal(report.accounts.b.consumed, 10);
  assert.equal(report.totalConsumed, 10, '总消耗应来自账号分账，而不是整批总额相减');
});

test('按区间和零点边界输出正确的横轴粒度', () => {
  const t0 = at(10);
  let state = history.recordCreditSnapshot(null, snapshot(t0, 100, 100, 0));
  state = history.recordCreditSnapshot(state, snapshot(t0 + 2 * 24 * 60 * 60 * 1000, 90, 100, 10));
  const three = history.buildCreditUsageReport(state, '3d', t0 + 2 * 24 * 60 * 60 * 1000 + 60000);
  assert.equal(three.granularity, 'hour');
  assert.equal(three.totalConsumed, 10);
  const month = history.buildCreditUsageReport(state, '30d', t0 + 2 * 24 * 60 * 60 * 1000 + 60000);
  assert.equal(month.granularity, 'day');
  assert.equal(month.series.length > 1, true);
});

test('旧的和损坏的历史快照不抛错，窗口外点位被清理', () => {
  const now = at(10, 30);
  const clean = history.normalizeCreditHistory({ version: 1, hours: { bad: {}, '2026-01-01T00': { consumed: 99 } } }, now);
  assert.equal(clean.hours.bad, undefined);
  assert.equal(clean.hours['2026-01-01T00'], undefined);
  assert.deepEqual(clean.last, {});
  const empty = history.buildCreditUsageReport(null, 'today', now);
  assert.equal(empty.available, false);
  assert.equal(empty.totalConsumed, null);
  assert.equal(empty.series.length > 0, true);
});
