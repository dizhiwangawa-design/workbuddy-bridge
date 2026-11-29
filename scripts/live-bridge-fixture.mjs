// 真实桥接 + 脚本化上游：给真实客户端跑的端到端夹具。
//
// 用法：node scripts/live-bridge-fixture.mjs --scenario <json> --port-file <path> --log <path>
// 场景文件：{ "rounds": [ { "text": "...", "calls": [{ "name": "...", "args": {...} }] } ] }
// 每轮上游请求都会把结构性事实写进 --log（角色序列、tool_choice、工具名），不写正文。
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : null;
};
const scenario = JSON.parse(fs.readFileSync(arg('--scenario'), 'utf8'));
const portFile = arg('--port-file');
const logFile = arg('--log');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-live-'));
process.env.WB_BRIDGE_HOME = temp;
delete process.env.WB_CONTINUATION_RETRY;
delete process.env.WB_CONTINUATION_NUDGE;

const accounts = await import('../src/accounts.js');
const pool = await import('../src/pool.js');
const settings = await import('../src/api-settings.js');
const { startHttpServer } = await import('../src/http.js');
const { createUpstreamClient } = await import('../src/upstream-client.js');
const { createResponsesRuntime } = await import('../src/api-responses.js');
const { createResponsesStore } = await import('../src/responses-store.js');

let round = 0;
const log = [];
const upstream = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const ch of req) chunks.push(ch);
  const body = JSON.parse(Buffer.concat(chunks));
  const scripted = scenario.rounds[round];
  // 脚本用尽 = 验收失败。绝不能回一句"普通收尾"把它掩盖过去：多出来的那个请求
  // 正是"客户端在同一回合无限续跑"的症状本身。
  const active = scripted;
  log.push({
    round,
    overflow: !scripted,
    messages: (body.messages || []).map((m) => ({
      role: m.role,
      hasToolCalls: Array.isArray(m.tool_calls) && m.tool_calls.length > 0,
      injectedContinue: m.role === 'user' && /继续|【回合续跑】/.test(String(m.content || '')),
    })),
    toolChoice: body.tool_choice ?? null,
    toolNames: (body.tools || []).map((t) => t?.function?.name || t?.name).filter(Boolean).slice(0, 40),
    systemCount: (body.messages || []).filter((m) => m.role === 'system').length,
  });
  round += 1;
  if (!active) {
    res.writeHead(500).end('acceptance overflow: upstream script exhausted');
    return;
  }
  const frames = (delta, finish) => 'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n';
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  let out = '';
  if (active.text) out += frames({ content: active.text }, null);
  if (active.calls?.length) {
    out += frames({ tool_calls: active.calls.map((c, i) => ({
      index: i, id: 'call_' + round + '_' + i,
      function: { name: c.name, arguments: JSON.stringify(c.args || {}) },
    })) }, null);
  }
  out += frames({}, active.calls?.length ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
  res.end(out);
});

accounts.ensureAccount('live');
const dir = accounts.accountAuthDir('live');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'auth.info'), JSON.stringify({
  account: { uid: 'live' },
  auth: { accessToken: 'live', expiresAt: Math.floor(Date.now() / 1000) + 3600 },
}), { mode: 0o600 });
pool.updateAccount('live', { enabled: true, maxConcurrency: 1 });
settings.updateApiSettings({ enabled: true, openai: true, streaming: true, tools: true, responsesPersistence: false, requireApiKey: false });
upstream.listen(0, '127.0.0.1');
await once(upstream, 'listening');
const upstreamClient = createUpstreamClient({ baseUrl: 'http://127.0.0.1:' + upstream.address().port });
const store = createResponsesStore({ directory: path.join(temp, 'store') });
const bridge = await startHttpServer({
  host: '127.0.0.1', port: 0,
  apiDeps: { upstreamClient, responsesRuntime: createResponsesRuntime({ upstreamClient, store }) },
});
fs.writeFileSync(portFile, String(bridge.port));
const finish = async () => {
  fs.writeFileSync(logFile, JSON.stringify(log, null, 1));
  await bridge.close({ graceMs: 300 }).catch(() => {});
  fs.rmSync(temp, { recursive: true, force: true });
  process.exit(0);
};
process.on('SIGTERM', () => { void finish(); });
process.on('SIGINT', () => { void finish(); });
