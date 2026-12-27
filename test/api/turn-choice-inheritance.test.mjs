import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

/**
 * 未决选择点的**可见范围**（REPAIR-PLAN R4）。
 *
 * 客户端有两种传输同一件事的方式：完整历史，或者 previous_response_id + 只带新一句
 * 话的增量 input。后者的输入首句就是那句追问，会话键（identity.ts）因此与首轮不同
 * ——只按本次会话键找选择点，首轮登记的等待点当场丢失，于是同一句追问在两种传输下
 * 得到两种行为：完整历史零发布，增量把模型提出的调用真的发出去。
 *
 * 这里钉住修好之后必须成立的四条不变量：
 *   1. 增量请求看得见父绑定所属会话上的未决选择点（零发布）；
 *   2. 新用户消息**仍然**开新回合、新的授予范围——补的只是选择点的可见范围；
 *   3. 父绑定只读，本次 response 仍绑到本次回合，会话键继承受同一处严格 scope 约束；
 *   4. 无父绑定、父已过期、父 scope 不匹配：一律不继承，也不抛错。
 *
 * 单测走台账 + 控制器（身份、绑定、选择点都是台账事实）；e2e 走真实 POST /v1/responses，
 * 用终态 output 里的 function_call 数说话——"零发布"必须能从外部看见。
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-turn-inheritance-'));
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
const { actionSignature, createTurnController, createTurnLedger, userTurnOf } = await import('../../src/turn/index.ts');

const MODEL = 'deepseek-v4.1-flash';

const USER = '先读 sample A，然后把 A/B 两种方案列出来，等我选。';
const QUESTION = '两个选项有什么差别？';
const REPORT = '方案 A：补进 Python 端口。方案 B：留在 JS 端口并加一层适配层。';
const ACTIONS_AB = {
  A: { tool: 'read_sample', args: { sample: 'A' } },
  B: { tool: 'read_sample', args: { sample: 'B' } },
};
const WAIT = { choiceId: 'ab', options: ['A', 'B'], actions: ACTIONS_AB };
const B_CALL = { name: 'read_sample', input: { sample: 'B' } };
const WORKING_DECL = '<!--wb-turn ' + JSON.stringify({
  state: 'working',
  steps: [{ id: 'B', label: '读样本 B' }],
}) + '-->';

function makeLedger({ ttlMs = 60_000 } = {}) {
  const clock = { at: 1_700_000_000_000 };
  const ledger = createTurnLedger({ now: () => clock.at, ttlMs, maxNoProgress: 1 });
  return { clock, ledger, controller: createTurnController({ ledger }) };
}

/** 真正会被发布的东西：只有 dispatch 才给允许发布的签名，其余一律零发布。 */
function publishedOf(decision) {
  return decision.action === 'dispatch' ? (decision.keepSignatures || []).slice() : [];
}

const textInput = (text) => ({ input: [{ role: 'user', content: text }] });

test('增量追问看得见首轮登记的选择点（零发布），且新用户消息仍是新回合', () => {
  const { ledger, controller } = makeLedger();
  const scope = 'sess-inherit-core';

  const first = controller.begin({ body: textInput(USER), scope, responseId: 'resp_core_1' });
  ledger.registerChoice(first.turn.conversationKey, WAIT);
  assert.equal(ledger.readChoice(first.turn.conversationKey)?.choiceId, 'ab', '前提：首轮登记了等待点');

  // 增量 input 只带那句追问：它算出来的会话键与首轮不同——这正是 R4 的成因。
  const next = controller.begin({
    body: textInput(QUESTION),
    scope,
    responseId: 'resp_core_2',
    previousResponseId: 'resp_core_1',
  });
  assert.notEqual(next.turn.key, first.turn.key, '用户真的又说了一句：仍然是新回合、新的授予范围');
  assert.equal(next.turn.userText, QUESTION);
  assert.notEqual(next.turn.conversationKey, first.turn.conversationKey,
    '本次会话键本来就与父会话不同（否则这条用例测不到继承）');
  assert.equal(ledger.readChoice([next.turn.conversationKey]), null,
    '只看本次会话键时找不到等待点——继承是这条用例唯一的作用点');

  const decision = next.decide({ calls: [B_CALL], toolsDeclared: true });
  assert.equal(decision.action, 'wait', '未决选择点是这一回合的授权边界，实际：' + decision.action);
  assert.equal(decision.reason, 'pending_choice_unanswered', '实际：' + decision.reason);
  assert.deepEqual(publishedOf(decision), [], '增量追问必须零发布');
  assert.equal(decision.withhold, true, '零发布还要体现在 withhold 上');
});

test('绑定记的是父会话、仍属于本次回合；父绑定逐字段只读；链路第三条仍看得见', () => {
  const { ledger, controller } = makeLedger();
  const scope = 'sess-inherit-chain';

  const first = controller.begin({ body: textInput(USER), scope, responseId: 'resp_chain_1' });
  ledger.registerChoice(first.turn.conversationKey, WAIT);
  const parentBefore = ledger.readResponse('resp_chain_1');

  const second = controller.begin({
    body: textInput(QUESTION),
    scope,
    responseId: 'resp_chain_2',
    previousResponseId: 'resp_chain_1',
  });

  // 不变量 1：父绑定一个字都没被改写（逐字段相等）。
  assert.deepEqual(ledger.readResponse('resp_chain_1'), parentBefore, '父绑定必须只读');
  // 不变量 2：本次 response 绑到本次回合，不是父回合。
  const secondBinding = ledger.readResponse('resp_chain_2');
  assert.equal(secondBinding.turnKey, second.turn.key, '本次 response 属于本次回合');
  assert.notEqual(secondBinding.turnKey, first.turn.key, '绑定不得落在父回合上');
  assert.notEqual(secondBinding.turnKey, parentBefore.turnKey);
  // 不变量 3：绑定记住的是父会话，于是下一次增量请求还能找回来。
  assert.equal(ledger.conversationOfResponse('resp_chain_2', { scope }), first.turn.conversationKey,
    '绑定记录的是父会话（同一个会话），不是那句追问自己的哈希键');
  assert.equal(secondBinding.parentId, 'resp_chain_1');

  // 链路：第三条增量请求（对着第二条 response）仍然看得见同一个等待点，并接受选中。
  const third = controller.begin({
    body: textInput('我选 B。'),
    scope,
    responseId: 'resp_chain_3',
    previousResponseId: 'resp_chain_2',
  });
  assert.notEqual(third.turn.key, second.turn.key, '选中也是新用户消息：仍然开新回合');
  // 控制器内部的查找范围就是这两个键：本次会话 + 继承来的父会话（顺序即优先级）。
  const inherited = ledger.conversationOfResponse('resp_chain_2', { scope });
  const chosen = ledger.readChoice([third.turn.conversationKey, inherited]);
  assert.ok(chosen, '第三条增量请求必须仍看得见等待点');
  assert.equal(chosen.selected, 'B', '选中写进等待点真正所在的那个会话');
  assert.equal(chosen.version, 1, '选中是一次状态迁移：版本 +1（同一句话不重复涨）');

  // 选中之后判定才允许发布——继承的是等待点，不是授权本身。
  const decision = third.decide({ calls: [B_CALL], toolsDeclared: true });
  assert.equal(decision.action, 'dispatch', '用户选中 B 之后才允许发布，实际：' + decision.action);
  assert.deepEqual(publishedOf(decision), [actionSignature({ name: 'read_sample', input: { sample: 'B' } })],
    '发布的正是用户选中的那一个动作');
});

test('不同 scope 的父绑定不提供会话键：继承同样受严格 scope 约束', () => {
  const { ledger, controller } = makeLedger();
  const first = controller.begin({ body: textInput(USER), scope: 'sess-scope-a', responseId: 'resp_scope_1' });
  ledger.registerChoice(first.turn.conversationKey, WAIT);

  // 台账口径：抄到 response id 但换了会话身份，一个会话键都拿不到。
  assert.equal(ledger.conversationOfResponse('resp_scope_1', { scope: 'sess-scope-b' }), null);
  assert.equal(ledger.conversationOfResponse('resp_scope_1', { scope: '' }), null,
    '带范围的绑定不接受空范围请求（严格对称）');
  assert.equal(ledger.conversationOfResponse('resp_scope_1', { scope: 'sess-scope-a' }),
    first.turn.conversationKey, '同 scope 才给会话键');

  // 控制器口径：不同 scope 的请求继承不到，选择点看不见，本次绑定记自己的会话键。
  const other = controller.begin({
    body: textInput(QUESTION),
    scope: 'sess-scope-b',
    responseId: 'resp_scope_2',
    previousResponseId: 'resp_scope_1',
  });
  assert.equal(ledger.readChoice([other.turn.conversationKey]), null, '不同 scope 的父绑定不得提供会话键');
  assert.equal(ledger.conversationOfResponse('resp_scope_2', { scope: 'sess-scope-b' }),
    other.turn.conversationKey, '继承不到就记自己的会话键（方向更严）');
  assert.notEqual(ledger.conversationOfResponse('resp_scope_2', { scope: 'sess-scope-b' }),
    first.turn.conversationKey);
  assert.notEqual(other.decide({ calls: [B_CALL], toolsDeclared: true }).reason,
    'pending_choice_unanswered', '另一个会话的等待点不得挡（也不得放行）本会话');
});

test('无父绑定 / 父已过期 / 未给 previous_response_id：都不继承，也不抛错', () => {
  // 1) 指不到任何绑定的 previous_response_id。
  {
    const { ledger, controller } = makeLedger();
    let round;
    assert.doesNotThrow(() => {
      round = controller.begin({
        body: textInput(QUESTION),
        scope: 'sess-missing',
        responseId: 'resp_missing_2',
        previousResponseId: 'resp_not_there',
      });
    }, '父绑定不存在时不得抛错');
    assert.equal(ledger.conversationOfResponse('resp_missing_2', { scope: 'sess-missing' }),
      round.turn.conversationKey, '没有父快照就记自己的会话键');
    assert.equal(ledger.readChoice([round.turn.conversationKey]), null);
  }

  // 2) 父绑定过期（随台账 ttl 一起消失）：过期之后不再提供会话键。
  {
    const { clock, ledger, controller } = makeLedger({ ttlMs: 1_000 });
    const first = controller.begin({ body: textInput(USER), scope: 'sess-ttl', responseId: 'resp_ttl_1' });
    ledger.registerChoice(first.turn.conversationKey, WAIT);
    clock.at += 5_000;
    assert.equal(ledger.conversationOfResponse('resp_ttl_1', { scope: 'sess-ttl' }), null,
      '过期绑定不得再提供会话键');
    let next;
    assert.doesNotThrow(() => {
      next = controller.begin({
        body: textInput(QUESTION),
        scope: 'sess-ttl',
        responseId: 'resp_ttl_2',
        previousResponseId: 'resp_ttl_1',
      });
    }, '父绑定过期时不得抛错');
    assert.equal(ledger.readChoice([next.turn.conversationKey]), null, '过期即解除等待');
    assert.notEqual(ledger.conversationOfResponse('resp_ttl_2', { scope: 'sess-ttl' }),
      first.turn.conversationKey);
  }

  // 3) 根本没给 previous_response_id：只用本次会话键，行为与改动前一致。
  {
    const { ledger, controller } = makeLedger();
    const first = controller.begin({ body: textInput(USER), scope: 'sess-plain', responseId: 'resp_plain_1' });
    ledger.registerChoice(first.turn.conversationKey, WAIT);
    const second = controller.begin({
      body: textInput(QUESTION),
      scope: 'sess-plain',
      responseId: 'resp_plain_2',
    });
    assert.equal(ledger.conversationOfResponse('resp_plain_2', { scope: 'sess-plain' }),
      second.turn.conversationKey);
    assert.equal(ledger.readChoice([second.turn.conversationKey]), null, '没有父就没有继承');
  }
});

test('被继承的只有未决选择点：步骤、预算与父回合状态都不搬过来', () => {
  const { ledger, controller } = makeLedger();
  const scope = 'sess-inherit-only-choice';

  const first = controller.begin({ body: textInput(USER), scope, responseId: 'resp_only_1' });
  first.observe({ content: '现在读取第二份样本。' + WORKING_DECL });
  ledger.registerChoice(first.turn.conversationKey, WAIT);
  // 先让父回合把两类额度都用掉：宽限一次（它同时把无进展额度推到上限之外）。
  ledger.noteGrace(first.turn.key);
  const parentBefore = ledger.read(first.turn.key);
  assert.equal(parentBefore.steps.length, 1, '前提：父回合有一条待办');
  assert.equal(parentBefore.graceUsed, true, '前提：父回合已经用掉宽限');

  const next = controller.begin({
    body: textInput(QUESTION),
    scope,
    responseId: 'resp_only_2',
    previousResponseId: 'resp_only_1',
  });
  assert.notEqual(next.turn.key, first.turn.key, '新用户消息开新回合');
  assert.equal(next.state.key, next.turn.key, '本次观测写的是本次回合');
  assert.deepEqual(next.state.steps, [], '步骤不跨回合继承');
  assert.equal(next.state.status, 'working', '新回合从 working 起算');
  assert.equal(next.state.autoRounds, 0, '自动推进轮数不继承');
  assert.equal(next.state.graceUsed, false, '宽限不跨回合继承');
  assert.ok(next.state.noProgress < parentBefore.noProgress,
    '无进展预算不继承：本次只有自己的那一次观测（' + next.state.noProgress + ' vs ' + parentBefore.noProgress + '）');

  const parentAfter = ledger.read(first.turn.key);
  assert.equal(parentAfter.version, parentBefore.version, '父回合一个字都没被改写');
  assert.equal(parentAfter.steps.length, 1);
  assert.equal(ledger.readChoice([ledger.conversationOfResponse('resp_only_2', { scope })])?.choiceId, 'ab',
    '被继承的只有那个未决选择点');
});

test('两种传输的回合身份口径各自成立：同一句话两个 scope 是两条回合', () => {
  const a = userTurnOf(textInput(USER), { scope: 'sess-one' });
  const b = userTurnOf(textInput(USER), { scope: 'sess-two' });
  assert.notEqual(a.key, b.key, '同一句话在不同会话里必须是不同回合');
  assert.notEqual(a.conversationKey, b.conversationKey);
  const other = userTurnOf(textInput(QUESTION), { scope: 'sess-one' });
  assert.notEqual(a.key, other.key, '两句不同的话是两个不同回合');
  assert.notEqual(a.conversationKey, other.conversationKey, '这也是增量请求换掉会话键的原因');
});

// ---------------------------------------------------------------- e2e
//
// 外部观察口径：终态 response.output 里的 function_call 数。桥接不下发的调用既不会
// 出现在 response.output_item.done，也不会出现在终态 output。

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

const WAIT_DECL = '<!--wb-turn ' + JSON.stringify({
  state: 'wait',
  choice: 'ab',
  options: ['A', 'B'],
  actions: ACTIONS_AB,
}) + '-->';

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
  createAccount('turn-inheritance');
  for (const name of Object.keys(pool.loadPool().accounts)) {
    pool.updateAccount(name, { enabled: name === 'turn-inheritance', maxConcurrency: 1 });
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
    // 增量传输要能回查父 response：这正是 R4 的第二种传输方式。
    responsesPersistence: true,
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

async function postResponses(baseUrl, input, sessionId, options = {}) {
  const response = await fetch(baseUrl + '/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json', session_id: sessionId },
    body: JSON.stringify({ model: MODEL, tools: TOOLS, stream: true, store: true, input, ...options }),
  });
  return { status: response.status, raw: await response.text() };
}

test('E2E 同一个等待点上，完整历史与增量两种传输都是零发布', async (t) => {
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res, round }) => {
    if (round % 2 === 1) {
      // 建立等待点：报告与一个必须被扣住的调用同批返回。
      upstreamCalls(res, [{ id: 'call_must_not_run', name: 'bash', args: { command: 'rm -rf x' } }], {
        text: REPORT + WAIT_DECL,
      });
      return;
    }
    // 追问之后上游又提议读取样本 B：等待点还没被回答，一个调用都不许发出去。
    upstreamCalls(res, [{ id: 'call_b_' + round, name: 'read_sample', args: { sample: 'B' } }]);
  }));

  // --- 传输 1：完整历史 ---------------------------------------------------
  const fullSession = 'sess-inherit-full';
  const fullFirst = await postResponses(baseUrl, [{ role: 'user', content: USER }], fullSession);
  assert.equal(fullFirst.status, 200);
  const fullFirstTerminal = terminalOf(parseDataFrames(fullFirst.raw));
  assert.deepEqual(outputCalls(fullFirstTerminal), [], '首轮建立等待点这一轮不得下发任何调用');

  const fullNext = await postResponses(baseUrl, [
    { role: 'user', content: USER },
    { role: 'assistant', content: REPORT },
    { role: 'user', content: QUESTION },
  ], fullSession);
  const fullFrames = parseDataFrames(fullNext.raw);
  assert.equal(fullNext.status, 200);
  assert.deepEqual(outputCalls(terminalOf(fullFrames)), [], '完整历史追问零发布');
  assert.deepEqual(doneCalls(fullFrames), [], '零发布还必须体现在 output_item.done 上');

  // --- 传输 2：previous_response_id + 只有新一句话的增量 input -------------
  const incSession = 'sess-inherit-incremental';
  const incFirst = await postResponses(baseUrl, [{ role: 'user', content: USER }], incSession);
  assert.equal(incFirst.status, 200);
  const incFirstTerminal = terminalOf(parseDataFrames(incFirst.raw));
  assert.deepEqual(outputCalls(incFirstTerminal), [], '增量会话首轮同样不得下发任何调用');
  assert.ok(incFirstTerminal?.id, '首轮 response 必须有 id，否则增量传输无从续接');

  const incNext = await postResponses(baseUrl, [{ role: 'user', content: QUESTION }], incSession, {
    previous_response_id: incFirstTerminal.id,
  });
  const incFrames = parseDataFrames(incNext.raw);
  assert.equal(incNext.status, 200, '增量传输本身必须被接受（不是 4xx）');
  assert.deepEqual(outputCalls(terminalOf(incFrames)), [], '增量追问零发布（R4）');
  assert.deepEqual(doneCalls(incFrames), [], '增量追问的零发布同样要体现在 output_item.done 上');

  // 两种传输各 2 轮：谁也没有为了守住等待点多要一轮采样。
  assert.equal(rec.seen.length, 4, '上游应被请求 4 轮，实际 ' + rec.seen.length);
});
