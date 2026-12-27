import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';

/**
 * 发布白名单验收（SCHEME-B-COMPLETE-PLAN.md §6 S2）。
 *
 * 钉的是三件事：
 *   1. 每个动作都**显式**给出本批允许发布的调用（allowedCalls 必填），运行时只认它；
 *   2. 闸门按**次数**消费列表（[A,A] 才允许两个同签名调用），不是 includes + seen；
 *   3. 坏列表一律扣留并记白名单里的原因——缺列表不等于没有限制。
 *
 * 计数口径：候选 / 扣留 / 写出都从 stats.buildStats 出口读，和面板同一来源；
 * "零发布"必须能从终态 output、output_item.done 与三种传输上同时看见。
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-turn-allowlist-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');
// 本文件断言的是"续跑开着"时的闸门语义；运维应急开关会盖过磁盘配置，显式清掉。
delete process.env.WB_CONTINUATION_RETRY;
delete process.env.WB_CONTINUATION_NUDGE;

const accounts = await import('../../src/accounts.js');
const pool = await import('../../src/pool.js');
const settings = await import('../../src/api-settings.js');
const stats = await import('../../src/stats.js');
const { startHttpServer } = await import('../../src/http.js');
const { encodeSseEvent } = await import('../../src/sse.js');
const { createUpstreamClient } = await import('../../src/upstream-client.js');
const { createResponsesStore } = await import('../../src/responses-store.js');
const { createResponsesRuntime } = await import('../../src/api-responses.js');
const {
  actionSignature,
  createTurnLedger,
  decideTurn,
  resolveAllowedCalls,
} = await import('../../src/turn/index.ts');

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

const CALL_A = { name: 'read_sample', input: { sample: 'A' } };
const CALL_B = { name: 'read_sample', input: { sample: 'B' } };
const SIG_A = actionSignature(CALL_A);
const SIG_B = actionSignature(CALL_B);

// ---------------------------------------------------------------- 判定层

function ledgerAt(clock = { at: 1_700_000_000_000 }) {
  return { ledger: createTurnLedger({ now: () => clock.at, ttlMs: 60_000, maxNoProgress: 1 }), clock };
}

/** 一次判定：签名与 callInputs 都从同一批调用推出，口径与控制器一致。 */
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

const WORKING = { state: 'working', steps: [], wait: null };
const stepWorking = (label) => ({ state: 'working', steps: [{ id: 's1', label, done: false }], wait: null });
const stepDone = (label) => ({ state: 'working', steps: [{ id: 's1', label, done: true }], wait: null });

/**
 * 覆盖矩阵（验收 12）：每个分支一条入口，凡 withhold === true 的判定，其 reason
 * 必须落在 stats.WITHHOLD_REASONS 里——否则计数会被并进 other，面板上就再也看不出
 * "为什么被拦"。补白名单之前这条必须是红的。
 */
function matrixCases() {
  return [
    {
      label: 'awaiting_choice',
      calls: 1,
      run: () => {
        const { ledger } = ledgerAt();
        const state = ledger.observe('mx_wait', {
          userText: '先读一份，等我选',
          declaration: {
            state: 'wait',
            steps: [],
            wait: { choiceId: 'ab', options: ['A', 'B'], actions: {} },
          },
          inputItemCount: 1,
        });
        return decide({ state, calls: [CALL_A] });
      },
    },
    {
      label: 'pending_choice_unanswered',
      calls: 1,
      run: () => {
        const { ledger } = ledgerAt();
        const conv = 'mx_unanswered';
        ledger.registerChoice(conv, { choiceId: 'ab', options: ['A', 'B'] });
        ledger.observeConversation(conv, { userText: '先读一份，等我选', userIndex: 0 });
        return decide({ state: null, calls: [CALL_A], pendingChoice: ledger.readChoice(conv) });
      },
    },
    {
      label: 'choice_ambiguous',
      calls: 1,
      run: () => {
        const { ledger } = ledgerAt();
        const conv = 'mx_ambiguous';
        ledger.registerChoice(conv, {
          choiceId: 'ab',
          options: ['A', 'B'],
          actions: { A: { tool: 'read_sample', args: { sample: 'A' } } },
        });
        ledger.observeConversation(conv, { userText: '我选 A。', userIndex: 1 });
        const choice = ledger.readChoice(conv);
        choice.confirmed = [];
        choice.ambiguous = true;
        return decide({ state: null, calls: [CALL_A], pendingChoice: choice });
      },
    },
    {
      label: 'no_binding',
      calls: 1,
      run: () => {
        const { ledger } = ledgerAt();
        const conv = 'mx_no_binding';
        ledger.registerChoice(conv, { choiceId: 'ab', options: ['A', 'B'] });
        ledger.observeConversation(conv, { userText: '我选 A。', userIndex: 1 });
        const choice = ledger.readChoice(conv);
        choice.confirmed = [];
        choice.ambiguous = false;
        return decide({ state: null, calls: [CALL_A], pendingChoice: choice });
      },
    },
    {
      label: 'choice_binding_field_mismatch',
      calls: 1,
      run: () => {
        const { ledger } = ledgerAt();
        const conv = 'mx_mismatch';
        ledger.registerChoice(conv, {
          choiceId: 'ab',
          options: ['A', 'B'],
          actions: { A: { tool: 'read_sample', args: { sample: 'A' } }, B: { tool: 'read_sample', args: { sample: 'B' } } },
        });
        ledger.observeConversation(conv, { userText: '我选 B。', userIndex: 1 });
        return decide({ state: null, calls: [CALL_A], pendingChoice: ledger.readChoice(conv), requestKey: '1:3:0' });
      },
    },
    {
      label: 'choice_selected',
      calls: 1,
      run: () => {
        const { ledger } = ledgerAt();
        const conv = 'mx_selected';
        ledger.registerChoice(conv, {
          choiceId: 'ab',
          options: ['A', 'B'],
          actions: { A: { tool: 'read_sample', args: { sample: 'A' } }, B: { tool: 'read_sample', args: { sample: 'B' } } },
        });
        ledger.observeConversation(conv, { userText: '我选 B。', userIndex: 1 });
        return decide({ state: null, calls: [CALL_B], pendingChoice: ledger.readChoice(conv), requestKey: '1:3:0' });
      },
    },
    {
      label: 'duplicate_choice_action',
      calls: 1,
      run: () => {
        const { ledger } = ledgerAt();
        const conv = 'mx_consumed';
        ledger.registerChoice(conv, {
          choiceId: 'ab',
          options: ['A', 'B'],
          actions: { A: { tool: 'read_sample', args: { sample: 'A' } }, B: { tool: 'read_sample', args: { sample: 'B' } } },
        });
        ledger.observeConversation(conv, { userText: '我选 B。', userIndex: 1 });
        ledger.noteChoiceDispatch(conv, [SIG_B]);
        return decide({ state: null, calls: [CALL_B], pendingChoice: ledger.readChoice(conv), requestKey: '1:3:0' });
      },
    },
    {
      label: 'declared_final',
      calls: 1,
      run: () => {
        const { ledger } = ledgerAt();
        const state = ledger.observe('mx_final', {
          userText: '读一份然后收尾',
          declaration: { state: 'final', steps: [], wait: null },
          inputItemCount: 1,
        });
        return decide({ state, calls: [CALL_A] });
      },
    },
    {
      label: 'denied_tripwire',
      calls: 1,
      run: () => decide({ state: null, calls: [CALL_A], denyPhrase: true }),
    },
    {
      label: 'duplicate_request',
      calls: 1,
      run: () => {
        const { ledger } = ledgerAt();
        ledger.observe('mx_replay', { userText: '读一份 A', inputItemCount: 1 });
        ledger.noteDispatch('mx_replay', { calls: [{ signature: SIG_A }], requestKey: '0:1:0' });
        return decide({ state: ledger.read('mx_replay'), calls: [CALL_A], requestKey: '0:1:0' });
      },
    },
    {
      label: 'duplicate_chosen_step',
      calls: 1,
      run: () => {
        const { ledger } = ledgerAt();
        const state = ledger.observe('mx_chosen', { userText: '读一份 A', inputItemCount: 1 });
        state.chosen.add(SIG_A);
        state.dispatchedActions.add(SIG_A);
        return decide({ state, calls: [CALL_A] });
      },
    },
    {
      label: 'choice_gate_budget_spent',
      calls: 1,
      run: () => {
        const { ledger } = ledgerAt();
        const state = ledger.observe('mx_gate', { userText: '读一份 A', inputItemCount: 1 });
        state.choiceGate = true;
        state.dispatchedActions.add(SIG_A);
        state.chosen = new Set();
        return decide({ state, calls: [CALL_A] });
      },
    },
    {
      label: 'step_rescue_exhausted(有调用)',
      calls: 1,
      run: () => {
        const { ledger } = ledgerAt();
        const state = ledger.observe('mx_rescue_calls', { userText: '读一份 A', inputItemCount: 1 });
        return decide({ state, calls: [CALL_A], stepPublishExhausted: true });
      },
    },
    {
      label: 'has_calls',
      calls: 1,
      run: () => {
        const { ledger } = ledgerAt();
        const state = ledger.observe('mx_has_calls', { userText: '读一份 A', inputItemCount: 1 });
        return decide({ state, calls: [CALL_A] });
      },
    },
    {
      label: 'choice_gate_after_delivery',
      calls: 0,
      run: () => {
        const { ledger } = ledgerAt();
        const state = ledger.observe('mx_after_delivery', { userText: '读一份 A', content: '读完了。', inputItemCount: 1 });
        state.choiceGate = true;
        state.delivered = true;
        return decide({ state });
      },
    },
    {
      label: 'envelope_truncated',
      calls: 0,
      run: () => {
        const { ledger } = ledgerAt();
        const state = ledger.observe('mx_truncated', { userText: '读一份 A 没写完', inputItemCount: 1 });
        return decide({ state, envelopeTruncated: true, toolsDeclared: true });
      },
    },
    {
      label: 'no_turn_state',
      calls: 0,
      run: () => decide({ state: null, toolsDeclared: false }),
    },
    {
      label: 'steps_completed',
      calls: 0,
      run: () => {
        const { ledger } = ledgerAt();
        const state = ledger.observe('mx_steps_completed', {
          userText: '读一份 A 并收尾',
          declaration: stepDone('读 sample A'),
          inputItemCount: 1,
        });
        return decide({ state, toolsDeclared: false });
      },
    },
    {
      label: 'pending_steps',
      calls: 0,
      run: () => {
        const { ledger } = ledgerAt();
        const state = ledger.observe('mx_pending_steps', {
          userText: '读一份 A 并收尾',
          declaration: stepWorking('读 sample A'),
          inputItemCount: 1,
        });
        return decide({ state });
      },
    },
    {
      label: 'step_rescue_exhausted(零调用)',
      calls: 0,
      run: () => {
        const { ledger } = ledgerAt();
        const state = ledger.observe('mx_rescue_plain', {
          userText: '读一份 A 并收尾',
          declaration: stepWorking('读 sample A'),
          inputItemCount: 1,
        });
        return decide({ state, stepPublishExhausted: true });
      },
    },
    {
      label: 'auto_rounds_exhausted',
      calls: 0,
      run: () => {
        const { ledger } = ledgerAt();
        const state = ledger.observe('mx_auto_rounds', {
          userText: '读一份 A 并收尾',
          declaration: stepWorking('读 sample A'),
          inputItemCount: 1,
        });
        return decide({ state, autoRoundsExhausted: true });
      },
    },
    {
      label: 'no_progress_exhausted',
      calls: 0,
      run: () => {
        const { ledger } = ledgerAt();
        const state = ledger.observe('mx_no_progress', {
          userText: '读一份 A 并收尾',
          declaration: stepWorking('读 sample A'),
          inputItemCount: 1,
        });
        return decide({ state, rescueEnabled: false });
      },
    },
    {
      label: 'no_pending_steps',
      calls: 0,
      run: () => {
        const { ledger } = ledgerAt();
        const state = ledger.observe('mx_no_pending', { userText: '读一份 A', inputItemCount: 1 });
        return decide({ state, toolsDeclared: false, hadToolProgress: true });
      },
    },
  ];
}

test('验收 12 · 白名单防漂移：凡 withhold === true 的判定，reason 必在 WITHHOLD_REASONS', () => {
  const seenActions = new Set();
  const offenders = [];
  for (const testCase of matrixCases()) {
    const decision = testCase.run();
    seenActions.add(decision.action);
    const expected = testCase.label.split('(')[0];
    assert.equal(decision.reason, expected,
      '矩阵入口必须真的走到对应分支，实际：' + testCase.label + ' -> ' + decision.reason);
    // 派生兼容字段：两者都只能由 allowedCalls 推出，不许有第二份真值。
    assert.deepEqual(decision.keepSignatures, decision.allowedCalls,
      testCase.label + '：keepSignatures 必须恒等于 allowedCalls');
    assert.equal(decision.withhold, decision.allowedCalls.length === 0 && testCase.calls > 0,
      testCase.label + '：withhold 只能由 allowedCalls 与本批调用数推出');
    if (decision.withhold === true && !stats.WITHHOLD_REASONS.includes(decision.reason)) {
      offenders.push(testCase.label + ' -> ' + decision.reason);
    }
  }
  assert.deepEqual(offenders, [],
    '这些扣留原因不在白名单里，计数会被并进 other：' + JSON.stringify(offenders));
  assert.deepEqual([...seenActions].sort(), ['block', 'compat', 'continue', 'dispatch', 'finish', 'wait'],
    '矩阵必须覆盖六种动作，实际：' + JSON.stringify([...seenActions].sort()));
});

// ---------------------------------------------------------------- 六种动作的确切列表

test('dispatch · has_calls：列表就是本批逐条签名，重复按次保留', () => {
  const { ledger } = ledgerAt();
  const state = ledger.observe('t_has_calls', { userText: '读 A 和 B', inputItemCount: 1 });

  const decision = decide({ state, calls: [CALL_A, CALL_B] });
  assert.equal(decision.action, 'dispatch');
  assert.equal(decision.reason, 'has_calls');
  assert.deepEqual(decision.allowedCalls, [SIG_A, SIG_B], '必须是本批逐条签名（顺序与本批一致），不是长度');
  assert.equal(decision.withhold, false);

  const duplicated = decide({ state, calls: [CALL_A, CALL_A] });
  assert.deepEqual(duplicated.allowedCalls, [SIG_A, SIG_A],
    '同一个动作出现两次就是两条候选：列表按次保留，去重会少发一次');
});

test('dispatch · choice_selected：只放行落在所选选项上的那一个签名', () => {
  const { ledger } = ledgerAt();
  const conv = 't_selected';
  ledger.registerChoice(conv, {
    choiceId: 'ab',
    options: ['A', 'B'],
    actions: { A: { tool: 'read_sample', args: { sample: 'A' } }, B: { tool: 'read_sample', args: { sample: 'B' } } },
  });
  ledger.observeConversation(conv, { userText: '我选 B。', userIndex: 1 });

  const decision = decide({
    state: null,
    calls: [CALL_B, CALL_A],
    pendingChoice: ledger.readChoice(conv),
    requestKey: '1:3:0',
  });
  assert.equal(decision.action, 'dispatch');
  assert.equal(decision.reason, 'choice_selected');
  assert.deepEqual(decision.allowedCalls, [SIG_B], '混在同一批里的 A 不在列表里：一条确认只放行一个动作');
  assert.equal(decision.withhold, false);
});

test('continue / wait / block / compat：一律空列表，一个调用都不许发布', () => {
  const { ledger } = ledgerAt();
  const waiting = ledger.observe('t_wait_state', {
    userText: '先读一份，等我选',
    declaration: { state: 'wait', steps: [], wait: { choiceId: 'ab', options: ['A', 'B'], actions: {} } },
    inputItemCount: 1,
  });
  const pendingStep = ledger.observe('t_pending_step', {
    userText: '读一份 A 并收尾',
    declaration: stepWorking('读 sample A'),
    inputItemCount: 1,
  });
  // 截断续跑要求无进展预算还没用完：没有可信状态时 noProgress 是无穷大，判据不成立。
  const truncatedState = ledger.observe('t_truncated', { userText: '读一份 A 没写完', inputItemCount: 1 });

  const cases = [
    ['wait/awaiting_choice', decide({ state: waiting, calls: [CALL_A] }), 'wait', 'awaiting_choice'],
    ['continue/pending_steps', decide({ state: pendingStep }), 'continue', 'pending_steps'],
    ['continue/envelope_truncated', decide({ state: truncatedState, envelopeTruncated: true, toolsDeclared: true }), 'continue', 'envelope_truncated'],
    ['compat/no_turn_state', decide({ state: null, toolsDeclared: false }), 'compat', 'no_turn_state'],
    ['block/step_rescue_exhausted', decide({ state: pendingStep, stepPublishExhausted: true }), 'block', 'step_rescue_exhausted'],
    ['block/auto_rounds_exhausted', decide({ state: pendingStep, autoRoundsExhausted: true }), 'block', 'auto_rounds_exhausted'],
    ['block/no_progress_exhausted', decide({ state: pendingStep, rescueEnabled: false }), 'block', 'no_progress_exhausted'],
  ];
  for (const [label, decision, action, reason] of cases) {
    assert.equal(decision.action, action, label + '：动作不对，实际 ' + decision.action);
    assert.equal(decision.reason, reason, label + '：原因不对，实际 ' + decision.reason);
    assert.deepEqual(decision.allowedCalls, [], label + '：这类动作必须显式给出空列表');
  }
  // 有调用可扣时 withhold 必须为真（既有断言读的是它），没有调用时不许谎报扣留。
  assert.equal(cases[0][1].withhold, true);
  assert.equal(cases[4][1].withhold, false, '零调用的耗尽不是一次扣留');
});

test('finish · 完成声明与调用同批（declared_final）：零发布并说明冲突', () => {
  const { ledger } = ledgerAt();
  const state = ledger.observe('t_declared_final', {
    userText: '读一份然后收尾',
    declaration: { state: 'final', steps: [], wait: null },
    inputItemCount: 1,
  });

  const conflict = decide({ state, calls: [CALL_A, CALL_B] });
  assert.equal(conflict.action, 'finish');
  assert.equal(conflict.reason, 'declared_final');
  assert.deepEqual(conflict.allowedCalls, [], '声明与调用冲突时不替用户执行任何一个');
  assert.equal(conflict.withhold, true);
  assert.match(conflict.choiceNote || '', /冲突/, '必须说明冲突，而不是静默丢弃调用');
  assert.match(conflict.choiceNote || '', /2/, '说明里要点出这一批有几个调用');

  const plain = decide({ state });
  assert.deepEqual(plain.allowedCalls, [], '没有调用的收尾同样是空列表');
  assert.equal(plain.withhold, false, '没有调用可扣时 withhold 不得为真');
  assert.equal(plain.choiceNote, undefined, '没有冲突就不该贴说明');
});

test('finish · 完成措辞与调用同批（denied_tripwire）：本批全部发布，措辞无权吞掉调用', () => {
  const denied = decide({ state: null, calls: [CALL_A, CALL_B], denyPhrase: true });
  assert.equal(denied.action, 'finish');
  assert.equal(denied.reason, 'denied_tripwire');
  assert.deepEqual(denied.allowedCalls, [SIG_A, SIG_B],
    '措辞只能否决续跑：它必须把本批全部候选显式交出去，而不是让闸门把它们当未授权扣掉');
  assert.equal(denied.withhold, false);

  const deniedNoCalls = decide({ state: null, denyPhrase: true });
  assert.deepEqual(deniedNoCalls.allowedCalls, [], '没有调用时列表就是空的');
});

test('finish · 其余收尾分支一律零发布', () => {
  const { ledger } = ledgerAt();
  const conv = 't_consumed_finish';
  ledger.registerChoice(conv, {
    choiceId: 'ab',
    options: ['A', 'B'],
    actions: { A: { tool: 'read_sample', args: { sample: 'A' } }, B: { tool: 'read_sample', args: { sample: 'B' } } },
  });
  ledger.observeConversation(conv, { userText: '我选 B。', userIndex: 1 });
  ledger.noteChoiceDispatch(conv, [SIG_B]);
  const consumed = decide({ state: null, calls: [CALL_B], pendingChoice: ledger.readChoice(conv), requestKey: '1:3:0' });

  const replayState = ledger.observe('t_replay_finish', { userText: '读一份 A', inputItemCount: 1 });
  ledger.noteDispatch('t_replay_finish', { calls: [{ signature: SIG_A }], requestKey: '0:1:0' });
  const replay = decide({ state: ledger.read('t_replay_finish'), calls: [CALL_A], requestKey: '0:1:0' });
  void replayState;

  const chosenState = ledger.observe('t_chosen_finish', { userText: '读一份 A', inputItemCount: 1 });
  chosenState.chosen.add(SIG_A);
  chosenState.dispatchedActions.add(SIG_A);
  const chosen = decide({ state: chosenState, calls: [CALL_A] });

  const completed = ledger.observe('t_steps_completed', {
    userText: '读一份 A 并收尾',
    declaration: stepDone('读 sample A'),
    inputItemCount: 1,
  });
  const stepsCompleted = decide({ state: completed, toolsDeclared: false });

  const noPendingState = ledger.observe('t_no_pending_finish', { userText: '读一份 A', inputItemCount: 1 });
  const noPending = decide({ state: noPendingState, toolsDeclared: false, hadToolProgress: true });

  const answeredOnly = decide({ state: null, pendingChoice: ledger.readChoice('t_absent_choice') });
  void answeredOnly;

  const deliveredState = ledger.observe('t_delivered_finish', { userText: '读一份 A', content: '读完了。', inputItemCount: 1 });
  deliveredState.choiceGate = true;
  deliveredState.delivered = true;
  const afterDelivery = decide({ state: deliveredState });

  const cases = [
    ['finish/duplicate_choice_action', consumed, 'duplicate_choice_action'],
    ['finish/duplicate_request', replay, 'duplicate_request'],
    ['finish/duplicate_chosen_step', chosen, 'duplicate_chosen_step'],
    ['finish/steps_completed', stepsCompleted, 'steps_completed'],
    ['finish/no_pending_steps', noPending, 'no_pending_steps'],
    ['wait/choice_gate_after_delivery', afterDelivery, 'choice_gate_after_delivery'],
  ];
  for (const [label, decision, reason] of cases) {
    assert.equal(decision.reason, reason, label + '：原因不对，实际 ' + decision.reason);
    assert.deepEqual(decision.allowedCalls, [], label + '：收尾分支必须显式给出空列表');
  }
});

// ---------------------------------------------------------------- 闸门本身

test('按次消费：列表里两个 A 放行两个同签名调用，只有一个 A 只放行一个', () => {
  const both = resolveAllowedCalls({
    allowedCalls: [SIG_A, SIG_A],
    candidates: [SIG_A, SIG_A],
    emptyReason: 'never_used',
    action: 'dispatch',
  });
  assert.deepEqual(both, { keep: [0, 1], dropped: [], reason: null },
    '同一签名在列表里出现两次就是两次配额：两个候选都要放行');

  const single = resolveAllowedCalls({
    allowedCalls: [SIG_A],
    candidates: [SIG_A, SIG_A],
    emptyReason: 'never_used',
    action: 'dispatch',
  });
  assert.deepEqual(single.keep, [0], '配额只有一个：只放行第一个同签名候选');
  assert.deepEqual(single.dropped, [1]);
  assert.equal(single.reason, 'allowed_calls_excess', '列表不够用时必须有可计数的原因');

  // 顺序无关：列表是许可集合，候选顺序才是发布顺序。
  const ordered = resolveAllowedCalls({
    allowedCalls: [SIG_B, SIG_A],
    candidates: [SIG_A, SIG_B],
    emptyReason: 'never_used',
    action: 'dispatch',
  });
  assert.deepEqual(ordered.keep, [0, 1], '放行下标必须按本批候顺序给出');

  const held = resolveAllowedCalls({
    allowedCalls: [],
    candidates: [SIG_A, SIG_A],
    emptyReason: 'awaiting_choice',
    action: 'wait',
  });
  assert.deepEqual(held, { keep: [], dropped: [0, 1], reason: 'awaiting_choice' },
    '合法的空列表：全部扣留，原因照抄判定的 reason');
});

test('边界四种坏输入：零发布 + 记原因 + 不抛错（不许回落到缺省放行）', () => {
  const candidates = [SIG_A, SIG_B];
  const cases = [
    ['missing', undefined, 'allowed_calls_missing'],
    ['not_array', SIG_A, 'allowed_calls_not_array'],
    ['not_string', [SIG_A, 42], 'allowed_calls_not_string'],
    ['unknown_signature', [SIG_A, 'bash\u0000{"command":"rm -rf x"}'], 'allowed_calls_unknown_signature'],
  ];
  for (const [label, allowedCalls, reason] of cases) {
    let outcome;
    assert.doesNotThrow(() => {
      outcome = resolveAllowedCalls({ allowedCalls, candidates, emptyReason: 'never_used', action: 'dispatch' });
    }, label + '：坏输入不许抛错（抛错会把一次交付变成 500）');
    assert.deepEqual(outcome.keep, [], label + '：坏输入必须零发布');
    assert.deepEqual(outcome.dropped, [0, 1], label + '：两个候选都要扣留');
    assert.equal(outcome.reason, reason, label + '：原因口径不对');
    assert.ok(stats.WITHHOLD_REASONS.includes(reason), label + '：原因必须在白名单里，实际 ' + reason);
    assert.equal(stats.withholdReasonKey(reason), reason, label + '：不许被并进 other');
  }
  // 空数组与 null 都按"缺失"处理：缺列表不等于没有限制。
  assert.equal(resolveAllowedCalls({ allowedCalls: null, candidates, emptyReason: 'x' }).reason,
    'allowed_calls_missing');
  // dispatch 却列不出任何候选：自相矛盾，单独一条原因。
  assert.equal(resolveAllowedCalls({
    allowedCalls: [], candidates: [SIG_A], emptyReason: 'has_calls', action: 'dispatch',
  }).reason, 'allowed_calls_empty_on_dispatch');
});

// ---------------------------------------------------------------- fixtures（真实 HTTP / WS）

function createAccount(name) {
  accounts.ensureAccount(name);
  const dir = accounts.accountAuthDir(name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.info'), JSON.stringify({
    account: { uid: 'uid-' + name },
    auth: { accessToken: 'offline-access', expiresAt: Math.floor((Date.now() + 3600000) / 1000) },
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
  createAccount('turn-allowlist');
  for (const name of Object.keys(pool.loadPool().accounts)) {
    pool.updateAccount(name, { enabled: name === 'turn-allowlist', maxConcurrency: 1 });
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

  return { baseUrl: 'http://127.0.0.1:' + bridge.port, bridge };
}

function continuationNow() {
  return stats.buildStats(pool.loadPool(), 'today').continuation;
}

function deltaCount(before, after, key) {
  return after[key] - before[key];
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

/**
 * SSE 帧是扁平的（encodeSseEvent 把 event.data 直接写进 data: 行），WS 帧是
 * { type, data } 包一层的。三种传输必须用同一套判据，所以这里只看 payload。
 */
function payloadOf(frame) {
  return frame?.data && typeof frame.data === 'object' ? frame.data : frame;
}

function terminalOf(frames) {
  for (let index = frames.length - 1; index >= 0; index -= 1) {
    const frame = frames[index];
    if (!TERMINAL_EVENTS.has(frame?.type)) continue;
    return payloadOf(frame).response || null;
  }
  return null;
}

function outputCalls(response) {
  return (response?.output || []).filter((item) => item?.type === 'function_call');
}

function doneCalls(frames) {
  return frames.filter((frame) => frame?.type === 'response.output_item.done'
    && payloadOf(frame).item?.type === 'function_call');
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

async function postResponses(baseUrl, body, { sessionId } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (sessionId) headers.session_id = sessionId;
  const response = await fetch(baseUrl + '/v1/responses', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return { status: response.status, raw: await response.text() };
}

function waitFor(predicate, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      let value;
      try { value = predicate(); } catch (error) { reject(error); return; }
      if (value) { resolve(value); return; }
      if (Date.now() - started > timeoutMs) { reject(new Error('waitFor timeout')); return; }
      setTimeout(tick, 10);
    };
    tick();
  });
}

const FINAL_DECL = '<!--wb-turn ' + JSON.stringify({ state: 'final', steps: [] }) + '-->';

test('E2E 三种传输：declared_final 与调用同批 → 终态与 output_item.done 都不含该调用', async (t) => {
  const rec = makeRecorder();
  const { baseUrl, bridge } = await fixture(t, rec.handler(({ res }) => {
    upstreamCalls(res, [{ id: 'call_conflict', name: 'read_sample', args: { sample: 'A' } }], {
      text: '读完啦，全部结束。' + FINAL_DECL,
    });
  }));

  const before = continuationNow();
  const body = { model: MODEL, tools: TOOLS, input: '读一份 A，然后告诉我结论。' };

  // 1) JSON（非流式）
  const json = await postResponses(baseUrl, body, { sessionId: 'sess-allow-json' });
  assert.equal(json.status, 200);
  const jsonBody = JSON.parse(json.raw);
  assert.deepEqual(outputCalls(jsonBody), [], 'JSON 终态不得含被扣留的调用');
  assert.match(outputText(jsonBody), /冲突/, 'JSON 终态必须说明冲突');

  // 2) SSE
  const sse = await postResponses(baseUrl, { ...body, stream: true }, { sessionId: 'sess-allow-sse' });
  assert.equal(sse.status, 200);
  const sseFrames = parseDataFrames(sse.raw);
  assert.deepEqual(outputCalls(terminalOf(sseFrames)), [], 'SSE 终态不得含被扣留的调用');
  assert.deepEqual(doneCalls(sseFrames), [], 'output_item.done 也不能先发后删');
  assert.match(outputText(terminalOf(sseFrames)), /冲突/);

  // 3) WS
  const ws = new WebSocket('ws://127.0.0.1:' + bridge.port + '/v1/responses');
  const wsEvents = [];
  ws.on('message', (raw) => wsEvents.push(JSON.parse(raw.toString())));
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'response.create', model: MODEL, tools: TOOLS, input: '读一份 A，然后告诉我结论。' }));
  const wsTerminal = await waitFor(() => terminalOf(wsEvents)).catch((error) => {
    throw new Error(error.message + ' events=' + JSON.stringify(wsEvents.map((event) => event.type)));
  });
  ws.close();
  assert.deepEqual(outputCalls(wsTerminal), [], 'WS 终态不得含被扣留的调用');
  assert.deepEqual(doneCalls(wsEvents), [], 'WS 的 output_item.done 与终态一致');
  assert.match(outputText(wsTerminal), /冲突/);

  const after = continuationNow();
  assert.equal(deltaCount(before, after, 'candidate'), 3, '三次请求各有一个候选进闸门');
  assert.equal(deltaCount(before, after, 'withheld'), 3, '三次请求的调用都被扣留');
  assert.equal(deltaCount(before, after, 'written'), 0, '被扣留的调用不算写出');
  assert.equal(
    (after.withholdReasons.declared_final || 0) - (before.withholdReasons.declared_final || 0),
    3,
    '扣留原因必须记在 declared_final 桶里，实际 ' + JSON.stringify(after.withholdReasons),
  );
});

test('E2E denied_tripwire：完成措辞与两个同签名调用同批 → 两个都发布（按次消费，不去重）', async (t) => {
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res }) => {
    // 措辞在宣布完成，但同一批里有两个动作相同的调用：措辞没有权力丢弃它们。
    upstreamCalls(res, [
      { id: 'call_dup_1', name: 'read_sample', args: { sample: 'A' } },
      { id: 'call_dup_2', name: 'read_sample', args: { sample: 'A' } },
    ], { text: '全部完成。' });
  }));

  const before = continuationNow();
  const { status, raw } = await postResponses(baseUrl, {
    model: MODEL,
    tools: TOOLS,
    stream: true,
    input: '把 sample A 读两遍。',
  }, { sessionId: 'sess-allow-denied' });
  assert.equal(status, 200);
  const frames = parseDataFrames(raw);
  const calls = outputCalls(terminalOf(frames));
  assert.equal(calls.length, 2, '两个同签名调用都必须发布，实际 ' + JSON.stringify(calls.map((call) => call.call_id)));
  assert.deepEqual(calls.map((call) => call.call_id), ['call_dup_1', 'call_dup_2'], '发布顺序就是本批顺序');
  assert.equal(doneCalls(frames).length, 2, 'output_item.done 必须与终态一致');

  const after = continuationNow();
  assert.equal(deltaCount(before, after, 'withheld'), 0, '全部发布时不许记扣留');
  assert.equal(deltaCount(before, after, 'written'), 2);
});

test('E2E 选择点混入多余调用：只发布确认的那一个，并记 allowed_calls_excess', async (t) => {
  const WAIT_DECL = '<!--wb-turn ' + JSON.stringify({
    state: 'wait',
    choice: 'ab',
    options: ['A', 'B'],
    actions: {
      A: { tool: 'read_sample', args: { sample: 'A' } },
      B: { tool: 'read_sample', args: { sample: 'B' } },
    },
  }) + '-->';
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res, round }) => {
    if (round === 1) {
      upstreamText(res, '方案 A：补进 Python 端口。方案 B：留在 JS 端口。' + WAIT_DECL);
      return;
    }
    // 用户选了 B，上游却把 B 和 A 一起发回来：只有 B 在用户批准的列表里。
    upstreamCalls(res, [
      { id: 'call_b_' + round, name: 'read_sample', args: { sample: 'B' } },
      { id: 'call_a_' + round, name: 'read_sample', args: { sample: 'A' } },
    ]);
  }));

  const sessionId = 'sess-allow-excess';
  const seed = [
    { role: 'user', content: '先读 sample A，然后把 A/B 两种方案列出来，等我选。' },
    { type: 'function_call', call_id: 'call_seed', name: 'read_sample', arguments: '{"sample":"A"}' },
    { type: 'function_call_output', call_id: 'call_seed', output: 'frame_score=12' },
  ];
  const established = await postResponses(baseUrl, { model: MODEL, tools: TOOLS, stream: true, input: seed }, { sessionId });
  assert.deepEqual(outputCalls(terminalOf(parseDataFrames(established.raw))), [], '建立等待点这一轮零发布');

  const before = continuationNow();
  const selected = await postResponses(baseUrl, {
    model: MODEL,
    tools: TOOLS,
    stream: true,
    input: [...seed, { role: 'assistant', content: '方案 A：补进 Python 端口。方案 B：留在 JS 端口。' },
      { role: 'user', content: '我选 B。' }],
  }, { sessionId });
  const frames = parseDataFrames(selected.raw);
  const calls = outputCalls(terminalOf(frames));
  assert.deepEqual(calls.map((call) => call.name + ':' + call.arguments), ['read_sample:{"sample":"B"}'],
    '只发布用户确认的那一个调用，实际 ' + JSON.stringify(calls));
  assert.equal(doneCalls(frames).length, 1, 'output_item.done 与终态一致');

  const after = continuationNow();
  assert.equal(deltaCount(before, after, 'candidate'), 2, '两个候选都进过闸门');
  assert.equal(deltaCount(before, after, 'withheld'), 1, '只有没被确认的那一个被扣留');
  assert.equal(deltaCount(before, after, 'reserved'), 1, '列表比候选窄时记一次预留');
  assert.equal(deltaCount(before, after, 'written'), 1);
  assert.equal(
    (after.withholdReasons.allowed_calls_excess || 0) - (before.withholdReasons.allowed_calls_excess || 0),
    1,
    '原因必须是 allowed_calls_excess，实际 ' + JSON.stringify(after.withholdReasons),
  );
});

test('E2E 同一确认动作同批两份：只发布一个（列表里只有一个 A）', async (t) => {
  const WAIT_DECL = '<!--wb-turn ' + JSON.stringify({
    state: 'wait',
    choice: 'ab',
    options: ['A', 'B'],
    actions: {
      A: { tool: 'read_sample', args: { sample: 'A' } },
      B: { tool: 'read_sample', args: { sample: 'B' } },
    },
  }) + '-->';
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res, round }) => {
    if (round === 1) {
      upstreamText(res, '方案 A：补进 Python 端口。方案 B：留在 JS 端口。' + WAIT_DECL);
      return;
    }
    upstreamCalls(res, [
      { id: 'call_b_1_' + round, name: 'read_sample', args: { sample: 'B' } },
      { id: 'call_b_2_' + round, name: 'read_sample', args: { sample: 'B' } },
    ]);
  }));

  const sessionId = 'sess-allow-one';
  const seed = [
    { role: 'user', content: '先读 sample A，然后把 A/B 两种方案列出来，等我选。' },
    { type: 'function_call', call_id: 'call_seed', name: 'read_sample', arguments: '{"sample":"A"}' },
    { type: 'function_call_output', call_id: 'call_seed', output: 'frame_score=12' },
  ];
  await postResponses(baseUrl, { model: MODEL, tools: TOOLS, stream: true, input: seed }, { sessionId });

  const before = continuationNow();
  const selected = await postResponses(baseUrl, {
    model: MODEL,
    tools: TOOLS,
    stream: true,
    input: [...seed, { role: 'assistant', content: '方案 A：补进 Python 端口。方案 B：留在 JS 端口。' },
      { role: 'user', content: '我选 B。' }],
  }, { sessionId });
  const frames = parseDataFrames(selected.raw);
  assert.equal(outputCalls(terminalOf(frames)).length, 1, '一条确认只对应一个调用，另一份同签名候选不得发布');
  assert.equal(doneCalls(frames).length, 1);

  const after = continuationNow();
  assert.equal(deltaCount(before, after, 'withheld'), 1, '第二份同签名候选被配额挡住');
  assert.equal(deltaCount(before, after, 'written'), 1);
});

test('E2E 并发同父（同一请求体并发两次）：只发布一次', async (t) => {
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res }) => {
    upstreamCalls(res, [{ id: 'call_concurrent_' + rec.seen.length, name: 'read_sample', args: { sample: 'B' } }]);
  }));

  // 号池默认一次性放一个请求（第二个会 503），这里放开到 2 才测得到回合层。
  pool.updateAccount('turn-allowlist', { maxConcurrency: 2 });
  const body = { model: MODEL, tools: TOOLS, stream: true, input: '并发读一份 sample B。' };
  // 两次请求共用同一个会话与同一个请求体 → 同一个观测键（dispatchedByRequest 的键）。
  const [first, second] = await Promise.all([
    postResponses(baseUrl, body, { sessionId: 'sess-allow-concurrent' }),
    postResponses(baseUrl, body, { sessionId: 'sess-allow-concurrent' }),
  ]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const published = [first, second]
    .flatMap((item) => outputCalls(terminalOf(parseDataFrames(item.raw))));
  assert.equal(published.length, 1,
    '同一个请求状态并发两次也只能发布一次，实际 ' + JSON.stringify(published.map((call) => call.call_id)));
});

test('E2E 重放同一请求体：第二次零发布（dispatchedByRequest 语义不变）', async (t) => {
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res }) => {
    upstreamCalls(res, [{ id: 'call_replay', name: 'read_sample', args: { sample: 'B' } }]);
  }));

  const body = { model: MODEL, tools: TOOLS, stream: true, input: '读一份 sample B。' };
  const first = await postResponses(baseUrl, body, { sessionId: 'sess-allow-replay' });
  const firstCalls = outputCalls(terminalOf(parseDataFrames(first.raw)));
  assert.equal(firstCalls.length, 1, '首次请求必须真的发布这个调用');

  const before = continuationNow();
  const replay = await postResponses(baseUrl, body, { sessionId: 'sess-allow-replay' });
  const replayFrames = parseDataFrames(replay.raw);
  assert.equal(replay.status, 200, '重放必须仍然被接受');
  assert.deepEqual(outputCalls(terminalOf(replayFrames)), [], '重放零发布');
  assert.deepEqual(doneCalls(replayFrames), [], '重放不得宣告任何可执行事件');

  const after = continuationNow();
  assert.equal(deltaCount(before, after, 'withheld'), 1, '重放的候选被闸门扣留');
  assert.equal(deltaCount(before, after, 'written'), 0);
  assert.equal(deltaCount(before, after, 'reserved'), 0, '空列表不是一次"列表更窄"的预留');
});
