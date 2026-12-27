#!/usr/bin/env node
/**
 * P7 部署三组持久化延迟基准（纯测量，不改运行时）。
 *
 * 三组（同一台机器、同一目录、同一伪上游夹具）：
 *   A 关闭     body.store=false，不写影子、不写新台账（当前默认形态）。
 *   B 影子     body.store=true + store{shadow:true}：响应快照落盘 + 影子异步队列（S3a）。
 *   C 恢复形态 B 的形态上叠加 saveTurnCheckpoint → bindResponse → reserveTurnSlot
 *              三次同步落盘，且都在响应放行（res.end）之前等待完成。
 *
 * **C 是“恢复形态”，不是“权威恢复”**：ledger 仍由内存驱动，turn_checkpoint 没有
 * 真实调用点，C 只是把权威模式要求的三次同步写成本测出来，不代表权威恢复已开启。
 * 为隔离成本，C 的 checkpoint 使用每条响应一个合成 turnKey（p7-turn-<responseId>），
 * 没有复用运行时的内存回合状态——这正是“没有调用点”的直接后果。
 *
 * 用法：
 *   node scripts/bench/persistence-latency.mjs
 *   node scripts/bench/persistence-latency.mjs --group=A
 *   node scripts/bench/persistence-latency.mjs --group=B
 *   node scripts/bench/persistence-latency.mjs --group=C
 *   node scripts/bench/persistence-latency.mjs --group=A,B,C --dir=$HOME
 *   node scripts/bench/persistence-latency.mjs --dir=/mnt/data/bench --keep
 *   node scripts/bench/persistence-latency.mjs --group=C --connections=4 --requests=40
 *
 * 输出：每组一行分位数、一行影子队列、一行取消持久化、一行数据库增长；
 * 全组跑完再打印 B-A / C-A 的 p95 增量与一段 [summary-json]。
 *
 * --connections=N（N>1）时改跑**并发组**：N 个独立 store（各一个 Worker 连接）写同一个库，
 * 每个连接各跑 --requests 条 C 形态请求（所以总请求数 = N × requests）。这一路不跑取消
 * 持久化（那是单连接的指标），改为输出每连接 p95、SQLITE_BUSY 与 ETIMEDOUT 计数。
 * 默认 --connections=1，行为与 P7 完全一致。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { encodeSseEvent } from '../../src/sse.js';

const ALL_GROUPS = ['A', 'B', 'C'];
const DEFAULT_CONNECTIONS = 1;
const DEFAULT_REQUESTS = 60;
const DEFAULT_WARMUP = 5;
const CANCEL_REQUESTS = 10;
/**
 * P8 记录的并发基线（4 连接）。只是对照表，不是门禁：P8 那台机器是 /dev/nvme0n1p2
 * ext4（88% 占用），本轮如果跑在别的设备上，绝对值和增量都不能直接相减。
 * 键是 connections x requests_per_connection。
 */
const P8_BASELINE = {
  '4x40': { p95: [88.3, 70.9], p99: [] },
  '4x400': { p95: [153.3], p99: [538.5] },
};
const MODEL = 'deepseek-v4.1-flash';

function parseArgs(argv) {
  const options = {
    groups: [...ALL_GROUPS],
    dir: null,
    requests: DEFAULT_REQUESTS,
    warmup: DEFAULT_WARMUP,
    connections: DEFAULT_CONNECTIONS,
    keep: false,
  };
  for (const arg of argv) {
    if (arg === '--keep') {
      options.keep = true;
      continue;
    }
    const match = /^--(group|dir|requests|warmup|connections)=(.*)$/.exec(arg);
    if (!match) throw new Error(`unknown argument: ${arg}`);
    const [, key, value] = match;
    if (key === 'group') {
      const groups = value.split(',').map((item) => item.trim().toUpperCase()).filter(Boolean);
      for (const group of groups) {
        if (!ALL_GROUPS.includes(group)) throw new Error(`unknown group: ${group}`);
      }
      options.groups = [...new Set(groups)];
    } else if (key === 'dir') {
      options.dir = value;
    } else if (key === 'requests') {
      options.requests = Number(value);
      if (!Number.isInteger(options.requests) || options.requests < 1) {
        throw new Error('--requests must be a positive integer');
      }
    } else if (key === 'connections') {
      options.connections = Number(value);
      if (!Number.isInteger(options.connections) || options.connections < 1) {
        throw new Error('--connections must be a positive integer');
      }
    } else if (key === 'warmup') {
      options.warmup = Number(value);
      if (!Number.isInteger(options.warmup) || options.warmup < 0) {
        throw new Error('--warmup must be a non-negative integer');
      }
    }
  }
  return options;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  // 最近秩（nearest-rank）：p95 = 第 ceil(0.95*n) 个样本，结果可复算。
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))];
}

function summarize(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const total = values.reduce((sum, value) => sum + value, 0);
  return {
    n: values.length,
    p50: percentile(sorted, 50),
    p90: percentile(sorted, 90),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted.at(-1) ?? 0,
    mean: values.length ? total / values.length : 0,
  };
}

function ms(value) {
  return Number(value).toFixed(3);
}

function deviceLine(directory) {
  try {
    const lines = execFileSync('df', ['-T', directory], { encoding: 'utf8' })
      .trim().split('\n');
    return lines.at(-1);
  } catch {
    return 'df -T unavailable';
  }
}

function upstreamSend(res, content) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const part of Array.isArray(content) ? content : [content]) {
    res.write(encodeSseEvent('message', { choices: [{ delta: { content: part } }] }));
  }
  res.end(encodeSseEvent('message', {
    choices: [{ delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
  }) + 'data: [DONE]\n\n');
}

async function waitFor(check, timeoutMs = 5000, intervalMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
}

function readDbMetrics(directory) {
  const file = path.join(directory, 'responses.sqlite');
  const walFile = `${file}-wal`;
  const bytes = fs.existsSync(file) ? fs.statSync(file).size : 0;
  const walBytes = fs.existsSync(walFile) ? fs.statSync(walFile).size : 0;
  const database = new DatabaseSync(file);
  database.exec('PRAGMA busy_timeout = 2000');
  try {
    const count = (table) => Number(database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
    return {
      bytes,
      walBytes,
      totalBytes: bytes + walBytes,
      rows: {
        responses: count('responses'),
        turn_checkpoint: count('turn_checkpoint'),
        response_binding: count('response_binding'),
        turn_reservation: count('turn_reservation'),
        turn_shadow_snapshot: count('turn_shadow_snapshot'),
        turn_conversation: count('turn_conversation'),
      },
    };
  } finally {
    database.close();
  }
}

/**
 * 把 store 包一层：记录影子队列峰值、取消持久化结果；C 组在这里追加三次同步写。
 * 代理只影响本基准进程，不改 src 里的任何实现。
 */
function instrumentStore(base, { recovery }) {
  const metrics = {
    queuedPeak: 0,
    dropped: 0,
    saves: 0,
    saveFailures: 0,
    cancelSaves: 0,
    cancelFailures: 0,
    recoveryFailures: 0,
    // 合并提交成功次数：四张权威表各自应有的行数，用来判定「全成或全不成」。
    commits: 0,
    // 并发组要能分开回答「忙等」与「等超时」：前者是重试能吸收的争用，后者是
    // 主线程已经放弃等待、写没写进去无从得知（S3b 的 unknown 入口）。
    writeFailures: 0,
    busy: 0,
    timedOut: 0,
    otherFailures: 0,
  };
  const store = new Proxy(base, {
    get(target, property) {
      if (property === '__p7metrics') return metrics;
      if (property === 'save') {
        return async (entry, options = {}) => {
          metrics.saves += 1;
          let result;
          try {
            result = await target.save(entry, options);
          } catch (error) {
            metrics.saveFailures += 1;
            classifyWriteFailure(metrics, error);
            if (options.cancelInfo) {
              metrics.cancelSaves += 1;
              metrics.cancelFailures += 1;
            }
            throw error;
          }
          if (!result?.ok) {
            metrics.saveFailures += 1;
            classifyWriteFailure(metrics, result.error);
          }
          if (options.cancelInfo) {
            metrics.cancelSaves += 1;
            if (!result?.ok) metrics.cancelFailures += 1;
          }
          if (recovery && result?.ok) {
            // 权威恢复要求「写入新版本和绑定后再允许发布」：P9 起这一步改成**一次**
            // 合并提交（检查点 + 绑定 + 预留同一个事务、一次 Worker 往返）。
            // 分三次调用的写法会把「中途失败留下部分状态」当成 C 形态的既定行为，
            // 而它正是 P8 磁盘失败用例里 checkpoints=1 / bindings=0 的来源。
            const turnKey = `p7-turn-${entry.id}`;
            const conversationKey = `p7-conv-${entry.id}`;
            try {
              const committed = await target.commitTurnAuthorization({
                checkpoint: {
                  turnKey,
                  conversationKey,
                  sessionScope: 'p7-bench',
                  status: 'working',
                  version: 1,
                },
                binding: {
                  responseId: entry.id,
                  turnKey,
                  conversationKey,
                  scope: '',
                },
                reservation: {
                  turnKey,
                  expectedVersion: 1,
                  choiceId: 'p7-bench-choice',
                  slot: '0',
                  operationId: `p7-op-${entry.id}`,
                },
              });
              if (committed?.ok !== true) {
                metrics.recoveryFailures += 1;
                metrics.writeFailures += 1;
                metrics.otherFailures += 1;
                return {
                  ok: false,
                  error: Object.assign(
                    new Error(`recovery commit rejected: ${committed?.reason || 'unknown'}`),
                    { code: 'P7_RECOVERY_REJECTED' },
                  ),
                };
              }
              // 成功提交数就是「四张权威表各应该有多少行」的期望值：不一致即原子性破了。
              metrics.commits += 1;
            } catch (error) {
              metrics.recoveryFailures += 1;
              classifyWriteFailure(metrics, error);
              return { ok: false, error };
            }
          }
          return result;
        };
      }
      if (property === 'shadowTurnSnapshot') {
        return (snapshot) => {
          target.shadowTurnSnapshot?.(snapshot);
          const stats = target.shadowStats?.();
          if (stats) metrics.queuedPeak = Math.max(metrics.queuedPeak, Number(stats.queued) || 0);
        };
      }
      if (property === 'shadowStats') return () => target.shadowStats();
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { store, metrics };
}

/** 把一次写失败归到「忙等 / 超时 / 其它」三类；只记账，不改控制流。 */
function classifyWriteFailure(metrics, error) {
  const code = String(error?.code || '');
  const message = String(error?.message || '');
  metrics.writeFailures += 1;
  if (Number(error?.errcode) === 5 || /database is locked|database table is locked/i.test(message)) {
    metrics.busy += 1;
    return;
  }
  if (code === 'ETIMEDOUT') {
    metrics.timedOut += 1;
    return;
  }
  metrics.otherFailures += 1;
}

function sampleQueue(base, metrics) {
  const timer = setInterval(() => {
    try {
      const stats = base.shadowStats();
      metrics.queuedPeak = Math.max(metrics.queuedPeak, Number(stats.queued) || 0);
    } catch {
      // 采样失败不能影响请求；最终 dropped 从 shadowStats 读。
    }
  }, 1);
  timer.unref?.();
  return () => clearInterval(timer);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const startedAt = new Date();
  const stamp = `${startedAt.toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
  const root = options.dir
    ? path.join(path.resolve(options.dir), `wb-persistence-latency-${stamp}`)
    : fs.mkdtempSync(path.join(os.tmpdir(), 'wb-persistence-latency-'));
  fs.mkdirSync(root, { recursive: true });
  const bridgeHome = path.join(root, 'bridge');
  fs.mkdirSync(bridgeHome, { recursive: true });

  // 必须在导入 src 之前设置：paths.js 在模块加载时就读 BRIDGE_HOME。
  process.env.WB_BRIDGE_HOME = bridgeHome;
  process.env.WB_ALLOW_PRIVATE_UPSTREAM = '1';

  console.log(`[cmd] node scripts/bench/persistence-latency.mjs ${process.argv.slice(2).join(' ')}`.trim());
  console.log(`[env] node=${process.version} platform=${process.platform} arch=${process.arch} cpus=${os.cpus().length}`);
  console.log(`[env] root=${root} requests=${options.requests} connections=${options.connections} warmup=${options.warmup} groups=${options.groups.join(',')}`);
  console.log(`[device] ${deviceLine(root)}`);

  const accounts = await import('../../src/accounts.js');
  const pool = await import('../../src/pool.js');
  const settings = await import('../../src/api-settings.js');
  const { startHttpServer } = await import('../../src/http.js');
  const { createUpstreamClient } = await import('../../src/upstream-client.js');
  const { createResponsesStore } = await import('../../src/responses-store.js');
  const { createResponsesRuntime } = await import('../../src/api-responses.js');

  const accountName = 'p7-persistence-latency';
  accounts.ensureAccount(accountName);
  const authDir = accounts.accountAuthDir(accountName);
  fs.mkdirSync(authDir, { recursive: true });
  fs.writeFileSync(path.join(authDir, 'auth.info'), JSON.stringify({
    account: { uid: `uid-${accountName}` },
    auth: {
      accessToken: 'offline-access',
      expiresAt: Math.floor((Date.now() + 3600_000) / 1000),
    },
  }), { mode: 0o600 });
  pool.updateAccount(accountName, { enabled: true, maxConcurrency: CANCEL_REQUESTS + 2 });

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
  });

  let upstreamMode = 'fast';
  const upstreamServer = http.createServer((req, res) => {
    if (upstreamMode === 'hold') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(encodeSseEvent('message', {
        choices: [{ delta: { content: 'cancel-me' } }],
      }));
      return;
    }
    upstreamSend(res, 'P7 基准正文');
  });
  upstreamServer.listen(0, '127.0.0.1');
  await once(upstreamServer, 'listening');
  const upstreamClient = createUpstreamClient({
    baseUrl: `http://127.0.0.1:${upstreamServer.address().port}`,
  });

  async function startFixture(directory, group) {
    fs.rmSync(directory, { recursive: true, force: true });
    fs.mkdirSync(directory, { recursive: true });
    const base = createResponsesStore({ directory, shadow: group !== 'A' });
    await base.migrate();
    const { store, metrics } = instrumentStore(base, { recovery: group === 'C' });
    const responsesRuntime = createResponsesRuntime({ upstreamClient, store });
    const bridge = await startHttpServer({
      port: 0,
      host: '127.0.0.1',
      apiDeps: { upstreamClient, responsesRuntime },
    });
    return {
      baseUrl: `http://127.0.0.1:${bridge.port}`,
      base,
      metrics,
      async close() {
        await bridge.close({ graceMs: 1000 });
        await base.close();
      },
    };
  }

  async function postJson(baseUrl, body) {
    const started = process.hrtime.bigint();
    const response = await fetch(`${baseUrl}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, ...body }),
    });
    const raw = await response.text();
    const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
    if (response.status !== 200) {
      throw new Error(`POST /v1/responses -> ${response.status}: ${raw.slice(0, 300)}`);
    }
    return { ms: elapsed, body: JSON.parse(raw) };
  }

  async function runWarmup(group, count) {
    if (count <= 0) return;
    const directory = path.join(root, group, 'warmup');
    const fixture = await startFixture(directory, group);
    try {
      for (let index = 0; index < count; index += 1) {
        await postJson(fixture.baseUrl, {
          input: `warmup-${group}-${index}`,
          store: group !== 'A',
        });
      }
      await fixture.base.shadowFlush();
    } finally {
      await fixture.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }

  async function measureLatency(group) {
    const directory = path.join(root, group, 'measure');
    const fixture = await startFixture(directory, group);
    const stopSampler = sampleQueue(fixture.base, fixture.metrics);
    const latencies = [];
    try {
      // 只预热心跳/连接，不写库：保证 60 个被测请求就是库里的全部写入。
      for (let index = 0; index < 2; index += 1) {
        await postJson(fixture.baseUrl, { input: `ping-${group}-${index}`, store: false });
      }
      for (let index = 0; index < options.requests; index += 1) {
        const result = await postJson(fixture.baseUrl, {
          input: `bench-${group}-${index}`,
          store: group !== 'A',
        });
        latencies.push(result.ms);
      }
      await fixture.base.shadowFlush();
      const stats = fixture.base.shadowStats();
      fixture.metrics.queuedPeak = Math.max(
        fixture.metrics.queuedPeak,
        Number(stats.queued) || 0,
      );
      fixture.metrics.dropped = Number(stats.dropped) || 0;
    } finally {
      stopSampler();
      await fixture.close();
    }
    return {
      latency: summarize(latencies),
      queue: {
        queuedPeak: fixture.metrics.queuedPeak,
        dropped: fixture.metrics.dropped,
      },
      db: readDbMetrics(directory),
      recoveryFailures: fixture.metrics.recoveryFailures,
    };
  }

  function cancelOne(baseUrl, group, index) {
    // 用裸 http.request 而不是 fetch：fetch 的 abort 在部分内核上只是取消 body 读取，
    // 服务端不一定收到 FIN；这里在收到第一个增量后直接 destroy response/socket，
    // 才能稳定触发运行时的 network_disconnect 取消路径。
    const body = JSON.stringify({
      model: MODEL,
      input: `cancel-${group}-${index}`,
      stream: true,
      store: group !== 'A',
    });
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      timer = setTimeout(() => {
        request.destroy();
        finish(new Error('cancel request timed out before first delta'));
      }, 5000);
      const request = http.request(`${baseUrl}/v1/responses`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      }, (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          finish(new Error(`cancel request -> ${response.statusCode}`));
          return;
        }
        response.once('data', () => {
          response.destroy();
          request.destroy();
          finish();
        });
        response.on('error', () => {});
      });
      request.on('error', (error) => {
        if (error?.code === 'ECONNRESET' || error?.code === 'EPIPE') finish();
        else finish(error);
      });
      request.end(body);
    });
  }

  async function measureCancellation(group) {
    const directory = path.join(root, group, 'cancel');
    upstreamMode = 'hold';
    const fixture = await startFixture(directory, group);
    try {
      await Promise.all(
        Array.from({ length: CANCEL_REQUESTS }, (_value, index) => (
          cancelOne(fixture.baseUrl, group, index)
        )),
      );
      if (group !== 'A') {
        await waitFor(() => fixture.metrics.cancelSaves >= CANCEL_REQUESTS, 5000);
        // 让最后一条 save 的返回路径走完，再读计数。
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } finally {
      upstreamMode = 'fast';
      await fixture.close();
    }
    const attempted = CANCEL_REQUESTS;
    const failures = fixture.metrics.cancelFailures;
    return {
      attempted,
      persisted: group === 'A' ? 0 : fixture.metrics.cancelSaves - failures,
      persistAttempts: fixture.metrics.cancelSaves,
      failures,
      rate: failures / attempted,
    };
  }

  /**
   * 并发组的连接池：connections 个独立 store（各一个 Worker 连接）写同一个库。
   *
   * 为什么必须每个连接一个 store：store 内部把 Worker 请求串成一条队列，同一个 store
   * 上的并发只会排队，测出来的是排队延迟而不是争用。真并发只能是多连接。
   * 迁移串行做：并发首启本身是另一条已测项，不想让启动争用污染请求延迟。
   */
  async function startConnectionPool(directory, group, connections) {
    fs.rmSync(directory, { recursive: true, force: true });
    fs.mkdirSync(directory, { recursive: true });
    const nodes = [];
    try {
      for (let index = 0; index < connections; index += 1) {
        const base = createResponsesStore({ directory, shadow: group !== 'A' });
        await base.migrate();
        const { store, metrics } = instrumentStore(base, { recovery: group === 'C' });
        const responsesRuntime = createResponsesRuntime({ upstreamClient, store });
        const bridge = await startHttpServer({
          port: 0,
          host: '127.0.0.1',
          apiDeps: { upstreamClient, responsesRuntime },
        });
        nodes.push({
          index,
          base,
          metrics,
          baseUrl: `http://127.0.0.1:${bridge.port}`,
          bridge,
        });
      }
    } catch (error) {
      for (const node of nodes) await node.base.close().catch(() => {});
      throw error;
    }
    return {
      nodes,
      async close() {
        for (const node of nodes) {
          await node.bridge.close({ graceMs: 1000 });
          await node.base.close();
        }
      },
    };
  }

  /** 不抛的 POST：并发组里一次失败不能让整轮测量丢掉其余样本。 */
  async function postJsonSafe(baseUrl, body) {
    const started = process.hrtime.bigint();
    try {
      const response = await fetch(`${baseUrl}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: MODEL, ...body }),
      });
      const raw = await response.text();
      const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
      if (response.status !== 200) {
        let code = '';
        try {
          code = JSON.parse(raw)?.error?.code || '';
        } catch {
          code = raw.slice(0, 80);
        }
        return { ok: false, status: response.status, ms: elapsed, code };
      }
      return { ok: true, status: 200, ms: elapsed };
    } catch (error) {
      return {
        ok: false,
        status: 0,
        ms: Number(process.hrtime.bigint() - started) / 1e6,
        code: error?.code || error?.message || 'fetch failed',
      };
    }
  }

  /**
   * 并发组测量：每连接一条请求循环，Promise.all 同时起跑（真并发，不是排队）。
   * 失败与慢请求分开记账：一次 SQLITE_BUSY 让请求变成 502 时，样本不能消失，
   * 否则分位数只会越跑越好看。
   */
  async function measureConcurrent(group) {
    const connections = options.connections;
    const directory = path.join(root, group, `concurrent-${connections}`);
    const pool = await startConnectionPool(directory, group, connections);
    const stopSamplers = pool.nodes.map((node) => sampleQueue(node.base, node.metrics));
    const samples = [];
    const failures = [];
    try {
      // 预热心跳：store:false 不写库，保证被测请求就是库里的全部写入。
      await Promise.all(pool.nodes.map(async (node) => {
        for (let index = 0; index < 2; index += 1) {
          await postJsonSafe(node.baseUrl, {
            input: `ping-${group}-${node.index}-${index}`,
            store: false,
          });
        }
      }));
      await Promise.all(pool.nodes.map(async (node) => {
        for (let index = 0; index < options.requests; index += 1) {
          const result = await postJsonSafe(node.baseUrl, {
            input: `bench-${group}-${node.index}-${index}`,
            store: group !== 'A',
          });
          if (result.ok) samples.push({ ms: result.ms, connection: node.index });
          else failures.push({ connection: node.index, status: result.status, code: result.code });
        }
      }));
      await Promise.all(pool.nodes.map((node) => node.base.shadowFlush()));
    } finally {
      for (const stop of stopSamplers) stop();
      await pool.close();
    }
    const totals = pool.nodes.reduce((acc, node) => ({
      busy: acc.busy + node.metrics.busy,
      timedOut: acc.timedOut + node.metrics.timedOut,
      otherFailures: acc.otherFailures + node.metrics.otherFailures,
      writeFailures: acc.writeFailures + node.metrics.writeFailures,
      recoveryFailures: acc.recoveryFailures + node.metrics.recoveryFailures,
      commits: acc.commits + node.metrics.commits,
      dropped: acc.dropped + node.metrics.dropped,
    }), {
      busy: 0,
      timedOut: 0,
      otherFailures: 0,
      writeFailures: 0,
      recoveryFailures: 0,
      commits: 0,
      dropped: 0,
    });
    const perConnection = pool.nodes.map((node) => ({
      connection: node.index,
      latency: summarize(
        samples.filter((sample) => sample.connection === node.index).map((sample) => sample.ms),
      ),
      busy: node.metrics.busy,
      timedOut: node.metrics.timedOut,
      writeFailures: node.metrics.writeFailures,
    }));
    const byCode = {};
    for (const failure of failures) {
      const key = `${failure.status}:${failure.code || 'unknown'}`;
      byCode[key] = (byCode[key] || 0) + 1;
    }
    return {
      connections,
      requestsPerConnection: options.requests,
      latency: summarize(samples.map((sample) => sample.ms)),
      perConnection,
      totals,
      failures: { count: failures.length, byCode, sample: failures.slice(0, 5) },
      db: readDbMetrics(directory),
    };
  }

  const results = new Map();
  for (const group of options.groups) {
    console.log(`\n[group ${group}] start ${new Date().toISOString()}`);
    await runWarmup(group, options.warmup);
    if (options.connections > 1) {
      const concurrent = await measureConcurrent(group);
      results.set(group, { concurrent });
      const { latency, perConnection, totals, failures, db } = concurrent;
      console.log(`[group ${group}] concurrent connections=${concurrent.connections} requests_per_connection=${concurrent.requestsPerConnection} ok=${latency.n} failed=${failures.count}`);
      console.log(`[group ${group}] concurrent latency_ms n=${latency.n} p50=${ms(latency.p50)} p90=${ms(latency.p90)} p95=${ms(latency.p95)} p99=${ms(latency.p99)} max=${ms(latency.max)} mean=${ms(latency.mean)}`);
      console.log(`[group ${group}] concurrent per_connection_p95 ${perConnection.map((item) => `#${item.connection}=${ms(item.latency.p95)}ms(n=${item.latency.n},busy=${item.busy},timeout=${item.timedOut})`).join(' ')}`);
      console.log(`[group ${group}] concurrent sqlite_busy=${totals.busy} etimedout=${totals.timedOut} write_failures=${totals.writeFailures} other_write_failures=${totals.otherFailures} recovery_write_failures=${totals.recoveryFailures} shadow_dropped=${totals.dropped} request_failures=${failures.count} by_code=${JSON.stringify(failures.byCode)}`);
      console.log(`[group ${group}] concurrent db responses.sqlite=${db.bytes}B wal=${db.walBytes}B total=${db.totalBytes}B rows=${JSON.stringify(db.rows)}`);
      // 原子性判定：合并提交要么三步全成、要么全不成，所以四张权威表的行数必须都等于
      // 成功提交数。responses 表受 MAX_RECORDS=256 淘汰，不参与判定——它证明不了原子性。
      const tables = {
        turn_checkpoint: db.rows.turn_checkpoint,
        response_binding: db.rows.response_binding,
        turn_reservation: db.rows.turn_reservation,
        turn_conversation: db.rows.turn_conversation,
      };
      const consistent = Object.values(tables).every((value) => value === totals.commits);
      console.log(`[group ${group}] concurrent atomic commits=${totals.commits} tables=${JSON.stringify(tables)} consistent=${consistent}`);
      const baselineKey = `${concurrent.connections}x${concurrent.requestsPerConnection}`;
      const baseline = P8_BASELINE[baselineKey];
      if (baseline) {
        const range = (values) => (values.length ? values.map((value) => value.toFixed(1)).join(' / ') : 'n/a');
        console.log(`[baseline p8] ${baselineKey} p95=${range(baseline.p95)}ms p99=${range(baseline.p99)}ms | this_run p95=${ms(latency.p95)}ms p99=${ms(latency.p99)}ms | p95_delta=${(latency.p95 - baseline.p95[0]).toFixed(1)}ms (P8 设备是 nvme ext4；设备不同则不可相减)`);
      }
      continue;
    }
    const measured = await measureLatency(group);
    const cancellation = await measureCancellation(group);
    results.set(group, { ...measured, cancellation });
    const { latency, queue, db, recoveryFailures } = measured;
    console.log(`[group ${group}] latency_ms n=${latency.n} p50=${ms(latency.p50)} p90=${ms(latency.p90)} p95=${ms(latency.p95)} p99=${ms(latency.p99)} max=${ms(latency.max)} mean=${ms(latency.mean)}`);
    console.log(`[group ${group}] shadow queued_peak=${queue.queuedPeak} dropped=${queue.dropped}`);
    console.log(`[group ${group}] cancel attempted=${cancellation.attempted} persist_attempts=${cancellation.persistAttempts} persisted=${cancellation.persisted} cancellation_persistence_failed=${cancellation.failures} rate=${(cancellation.rate * 100).toFixed(2)}%`);
    console.log(`[group ${group}] db responses.sqlite=${db.bytes}B wal=${db.walBytes}B total=${db.totalBytes}B rows=${JSON.stringify(db.rows)} recovery_write_failures=${recoveryFailures}`);
  }

  // 并发组的延迟挂在 concurrent 上：两种口径都要能进 diff，否则 --connections>1 时
  // 这里读到 undefined（P8 实测踩到）。
  const latencyOf = (entry) => entry?.latency ?? entry?.concurrent?.latency ?? null;
  if (latencyOf(results.get('A'))) {
    const baseline = latencyOf(results.get('A'));
    for (const group of ['B', 'C']) {
      if (!latencyOf(results.get(group))) continue;
      const value = latencyOf(results.get(group));
      console.log(`[diff] p95 ${group}-A = ${(value.p95 - baseline.p95 >= 0 ? '+' : '')}${ms(value.p95 - baseline.p95)}ms (A=${ms(baseline.p95)} ${group}=${ms(value.p95)}); mean ${group}-A = ${(value.mean - baseline.mean >= 0 ? '+' : '')}${ms(value.mean - baseline.mean)}ms`);
    }
    if (latencyOf(results.get('B')) && latencyOf(results.get('C'))) {
      const b = latencyOf(results.get('B'));
      const c = latencyOf(results.get('C'));
      console.log(`[diff] p95 C-B = ${(c.p95 - b.p95 >= 0 ? '+' : '')}${ms(c.p95 - b.p95)}ms`);
    }
  }

  const summary = {
    generatedAt: new Date().toISOString(),
    root,
    device: deviceLine(root),
    requests: options.requests,
    warmup: options.warmup,
    connections: options.connections,
    groups: [...results.entries()].map(([group, value]) => ({ group, ...value })),
  };
  console.log(`\n[summary-json] ${JSON.stringify(summary)}`);

  upstreamServer.closeAllConnections?.();
  await new Promise((resolve) => upstreamServer.close(resolve));
  if (options.keep) {
    console.log(`[cleanup] kept: ${root}`);
  } else {
    // 号池统计有 500ms~2s 的合并落盘窗口；不先 flush 就删目录，定时器会在删除后
    // 用 ensureBridgeDirs() 把 bridge/ 重新建出来（临时目录“删不干净”的根因）。
    pool.flushPool?.();
    await new Promise((resolve) => setTimeout(resolve, 50));
    fs.rmSync(root, { recursive: true, force: true });
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
    console.log(`[cleanup] removed: ${root} exists=${fs.existsSync(root)}`);
  }
}

try {
  await main();
} catch (error) {
  console.error(`[fatal] ${error?.stack || error?.message || error}`);
  process.exitCode = 1;
}
