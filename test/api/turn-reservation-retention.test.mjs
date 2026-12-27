import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * P6 · 消费标记保留期 + 启动预热（S3b 准入的剩余两条工程缺口）。
 *
 * 两个不变量：
 *   1. 清理只能动终态（delivered / unknown）；reserved 行任何年龄都不许删——
 *      删掉一条没交付的预留等于重新打开确认槽，同一次授权就能被执行第二次。
 *   2. 启动预热有独立且更长的有界预算：两个全新 store 同刻首启必须都成功；
 *      预算耗尽后仍必须交回 errcode 5 + attempts，不能把故障藏进无限重试。
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-turn-reservation-retention-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');

const {
  createResponsesStore,
  TURN_SCHEMA_VERSION,
  RESERVATION_RETENTION_MS,
} = await import('../../src/responses-store.js');
const { DatabaseSync } = await import('node:sqlite');

test.after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

let seq = 0;

function freshDirectory(label) {
  seq += 1;
  const directory = path.join(tmp, `${label}-${seq}`);
  fs.mkdirSync(directory, { recursive: true });
  return directory;
}

/** 另开一条连接看磁盘：被测路径不经过它，读到的就是真正的落盘结果。 */
function openDb(directory) {
  const database = new DatabaseSync(path.join(directory, 'responses.sqlite'));
  database.exec('PRAGMA busy_timeout = 2000');
  return database;
}

function insertReservation(directory, {
  operationId,
  turnKey = 'turn-1',
  choiceId = 'choice-1',
  slot = 'slot-a',
  version = 1,
  deliveryState,
  at,
}) {
  const database = openDb(directory);
  database.prepare(
    `INSERT INTO turn_reservation(
       operation_id, turn_key, choice_id, slot, version, delivery_state, at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(operationId, turnKey, choiceId, slot, version, deliveryState, at);
  database.close();
}

function reservationRows(directory) {
  const database = openDb(directory);
  const rows = database.prepare(
    'SELECT operation_id, delivery_state, at FROM turn_reservation ORDER BY operation_id',
  ).all();
  database.close();
  // node:sqlite 返回 null 原型对象，比较前先摊成普通对象，断言才只盯字段。
  return rows.map((row) => ({ ...row }));
}

/**
 * 竞争必须落在真实盘上才测得到：tmpfs 的锁几乎不排队，同一个用例在那里会随机通过。
 * 优先用 $HOME（本机 ext4），不可写才退回 os.tmpdir()，也可以用 WB_P6_DISK_ROOT 指定。
 */
function realDiskRoot() {
  let base = process.env.WB_P6_DISK_ROOT || os.homedir();
  try {
    fs.accessSync(base, fs.constants.W_OK);
  } catch {
    base = os.tmpdir();
  }
  return base;
}

test('只删终态：delivered/unknown 过期被删，reserved 永远保留', async (t) => {
  const directory = freshDirectory('cleanup-terminal-only');
  const NOW = 5_000_000_000;
  const retentionMs = RESERVATION_RETENTION_MS;
  const store = createResponsesStore({
    directory,
    now: () => NOW,
    reservationRetentionMs: retentionMs,
  });
  t.after(async () => {
    await store.close();
  });
  await store.migrate();

  const oldAt = NOW - retentionMs - 1;
  insertReservation(directory, { operationId: 'op-delivered', slot: 'slot-a', deliveryState: 'delivered', at: oldAt });
  insertReservation(directory, { operationId: 'op-unknown', slot: 'slot-b', deliveryState: 'unknown', at: oldAt });
  insertReservation(directory, { operationId: 'op-reserved', slot: 'slot-c', deliveryState: 'reserved', at: oldAt });

  assert.deepEqual(await store.reservationStats(), {
    total: 3,
    reserved: 1,
    delivered: 1,
    unknown: 1,
  });

  const result = await store.cleanupReservations();
  assert.deepEqual(result, { deleted: 2, remaining: 1, reservedBlocked: 1 });

  // reserved 那条必须还在：它证明「任何年龄都不许删」，而不是碰巧没到截止时间。
  assert.deepEqual(reservationRows(directory), [
    { operation_id: 'op-reserved', delivery_state: 'reserved', at: oldAt },
  ]);
  assert.deepEqual(await store.reservationStats(), {
    total: 1,
    reserved: 1,
    delivered: 0,
    unknown: 0,
  });
});

test('保留期内不删：窗口按毫秒算，边界 at === cutoff 也不删', async (t) => {
  const directory = freshDirectory('cleanup-inside-window');
  const NOW = 6_000_000_000;
  const retentionMs = RESERVATION_RETENTION_MS;
  const store = createResponsesStore({
    directory,
    now: () => NOW,
    reservationRetentionMs: retentionMs,
  });
  t.after(async () => {
    await store.close();
  });
  await store.migrate();

  insertReservation(directory, {
    operationId: 'op-inside',
    slot: 'slot-a',
    deliveryState: 'delivered',
    at: NOW - retentionMs + 1,
  });
  // 严格小于才删：正好落在截止点上的行仍属于保留窗口。
  insertReservation(directory, {
    operationId: 'op-boundary',
    slot: 'slot-b',
    deliveryState: 'unknown',
    at: NOW - retentionMs,
  });

  const result = await store.cleanupReservations();
  assert.deepEqual(result, { deleted: 0, remaining: 2, reservedBlocked: 0 });
  assert.deepEqual(reservationRows(directory).map((row) => row.operation_id), [
    'op-boundary',
    'op-inside',
  ]);
});

test('重复清理幂等：第二次 deleted 0，remaining 与行集合都不变', async (t) => {
  const directory = freshDirectory('cleanup-idempotent');
  const NOW = 7_000_000_000;
  const retentionMs = 60_000;
  const store = createResponsesStore({
    directory,
    now: () => NOW,
    reservationRetentionMs: retentionMs,
  });
  t.after(async () => {
    await store.close();
  });
  await store.migrate();

  const oldAt = NOW - retentionMs - 1;
  insertReservation(directory, { operationId: 'op-delivered', slot: 'slot-a', deliveryState: 'delivered', at: oldAt });
  insertReservation(directory, { operationId: 'op-unknown', slot: 'slot-b', deliveryState: 'unknown', at: oldAt });
  insertReservation(directory, { operationId: 'op-reserved', slot: 'slot-c', deliveryState: 'reserved', at: oldAt });

  const first = await store.cleanupReservations();
  assert.deepEqual(first, { deleted: 2, remaining: 1, reservedBlocked: 1 });
  const rowsAfterFirst = reservationRows(directory);

  const second = await store.cleanupReservations();
  assert.deepEqual(second, { deleted: 0, remaining: 1, reservedBlocked: 1 });
  assert.deepEqual(reservationRows(directory), rowsAfterFirst);
});

test('保留期可注入：1000ms 与默认值对同一组数据结果不同', async (t) => {
  const NOW = 8_000_000_000;
  const at = NOW - 5_000;
  const seeded = [
    { operationId: 'op-delivered', slot: 'slot-a', deliveryState: 'delivered', at },
    { operationId: 'op-unknown', slot: 'slot-b', deliveryState: 'unknown', at },
  ];

  const shortDirectory = freshDirectory('cleanup-short-retention');
  const shortStore = createResponsesStore({
    directory: shortDirectory,
    now: () => NOW,
    reservationRetentionMs: 1000,
  });
  t.after(async () => {
    await shortStore.close();
  });
  await shortStore.migrate();
  for (const row of seeded) insertReservation(shortDirectory, row);
  const shortResult = await shortStore.cleanupReservations();
  assert.deepEqual(shortResult, { deleted: 2, remaining: 0, reservedBlocked: 0 });

  const defaultDirectory = freshDirectory('cleanup-default-retention');
  const defaultStore = createResponsesStore({ directory: defaultDirectory, now: () => NOW });
  t.after(async () => {
    await defaultStore.close();
  });
  await defaultStore.migrate();
  for (const row of seeded) insertReservation(defaultDirectory, row);
  const defaultResult = await defaultStore.cleanupReservations();
  assert.deepEqual(defaultResult, { deleted: 0, remaining: 2, reservedBlocked: 0 });

  // 证明 30 分钟这个常量真的被默认路径用了，而不是只在测试里自说自话。
  assert.equal(RESERVATION_RETENTION_MS, 30 * 60 * 1000);
  assert.notDeepEqual(shortResult, defaultResult);
});

test('启动预热：两个独立 store 同时 migrate 同一个新库，5 轮两个都成功', async (t) => {
  const base = realDiskRoot();
  const rounds = [];
  for (let round = 0; round < 5; round += 1) {
    const directory = path.join(base, `.wb-p6-startup-${process.pid}-${round}`);
    fs.rmSync(directory, { recursive: true, force: true });
    fs.mkdirSync(directory, { recursive: true });
    const first = createResponsesStore({ directory });
    const second = createResponsesStore({ directory });
    try {
      // 真并发：两个 Worker 在同一起跑线上各自打开同一个新库、各自迁移。
      const startedAt = performance.now();
      const results = await Promise.all([first.migrate(), second.migrate()]);
      const elapsedMs = Math.round(performance.now() - startedAt);

      assert.equal(results[0].version, TURN_SCHEMA_VERSION, `第 ${round} 轮 first ${elapsedMs}ms`);
      assert.equal(results[1].version, TURN_SCHEMA_VERSION, `第 ${round} 轮 second ${elapsedMs}ms`);

      const database = openDb(directory);
      const versions = database.prepare(
        'SELECT version FROM schema_migrations ORDER BY version',
      ).all().map((row) => Number(row.version));
      const violations = database.prepare('PRAGMA foreign_key_check').all();
      database.close();
      assert.deepEqual(versions, Array.from({ length: TURN_SCHEMA_VERSION }, (_, index) => index + 1));
      assert.deepEqual(violations, []);
      rounds.push({ round, elapsedMs });
    } finally {
      await first.close();
      await second.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }

  let fsType = 'unknown';
  try {
    fsType = `0x${fs.statfsSync(base).type.toString(16)}`;
  } catch {
    fsType = 'statfs-failed';
  }
  console.log('[reservation-retention] 启动预热 5 轮：', JSON.stringify({
    diskRoot: base,
    fsType,
    perRoundMs: rounds.map((item) => item.elapsedMs),
    totalMs: rounds.reduce((sum, item) => sum + item.elapsedMs, 0),
  }));
});

/**
 * 自然竞态在这台 NVMe 上只有十几毫秒，旧的 70ms 预算也常常够用；P4b 报告里的失败
 * 是「争用窗口偶尔超过预算」。这里把窗口拉长到 200ms，正面证明新预算真的覆盖了它，
 * 也给区分力自检一个可复现的负向场景（换回 70ms 时这条必红）。
 */
test('启动预热覆盖 >70ms 争用窗口：200ms 外部锁下两个 store 都能起来', async (t) => {
  const base = realDiskRoot();
  const directory = path.join(base, `.wb-p6-startup-slow-lock-${process.pid}`);
  fs.rmSync(directory, { recursive: true, force: true });
  fs.mkdirSync(directory, { recursive: true });
  const dbPath = path.join(directory, 'responses.sqlite');

  const first = createResponsesStore({ directory });
  const second = createResponsesStore({ directory });
  const holder = new DatabaseSync(dbPath);
  holder.exec('PRAGMA busy_timeout = 200');
  holder.exec('BEGIN IMMEDIATE');
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      holder.exec('ROLLBACK');
    } catch {
      // 事务可能已被 SQLite 回滚，这里只关心锁放掉。
    }
    holder.close();
  };
  const timer = setTimeout(release, 200);
  try {
    const startedAt = performance.now();
    const results = await Promise.all([first.migrate(), second.migrate()]);
    const elapsedMs = Math.round(performance.now() - startedAt);
    assert.equal(results[0].version, TURN_SCHEMA_VERSION);
    assert.equal(results[1].version, TURN_SCHEMA_VERSION);
    // 真的撞上了那 200ms：否则这条用例证明不了「覆盖 >70ms」。
    assert.ok(elapsedMs >= 150, `启动没有撞上争用窗口：${elapsedMs}ms`);
  } finally {
    clearTimeout(timer);
    release();
    await first.close();
    await second.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('启动预热有界：外部占锁超过 5000ms 时仍以 errcode 5 + attempts 失败', async (t) => {
  const base = realDiskRoot();
  const directory = path.join(base, `.wb-p6-startup-lock-${process.pid}`);
  fs.rmSync(directory, { recursive: true, force: true });
  fs.mkdirSync(directory, { recursive: true });
  const dbPath = path.join(directory, 'responses.sqlite');

  // 占住写锁：新建连接切 WAL 会立刻拿到 SQLITE_BUSY，而不是等 busy_timeout。
  const holder = new DatabaseSync(dbPath);
  holder.exec('PRAGMA busy_timeout = 200');
  const lockStartedAt = performance.now();
  holder.exec('BEGIN IMMEDIATE');

  const store = createResponsesStore({ directory });
  let elapsedMs = 0;
  let lockHeldMs = 0;
  let failure = null;
  try {
    const startedAt = performance.now();
    await assert.rejects(
      () => store.migrate(),
      (error) => {
        // 有界重试耗尽后必须保留原始判定：errcode 5 是「锁争用」，attempts 是证据。
        failure = { code: error.code, errcode: error.errcode, attempts: error.attempts };
        assert.equal(error.errcode, 5, JSON.stringify({ code: error.code, message: error.message }));
        assert.ok(Number.isInteger(error.attempts) && error.attempts >= 2, `attempts=${error.attempts}`);
        return true;
      },
    );
    elapsedMs = Math.round(performance.now() - startedAt);
    // 预算 5s：必须真的等过一段（不是一次就放弃），也绝不能无限重试。
    assert.ok(elapsedMs >= 3000, `等待时间过短，像是没有重试：${elapsedMs}ms`);
    assert.ok(elapsedMs < 15000, `等待时间无界：${elapsedMs}ms`);
  } finally {
    // 让锁真的跨过 5000ms：失败发生在预算耗尽时（约 4.6-5s），若此刻立刻放锁，
    // 「占锁超过 5000ms」就只是口头描述；这里把占用时间补到 5.2s 再放。
    const held = performance.now() - lockStartedAt;
    if (held < 5200) await new Promise((resolve) => setTimeout(resolve, 5200 - held));
    lockHeldMs = Math.round(performance.now() - lockStartedAt);
    try {
      holder.exec('ROLLBACK');
    } catch {
      // 事务可能已被 SQLite 回滚，这里只关心锁放掉。
    }
    holder.close();
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
  assert.ok(lockHeldMs >= 5000, `外部锁没有占满 5000ms：${lockHeldMs}ms`);
  console.log(
    '[reservation-retention] 启动预热有界：',
    JSON.stringify({ elapsedMs, lockHeldMs, failure }),
  );
});
