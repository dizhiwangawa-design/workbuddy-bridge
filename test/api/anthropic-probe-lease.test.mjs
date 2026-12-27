import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';

// 临时目录放在仓库内 test/tmp/（已 gitignore）：沙箱只允许写仓库内路径。
const tmpRoot = path.join(process.cwd(), 'test/tmp');
fs.mkdirSync(tmpRoot, { recursive: true });
const tmp = fs.mkdtempSync(path.join(tmpRoot, 'probe-lease-'));
process.env.WB_BRIDGE_HOME = path.join(tmp, 'bridge');
// log.js 在模块加载时读 WB_DEBUG：必须先开，才能断言退化路径的 debug 日志。
process.env.WB_DEBUG = '1';

const pool = await import('../../src/pool.js');
const settings = await import('../../src/api-settings.js');
const paths = await import('../../src/paths.js');
const { createAnthropicRuntime } = await import('../../src/api-runtime.js');
const { createUpstreamClient } = await import('../../src/upstream-client.js');

settings.updateApiSettings({
  enabled: true,
  anthropic: true,
  openai: false,
  streaming: true,
  tools: true,
  requireApiKey: false,
  defaultModel: 'deepseek-v4.1-flash',
  firstByteTimeoutMs: 2000,
  idleTimeoutMs: 3000,
  finishGraceMs: 100,
  totalTimeoutMs: 5000,
});

// 探针配置取自设置模块：探针入口只吃这一份 config（src/api-runtime.js 的 probeTool(config)）。
const apiConfig = settings.getApiSettings();
const PROBE_MODEL = apiConfig.defaultModel;

const FIRST_ROUND_SSE = `data: ${JSON.stringify({
  choices: [{
    delta: {
      tool_calls: [{
        index: 0,
        id: 'call_probe',
        function: { name: 'probe_echo', arguments: '{"value":7}' },
      }],
    },
    finish_reason: 'tool_calls',
  }],
})}\n\ndata: [DONE]\n\n`;

const SECOND_ROUND_SSE = `data: ${JSON.stringify({
  choices: [{ delta: { content: '7' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 4, completion_tokens: 1 },
})}\n\ndata: [DONE]\n\n`;

/** 假上游：按第 N 次请求决定回什么，并留存请求体用于断言轮次。 */
async function startUpstream(replyFor) {
  const bodies = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    bodies.push(JSON.parse(raw));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(replyFor(bodies.length - 1));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    bodies,
    client: createUpstreamClient({ baseUrl: `http://127.0.0.1:${server.address().port}` }),
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** 探针不看真实凭证：注入固定凭证，避免没有登录账号时被刷新逻辑拦住。 */
function credentials() {
  return {
    ok: true,
    accessToken: 'probe-access',
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  };
}

function buildRuntime(upstreamClient, injection) {
  return createAnthropicRuntime({
    upstreamClient,
    readCredentials: credentials,
    logWarn: () => {},
    ...injection,
  });
}

/** 默认号池是否被额外记账：内存池是权威值，pool.json 是落盘证据。 */
function poolSnapshot() {
  return Object.keys(pool.loadPool().accounts).sort();
}

function diskPool() {
  pool.flushPool();
  if (!fs.existsSync(paths.POOL_FILE)) return {};
  return JSON.parse(fs.readFileSync(paths.POOL_FILE, 'utf8')).accounts || {};
}

test('AccountAcquirer：默认选号器与适配层都提供 forAccount', () => {
  // 默认实现：forAccount 只按名字再占位，不重新选号（否则会被并发/冷却换号）
  const first = pool.acquire.forAccount('acquirer-default', { model: 'model-x' }).lease;
  assert.equal(first?.account, 'acquirer-default');
  assert.equal(first?.model, 'model-x');
  assert.equal(pool.loadPool().accounts['acquirer-default'].inflight, 1);
  assert.equal(first.release({ ok: true, durationMs: 1, meta: { usage: {} } }), true);
  assert.equal(first.release({ ok: true, durationMs: 1, meta: { usage: {} } }), false);
  assert.equal(pool.loadPool().accounts['acquirer-default'].inflight, 0);

  // 适配层：forAccount 只走注入的 begin/end —— 这正是探针第二轮需要的记账来源
  const calls = { begin: 0, end: 0 };
  const acquired = pool.createLeaseAcquirer({
    pick: () => ({ name: 'injected-account' }),
    begin: () => {
      calls.begin += 1;
    },
    end: () => {
      calls.end += 1;
    },
  });
  assert.equal(typeof acquired, 'function', '历史调用方仍把 acquire 当普通函数调用');
  const picked = acquired({ model: 'model-y' });
  assert.equal(picked.lease?.account, 'injected-account');
  assert.equal(picked.lease?.model, 'model-y');
  const second = acquired.forAccount('injected-account', { model: 'model-z' });
  assert.equal(second.lease?.account, 'injected-account');
  assert.equal(second.lease?.model, 'model-z');
  second.lease.release({ ok: true, durationMs: 1, meta: { usage: {} } });
  picked.lease.release({ ok: true, durationMs: 1, meta: { usage: {} } });
  assert.deepEqual(calls, { begin: 2, end: 2 });
  assert.equal(pool.loadPool().accounts['injected-account'], undefined, '适配层不该写默认号池');
});

test('探针两轮都成功：注入 begin/end 各 2 次，两轮同号，默认号池无额外记账', async (t) => {
  const upstream = await startUpstream((index) => (index === 0 ? FIRST_ROUND_SSE : SECOND_ROUND_SSE));
  t.after(() => upstream.close());
  const ACCOUNT = 'probe-lease-a';
  const calls = { begin: [], end: [] };
  const runtime = buildRuntime(upstream.client, {
    pick: () => ({ name: ACCOUNT }),
    begin: (name) => {
      calls.begin.push(name);
    },
    end: (name, result) => {
      calls.end.push({ name, result });
    },
  });
  const before = poolSnapshot();
  const result = await runtime.probeTool(apiConfig);

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.code, 'OK');
  assert.equal(result.account, ACCOUNT, '两轮必须同一个账号');
  // 两轮占位/结算都落在注入的 begin/end 上：恰好两次，一轮一次
  assert.deepEqual(calls.begin, [ACCOUNT, ACCOUNT]);
  assert.equal(calls.end.length, 2);
  assert.deepEqual(calls.end.map((item) => item.name), [ACCOUNT, ACCOUNT]);
  assert.equal(calls.end.every((item) => item.result.ok === true), true);
  // 两轮都真的打到了假上游
  assert.equal(upstream.bodies.length, 2);
  assert.equal(upstream.bodies[0].tools[0].function.name, 'probe_echo');
  assert.ok(upstream.bodies[1].messages.some((item) => item.role === 'tool'), '第二轮必须带 tool_result');
  // 默认号池没有任何新增记账
  assert.deepEqual(poolSnapshot(), before, '默认号池不该新增账号');
  assert.equal(pool.loadPool().accounts[ACCOUNT], undefined);
  const disk = diskPool();
  assert.equal(disk[ACCOUNT], undefined, 'pool.json 不该出现注入账号的使用记录');
});

test('探针第一轮失败：注入 end 恰好 1 次，不泄漏', async (t) => {
  // 首轮回纯文本、没有 tool_use：探针判定不可重试并直接结束
  const upstream = await startUpstream(() => SECOND_ROUND_SSE);
  t.after(() => upstream.close());
  const ACCOUNT = 'probe-lease-fail';
  const calls = { begin: [], end: [] };
  const runtime = buildRuntime(upstream.client, {
    pick: () => ({ name: ACCOUNT }),
    begin: (name) => {
      calls.begin.push(name);
    },
    end: (name, result) => {
      calls.end.push({ name, result });
    },
  });

  await assert.rejects(runtime.probeTool(apiConfig), (error) => {
    assert.equal(error.code, 'PROBE_TOOL_MISSING');
    return true;
  });
  assert.equal(upstream.bodies.length, 1, '首轮拿不到工具调用就不再发第二轮');
  assert.deepEqual(calls.begin, [ACCOUNT]);
  assert.equal(calls.end.length, 1, '首轮租约必须结算恰好一次');
  assert.equal(calls.end[0].name, ACCOUNT);
});

test('注入 acquire 带 forAccount 时，第二轮走它的 forAccount', async (t) => {
  const upstream = await startUpstream((index) => (index === 0 ? FIRST_ROUND_SSE : SECOND_ROUND_SSE));
  t.after(() => upstream.close());
  const ACCOUNT = 'probe-acquire-b';
  const seen = { acquire: [], forAccount: [], release: [] };

  function makeLease(tag) {
    let released = false;
    return {
      account: ACCOUNT,
      model: '',
      startedAt: Date.now(),
      get released() {
        return released;
      },
      release(result) {
        if (released) return false;
        released = true;
        seen.release.push({ tag, ok: result?.ok });
        return true;
      },
    };
  }

  const acquire = Object.assign(
    (opts = {}) => {
      seen.acquire.push(opts);
      return { lease: makeLease('first'), strategy: 'balanced' };
    },
    {
      forAccount(account, opts = {}) {
        seen.forAccount.push({ account, opts });
        return { lease: makeLease('second') };
      },
    },
  );

  const runtime = buildRuntime(upstream.client, { acquire });
  const result = await runtime.probeTool(apiConfig);

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(seen.acquire.length, 1, '第一轮只选一次号，不该换号重试');
  assert.equal(seen.forAccount.length, 1, '第二轮必须走注入 acquire 的 forAccount');
  assert.equal(seen.forAccount[0].account, ACCOUNT, '第二轮必须还是同一个账号');
  assert.equal(seen.forAccount[0].opts.model, PROBE_MODEL);
  assert.deepEqual(seen.release.map((item) => item.tag), ['first', 'second']);
  assert.equal(pool.loadPool().accounts[ACCOUNT], undefined, '注入 acquire 不该写默认号池');
});

test('注入 acquire 没有 forAccount 时退化为默认租约，只记 debug 不抛错', async (t) => {
  const upstream = await startUpstream((index) => (index === 0 ? FIRST_ROUND_SSE : SECOND_ROUND_SSE));
  t.after(() => upstream.close());
  const ACCOUNT = 'probe-acquire-c';
  const released = [];
  // 老的自定义 acquire：纯函数、没有 forAccount（兼容面）
  const acquire = () => ({
    lease: {
      account: ACCOUNT,
      model: '',
      startedAt: Date.now(),
      released: false,
      release() {
        released.push(ACCOUNT);
        return true;
      },
    },
    strategy: 'balanced',
  });
  const runtime = buildRuntime(upstream.client, { acquire });

  // debug 走 stderr：临时接管写入，既拿到日志又不把测试输出弄脏
  const logs = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk, encoding, callback) => {
    logs.push(String(chunk));
    if (typeof encoding === 'function') encoding();
    else if (typeof callback === 'function') callback();
    return true;
  };
  let result;
  try {
    result = await runtime.probeTool(apiConfig);
  } finally {
    process.stderr.write = originalWrite;
  }

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.account, ACCOUNT);
  assert.deepEqual(released, [ACCOUNT]);
  assert.match(logs.join(''), /未提供 forAccount/, '必须用 debug 记一行说明退化');
  // 退化确实落到默认号池：现状被钉住，将来谁再改成不记账这里就会红
  const entry = pool.loadPool().accounts[ACCOUNT];
  assert.ok(entry, '退化时必须由默认号池占位（否则第二轮根本没占位）');
  assert.equal(entry.inflight, 0);
  assert.equal(entry.today.req, 1);
  const disk = diskPool();
  assert.equal(disk[ACCOUNT].today.req, 1);
  assert.equal(disk[ACCOUNT].inflight, 0);
});
