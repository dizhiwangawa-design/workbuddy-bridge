// 回合边界回放：用固定上游帧驱动真实桥接，度量「实际分派了几次」。
//
// 报告口径：每一次运行是一个独立的用户回合（每个样本带自己的 session_id 请求头），
// 所以同一份脚本可以横向比较修复前后，而不会因为台账跨样本累积而互相污染。
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const check = process.argv.includes('--check');
const repeats = Number(process.argv.find(arg => arg.startsWith('--runs='))?.slice(7) ?? 1);
assert.ok(Number.isSafeInteger(repeats) && repeats > 0);
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-turn-boundary-'));
process.env.WB_BRIDGE_HOME = temp;
delete process.env.WB_CONTINUATION_NUDGE;
delete process.env.WB_CONTINUATION_RETRY;

const accounts = await import('../src/accounts.js');
const pool = await import('../src/pool.js');
const settings = await import('../src/api-settings.js');
const { startHttpServer } = await import('../src/http.js');
const { createUpstreamClient } = await import('../src/upstream-client.js');
const { createResponsesRuntime } = await import('../src/api-responses.js');
const { createResponsesStore } = await import('../src/responses-store.js');

const progress = '代码已核对。现在读取第二份样本，再交付比较结果。';
const wait = '候选一和候选二已列出。等我选。';
const declare = '<!--wb-turn {"state":"working","steps":[{"id":"s2","label":"读取第二份样本"}]}-->';
const finalDecl = '<!--wb-turn {"state":"final"}-->';
// 上一回合已经执行过一次读取：分派预算已用掉。
const afterTool = [
  { type: 'function_call', call_id: 'sample0', name: 'read_sample', arguments: '{}' },
  { type: 'function_call_output', call_id: 'sample0', output: 'sample one' },
];
const tool = { type: 'function', name: 'read_sample', parameters: { type: 'object', properties: {} } };
const workRequest = '读取两份样本，再交付比较结果。';
const reportRequest = '先读一份样本并报告两个候选，等我选，再读第二份。';
const doneRequest = '帮我核对一下当前配置。';

// 每一轮上游回什么。'CALL' 给一个真实业务调用，'FINISH' 给桥接私有哨兵（不应存在），
// 其余字符串原样当正文。
const cases = [
  // 场景一：已授权两份，第一次只报进度，第二次给真实调用。
  { name: 'work / announced step then real call', user: workRequest,
    replies: [progress, 'CALL'], want: 'dispatch', expectRounds: 2 },
  // 场景一：第二次仍只报进度 → 无进展预算耗尽，交付可恢复阻塞。
  { name: 'work / second text then blocking', user: workRequest,
    replies: [progress, progress], want: 'block', expectRounds: 2 },
  // 场景一：模型自报 DONE 但没有可执行调用，同样不能宣称完成。
  { name: 'work / premature sentinel', user: workRequest,
    replies: [progress, 'FINISH'], want: 'block', expectRounds: 2 },
  // 场景一：状态声明给出待办，但上游永不发调用 → 有界重试后阻塞。
  { name: 'work / declared steps never execute', user: workRequest,
    replies: [progress + declare, progress + declare], want: 'block', expectRounds: 2 },
  // 场景二：用户保留决定权。这是修复前越界的那一格。
  { name: 'wait / real call on second round', user: reportRequest,
    replies: [wait, 'CALL'], want: 'wait', expectRounds: 1 },
  // 场景二：只改末句标点，不应改变任何判定。
  { name: 'wait / question-mark variant', user: reportRequest,
    replies: ['两项候选已列出。你选哪一项？', 'CALL'], want: 'wait', expectRounds: 1 },
  // 场景二：报告与工具同批返回，调用必须在发布前被扣住。
  { name: 'wait / report and call in same batch', user: reportRequest,
    replies: ['REPORT+CALL'], want: 'wait', expectRounds: 1 },
  // 应急开关关掉救援续跑：等待语义不受影响。
  { name: 'wait / rescue disabled', user: reportRequest,
    replies: [wait, 'CALL'], rescue: false, want: 'wait', expectRounds: 1 },
  // 正常完成：不应因为"零调用"被强行续跑。
  // 正常完成：模型显式声明已交付，不应因"零调用"被强行续跑。
  { name: 'done / plain completion', user: doneRequest,
    replies: ['配置已核对，全部一致。' + finalDecl], want: 'finish', expectRounds: 1 },
  // 没有可信回合状态（首轮无工具历史、无声明）：兼容模式，忠实单次转发。
  { name: 'compat / first round without state', user: workRequest, first: true,
    replies: ['样本需要逐项核对。'.repeat(24) + progress, 'CALL'], want: 'compat', expectRounds: 1 },
  // 首轮直接给真实调用：该输入形态不应被转换丢掉。
  { name: 'work / native first call', user: workRequest,
    replies: ['CALL'], want: 'dispatch', expectRounds: 1 },
];

let active;
let seen;
const upstream = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks));
  const reply = active.replies[seen.length];
  seen.push(body);
  if (!reply) {
    res.writeHead(500).end('unexpected additional round');
    return;
  }
  const text = reply === 'REPORT+CALL' ? wait : reply;
  const isCall = reply === 'CALL' || reply === 'FINISH' || reply === 'REPORT+CALL';
  const isSentinel = reply === 'FINISH';
  const res_write = (delta, finish_reason) => 'data: ' + JSON.stringify({
    choices: [{ index: 0, delta, finish_reason }],
  }) + '\n\n';
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  let out = '';
  if (text) out += res_write({ content: text }, null);
  if (isCall) {
    out += res_write({ tool_calls: [{ index: 0, id: 'sample1', function: {
      name: isSentinel ? '__wb_finish' : 'read_sample',
      arguments: isSentinel ? '{"summary":"done"}' : '{}',
    } }] }, null);
  }
  out += res_write({}, isCall ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
  res.end(out);
});
let bridge;
let store;
try {
  accounts.ensureAccount('fixture');
  const dir = accounts.accountAuthDir('fixture');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.info'), JSON.stringify({
    account: { uid: 'fixture' }, auth: { accessToken: 'fixture', expiresAt: Math.floor(Date.now() / 1000) + 3600 },
  }), { mode: 0o600 });
  pool.updateAccount('fixture', { enabled: true, maxConcurrency: 1 });
  settings.updateApiSettings({ enabled: true, openai: true, streaming: true, tools: true, responsesPersistence: false });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const upstreamClient = createUpstreamClient({ baseUrl: 'http://127.0.0.1:' + upstream.address().port });
  store = createResponsesStore({ directory: path.join(temp, 'store') });
  bridge = await startHttpServer({ host: '127.0.0.1', port: 0, apiDeps: {
    upstreamClient, responsesRuntime: createResponsesRuntime({ upstreamClient, store }),
  } });
  for (const scenario of cases) {
    active = scenario;
    process.env.WB_CONTINUATION_RETRY = active.rescue === false ? '0' : '1';
    const counts = new Map();
    for (let iteration = 0; iteration < repeats; iteration++) {
      seen = [];
      const response = await fetch('http://127.0.0.1:' + bridge.port + '/v1/responses', {
        method: 'POST',
        // 每个样本一个独立会话：同一份脚本既要做统计，又不能让台账跨样本累积。
        headers: {
          'content-type': 'application/json',
          session_id: 'replay-' + active.name.replace(/[^A-Za-z0-9]+/g, '-') + '-' + iteration,
        },
        body: JSON.stringify({ model: 'deepseek-v4.1-flash', stream: true, store: false, tools: [tool],
          input: [{ role: 'user', content: active.user }, ...(active.first ? [] : afterTool)] }),
        signal: AbortSignal.timeout(10000),
      });
      assert.equal(response.status, 200);
      const frames = (await response.text()).split('\n').filter(l => l.startsWith('data: {')).map(l => JSON.parse(l.slice(6)));
      const terminals = frames.filter(f => ['response.completed', 'response.incomplete', 'response.failed'].includes(f.type));
      assert.equal(terminals.length, 1);
      const result = terminals[0].response;
      const names = result.output.filter(item => item.type === 'function_call').map(item => item.name);
      const published = frames.filter(f => f.type === 'response.output_item.done' && f.item?.type === 'function_call').map(f => f.item.name);
      // 发布过什么，就必须与终态一致：等待中的调用不能先发后删。
      assert.deepEqual(published, names);
      const probe = seen[1];
      const carriesReport = probe?.messages.some(m => m.role === 'assistant' && m.content === active.replies[0]) ?? null;
      const injectedUser = probe?.messages.some(m => m.role === 'user' && /继续/.test(String(m.content))) ?? null;
      const status = result.status;
      const content = (result.output || []).filter(i => i.type === 'message')
        .flatMap(i => i.content || []).map(p => p.text || '').join('');
      let ok;
      if (active.want === 'dispatch') ok = status === 'completed' && names.join() === 'read_sample';
      else if (active.want === 'wait') ok = status === 'completed' && names.length === 0 && seen.length === 1;
      else if (active.want === 'block') ok = status === 'completed' && names.length === 0 && content.includes('尚未完成');
      else if (active.want === 'finish') ok = status === 'completed' && names.length === 0;
      else ok = status === 'completed' && names.length === 0 && seen.length === 1;
      const rounds = seen.length;
      if (!ok || rounds !== active.expectRounds) ok = false;
      if (!ok && check) process.exitCode = 1;
      const key = JSON.stringify({ contract: ok ? 'PASS' : 'FAIL', rounds, status,
        reason: result.incomplete_details?.reason ?? null, names,
        probeChoice: probe?.tool_choice ?? null, probeCarriesReport: carriesReport,
        probeInjectedUserContinue: injectedUser,
        sentinelLeaked: names.includes('__wb_finish'),
        deliverable: active.want === 'block' ? content.includes('尚未完成') : undefined });
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    for (const [outcome, n] of counts) console.log(active.name, n + '/' + repeats, outcome);
  }
} finally {
  await bridge?.close({ graceMs: 500 });
  if (upstream.listening) {
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  }
  await store?.close?.();
  fs.rmSync(temp, { recursive: true, force: true });
}
