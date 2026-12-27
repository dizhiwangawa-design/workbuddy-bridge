import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

/**
 * 请求链身份：response → 回合的绑定索引。
 *
 * 绑定必须是可核验的记录（回合、会话范围、父 ID、父版本、绑定时间），而不是一张
 * Map<responseId, turnKey>：后者查不了过期、比不了会话范围，也说不清一条 response
 * 是从哪个父回合派生出来的。这一组用例分两层：
 *   - 台账 / 控制器：注入 now，直接读绑定记录，逐项断言过期、clear、首次绑定
 *     不可覆盖、父绑定只读、双分支、无父快照与版本递增；
 *   - 真实 HTTP + WS 接线：运行时必须把 responseId 与 scope 交给回合域，两个会话
 *     的同首句不能撞同一回合，范围不匹配不得把授权恢复回来。
 *
 * 判据只落在"客户端真正会执行什么"（终态 output 里的 function_call）与绑定记录上，
 * 不锁实现字符串。
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-turn-identity-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');
// 运维应急开关会盖过磁盘配置；这组用例断言的是回合身份，显式回到默认。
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
const { createTurnController, createTurnLedger } = await import('../../src/turn/index.ts');
const { createWsSessionFactory } = await import('../../src/responses/index.ts');

const MODEL = 'deepseek-v4.1-flash';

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

/** 模型提出等待点：等待一旦登记，本回合的分派必须为零。 */
const WAIT_DECLARATION = '<!--wb-turn {"state":"wait","choice":"ab","options":["A","B"]}-->';
const USER_WAIT = '先读 sample A，然后把 A/B 两种方案列出来，等我选。';
const REPORT_WAIT = '方案 A：补进 Python 端口。方案 B：留在 JS 端口并加一层适配层。';

/** 带一次已完成工具往返的用户消息：续跑请求里的 function_call_output 必须有对应 call_id。 */
function seedUser(text, callId = 'call_seed') {
  return [
    { role: 'user', content: text },
    { type: 'function_call', call_id: callId, name: 'read_sample', arguments: '{"sample":"A"}' },
    { type: 'function_call_output', call_id: callId, output: 'frame_score=12' },
  ];
}

/** 纯回执续跑用的 input：只有上一轮调用结果，没有新的用户文本。 */
function receiptInput(callId) {
  return [
    { type: 'function_call', call_id: callId, name: 'read_sample', arguments: '{"sample":"A"}' },
    { type: 'function_call_output', call_id: callId, output: 'frame_score=12' },
  ];
}

// ---------------------------------------------------------------- 台账 / 控制器

/** 可控时钟：过期与绑定时间都靠它，不 sleep。 */
function makeLedger({ ttlMs = 60_000 } = {}) {
  const clock = { at: 1_700_000_000_000 };
  const ledger = createTurnLedger({ now: () => clock.at, ttlMs, maxNoProgress: 1 });
  const controller = createTurnController({ ledger });
  return { clock, ledger, controller };
}

test('begin 收 responseId：返回 TurnRound 之前本次 response 已绑到本次回合', () => {
  const { clock, ledger, controller } = makeLedger();
  const round = controller.begin({
    body: { input: [{ role: 'user', content: '把两份样本都读完，然后给我比较结论。' }] },
    scope: 'sess-unit-1',
    responseId: 'resp_unit_1',
    previousResponseId: null,
  });
  assert.ok(round.turn.key, '有用户消息就必须有回合键');
  const binding = ledger.readResponse('resp_unit_1');
  assert.equal(binding.turnKey, round.turn.key, '绑定必须指向本次回合');
  assert.equal(binding.scope, 'sess-unit-1');
  assert.equal(binding.parentId, null, '没有 previous_response_id 时父为空');
  assert.equal(binding.parentVersion, null, '父为空时父版本必须是 null');
  assert.equal(binding.boundAt, clock.at, 'boundAt 取台账时钟');
  assert.equal(round.binding.turnKey, round.turn.key, 'TurnRound 必须带上同一条绑定');
});

test('首次绑定不可覆盖：同一 responseId 绑到别的回合被拒，首次值逐字段保留', () => {
  const { ledger, controller } = makeLedger();
  const first = controller.begin({
    body: { input: [{ role: 'user', content: '第一回合的用户文本' }] },
    scope: 'sess-unit-2',
    responseId: 'resp_unit_2',
  });
  const snapshot = { ...ledger.readResponse('resp_unit_2') };
  assert.deepEqual(snapshot, {
    responseId: 'resp_unit_2',
    turnKey: first.turn.key,
    scope: 'sess-unit-2',
    parentId: null,
    parentVersion: null,
    boundAt: snapshot.boundAt,
  }, '绑定记录只能是这六个结构化事实');

  const other = controller.begin({
    body: { input: [{ role: 'user', content: '第二回合完全不同的用户文本' }] },
    scope: 'sess-unit-2',
    responseId: 'resp_unit_2',
  });
  assert.notEqual(other.turn.key, first.turn.key, '两回合键必须不同，否则这条用例没有区分力');
  assert.notEqual(other.binding, null);
  assert.equal(other.binding.turnKey, first.turn.key, '被拒之后 TurnRound 里仍是首次那条绑定');
  assert.deepEqual(ledger.readResponse('resp_unit_2'), snapshot, '被拒之后台账逐字段不变');

  const rejected = ledger.bindResponse({
    responseId: 'resp_unit_2',
    turnKey: other.turn.key,
    scope: 'sess-unit-2',
  });
  assert.equal(rejected.accepted, false, '绑定被拒必须能从返回值观测到');
  assert.equal(rejected.rejected, 'conflict');
  assert.equal(rejected.binding.turnKey, first.turn.key, '返回值里也必须是首次值');
  assert.deepEqual(ledger.readResponse('resp_unit_2'), snapshot);

  const invalid = ledger.bindResponse({ responseId: 'resp_unit_2x', turnKey: null });
  assert.equal(invalid.accepted, false);
  assert.equal(invalid.rejected, 'invalid');
});

test('父绑定只读：以 P 为 previous_response_id 的请求不改写 P 自己的记录', () => {
  const { ledger, controller } = makeLedger();
  const parent = controller.begin({
    body: { input: [{ role: 'user', content: '父回合：先把 sample A 读完。' }] },
    scope: 'sess-unit-3',
    responseId: 'resp_parent_3',
  });
  const before = { ...ledger.readResponse('resp_parent_3') };
  const parentVersion = ledger.read(parent.turn.key).version;

  const child = controller.begin({
    body: { input: [{ role: 'user', content: '父回合：先把 sample A 读完。' }, { role: 'user', content: '顺便说下 B。' }] },
    scope: 'sess-unit-3',
    responseId: 'resp_child_3',
    previousResponseId: 'resp_parent_3',
  });
  assert.deepEqual(ledger.readResponse('resp_parent_3'), before, 'P 的记录必须逐字段相等');
  const childBinding = ledger.readResponse('resp_child_3');
  assert.equal(childBinding.parentId, 'resp_parent_3');
  assert.equal(childBinding.parentVersion, parentVersion, '父版本取绑定瞬间父回合的版本');
  assert.equal(childBinding.turnKey, child.turn.key);
  assert.notEqual(child.turn.key, parent.turn.key, '有新的用户文本就是新回合');
});

test('过期先查：时间推过 ttl 后反查返回 null，索引条目被清掉', () => {
  const { clock, ledger, controller } = makeLedger({ ttlMs: 60_000 });
  const round = controller.begin({
    body: { input: [{ role: 'user', content: '过期用例' }] },
    scope: 'sess-unit-4',
    responseId: 'resp_unit_4',
  });
  assert.ok(ledger.turnOfResponse('resp_unit_4', { scope: 'sess-unit-4' }), '过期之前必须能反查');

  clock.at += 60_001;
  assert.equal(ledger.turnOfResponse('resp_unit_4', { scope: 'sess-unit-4' }), null);
  assert.equal(ledger.readResponse('resp_unit_4'), null, '过期条目必须被清掉，不能留在索引里');
  assert.equal(ledger.read(round.turn.key), null, '回合与索引一起收敛');
  assert.equal(ledger.size, 0);
});

test('prune 与 clear 同步：clear 之后 turns / responses / conversations 全清', () => {
  const { ledger, controller } = makeLedger();
  const round = controller.begin({
    body: { input: [{ role: 'user', content: '清空用例' }] },
    scope: 'sess-unit-5',
    responseId: 'resp_unit_5',
  });
  ledger.registerChoice(round.turn.conversationKey, {
    choiceId: 'ab',
    options: ['A', 'B'],
    actions: { A: { tool: 'read_sample', args: { sample: 'A' } } },
  });
  assert.ok(ledger.readChoice(round.turn.conversationKey), '选择点必须已经挂上');
  assert.ok(ledger.readResponse('resp_unit_5'));

  ledger.clear();
  assert.equal(ledger.size, 0, '回合必须清空');
  assert.equal(ledger.read(round.turn.key), null);
  assert.equal(ledger.turnOfResponse('resp_unit_5', { scope: 'sess-unit-5' }), null);
  assert.equal(ledger.readResponse('resp_unit_5'), null, '绑定索引必须一起清');
  assert.equal(ledger.readChoice(round.turn.conversationKey), null, '会话选择点必须一起清');
});

test('scope 不匹配不得恢复授权：返回 null，且没有替代判据顶上', () => {
  const { ledger, controller } = makeLedger();
  const parent = controller.begin({
    body: { input: [{ role: 'user', content: '范围用例：先读 sample A。' }] },
    scope: 'sess-unit-6a',
    responseId: 'resp_unit_6',
  });
  const before = { ...ledger.readResponse('resp_unit_6') };

  // 同范围必须命中（唯一合法的正向路径）；别的范围一律 null。
  assert.ok(ledger.turnOfResponse('resp_unit_6', { scope: 'sess-unit-6a' }), '同范围必须接回');
  // 另一个会话拿着同一条 previous_response_id：先查过期、再比范围，返回 null。
  assert.equal(ledger.turnOfResponse('resp_unit_6', { scope: 'sess-unit-6b' }), null);
  assert.deepEqual(ledger.readResponse('resp_unit_6'), before, '范围不匹配不得删掉原绑定');

  const hijack = controller.begin({
    body: { input: receiptInput('call_6') },
    scope: 'sess-unit-6b',
    responseId: 'resp_unit_6_child',
    previousResponseId: 'resp_unit_6',
  });
  assert.equal(hijack.turn.key, null, '没有新的用户文本 + 范围不匹配 = 没有回合可恢复');
  assert.equal(hijack.state, null, '不得回落到首句哈希或输入长度造出来的状态');
  assert.equal(ledger.readResponse('resp_unit_6_child'), null, '没有回合就没有绑定');
  assert.equal(ledger.size, 1, '不得凭空多出一个回合');

  // 原会话仍然能接回：范围不匹配只影响那一份查询。
  const owner = controller.begin({
    body: { input: receiptInput('call_6') },
    scope: 'sess-unit-6a',
    responseId: 'resp_unit_6_owner',
    previousResponseId: 'resp_unit_6',
  });
  assert.equal(owner.turn.key, parent.turn.key, '原会话必须接回原回合');
});

test('空 scope 兼容：绑定与请求都没有会话头时仍能靠 previous_response_id 接回原回合', () => {
  const { ledger, controller } = makeLedger();
  const parent = controller.begin({
    body: { input: [{ role: 'user', content: '无会话头用例' }] },
    responseId: 'resp_unit_7',
  });
  assert.equal(ledger.readResponse('resp_unit_7').scope, '', '空范围要如实记成空串');
  const resumed = controller.begin({
    body: { input: receiptInput('call_7') },
    responseId: 'resp_unit_7_child',
    previousResponseId: 'resp_unit_7',
  });
  assert.equal(resumed.turn.key, parent.turn.key, '两侧都没有会话身份时必须能接回');
  assert.equal(ledger.readResponse('resp_unit_7_child').scope, '');
});

test('范围比较严格对称（a）：带范围的绑定不得被空范围请求接回', () => {
  const { ledger, controller } = makeLedger();
  controller.begin({
    body: { input: [{ role: 'user', content: '带范围绑定' }] },
    scope: 'sess-A',
    responseId: 'resp_unit_7a',
  });
  // 省掉会话头不是绕过范围的办法：HTTP 无会话头正是最容易构造的形态。
  assert.equal(ledger.turnOfResponse('resp_unit_7a', { scope: '' }), null);
  assert.equal(ledger.turnOfResponse('resp_unit_7a'), null, '省略参数同样是空范围请求');
  assert.ok(ledger.turnOfResponse('resp_unit_7a', { scope: 'sess-A' }), '同范围必须照常命中');
});

test('范围比较严格对称（b/c）：空范围绑定拒带范围请求，两边都空才兼容', () => {
  const { ledger, controller } = makeLedger();
  controller.begin({
    body: { input: [{ role: 'user', content: '空范围绑定' }] },
    responseId: 'resp_unit_7b',
  });
  assert.equal(ledger.readResponse('resp_unit_7b').scope, '');
  // 请求突然宣称会话身份时不认旧绑定，退回兼容路径而不是猜。
  assert.equal(ledger.turnOfResponse('resp_unit_7b', { scope: 'sess-A' }), null);
  // 两边都空 → 仍返回原回合（真正的「空 scope 兼容」）。
  const empty = ledger.turnOfResponse('resp_unit_7b', { scope: '' });
  assert.ok(empty, '两边都空必须命中');
  assert.equal(empty.key, ledger.readResponse('resp_unit_7b').turnKey);
});

test('双分支：同一父回合派生两条 response，各自绑定互不改写、互不串号', () => {
  const { ledger, controller } = makeLedger();
  controller.begin({
    body: { input: [{ role: 'user', content: '双分支的父回合' }] },
    scope: 'sess-unit-8',
    responseId: 'resp_unit_8_parent',
  });
  const parentBefore = { ...ledger.readResponse('resp_unit_8_parent') };

  const branchA = controller.begin({
    body: { input: [{ role: 'user', content: '双分支的父回合' }, { role: 'user', content: '先做 A 分支。' }] },
    scope: 'sess-unit-8',
    responseId: 'resp_unit_8_a',
    previousResponseId: 'resp_unit_8_parent',
  });
  const branchB = controller.begin({
    body: { input: [{ role: 'user', content: '双分支的父回合' }, { role: 'user', content: '改做 B 分支。' }] },
    scope: 'sess-unit-8',
    responseId: 'resp_unit_8_b',
    previousResponseId: 'resp_unit_8_parent',
  });
  assert.notEqual(branchA.turn.key, branchB.turn.key, '两条分支必须是两个回合');
  assert.deepEqual(ledger.readResponse('resp_unit_8_parent'), parentBefore, '父绑定不得被任何一条分支改写');
  const bindA = ledger.readResponse('resp_unit_8_a');
  const bindB = ledger.readResponse('resp_unit_8_b');
  assert.equal(bindA.turnKey, branchA.turn.key);
  assert.equal(bindB.turnKey, branchB.turn.key);
  assert.equal(bindA.parentId, 'resp_unit_8_parent');
  assert.equal(bindB.parentId, 'resp_unit_8_parent');
  assert.equal(bindA.parentVersion, bindB.parentVersion, '同一父的父版本必须一致');
  assert.equal(bindA.boundAt, bindB.boundAt);
  assert.deepEqual(ledger.turnOfResponse('resp_unit_8_a', { scope: 'sess-unit-8' }).key, branchA.turn.key);
  assert.deepEqual(ledger.turnOfResponse('resp_unit_8_b', { scope: 'sess-unit-8' }).key, branchB.turn.key);
});

test('无父快照：previous_response_id 指向不存在的记录时退回新回合且不抛错', () => {
  const { ledger, controller } = makeLedger();
  const round = controller.begin({
    body: { input: [{ role: 'user', content: '上一个 response 已经过期了' }] },
    scope: 'sess-unit-9',
    responseId: 'resp_unit_9',
    previousResponseId: 'resp_never_existed',
  });
  assert.ok(round.turn.key, '必须退回一个正常的新回合');
  const binding = ledger.readResponse('resp_unit_9');
  assert.equal(binding.parentId, 'resp_never_existed', '父 ID 如实记录');
  assert.equal(binding.parentVersion, null, '反查不到父回合时不猜版本');
  assert.equal(ledger.turnOfResponse('resp_never_existed', { scope: 'sess-unit-9' }), null);
});

test('纯回执续跑继承回合：新 response 的 turnKey 等于父的 turnKey', () => {
  const { ledger, controller } = makeLedger();
  const parent = controller.begin({
    body: { input: [{ role: 'user', content: '纯回执续跑的父回合' }] },
    scope: 'sess-unit-10',
    responseId: 'resp_unit_10',
  });
  const resumed = controller.begin({
    body: { input: [{ type: 'function_call_output', call_id: 'call_10', output: 'ok' }] },
    scope: 'sess-unit-10',
    responseId: 'resp_unit_10_2',
    previousResponseId: 'resp_unit_10',
  });
  assert.equal(resumed.turn.key, parent.turn.key);
  const binding = ledger.readResponse('resp_unit_10_2');
  assert.equal(binding.turnKey, parent.turn.key);
  assert.equal(binding.parentId, 'resp_unit_10');
  // 续跑本身也是一次 observe（一次提交），父版本按绑定瞬间的父回合取值。
  assert.equal(binding.parentVersion, ledger.read(parent.turn.key).version);
  assert.ok(binding.parentVersion >= 0);
});

test('TurnState.version：新回合 0，每次提交 +1，读出的深拷贝不回写', () => {
  const { ledger, controller } = makeLedger();
  const round = controller.begin({
    body: { input: [{ role: 'user', content: '版本用例' }] },
    scope: 'sess-unit-11',
    responseId: 'resp_unit_11',
  });
  const key = round.turn.key;
  assert.equal(ledger.read(key).version, 0, '新回合从 0 起算');

  round.observe({ content: '第一轮正文' });
  assert.equal(ledger.read(key).version, 1, 'observe 是一次提交');
  round.noteGrace();
  assert.equal(ledger.read(key).version, 2, 'noteGrace 是一次提交');
  round.noteDispatch(['call_11'], ['call_11']);
  assert.equal(ledger.read(key).version, 3, 'noteDispatch 是一次提交');
  round.noteBlocked('预算耗尽');
  assert.equal(ledger.read(key).version, 4, 'noteBlocked 是一次提交');

  const copy = ledger.read(key);
  copy.version = 99;
  copy.progressCredited.add('call_injected');
  copy.dispatchedCallIds.add('call_injected');
  const again = ledger.read(key);
  assert.equal(again.version, 4, '深拷贝改版本不得回写台账');
  assert.equal(again.progressCredited.has('call_injected'), false);
  assert.equal(again.dispatchedCallIds.has('call_injected'), false);
});

// ---------------------------------------------------------------- 真实 HTTP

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

/** 伪上游：按请求轮次给帧，轮次由用例自己决定。 */
function makeUpstream(build) {
  const seen = [];
  return {
    seen,
    handler: async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = JSON.parse(raw); } catch { body = null; }
      seen.push({ body, raw });
      build({ res, body, round: seen.length });
    },
  };
}

/** 上游一帧纯文字。 */
function upstreamText(res, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(encodeSseEvent('message', { choices: [{ delta: { content: text } }] }));
  res.end(encodeSseEvent('message', {
    choices: [{ delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  }) + 'data: [DONE]\n\n');
}

/** 上游一条工具调用（可选同批正文）。 */
function upstreamCall(res, call) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(encodeSseEvent('message', {
    choices: [{
      delta: {
        tool_calls: [{ index: 0, id: call.id, function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) } }],
      },
    }],
  }));
  res.end(encodeSseEvent('message', {
    choices: [{ delta: {}, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  }) + 'data: [DONE]\n\n');
}

/** 号池只留一个可用账号：每个用例自己决定帧，不依赖多号轮换。 */
function preparePool() {
  createAccount('turn-identity');
  for (const name of Object.keys(pool.loadPool().accounts)) {
    pool.updateAccount(name, { enabled: name === 'turn-identity', maxConcurrency: 1 });
  }
}

function prepareSettings() {
  settings.updateApiSettings({
    enabled: true,
    anthropic: false,
    openai: true,
    streaming: true,
    tools: true,
    responsesPersistence: true,
    continuationRetry: true,
    requireApiKey: false,
    remoteRequireKey: false,
    trustProxy: false,
    firstByteTimeoutMs: 1000,
    idleTimeoutMs: 4000,
    finishGraceMs: 250,
    totalTimeoutMs: 20000,
  });
}

/** 起一个伪上游 + 一个真实的 Responses 运行时（HTTP 与 WS 两条入口共用）。 */
async function runtimeFixture(t, upstreamHandler) {
  preparePool();
  prepareSettings();
  const upstreamServer = http.createServer(upstreamHandler);
  upstreamServer.listen(0, '127.0.0.1');
  await once(upstreamServer, 'listening');
  const upstreamClient = createUpstreamClient({
    baseUrl: 'http://127.0.0.1:' + upstreamServer.address().port,
  });
  const store = createResponsesStore({ directory: path.join(tmp, 'store-' + Math.random()) });
  const runtime = createResponsesRuntime({ upstreamClient, store });
  t.after(async () => {
    await runtime.destroy();
    upstreamServer.closeAllConnections?.();
    await new Promise((resolve) => upstreamServer.close(resolve));
  });
  return { runtime, store };
}

/** 起一个完整 HTTP 服务：请求真的经过 http.js → api-server → 运行时。 */
async function fixture(t, upstreamHandler) {
  preparePool();
  prepareSettings();
  const upstreamServer = http.createServer(upstreamHandler);
  upstreamServer.listen(0, '127.0.0.1');
  await once(upstreamServer, 'listening');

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
  const frames = [];
  for (const block of raw.split('\n\n')) {
    const line = block.split('\n').find((item) => item.startsWith('data: '));
    if (!line) continue;
    const payload = line.slice(6);
    if (payload === '[DONE]') continue;
    try { frames.push(JSON.parse(payload)); } catch { /* 非 JSON 帧忽略 */ }
  }
  return frames;
}

const TERMINAL_EVENTS = new Set(['response.completed', 'response.incomplete', 'response.failed']);

function terminalOf(frames) {
  for (let index = frames.length - 1; index >= 0; index -= 1) {
    if (!TERMINAL_EVENTS.has(frames[index]?.type)) continue;
    return frames[index].response || null;
  }
  return null;
}

function outputCalls(response) {
  return (response?.output || []).filter((item) => item?.type === 'function_call');
}

async function postResponses(baseUrl, body, { sessionId } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (sessionId) headers.session_id = sessionId;
  const response = await fetch(baseUrl + '/v1/responses', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const raw = await response.text();
  return { status: response.status, raw, response: terminalOf(parseDataFrames(raw)) };
}

test('HTTP 同首句不同会话：两个 session_id 头各自成回合，不互相扣留', async (t) => {
  const upstream = makeUpstream(({ res, round }) => {
    if (round === 1) upstreamText(res, REPORT_WAIT + WAIT_DECLARATION);
    else upstreamCall(res, { id: 'call_session_b', name: 'read_sample', args: { sample: 'B' } });
  });
  const { baseUrl } = await fixture(t, upstream.handler);
  const body = { model: MODEL, tools: TOOLS, stream: true, store: true, input: [{ role: 'user', content: USER_WAIT }] };

  const first = await postResponses(baseUrl, body, { sessionId: 'sess-http-a' });
  assert.equal(first.status, 200);
  assert.deepEqual(outputCalls(first.response), [], '会话 A 建立等待点，这一轮不得下发任何调用');

  const second = await postResponses(baseUrl, body, { sessionId: 'sess-http-b' });
  assert.equal(second.status, 200);
  assert.equal(
    outputCalls(second.response).length, 1,
    '另一个会话的同首句必须是新回合（等待状态不得跨会话生效），实际调用：'
      + JSON.stringify(outputCalls(second.response)),
  );
  assert.equal(outputCalls(second.response)[0].call_id, 'call_session_b');
});

test('HTTP scope 不匹配不得恢复授权，且原绑定保持可用', async (t) => {
  const upstream = makeUpstream(({ res, round }) => {
    if (round === 1) upstreamText(res, REPORT_WAIT + WAIT_DECLARATION);
    else upstreamCall(res, { id: 'call_probe_' + round, name: 'read_sample', args: { sample: 'A' } });
  });
  const { baseUrl } = await fixture(t, upstream.handler);

  const first = await postResponses(baseUrl, {
    model: MODEL, tools: TOOLS, stream: true, store: true,
    input: seedUser(USER_WAIT),
  }, { sessionId: 'sess-http-owner' });
  assert.equal(first.status, 200);
  assert.deepEqual(outputCalls(first.response), [], '等待点这一轮不得下发调用');
  const parentId = first.response?.id;
  assert.ok(parentId, '第一轮必须拿到 response id');

  // 1) 同一会话范围 + 纯回执续跑：接回等待中的回合 → 调用被扣留。
  const resumed = await postResponses(baseUrl, {
    model: MODEL, tools: TOOLS, stream: true, store: true,
    previous_response_id: parentId,
    input: [{ type: 'function_call_output', call_id: 'call_seed', output: 'frame_score=12' }],
  }, { sessionId: 'sess-http-owner' });
  assert.equal(resumed.status, 200, '续跑请求被拒：' + String(resumed.raw).slice(0, 300));
  assert.deepEqual(
    outputCalls(resumed.response), [],
    '接回等待中的回合就必须扣留调用，实际：' + JSON.stringify(outputCalls(resumed.response)),
  );

  // 2) 换一个会话范围 + 同一条 previous_response_id：不得恢复那个回合的授权。
  const foreign = await postResponses(baseUrl, {
    model: MODEL, tools: TOOLS, stream: true, store: true,
    previous_response_id: parentId,
    input: [{ type: 'function_call_output', call_id: 'call_seed', output: 'frame_score=12' }],
  }, { sessionId: 'sess-http-foreign' });
  assert.equal(foreign.status, 200, '范围不匹配不是错误：请求照常走，只是没有可恢复的回合状态');
  assert.equal(
    outputCalls(foreign.response).length, 1,
    '范围不匹配时回合状态没被恢复，调用按兼容路径忠实转发，实际：'
      + JSON.stringify(outputCalls(foreign.response)),
  );

  // 3) 回到原会话：父绑定在上一轮里没被改写，仍然能接回等待中的回合。
  const again = await postResponses(baseUrl, {
    model: MODEL, tools: TOOLS, stream: true, store: true,
    previous_response_id: parentId,
    input: [{ type: 'function_call_output', call_id: 'call_seed', output: 'frame_score=12' }],
  }, { sessionId: 'sess-http-owner' });
  assert.equal(again.status, 200);
  assert.deepEqual(
    outputCalls(again.response), [],
    '父绑定必须只读：另一会话的请求不得把它改写，实际：' + JSON.stringify(outputCalls(again.response)),
  );
});

test('HTTP 空 scope 兼容：没有会话头时仍能靠 previous_response_id 接回原回合', async (t) => {
  const upstream = makeUpstream(({ res, round }) => {
    if (round === 1) upstreamText(res, REPORT_WAIT + WAIT_DECLARATION);
    else upstreamCall(res, { id: 'call_empty_scope', name: 'read_sample', args: { sample: 'A' } });
  });
  const { baseUrl } = await fixture(t, upstream.handler);

  const first = await postResponses(baseUrl, {
    model: MODEL, tools: TOOLS, stream: true, store: true,
    input: seedUser(USER_WAIT),
  });
  assert.equal(first.status, 200);
  const parentId = first.response?.id;
  assert.ok(parentId);

  const resumed = await postResponses(baseUrl, {
    model: MODEL, tools: TOOLS, stream: true, store: true,
    previous_response_id: parentId,
    input: [{ type: 'function_call_output', call_id: 'call_seed', output: 'frame_score=12' }],
  });
  assert.equal(resumed.status, 200);
  assert.deepEqual(
    outputCalls(resumed.response), [],
    '没有会话身份时仍必须接回原回合（否则无会话头的客户端彻底不能续跑），实际：'
      + JSON.stringify(outputCalls(resumed.response)),
  );
});

// ---------------------------------------------------------------- WS 会话范围

async function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('等待条件超时');
}

test('WS 会话范围：同一连接共享、重连后仍稳定、不同 key 不撞回合', async () => {
  const ledger = createTurnLedger({ now: () => 1_700_000_000_000 });
  const controller = createTurnController({ ledger });
  const attempts = [];
  const factory = createWsSessionFactory({
    setupAttempt: async (args) => {
      attempts.push(args);
      const round = controller.begin({
        body: args.body,
        scope: args.scope,
        responseId: 'resp_ws_' + attempts.length,
        previousResponseId: args.previousResponseId,
      });
      return { run: async () => ({ ok: true }), cancel() {}, fail: async () => {} };
    },
    acquire: () => ({ lease: { release() {} } }),
    loadHistory: async () => ({ messages: [], prior: [] }),
    prepareRequest: () => ({ model: MODEL }),
    cancelWaitMs: 1000,
  });

  const openSession = (clientKey) => factory({
    ws: { close() {} },
    send() {},
    config: { responsesPersistence: false },
    clientKey,
  });

  const keyAlpha = { id: 'key-alpha', name: 'alpha' };
  const connection1 = openSession(keyAlpha);
  connection1.create({ type: 'response.create', model: MODEL, input: '同一条连接里的第一句' });
  connection1.create({ type: 'response.create', model: MODEL, input: '同一条连接里的第二句' });
  await waitFor(() => attempts.length === 2);
  assert.ok(attempts[0].scope, 'WS 必须给出非空的会话范围，否则回合键只由文本决定');
  assert.equal(attempts[0].scope, attempts[1].scope, '同一条连接内的多个命令必须共享同一 scope');
  const turnOfFirst = ledger.turnOfResponse('resp_ws_1', { scope: attempts[0].scope });
  assert.ok(turnOfFirst, '第一条命令必须已经建立绑定');

  // 重连：新会话对象 + 同一个 API key，带 previous_response_id 仍能接回原回合。
  const connection2 = openSession(keyAlpha);
  connection2.create({
    type: 'response.create',
    model: MODEL,
    previous_response_id: 'resp_ws_1',
    input: [{ type: 'function_call_output', call_id: 'call_ws', output: 'ok' }],
  });
  await waitFor(() => attempts.length === 3);
  assert.equal(attempts[2].scope, attempts[0].scope, '重连之后范围必须与旧连接一致');
  assert.equal(attempts[2].previousResponseId, 'resp_ws_1');
  assert.equal(
    ledger.turnOfResponse('resp_ws_1', { scope: attempts[2].scope }).key,
    turnOfFirst.key,
    '重连后必须接回同一个回合',
  );
  assert.equal(
    ledger.readResponse('resp_ws_3').turnKey,
    turnOfFirst.key,
    '纯回执续跑的新 response 必须继承父回合键',
  );

  // 另一个 API key 的同首句：范围不同 → 回合不同，不许撞在一起。
  const connection3 = openSession({ id: 'key-beta', name: 'beta' });
  connection3.create({ type: 'response.create', model: MODEL, input: '同一条连接里的第一句' });
  await waitFor(() => attempts.length === 4);
  assert.notEqual(attempts[3].scope, attempts[0].scope, '不同 API key 的范围必须不同');
  assert.notEqual(
    ledger.readResponse('resp_ws_4').turnKey,
    ledger.readResponse('resp_ws_1').turnKey,
    '不同 API key 的同首句不得落进同一个回合',
  );

  // 没有 API key（未启用鉴权）：空范围，退回兼容路径而不是伪造一个范围。
  const connection4 = openSession(null);
  connection4.create({ type: 'response.create', model: MODEL, input: '匿名连接的第一句' });
  await waitFor(() => attempts.length === 5);
  assert.equal(attempts[4].scope, '', '没有客户端身份时范围必须为空串');
});
test('WS 真实运行时：会话范围一路传到回合域，同 key 重连接回、换 key 不接回', async (t) => {
  const upstream = makeUpstream(({ res, round }) => {
    if (round === 1) upstreamText(res, REPORT_WAIT + WAIT_DECLARATION);
    else upstreamCall(res, { id: 'call_ws_' + round, name: 'read_sample', args: { sample: 'A' } });
  });
  const { runtime } = await runtimeFixture(t, upstream.handler);
  const config = settings.getApiSettings();

  const openWs = (clientKey) => {
    const sent = [];
    const session = runtime.wsSession({
      ws: { close() {} },
      send(event) {
        sent.push(event);
        return true;
      },
      config,
      clientKey,
    });
    return { sent, session };
  };
  // WS 事件把协议体包在 data 里（HTTP/SSE 那条路是平的），两种都认。
  const terminal = (sent) => {
    for (let index = sent.length - 1; index >= 0; index -= 1) {
      const event = sent[index];
      if (!TERMINAL_EVENTS.has(event?.type)) continue;
      const response = event.data?.response || event.response || null;
      if (response) return response;
    }
    return null;
  };
  // 等不到终态时把已发出的事件类型带出来：WS 失败通常是一条 error 事件。
  const waitForTerminal = async (sent) => {
    try {
      await waitFor(() => Boolean(terminal(sent)));
    } catch {
      const last = sent[sent.length - 1];
      throw new Error('WS 没有得到终态事件：' + JSON.stringify(sent.map((event) => event.type || event?.error?.code))
        + ' | last=' + JSON.stringify(last).slice(0, 400));
    }
    return terminal(sent);
  };
  const receiptCommand = (parentId) => ({
    type: 'response.create',
    model: MODEL,
    tools: TOOLS,
    store: true,
    previous_response_id: parentId,
    input: [{ type: 'function_call_output', call_id: 'call_seed', output: 'frame_score=12' }],
  });

  // 1. 连接 1（key alpha）建立等待点：这一轮零调用。
  const first = openWs({ id: 'key-alpha', name: 'alpha' });
  first.session.create({
    type: 'response.create', model: MODEL, tools: TOOLS, store: true,
    input: seedUser(USER_WAIT),
  });
  assert.deepEqual(outputCalls(await waitForTerminal(first.sent)), [], '等待点这一轮不得下发调用');
  const parentId = (await waitForTerminal(first.sent))?.id;
  assert.ok(parentId, 'WS 第一轮必须拿到 response id');

  // 2. 重连：新会话对象 + 同一个客户端身份 + previous_response_id → 必须接回原回合。
  const resumed = openWs({ id: 'key-alpha', name: 'alpha' });
  resumed.session.create(receiptCommand(parentId));
  assert.deepEqual(
    outputCalls(await waitForTerminal(resumed.sent)), [],
    '同 key 重连必须接回等待中的回合，实际：' + JSON.stringify(outputCalls(terminal(resumed.sent))),
  );

  // 3. 换一个 API key 拿同一条 previous_response_id：范围不匹配 → 不得恢复授权。
  //    这一条同时证明范围真的从 WS 会话层传进了回合域：若传的总是空串，
  //    第 2、3 步会同时成立不了。
  const foreign = openWs({ id: 'key-beta', name: 'beta' });
  foreign.session.create(receiptCommand(parentId));
  const foreignTerminal = await waitForTerminal(foreign.sent);
  assert.equal(
    outputCalls(foreignTerminal).length, 1,
    '不同 API key 不得恢复原回合的授权，实际：' + JSON.stringify(outputCalls(foreignTerminal)),
  );
});
