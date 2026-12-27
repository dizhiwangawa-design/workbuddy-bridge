import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

/**
 * execute() 的取号与租约生命周期：
 *
 *   lease（调用方已持有） > account（HEAD 时代兼容） > acquireAccount 自动选号
 *
 * 两条回归在这里锁死：调用方传入租约时准备阶段抛错也必须结算一次（AGENTS.md 4.3），
 * 以及旧版 account 参数不能再被静默忽略后重新选号。
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-responses-execute-lease-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');

const { createResponsesRuntime } = await import('../../src/api-responses.js');
const { createUpstreamClient } = await import('../../src/upstream-client.js');
const { createResponsesStore } = await import('../../src/responses-store.js');

const CONFIG = {
  enabled: true,
  openai: true,
  streaming: true,
  tools: true,
  responsesPersistence: false,
  defaultModel: 'test-model',
  firstByteTimeoutMs: 1000,
  idleTimeoutMs: 2000,
  finishGraceMs: 100,
  totalTimeoutMs: 4000,
};

const BODY = (extra = {}) => ({
  model: 'test-model',
  stream: true,
  input: [{ role: 'user', content: 'hi' }],
  ...extra,
});

let storeSeq = 0;
function newStore() {
  storeSeq += 1;
  return createResponsesStore({ directory: path.join(tmp, `store-${storeSeq}`) });
}

/** 伪上游：任何路径都回一份纯文本完成，让 execute 走到正常收尾。 */
async function startUpstream(t) {
  const server = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* 丢弃请求体：这里只关心桥接是否发出请求 */ }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

/** 注入 writer：只记录事件，不需要真 socket。 */
function fakeWriter() {
  const writer = {
    ended: false,
    failed: null,
    events: [],
    writeEvents(events) {
      writer.events.push(...events);
      return true;
    },
    end() {
      if (writer.ended) return false;
      writer.ended = true;
      return true;
    },
    fail(error) {
      writer.failed = error;
    },
    stats() {
      return { events: writer.events.length };
    },
  };
  return writer;
}

/** 最小 ServerResponse 替身：只提供运行时真正会碰到的几个成员。 */
function fakeRes() {
  const res = {
    writable: true,
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    on() {},
    off() {},
    writeHead() {
      res.headersSent = true;
      return res;
    },
    write() {
      return true;
    },
    end() {
      res.writableEnded = true;
      return res;
    },
  };
  return res;
}

/** pick/begin/end 三件套的调用记录。 */
function recorder(pickedName = 'picked-account') {
  const calls = { pick: [], begin: [], end: [] };
  return {
    calls,
    options: {
      pick: (opts) => {
        calls.pick.push(opts);
        return { name: pickedName };
      },
      begin: (name) => {
        calls.begin.push(name);
        return 1;
      },
      end: (name, result) => {
        calls.end.push({ name, result });
        return null;
      },
    },
  };
}

function makeRuntime(url, options, readCredentials) {
  return createResponsesRuntime({
    upstreamClient: createUpstreamClient({ baseUrl: url || 'http://127.0.0.1:1' }),
    store: newStore(),
    writerFactory: () => fakeWriter(),
    readCredentials: readCredentials || (() => ({ ok: true, accessToken: 'offline-token' })),
    ...options,
  });
}

test('已持有租约时准备阶段抛错：错误照旧，租约恰好释放一次', async () => {
  const { calls, options } = recorder();
  const released = [];
  const lease = {
    account: 'account-A',
    model: '',
    startedAt: Date.now(),
    release(result) {
      released.push(result);
      return released.length === 1;
    },
  };
  const runtime = makeRuntime(null, options);

  const error = await runtime
    .execute({ req: null, res: fakeRes(), body: BODY({ input: [] }), config: CONFIG, lease })
    .then(() => null, (value) => value);

  assert.ok(error, '非法请求必须抛出');
  assert.equal(error.message, 'input must contain at least one message', '错误信息不变');
  assert.equal(released.length, 1, '已持有的租约必须被释放，且只释放一次');
  assert.equal(released[0].ok, false);
  assert.equal(released[0].code, error.code || 'SETUP_ERROR');
  assert.equal(calls.pick.length, 0, '已有租约时不得选号');
  assert.equal(calls.begin.length, 0);
  assert.equal(calls.end.length, 0, '注入的 begin/end 与传入租约无关');
});

test('不传租约且号池为空：抛 POOL_EMPTY，没有任何租约被释放', async () => {
  const calls = { pick: [], begin: [], end: [] };
  const runtime = createResponsesRuntime({
    upstreamClient: createUpstreamClient({ baseUrl: 'http://127.0.0.1:1' }),
    store: newStore(),
    writerFactory: () => fakeWriter(),
    pick: () => {
      calls.pick.push(null);
      return null;
    },
    begin: (name) => calls.begin.push(name),
    end: (name) => calls.end.push(name),
  });

  await assert.rejects(
    runtime.execute({ req: null, res: fakeRes(), body: BODY(), config: CONFIG }),
    (error) => {
      assert.equal(error.code, 'POOL_EMPTY');
      assert.equal(error.status, 503);
      return true;
    },
  );

  assert.equal(calls.pick.length, 1, '自动选号走 pick');
  assert.equal(calls.begin.length, 0, '没选到号就不会占位');
  assert.equal(calls.end.length, 0, '未持有租约时不得凭空结算');
});

test('execute({ account }) 用该账号开租约：不选号，begin/end 各一次', async (t) => {
  const url = await startUpstream(t);
  const { calls, options } = recorder();
  const runtime = makeRuntime(url, options);

  const result = await runtime.execute({
    req: null,
    res: fakeRes(),
    body: BODY(),
    config: CONFIG,
    account: 'account-A',
  });

  assert.equal(result.ok, true, `正常收尾：${result.canceled ? `canceled/${result.kind}` : result.error?.code}`);
  assert.equal(calls.pick.length, 0, '显式账号不得重新选号');
  assert.deepEqual(calls.begin, ['account-A'], '占位用的就是传入的账号');
  assert.equal(calls.end.length, 1, '结束只结算一次');
  assert.equal(calls.end[0].name, 'account-A');
  assert.equal(calls.end[0].result.ok, true, '结算带上本轮结果');
});

test('lease 与 account 同时传：lease 优先，account 被忽略', async () => {
  const { calls, options } = recorder();
  const released = [];
  const lease = {
    account: 'lease-account',
    model: '',
    startedAt: Date.now(),
    release(result) {
      released.push(result);
      return released.length === 1;
    },
  };
  const runtime = makeRuntime(null, options);

  // 上游不可达：请求照常走完并释放传入的租约，不会退回去用 account 占位。
  const result = await runtime.execute({
    req: null,
    res: fakeRes(),
    body: BODY(),
    config: CONFIG,
    lease,
    account: 'account-A',
  });

  assert.equal(result.ok, false, '上游不可达时以失败收尾');
  assert.equal(calls.begin.length, 0, '传入租约时不得用 account 再占位');
  assert.equal(calls.pick.length, 0);
  assert.equal(calls.end.length, 0);
  assert.equal(released.length, 1, '传入的租约仍然是唯一结算方');
});
