import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-turn-shadow-runtime-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');

const accounts = await import('../../src/accounts.js');
const pool = await import('../../src/pool.js');
const settings = await import('../../src/api-settings.js');
const stats = await import('../../src/stats.js');
const { startHttpServer } = await import('../../src/http.js');
const { createUpstreamClient } = await import('../../src/upstream-client.js');
const {
  createResponsesStore,
  digestForShadow,
  TURN_SCHEMA_VERSION,
} = await import('../../src/responses-store.js');
const { createResponsesRuntime } = await import('../../src/api-responses.js');
const { encodeSseEvent } = await import('../../src/sse.js');
const { DatabaseSync } = await import('node:sqlite');

const ACCOUNT = 'responses-shadow-offline';

test.after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

let seq = 0;

function createAccount(name) {
  accounts.ensureAccount(name);
  const directory = accounts.accountAuthDir(name);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'auth.info'), JSON.stringify({
    account: { uid: `uid-${name}` },
    auth: {
      accessToken: 'offline-access',
      expiresAt: Math.floor((Date.now() + 3600000) / 1000),
    },
  }), { mode: 0o600 });
  pool.updateAccount(name, { enabled: true, maxConcurrency: 1 });
}

/** 伪上游：把内容按 SSE 增量吐完就结束。 */
function upstream(res, content, finish = 'stop') {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const part of Array.isArray(content) ? content : [content]) {
    if (part && part.tools) {
      res.write(encodeSseEvent('message', { choices: [{ delta: { tool_calls: part.tools } }] }));
    } else {
      res.write(encodeSseEvent('message', { choices: [{ delta: { content: part } }] }));
    }
  }
  res.end(encodeSseEvent('message', {
    choices: [{ delta: {}, finish_reason: finish }],
    usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
  }) + 'data: [DONE]\n\n');
}

function readShadowRows(directory) {
  const database = new DatabaseSync(path.join(directory, 'responses.sqlite'));
  database.exec('PRAGMA busy_timeout = 2000');
  try {
    return database.prepare('SELECT * FROM turn_shadow_snapshot').all()
      .map((row) => ({ ...row }));
  } finally {
    database.close();
  }
}

async function waitFor(check, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return false;
}

/**
 * 一个真实 HTTP 桥 + 伪上游 + 一个显式开启影子的 store。
 * store 才是「显式试点」的开关（默认 shadow:false），运行时的开关是 body.store。
 */
async function fixture(t, {
  storeOptions = {},
  config = {},
  handler = null,
  maxConcurrency = 1,
  useRuntimeStore = false,
  runtimeOptions = {},
} = {}) {
  seq += 1;
  createAccount(ACCOUNT);
  for (const name of Object.keys(pool.loadPool().accounts)) {
    pool.updateAccount(name, { enabled: name === ACCOUNT, maxConcurrency });
  }
  const upstreamServer = http.createServer(handler || ((_req, res) => upstream(res, '影子默认正文')));
  upstreamServer.listen(0, '127.0.0.1');
  await once(upstreamServer, 'listening');
  settings.updateApiSettings({
    enabled: true,
    openai: true,
    anthropic: false,
    streaming: true,
    tools: true,
    responsesPersistence: true,
    requireApiKey: false,
    remoteRequireKey: false,
    trustProxy: false,
    firstByteTimeoutMs: 500,
    idleTimeoutMs: 2000,
    finishGraceMs: 100,
    totalTimeoutMs: 4000,
    ...config,
  });
  const upstreamClient = createUpstreamClient({
    baseUrl: `http://127.0.0.1:${upstreamServer.address().port}`,
  });
  const directory = path.join(tmp, `store-${seq}`);
  // 既支持注入 store（可显式 shadow:true/false），也支持让运行时自建 store，
  // 这样 WB_TURN_SHADOW / turnShadow 的“默认关闭、显式试点”能走真实 HTTP 路径。
  const runtime = useRuntimeStore
    ? createResponsesRuntime({ upstreamClient, ...runtimeOptions })
    : createResponsesRuntime({
        upstreamClient,
        store: createResponsesStore({ directory, shadow: true, ...storeOptions }),
        ...runtimeOptions,
      });
  const store = runtime.store;
  // 先把迁移跑完：影子表由迁移创建，用例读表时不能靠"某次请求刚好写过"来保证它存在。
  await store.migrate();
  const bridge = await startHttpServer({
    port: 0,
    host: '127.0.0.1',
    apiDeps: {
      upstreamClient,
      responsesRuntime: runtime,
    },
  });
  t.after(async () => {
    await bridge.close({ graceMs: 500 });
    upstreamServer.closeAllConnections?.();
    await new Promise((resolve) => upstreamServer.close(resolve));
    await store.close();
  });
  return {
    baseUrl: `http://127.0.0.1:${bridge.port}`,
    directory,
    store,
  };
}

async function post(baseUrl, body) {
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash', ...body }),
  });
  const raw = await response.text();
  assert.equal(response.status, 200, raw);
  return JSON.parse(raw);
}

function continuation() {
  return stats.buildStats(pool.loadPool(), 'today').continuation;
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}

test('迁移创建影子表：空库连续三次 migrate 到目标版本且表已存在', async (t) => {
  seq += 1;
  const directory = path.join(tmp, `migrate-${seq}`);
  const store = createResponsesStore({ directory, shadow: true });
  t.after(async () => {
    await store.close();
  });

  const runs = [];
  for (let index = 0; index < 3; index += 1) runs.push(await store.migrate());
  for (const run of runs) {
    assert.equal(run.version, TURN_SCHEMA_VERSION);
    assert.equal(run.target, TURN_SCHEMA_VERSION);
    assert.equal(run.foreignKeysEnabled, true);
    assert.deepEqual(run.foreignKeyViolations, []);
  }
  // 三次都是重放：版本台账不新增行。
  assert.deepEqual(runs.map((run) => run.applied), [[], [], []]);

  const database = new DatabaseSync(path.join(directory, 'responses.sqlite'));
  const versions = database.prepare(
    'SELECT version FROM schema_migrations ORDER BY version',
  ).all().map((row) => Number(row.version));
  const tables = database.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all().map((row) => row.name);
  const violations = database.prepare('PRAGMA foreign_key_check').all();
  const rows = Number(database.prepare('SELECT COUNT(*) AS n FROM turn_shadow_snapshot').get().n);
  database.close();

  assert.deepEqual(
    versions,
    Array.from({ length: TURN_SCHEMA_VERSION }, (_, index) => index + 1),
  );
  // 这是与 P2a 的关键区别：空库、从没写过影子，表也已经由迁移建好。
  assert.ok(tables.includes('turn_shadow_snapshot'), tables.join(','));
  assert.deepEqual(violations, []);
  assert.equal(rows, 0);
  console.log(`[P2b] migrate x3 → version ${runs[0].version}, schema_migrations ${JSON.stringify(versions)}, foreign_key_check ${JSON.stringify(violations)}, shadow rows ${rows}`);
});

test('默认关闭：不带 store:true 的请求不写影子', async (t) => {
  const { baseUrl, directory, store } = await fixture(t);
  await post(baseUrl, { input: '默认关闭，不落影子' });
  await store.shadowFlush();
  assert.equal(store.shadowStats().written, 0);
  assert.deepEqual(store.shadowStats().queued, 0);
  assert.deepEqual(readShadowRows(directory), []);

  // 显式 store:false 同样不写。
  await post(baseUrl, { input: '显式关闭', store: false });
  await store.shadowFlush();
  assert.equal(store.shadowStats().written, 0);
  assert.deepEqual(readShadowRows(directory), []);
});

test('默认关闭：responsesPersistence=false 时即使 store:true 也不写', async (t) => {
  const { baseUrl, directory, store } = await fixture(t, {
    config: { responsesPersistence: false },
  });
  const body = await post(baseUrl, { input: '持久化关掉时的影子', store: true });
  assert.equal(body.store, false);
  await store.shadowFlush();
  assert.equal(store.shadowStats().written, 0);
  assert.deepEqual(readShadowRows(directory), []);
});

test('开启写入：store:true 后可按 turnKey 读回一致投影', async (t) => {
  const { baseUrl, directory, store } = await fixture(t);
  const created = await post(baseUrl, { store: true, input: '影子写入的正文一句' });
  assert.equal(created.store, true);
  await store.shadowFlush();

  const rows = readShadowRows(directory);
  assert.equal(rows.length, 1);
  const turnKey = rows[0].turn_key;
  const read = await store.readTurnSnapshot(turnKey);
  assert.equal(read.turnKey, turnKey);
  assert.equal(read.conversationKey, rows[0].conversation_key);
  assert.match(read.conversationKey, /^conv_/);
  assert.equal(read.version, Number(rows[0].version));
  assert.ok(Number.isInteger(read.version) && read.version >= 1, `version ${read.version}`);
  // 首轮纯正文：没有声明步骤、没有等待点、没有分派，预算按观测键消耗一次。
  assert.equal(read.state, 'working');
  assert.equal(read.noProgressBudgetUsed, 1);
  assert.equal(read.stepsDigest, digestForShadow([]));
  assert.equal(read.pendingChoiceDigest, digestForShadow(null));
  assert.equal(read.dispatchedSigsDigest, digestForShadow([]));
  assert.ok(read.updatedAt > 0);

  // 同一回合的下一次请求：版本必须前进，而结构摘要不变——这说明 version 跟的是
  // 请求时的台账状态，不是一个写死的常量。
  await post(baseUrl, { store: true, input: '影子写入的正文一句' });
  await store.shadowFlush();
  const second = await store.readTurnSnapshot(turnKey);
  assert.ok(second.version > read.version, `${second.version} > ${read.version}`);
  assert.equal(second.stepsDigest, read.stepsDigest);
  assert.equal(second.pendingChoiceDigest, read.pendingChoiceDigest);
  assert.equal(second.noProgressBudgetUsed, 1);
  console.log(`[P2b] 读回投影 v1=${read.version}(v2=${second.version}) state=${read.state} budget=${read.noProgressBudgetUsed} steps=${read.stepsDigest} pending=${read.pendingChoiceDigest} sigs=${read.dispatchedSigsDigest}`);
});

test('不拖延响应：开启影子的端到端延迟中位数增量 < 20ms', async (t) => {
  const { baseUrl, store } = await fixture(t);
  // 预热：首次请求要付 Worker 启动 + 迁移的代价，两侧都不该把它算进来。
  await post(baseUrl, { store: true, input: 'warmup-shadow' });
  await store.shadowFlush();

  async function timed(body) {
    const started = process.hrtime.bigint();
    await post(baseUrl, body);
    return Number(process.hrtime.bigint() - started) / 1e6;
  }

  const on = [];
  const off = [];
  for (let index = 0; index < 5; index += 1) {
    on.push(await timed({ store: true, input: `延迟-开-${index}` }));
    off.push(await timed({ input: `延迟-关-${index}` }));
  }
  await store.shadowFlush();

  const delta = median(on) - median(off);
  console.log(`[P2b] 延迟中位数 开=${median(on).toFixed(2)}ms 关=${median(off).toFixed(2)}ms 增量=${delta.toFixed(2)}ms (开=${on.map((v) => v.toFixed(1)).join(',')} 关=${off.map((v) => v.toFixed(1)).join(',')})`);
  assert.ok(delta < 20, `shadow writes added ${delta.toFixed(2)}ms to the request median`);
});

test('饱和跳过计入 shadowDropped（增量，不重复累加）', async (t) => {
  const before = continuation().shadowDropped;
  let gateOpen = false;
  const waiting = [];
  const { baseUrl, store } = await fixture(t, {
    // 并发发 5 个请求：账号并发上限必须放开，否则排队的请求拿不到号池（503），
    // 根本走不到 finalize，饱和度也就压不出来。
    maxConcurrency: 5,
    storeOptions: {
      shadowQueueLimit: 1,
      // 第一笔写入卡住不返回：队列长度上限是 1，后面的请求只能被丢弃。
      shadowWrite: () => (gateOpen
        ? Promise.resolve({ written: true, stale: false })
        : new Promise((resolve) => waiting.push(resolve))),
    },
  });

  await Promise.all([1, 2, 3, 4, 5].map((index) => (
    post(baseUrl, { store: true, input: `饱和-${index}` })
  )));
  const dropped = store.shadowStats().dropped;
  assert.ok(dropped > 0, 'queue limit 1 with 5 concurrent requests must drop some');

  gateOpen = true;
  for (const resolve of waiting.splice(0)) resolve({ written: true, stale: false });
  await store.shadowFlush();
  assert.equal(store.shadowStats().dropped, dropped);

  const reached = await waitFor(() => continuation().shadowDropped > before);
  assert.ok(reached, 'buildStats 的 shadowDropped 没有增长');
  const added = continuation().shadowDropped - before;
  // 增量而不是全量：全量累加会让这个数远大于实际丢弃数。
  assert.equal(added, dropped);
  console.log(`[P2b] store.dropped=${dropped} shadowDropped 增量=${added}`);
});

test('版本冲突：低版本写入被拒并计入 versionConflict', async (t) => {
  const before = continuation().versionConflict;
  const { baseUrl, directory, store } = await fixture(t);
  await post(baseUrl, { store: true, input: '版本冲突的回合' });
  await store.shadowFlush();
  const [row] = readShadowRows(directory);
  const turnKey = row.turn_key;
  const highVersion = Number(row.version) + 50;

  // 人为先写一个高版本：模拟「另一条更权威的写入已经落了盘」。
  store.shadowTurnSnapshot({
    turnKey,
    conversationKey: row.conversation_key,
    version: highVersion,
    state: 'working',
    steps: [],
    pendingChoice: null,
    dispatchedSigs: [],
    noProgressBudgetUsed: 0,
  });
  await store.shadowFlush();
  assert.equal(store.shadowStats().stale, 0, '高版本覆盖高版本不是冲突');

  // 同一回合的下一次请求带着更低版本 → 被版本闸门拒绝。
  await post(baseUrl, { store: true, input: '版本冲突的回合' });
  const stale = await waitFor(() => store.shadowStats().stale > 0);
  assert.ok(stale, 'stale 没有增长');
  const reached = await waitFor(() => continuation().versionConflict > before);
  assert.ok(reached, 'buildStats 的 versionConflict 没有增长');
  assert.equal(continuation().versionConflict - before, 1);
  assert.equal((await store.readTurnSnapshot(turnKey))?.version, highVersion);
  console.log(`[P2b] stale=${store.shadowStats().stale} versionConflict 增量=${continuation().versionConflict - before} 留存版本=${highVersion}`);
});

test('取消不写影子：客户端断开后 written 不增', async (t) => {
  const { baseUrl, directory, store } = await fixture(t, {
    handler: (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(encodeSseEvent('message', {
        choices: [{ delta: { content: '取消前的增量' } }],
      }));
      // 之后保持沉默：桥接停在流中间，客户端取消才有可观察的中间态。
    },
  });
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      stream: true,
      store: true,
      input: '取消我',
    }),
    signal: controller.signal,
  });
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let raw = '';
  while (!raw.includes('取消前的增量')) {
    const read = await reader.read();
    assert.equal(read.done, false, raw);
    raw += read.value;
  }
  controller.abort();

  const canceled = await waitFor(() => store.memoryView().some((record) => (
    record.status === 'incomplete'
  )), 4000);
  assert.ok(canceled, '取消片段没有落盘，用例本身没被触发');
  await store.shadowFlush();
  assert.equal(store.shadowStats().written, 0);
  assert.deepEqual(readShadowRows(directory), []);
});

test('快照行不含正文、工具参数与签名原文', async (t) => {
  const bodyMarker = '正文标记-P2B-不许落盘';
  const userMarker = '用户输入标记-P2B';
  const paramMarker = '参数标记-P2B-敏感';
  const { baseUrl, directory, store } = await fixture(t, {
    handler: (_req, res) => upstream(res, [bodyMarker, {
      tools: [{
        index: 0,
        id: 'call_p2b',
        function: { name: 'shell', arguments: JSON.stringify({ command: paramMarker }) },
      }],
    }], 'tool_calls'),
  });
  const created = await post(baseUrl, {
    store: true,
    input: userMarker,
    tools: [{
      type: 'shell',
      name: 'shell',
      parameters: { type: 'object', properties: { command: { type: 'string' } } },
    }],
  });
  assert.match(JSON.stringify(created.output), new RegExp(bodyMarker));
  await store.shadowFlush();

  const rows = readShadowRows(directory);
  assert.equal(rows.length, 1);
  const raw = JSON.stringify(rows);
  for (const marker of [bodyMarker, userMarker, paramMarker, 'call_p2b']) {
    assert.equal(raw.includes(marker), false, `snapshot row leaked ${marker}`);
  }
  const [row] = rows;
  for (const digest of [row.steps_digest, row.pending_choice_digest, row.dispatched_sigs_digest]) {
    assert.match(digest, /^[0-9a-f]{8}$/);
  }
  // 分派过工具调用：签名摘要必须与"没有分派"不同（只存摘要，不存原文）。
  assert.notEqual(row.dispatched_sigs_digest, digestForShadow([]));
  console.log(`[P2b] 快照行字段 ${Object.keys(row).join(',')} 未命中任何正文/参数/签名标记`);
});

test('运行时显式试点：自建 store 默认关闭，turnShadow:true 才打开影子', async (t) => {
  const previous = process.env.WB_TURN_SHADOW;
  t.after(() => {
    if (previous === undefined) delete process.env.WB_TURN_SHADOW;
    else process.env.WB_TURN_SHADOW = previous;
  });
  delete process.env.WB_TURN_SHADOW;

  const off = await fixture(t, { useRuntimeStore: true });
  await post(off.baseUrl, { store: true, input: '默认不写影子' });
  await off.store.shadowFlush();
  assert.equal(off.store.shadowStats().written, 0, '没有显式试点时不得写影子');

  const on = await fixture(t, { useRuntimeStore: true, runtimeOptions: { turnShadow: true } });
  await post(on.baseUrl, { store: true, input: '构造参数显式试点' });
  await on.store.shadowFlush();
  assert.ok(on.store.shadowStats().written > 0, 'turnShadow:true 必须打开自建 store 的影子写入');
});

test('运行时显式试点：WB_TURN_SHADOW=1 打开自建 store，但不覆盖注入 store 的 shadow:false', async (t) => {
  const previous = process.env.WB_TURN_SHADOW;
  process.env.WB_TURN_SHADOW = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.WB_TURN_SHADOW;
    else process.env.WB_TURN_SHADOW = previous;
  });

  const on = await fixture(t, { useRuntimeStore: true });
  await post(on.baseUrl, { store: true, input: '环境变量显式试点' });
  await on.store.shadowFlush();
  assert.ok(on.store.shadowStats().written > 0, 'WB_TURN_SHADOW=1 必须打开自建 store 的影子写入');

  const injected = await fixture(t, { storeOptions: { shadow: false } });
  await post(injected.baseUrl, { store: true, input: '注入 store 自带关闭门' });
  await injected.store.shadowFlush();
  assert.equal(injected.store.shadowStats().written, 0, '运行时不得强行覆盖注入 store 的 shadow:false');
});
