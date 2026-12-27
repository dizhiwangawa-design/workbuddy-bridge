import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

/**
 * 无进展预算的双约束（S1c-2）。
 *
 * 断言口径：额度只由两种事实刷新——**新步骤完成**，或**novel 签名**的 received 回执；
 * "同一签名换一批回执 ID"不算进展（REPAIR-PLAN:25 的 R1 行）。每步另有发布次数上限，
 * 宽限也消耗回合预算，耗尽时必须交付四要素说明（REPAIR-PLAN:44）。
 *
 * 前半段直接驱动回合域（controller / ledger / decideTurn），后半段走真实 HTTP 路径，
 * 因为两个计数器（receiptMatched / progressVerified）只有运行时那条 finalize 路径会写。
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-turn-budget-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');
delete process.env.WB_CONTINUATION_RETRY;
delete process.env.WB_CONTINUATION_NUDGE;

const {
  MAX_AUTO_ROUNDS,
  MAX_NO_PROGRESS,
  MAX_STEP_RESCUES,
  callSignature,
  createTurnController,
  createTurnLedger,
} = await import('../../src/turn/index.ts');

const SCOPE = 'session:budget';
const user = (text) => ({ role: 'user', content: text });
const callItem = (id, args, name = 'read_sample') => ({
  type: 'function_call',
  call_id: id,
  name,
  arguments: JSON.stringify(args),
});
const outputItem = (id, value, extra = {}) => ({
  type: 'function_call_output',
  call_id: id,
  output: value,
  ...extra,
});
/** 模型声明待办：步骤 id 按位置给 S1..Sn（台账也按位置沿用首次登记的 id）。 */
const declaration = (...labels) => '现在读取。<!--wb-turn ' + JSON.stringify({
  state: 'working',
  steps: labels.map((label, index) => ({ id: 'S' + (index + 1), label })),
}) + '-->';
/** 一次真正的下发：签名是动作身份，call_id 是回执要能对应回来的那一个。 */
const publish = (callId, sample, name = 'read_sample') => ({
  signature: callSignature({ name, input: { sample } }),
  callId,
});
const request = (sample, name = 'read_sample', extra = {}) => ({ name, input: { sample, ...extra } });

function open(controller, input) {
  return controller.begin({ body: { input: [...input] }, scope: SCOPE });
}

// ---------------------------------------------------------------- 1. novel 判据

test('novel 判据：同一签名换回执 ID 不补充额度，换新签名才补充', () => {
  const ledger = createTurnLedger({});
  const controller = createTurnController({ ledger });
  const input = [user('读样本 A。')];

  let round = open(controller, input);
  const declared = round.observe({ content: declaration('读样本 A') }).state;
  assert.equal(declared.noProgress, 1, '没有任何回执时额度被消耗一次');
  round.noteDispatch([publish('call_1', 'A')]);
  assert.equal(
    ledger.read(round.turn.key).dispatchRecords.get('call_1').novel,
    true,
    '这个签名此前没发过 → novel',
  );

  input.push(callItem('call_1', { sample: 'A' }), outputItem('call_1', 'sample A'));
  round = open(controller, input);
  let state = round.observe({ content: declaration('读样本 A') }).state;
  assert.equal(state.noProgress, 0, 'novel 签名的 received 回执才刷新额度');
  // 观测量按请求累计（begin 的观测 + 本轮观测是同一个观测键，只计一次）。
  assert.deepEqual(round.counters, { receiptMatched: 1, progressVerified: 1 });

  // 同一签名、新的 call_id 再发布一次：回执换了 ID，动作没有换（R1 的无限续杯形态）。
  round.noteDispatch([publish('call_2', 'A')]);
  assert.equal(
    ledger.read(round.turn.key).dispatchRecords.get('call_2').novel,
    false,
    '同一签名第二次发布不是 novel',
  );
  input.push(callItem('call_2', { sample: 'A' }), outputItem('call_2', 'sample A'));
  round = open(controller, input);
  state = round.observe({ content: declaration('读样本 A') }).state;
  assert.equal(state.noProgress, 1, '变换回执 ID 不得补充额度');
  assert.equal(
    round.counters.progressVerified,
    1,
    '回执仍然对得上、也确实算进展，只是不再刷新额度（额度与归属是两件事）',
  );

  // 换一个真正的新签名 = 换了做法（R2 的换策略）：这才算新进展。
  round.noteDispatch([publish('call_3', 'B')]);
  input.push(callItem('call_3', { sample: 'B' }), outputItem('call_3', 'sample B'));
  round = open(controller, input);
  state = round.observe({ content: declaration('读样本 A') }).state;
  assert.equal(state.noProgress, 0, '新签名把额度归零');
});

// ---------------------------------------------------------------- 2. 每步救援上限

test('每步救援上限：同一步骤第 3 次发布被拦，reason 明确，attempts 读得出 2', () => {
  assert.equal(MAX_STEP_RESCUES, 1, '每步允许 1 次无进展救援（首发不算救援）');
  const ledger = createTurnLedger({});
  const controller = createTurnController({ ledger });
  const input = [user('读样本 B。')];

  let round = open(controller, input);
  round.observe({ content: declaration('读样本 B') });

  // 第 1 次发布：首发，不算救援。
  assert.equal(round.decide({ content: '', calls: [request('B')], toolsDeclared: true }).action, 'dispatch');
  round.noteDispatch([publish('call_1', 'B')]);
  // 失败回执用结构化标记（is_error）：纯文本回执会被判成 received，这里要的是"没做成"。
  input.push(
    callItem('call_1', { sample: 'B' }),
    outputItem('call_1', { error: 'sample B unavailable' }, { is_error: true }),
  );
  round = open(controller, input);
  round.observe({ content: declaration('读样本 B') });

  // 第 2 次发布：这一次就是"一次无进展救援"。
  assert.equal(round.decide({ content: '', calls: [request('B')], toolsDeclared: true }).action, 'dispatch');
  round.noteDispatch([publish('call_2', 'B')]);
  input.push(
    callItem('call_2', { sample: 'B' }),
    outputItem('call_2', { error: 'sample B unavailable' }, { is_error: true }),
  );
  round = open(controller, input);
  round.observe({ content: declaration('读样本 B') });

  const state = ledger.read(round.turn.key);
  assert.equal(state.stepAttempts.get('S1'), 2, '同一步骤的发布次数必须读得出 2');
  const blocked = round.decide({ content: '', calls: [request('B')], toolsDeclared: true });
  assert.equal(blocked.action, 'block', '第 3 次发布必须走 block，而不是 dispatch');
  assert.equal(blocked.reason, 'step_rescue_exhausted');
  assert.equal(blocked.withhold, true, '被拦下来的调用一个都不许发布出去');
  assert.match(blocked.blocking, /尚未完成/, '耗尽时必须交付说明');
});

// ---------------------------------------------------------------- 3. 宽限计入预算

test('宽限也消耗回合预算：宽限之后的下一次自动推进没有额度', () => {
  const ledger = createTurnLedger({ maxNoProgress: MAX_NO_PROGRESS });
  const controller = createTurnController({ ledger });
  const input = [user('读两份样本并比较。')];

  const round = open(controller, input);
  round.observe({ content: declaration('读样本 A', '读样本 B') });
  assert.equal(
    round.decide({ content: '', calls: [], toolsDeclared: true }).action,
    'continue',
    '宽限之前还在预算内',
  );

  round.noteGrace();
  const state = ledger.read(round.turn.key);
  assert.equal(state.graceUsed, true, '每回合仍然只有一次宽限');
  assert.ok(state.noProgress > MAX_NO_PROGRESS, '宽限必须把额度推到上限之外，实际 ' + state.noProgress);

  const after = round.decide({ content: '', calls: [], toolsDeclared: true });
  assert.equal(after.action, 'block', '宽限之后不能再 continue 救援');
  assert.equal(after.reason, 'no_progress_exhausted');
  assert.match(after.blocking, /恢复方式/, '宽限之后的耗尽同样要交付恢复方式');
});

// ---------------------------------------------------------------- 4. 重放不重复扣费

test('重放不重复扣费：同一观测键观测两次，额度只变一次、观测量第二次为 0', () => {
  const ledger = createTurnLedger({});
  const controller = createTurnController({ ledger });
  const input = [user('读一份样本。'), callItem('call_seed', { sample: 'A' }), outputItem('call_seed', 'sample A')];

  const firstRound = open(controller, input);
  const first = firstRound.observe({ content: declaration('读样本 A') }).state;
  const replayRound = open(controller, input);
  const replay = replayRound.observe({ content: declaration('读样本 A') }).state;
  assert.equal(replay.budgetKey, first.budgetKey, '同一请求体必须落在同一个观测键上');
  assert.equal(replay.noProgress, first.noProgress, '重放不得再扣一次额度');
  assert.deepEqual(
    replay.lastObservation,
    { receiptMatched: 0, progressVerified: 0 },
    '重放不是一次新的观测，观测量必须归零',
  );
  // 观测量也不许被重复投递骗到：重放那次请求一个数都不涨。
  assert.deepEqual(
    replayRound.counters,
    { receiptMatched: 0, progressVerified: 0 },
    '重放请求不得再计一次回执',
  );
});

// ---------------------------------------------------------------- 5. 耗尽文案四要素

const LEAK_ARG = 'ARG-SECRET-7f3a';
const LEAK_OUTPUT = 'OUTPUT-SECRET-91c2';

test('耗尽文案四要素齐全，且不含工具参数值或正文片段', () => {
  const ledger = createTurnLedger({});
  const controller = createTurnController({ ledger });
  const input = [user('先读样本 A，再读样本 B。')];

  let round = open(controller, input);
  round.observe({ content: declaration('读样本 A', '读样本 B') });

  // 第一步成功：这一步要在"已完成"里出现。
  round.noteDispatch([publish('call_1', 'A')]);
  input.push(callItem('call_1', { sample: 'A' }), outputItem('call_1', 'sample A'));
  round = open(controller, input);
  round.observe({ content: declaration('读样本 A', '读样本 B') });

  // 第二步连续失败两次：工具名与步骤标签要出现在"最后失败"里，参数值不许出现。
  for (const id of ['call_2', 'call_3']) {
    round.noteDispatch([publish(id, 'B')]);
    input.push(
      callItem(id, { sample: 'B', note: LEAK_ARG }),
      outputItem(id, { error: 'unavailable ' + LEAK_OUTPUT }, { is_error: true }),
    );
    round = open(controller, input);
    round.observe({ content: declaration('读样本 A', '读样本 B') });
  }

  const blocked = round.decide({
    content: '',
    calls: [request('B', 'read_sample', { note: LEAK_ARG })],
    toolsDeclared: true,
  });
  assert.equal(blocked.action, 'block');
  assert.equal(blocked.reason, 'step_rescue_exhausted');
  const text = blocked.blocking;

  // ① 已完成内容：已完成步骤的标签。
  assert.match(text, /已完成：/, '必须有"已完成"一段，实际：' + text);
  assert.match(text, /- 读样本 A/, '已完成步骤的标签必须出现，实际：' + text);
  // ② 最后失败：工具名 + 步骤标签。
  assert.match(text, /最后失败：.*read_sample/, '必须写出失败的工具名，实际：' + text);
  assert.match(text, /最后失败：.*读样本 B/, '必须写出失败的那一步，实际：' + text);
  // ③ 剩余步骤。
  assert.match(text, /尚未完成（剩余步骤）：.*\n- 读样本 B/, '必须列出剩余步骤，实际：' + text);
  // ④ 恢复方式。
  assert.match(text, /恢复方式：/, '必须写清怎么恢复，实际：' + text);

  // 泄露检查：工具参数值与工具输出正文都不许出现在这段用户可见文字里。
  assert.ok(!text.includes(LEAK_ARG), '耗尽说明不得带出工具参数值，实际：' + text);
  assert.ok(!text.includes(LEAK_OUTPUT), '耗尽说明不得带出工具输出正文，实际：' + text);
});

// ---------------------------------------------------------------- 6. 总轮数上限

test('自动推进轮数上限是实验值 8：第 9 次被拦、再请求仍阻塞、用户明确恢复才开新预算', () => {
  assert.equal(MAX_AUTO_ROUNDS, 8, '8 是实验值，不是校准结果');
  const ledger = createTurnLedger({});
  assert.equal(ledger.maxAutoRounds, MAX_AUTO_ROUNDS, '生产默认就是这一个上限，没有第二套取值');

  const controller = createTurnController({ ledger });
  const input = [user('读两份样本并比较。')];
  // 一次请求至多真的追加一次内部采样，所以这里也按请求推进：第 N 次请求的
  // continue 就是第 N 次桥接自动采样。
  const advanceOnce = () => {
    const round = open(controller, input);
    round.observe({ content: declaration('读样本 A', '读样本 B') });
    return round;
  };

  for (let index = 0; index < MAX_AUTO_ROUNDS; index += 1) {
    const round = advanceOnce();
    assert.equal(
      round.decide({ content: '', calls: [], toolsDeclared: true }).action,
      'continue',
      '第 ' + (index + 1) + ' 次自动推进仍然在预算内',
    );
    assert.equal(ledger.read(round.turn.key).autoRounds, index + 1, '自动推进轮数必须被记下来');
  }
  const round = advanceOnce();
  const capped = round.decide({ content: '', calls: [], toolsDeclared: true });
  assert.equal(capped.action, 'block', '第 9 次自动推进必须被拦');
  assert.equal(capped.reason, 'auto_rounds_exhausted');
  assert.match(capped.blocking, /已完成：/, '上限命中同样交付四要素文案');
  assert.match(capped.blocking, /恢复方式：/);

  // 客户端再次自动请求（同一份输入）：同一回合、同一个上限，仍保持阻塞。
  const again = advanceOnce();
  assert.equal(
    again.decide({ content: '', calls: [], toolsDeclared: true }).action,
    'block',
    '客户端再次自动请求时仍保持阻塞',
  );

  // 用户明确恢复（新的一句话 = 新回合键）：预算重新起算。
  const resumed = [...input, { role: 'user', content: '继续吧。' }];
  const resumedRound = open(controller, resumed);
  resumedRound.observe({ content: declaration('读样本 A', '读样本 B') });
  assert.equal(
    resumedRound.decide({ content: '', calls: [], toolsDeclared: true }).action,
    'continue',
    '用户明确恢复后重新开一份预算',
  );
  assert.equal(ledger.read(resumedRound.turn.key).autoRounds, 1, '新回合从 1 重新起算');
});

// ---------------------------------------------------------------- HTTP 路径
//
// 下面三个用例走真实的 /v1/responses：伪上游发帧、桥接判闸门、计数落进号池 series。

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
  createAccount('turn-budget');
  for (const name of Object.keys(pool.loadPool().accounts)) {
    pool.updateAccount(name, { enabled: name === 'turn-budget', maxConcurrency: 1 });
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

function outputText(response) {
  return (response?.output || [])
    .filter((item) => item?.type === 'message')
    .flatMap((item) => item.content || [])
    .map((part) => (typeof part === 'string' ? part : part?.text || ''))
    .join('');
}

function upstreamText(res, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(encodeSseEvent('message', { choices: [{ delta: { content: text } }] }));
  res.end(encodeSseEvent('message', {
    choices: [{ delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  }) + 'data: [DONE]\n\n');
}

function upstreamCalls(res, calls) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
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
  return (after[key] || 0) - (before[key] || 0);
}

const USER_LOOP = '读取两份样本并比较。';
const PROGRESS = '现在读取第二份样本。';

test('R1 形态自行收敛：同一签名换回执 ID，在夹具上限之前停止并交付耗尽说明', async (t) => {
  let rounds = 0;
  const { baseUrl } = await fixture(t, async (req, res) => {
    for await (const chunk of req) void chunk;
    rounds += 1;
    // 奇数轮：纯文本进度（零调用）。偶数轮：桥接续跑才给调用，且每次都是同一个动作。
    if (rounds % 2 === 1) {
      upstreamText(res, PROGRESS);
      return;
    }
    upstreamCalls(res, [{ id: 'call_' + rounds, name: 'read_sample', args: { sample: 'B' } }]);
  });

  const input = seedUser(USER_LOOP);
  let posts = 0;
  let published = 0;
  let last = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const { status, raw } = await postResponses(baseUrl, {
      model: MODEL, tools: TOOLS, stream: true, input: input.map((item) => ({ ...item })),
    }, { sessionId: 'sess-budget-loop' });
    assert.equal(status, 200);
    posts += 1;
    last = terminalOf(parseDataFrames(raw));
    const calls = outputCalls(last?.response);
    if (!calls.length) break;
    published += calls.length;
    for (const call of calls) {
      input.push({ type: 'function_call', call_id: call.call_id, name: call.name, arguments: call.arguments });
      input.push({ type: 'function_call_output', call_id: call.call_id, output: 'ERROR: sample B unavailable' });
    }
  }

  // 改动前（只有 MAX_NO_PROGRESS、没有 novel 判据）：6 次 POST 全部发布、共 12 次上游采样。
  assert.ok(published > 0, '至少发布过一次，否则这条用例测不到重复发布');
  assert.ok(posts < 6, '自动推进必须在夹具的 6 次 POST 上限之前停下，实际 ' + posts);
  assert.ok(rounds < 12, '上游采样次数必须严格小于改动前的 12，实际 ' + rounds);
  assert.equal(last?.response?.status, 'completed', '耗尽必须用正常 completed 交付');
  const text = outputText(last?.response);
  assert.match(text, /尚未完成/, '终态必须有耗尽说明，实际：' + text);
  assert.match(text, /恢复方式/, '终态必须写清怎么恢复，实际：' + text);
});

test('计数器：真实 HTTP 路径下 receiptMatched / progressVerified 各 +1，重放回执只 +1', async (t) => {
  let rounds = 0;
  const { baseUrl } = await fixture(t, async (req, res) => {
    for await (const chunk of req) void chunk;
    rounds += 1;
    if (rounds === 1) {
      upstreamText(res, '现在读取样本 A。');
      return;
    }
    if (rounds === 2) {
      upstreamCalls(res, [{ id: 'call_read_a', name: 'read_sample', args: { sample: 'A' } }]);
      return;
    }
    upstreamText(res, '样本 A 的帧分数是 12，读取完成。');
  });

  const seed = seedUser('读一份样本 A 看看帧分数。');
  const before = continuationNow();
  const first = await postResponses(baseUrl, {
    model: MODEL, tools: TOOLS, stream: true, input: seed,
  }, { sessionId: 'sess-budget-counters' });
  assert.equal(first.status, 200);
  assert.equal(outputCalls(terminalOf(parseDataFrames(first.raw))?.response).length, 1, '首次必须发布这个调用');
  const afterFirst = continuationNow();
  // 建立回合那一次观测里没有能归属的回执（分派记录还是空的），所以两个数都不涨。
  assert.equal(deltaCount(before, afterFirst, 'receiptMatched'), 0, '还没有可归属的回执');
  assert.equal(deltaCount(before, afterFirst, 'progressVerified'), 0, '还没有已验证进展');

  const published = outputCalls(terminalOf(parseDataFrames(first.raw))?.response)[0];
  const withReceipt = [
    ...seed,
    { type: 'function_call', call_id: published.call_id, name: published.name, arguments: published.arguments },
    { type: 'function_call_output', call_id: published.call_id, output: 'frame_score=12' },
  ];
  const body = { model: MODEL, tools: TOOLS, stream: true, input: withReceipt };
  const second = await postResponses(baseUrl, body, { sessionId: 'sess-budget-counters' });
  assert.equal(second.status, 200);
  const afterSecond = continuationNow();
  assert.equal(deltaCount(afterFirst, afterSecond, 'receiptMatched'), 1, '匹配上分派记录的回执数 +1');
  assert.equal(deltaCount(afterFirst, afterSecond, 'progressVerified'), 1, '真正产生已验证进展的数量 +1');

  // 同一份回执再投递一次（同一请求体重放）：观测键相同，两个计数都不许再涨。
  const replay = await postResponses(baseUrl, body, { sessionId: 'sess-budget-counters' });
  assert.equal(replay.status, 200);
  const afterReplay = continuationNow();
  assert.equal(deltaCount(afterSecond, afterReplay, 'receiptMatched'), 0, '重放回执不得再计一次');
  assert.equal(deltaCount(afterSecond, afterReplay, 'progressVerified'), 0, '重放回执不得再计一次');

  // buildStats 读得回来，且 JSON 往返之后不变（落盘重载口径）。
  const built = continuationNow();
  const reloaded = stats.normalizeSeries(JSON.parse(JSON.stringify(pool.loadPool().series))).continuation;
  assert.deepEqual(reloaded, built, 'JSON 往返后的计数必须与读回时一致');
  assert.ok(built.receiptMatched >= 1 && built.progressVerified >= 1, '两个键必须真的被写到');

  // 计数只装结构事实：不带 call_id、工具参数或正文。
  const serialized = JSON.stringify(built);
  assert.ok(!serialized.includes(published.call_id), '计数不得带出 call_id');
  assert.ok(!serialized.includes('frame_score'), '计数不得带出工具输出正文');
  assert.ok(!/read_sample/.test(serialized), '计数不得带出工具名以外的正文内容');
});

test('取消路径不计：receiptMatched / progressVerified 一个都不涨', async (t) => {
  let markStarted;
  const upstreamStarted = new Promise((resolve) => { markStarted = resolve; });
  const { baseUrl } = await fixture(t, async (req, res) => {
    for await (const chunk of req) void chunk;
    markStarted();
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
      headers: { 'content-type': 'application/json', session_id: 'sess-budget-cancel' },
      body: JSON.stringify({
        model: MODEL, tools: TOOLS, stream: true, input: seedUser('读一份样本 A 看看帧分数。'),
      }),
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
  // 给桥接时间把取消落定：收尾路径不得把回执观测量记进统计。
  await new Promise((resolve) => setTimeout(resolve, 600));

  const after = continuationNow();
  assert.equal(deltaCount(before, after, 'receiptMatched'), 0, '取消路径不得计入 receiptMatched');
  assert.equal(deltaCount(before, after, 'progressVerified'), 0, '取消路径不得计入 progressVerified');
});
