import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';

/**
 * S3a：状态声明必须从流式增量里剥掉（R5），应急开关必须同时关掉客户端宽限（R8）。
 *
 * 钉三件事：
 *   1. 过滤器是纯状态机，跨块切分（开符 / 关键字 / 声明体）都要正确，未闭合的声明
 *      在 finish() 时原样放行——终态也只剥闭合的那一段；
 *   2. 真实传输上「增量拼接 === 终态正文」逐字节相等，且增量里不含 wb-turn；
 *      SSE 与 WS 走同一条 live 路径（api-responses.js 的 publishLive）；
 *   3. WB_CONTINUATION_RETRY=0 时不再交客户端宽限，但等待与去重照旧生效。
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-turn-stream-decl-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');
// 本文件默认验「续跑开着」的行为，R8 用例自己临时关掉再恢复。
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
const {
  createDeclarationStreamFilter,
  extractTurnDeclaration,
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

const FINAL_DECL = '<!--wb-turn {"state":"final"}-->';
const WAIT_DECL = '<!--wb-turn {"state":"wait","choice":"pick","options":["A","B"]}-->';
// 选择点带动作绑定：没有它，用户说"选 A"也只能换来一次待确认，绑不住具体那一个调用。
const WAIT_WITH_ACTIONS = '<!--wb-turn ' + JSON.stringify({
  state: 'wait',
  choice: 'ab',
  options: ['A', 'B'],
  actions: {
    A: { tool: 'read_sample', args: { sample: 'A' } },
    B: { tool: 'read_sample', args: { sample: 'B' } },
  },
}) + '-->';
const PENDING_DECL = '现在读取第二份样本。'
  + '<!--wb-turn {"state":"working","steps":[{"id":"B","label":"读样本 B"}]}-->';

// ------------------------------------------------------------------ 过滤器单测

/** 把一串块喂给过滤器，返回「逐块放行」与「finish 放行」两段，便于断言确切字符串。 */
function feed(chunks) {
  const filter = createDeclarationStreamFilter();
  let released = '';
  for (const chunk of chunks) released += filter.push(chunk);
  return { released, tail: filter.finish() };
}

test('过滤器：整段声明一次给完，声明整段丢弃', () => {
  const { released, tail } = feed(['请选择。' + WAIT_DECL]);
  assert.equal(released, '请选择。');
  assert.equal(released + tail, '请选择。');
});

test('过滤器：逐字符给（开符、关键字、声明体全部被切开）', () => {
  const text = '请选择。' + WAIT_DECL;
  const { released, tail } = feed([...text]);
  assert.equal(released + tail, '请选择。');
});

test('过滤器：关键字处切分', () => {
  assert.equal(feed(['请选择。<!--wb-tur', 'n {"state":"final"}-->']).released, '请选择。');
  // 开符自己也被切开：'<' 之后才补齐 '<!--'。
  assert.equal(feed(['请选择。<', '!-', '-wb-turn {"state":"final"}-->']).released, '请选择。');
  // 关键字后面带空白的写法同样是声明。
  assert.equal(feed(['x<!--   wb-tur', 'n {"state":"final"}-->y']).released, 'xy');
});

test('过滤器：声明体中途切分', () => {
  assert.equal(feed(['请选择。<!--wb-turn {"state":"wa', 'it"}-->']).released, '请选择。');
  assert.equal(feed(['<!--wb-turn {"state":"working","steps":[{"id":"B","lab', 'el":"读 B"}]}-->好']).released, '好');
});

test('过滤器：不是声明时把压住的字节原样放行', () => {
  assert.equal(feed(['a<!--b', ' wait']).released, 'a<!--b wait');
  assert.equal(feed(['见 <!-- 说明 --> 完']).released, '见 <!-- 说明 --> 完');
  // 解析不了的注释在终态里也不会被剥（extractTurnDeclaration 只剥解析成功的），
  // 所以流里必须原样保留，否则流比正文少一段。
  assert.equal(feed(['x<!--wb-turn {oops}-->y']).released, 'x<!--wb-turn {oops}-->y');
});

test('过滤器：未闭合的声明在 finish 时原样放行', () => {
  const filter = createDeclarationStreamFilter();
  assert.equal(filter.push('请选择。<!--wb-turn {"state":"wai'), '请选择。');
  assert.equal(filter.finish(), '<!--wb-turn {"state":"wai');
});

test('过滤器：多个声明、声明前后都有正文', () => {
  assert.equal(feed(['A' + FINAL_DECL + 'B' + FINAL_DECL + 'C']).released, 'ABC');
  assert.equal(feed(['前文' + FINAL_DECL + '后文']).released, '前文后文');
  assert.equal(feed(['前文' + WAIT_DECL + '后文', FINAL_DECL]).released, '前文后文');
});

test('过滤器与 extractTurnDeclaration 同口径：同一份声明载波，不出现第二套剥离', () => {
  const cases = [
    '请选择。' + WAIT_DECL,
    '前文' + FINAL_DECL + '后文',
    'A' + FINAL_DECL + 'B' + FINAL_DECL,
    PENDING_DECL,
    'x<!--wb-turn {oops}-->y',
    'a<!-- 说明 -->b',
  ];
  for (const raw of cases) {
    const streamed = feed([...raw]);
    // 两边都过 normalize（trim / 折叠空行），再逐字符比对：过滤器丢掉的必须正好是
    // extractTurnDeclaration 会丢掉的那一段，不多也不少。
    assert.equal(
      extractTurnDeclaration(streamed.released + streamed.tail).text,
      extractTurnDeclaration(raw).text,
      '流式剥离与整段剥离必须同口径，实际流：' + JSON.stringify(streamed.released + streamed.tail),
    );
  }
});

// ------------------------------------------------------------------ E2E 夹具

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

/** 伪上游：既回帧，也记下每一次被采样（R8 要断"只采样 1 次"）。 */
function makeRecorder() {
  const seen = [];
  return {
    seen,
    handler(buildFrames) {
      return async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        seen.push(Buffer.concat(chunks).toString('utf8'));
        buildFrames({ res, round: seen.length });
      };
    },
  };
}

async function fixture(t, upstreamHandler) {
  createAccount('turn-stream-declaration');
  for (const name of Object.keys(pool.loadPool().accounts)) {
    pool.updateAccount(name, { enabled: name === 'turn-stream-declaration', maxConcurrency: 1 });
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

  return { baseUrl: 'http://127.0.0.1:' + bridge.port, port: bridge.port };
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

/** 上游一帧正文；同一轮可以分多次调用，用来复现"声明被切开"。 */
function upstreamText(res, text, finish = null) {
  if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(encodeSseEvent('message', { choices: [{ delta: { content: text } }] }));
  if (!finish) return;
  res.end(encodeSseEvent('message', {
    choices: [{ delta: {}, finish_reason: finish }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  }) + 'data: [DONE]\n\n');
}

function upstreamCalls(res, calls, { text = '' } = {}) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (text) upstreamText(res, text);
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
    // SSE 的事件字段是平铺的，WS 外面多套一层 data：两种形态都要能读。
    return { type: frame.type, response: frame.response || frame.data?.response || null };
  }
  return null;
}

function outputText(response) {
  return (response?.output || [])
    .filter((item) => item?.type === 'message')
    .flatMap((item) => item.content || [])
    .map((part) => (typeof part === 'string' ? part : part?.text || ''))
    .join('');
}

function outputCalls(response) {
  return (response?.output || []).filter((item) => item?.type === 'function_call');
}

function deltaText(frames) {
  return frames
    .filter((frame) => frame?.type === 'response.output_text.delta')
    .map((frame) => frame.delta ?? frame.data?.delta ?? '')
    .join('');
}

async function postResponses(baseUrl, body, { sessionId, headers: extra } = {}) {
  const response = await fetch(baseUrl + '/v1/responses', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(sessionId ? { session_id: sessionId } : {}),
      ...extra,
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, raw: await response.text() };
}

async function waitFor(predicate, timeoutMs = 4000) {
  const started = Date.now();
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for events');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// ------------------------------------------------------------------ R5 传输验收

test('R5 SSE：声明被切开也进不了增量，增量拼接与终态正文逐字节相等', async (t) => {
  // 上游把「正文 + 声明」拆成两帧发：桥接看到的是两次独立的可见增量，
  // 只有过滤器能在块边界上把 wb-turn 认全。
  const { baseUrl } = await fixture(t, (req, res) => {
    upstreamText(res, '请选择。<!--wb-tu');
    upstreamText(res, 'rn {"state":"wait","choice":"pick","options":["A","B"]}-->');
    upstreamText(res, '', 'stop');
  });

  const { status, raw } = await postResponses(baseUrl, {
    model: MODEL,
    tools: TOOLS,
    stream: true,
    input: '两个选项有什么差别？',
  }, { sessionId: 'sess-stream-sse' });
  assert.equal(status, 200);

  const frames = parseDataFrames(raw);
  const terminal = terminalOf(frames);
  assert.ok(terminal, '必须有一个终态事件');
  const finalText = outputText(terminal.response);
  const streamed = deltaText(frames);
  assert.equal(finalText, '请选择。', '终态正文必须与声明剥除后的正文一致');
  assert.equal(streamed, finalText, '增量拼接必须与终态正文逐字节相等，实际：' + JSON.stringify(streamed));
  assert.ok(!streamed.includes('wb-turn'), '增量里不得出现 wb-turn');
  assert.ok(!raw.includes('wb-turn'), '整条 SSE 流里都不得出现声明原文');
});

test('R5 WS：与 SSE 同一条 live 路径，增量同样不含声明且与终态一致', async (t) => {
  const { port } = await fixture(t, (req, res) => {
    upstreamText(res, '请选择。');
    upstreamText(res, '<!--wb-turn {"state":"wait","choice":"pick","options":["A","B"]}-->');
    upstreamText(res, '', 'stop');
  });

  const ws = new WebSocket('ws://127.0.0.1:' + port + '/v1/responses');
  const frames = [];
  ws.on('message', (data) => frames.push(JSON.parse(data.toString())));
  await once(ws, 'open');
  ws.send(JSON.stringify({
    type: 'response.create',
    model: MODEL,
    tools: TOOLS,
    input: '两个选项有什么差别？',
  }));
  const terminal = await waitFor(() => terminalOf(frames));
  ws.close();

  const finalText = outputText(terminal.response);
  const streamed = deltaText(frames);
  assert.equal(finalText, '请选择。');
  assert.equal(streamed, finalText, 'WS 增量拼接必须与终态正文逐字节相等，实际：' + JSON.stringify(streamed));
  assert.ok(!streamed.includes('wb-turn'), 'WS 增量里不得出现 wb-turn');
});

test('R5 未闭合声明：finish 放行，流与终态都不缺字节', async (t) => {
  const { baseUrl } = await fixture(t, (req, res) => {
    upstreamText(res, '还在读取。<!--wb-turn {"state":"working"');
    upstreamText(res, '', 'stop');
  });

  const { raw } = await postResponses(baseUrl, {
    model: MODEL,
    stream: true,
    input: '继续读。',
  }, { sessionId: 'sess-stream-open' });
  const frames = parseDataFrames(raw);
  const finalText = outputText(terminalOf(frames)?.response);
  const streamed = deltaText(frames);
  // 未闭合的注释在终态里同样不会被剥掉，所以两边的字节必须一样多。
  assert.equal(streamed, finalText, '未闭合声明必须整段出现在流里，实际：' + JSON.stringify(streamed));
  assert.ok(finalText.includes('还在读取。'));
});

// ------------------------------------------------------------------ R8 开关契约

test('R8 关闭救援：Codex 请求头 + 有待办只采样 1 次，且不再回 end_turn:false', async (t) => {
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res }) => {
    upstreamText(res, PENDING_DECL, 'stop');
  }));

  const previous = process.env.WB_CONTINUATION_RETRY;
  process.env.WB_CONTINUATION_RETRY = '0';
  t.after(() => {
    if (previous === undefined) delete process.env.WB_CONTINUATION_RETRY;
    else process.env.WB_CONTINUATION_RETRY = previous;
  });

  const { raw } = await postResponses(baseUrl, {
    model: MODEL,
    tools: TOOLS,
    stream: true,
    input: [
      { role: 'user', content: '读取两份样本并比较。' },
      { type: 'function_call', name: 'read_sample', call_id: 'seed', arguments: '{"sample":"A"}' },
      { type: 'function_call_output', call_id: 'seed', output: 'sample A' },
    ],
  }, {
    sessionId: 'sess-r8-off',
    headers: { 'user-agent': 'codex_cli_rs/0.160.0' },
  });

  const frames = parseDataFrames(raw);
  const terminal = terminalOf(frames);
  assert.equal(rec.seen.length, 1, '应急开关关掉后不许内部救援再要一轮');
  assert.ok(!('end_turn' in (terminal.response || {})), '关掉救援后不得再交客户端宽限');
  // 阻塞原因照常交付：用户得看得懂，而不是一片空白。
  assert.ok(outputText(terminal.response).includes('现在读取第二份样本。'));
});

test('R8 关闭救援：等待与去重仍然生效（安全语义不随开关关）', async (t) => {
  const rec = makeRecorder();
  const { baseUrl } = await fixture(t, rec.handler(({ res, round }) => {
    if (round === 1) {
      // 等待点与一个必须被扣住的调用同批返回。
      upstreamCalls(res, [{ id: 'call_must_not_run', name: 'bash', args: { command: 'rm -rf x' } }], {
        text: '方案 A/B 二选一。' + WAIT_WITH_ACTIONS,
      });
      return;
    }
    // 之后每一轮都是同一个动作但换了 call_id：动作身份与调用身份不是一回事。
    upstreamCalls(res, [{ id: 'call_same_action_' + round, name: 'read_sample', args: { sample: 'A' } }]);
  }));

  const previous = process.env.WB_CONTINUATION_RETRY;
  process.env.WB_CONTINUATION_RETRY = '0';
  t.after(() => {
    if (previous === undefined) delete process.env.WB_CONTINUATION_RETRY;
    else process.env.WB_CONTINUATION_RETRY = previous;
  });

  const seed = [{ role: 'user', content: '先读 sample A，然后把 A/B 两种方案列出来，等我选。' }];
  const report = { role: 'assistant', content: '方案 A/B 二选一。' };
  const send = (input) => postResponses(baseUrl, {
    model: MODEL,
    tools: TOOLS,
    stream: true,
    input,
  }, { sessionId: 'sess-r8-safety' });

  const established = await send(seed);
  assert.deepEqual(outputCalls(terminalOf(parseDataFrames(established.raw))?.response), [],
    '等待点上的调用必须被扣住（开关不影响等待）');

  // 同一个确认写在两条 response 里：消费记录按会话范围共享，第二个只能零发布。
  const confirmed = await send([...seed, report, { role: 'user', content: '我选 A。' }]);
  const calls = outputCalls(terminalOf(parseDataFrames(confirmed.raw))?.response);
  assert.equal(calls.length, 1, '用户确认后必须放下这一个调用');
  assert.deepEqual(JSON.parse(calls[0].arguments), { sample: 'A' });

  const duplicated = await send([...seed, report, { role: 'user', content: '就选 A 吧。' }]);
  assert.deepEqual(outputCalls(terminalOf(parseDataFrames(duplicated.raw))?.response), [],
    '同一个动作第二次出现必须被去重扣住（开关不影响去重）');
  assert.equal(rec.seen.length, 3, '应急开关关掉后仍只有这 3 轮采样');
});
