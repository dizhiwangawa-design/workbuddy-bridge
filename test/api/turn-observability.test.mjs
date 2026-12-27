import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-turn-observability-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');

const accounts = await import('../../src/accounts.js');
const pool = await import('../../src/pool.js');
const settings = await import('../../src/api-settings.js');
const stats = await import('../../src/stats.js');
const { startHttpServer } = await import('../../src/http.js');
const { encodeSseEvent } = await import('../../src/sse.js');
const { createUpstreamClient } = await import('../../src/upstream-client.js');
const { createResponsesStore } = await import('../../src/responses-store.js');
const { createResponsesRuntime } = await import('../../src/api-responses.js');

const MODEL = 'wb-offline';
const TOOLS = [{
  type: 'function',
  name: 'read_sample',
  description: '读取一份样本',
  parameters: { type: 'object', properties: { sample: { type: 'string' } } },
}, {
  type: 'function',
  name: 'bash',
  description: 'Run a shell command',
  parameters: { type: 'object', properties: { command: { type: 'string' } } },
}];

function createAccount(name) {
  accounts.ensureAccount(name);
  const dir = accounts.accountAuthDir(name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.info'), JSON.stringify({
    account: { uid: 'uid-' + name },
    auth: {
      accessToken: 'offline-access',
      expiresAt: Math.floor((Date.now() + 3600000) / 1000),
    },
  }), { mode: 0o600 });
  pool.updateAccount(name, { enabled: true, maxConcurrency: 1 });
}

async function fixture(t, upstreamHandler) {
  createAccount('turn-observability');
  for (const name of Object.keys(pool.loadPool().accounts)) {
    pool.updateAccount(name, { enabled: name === 'turn-observability', maxConcurrency: 1 });
  }
  const upstreamServer = http.createServer(upstreamHandler);
  upstreamServer.listen(0, '127.0.0.1');
  await once(upstreamServer, 'listening');

  settings.updateApiSettings({
    enabled: true,
    anthropic: false,
    openai: true,
    streaming: true,
    tools: true,
    responsesPersistence: false,
    requireApiKey: false,
    remoteRequireKey: false,
    trustProxy: false,
    firstByteTimeoutMs: 1000,
    idleTimeoutMs: 4000,
    finishGraceMs: 250,
    totalTimeoutMs: 20000,
  });

  const upstreamClient = createUpstreamClient({
    baseUrl: 'http://127.0.0.1:' + upstreamServer.address().port,
  });
  const store = createResponsesStore({ directory: path.join(tmp, 'store-' + Math.random()) });
  const bridge = await startHttpServer({
    port: 0,
    host: '127.0.0.1',
    apiDeps: {
      upstreamClient,
      responsesRuntime: createResponsesRuntime({ upstreamClient, store }),
    },
  });

  t.after(async () => {
    await bridge.close({ graceMs: 500 });
    upstreamServer.closeAllConnections?.();
    await new Promise((resolve) => upstreamServer.close(resolve));
    await store.close?.();
  });

  return { baseUrl: 'http://127.0.0.1:' + bridge.port };
}

/** 当前累计计数：走与 /api/stats 同一条 buildStats 出口，不读内部字段。 */
function continuationNow() {
  return stats.buildStats(pool.loadPool(), 'today').continuation;
}

function parseDataFrames(raw) {
  const out = [];
  for (const block of raw.split('\n\n')) {
    const line = block.split('\n').find((item) => item.startsWith('data: '));
    if (!line) continue;
    const payload = line.slice(6);
    if (payload === '[DONE]') continue;
    try { out.push(JSON.parse(payload)); } catch { /* 非 JSON 帧忽略 */ }
  }
  return out;
}

const TERMINAL_EVENTS = new Set(['response.completed', 'response.incomplete', 'response.failed']);

function terminalOf(frames) {
  for (let index = frames.length - 1; index >= 0; index -= 1) {
    const frame = frames[index];
    if (!TERMINAL_EVENTS.has(frame?.type)) continue;
    return { type: frame.type, response: frame.response || null };
  }
  return null;
}

function outputCalls(response) {
  return (response?.output || []).filter((item) => item?.type === 'function_call');
}

function upstreamCalls(res, calls, { text = '' } = {}) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (text) res.write(encodeSseEvent('message', { choices: [{ delta: { content: text } }] }));
  for (let index = 0; index < calls.length; index += 1) {
    const call = calls[index];
    res.write(encodeSseEvent('message', {
      choices: [{
        delta: {
          tool_calls: [{
            index,
            id: call.id,
            function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
          }],
        },
      }],
    }));
  }
  res.end(encodeSseEvent('message', {
    choices: [{ delta: {}, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  }) + 'data: [DONE]\n\n');
}

function seedUser(text, { toolName = 'read_sample', args = { sample: 'A' }, callId = 'call_seed' } = {}) {
  return [
    { role: 'user', content: text },
    { type: 'function_call', call_id: callId, name: toolName, arguments: JSON.stringify(args) },
    { type: 'function_call_output', call_id: callId, output: 'frame_score=12' },
  ];
}

async function postResponses(baseUrl, body, { sessionId, signal } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (sessionId) headers.session_id = sessionId;
  const response = await fetch(baseUrl + '/v1/responses', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  return { status: response.status, raw: await response.text() };
}

function deltaCount(before, after, key) {
  return after[key] - before[key];
}

// ---------------------------------------------------------------- schema

test('空计数是 13 个数值键加一个原因桶', () => {
  const empty = stats.emptyContinuation();
  const expected = [
    'cut', 'retried', 'rescued', 'candidate', 'withheld', 'reserved', 'written',
    'receiptMatched', 'progressVerified', 'blocked', 'grace', 'shadowDropped', 'versionConflict',
  ];
  assert.ok(Array.isArray(stats.CONTINUATION_KEYS), 'CONTINUATION_KEYS 必须是导出数组');
  assert.deepEqual([...stats.CONTINUATION_KEYS].sort(), [...expected].sort(), '导出键表必须与契约一致');
  assert.deepEqual(Object.keys(empty).sort(), [...expected, 'withholdReasons'].sort(), '对象形状必须与键表一致');
  for (const key of expected) {
    assert.equal(typeof empty[key], 'number', key + ' 必须是数值');
    assert.equal(empty[key], 0, key + ' 初始必须是 0');
  }
  assert.deepEqual(empty.withholdReasons, {}, '原因桶初始为空对象');
});

test('recordContinuation 累加 13 个键，未知键忽略', () => {
  const fake = { series: stats.emptySeries() };
  const delta = {
    cut: 1, retried: 2, rescued: 3, candidate: 4, withheld: 5, reserved: 6, written: 7,
    receiptMatched: 8, progressVerified: 9, blocked: 10, grace: 11,
    shadowDropped: 12, versionConflict: 13,
  };
  stats.recordContinuation(fake, { ...delta, notACounter: 99 });
  const after = fake.series.continuation;
  for (const [key, value] of Object.entries(delta)) {
    assert.equal(after[key], value, key + ' 必须按增量累加');
  }
  assert.ok(!('notACounter' in after), '未知键不得写进计数');

  // 每次累加都会把计数收敛成一个新对象（旧快照的未知键在这一步被丢掉），
  // 所以要按返回值重新取一次，不能用上一步的引用。
  const afterSecond = stats.recordContinuation(fake, { withheld: 2, blocked: 1 });
  assert.equal(afterSecond.withheld, 7, 'withheld 必须可累加（此前这个增量被静默丢弃）');
  assert.equal(afterSecond.blocked, 11, 'blocked 必须可累加（此前这个增量被静默丢弃）');
});

test('recordContinuation 兼容只有 cut/retried/rescued 的旧计数', () => {
  const fake = { series: stats.emptySeries() };
  fake.series.continuation = { cut: 5, retried: 1, rescued: 2, legacyUnknown: 9 };
  const after = stats.recordContinuation(fake, { written: 1 });
  assert.equal(after.cut, 5, '旧值必须保留');
  assert.equal(after.rescued, 2, '旧值必须保留');
  assert.equal(after.written, 1, '新键必须可写');
  for (const key of ['candidate', 'withheld', 'reserved', 'receiptMatched', 'progressVerified',
    'blocked', 'grace', 'shadowDropped', 'versionConflict']) {
    assert.equal(after[key], 0, key + ' 在旧快照上必须是 0');
  }
  assert.ok(!('legacyUnknown' in after), '未知旧键不得被继续传播');
  assert.deepEqual(after.withholdReasons, {}, '旧快照的原因桶补成空对象');
});

test('扣留原因只认白名单，其余归 other', () => {
  const fake = { series: stats.emptySeries() };
  assert.ok(Array.isArray(stats.WITHHOLD_REASONS), 'WITHHOLD_REASONS 必须是导出数组');
  assert.ok(stats.WITHHOLD_REASONS.includes('duplicate_request'), '重放必须能落到具体原因上');
  assert.ok(stats.WITHHOLD_REASONS.includes('pending_choice_unanswered'), '等待点未回答必须能落到具体原因上');
  assert.ok(stats.WITHHOLD_REASONS.includes('tool_choice_none'), '禁工具但上游仍调用时必须能落到具体原因上');

  stats.recordWithholdReason(fake, 'pending_choice_unanswered');
  stats.recordWithholdReason(fake, 'duplicate_request');
  stats.recordWithholdReason(fake, 'duplicate_request');
  stats.recordWithholdReason(fake, 'tool_choice_none');
  // 白名单外的任何字符串（正文、参数、身份）都只能落进 other。
  stats.recordWithholdReason(fake, '模型说：rm -rf s2 / resp_abc123');

  const reasons = fake.series.continuation.withholdReasons;
  assert.deepEqual(reasons, {
    pending_choice_unanswered: 1,
    duplicate_request: 2,
    tool_choice_none: 1,
    other: 1,
  });
  assert.ok(!JSON.stringify(reasons).includes('rm -rf'), '原因桶不得带出正文或参数');
});

test('buildStats 暴露 13 键与原因桶，且旧快照不抛错', () => {
  const legacy = {
    series: {
      version: 1,
      seq: 0,
      hours: {},
      days: {},
      events: [],
      continuation: { cut: 2, retried: 1, rescued: 0, mysteryOldKey: 7 },
    },
  };
  const built = stats.buildStats(legacy, 'today').continuation;
  assert.equal(built.cut, 2, '旧值必须原样暴露');
  assert.equal(built.retried, 1, '旧值必须原样暴露');
  for (const key of ['candidate', 'withheld', 'reserved', 'written', 'receiptMatched',
    'progressVerified', 'blocked', 'grace', 'shadowDropped', 'versionConflict']) {
    assert.equal(built[key], 0, key + ' 在旧快照上必须是 0');
  }
  assert.deepEqual(built.withholdReasons, {}, '旧快照的原因桶是空对象');
  assert.ok(!('mysteryOldKey' in built), '未知旧键不得出现在聚合面上');

  const noSeries = stats.buildStats({}, 'today').continuation;
  assert.equal(Object.keys(noSeries).length, 14, '没有 series 也要给出完整形状');
});

test('落盘重载：JSON 往返后 13 键与原因桶不变', () => {
  const fake = { series: stats.emptySeries() };
  stats.recordContinuation(fake, {
    cut: 3, retried: 2, rescued: 1, candidate: 9, withheld: 4, reserved: 2, written: 5,
    receiptMatched: 1, progressVerified: 1, blocked: 2, grace: 1, shadowDropped: 1, versionConflict: 1,
  });
  stats.recordWithholdReason(fake, 'duplicate_request');
  stats.recordWithholdReason(fake, 'not_whitelisted');
  const before = stats.buildStats(fake, 'today').continuation;
  const reloaded = stats.normalizeSeries(JSON.parse(JSON.stringify(fake.series))).continuation;
  assert.deepEqual(reloaded, before, '重载后的计数必须与写盘前完全一致');
  assert.equal(reloaded.withholdReasons.other, 1, '重载后 other 桶必须还在');
});

// ---------------------------------------------------------------- HTTP 路径
//
// 下面三个用例都走真实的 /v1/responses HTTP 路径：伪上游发帧、桥接判闸门、
// 计数落进号池的 series。它们断的是"每请求各发一次"的增量，不是函数直调。

const USER_WAIT = '先读 sample A，然后把 A/B 两种方案列出来，等我选。';
const REPORT_WAIT = '方案 A：把 frame_score 补进 Python 端口。方案 B：留在 JS 端口并加一层适配层。';

test('扣留：候选 1、扣留 1、写出 0（真实 HTTP 路径）', async (t) => {
  let rounds = 0;
  const { baseUrl } = await fixture(t, async (req, res) => {
    for await (const chunk of req) void chunk;
    rounds += 1;
    // 报告与工具同批返回：用户还没选，这一个调用必须被闸门扣留。
    upstreamCalls(res, [{ id: 'call_must_not_run', name: 'bash', args: { command: 'rm -rf s2' } }], {
      text: REPORT_WAIT,
    });
  });

  const before = continuationNow();
  const { status, raw } = await postResponses(baseUrl, {
    model: MODEL, tools: TOOLS, stream: true, input: seedUser(USER_WAIT),
  }, { sessionId: 'sess-obs-withhold' });
  assert.equal(status, 200);
  const after = continuationNow();

  const terminal = terminalOf(parseDataFrames(raw));
  assert.deepEqual(outputCalls(terminal?.response), [], '被扣留的调用不得出现在终态');
  assert.equal(rounds, 1, '等待点上只允许请求上游 1 次，实际 ' + rounds);

  assert.equal(deltaCount(before, after, 'candidate'), 1, '候选必须是 1');
  assert.equal(deltaCount(before, after, 'withheld'), 1, '扣留必须是 1（此前这个增量被静默丢弃）');
  assert.equal(deltaCount(before, after, 'written'), 0, '扣留的调用不算写出');

  const reasonTotal = (counters) => Object.values(counters.withholdReasons)
    .reduce((sum, value) => sum + value, 0);
  assert.equal(
    reasonTotal(after) - reasonTotal(before),
    1,
    '这一次只允许记一个原因，实际 ' + JSON.stringify(after.withholdReasons),
  );
  assert.equal(
    (after.withholdReasons.choice_gate_budget_spent || 0)
      - (before.withholdReasons.choice_gate_budget_spent || 0),
    1,
    '保留决定权的回合里，调用必须记成"决定权未用"这个原因，实际 '
      + JSON.stringify(after.withholdReasons),
  );
  for (const reason of Object.keys(after.withholdReasons)) {
    assert.ok(
      stats.WITHHOLD_REASONS.includes(reason) || reason === 'other',
      '原因必须来自白名单，实际 ' + reason,
    );
  }

  // 泄露检查：计数里不许出现工具参数、正文片段或 response id。
  const serialized = JSON.stringify(after);
  assert.ok(!serialized.includes('rm -rf s2'), '计数不得带出工具参数');
  assert.ok(!serialized.includes('方案 A'), '计数不得带出正文片段');
  assert.ok(!/resp_[A-Za-z0-9_-]+/.test(serialized), '计数不得带出 response id');
});

const USER_WRITE = '读一份 sample A 看看帧分数。';

test('写出 1 后重放同一请求体：第二次候选 1、写出 0，累计写出仍是 1（真实 HTTP 路径）', async (t) => {
  let rounds = 0;
  const { baseUrl } = await fixture(t, async (req, res) => {
    for await (const chunk of req) void chunk;
    rounds += 1;
    upstreamCalls(res, [{ id: 'call_read_a', name: 'read_sample', args: { sample: 'A' } }]);
  });

  const body = { model: MODEL, tools: TOOLS, stream: true, input: seedUser(USER_WRITE) };

  const before = continuationNow();
  const first = await postResponses(baseUrl, body, { sessionId: 'sess-obs-replay' });
  assert.equal(first.status, 200);
  const afterFirst = continuationNow();
  const firstCalls = outputCalls(terminalOf(parseDataFrames(first.raw))?.response);
  assert.equal(firstCalls.length, 1, '首次请求必须真的写出这个调用');
  assert.equal(deltaCount(before, afterFirst, 'candidate'), 1, '首次候选是 1');
  assert.equal(deltaCount(before, afterFirst, 'written'), 1, '首次写出是 1');
  assert.equal(deltaCount(before, afterFirst, 'withheld'), 0, '首次不该有扣留');

  // 同一个请求体再发一次：观测键相同，重放不得把同一个动作再执行一遍。
  const replay = await postResponses(baseUrl, body, { sessionId: 'sess-obs-replay' });
  assert.equal(replay.status, 200, '重放必须仍然被接受');
  const afterReplay = continuationNow();
  assert.deepEqual(outputCalls(terminalOf(parseDataFrames(replay.raw))?.response), [], '重放不得再写出调用');
  assert.equal(deltaCount(afterFirst, afterReplay, 'candidate'), 1, '重放仍然有 1 个候选进了闸门');
  assert.equal(deltaCount(afterFirst, afterReplay, 'written'), 0, '重放不得计入写出');
  assert.equal(deltaCount(afterFirst, afterReplay, 'withheld'), 1, '重放是被扣留掉的');
  assert.equal(afterReplay.written - before.written, 1, '累计写出仍然只能是 1');
});

test('客户端取消：不计入候选与写出', async (t) => {
  let markStarted;
  const upstreamStarted = new Promise((resolve) => { markStarted = resolve; });
  const { baseUrl } = await fixture(t, async (req, res) => {
    for await (const chunk of req) void chunk;
    markStarted();
    // 客户端在这段窗口里 abort：桥接还在等上游，一个调用都还没拿到。
    await new Promise((resolve) => setTimeout(resolve, 150));
    try {
      upstreamCalls(res, [{ id: 'call_after_abort', name: 'read_sample', args: { sample: 'B' } }]);
    } catch {
      // 客户端断开后写帧会抛，这正是本用例要的结果。
    }
  });

  const before = continuationNow();
  const controller = new AbortController();
  const reading = (async () => {
    const response = await fetch(baseUrl + '/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json', session_id: 'sess-obs-cancel' },
      body: JSON.stringify({ model: MODEL, tools: TOOLS, stream: true, input: seedUser(USER_WRITE) }),
      signal: controller.signal,
    });
    try {
      for await (const chunk of response.body) void chunk;
    } catch {
      // abort 会让读流出错，忽略即可。
    }
  })().catch(() => {});

  await upstreamStarted;
  controller.abort();
  await reading;
  // 给桥接时间把取消落定：取消后的收尾不得把候选/写出记进统计。
  await new Promise((resolve) => setTimeout(resolve, 600));

  const after = continuationNow();
  for (const key of ['candidate', 'withheld', 'reserved', 'written']) {
    assert.equal(deltaCount(before, after, key), 0, '取消路径不得计入 ' + key);
  }
});
