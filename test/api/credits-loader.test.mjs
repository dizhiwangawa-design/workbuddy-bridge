import test from 'node:test';
import assert from 'node:assert/strict';

const loaderModule = await import('../../src/admin/public/scripts/credits-loader.ts');
const { createCreditsLoader, CREDITS_REFRESH_MS } = loaderModule;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fakeTimers() {
  const timers = [];
  return {
    timers,
    setInterval(fn, ms) {
      const entry = { fn, ms, cleared: false };
      timers.push(entry);
      return entry;
    },
    clearInterval(entry) { entry.cleared = true; },
  };
}

const snapshot = (total) => ({
  ok: true, updatedAt: total, total, complete: true,
  accounts: [{ account: 'a', ok: true, usageLeft: total, unlimited: false }],
  failedAccounts: [], autoDisableOnZero: false, ttlMs: 30000,
});

test('默认 30 秒刷新；首次立即请求，未结束时定时器不会叠加请求', async () => {
  assert.equal(CREDITS_REFRESH_MS, 30000);
  const timers = fakeTimers();
  const pending = deferred();
  const paths = [];
  const updates = [];
  const loader = createCreditsLoader({
    request(path) { paths.push(path); return pending.promise; },
    isPaused() { return false; },
    onUpdate(value, meta) { updates.push([value, meta]); },
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
  });
  loader.start();
  await Promise.resolve();
  assert.deepEqual(paths, ['/api/credits']);
  assert.equal(timers.timers.length, 1);
  assert.equal(timers.timers[0].ms, 30000);
  timers.timers[0].fn();
  timers.timers[0].fn();
  assert.equal(paths.length, 1, '重叠轮询必须复用 in-flight 请求');
  pending.resolve(snapshot(7));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(loader.snapshot.total, 7);
  assert.equal(loader.loading, false);
  assert.ok(updates.length >= 2);
  loader.stop();
  assert.equal(timers.timers[0].cleared, true);
});

test('30 秒定时器本身也强制刷新，不被服务端 TTL 合并成 60 秒', async () => {
  const timers = fakeTimers();
  const paths = [];
  const loader = createCreditsLoader({
    request(path) { paths.push(path); return Promise.resolve(snapshot(paths.length)); },
    isPaused() { return false; },
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
  });
  loader.start();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(paths, ['/api/credits']);
  timers.timers[0].fn();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(paths, ['/api/credits', '/api/credits?refresh=1']);
  loader.stop();
});

test('start 前刷新只排队，start 后立即发送并在完成后通知', async () => {
  const paths = [];
  const updates = [];
  const loader = createCreditsLoader({
    request(path) { paths.push(path); return Promise.resolve(snapshot(4)); },
    onUpdate(value) { updates.push(value); },
    setInterval() { return 1; },
    clearInterval() {},
  });
  const early = loader.refresh();
  await Promise.resolve();
  assert.deepEqual(paths, [], 'start 前不能发请求');
  loader.start();
  assert.equal(loader.started, true);
  const result = await early;
  assert.equal(result.total, 4);
  assert.deepEqual(paths, ['/api/credits']);
  assert.equal(updates[updates.length - 1].total, 4);
  loader.stop();
});

test('强制刷新冲突时旧的普通请求不能冒充新观测', async () => {
  const timers = fakeTimers();
  const first = deferred();
  const second = deferred();
  const paths = [];
  const loader = createCreditsLoader({
    request(path) { paths.push(path); return paths.length === 1 ? first.promise : second.promise; },
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
  });
  loader.start();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const manual = loader.refresh();
  first.resolve(snapshot(1));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(paths, ['/api/credits', '/api/credits?refresh=1']);
  second.resolve(snapshot(2));
  await manual;
  assert.equal(loader.snapshot.total, 2);
  loader.stop();
});

test('首次加载完成后，下一次 30 秒定时器必须刷新并带上 refresh=1', async () => {
  const timers = fakeTimers();
  const paths = [];
  const loader = createCreditsLoader({
    request(path) { paths.push(path); return Promise.resolve(snapshot(paths.length)); },
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
  });
  loader.start();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(paths, ['/api/credits']);
  timers.timers[0].fn();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(paths, ['/api/credits', '/api/credits?refresh=1']);
  assert.equal(loader.snapshot.total, 2);
  loader.stop();
});

test('暂停时定时器不发请求；手动 refresh 强制带 refresh=1，并在当前请求后排队一次', async () => {
  const timers = fakeTimers();
  const first = deferred();
  const second = deferred();
  const paths = [];
  const updates = [];
  let paused = false;
  let call = 0;
  const loader = createCreditsLoader({
    request(path) {
      paths.push(path);
      call += 1;
      return call === 1 ? first.promise : second.promise;
    },
    onUpdate(value) { updates.push(value); },
    isPaused() { return paused; },
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
  });
  loader.start();
  await Promise.resolve();
  paused = true;
  timers.timers[0].fn();
  assert.equal(paths.length, 1);
  paused = false;

  const manual = loader.refresh();
  const secondManual = loader.refresh();
  assert.equal(paths.length, 1, '手动刷新同样不得与当前请求重叠');
  first.resolve(snapshot(1));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(paths, ['/api/credits', '/api/credits?refresh=1']);
  second.resolve(snapshot(2));
  await Promise.all([manual, secondManual]);
  assert.equal(loader.snapshot.total, 2);
  assert.deepEqual(paths.slice(0,2), ['/api/credits','/api/credits?refresh=1']);
  assert.equal(updates[updates.length - 1].total, 2, '排队刷新完成后必须通知最终快照');
  loader.stop();
});

test('请求失败产生显式失败快照，不影响后续恢复；stop 后迟到响应不覆盖状态', async () => {
  const timers = fakeTimers();
  const first = deferred();
  const late = deferred();
  let call = 0;
  const loader = createCreditsLoader({
    request() {
      call += 1;
      if (call === 1) return first.promise;
      if (call === 2) return Promise.resolve(snapshot(3));
      return late.promise;
    },
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
  });
  loader.start();
  await Promise.resolve();
  first.reject(new Error('upstream down'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(loader.snapshot.ok, false);
  assert.equal(loader.snapshot.total, null, '失败快照不得把 total 变成 0');
  assert.match(loader.error, /upstream down/);

  const recovered = await loader.refresh();
  assert.equal(recovered.total, 3);

  const pending = loader.refresh();
  loader.stop();
  late.resolve(snapshot(99));
  await pending;
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(loader.snapshot.total, 3, 'stop 后的迟到响应不得回写旧 generation 的状态');
  assert.equal(loader.started, false);
});
