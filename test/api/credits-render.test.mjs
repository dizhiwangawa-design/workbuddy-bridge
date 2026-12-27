import test from 'node:test';
import assert from 'node:assert/strict';

const render = await import('../../src/admin/public/scripts/credits-render.js');
const accountsRender = await import('../../src/admin/public/scripts/accounts-render.js');

test('总积分完整/部分/失败/不限量/无账号状态分开，且不把失败或不限量算成 0', () => {
  const complete = render.summaryView({
    ok: true, updatedAt: 1766000000000, total: 9.5, complete: true,
    failedAccounts: [],
    accounts: [
      { account: 'a', ok: true, usageLeft: 10, unlimited: false },
      { account: 'b', ok: true, usageLeft: 2.5, unlimited: false },
    ],
  });
  assert.equal(complete.value, '9.5');
  assert.equal(complete.label, '完整');
  assert.equal(complete.state, 'complete');

  const partial = render.summaryView({
    ok: true, updatedAt: 1, total: 10, complete: false, failedAccounts: ['bad'],
    accounts: [
      { account: 'a', ok: true, usageLeft: 10, unlimited: false },
      { account: 'bad', ok: false, usageLeft: null, unlimited: false },
      { account: 'u', ok: true, usageLeft: null, unlimited: true },
    ],
  });
  assert.equal(partial.value, '10');
  assert.equal(partial.label, '部分汇总');
  assert.equal(partial.state, 'partial');
  assert.match(partial.lines.join(' '), /失败 1 个/);
  assert.match(partial.lines.join(' '), /不限量 1 个/);

  const unavailable = render.summaryView({
    ok: true, updatedAt: 1, total: null, complete: true, failedAccounts: [],
    accounts: [{ account: 'u', ok: true, usageLeft: null, unlimited: true }],
  });
  assert.equal(unavailable.value, '—');
  assert.equal(unavailable.state, 'unlimited', '全部不限量不能被标成未知或完整');
  assert.equal(unavailable.label, '全部不限量');

  const failedSummary = render.summaryView({ ok: false, message: '<img src=x>' });
  assert.equal(failedSummary.value, '—');
  assert.equal(failedSummary.state, 'error');
  assert.match(failedSummary.lines[0], /&lt;img src=x&gt;/);

  const allFailed = render.summaryView({
    ok: true, updatedAt: 1, total: null, complete: false,
    failedAccounts: ['a', 'b'],
    accounts: [
      { account: 'a', ok: false, usageLeft: null, unlimited: false },
      { account: 'b', ok: false, usageLeft: null, unlimited: false },
    ],
  });
  assert.equal(allFailed.value, '—');
  assert.equal(allFailed.state, 'error');
  assert.equal(allFailed.label, '全部失败');

  const noAccounts = render.summaryView({
    ok: true, updatedAt: 1, total: null, complete: true, failedAccounts: [], accounts: [],
  });
  assert.equal(noAccounts.value, '—');
  assert.equal(noAccounts.state, 'unknown');
  assert.equal(noAccounts.label, '无账号');

  const notLoaded = render.summaryView(null, false);
  assert.equal(notLoaded.state, 'unknown');
  assert.equal(notLoaded.label, '未查询');
});

test('积分展示不使用 K/M/B 截断，精确值完整显示', () => {
  const view = render.summaryView({
    ok: true, updatedAt: 1, total: 1234567.5, complete: true,
    failedAccounts: [],
    accounts: [{ account: 'a', ok: true, usageLeft: 1234567.5, unlimited: false }],
  });
  assert.equal(view.value, '1,234,567.5');
  assert.doesNotMatch(view.value, /[KMB]/);

  const account = render.accountCreditText({
    account: 'a', ok: true, usageLeft: 1234567.5, usageUsed: 2.5, usageTotal: 1234570,
    unlimited: false, kind: 'personal',
  });
  assert.equal(account.value, '1,234,567.5');
  assert.match(account.detail, /2\.5 \/ 1,234,570/);
});

test('账号积分块区分成功、失败、不限量、未知与加载中，并显示过期/刷新时间', () => {
  const base = {
    name: 'alice',
    model: '', isDefault: false, status: 'ready', statusText: '可用', enabled: true,
    auth: '登录有效', inflight: 0, maxConcurrency: 2, weight: 1, lastUsedAt: 0, budgetTokens: 12000,
    cooldownLeftMs: 0, cooldownModels: [], lastError: '',
    quota: { limit: 1, used: 0, remaining: 1 },
    today: { req: 0, ok: 0, fail: 0, tokens: 0, cacheHitRate: null, avgMs: 0,
             peakInflight: 0, rateLimited: 0, successRate: null },
  };
  const okHtml = accountsRender.card(base, {
    account: 'alice', ok: true, usageLeft: 0, usageUsed: 1, usageTotal: 1,
    expireAt: 1767225600000, refreshAt: 1767312000000, kind: 'personal', unlimited: false,
  });
  assert.match(okHtml, /官方可用积分/);
  assert.match(okHtml, /过期 20\d\d-/);
  assert.match(okHtml, /刷新 20\d\d-/);
  assert.match(okHtml, /最近用量 1 \/ 1/);
  assert.match(okHtml, /今日 token \/ 预算/);
  assert.match(okHtml, /0 \/ 12\.0K/);
  assert.match(okHtml, /官方可用积分<\/span><b class="credit-value">0<\/b>/, '真实 0 要显示 0');

  const failedHtml = accountsRender.card(base, {
    account: 'alice', ok: false, usageLeft: null, usageUsed: null, usageTotal: null,
    expireAt: null, refreshAt: null, kind: 'personal', unlimited: false,
    message: '<boom>',
  });
  assert.match(failedHtml, /查询失败/);
  assert.match(failedHtml, /credit-value">—</, '失败不能显示 0');
  assert.match(failedHtml, /&lt;boom&gt;/, '错误文案必须转义');
  assert.doesNotMatch(failedHtml, />0<\/b><span>官方可用积分/);

  const unlimitedHtml = accountsRender.card(base, {
    account: 'alice', ok: true, usageLeft: null, usageUsed: 4, usageTotal: null,
    expireAt: null, refreshAt: null, kind: 'enterprise', unlimited: true,
  });
  assert.match(unlimitedHtml, /不限量/);
  assert.match(unlimitedHtml, /不计入有限积分汇总/);

  const missingHtml = accountsRender.card(base, {
    account: 'alice', ok: true, usageLeft: undefined, usageTotal: null, usageUsed: null,
    expireAt: null, refreshAt: null, kind: 'personal', unlimited: false,
  });
  assert.match(missingHtml, /没有可量化的官方余额/);
  assert.match(missingHtml, /credit-value">—</);

  const unknownHtml = accountsRender.card(base, null);
  assert.match(unknownHtml, /未查询/);
  assert.match(unknownHtml, /credit-value">—</);
  assert.doesNotMatch(unknownHtml, /credit-value">0</);

  const loadingHtml = accountsRender.card(base, null, true);
  assert.match(loadingHtml, /积分加载中/);
  assert.match(loadingHtml, /credit-value">—</);
});

test('账号卡始终显式展示峰值并发与 429，未知用 —，并保留交互契约', () => {
  const html = accountsRender.card({
    name: 'bob', model: 'm', isDefault: false, status: 'ready', statusText: '可用', enabled: true,
    auth: '登录有效', inflight: 2, maxConcurrency: 3, weight: 4, lastUsedAt: 0, budgetTokens: 0,
    cooldownLeftMs: 0, cooldownModels: [], lastError: '',
    quota: { limit: 0, used: 0, remaining: null },
    today: { req: 9, ok: 8, fail: 1, tokens: 123, cacheHitRate: 0.5, avgMs: 100,
             peakInflight: null, rateLimited: undefined, successRate: 8 / 9 },
  });
  assert.match(html, /今日 token \/ 预算/);
  assert.match(html, /123 \/ —/, '今日 token 使用本地统计，未设预算时显示 —');
  assert.match(html, /峰值并发/);
  assert.match(html, /今日 429/);
  assert.match(html, /峰值并发<\/span>/);
  assert.match(html, /<b>—<\/b><span>峰值并发<\/span>/);
  assert.match(html, /<b>—<\/b><span>今日 429<\/span>/);
  for (const marker of [
    'role="switch"', 'aria-checked="true"', 'data-act="toggle"', 'data-name="bob"',
    'data-act="login"', 'data-act="test"', 'data-act="checkin"', 'data-act="budget"',
    'data-act="concurrency"', 'data-act="w-', 'data-act="w+"', 'data-act="remove"',
  ]) {
    assert.ok(html.includes(marker), '缺少交互契约：' + marker);
  }
});
