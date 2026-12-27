import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

/**
 * P8：C 形态（恢复形态）的磁盘失败、取消路径与三处中断复跑。
 *
 * C 形态 = 在请求路径上同步做 save → saveTurnCheckpoint → bindResponse → reserveTurnSlot，
 * 四件事都完成才允许响应放行。它不是权威恢复：ledger 仍由内存驱动（§6 S3b 第 1、2 条
 * 未完成），所以这条顺序只能在 store 的测试包装里模拟——src/responses-store.js 的
 * createRecoveryAdmission，钩子默认 null。
 *
 * 每个用例的断言都落在两件事上：
 *   1. 「重启后读了什么」——换一个新的 store/Worker 打开同一个目录，只读事实；
 *   2. 「哪些结论不允许被推出」——库里有行不等于发布过，预留过不等于执行成功。
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-turn-c-form-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');

const accounts = await import('../../src/accounts.js');
const pool = await import('../../src/pool.js');
const settings = await import('../../src/api-settings.js');
const { startHttpServer } = await import('../../src/http.js');
const { createUpstreamClient } = await import('../../src/upstream-client.js');
const {
  createDeadLetter,
  createResponsesStore,
  createRecoveryAdmission,
} = await import('../../src/responses-store.js');
const { createResponsesRuntime } = await import('../../src/api-responses.js');
const { encodeSseEvent } = await import('../../src/sse.js');
const { DatabaseSync } = await import('node:sqlite');

const ACCOUNT = 'responses-c-form-offline';
const MODEL = 'deepseek-v4.1-flash';
const TOOL = {
  type: 'shell',
  name: 'shell',
  parameters: { type: 'object', properties: { command: { type: 'string' } } },
};

test.after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

let seq = 0;

function createAccount() {
  accounts.ensureAccount(ACCOUNT);
  const directory = accounts.accountAuthDir(ACCOUNT);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'auth.info'), JSON.stringify({
    account: { uid: 'uid-c-form' },
    auth: {
      accessToken: 'offline-access',
      expiresAt: Math.floor((Date.now() + 3600000) / 1000),
    },
  }), { mode: 0o600 });
  pool.updateAccount(ACCOUNT, { enabled: true, maxConcurrency: 4 });
}

/** 伪上游：正文 + 一条工具调用，保证「成功的 200」里一定带 function_call。 */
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

function toolDelta(id) {
  return {
    tools: [{
      index: 0,
      id,
      function: { name: 'shell', arguments: JSON.stringify({ command: `echo ${id}` }) },
    }],
  };
}

function openDb(directory) {
  const database = new DatabaseSync(path.join(directory, 'responses.sqlite'));
  database.exec('PRAGMA busy_timeout = 2000');
  return database;
}

/** 库里的事实：每个用例都靠它回答「重启后读了什么」。 */
function readFacts(directory, responseId = null) {
  const database = openDb(directory);
  try {
    const rows = (sql, ...params) => database.prepare(sql).all(...params);
    const one = (sql, ...params) => database.prepare(sql).get(...params);
    const facts = {
      responses: Number(one('SELECT COUNT(*) AS n FROM responses').n),
      checkpoints: Number(one('SELECT COUNT(*) AS n FROM turn_checkpoint').n),
      bindings: Number(one('SELECT COUNT(*) AS n FROM response_binding').n),
      reservations: rows('SELECT operation_id, turn_key, delivery_state, version FROM turn_reservation'),
      reservationColumns: rows("SELECT name FROM pragma_table_info('turn_reservation')")
        .map((row) => row.name),
    };
    if (responseId) {
      const record = one('SELECT body_json FROM responses WHERE id = ?', responseId);
      facts.responseBody = record ? JSON.parse(record.body_json) : null;
      facts.binding = one('SELECT * FROM response_binding WHERE response_id = ?', responseId);
      facts.checkpoint = one('SELECT * FROM turn_checkpoint WHERE id = ?', `c-turn-${responseId}`);
    }
    return facts;
  } finally {
    database.close();
  }
}

function responseIds(directory) {
  const database = openDb(directory);
  try {
    return database.prepare('SELECT id FROM responses ORDER BY rowid').all().map((row) => row.id);
  } finally {
    database.close();
  }
}

async function waitFor(check, timeoutMs = 4000, intervalMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
}

/**
 * 一个真实 HTTP 桥 + 伪上游 + 一个走 C 形态的 store。
 *
 * 运行时拿到的 store 是 createRecoveryAdmission 包过的那一个：它把三次权威写塞进
 * save 里，并且写失败时对正常路径抛错（＝阻止发布）、对取消路径返回 ok:false
 * （＝交给运行时既有的 CANCELLATION_PERSISTENCE_FAILED 终态）。
 */
async function fixture(t, {
  storeOptions = {},
  admissionOptions = {},
  config = {},
  handler = null,
} = {}) {
  seq += 1;
  createAccount();
  const upstreamServer = http.createServer(
    handler || ((_req, res) => upstream(res, ['C 形态正文', toolDelta(`call_c_${seq}`)], 'tool_calls')),
  );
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
  // 每个夹具一条独立死信文件：默认死信文件在 BRIDGE_HOME 下是进程级共享的，
  // 上一个用例写进去的取消片段会被下一个 store 的启动重试插进它的库，污染行数断言。
  const deadLetter = createDeadLetter({ file: path.join(directory, 'dead-letter.jsonl') });
  const store = createResponsesStore({ directory, deadLetter, ...storeOptions });
  await store.migrate();
  const admission = createRecoveryAdmission(store, admissionOptions);
  const bridge = await startHttpServer({
    port: 0,
    host: '127.0.0.1',
    apiDeps: {
      upstreamClient,
      responsesRuntime: createResponsesRuntime({ upstreamClient, store: admission.store }),
    },
  });
  t.after(async () => {
    await bridge.close({ graceMs: 500 });
    upstreamServer.closeAllConnections?.();
    await new Promise((resolve) => upstreamServer.close(resolve));
    await store.close();
  });
  return { baseUrl: `http://127.0.0.1:${bridge.port}`, directory, store, admission };
}

async function post(baseUrl, body) {
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, tools: [TOOL], ...body }),
  });
  const raw = await response.text();
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = { raw };
  }
  return { status: response.status, body: parsed, raw };
}

/** 「重启」：换一个 store/Worker 打开同一个目录，只读事实，不继承任何内存状态。 */
async function reopen(directory, storeOptions = {}) {
  const store = createResponsesStore({ directory, ...storeOptions });
  await store.migrate();
  return store;
}

function countFunctionCalls(body) {
  const output = Array.isArray(body?.output) ? body.output : [];
  return output.filter((item) => (
    item?.type === 'function_call' || item?.type === 'custom_tool_call'
  )).length;
}

test('磁盘失败：第二次权威写失败时零发布、非 200，恢复可写后同一个 store 能完成一次 C 形态写', async (t) => {
  // 注入方式：writeFailForTest 让**合并提交**（turn-commit-authorization）整单失败。
  // P9 起三次权威写是一个事务：整单失败 = 三步都不成立，行数由下面逐表断言。
  // 它模拟的是**单次落盘失败**（SQLITE_IOERR / Worker 不可用），不是整盘只读——
  // chmod 0o500 目录在这台机器上注入不出失败：WAL 的库文件与 -wal 都已打开，
  // 实测老连接与新连接都能继续写（见任务报告），所以那条路只能证明「注入无效」。
  const fail = { operation: null };
  const { baseUrl, directory, store } = await fixture(t, {
    storeOptions: {
      writeFailForTest: (operation) => (operation === fail.operation
        ? Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR', errcode: 10 })
        : null),
    },
  });

  fail.operation = 'turn-commit-authorization';
  const failed = await post(baseUrl, { store: true, input: '磁盘失败时不许发布' });
  // b) 不是 200 成功：运行时把包装抛出的错误收成 502，消息里带得出发起失败的那一步。
  assert.notEqual(failed.status, 200, failed.raw.slice(0, 200));
  assert.equal(failed.body.error?.code, 'INTERNAL_ERROR', failed.raw.slice(0, 200));
  assert.match(String(failed.body.error?.message || ''), /disk I\/O error/);
  // a) 终态里零 function_call：上游确实吐过一条工具调用，它没有出现在任何终态里。
  assert.equal(countFunctionCalls(failed.body), 0);
  assert.equal(failed.raw.includes('function_call'), false);

  const broken = readFacts(directory);
  // P9：合并不是把三次写摆在一起，而是一个事务。写失败时三步一条都不留——
  // P8 在这里读到过 checkpoints=1，那正是三次写分处三个事务留下的部分状态。
  assert.equal(broken.checkpoints, 0, '合并提交失败时检查点也不许留下');
  assert.equal(broken.bindings, 0);
  assert.deepEqual(broken.reservations, []);
  // 快照落盘了但没有发布：库里有一条 responses 行，客户端拿到的却是 502。
  assert.equal(broken.responses, 1);
  const [brokenId] = responseIds(directory);
  assert.equal(countFunctionCalls(broken.responseBody), 0);

  // c) 库恢复可写后，同一个 store 能完成一次完整的 C 形态写。
  fail.operation = null;
  const recovered = await post(baseUrl, { store: true, input: '恢复可写之后的一次 C 形态写' });
  assert.equal(recovered.status, 200, recovered.raw.slice(0, 300));
  assert.equal(recovered.body.store, true);
  // 同一份夹具在成功路径上必须真的带 function_call，否则上一条「零 function_call」没有区分力。
  assert.equal(countFunctionCalls(recovered.body), 1, JSON.stringify(recovered.body.output));

  const healed = readFacts(directory, recovered.body.id);
  // P9：失败那一次一条都没留下，所以这里只有恢复后那一条检查点（P8 是 2，
  // 多出来的那一条正是「第二次写失败、第一次已经落盘」的部分状态）。
  assert.equal(healed.checkpoints, 1);
  assert.equal(healed.bindings, 1);
  assert.equal(healed.reservations.length, 1);
  assert.equal(healed.reservations[0].delivery_state, 'reserved');
  assert.equal(healed.checkpoint.version, 2);
  assert.ok(healed.binding, '绑定必须存在');
  assert.equal(healed.binding.turn_key, `c-turn-${recovered.body.id}`);
  // 失败那一条没有被补写：库恢复可写不会替已经放弃的请求补三次权威写。
  assert.equal(responseIds(directory).length, 2);
  assert.equal(
    healed.reservations.some((row) => row.turn_key === `c-turn-${brokenId}`),
    false,
  );
  assert.ok(store, '同一个 store 全程没有被替换');
});

/**
 * 客户端在收到第一个增量后直接 destroy socket：只有裸 http.request 能稳定触发
 * 运行时的 network_disconnect 取消路径（fetch 的 abort 有时只是停止读 body）。
 */
function disconnectAfterFirstDelta(baseUrl, body) {
  const payload = JSON.stringify({ model: MODEL, tools: [TOOL], stream: true, ...body });
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      request.destroy();
      finish(new Error('cancel request timed out before first delta'));
    }, 5000);
    const request = http.request(`${baseUrl}/v1/responses`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      },
    }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        finish(new Error(`cancel request -> ${response.statusCode}`));
        return;
      }
      response.once('data', () => {
        response.destroy();
        request.destroy();
        finish();
      });
      response.on('error', () => {});
    });
    request.on('error', (error) => {
      if (error?.code === 'ECONNRESET' || error?.code === 'EPIPE') finish();
      else finish(error);
    });
    request.end(payload);
  });
}

test('取消路径：客户端断开后终态明确，已预留但没人认领的行必须能被 reservedBlocked 观测', async (t) => {
  // 时钟可注入：只有把 now 推过保留期，才能证明「reserved 任何年龄都不删」，
  // 而不是靠 sleep 30 分钟。
  let clock = Date.now();
  const { baseUrl, directory, store } = await fixture(t, {
    storeOptions: { now: () => clock },
    // 上游收到请求后只吐一个增量就挂着，保证取消发生在「已经开流」之后。
    handler: (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(encodeSseEvent('message', { choices: [{ delta: { content: 'cancel-me' } }] }));
    },
  });

  await disconnectAfterFirstDelta(baseUrl, { store: true, input: '取消路径' });
  const reserved = await waitFor(async () => (await store.reservationStats()).reserved >= 1);
  assert.ok(reserved, '取消路径没有留下任何预留行，用例本身没被触发');

  const stats = await store.reservationStats();
  assert.equal(stats.reserved, 1);
  const [responseId] = responseIds(directory);
  const facts = readFacts(directory, responseId);
  // 正常取消终态：库里是 incomplete + canceled，不是 completed。
  assert.equal(facts.responseBody.status, 'incomplete');
  assert.equal(facts.responseBody.incomplete_details?.reason, 'canceled');
  // 三次权威写在取消路径上同样落盘：这正是「预留了但没人交付」的来源。
  assert.equal(facts.checkpoints, 1);
  assert.equal(facts.bindings, 1);
  assert.equal(facts.reservations[0].delivery_state, 'reserved');

  const turnKey = `c-turn-${responseId}`;
  const state = await store.readReservationState(turnKey);
  assert.equal(state.pendingDelivery.state, 'reserved');
  assert.equal(state.consumed.length, 1);

  // 观测面：reserved 老到该清也不许清，而且要能看见「有多少条被它挡住」。
  clock += 2 * 60 * 60 * 1000;
  const cleanup = await store.cleanupReservations();
  assert.deepEqual(cleanup, { deleted: 0, remaining: 1, reservedBlocked: 1 });
  const after = await store.reservationStats();
  assert.equal(after.reserved, 1);
  assert.equal(after.total, 1);
});

test('取消路径写入失败：CANCELLATION_PERSISTENCE_FAILED 的存储前提成立，且不留预留行', async (t) => {
  const fail = { operation: null };
  const { baseUrl, directory, store } = await fixture(t, {
    storeOptions: {
      writeFailForTest: (operation) => (operation === fail.operation
        ? Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR', errcode: 10 })
        : null),
    },
    handler: (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(encodeSseEvent('message', { choices: [{ delta: { content: 'cancel-me' } }] }));
    },
  });

  // 快照这一笔就失败：取消路径拿到的必须是 ok:false，运行时的
  // CANCELLATION_PERSISTENCE_FAILED 终态就是由它触发的（见 src/api-responses.js:1045）。
  fail.operation = 'insert';
  await disconnectAfterFirstDelta(baseUrl, { store: true, input: '取消 + 写失败' });
  const deadLettered = await waitFor(() => store.deadLetter.entries().length >= 1);
  assert.ok(deadLettered, '取消持久化失败没有留下死信，用例本身没被触发');

  const [entry] = store.deadLetter.entries();
  assert.match(String(entry.db_error), /SQLITE_IOERR/);
  assert.equal(entry.save_status, 'failed');
  assert.equal(entry.cancel_reason, 'network_disconnect');
  // 三次权威写一次都没发出去：写失败必须停在第一次，不能先预留再放行。
  const facts = readFacts(directory);
  assert.equal(facts.checkpoints, 0);
  assert.equal(facts.bindings, 0);
  assert.deepEqual(facts.reservations, []);
  const stats = await store.reservationStats();
  assert.equal(stats.total, 0);
  assert.equal(facts.responses, 0);
});

test('中断 A（提交前）：checkpoint 还没写 → 重启后库里无该回合，发布必然没发生', async (t) => {
  const { baseUrl, directory, store } = await fixture(t, {
    admissionOptions: { interruptForTest: (phase) => phase === 'before-commit' },
  });

  const failed = await post(baseUrl, { store: true, input: '中断 A' });
  assert.notEqual(failed.status, 200, failed.raw.slice(0, 200));
  assert.equal(countFunctionCalls(failed.body), 0);

  await store.close();
  const restarted = await reopen(directory);
  t.after(async () => {
    await restarted.close();
  });
  const [responseId] = responseIds(directory);
  const facts = readFacts(directory, responseId);

  // 读回什么：快照在（save 先于三次写），但该回合一个权威事实都没有。
  assert.equal(facts.responses, 1);
  assert.equal(facts.checkpoints, 0);
  assert.equal(facts.bindings, 0);
  assert.deepEqual(facts.reservations, []);
  assert.equal(await restarted.readTurnCheckpoint(`c-turn-${responseId}`), null);
  assert.equal(await restarted.readResponseBinding(responseId, { scope: '' }), null);

  // 不允许推出：快照里 status 就是 completed（这一轮上游确实跑完了），而客户端拿到的是 502——
  // 「库里有一份 completed 的快照」不能读成「这条响应被发布过」。发布与否只能由客户端收到
  // 什么、以及三次权威写是否齐全来回答，两者在这里都是「没有」。
  assert.equal(facts.responseBody.status, 'completed');
  assert.equal(failed.raw.includes('function_call'), false);
  assert.equal(failed.status, 502);
  const state = await restarted.readReservationState(`c-turn-${responseId}`);
  assert.deepEqual(state, {
    turnKey: `c-turn-${responseId}`,
    version: null,
    consumed: [],
    pendingDelivery: null,
  });
});

test('中断 B（提交后发布前）：三写都落盘但响应未放行 → 重启后读回 reserved，既非成功也不得自动重发', async (t) => {
  // 时钟可注入：只有推过保留期，reservedBlocked 才不是 0（默认保留期 30 分钟）。
  let clock = Date.now();
  const { baseUrl, directory, store } = await fixture(t, {
    storeOptions: { now: () => clock },
    admissionOptions: { interruptForTest: (phase) => phase === 'after-commit' },
  });

  const failed = await post(baseUrl, { store: true, input: '中断 B' });
  assert.notEqual(failed.status, 200, failed.raw.slice(0, 200));
  assert.equal(countFunctionCalls(failed.body), 0);

  await store.close();
  // 同一个时钟：重启后的清理要用同一把尺子量「老到该清」，否则 reservedBlocked 恒为 0。
  const restarted = await reopen(directory, { now: () => clock });
  t.after(async () => {
    await restarted.close();
  });
  const [responseId] = responseIds(directory);
  const turnKey = `c-turn-${responseId}`;
  const facts = readFacts(directory, responseId);

  // 读回什么：三次写都在，预留状态是 reserved（已预留、未交付）。
  assert.equal(facts.checkpoints, 1);
  assert.equal(facts.bindings, 1);
  assert.equal(facts.reservations.length, 1);
  assert.equal(facts.reservations[0].delivery_state, 'reserved');
  const checkpoint = await restarted.readTurnCheckpoint(turnKey);
  assert.equal(checkpoint.version, 2);
  assert.equal(checkpoint.status, 'working');
  const binding = await restarted.readResponseBinding(responseId, { scope: '' });
  assert.equal(binding.turnKey, turnKey);
  const verified = await restarted.verifyOperation(`c-op-${responseId}`);
  assert.equal(verified.state, 'applied');
  assert.equal(verified.deliveryState, 'reserved');
  assert.equal(verified.version, 2);
  assert.equal((await restarted.readReservationState(turnKey)).pendingDelivery.state, 'reserved');

  // 不允许推出：不得当成功（客户端拿到的不是 200，终态零 function_call）；
  // 不得自动重发——reserved 行任何年龄都不被清理，没有把槽位重新打开的入口。
  clock += 2 * 60 * 60 * 1000;
  const cleanup = await restarted.cleanupReservations();
  assert.deepEqual(cleanup, { deleted: 0, remaining: 1, reservedBlocked: 1 });
  assert.equal((await restarted.reservationStats()).reserved, 1);
});

test('中断 C（发布后回执前）：已放行但回执未到 → delivery_state 只能推进到 unknown，verifyOperation 只答 applied', async (t) => {
  const { baseUrl, directory, store, admission } = await fixture(t, {
    admissionOptions: { interruptForTest: (phase) => phase === 'after-publish' },
  });

  const created = await post(baseUrl, { store: true, input: '中断 C' });
  // 发布已经成立：客户端拿到 200，终态里带那条 function_call。
  assert.equal(created.status, 200, created.raw.slice(0, 300));
  assert.equal(countFunctionCalls(created.body), 1);

  // 回执没到：confirmDelivery 在 markDelivery 之前被中断。
  await assert.rejects(
    () => admission.confirmDelivery(created.body.id),
    (error) => error?.code === 'C_ADMISSION_INTERRUPTED',
  );

  await store.close();
  const restarted = await reopen(directory);
  t.after(async () => {
    await restarted.close();
  });
  const turnKey = `c-turn-${created.body.id}`;
  const operationId = `c-op-${created.body.id}`;

  // 读回什么：库里仍是 reserved——发布成立，回执没到，两者不是同一件事。
  const facts = readFacts(directory, created.body.id);
  assert.equal(facts.reservations[0].delivery_state, 'reserved');
  const before = await restarted.verifyOperation(operationId);
  assert.equal(before.state, 'applied');
  assert.equal(before.deliveryState, 'reserved');

  // 可推进到 unknown：这是恢复方能对「已放行、回执未到」给出的唯一结论。
  const advanced = await restarted.markDelivery({ operationId, state: 'unknown' });
  assert.equal(advanced.updated, 1);
  const after = await restarted.verifyOperation(operationId);
  assert.equal(after.state, 'applied');
  assert.equal(after.deliveryState, 'unknown');
  assert.equal((await restarted.readReservationState(turnKey)).pendingDelivery.state, 'unknown');

  // 不允许推出「执行成功」：表里没有任何一列能承载结果，verifyOperation 的键集合里
  // 也没有结果字段——它回答的是「这个操作预留过」，不是「这次动作执行成功」。
  assert.deepEqual(
    Object.keys(after).sort(),
    ['at', 'choiceId', 'deliveryState', 'operationId', 'slot', 'state', 'turnKey', 'version'],
  );
  for (const forbidden of ['result', 'output', 'response', 'success', 'delivered_at']) {
    assert.equal(facts.reservationColumns.includes(forbidden), false, forbidden);
  }
});

test('事务边界中断：提交前死掉库里没有半条；提交后死掉行在盘上而调用方只拿到 unknown', async (t) => {
  // 这一条直接打存储层：reserveTurnSlot 是权威预留的唯一提交点。
  async function seed(directory) {
    const store = createResponsesStore({ directory });
    await store.migrate();
    const turnKey = 'c-tx-turn';
    const checkpoint = await store.saveTurnCheckpoint({
      turnKey,
      conversationKey: 'c-tx-conv',
      sessionScope: 'c-form',
      status: 'working',
      version: 1,
    });
    assert.equal(checkpoint.ok, true);
    const binding = await store.bindResponse({
      responseId: 'resp-c-tx',
      turnKey,
      conversationKey: 'c-tx-conv',
      scope: '',
    });
    assert.equal(binding.ok, true);
    return { store, turnKey };
  }

  for (const [phase, expected] of [
    ['before-commit', { present: false, version: 1 }],
    ['after-commit', { present: true, version: 2 }],
  ]) {
    seq += 1;
    const directory = path.join(tmp, `tx-${phase}-${seq}`);
    const first = await seed(directory);
    await first.store.close();
    // 同一个目录，换一个带事务边界中断的 store 再打一次预留。
    const store = createResponsesStore({ directory, commitInterruptForTest: phase });
    await store.migrate();
    t.after(async () => {
      await store.close();
    });
    const result = await store.reserveTurnSlot({
      turnKey: first.turnKey,
      expectedVersion: 1,
      choiceId: 'c-tx-choice',
      slot: '0',
      operationId: 'c-tx-op',
    });
    // 调用方只拿到 unknown：Worker 退出既不能读成「没写进去」，也不能读成「写进去了」。
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'unknown', phase);

    const restarted = await reopen(directory);
    t.after(async () => {
      await restarted.close();
    });
    const verified = await restarted.verifyOperation('c-tx-op');
    // 提交前死：库里没有预留行，版本没被 +1；提交后死：行在，版本已经 +1。
    assert.equal(verified.state, expected.present ? 'applied' : 'absent', phase);
    const checkpoint = await restarted.readTurnCheckpoint(first.turnKey);
    assert.equal(checkpoint.version, expected.version, phase);
    const state = await restarted.readReservationState(first.turnKey);
    assert.equal(state.consumed.length, expected.present ? 1 : 0, phase);
  }
});

/* ------------------------------------------------------------------ *
 * P9：三次权威写的合并提交（turn-commit-authorization）
 *
 * 这五条用例打的是同一条主张：**合并首先是正确性要求**。三次写分处三个事务时，
 * 中途失败会在库里留下部分状态（P8 实测 checkpoints=1 / bindings=0），而 S3b 要求的
 * 正是「写入新版本和绑定后再允许发布」——三者本来就是一个原子单元。
 * ------------------------------------------------------------------ */

/** 四张权威表的行数：原子性只能由它回答，返回码回答不了「有没有留下半条」。 */
function countTables(directory) {
  const database = openDb(directory);
  try {
    const count = (table) => Number(database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
    return {
      conversation: count('turn_conversation'),
      checkpoint: count('turn_checkpoint'),
      binding: count('response_binding'),
      reservation: count('turn_reservation'),
    };
  } finally {
    database.close();
  }
}

async function openStore(directory) {
  const store = createResponsesStore({ directory });
  await store.migrate();
  return store;
}

test('原子性：第二步（binding）被拒时，第一步已写的检查点必须一起消失', async (t) => {
  seq += 1;
  const directory = path.join(tmp, `atomic-binding-${seq}`);
  const store = await openStore(directory);
  t.after(async () => {
    await store.close();
  });

  const result = await store.commitTurnAuthorization({
    checkpoint: {
      turnKey: 'atom-turn',
      conversationKey: 'atom-conv',
      sessionScope: 'p9',
      status: 'working',
      version: 1,
    },
    // 绑定指向另一个不存在的回合：a 步已经真的写进去了，b 步必须把整单拖回去。
    binding: {
      responseId: 'atom-resp',
      turnKey: 'atom-other',
      conversationKey: 'atom-conv',
      scope: '',
    },
    reservation: {
      turnKey: 'atom-turn',
      expectedVersion: 1,
      choiceId: 'atom-choice',
      slot: '0',
      operationId: 'atom-op',
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'turn_missing');
  assert.equal(result.step, 'binding');
  assert.equal(result.binding?.reason, 'turn_missing');
  // 逐表断言到 0，而不是只看返回码：部分状态恰恰是「返回码看着对、库里有半条」。
  assert.deepEqual(countTables(directory), {
    conversation: 0,
    checkpoint: 0,
    binding: 0,
    reservation: 0,
  });
  assert.equal(await store.readTurnCheckpoint('atom-turn'), null);
  assert.equal(await store.readResponseBinding('atom-resp', { scope: '' }), null);
  assert.equal((await store.verifyOperation('atom-op')).state, 'absent');
});

test('原子性：第三步（reservation）被槽位索引拒绝时，前两步也必须一起回滚', async (t) => {
  seq += 1;
  const directory = path.join(tmp, `atomic-reservation-${seq}`);
  const store = await openStore(directory);
  t.after(async () => {
    await store.close();
  });

  // 先用一次合并提交占住槽位（真实预留，不是伪造行）。
  const seeded = await store.commitTurnAuthorization({
    checkpoint: {
      turnKey: 'slot-turn',
      conversationKey: 'slot-conv',
      sessionScope: 'p9',
      status: 'working',
      version: 1,
    },
    binding: { responseId: 'slot-resp-1', turnKey: 'slot-turn', conversationKey: 'slot-conv', scope: '' },
    reservation: {
      turnKey: 'slot-turn',
      expectedVersion: 1,
      choiceId: 'slot-choice',
      slot: '0',
      operationId: 'slot-op-1',
    },
  });
  assert.equal(seeded.ok, true);
  const before = countTables(directory);
  assert.deepEqual(before, { conversation: 1, checkpoint: 1, binding: 1, reservation: 1 });

  // 同一个 (turn_key, choice_id, slot) 换一个操作号回来：第三步会在唯一索引上失败。
  const rejected = await store.commitTurnAuthorization({
    checkpoint: {
      turnKey: 'slot-turn',
      conversationKey: 'slot-conv',
      sessionScope: 'p9',
      status: 'working',
      version: 2,
    },
    binding: { responseId: 'slot-resp-2', turnKey: 'slot-turn', conversationKey: 'slot-conv', scope: '' },
    reservation: {
      turnKey: 'slot-turn',
      expectedVersion: 2,
      choiceId: 'slot-choice',
      slot: '0',
      operationId: 'slot-op-2',
    },
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, 'slot_consumed');
  assert.equal(rejected.step, 'reservation');

  // 库里必须仍是首次提交后的那个状态：没有第二个绑定、没有第二条预留、
  // 版本没有被 +1（第二次提交的检查点版本 2 也不许留下）。
  assert.deepEqual(countTables(directory), before);
  assert.equal((await store.readTurnCheckpoint('slot-turn')).version, 2);
  assert.equal(await store.readResponseBinding('slot-resp-2', { scope: '' }), null);
  assert.equal((await store.verifyOperation('slot-op-2')).state, 'absent');
});

/**
 * 等价性口径：把「一次合并提交」与「三个独立调用按同一顺序执行」归一成同一个形状再逐字段
 * 比对。step 由独立调用那一侧的实际短路位置推出，所以它不是自证字段。
 *
 * at / boundAt 是落盘那一刻的墙钟时间，两条路径不可能落在同一毫秒，所以单独剔除：
 * 这里比对的是判据与结论，不是「谁先写」。其余每一步的字段一个不删——少比一个字段，
 * 等价性就少一条证据。
 */
function projectCheckpoint(value) {
  if (!value) return null;
  return {
    ok: value.ok,
    reason: value.reason ?? null,
    changed: value.changed,
    turnKey: value.turnKey ?? null,
    version: value.version ?? null,
    status: value.status ?? null,
    state: value.state ?? null,
    currentVersion: value.currentVersion ?? null,
  };
}

function projectBinding(value) {
  if (!value) return null;
  const strip = (row) => {
    if (!row) return null;
    const copy = { ...row };
    delete copy.boundAt;
    return copy;
  };
  return {
    ok: value.ok,
    reason: value.reason ?? null,
    replayed: value.replayed ?? null,
    changed: value.changed,
    binding: strip(value.binding),
    existing: strip(value.existing),
  };
}

function projectReservation(value) {
  if (!value) return null;
  return {
    ok: value.ok,
    reason: value.reason ?? null,
    replayed: value.replayed ?? null,
    changed: value.changed,
    operationId: value.operationId ?? null,
    requestedOperationId: value.requestedOperationId ?? null,
    turnKey: value.turnKey ?? null,
    choiceId: value.choiceId ?? null,
    slot: value.slot ?? null,
    version: value.version ?? null,
    deliveryState: value.deliveryState ?? null,
    currentVersion: value.currentVersion ?? null,
  };
}

function summarizeCombined(result) {
  return {
    ok: result.ok === true,
    reason: result.reason ?? null,
    changed: Number(result.changed) || 0,
    step: result.step ?? null,
    checkpoint: projectCheckpoint(result.checkpoint),
    binding: projectBinding(result.binding),
    reservation: projectReservation(result.reservation),
  };
}

async function summarizeSeparate(store, input) {
  const checkpoint = await store.saveTurnCheckpoint(input.checkpoint);
  let binding = null;
  let reservation = null;
  let step = null;
  if (checkpoint?.ok !== true) {
    step = 'checkpoint';
  } else {
    binding = await store.bindResponse(input.binding);
    if (binding?.ok !== true) {
      step = 'binding';
    } else {
      reservation = await store.reserveTurnSlot(input.reservation);
      if (reservation?.ok !== true) step = 'reservation';
    }
  }
  const ok = step === null;
  const failed = { checkpoint, binding, reservation }[step ?? 'checkpoint'];
  return {
    ok,
    reason: ok ? null : failed?.reason ?? null,
    changed: ok ? Number(reservation?.changed) || 0 : 0,
    step,
    checkpoint: projectCheckpoint(checkpoint),
    binding: projectBinding(binding),
    reservation: projectReservation(reservation),
  };
}

test('语义等价：同一输入走合并提交与三个独立调用，逐字段 deepEqual（含五种拒绝）', async (t) => {
  seq += 1;
  const combinedDirectory = path.join(tmp, `equal-combined-${seq}`);
  const separateDirectory = path.join(tmp, `equal-separate-${seq}`);
  const combinedStore = await openStore(combinedDirectory);
  const separateStore = await openStore(separateDirectory);
  t.after(async () => {
    await combinedStore.close();
    await separateStore.close();
  });

  // 每个场景用自己的键前缀，所以两侧可以共用一对库：真实用例要的是「同一份前置状态」，
  // 而不是「两个互不相干的库都恰好能跑通」。
  const scenario = (id, options = {}) => ({
    name: options.name,
    // 独立调用那一侧被拒时会留下前面步骤的写入（部分状态），组合侧一条都不该留。
    partialOnSeparate: options.partialOnSeparate === true,
    // 绝对结论：只比「两条路径一致」证明不了判据还在——判据被整体删掉时两条路径会一起变。
    expected: options.expected ?? { ok: true, reason: null, step: null },
    async seed(store) {
      for (const step of options.seed ?? []) await step(store, id);
    },
    input: () => ({
      checkpoint: {
        turnKey: `eq-turn-${id}`,
        conversationKey: `eq-conv-${id}`,
        sessionScope: 'p9',
        status: 'working',
        version: options.checkpointVersion ?? 1,
      },
      binding: {
        responseId: `eq-resp-${id}`,
        turnKey: `eq-turn-${options.bindingTurn ?? id}`,
        conversationKey: `eq-conv-${id}`,
        scope: '',
      },
      reservation: {
        turnKey: `eq-turn-${options.reservationTurn ?? id}`,
        expectedVersion: options.expectedVersion ?? 1,
        choiceId: `eq-choice-${id}`,
        slot: '0',
        operationId: `eq-op-${id}`,
      },
    }),
  });

  const checkpoint = (id, version) => async (store) => {
    const written = await store.saveTurnCheckpoint({
      turnKey: `eq-turn-${id}`,
      conversationKey: `eq-conv-${id}`,
      sessionScope: 'p9',
      status: 'working',
      version,
    });
    assert.equal(written.ok, true);
  };
  const bound = (id) => async (store) => {
    const written = await store.bindResponse({
      responseId: `eq-resp-${id}`,
      turnKey: `eq-turn-${id}`,
      conversationKey: `eq-conv-${id}`,
      scope: '',
    });
    assert.equal(written.ok, true);
  };
  const reserved = (id) => async (store) => {
    const written = await store.reserveTurnSlot({
      turnKey: `eq-turn-${id}`,
      expectedVersion: 1,
      choiceId: `eq-choice-${id}`,
      slot: '0',
      operationId: `eq-op-seed-${id}`,
    });
    assert.equal(written.ok, true);
  };

  const scenarios = [
    scenario('normal', { name: '正常写入：三步都成功' }),
    scenario('same-version', {
      name: '同版本覆盖：检查点重放幂等，版本只由预留 +1',
      seed: [checkpoint('same-version', 1)],
    }),
    scenario('low-version', {
      expected: { ok: false, reason: 'version_conflict', step: 'checkpoint' },
      name: '低版本拒绝：库内版本更高时整单拒绝（版本单调）',
      seed: [checkpoint('low-version', 2)],
      checkpointVersion: 1,
    }),
    scenario('bind-conflict', {
      expected: { ok: false, reason: 'conflict', step: 'binding' },
      name: '首次绑定不可覆盖：同一条 response 改指另一个回合 → conflict',
      seed: [checkpoint('bind-conflict', 1), bound('bind-conflict')],
      // 改指另一个回合才算「异值」；同值重放是下面那条场景。
      bindingTurn: 'conflict-target',
      // a 步写回的是同一条检查点（同版本幂等，不新增行），b 步被拒也不插入：
      // 这一条两侧都不该新增行，所以不给 partialOnSeparate。
      partialOnSeparate: false,
    }),
    scenario('bind-replayed', {
      name: '首次绑定重放：同值 replayed，changed 为 0',
      seed: [checkpoint('bind-replayed', 1), bound('bind-replayed')],
    }),
    scenario('slot-consumed', {
      expected: { ok: false, reason: 'slot_consumed', step: 'reservation' },
      name: '槽位唯一：同槽异操作号 slot_consumed',
      seed: [checkpoint('slot-consumed', 1), reserved('slot-consumed')],
      checkpointVersion: 2,
      expectedVersion: 2,
      partialOnSeparate: true,
    }),
    scenario('bind-missing', {
      expected: { ok: false, reason: 'turn_missing', step: 'binding' },
      name: '绑定 turn_missing：指向不存在的回合',
      bindingTurn: 'nowhere',
      partialOnSeparate: true,
    }),
    scenario('reserve-missing', {
      expected: { ok: false, reason: 'turn_missing', step: 'reservation' },
      name: '预留 turn_missing：指向不存在的回合',
      reservationTurn: 'nowhere',
      partialOnSeparate: true,
    }),
    scenario('reserve-version', {
      expected: { ok: false, reason: 'version_conflict', step: 'reservation' },
      name: '预留父版本不符：version_conflict',
      expectedVersion: 0,
      partialOnSeparate: true,
    }),
  ];

  for (const item of scenarios) {
    await item.seed(combinedStore);
    await item.seed(separateStore);
    const before = countTables(combinedDirectory);
    const beforeSeparate = countTables(separateDirectory);

    const input = item.input();
    const combined = summarizeCombined(await combinedStore.commitTurnAuthorization(input));
    const separate = await summarizeSeparate(separateStore, input);
    // 每个场景都钉住绝对结论（而不是只钉「两条路径一致」）：删掉版本单调判据时，
    // 组合侧会从 version_conflict 变成 ok:true，这一条当场红。
    assert.equal(combined.ok, item.expected.ok, `${item.name}：ok`);
    if (!item.expected.ok) {
      assert.equal(combined.reason, item.expected.reason, `${item.name}：reason`);
      assert.equal(combined.step, item.expected.step, `${item.name}：step`);
    }
    // 全成时逐步逐字段比对；被拒时组合侧只报**失败那一步**——前面几步的写入已经被
    // 回滚，把它们当结果交出去，正是「库里没有 vs 我以为有」这类误读的入口。
    if (combined.ok) {
      assert.deepEqual(combined, separate, item.name);
    } else {
      assert.equal(separate.ok, false, item.name);
      assert.equal(combined.reason, separate.reason, item.name);
      assert.equal(combined.step, separate.step, item.name);
      assert.equal(combined.changed, separate.changed, item.name);
      assert.deepEqual(combined[combined.step], separate[separate.step], item.name);
    }

    if (combined.ok) {
      // 全都提交成功时两侧库状态必须一致：等价不止在返回值上。
      assert.deepEqual(countTables(combinedDirectory), countTables(separateDirectory), item.name);
      continue;
    }
    // 被拒时组合侧一条都不新增（同一事务回滚）。
    assert.deepEqual(countTables(combinedDirectory), before, `${item.name}：被拒后不许留下半条`);
    if (item.partialOnSeparate) {
      // 分三次调用则会留下前面步骤的写入——这正是 P9 要消掉的部分状态，
      // 断言它存在，是为了让「合并之后不再有」这条结论有区分力。
      assert.notDeepEqual(
        countTables(separateDirectory),
        beforeSeparate,
        `${item.name}：独立调用本应留下部分状态（若这里相等，说明场景没被真正触发）`,
      );
    }
  }
});

test('幂等：同一 operationId 重放返回 replayed，版本不再 +1，四张表行数不变', async (t) => {
  seq += 1;
  const directory = path.join(tmp, `idempotent-${seq}`);
  const store = await openStore(directory);
  t.after(async () => {
    await store.close();
  });

  const input = {
    checkpoint: {
      turnKey: 'idem-turn',
      conversationKey: 'idem-conv',
      sessionScope: 'p9',
      status: 'working',
      version: 1,
    },
    binding: { responseId: 'idem-resp', turnKey: 'idem-turn', conversationKey: 'idem-conv', scope: '' },
    reservation: {
      turnKey: 'idem-turn',
      expectedVersion: 1,
      choiceId: 'idem-choice',
      slot: '0',
      operationId: 'idem-op',
    },
  };

  const first = await store.commitTurnAuthorization(input);
  assert.equal(first.ok, true);
  assert.equal(first.replayed, false);
  assert.equal(first.changed, 1);
  const after = countTables(directory);
  const versionAfterFirst = (await store.readTurnCheckpoint('idem-turn')).version;
  assert.equal(versionAfterFirst, 2);

  for (const attempt of [2, 3]) {
    const replay = await store.commitTurnAuthorization(input);
    assert.equal(replay.ok, true, `第 ${attempt} 次重放`);
    assert.equal(replay.replayed, true);
    assert.equal(replay.changed, 0);
    // 三步都没有重跑：重放不是「再写一遍」，它是「这一批早就成立」。
    assert.equal(replay.checkpoint, null);
    assert.equal(replay.binding, null);
    assert.equal(replay.reservation.replayed, true);
    assert.equal(replay.reservation.operationId, 'idem-op');
    assert.deepEqual(countTables(directory), after, `第 ${attempt} 次重放不许改行数`);
    assert.equal((await store.readTurnCheckpoint('idem-turn')).version, versionAfterFirst);
  }

  // 同一个操作号带着另一组槽位回来：不是重放，是 operation_conflict，库里同样不变。
  const conflict = await store.commitTurnAuthorization({
    ...input,
    reservation: { ...input.reservation, slot: '1' },
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.reason, 'operation_conflict');
  assert.equal(conflict.step, 'reservation');
  assert.deepEqual(countTables(directory), after);
});

test('合并提交的事务边界：提交前死掉三表全无，提交后死掉三表齐在且调用方只拿到 unknown', async (t) => {
  for (const [phase, expected] of [
    ['before-commit', { present: false, version: null }],
    ['after-commit', { present: true, version: 2 }],
  ]) {
    seq += 1;
    const directory = path.join(tmp, `commit-boundary-${phase}-${seq}`);
    const store = createResponsesStore({ directory, commitInterruptForTest: phase });
    await store.migrate();
    t.after(async () => {
      await store.close();
    });

    const result = await store.commitTurnAuthorization({
      checkpoint: {
        turnKey: 'tx-turn',
        conversationKey: 'tx-conv',
        sessionScope: 'p9',
        status: 'working',
        version: 1,
      },
      binding: { responseId: 'tx-resp', turnKey: 'tx-turn', conversationKey: 'tx-conv', scope: '' },
      reservation: {
        turnKey: 'tx-turn',
        expectedVersion: 1,
        choiceId: 'tx-choice',
        slot: '0',
        operationId: 'tx-op',
      },
    });
    // Worker 退出既不能读成「没写进去」，也不能读成「写进去了」。
    assert.equal(result.ok, false, phase);
    assert.equal(result.reason, 'unknown', phase);

    const restarted = await openStore(directory);
    t.after(async () => {
      await restarted.close();
    });
    const checkpoint = await restarted.readTurnCheckpoint('tx-turn');
    assert.equal(checkpoint === null ? null : checkpoint.version, expected.version, phase);
    // 三张表一起在或一起不在：这正是「一个事务」与「四个事务」的分界。
    assert.deepEqual(countTables(directory), {
      conversation: expected.present ? 1 : 0,
      checkpoint: expected.present ? 1 : 0,
      binding: expected.present ? 1 : 0,
      reservation: expected.present ? 1 : 0,
    }, phase);
  }
});
