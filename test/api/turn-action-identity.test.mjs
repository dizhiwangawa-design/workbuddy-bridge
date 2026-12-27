import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 动作身份：一个逻辑动作 = 一个签名，一次回执 = 一个 call_id。
 *
 * 这两者在迁移前共用一个 Set（TurnState.dispatched），于是"这个动作做过没有"只能
 * 靠"集合非空"近似回答；而签名本身还存在两份口径——canonical 按键排序，callSignature
 * 沿用 JSON.stringify 的原始字节（键序敏感）。这一组用例锁的是身份口径本身：
 *   - 签名只有一处实现，且键序不敏感（单键参数这种真实形态逐字节不变）；
 *   - call_id 不是动作身份，换 ID 不换签名；
 *   - 台账把两份身份分开收，read() 各自深拷贝；
 *   - 已登记步骤的 id 按位置稳定，模型重发清单不能换掉它的身份；
 *   - 判定读法跟着换：duplicate_chosen_step 只认动作签名，choiceGate 仍是并集语义
 *     （这是"纯身份迁移、判定一个字节都不变"的证据）。
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-turn-action-identity-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');

const {
  actionSignature, callSignature, createTurnLedger, decideTurn,
} = await import('../../src/turn/index.ts');

const here = path.dirname(fileURLToPath(import.meta.url));
const turnDir = path.join(here, '..', '..', 'src', 'turn');

// 固定时钟：这组用例只断言台账内容，不测过期。
const makeLedger = () => createTurnLedger({ now: () => 1_000_000, ttlMs: 60_000 });
const stepDeclaration = (steps) => ({ state: 'working', steps, wait: null });
const SIG_SAMPLE_A = 'read_sample\u0000{"sample":"A"}';
const ESCAPED_NUL = '\\u0000';

test('签名只有一处实现：callSignature 就是 actionSignature，且 src/turn 里只有它拼 NUL', () => {
  assert.equal(callSignature, actionSignature, '兼容名必须绑同一个函数，不许两份实现并存');

  const offenders = [];
  for (const name of fs.readdirSync(turnDir).filter((file) => file.endsWith('.ts'))) {
    // identity.ts 拼的是回合键，那是回合身份，不是动作身份（AGENTS.md §4.11）。
    if (name === 'action-signature.ts' || name === 'identity.ts') continue;
    if (fs.readFileSync(path.join(turnDir, name), 'utf8').includes(ESCAPED_NUL)) offenders.push(name);
  }
  assert.deepEqual(offenders, [], '手写签名拼接必须收敛到 actionSignature：' + offenders.join(', '));

  const source = fs.readFileSync(path.join(turnDir, 'action-signature.ts'), 'utf8');
  assert.equal(source.split(ESCAPED_NUL).length - 1, 1, '签名实现只应出现一次');
});

test('签名键序不敏感：参数书写顺序不是动作的一部分', () => {
  assert.equal(
    actionSignature({ name: 'bash', input: { a: 1, b: 2 } }),
    actionSignature({ name: 'bash', input: { b: 2, a: 1 } }),
    '键序不同的同一组参数必须同签名',
  );
  assert.equal(
    actionSignature({ name: 'bash', input: { a: 1 } }),
    actionSignature({ name: 'bash', input: { a: 1, b: undefined } }),
    'undefined 字段等于没写',
  );
  assert.equal(
    actionSignature({ name: 'bash', input: { o: { x: 1, y: 2 } } }),
    actionSignature({ name: 'bash', input: { o: { y: 2, x: 1 } } }),
    '嵌套对象同样按键排序',
  );
  assert.notEqual(
    actionSignature({ name: 'bash', input: { text: 'A' } }),
    actionSignature({ name: 'bash', input: { message: 'A' } }),
    '键名不同就是不同动作',
  );
  assert.notEqual(
    actionSignature({ name: 'bash', input: { text: 'A' } }),
    actionSignature({ name: 'bash', input: { text: 'B' } }),
    '取值不同就是不同动作',
  );
});

test('真实形态逐字节不变：单键参数与空参数的签名与迁移前一致', () => {
  assert.equal(actionSignature({ name: 'read_sample', input: { sample: 'A' } }), SIG_SAMPLE_A);
  assert.equal(actionSignature({ name: 'bash', input: {} }), 'bash\u0000{}');
  assert.equal(actionSignature({ name: 'read_sample' }), 'read_sample\u0000{}', '缺参数仍落到空对象');
  // 兼容名必须产出同样的字节：它只是同一个函数的旧称呼。
  assert.equal(callSignature({ name: 'read_sample', input: { sample: 'A' } }), SIG_SAMPLE_A);
  assert.equal(callSignature({ name: 'bash', input: {} }), 'bash\u0000{}');
});

test('call_id 不属于动作身份：换 ID 不换签名', () => {
  const first = { call_id: 'call_1', name: 'read_sample', input: { sample: 'A' } };
  const second = { call_id: 'call_2', name: 'read_sample', input: { sample: 'A' } };
  assert.equal(actionSignature(first), actionSignature(second), '同一动作换 call_id 后签名必须相同');
  assert.equal(actionSignature(first), SIG_SAMPLE_A, 'call_id 不参与签名');
});

test('台账两份身份分开收：回执进 dispatchedCallIds，分派签名进 dispatchedActions', () => {
  const ledger = makeLedger();
  const key = 'turn_split';
  const sig = actionSignature({ name: 'read_sample', input: { sample: 'A' } });

  const first = ledger.observe(key, { userText: '读两份样本并比较', completedIds: ['call_1'], inputItemCount: 3 });
  assert.deepEqual([...first.dispatchedCallIds], ['call_1']);
  assert.deepEqual([...first.dispatchedActions], [], '回执的 call_id 不得被当成动作签名');

  ledger.noteDispatch(key, { signatures: [sig] });
  const afterDispatch = ledger.read(key);
  assert.deepEqual([...afterDispatch.dispatchedActions], [sig], '分派记录只进动作集');
  assert.deepEqual([...afterDispatch.dispatchedCallIds], ['call_1'], '分派不会往调用 ID 集合里写东西');

  // 同一动作的第二份回执换了 call_id：动作身份还是一个，调用 ID 记两个。
  const third = ledger.observe(key, {
    userText: '读两份样本并比较',
    completedIds: ['call_1', 'call_2'],
    inputItemCount: 5,
  });
  assert.deepEqual([...third.dispatchedActions], [sig], '同一动作两次不同 call_id 只产生一个动作身份');
  assert.deepEqual([...third.dispatchedCallIds], ['call_1', 'call_2']);
});

test('read() 深拷贝隔离：改副本的两份身份与进展/选中都不回写台账', () => {
  const ledger = makeLedger();
  const key = 'turn_copy';
  const sig = actionSignature({ name: 'bash', input: { cmd: 'ls' } });
  ledger.observe(key, { userText: '读两份样本并比较', completedIds: ['call_seed'], inputItemCount: 3 });
  ledger.noteDispatch(key, { signatures: [sig], chosen: ['choice_ab'] });

  const copy = ledger.read(key);
  copy.dispatchedActions.add('sig_injected');
  copy.dispatchedCallIds.add('call_injected');
  copy.progressCredited.add('call_injected');
  copy.chosen.add('chosen_injected');

  const again = ledger.read(key);
  assert.equal(again.dispatchedActions.has('sig_injected'), false, '动作集必须是独立拷贝');
  assert.equal(again.dispatchedCallIds.has('call_injected'), false, '调用 ID 集必须是独立拷贝');
  assert.equal(again.progressCredited.has('call_injected'), false);
  assert.equal(again.chosen.has('chosen_injected'), false);
  assert.deepEqual([...again.dispatchedActions], [sig]);
  assert.deepEqual([...again.dispatchedCallIds], ['call_seed']);
});

test('stepId 稳定：重发清单沿用首次登记的 id，只有新位置采用本轮 id', () => {
  const ledger = makeLedger();
  const key = 'turn_steps';
  const ids = () => ledger.read(key).steps.map((step) => step.id);
  const labels = () => ledger.read(key).steps.map((step) => step.label);

  ledger.observe(key, {
    userText: '读两份样本并比较',
    declaration: stepDeclaration([
      { id: 's_a', label: '读 A', done: false },
      { id: 's_b', label: '读 B', done: false },
    ]),
  });
  assert.deepEqual(ids(), ['s_a', 's_b'], '首次登记按模型给的 id');

  // 第二轮：模型把同一张清单重发，换了 id、细化了措辞。
  ledger.observe(key, {
    userText: '读两份样本并比较',
    declaration: stepDeclaration([
      { id: 'x1', label: '读样本 A（UTF-8）', done: false },
      { id: 'x2', label: '读样本 B（UTF-8）', done: false },
      { id: 'x3', label: '比较差异', done: false },
    ]),
  });
  assert.deepEqual(ids(), ['s_a', 's_b', 'x3'], '已登记位置沿用首次 id，新位置才用本轮 id');
  assert.deepEqual(labels(), ['读样本 A（UTF-8）', '读样本 B（UTF-8）', '比较差异'], 'label 允许被细化');

  // 第三轮：清单变短，保留的前缀按位置对应，旧 id 不搬到别的位置上。
  ledger.observe(key, {
    userText: '读两份样本并比较',
    declaration: stepDeclaration([{ id: 'y1', label: '读样本 A', done: false }]),
  });
  assert.deepEqual(ids(), ['s_a']);
  assert.deepEqual(labels(), ['读样本 A']);

  // 第四轮：又变长——多出来的尾部位置是新登记，采用本轮 id（消失过的 s_b 不复活）。
  ledger.observe(key, {
    userText: '读两份样本并比较',
    declaration: stepDeclaration([
      { id: 'z1', label: '读样本 A', done: false },
      { id: 'z2', label: '读样本 B', done: false },
    ]),
  });
  assert.deepEqual(ids(), ['s_a', 'z2']);
});

test('判定读法：choiceGate 保持并集语义，duplicate_chosen_step 只认动作签名', () => {
  // 5c 第一种：只有回执（call_id），没有分派记录 —— 拆开前它让并集非空，现在必须仍扣住。
  const withReceipt = makeLedger();
  withReceipt.observe('turn_gate_receipt', {
    userText: '先读一份，等我选',
    completedIds: ['call_seed'],
    inputItemCount: 3,
  });
  const gateReceipt = withReceipt.read('turn_gate_receipt');
  assert.equal(gateReceipt.choiceGate, true, '这条用户文本确实预留了决定权');
  assert.equal(gateReceipt.dispatchedActions.size, 0);
  assert.equal(gateReceipt.dispatchedCallIds.size, 1);
  const receiptDecision = decideTurn({ state: gateReceipt, callCount: 1, callSignatures: [SIG_SAMPLE_A] });
  assert.equal(receiptDecision.reason, 'choice_gate_budget_spent', '并集语义不得因为拆开而少扣一步');
  assert.equal(receiptDecision.withhold, true);

  // 5c 第二种：只有动作签名，没有回执 —— 同样必须扣住。
  const withAction = makeLedger();
  withAction.observe('turn_gate_action', { userText: '先读一份，等我选' });
  withAction.noteDispatch('turn_gate_action', { signatures: [SIG_SAMPLE_A] });
  const actionDecision = decideTurn({ state: withAction.read('turn_gate_action'), callCount: 1 });
  assert.equal(actionDecision.reason, 'choice_gate_budget_spent');

  // 5c 第三种：两项都空 —— 不得因为拆开而多扣一步。
  const blank = makeLedger();
  blank.observe('turn_gate_blank', { userText: '先读一份，等我选' });
  assert.equal(decideTurn({ state: blank.read('turn_gate_blank'), callCount: 1 }).reason, 'has_calls');

  // 5b 只读动作签名：把签名塞进"调用 ID"集合不再算"这个动作分派过"。
  const arrangedLedger = makeLedger();
  arrangedLedger.observe('turn_chosen', { userText: '读两份样本并比较', inputItemCount: 2 });
  arrangedLedger.noteDispatch('turn_chosen', { chosen: ['choice_ab'] });
  const arranged = arrangedLedger.read('turn_chosen');
  assert.equal(arranged.choiceGate, false);
  assert.equal(arranged.chosen.size, 1);
  arranged.dispatchedCallIds.add(SIG_SAMPLE_A);
  assert.equal(
    decideTurn({ state: arranged, callCount: 1, callSignatures: [SIG_SAMPLE_A] }).reason,
    'has_calls',
    '调用 ID 集合里的签名不是动作身份',
  );
  arranged.dispatchedActions.add(SIG_SAMPLE_A);
  assert.equal(
    decideTurn({ state: arranged, callCount: 1, callSignatures: [SIG_SAMPLE_A] }).reason,
    'duplicate_chosen_step',
    '动作身份在动作集里才算分派过',
  );
});
