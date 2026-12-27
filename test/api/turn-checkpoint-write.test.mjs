import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * P5 · turn_checkpoint / response_binding 写入 API 验收（只验存储层，不切运行时）。
 *
 * 这里断言的是「库里到底写了什么」：读写都经过 store 的公开方法，另开一条只读连接
 * 看磁盘，避免被测路径的自述单独成立。重点：
 *   1. turn_status 与 state 是两套词表，blocked 必须能写进去；
 *   2. 版本单调（低版本覆盖不了高版本）与首次绑定不可覆盖；
 *   3. 绑定用到的三个范围字段与 S1a 的内存语义一字不差；
 *   4. 正文、参数、原始 callSignature 不进库。
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-turn-checkpoint-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');

const {
  createResponsesStore,
  TURN_SCHEMA_VERSION,
  legacyStateForTurnStatus,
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

function openDb(directory) {
  const database = new DatabaseSync(path.join(directory, 'responses.sqlite'));
  database.exec('PRAGMA busy_timeout = 2000');
  database.exec('PRAGMA foreign_keys = ON');
  return database;
}

function baseCheckpoint(overrides = {}) {
  return {
    turnKey: 'turn-1',
    conversationKey: 'conv-1',
    sessionScope: 'scope-1',
    status: 'working',
    version: 1,
    steps: [{ id: 'step-1', label: '模型步骤原文', done: false }],
    wait: null,
    dispatchedActions: [],
    noProgress: 0,
    choiceGateBudgetUsed: 0,
    updatedAt: 1000,
    ...overrides,
  };
}

test('建-读往返：四种 status 各写一次，turn_status 精确、state 按显式映射', async (t) => {
  const directory = freshDirectory('roundtrip');
  const store = createResponsesStore({ directory });
  t.after(() => store.close());

  const statuses = ['working', 'waiting', 'done', 'blocked'];
  const expectedStates = {
    working: 'working',
    waiting: 'wait',
    done: 'final',
    blocked: 'final',
  };
  for (const [index, status] of statuses.entries()) {
    assert.equal(legacyStateForTurnStatus(status), expectedStates[status]);
    const turnKey = `turn-${status}`;
    const conversationKey = `conv-${status}`;
    const saved = await store.saveTurnCheckpoint(baseCheckpoint({
      turnKey,
      conversationKey,
      status,
      version: 3,
      noProgress: 2,
      choiceGateBudgetUsed: 1,
      updatedAt: 1000 + index,
    }));
    assert.deepEqual(saved, {
      ok: true,
      changed: 1,
      turnKey,
      version: 3,
      status,
      state: expectedStates[status],
    });

    assert.deepEqual(await store.readTurnCheckpoint(turnKey), {
      turnKey,
      conversationKey,
      sessionScope: 'scope-1',
      status,
      state: expectedStates[status],
      version: 3,
      steps: [{ id: 'step-1', done: false }],
      wait: null,
      dispatchedActions: [],
      noProgress: 2,
      choiceGateBudgetUsed: 1,
      updatedAt: 1000 + index,
    });
  }

  // 会话行是检查点的父级：不存在时必须在同一个事务里补上，否则外键会挡写入。
  const database = openDb(directory);
  const conversation = database.prepare(
    'SELECT session_scope FROM turn_conversation WHERE conversation_key = ?',
  ).get('conv-working');
  const conversations = database.prepare('SELECT COUNT(*) AS n FROM turn_conversation').get();
  database.close();
  assert.equal(conversation?.session_scope, 'scope-1');
  assert.equal(Number(conversations.n), 4);
});

test('版本单调：先 v5 再 v3 拒绝，同版本重写允许且 changed:1，库里仍是 v5', async (t) => {
  const store = createResponsesStore({ directory: freshDirectory('version') });
  t.after(() => store.close());
  await store.migrate();

  const first = await store.saveTurnCheckpoint(baseCheckpoint({ version: 5, updatedAt: 500 }));
  assert.equal(first.ok, true);
  assert.equal(first.changed, 1);

  const stale = await store.saveTurnCheckpoint(baseCheckpoint({ version: 3, updatedAt: 300 }));
  assert.deepEqual(stale, {
    ok: false,
    reason: 'version_conflict',
    changed: 0,
    turnKey: 'turn-1',
    currentVersion: 5,
  });
  const afterStale = await store.readTurnCheckpoint('turn-1');
  assert.equal(afterStale.version, 5);
  assert.equal(afterStale.updatedAt, 500);

  const replay = await store.saveTurnCheckpoint(baseCheckpoint({
    version: 5,
    updatedAt: 600,
    dispatchedActions: ['tool:{"q":"new"}'],
  }));
  assert.equal(replay.ok, true);
  assert.equal(replay.changed, 1);
  const afterReplay = await store.readTurnCheckpoint('turn-1');
  assert.equal(afterReplay.version, 5);
  assert.equal(afterReplay.updatedAt, 600);
  // 同版本覆盖必须把每个投影列都写进去，不能只改时间戳。
  assert.equal(afterReplay.dispatchedActions.length, 1);
  assert.match(afterReplay.dispatchedActions[0], /^[0-9a-f]{16}$/);
});

test('首次绑定不可覆盖：冲突返回 existing、同值 replayed，父绑定只读', async (t) => {
  const store = createResponsesStore({ directory: freshDirectory('binding') });
  t.after(() => store.close());
  await store.migrate();
  await store.saveTurnCheckpoint(baseCheckpoint({ turnKey: 'turn-a', conversationKey: 'conv-a' }));
  await store.saveTurnCheckpoint(baseCheckpoint({ turnKey: 'turn-b', conversationKey: 'conv-b' }));

  const first = await store.bindResponse({
    responseId: 'resp-1',
    turnKey: 'turn-a',
    conversationKey: 'conv-a',
    scope: 'scope-1',
  });
  assert.equal(first.ok, true);
  assert.equal(first.replayed, false);
  assert.equal(first.changed, 1);

  const conflict = await store.bindResponse({
    responseId: 'resp-1',
    turnKey: 'turn-b',
    conversationKey: 'conv-b',
    scope: 'scope-1',
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.reason, 'conflict');
  assert.equal(conflict.changed, 0);
  assert.equal(conflict.existing.responseId, 'resp-1');
  assert.equal(conflict.existing.turnKey, 'turn-a');

  const replay = await store.bindResponse({
    responseId: 'resp-1',
    turnKey: 'turn-a',
    conversationKey: 'conv-a',
    scope: 'scope-1',
  });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.changed, 0);

  // 父绑定只读：以 P 为 parentId 绑定子记录，P 的整行与回合行都不许被碰。
  const parent = await store.bindResponse({
    responseId: 'resp-parent',
    turnKey: 'turn-a',
    conversationKey: 'conv-a',
    scope: 'scope-1',
  });
  assert.equal(parent.ok, true);
  const parentBefore = await store.readResponseBinding('resp-parent', { scope: 'scope-1' });
  const checkpointBefore = await store.readTurnCheckpoint('turn-a');

  const child = await store.bindResponse({
    responseId: 'resp-child',
    turnKey: 'turn-a',
    conversationKey: 'conv-a',
    scope: 'scope-1',
    parentId: 'resp-parent',
    parentVersion: 7,
  });
  assert.equal(child.ok, true);
  assert.equal(child.binding.parentId, 'resp-parent');
  assert.equal(child.binding.parentVersion, 7);
  assert.deepEqual(await store.readResponseBinding('resp-parent', { scope: 'scope-1' }), parentBefore);
  assert.deepEqual(await store.readTurnCheckpoint('turn-a'), checkpointBefore);
});

test('scope 严格对称：两边都空命中；带范围拒绝空请求；空绑定拒绝带范围请求', async (t) => {
  const store = createResponsesStore({ directory: freshDirectory('scope') });
  t.after(() => store.close());
  await store.migrate();
  await store.saveTurnCheckpoint(baseCheckpoint());

  await store.bindResponse({
    responseId: 'resp-empty', turnKey: 'turn-1', conversationKey: 'conv-1', scope: '',
  });
  assert.ok(await store.readResponseBinding('resp-empty'));
  assert.ok(await store.readResponseBinding('resp-empty', { scope: '' }));

  await store.bindResponse({
    responseId: 'resp-scoped', turnKey: 'turn-1', conversationKey: 'conv-1', scope: 'scope-a',
  });
  assert.ok(await store.readResponseBinding('resp-scoped', { scope: 'scope-a' }));
  assert.equal(await store.readResponseBinding('resp-scoped'), null);
  assert.equal(await store.readResponseBinding('resp-scoped', { scope: '' }), null);

  await store.bindResponse({
    responseId: 'resp-empty-2', turnKey: 'turn-1', conversationKey: 'conv-1', scope: '',
  });
  assert.equal(await store.readResponseBinding('resp-empty-2', { scope: 'scope-a' }), null);
});

test('turn_missing：绑定指向不存在的 turnKey → ok:false，不抛错也不产生行', async (t) => {
  const directory = freshDirectory('missing');
  const store = createResponsesStore({ directory });
  t.after(() => store.close());
  await store.migrate();

  const result = await store.bindResponse({
    responseId: 'resp-ghost',
    turnKey: 'turn-ghost',
    conversationKey: 'conv-ghost',
    scope: '',
  });
  assert.deepEqual(result, { ok: false, reason: 'turn_missing', changed: 0 });

  const database = openDb(directory);
  const rows = database.prepare('SELECT COUNT(*) AS n FROM response_binding').get();
  database.close();
  assert.equal(Number(rows.n), 0);
});

test('级联与审计：删 checkpoint 后 binding 归零，审计流水保留', async (t) => {
  const directory = freshDirectory('cascade');
  const store = createResponsesStore({ directory });
  t.after(() => store.close());
  await store.migrate();
  await store.saveTurnCheckpoint(baseCheckpoint());
  await store.bindResponse({
    responseId: 'resp-cascade', turnKey: 'turn-1', conversationKey: 'conv-1', scope: '',
  });

  const database = openDb(directory);
  database.prepare(
    'INSERT INTO turn_audit_log(conversation_key, event_type, at) VALUES (?, ?, ?)',
  ).run('conv-1', 'checkpoint_deleted', 123);
  database.prepare('DELETE FROM turn_checkpoint WHERE id = ?').run('turn-1');
  const bindings = database.prepare('SELECT COUNT(*) AS n FROM response_binding').get();
  const audit = database.prepare('SELECT COUNT(*) AS n FROM turn_audit_log').get();
  database.close();

  assert.equal(Number(bindings.n), 0, 'ON DELETE CASCADE 必须带走绑定');
  assert.equal(Number(audit.n), 1, 'append-only 审计流水不得被级联删除');
});

test('泄露断言：正文、参数与原始 callSignature 进不了库，也进不了读回投影', async (t) => {
  const directory = freshDirectory('leak');
  const store = createResponsesStore({ directory });
  t.after(() => store.close());
  await store.migrate();

  await store.saveTurnCheckpoint(baseCheckpoint({
    turnKey: 'turn-leak',
    steps: [{
      id: 'step-1',
      label: '模型步骤原文 LEAK-BODY-9f3a',
      body: 'LEAK-BODY-9f3a',
      done: true,
    }],
    wait: {
      choiceId: 'choice-1',
      options: ['LEAK-BODY-9f3a option'],
      userText: 'LEAK-BODY-9f3a user text',
      since: 99,
    },
    dispatchedActions: ['tool:{"query":"LEAK-ARGS-7c2d"}'],
  }));

  const read = await store.readTurnCheckpoint('turn-leak');
  assert.deepEqual(read.steps, [{ id: 'step-1', done: true }]);
  assert.deepEqual(read.wait, { choiceId: 'choice-1', optionCount: 1, since: 99 });
  assert.equal(read.dispatchedActions.length, 1);
  assert.match(read.dispatchedActions[0], /^[0-9a-f]{16}$/);

  const projected = JSON.stringify(read);
  const database = openDb(directory);
  const row = database.prepare('SELECT * FROM turn_checkpoint WHERE id = ?').get('turn-leak');
  database.close();
  const raw = JSON.stringify(row);
  for (const marker of ['LEAK-BODY-9f3a', 'LEAK-ARGS-7c2d']) {
    assert.equal(projected.includes(marker), false, `读回投影泄露了 ${marker}`);
    assert.equal(raw.includes(marker), false, `库里泄露了 ${marker}`);
  }
});

test('迁移重复：migrate 三跑 → version 5、台账 1..5、外键干净、列都在', async (t) => {
  const directory = freshDirectory('migrate');
  const store = createResponsesStore({ directory });
  t.after(() => store.close());

  const runs = [];
  for (let index = 0; index < 3; index += 1) runs.push(await store.migrate());
  for (const run of runs) {
    assert.equal(run.version, 5);
    assert.equal(run.target, 5);
    assert.equal(run.foreignKeysEnabled, true);
    assert.deepEqual(run.foreignKeyViolations, []);
  }
  assert.deepEqual(runs.map((run) => run.applied), [[], [], []]);
  assert.equal(TURN_SCHEMA_VERSION, 5);

  const database = openDb(directory);
  const versions = database.prepare('SELECT version FROM schema_migrations ORDER BY version')
    .all().map((row) => Number(row.version));
  const violations = database.prepare('PRAGMA foreign_key_check').all();
  const checkpointColumns = database.prepare('PRAGMA table_info(turn_checkpoint)').all();
  const bindingColumns = database.prepare('PRAGMA table_info(response_binding)').all();
  database.close();

  assert.deepEqual(versions, [1, 2, 3, 4, 5]);
  assert.deepEqual(violations, []);
  assert.ok(checkpointColumns.some((row) => row.name === 'turn_status' && row.type === 'TEXT'));
  for (const name of ['scope', 'parent_id', 'parent_version']) {
    assert.ok(bindingColumns.some((row) => row.name === name), `缺列 ${name}`);
  }
  assert.equal(
    bindingColumns.find((row) => row.name === 'parent_version').type,
    'INTEGER',
  );
});
