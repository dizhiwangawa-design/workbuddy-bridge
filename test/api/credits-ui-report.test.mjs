import test from 'node:test';
import assert from 'node:assert/strict';
const render = await import('../../src/admin/public/scripts/credits-render.ts');
const accounts = await import('../../src/admin/public/scripts/accounts-render.ts');
const accountBase = {
  name: 'alice', model: '', isDefault: false, status: 'ready', statusText: '可用',
  enabled: true, auth: '登录有效', inflight: 0, maxConcurrency: 2, weight: 1,
  lastUsedAt: 0, budgetTokens: 0, cooldownLeftMs: 0, cooldownModels: [], lastError: '',
  quota: { limit: 0, used: 0, remaining: null },
  today: { req: 0, ok: 0, fail: 0, tokens: 0, cacheHitRate: null, avgMs: 0,
           peakInflight: 0, rateLimited: 0, successRate: null },
};
test('积分精确值与用量条仍不截断', () => {
  const v = render.summaryView({ ok: true, total: 1234.5, complete: true, failedAccounts: [],
    accounts: [{ account: 'a', ok: true, unlimited: false, usageLeft: 1234.5, usageUsed: 21.5, usageTotal: 1256 }] });
  assert.equal(v.value, '1,234.5');
  assert.equal(render.exactCredits(21.5), '21.5');
});
test('账号卡展示该账号独立积分用量、刷新和重置，不显示别的账号统计', () => {
  const html = accounts.card(accountBase, {
    account: 'alice', ok: true, usageLeft: 80, usageUsed: 20, usageTotal: 100,
    kind: 'personal', unlimited: false,
  }, false, { consumed: 12.5, refreshes: 4, resets: 1 });
  assert.match(html, /credit-bar/);
  assert.match(html, /区间消耗 12\.5/);
  assert.match(html, /刷新 4/);
  assert.match(html, /重置 1/);
  assert.doesNotMatch(html, /区间消耗 —/);
});
test('没有积分历史时账号卡明确显示—，而不伪造 0', () => {
  const html = accounts.card(accountBase, {
    account: 'alice', ok: true, usageLeft: 80, usageUsed: 20, usageTotal: 100,
    kind: 'personal', unlimited: false,
  }, false, undefined);
  assert.match(html, /区间消耗 —/);
});


test('积分图使用自身的日粒度，不沿用 token 的小时标签', async () => {
  const source = await import('node:fs').then(({ readFileSync }) => readFileSync(
    new URL('../../src/admin/public/scripts/charts.ts', import.meta.url), 'utf8'));
  assert.match(source, /var chartGran=metric==='credit'\?\(credit&&credit\.granularity\):s\.granularity/);
  assert.match(source, /chartGran==='hour'\?hhmm\(pts\[k\]\.ts\):mmdd\(pts\[k\]\.ts\)/);
});
