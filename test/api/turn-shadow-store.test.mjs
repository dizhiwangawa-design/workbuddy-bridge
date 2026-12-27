import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-turn-shadow-store-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');

const WORKER_SCRIPT = new URL('../../src/responses-store-worker.js', import.meta.url);
const {
  createResponsesStore,
  projectTurnSnapshot,
  SHADOW_QUEUE_LIMIT,
  TURN_SCHEMA_VERSION,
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

/** 另开一条只读连接看磁盘：被测路径不经过它，读到的就是真的落盘结果。 */
function openDb(directory) {
  const database = new DatabaseSync(path.join(directory, 'responses.sqlite'));
  database.exec('PRAGMA busy_timeout = 2000');
  return database;
}

function record(id) {
  return { id, createdAt: Date.now(), body: { id, status: 'completed', output: [] } };
}

function snapshot(overrides = {}) {
  return {
    turnKey: 'turn-1',
    conversationKey: 'conv-1',
    version: 5,
    state: 'wait',
    steps: [{ id: 'step-1', kind: 'message' }],
    pendingChoice: { choiceId: 'choice-1', options: ['a', 'b'] },
    dispatchedSigs: ['sig-a', 'sig-b'],
    noProgressBudgetUsed: 2,
    updatedAt: 1730000000000,
    ...overrides,
  };
}

/**
 * 直接驱动 Worker 协议，用来验证信封字段本身。
 * 不看 responses-store.js 的封装，才能证明「回包用哪个字段带请求号」是协议层的事。
 */
function startWorker(directory) {
  const worker = new Worker(WORKER_SCRIPT, {
    execArgv: [],
    workerData: { dbPath: path.join(directory, 'responses.sqlite'), busyTimeoutMs: 2000 },
  });
  const ready = new Promise((resolve, reject) => {
    worker.on('message', function onMessage(message) {
      if (message?.type === 'ready') {
        worker.off('message', onMessage);
        resolve(message);
        return;
      }
      if (message?.type === 'startup-error') {
        worker.off('message', onMessage);
        reject(Object.assign(new Error(message.error?.message || 'worker startup failed'), {
          code: message.error?.code,
        }));
      }
    });
    worker.once('error', reject);
  });
  return {
    worker,
    ready,
    send(envelope) {
      return new Promise((resolve) => {
        worker.on('message', function onMessage(message) {
          if (message?.type === 'ready' || message?.type === 'startup-error') return;
          worker.off('message', onMessage);
          resolve(message);
        });
        worker.postMessage(envelope);
      });
    },
    close() {
      return worker.terminate();
    },
  };
}

test('信封号与记录 id 分名：跨实例 get/remove 都在 100ms 内完成', async (t) => {
  const directory = freshDirectory('cross-instance');
  const writer = createResponsesStore({ directory });
  t.after(async () => {
    await writer.close();
  });
  assert.equal((await writer.save(record('r1'))).ok, true);
  assert.equal((await writer.save(record('r2'))).ok, true);

  // 新实例：不共享 writer 的内存，get 只能走 DB 路径。
  const reader = createResponsesStore({ directory });
  t.after(async () => {
    await reader.close();
  });

  let started = Date.now();
  const first = await reader.get('r1');
  const firstMs = Date.now() - started;
  assert.equal(first?.id, 'r1');
  assert.equal(first?.body?.status, 'completed');
  // 缺陷现场是 2021ms（等满 writeTimeoutMs）；100ms 是「修好了」与「还在等超时」的分界。
  assert.ok(firstMs < 100, `cross-instance get took ${firstMs}ms`);

  // 第二次仍然是同一个 Worker：超时分支会 discardWorker，旧实现的第二次 get 同样要 2s。
  started = Date.now();
  const second = await reader.get('r2');
  const secondMs = Date.now() - started;
  assert.equal(second?.id, 'r2');
  assert.ok(secondMs < 100, `second cross-instance get took ${secondMs}ms`);

  // remove 也是 DB 路径：旧实现回包匹配不上，DELETE 从没真正执行过。
  await reader.remove('r1');
  const database = openDb(directory);
  const ids = database.prepare('SELECT id FROM responses ORDER BY id').all().map((row) => row.id);
  database.close();
  assert.deepEqual(ids, ['r2']);
});

test('Worker 协议：新信封回 requestId，老信封继续回 id', async (t) => {
  const directory = freshDirectory('envelope');
  const writer = createResponsesStore({ directory });
  await writer.save(record('r-envelope'));
  await writer.close();

  const driver = startWorker(directory);
  t.after(() => driver.close());
  await driver.ready;

  const fresh = await driver.send({
    type: 'request', requestId: 7, operation: 'get', id: 'r-envelope',
  });
  assert.equal(fresh.type, 'response');
  assert.equal(fresh.requestId, 7);
  // 记录 id 只出现在结果里，不再冒充信封号。
  assert.equal(fresh.result?.id, 'r-envelope');
  assert.equal(fresh.id, undefined);

  // 向后兼容：没有 requestId 的老信封，回包必须仍按 id 匹配。
  // 老信封本身就装不下「请求号 + 记录 id」两个值（同名字段只能活一个），
  // 所以这里用没有载荷 id 的操作来验证兼容分支。
  const legacy = await driver.send({ type: 'request', id: 9, operation: 'migrate' });
  assert.equal(legacy.type, 'response');
  assert.equal(legacy.id, 9);
  assert.equal(legacy.requestId, undefined);
  assert.equal(legacy.result?.version, TURN_SCHEMA_VERSION);
});

test('影子写入默认关闭：写 10 次不落行、不排队', async (t) => {
  const directory = freshDirectory('shadow-off');
  const store = createResponsesStore({ directory });
  t.after(async () => {
    await store.close();
  });
  // 先把迁移跑完，才有「表存在但一行都没有」这个可断言的状态。
  await store.migrate();

  for (let index = 0; index < 10; index += 1) store.shadowTurnSnapshot(snapshot());
  assert.deepEqual(store.shadowStats(), {
    queued: 0, written: 0, dropped: 0, failed: 0, stale: 0,
  });

  const database = openDb(directory);
  const checkpoints = Number(database.prepare(
    'SELECT COUNT(*) AS n FROM turn_checkpoint',
  ).get().n);
  const shadowTable = database.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'turn_shadow_snapshot'",
  ).get();
  database.close();

  assert.equal(checkpoints, 0);
  // 表由迁移创建（空库也有），默认关闭只保证「一行都不写」——「表在不在」不再取决于
  // 运行时有没有开过影子，这正是 P2b 与 P2a 的区别。
  assert.equal(shadowTable?.name, 'turn_shadow_snapshot');
  const shadowRows = openDb(directory);
  assert.equal(Number(shadowRows.prepare(
    'SELECT COUNT(*) AS n FROM turn_shadow_snapshot',
  ).get().n), 0);
  shadowRows.close();
});

test('影子写入开启：读回的投影与输入逐字段相等', async (t) => {
  const directory = freshDirectory('shadow-on');
  const store = createResponsesStore({ directory, shadow: true });
  t.after(async () => {
    await store.close();
  });

  const input = snapshot();
  assert.equal(store.shadowTurnSnapshot(input), undefined);
  const read = await store.readTurnSnapshot('turn-1');
  assert.deepEqual(read, projectTurnSnapshot(input));

  // 逐字段再钉一遍：投影口径本身就是契约，不能只靠一个 deepEqual 兜着。
  assert.equal(read.turnKey, 'turn-1');
  assert.equal(read.conversationKey, 'conv-1');
  assert.equal(read.version, 5);
  assert.equal(read.state, 'wait');
  assert.equal(read.noProgressBudgetUsed, 2);
  assert.equal(read.updatedAt, 1730000000000);
  for (const digest of [read.stepsDigest, read.pendingChoiceDigest, read.dispatchedSigsDigest]) {
    assert.match(digest, /^[0-9a-f]{8}$/);
  }

  // 稳定序列化：键序变了摘要不变，内容变了摘要必须变。
  assert.equal(
    projectTurnSnapshot(snapshot({ pendingChoice: { options: ['a', 'b'], choiceId: 'choice-1' } }))
      .pendingChoiceDigest,
    read.pendingChoiceDigest,
  );
  assert.notEqual(
    projectTurnSnapshot(snapshot({ steps: [{ id: 'step-2', kind: 'message' }] })).stepsDigest,
    read.stepsDigest,
  );
});

test('饱和跳过：队列上限注入成 2，10 条丢 8 条且调用方零等待', async (t) => {
  const directory = freshDirectory('shadow-saturate');
  assert.ok(SHADOW_QUEUE_LIMIT >= 1);
  const store = createResponsesStore({ directory, shadow: true, shadowQueueLimit: 2 });
  t.after(async () => {
    await store.close();
  });

  const started = performance.now();
  for (let index = 0; index < 10; index += 1) {
    store.shadowTurnSnapshot(snapshot({ version: index + 1 }));
  }
  const elapsedMs = performance.now() - started;
  // 同步入队只能花哈希的钱：一旦这里等磁盘，请求路径就完了。
  assert.ok(elapsedMs < 50, `10 pushes took ${elapsedMs}ms`);
  assert.equal(store.shadowStats().dropped, 8);

  await store.shadowFlush();
  const stats = store.shadowStats();
  assert.equal(stats.queued, 0);
  assert.equal(stats.written, 2);
  assert.equal(stats.failed, 0);
  assert.equal((await store.readTurnSnapshot('turn-1'))?.version, 2);
});

test('写入失败只告警：failed 累计，shadowTurnSnapshot 不抛，save 照常', async (t) => {
  const directory = freshDirectory('shadow-failure');
  const store = createResponsesStore({
    directory,
    shadow: true,
    shadowWrite: async () => {
      throw Object.assign(new Error('injected shadow write failure'), { code: 'ETEST' });
    },
  });
  t.after(async () => {
    await store.close();
  });

  assert.equal(store.shadowTurnSnapshot(snapshot()), undefined);
  await store.shadowFlush();
  assert.equal(store.shadowStats().failed, 1);
  assert.equal(store.shadowStats().written, 0);

  // 投影本身不合法也只能算失败，同样不许抛回调用方。
  assert.equal(store.shadowTurnSnapshot(null), undefined);
  await store.shadowFlush();
  assert.equal(store.shadowStats().failed, 2);

  // 影子坏了不能碰到既有路径。
  assert.equal((await store.save(record('resp-keep'))).ok, true);
  assert.equal((await store.get('resp-keep'))?.id, 'resp-keep');
});

test('版本冲突：低版本写入被拒并计入 stale，读回仍是高版本', async (t) => {
  const directory = freshDirectory('shadow-version');
  const store = createResponsesStore({ directory, shadow: true });
  t.after(async () => {
    await store.close();
  });

  store.shadowTurnSnapshot(snapshot({ version: 5, state: 'wait', updatedAt: 1000 }));
  store.shadowTurnSnapshot(snapshot({ version: 3, state: 'final', updatedAt: 3000 }));
  await store.shadowFlush();

  let stats = store.shadowStats();
  assert.equal(stats.stale, 1);
  assert.equal(stats.written, 1);
  assert.equal(stats.failed, 0);

  const read = await store.readTurnSnapshot('turn-1');
  assert.equal(read.version, 5);
  assert.equal(read.state, 'wait');
  assert.equal(read.updatedAt, 1000);

  // 同版本重放是幂等的：它不算冲突，也不能被拒。
  store.shadowTurnSnapshot(snapshot({ version: 5, state: 'wait', updatedAt: 1000 }));
  await store.shadowFlush();
  stats = store.shadowStats();
  assert.equal(stats.written, 2);
  assert.equal(stats.stale, 1);
});

test('投影不含正文与工具参数：投影和库里的那一行都搜不到原文', async (t) => {
  const directory = freshDirectory('shadow-leak');
  const store = createResponsesStore({ directory, shadow: true });
  t.after(async () => {
    await store.close();
  });

  const secrets = ['SECRET-ASSISTANT-BODY', 'SECRET-TOOL-ARGUMENT', 'SECRET-CALL-SIGNATURE'];
  store.shadowTurnSnapshot(snapshot({
    steps: [{ id: 'step-1', text: secrets[0] }],
    pendingChoice: { choiceId: 'choice-1', input: { query: secrets[1] } },
    dispatchedSigs: [secrets[2]],
  }));
  await store.shadowFlush();

  const read = await store.readTurnSnapshot('turn-1');
  const serializedRead = JSON.stringify(read);
  assert.equal(Object.keys(read).sort().join(','), [
    'conversationKey', 'dispatchedSigsDigest', 'noProgressBudgetUsed', 'pendingChoiceDigest',
    'state', 'stepsDigest', 'turnKey', 'updatedAt', 'version',
  ].join(','));

  const database = openDb(directory);
  const rows = database.prepare('SELECT * FROM turn_shadow_snapshot').all();
  const columns = database.prepare(
    "SELECT name FROM pragma_table_info('turn_shadow_snapshot') ORDER BY cid",
  ).all().map((row) => row.name);
  database.close();
  const serializedRow = JSON.stringify(rows);

  for (const secret of secrets) {
    assert.ok(!serializedRead.includes(secret), `projection leaked ${secret}`);
    assert.ok(!serializedRow.includes(secret), `database row leaked ${secret}`);
  }
  assert.equal(rows.length, 1);
  // 列清单本身也是一条约束：没有正文列、没有参数列、没有原始签名列。
  assert.deepEqual(columns, [
    'turn_key', 'conversation_key', 'version', 'state', 'steps_digest',
    'pending_choice_digest', 'no_progress_budget_used', 'dispatched_sigs_digest', 'updated_at',
  ]);
});

test('重启可读：关闭后新建指向同目录的 store 仍能读回投影', async () => {
  const directory = freshDirectory('shadow-restart');
  const input = snapshot({ version: 7, state: 'final' });
  const first = createResponsesStore({ directory, shadow: true });
  first.shadowTurnSnapshot(input);
  await first.close();

  const second = createResponsesStore({ directory, shadow: true });
  try {
    const read = await second.readTurnSnapshot('turn-1');
    assert.deepEqual(read, projectTurnSnapshot(input));
    assert.equal(read.version, 7);
    assert.equal(read.state, 'final');
    // 没写过的键读回 null，而不是顺手建行。
    assert.equal(await second.readTurnSnapshot('turn-absent'), null);
  } finally {
    await second.close();
  }
});
