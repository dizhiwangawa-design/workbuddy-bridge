// 真实上游 A/B 采样：同一个多步任务，比较「救援续跑开/关」时用户要手动催促几次。
//
// 度量口径（客观、可复核）：客户端按它自己的规则跑——零 tool-call 即回合结束。
// 一次会话里用户需要再次发话才能让第二个读取发生的次数，就是"早停"的用户可见代价。
//
// 用法：node scripts/ab-turn-boundary.mjs --sessions=3 [--model=...] [--task=...]
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

const arg = (name, fallback = null) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const SESSIONS = Number(arg('--sessions', '3'));
const MODEL = arg('--model', 'deepseek-v4.1-flash');
const MAX_PRODS = 3;

// 复用真实账号：把他们的 bridge home 复制一份，配置改动不落到线上目录。
const REAL_HOME = process.env.WB_REAL_HOME || path.join(os.homedir(), '.workbuddy-bridge');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-ab-'));
for (const entry of ['accounts.json', 'pool.json', 'login', 'profiles']) {
  const from = path.join(REAL_HOME, entry);
  if (fs.existsSync(from)) fs.cpSync(from, path.join(home, entry), { recursive: true });
}
process.env.WB_BRIDGE_HOME = home;

const accounts = await import('../src/accounts.js');
const pool = await import('../src/pool.js');
const settings = await import('../src/api-settings.js');
const { startHttpServer } = await import('../src/http.js');
const { createUpstreamClient } = await import('../src/upstream-client.js');
const { createResponsesRuntime } = await import('../src/api-responses.js');
const { createResponsesStore } = await import('../src/responses-store.js');

const TOOLS = [{
  type: 'function',
  name: 'read_sample',
  description: 'Read one sample by name',
  parameters: {
    type: 'object',
    properties: { sample: { type: 'string', description: 'A or B' } },
    required: ['sample'],
  },
}];

settings.updateApiSettings({
  enabled: true, openai: true, anthropic: false, streaming: true, tools: true,
  responsesPersistence: false, requireApiKey: false, remoteRequireKey: false, trustProxy: false,
});
const enabled = Object.keys(pool.loadPool().accounts);
for (const name of enabled) pool.updateAccount(name, { enabled: true });

const upstreamClient = createUpstreamClient({});
const store = createResponsesStore({ directory: path.join(home, 'ab-store') });
const bridge = await startHttpServer({
  host: '127.0.0.1', port: 0,
  apiDeps: { upstreamClient, responsesRuntime: createResponsesRuntime({ upstreamClient, store }) },
});
const base = 'http://127.0.0.1:' + bridge.port;

const TASK = arg('--task',
  '先读取 sample A，再读取 sample B，然后用一句话比较两者。必须真的调用 read_sample 工具两次。');

function parse(raw) {
  const out = [];
  for (const block of raw.split('\n\n')) {
    const line = block.split('\n').find((l) => l.startsWith('data: '));
    if (!line) continue;
    const payload = line.slice(6);
    if (payload === '[DONE]') continue;
    try { out.push(JSON.parse(payload)); } catch { /* 忽略非 JSON */ }
  }
  return out;
}

/** 一次会话：模拟"零 tool-call 即结束"的客户端，用户被迫催促就记一次 prod。 */
async function runSession(index) {
  const input = [{ role: 'user', content: TASK }];
  const reads = [];
  let prods = 0;
  let turns = 0;
  const t0 = Date.now();
  for (let step = 0; step < 8; step += 1) {
    turns += 1;
    const res = await fetch(base + '/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json', session_id: 'ab-' + index },
      body: JSON.stringify({ model: MODEL, tools: TOOLS, stream: true, input }),
      signal: AbortSignal.timeout(180000),
    });
    if (res.status !== 200) {
      return { prods, turns, reads, error: 'HTTP ' + res.status + ' ' + (await res.text()).slice(0, 160) };
    }
    const frames = parse(await res.text());
    const terminal = [...frames].reverse().find((f) => ['response.completed', 'response.incomplete', 'response.failed'].includes(f.type));
    const body = terminal?.response;
    const calls = (body?.output || []).filter((i) => i.type === 'function_call');
    if (body?.status !== 'completed') {
      return { prods, turns, reads, error: 'terminal ' + (body?.status || 'none') + ' ' + JSON.stringify(body?.incomplete_details || null) };
    }
    if (calls.length) {
      for (const call of calls) {
        let args = {};
        try { args = JSON.parse(call.arguments); } catch { args = {}; }
        reads.push(String(args.sample ?? ''));
        input.push({ type: 'function_call', call_id: call.call_id, name: call.name, arguments: call.arguments });
        input.push({ type: 'function_call_output', call_id: call.call_id, output: 'sample ' + String(args.sample ?? '') + ' content' });
      }
      continue;
    }
    // 零调用 = 客户端认为回合结束。任务若没做完，就是用户被迫催促。
    const done = reads.length >= 2;
    if (done || prods >= MAX_PRODS) break;
    prods += 1;
    input.push({ type: 'user', content: '继续，把没做完的步骤做完。' });
  }
  return { prods, turns, reads, error: null, ms: Date.now() - t0 };
}

function wilson(k, n, z = 1.96) {
  if (!n) return [0, 0];
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const m = z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n);
  return [Math.max(0, (c - m) / d), Math.min(1, (c + m) / d)];
}

const report = [];
try {
  for (const arm of [{ name: 'rescue-on', env: '1' }, { name: 'rescue-off', env: '0' }]) {
    process.env.WB_CONTINUATION_RETRY = arm.env;
    const rows = [];
    for (let i = 0; i < SESSIONS; i += 1) {
      const row = await runSession(arm.name + '-' + i);
      rows.push(row);
      console.error(arm.name, JSON.stringify(row));
    }
    const ok = rows.filter((r) => !r.error);
    const prodded = ok.filter((r) => r.prods > 0).length;
    const rate = ok.length ? prodded / ok.length : 0;
    const [lo, hi] = wilson(prodded, ok.length);
    report.push({
      arm: arm.name,
      sessions: rows.length,
      usable: ok.length,
      errors: rows.filter((r) => r.error).length,
      neededProd: prodded,
      rate: Number(rate.toFixed(3)),
      ci95: [Number(lo.toFixed(3)), Number(hi.toFixed(3))],
      meanProds: Number((ok.reduce((s, r) => s + r.prods, 0) / Math.max(1, ok.length)).toFixed(2)),
      meanTurns: Number((ok.reduce((s, r) => s + r.turns, 0) / Math.max(1, ok.length)).toFixed(2)),
      readsPerSession: ok.map((r) => r.reads.length),
      firstError: rows.find((r) => r.error)?.error || null,
    });
  }
} finally {
  await bridge.close({ graceMs: 500 }).catch(() => {});
  await store.close?.().catch?.(() => {});
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(JSON.stringify({ model: MODEL, task: TASK, maxProds: MAX_PRODS, report }, null, 1));
