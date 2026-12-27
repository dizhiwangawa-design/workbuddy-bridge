import test from 'node:test';
import assert from 'node:assert/strict';
import { createCreditsLoader } from '../../src/admin/public/scripts/credits-loader.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('start() 与初始 load 同时触发时共用同一个 in-flight 请求', async () => {
  const pending = deferred();
  let requests = 0;
  const loader = createCreditsLoader({
    request() { requests += 1; return pending.promise; },
    setInterval() { return 1; },
    clearInterval() {},
  });
  loader.start();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(requests, 1);
  const a = loader.refresh();
  const b = loader.refresh();
  assert.equal(requests, 1, '强制刷新在当前请求完成前只能排队');
  pending.resolve({ ok: true, total: 3, accounts: [], complete: true, failedAccounts: [] });
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(requests, 2, '两个排队的强制刷新只补发一次');
  assert.equal(ra.total, 3);
  assert.equal(rb.total, 3);
  loader.stop();
});

test('forced refresh queued behind an in-flight first load coalesces waiters', async () => {
  const first = deferred();
  const second = deferred();
  let requests = 0;
  const loader = createCreditsLoader({
    request() { requests += 1; return requests === 1 ? first.promise : second.promise; },
    setInterval() { return 1; },
    clearInterval() {},
  });
  loader.start();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(requests, 1);
  const a = loader.refresh();
  const b = loader.refresh();
  assert.equal(requests, 1, '排队中的强制刷新不能立刻再发一次');
  first.resolve({ ok: true, total: 1, accounts: [], complete: true, failedAccounts: [] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(requests, 2);
  second.resolve({ ok: true, total: 2, accounts: [], complete: true, failedAccounts: [] });
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(ra.total, 2);
  assert.equal(rb.total, 2);
  loader.stop();
});

test('stop 后再次 start 时旧请求的代际号不会与新生命周期碰撞', async () => {
  const first = deferred();
  let calls = 0;
  const loader = createCreditsLoader({
    request() {
      calls += 1;
      if (calls === 1) return first.promise;
      return Promise.resolve({ ok: true, total: 2, accounts: [], complete: true, failedAccounts: [] });
    },
    setInterval() { return 1; },
    clearInterval() {},
  });
  loader.start();
  await new Promise((resolve) => setTimeout(resolve, 0));
  loader.stop();
  loader.start();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(loader.snapshot.total, 2);
  first.resolve({ ok: true, total: 99, accounts: [], complete: true, failedAccounts: [] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(loader.snapshot.total, 2, '旧生命周期响应不得覆盖重新启动后的快照');
  loader.stop();
});
