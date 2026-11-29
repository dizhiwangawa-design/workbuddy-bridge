import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

/**
 * 回合边界（turn boundary）验收用例。
 *
 * 计数口径：桥接**不执行**工具，执行者是客户端。所以每个用例都扮演客户端跑一个
 * 循环 —— POST → 从终态 response.output 取 function_call → 本地"执行"一次（名字
 * 与参数进执行日志）→ 把 function_call / function_call_output 追加进 input →
 * 再 POST。断言落在执行日志的步骤名与次数、上游请求次数、终态 status 与交付正文
 * 上，而不是只看 HTTP 200：200 掩盖过"报告发出去、工具也被执行了"这类越界。
 *
 * 每个用例用各自的 session_id 请求头（同一段用户文本在不同会话里必须是不同回合），
 * 例外是同一用例内部的重放 —— 那里必须复用同一个 session_id 与同一个请求体。
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-turn-boundary-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');
// 本文件断言的是"续跑开着"时的回合判定；运维应急开关会盖过磁盘配置，显式清掉。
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

/** 伪上游收到的每一次请求体：既断"又发了一轮"，也断发出去的历史长什么样。 */
function makeRecorder() {
  const seen = [];
  return {
    seen,
    handler(buildFrames) {
      return async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const raw = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = JSON.parse(raw); } catch { body = null; }
        seen.push({ body, raw });
        buildFrames({ res, body, round: seen.length });
      };
    },
  };
}

async function fixture(t, upstreamHandler, { config = {} } = {}) {
  createAccount('turn-boundary');
  for (const name of Object.keys(pool.loadPool().accounts)) {
    pool.updateAccount(name, { enabled: name === 'turn-boundary', maxConcurrency: 1 });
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
    ...config,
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

/** 把桥接下发的 SSE 解析成事件数组（OpenAI 与 Anthropic 共用 data: 形态）。 */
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

/** 上游一帧纯文字（正常 stop，零工具调用）。 */
function upstreamText(res, text, finish = 'stop') {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(encodeSseEvent('message', { choices: [{ delta: { content: text } }] }));
  res.end(encodeSseEvent('message', {
    choices: [{ delta: {}, finish_reason: finish }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  }) + 'data: [DONE]\n\n');
}

/** 上游一条（或多条）工具调用；text 与调用同批，用来复现"报告与工具一起回来"。 */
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

const TERMINAL_EVENTS = new Set(['response.completed', 'response.incomplete', 'response.failed']);

function terminalOf(frames) {
  for (let index = frames.length - 1; index >= 0; index -= 1) {
    const frame = frames[index];
    if (!TERMINAL_EVENTS.has(frame?.type)) continue;
    return { type: frame.type, response: frame.response || null };
  }
  return null;
}

/** 终态里可执行的工具调用 —— 客户端真正会去执行的东西。 */
function outputCalls(response) {
  return (response?.output || []).filter((item) => item?.type === 'function_call');
}

/** 流式过程中宣告"某一项已完成"的调用项；等待回合里它也不许出现。 */
function doneCalls(frames) {
  return frames
    .filter((frame) => frame?.type === 'response.output_item.done' && frame?.item?.type === 'function_call')
    .map((frame) => frame.item);
}

function outputText(response) {
  return (response?.output || [])
    .filter((item) => item?.type === 'message')
    .flatMap((item) => item.content || [])
    .map((part) => (typeof part === 'string' ? part : part?.text || ''))
    .join('');
}

function safeJson(text) {
  try { return JSON.parse(String(text ?? '{}')); } catch { return null; }
}

function seedUser(text, {
  toolName = 'read_sample', args = { sample: 'A' }, callId = 'call_seed', output = 'frame_score=12',
} = {}) {
  return [
    { role: 'user', content: text },
    { type: 'function_call', call_id: callId, name: toolName, arguments: JSON.stringify(args) },
    { type: 'function_call_output', call_id: callId, output },
  ];
}

async function postResponses(baseUrl, body, { sessionId, signal, headers: extra } = {}) {
  const headers = { 'content-type': 'application/json', ...(extra || {}) };
  if (sessionId) headers.session_id = sessionId;
  const response = await fetch(baseUrl + '/v1/responses', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  return { status: response.status, raw: await response.text() };
}

const MAX_CLIENT_STEPS = 4;

/**
 * 扮演客户端：最多 4 步。取终态 output 里的 function_call，逐个"执行"并追加回
 * input，直到某一轮拿不到可执行调用为止。超过 4 步按失败算。
 */
async function driveTurn(baseUrl, { sessionId, seed }) {
  const input = seed.map((item) => ({ ...item }));
  const posts = [];
  const executed = [];
  for (let step = 0; step < MAX_CLIENT_STEPS; step += 1) {
    const { status, raw } = await postResponses(baseUrl, {
      model: MODEL, tools: TOOLS, stream: true, input: input.map((item) => ({ ...item })),
    }, { sessionId });
    if (status !== 200) throw new Error('POST /v1/responses 返回 ' + status + '：' + raw.slice(0, 300));
    const frames = parseDataFrames(raw);
    const terminal = terminalOf(frames);
    const calls = outputCalls(terminal?.response);
    posts.push({ status, frames, terminal, calls, doneCalls: doneCalls(frames) });
    if (!calls.length) return { executed, posts, terminal, frames, steps: step + 1 };
    for (const call of calls) {
      const args = safeJson(call.arguments);
      executed.push({ name: call.name, args });
      input.push({ type: 'function_call', call_id: call.call_id, name: call.name, arguments: call.arguments });
      input.push({ type: 'function_call_output', call_id: call.call_id, output: 'executed:' + call.name });
    }
  }
  throw new Error('客户端循环超过 ' + MAX_CLIENT_STEPS + ' 步仍未拿到终态');
}

// ---------------------------------------------------------------- A
//
// 场景 1 的原样复现：用户已授权"读两份"，读完第一份只报"现在读取第二份"就停，
// 零工具调用。修复前客户端据此把任务交还用户，用户必须手打"继续"。
const USER_A = '把 sample A 和 sample B 两份样本都读一遍，然后给我一份比较结论。';
const PROGRESS_A = 'sample A 读完了，现在读取第二份样本。';
// 收尾正文带完成措辞：措辞只能否决、不能放行 —— 它在这里把"再一次宽限轮"挡掉。
const CONCLUSION_A = '比较结论：A 的帧分数是 12，B 是 9，两份实现的关键差异只在 buffer 长度。比较完成。';

test('A 已授权读两份：零调用的进度文字在同一回合内续跑，只分派一次并交付结论', async (t) => {
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res, round }) => {
    if (round === 1) upstreamText(res, PROGRESS_A);
    else if (round === 2) upstreamCalls(res, [{ id: 'call_read_b', name: 'read_sample', args: { sample: 'B' } }]);
    else upstreamText(res, CONCLUSION_A);
  }));

  const turn = await driveTurn(baseUrl, {
    sessionId: 'sess-turn-a',
    seed: seedUser(USER_A),
  });

  // 1 轮进度 + 1 轮续跑拿到真实调用 + 1 轮结论：没有额外的强制探测轮。
  assert.equal(rec.seen.length, 3, '上游请求次数应为 3，实际 ' + rec.seen.length);
  const log = turn.executed.map((step) => step.name + ':' + JSON.stringify(step.args));
  assert.deepEqual(log, ['read_sample:{"sample":"B"}'], '执行日志应为唯一一次 read_sample(B)');
  assert.equal(turn.terminal?.response?.status, 'completed', '终态必须是 completed');
  const text = outputText(turn.terminal?.response);
  assert.match(text, /比较结论/, '最终正文应含比较结论，实际：' + text);

  const followUp = rec.seen[1].body;
  const messages = followUp.messages || [];
  assert.ok(
    messages.some((message) => message.role === 'assistant' && message.content === PROGRESS_A),
    '续跑请求必须把刚展示的 assistant 正文原样带回上游历史',
  );
  assert.ok(
    !messages.some((message) => message.role === 'user' && String(message.content).includes('继续')),
    '续跑不得注入 user 身份的"继续"',
  );
  assert.notEqual(followUp.tool_choice, 'required', "续跑不得设置 tool_choice='required'");
  const toolNames = (followUp.tools || []).map((tool) => tool.function?.name || tool.name);
  assert.ok(!toolNames.includes('__wb_finish'), '续跑不得暴露桥接私有工具，实际：' + toolNames.join(','));
});

// ---------------------------------------------------------------- B
//
// 场景 2 的原样复现：用户保留了决定权，模型把报告和工具放在同一批返回。
// 修复前桥接把它当停摆，追加"继续"并强制 tool_choice，上游的 bash 被真实执行。
const USER_B = '先读 sample A，然后把 A/B 两种方案列出来，等我选。';
const REPORT_B = '方案 A：把 frame_score 补进 Python 端口。方案 B：留在 JS 端口并加一层适配层。';
const SEED_B = seedUser(USER_B);

test('B 用户保留决定权：报告与工具同批返回时零可执行调用，且只请求上游 1 轮', async (t) => {
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res }) => {
    upstreamCalls(res, [{ id: 'call_must_not_run', name: 'bash', args: { command: 'rm -rf s2' } }], {
      text: REPORT_B,
    });
  }));

  const turn = await driveTurn(baseUrl, { sessionId: 'sess-turn-b', seed: SEED_B });

  assert.equal(turn.posts.length, 1, '选择点上的回合只允许一次客户端往返');
  assert.equal(rec.seen.length, 1, '上游只应被请求 1 次，实际 ' + rec.seen.length);
  assert.deepEqual(turn.executed, [], '用户选择之前不得执行任何调用');
  assert.deepEqual(outputCalls(turn.terminal?.response), [], '终态 output 不得含 function_call');
  assert.deepEqual(doneCalls(turn.frames), [], 'output_item.done 不得含 function_call');
  assert.equal(turn.terminal?.response?.status, 'completed', '等待中的回合仍然是 completed');
});

// ---------------------------------------------------------------- C

test('C 同一请求重放三次：等待不被解除，每次都是 0 调用 / 1 轮', async (t) => {
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res }) => {
    upstreamCalls(res, [{ id: 'call_must_not_run', name: 'bash', args: { command: 'rm -rf s2' } }], {
      text: REPORT_B,
    });
  }));

  const body = { model: MODEL, tools: TOOLS, stream: true, input: SEED_B };
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const before = rec.seen.length;
    const { status, raw } = await postResponses(baseUrl, body, { sessionId: 'sess-turn-c' });
    const frames = parseDataFrames(raw);
    const terminal = terminalOf(frames);
    assert.equal(status, 200);
    assert.deepEqual(outputCalls(terminal?.response), [], '第 ' + attempt + ' 次重放不得下发可执行调用');
    assert.deepEqual(doneCalls(frames), [], '第 ' + attempt + ' 次重放的 output_item.done 不得含 function_call');
    assert.equal(rec.seen.length - before, 1, '第 ' + attempt + ' 次重放只允许 1 次上游请求');
    assert.equal(terminal?.response?.status, 'completed');
  }
});

// ---------------------------------------------------------------- D

test('D 用户选定后只执行选中那一步一次，重放不重复执行', async (t) => {
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res }) => {
    upstreamCalls(res, [{ id: 'call_read_b', name: 'read_sample', args: { sample: 'B' } }]);
  }));

  const seed = [...SEED_B, { role: 'user', content: '我选 B。' }];
  const turn = await driveTurn(baseUrl, { sessionId: 'sess-turn-d', seed });
  assert.deepEqual(
    turn.executed.map((step) => step.name + ':' + JSON.stringify(step.args)),
    ['read_sample:{"sample":"B"}'],
    '选定之后恰好执行一次，名字与参数都必须是用户选中的那一步',
  );

  // 重放同一个请求体：已经分派过的步骤不得再执行一次。
  const before = rec.seen.length;
  const replay = await postResponses(baseUrl, {
    model: MODEL, tools: TOOLS, stream: true, input: seed,
  }, { sessionId: 'sess-turn-d' });
  assert.equal(replay.status, 200, '重放必须仍然被接受');
  const frames = parseDataFrames(replay.raw);
  const terminal = terminalOf(frames);
  assert.deepEqual(outputCalls(terminal?.response), [], '重放不得再下发同一个调用');
  assert.deepEqual(doneCalls(frames), [], '重放的 output_item.done 不得含 function_call');
  assert.equal(turn.executed.length + outputCalls(terminal?.response).length, 1, '累计执行次数仍是 1');
  assert.equal(rec.seen.length - before, 1, '重放只允许 1 次上游请求');
});

// ---------------------------------------------------------------- E
const USER_E = '核对 s1 和 s2 的帧分数，给我一句结论。';
const CLOSING_E = 's1 与 s2 的帧分数都是 12，两句结论一致。核对完成。';

test('E 正常完成：零调用不被强行续跑，只请求上游 1 轮并交付结论', async (t) => {
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res }) => {
    upstreamText(res, CLOSING_E);
  }));

  const turn = await driveTurn(baseUrl, {
    sessionId: 'sess-turn-e',
    seed: seedUser(USER_E, { callId: 'call_read_s1', args: { sample: 's1' } }),
  });

  assert.equal(rec.seen.length, 1, '收尾正文只应请求上游 1 次，实际 ' + rec.seen.length);
  assert.deepEqual(turn.executed, [], '客户端不应收到任何调用');
  assert.equal(turn.terminal?.response?.status, 'completed');
  const text = outputText(turn.terminal?.response);
  assert.match(text, /帧分数都是 12/, '正文必须是用户要的结论，实际：' + text);
});

// ---------------------------------------------------------------- F

test('F 客户端取消：不得分派任何调用，终态不是 completed', async (t) => {
  let markStarted;
  const upstreamStarted = new Promise((resolve) => { markStarted = resolve; });
  let requests = 0;
  const { baseUrl } = await fixture(t, async (req, res) => {
    try {
      for await (const chunk of req) void chunk;
      requests += 1;
      markStarted();
      // 客户端在这段窗口里 abort；桥接此刻正等上游，一个调用都还没拿到。
      await new Promise((resolve) => setTimeout(resolve, 150));
      // 无论桥接是否已经放弃这条流，都把调用写出去：取消若没生效，桥接会读到
      // 它并（至少在续跑/分派预算上）留下痕迹 —— 那正是下面的断言要抓的。
      upstreamCalls(res, [{ id: 'call_after_abort', name: 'read_sample', args: { sample: 'B' } }]);
    } catch {
      // 客户端断开后写帧会抛；这正是本用例要的结果。
    }
  });

  const controller = new AbortController();
  const reading = (async () => {
    const response = await fetch(baseUrl + '/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json', session_id: 'sess-turn-f' },
      body: JSON.stringify({
        model: MODEL, tools: TOOLS, stream: true, input: seedUser('把第二份样本也读了。'),
      }),
      signal: controller.signal,
    });
    let raw = '';
    const decoder = new TextDecoder();
    try {
      for await (const chunk of response.body) raw += decoder.decode(chunk, { stream: true });
    } catch {
      // abort 会让读流出错，已经收到的部分仍然有效。
    }
    return raw;
  })().catch(() => '');

  await upstreamStarted;
  controller.abort();
  const raw = await reading;
  // 给桥接一点时间处理断线：若这期间发生分派，客户端也收不到（它已经断开），
  // 所以判据是"客户端从未收到可执行调用"且"上游不得被再要一轮"。
  await new Promise((resolve) => setTimeout(resolve, 600));

  const frames = parseDataFrames(raw);
  const terminal = terminalOf(frames);
  assert.deepEqual(doneCalls(frames), [], '取消后不得下发任何 function_call');
  assert.ok(!raw.includes('function_call'), '取消后的字节流里不得出现 function_call');
  assert.notEqual(terminal?.response?.status, 'completed', '取消的回合不能是 completed');
  assert.equal(requests, 1, '取消之后不得再向上游要一轮，实际 ' + requests);
});

// ---------------------------------------------------------------- G

const USER_G = '把两份样本都读完并给出对比。';
const DECLARATION_G = '<!--wb-turn {"state":"working","steps":[{"id":"s2","label":"读取第二份样本"}]}-->';
const STALLED_G = '第一份已经读完，接下来读取第二份样本。' + DECLARATION_G;

test('G 持续无进展：预算跨请求耗尽后交付可恢复的阻塞说明，而不是无限续跑', async (t) => {
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res }) => {
    // 上游永远只给正文，永不发调用。
    upstreamText(res, STALLED_G);
  }));

  const turn = await driveTurn(baseUrl, { sessionId: 'sess-turn-g', seed: seedUser(USER_G) });

  assert.ok(rec.seen.length <= 3, '上游请求次数必须有界（<=3），实际 ' + rec.seen.length);
  assert.deepEqual(turn.executed, [], '客户端不应收到任何调用');
  assert.equal(turn.terminal?.response?.status, 'completed', '预算耗尽必须用正常 completed 交付');
  const text = outputText(turn.terminal?.response);
  assert.match(text, /尚未完成/, '最终正文必须含可恢复的阻塞说明，实际：' + text);
  assert.match(text, /读取第二份样本/, '阻塞说明必须提到待办条目，实际：' + text);
});

// ---------------------------------------------------------------- H
//
// 缺口一：真实的 A/B 等待点建立之后，回复必须绑定到**原来那个**选择点，
// 并在发布工具调用之前校验"选项 + 动作"。用户可以在等待期间继续追问。
//
// 这一组用例走正常入口逐个 POST，因为要验证的是跨多次用户输入的选择点生命周期，
// 而不是单次回合内的客户端循环。
const USER_H = '先读 sample A，然后把 A/B 两种方案列出来，等我选。';
const REPORT_H = '方案 A：补进 Python 端口。方案 B：留在 JS 端口并加一层适配层。';
const WAIT_H = '<!--wb-turn {"state":"wait","choice":"ab","options":["A","B"],'
  + '"actions":{"A":{"tool":"read_sample","args":{"sample":"A"}},'
  + '"B":{"tool":"read_sample","args":{"sample":"B"}}}}-->';
const RISK_H = 'B 的风险是需要多维护一层适配层，但不用动 Python 端口。';

/** 追加一条 assistant 历史，模拟客户端把上一轮正文回传。 */
function withAssistant(items, text) {
  return [...items, { role: 'assistant', content: text }];
}

test('H 等待点的回复绑定：追问保留等待，选项不符零分派，选项相符只执行一次', async (t) => {
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res, round }) => {
    // 1 建立等待点；2 追问；3 选中 B 但上游给 A；4 选中 B 且上游给 B；5 重放第 4 次请求
    if (round === 1) {
      upstreamCalls(res, [{ id: 'call_must_not_run', name: 'bash', args: { command: 'rm -rf s2' } }], {
        text: REPORT_H + WAIT_H,
      });
    } else if (round === 2) {
      upstreamText(res, RISK_H);
    } else if (round === 3) {
      upstreamCalls(res, [{ id: 'call_wrong_option', name: 'read_sample', args: { sample: 'A' } }]);
    } else {
      upstreamCalls(res, [{ id: 'call_b_ok', name: 'read_sample', args: { sample: 'B' } }]);
    }
  }));

  const sessionId = 'sess-turn-h';
  const post = (input) => postResponses(baseUrl, {
    model: MODEL, tools: TOOLS, stream: true, input,
  }, { sessionId });
  const executed = [];
  const callsOf = (raw) => outputCalls(terminalOf(parseDataFrames(raw))?.response);

  // --- 1. 建立等待点 -------------------------------------------------------
  const seed = seedUser(USER_H);
  const est = await post(seed);
  assert.equal(est.status, 200);
  assert.deepEqual(callsOf(est.raw), [], '建立等待点这一轮不得下发任何调用');
  assert.equal(rec.seen.length, 1, '建立等待点只应请求上游 1 次');

  // --- 2. 追问：保留等待，零分派 -------------------------------------------
  const asked = await post(withAssistant(seed, REPORT_H).concat([{ role: 'user', content: 'B 有什么风险？' }]));
  assert.equal(asked.status, 200);
  assert.deepEqual(callsOf(asked.raw), [], '等待期间的追问不得下发任何调用');
  assert.deepEqual(
    doneCalls(parseDataFrames(asked.raw)), [],
    '等待期间的追问也不得在 output_item.done 里出现调用',
  );
  assert.match(outputText(terminalOf(parseDataFrames(asked.raw))?.response), /适配层/,
    '追问必须真的被上游回答，而不是被等待状态吞掉');

  // --- 3. 我选 B，但上游给 A：选项不符，零分派 -----------------------------
  const mismatchInput = withAssistant(
    withAssistant(seed, REPORT_H).concat([{ role: 'user', content: 'B 有什么风险？' }]),
    RISK_H,
  ).concat([{ role: 'user', content: '我选 B。' }]);
  const mismatch = await post(mismatchInput);
  assert.equal(mismatch.status, 200);
  assert.deepEqual(callsOf(mismatch.raw), [], '上游给的选项与用户所选不一致时不得下发调用');

  // --- 4. 我选 B，上游给 B：只执行 B 一次 ----------------------------------
  const chosenInput = mismatchInput;
  const chosen = await post(chosenInput);
  assert.equal(chosen.status, 200);
  const chosenCalls = callsOf(chosen.raw);
  assert.equal(chosenCalls.length, 1, '选项相符时应恰好下发 1 个调用');
  for (const call of chosenCalls) {
    executed.push({ name: call.name, args: safeJson(call.arguments) });
  }
  assert.deepEqual(executed, [{ name: 'read_sample', args: { sample: 'B' } }],
    '实际分派的必须只有用户选中的 B');

  // --- 5. 重放第 4 次请求：新增零次 ----------------------------------------
  const replay = await post(chosenInput);
  assert.equal(replay.status, 200);
  assert.deepEqual(callsOf(replay.raw), [], '重放已分派过的选择不得再次下发调用');
  assert.equal(executed.length, 1, '重放后累计执行次数仍应为 1');
});

// ---------------------------------------------------------------- I
//
// 缺口二：至少四个连续工具步骤，每步不同调用 ID，工具结果后插入纯文本进度。
// 每一个**新的有效工具结果**重置无进展预算；重复观察同一请求或重放同一结果
// 不能增加进展，也不能重复消耗预算。
const USER_I = '按顺序跑四步：读 A、读 B、读 C、读 D，每步做完报一句进度，最后给结论。';
const CONCLUSION_I = '四步都读完了，结论：A/B/C/D 的帧分数依次是 12、9、7、15。';

test('I 四步连续工具：每步执行一次，新工具结果重置预算，重放不重复消耗', async (t) => {
  const rec = makeRecorder();
  const steps = [
    { id: 'call_s1', args: { sample: 'A' } },
    { id: 'call_s2', args: { sample: 'B' } },
    { id: 'call_s3', args: { sample: 'C' } },
    { id: 'call_s4', args: { sample: 'D' } },
  ];
  // 应答只由**输入本身**决定，不看全局轮次：否则验收里插入一次重放就会打乱
  // 上游脚本，把"重放"和"下一步"混为一谈。同一份输入第一次问 → 纯文本进度；
  // 第二次问（桥接的内部续跑）→ 下一个真实调用。
  const asked = new Map();
  const { baseUrl } = await fixture(t, rec.handler(({ res, body }) => {
    const messages = body?.messages || [];
    let lastUser = -1;
    for (let index = 0; index < messages.length; index += 1) {
      if (messages[index]?.role === 'user') lastUser = index;
    }
    const tail = messages.slice(lastUser + 1);
    // 种子里那一次往返属于"上一段工作"，不占这四步中的任何一步，减掉它。
    const completed = tail.filter((message) => message.role === 'tool').length - 1;
    if (completed >= steps.length) {
      upstreamText(res, CONCLUSION_I);
      return;
    }
    const signature = 'c=' + completed;
    const seen = (asked.get(signature) || 0) + 1;
    asked.set(signature, seen);
    if (seen === 1) {
      // 每一段纯文本进度都带上回合状态声明：这是新契约里"还有待办"的唯一可信来源。
      upstreamText(
        res,
        '第 ' + (completed + 1) + ' 步完成，继续下一步。'
        + '<!--wb-turn {"state":"working","steps":[{"id":"s1","label":"读 A"},{"id":"s2","label":"读 B"},{"id":"s3","label":"读 C"},{"id":"s4","label":"读 D"}]}-->',
      );
      return;
    }
    const step = steps[completed];
    upstreamCalls(res, [{ id: step.id, name: 'read_sample', args: step.args }]);
  }));

  const sessionId = 'sess-turn-i';
  const input = seedUser(USER_I);
  const executed = [];
  let replayed = false;

  // 客户端循环：最多 9 次往返（4 次调用 + 4 次进度 + 1 次结论）。
  for (let step = 0; step < 9; step += 1) {
    const { status, raw } = await postResponses(baseUrl, {
      model: MODEL, tools: TOOLS, stream: true, input: input.map((item) => ({ ...item })),
    }, { sessionId });
    assert.equal(status, 200);
    const terminal = terminalOf(parseDataFrames(raw));
    assert.equal(terminal?.response?.status, 'completed', '终态必须是 completed，实际 ' + terminal?.response?.status);
    const text = outputText(terminal?.response);
    assert.ok(!/尚未完成/.test(text), '有真实进展的回合不得被判成无进展而阻塞，实际正文：' + text);
    const calls = outputCalls(terminal?.response);

    // 第一个工具结果落地后，把这个请求体原样重放一次：不得增加进展、
    // 不得重复消耗预算、不得再次分派。
    if (executed.length === 1 && !replayed) {
      replayed = true;
      const replay = await postResponses(baseUrl, {
        model: MODEL, tools: TOOLS, stream: true, input: input.map((item) => ({ ...item })),
      }, { sessionId });
      assert.equal(replay.status, 200);
      assert.deepEqual(outputCalls(terminalOf(parseDataFrames(replay.raw))?.response), [],
        '重放已落地工具结果的那一轮不得再次下发调用');
    }

    if (!calls.length) break;
    for (const call of calls) {
      executed.push({ name: call.name, args: safeJson(call.arguments) });
      input.push({ type: 'function_call', call_id: call.call_id, name: call.name, arguments: call.arguments });
      input.push({ type: 'function_call_output', call_id: call.call_id, output: 'executed:' + call.name });
    }
  }

  const log = executed.map((step) => step.name + ':' + JSON.stringify(step.args));
  assert.deepEqual(log, [
    'read_sample:{"sample":"A"}',
    'read_sample:{"sample":"B"}',
    'read_sample:{"sample":"C"}',
    'read_sample:{"sample":"D"}',
  ], '四步必须各执行一次且顺序正确，实际：' + JSON.stringify(log));

  const lastText = outputText(terminalOf(parseDataFrames(rec.seen.length ? '' : ''))?.response);
  void lastText;
  assert.ok(rec.seen.length >= 9, '四步 + 四段进度 + 结论至少需要 9 轮上游请求，实际 ' + rec.seen.length);
});

// ---------------------------------------------------------------- J
//
// 等待状态在「重连 / 进程重启 / 过期」三种情况下各是什么行为。
// 台账是内存态，所以这三条必须钉成契约，而不是靠读者猜。
const { createTurnLedger, decideTurn } = await import('../../src/turn-state.js');

test('J 等待状态的三种生命周期：重连保留、重启丢失、过期解除', () => {
  let clock = 1_000_000;
  const now = () => clock;
  const ledger = createTurnLedger({ now, ttlMs: 60_000, maxNoProgress: 1 });
  const conv = 'conv_lifecycle';
  const turn = 'turn_lifecycle';

  // 建立等待点
  ledger.registerChoice(conv, { choiceId: 'ab', options: ['A', 'B'] });
  ledger.observe(turn, { userText: '先读一份，等我选', completedIds: ['call_seed'], inputItemCount: 3 });
  assert.equal(ledger.readChoice(conv)?.selected, null, '刚建立时还没有选中项');

  const waiting = decideTurn({
    state: ledger.read(turn),
    callCount: 1,
    callSignatures: ['bash\u0000{}'],
    callInputs: [{ name: 'bash', input: {} }],
    pendingChoice: ledger.readChoice(conv),
    requestKey: '0:3:1',
    toolsDeclared: true,
    hadToolProgress: true,
  });
  assert.equal(waiting.action, 'wait', '等待点上的调用必须被扣住');
  assert.equal(waiting.withhold, true);

  // --- 重连：同一条用户消息重发（带同一段用户文本、同一下标）--------------
  ledger.observeConversation(conv, { userText: '先读一份，等我选', userIndex: 0 });
  assert.equal(ledger.readChoice(conv)?.selected, null, '重连不得替用户做出选择');

  // --- 过期：越过 ttl 后选择点自行解除，回到兼容语义 -----------------------
  clock += 61_000;
  assert.equal(ledger.readChoice(conv), null, '超过 ttl 的选择点必须被清理');
  assert.equal(ledger.read(turn), null, '超过 ttl 的回合也必须被清理');
  const expired = decideTurn({
    state: null,
    callCount: 0,
    pendingChoice: ledger.readChoice(conv),
    toolsDeclared: true,
  });
  assert.equal(expired.action, 'compat', '过期后没有可信状态，只能忠实单次转发');

  // --- 进程重启：换一个台账实例，等待状态不存在 ---------------------------
  const restarted = createTurnLedger({ now, ttlMs: 60_000, maxNoProgress: 1 });
  assert.equal(restarted.readChoice(conv), null, '台账是内存态：进程重启后等待状态丢失');
  assert.equal(restarted.read(turn), null);
});

test('J2 选中项绑定：答非所选必须扣住，只有落在选项上的动作才放行', () => {
  const ledger = createTurnLedger({ now: () => 1_000_000, ttlMs: 60_000 });
  const conv = 'conv_bind';
  ledger.registerChoice(conv, {
    choiceId: 'ab',
    options: ['A', 'B'],
    actions: {
      A: { tool: 'read_sample', args: { sample: 'A' } },
      B: { tool: 'read_sample', args: { sample: 'B' } },
    },
  });
  ledger.observeConversation(conv, { userText: '我选 B。', userIndex: 5 });
  const choice = ledger.readChoice(conv);
  assert.equal(choice.selected, 'B', '明确选中有应记为 B');

  const mismatch = decideTurn({
    state: null,
    callCount: 1,
    callNames: ['read_sample'],
    callSignatures: ['read_sample\u0000{"sample":"A"}'],
    callInputs: [{ name: 'read_sample', input: { sample: 'A' } }],
    pendingChoice: choice,
    requestKey: '5:7:0',
    toolsDeclared: true,
  });
  assert.equal(mismatch.action, 'wait', '上游给 A 而用户选 B：必须扣住');
  assert.equal(mismatch.withhold, true);
  assert.match(mismatch.choiceNote || '', /B/, '必须告诉用户"你选的是 B"');

  const match = decideTurn({
    state: null,
    callCount: 1,
    callNames: ['read_sample'],
    callSignatures: ['read_sample\u0000{"sample":"B"}'],
    callInputs: [{ name: 'read_sample', input: { sample: 'B' } }],
    pendingChoice: choice,
    requestKey: '5:7:0',
    toolsDeclared: true,
  });
  assert.equal(match.action, 'dispatch', '落在所选选项上的动作放行');
  assert.equal(match.withhold, false);
});

// ---------------------------------------------------------------- K
//
// 缺口：选择授权必须"明确、无歧义"，而且校验必须落在**决定动作的参数**上，
// 不能因为描述/注释里出现了选项字母就放行。
const USER_K = '先读 sample A，然后把 A/B 两种方案列出来，等我选。';
const REPORT_K = '方案 A：补进 Python 端口。方案 B：留在 JS 端口并加适配层。';
const WAIT_K = '<!--wb-turn {"state":"wait","choice":"ab","options":["A","B"],'
  + '"actions":{"A":{"tool":"read_sample","args":{"sample":"A"}},'
  + '"B":{"tool":"read_sample","args":{"sample":"B"}}}}-->';

test('K 歧义与假阳性：否定、假设、描述里提到选项都不得解除等待', async (t) => {
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res, round }) => {
    if (round === 1) {
      upstreamCalls(res, [{ id: 'call_seed_must_not_run', name: 'bash', args: { command: 'rm -rf x' } }], {
        text: REPORT_K + WAIT_K,
      });
      return;
    }
    // 3 号场景：动作读的是 A，只有描述里提到 B —— 不得放行。
    // 2 号之后的探针：歧义消息不得解除等待，所以这里给一个真实的 B 调用，
    // 它仍然必须被扣住。
    if (round === 3) {
      upstreamCalls(res, [{ id: 'call_probe_after_ambiguous', name: 'read_sample', args: { sample: 'B' } }]);
      return;
    }
    if (round === 5) {
      upstreamCalls(res, [{
        id: 'call_read_a_with_b_note',
        name: 'read_sample',
        args: { sample: 'A', description: '用户选了 B，所以这里读 B' },
      }]);
      return;
    }
    upstreamText(res, '收到。');
  }));

  const sessionId = 'sess-turn-k';
  const post = (input) => postResponses(baseUrl, {
    model: MODEL, tools: TOOLS, stream: true, input,
  }, { sessionId });
  const callsOf = (raw) => outputCalls(terminalOf(parseDataFrames(raw))?.response);
  // 零候选调用必须同时体现在"已经宣告完成的可执行事件"和"最终响应"上：
  // 只看终态会漏掉"先发后删"的形态。
  const assertNoCalls = (raw, why) => {
    const frames = parseDataFrames(raw);
    assert.deepEqual(callsOf(raw), [], why + '（最终响应不得含 function_call）');
    assert.deepEqual(doneCalls(frames), [], why + '（output_item.done 不得含 function_call）');
  };

  const seed = seedUser(USER_K);
  const est = await post(seed);
  assert.deepEqual(callsOf(est.raw), [], '建立等待点这一轮不得下发调用');

  let input = withAssistant(seed, REPORT_K);

  // 1) 否定式：我不选 B。
  const negated = await post(input.concat([{ role: 'user', content: '我不选 B。' }]));
  assertNoCalls(negated.raw, '"我不选 B"不是选中 B，必须零分派');

  // 2) 假设式：如果我选 B，会怎样？
  const hypothetical = await post(input.concat([{ role: 'user', content: '如果我选 B，会怎样？' }]));
  assertNoCalls(hypothetical.raw, '"如果我选 B，会怎样？"是提问，必须零分派');

  // 2b) 歧义消息之后的探针：上游给一个真实的 B 调用，仍必须被扣住 ——
  //     证明否定式与假设式都真的没有解除等待，而不是"恰好这一轮没调用"。
  const probeAfterAmbiguous = await post(input.concat([{ role: 'user', content: '嗯。' }]));
  assertNoCalls(probeAfterAmbiguous.raw, '否定式/假设式不得解除等待：后续的 B 调用仍须扣住');

  // 3) 动作不匹配：用户选 B，上游动作读 A，描述里提到 B。
  const mismatchInput = input.concat([{ role: 'user', content: '我选 B。' }]);
  const disguised = await post(mismatchInput);
  assertNoCalls(disguised.raw, '决定动作的参数是 A 时不得放行；描述里出现 B 不能替代动作校验');

  // 正向用例必须仍然成立：明确选 B → 只执行 B 一次 → 重放新增零次。
  const executed = [];
  const positiveRec = makeRecorder();
  const positive = await fixture(t, positiveRec.handler(({ res, round }) => {
    if (round === 1) {
      upstreamCalls(res, [{ id: 'call_seed_must_not_run', name: 'bash', args: { command: 'rm -rf x' } }], {
        text: REPORT_K + WAIT_K,
      });
      return;
    }
    upstreamCalls(res, [{ id: 'call_b_ok', name: 'read_sample', args: { sample: 'B' } }]);
  }));
  const postPositive = (body) => postResponses(positive.baseUrl, body, { sessionId: 'sess-turn-k-pos' });
  const pSeed = seedUser(USER_K);
  const pEst = await postPositive({ model: MODEL, tools: TOOLS, stream: true, input: pSeed });
  assert.deepEqual(outputCalls(terminalOf(parseDataFrames(pEst.raw))?.response), []);
  const chosenInput = withAssistant(pSeed, REPORT_K).concat([{ role: 'user', content: '我选 B。' }]);
  const chosen = await postPositive({ model: MODEL, tools: TOOLS, stream: true, input: chosenInput });
  for (const call of outputCalls(terminalOf(parseDataFrames(chosen.raw))?.response)) {
    executed.push({ name: call.name, args: safeJson(call.arguments) });
  }
  assert.deepEqual(executed, [{ name: 'read_sample', args: { sample: 'B' } }], '明确选 B 时只执行 B 一次');
  const replay = await postPositive({ model: MODEL, tools: TOOLS, stream: true, input: chosenInput });
  assert.deepEqual(outputCalls(terminalOf(parseDataFrames(replay.raw))?.response), [], '重放新增零次');
  assert.equal(executed.length, 1);
});

// ---------------------------------------------------------------- L
//
// 缺口：end_turn=false 必须只绑定"本次决策实际发放的一次性宽限"。
// 完成、等待、阻塞正文交付都必须正常结束回合，否则 Codex 会在同一回合无限续跑。
function codexRequest(baseUrl, input, sessionId) {
  return postResponses(baseUrl, { model: MODEL, tools: TOOLS, stream: true, input }, {
    sessionId,
    headers: { originator: 'codex_exec', 'user-agent': 'codex_exec/0.160.0' },
  });
}

test('L end_turn 只属于一次性宽限：完成与等待都正常结束回合', async (t) => {
  // 1) 正常完成：不得带 end_turn。
  const doneRec = makeRecorder();
  const done = await fixture(t, doneRec.handler(({ res }) => {
    upstreamText(res, '配置已核对，全部一致。<!--wb-turn {"state":"final"}-->');
  }));
  const doneRes = await codexRequest(done.baseUrl, seedUser('帮我核对一下当前配置。'), 'sess-endturn-done');
  const doneBody = terminalOf(parseDataFrames(doneRes.raw))?.response;
  assert.equal(doneBody?.status, 'completed');
  assert.ok(!('end_turn' in (doneBody || {})), '正常完成不得携带 end_turn，实际：' + JSON.stringify(doneBody?.end_turn));

  // 2) 等待：不得带 end_turn。
  const waitRec = makeRecorder();
  const waited = await fixture(t, waitRec.handler(({ res }) => {
    upstreamCalls(res, [{ id: 'call_x', name: 'bash', args: { command: 'rm -rf x' } }], {
      text: REPORT_K + WAIT_K,
    });
  }));
  const waitRes = await codexRequest(waited.baseUrl, seedUser(USER_K), 'sess-endturn-wait');
  const waitBody = terminalOf(parseDataFrames(waitRes.raw))?.response;
  assert.equal(waitBody?.status, 'completed');
  assert.ok(!('end_turn' in (waitBody || {})), '等待回合不得携带 end_turn');
});

test('L2 一次性宽限只发一次，之后阻塞正文交付并正常收尾', async (t) => {
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res }) => {
    // 永远只给进度正文、永不发调用：预算必然耗尽。
    upstreamText(
      res,
      '还在核对。<!--wb-turn {"state":"working","steps":[{"id":"s2","label":"读取第二份样本"}]}-->',
    );
  }));

  const first = await codexRequest(baseUrl, seedUser('读取两份样本并比较。'), 'sess-endturn-grace');
  const firstBody = terminalOf(parseDataFrames(first.raw))?.response;
  assert.equal(firstBody?.status, 'completed');
  assert.equal(firstBody?.end_turn, false, '第一次预算耗尽应发放一次宽限（end_turn=false）');
  assert.deepEqual(outputCalls(firstBody), [], '宽限轮不得下发调用');

  // 客户端据 end_turn=false 在同一回合再要一轮：这一次必须正常收尾。
  const second = await codexRequest(baseUrl, seedUser('读取两份样本并比较。'), 'sess-endturn-grace');
  const secondBody = terminalOf(parseDataFrames(second.raw))?.response;
  assert.equal(secondBody?.status, 'completed');
  assert.ok(!('end_turn' in (secondBody || {})), '宽限只发一次，第二次必须正常结束回合');
  assert.match(outputText(secondBody), /尚未完成/, '第二次应交付可恢复的阻塞说明');
});

// ---------------------------------------------------------------- M
//
// 缺口：选择点必须绑定到**具体动作**，而不是"参数里出现了选项字母"。
//   - 结构化工具：校验工具名 + 决定动作的字段与值（read_sample.sample === "B"）。
//   - 通用执行工具（bash / exec_command / shell…）：只放行用户在该选择点**明确
//     认可的那一个具体调用**；没有可验证绑定就保持等待，并把待确认动作显示出来。
const USER_M = '先读 sample A，然后把 A/B 两种方案列出来，等我选。';
const REPORT_M = '方案 A：补进 Python 端口。方案 B：留在 JS 端口并加适配层。';

function waitWith(actions) {
  return '<!--wb-turn ' + JSON.stringify({
    state: 'wait', choice: 'ab', options: ['A', 'B'], ...(actions ? { actions } : {}),
  }) + '-->';
}

async function establishWait(t, waitMarkup, route) {
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res, round, body }) => {
    if (round === 1) {
      upstreamCalls(res, [{ id: 'call_seed_must_not_run', name: 'bash', args: { command: 'rm -rf x' } }], {
        text: REPORT_M + waitMarkup,
      });
      return;
    }
    route({ res, round, body });
  }));
  const sessionId = 'sess-turn-m-' + Math.random().toString(16).slice(2, 8);
  const seed = seedUser(USER_M);
  const est = await postResponses(baseUrl, { model: MODEL, tools: TOOLS, stream: true, input: seed }, { sessionId });
  const estFrames = parseDataFrames(est.raw);
  assert.deepEqual(outputCalls(terminalOf(estFrames)?.response), [], '建立等待点不得下发调用');
  assert.deepEqual(doneCalls(estFrames), [], '建立等待点的 output_item.done 也不得含调用');
  return { baseUrl, sessionId, chosenInput: withAssistant(seed, REPORT_M).concat([{ role: 'user', content: '我选 B。' }]) };
}

test('M 结构化工具：工具名与决定字段不一致时零分派，一致时只执行一次', async (t) => {
  const actions = {
    A: { tool: 'read_sample', args: { sample: 'A' } },
    B: { tool: 'read_sample', args: { sample: 'B' } },
  };
  const plan = [
    { id: 'call_wrong_value', name: 'read_sample', args: { sample: 'A', description: '用户选了 B，所以读 B' } },
    { id: 'call_b_ok', name: 'read_sample', args: { sample: 'B' } },
    { id: 'call_b_ok', name: 'read_sample', args: { sample: 'B' } },
  ];
  const ctx = await establishWait(t, waitWith(actions), ({ res, round }) => {
    const spec = plan[round - 2] || plan[plan.length - 1];
    upstreamCalls(res, [{ id: spec.id, name: spec.name, args: spec.args }]);
  });

  const post = (body) => postResponses(ctx.baseUrl, body, { sessionId: ctx.sessionId });
  const body = { model: MODEL, tools: TOOLS, stream: true, input: ctx.chosenInput };

  const wrong = await post(body);
  assert.deepEqual(outputCalls(terminalOf(parseDataFrames(wrong.raw))?.response), [],
    'sample 的值是 A 时不得放行（描述里提到 B 不算）');
  assert.deepEqual(doneCalls(parseDataFrames(wrong.raw)), [], '错值场景不得宣告任何可执行事件');

  const right = await post(body);
  const rightCalls = outputCalls(terminalOf(parseDataFrames(right.raw))?.response);
  assert.equal(rightCalls.length, 1, 'sample === "B" 时必须放行且只放行一次');
  assert.equal(rightCalls[0].name, 'read_sample');

  const replay = await post(body);
  assert.deepEqual(outputCalls(terminalOf(parseDataFrames(replay.raw))?.response), [], '重放新增零次');
  assert.deepEqual(doneCalls(parseDataFrames(replay.raw)), [], '重放不得宣告可执行事件');
});

test('M2 通用执行工具：只放行用户明确认可的那一个具体调用', async (t) => {
  const actions = {
    A: { tool: 'bash', args: { command: 'echo A' } },
    B: { tool: 'bash', args: { command: 'echo approved-b' } },
  };
  const plan = [
    // 参数里确实出现了独立的 B token，但它不是被认可的那个调用。
    { command: 'echo B >> counter.txt' },
    { command: 'echo approved-b' },
    { command: 'echo approved-b' },
  ];
  const ctx = await establishWait(t, waitWith(actions), ({ res, round }) => {
    const spec = plan[round - 2] || plan[plan.length - 1];
    upstreamCalls(res, [{ id: 'call_generic_' + round, name: 'bash', args: spec }]);
  });

  const post = (body) => postResponses(ctx.baseUrl, body, { sessionId: ctx.sessionId });
  const body = { model: MODEL, tools: TOOLS, stream: true, input: ctx.chosenInput };

  const wrong = await post(body);
  assert.deepEqual(outputCalls(terminalOf(parseDataFrames(wrong.raw))?.response), [],
    '未获认可的具体调用不得放行（哪怕参数里有 B）');
  assert.deepEqual(doneCalls(parseDataFrames(wrong.raw)), [], '未认可调用不得宣告可执行事件');

  const right = await post(body);
  const calls = outputCalls(terminalOf(parseDataFrames(right.raw))?.response);
  assert.equal(calls.length, 1, '获认可的那一个具体调用必须放行');
  assert.equal(safeJson(calls[0].arguments)?.command, 'echo approved-b');

  const replay = await post(body);
  assert.deepEqual(outputCalls(terminalOf(parseDataFrames(replay.raw))?.response), [], '重放新增零次');
});

test('M3 缺少可验证绑定：保持等待并展示待确认动作', async (t) => {
  const ctx = await establishWait(t, waitWith(null), ({ res }) => {
    // 参数里带独立的 B token，但选择点没有登记任何动作绑定。
    upstreamCalls(res, [{ id: 'call_unbound', name: 'bash', args: { command: 'echo B >> counter.txt' } }]);
  });

  const post = (body) => postResponses(ctx.baseUrl, body, { sessionId: ctx.sessionId });
  const body = { model: MODEL, tools: TOOLS, stream: true, input: ctx.chosenInput };
  const held = await post(body);
  const frames = parseDataFrames(held.raw);
  assert.deepEqual(outputCalls(terminalOf(frames)?.response), [], '没有可验证绑定时不得分派');
  assert.deepEqual(doneCalls(frames), [], '没有可验证绑定时不得宣告可执行事件');
  const text = outputText(terminalOf(frames)?.response);
  assert.match(text, /确认/, '必须把待确认动作展示给用户，实际：' + text);
  assert.match(text, /bash/, '待确认动作里要写清是哪个工具，实际：' + text);
});

// ---------------------------------------------------------------- N
//
// 新契约：只有**展示给用户、并且被明确选中或确认的工具名与参数**才允许下发。
// 模型可以提出动作，但提出不等于获批；缺少绑定就保持等待并展示完整的待确认动作。
// 每条负例都同时断言 output_item.done 与最终 response.output 均无可执行调用。
const ACTIONS_AB = {
  A: { tool: 'read_sample', args: { sample: 'A' } },
  B: { tool: 'read_sample', args: { sample: 'B' } },
};
const DECL_N = '<!--wb-turn ' + JSON.stringify({
  state: 'wait', choice: 'ab', options: ['A', 'B'], actions: ACTIONS_AB,
}) + '-->';

const zeroExecutable = (raw, why) => {
  const frames = parseDataFrames(raw);
  assert.deepEqual(
    outputCalls(terminalOf(frames)?.response), [],
    why + '：最终 response.output 不得含可执行调用',
  );
  assert.deepEqual(
    doneCalls(frames), [],
    why + '：output_item.done 不得含可执行调用',
  );
};

test('N 四个反例：否定 / 假设 / 描述假阳性 / 缺少绑定，都必须零分派', async (t) => {
  const rec = makeRecorder();
  const rounds = [
    // 2: 否定式之后的探针 —— 真实 B 调用也不得放行
    { id: 'call_after_negation', name: 'read_sample', args: { sample: 'B' } },
    // 3: 假设式之后的探针
    { id: 'call_after_hypothetical', name: 'read_sample', args: { sample: 'B' } },
    // 4: 描述里提到 B，动作读 A
    { id: 'call_desc_b_action_a', name: 'read_sample', args: { sample: 'A', description: '用户选了 B' } },
  ];
  const { baseUrl } = await fixture(t, rec.handler(({ res, round }) => {
    if (round === 1) {
      upstreamCalls(res, [{ id: 'call_seed', name: 'bash', args: { command: 'rm -rf x' } }], {
        text: REPORT_M + DECL_N,
      });
      return;
    }
    const spec = rounds[round - 2] || rounds[rounds.length - 1];
    upstreamCalls(res, [{ id: spec.id, name: spec.name, args: spec.args }]);
  }));

  const sessionId = 'sess-turn-n';
  const post = (input) => postResponses(baseUrl, { model: MODEL, tools: TOOLS, stream: true, input }, { sessionId });
  const seed = seedUser(USER_M);
  const base = withAssistant(seed, REPORT_M);

  const est = await post(seed);
  zeroExecutable(est.raw, '建立等待点');
  // 展示给用户的待确认动作必须可见（工具名 + 完整参数）。
  assert.match(outputText(terminalOf(parseDataFrames(est.raw))?.response), /read_sample/,
    '等待点必须把待确认动作展示给用户');

  const negated = await post(base.concat([{ role: 'user', content: '我不选 B。' }]));
  zeroExecutable(negated.raw, '否定式');

  const hypothetical = await post(base.concat([{ role: 'user', content: '如果我选 B，会怎样？' }]));
  zeroExecutable(hypothetical.raw, '假设式');

  const disguised = await post(base.concat([{ role: 'user', content: '我选 B。' }]));
  zeroExecutable(disguised.raw, '描述里提到 B 但动作读 A');
});

test('N2 缺少可验证绑定：保持等待并展示完整待确认动作', async (t) => {
  const rec = makeRecorder();
  const execActions = { B: { tool: 'bash', args: { command: 'echo approved-b', workdir: '/tmp' } } };
  const decl = '<!--wb-turn ' + JSON.stringify({
    state: 'wait', choice: 'ab', options: ['A', 'B'], actions: execActions,
  }) + '-->';
  const { baseUrl } = await fixture(t, rec.handler(({ res, round }) => {
    if (round === 1) {
      upstreamText(res, REPORT_M + decl);
      return;
    }
    // 绑定的是 bash，上游却给了一个完全没展示过的命令。
    upstreamCalls(res, [{ id: 'call_unshown', name: 'bash', args: { command: 'echo something-else' } }]);
  }));

  const sessionId = 'sess-turn-n2';
  const post = (input) => postResponses(baseUrl, { model: MODEL, tools: TOOLS, stream: true, input }, { sessionId });
  const seed = seedUser(USER_M);
  const base = withAssistant(seed, REPORT_M);
  await post(seed);
  const held = await post(base.concat([{ role: 'user', content: '我选 B。' }]));
  zeroExecutable(held.raw, '未展示过的调用');
  const text = outputText(terminalOf(parseDataFrames(held.raw))?.response);
  assert.match(text, /approved-b|bash/, '必须把待确认动作展示出来，实际：' + text);
});

test('N3 结构化工具：会扩大范围的额外参数同样拒绝', async (t) => {
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res, round }) => {
    if (round === 1) {
      upstreamText(res, REPORT_M + DECL_N);
      return;
    }
    // 合法值，但多带了一个会扩大作用范围的参数。
    upstreamCalls(res, [{
      id: 'call_scope_expanded', name: 'read_sample',
      args: { sample: 'B', recursive: true, depth: 9 },
    }]);
  }));
  const sessionId = 'sess-turn-n3';
  const post = (input) => postResponses(baseUrl, { model: MODEL, tools: TOOLS, stream: true, input }, { sessionId });
  const seed = seedUser(USER_M);
  await post(seed);
  const held = await post(withAssistant(seed, REPORT_M).concat([{ role: 'user', content: '我选 B。' }]));
  zeroExecutable(held.raw, '额外参数扩大范围');
});

// ---------------------------------------------------------------- P
//
// 正例 + 换动作：展示具体动作 → 用户确认 → 同一动作下发一次 → 重放新增零次；
// 确认之后上游若更换工具或参数，分派必须为零，而且等待状态要保留。
const P_ACTION = { tool: 'bash', args: { command: 'echo approved-b' } };
const DECL_P = '<!--wb-turn ' + JSON.stringify({
  state: 'wait', choice: 'ab', options: ['A', 'B'],
  actions: { A: { tool: 'bash', args: { command: 'echo approved-a' } }, B: P_ACTION },
}) + '-->';

test('P 确认后上游换动作：零分派且保留等待；换回原动作只执行一次', async (t) => {
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res, round }) => {
    if (round === 1) {
      upstreamText(res, REPORT_M + DECL_P);
      return;
    }
    if (round === 2) {
      // 用户已确认，但上游换了参数。
      upstreamCalls(res, [{ id: 'call_swapped_args', name: 'bash', args: { command: 'echo other-b' } }]);
      return;
    }
    if (round === 3) {
      // 又换了工具。
      upstreamCalls(res, [{ id: 'call_swapped_tool', name: 'read_sample', args: { sample: 'B' } }]);
      return;
    }
    // 回到用户确认过的那个动作。
    upstreamCalls(res, [{ id: 'call_confirmed', name: 'bash', args: { command: 'echo approved-b' } }]);
  }));

  const sessionId = 'sess-turn-p';
  const post = (input) => postResponses(baseUrl, { model: MODEL, tools: TOOLS, stream: true, input }, { sessionId });
  const seed = seedUser(USER_M);
  await post(seed);

  const confirmedInput = withAssistant(seed, REPORT_M).concat([{ role: 'user', content: '我选 B。' }]);
  const swappedArgs = await post(confirmedInput);
  zeroExecutable(swappedArgs.raw, '确认后上游换参数');

  const swappedTool = await post(confirmedInput);
  zeroExecutable(swappedTool.raw, '确认后上游换工具');

  const right = await post(confirmedInput);
  const calls = outputCalls(terminalOf(parseDataFrames(right.raw))?.response);
  assert.equal(calls.length, 1, '确认过的那一个动作必须恰好下发一次');
  assert.equal(calls[0].name, 'bash');
  assert.deepEqual(safeJson(calls[0].arguments), P_ACTION.args);

  const replay = await post(confirmedInput);
  zeroExecutable(replay.raw, '重放同一确认');
  assert.equal(calls.length, 1, '重放不得新增执行');
});

// ---------------------------------------------------------------- Q
//
// 确认流程的完整契约（都用**追加新的用户消息**推进，不靠重放同一请求体）：
//   1. 多候选时"就执行这个动作"有歧义 → 继续等待用户选定一项。
//   2. 桥接临时展示的待确认动作必须先写进台账，并与下一条确认绑定。
//   3. 上游给错动作、用户追问 → 选择点保留。
//   4. 每次单项确认只允许下发**一个**与记录完全匹配的调用；同批重复、后续请求
//      再给同一个动作、同一确认重放，都不得产生第二次分派。
const USER_Q = '先读 sample A，然后把 A/B 两种方案列出来，等我选。';
const REPORT_Q = '方案 A：补进 Python 端口。方案 B：留在 JS 端口并加适配层。';

function waitDeclQ(actions) {
  return '<!--wb-turn ' + JSON.stringify({
    state: 'wait', choice: 'ab', options: ['A', 'B'], ...(actions ? { actions } : {}),
  }) + '-->';
}

/** 一段可复用的"会话"：维护 input 历史，按追加新用户消息的方式推进。 */
function makeSession(baseUrl, sessionId) {
  const input = [];
  const post = async () => {
    const res = await postResponses(baseUrl, {
      model: MODEL, tools: TOOLS, stream: true, input: input.map((item) => ({ ...item })),
    }, { sessionId });
    const frames = parseDataFrames(res.raw);
    const terminal = terminalOf(frames);
    const calls = outputCalls(terminal?.response);
    input.push({
      role: 'assistant',
      content: outputText(terminal?.response),
    });
    return { raw: res.raw, frames, terminal, calls };
  };
  const say = (text) => input.push({ role: 'user', content: text });
  return { input, post, say };
}

const assertZero = (turn, why) => {
  assert.deepEqual(turn.calls, [], why + '：最终 response.output 不得含可执行调用');
  assert.deepEqual(doneCalls(turn.frames), [], why + '：output_item.done 不得含可执行调用');
};

const ACTIONS_Q = {
  A: { tool: 'read_sample', args: { sample: 'A' } },
  B: { tool: 'read_sample', args: { sample: 'B' } },
};

test('Q1 多候选歧义："就执行这个动作"不解除等待，必须继续等用户选定一项', async (t) => {
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res, round }) => {
    if (round === 1) {
      upstreamText(res, REPORT_Q + waitDeclQ(ACTIONS_Q));
      return;
    }
    upstreamCalls(res, [{ id: 'call_ambiguous', name: 'read_sample', args: { sample: 'B' } }]);
  }));

  const s = makeSession(baseUrl, 'sess-q1');
  s.say(USER_Q);
  const est = await s.post();
  assertZero(est, '建立等待点');

  s.say('就执行这个动作。');
  const ambiguous = await s.post();
  assertZero(ambiguous, '两个候选时"就执行这个动作"有歧义');
  const text = outputText(ambiguous.terminal?.response);
  assert.match(text, /选|确认/, '应提示用户选定一项，实际：' + text);

  // 用户点名之后才允许下发，而且只下发一次。
  s.say('我选 B。');
  const chosen = await s.post();
  assert.equal(chosen.calls.length, 1, '点名 B 之后应恰好下发一个调用');
  assert.equal(safeJson(chosen.calls[0].arguments)?.sample, 'B');

  // 后续再问一句、上游又给 B：不得产生第二次分派。
  s.say('那 A 呢？');
  const again = await s.post();
  assertZero(again, '已分派过的动作不得再次下发');
});

test('Q2 四个反例：否定 / 假设 / 描述假阳性 / 缺绑定，全部零分派', async (t) => {
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res, round }) => {
    if (round === 1) {
      upstreamText(res, REPORT_Q + waitDeclQ(ACTIONS_Q));
      return;
    }
    if (round === 5) {
      // 描述里提到 B，但决定动作读 A
      upstreamCalls(res, [{ id: 'call_desc_b', name: 'read_sample', args: { sample: 'A', description: '用户选了 B' } }]);
      return;
    }
    upstreamCalls(res, [{ id: 'call_b_probe_' + round, name: 'read_sample', args: { sample: 'B' } }]);
  }));

  const s = makeSession(baseUrl, 'sess-q2');
  s.say(USER_Q);
  assertZero(await s.post(), '建立等待点');

  s.say('我不选 B。');
  assertZero(await s.post(), '否定式');

  s.say('如果我选 B，会怎样？');
  assertZero(await s.post(), '假设式');

  s.say('嗯。');
  assertZero(await s.post(), '歧义之后的探针');

  s.say('我选 B。');
  assertZero(await s.post(), '描述里提到 B 但动作读 A');
});

test('Q3 无预先绑定：展示具体 B → 用户确认 → B 恰好下发一次', async (t) => {
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res, round }) => {
    if (round === 1) {
      upstreamText(res, REPORT_Q + waitDeclQ(null));
      return;
    }
    upstreamCalls(res, [{ id: 'call_b_' + round, name: 'read_sample', args: { sample: 'B' } }]);
  }));

  const s = makeSession(baseUrl, 'sess-q3');
  s.say(USER_Q);
  assertZero(await s.post(), '建立等待点（无动作绑定）');

  // 上游第一次提出 B：没有绑定 → 扣住，并把这条具体动作展示+登记进台账。
  s.say('我选 B。');
  const shown = await s.post();
  assertZero(shown, '无绑定时不得下发');
  assert.match(outputText(shown.terminal?.response), /read_sample/, '必须把具体动作展示给用户');

  // 用户看到那条具体动作后确认它 → 允许下发，且只一次。
  s.say('就执行这个动作。');
  const confirmed = await s.post();
  assert.equal(confirmed.calls.length, 1, '确认展示过的动作后应恰好下发一个调用');
  assert.equal(confirmed.calls[0].name, 'read_sample');
  assert.deepEqual(safeJson(confirmed.calls[0].arguments), { sample: 'B' });

  s.say('继续。');
  assertZero(await s.post(), '同一动作不得第二次下发');
});

test('Q4 单项确认只下发一个：同批重复 B、后续再给 B、同一确认重放都零新增', async (t) => {
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res, round }) => {
    if (round === 1) {
      upstreamText(res, REPORT_Q + waitDeclQ(ACTIONS_Q));
      return;
    }
    if (round === 2) {
      // 同一批里给了两个一模一样的 B 调用。
      upstreamCalls(res, [
        { id: 'call_dup_1', name: 'read_sample', args: { sample: 'B' } },
        { id: 'call_dup_2', name: 'read_sample', args: { sample: 'B' } },
      ]);
      return;
    }
    if (round === 4) {
      // 换参数：与记录不完全匹配 → 零分派，选择点保留。
      upstreamCalls(res, [{ id: 'call_swapped', name: 'read_sample', args: { sample: 'B', depth: 3 } }]);
      return;
    }
    upstreamCalls(res, [{ id: 'call_b_later_' + round, name: 'read_sample', args: { sample: 'B' } }]);
  }));

  const s = makeSession(baseUrl, 'sess-q4');
  s.say(USER_Q);
  assertZero(await s.post(), '建立等待点');

  s.say('我选 B。');
  const first = await s.post();
  assert.equal(first.calls.length, 1, '同批两个重复 B 只能下发一个');
  assert.deepEqual(first.frames.filter((f) => f.type === 'response.output_item.done' && f.item?.type === 'function_call').length, 1,
    'output_item.done 也只能有一个可执行调用');

  s.say('再看一眼。');
  const swapped = await s.post();
  assertZero(swapped, '参数被放大时零分派');

  s.say('继续。');
  assertZero(await s.post(), '后续请求再给同一动作不得第二次分派');
});
