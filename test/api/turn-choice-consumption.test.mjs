import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

/**
 * 选择点的**消费记录**验收：一次确认只发布一次，且"一次"是按身份算的。
 *
 * 这里钉的是 S1b-2 换掉 `dispatchedSigs: Set<string>` 之后必须成立的四条语义：
 *   1. 消费键 = 会话范围 + 会话 + 选择点版本 + 授权槽，记录里四个成分都读得出来；
 *   2. 同一授权（换 call_id、换键序、重放同一请求体）只发布一次；
 *   3. 已消费的选择点可以被**新授权**替换（未消费的仍然不许覆盖）；
 *   4. 同一 conversationKey 的两条 response 共用一份消费记录，第二条零发布。
 *
 * 单测走台账 + 纯判定（版本、键、槽、记录都是台账事实）；e2e 走真实
 * POST /v1/responses，用终态 output 里的 function_call 数说话——"零发布"必须
 * 能从外部看见，而不是只看内部标志位。
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-turn-consumption-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');
delete process.env.WB_CONTINUATION_RETRY;
delete process.env.WB_CONTINUATION_NUDGE;

const accounts = await import('../../src/accounts.js');
const pool = await import('../../src/pool.js');
const settings = await import('../../src/api-settings.js');
const { startHttpServer } = await import('../../src/http.js');
const { encodeSseEvent } = await import('../../src/sse.js');
const { createUpstreamClient } = await import('../../src/upstream-client.js');
const { createResponsesStore } = await import('../../src/responses-store.js');
const { createResponsesRuntime } = await import('../../src/api-responses.js');
const { actionSignature, createTurnLedger, decideTurn } = await import('../../src/turn/index.ts');

const MODEL = 'deepseek-v4.1-flash';

const ACTIONS_AB = {
  A: { tool: 'read_sample', args: { sample: 'A' } },
  B: { tool: 'read_sample', args: { sample: 'B' } },
};

/** 可控时钟：记录的 at 要精确到"写消费记录那一刻"。 */
function makeLedger({ ttlMs = 60_000 } = {}) {
  const clock = { at: 1_700_000_000_000 };
  const ledger = createTurnLedger({ now: () => clock.at, ttlMs, maxNoProgress: 1 });
  return { clock, ledger };
}

const SIG_B = actionSignature({ name: 'read_sample', input: { sample: 'B' } });

/** 判定一次上游调用。state 传 null：本文件只测选择点分支本身。 */
function decideOne(ledger, conv, { input = { sample: 'B' }, requestKey = '1:4:0' } = {}) {
  return decideTurn({
    state: null,
    callCount: 1,
    callNames: ['read_sample'],
    callSignatures: [actionSignature({ name: 'read_sample', input })],
    callInputs: [{ name: 'read_sample', input }],
    pendingChoice: ledger.readChoice(conv),
    requestKey,
    toolsDeclared: true,
  });
}

/** 真正会被发布的东西：只有 dispatch 才给允许发布的签名，其余一律零发布。 */
function publishedOf(decision) {
  return decision.action === 'dispatch' ? (decision.keepSignatures || []).slice() : [];
}

test('消费记录带四个身份成分；消费键 = 会话范围+会话 | 版本 | 授权槽', () => {
  const { clock, ledger } = makeLedger();
  const conv = 'conv_consumption_record';

  ledger.registerChoice(conv, { choiceId: 'ab', options: ['A', 'B'], actions: ACTIONS_AB });
  const opened = ledger.readChoice(conv);
  assert.equal(opened.conversationKey, conv, '选择点自带会话键（会话范围已经在会话键里）');
  assert.equal(opened.version, 0, '登记时版本必须是 0');
  assert.equal(opened.consumed.size, 0, '还没发布过，消费记录必须为空');

  ledger.observeConversation(conv, { userText: '我选 B。', userIndex: 1 });
  const chosen = ledger.readChoice(conv);
  assert.equal(chosen.selected, 'B');
  assert.equal(chosen.version, 1, '选中是一次状态迁移：版本 +1');
  assert.equal(chosen.consumed.size, 0, '选中还没发布，因此还没有消费记录');

  const decision = decideOne(ledger, conv);
  assert.equal(decision.action, 'dispatch', '前提取不到 dispatch 时后面的断言没有区分力');
  clock.at += 5_000;
  ledger.noteChoiceDispatch(conv, publishedOf(decision));

  const consumed = ledger.readChoice(conv);
  assert.equal(consumed.version, 2, '消费也是一次状态迁移：版本再 +1');
  assert.equal(consumed.consumed.size, 1, '一次确认只留一条消费记录');
  const keys = [...consumed.consumed.keys()];
  const records = [...consumed.consumed.values()];
  assert.equal(keys[0], conv + '|v2|B', '消费键必须是 会话键|v版本|授权槽，实际：' + keys[0]);
  assert.deepEqual({
    conversationKey: records[0].conversationKey,
    choiceId: records[0].choiceId,
    version: records[0].version,
    slot: records[0].slot,
  }, {
    conversationKey: conv,
    choiceId: 'ab',
    version: 2,
    slot: 'B',
  }, '四个身份成分必须与本轮事实一致');
  assert.equal(records[0].at, clock.at, 'at 取台账时钟那一刻');
});

test('换键序与重放同一请求体：同一授权只发布一次，第二次报 duplicate_choice_action 且零发布', () => {
  const { ledger } = makeLedger();
  const conv = 'conv_consumption_replay';
  // 两个键的动作：键序可以被打乱，但动作身份只认 canonical（按键排序）。
  const bound = { tool: 'read_sample', args: { limit: 2, sample: 'B' } };
  ledger.registerChoice(conv, { choiceId: 'ab', options: ['A', 'B'], actions: { A: ACTIONS_AB.A, B: bound } });
  ledger.observeConversation(conv, { userText: '我选 B。', userIndex: 1 });

  const first = decideOne(ledger, conv, { input: { sample: 'B', limit: 2 } });
  assert.equal(first.action, 'dispatch');
  assert.deepEqual(publishedOf(first), [actionSignature({ name: 'read_sample', input: { sample: 'B', limit: 2 } })]);
  ledger.noteChoiceDispatch(conv, publishedOf(first));

  // 重放：同一句用户文本会再走一次 observeConversation，但状态没变 → 版本不涨。
  ledger.observeConversation(conv, { userText: '我选 B。', userIndex: 1 });
  assert.equal(ledger.readChoice(conv).version, 2, '同一句话重放不是状态迁移，版本不得上涨');

  // 第二次：参数键序反过来了（{limit,sample} vs {sample,limit}），仍是同一个动作。
  const replay = decideOne(ledger, conv, { input: { limit: 2, sample: 'B' } });
  assert.equal(replay.action, 'finish', '重放不得再发布');
  assert.equal(replay.reason, 'duplicate_choice_action', '重放必须命中消费记录，实际：' + replay.reason);
  assert.equal(replay.withhold, true);
  assert.deepEqual(publishedOf(replay), [], '零发布：不得给出任何允许发布的签名');
  assert.equal(ledger.readChoice(conv).consumed.size, 1, '重放不得再写一条消费记录');
});

test('新授权可再开：未消费不许覆盖，已消费可替换，同槽新版本不被旧记录拦住', () => {
  // 1) 未消费：模型无权撤掉一个还等着用户回答的等待点。
  {
    const { ledger } = makeLedger();
    const conv = 'conv_consumption_open';
    ledger.registerChoice(conv, { choiceId: 'ab', options: ['A', 'B'], actions: ACTIONS_AB });
    ledger.registerChoice(conv, { choiceId: 'cd', options: ['C', 'D'], actions: { C: ACTIONS_AB.A } });
    const kept = ledger.readChoice(conv);
    assert.equal(kept.choiceId, 'ab', '未消费的等待点不许被覆盖，实际：' + kept.choiceId);
    assert.deepEqual(kept.options, ['A', 'B']);
    assert.equal(kept.selected, null, '更不许借替换之名替用户选中');
  }

  // 2) 已消费：允许登记新授权，新选择点从 0 起算、旧记录不搬过来。
  {
    const { ledger } = makeLedger();
    const conv = 'conv_consumption_replace';
    ledger.registerChoice(conv, { choiceId: 'ab', options: ['A', 'B'], actions: ACTIONS_AB });
    ledger.observeConversation(conv, { userText: '我选 B。', userIndex: 1 });
    ledger.noteChoiceDispatch(conv, publishedOf(decideOne(ledger, conv)));
    assert.equal(ledger.readChoice(conv).consumed.size, 1, '前提：这条选择点已经消费过');

    ledger.registerChoice(conv, { choiceId: 'cd', options: ['C', 'D'], actions: { C: ACTIONS_AB.A } });
    const fresh = ledger.readChoice(conv);
    assert.equal(fresh.choiceId, 'cd', '已消费的选择点必须可以被新授权替换');
    assert.deepEqual(fresh.options, ['C', 'D']);
    assert.equal(fresh.version, 0, '新授权从 0 起算');
    assert.equal(fresh.consumed.size, 0, '旧消费记录不得搬进新授权');
    assert.equal(fresh.selected, null, '新授权必须重新等用户回答');

    // 新授权下**同一个动作**（read_sample A，上一轮已经发布过一次）必须能再发布一次：
    // 拦住它的是"旧版本已发布"，而旧版本不是这一条授权。
    ledger.observeConversation(conv, { userText: '我选 C。', userIndex: 2 });
    const again = decideOne(ledger, conv, { input: { sample: 'A' }, requestKey: '2:5:0' });
    assert.equal(again.action, 'dispatch', '新授权下的同一个动作必须能再发布');
    assert.deepEqual(publishedOf(again), [actionSignature({ name: 'read_sample', input: { sample: 'A' } })]);
  }

  // 3) 同一条选择点内换一条新授权（版本推进）：同一个槽位也必须能再发布一次。
  //    这是 version 参与消费键的区分力所在：去掉版本，旧记录会把这条新授权拦住。
  {
    const { ledger } = makeLedger();
    const conv = 'conv_consumption_version';
    ledger.registerChoice(conv, { choiceId: 'ab', options: ['A', 'B'], actions: ACTIONS_AB });
    ledger.observeConversation(conv, { userText: '我选 B。', userIndex: 1 });
    ledger.noteChoiceDispatch(conv, publishedOf(decideOne(ledger, conv)));
    const consumedVersion = ledger.readChoice(conv).version;

    // 用户改主意：A → 再改回 B。每次真实选择都是一次迁移。
    ledger.observeConversation(conv, { userText: '我选 A。', userIndex: 2 });
    ledger.observeConversation(conv, { userText: '我选 B。', userIndex: 3 });
    const reopened = ledger.readChoice(conv);
    assert.ok(reopened.version > consumedVersion, '两次真实选择必须各推进一次版本');

    const again = decideOne(ledger, conv, { requestKey: '3:6:0' });
    assert.equal(again.action, 'dispatch', '同槽的新授权必须能再次发布（旧版本记录不得拦住它）');
    assert.deepEqual(publishedOf(again), [SIG_B]);
  }
});

test('同一授权的另一种说法不算新授权：选中选项后再"就执行这个动作"不得再发布', () => {
  const { ledger } = makeLedger();
  const conv = 'conv_consumption_restated';
  // 只绑定一个动作：选项 A → X。"就执行这个动作"因此**没有歧义**（unique 恰好 1 个），
  // 它指的正是刚刚被选中并发布过的 X —— 用户没有给出新的授权。
  const X = { tool: 'read_sample', args: { sample: 'A' } };
  ledger.registerChoice(conv, { choiceId: 'ab', options: ['A', 'B'], actions: { A: X } });
  ledger.observeConversation(conv, { userText: '我选 A。', userIndex: 1 });
  const first = decideOne(ledger, conv, { input: { sample: 'A' }, requestKey: '1:4:0' });
  assert.equal(first.action, 'dispatch', '前提：第一次必须真的发布过');
  ledger.noteChoiceDispatch(conv, publishedOf(first));
  assert.equal(ledger.readChoice(conv).version, 2);
  assert.equal(ledger.readChoice(conv).consumed.size, 1);

  // 请求 2（同一会话的后续请求 / 另一条子分支）：用户换个说法确认同一个动作。
  ledger.observeConversation(conv, { userText: '就执行这个动作。', userIndex: 2 });
  const restated = ledger.readChoice(conv);
  assert.equal(restated.selected, 'A',
    '被授权的动作没变，槽口径不得从选项字母换成动作签名（换了记录当场失配）');
  assert.equal(restated.version, 2, '被授权的动作没变就不算新授权：版本不得涨到 3');
  assert.equal(restated.consumed.size, 1, '这也不是一次新的消费');

  const second = decideOne(ledger, conv, { input: { sample: 'A' }, requestKey: '2:5:0' });
  assert.equal(second.action, 'finish', '同一个授权换个说法不得再发布一次');
  assert.equal(second.reason, 'duplicate_choice_action', '实际：' + second.reason);
  assert.deepEqual(publishedOf(second), [], '零发布');
});

// ---------------------------------------------------------------- e2e
//
// 外部观察口径：终态 response.output 里的 function_call 数。桥接不下发的调用
// 既不出现在 response.output_item.done，也不出现在终态 output。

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

function makeRecorder() {
  const seen = [];
  return {
    seen,
    handler(buildFrames) {
      return async (req, res) => {
        for await (const chunk of req) void chunk;
        seen.push(true);
        buildFrames({ res, round: seen.length });
      };
    },
  };
}

async function fixture(t, upstreamHandler) {
  createAccount('turn-consumption');
  for (const name of Object.keys(pool.loadPool().accounts)) {
    pool.updateAccount(name, { enabled: name === 'turn-consumption', maxConcurrency: 1 });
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
    if (TERMINAL_EVENTS.has(frames[index]?.type)) return frames[index].response || null;
  }
  return null;
}

function outputCalls(response) {
  return (response?.output || []).filter((item) => item?.type === 'function_call');
}

function doneCalls(frames) {
  return frames.filter((frame) => frame?.type === 'response.output_item.done'
    && frame?.item?.type === 'function_call');
}

function upstreamText(res, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(encodeSseEvent('message', { choices: [{ delta: { content: text } }] }));
  res.end(encodeSseEvent('message', {
    choices: [{ delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  }) + 'data: [DONE]\n\n');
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

function seedUser(text, { callId = 'call_seed' } = {}) {
  return [
    { role: 'user', content: text },
    { type: 'function_call', call_id: callId, name: 'read_sample', arguments: '{"sample":"A"}' },
    { type: 'function_call_output', call_id: callId, output: 'frame_score=12' },
  ];
}

async function postResponses(baseUrl, input, sessionId) {
  const response = await fetch(baseUrl + '/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json', session_id: sessionId },
    body: JSON.stringify({ model: MODEL, tools: TOOLS, stream: true, input }),
  });
  return { status: response.status, raw: await response.text() };
}

const USER = '先读 sample A，然后把 A/B 两种方案列出来，等我选。';
const REPORT = '方案 A：补进 Python 端口。方案 B：留在 JS 端口并加一层适配层。';
const WAIT_DECL = '<!--wb-turn ' + JSON.stringify({
  state: 'wait',
  choice: 'ab',
  options: ['A', 'B'],
  actions: {
    A: { tool: 'read_sample', args: { sample: 'A' } },
    B: { tool: 'read_sample', args: { sample: 'B' } },
  },
}) + '-->';

test('E2E 子分支共享一份消费记录：同 conversationKey 的两条 response 合计只发布 1 个调用', async (t) => {
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res, round }) => {
    if (round === 1) {
      // 建立等待点：报告与一个必须被扣住的调用同批返回。
      upstreamCalls(res, [{ id: 'call_must_not_run', name: 'bash', args: { command: 'rm -rf x' } }], {
        text: REPORT + WAIT_DECL,
      });
      return;
    }
    // 之后每一轮上游都给同一个动作，但**每次都换 call_id**：动作身份与调用 ID 不是一回事。
    upstreamCalls(res, [{ id: 'call_b_' + round, name: 'read_sample', args: { sample: 'B' } }]);
  }));

  const sessionId = 'sess-turn-consumption';
  const post = (input) => postResponses(baseUrl, input, sessionId);
  const seed = seedUser(USER);
  const assistant = { role: 'assistant', content: REPORT };
  // 两条 response 共享 conversationKey（同会话范围 + 同一句首条用户文本），
  // 但最后一条用户文本不同 → 不同的回合、不同的 requestKey，是真正的两条子分支。
  const branchOne = [...seed, assistant, { role: 'user', content: '我选 B。' }];
  const branchTwo = [...seed, assistant, { role: 'user', content: '就选 B 吧。' }];

  const established = await post(seed);
  assert.equal(established.status, 200);
  assert.deepEqual(outputCalls(terminalOf(parseDataFrames(established.raw))), [],
    '建立等待点这一轮不得下发任何调用');
  assert.equal(rec.seen.length, 1);

  // --- 第一条子分支：用户选中 B → 恰好发布 1 个调用（call_b_2） ------------
  const first = await post(branchOne);
  const firstFrames = parseDataFrames(first.raw);
  const firstCalls = outputCalls(terminalOf(firstFrames));
  assert.equal(firstCalls.length, 1, '第一条子分支应恰好发布 1 个调用');
  assert.equal(firstCalls[0].call_id, 'call_b_2', '上游这一轮给的 call_id 是 call_b_2');

  // --- 第二条子分支：另一条 response、同一个 conversationKey、同一个确认 ----
  const second = await post(branchTwo);
  const secondFrames = parseDataFrames(second.raw);
  assert.equal(second.status, 200);
  assert.deepEqual(outputCalls(terminalOf(secondFrames)), [],
    '第二条子分支必须看到第一条的消费，零发布');
  assert.deepEqual(doneCalls(secondFrames), [],
    '零发布还必须体现在 output_item.done 上（不能先发后删）');

  // --- 重放第一条子分支的请求体（上游换 call_id）--------------------------
  const replay = await post(branchOne);
  const replayFrames = parseDataFrames(replay.raw);
  assert.deepEqual(outputCalls(terminalOf(replayFrames)), [], '重放同一确认必须零发布');
  assert.deepEqual(doneCalls(replayFrames), [], '重放不得宣告任何可执行事件');

  // 合计：三条 response 只有第一个发布了调用，上游确实被请求了 4 轮。
  assert.equal(rec.seen.length, 4, '上游应被请求 4 轮，实际 ' + rec.seen.length);
});

const WAIT_DECL_ONE = '<!--wb-turn ' + JSON.stringify({
  state: 'wait',
  choice: 'ab',
  options: ['A', 'B'],
  // 只绑定一个动作：用户说"就执行这个动作"因此没有歧义，它指的就是 X。
  actions: { A: { tool: 'read_sample', args: { sample: 'A' } } },
}) + '-->';

test('E2E 同一授权换说法：选中 A 之后再说"就执行这个动作"，第二条请求终态零调用', async (t) => {
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res, round }) => {
    if (round === 1) {
      upstreamCalls(res, [{ id: 'call_must_not_run', name: 'bash', args: { command: 'rm -rf x' } }], {
        text: REPORT + WAIT_DECL_ONE,
      });
      return;
    }
    // 之后每一轮上游都给同一个动作 X（只换 call_id）：它已经在第一条请求里发布过。
    upstreamCalls(res, [{ id: 'call_x_' + round, name: 'read_sample', args: { sample: 'A' } }]);
  }));

  const sessionId = 'sess-turn-consumption-restated';
  const post = (input) => postResponses(baseUrl, input, sessionId);
  const seed = seedUser(USER);
  const assistant = { role: 'assistant', content: REPORT };
  const selected = [...seed, assistant, { role: 'user', content: '我选 A。' }];
  const restated = [...seed, assistant, { role: 'user', content: '就执行这个动作。' }];

  const established = await post(seed);
  assert.deepEqual(outputCalls(terminalOf(parseDataFrames(established.raw))), [],
    '建立等待点这一轮不得下发任何调用');

  const first = await post(selected);
  const firstCalls = outputCalls(terminalOf(parseDataFrames(first.raw)));
  assert.equal(firstCalls.length, 1, '选中 A 之后必须恰好发布 1 个调用');
  assert.equal(firstCalls[0].call_id, 'call_x_2');

  // 同一个授权的另一种说法：不是新授权，终态必须零调用。
  const second = await post(restated);
  const secondFrames = parseDataFrames(second.raw);
  assert.equal(second.status, 200);
  assert.deepEqual(outputCalls(terminalOf(secondFrames)), [],
    '"就执行这个动作"确认的是同一个授权：第二条请求终态零调用');
  assert.deepEqual(doneCalls(secondFrames), [],
    '零发布还必须体现在 output_item.done 上（不能先发后删）');
  assert.equal(rec.seen.length, 3, '上游应被请求 3 轮，实际 ' + rec.seen.length);
});

