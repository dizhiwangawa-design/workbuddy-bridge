import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-responses-api-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');
const accounts = await import('../../src/accounts.js');
const pool = await import('../../src/pool.js');
const settings = await import('../../src/api-settings.js');
const { startHttpServer } = await import('../../src/http.js');
const { createUpstreamClient } = await import('../../src/upstream-client.js');
const { createResponsesStore } = await import('../../src/responses-store.js');
const { createResponsesRuntime } = await import('../../src/api-responses.js');
const responses = await import('../../src/protocols/responses.js');
const { encodeSseEvent } = await import('../../src/sse.js');

function createAccount(name) {
  accounts.ensureAccount(name);
  const dir = accounts.accountAuthDir(name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.info'), JSON.stringify({
    account: { uid: `uid-${name}` },
    auth: {
      accessToken: 'offline-access',
      expiresAt: Math.floor((Date.now() + 3600000) / 1000),
    },
  }), { mode: 0o600 });
  pool.updateAccount(name, { enabled: true, maxConcurrency: 1 });
}

async function fixture(t, handler, {
  config = {},
  apiDeps = {},
  account = 'responses-offline',
  store = null,
  hardBytes = 1024 * 1024,
} = {}) {
  createAccount(account);
  for (const name of Object.keys(pool.loadPool().accounts)) {
    pool.updateAccount(name, { enabled: name === account, maxConcurrency: 1 });
  }
  const upstreamServer = http.createServer(handler);
  upstreamServer.listen(0, '127.0.0.1');
  await once(upstreamServer, 'listening');
  settings.updateApiSettings({
    enabled: true,
    openai: true,
    anthropic: false,
    streaming: true,
    tools: true,
    responsesPersistence: true,
    requireApiKey: false,
    remoteRequireKey: false,
    trustProxy: false,
    firstByteTimeoutMs: 500,
    idleTimeoutMs: 2000,
    finishGraceMs: 100,
    totalTimeoutMs: 4000,
    ...config,
  });
  const upstreamClient = createUpstreamClient({
    baseUrl: `http://127.0.0.1:${upstreamServer.address().port}`,
  });
  const responsesStore = store || createResponsesStore({
    directory: path.join(tmp, `responses-${Date.now()}-${Math.random()}`),
  });
  const { reasoningCatalogue = null } = apiDeps;
  const bridge = await startHttpServer({
    port: 0,
    host: '127.0.0.1',
    apiDeps: {
      upstreamClient,
      responsesRuntime: createResponsesRuntime({
        upstreamClient,
        store: responsesStore,
        hardBytes,
        reasoningCatalogue,
      }),
      ...apiDeps,
    },
  });
  t.after(async () => {
    await bridge.close({ graceMs: 500 });
    upstreamServer.closeAllConnections?.();
    await new Promise((resolve) => upstreamServer.close(resolve));
  });
  return {
    baseUrl: `http://127.0.0.1:${bridge.port}`,
    bridge,
    account,
    store: responsesStore,
    upstreamPort: upstreamServer.address().port,
  };
}

function upstream(res, content, finish = 'stop') {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const part of Array.isArray(content) ? content : [content]) {
    if (part.tools) {
      res.write(encodeSseEvent('message', {
        choices: [{ delta: { tool_calls: part.tools } }],
      }));
    } else {
      res.write(encodeSseEvent('message', {
        choices: [{ delta: { content: part } }],
      }));
    }
  }
  res.end(encodeSseEvent('message', {
    choices: [{ delta: {}, finish_reason: finish }],
    usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
  }) + 'data: [DONE]\n\n');
}

function parseSse(raw) {
  const events = [];
  for (const block of raw.split('\n\n')) {
    const data = block.split('\n').find((line) => line.startsWith('data: '));
    if (data) events.push(JSON.parse(data.slice(6)));
  }
  return events;
}

test('historyForResponse 兼容旧记录并按版本化偏移只追加当前输出', () => {
  const input = [{ type: 'message', role: 'user', content: 'current input' }];
  const prior = {
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text: 'prior answer' }],
  };
  const current = {
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text: 'current answer' }],
  };
  assert.deepEqual(
    responses.historyForResponse({
      body: { _bridgeInput: input, output: [prior, current] },
    }),
    [...input, prior, current],
  );
  assert.deepEqual(
    responses.historyForResponse({
      body: {
        _bridgeInput: [...input, prior],
        _bridgeMeta: { version: 1, outputOffset: 1 },
        output: [prior, current],
      },
    }),
    [...input, prior, current],
  );
});

function reasoningCatalogue(declaration) {
  return {
    getDeclaration() {
      return declaration;
    },
  };
}

const THREE_RUNG = {
  form: 'supported',
  efforts: ['low', 'high', 'max'],
  declaredEffort: null,
  defaultEffort: 'high',
  canDisableThinking: true,
};

const SINGLE_MEDIUM = {
  form: 'single',
  efforts: ['medium'],
  declaredEffort: 'medium',
  defaultEffort: null,
  canDisableThinking: null,
};

const NO_REASONING = {
  form: 'none',
  // 「上游明确说这个模型不支持推理」，与「元数据没提」不同，故 known:true。
  known: true,
  efforts: [],
  declaredEffort: null,
  defaultEffort: null,
  canDisableThinking: null,
};

test('Responses 按模型支持的档位注入并回显实际转发值', async (t) => {
  const bodies = [];
  const { baseUrl } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    upstream(res, 'done');
  }, {
    apiDeps: { reasoningCatalogue: reasoningCatalogue(THREE_RUNG) },
  });

  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      input: 'route',
      reasoning: { effort: 'medium' },
    }),
  });
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(bodies[0].reasoning_effort, 'high');
  assert.equal(body.reasoning.effort, 'high');
  assert.equal('max_tokens' in bodies[0], false);
});

test('Responses 单值声明覆盖任意非关闭档位', async (t) => {
  const bodies = [];
  const { baseUrl } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    upstream(res, 'done');
  }, {
    apiDeps: { reasoningCatalogue: reasoningCatalogue(SINGLE_MEDIUM) },
  });

  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deep-model',
      input: 'route',
      reasoning: { effort: 'max' },
    }),
  });
  const body = await response.json();

  assert.equal(bodies[0].reasoning_effort, 'medium');
  assert.equal(body.reasoning.effort, 'medium');
});

test('Responses 已知模型缺少 reasoning 时转发 none', async (t) => {
  let received;
  const { baseUrl } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    upstream(res, 'done');
  }, {
    apiDeps: { reasoningCatalogue: reasoningCatalogue(THREE_RUNG) },
  });

  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash', input: 'off' }),
  });
  const body = await response.json();

  assert.equal(received.reasoning_effort, 'none');
  assert.equal(body.reasoning.effort, 'none');
});

test('Responses 无 reasoning 声明时不注入字段', async (t) => {
  let received;
  const { baseUrl } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    upstream(res, 'done');
  }, {
    apiDeps: { reasoningCatalogue: reasoningCatalogue(NO_REASONING) },
  });

  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'glm-4.6',
      input: 'plain',
      reasoning: { effort: 'high' },
    }),
  });
  const body = await response.json();

  assert.equal('reasoning_effort' in received, false);
  assert.equal(body.reasoning.effort, null);
});

test('Responses 未知 effort 返回 400 且不请求上游', async (t) => {
  let calls = 0;
  const { baseUrl } = await fixture(t, (_req, res) => {
    calls += 1;
    upstream(res, 'unexpected');
  }, {
    apiDeps: { reasoningCatalogue: reasoningCatalogue(THREE_RUNG) },
  });

  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      input: 'route',
      reasoning: { effort: 'hihg' },
    }),
  });
  const body = await response.json();

  assert.equal(response.status, 400);
  assert.equal(body.error.code, 'invalid_reasoning_effort');
  assert.equal(calls, 0);
});

test('Responses 非流式输出 reasoning 与 message', async (t) => {
  const { baseUrl } = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(encodeSseEvent('message', {
      choices: [{ delta: { reasoning_content: 'inspect' } }],
    }));
    res.end(encodeSseEvent('message', {
      choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }],
    }) + 'data: [DONE]\n\n');
  });
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash', input: 'hello' }),
  });
  assert.equal(response.status, 200, String(response));
  const body = await response.json();
  assert.equal(body.status, 'completed');
  assert.equal(body.output[0].type, 'reasoning');
  assert.equal(body.output[1].content[0].text, 'done');
});

test('Responses 首字节超时发送失败终态且不会二次写响应头', async (t) => {
  let upstreamClosed;
  const closed = new Promise((resolve) => {
    upstreamClosed = resolve;
  });
  const store = createResponsesStore({
    directory: path.join(tmp, `responses-timeout-${Date.now()}-${Math.random()}`),
  });
  const { baseUrl, account } = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.flushHeaders();
    res.once('close', upstreamClosed);
  }, {
    config: {
      firstByteTimeoutMs: 50,
      idleTimeoutMs: 2000,
      totalTimeoutMs: 4000,
    },
    store,
  });
  void account;
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      stream: true,
      input: 'timeout',
    }),
  });
  assert.equal(response.status, 200);
  const events = parseSse(await response.text());
  const terminal = events.find((item) => [
    'response.completed',
    'response.incomplete',
    'response.failed',
  ].includes(item.type));
  assert.equal(terminal?.type, 'response.failed');
  assert.equal(terminal.response.status, 'failed');
  assert.equal(terminal.response.error.code, 'UPSTREAM_FIRST_BYTE_TIMEOUT');
  assert.equal(events.some((item) => item.type === 'response.completed'), false);
  await closed;
  await waitFor(() => pool.poolView().accounts
    .find((item) => item.name === 'responses-offline')?.inflight === 0);
  assert.equal(store.memoryView().length, 0);
  await store.close();
});

test('Responses 首帧前 429 换号后再提交 200 SSE', async (t) => {
  const first = 'responses-failover-a';
  const second = 'responses-failover-b';
  createAccount(first);
  createAccount(second);
  let calls = 0;
  const { baseUrl } = await fixture(t, (_req, res) => {
    calls += 1;
    if (calls === 1) {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"rate limited"}}');
      return;
    }
    upstream(res, 'recovered by failover');
  }, { account: first });
  pool.updateAccount(first, { enabled: true, maxConcurrency: 1 });
  pool.updateAccount(second, { enabled: true, maxConcurrency: 1 });
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      stream: true,
      input: 'failover before headers',
    }),
  });
  assert.equal(response.status, 200);
  const events = parseSse(await response.text());
  const terminal = events.find((event) => [
    'response.completed',
    'response.incomplete',
    'response.failed',
  ].includes(event.type));
  assert.equal(terminal?.type, 'response.completed', JSON.stringify(events));
  assert.equal(terminal.response.output[0].content[0].text, 'recovered by failover');
  assert.equal(calls, 2);
  await waitFor(() => pool.poolView().accounts
    .find((item) => item.name === first)?.inflight === 0);
  await waitFor(() => pool.poolView().accounts
    .find((item) => item.name === second)?.inflight === 0);
});

test('模型级 429 不会阻断 Responses 同账号的其他模型', async (t) => {
  const account = 'model-scope-responses';
  const seenModels = [];
  const { baseUrl } = await fixture(t, async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    seenModels.push(body.model);
    if (body.model === 'deepseek-v4.1-flash') {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"model quota exceeded"}}');
      return;
    }
    upstream(res, 'responses fallback model ok');
  }, { account });

  const limited = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      input: 'limited model',
    }),
  });
  assert.equal(limited.status, 429);
  await limited.text();

  const fallback = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'fixture-model-b',
      input: 'fallback model',
    }),
  });
  assert.equal(fallback.status, 200);
  const body = await fallback.json();
  assert.equal(body.status, 'completed');
  assert.equal(body.output[0].content[0].text, 'responses fallback model ok');

  assert.deepEqual(seenModels, ['deepseek-v4.1-flash', 'fixture-model-b']);
  const row = pool.poolView().accounts.find((item) => item.name === account);
  assert.equal(row.inflight, 0);
  assert.deepEqual(row.cooldownModels, ['deepseek-v4.1-flash']);
});

test('Responses SSE 序号单调、done 身份与 completed output 一致，支持图片', async (t) => {
  const { baseUrl } = await fixture(t, async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    upstream(res, 'image understood');
  });
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      stream: true,
      input: [{
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'look' },
          { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
        ],
      }],
    }),
  });
  assert.equal(response.status, 200);
  const raw = await response.text();
  const events = parseSse(raw);
  const sequences = events.map((event) => event.sequence_number);
  assert.deepEqual(sequences, events.map((_, index) => index));
  assert.ok(events.length, raw);
  assert.equal(events.filter((event) => event.type === 'response.created').length, 1);
  assert.equal(events.filter((event) => event.type === 'response.in_progress').length, 1);
  const messageAdded = events.filter((event) => (
    event.type === 'response.output_item.added'
    && event.item?.type === 'message'
  ));
  assert.equal(messageAdded.length, 1, raw);
  const contentAdded = events.filter((event) => event.type === 'response.content_part.added');
  assert.equal(contentAdded.length, 1, raw);
  const done = events.findLast((event) => event.type === 'response.output_item.done');
  const completed = events.findLast((event) => event.type === 'response.completed');
  assert.equal(completed.type, 'response.completed', raw);
  const finalMessage = completed.response.output.find((item) => item.type === 'message');
  assert.equal(done.item.id, finalMessage.id);
});

test('Responses 成功流超过 256 KiB 时 completed output 仍等于已发 delta 拼接', async (t) => {
  const fullText = '长'.repeat(100 * 1024);
  const { baseUrl } = await fixture(t, (_req, res) => upstream(res, fullText), {
    // The test isolates cache correctness from the production 1 MiB event
    // budget; the production bound remains covered by slow-reader/workflow tests.
    hardBytes: 2 * 1024 * 1024,
  });
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      stream: true,
      input: 'return a long response',
    }),
  });
  assert.equal(response.status, 200);
  const events = parseSse(await response.text());
  const deltas = events
    .filter((event) => event.type === 'response.output_text.delta')
    .map((event) => event.delta)
    .join('');
  const completed = events.findLast((event) => event.type === 'response.completed');
  assert.equal(deltas, fullText);
  assert.equal(
    completed.response.output.find((item) => item.type === 'message').content[0].text,
    fullText,
  );
});

test('Responses 流式 item 身份在持久化后与 completed event 一致', async (t) => {
  const { baseUrl } = await fixture(t, (_req, res) => upstream(res, 'persisted identity'));
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      stream: true,
      store: true,
      input: 'persist identity',
    }),
  });
  const events = parseSse(await response.text());
  const done = events.find((event) => (
    event.type === 'response.output_item.done'
    && event.item?.type === 'message'
  ));
  const completed = events.findLast((event) => event.type === 'response.completed');
  const finalMessage = completed.response.output.find((item) => item.type === 'message');
  assert.equal(done.item.id, finalMessage.id);
  const fetched = await fetch(`${baseUrl}/v1/responses/${completed.response.id}`);
  assert.equal(fetched.status, 200);
  const stored = await fetched.json();
  assert.equal(stored.output.find((item) => item.type === 'message').id, finalMessage.id);
});

test('Responses 流式工具 item 使用合法 function/custom 结构并与 completed 身份一致', async (t) => {
  const { baseUrl } = await fixture(t, (_req, res) => {
    upstream(res, [{
      tools: [
        {
          index: 0,
          id: 'call_shell',
          function: { name: 'shell', arguments: '{"command":"pwd"}' },
        },
        {
          index: 1,
          id: 'call_patch',
          function: { name: 'apply_patch', arguments: '{"input":"*** Begin Patch"}' },
        },
      ],
    }], 'tool_calls');
  });
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      stream: true,
      input: 'perform shell and patch calls',
      tools: [
        {
          type: 'shell',
          name: 'shell',
          parameters: { type: 'object', properties: { command: { type: 'string' } } },
        },
        { type: 'custom', name: 'apply_patch' },
      ],
    }),
  });
  assert.equal(response.status, 200);
  const events = parseSse(await response.text());
  const completed = events.findLast((event) => event.type === 'response.completed');
  assert.ok(completed);
  const finalCalls = completed.response.output.filter((item) => (
    ['function_call', 'custom_tool_call'].includes(item.type)
  ));
  assert.equal(finalCalls.length, 2);

  for (const finalCall of finalCalls) {
    const added = events.find((event) => (
      event.type === 'response.output_item.added'
      && event.item?.id === finalCall.id
    ));
    const done = events.find((event) => (
      event.type === 'response.output_item.done'
      && event.item?.id === finalCall.id
    ));
    assert.ok(added, JSON.stringify(finalCall));
    assert.ok(done, JSON.stringify(finalCall));
    assert.equal(added.item.type, finalCall.type);
    assert.equal(done.item.type, finalCall.type);
    assert.equal(added.item.call_id, finalCall.call_id);
    assert.equal(done.item.call_id, finalCall.call_id);
    assert.equal(added.item.name, finalCall.name);
    assert.equal(done.item.name, finalCall.name);
    assert.deepEqual(done.item, finalCall);
  }

  const functionCall = finalCalls.find((item) => item.type === 'function_call');
  const functionDone = events.find((event) => (
    event.type === 'response.function_call_arguments.done'
    && event.item_id === functionCall.id
  ));
  assert.equal(functionDone.arguments, functionCall.arguments);

  const customCall = finalCalls.find((item) => item.type === 'custom_tool_call');
  const customDone = events.find((event) => (
    event.type === 'response.custom_tool_call_input.done'
    && event.item_id === customCall.id
  ));
  assert.equal(customDone.input, customCall.input);
});

test('Responses SSE 仅在上游后续静默时仍发送增量正文，最终不重复 delta', async (t) => {
  let releaseFinish;
  const finishReady = new Promise((resolve) => {
    releaseFinish = resolve;
  });
  const { baseUrl } = await fixture(t, async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(encodeSseEvent('message', {
      choices: [{ delta: { content: 'incremental' } }],
    }));
    await finishReady;
    res.end(encodeSseEvent('message', {
      choices: [{ delta: {}, finish_reason: 'stop' }],
    }) + 'data: [DONE]\n\n');
  });
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      stream: true,
      input: 'slow upstream',
    }),
  });
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let raw = '';
  const deadline = Date.now() + 1000;
  while (!raw.includes('"delta":"incremental"')) {
    assert.ok(Date.now() < deadline, 'delta was withheld until upstream finish');
    const read = await reader.read();
    raw += read.value;
  }
  releaseFinish();
  while (true) {
    const read = await reader.read();
    if (read.done) break;
    raw += read.value;
  }
  const events = parseSse(raw);
  assert.equal(
    events.filter((item) => item.type === 'response.output_text.delta'
      && item.delta === 'incremental').length,
    1,
  );
  const completed = events.find((item) => item.type === 'response.completed');
  assert.equal(completed.response.output.find((item) => item.type === 'message')
    .content[0].text, 'incremental');
});

test('Responses 实时编码器正文与思考缓存保持有界', () => {
  const response = responses.baseResponse({
    id: 'resp_bounded_encoder',
    model: 'deepseek-v4.1-flash',
    createdAt: 1,
  });
  const encoder = responses.createResponsesStreamEncoder({ response });
  for (let index = 0; index < 400; index += 1) {
    encoder.textDelta('t'.repeat(1024));
    encoder.reasoningDelta('r'.repeat(1024));
  }
  const snapshot = encoder.snapshot();
  assert.ok(Buffer.byteLength(snapshot.content, 'utf8') <= 256 * 1024);
  assert.ok(Buffer.byteLength(snapshot.reasoning, 'utf8') <= 256 * 1024);
});

test('Responses custom、namespace 与 function 工具往返保留类型', async (t) => {
  const { baseUrl } = await fixture(t, (_req, res) => {
    upstream(res, [{
      tools: [
        {
          index: 0,
          id: 'call_patch',
          function: { name: 'apply_patch', arguments: JSON.stringify({ input: '*** Begin Patch' }) },
        },
        {
          index: 1,
          id: 'call_ns',
          function: { name: 'repo__read', arguments: JSON.stringify({ path: 'README' }) },
        },
      ],
    }], 'tool_calls');
  });
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      input: 'edit and read',
      tools: [
        { type: 'custom', name: 'apply_patch' },
        { type: 'namespace', name: 'repo', tools: [{ type: 'function', name: 'read', parameters: { type: 'object' } }] },
      ],
    }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  const custom = body.output.find((item) => item.type === 'custom_tool_call');
  assert.ok(custom, JSON.stringify(body));
  assert.equal(custom.input, '*** Begin Patch');
  const namespace = body.output.find((item) => item.name === 'read');
  assert.equal(namespace.type, 'function_call');
  assert.equal(namespace.namespace, 'repo');
  assert.equal(namespace.name, 'read');
});

test('Responses 工具历史按 call_id 配对并修复 output 位于 call 之前', () => {
  const prepared = responses.prepareResponsesRequest({
    model: 'deepseek-v4.1-flash',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first' }] },
      { type: 'function_call_output', call_id: 'call_a', output: 'ok' },
      { type: 'function_call', call_id: 'call_a', name: 'read_file', arguments: '{"path":"a"}' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'next' }] },
    ],
    tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object' } }],
  });
  assert.equal(prepared.body.messages[1].tool_calls[0].id, 'call_a');
  assert.equal(
    prepared.body.messages.find((item) => item.role === 'tool').tool_call_id,
    'call_a',
  );
  assert.equal(
    prepared.body.messages.filter((item) => item.role === 'user').at(-1).content,
    'next',
  );
  // 带工具时末尾会追加回合约束，user 消息本身不受影响。
  assert.equal(prepared.body.messages.at(-1).role, 'system');
  assert.match(prepared.body.messages.at(-1).content, /运行约束/);
});

test('Responses 历史跳过空内容消息，避免上游报 empty content', () => {
  const prepared = responses.prepareResponsesRequest({
    model: 'deepseek-v4.1-flash',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first' }] },
      { type: 'reasoning', id: 'rs_empty', summary: [] },
      // DSH 失败或空白回合会在历史里留下 output_text 为空串的助手消息。
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '' }] },
      { type: 'message', role: 'assistant', content: '' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '   ' }] },
      { type: 'message', role: 'user', content: [] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'continue' }] },
    ],
  });
  assert.deepEqual(
    prepared.body.messages.map((message) => [message.role, message.content]),
    [['user', 'first'], ['user', 'continue']],
  );
});

test('Responses 空文本助手消息被跳过后工具调用历史仍完整配对', () => {
  const prepared = responses.prepareResponsesRequest({
    model: 'deepseek-v4.1-flash',
    input: [
      { type: 'message', role: 'user', content: 'first' },
      {
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'output_text', text: '' },
          { type: 'function_call', call_id: 'call_empty', name: 'read_file', arguments: '{}' },
        ],
      },
      { type: 'function_call_output', call_id: 'call_empty', output: 'ok' },
      { type: 'message', role: 'user', content: 'next' },
    ],
    tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object' } }],
  });
  const messages = prepared.body.messages;
  assert.equal(messages.some((message) => message.role === 'assistant' && message.content === ''), false);
  const assistantCalls = messages.filter((message) => message.tool_calls);
  assert.equal(assistantCalls.length, 1);
  assert.equal(assistantCalls[0].tool_calls[0].id, 'call_empty');
  assert.equal(messages.find((message) => message.role === 'tool').tool_call_id, 'call_empty');
  assert.equal(messages.find((message) => message.role === 'user' && message.content === 'next')?.content, 'next');
});

test('Responses 工具历史支持 local_shell_call 与 shell_call', () => {
  const prepared = responses.prepareResponsesRequest({
    model: 'deepseek-v4.1-flash',
    input: [
      {
        type: 'local_shell_call',
        call_id: 'call_local_shell',
        action: {
          type: 'exec',
          command: ['pwd'],
          env: {},
        },
      },
      {
        type: 'local_shell_call_output',
        call_id: 'call_local_shell',
        output: 'workspace',
      },
      {
        type: 'shell_call',
        call_id: 'call_shell',
        action: {
          commands: ['printf ok'],
          timeout_ms: 1000,
        },
      },
      {
        type: 'shell_call_output',
        call_id: 'call_shell',
        output: [{ outcome: { type: 'exit', exit_code: 0 }, stdout: 'ok', stderr: '' }],
      },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'continue' }] },
    ],
  });
  const calls = prepared.body.messages.filter((item) => item.tool_calls);
  assert.deepEqual(calls.map((item) => item.tool_calls[0].function.name), ['local_shell', 'shell']);
  assert.deepEqual(
    calls.map((item) => JSON.parse(item.tool_calls[0].function.arguments)),
    [
      { type: 'exec', command: ['pwd'], env: {} },
      { commands: ['printf ok'], timeout_ms: 1000 },
    ],
  );
  assert.deepEqual(
    prepared.body.messages.filter((item) => item.role === 'tool').map((item) => item.tool_call_id),
    ['call_local_shell', 'call_shell'],
  );
});

test('Responses 命名空间超长名称生成不同且保留原始 namespace 的稳定别名', () => {
  const longNamespace = 'n'.repeat(72);
  const prepared = responses.prepareResponsesRequest({
    model: 'deepseek-v4.1-flash',
    input: 'long namespaces',
    tools: [
      { type: 'namespace', name: `${longNamespace}A`, tools: [{ type: 'function', name: 'read' }] },
      { type: 'namespace', name: `${longNamespace}B`, tools: [{ type: 'function', name: 'read' }] },
    ],
  });
  const first = prepared.tools.get(prepared.body.tools[0].function.name);
  const second = prepared.tools.get(prepared.body.tools[1].function.name);
  assert.notEqual(first.flattened, second.flattened);
  assert.equal(first.namespace, `${longNamespace}A`);
  assert.equal(second.namespace, `${longNamespace}B`);
});

test('Responses allowed_tools 与 tool_choice 支持 namespace 原始名称', () => {
  const prepared = responses.prepareResponsesRequest({
    model: 'deepseek-v4.1-flash',
    input: 'namespace filtering',
    tools: [{
      type: 'namespace',
      name: 'repo',
      tools: [
        { type: 'function', name: 'read' },
        { type: 'function', name: 'write' },
      ],
    }],
    allowed_tools: [{ type: 'function', name: 'read' }],
    tool_choice: { type: 'function', name: 'read' },
  });
  assert.equal(prepared.body.tools.length, 1);
  assert.equal(prepared.body.tool_choice.function.name, prepared.body.tools[0].function.name);
  assert.equal(prepared.tools.get(prepared.body.tools[0].function.name).namespace, 'repo');
  assert.equal(prepared.toolNames.has('read'), true);
  assert.equal(prepared.toolNames.has('repo.read'), true);
});

test('Responses 历史支持内嵌 custom 调用及对应的 output', () => {
  const prepared = responses.prepareResponsesRequest({
    model: 'deepseek-v4.1-flash',
    input: [
      {
        type: 'message',
        role: 'assistant',
        content: [{
          type: 'custom_tool_call',
          call_id: 'ctc_embedded',
          name: 'apply_patch',
          input: '*** Begin Patch',
        }],
      },
      {
        type: 'custom_tool_call_output',
        call_id: 'ctc_embedded',
        output: 'completed',
      },
    ],
  });
  const call = prepared.body.messages.find((item) => item.tool_calls);
  assert.equal(call.tool_calls[0].id, 'ctc_embedded');
  assert.deepEqual(JSON.parse(call.tool_calls[0].function.arguments), {
    input: '*** Begin Patch',
  });
  assert.equal(prepared.body.messages.find((item) => item.role === 'tool').tool_call_id,
    'ctc_embedded');
});

test('Responses 截断是 incomplete 且不把上游 length 假装成完成', async (t) => {
  const { baseUrl } = await fixture(t, (_req, res) => upstream(res, 'truncated', 'length'));
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash', input: 'cut' }),
  });
  const body = await response.json();
  assert.equal(body.status, 'incomplete');
  assert.equal(body.incomplete_details.reason, 'upstream_length_limit');
});

test('Responses max_output_tokens 截断优先使用 max_output_tokens 原因', async (t) => {
  const { baseUrl } = await fixture(t, (_req, res) => upstream(res, 'truncated', 'length'));
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      input: 'cut',
      max_output_tokens: 2,
    }),
  });
  const body = await response.json();
  assert.equal(body.status, 'incomplete');
  assert.equal(body.incomplete_details.reason, 'max_output_tokens');
  assert.equal(body.max_output_tokens, 2);
});

test('Responses 持久化支持续接、GET 查询和取消片段查询', async (t) => {
  const upstreamBodies = [];
  let call = 0;
  const { baseUrl } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    upstreamBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    call += 1;
    upstream(res, call === 1 ? 'first' : 'continued');
  });
  const first = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash', input: 'remember', store: true }),
  });
  assert.equal(first.status, 200);
  const initial = await first.json();
  assert.equal(initial.store, true);
  const fetched = await fetch(`${baseUrl}/v1/responses/${initial.id}`);
  assert.equal(fetched.status, 200);
  const fetchedBody = await fetched.json();
  assert.equal(fetchedBody.id, initial.id);
  assert.equal(Object.hasOwn(fetchedBody, '_bridgeInput'), false);
  assert.equal(Object.hasOwn(fetchedBody, '_bridgeMeta'), false);
  const continued = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      input: 'continue',
      previous_response_id: initial.id,
      store: true,
    }),
  });
  assert.equal(continued.status, 200);
  assert.equal((await continued.json()).previous_response_id, initial.id);
  assert.ok(upstreamBodies[1].messages.some((item) => (
    item.role === 'user' && JSON.stringify(item).includes('remember')
  )));
  assert.ok(upstreamBodies[1].messages.some((item) => item.role === 'assistant'));
});

test('Responses 多轮续接不会重复历史输出', async (t) => {
  const upstreamBodies = [];
  let requestCount = 0;
  const { baseUrl } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    upstreamBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    requestCount += 1;
    upstream(res, `answer ${requestCount}`);
  });
  async function create(body) {
    const response = await fetch(`${baseUrl}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', store: true, ...body }),
    });
    const raw = await response.text();
    assert.equal(response.status, 200, raw);
    return JSON.parse(raw);
  }

  const first = await create({ input: 'alpha' });
  const second = await create({
    input: 'beta',
    previous_response_id: first.id,
  });
  await create({
    input: 'gamma',
    previous_response_id: second.id,
  });

  const messages = upstreamBodies[2].messages;
  assert.deepEqual(
    messages.map((item) => [item.role, item.content]),
    [
      ['user', 'alpha'],
      ['assistant', 'answer 1'],
      ['user', 'beta'],
      ['assistant', 'answer 2'],
      ['user', 'gamma'],
    ],
  );
});

test('Responses 续接 SSE 使用当前 item ID 与 prior 之后的 output_index', async (t) => {
  let requestCount = 0;
  const { baseUrl } = await fixture(t, async (_req, res) => {
    requestCount += 1;
    if (requestCount === 1) {
      upstream(res, 'first answer');
      return;
    }
    upstream(res, [{ content: 'continued answer' }]);
  });
  const first = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash', input: 'first', store: true }),
  });
  const initial = await first.json();
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      input: 'continue',
      previous_response_id: initial.id,
      store: true,
      stream: true,
    }),
  });
  const events = parseSse(await response.text());
  const textDone = events.find((event) => event.type === 'response.output_text.done');
  const itemDone = events.find((event) => event.type === 'response.output_item.done'
    && event.item?.type === 'message');
  const terminal = events.find((event) => event.type === 'response.completed');
  assert.equal(textDone.output_index, 1);
  assert.equal(itemDone.output_index, 1);
  assert.notEqual(textDone.item_id, initial.output[0].id);
  assert.equal(itemDone.item.id, textDone.item_id);
  assert.equal(terminal.response.output[1].id, textDone.item_id);
});

test('Responses 取消片段可通过 HTTP GET 查询并用于续接', async (t) => {
  let requestCount = 0;
  const upstreamBodies = [];
  const { baseUrl, store } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    upstreamBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    requestCount += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(encodeSseEvent('message', {
      choices: [{ delta: { content: 'persisted partial' } }],
    }));
    if (requestCount > 1) {
      res.end(encodeSseEvent('message', {
        choices: [{ delta: {}, finish_reason: 'stop' }],
      }) + 'data: [DONE]\n\n');
    }
  });
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      stream: true,
      store: true,
      input: 'cancel me',
    }),
    signal: controller.signal,
  });
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let raw = '';
  let created;
  while (!raw.includes('persisted partial')) {
    const read = await reader.read();
    assert.equal(read.done, false, raw);
    raw += read.value;
    created ||= parseSse(raw).find((event) => event.type === 'response.created');
  }
  assert.ok(created?.response?.id, raw);
  const responseId = created.response.id;
  controller.abort();
  await waitFor(() => store.memoryView().some((record) => (
    record.id === responseId && record.status === 'incomplete'
  )), 2000);
  const fetched = await fetch(`${baseUrl}/v1/responses/${responseId}`);
  assert.equal(fetched.status, 200);
  const canceled = await fetched.json();
  assert.equal(canceled.status, 'incomplete');
  assert.equal(canceled.incomplete_details.reason, 'canceled');
  assert.match(JSON.stringify(canceled.output), /persisted partial/);

  const continued = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      input: 'continue after cancellation',
      previous_response_id: responseId,
      store: true,
    }),
  });
  assert.equal(continued.status, 200);
  assert.equal((await continued.json()).previous_response_id, responseId);
  assert.ok(upstreamBodies[1].messages.some((item) => (
    JSON.stringify(item).includes('persisted partial')
  )));
});

test('Responses 下游 SSE 写失败按网络断连持久化并释放租约', async () => {
  const saved = [];
  const store = {
    async save(entry, options) {
      saved.push({ entry, options });
      return { ok: true, deadLetterWritten: false };
    },
  };
  const upstreamClient = {
    chat: async () => ({
      status: 200,
      ok: true,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode(
            'data: {"choices":[{"delta":{"content":"visible partial"}}]}\n\n',
          ));
          controller.enqueue(encoder.encode(
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
            + 'data: [DONE]\n\n',
          ));
          controller.close();
        },
      }),
    }),
  };
  const runtime = createResponsesRuntime({ upstreamClient, store });
  createAccount('responses-offline');
  let writes = 0;
  const res = {
    writable: true,
    destroyed: false,
    writableEnded: false,
    writableLength: 0,
    headersSent: false,
    writeHead() { this.headersSent = true; },
    flushHeaders() {},
    write(_chunk, callback) {
      writes += 1;
      if (writes >= 3) {
        throw Object.assign(new Error('write after end'), {
          code: 'ERR_STREAM_WRITE_AFTER_END',
        });
      }
      callback?.();
      return true;
    },
    end() { this.writableEnded = true; },
    on() {},
    off() {},
  };
  const result = await runtime.create({
    req: { once() {}, off() {} },
    res,
    body: {
      model: 'deepseek-v4.1-flash',
      stream: true,
      store: true,
      input: 'write failure',
    },
    config: settings.getApiSettings(),
  });
  assert.equal(result.canceled, true);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].entry.status, 'incomplete');
  assert.match(JSON.stringify(saved[0].entry.body), /visible partial/);
  await waitFor(() => pool.poolView().accounts
    .find((item) => item.name === 'responses-offline')?.inflight === 0);
});

test('Responses 背压取消持久化后销毁挂起连接', async () => {
  const saved = [];
  const store = {
    async save(entry, options) {
      saved.push({ entry, options });
      return { ok: true, deadLetterWritten: false };
    },
  };
  const upstreamClient = {
    chat: async () => ({
      status: 200,
      ok: true,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: new ReadableStream(),
    }),
  };
  const runtime = createResponsesRuntime({ upstreamClient, store });
  createAccount('responses-offline');
  let destroyError = null;
  const res = {
    writable: true,
    destroyed: false,
    writableEnded: false,
    writableLength: 1024 * 1024,
    headersSent: false,
    writeHead() { this.headersSent = true; },
    flushHeaders() {},
    write() {
      throw new Error('overflowed stream must not enqueue another chunk');
    },
    end() { this.writableEnded = true; },
    destroy(error) {
      this.destroyed = true;
      this.writable = false;
      destroyError = error;
    },
    on() {},
    off() {},
  };
  const result = await runtime.create({
    req: { once() {}, off() {} },
    res,
    body: {
      model: 'deepseek-v4.1-flash',
      stream: true,
      store: true,
      input: 'force backpressure',
    },
    config: settings.getApiSettings(),
  });
  assert.equal(result.canceled, true);
  assert.equal(result.kind, 'backpressure');
  assert.equal(res.destroyed, true);
  assert.equal(destroyError?.code, 'BACKPRESSURE_OVERFLOW');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].entry.status, 'incomplete');
  await waitFor(() => pool.poolView().accounts
    .find((item) => item.name === 'responses-offline')?.inflight === 0);
});

test('Responses 文本硬预算超限统一进入背压取消出口', async () => {
  const saved = [];
  const store = {
    async save(entry, options) {
      saved.push({ entry, options });
      return { ok: true, deadLetterWritten: false };
    },
  };
  const payload = 'x'.repeat(2048);
  const upstreamClient = {
    chat: async () => ({
      status: 200,
      ok: true,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({
            choices: [{ delta: { content: payload } }],
          })}\n\n`));
          controller.close();
        },
      }),
    }),
  };
  const runtime = createResponsesRuntime({
    upstreamClient,
    store,
    hardBytes: 1024,
  });
  createAccount('responses-offline');
  let destroyError = null;
  const res = {
    writable: true,
    destroyed: false,
    writableEnded: false,
    writableLength: 0,
    headersSent: false,
    writeHead() { this.headersSent = true; },
    flushHeaders() {},
    write() { return true; },
    end() { this.writableEnded = true; },
    destroy(error) {
      this.destroyed = true;
      this.writable = false;
      destroyError = error;
    },
    on() {},
    off() {},
  };
  const result = await runtime.create({
    req: { once() {}, off() {} },
    res,
    body: {
      model: 'deepseek-v4.1-flash',
      stream: true,
      store: true,
      input: 'overflow the live output cache',
    },
    config: settings.getApiSettings(),
  });
  assert.equal(result.canceled, true);
  assert.equal(result.kind, 'backpressure');
  assert.equal(destroyError?.code, 'BACKPRESSURE_OVERFLOW');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].entry.status, 'incomplete');
  await waitFor(() => pool.poolView().accounts
    .find((item) => item.name === 'responses-offline')?.inflight === 0);
});

test('Responses 非流式硬预算超限失败关闭而不是背压成功收尾', async () => {
  const saved = [];
  const store = {
    async save(entry, options) {
      saved.push({ entry, options });
      return { ok: true, deadLetterWritten: false };
    },
  };
  const payload = 'x'.repeat(2048);
  const upstreamClient = {
    chat: async () => ({
      status: 200,
      ok: true,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({
            choices: [{ delta: { content: payload } }],
          })}\n\n`));
          controller.close();
        },
      }),
    }),
  };
  const runtime = createResponsesRuntime({
    upstreamClient,
    store,
    hardBytes: 1024,
  });
  createAccount('responses-offline');
  const res = {
    writable: true,
    destroyed: false,
    writableEnded: false,
    writableLength: 0,
    headersSent: false,
    writeHead() { this.headersSent = true; },
    flushHeaders() {},
    write() { return true; },
    end() { this.writableEnded = true; },
    destroy() { this.destroyed = true; },
    on() {},
    off() {},
  };
  const result = await runtime.create({
    req: { once() {}, off() {} },
    res,
    body: {
      model: 'deepseek-v4.1-flash',
      stream: false,
      store: true,
      input: 'overflow the non-stream output cache',
    },
    config: settings.getApiSettings(),
  }).catch((error) => ({ rejected: error }));
  assert.equal(result.rejected?.code, 'OUTPUT_TOO_LARGE');
  assert.equal(res.headersSent, false);
  assert.equal(res.destroyed, false);
  assert.equal(saved.length, 0);
  await waitFor(() => pool.poolView().accounts
    .find((item) => item.name === 'responses-offline')?.inflight === 0);
});

test('Responses 结构化工具参数超限发送 failed 终态且不持久化失败响应', async () => {
  const saved = [];
  const store = {
    async save(entry, options) {
      saved.push({ entry, options });
      return { ok: true, deadLetterWritten: false };
    },
  };
  const upstreamClient = {
    chat: async () => ({
      status: 200,
      ok: true,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode(
            'data: {"choices":[{"delta":{"content":"started"}}]}\n\n',
          ));
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: 'call_large',
                  function: {
                    name: 'write_file',
                    arguments: JSON.stringify({ input: 'x'.repeat(128) }),
                  },
                }],
              },
            }],
          })}\n\n`));
          controller.close();
        },
      }),
    }),
  };
  const runtime = createResponsesRuntime({ upstreamClient, store });
  createAccount('responses-offline');
  const writes = [];
  const res = {
    writable: true,
    destroyed: false,
    writableEnded: false,
    writableLength: 0,
    headersSent: false,
    writeHead() { this.headersSent = true; },
    flushHeaders() {},
    write(chunk, callback) {
      writes.push(Buffer.from(chunk).toString('utf8'));
      callback?.();
      return true;
    },
    end() { this.writableEnded = true; },
    on() {},
    off() {},
  };
  const result = await runtime.create({
    req: { once() {}, off() {} },
    res,
    body: {
      model: 'deepseek-v4.1-flash',
      stream: true,
      store: true,
      input: 'large tool arg',
      tools: [{
        type: 'function',
        name: 'write_file',
        parameters: { type: 'object', properties: { input: { type: 'string' } } },
      }],
    },
    config: {
      ...settings.getApiSettings(),
      dsmlMaxBufferBytes: 32,
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TOOL_ARGUMENT_LIMIT');
  const events = parseSse(writes.join(''));
  const terminal = events.find((event) => [
    'response.completed',
    'response.incomplete',
    'response.failed',
  ].includes(event.type));
  assert.equal(terminal?.type, 'response.failed');
  assert.equal(terminal.response.error.code, 'TOOL_ARGUMENT_LIMIT');
  assert.equal(JSON.stringify(events).includes('"type":"function_call"'), false);
  assert.deepEqual(saved, []);
  await waitFor(() => pool.poolView().accounts
    .find((item) => item.name === 'responses-offline')?.inflight === 0);
});

test('Responses 拒绝同轮合法调用旁边的半截结构化工具参数', async (t) => {
  const { baseUrl } = await fixture(t, (_req, res) => {
    upstream(res, [{
      tools: [
        {
          index: 0,
          id: 'call_valid',
          function: { name: 'write_file', arguments: '{"input":"complete"}' },
        },
        {
          index: 1,
          id: 'call_partial',
          function: { name: 'write_file', arguments: '{"input":"' },
        },
      ],
    }], 'tool_calls');
  });
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      stream: true,
      store: false,
      input: 'mixed tool states',
      tools: [{
        type: 'function',
        name: 'write_file',
        parameters: { type: 'object', properties: { input: { type: 'string' } } },
      }],
    }),
  });
  assert.equal(response.status, 200);
  const events = parseSse(await response.text());
  const terminal = events.find((event) => [
    'response.completed',
    'response.incomplete',
    'response.failed',
  ].includes(event.type));
  assert.equal(terminal?.type, 'response.failed');
  assert.equal(terminal.response.error.code, 'UPSTREAM_INVALID_TOOL_CALL');
  assert.equal(JSON.stringify(events).includes('call_valid'), false);
  assert.equal(JSON.stringify(events).includes('call_partial'), false);
});

test('WebSocket 心跳超时在终态不可写时仍完成本地取消与租约审计', async () => {
  let active = 0;
  const released = [];
  const sent = [];
  let saveCalls = 0;
  const runtime = createResponsesRuntime({
    pick: () => ({ name: 'heartbeat-unwritable' }),
    begin: () => { active += 1; },
    end: (_account, result) => {
      active -= 1;
      released.push(result);
    },
    upstreamClient: {
      chat: async () => ({
        status: 200,
        ok: true,
        headers: new Headers({ 'content-type': 'text/event-stream' }),
        body: new ReadableStream(),
      }),
    },
    store: {
      async get() { return null; },
      async save() {
        saveCalls += 1;
        return { ok: true };
      },
    },
  });
  createAccount('heartbeat-unwritable');
  const session = runtime.wsSession({
    ws: { close() {} },
    send(event) {
      sent.push(event);
      return event.type !== 'response.failed';
    },
    config: settings.getApiSettings(),
  });
  session.create({
    type: 'response.create',
    model: 'deepseek-v4.1-flash',
    input: 'heartbeat without writable terminal',
  });
  await waitFor(() => active === 1);
  await waitFor(() => sent.some((event) => event.type === 'response.created'));
  await session.close({ kind: 'heartbeat_timeout' });
  assert.equal(active, 0);
  assert.equal(released.length, 1);
  assert.equal(released[0].code, 'WEB_SOCKET_HEARTBEAT_TIMEOUT');
  assert.equal(sent.some((event) => event.type === 'response.failed'), true);
  assert.equal(saveCalls, 0);
});

test('Responses 续跑提示不把上游 length 截断误称为取消', async (t) => {
  let requestCount = 0;
  const upstreamBodies = [];
  const { baseUrl } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    upstreamBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    requestCount += 1;
    upstream(res, requestCount === 1 ? 'truncated' : 'continued', requestCount === 1 ? 'length' : 'stop');
  }, { config: { responsesNudge: true } });
  const first = await (await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash', input: 'cut', store: true }),
  })).json();
  assert.equal(first.incomplete_details.reason, 'upstream_length_limit');
  const continued = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      input: 'continue',
      previous_response_id: first.id,
      store: true,
    }),
  });
  assert.equal(continued.status, 200);
  assert.equal(upstreamBodies[1].messages.some((item) => (
    String(item.content).includes('[Responses continuation]')
  )), false);
});

test('Responses 持久化关闭时无状态 HTTP 可用，续接明确拒绝', async (t) => {
  const { baseUrl } = await fixture(t, (_req, res) => upstream(res, 'stateless'), {
    config: { responsesPersistence: false },
  });
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash', input: 'hello', store: true }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.store, false);
  const fetched = await fetch(`${baseUrl}/v1/responses/${body.id}`);
  assert.equal(fetched.status, 404);
  const continued = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      input: 'continue',
      previous_response_id: body.id,
    }),
  });
  assert.equal(continued.status, 400);
  assert.equal((await continued.json()).error.code, 'persistence_disabled');
});

test('Responses store:false 不保存正文且取消片段不重复拼接', async (t) => {
  const store = createResponsesStore({
    directory: path.join(tmp, `responses-nostore-${Date.now()}-${Math.random()}`),
  });
  const { baseUrl } = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(encodeSseEvent('message', {
      choices: [{ delta: { content: 'partial' } }],
    }));
    res.flushHeaders();
  }, { store, keepaliveMs: 500 });
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      stream: true,
      store: false,
      input: 'no-store',
    }),
    signal: controller.signal,
  });
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let raw = '';
  while (!raw.includes('partial')) {
    const read = await reader.read();
    if (read.done) break;
    raw += read.value;
  }
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(store.memoryView(), []);
});

test('Responses store:false 主动中断仍发送合法 incomplete 终态', async () => {
  const events = [];
  let started = 0;
  let stopped = 0;
  const runtime = createResponsesRuntime({
    pick: () => ({ name: 'responses-no-store' }),
    begin: () => { started += 1; },
    end: () => { stopped += 1; },
    readCredentials: () => ({ ok: true }),
    upstreamClient: {
      async chat() {
        return {
          status: 200,
          ok: true,
          headers: new Headers({ 'content-type': 'text/event-stream' }),
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(encodeSseEvent('message', {
                choices: [{ delta: { content: 'partial without persistence' } }],
              })));
            },
          }),
        };
      },
    },
    store: {
      async get() { return null; },
      async save() { throw new Error('store must not be called for store:false'); },
    },
  });
  const session = runtime.wsSession({
    ws: {
      close() {},
      send() { return true; },
    },
    send(event) {
      events.push(event);
      return true;
    },
    config: settings.getApiSettings(),
  });
  session.create({
    type: 'response.create',
    model: 'deepseek-v4.1-flash',
    input: 'cancel without persistence',
    store: false,
  });
  await waitFor(() => events.some((event) => event.type === 'response.output_text.delta'));
  session.interrupt();
  await waitFor(() => events.some((event) => (
    event.type === 'response.incomplete' || event.type === 'response.failed'
  )));
  assert.equal(events.some((event) => event.type === 'response.failed'), false);
  assert.equal(events.some((event) => event.type === 'response.incomplete'), true);
  assert.equal(started, 1);
  assert.equal(stopped, 1);
});

test('Responses 取消持久化失败时只发送 failed 终态', async () => {
  const events = [];
  let started = 0;
  let stopped = 0;
  const runtime = createResponsesRuntime({
    pick: () => ({ name: 'responses-cancel-failure' }),
    begin: () => { started += 1; },
    end: () => { stopped += 1; },
    readCredentials: () => ({ ok: true }),
    upstreamClient: {
      async chat() {
        return {
          status: 200,
          ok: true,
          headers: new Headers({ 'content-type': 'text/event-stream' }),
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(encodeSseEvent('message', {
                choices: [{ delta: { content: 'visible partial' } }],
              })));
            },
          }),
        };
      },
    },
    store: {
      async get() { return null; },
      async save() {
        return {
          ok: false,
          error: Object.assign(new Error('injected database failure'), { code: 'DB_FAILED' }),
          deadLetterWritten: true,
        };
      },
    },
  });
  const session = runtime.wsSession({
    ws: {
      close() {},
      send() { return true; },
    },
    send(event) {
      events.push(event);
      return true;
    },
    config: settings.getApiSettings(),
  });
  session.create({
    type: 'response.create',
    model: 'deepseek-v4.1-flash',
    input: 'failed cancel persistence',
    store: true,
  });
  await waitFor(() => events.some((event) => event.type === 'response.output_text.delta'));
  session.interrupt();
  await waitFor(() => events.some((event) => (
    event.type === 'response.incomplete'
    || event.type === 'response.failed'
    || event.type === 'response.completed'
  )));
  assert.equal(events.some((event) => event.type === 'response.incomplete'), false);
  assert.equal(events.some((event) => event.type === 'response.completed'), false);
  assert.equal(events.some((event) => event.type === 'response.failed'), true);
  assert.equal(events.some((event) => event.type === 'response.cancelled'), false);
  assert.equal(started, 1);
  assert.equal(stopped, 1);
});

test('mergePartialOutput 对已完成 message 幂等', async () => {
  const { mergePartialOutput } = await import('../../src/responses-store.js');
  const base = [{
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text: 'secret partial', annotations: [] }],
  }];
  const merged = mergePartialOutput(base, { content: 'secret partial' });
  assert.equal(merged[0].content[0].text, 'secret partial');
});

test('Responses 支持 URL 图片、parallel_tool_calls=false 和 allowed_tools', async (t) => {
  let received;
  const { baseUrl } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    upstream(res, [{
      tools: [
        { index: 0, id: 'call_a', function: { name: 'read', arguments: '{}' } },
        { index: 1, id: 'call_b', function: { name: 'write', arguments: '{}' } },
      ],
    }], 'tool_calls');
  });
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      input: [{
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'read and write' },
          { type: 'input_image', image_url: 'https://example.test/a.png' },
        ],
      }],
      tools: [
        { type: 'function', name: 'read', parameters: { type: 'object' } },
        { type: 'function', name: 'write', parameters: { type: 'object' } },
      ],
      allowed_tools: [{ type: 'function', name: 'read' }],
      parallel_tool_calls: false,
    }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(received.tools.length, 1);
  assert.equal(received.tools[0].function.name, 'read');
  assert.equal(received.tool_choice, undefined);
  assert.equal(received.messages[0].content[1].image_url.url, 'https://example.test/a.png');
  assert.equal(body.parallel_tool_calls, false);
  assert.equal(body.tool_choice, 'auto');
  assert.equal(body.output.filter((item) => item.type === 'function_call').length, 1);
});

test('Responses parallel_tool_calls=false 不隐式强制工具调用', () => {
  const prepared = responses.prepareResponsesRequest({
    model: 'deepseek-v4.1-flash',
    input: 'answer or use the tool',
    tools: [{ type: 'function', name: 'read', parameters: { type: 'object' } }],
    parallel_tool_calls: false,
  });
  assert.equal(prepared.body.tool_choice, undefined);
  assert.equal(prepared.toolChoice, 'auto');
  assert.equal(prepared.parallelToolCalls, false);
});

// codex 的 web_search = "live" / "cached"（默认就是 live）和 dsh 的 web_fetch 都会把
// 托管工具塞进每一次请求，上游没有执行器。以前这里直接 400，整轮对话直接失败；
// 现在应该静默剔除。
test('Responses 跳过上游不支持的托管工具而不是 400', async (t) => {
  const received = [];
  const { baseUrl } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    upstream(res, 'answer');
  });
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      input: 'search the web',
      tools: [
        { type: 'function', name: 'read', parameters: { type: 'object' } },
        { type: 'web_search' },
        { type: 'web_fetch' },
        { type: 'web_search_preview' },
      ],
    }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  // 这一轮是「工具已声明、上游只回纯文本」。新契约下措辞不能单独决定"任务没做完"：
  // 没有可信回合状态时不续跑、不用自定义 incomplete 原因吓退客户端，正常 completed
  // 收尾（Codex 对未知 incomplete 原因会直接报错退出）。这里断言的重点仍是托管工具
  // 被跳过、没有 400。
  assert.equal(body.status, 'completed');
  assert.equal(body.incomplete_details ?? null, null);
  assert.deepEqual(received[0].tools.map((tool) => tool.function.name), ['read']);

  const prepared = responses.prepareResponsesRequest({
    model: 'deepseek-v4.1-flash',
    input: 'only hosted tools',
    tools: [{ type: 'web_search' }],
  });
  assert.equal(prepared.body.tools, undefined);
  assert.equal(prepared.toolsDeclared, false);
  assert.equal(prepared.toolChoice, 'auto');
});

test('Responses 把指向托管工具的 tool_choice 降级为 auto', async (t) => {
  const received = [];
  const { baseUrl } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    upstream(res, 'answer');
  });
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      input: 'forced search',
      tools: [
        { type: 'function', name: 'read', parameters: { type: 'object' } },
        { type: 'web_search' },
      ],
      tool_choice: { type: 'web_search' },
    }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.tool_choice, 'auto');
  assert.equal(received[0].tool_choice, undefined);
});

test('Responses 拒绝非法 parallel_tool_calls 与 tool_choice 类型', () => {
  const tools = [{ type: 'function', name: 'read', parameters: { type: 'object' } }];
  assert.throws(() => responses.prepareResponsesRequest({
    model: 'deepseek-v4.1-flash',
    input: 'invalid parallel flag',
    tools,
    parallel_tool_calls: 'false',
  }), (error) => error.status === 400 && error.code === 'invalid_request');
  assert.throws(() => responses.prepareResponsesRequest({
    model: 'deepseek-v4.1-flash',
    input: 'invalid choice',
    tools,
    tool_choice: 'sometimes',
  }), (error) => error.status === 400 && error.code === 'invalid_request');
  assert.throws(() => responses.prepareResponsesRequest({
    model: 'deepseek-v4.1-flash',
    input: 'invalid choice type',
    tools,
    tool_choice: { type: 'file_id' },
  }), (error) => error.status === 400 && error.code === 'invalid_request');
});

test('Responses parallel_tool_calls=false 不覆盖显式 tool_choice', () => {
  const tools = [{ type: 'function', name: 'read', parameters: { type: 'object' } }];
  const none = responses.prepareResponsesRequest({
    model: 'deepseek-v4.1-flash',
    input: 'no tools',
    tools,
    parallel_tool_calls: false,
    tool_choice: 'none',
  });
  assert.equal(none.body.tool_choice, 'none');
  assert.equal(none.toolChoice, 'none');

  const named = responses.prepareResponsesRequest({
    model: 'deepseek-v4.1-flash',
    input: 'read only',
    tools,
    parallel_tool_calls: false,
    tool_choice: { type: 'function', name: 'read' },
  });
  assert.deepEqual(named.body.tool_choice, {
    type: 'function',
    function: { name: 'read' },
  });
});

test('Responses tool_choice 支持 apply_patch 与 shell 内置类型', () => {
  const applyPatch = responses.prepareResponsesRequest({
    model: 'deepseek-v4.1-flash',
    input: 'patch',
    tools: [{ type: 'apply_patch' }],
    tool_choice: { type: 'apply_patch' },
  });
  assert.deepEqual(applyPatch.body.tool_choice, {
    type: 'function',
    function: { name: 'apply_patch' },
  });

  const shell = responses.prepareResponsesRequest({
    model: 'deepseek-v4.1-flash',
    input: 'shell',
    tools: [{ type: 'shell' }],
    tool_choice: { type: 'shell' },
  });
  assert.deepEqual(shell.body.tool_choice, {
    type: 'function',
    function: { name: 'shell' },
  });
});

test('Responses 支持 local_shell、shell 与 apply_patch 工具', async (t) => {
  let requestCount = 0;
  const received = [];
  const { baseUrl } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    requestCount += 1;
    const name = requestCount === 1 ? 'shell' : requestCount === 2 ? 'local_shell' : 'apply_patch';
    const args = name === 'apply_patch'
      ? JSON.stringify({ input: '*** Begin Patch' })
      : JSON.stringify({ command: 'pwd' });
    upstream(res, [{ tools: [{ index: 0, id: `call_${requestCount}`, function: { name, arguments: args } }] }], 'tool_calls');
  });
  const tools = [
    { type: 'local_shell', name: 'local_shell' },
    { type: 'shell', name: 'shell', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
    { type: 'custom', name: 'apply_patch' },
  ];
  const bodies = [];
  for (const input of ['shell', 'shell again', 'patch']) {
    const response = await fetch(`${baseUrl}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', input, tools }),
    });
    assert.equal(response.status, 200);
    bodies.push(await response.json());
  }
  assert.equal(received[0].tools.length, 3);
  assert.ok(bodies.every((body) => body.output.some((item) => item.type.includes('call'))));
  assert.equal(bodies[2].output.find((item) => item.type === 'custom_tool_call').input, '*** Begin Patch');
});

test('Responses 接受顶层 apply_patch 工具并归一为 custom tool call', () => {
  const prepared = responses.prepareResponsesRequest({
    model: 'deepseek-v4.1-flash',
    input: 'patch it',
    tools: [{ type: 'apply_patch' }],
  });
  assert.equal(prepared.body.tools.length, 1);
  const entry = prepared.tools.get(prepared.body.tools[0].function.name);
  assert.equal(entry.kind, 'custom');
  const [item] = responses.responseCallItems([{
    id: 'call_patch',
    name: 'apply_patch',
    input: { input: '*** Begin Patch\n*** End Patch' },
  }], prepared.tools);
  assert.equal(item.type, 'custom_tool_call');
  assert.equal(item.name, 'apply_patch');
});

test('Responses 不支持工具与 file_id 使用明确 400', async (t) => {
  const { baseUrl } = await fixture(t, (_req, res) => upstream(res, 'unused'));
  const unsupported = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      input: 'hello',
      tools: [{ type: 'not_a_tool_type' }],
    }),
  });
  assert.equal(unsupported.status, 400);
  assert.equal((await unsupported.json()).error.code, 'unsupported_tool_type');
  const fileId = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', file_id: 'f1' }] }],
    }),
  });
  assert.equal(fileId.status, 400);
  assert.equal((await fileId.json()).error.code, 'file_id_not_supported');
  const inputFile = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      input: [{
        type: 'message',
        role: 'user',
        content: [{ type: 'input_file', file_id: 'file_1' }],
      }],
    }),
  });
  assert.equal(inputFile.status, 400);
  assert.equal((await inputFile.json()).error.code, 'file_id_not_supported');
});

test('Responses DSML 流只发送完整工具调用，半截参数不成为可执行调用', async (t) => {
  const { baseUrl } = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(encodeSseEvent('message', {
      choices: [{ delta: {
        content: 'Before <｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="get_weather">'
          + '<｜｜DSML｜｜ parameter name="city" string="true">北京',
      } }],
    }));
    res.end(encodeSseEvent('message', {
      choices: [{ delta: {}, finish_reason: 'stop' }],
    }) + 'data: [DONE]\n\n');
  });
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      stream: true,
      input: 'weather',
      tools: [{
        type: 'function',
        name: 'get_weather',
        parameters: { type: 'object', properties: { city: { type: 'string' } } },
      }],
    }),
  });
  const raw = await response.text();
  const events = parseSse(raw);
  assert.equal(events.some((item) => [
    'response.function_call_arguments.done',
    'response.output_item.done',
  ].includes(item.type)
    && item.item?.type !== 'message'
    && item.item?.type !== 'reasoning'), false);
  assert.equal(events.some((item) => item.type === 'response.output_text.delta'
    && item.delta.includes('DSML')), false);
  const completed = events.find((item) => [
    'response.completed',
    'response.incomplete',
    'response.failed',
  ].includes(item.type));
  assert.ok(completed);
  assert.equal(completed.type, 'response.incomplete');
  assert.equal(completed.response.output.some((item) => item.type.includes('call')), false);
  await waitFor(() => pool.poolView().accounts.find((item) => item.name === 'responses-offline')?.inflight === 0);
});

test('Responses HTTP 租约释放保留客户端 Key 归因', async () => {
  const released = [];
  const runtime = createResponsesRuntime({
    pick: () => ({ name: 'attributed-responses' }),
    begin: () => {},
    end: (account, result) => released.push({ account, result }),
    readCredentials: () => ({
      ok: true,
      accessToken: 'test-access',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    }),
    upstreamClient: {
      chat: async () => ({
        status: 200,
        ok: true,
        headers: new Headers({ 'content-type': 'text/event-stream' }),
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(
              'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],'
              + '"usage":{"prompt_tokens":4,"completion_tokens":1}}\n\n'
              + 'data: [DONE]\n\n',
            ));
            controller.close();
          },
        }),
      }),
    },
    store: {
      async get() { return null; },
      async save() { return { ok: true }; },
    },
  });
  const res = {
    headersSent: false,
    writable: true,
    writableEnded: false,
    destroyed: false,
    writeHead() { this.headersSent = true; },
    end() { this.writableEnded = true; },
    on() {},
    off() {},
  };

  const result = await runtime.create({
    req: { once() {}, off() {} },
    res,
    body: {
      model: 'deepseek-v4.1-flash',
      input: 'attribute this',
    },
    config: { ...settings.getApiSettings(), openai: true },
    clientKey: { id: 'key-responses', name: 'notebook' },
  });

  assert.equal(result.ok, true);
  assert.equal(released.length, 1);
  assert.equal(released[0].result.meta.apiProtocol, 'openai_responses');
  assert.equal(released[0].result.meta.clientKeyId, 'key-responses');
  assert.equal(released[0].result.meta.clientKeyName, 'notebook');
});

test('Responses WebSocket 租约释放保留客户端 Key 归因', async () => {
  const released = [];
  const runtime = createResponsesRuntime({
    pick: () => ({ name: 'attributed-responses-ws' }),
    begin: () => {},
    end: (account, result) => released.push({ account, result }),
    readCredentials: () => ({
      ok: true,
      accessToken: 'test-access',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    }),
    upstreamClient: {
      chat: async () => ({
        status: 200,
        ok: true,
        headers: new Headers({ 'content-type': 'text/event-stream' }),
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(
              'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],'
              + '"usage":{"prompt_tokens":4,"completion_tokens":1}}\n\n'
              + 'data: [DONE]\n\n',
            ));
            controller.close();
          },
        }),
      }),
    },
    store: {
      async get() { return null; },
      async save() { return { ok: true }; },
    },
  });
  const sent = [];
  const session = runtime.wsSession({
    ws: { close() {} },
    send: (event) => { sent.push(event); return true; },
    config: { ...settings.getApiSettings(), openai: true },
    clientKey: { id: 'key-responses-ws', name: 'tablet' },
  });
  session.create({
    type: 'response.create',
    model: 'deepseek-v4.1-flash',
    input: 'attribute websocket',
  });

  await waitFor(() => released.length === 1);
  assert.equal(sent.some((event) => event.type === 'response.completed'), true);
  assert.equal(released[0].result.meta.apiProtocol, 'openai_responses');
  assert.equal(released[0].result.meta.clientKeyId, 'key-responses-ws');
  assert.equal(released[0].result.meta.clientKeyName, 'tablet');
});

async function waitFor(predicate, timeout = 1000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition did not become true');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// ---------------------------------------------------------------------------
// 冷目录：DeepSeek Harness 的真实场景。
// 它的模型列表是手写的，从不调用 GET /v1/models，所以能力目录永远是冷的。
// 旧行为是冷目录一律删掉 reasoning_effort，上游因此不再返回 reasoning_content。
// ---------------------------------------------------------------------------
test('Responses 能力目录未预热时透传客户端档位', async (t) => {
  let received;
  const { baseUrl } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    upstream(res, 'done');
  }); // 不传 reasoningCatalogue：等价于目录冷

  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      input: 'go',
      reasoning: { effort: 'max' },
    }),
  });
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(received.reasoning_effort, 'max');
  assert.equal(body.reasoning.effort, 'max');
});

test('Responses 冷目录下客户端的 none 与未声明的行为保持不变', async (t) => {
  const received = [];
  const { baseUrl } = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    upstream(res, 'done');
  });

  for (const reasoning of [{ effort: 'none' }, undefined]) {
    await fetch(`${baseUrl}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        input: 'off',
        ...(reasoning ? { reasoning } : {}),
      }),
    });
  }

  assert.equal(received[0].reasoning_effort, 'none');
  assert.equal(received[1].reasoning_effort, 'none');
});

// ---------------------------------------------------------------------------
// live 输出块生命周期：output_index 必须等于终态 output 的下标，
// 每个块只 closed 一次，推理增量必须有配对的 done 事件。
// ---------------------------------------------------------------------------
test('Responses 正文与推理的 output_index 不冲突且与终态顺序一致', async (t) => {
  const { baseUrl } = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    // 真实上游可能先给正文，再给推理
    res.write(encodeSseEvent('message', { choices: [{ delta: { content: '先写正文。' } }] }));
    res.write(encodeSseEvent('message', { choices: [{ delta: { reasoning_content: '然后我才思考。' } }] }));
    res.write(encodeSseEvent('message', { choices: [{ delta: {}, finish_reason: 'stop' }] }));
    res.end('data: [DONE]\n\n');
  });
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash', stream: true, store: false, input: 'mix' }),
  });
  const events = parseSse(await response.text());
  const added = events.filter((e) => e.type === 'response.output_item.added');
  const indexes = added.map((e) => e.output_index);
  assert.equal(new Set(indexes).size, indexes.length, `duplicate output_index: ${indexes}`);

  const doneIds = events
    .filter((e) => e.type === 'response.output_item.done')
    .map((e) => e.item?.id);
  assert.equal(new Set(doneIds).size, doneIds.length, `duplicate output_item.done: ${doneIds}`);

  // 顺序不变量：流里的 output_index 必须等于该 item 在终态 output 里的下标
  const terminal = events.find((e) => e.type === 'response.completed');
  terminal.response.output.forEach((item, i) => {
    const addedEvent = added.find((e) => e.item?.id === item.id);
    assert.equal(
      addedEvent?.output_index,
      i,
      `item ${item.id} (${item.type}) 的流索引与终态下标不一致`,
    );
  });
});

test('Responses 推理增量必须带出结束事件', async (t) => {
  const { baseUrl } = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(encodeSseEvent('message', { choices: [{ delta: { reasoning_content: '想一想' } }] }));
    res.write(encodeSseEvent('message', { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }));
    res.end('data: [DONE]\n\n');
  });
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash', stream: true, store: false, input: 'think' }),
  });
  const events = parseSse(await response.text());
  const at = (type) => events.findIndex((e) => e.type === type);
  assert.ok(at('response.reasoning_summary_text.delta') >= 0);
  assert.ok(at('response.reasoning_summary_text.done') > at('response.reasoning_summary_text.delta'));
  assert.ok(at('response.reasoning_summary_part.done') > 0);
  assert.ok(at('response.reasoning_summary_text.done') < at('response.completed'));

  const textDone = events.find((e) => e.type === 'response.reasoning_summary_text.done');
  assert.equal(textDone.item_id, events.find((e) => e.type === 'response.output_item.added' && e.item?.type === 'reasoning').item.id);
});

test('Responses 透传上游缓存命中 token', async (t) => {
  const { baseUrl } = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(encodeSseEvent('message', { choices: [{ delta: { content: 'ok' } }] }));
    res.write(encodeSseEvent('message', {
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 4010,
        completion_tokens: 12,
        total_tokens: 4022,
        prompt_cache_hit_tokens: 3840,
        prompt_tokens_details: { cached_tokens: 3840 },
      },
    }));
    res.end('data: [DONE]\n\n');
  });
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash', input: 'cache' }),
  });
  const body = await response.json();
  assert.equal(body.usage.input_tokens, 4010);
  assert.equal(body.usage.input_tokens_details.cached_tokens, 3840);
  assert.equal(body.usage.total_tokens, 4022);
});

test('Responses 上游不报缓存命中时保持 0', async (t) => {
  const { baseUrl } = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(encodeSseEvent('message', { choices: [{ delta: { content: 'ok' } }] }));
    res.write(encodeSseEvent('message', {
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    }));
    res.end('data: [DONE]\n\n');
  });
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash', input: 'plain' }),
  });
  const body = await response.json();
  assert.equal(body.usage.input_tokens_details.cached_tokens, 0);
});

test('Responses 显式 reasoning.effort=none 时隐藏上游仍返回的推理正文', async (t) => {
  const { baseUrl } = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(encodeSseEvent('message', { choices: [{ delta: { reasoning_content: 'secret reasoning' } }] }));
    res.write(encodeSseEvent('message', { choices: [{ delta: { reasoning_content: ' still secret' } }] }));
    res.write(encodeSseEvent('message', { choices: [{ delta: { content: 'answer' } }] }));
    res.end(encodeSseEvent('message', {
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    }) + 'data: [DONE]\n\n');
  });

  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      input: 'answer without thinking',
      reasoning: { effort: 'none' },
    }),
  });
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.output.some((item) => item.type === 'reasoning'), false);
  assert.equal(body.output.find((item) => item.type === 'message').content[0].text, 'answer');
  assert.equal(JSON.stringify(body).includes('secret'), false);
});

test('Responses 显式档位仍照常透出推理正文（回归守卫）', async (t) => {
  const { baseUrl } = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(encodeSseEvent('message', { choices: [{ delta: { reasoning_content: 'inspect' } }] }));
    res.end(encodeSseEvent('message', {
      choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    }) + 'data: [DONE]\n\n');
  });
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      input: 'think hard',
      reasoning: { effort: 'max' },
    }),
  });
  const body = await response.json();
  assert.equal(body.output[0].type, 'reasoning');
  assert.equal(body.output[0].summary[0].text, 'inspect');
});

test('Responses 未声明档位时保持既有行为：推理正文照常透出', async (t) => {
  const { baseUrl } = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(encodeSseEvent('message', { choices: [{ delta: { reasoning_content: 'inspect' } }] }));
    res.end(encodeSseEvent('message', {
      choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    }) + 'data: [DONE]\n\n');
  });
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash', input: 'hello' }),
  });
  const body = await response.json();
  assert.equal(body.output[0].type, 'reasoning');
  assert.equal(body.output[0].summary[0].text, 'inspect');
});

test('Responses 流式显式 effort=none 时不发推理增量事件', async (t) => {
  const { baseUrl } = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(encodeSseEvent('message', { choices: [{ delta: { reasoning_content: 'secret' } }] }));
    res.end(encodeSseEvent('message', {
      choices: [{ delta: { content: 'answer' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    }) + 'data: [DONE]\n\n');
  });
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      stream: true,
      store: false,
      input: 'quiet',
      reasoning: { effort: 'none' },
    }),
  });
  const events = parseSse(await response.text());
  assert.equal(events.some((event) => event.type === 'response.reasoning_summary_text.delta'), false);
  assert.equal(events.some((event) => JSON.stringify(event).includes('secret')), false);
});


test('Responses 推理通道里的 DSML 调用被剥离并执行', async (t) => {
  const BAR = '\uFF5C\uFF5C';
  const dsml = `<${BAR}DSML${BAR} calls><${BAR}DSML${BAR} invoke name="run_shell">`
    + `<${BAR}DSML${BAR} parameter name="command" string="true">ls -la</${BAR}DSML${BAR} parameter>`
    + `</${BAR}DSML${BAR} invoke></${BAR}DSML${BAR} calls>`;
  const { baseUrl } = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(encodeSseEvent('message', {
      choices: [{ delta: { reasoning_content: `I should call it: ${dsml}` } }],
    }));
    res.write(encodeSseEvent('message', { choices: [{ delta: { content: 'done' } }] }));
    res.end(encodeSseEvent('message', {
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 5 },
    }) + 'data: [DONE]\n\n');
  });
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      input: 'go',
      tools: [{
        type: 'function',
        name: 'run_shell',
        description: 'run',
        parameters: { type: 'object', properties: { command: { type: 'string' } } },
      }],
    }),
  });
  const body = await response.json();
  const serialized = JSON.stringify(body);

  assert.equal(response.status, 200);
  assert.equal(serialized.includes('DSML'), false, serialized);
  const call = body.output.find((item) => item.type === 'function_call');
  assert.ok(call, serialized);
  assert.deepEqual(JSON.parse(call.arguments), { command: 'ls -la' });
  assert.equal(body.output.find((item) => item.type === 'reasoning').summary[0].text, 'I should call it: ');
});

test('Responses 推理通道的 DSML 在流式下不泄漏且调用完整', async (t) => {
  const BAR = '\uFF5C\uFF5C';
  const dsml = `<${BAR}DSML${BAR} calls><${BAR}DSML${BAR} invoke name="run_shell">`
    + `<${BAR}DSML${BAR} parameter name="command" string="true">pwd</${BAR}DSML${BAR} parameter>`
    + `</${BAR}DSML${BAR} invoke></${BAR}DSML${BAR} calls>`;
  const split = Math.floor(dsml.length / 2);
  const { baseUrl } = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(encodeSseEvent('message', {
      choices: [{ delta: { reasoning_content: `plan: ${dsml.slice(0, split)}` } }],
    }));
    res.write(encodeSseEvent('message', {
      choices: [{ delta: { reasoning_content: dsml.slice(split) } }],
    }));
    res.write(encodeSseEvent('message', { choices: [{ delta: { content: 'done' } }] }));
    res.end(encodeSseEvent('message', {
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 5 },
    }) + 'data: [DONE]\n\n');
  });
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      stream: true,
      store: false,
      input: 'go',
      tools: [{
        type: 'function',
        name: 'run_shell',
        description: 'run',
        parameters: { type: 'object', properties: { command: { type: 'string' } } },
      }],
    }),
  });
  const raw = await response.text();
  assert.equal(raw.includes('DSML'), false, raw);
  const events = parseSse(raw);
  const terminal = events.find((event) => event.type === 'response.completed');
  const call = terminal.response.output.find((item) => item.type === 'function_call');
  assert.ok(call, JSON.stringify(terminal.response.output));
  assert.deepEqual(JSON.parse(call.arguments), { command: 'pwd' });
});

test('Responses 推理通道的畸形 DSML 只丢弃片段，不判整轮失败', async (t) => {
  const BAR = '\uFF5C\uFF5C';
  const partial = `<${BAR}DSML${BAR} calls><${BAR}DSML${BAR} invoke name="run_shell">`;
  const { baseUrl } = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(encodeSseEvent('message', { choices: [{ delta: { reasoning_content: `bad ${partial}` } }] }));
    res.write(encodeSseEvent('message', { choices: [{ delta: { content: 'still works' } }] }));
    res.end(encodeSseEvent('message', {
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 5 },
    }) + 'data: [DONE]\n\n');
  });
  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash', input: 'go' }),
  });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.status, 'completed');
  assert.equal(body.output.find((item) => item.type === 'message').content[0].text, 'still works');
  assert.equal(JSON.stringify(body).includes('DSML'), false);
});


test('Responses 流式正文以尖括号结尾时不得丢字符', async (t) => {
  const cases = [
    ['plain', 'no markers here at all'],
    ['less-than', 'trailing less-than <'],
    ['bar', `bar-style <\uFF5C`],
    ['double-bar', `prefix <\uFF5C\uFF5C`],
  ];
  let current = '';
  const { baseUrl } = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunks = [];
    for (let i = 0; i < current.length; i += 4) {
      chunks.push(encodeSseEvent('message', { choices: [{ delta: { content: current.slice(i, i + 4) } }] }));
    }
    chunks.push(encodeSseEvent('message', {
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 5 },
    }));
    chunks.push('data: [DONE]\n\n');
    res.end(chunks.join(''));
  });

  for (const [label, text] of cases) {
    current = text;
    const response = await fetch(`${baseUrl}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', stream: true, store: false, input: 'go' }),
    });
    const events = parseSse(await response.text());
    const delta = events
      .filter((event) => event.type === 'response.output_text.delta')
      .map((event) => event.delta)
      .join('');
    const terminal = events.find((event) => event.type === 'response.completed');
    const final = terminal.response.output
      .filter((item) => item.type === 'message')
      .map((item) => item.content.map((part) => part.text).join(''))
      .join('');
    assert.equal(delta, text, `${label}: streamed deltas lost characters`);
    assert.equal(final, text, `${label}: terminal text lost characters`);
  }
});


test('Responses 租约把上游缓存命中写进号池记账字段', async () => {
  const { createResponsesRuntime } = await import('../../src/api-responses.js');
  const released = [];
  const runtime = createResponsesRuntime({
    pick: () => ({ name: 'cache-responses' }),
    begin: () => {},
    end: (account, result) => released.push({ account, result }),
    readCredentials: () => ({
      ok: true,
      accessToken: 'test-access',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    }),
    upstreamClient: {
      chat: async () => ({
        status: 200,
        ok: true,
        headers: new Headers({ 'content-type': 'text/event-stream' }),
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(
              'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],'
              + '"usage":{"prompt_tokens":4010,"completion_tokens":12,"total_tokens":4022,'
              + '"prompt_cache_hit_tokens":3840}}' + '\n\n'
              + 'data: [DONE]' + '\n\n',
            ));
            controller.close();
          },
        }),
      }),
    },
  });
  const res = {
    headersSent: false,
    writable: true,
    writableEnded: false,
    destroyed: false,
    writeHead() { this.headersSent = true; },
    end() { this.writableEnded = true; },
    write() { return true; },
    on() {},
    off() {},
  };

  await runtime.create({
    req: { once() {}, off() {} },
    res,
    body: { model: 'deepseek-v4.1-flash', stream: false, store: false, input: 'cache' },
    config: settings.getApiSettings(),
  });

  assert.equal(released.length, 1);
  const usage = released[0].result.meta.usage;
  assert.equal(usage.input_tokens, 4010);
  assert.equal(usage.cache_read_input_tokens, 3840);
});


// —— 推理历史：不再被清空 ——

test('historyForResponse 保留 reasoning 摘要，只更换 item 身份', () => {
  const record = {
    body: {
      _bridgeMeta: { version: 1, outputOffset: 0 },
      _bridgeInput: [],
      output: [
        { type: 'reasoning', id: 'rs_old', summary: [{ type: 'summary_text', text: '先读 a.js' }] },
        { type: 'message', id: 'm1', role: 'assistant', content: [{ type: 'output_text', text: '改好了' }] },
      ],
    },
  };
  const [reasoning] = responses.historyForResponse(record);
  assert.equal(reasoning.type, 'reasoning');
  assert.notEqual(reasoning.id, 'rs_old');
  assert.deepEqual(reasoning.summary, [{ type: 'summary_text', text: '先读 a.js' }]);
});

test('历史 reasoning 归一化到 assistant 的 reasoning_content，不泄漏进正文', () => {
  const prepared = responses.prepareResponsesRequest({
    model: 'deepseek-v4.1-flash',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '继续' }] },
      { type: 'reasoning', summary: [{ type: 'summary_text', text: '先看语法树' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '在看' }] },
    ],
  });
  // 历史思考走独立的 reasoning_content 字段；折进正文会让模型把自己的思考当成
  // 「上一轮说过的话」并沿用格式（曾把 <prior_reasoning> 泄漏给用户）。
  assert.deepEqual(prepared.body.messages.map((m) => m.role), ['user', 'assistant']);
  assert.equal(prepared.body.messages[1].reasoning_content, '先看语法树');
  assert.equal(prepared.body.messages[1].content, '在看');
  assert.equal(
    JSON.stringify(prepared.body.messages.map((m) => m.content)).includes('先看语法树'),
    false,
  );
});

test('reasoning item 挂到同一轮的工具调用块，跨轮重复副本只留一份', () => {
  const prepared = responses.prepareResponsesRequest({
    model: 'deepseek-v4.1-flash',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '读文件' }] },
      { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: '先读 a.js' }] },
      { type: 'function_call', name: 'read_file', arguments: '{"path":"a.js"}', call_id: 'call_1' },
      { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '继续' }] },
      { type: 'reasoning', id: 'rs_2', summary: [{ type: 'summary_text', text: '先读 a.js' }] },
      { type: 'function_call', name: 'read_file', arguments: '{"path":"a.js"}', call_id: 'call_2' },
      { type: 'function_call_output', call_id: 'call_2', output: 'ok' },
    ],
  });
  assert.deepEqual(
    prepared.body.messages.map((m) => m.role),
    ['user', 'assistant', 'tool', 'user', 'assistant', 'tool'],
  );
  assert.equal(prepared.body.messages[1].reasoning_content, '先读 a.js');
  assert.equal(prepared.body.messages[1].tool_calls[0].function.name, 'read_file');
  assert.equal('reasoning_content' in prepared.body.messages[4], false);
});

test('assistant message 内容里的 thinking part 抽到 reasoning_content 并挂回自身', () => {
  const prepared = responses.prepareResponsesRequest({
    model: 'deepseek-v4.1-flash',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '继续' }] },
      {
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '先看调用链' },
          { type: 'output_text', text: '在看' },
        ],
        reasoning_content: '先看调用链',
      },
    ],
  });
  assert.deepEqual(prepared.body.messages.map((m) => m.role), ['user', 'assistant']);
  assert.equal(prepared.body.messages[1].reasoning_content, '先看调用链');
  assert.equal(prepared.body.messages[1].content, '在看');
});
