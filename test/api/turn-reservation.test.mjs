import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * P4b · S3b 权威预留与查证的准入验证（只验机制，不切运行时）。
 *
 * 这里断言的全是「库里到底发生了什么」：另一个只读连接看磁盘，store 自己的返回值只是
 * 被测路径的自述。三条不能松的判据：
 *   1. 父版本不符或槽位已被消费时，版本与消费记录都不许动；
 *   2. 同一个 operationId 重发不许二次 +1 版本（超时后重发是正常路径，不是异常路径）；
 *   3. 「读不到库」绝不能落成「没写进去」——那正是恢复路径重发已执行动作的入口。
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-turn-reservation-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');

const {
  createResponsesStore,
  TURN_SCHEMA_VERSION,
  RESERVATION_DELIVERY_STATES,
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

/**
 * 造一个回合行（带上迁移 4 加的 version 列）。
 * turn_checkpoint 目前没有任何写入 API——S3b 的权威恢复还没接线，这一轮只有存储层机制，
 * 所以夹具必须自己把「父版本」写进库，才谈得上校验它。
 */
function seedTurn(directory, { turnKey = 'turn-1', conversationKey = 'conv-1', version = 0 } = {}) {
  const database = openDb(directory);
  database.prepare(
    `INSERT INTO turn_conversation(conversation_key, session_scope, created_at, updated_at)
     VALUES (?, ?, ?, ?)`,
  ).run(conversationKey, 'scope-1', 1000, 1000);
  database.prepare(
    `INSERT INTO turn_checkpoint(
       id, conversation_key, session_scope, version, created_at, updated_at, accessed_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(turnKey, conversationKey, 'scope-1', version, 1000, 1000, 1000);
  database.close();
}

function reservationRows(directory) {
  const database = openDb(directory);
  const rows = database.prepare(
    'SELECT operation_id, turn_key, choice_id, slot, version, delivery_state, at FROM turn_reservation',
  ).all();
  database.close();
  return rows;
}

function checkpointVersion(directory, turnKey = 'turn-1') {
  const database = openDb(directory);
  const row = database.prepare('SELECT version FROM turn_checkpoint WHERE id = ?').get(turnKey);
  database.close();
  return row ? Number(row.version) : null;
}

function args(overrides = {}) {
  return {
    turnKey: 'turn-1',
    expectedVersion: 0,
    choiceId: 'choice-1',
    slot: 'slot-a',
    operationId: 'op-1',
    at: 111,
    ...overrides,
  };
}

test('版本冲突：expectedVersion 与库里不符 → version_conflict，版本不变且没有消费记录', async (t) => {
  const directory = freshDirectory('version-conflict');
  const store = createResponsesStore({ directory });
  t.after(async () => {
    await store.close();
  });
  await store.migrate();
  seedTurn(directory, { version: 0 });

  const result = await store.reserveTurnSlot(args({ expectedVersion: 3 }));
  assert.deepEqual(result, {
    ok: false,
    reason: 'version_conflict',
    changed: 0,
    operationId: 'op-1',
    currentVersion: 0,
  });

  // 库里必须一个字节都没动：版本还是 0，消费记录 0 条。
  assert.equal(checkpointVersion(directory), 0);
  assert.deepEqual(reservationRows(directory), []);

  // 冲突是「确定没写进去」，所以查证必须是 absent，而不是 unknown。
  const verified = await store.verifyOperation('op-1');
  assert.equal(verified.state, 'absent');
});

test('共享确认槽只能消费一次：同槽换操作号 → slot_consumed 指向已有操作', async (t) => {
  const directory = freshDirectory('slot-consumed');
  const store = createResponsesStore({ directory });
  t.after(async () => {
    await store.close();
  });
  await store.migrate();
  seedTurn(directory, { version: 0 });

  const first = await store.reserveTurnSlot(args());
  assert.equal(first.ok, true);
  assert.equal(first.replayed, false);
  assert.equal(first.changed, 1);
  assert.equal(first.version, 1);

  // 父版本已经 +1，第二条按当前版本重发：它要撞的是槽位，不是版本。
  const second = await store.reserveTurnSlot(args({ expectedVersion: 1, operationId: 'op-2' }));
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'slot_consumed');
  assert.equal(second.changed, 0);
  // 口径：operationId 带的是「已经有记录的那个号」，请求自己的号另放一个字段。
  assert.equal(second.operationId, 'op-1');
  assert.equal(second.requestedOperationId, 'op-2');

  assert.equal(checkpointVersion(directory), 1);
  assert.deepEqual(reservationRows(directory).map((row) => row.operation_id), ['op-1']);
});

test('操作幂等：同一 operationId 重发 3 次 → 只 +1 版本、只有 1 条记录', async (t) => {
  const directory = freshDirectory('idempotent');
  const store = createResponsesStore({ directory });
  t.after(async () => {
    await store.close();
  });
  await store.migrate();
  seedTurn(directory, { version: 0 });

  const outcomes = [];
  // 三次都用同一个 expectedVersion 0：超时后重发的调用方手里就是那个旧版本，
  // 若幂等短路排在版本校验之后，第二次就会变成 version_conflict。
  for (let index = 0; index < 3; index += 1) {
    outcomes.push(await store.reserveTurnSlot(args()));
  }

  assert.deepEqual(outcomes.map((item) => item.ok), [true, true, true]);
  assert.deepEqual(outcomes.map((item) => item.replayed), [false, true, true]);
  // 重放不产生第二个事实：影响行数是 0，版本号回的是同一个。
  assert.deepEqual(outcomes.map((item) => item.changed), [1, 0, 0]);
  assert.deepEqual(outcomes.map((item) => item.version), [1, 1, 1]);

  assert.equal(checkpointVersion(directory), 1);
  assert.equal(reservationRows(directory).length, 1);
});

test('受影响行数：成功恰好 1；版本冲突、槽位已消费、回合不存在都是 0', async (t) => {
  const directory = freshDirectory('changed-rows');
  const store = createResponsesStore({ directory });
  t.after(async () => {
    await store.close();
  });
  await store.migrate();
  seedTurn(directory, { version: 0 });

  const success = await store.reserveTurnSlot(args());
  assert.equal(success.changed, 1, '成功预留的受影响行数必须恰好是 1');

  const conflict = await store.reserveTurnSlot(args({
    expectedVersion: 7,
    operationId: 'op-conflict',
    slot: 'slot-b',
  }));
  assert.equal(conflict.reason, 'version_conflict');
  assert.equal(conflict.changed, 0);

  const consumed = await store.reserveTurnSlot(args({ expectedVersion: 1, operationId: 'op-2' }));
  assert.equal(consumed.reason, 'slot_consumed');
  assert.equal(consumed.changed, 0);

  const missing = await store.reserveTurnSlot(args({ turnKey: 'turn-missing', operationId: 'op-3' }));
  assert.equal(missing.reason, 'turn_missing');
  assert.equal(missing.changed, 0);
  assert.equal(missing.currentVersion, null);

  assert.equal(checkpointVersion(directory), 1);
  assert.equal(reservationRows(directory).length, 1);
});

/**
 * 竞争必须落在真实盘上才测得到：tmpfs 的锁几乎不排队，同一个用例在那里会随机通过。
 * 优先用 $HOME（本机 ext4），不可写才退回 os.tmpdir()，也可以用 WB_P4A_DISK_ROOT 指定。
 */
function raceDirectory(sequence) {
  let base = process.env.WB_P4A_DISK_ROOT || os.homedir();
  try {
    fs.accessSync(base, fs.constants.W_OK);
  } catch {
    base = os.tmpdir();
  }
  const directory = path.join(base, `.wb-reservation-race-${process.pid}-${sequence}`);
  fs.rmSync(directory, { recursive: true, force: true });
  fs.mkdirSync(directory, { recursive: true });
  return { directory, base };
}

test('两连接竞争：5 轮里恰好一个 ok，库里 1 条消费记录、版本只 +1', async () => {
  const rounds = [];
  let base = '';
  for (let round = 0; round < 5; round += 1) {
    const raced = raceDirectory(round);
    base = raced.directory;
    const { directory } = raced;
    // 两个独立 store = 两个 Worker = 两条连接；同一刻发出同一个槽位的预留请求。
    const first = createResponsesStore({ directory });
    const second = createResponsesStore({ directory });
    try {
      // 启动串行：这一轮测的是预留争用，不是「两个连接同时做首次迁移」（那有独立用例）。
      await first.migrate();
      await second.migrate();
      seedTurn(directory, { version: 0 });
      const startedAt = performance.now();
      const outcomes = await Promise.all([
        first.reserveTurnSlot(args({ operationId: `round-${round}-a` })),
        second.reserveTurnSlot(args({ operationId: `round-${round}-b` })),
      ]);
      const elapsedMs = Math.round(performance.now() - startedAt);
      const detail = `第 ${round} 轮 ${JSON.stringify(outcomes)} 耗时 ${elapsedMs}ms`;

      const winners = outcomes.filter((item) => item.ok === true);
      const losers = outcomes.filter((item) => item.ok === false);
      assert.equal(winners.length, 1, `必须恰好一个成功 ${detail}`);
      assert.equal(winners[0].changed, 1, `成功那条的受影响行数必须是 1 ${detail}`);
      assert.equal(losers.length, 1, detail);
      assert.ok(
        ['version_conflict', 'slot_consumed'].includes(losers[0].reason),
        `输的一方只能是版本冲突或槽位已消费 ${detail}`,
      );
      assert.equal(losers[0].changed, 0, detail);

      const rows = reservationRows(directory);
      assert.equal(rows.length, 1, `库里只允许一条消费记录 ${detail}`);
      assert.equal(checkpointVersion(directory), 1, `版本只允许 +1 ${detail}`);
      rounds.push({ round, elapsedMs, reasons: outcomes.map((item) => item.reason || 'ok') });
    } finally {
      await first.close();
      await second.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }

  // 真实盘证据：文件系统类型由 statfs 给出（0xef53 = ext4），路径与每轮耗时一起留档。
  let fsType = 'unknown';
  try {
    // base 是刚被删掉的竞态目录本身，取它的父目录问文件系统类型。
    fsType = `0x${fs.statfsSync(path.dirname(base)).type.toString(16)}`;
  } catch {
    fsType = 'statfs-failed';
  }
  console.log('[reservation] 两连接竞争 5 轮：', JSON.stringify({
    diskRoot: base,
    fsType,
    perRoundMs: rounds.map((item) => item.elapsedMs),
    totalMs: rounds.reduce((sum, item) => sum + item.elapsedMs, 0),
    perRoundReasons: rounds.map((item) => item.reasons),
  }));
});

test('查证三态：applied / absent / unknown（读不到库不许当 absent）', async (t) => {
  const directory = freshDirectory('verify-three');
  const store = createResponsesStore({ directory });
  t.after(async () => {
    await store.close();
  });
  await store.migrate();
  seedTurn(directory, { version: 0 });
  const reserved = await store.reserveTurnSlot(args());
  assert.equal(reserved.ok, true);

  const applied = await store.verifyOperation('op-1');
  assert.deepEqual(applied, {
    state: 'applied',
    operationId: 'op-1',
    turnKey: 'turn-1',
    choiceId: 'choice-1',
    slot: 'slot-a',
    version: 1,
    deliveryState: 'reserved',
    at: 111,
  });

  // 明确读到库、确实没有这条：absent。
  assert.deepEqual(await store.verifyOperation('op-never'), {
    state: 'absent',
    operationId: 'op-never',
  });

  // a) 库不可用（node:sqlite 缺失）：连读都读不到 → unknown。
  const blind = createResponsesStore({ directory: freshDirectory('verify-blind'), sqliteModule: false });
  t.after(async () => {
    await blind.close();
  });
  const blindResult = await blind.verifyOperation('op-1');
  assert.equal(blindResult.state, 'unknown');
  assert.equal(blindResult.error.code, 'SQLITE_UNAVAILABLE');

  // b) 库连不上（路径的父目录不存在，Worker 起不来）：同样是 unknown，不是 absent。
  const broken = createResponsesStore({ directory: freshDirectory('verify-broken') });
  t.after(async () => {
    await broken.close();
  });
  broken.setPath(path.join(tmp, 'no-such-dir', 'responses.sqlite'));
  const brokenResult = await broken.verifyOperation('op-1');
  assert.equal(brokenResult.state, 'unknown');
  // 具体错误码取决于失败落在哪一层（打开库失败是 CANTOPEN/14），不变量只有一条：
  // 读不到库时必须 unknown，绝不许被读成 absent。
  assert.equal(brokenResult.error.errcode, 14, JSON.stringify(brokenResult.error));

  // 反证：库里那条记录仍在，unknown 从来没有把「有的」写没。
  assert.equal(reservationRows(directory).length, 1);
});

test('delivery_state 三态：reserved → delivered / unknown，非法值被 CHECK 挡住', async (t) => {
  const directory = freshDirectory('delivery-state');
  const store = createResponsesStore({ directory });
  t.after(async () => {
    await store.close();
  });
  await store.migrate();
  seedTurn(directory, { version: 0 });

  await store.reserveTurnSlot(args({ operationId: 'op-1', slot: 'slot-a', at: 101 }));
  const reservedState = await store.readReservationState('turn-1');
  assert.equal(reservedState.pendingDelivery.state, 'reserved');

  const delivered = await store.markDelivery({ operationId: 'op-1', state: 'delivered' });
  assert.deepEqual(delivered, {
    updated: 1,
    operationId: 'op-1',
    state: 'delivered',
    previous: 'reserved',
  });
  assert.equal((await store.readReservationState('turn-1')).pendingDelivery.state, 'delivered');

  // 第二条预留（不同槽位）证明三态是并存的，不是全局开关。
  await store.reserveTurnSlot(args({ expectedVersion: 1, operationId: 'op-2', slot: 'slot-b', at: 202 }));
  const unknownMark = await store.markDelivery({ operationId: 'op-2', state: 'unknown' });
  assert.equal(unknownMark.state, 'unknown');
  const afterUnknown = await store.readReservationState('turn-1');
  assert.equal(afterUnknown.pendingDelivery.state, 'unknown');
  assert.equal(afterUnknown.pendingDelivery.operationId, 'op-2');

  // 已交付是终态：写回「未知」会让上层重发一个已经发出去的动作。
  const refused = await store.markDelivery({ operationId: 'op-1', state: 'unknown' });
  assert.equal(refused.updated, 0);
  assert.equal(refused.refused, 'delivered_is_terminal');
  assert.equal(refused.state, 'delivered');

  // 应用层先拦一次非法值……
  await assert.rejects(
    () => store.markDelivery({ operationId: 'op-1', state: 'half-delivered' }),
    (error) => error.code === 'RESERVATION_STATE_INVALID',
  );

  // ……数据库的 CHECK 再兜一次：绕过应用层也写不进去。
  const database = openDb(directory);
  assert.throws(() => database.prepare(
    `INSERT INTO turn_reservation(operation_id, turn_key, choice_id, slot, version, delivery_state, at)
     VALUES ('op-raw', 'turn-1', 'choice-1', 'slot-raw', 1, 'half-delivered', 1)`,
  ).run(), /CHECK constraint failed/);
  assert.throws(() => database.prepare(
    "UPDATE turn_reservation SET delivery_state = 'delivered-ish' WHERE operation_id = 'op-1'",
  ).run(), /CHECK constraint failed/);
  const states = database.prepare(
    'SELECT operation_id, delivery_state FROM turn_reservation ORDER BY at',
  ).all().map((row) => [row.operation_id, row.delivery_state]);
  database.close();
  assert.deepEqual(states, [['op-1', 'delivered'], ['op-2', 'unknown']]);
  assert.deepEqual([...RESERVATION_DELIVERY_STATES], ['reserved', 'delivered', 'unknown']);
});

test('超时与 errcode 5 都落成 unknown，且确认没有落库', async (t) => {
  const directory = freshDirectory('unknown-outcomes');
  const healthy = createResponsesStore({ directory });
  t.after(async () => {
    await healthy.close();
  });
  await healthy.migrate();
  seedTurn(directory, { version: 0 });

  // a) 占锁超过 busy_timeout：BEGIN IMMEDIATE 拿不到写锁，errcode 5 不许被当成「失败」。
  const lockWait = createResponsesStore({ directory, busyTimeoutMs: 200, writeTimeoutMs: 4000 });
  const holder = new DatabaseSync(path.join(directory, 'responses.sqlite'));
  holder.exec('PRAGMA busy_timeout = 200');
  holder.exec('BEGIN IMMEDIATE');
  holder.prepare(
    `INSERT INTO responses(id, created_at, bytes, status, body_json)
     VALUES ('holder', 1, 2, 'completed', '{}')`,
  ).run();
  try {
    const busy = await lockWait.reserveTurnSlot(args({ operationId: 'op-busy' }));
    assert.equal(busy.ok, false);
    assert.equal(busy.reason, 'unknown');
    assert.equal(busy.changed, 0);
    assert.equal(busy.error.errcode, 5, `必须带出真实的 errcode：${JSON.stringify(busy.error)}`);
    assert.ok(busy.error.attempts >= 1, JSON.stringify(busy.error));
  } finally {
    try {
      holder.exec('COMMIT');
    } catch {
      // 事务可能已被 SQLite 回滚，这里只关心锁放掉。
    }
    holder.close();
    await lockWait.close();
  }
  // 锁放开后查证：BUSY 那条确实没写进去 —— 但这是**查证**的结论，不是超时的结论。
  assert.deepEqual(await healthy.verifyOperation('op-busy'), {
    state: 'absent',
    operationId: 'op-busy',
  });

  // b) 主线程等不到 Worker（超时）：同样是 unknown，绝不落成「失败可直接重发」。
  const slow = createResponsesStore({ directory, slowForTestMs: 1200, writeTimeoutMs: 300 });
  t.after(async () => {
    await slow.close();
  });
  const timedOut = await slow.reserveTurnSlot(args({ operationId: 'op-timeout' }));
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.reason, 'unknown');
  assert.equal(timedOut.error.code, 'ETIMEDOUT');
  assert.deepEqual(await healthy.verifyOperation('op-timeout'), {
    state: 'absent',
    operationId: 'op-timeout',
  });

  // 两次「未知」都没有改动父版本与消费记录。
  assert.equal(checkpointVersion(directory), 0);
  assert.deepEqual(reservationRows(directory), []);
});

test('readReservationState 投影：版本、已消费槽位、待交付三态', async (t) => {
  const directory = freshDirectory('state-projection');
  const store = createResponsesStore({ directory });
  t.after(async () => {
    await store.close();
  });
  await store.migrate();
  seedTurn(directory, { version: 0 });

  const empty = await store.readReservationState('turn-1');
  assert.deepEqual(empty, {
    turnKey: 'turn-1',
    version: 0,
    consumed: [],
    pendingDelivery: null,
  });

  await store.reserveTurnSlot(args({ operationId: 'op-1', choiceId: 'choice-1', slot: 'slot-a', at: 11 }));
  await store.reserveTurnSlot(args({
    expectedVersion: 1,
    operationId: 'op-2',
    choiceId: 'choice-2',
    slot: 'slot-b',
    at: 22,
  }));

  const state = await store.readReservationState('turn-1');
  assert.equal(state.version, 2);
  assert.deepEqual(state.consumed, [
    { choiceId: 'choice-1', slot: 'slot-a', operationId: 'op-1', at: 11 },
    { choiceId: 'choice-2', slot: 'slot-b', operationId: 'op-2', at: 22 },
  ]);
  // 待交付三态取最新一条预留记录的结论：更新的预留覆盖旧结论。
  assert.deepEqual(state.pendingDelivery, {
    state: 'reserved',
    operationId: 'op-2',
    choiceId: 'choice-2',
    slot: 'slot-b',
  });
  assert.equal(TURN_SCHEMA_VERSION, 5);
});
