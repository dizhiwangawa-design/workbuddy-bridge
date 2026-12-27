import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * R6 / R7：桥接**什么时候允许自动再来一轮**的终态契约。
 *
 * 两条契约的前提是同一件事：`tool_choice` 与 `finish_reason` 只存在于运行时，回合域
 * 看不到。它们不进来，判定就只能靠"零调用 + 有工具历史"猜，于是
 *   - R6：调用方说了本回合不用工具，桥接照样替它续跑一轮；
 *   - R7：普通长度截断被当成"还有待办"，续跑后还把截断那一轮解析出的调用发布出去。
 * 所以这里两段：判定层钉「动作 × reason × allowedCalls」，HTTP 层钉终态协议字段
 * （status / incomplete_details.reason / function_call 数 / 上游轮数）。
 *
 * 判定层刻意同时钉"相反的一侧"（同样的判据在 tool_choice 不是 none、终止原因正常时
 * 必须照旧续跑），否则「永远不续跑」也能让前一半变绿。
 */

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-turn-terminal-'));
process.env.WB_BRIDGE_HOME = path.join(home, 'bridge');
// 本文件验的是"救援开着"时的契约；运维应急开关会盖过磁盘配置，显式清掉。
delete process.env.WB_CONTINUATION_RETRY;
delete process.env.WB_CONTINUATION_NUDGE;

const { startHttpServer } = await import('../../src/http.js');
const { createResponsesRuntime } = await import('../../src/api-responses.js');
const { createResponsesStore } = await import('../../src/responses-store.js');
const { updateApiSettings } = await import('../../src/api-settings.js');
const { actionSignature, createTurnLedger, decideTurn } = await import('../../src/turn/index.ts');

const MODEL = 'deepseek-v4.1-flash';
const TOOL = {
  type: 'function',
  name: 'read_sample',
  description: '读取一份样本',
  parameters: { type: 'object', properties: { sample: { type: 'string' } } },
};
const CALL_B = { name: 'read_sample', input: { sample: 'B' } };
const SIG_B = actionSignature(CALL_B);
const USER_TEXT = '读取两份样本并比较。';
const BAR = '\u{FF5C}\u{FF5C}';
// 真实现场：模型把工具调用信封写进正文却没写完，上游照样报 finish_reason=stop。
const HALF_ENVELOPE = [
  '接下来我会读第二份样本。',
  `<${BAR}DSML${BAR} calls>`,
  `<${BAR}DSML${BAR} invoke name="read_sample">`,
  `<${BAR}DSML${BAR} parameter name="sample" string="true">B`,
].join('\n');
const WAIT_TEXT = '请选择。<!--wb-turn {"state":"wait","choice":"pick","options":["A","B"]}-->';
const STEP_TEXT = '现在读取第二份样本。<!--wb-turn {"state":"working","steps":[{"id":"B","label":"读样本 B"}]}-->';

// ------------------------------------------------------------ 判定层

/** 一次判定：签名与 callInputs 都从同一批调用推出，口径与 controller 一致。 */
function decide(overrides = {}) {
  const { calls = [], ...rest } = overrides;
  return decideTurn({
    callCount: calls.length,
    callNames: calls.map((call) => call.name),
    callSignatures: calls.map((call) => actionSignature(call)),
    callInputs: calls.map((call) => ({ name: call.name, input: call.input ?? {} })),
    toolsDeclared: true,
    ...rest,
  });
}

function ledgerOf() {
  return createTurnLedger({ now: () => 1_700_000_000_000, ttlMs: 60_000, maxNoProgress: 1 });
}

/** 把一份模型声明喂进台账，拿到判定真正会看到的 state。 */
function stateOf(turnKey, declaration) {
  const ledger = ledgerOf();
  return ledger.observe(turnKey, { userText: USER_TEXT, declaration, inputItemCount: 3 });
}

const DECL_STEP = { state: 'working', steps: [{ id: 'B', label: '读样本 B', done: false }], wait: null };
const DECL_BARE = { state: 'working', steps: [], wait: null };
const DECL_WAIT = { state: 'wait', steps: [], wait: { choiceId: 'pick', options: ['A', 'B'], actions: {} } };

/** 已经为同一个观测键分派过一次的回合：去重判据要用它。 */
function dispatchedState(turnKey) {
  const ledger = ledgerOf();
  // observe 返回的是那一刻的深拷贝：分派记录写入之后必须重新读一次，才拿得到
  // dispatchedByRequest——去重判据读的正是这张表。
  ledger.observe(turnKey, { userText: USER_TEXT, declaration: DECL_STEP, inputItemCount: 3 });
  ledger.noteDispatch(turnKey, { calls: [{ signature: SIG_B, callId: 'read_1' }], requestKey: '0:3:0' });
  return ledger.read(turnKey);
}

test('R6 toolChoiceNone：六种事实里一个 continue 都不许出现', () => {
  const stepState = stateOf('r6_step', DECL_STEP);
  const bareState = stateOf('r6_bare', DECL_BARE);
  const waitState = stateOf('r6_wait', DECL_WAIT);
  const replayState = dispatchedState('r6_replay');

  const cases = [
    {
      label: '声明了待办步骤',
      facts: { state: stepState },
      action: 'finish',
      reason: 'tool_choice_none',
    },
    {
      label: '历史里已有工具往返',
      facts: { state: bareState, hadToolProgress: true },
      action: 'finish',
      reason: 'tool_choice_none',
    },
    {
      // 连可信回合状态都没有时走兼容档（忠实单次转发）：它同样零调用、零续跑，
      // 只是不追加任何授权——比 finish 更保守，所以这里不把它改写成 finish。
      label: 'DSML 信封被截断且无可信回合状态',
      facts: { state: bareState, envelopeTruncated: true },
      action: 'compat',
      reason: 'no_turn_state',
    },
    {
      label: '截断 + 待办 + 工具往返',
      facts: { state: stepState, envelopeTruncated: true, hadToolProgress: true },
      action: 'finish',
      reason: 'tool_choice_none',
    },
    {
      // tool_choice:none 是一道独立的零发布边界：即使本批带调用，也不能把
      // 它交给客户端；否则换一个消费者就可能绕过发布闸门。
      label: '本批带着调用（仍须零发布）',
      facts: { state: stepState, calls: [CALL_B] },
      action: 'finish',
      reason: 'tool_choice_none',
    },
    {
      label: '同一请求重放',
      facts: { state: replayState, calls: [CALL_B], requestKey: '0:3:0' },
      action: 'finish',
      reason: 'duplicate_request',
    },
    {
      label: '回合已登记等待',
      facts: { state: waitState },
      action: 'wait',
      reason: 'awaiting_choice',
    },
  ];

  for (const item of cases) {
    const decision = decide({ toolChoiceNone: true, ...item.facts });
    assert.notEqual(decision.action, 'continue', `${item.label}：tool_choice:none 时不得自动再采样`);
    assert.equal(decision.action, item.action, `${item.label}：动作`);
    assert.equal(decision.reason, item.reason, `${item.label}：reason`);
    assert.deepEqual(decision.allowedCalls, [], `${item.label}：tool_choice:none 下这批一条都不许发布`);
  }
});

test('R6 相反的一侧：同样的判据在 tool_choice 不是 none 时必须照旧续跑', () => {
  const stepState = stateOf('r6_control_step', DECL_STEP);
  const bareState = stateOf('r6_control_bare', DECL_BARE);
  assert.equal(decide({ state: stepState }).reason, 'pending_steps');
  assert.equal(decide({ state: stepState }).action, 'continue');
  assert.equal(decide({ state: bareState, hadToolProgress: true }).action, 'continue');
  assert.equal(decide({ state: bareState, envelopeTruncated: true }).reason, 'envelope_truncated');
});

test('R7 普通长度截断：终态 finish、零发布、reason 是 max_output_tokens', () => {
  const stepState = stateOf('r7_step', DECL_STEP);
  const bareState = stateOf('r7_bare', DECL_BARE);

  const terminal = decide({ state: stepState, finishReason: 'length' });
  assert.equal(terminal.action, 'finish');
  assert.equal(terminal.reason, 'max_output_tokens');
  assert.deepEqual(terminal.allowedCalls, []);
  assert.equal(terminal.incompleteReason, 'max_output_tokens');
  assert.equal(terminal.withhold, false, '本批没有调用时不算扣留');

  // 截断那一轮里解析出来的调用同样不许发布：半截参数不可执行。
  const withCalls = decide({ state: stepState, finishReason: 'length', calls: [CALL_B] });
  assert.equal(withCalls.action, 'finish');
  assert.deepEqual(withCalls.allowedCalls, []);
  assert.equal(withCalls.withhold, true);

  // 只是"有工具往返历史"也必须停在终态，不再靠 hadToolProgress 续跑。
  const progressOnly = decide({ state: bareState, finishReason: 'length', hadToolProgress: true });
  assert.equal(progressOnly.action, 'finish');
  assert.equal(progressOnly.reason, 'max_output_tokens');
});

test('R7 残缺 DSML 信封仍走有界续跑（第 7 条行为不变）', () => {
  const bareState = stateOf('r7_envelope', DECL_BARE);
  const resumed = decide({ state: bareState, finishReason: 'length', envelopeTruncated: true });
  assert.equal(resumed.action, 'continue');
  assert.equal(resumed.reason, 'envelope_truncated');
  assert.deepEqual(resumed.allowedCalls, []);
  assert.equal(resumed.incompleteReason, undefined, '续跑轮不是终态，不许预先宣布原因');
});

test('R7 不误伤第 10 条：正常终止原因下待办照旧续跑', () => {
  const stepState = stateOf('r7_live', DECL_STEP);
  assert.equal(decide({ state: stepState, finishReason: 'stop' }).reason, 'pending_steps');
  // 运行时不传终止原因（缺省）时也必须保持旧行为：判据是"截断"，不是"没有原因"。
  assert.equal(decide({ state: stepState }).reason, 'pending_steps');
  // 上游正常给出调用：发布路径不受长度终态影响。
  assert.equal(decide({ state: stepState, finishReason: 'tool_calls', calls: [CALL_B] }).action, 'dispatch');
});

// ------------------------------------------------------------ HTTP 层

updateApiSettings({ enabled: true, openai: true, streaming: true, tools: true, responsesPersistence: true });

let storeSeq = 0;

/**
 * 一套「真实 HTTP + 假上游」装置：上游脚本按轮次喂帧，用例断言的是桥接**发给客户端**
 * 的终态字节与上游真实被调用了几轮——不是只看 HTTP 200。
 */
async function fixture(t) {
  const script = [];
  let rounds = 0;
  const upstreamClient = {
    async chat() {
      // 脚本用尽说明桥接多要了一轮：不抛出（那会变成另一种失败），让轮数断言去说。
      const step = script.shift() ?? { text: '', reason: 'stop' };
      rounds += 1;
      const delta = step.call
        ? {
          tool_calls: [{
            index: 0,
            id: step.call.id,
            function: { name: TOOL.name, arguments: JSON.stringify(step.call.args) },
          }],
        }
        : { content: step.text ?? '' };
      const frame = (body, finish) => 'data: ' + JSON.stringify({
        choices: [{ delta: body, finish_reason: finish }],
      }) + '\n\n';
      const reason = step.call ? 'tool_calls' : (step.reason ?? 'stop');
      return new Response(frame(delta, null) + frame({}, reason) + 'data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  };
  const store = createResponsesStore({ directory: path.join(home, 'store-' + (storeSeq += 1)) });
  const pool = { maxAttempts: 1 };
  const responsesRuntime = createResponsesRuntime({
    upstreamClient,
    store,
    poolLoader: () => pool,
    readCredentials: () => ({ ok: true }),
    pick: () => ({ name: 'fixture' }),
    begin() {},
    end() {},
  });
  const bridge = await startHttpServer({
    host: '127.0.0.1',
    port: 0,
    apiDeps: { upstreamClient, responsesRuntime },
  });
  t.after(async () => { await bridge.close({ graceMs: 500 }); });

  const post = async (sessionId, input, steps, options = {}, headers = {}) => {
    script.length = 0;
    script.push(...steps);
    const before = rounds;
    const response = await fetch(`http://127.0.0.1:${bridge.port}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', session_id: sessionId, ...headers },
      body: JSON.stringify({
        model: MODEL, tools: [TOOL], stream: true, store: true, input, ...options,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const raw = await response.text();
    assert.equal(response.status, 200, raw.slice(0, 300));
    const frames = raw.split('\n').filter((line) => line.startsWith('data: {'))
      .map((line) => JSON.parse(line.slice(6)));
    const terminals = frames.filter((frame) => (
      ['response.completed', 'response.incomplete', 'response.failed'].includes(frame.type)
    ));
    assert.equal(terminals.length, 1, raw.slice(-400));
    const body = terminals[0].response;
    const calls = body.output.filter((item) => item.type === 'function_call');
    const published = frames.filter((frame) => (
      frame.type === 'response.output_item.done' && frame.item.type === 'function_call'
    ));
    // 终态里的调用与逐条发布的调用必须同一份：闸门之外没有任何一条能偷偷流出去。
    assert.deepEqual(published.map((frame) => frame.item.call_id), calls.map((call) => call.call_id));
    return {
      body,
      calls,
      rounds: rounds - before,
      delta: frames.filter((frame) => frame.type === 'response.output_text.delta')
        .map((frame) => frame.delta).join(''),
      text: body.output.filter((item) => item.type === 'message')
        .flatMap((item) => item.content).map((part) => part.text).join(''),
    };
  };
  return { post };
}

const SEED = [
  { role: 'user', content: USER_TEXT },
  { type: 'function_call', name: TOOL.name, call_id: 'seed', arguments: JSON.stringify({ sample: 'A' }) },
  { type: 'function_call_output', call_id: 'seed', output: 'sample A' },
];

test('R7 HTTP：普通长度截断只采样一轮，终态 incomplete 且零发布', async (t) => {
  const { post } = await fixture(t);
  const cut = await post('r7-http', SEED, [{ text: STEP_TEXT, reason: 'length' }], { max_output_tokens: 32 });
  assert.equal(cut.rounds, 1, '普通长度截断不得自动再采样');
  assert.equal(cut.body.status, 'incomplete');
  assert.equal(cut.body.incomplete_details.reason, 'max_output_tokens');
  assert.equal(cut.calls.length, 0, '截断那一轮不许发布调用');
});

test('R7 HTTP：客户端没设上限时仍报上游截断原因（口径不被放宽）', async (t) => {
  const { post } = await fixture(t);
  const cut = await post('r7-http-plain', SEED, [{ text: STEP_TEXT, reason: 'length' }]);
  assert.equal(cut.rounds, 1);
  assert.equal(cut.body.status, 'incomplete');
  assert.equal(cut.body.incomplete_details.reason, 'upstream_length_limit');
  assert.equal(cut.calls.length, 0);
});

test('R7 HTTP：DSML 残缺仍能续跑一次，且不发布残缺调用', async (t) => {
  const { post } = await fixture(t);
  const cut = await post('r7-dsml', SEED, [
    { text: HALF_ENVELOPE, reason: 'stop' },
    { text: HALF_ENVELOPE, reason: 'stop' },
  ]);
  assert.equal(cut.rounds, 2, '残缺信封必须再要一轮（第 7 条不变）');
  assert.equal(cut.body.status, 'incomplete', '半截参数不可执行，不能报 completed');
  assert.equal(cut.calls.length, 0, '残缺调用一条都不许进终态');
  assert.ok(!cut.delta.includes('DSML'), `半截信封不得泄漏给客户端：${JSON.stringify(cut.delta)}`);
});

test('R7 HTTP：DSML 残缺续跑拿到完整调用时照旧发布（既有行为不变）', async (t) => {
  const { post } = await fixture(t);
  const rescued = await post('r7-dsml-ok', SEED, [
    { text: HALF_ENVELOPE, reason: 'stop' },
    { call: { id: 'read_2', args: { sample: 'B' } } },
  ]);
  assert.equal(rescued.rounds, 2);
  assert.equal(rescued.calls.length, 1);
  assert.equal(rescued.calls[0].name, TOOL.name);
  assert.equal(rescued.body.status, 'completed');
});

test('R6 HTTP：tool_choice none 只采样一轮，不交客户端宽限', async (t) => {
  const { post } = await fixture(t);
  // codex 客户端才有宽限这条路：head 带上它的 UA，宽限若被交出去，body.end_turn 就是 false。
  const none = await post('r6-http', SEED, [{ text: STEP_TEXT, reason: 'stop' }],
    { tool_choice: 'none' }, { 'user-agent': 'codex_cli_rs/0.160.0' });
  assert.equal(none.rounds, 1, 'tool_choice none 不得自动再采样');
  assert.equal(none.calls.length, 0);
  assert.notEqual(none.body.end_turn, false, 'end_turn:false 就是让客户端再自动来一轮');
  assert.equal(none.body.status, 'completed');
});

test('R6 HTTP：tool_choice none 下等待仍然生效', async (t) => {
  const { post } = await fixture(t);
  const wait = await post('r6-wait', SEED, [{ text: WAIT_TEXT, reason: 'stop' }],
    { tool_choice: 'none' }, { 'user-agent': 'codex_cli_rs/0.160.0' });
  assert.equal(wait.rounds, 1);
  assert.equal(wait.calls.length, 0, '登记了等待点，一个调用都不许发布');
  assert.ok(wait.text.includes('请选择'), `等待点要展示给用户：${JSON.stringify(wait.text)}`);
});

test('R6 tool_choice none 下去重仍生效（判定层：同一观测键不再分派）', () => {
  // 只能在判定层钉：tool_choice:none 时运行时根本不会把上游的工具调用解析进来
  // （arbitrateToolCalls 直接返回 cleaned-only），HTTP 层拿不到可发布的调用，
  // "第二次不许再发"在那里是恒真的——那种断言没有区分力。
  const replayState = dispatchedState('r6_dedupe');
  const replay = decide({ state: replayState, calls: [CALL_B], requestKey: '0:3:0', toolChoiceNone: true });
  assert.equal(replay.action, 'finish');
  assert.equal(replay.reason, 'duplicate_request');
  assert.deepEqual(replay.allowedCalls, []);
});

test('R6 tool_choice none：本批带调用时，措辞与长度分支都不得放行', () => {
  const stepState = stateOf('r6_none_matrix', DECL_STEP);
  for (const facts of [
    { state: stepState, calls: [CALL_B] },
    { state: null, calls: [CALL_B], denyPhrase: true },
    { state: stepState, calls: [CALL_B], finishReason: 'length' },
  ]) {
    const decision = decide({ toolChoiceNone: true, ...facts });
    assert.equal(decision.action, 'finish');
    assert.deepEqual(decision.allowedCalls, [], '任何带调用的 tool_choice:none 分支都必须空列表');
  }
});

test('R6 tool_choice none 不改变非 none 的正常发布与等待优先级', () => {
  const stepState = stateOf('r6_none_control_step', DECL_STEP);
  const waitState = stateOf('r6_none_control_wait', DECL_WAIT);
  assert.equal(decide({ state: stepState, calls: [CALL_B] }).action, 'dispatch');
  assert.equal(decide({ state: waitState, calls: [CALL_B], toolChoiceNone: true }).action, 'wait');
  assert.equal(decide({ state: stepState, calls: [CALL_B], toolChoiceNone: false }).reason, 'has_calls');
});
