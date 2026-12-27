import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 回执分类与步骤归属（S1c-1）。
 *
 * 断言口径：进展只能由「**新的** + 能对应上桥接**自己分派过**的调用 + 结构上不表示失败」
 * 的回执提供，并且只落到它对应的**那一步**上。直接驱动回合域（controller / ledger），
 * 不经过 HTTP：这里验的是判据本身，不是协议字段。每一条用例都对应一条"无限续杯"或
 * "按数量推步骤"的具体错法。
 */

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-turn-progress-'));
process.env.WB_BRIDGE_HOME = home;
delete process.env.WB_CONTINUATION_RETRY;
delete process.env.WB_CONTINUATION_NUDGE;

const {
  callSignature,
  classifyToolReceipt,
  createTurnController,
  createTurnLedger,
  turnToolRoundTrips,
} = await import('../../src/turn/index.ts');

const SCOPE = 'session:progress';
const user = (text) => ({ role: 'user', content: text });
const call = (id, sample) => ({
  type: 'function_call',
  call_id: id,
  name: 'read_sample',
  arguments: JSON.stringify({ sample }),
});
const output = (id, value, extra = {}) => ({ type: 'function_call_output', call_id: id, output: value, ...extra });
/** 模型声明待办：步骤 id 按位置给 S1..Sn（台账也按位置沿用首次登记的 id）。 */
const declaration = (...labels) => '现在读取。<!--wb-turn ' + JSON.stringify({
  state: 'working',
  steps: labels.map((label, index) => ({ id: 'S' + (index + 1), label })),
}) + '-->';
/** 一次真正的下发：签名是动作身份，call_id 是回执要能对应回来的那一个。 */
const publish = (callId, sample) => ({
  signature: callSignature({ name: 'read_sample', input: { sample } }),
  callId,
});

function open(controller, input, scope = SCOPE) {
  return controller.begin({ body: { input: [...input] }, scope });
}

function stateOf(ledger, round) {
  return ledger.read(round.turn.key);
}

// ---------------------------------------------------------------- 1. 分类是纯函数

test('分类只认结构化标记：四种失败标记各判 failed', () => {
  const receipt = (value, extra = {}) => ({ type: 'function_call_output', call_id: 'call_x', output: value, ...extra });
  for (const item of [
    receipt('done', { is_error: true }),
    receipt({ ok: false }),
    receipt({ success: false }),
    receipt({ error: 'sample B unavailable' }),
  ]) {
    assert.deepEqual(classifyToolReceipt(item), { callId: 'call_x', kind: 'failed' }, JSON.stringify(item));
  }
  // 空白错误信息等于"没有错误信息"：不许因为一个空格就把成功判成失败。
  assert.deepEqual(classifyToolReceipt(receipt({ error: '   ' })), { callId: 'call_x', kind: 'received' });
});

test('正文里出现 ERROR 字样但结构正常 → received（禁止匹配正文）', () => {
  const receipt = (value) => ({ type: 'function_call_output', call_id: 'call_x', output: value });
  assert.deepEqual(classifyToolReceipt(receipt('ERROR: sample B unavailable')), { callId: 'call_x', kind: 'received' });
  assert.deepEqual(classifyToolReceipt(receipt({ text: 'ERROR not found', code: 0 })), { callId: 'call_x', kind: 'received' });
});

test('缺 call_id 或形状不认识 → unknown：看不懂时不许猜成功', () => {
  assert.deepEqual(classifyToolReceipt({ type: 'function_call_output', output: 'ok' }), { callId: '', kind: 'unknown' });
  assert.deepEqual(classifyToolReceipt({ type: 'function_call_output', call_id: '  ', output: 'ok' }), { callId: '', kind: 'unknown' });
  assert.deepEqual(classifyToolReceipt({ type: 'message', call_id: 'call_x', output: 'ok' }), { callId: '', kind: 'unknown' });
  assert.deepEqual(classifyToolReceipt(null), { callId: '', kind: 'unknown' });
});

test('一批回执同时给出分类与计数口径：缺 ID 的回执只留下分类', () => {
  const { completedIds, receipts } = turnToolRoundTrips({
    input: [
      user('读两份样本并比较。'),
      output('call_a', 'sample A', { is_error: true }),
      { type: 'function_call_output', output: { ok: false } },
    ],
  }, 0);
  assert.deepEqual(completedIds, ['call_a']);
  assert.deepEqual(receipts, [{ callId: 'call_a', kind: 'failed' }, { callId: '', kind: 'unknown' }]);
});

// ---------------------------------------------------------------- 2. 未匹配不推进

test('客户端自带的历史回执匹配不上分派记录：一步都不完成，noProgress 继续增长', () => {
  const ledger = createTurnLedger({});
  const controller = createTurnController({ ledger });
  const history = [user('读两份样本并比较。'), call('call_history', 'A'), output('call_history', 'sample A')];

  let round = open(controller, history);
  const first = round.observe({ content: declaration('读样本 A', '读样本 B') }).state;
  assert.deepEqual(first.steps.map((step) => step.done), [false, false], '历史回执不得让任何一步完成');
  assert.equal(first.progressCredited.size, 0, '未匹配回执不得写进 credited');
  assert.equal(first.noProgress, 1, '未匹配回执也不刷新额度');
  assert.equal(first.dispatchRecords.size, 0, '历史回执不进分派记录');

  const grown = [...history, { role: 'assistant', content: '我已经读完 A。' }];
  round = open(controller, grown);
  const second = round.observe({ content: declaration('读样本 A', '读样本 B') }).state;
  assert.equal(second.noProgress, 2, '换一个观测键后额度继续被消耗');
  assert.equal(second.stepsDone, 0);
  assert.deepEqual(second.steps.map((step) => step.done), [false, false]);
});

// ---------------------------------------------------------------- 3/4. 去重与身份

test('同一 call_id 在一批里出现两次：credited 只加 1、步骤只推进 1 次', () => {
  const ledger = createTurnLedger({});
  const controller = createTurnController({ ledger });
  const input = [user('读两份样本并比较。')];

  let round = open(controller, input);
  round.observe({ content: declaration('读样本 A', '读样本 B') });
  round.noteDispatch([publish('call_dup', 'A')]);

  input.push(call('call_dup', 'A'), output('call_dup', 'sample A'), output('call_dup', 'sample A'));
  round = open(controller, input);
  const state = round.observe({ content: declaration('读样本 A', '读样本 B') }).state;

  assert.deepEqual([...state.progressCredited], ['call_dup'], '一条回执被复制成两条也只记一次');
  assert.equal(state.stepsDone, 1);
  assert.deepEqual(state.steps.map((step) => step.done), [true, false], '复制出来的第二条不许把下一步也推开');
});

test('等长的两个不同回执各算各的；同一 call_id 换了内容只算一次', () => {
  const ledger = createTurnLedger({});
  const controller = createTurnController({ ledger });
  const input = [user('读两份样本并比较。')];

  let round = open(controller, input);
  round.observe({ content: declaration('读样本 A', '读样本 B') });
  round.noteDispatch([publish('call_a', 'A'), publish('call_b', 'B')]);

  // 两份内容等长：长度不是身份，call_id 才是。
  input.push(call('call_a', 'A'), output('call_a', 'sample OK'), call('call_b', 'B'), output('call_b', 'sample NG'));
  round = open(controller, input);
  const both = round.observe({ content: declaration('读样本 A', '读样本 B') }).state;
  assert.equal(both.progressCredited.size, 2, '两个不同的 call_id 各算一份进展');
  assert.equal(both.stepsDone, 1, '它们属于同一次发布 → 只完成那一步');

  // 同一个 call_id 再来一条不同内容：不是新进展。
  const replayed = [...input, { role: 'assistant', content: '我读完了。' }, output('call_a', 'sample OK?')];
  round = open(controller, replayed);
  const again = round.observe({ content: declaration('读样本 A', '读样本 B') }).state;
  assert.equal(again.progressCredited.size, 2, '同一 call_id 的新内容不再计入');
  assert.equal(again.stepsDone, 1);
});

// ---------------------------------------------------------------- 5. 多工具一步

test('一步分派两个调用：两条成功回执都回来该步只完成一次，第二步仍待办', () => {
  const ledger = createTurnLedger({});
  const controller = createTurnController({ ledger });
  const input = [user('读两份样本并比较。')];

  let round = open(controller, input);
  round.observe({ content: declaration('读样本 A', '读样本 B') });
  round.noteDispatch([publish('call_a', 'A'), publish('call_b', 'B')]);

  const records = stateOf(ledger, round).dispatchRecords;
  assert.equal(records.get('call_a').stepId, 'S1');
  assert.equal(records.get('call_b').stepId, 'S1', '同一次发布里的两个调用属于同一步');
  assert.equal(records.get('call_a').attempt, 1);
  assert.equal(records.get('call_b').attempt, 1);

  input.push(call('call_a', 'A'), output('call_a', 'sample A'), call('call_b', 'B'), output('call_b', 'sample B'));
  round = open(controller, input);
  const state = round.observe({ content: declaration('读样本 A', '读样本 B') }).state;
  assert.deepEqual(state.steps.map((step) => step.done), [true, false], '第二步不许被同一步的第二条回执推开');
  assert.equal(state.stepsDone, 1);
  assert.equal(state.stepAttempts.get('S1'), 1, '一次发布里的多个调用只算一次分派');
});

// ---------------------------------------------------------------- 6. 失败回执

test('matched 但 kind=failed 的回执：不写 credited、不推进、额度不归零', () => {
  const ledger = createTurnLedger({});
  const controller = createTurnController({ ledger });
  const input = [user('读两份样本并比较。')];

  let round = open(controller, input);
  const before = round.observe({ content: declaration('读样本 B') }).state;
  round.noteDispatch([publish('call_fail', 'B')]);

  input.push(call('call_fail', 'B'), output('call_fail', 'ERROR: sample B unavailable', { is_error: true }));
  round = open(controller, input);
  const after = round.observe({ content: declaration('读样本 B') }).state;

  assert.equal(after.dispatchRecords.has('call_fail'), true, '这一次发布本身是可匹配的');
  assert.equal(after.progressCredited.size, 0, '失败回执不是进展');
  assert.equal(after.stepsDone, 0);
  assert.deepEqual(after.steps.map((step) => step.done), [false]);
  assert.equal(after.noProgress, before.noProgress + 1, '失败回执不得把额度清零');
});

// ---------------------------------------------------------------- 7. 四步顺利完成

test('四步顺利完成：四次分派四条成功回执，stepsDone=4，每步 attempt 各 1', () => {
  const ledger = createTurnLedger({});
  const controller = createTurnController({ ledger });
  const labels = ['读样本 A', '读样本 B', '比较 A/B', '写出结论'];
  const input = [user('按顺序读两份样本并比较。')];

  let round = open(controller, input);
  round.observe({ content: declaration(...labels) });
  for (let index = 0; index < labels.length; index += 1) {
    const callId = 'call_' + index;
    round.noteDispatch([publish(callId, String(index))]);
    input.push(call(callId, String(index)), output(callId, 'sample ' + index));
    round = open(controller, input);
    round.observe({ content: declaration(...labels) });
  }

  const state = stateOf(ledger, round);
  assert.deepEqual(state.steps.map((step) => step.done), [true, true, true, true]);
  assert.equal(state.stepsDone, 4);
  assert.deepEqual([...state.stepAttempts.entries()], [['S1', 1], ['S2', 1], ['S3', 1], ['S4', 1]]);
  assert.deepEqual(
    [...state.dispatchRecords.entries()].map(([callId, record]) => [callId, record.stepId, record.attempt]),
    [['call_0', 'S1', 1], ['call_1', 'S2', 1], ['call_2', 'S3', 1], ['call_3', 'S4', 1]],
    '每一次发布都落到它当时那一步上',
  );
  assert.equal(state.progressCredited.size, 4);
  assert.equal(state.noProgress, 0, '每一步都有已验证进展，额度始终没被消耗');
});

// ---------------------------------------------------------------- 8. 重放不重复扣费

test('同一请求体观测两次：budgetKey 相同且额度不重复扣', () => {
  const ledger = createTurnLedger({});
  const controller = createTurnController({ ledger });
  const input = [user('读一份样本。')];

  const first = open(controller, input).observe({ content: declaration('读样本 A') }).state;
  const replay = open(controller, input).observe({ content: declaration('读样本 A') }).state;
  assert.equal(replay.budgetKey, first.budgetKey, '同一请求体必须落在同一个观测键上');
  assert.equal(replay.noProgress, first.noProgress, '重放不得再扣一次额度');
});

// ---------------------------------------------------------------- 兼容形态

test('兼容形态（只有签名、没有 call_id）不写分派记录：只会更严', () => {
  const ledger = createTurnLedger({});
  const controller = createTurnController({ ledger });
  const input = [user('读一份样本。')];

  let round = open(controller, input);
  round.observe({ content: declaration('读样本 A') });
  round.noteDispatch([callSignature({ name: 'read_sample', input: { sample: 'A' } })]);

  const dispatched = stateOf(ledger, round);
  assert.equal(dispatched.dispatchedActions.size, 1, '动作身份照旧记账');
  assert.equal(dispatched.dispatchRecords.size, 0, '没有 call_id 就没有可匹配的回执');
  // 发布确实发生过，所以"这一步被分派过一次"仍要数；没有记录只影响回执能不能匹配回来。
  assert.equal(dispatched.stepAttempts.get('S1'), 1);
});
