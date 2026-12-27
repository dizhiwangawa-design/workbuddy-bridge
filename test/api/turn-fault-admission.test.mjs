import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * S3b 准入门槛：三处中断、磁盘失败、两连接竞争（§3.3、§6 S3b「准入」段）。
 *
 * 这个切片只验证「门禁本身可复跑」，不实现权威恢复：所有断言都落在
 * 「重启（新建 store 指向同目录）后读回什么」与「哪些事实不允许被恢复」上，
 * 不假设有任何恢复策略。
 *
 * 三处中断对应影子写入的三个真实相位（src/responses-store.js 的 shadowInterruptForTest）：
 *   before-write   提交前         —— 库里没有这一版
 *   after-write    提交后发布前   —— 行在，但 written 没计入
 *   after-publish  发布后回执前   —— 发布成立，回执这一侧从不进影子表
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-turn-fault-admission-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');

const {
  createResponsesStore,
  digestForShadow,
  projectTurnSnapshot,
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

/** 另外一条只读连接，用来看「磁盘上到底有什么」；被测路径不经过它。 */
function openDb(directory) {
  const database = new DatabaseSync(path.join(directory, 'responses.sqlite'));
  database.exec('PRAGMA busy_timeout = 2000');
  return database;
}

function record(id) {
  return { id, createdAt: Date.now(), body: { id, status: 'completed', output: [] } };
}

const STEPS_V4 = [{ id: 'step-1', kind: 'message' }, { id: 'step-2', kind: 'tool' }];
const STEPS_V5 = [
  { id: 'step-1', kind: 'message' },
  { id: 'step-2', kind: 'tool' },
  { id: 'step-3', kind: 'message' },
];

/** 「上一版」：每处中断都先让它落盘，中断后读回的必须是这一版。 */
function snapshotV4(overrides = {}) {
  return {
    turnKey: 'turn-admission',
    conversationKey: 'conv-admission',
    version: 4,
    state: 'working',
    steps: STEPS_V4,
    pendingChoice: null,
    dispatchedSigs: ['sig-1'],
    noProgressBudgetUsed: 1,
    updatedAt: 1730000001000,
    ...overrides,
  };
}

/** 「这一版」：中断发生时还没（或刚好）落盘的那一版，字段全部区别于 V4。 */
function snapshotV5(overrides = {}) {
  return {
    turnKey: 'turn-admission',
    conversationKey: 'conv-admission',
    version: 5,
    state: 'final',
    steps: STEPS_V5,
    pendingChoice: { choiceId: 'choice-9', options: ['a', 'b'] },
    dispatchedSigs: ['sig-1', 'sig-2'],
    noProgressBudgetUsed: 3,
    updatedAt: 1730000005000,
    ...overrides,
  };
}

function shadowRows(directory) {
  const database = openDb(directory);
  try {
    return database.prepare('SELECT * FROM turn_shadow_snapshot ORDER BY turn_key').all();
  } finally {
    database.close();
  }
}

function shadowColumns(directory) {
  const database = openDb(directory);
  try {
    return database.prepare(
      "SELECT name FROM pragma_table_info('turn_shadow_snapshot') ORDER BY cid",
    ).all().map((row) => row.name);
  } finally {
    database.close();
  }
}

/**
 * 权威侧的行数。
 *
 * 「发布与否只能由分派记录回答」在库里就是这几张表：turn_checkpoint（dispatched_sigs /
 * completed_step_ids）、turn_audit_log、response_binding。影子路径一条都不写，
 * 所以这个分布本身就能证明「快照在 ≠ 已发布」。
 */
function authorityRows(directory) {
  const database = openDb(directory);
  try {
    return {
      checkpoints: Number(database.prepare('SELECT COUNT(*) AS n FROM turn_checkpoint').get().n),
      audit: Number(database.prepare('SELECT COUNT(*) AS n FROM turn_audit_log').get().n),
      bindings: Number(database.prepare('SELECT COUNT(*) AS n FROM response_binding').get().n),
    };
  } finally {
    database.close();
  }
}

/** 库里那一行（或零行/多行）的裁决形态：行数与版本一起返回，多行必须能被看见。 */
function persisted(directory) {
  const rows = shadowRows(directory);
  return { rows, version: rows.length === 1 ? Number(rows[0].version) : null };
}

/** 影子投影字段的口径：这九个键就是恢复方能拿到的全部事实，多一个都算泄漏。 */
const PROJECTION_KEYS = [
  'conversationKey', 'dispatchedSigsDigest', 'noProgressBudgetUsed', 'pendingChoiceDigest',
  'state', 'stepsDigest', 'turnKey', 'updatedAt', 'version',
];

test('中断 A（提交前）：库里没有这一版，重启读回上一版且不存在半条', async () => {
  const directory = freshDirectory('interrupt-a');
  // 同一个 store 实例既写完上一版，又在下一版提交前死掉：中断点由用例按需武装。
  const control = { haltAt: null };
  const store = createResponsesStore({
    directory,
    shadow: true,
    shadowInterruptForTest: (phase) => phase === control.haltAt,
  });

  store.shadowTurnSnapshot(snapshotV4());
  await store.shadowFlush();
  assert.equal(store.shadowStats().written, 1, '上一版必须真的落盘，否则这条用例测不到「读回上一版」');

  // 入队后、落盘前的这一拍：库还没被碰过。
  control.haltAt = 'before-write';
  assert.doesNotThrow(() => store.shadowTurnSnapshot(snapshotV5()), '影子入口绝不许把异常抛回请求路径');
  await store.shadowFlush();
  const interrupted = store.shadowStats();
  assert.equal(interrupted.queued, 0, '中断后队列必须随进程一起消失');
  assert.equal(interrupted.written, 1, '这一版不许被计入写入');
  assert.equal(interrupted.failed, 0, '中断不是写失败，不得污染 failed 计数');
  await store.close();

  const restarted = createResponsesStore({ directory, shadow: true });
  try {
    const read = await restarted.readTurnSnapshot('turn-admission');
    // 逐字段钉住「读回上一版」：只断言 non-null 会把半条也放过。
    assert.deepEqual(read, projectTurnSnapshot(snapshotV4()));
    assert.equal(read.turnKey, 'turn-admission');
    assert.equal(read.conversationKey, 'conv-admission');
    assert.equal(read.version, 4);
    assert.equal(read.state, 'working');
    assert.equal(read.stepsDigest, digestForShadow(STEPS_V4));
    assert.equal(read.pendingChoiceDigest, digestForShadow(null));
    assert.equal(read.dispatchedSigsDigest, digestForShadow(['sig-1']));
    assert.equal(read.noProgressBudgetUsed, 1);
    assert.equal(read.updatedAt, 1730000001000);
  } finally {
    await restarted.close();
  }

  // 「没有半条」的两种形态：多出一行、或同一行被写成新版本的字段。
  const rows = shadowRows(directory);
  assert.equal(rows.length, 1, `库里出现了 ${rows.length} 行`);
  assert.equal(rows[0].version, 4);
  assert.equal(rows[0].state, 'working');
  assert.equal(rows[0].steps_digest, digestForShadow(STEPS_V4));
  assert.equal(rows[0].dispatched_sigs_digest, digestForShadow(['sig-1']));
  assert.equal(rows[0].no_progress_budget_used, 1);
  assert.equal(rows[0].updated_at, 1730000001000);
  const serialized = JSON.stringify(rows);
  assert.ok(!serialized.includes(digestForShadow(STEPS_V5)), '新版本的步骤摘要不该出现在库里');
  assert.ok(!serialized.includes(digestForShadow(['sig-1', 'sig-2'])), '新版本的已分派摘要不该出现在库里');
  assert.ok(!serialized.includes('"final"'), '新版本的状态不该出现在库里');
  // 中断前也只有影子行：权威侧本来就是空的，恢复方没有别的事实可拿。
  assert.deepEqual(authorityRows(directory), { checkpoints: 0, audit: 0, bindings: 0 });
});

test('中断 B（提交后发布前）：行已落盘、重启可读回，但发布状态不能由快照推出', async () => {
  const directory = freshDirectory('interrupt-b');
  const control = { haltAt: null };
  const store = createResponsesStore({
    directory,
    shadow: true,
    shadowInterruptForTest: (phase) => phase === control.haltAt,
  });

  store.shadowTurnSnapshot(snapshotV4());
  await store.shadowFlush();
  assert.equal(store.shadowStats().written, 1);

  // 行已经提交，但 written 这一拍没走到：进程死在「落盘」与「发布」之间。
  control.haltAt = 'after-write';
  assert.doesNotThrow(() => store.shadowTurnSnapshot(snapshotV5()));
  await store.shadowFlush();
  const interrupted = store.shadowStats();
  assert.equal(interrupted.written, 1, '落盘成立不等于发布计数成立');
  assert.equal(interrupted.failed, 0);
  await store.close();

  const restarted = createResponsesStore({ directory, shadow: true });
  try {
    const read = await restarted.readTurnSnapshot('turn-admission');
    // 这一版读得回来，而且是完整的这一版——逐字段。
    assert.equal(read.version, 5);
    assert.equal(read.state, 'final');
    assert.equal(read.stepsDigest, digestForShadow(STEPS_V5));
    assert.equal(
      read.pendingChoiceDigest,
      digestForShadow({ choiceId: 'choice-9', options: ['a', 'b'] }),
    );
    assert.equal(read.dispatchedSigsDigest, digestForShadow(['sig-1', 'sig-2']));
    assert.equal(read.noProgressBudgetUsed, 3);
    assert.equal(read.updatedAt, 1730000005000);
    // 快照的字段集合里没有任何一个能表达「这次调用发出去了」。
    assert.deepEqual(Object.keys(read).sort(), PROJECTION_KEYS);
    // 重启实例的发布计数是 0：即使这一行在库里，也不能被读成「已发布」。
    assert.equal(restarted.shadowStats().written, 0);
  } finally {
    await restarted.close();
  }

  const disk = persisted(directory);
  assert.equal(disk.rows.length, 1);
  assert.equal(disk.version, 5);
  // 发布与否只能由分派记录回答，而这里一条都没有。
  assert.deepEqual(authorityRows(directory), { checkpoints: 0, audit: 0, bindings: 0 });
});

test('中断 C（发布后回执前）：已发布、结果未知，不得当成成功也不得自动重发', async () => {
  const directory = freshDirectory('interrupt-c');
  const control = { haltAt: null };
  const store = createResponsesStore({
    directory,
    shadow: true,
    shadowInterruptForTest: (phase) => phase === control.haltAt,
  });

  store.shadowTurnSnapshot(snapshotV4());
  await store.shadowFlush();
  assert.equal(store.shadowStats().written, 1);

  // 发布已成立（written 计入），回执那一侧永远不会到：进程死在两者之间。
  control.haltAt = 'after-publish';
  assert.doesNotThrow(() => store.shadowTurnSnapshot(snapshotV5({ state: 'working' })));
  await store.shadowFlush();
  assert.equal(store.shadowStats().written, 2, '这一版必须计入发布，否则就不是「发布后」的中断');
  assert.equal(store.shadowStats().failed, 0);
  await store.close();

  const restarted = createResponsesStore({ directory, shadow: true });
  try {
    const first = await restarted.readTurnSnapshot('turn-admission');
    // 「已发布」这一半可以由快照确认：那个动作在已分派摘要里。
    assert.equal(first.version, 5);
    assert.equal(first.state, 'working');
    assert.equal(first.dispatchedSigsDigest, digestForShadow(['sig-1', 'sig-2']));
    assert.equal(first.stepsDigest, digestForShadow(STEPS_V5));
    assert.equal(first.noProgressBudgetUsed, 3);
    // 「结果未知」这一半是结构性的：表里没有回执列，投影里也没有结果字段。
    assert.equal(shadowColumns(directory).includes('result'), false);
    assert.equal(Object.hasOwn(first, 'result'), false);
    assert.equal(Object.hasOwn(first, 'ok'), false);
    assert.equal(Object.hasOwn(first, 'completed'), false);
    assert.deepEqual(Object.keys(first).sort(), PROJECTION_KEYS);
    // 回执确实没到：权威侧一条都没有，所以是「结果未知」，不是「成功」。
    assert.deepEqual(authorityRows(directory), { checkpoints: 0, audit: 0, bindings: 0 });

    // 不得自动重发：读两次必须一模一样，读路径不许产生任何写入或入队。
    const second = await restarted.readTurnSnapshot('turn-admission');
    assert.deepEqual(second, first);
    assert.equal(restarted.shadowStats().written, 0, '读回不能记成一次发布');
    assert.equal(restarted.shadowStats().queued, 0, '读回不能往影子队列里塞东西');
    // 恢复读取这一侧根本没有重发入口：公开面里没有任何 dispatch/publish/resend 方法。
    assert.deepEqual(
      Object.keys(restarted).filter((name) => /dispatch|publish|resend|redeliver/i.test(name)),
      [],
    );
  } finally {
    await restarted.close();
  }

  // 库里仍是那一行、内容一个字都没被读路径改写：已分派摘要还在（重发可被识别为重复）。
  const disk = persisted(directory);
  assert.equal(disk.rows.length, 1);
  assert.equal(disk.version, 5);
  assert.equal(disk.rows[0].dispatched_sigs_digest, digestForShadow(['sig-1', 'sig-2']));
  assert.equal(disk.rows[0].updated_at, 1730000005000);
});

/**
 * 把目录收紧成不可写。
 *
 * 返回 true 表示 chmod 真的挡住了写：本机以 uid 1000 运行，探针写文件会拿到 EACCES。
 * 返回 false 表示进程是 root（chmod 对 root 无效），调用方改用「父目录不存在 + 不可创建」。
 */
function sealDirectory(directory) {
  fs.chmodSync(directory, 0o500);
  try {
    const probe = path.join(directory, '.seal-probe');
    fs.writeFileSync(probe, 'x');
    fs.rmSync(probe, { force: true });
    return false;
  } catch {
    return true;
  }
}

/**
 * 磁盘失败的边界说明。
 *
 * 库目录不可写时，Worker 连库文件都建不出来，所以**整条** DB 路径都失效，
 * 不只是影子。于是「既有行为不受影响」在这里的正确读法是：异常形态不变
 * （save 返回 ok:false 而不是抛、get 返回 null 而不是抛）、失败只在影子计数里体现、
 * 同进程的另一个健康库照常读写。恢复权限后同一个 store 必须能重新写成功——
 * 那才是「不是永久毒化」的证据。
 */
test('磁盘失败：影子不抛且 failed 累计、既有 save/get 不变、恢复可写后能再写', async () => {
  const healthyDirectory = freshDirectory('disk-healthy');
  const brokenDirectory = freshDirectory('disk-broken');
  const healthy = createResponsesStore({ directory: healthyDirectory });
  const broken = createResponsesStore({ directory: brokenDirectory, shadow: true });
  const missingParent = path.join(tmp, 'never-created-parent');
  const brokenPath = path.join(brokenDirectory, 'responses.sqlite');
  let sealed = false;
  try {
    // 基线：同进程里另有一个健康库，「能读的仍能读」才有对照物。
    assert.equal((await healthy.save(record('resp-keep'))).ok, true);
    assert.equal((await healthy.get('resp-keep'))?.id, 'resp-keep');

    sealed = sealDirectory(brokenDirectory);
    if (!sealed) {
      // root 下 chmod 不生效：换成「父目录不存在且不可创建」，SQLite 同样拿不到库文件。
      broken.setPath(path.join(missingParent, 'responses.sqlite'));
    }
    console.log(`[admission] 磁盘失败注入方式：${sealed ? 'chmod 0o500 目录' : '父目录不存在 + 不可创建'}`);

    // a) 影子入口不抛，失败只进 failed 计数。
    assert.doesNotThrow(() => broken.shadowTurnSnapshot(snapshotV4()));
    assert.doesNotThrow(() => broken.shadowTurnSnapshot(snapshotV5()));
    await broken.shadowFlush();
    const stats = broken.shadowStats();
    assert.equal(stats.written, 0, '盘不可写时不可能有写入');
    assert.equal(stats.failed, 2, `期望 2 次失败，实际 ${stats.failed}`);
    assert.equal(stats.queued, 0);

    // b) 既有 save/get 的行为不变：失败以返回值表达，不抛。
    const saved = await broken.save(record('resp-disk'));
    assert.equal(saved.ok, false, '盘不可写时 save 必须返回 ok:false，而不是抛');
    assert.ok(saved.error instanceof Error);
    assert.equal(typeof saved.error.code, 'string');
    assert.equal(await broken.get('resp-disk'), null, 'get 读不到时返回 null，不抛');
    // 失败没有扩散到同进程的其它 store；健康库照常读写。
    assert.equal((await healthy.save(record('resp-2'))).ok, true);
    assert.equal((await healthy.get('resp-keep'))?.id, 'resp-keep');
    assert.equal((await healthy.get('resp-2'))?.id, 'resp-2');
  } finally {
    // 无论断言怎么红，都要把权限恢复回去。
    fs.chmodSync(brokenDirectory, 0o700);
  }

  try {
    // c) 恢复可写后同一个 store 能再写成功：不是永久毒化。
    assert.doesNotThrow(() => fs.writeFileSync(path.join(brokenDirectory, '.recovered-probe'), 'x'));
    fs.rmSync(path.join(brokenDirectory, '.recovered-probe'), { force: true });
    if (!sealed) broken.setPath(brokenPath);

    broken.shadowTurnSnapshot(snapshotV4());
    await broken.shadowFlush();
    const stats = broken.shadowStats();
    assert.equal(stats.written, 1, `恢复可写后必须能写入，实际 written=${stats.written}`);
    assert.equal(stats.failed, 2, '失败计数是历史：不因恢复清零，也不该继续增长');
    const read = await broken.readTurnSnapshot('turn-admission');
    assert.equal(read.version, 4);
    assert.equal(read.state, 'working');
    assert.equal(read.noProgressBudgetUsed, 1);

    assert.equal((await broken.save(record('resp-after'))).ok, true);
    assert.equal((await broken.get('resp-after'))?.id, 'resp-after');
  } finally {
    if (!sealed) fs.rmSync(missingParent, { recursive: true, force: true });
    await broken.close();
    await healthy.close();
  }
});

test('两连接竞争：5 轮不同 version 同写一 key，只有高版本留存', async () => {
  const rounds = [];
  for (let round = 0; round < 5; round += 1) {
    const directory = freshDirectory(`race-${round}`);
    const failures = [];
    const observe = (side) => (phase, detail) => {
      if (phase === 'write-failed') {
        failures.push({
          side,
          code: detail?.error?.code || 'NO_CODE',
          message: detail?.error?.message || '',
          at: performance.now(),
        });
      }
      return false;
    };
    const high = createResponsesStore({ directory, shadow: true, shadowInterruptForTest: observe('high') });
    const low = createResponsesStore({ directory, shadow: true, shadowInterruptForTest: observe('low') });
    try {
      // 两条连接同时拉 Worker、同时迁移：迁移路径已自带写锁串行化与有界重试（P4a），
      // 不再需要为「database is locked」而串行预热——之前那个串行是绕开缺陷，不是需求。
      await Promise.all([high.migrate(), low.migrate()]);

      const startedAt = performance.now();
      // 两个独立 store = 各自一个 Worker 连接；不许用 :memory:（§3.3 明写那会得到假结论）。
      high.shadowTurnSnapshot(snapshotV5());
      low.shadowTurnSnapshot(snapshotV4({ version: 3, state: 'wait', updatedAt: 1730000003000 }));
      const [highOutcome, lowOutcome] = await Promise.all([
        high.shadowFlush({ timeoutMs: 5000 }).then((stats) => ({
          side: 'high', stats, finishedAt: performance.now(),
        })),
        low.shadowFlush({ timeoutMs: 5000 }).then((stats) => ({
          side: 'low', stats, finishedAt: performance.now(),
        })),
      ]);
      const elapsedMs = performance.now() - startedAt;
      const classify = (outcome) => {
        if (outcome.stats.written > 0) return 'written';
        if (outcome.stats.stale > 0) return 'stale';
        if (outcome.stats.failed > 0) return 'failed';
        return 'none';
      };
      const highKind = classify(highOutcome);
      const lowKind = classify(lowOutcome);
      const disk = persisted(directory);
      const detail = JSON.stringify({
        round, higher: highKind, lower: lowKind, persisted: disk.version,
        failures: failures.map((item) => item.code), elapsedMs: Math.round(elapsedMs),
      });

      // 1) 主键不许被两张连接各写一行；低版本也绝不许最后留存。
      assert.equal(disk.rows.length, 1, `第 ${round} 轮：库里出现了 ${disk.rows.length} 行 ${detail}`);
      assert.equal(disk.version, 5, `第 ${round} 轮：留存的版本是 ${disk.version} ${detail}`);
      // 2) 高版本那一方必须真的写入：留存的第 5 版只可能由它写出来。
      assert.equal(highKind, 'written', `第 ${round} 轮：高版本那一方没有写入 ${detail}`);
      // 3) 低版本那一方只允许三种结局：被拒 stale、一方 SQLITE_BUSY/超时、
      //    或「先提交、随即被高版本覆盖」——最后一种必须能证明它先完成。
      if (lowKind === 'written') {
        assert.ok(
          lowOutcome.finishedAt < highOutcome.finishedAt,
          `第 ${round} 轮：低版本在高版本之后才提交却成功了 ${detail}`,
        );
      } else {
        assert.ok(lowKind === 'stale' || lowKind === 'failed', `第 ${round} 轮：低版本结局是 ${lowKind} ${detail}`);
      }
      // 4) 争用失败只允许是「锁等满」这一类，不许混进别的错误。
      for (const failure of failures) {
        assert.ok(
          ['ERR_SQLITE_ERROR', 'SQLITE_BUSY', 'ETIMEDOUT'].includes(failure.code),
          `第 ${round} 轮出现了非预期错误码 ${failure.code}: ${failure.message}`,
        );
      }
      // 5) 高版本留存之后，迟到的低版本必须被拒：版本闸门本身也要被这条用例钉住。
      low.shadowTurnSnapshot(snapshotV4({ version: 3, state: 'wait', updatedAt: 1730000009999 }));
      await low.shadowFlush({ timeoutMs: 5000 });
      const after = persisted(directory);
      assert.equal(after.version, 5, `第 ${round} 轮：迟到的低版本覆盖了高版本`);
      assert.equal(after.rows[0].state, 'final', '留存的必须是第 5 版的 state，不是迟到的第 3 版');
      assert.equal(Number(after.rows[0].updated_at), 1730000005000);

      rounds.push({ round, highKind, lowKind, code: failures.map((item) => item.code), elapsedMs });
    } finally {
      await high.close();
      await low.close();
    }
  }

  const distribution = {};
  for (const round of rounds) {
    for (const code of round.code) distribution[code] = (distribution[code] || 0) + 1;
  }
  const maxElapsed = Math.max(...rounds.map((item) => item.elapsedMs));
  const precise = (value) => Number(value.toFixed(2));
  console.log('[admission] 两连接竞争 5 轮：', JSON.stringify({
    rounds: rounds.map((item) => ({ higher: item.highKind, lower: item.lowKind })),
    errorCodes: distribution,
    maxElapsedMs: precise(maxElapsed),
    perRoundMs: rounds.map((item) => precise(item.elapsedMs)),
  }));

  assert.equal(rounds.length, 5);
  // 与 §8.5 对照：单次提交 1–2ms、尾延迟曾到 430ms、busy_timeout 是 2000ms。
  // 这里只钉「一轮竞争不该把写超时吃满」这条上界，具体数字打在上面的日志里。
  assert.ok(maxElapsed < 2000, `一轮竞争花了 ${Math.round(maxElapsed)}ms，已经吃满 busy_timeout`);
});

test('两连接竞争：busy_timeout 与主线程写超时同量纲，等满 2s 后仍然失败', async () => {
  const directory = freshDirectory('race-busy');
  const failures = [];
  const store = createResponsesStore({
    directory,
    shadow: true,
    shadowInterruptForTest: (phase, detail) => {
      if (phase === 'write-failed') {
        failures.push({
          code: detail?.error?.code || 'NO_CODE',
          message: detail?.error?.message || '',
          at: performance.now(),
        });
      }
      return false;
    },
  });
  const holder = new DatabaseSync(path.join(directory, 'responses.sqlite'));
  holder.exec('PRAGMA busy_timeout = 2000');
  let releaseTimer = null;
  try {
    // 先起 Worker 与迁移，再由第二条真实连接占住写锁：测到的是争用，不是启动失败。
    await store.migrate();
    holder.exec('BEGIN IMMEDIATE');
    holder.prepare(`INSERT INTO responses(id, created_at, bytes, status, body_json)
      VALUES ('holder', 1, 2, 'completed', '{}')`).run();

    const startedAt = performance.now();
    const released = new Promise((resolve) => {
      releaseTimer = setTimeout(() => {
        try {
          holder.exec('COMMIT');
        } catch {
          // 事务可能已经被 SQLite 回滚掉，用例只看锁有没有放掉。
        }
        resolve();
      }, 2300);
    });
    store.shadowTurnSnapshot(snapshotV4());
    await store.shadowFlush({ timeoutMs: 8000 });
    // 等锁真的放掉，再做「争用之后还能写」那一步，否则测到的是同一次争用。
    await released;

    assert.equal(failures.length, 1, `期望 1 次争用失败，实际 ${failures.length}`);
    const waitedMs = failures[0].at - startedAt;
    // 计划点名的风险：busy_timeout 2000ms 与主线程写超时 2000ms 同量纲，
    // 表现不是「等一会儿就成功」，而是「等满之后仍然失败」。
    assert.ok(waitedMs > 1500, `争用只等了 ${Math.round(waitedMs)}ms，没走到等满那一段`);
    assert.ok(['ERR_SQLITE_ERROR', 'ETIMEDOUT', 'SQLITE_BUSY'].includes(failures[0].code));
    console.log('[admission] 锁被占 2300ms 时的一方：', JSON.stringify({
      code: failures[0].code, message: failures[0].message, waitedMs: Math.round(waitedMs),
    }));
    assert.equal(store.shadowStats().failed, 1);
    assert.equal(store.shadowStats().written, 0);

    // 锁释放后同一个 store 仍能写：争用失败不是永久毒化。
    store.shadowTurnSnapshot(snapshotV4({ updatedAt: 1730000004000 }));
    await store.shadowFlush({ timeoutMs: 5000 });
    assert.equal(store.shadowStats().written, 1);
    const read = await store.readTurnSnapshot('turn-admission');
    assert.equal(read.version, 4);
    assert.equal(read.updatedAt, 1730000004000);
  } finally {
    clearTimeout(releaseTimer);
    try {
      holder.exec('ROLLBACK');
    } catch {
      // 已经 COMMIT 过就没有事务可回滚。
    }
    holder.close();
    await store.close();
  }
});
