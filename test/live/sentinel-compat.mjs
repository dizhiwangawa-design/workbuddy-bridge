#!/usr/bin/env node
// 上游兼容性探针：只回答两个问题，不做任何判定。
//  (a) /v1/responses 能否接受一个额外的 __wb_finish 工具（带 summary 字符串参数）；
//  (b) tool_choice: 'required' 与「具名强制」是否被上游接受、是否被拦截。
// 每个用例都打印：HTTP 状态、上游是否报错、模型最终调用了哪个工具。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const model = process.env.WB_LIVE_MODEL?.trim() || 'deepseek-v4.1-flash';
const account = process.env.WB_LIVE_ACCOUNT?.trim() || 'default';
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-sentinel-compat-'));
process.env.WB_COMMAND = path.join(temporary, 'wb-live-missing-codebuddy');

const settings = await import('../../src/api-settings.js');
const pool = await import('../../src/pool.js');
const { createResponsesStore } = await import('../../src/responses-store.js');
const { createResponsesRuntime } = await import('../../src/api-responses.js');
const { startHttpServer } = await import('../../src/http.js');

const originalSettings = settings.getApiSettings();
const originalEnabled = Object.fromEntries(
  Object.entries(pool.loadPool().accounts).map(([name, entry]) => [name, Boolean(entry.enabled)]),
);
if (!Object.hasOwn(originalEnabled, account)) {
  throw new Error('live account not found: ' + account);
}

const BASH = {
  type: 'function',
  name: 'bash',
  description: 'Run a shell command.',
  parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
};

// 哨兵必须带参数：空参数的强制调用会让正文为空，DSH 会把它当成 EMPTY_RESPONSE。
const FINISH = {
  type: 'function',
  name: '__wb_finish',
  description: 'Call this ONLY when the task is complete and verified.',
  parameters: {
    type: 'object',
    properties: { summary: { type: 'string' } },
    required: ['summary'],
  },
};

const INPUT = '用 bash 执行 ls，然后一句话说明结果。';

function summarize(body) {
  const calls = (body?.output || []).filter((item) => item.type === 'function_call' || item.type === 'custom_tool_call');
  const text = (body?.output || [])
    .filter((item) => item.type === 'message')
    .map((item) => (item.content || []).map((part) => part.text || '').join(''))
    .join(' ');
  return { status: body?.status, calls: calls.map((c) => c.name), text: text.slice(0, 80) };
}

const store = createResponsesStore({ directory: path.join(temporary, 'responses') });
let bridge = null;
const results = [];

try {
  settings.updateApiSettings({
    enabled: true, openai: true, streaming: true, tools: true,
    responsesPersistence: false, requireApiKey: false, remoteRequireKey: false,
  });
  for (const name of Object.keys(originalEnabled)) {
    pool.updateAccount(name, { enabled: name === account });
  }

  bridge = await startHttpServer({
    port: 0,
    host: '127.0.0.1',
    mcp: false,
    apiDeps: { responsesRuntime: createResponsesRuntime({ store }) },
  });
  const base = 'http://127.0.0.1:' + bridge.port;

  async function probe(name, body) {
    const started = Date.now();
    try {
      const response = await fetch(base + '/v1/responses', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, input: INPUT, store: false, max_output_tokens: 128, ...body }),
      });
      const raw = await response.text();
      if (!response.ok) {
        results.push({ name, http: response.status, error: raw.slice(0, 200), ms: Date.now() - started });
        return;
      }
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch { parsed = null; }
      results.push({ name, http: response.status, ...summarize(parsed), ms: Date.now() - started });
    } catch (error) {
      results.push({ name, http: 'throw', error: String(error.message).slice(0, 200), ms: Date.now() - started });
    }
  }

  const ALT = { ...FINISH, name: 'wb_finish' };
  await probe('1 control (bash, auto)', { tools: [BASH] });
  await probe('2a +sentinel auto', { tools: [BASH, FINISH] });
  await probe('2b +sentinel auto (repeat)', { tools: [BASH, FINISH] });
  await probe('2c +sentinel auto (repeat2)', { tools: [BASH, FINISH] });
  await probe('3 required (bash+sentinel)', { tools: [BASH, FINISH], tool_choice: 'required' });
  await probe('4a named __wb_finish', {
    tools: [BASH, FINISH],
    tool_choice: { type: 'function', function: { name: '__wb_finish' } },
  });
  await probe('4b named __wb_finish (repeat)', {
    tools: [BASH, FINISH],
    tool_choice: { type: 'function', function: { name: '__wb_finish' } },
  });
  await probe('5 +alt-name sentinel auto', { tools: [BASH, ALT] });
  await probe('6 named wb_finish (alt)', {
    tools: [BASH, ALT],
    tool_choice: { type: 'function', function: { name: 'wb_finish' } },
  });
} finally {
  if (bridge) await bridge.close({ graceMs: 300 }).catch(() => {});
  await store.close?.().catch(() => {});
  settings.updateApiSettings(originalSettings);
  for (const [name, enabled] of Object.entries(originalEnabled)) {
    pool.updateAccount(name, { enabled });
  }
}

console.log('model =', model, '| account =', account);
for (const row of results) {
  console.log(JSON.stringify(row));
}
const broken = results.filter((row) => row.http === 'throw' || row.http >= 500);
process.exit(broken.length ? 1 : 0);