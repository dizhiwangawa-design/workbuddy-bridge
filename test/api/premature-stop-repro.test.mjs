import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

/**
 * 「回合停摆 / 工具调用丢失」的离线确定性复现。
 *
 * 所有用例都用本地伪上游精确控制 WorkBuddy 的 SSE 帧，再打向桥接的三个入口，
 * 断言桥接**下发给客户端**的字节，而不是断言上游收到了什么。这是这套用例存在
 * 的理由：2026-11 的三轮误修都是「单测只测得到注入了对不对，测不到根本没注入」，
 * 所以这里一律从客户端视角取证。
 *
 * 每个用例都注明「修复前的表现」，方便回归时判断是不是打回了旧行为。
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-premature-stop-'));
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

const BAR = '\u{FF5C}\u{FF5C}';
const DSML_OPEN = `<${BAR}DSML${BAR} calls>`;
const DSML_INVOKE = (name) => `<${BAR}DSML${BAR} invoke name="${name}">`;
const DSML_PARAM = (name, body) => `<${BAR}DSML${BAR} parameter name="${name}" string="true">${body}</${BAR}DSML${BAR} parameter>`;
const DSML_INVOKE_CLOSE = `</${BAR}DSML${BAR} invoke>`;
const DSML_CLOSE = `</${BAR}DSML${BAR} calls>`;

function createAccount(name) {
  accounts.ensureAccount(name);
  const dir = accounts.accountAuthDir(name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.info'), JSON.stringify({
    account: { uid: `uid-${name}` },
    auth: {
      accessToken: `access-${name}`,
      expiresAt: Math.floor((Date.now() + 3600000) / 1000),
    },
  }), { mode: 0o600 });
  pool.updateAccount(name, { enabled: true, maxConcurrency: 1 });
}

/** 伪上游收到的每一次请求体，用于断言「桥接确实又发了一轮」。 */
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
  createAccount('repro');
  for (const name of Object.keys(pool.loadPool().accounts)) {
    pool.updateAccount(name, { enabled: name === 'repro', maxConcurrency: 1 });
  }
  const upstreamServer = http.createServer(upstreamHandler);
  upstreamServer.listen(0, '127.0.0.1');
  await once(upstreamServer, 'listening');

  settings.updateApiSettings({
    enabled: true,
    anthropic: true,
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
    baseUrl: `http://127.0.0.1:${upstreamServer.address().port}`,
  });
  const store = createResponsesStore({ directory: path.join(tmp, `store-${Math.random()}`) });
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

  return { baseUrl: `http://127.0.0.1:${bridge.port}` };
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

/** 终态里给用户看的正文（Responses 形态）。 */
function responseText(response) {
  return (response?.output || [])
    .filter((item) => item.type === 'message')
    .flatMap((item) => item.content || [])
    .map((part) => part.text || '')
    .join('');
}

const OPENAI_TOOLS = [{
  type: 'function',
  function: {
    name: 'bash',
    description: 'Run a shell command',
    parameters: { type: 'object', properties: { command: { type: 'string' } } },
  },
}];

const ANTHROPIC_TOOLS = [{
  name: 'bash',
  description: 'Run a shell command',
  input_schema: { type: 'object', properties: { command: { type: 'string' } } },
}];

const RESPONSES_TOOLS = [{
  type: 'function',
  name: 'bash',
  description: 'Run a shell command',
  parameters: { type: 'object', properties: { command: { type: 'string' } } },
}];

/**
 * 一段「历史里刚发生过工具调用」的对话。停摆只在这种上下文里发生：
 * 干净短上下文下模型几乎总会调用工具（见 README 的实测记录）。
 */
function historyAfterToolRound() {
  return [
    { role: 'user', content: '帮我核对 JS 实现里的 frame score。' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{
        id: 'call_prev',
        type: 'function',
        function: { name: 'bash', arguments: '{"command":"grep -n frameScore a.js"}' },
      }],
    },
    { role: 'tool', tool_call_id: 'call_prev', content: '12: const frameScore = 1;' },
  ];
}

async function postOpenAi(baseUrl, body) {
  const response = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, raw: await response.text() };
}

async function postAnthropic(baseUrl, body) {
  const response = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, raw: await response.text() };
}

async function postResponses(baseUrl, body) {
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, raw: await response.text() };
}


// ---------------------------------------------------------------- Case 1
//
// 精确还原现场：历史最后一条是 tool 结果，模型只吐了一句进度说明，然后
// finish_reason: "stop" + 零工具调用。
// 修复前的表现：桥接原样把正文放给客户端并结束回合，客户端（codex / dsh）
// 按「本轮没有工具调用 = 任务结束」把控制权交回用户，用户必须手动打「继续」。
const PROGRESS_TEXT = '发现问题：Python 端口丢失了 frame score。我先确认 JS 原始实现确实带着该值。';

/** 第一轮：短进度文本 + 合法 stop + 零工具；第二轮：真实工具调用。 */
function progressThenToolFrames({ res, round }) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (round === 1) {
    res.write(encodeSseEvent('message', {
      choices: [{
        index: 0,
        delta: { role: 'assistant', reasoning_content: '先核对一下 JS 实现' },
        finish_reason: null,
      }],
    }));
    res.write(encodeSseEvent('message', {
      choices: [{ index: 0, delta: { content: PROGRESS_TEXT }, finish_reason: null }],
    }));
    res.end(encodeSseEvent('message', {
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1200, completion_tokens: 40, total_tokens: 1240 },
    }) + 'data: [DONE]\n\n');
    return;
  }
  res.write(encodeSseEvent('message', {
    choices: [{
      index: 0,
      delta: {
        tool_calls: [{
          index: 0,
          id: 'call_js_check',
          function: { name: 'bash', arguments: '{"command":"grep -n frameScore a.js"}' },
        }],
      },
    }],
  }));
  res.end(encodeSseEvent('message', {
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 1250, completion_tokens: 12, total_tokens: 1262 },
  }) + 'data: [DONE]\n\n');
}

test('Case 1 · Chat：工具轮后的短预告停摆必须被桥接接续', async (t) => {
  // 现场：历史最后一条是 tool 结果，模型只吐一句进度说明，然后 finish_reason=stop、
  // 零工具调用。Chat 路径的续跑在下一轮补齐（此前只有 Responses 接了）。
  const recorder = makeRecorder();
  const { baseUrl } = await fixture(t, recorder.handler(progressThenToolFrames));

  const { status, raw } = await postOpenAi(baseUrl, {
    model: 'deepseek-v4.1-flash',
    tools: OPENAI_TOOLS,
    stream: true,
    messages: historyAfterToolRound(),
  });

  assert.equal(status, 200);
  assert.equal(recorder.seen.length, 2, '短预告停摆后 Chat 也必须自己再要一轮');

  const frames = parseDataFrames(raw);
  const toolDeltas = frames.flatMap((frame) => frame.choices?.[0]?.delta?.tool_calls || []);
  assert.equal(toolDeltas.length, 1, '续跑拿到的工具调用必须下发给客户端');
  assert.equal(toolDeltas[0].function?.name, 'bash');
  assert.ok(toolDeltas[0].id, '工具调用必须带非空 id');

  // 第一轮的进度正文不得被吞：它是用户要看的内容。
  const streamed = frames
    .map((frame) => frame.choices?.[0]?.delta?.content || '')
    .join('');
  assert.ok(streamed.includes('frame score'), `进度正文必须照常送达：${JSON.stringify(streamed)}`);

  // 第二轮请求必须带上纠偏指令，而不是把原请求重发一遍。
  const retryBody = JSON.stringify(recorder.seen[1].body?.messages || []);
  assert.match(retryBody, /继续/, '续跑请求必须带「继续」纠偏');
});

test('Case 1 · Anthropic：同一现场在 /v1/messages 上不得静默收尾', async (t) => {
  const recorder = makeRecorder();
  const { baseUrl } = await fixture(t, recorder.handler(progressThenToolFrames));

  const { status, raw } = await postAnthropic(baseUrl, {
    model: 'deepseek-v4.1-flash',
    max_tokens: 1024,
    tools: ANTHROPIC_TOOLS,
    stream: true,
    // tool_result 必须由上一轮 assistant 的 tool_use 引出，否则协议层直接 400。
    messages: [
      { role: 'user', content: '帮我核对 JS 实现里的 frame score。' },
      {
        role: 'assistant',
        content: [{
          type: 'tool_use',
          id: 'toolu_prev',
          name: 'bash',
          input: { command: 'grep -n frameScore a.js' },
        }],
      },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'toolu_prev',
          content: '12: const frameScore = 1;',
        }],
      },
    ],
  });

  assert.equal(status, 200);
  assert.equal(recorder.seen.length, 2, '短预告停摆后 Anthropic 也必须自己再要一轮');

  const frames = parseDataFrames(raw);

  // 正文不得被吞：进度说明是用户要看的内容。
  const text = frames.map((frame) => frame.delta?.text || '').join('');
  assert.ok(text.includes('frame score'), '进度正文必须照常送达');

  // 续跑拿到的工具调用必须以 content_block_start(type:tool_use) 的形式下发。
  const toolStarts = frames.filter((frame) => (
    frame.type === 'content_block_start' && frame.content_block?.type === 'tool_use'
  ));
  assert.equal(toolStarts.length, 1, '续跑拿到的工具调用必须下发给客户端');
  assert.equal(toolStarts[0].content_block.name, 'bash');
  assert.ok(toolStarts[0].content_block.id, 'tool_use 必须带非空 id');

  // 协议收尾：必须恰好一个 message_stop，且不得出现 error 事件。
  const stops = frames.filter((frame) => frame.type === 'message_stop');
  assert.equal(stops.length, 1, '必须以一个 message_stop 收尾');
  assert.equal(frames.filter((frame) => frame.type === 'error').length, 0, '不得出现 error 事件');
});

test('Case 1 · Responses：工具轮后的短预告停摆必须被桥接接续', async (t) => {
  const recorder = makeRecorder();
  const { baseUrl } = await fixture(t, recorder.handler(progressThenToolFrames));

  const { status, raw } = await postResponses(baseUrl, {
    model: 'deepseek-v4.1-flash',
    tools: RESPONSES_TOOLS,
    stream: true,
    input: [
      { role: 'user', content: '帮我核对 JS 实现里的 frame score。' },
      {
        type: 'function_call',
        call_id: 'call_prev',
        name: 'bash',
        arguments: '{"command":"grep -n frameScore a.js"}',
      },
      { type: 'function_call_output', call_id: 'call_prev', output: '12: const frameScore = 1;' },
    ],
  });

  assert.equal(status, 200);
  assert.equal(recorder.seen.length, 2, 'Responses 路径同样必须续跑');

  const events = parseDataFrames(raw);
  const completed = events.findLast((event) => event.type === 'response.completed');
  assert.ok(completed, '续跑后必须以 response.completed 收尾');
  const calls = completed.response.output.filter((item) => item.type === 'function_call');
  assert.equal(calls.length, 1, '续跑拿到的工具调用必须出现在终态');
  assert.equal(calls[0].name, 'bash');
});



// ---------------------------------------------------------------- Case 2a
//
// 上游把工具调用信封写进 **content 通道**，闭合标签用带空格的规范形态。
//
// 红转绿实测（关键，别误读这条用例）：它在本轮修复前的 HEAD 上**也是通过的**。
// content 通道的 DSML 解析是更早就已经落地并有用例守着的能力。这条用例在这里的
// 作用不是「证明本轮修好了什么」，而是防止后续改动（尤其是本轮新增的
// stripOrphanMarkers 与尾部保留逻辑）把既有解析能力弄坏。
function abbreviatedEnvelopeInContent({ res }) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(encodeSseEvent('message', {
    choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '思考中', tool_calls: [] } }],
  }));
  // 注意最后一个闭合标签是 `</||DSML|| calls>`（带空格）而调用体里的闭合是
  // `</||DSML||invoke>`（无空格）——两种都出现过，必须都能识别。
  const envelope = [
    DSML_OPEN,
    DSML_INVOKE('bash'),
    DSML_PARAM('command', 'ls'),
    DSML_INVOKE_CLOSE,
    DSML_CLOSE,
  ].join('');
  res.write(encodeSseEvent('message', {
    choices: [{ index: 0, delta: { content: '我先确认一下。' + envelope } }],
  }));
  res.end(encodeSseEvent('message', {
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 900, completion_tokens: 30, total_tokens: 930 },
  }) + 'data: [DONE]\n\n');
}

test('Case 2a · Chat：content 里的 DSML 信封必须被识别成工具调用，且标记不得泄漏', async (t) => {
  const recorder = makeRecorder();
  const { baseUrl } = await fixture(t, recorder.handler(abbreviatedEnvelopeInContent));

  const { status, raw } = await postOpenAi(baseUrl, {
    model: 'deepseek-v4.1-flash',
    tools: OPENAI_TOOLS,
    stream: true,
    messages: historyAfterToolRound(),
  });

  assert.equal(status, 200);
  const frames = parseDataFrames(raw);

  // 1) 协议标记一个字都不能流给客户端。
  const visible = frames
    .map((frame) => frame.choices?.[0]?.delta?.content || '')
    .join('');
  assert.ok(!visible.includes('DSML'), `DSML 标记泄漏给客户端：${JSON.stringify(visible)}`);
  assert.ok(visible.includes('我先确认一下'), '信封之外的正文必须保留');

  // 2) 信封必须变成一个真正的工具调用。
  const toolDeltas = frames.flatMap((frame) => frame.choices?.[0]?.delta?.tool_calls || []);
  assert.equal(toolDeltas.length, 1, 'DSML 信封必须转成工具调用');
  assert.equal(toolDeltas[0].function?.name, 'bash');
  assert.deepEqual(JSON.parse(toolDeltas[0].function.arguments), { command: 'ls' });
});

// ---------------------------------------------------------------- Case 2b
//
// 工具调用信封写在 **reasoning_content 通道**里，content 只有一句进度说明。
//
// 红转绿实测：与 Case 2a 一样，这条在修复前的 HEAD 上**已经通过**——推理通道的
// 独立 scanner 是 commit b8a39d6 就落地了的。它同样是回归护栏，不是本轮的新修复。
// （本轮真正新增的推理通道行为是「续跑轮次的推理增量去重」，那条在
//  continuation-retry.test.mjs 里，红转绿成立。）
function envelopeInReasoningChannel({ res }) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const envelope = [
    DSML_OPEN,
    DSML_INVOKE('bash'),
    DSML_PARAM('command', 'ls'),
    DSML_INVOKE_CLOSE,
    DSML_CLOSE,
  ].join('');
  res.write(encodeSseEvent('message', {
    choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '先看看目录。' + envelope } }],
  }));
  res.write(encodeSseEvent('message', {
    choices: [{ index: 0, delta: { content: '我先确认 JS 原始实现确实带着该值。' } }],
  }));
  res.end(encodeSseEvent('message', {
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 800, completion_tokens: 25, total_tokens: 825 },
  }) + 'data: [DONE]\n\n');
}

test('Case 2b · Chat：reasoning_content 里的 DSML 信封同样必须被执行', async (t) => {
  const recorder = makeRecorder();
  const { baseUrl } = await fixture(t, recorder.handler(envelopeInReasoningChannel));

  const { status, raw } = await postOpenAi(baseUrl, {
    model: 'deepseek-v4.1-flash',
    tools: OPENAI_TOOLS,
    stream: true,
    messages: historyAfterToolRound(),
  });

  assert.equal(status, 200);
  const frames = parseDataFrames(raw);

  const toolDeltas = frames.flatMap((frame) => frame.choices?.[0]?.delta?.tool_calls || []);
  assert.equal(toolDeltas.length, 1, '推理通道里的信封必须被执行');
  assert.equal(toolDeltas[0].function?.name, 'bash');

  // 推理通道里泄漏的原始标记必须被剥掉。
  const reasoning = frames
    .map((frame) => frame.choices?.[0]?.delta?.reasoning_content || '')
    .join('');
  assert.ok(!reasoning.includes('DSML'), `推理通道泄漏 DSML：${JSON.stringify(reasoning)}`);
});

// ---------------------------------------------------------------- Case 3
//
// 上游给了一个空 id 的工具调用。必须自动补齐合法 id：
// 既不能丢掉调用，也不能把 "" 留到下一轮（客户端回传空 tool_call_id 会被上游 400）。
//
// 红转绿实测：这条在修复前的 HEAD 上**已经通过**——normalizeToolIds 是既有能力。
// 保留它的理由是空 id 属于上游真实会出现的畸形输入，值得有跨协议的钉子。
function emptyIdToolCall({ res }) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(encodeSseEvent('message', {
    choices: [{
      index: 0,
      delta: {
        tool_calls: [{
          index: 0,
          id: '',
          type: 'function',
          function: { name: 'bash', arguments: '{"command":"ls"}' },
        }],
      },
    }],
  }));
  res.end(encodeSseEvent('message', {
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 700, completion_tokens: 10, total_tokens: 710 },
  }) + 'data: [DONE]\n\n');
}

test('Case 3 · Chat：空 id 的工具调用必须补全 id，且不得丢弃该调用', async (t) => {
  const recorder = makeRecorder();
  const { baseUrl } = await fixture(t, recorder.handler(emptyIdToolCall));

  const { status, raw } = await postOpenAi(baseUrl, {
    model: 'deepseek-v4.1-flash',
    tools: OPENAI_TOOLS,
    stream: true,
    messages: historyAfterToolRound(),
  });

  assert.equal(status, 200);
  const frames = parseDataFrames(raw);
  const toolDeltas = frames.flatMap((frame) => frame.choices?.[0]?.delta?.tool_calls || []);

  assert.equal(toolDeltas.length, 1, '空 id 不得导致调用被丢弃');
  const id = toolDeltas[0].id;
  assert.equal(typeof id, 'string');
  assert.ok(id.trim().length > 0, `工具调用 id 不得为空，实际 ${JSON.stringify(id)}`);
  assert.equal(toolDeltas[0].function?.name, 'bash');
});

test('Case 3 · Responses：空 id 的工具调用同样必须补全，且 call_id 能与回传配对', async (t) => {
  const recorder = makeRecorder();
  const { baseUrl } = await fixture(t, recorder.handler(emptyIdToolCall));

  const { status, raw } = await postResponses(baseUrl, {
    model: 'deepseek-v4.1-flash',
    tools: RESPONSES_TOOLS,
    stream: true,
    input: '跑一下 ls',
  });

  assert.equal(status, 200);
  const events = parseDataFrames(raw);
  const completed = events.findLast((event) => event.type === 'response.completed');
  assert.ok(completed, '必须以 response.completed 收尾');

  const calls = completed.response.output.filter((item) => item.type === 'function_call');
  assert.equal(calls.length, 1, '空 id 不得导致调用被丢弃');
  assert.ok(String(calls[0].call_id || '').trim().length > 0, 'call_id 不得为空');
  assert.equal(calls[0].name, 'bash');
});



// ---------------------------------------------------------------- Case 1b
//
// 判定层的直接回归钉子：用户报告的原文「我先确认 JS 原始实现确实带着该值。」
// 在修复前被判为 no_announcement（因为 ACTION 动词表里没有「确认」「查」「核对」
// 「定位」「分析」这些查证类动词），于是这条停摆路径永远不会续跑。
// 这条用例不经过 HTTP，直接钉判定函数，红转绿证据最干净。
const REAL_WORLD_ANNOUNCEMENTS = [
  '发现问题：Python 端口丢失了 frame score。我先确认 JS 原始实现确实带着该值。',
  '我先查一下相关配置文件。',
  '我先核对一下实现。',
  '我再查一下配置确认字段名。',
  '我先定位问题。',
  '我来分析一下调用链。',
  '我再确认一下字段名。',
];

const MUST_NOT_RETRY = [
  '任务全部完成，测试通过。',
  'All steps are complete; tests pass.',
  '修好了，共改动 3 个文件，没有遗留问题。',
  '完成。',
  '接下来你可以在面板查看。',
  '我把结果列在下面，你可以自己判断。',
];

test('Case 1b · 真实会话措辞必须被判为「宣布下一步」，完成措辞必须继续拦住', async () => {
  const { announcesNextStep, announcesCompletion, shouldContinueTurn } =
    await import('../../src/continuation-retry.js');

  for (const text of REAL_WORLD_ANNOUNCEMENTS) {
    assert.equal(announcesNextStep(text), true, `必须识别为宣布下一步：${text}`);
  }

  // 护栏：完成型措辞一条都不能被判成「还要继续」。
  for (const text of MUST_NOT_RETRY) {
    const decision = shouldContinueTurn({
      finishReason: 'stop',
      toolsDeclared: true,
      toolChoice: 'auto',
      callCount: 0,
      content: text,
      retries: 0,
    });
    assert.equal(decision.retry, false, `不得续跑：${text}（实际 ${decision.reason}）`);
  }

  // 用户报告的原文：必须续跑。
  const reported = '发现问题：Python 端口丢失了 frame score。我先确认 JS 原始实现确实带着该值。';
  assert.equal(announcesCompletion(reported), false);
  const decision = shouldContinueTurn({
    finishReason: 'stop',
    toolsDeclared: true,
    toolChoice: 'auto',
    callCount: 0,
    content: reported,
    retries: 0,
  });
  assert.equal(decision.retry, true, '用户报告的现场措辞必须触发续跑');
  assert.equal(decision.reason, 'turn_cut');
});



// ---------------------------------------------------------------- Case 1c
//
// 真实会话措辞的完整回放（来源：~/.codex/sessions/2026/11/26/rollout-…jsonl
// 的 34 条 assistant 正文）。这 10 条是其中所有「宣布了下一步却没有工具调用」
// 的句子，修复前只有 2 条能命中——也就是 8 次停摆里有 8 次不会被接住。
// 同时钉住 11 条「叙述型 / 完成型」句子，它们必须保持安静（误续会让用户永远
// 收不到最终答复，那是比漏续更贵的错误）。
const REAL_ANNOUNCEMENTS = [
  '门禁全绿：13 单测 + 12 集成测试。接下来启动全新实例，验证实际 manifest 返回 bucketId=207，并与独立 JS Folia 算法逐值一致。',
  '先收尾当前未提交的 FNV 哈希/bucket 修正：检查 diff，跑真实 HTTP 契约验证，再提交；不会扩到根别名或直连代理。',
  '旧哈希实现已完全移除。现在启动全新实例做真实请求，按 Folia 客户端算法核对 manifest，并确认上传后的主题能从对应 bucket 读回。',
  '真实请求已与 Folia JS 算法逐值一致：bucket 207、hash 3630100354。现在精确停服、提交该修正，并进行最后的工作区检查。',
  '第一轮功能已完成；我先修正交接记录中的测试数量与那条已过时信息，然后做最终状态核对。',
  '我先核对当前 Git 状态、测试基线与已有路由，再按四层口径汇总，避免把目录数量误报成功能完成。',
  '测试基线已重新跑通。我继续核对代码规模、目录数量、Sync/直连/部署缺口和 ACL 现状，给出可据以接手的完成度快照。',
  '再核对一次 Provider 摘要、operation 网关和未配置上游的错误分支，确保可转发与原生实现没有被混为同一层级。',
  '进入计划阶段。我先核对 Folia 原始 Sync 路由、看板行为和当前 handler 的输入输出，确保计划里的兼容路径与响应语义没有猜测。',
  '现状已核对：Sync 的 state/manifest/bucket 已补齐，但根别名、直连挂载、ACL 和部署仍缺。最后确认未配置上游的实际状态码及其余完成条件，然后给出汇总。',
];

const MUST_STAY_QUIET = [
  '任务全部完成，测试通过。',
  'All steps are complete; tests pass.',
  '修好了，共改动 3 个文件，没有遗留问题。',
  '完成。',
  '接下来你可以在面板查看。',
  '我把结果列在下面，你可以自己判断。',
  '我查了文档，这个字段叫 frameScore。',
  '我核对过两边一致。',
  '我测试了三种输入，都通过。',
  '我梳理一下已完成的部分：',
  '全部完成。我先说明结论。',
];

test('Case 1c · 真实会话里的 10 条停摆句必须全部被接住，11 条叙述句必须保持安静', async () => {
  const { shouldContinueTurn } =
    await import('../../src/continuation-retry.js');

  const decide = (content) => shouldContinueTurn({
    finishReason: 'stop',
    toolsDeclared: true,
    toolChoice: 'auto',
    callCount: 0,
    content,
    retries: 0,
  });

  for (const text of REAL_ANNOUNCEMENTS) {
    assert.equal(decide(text).retry, true, `必须续跑，实际 ${decide(text).reason}：${text}`);
  }

  // 护栏：叙述型与完成型句子一条都不能触发续跑。
  for (const text of MUST_STAY_QUIET) {
    const decision = decide(text);
    assert.equal(decision.retry, false, `不得续跑，实际 ${decision.reason}：${text}`);
  }
});



// ---------------------------------------------------------------- Case 4
//
// 续跑必须有界：两轮都是纯文字预告时必须停下来，绝不能无限要请求。
// 这是最危险的安全属性——一个没有上限的续跑会把一次对话变成一场 DDoS。
function alwaysAnnounceFrames({ res, round }) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(encodeSseEvent('message', {
    choices: [{ index: 0, delta: { content: `我先确认第 ${round} 轮的实现。` } }],
  }));
  res.end(encodeSseEvent('message', {
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
  }) + 'data: [DONE]\n\n');
}

test('Case 4 · Chat：两轮都是纯文字预告时必须收尾，最多 2 次上游请求', async (t) => {
  const recorder = makeRecorder();
  const { baseUrl } = await fixture(t, recorder.handler(alwaysAnnounceFrames));

  const { status, raw } = await postOpenAi(baseUrl, {
    model: 'deepseek-v4.1-flash',
    tools: OPENAI_TOOLS,
    stream: true,
    messages: historyAfterToolRound(),
  });

  assert.equal(status, 200);
  assert.equal(recorder.seen.length, 2, `续跑必须有上限（上限 1 次），实际发了 ${recorder.seen.length} 次`);

  // 客户端必须拿到终止标志，不能一直等。
  assert.ok(raw.includes('[DONE]'), '必须以 [DONE] 收尾');
  const frames = parseDataFrames(raw);
  const finishReasons = frames.map((frame) => frame.choices?.[0]?.finish_reason).filter(Boolean);
  assert.ok(finishReasons.includes('stop'), '必须有合法 finish_reason');
});

test('Case 4 · Anthropic：两轮都是纯文字预告时必须收尾，最多 2 次上游请求', async (t) => {
  const recorder = makeRecorder();
  const { baseUrl } = await fixture(t, recorder.handler(alwaysAnnounceFrames));

  const { status, raw } = await postAnthropic(baseUrl, {
    model: 'deepseek-v4.1-flash',
    max_tokens: 1024,
    tools: ANTHROPIC_TOOLS,
    stream: true,
    messages: [
      { role: 'user', content: '帮我核对 JS 实现里的 frame score。' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_prev', name: 'bash', input: { command: 'grep -n frameScore a.js' } }],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_prev', content: '12: const frameScore = 1;' }] },
    ],
  });

  assert.equal(status, 200);
  assert.equal(recorder.seen.length, 2, `续跑必须有上限，实际发了 ${recorder.seen.length} 次`);
  const frames = parseDataFrames(raw);
  assert.equal(frames.filter((frame) => frame.type === 'message_stop').length, 1, '必须恰好一个 message_stop');
});

// ---------------------------------------------------------------- Case 5
//
// 流与终态必须一致。Chat / Anthropic 的 encoder 无法补发「没流出去的正文」，
// 所以两轮的正文都必须逐字流出；终态正文必须等于增量拼接。
// 这条一旦失败，说明有人把 Responses 的「抑制 live 增量」策略错误地搬了过来。
function progressThenMoreTextFrames({ res, round }) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (round === 1) {
    res.write(encodeSseEvent('message', {
      choices: [{ index: 0, delta: { content: '我先确认实现。' } }],
    }));
    res.end(encodeSseEvent('message', {
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
    }) + 'data: [DONE]\n\n');
    return;
  }
  // 第二轮说了新话 + 发工具调用：新话必须照常流出去。
  res.write(encodeSseEvent('message', {
    choices: [{ index: 0, delta: { content: '已经确认了，现在跑一下。' } }],
  }));
  res.write(encodeSseEvent('message', {
    choices: [{
      index: 0,
      delta: {
        tool_calls: [{
          index: 0,
          id: 'call_run',
          function: { name: 'bash', arguments: '{"command":"ls"}' },
        }],
      },
    }],
  }));
  res.end(encodeSseEvent('message', {
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132 },
  }) + 'data: [DONE]\n\n');
}

test('Case 5 · Chat：续跑第二轮的正文必须照常流出，流与终态逐字一致', async (t) => {
  const recorder = makeRecorder();
  const { baseUrl } = await fixture(t, recorder.handler(progressThenMoreTextFrames));

  const streamed = await postOpenAi(baseUrl, {
    model: 'deepseek-v4.1-flash',
    tools: OPENAI_TOOLS,
    stream: true,
    messages: historyAfterToolRound(),
  });
  assert.equal(streamed.status, 200);
  assert.equal(recorder.seen.length, 2, '应当续跑');

  const frames = parseDataFrames(streamed.raw);
  const streamedText = frames
    .map((frame) => frame.choices?.[0]?.delta?.content || '')
    .join('');

  // 第二轮的新正文不得被吞。
  assert.ok(
    streamedText.includes('已经确认了'),
    `第二轮正文必须流出去，实际流式正文 ${JSON.stringify(streamedText)}`,
  );

  // 同一场景改非流式，终态正文必须与流式拼接逐字相同。
  // 注意：必须用**独立 fixture**。伪上游按请求序号决定回什么，同一个 recorder 被
  // 两次调用共用时，第二次调用的第一轮会直接拿到「第二轮」的响应（序号已推进），
  // 于是根本不续跑 —— 断言会拿到一份看起来「丢了第一轮正文」的假数据。
  const wholeRecorder = makeRecorder();
  const { baseUrl: wholeBase } = await fixture(t, wholeRecorder.handler(progressThenMoreTextFrames));
  const whole = await postOpenAi(wholeBase, {
    model: 'deepseek-v4.1-flash',
    tools: OPENAI_TOOLS,
    stream: false,
    messages: historyAfterToolRound(),
  });
  assert.equal(whole.status, 200);
  const body = JSON.parse(whole.raw);
  const finalText = body.choices?.[0]?.message?.content || '';
  assert.equal(finalText, streamedText, '流式增量拼接必须与终态正文逐字一致');
});

test('Case 5 · Anthropic：续跑第二轮的正文必须照常流出，流与终态逐字一致', async (t) => {
  const recorder = makeRecorder();
  const { baseUrl } = await fixture(t, recorder.handler(progressThenMoreTextFrames));

  const anthropicMessages = [
    { role: 'user', content: '帮我核对 JS 实现里的 frame score。' },
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'toolu_prev', name: 'bash', input: { command: 'grep -n frameScore a.js' } }],
    },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_prev', content: '12: const frameScore = 1;' }] },
  ];

  const streamed = await postAnthropic(baseUrl, {
    model: 'deepseek-v4.1-flash',
    max_tokens: 1024,
    tools: ANTHROPIC_TOOLS,
    stream: true,
    messages: anthropicMessages,
  });
  assert.equal(streamed.status, 200);

  const frames = parseDataFrames(streamed.raw);
  const streamedText = frames
    .map((frame) => (frame.type === 'content_block_delta' ? frame.delta?.text || '' : ''))
    .join('');
  assert.ok(
    streamedText.includes('已经确认了'),
    `第二轮正文必须流出去，实际流式正文 ${JSON.stringify(streamedText)}`,
  );

  // 同上：非流式必须用独立 fixture，否则序号已推进，第一轮就拿到「第二轮」的响应。
  const wholeRecorder = makeRecorder();
  const { baseUrl: wholeBase } = await fixture(t, wholeRecorder.handler(progressThenMoreTextFrames));
  const whole = await postAnthropic(wholeBase, {
    model: 'deepseek-v4.1-flash',
    max_tokens: 1024,
    tools: ANTHROPIC_TOOLS,
    stream: false,
    messages: anthropicMessages,
  });
  assert.equal(whole.status, 200);
  const body = JSON.parse(whole.raw);
  const finalText = (body.content || [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text || '')
    .join('');
  assert.equal(finalText, streamedText, '流式增量拼接必须与终态正文逐字一致');
});


// ---------------------------------------------------------------- Case 6
//
// 救援救不出来时的终态：不能说 completed。
// 判定条件是「进了救援且两轮都没有工具调用」，不是「第二轮正文为空」——
// 第二轮最常见的形态是又一句预告，正文非空但 calls 依然为 0。
test('Case 6 · Responses：续跑徒劳时交付可恢复的阻塞正文，终态是 completed', async (t) => {
  const recorder = makeRecorder();
  const { baseUrl } = await fixture(t, recorder.handler(alwaysAnnounceFrames));

  const { status, raw } = await postResponses(baseUrl, {
    model: 'deepseek-v4.1-flash',
    tools: RESPONSES_TOOLS,
    stream: true,
    input: [
      { role: 'user', content: '帮我核对 JS 实现里的 frame score。' },
      {
        type: 'function_call',
        call_id: 'call_prev',
        name: 'bash',
        arguments: '{"command":"ls"}',
      },
      { type: 'function_call_output', call_id: 'call_prev', output: 'ok' },
    ],
  });

  assert.equal(status, 200);
  assert.equal(recorder.seen.length, 2, '必须真的把一次续跑用掉');

  const events = parseDataFrames(raw);
  const terminal = events.findLast((event) => (
    event.type === 'response.completed' || event.type === 'response.incomplete'
  ));
  assert.ok(terminal, '必须有终态事件');
  // 无进展预算耗尽 = 可恢复的阻塞交付，**不是** incomplete。Codex 会把未知的
  // incomplete 原因当错误退出（实测 exit 1），所以阻塞必须走 completed + 正文。
  assert.equal(terminal.type, 'response.completed', '预算耗尽也必须给出 completed 终态');
  assert.equal(terminal.response.status, 'completed');
  assert.ok(!terminal.response.incomplete_details, '不得再用 incomplete 原因收尾');
  assert.ok(
    !JSON.stringify(terminal.response).includes('turn_cut_exhausted'),
    'turn_cut_exhausted 已废弃，不得再出现',
  );
  assert.equal(
    terminal.response.output.filter((item) => item.type === 'function_call').length,
    0,
    '这一轮确实没有工具调用',
  );
  // 用户必须看得懂为什么停：写清「尚未完成」并列出待办条目。
  const text = responseText(terminal.response);
  assert.match(text, /尚未完成/, `阻塞正文必须写清还差什么：${text}`);
  assert.match(text, /还有未完成的步骤/, `阻塞正文必须给出待办条目：${text}`);
});

// ---------------------------------------------------------------- Case 7 / 8
//
// Codex 走 /v1/responses。判定不再只认措辞：本回合刚跑完工具结果、这一轮又零调用，
// 结构上就说明它没干完，于是同回合续跑一轮。续跑轮**不**强制 tool_choice，也**不**
// 注入任何桥接私有工具；「确实做完」由模型自己声明 final 表达。
function quietThenToolFrames({ res, round }) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (round === 1) {
    res.write(encodeSseEvent('message', {
      choices: [{ index: 0, delta: { content: '我把结果列在下面，你可以自己判断。' } }],
    }));
    res.end(encodeSseEvent('message', {
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1100, completion_tokens: 20, total_tokens: 1120 },
    }) + 'data: [DONE]\n\n');
    return;
  }
  res.write(encodeSseEvent('message', {
    choices: [{
      index: 0,
      delta: { tool_calls: [{ index: 0, id: 'call_struct', function: { name: 'bash', arguments: '{"command":"ls"}' } }] },
    }],
  }));
  res.end(encodeSseEvent('message', {
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 1150, completion_tokens: 12, total_tokens: 1162 },
  }) + 'data: [DONE]\n\n');
}

// 新契约里「确实做完」只有一条证据：模型自己声明 final。没有探测轮、没有哨兵、
// 没有 tool_choice:'required'——那三件套都已废弃。
function finalDeclarationFrames({ res }) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(encodeSseEvent('message', {
    choices: [{
      index: 0,
      delta: { content: '文档已对齐，最后一次门禁也通过了。<!--wb-turn {"state":"final"}-->' },
    }],
  }));
  res.end(encodeSseEvent('message', {
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1100, completion_tokens: 8, total_tokens: 1108 },
  }) + 'data: [DONE]\n\n');
}

const CODEX_INPUT = [
  { role: 'user', content: '帮我核对 JS 实现里的 frame score。' },
  { type: 'function_call', call_id: 'call_prev', name: 'bash', arguments: '{"command":"ls"}' },
  { type: 'function_call_output', call_id: 'call_prev', output: 'ok' },
];

test('Case 7 · Responses：非宣布型叙述也要被结构性续跑，续跑轮不再强制工具', async (t) => {
  const recorder = makeRecorder();
  const { baseUrl } = await fixture(t, recorder.handler(quietThenToolFrames));

  const { status, raw } = await postResponses(baseUrl, {
    model: 'deepseek-v4.1-flash',
    tools: RESPONSES_TOOLS,
    stream: true,
    input: CODEX_INPUT,
  });

  assert.equal(status, 200);
  assert.equal(recorder.seen.length, 2, '工具轮后的纯叙述必须靠结构事实续跑，不能靠措辞表');
  // 续跑轮只补一条 system 的回合续跑指令：不强制工具、不注入哨兵。
  assert.notEqual(recorder.seen[1].body?.tool_choice, 'required', '续跑轮不得强制 tool_choice');
  assert.ok(
    !JSON.stringify(recorder.seen[1].body ?? {}).includes('__wb_finish'),
    '续跑轮不得注入 __wb_finish',
  );

  const terminal = parseDataFrames(raw).findLast((event) => (
    event.type === 'response.completed' || event.type === 'response.incomplete'
  ));
  assert.ok(terminal, '必须有终态事件');
  assert.equal(terminal.type, 'response.completed');
  assert.equal(
    terminal.response.output.filter((item) => item.type === 'function_call').length,
    1,
    '救援拿到的工具调用必须出现在终态',
  );
});

test('Case 8 · Responses：显式声明 final 时只请求一轮、零调用收尾，哨兵与强制探测都不再出现', async (t) => {
  const recorder = makeRecorder();
  const { baseUrl } = await fixture(t, recorder.handler(finalDeclarationFrames));

  const { status, raw } = await postResponses(baseUrl, {
    model: 'deepseek-v4.1-flash',
    tools: RESPONSES_TOOLS,
    stream: true,
    input: CODEX_INPUT,
  });

  assert.equal(status, 200);
  assert.equal(recorder.seen.length, 1, '声明 final 之后不得再要探测轮');

  // 旧契约的三件套：哨兵工具、tool_choice:'required'、探测轮。请求里出现
  // 任何一个都是回退。
  const sent = recorder.seen.map((round) => round.raw).join('\n');
  assert.ok(!sent.includes('__wb_finish'), '不得再注入 __wb_finish');
  assert.notEqual(recorder.seen[0].body?.tool_choice, 'required', '不得强制 tool_choice=required');

  const terminal = parseDataFrames(raw).findLast((event) => (
    event.type === 'response.completed' || event.type === 'response.incomplete'
  ));
  assert.equal(terminal.type, 'response.completed', '声明 final 是诚实收尾');
  assert.equal(terminal.response.status, 'completed');
  assert.ok(!terminal.response.incomplete_details, '不得收成 incomplete');
  assert.ok(
    !JSON.stringify(terminal.response).includes('turn_cut_exhausted'),
    'turn_cut_exhausted 已废弃，不得再出现',
  );
  assert.equal(
    terminal.response.output.filter((item) => item.type === 'function_call').length,
    0,
    '零调用：不得下发任何可执行调用',
  );
  const text = responseText(terminal.response);
  assert.match(text, /文档已对齐/, '第一轮正文必须保留');
  assert.ok(!text.includes('wb-turn'), '状态声明必须从正文剥掉，用户不该看到元数据');
});

// ---------------------------------------------------------------- Case 9
//
// 无进展预算耗尽时的用户可见结果：**不是** incomplete，而是一段看得懂的阻塞正文。
// 声明过待办（working + steps）的回合，正文里必须出现那一条待办，用户一句话就能恢复。
function workingThenQuietFrames({ res, round }) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const text = round === 1
    ? '我把结果列在下面。<!--wb-turn {"state":"working","steps":[{"id":"s2","label":"补 Sync 路由集成测试"}]}-->'
    : '还在核对，稍后继续。';
  res.write(encodeSseEvent('message', { choices: [{ index: 0, delta: { content: text } }] }));
  res.end(encodeSseEvent('message', {
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1100, completion_tokens: 12, total_tokens: 1112 },
  }) + 'data: [DONE]\n\n');
}

test('Case 9 · Responses：预算耗尽时把声明的待办写进阻塞正文，终态仍是 completed', async (t) => {
  const recorder = makeRecorder();
  const { baseUrl } = await fixture(t, recorder.handler(workingThenQuietFrames));

  const { status, raw } = await postResponses(baseUrl, {
    model: 'deepseek-v4.1-flash',
    tools: RESPONSES_TOOLS,
    stream: true,
    input: CODEX_INPUT,
  });

  assert.equal(status, 200);
  assert.equal(recorder.seen.length, 2, '有待办且本回合已有工具往返时必须续跑一次');

  const terminal = parseDataFrames(raw).findLast((event) => (
    event.type === 'response.completed' || event.type === 'response.incomplete'
  ));
  assert.equal(terminal.type, 'response.completed', '预算耗尽也要给出 completed 终态');
  assert.equal(terminal.response.status, 'completed');
  assert.ok(!terminal.response.incomplete_details, '不得再用 incomplete 原因收尾');
  assert.equal(
    terminal.response.output.filter((item) => item.type === 'function_call').length,
    0,
    '零调用：没有任何调用可下发',
  );
  const text = responseText(terminal.response);
  assert.match(text, /尚未完成/, `阻塞正文必须写清还差什么：${text}`);
  assert.match(text, /补 Sync 路由集成测试/, `待办条目必须出现在正文里：${text}`);
  assert.ok(!text.includes('wb-turn'), '状态声明必须从正文剥掉');
});
