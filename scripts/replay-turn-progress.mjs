// 回合边界复核用的离线夹具，只记录桥接发布的调用并模拟回执。
// 默认输出观察结果，--check 在有 GAP 时返回非零退出码。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-turn-progress-'));
process.env.WB_BRIDGE_HOME = home;
process.env.WB_CONTINUATION_RETRY = '1';
delete process.env.WB_CONTINUATION_NUDGE;
const { startHttpServer } = await import('../src/http.js');
const { createResponsesRuntime } = await import('../src/api-responses.js');
const { createResponsesStore } = await import('../src/responses-store.js');
const { updateApiSettings } = await import('../src/api-settings.js');

const user = { role: 'user', content: '读取两份样本并比较。' };
const question = { role: 'user', content: '两个选项有什么差别？' };
const progress = '现在读取第二份样本。';
const pending = progress + '<!--wb-turn {"state":"working","steps":[{"id":"B","label":"读样本 B"}]}-->';
const wait = '请选择。<!--wb-turn {"state":"wait","choice":"pick","options":["A","B"]}-->';
const tool = { type: 'function', name: 'read_sample', parameters: {
  type: 'object', properties: { sample: { type: 'string' } },
} };
const truncatedText = Symbol('length');
const readB = Symbol('read B');
const call = (id, sample) => ({ type: 'function_call', name: tool.name,
  call_id: id, arguments: JSON.stringify({ sample }) });
const output = (id, text, extra = {}) => ({ type: 'function_call_output', call_id: id, output: text, ...extra });
const seed = () => [user, call('seed', 'A'), output('seed', 'sample A')];
let replies = [];
let rounds = 0;
const upstreamClient = {
  async chat() {
    const reply = replies.shift();
    assert.notEqual(reply, undefined, 'unexpected extra sampling round');
    rounds++;
    const delta = reply === readB ? {
      tool_calls: [{
        index: 0, id: 'read_' + rounds,
        function: { name: tool.name, arguments: JSON.stringify({ sample: 'B' }) },
      }],
    } : { content: reply === truncatedText ? progress : reply };
    const reason = reply === readB ? 'tool_calls' : reply === truncatedText ? 'length' : 'stop';
    const frame = (delta, finish_reason) => 'data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\n';
    return new Response(frame(delta, null) + frame({}, reason) + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  },
};
const store = createResponsesStore({ directory: path.join(home, 'store') });
const pool = { maxAttempts: 1 };
const responsesRuntime = createResponsesRuntime({ upstreamClient, store, poolLoader: () => pool,
  readCredentials: () => ({ ok: true }), pick: () => ({ name: 'fixture' }), begin() {}, end() {} });
let bridge;
async function post(session_id, input, script, options = {}, headers = {}) {
  replies = [...script];
  const start = rounds;
  const res = await fetch(`http://127.0.0.1:${bridge.port}/v1/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json', session_id, ...headers },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash', tools: [tool], stream: true, store: true, input, ...options }),
    signal: AbortSignal.timeout(10000),
  });
  const raw = await res.text();
  assert.equal(res.status, 200, raw.slice(0, 250));
  const frames = raw.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
  const terminals = frames.filter(f => ['response.completed', 'response.incomplete', 'response.failed'].includes(f.type));
  assert.equal(terminals.length, 1);
  const response = terminals[0].response;
  assert.ok(['completed', 'incomplete'].includes(response.status), raw.slice(-400));
  if (!script.includes(truncatedText)) assert.equal(response.status, 'completed');
  const calls = response.output.filter(item => item.type === 'function_call');
  const published = frames.filter(f => f.type === 'response.output_item.done' && f.item.type === 'function_call');
  assert.deepEqual(published.map(f => f.item.call_id), calls.map(c => c.call_id));
  const text = response.output.filter(item => item.type === 'message').flatMap(m => m.content).map(p => p.text).join('');
  const delta = frames.filter(f => f.type === 'response.output_text.delta').map(f => f.delta).join('');
  return { status: response.status, id: response.id, calls, text, delta, grace: response.end_turn === false, rounds: rounds - start };
}
function appendFailure(input, result) {
  assert.equal(result.calls.length, 1);
  const [next] = result.calls;
  assert.equal(next.name, tool.name);
  assert.deepEqual(JSON.parse(next.arguments), { sample: 'B' });
  // R2 只证明「结构化失败可识别、重试有界、耗尽有解释」。纯文本 ERROR 按方案
  // §6 S1 禁止当失败信号（正文可能合法包含 ERROR），所以夹具必须带结构标记。
  input.push(call(next.call_id, 'B'), output(next.call_id, 'ERROR: sample B unavailable', { is_error: true }));
}
function report(name, ok, facts) {
  console.log(ok ? 'PASS' : 'GAP', name, JSON.stringify(facts));
  if (!ok && process.argv.includes('--check')) process.exitCode = 1;
}
try {
  updateApiSettings({ enabled: true, openai: true, streaming: true, tools: true, responsesPersistence: true });
  bridge = await startHttpServer({ host: '127.0.0.1', port: 0, apiDeps: { upstreamClient, responsesRuntime } });
  const input = seed();
  const start = rounds;
  const ids = new Set();
  let calls = 0;
  let stopped = false;
  for (let i = 0; i < 6; i++) {
    const result = await post('loop', input, [progress, readB]);
    if (!result.calls.length) { stopped = true; break; }
    appendFailure(input, result);
    ids.add(result.calls[0].call_id);
    calls++;
  }
  report('repeated failure stops before fixture limit', calls > 0 && stopped,
    { calls, uniqueIds: ids.size, upstream: rounds - start });

  const task = seed();
  appendFailure(task, await post('early', task, [pending, readB]));
  const after = await post('early', task, [pending, readB]);
  report('failed B gets a retry or an explanation', after.calls.length > 0 || /尚未完成|失败|无法/.test(after.text),
    { calls: after.calls.length, text: after.text, upstream: after.rounds });

  const rescued = await post('second', seed(), [progress, wait]);
  const message = text => ({ role: 'assistant', content: text });
  const follow = await post('second', [...seed(), message(rescued.text), question], [readB]);
  report('rescue wait survives follow-up', rescued.rounds === 2 && !rescued.calls.length && !follow.calls.length,
    { followUpCalls: follow.calls.length });
  for (const mode of ['full', 'incremental']) {
    const first = await post(mode, [user], [wait]);
    const next = mode === 'full' ? await post(mode, [user, message(first.text), question], [readB])
      : await post(mode, [question], [readB], { previous_response_id: first.id });
    report(mode + ' wait', !first.calls.length && !next.calls.length, { followUpCalls: next.calls.length });
    if (mode === 'full') report('visible stream matches final', first.text === '请选择。' && first.delta === first.text && !first.delta.includes('wb-turn'),
      { delta: first.delta, final: first.text });
  }

  const none = await post('none', seed(), [progress, progress], { tool_choice: 'none' });
  report('tool_choice none prevents rescue', none.rounds === 1 && !none.calls.length, { upstream: none.rounds });
  const limited = await post('length', seed(), [truncatedText, readB], { max_output_tokens: 32 });
  report('plain length preserves incomplete', limited.rounds === 1 && limited.status === 'incomplete' && !limited.calls.length,
    { upstream: limited.rounds, status: limited.status, calls: limited.calls.length });

  process.env.WB_CONTINUATION_RETRY = '0';
  const off = await post('off', seed(), [pending], { store: false }, { 'user-agent': 'codex_cli_rs/0.160.0' });
  report('emergency stop also disables client grace', !off.grace && off.rounds === 1,
    { upstream: off.rounds, grace: off.grace });
  process.env.WB_CONTINUATION_RETRY = '1';
  const graces = [];
  for (let i = 0; i < 3; i++) {
    const r = await post('grace', seed(), [pending, pending], { store: false }, { 'user-agent': 'codex_cli_rs/0.160.0' });
    graces.push(r.grace);
  }
  report('one Codex grace on repeated input', graces[0] && !graces[1] && !graces[2], { graces });
} finally {
  await bridge?.close({ graceMs: 500 });
  await store.close();
  fs.rmSync(home, { recursive: true, force: true });
}
