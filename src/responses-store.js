import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { BRIDGE_HOME, ensureDir } from './paths.js';
import { warn } from './log.js';
import { utf8Prefix } from './stream-control.js';

const MAX_RECORDS = 256;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_MEMORY = 64;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_PARTIAL_BYTES = 8 * 1024 * 1024;
const WRITE_TIMEOUT_MS = 2000;
const MAX_PERSISTED_TEXT_BYTES = 256 * 1024;

/**
 * 启动预热的锁争用预算下限（毫秒），与 Worker 内同名常量必须一致。
 *
 * 启动时没有主线程请求在等，多等几百毫秒远好过整个进程起不来；请求路径仍由
 * writeTimeoutMs 卡住。主线程等待 Worker 就绪的时间必须覆盖它，否则预算还没花完，
 * 父进程就先判了 ETIMEDOUT。
 */
const STARTUP_BUSY_RETRY_MS = 5000;
const STARTUP_TIMEOUT_MARGIN_MS = 1000;

/**
 * 回合台账的迁移目标版本（与 Worker 内部的同名常量必须一致）。
 * Worker 是脚本而不是模块：它一被 import 就会执行 parentPort 逻辑，所以主进程读不到
 * 那个常量，只能各存一份。migrate() 会把两边对一遍，对不上就报 SQLITE_SCHEMA_MISMATCH，
 * 避免「只改了一边」变成静默的版本漂移。
 */
export const TURN_SCHEMA_VERSION = 5;

/**
 * 预留记录的交付状态（与 Worker 内的 RESERVATION_STATES 必须一致，理由同上）。
 *
 * 三态：已预留未交付 / 已交付 / 结果未知。单列状态机上只有「一个当前结论」，
 * 不存在两个布尔组合出「既交付又未知」这种没有语义、却会被读成「大概交付了」的格子。
 */
export const RESERVATION_DELIVERY_STATES = ['reserved', 'delivered', 'unknown'];

/**
 * 消费标记保留期（毫秒）。
 *
 * 与内存台账 createTurnLedger 的 ttlMs 默认 30 分钟同量级：它覆盖的是「可重放窗口」，
 * 不是响应快照的 24h 保留。清理只动终态（delivered/unknown）——reserved 永远不删，
 * 删掉一条未交付的预留等于重新打开确认槽，同一次授权就能被执行第二次。
 */
export const RESERVATION_RETENTION_MS = 30 * 60 * 1000;

/**
 * TurnState.status → turn_checkpoint.state 的显式映射（P5）。
 *
 * 为什么必须是具名函数而不是散落在调用点里的三元表达式：两张表原来各写各的词表，
 * waiting 与 wait 看着像同义词，blocked 在旧 CHECK 里却无家可归——没有唯一映射，
 * 第三个调用点迟早写出第三种拼法。state 保留旧词表只为兼容旧读方；
 * turn_status 才是 TurnState.status 的精确投影，新代码只读后者。
 */
export function legacyStateForTurnStatus(status) {
  switch (String(status)) {
    case 'working':
      return 'working';
    case 'waiting':
      return 'wait';
    case 'done':
      return 'final';
    case 'blocked':
      // blocked 是终态的一种：旧词表没有单独的值，用 final 承接，精确值仍写 turn_status。
      return 'final';
    default:
      throw Object.assign(new Error('unknown turn status: ' + String(status)), {
        code: 'TURN_STATUS_INVALID',
      });
  }
}

/**
 * 影子快照队列上限。
 *
 * 为什么必须是个常量上限：队列是「低优先级旁路」，一旦允许无限增长，一次慢盘
 * （§8.5 实测尾延迟能到 430ms）就能让它变成内存泄漏并把进程拖到 OOM。饱和时
 * 丢影子并计数，比拖垮请求路径便宜得多。导出与可注入是为了让用例能稳定压到饱和路径。
 */
export const SHADOW_QUEUE_LIMIT = 64;

/**
 * 稳定序列化：对象键排序后再拼。
 *
 * 摘要只有在「同一份状态恒定得到同一串字节」时才有比对意义。直接 JSON.stringify
 * 会随对象键的插入顺序漂移，同一个回合两次投影就是两个摘要，影子比对永远对不上。
 */
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const parts = [];
  for (const key of Object.keys(value).sort()) {
    if (value[key] === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(value[key])}`);
  }
  return `{${parts.join(',')}}`;
}

/** FNV-1a 32 位：够快、无依赖，够用来做影子比对。 */
function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * 投影摘要（8 位十六进制）。
 *
 * **它不可逆，不能用来还原参数或正文。** 32 位空间还存在碰撞，所以它只能回答
 * 「大概率相同」，不能当作内容相等、完整性或身份的唯一证明，更不能据此重放动作
 * （动作身份仍归 `canonical` / `callSignature`，见 AGENTS.md 第 4 节第 11 条）。
 */
export function digestForShadow(value) {
  return fnv1a(canonicalJson(value)).toString(16).padStart(8, '0');
}

/**
 * 显式字段投影（§6 S3a：不保存正文、步骤原文、原始 callSignature 或完整参数）。
 *
 * 只取这九个字段，步骤 / 选择点 / 已分派签名一律只留摘要。理由有两层：
 * 用户内容不该为「影子观测」再落一份盘；而原始 callSignature 是动作身份，
 * 把它写进影子表等于让影子具备重放能力，直接违背「影子不得升级为权威记录」。
 *
 * 投影在调用方这一拍就算完（见 shadowTurnSnapshot），所以这里必须是纯函数。
 */
export function projectTurnSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') {
    throw Object.assign(new Error('shadow snapshot must be an object'), {
      code: 'SHADOW_SNAPSHOT_INVALID',
    });
  }
  const turnKey = String(snapshot.turnKey ?? '');
  if (!turnKey) {
    throw Object.assign(new Error('shadow snapshot requires turnKey'), {
      code: 'SHADOW_SNAPSHOT_INVALID',
    });
  }
  const version = Number(snapshot.version);
  if (!Number.isFinite(version)) {
    throw Object.assign(new Error('shadow snapshot version must be a number'), {
      code: 'SHADOW_SNAPSHOT_INVALID',
    });
  }
  const budget = Number(snapshot.noProgressBudgetUsed);
  const updatedAt = Number(snapshot.updatedAt);
  return {
    turnKey,
    conversationKey: String(snapshot.conversationKey ?? ''),
    version,
    state: String(snapshot.state ?? ''),
    stepsDigest: digestForShadow(snapshot.steps ?? []),
    pendingChoiceDigest: digestForShadow(snapshot.pendingChoice ?? null),
    noProgressBudgetUsed: Number.isFinite(budget) ? Math.max(0, Math.trunc(budget)) : 0,
    dispatchedSigsDigest: digestForShadow(snapshot.dispatchedSigs ?? []),
    // 没给时间就记当场时间：投影必须可比较，而「缺失的时间」在比对里是最坏的一种值。
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : Date.now(),
  };
}

/**
 * Worker 的 execArgv 白名单。
 *
 * 原实现只滤掉 `--eval` 家族，其余照搬 `process.execArgv`。问题是 `node --test`
 * 会把整族 test-runner 参数塞进 execArgv（`--test-isolation=process`、
 * `--test-coverage-*`、`--node-snapshot`、`--tls-cipher-list=…` 等），其中好几个
 * 对普通 worker 是非法参数，worker 起不来，每条持久化写入都报
 * `ERR_WORKER_INVALID_EXEC_ARGV`——表现出来就像持久化功能坏了。
 *
 * 这些参数只配置运行器本身，对 worker 没有任何意义；而 worker 只跑 SQLite 写入，
 * 真正需要继承的是「加载器行为」这一类。所以改成白名单：只转发明确安全的项。
 */
const WORKER_EXEC_ARGV_ALLOW = [
  '--experimental-addon-modules',
  '--max-http-header-size',
  '--max-old-space-size',
  '--enable-source-maps',
  '--no-warnings',
  '--import',
  '--loader',
  '--experimental-loader',
  '--conditions',
  '--experimental-vm-modules',
  '--preserve-symlinks',
];

function workerExecArgv(args = process.execArgv) {
  const filtered = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const name = arg.split('=')[0];
    if (!WORKER_EXEC_ARGV_ALLOW.includes(name)) continue;
    filtered.push(arg);
  }
  return filtered;
}

/** 每个文本槽的保底配额。保证大补丁不会把后面的 assistant 消息清成空串。 */
const PER_ITEM_FLOOR_BYTES = 4 * 1024;

/** 截断标记写入条数上限，避免标记本身吃掉预算。 */
const TRUNCATION_MARK_CAP = 64;

function truncationMark(droppedBytes) {
  return `…[bridge-truncated: ${droppedBytes} bytes]`;
}

/**
 * 持久化前的文本裁剪。
 *
 * 旧实现是**单一顺序预算**：从头到尾消耗 256KB，谁排在后面谁被清空。实测一段
 * 300KB 的 `apply_patch` 之后，`function_call.arguments` 与随后的 assistant 消息
 * 双双变成空串 —— 回放时模型看到的是残缺对话，`arguments: ""` 还是非法 JSON。
 *
 * 现在改成两步：
 *   1. **保底**：每个文本槽先拿走 min(自身字节, PER_ITEM_FLOOR_BYTES)，
 *      保证每条消息 / 每个工具参数都至少留下开头一段。
 *   2. **余额**：剩余预算再按原顺序分配给超出保底的部分。
 * 截断处写标记，让回放时能看出「这里缺内容」，而不是看到空串。
 */
export function compactResponseForStore(response) {
  // 先克隆再写。入参是最终响应体，调用方可能还在读它（发送、重试、resumedPrior），
  // 原地改写会污染外部状态；旧实现用 spread 生成新对象，这里保持同样的不可变语义。
  const output = (response?.output || []).map((item) => {
    if (item?.type === 'message') {
      return { ...item, content: (item.content || []).map((part) => ({ ...part })) };
    }
    if (item?.type === 'reasoning') {
      return { ...item, summary: (item.summary || []).map((part) => ({ ...part })) };
    }
    if (item?.type === 'custom_tool_call' || item?.type === 'function_call') {
      return { ...item };
    }
    return item;
  });

  // 把所有文本槽按出现顺序收集成扁平列表，才能做「先保底、后余额」的两轮分配。
  const slots = [];
  for (const item of output) {
    if (item?.type === 'message') {
      for (const part of item.content) {
        if (part?.type === 'output_text') slots.push({ owner: part, key: 'text', kind: 'text' });
      }
    } else if (item?.type === 'reasoning') {
      for (const part of item.summary) {
        if (part?.type === 'summary_text') slots.push({ owner: part, key: 'text', kind: 'text' });
      }
    } else if (item?.type === 'custom_tool_call') {
      slots.push({ owner: item, key: 'input', kind: 'text' });
    } else if (item?.type === 'function_call') {
      slots.push({ owner: item, key: 'arguments', kind: 'json' });
    }
  }
  if (!slots.length) return { ...response, output };

  for (const slot of slots) {
    slot.text = String(slot.owner[slot.key] ?? '');
    slot.bytes = Buffer.byteLength(slot.text, 'utf8');
  }
  const floors = slots.map((slot) => Math.min(slot.bytes, PER_ITEM_FLOOR_BYTES));
  const floorTotal = floors.reduce((sum, value) => sum + value, 0);

  // 余额不足以覆盖全部超额时，按顺序（从旧到新）分配，与旧行为的方向一致，
  // 区别只在于每条都已经拿到保底。
  let remaining = Math.max(0, MAX_PERSISTED_TEXT_BYTES - floorTotal);
  const allowances = slots.map((slot, index) => {
    const extra = slot.bytes - floors[index];
    const granted = Math.min(extra, remaining);
    remaining -= granted;
    return floors[index] + granted;
  });

  let marked = 0;
  for (const [index, slot] of slots.entries()) {
    const allowance = allowances[index];
    if (allowance >= slot.bytes) continue;
    const dropped = slot.bytes - allowance;
    const mark = marked < TRUNCATION_MARK_CAP ? truncationMark(dropped) : '';
    if (mark) marked += 1;
    const markBytes = Buffer.byteLength(mark, 'utf8');
    const room = Math.max(0, allowance - markBytes);
    const kept = room > 0 ? utf8Prefix(slot.text, room) : '';
    if (slot.kind === 'json') {
      // 截断的 arguments 必须是合法 JSON，否则回放会拿到坏参数。
      // preview 也要收进配额，别让占位符本身把预算顶穿。
      const previewRoom = Math.max(0, allowance - 96);
      slot.owner[slot.key] = JSON.stringify({
        _bridge_truncated: true,
        bytes: slot.bytes,
        preview: kept.slice(0, Math.min(512, previewRoom)),
      });
    } else {
      slot.owner[slot.key] = `${kept}${mark}`;
    }
  }

  return { ...response, output };
}

function recordSize(record) {
  try {
    return Buffer.byteLength(JSON.stringify(record), 'utf8');
  } catch {
    return MAX_BYTES;
  }
}

function atomicWrite(file, raw, mode) {
  ensureDir(path.dirname(file));
  const temporary = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(temporary, raw, { mode });
  fs.chmodSync(temporary, mode);
  fs.renameSync(temporary, file);
}

export function partialBodyFromOutput(output) {
  const text = [];
  const calls = [];
  for (const item of Array.isArray(output) ? output : []) {
    if (item?.type === 'message') {
      for (const part of item.content || []) {
        if (part?.type === 'output_text' && typeof part.text === 'string') text.push(part.text);
      }
    }
    if (item?.type === 'function_call' && typeof item.name === 'string') {
      let input = item.arguments;
      try {
        input = JSON.parse(item.arguments || '{}');
      } catch {
        continue;
      }
      calls.push({ id: item.call_id, name: item.name, input });
    }
  }
  const body = {};
  if (text.length) body.content = text.join('');
  if (calls.length) body.toolCalls = calls;
  return body;
}

export function outputFromPartial(partial) {
  const output = [];
  const text = typeof partial?.content === 'string' ? partial.content : '';
  if (text) output.push({
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text, annotations: [] }],
  });
  for (const call of Array.isArray(partial?.toolCalls) ? partial.toolCalls : []) {
    output.push({
      type: 'function_call',
      call_id: call.id || call.call_id,
      name: call.name,
      arguments: JSON.stringify(call.input ?? call.arguments ?? {}),
    });
  }
  return output;
}

export function mergePartialOutput(base, partial) {
  const text = typeof partial?.content === 'string' ? partial.content : '';
  const calls = Array.isArray(partial?.toolCalls) ? partial.toolCalls : [];
  const output = [];
  let matchedMessage = false;
  for (const item of Array.isArray(base) ? base : []) {
    if (item?.type === 'message') {
      const original = item.content?.map((part) => part.text || '').join('') || '';
      const mergedText = !matchedMessage && text && !original.includes(text)
        ? `${original}${text}`
        : original;
      matchedMessage = true;
      output.push({
        ...item,
        content: [{
          type: 'output_text',
          text: mergedText,
          annotations: [],
        }],
      });
      continue;
    }
    output.push(item);
  }
  if (!output.some((item) => item.type === 'message')) {
    output.push(...outputFromPartial({ content: text }).filter((item) => item.type === 'message'));
  }
  output.push(...outputFromPartial({ toolCalls: calls }).filter((item) => (
    !output.some((existing) => existing.call_id === item.call_id)
  )));
  return output;
}

export function createDeadLetter({
  file = path.join(BRIDGE_HOME, 'responses-dead-letter.jsonl'),
  now = Date.now,
} = {}) {
  let startupComplete = false;

  function entries() {
    try {
      return fs.readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  function rewrite(rows) {
    if (!rows.length) {
      try {
        fs.unlinkSync(file);
      } catch (error) {
        if (error.code !== 'ENOENT') warn(`dead-letter cleanup failed: ${error.code}`);
      }
      return;
    }
    atomicWrite(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 0o600);
  }

  function exists(responseId) {
    return entries().some((row) => row.response_id === responseId);
  }

  return {
    file,
    entries,
    exists,
    append(entry) {
      if (exists(entry.response_id)) return false;
      ensureDir(path.dirname(file));
      const row = {
        response_id: entry.response_id,
        partial: entry.partial || {},
        cancel_reason: entry.cancelReason || 'canceled',
        phase: entry.phase || 'generation',
        usage: entry.usage || {},
        input: Array.isArray(entry.input) ? entry.input : [],
        previous_response_id: entry.previousResponseId || entry.previous_response_id || null,
        save_status: 'failed',
        db_error: String(entry.error?.code || entry.error?.message || 'database write failed').slice(0, 300),
        created_at: new Date(now()).toISOString(),
      };
      if (recordSize(row) > MAX_PARTIAL_BYTES) return false;
      atomicWrite(file, `${[...entries(), row].map((item) => JSON.stringify(item)).join('\n')}\n`, 0o600);
      return true;
    },
    remove(responseId) {
      const rows = entries();
      const kept = rows.filter((row) => row.response_id !== responseId);
      if (kept.length !== rows.length) rewrite(kept);
    },
    async retryOnce(insert) {
      if (startupComplete) return { attempted: 0, recovered: 0 };
      startupComplete = true;
      const rows = entries();
      let recovered = 0;
      let attempted = 0;
      for (const row of rows) {
        attempted += 1;
        try {
          const saved = await insert(row);
          if (saved) {
            this.remove(row.response_id);
            recovered += 1;
          }
        } catch (error) {
          warn(`dead-letter retry remains undelivered: ${error.code || error.message}`);
        }
      }
      return { attempted, recovered };
    },
  };
}

/**
 * 把 Worker 回报的错误字段搬回主线程。
 *
 * code 保持既有口径（ERR_SQLITE_ERROR / 自定义 SQLITE_* 原样透传），额外的
 * errcode / errstr / attempts 才是「这次失败到底能不能安全重试」的依据：
 * node:sqlite 把 SQLITE_BUSY(5) 与磁盘、结构错误一起压进 ERR_SQLITE_ERROR，
 * 少了这几位，S3b 分不清「确定没写进去」和「可能已写进去，必须按操作 ID 查证」。
 * 字段缺省时不补假值——errcode: 0 会被读成 SQLITE_OK。
 */
function workerError(payload, { message, code }) {
  const error = Object.assign(new Error(payload?.message || message), {
    code: payload?.code || code,
  });
  if (Number.isFinite(payload?.errcode)) error.errcode = Number(payload.errcode);
  if (typeof payload?.errstr === 'string' && payload.errstr) error.errstr = payload.errstr;
  if (Number.isFinite(payload?.attempts)) error.attempts = Number(payload.attempts);
  return error;
}

export function createResponsesStore({
  directory = path.join(BRIDGE_HOME, 'responses'),
  now = Date.now,
  sqliteModule = null,
  writeTimeoutMs = WRITE_TIMEOUT_MS,
  busyTimeoutMs = WRITE_TIMEOUT_MS,
  // 消费标记保留期：默认与内存台账 ttl 同量级，可由部署/测试注入。
  reservationRetentionMs = RESERVATION_RETENTION_MS,
  slowForTestMs: defaultSlowForTestMs = 0,
  deadLetter = createDeadLetter({ now }),
  failPersist = null,
  // 影子写入默认关闭：只有显式打开才会排队、落盘（§6 S3a「默认关闭，显式试点」）。
  // 表不在这里建——它属于迁移（版本 3），库结构不能取决于运行时有没有开过影子。
  shadow = false,
  shadowQueueLimit = SHADOW_QUEUE_LIMIT,
  // 测试注入点：替换真正的落盘函数，用来验证「写入失败只告警」这条路径。
  shadowWrite = null,
  /**
   * 测试注入点：影子泵的中断相位（§3.3 的三处中断）。
   *
   * 相位顺序就是影子写入的真实顺序：before-write（提交前）/ after-write（提交后、发布前）/
   * after-publish（发布后、回执前）。钩子返回 true 表示「进程就在这一点死掉」。
   * write-failed 是观测相位，只为了让用例读到真实的 error.code（stats 里只有计数，
   * 加字段会改掉既有用例的 deepEqual 断言）；返回 true 的语义与其它相位一致。
   * 默认 null：生产路径只多一次真值判断，不改变任何写入语义。
   */
  shadowInterruptForTest = null,
  /**
   * 测试注入点：让某一次 Worker 操作像「真的落盘失败」一样被拒（默认 null）。
   *
   * 为什么需要它：真实盘上做不出「三次写里的第二次失败」——WAL 已经把库文件与
   * -wal 的 fd 打开了，把目录 chmod 成 0o500 之后**已打开的连接照样能写**
   * （P8 实测：老连接、新连接都成功，见任务报告），所以 chmod 注入的是零次失败。
   * 钩子只在这一个入口生效（requestWorkerNow 是全部 Worker 操作的唯一漏斗），
   * 返回 Error 表示「这一次没写进去」，模拟的是单次写失败（SQLITE_IOERR / Worker
   * 不可用），**不是**整盘只读。
   */
  writeFailForTest = null,
  /**
   * 测试注入点：事务边界中断（§3.3 的「提交前 / 提交后」）。
   * 取值 null / 'before-commit' / 'after-commit'，由 Worker 在权威预留事务的
   * COMMIT 前后直接退出线程——进程死在那里，父进程只能看到 Worker 退出。
   */
  commitInterruptForTest = null,
  workerScript = new URL('./responses-store-worker.js', import.meta.url),
} = {}) {
  ensureDir(directory);
  const memory = new Map();
  const deadLetters = deadLetter;
  let dbPath = path.join(directory, 'responses.sqlite');
  let worker = null;
  let workerReady = null;
  let requestId = 0;
  let queue = Promise.resolve();

  const shadowEnabled = shadow === true;
  const shadowLimit = Math.max(1, Math.trunc(Number(shadowQueueLimit) || SHADOW_QUEUE_LIMIT));
  // 负值/非数字没有语境，退回默认；0 是合法值（测试里用来清空所有终态）。
  const reservationRetention = Number.isFinite(Number(reservationRetentionMs))
    && Number(reservationRetentionMs) >= 0
    ? Math.trunc(Number(reservationRetentionMs))
    : RESERVATION_RETENTION_MS;
  // 启动预算的单一来源：WorkerData 与父进程等待时间用同一个数字，避免一边 5s 一边 2s。
  const startupBusyRetryMs = Math.max(
    Math.max(1, Number(busyTimeoutMs) || WRITE_TIMEOUT_MS),
    STARTUP_BUSY_RETRY_MS,
  );
  // Worker 的单次尝试最长会耗掉一个 busy_timeout，父进程要等「预算 + 一次等待」；
  // 只按预算设父进程超时，最后那次 busy_timeout 就会变成 ETIMEDOUT，errcode 又丢了。
  const startupTimeoutMs = Math.max(
    Math.max(1, Number(writeTimeoutMs) || WRITE_TIMEOUT_MS),
    startupBusyRetryMs
      + Math.max(1, Number(busyTimeoutMs) || WRITE_TIMEOUT_MS)
      + STARTUP_TIMEOUT_MARGIN_MS,
  );
  const shadowPersist = typeof shadowWrite === 'function' ? shadowWrite : null;
  // 关闭时不分配队列：默认路径连一个数组都不建。
  let shadowQueue = null;
  let shadowPumpScheduled = false;
  let shadowPumpRunning = false;
  const shadowIdle = [];
  const shadowCounters = { written: 0, dropped: 0, failed: 0, stale: 0 };

  /**
   * 影子统计只读快照。
   * stale 单独计数：低版本写入被拒不是失败（它证明版本闸门有效），两者混在一起
   * 会让「写入坏了」和「有人在写旧版本」看起来一模一样。
   */
  function shadowStatsNow() {
    return {
      queued: shadowQueue ? shadowQueue.length : 0,
      written: shadowCounters.written,
      dropped: shadowCounters.dropped,
      failed: shadowCounters.failed,
      stale: shadowCounters.stale,
    };
  }

  function scheduleShadowPump() {
    if (shadowPumpRunning || shadowPumpScheduled) return;
    shadowPumpScheduled = true;
    // 低优先级：让出当前 tick。§8.5 实测单次提交 1-2ms、尾延迟 430ms，
    // 在请求路径上同步等磁盘会直接吃掉流式预算。
    setImmediate(() => {
      shadowPumpScheduled = false;
      pumpShadow();
    });
  }

  /**
   * 中断点调用。
   *
   * 钩子只由用例提供，所以这里不做防御式 try/catch：钩子抛错本身就是用例写错了，
   * 悄悄吞掉会让「中断点没接上」看起来和「中断已被验证」一模一样。
   */
  async function shadowInterruptAt(phase, detail) {
    if (!shadowInterruptForTest) return false;
    return (await shadowInterruptForTest(phase, detail)) === true;
  }

  /**
   * 模拟「进程在这一刻死掉」。
   *
   * 内存里剩下的队列必须一起丢掉，而不是留给 finally 再调度一次泵——那等于
   * 「死了一次又活过来接着写」，中断 A 就永远证明不出「库里没有这一版」。
   */
  function haltShadowPump() {
    if (shadowQueue) shadowQueue.length = 0;
  }

  async function pumpShadowOnce() {
    try {
      while (shadowQueue && shadowQueue.length) {
        const projection = shadowQueue.shift();
        // 中断 A（提交前）：库还没写，这一版不得留下任何痕迹。
        if (await shadowInterruptAt('before-write', { projection })) {
          haltShadowPump();
          return;
        }
        let result;
        try {
          result = shadowPersist
            ? await shadowPersist(projection)
            : await requestWorkerNow('shadow-write', { snapshot: projection });
        } catch (error) {
          if (await shadowInterruptAt('write-failed', { projection, error })) {
            haltShadowPump();
            return;
          }
          // 失败只告警：影子是旁路，它的异常既不能抛回调用方，也不能改变 save/get 的结果。
          shadowCounters.failed += 1;
          warn(`turn shadow snapshot write failed: ${error?.code || error?.message || error}`);
          continue;
        }
        // 中断 B（提交后、发布前）：行已经落盘，written 这一拍没走到——
        // 「落盘」与「这一次调用已发布」不是同一件事，恢复方不能拿前者当前者。
        if (await shadowInterruptAt('after-write', { projection })) {
          haltShadowPump();
          return;
        }
        if (result?.stale) shadowCounters.stale += 1;
        else shadowCounters.written += 1;
        // 中断 C（发布后、回执前）：发布已成立；回执这一侧从来不进影子表
        // （表里没有回执列），所以库里能推出的只有「已发布、结果未知」。
        if (await shadowInterruptAt('after-publish', { projection })) {
          haltShadowPump();
          return;
        }
      }
    } finally {
      shadowPumpRunning = false;
      if (shadowQueue && shadowQueue.length) scheduleShadowPump();
      else for (const resolve of shadowIdle.splice(0)) resolve();
    }
  }

  function pumpShadow() {
    shadowPumpRunning = true;
    // 泵本身崩了也只能告警：低优先级旁路不允许把主进程带崩。
    pumpShadowOnce().catch((error) => {
      shadowCounters.failed += 1;
      warn(`turn shadow snapshot pump failed: ${error?.code || error?.message || error}`);
    });
  }

  /**
   * 影子写入入口。**同步返回 void，绝不 await**——调用方（未来接运行时的位置）
   * 是请求路径，只能付一次「入队」的代价，不能等磁盘。
   */
  function shadowTurnSnapshot(snapshot) {
    if (!shadowEnabled) return;
    let projection;
    try {
      // 投影现在就算完：调用方之后可能继续改状态对象，推迟计算会落盘「后来的状态」，
      // 影子与内存的比对口径就漂了。这里只做哈希，不碰磁盘。
      projection = projectTurnSnapshot(snapshot);
    } catch (error) {
      shadowCounters.failed += 1;
      warn(`turn shadow snapshot rejected: ${error?.code || error?.message || error}`);
      return;
    }
    shadowQueue ||= [];
    if (shadowQueue.length >= shadowLimit) {
      // 饱和跳过：宁可丢影子，也绝不反压请求路径，更不允许队列增长。
      shadowCounters.dropped += 1;
      return;
    }
    shadowQueue.push(projection);
    scheduleShadowPump();
  }

  /** 等队列排空（测试、关闭前收敛用）。有界：泵卡住时也要把控制权还回去。 */
  function shadowFlush({ timeoutMs = writeTimeoutMs } = {}) {
    if (!shadowEnabled) return Promise.resolve(shadowStatsNow());
    if (!shadowPumpRunning && !(shadowQueue && shadowQueue.length)) {
      return Promise.resolve(shadowStatsNow());
    }
    return new Promise((resolve) => {
      const settle = () => resolve(shadowStatsNow());
      shadowIdle.push(settle);
      const timer = setTimeout(() => {
        const index = shadowIdle.indexOf(settle);
        if (index >= 0) shadowIdle.splice(index, 1);
        settle();
      }, Math.max(1, Number(timeoutMs) || writeTimeoutMs));
      timer.unref?.();
    });
  }

  function pruneMemory() {
    for (const [id, record] of memory) {
      if (now() - Number(record?.createdAt || 0) > MAX_AGE_MS) memory.delete(id);
    }
    while (memory.size > MAX_MEMORY) memory.delete(memory.keys().next().value);
  }

  function remember(record) {
    memory.delete(record.id);
    memory.set(record.id, record);
    pruneMemory();
  }

  function discardWorker(current) {
    if (worker === current) {
      worker = null;
      workerReady = null;
    }
    current.terminate().catch(() => {});
  }

  async function startWorker() {
    if (worker) return workerReady;
    const current = new Worker(workerScript, {
      // A bridge may be launched from `node --eval`; that mode is not valid
      // for a file-backed worker and would otherwise fail worker startup.
      execArgv: workerExecArgv(),
      workerData: {
        dbPath,
        busyTimeoutMs: Math.max(1, Number(busyTimeoutMs) || WRITE_TIMEOUT_MS),
        // 迁移重试的总预算必须以上层写超时为上界：Worker 自己重试到超过它，
        // 主线程只会看到 ETIMEDOUT，errcode 与 attempts 就全丢了。
        writeTimeoutMs: Math.max(1, Number(writeTimeoutMs) || WRITE_TIMEOUT_MS),
        // 启动预热有独立且更长的预算，理由同上：启动时没有请求在等。
        startupBusyRetryMs,
        // 只透传注入值，Worker 侧默认不匹配任何相位（null）即永不中断。
        commitInterruptForTest,
      },
    });
    worker = current;
    workerReady = new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        current.off('message', onMessage);
        current.off('error', onError);
        current.off('exit', onExit);
        fn(value);
      };
      // 必须等完 Worker 的启动预算再判超时：否则 Worker 还在重试，父进程先走了，
      // 拿到的只会是 ETIMEDOUT（errcode 5 与 attempts 都丢）。
      const timer = setTimeout(() => finish(
        reject,
        Object.assign(new Error('SQLite worker startup timed out'), { code: 'ETIMEDOUT' }),
      ), startupTimeoutMs);
      timer.unref?.();
      const onMessage = (message) => {
        if (message?.type === 'ready') return finish(resolve, current);
        if (message?.type === 'startup-error') return finish(
          reject,
          workerError(message.error, {
            message: 'SQLite worker startup failed',
            code: 'SQLITE_UNAVAILABLE',
          }),
        );
      };
      const onError = (error) => finish(reject, error);
      const onExit = (code) => finish(
        reject,
        Object.assign(new Error(`SQLite worker exited during startup (${code})`), {
          code: 'SQLITE_WORKER_EXIT',
        }),
      );
      current.on('message', onMessage);
      current.once('error', onError);
      current.once('exit', onExit);
    }).catch((error) => {
      discardWorker(current);
      throw error;
    });
    return workerReady;
  }

  async function requestWorkerNow(operation, payload = {}, timeoutMs = writeTimeoutMs) {
    if (sqliteModule === false) throw Object.assign(new Error('node:sqlite is unavailable'), {
      code: 'SQLITE_UNAVAILABLE',
    });
    // 注入点放在漏斗最前：它模拟的是「这一次没写进去」，所以不能先起 Worker、
    // 更不能真的 postMessage——否则注入失败会变成一条已生效的写。
    if (writeFailForTest) {
      const injected = await writeFailForTest(operation, payload);
      if (injected) throw injected;
    }
    const current = await startWorker();
    current.ref?.();
    const id = ++requestId;
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        current.off('message', onMessage);
        current.off('error', onError);
        current.off('exit', onExit);
        current.unref?.();
      };
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(value);
      };
      const timer = setTimeout(() => {
        const error = Object.assign(new Error('SQLite worker timed out'), { code: 'ETIMEDOUT' });
        finish(reject, error);
        discardWorker(current);
      }, Math.max(1, Number(timeoutMs) || writeTimeoutMs));
      timer.unref?.();
      const onMessage = (message) => {
        // 回包按 requestId 匹配；老 Worker 只回 id，兼容一下，避免版本错配时全超时。
        const replyId = message?.requestId === undefined ? message?.id : message.requestId;
        if (replyId !== id) return;
        if (message.type === 'response' || message.type === 'closed') {
          finish(resolve, message.result ?? null);
          return;
        }
        if (message.type === 'error') {
          finish(reject, workerError(message.error, {
            message: 'SQLite operation failed',
            code: 'SQLITE_ERROR',
          }));
        }
      };
      const onError = (error) => finish(reject, error);
      const onExit = (code) => finish(
        reject,
        Object.assign(new Error(`SQLite worker exited (${code})`), {
          code: 'SQLITE_WORKER_EXIT',
        }),
      );
      current.on('message', onMessage);
      current.once('error', onError);
      current.once('exit', onExit);
      current.postMessage({
        type: 'request',
        // 信封号与记录 id 必须分名。之前这里是 `id`，而 `...payload` 在后展开，
        // payload.id（记录 id）把信封 id 覆盖掉，Worker 又用回包里的 id 当记录 id 回，
        // 于是回包永远匹配不上——DB 路径的 get/remove 只能等满超时、再把 Worker 杀掉。
        requestId: id,
        operation,
        slowForTestMs: defaultSlowForTestMs,
        ...payload,
      });
    });
  }

  function requestWorker(operation, payload, timeoutMs) {
    const task = queue.then(() => requestWorkerNow(operation, payload, timeoutMs));
    queue = task.catch(() => {});
    return task;
  }

  /**
   * 显式把回合台账推到目标版本。
   *
   * Worker 启动时已经跑过一次；这里保留入口是因为「迁移失败不能让 Worker 起不来」——
   * 启动时失败了，主进程必须能按需重试。失败按错误码拒绝（SQLITE_MIGRATION_INJECTED /
   * SQLITE_FOREIGN_KEY_CHECK / SQLITE_SCHEMA_DOWNGRADE / 其它 SQLite 错误码），
   * 调用方据此决定重试还是停下，不会被吞成一次成功的空操作。
   */
  async function migrate({ timeoutMs = writeTimeoutMs } = {}) {
    const result = await requestWorker('migrate', {}, timeoutMs);
    if (Number(result?.version) !== TURN_SCHEMA_VERSION) {
      throw Object.assign(
        new Error(
          `turn schema version mismatch: worker ${result?.version} vs store ${TURN_SCHEMA_VERSION}`,
        ),
        { code: 'SQLITE_SCHEMA_MISMATCH' },
      );
    }
    return result;
  }

  async function insert(entry, {
    timeoutMs = writeTimeoutMs,
    operationSlowMs = defaultSlowForTestMs,
  } = {}) {
    const body = compactResponseForStore(entry.body);
    const raw = JSON.stringify(body);
    const bytes = Buffer.byteLength(raw, 'utf8');
    if (bytes > MAX_PARTIAL_BYTES) throw Object.assign(new Error('response record is too large'), {
      code: 'RESPONSE_TOO_LARGE',
    });
    const record = {
      id: String(entry.id),
      createdAt: Number(entry.createdAt || now()),
      bytes,
      status: String(body?.status || 'completed'),
      body,
    };
    const result = await requestWorker('insert', {
      record,
      raw,
      cutoff: now() - MAX_AGE_MS,
      maxRecords: MAX_RECORDS,
      maxBytes: MAX_BYTES,
      slowForTestMs: operationSlowMs,
    }, timeoutMs);
    remember(result);
    return result;
  }

  function fromDbRow(row) {
    return {
      id: row.id,
      createdAt: Number(row.created_at),
      bytes: Number(row.bytes),
      status: row.status,
      body: JSON.parse(row.body_json),
    };
  }

  const save = (entry, options = {}) => new Promise((resolve) => setImmediate(resolve))
    .then(() => saveNow(entry, options));

  async function saveNow(entry, {
    cancelInfo = null,
    partial = null,
    timeoutMs = writeTimeoutMs,
    slowForTestMs: operationSlowMs = defaultSlowForTestMs,
  } = {}) {
    const recordId = String(entry.id);
    try {
      if (failPersist) await failPersist(entry);
      const result = await insert(entry, { timeoutMs, operationSlowMs });
      deadLetters.remove(recordId);
      return { ok: true, record: result };
    } catch (error) {
      let written = false;
      if (cancelInfo) {
        try {
          written = deadLetters.append({
            response_id: recordId,
            partial: partial || entry.partial || {},
            cancelReason: cancelInfo.reason || 'client',
            phase: cancelInfo.phase || 'generation',
            usage: entry.usage || {},
            input: entry.body?._bridgeInput,
            previousResponseId: entry.body?.previous_response_id || null,
            error,
          });
        } catch (deadLetterError) {
          warn(`dead-letter write failed: ${deadLetterError.code || deadLetterError.message}`);
        }
      }
      return { ok: false, error, deadLetterWritten: written };
    }
  }

  async function get(id) {
    const local = memory.get(id);
    if (local) {
      if (now() - Number(local.createdAt || 0) > MAX_AGE_MS) {
        memory.delete(id);
        return null;
      }
      return local;
    }
    try {
      const row = await requestWorker('get', { id });
      if (!row) return null;
      if (now() - Number(row.created_at) > MAX_AGE_MS) {
        await requestWorker('remove', { id });
        return null;
      }
      const record = fromDbRow(row);
      remember(record);
      return record;
    } catch {
      return null;
    }
  }

  async function remove(id) {
    memory.delete(id);
    try {
      await requestWorker('remove', { id });
    } catch {
      // Retention cleanup is best effort during shutdown.
    }
  }

  async function resolvePersistedCancel(inputOrId) {
    const deadline = now() + 750;
    while (now() <= deadline) {
      pruneMemory();
      for (const record of memory.values()) {
        if (record.id === inputOrId) return record;
        if (record.status !== 'incomplete') continue;
        const message = record.body?.output?.find((item) => item.type === 'message');
        const text = message?.content?.map((part) => part.text).join('');
        if (text || record.status === 'incomplete') return record;
      }
      try {
        const row = await requestWorker('latest-incomplete');
        if (row) {
          if (now() - Number(row.created_at) > MAX_AGE_MS) {
            await requestWorker('remove', { id: row.id });
            continue;
          }
          const record = fromDbRow(row);
          remember(record);
          return record;
        }
      } catch {
        // no record yet
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return null;
  }

  async function retryDeadLetters() {
    return deadLetters.retryOnce(async (row) => {
      const record = {
        id: row.response_id,
        createdAt: now(),
        status: 'incomplete',
        body: {
          id: row.response_id,
          status: 'incomplete',
          incomplete_details: { reason: 'canceled' },
          output: outputFromPartial(row.partial),
          store: true,
          previous_response_id: row.previous_response_id || null,
          _bridgeInput: Array.isArray(row.input) ? row.input : [],
          _bridgeMeta: { version: 1, outputOffset: 0 },
        },
      };
      await insert(record, { timeoutMs: writeTimeoutMs });
      return true;
    });
  }

  /**
   * 从库里读回影子投影。仅供离线比对与测试；不参与任何业务判定。
   *
   * 读之前先把已入队的影子写入排空：否则读回可能是上一版，「重启后仍可读回」
   * 这类验收会变成随机结果。这条只在诊断读上成立，save/get 不排队等影子。
   */
  async function readTurnSnapshot(turnKey) {
    const key = String(turnKey ?? '');
    if (!key) return null;
    await shadowFlush();
    const row = await requestWorker('shadow-read', { turnKey: key });
    if (!row) return null;
    return {
      turnKey: row.turn_key,
      conversationKey: row.conversation_key,
      version: Number(row.version),
      state: row.state,
      stepsDigest: row.steps_digest,
      pendingChoiceDigest: row.pending_choice_digest,
      noProgressBudgetUsed: Number(row.no_progress_budget_used),
      dispatchedSigsDigest: row.dispatched_sigs_digest,
      updatedAt: Number(row.updated_at),
    };
  }

  /**
   * 三步权威写的请求体唯一构造点（P9）。
   *
   * 为什么要把「校验 + 归一化」从三个 API 里抽出来：合并提交（commitTurnAuthorization）与
   * 三个独立 API 必须共用同一份判据。分开写两条校验，一致性就只是「碰巧写得一样」，
   * 而合并的全部价值恰恰是「换个入口不换语义」——抽出来之后，参数拒绝码、旧词表映射
   * 与归一化都只有一个实现，两条入口走的都是它。
   *
   * 状态两列同时写：state 是旧词表的兼容投影（turn_checkpoint 的 CHECK 只认
   * working/wait/final），turn_status 是 TurnState.status 的精确值。新代码只读后者，
   * 映射因此留在这里、由这一处承担。
   */
  function checkpointRequest({
    turnKey,
    conversationKey,
    sessionScope,
    status,
    version,
    steps = [],
    wait = null,
    dispatchedActions = [],
    noProgress = 0,
    choiceGateBudgetUsed = 0,
    updatedAt = now(),
  } = {}) {
    const key = String(turnKey ?? '');
    if (!key) {
      throw Object.assign(new Error('turn checkpoint requires turnKey'), {
        code: 'TURN_CHECKPOINT_ARGUMENT',
      });
    }
    const nextVersion = Number(version);
    if (!Number.isInteger(nextVersion) || nextVersion < 0) {
      throw Object.assign(new Error('turn checkpoint version must be a non-negative integer'), {
        code: 'TURN_CHECKPOINT_ARGUMENT',
      });
    }
    return {
      turnKey: key,
      conversationKey: String(conversationKey ?? ''),
      sessionScope: String(sessionScope ?? ''),
      status: String(status ?? ''),
      // 映射唯一实现在主进程；Worker 只负责把两个值一起落库。
      state: legacyStateForTurnStatus(status),
      version: nextVersion,
      steps,
      wait,
      dispatchedActions,
      noProgress: Math.max(0, Math.trunc(Number(noProgress) || 0)),
      choiceGateBudgetUsed: Math.max(0, Math.trunc(Number(choiceGateBudgetUsed) || 0)),
      updatedAt: Number.isFinite(Number(updatedAt)) ? Number(updatedAt) : now(),
    };
  }

  /**
   * 写入一份回合检查点（P5 的第一个写入方）。
   *
   * 版本单调由 Worker 在同一事务内裁决：turn_checkpoint.version 是 S3b 校验父版本的
   * CAS 对象，让低版本覆盖高版本等于把父版本判据悄悄回退。同版本允许覆盖——重放同一
   * 份快照必须幂等，否则一次超时重发就会被读成冲突。
   */
  async function saveTurnCheckpoint(options = {}) {
    return requestWorker('turn-save-checkpoint', { checkpoint: checkpointRequest(options) });
  }

  /** 读回检查点投影：status 是精确值，state 是旧词表映射值。 */
  async function readTurnCheckpoint(turnKey) {
    const key = String(turnKey ?? '');
    if (!key) return null;
    return requestWorker('turn-read-checkpoint', { turnKey: key });
  }

  /** 绑定的请求体构造：与检查点同理由，合并提交与独立 API 共用这一个判据。 */
  function bindingRequest({
    responseId,
    turnKey,
    conversationKey,
    scope = '',
    parentId = null,
    parentVersion = null,
  } = {}) {
    const id = String(responseId ?? '');
    const key = String(turnKey ?? '');
    if (!id || !key) {
      throw Object.assign(new Error('response binding requires responseId/turnKey'), {
        code: 'TURN_BINDING_ARGUMENT',
      });
    }
    return {
      responseId: id,
      turnKey: key,
      conversationKey: String(conversationKey ?? ''),
      scope: String(scope ?? ''),
      parentId: parentId === null || parentId === undefined ? null : String(parentId),
      parentVersion: parentVersion === null || parentVersion === undefined
        ? null
        : Number(parentVersion),
    };
  }
  /**
   * 绑定一条 response 到回合（P5 的第二个写入方）。
   *
   * 首次绑定不可覆盖：把同一条 response 改指到另一个回合，等于把上一回合的授权范围
   * 直接搬给新回合，而这条索引是 previous_response_id 唯一的凭据。同值重放不改
   * created_at：它记的是「首次绑定」这个事实，不是最近一次写。
   *
   * parentVersion 只记录、不反查也不改写父行：父绑定是只读事实，子记录没有权限
   * 触碰它。
   */
  async function bindResponse(options = {}) {
    return requestWorker('turn-bind-response', { binding: bindingRequest(options) });
  }

  /**
   * 按 response id 读回绑定，并施加与 S1a 完全一致的**严格对称**范围比较：
   * 两边都空才命中；带范围绑定拒绝空请求；空绑定拒绝带范围请求。
   * 不匹配直接返回 null，不把记录交给调用方自己再比一次——判据只有一处实现。
   */
  async function readResponseBinding(responseId, options = {}) {
    const id = String(responseId ?? '');
    if (!id) return null;
    const scope = typeof options === 'string' ? options : String(options?.scope ?? '');
    return requestWorker('turn-read-binding', { responseId: id, scope });
  }

  function reservationArgument(value, name) {
    const text = String(value ?? '');
    if (!text) {
      throw Object.assign(new Error(`turn reservation requires ${name}`), {
        code: 'RESERVATION_ARGUMENT',
      });
    }
    return text;
  }

  /**
   * 哪些失败属于「可能已经写进去」。
   *
   * 只有这几类：超时（主线程放弃等待，Worker 可能仍在写）、Worker 退出或不可用（写没写
   * 到盘这一侧无从得知）、errcode 5（BUSY）与 10（IOERR）、磁盘 I/O 报错。它们必须落成
   * unknown 交给调用方按 operationId 查证——超时当「失败」直接重发，就是重发一个可能
   * 已经生效的预留；当「成功」，又会去发布一个库里并不存在的动作。
   * 结构性错误（参数非法、受影响行数不是 1）不在其中：那类错误能证明没写进去，抛出去。
   */
  function isUnknownOutcome(error) {
    const code = String(error?.code || '');
    if (code === 'ETIMEDOUT' || code === 'SQLITE_UNAVAILABLE' || code === 'SQLITE_WORKER_EXIT') {
      return true;
    }
    const errcode = Number(error?.errcode);
    if (errcode === 5 || errcode === 10) return true;
    return /disk i\/o error/i.test(String(error?.message || ''));
  }

  /** 错误只挑可判定字段带出去：errcode 缺失时绝不补 0（0 会被读成 SQLITE_OK）。 */
  function errorDetail(error) {
    const detail = {
      code: error?.code || 'SQLITE_ERROR',
      message: error?.message || 'SQLite operation failed',
    };
    if (Number.isFinite(error?.errcode)) detail.errcode = Number(error.errcode);
    if (typeof error?.errstr === 'string' && error.errstr) detail.errstr = error.errstr;
    if (Number.isFinite(error?.attempts)) detail.attempts = Number(error.attempts);
    return detail;
  }

  /**
   * 权威预留：校验父版本 + 按共享确认槽条件更新 + 受影响行数必须为 1。
   *
   * 这是 S3b 的安全内核，但**不接线**：谁调用它、调用后能不能发布，仍由内存台账与运行时
   * 决定（把 ledger 换成 DB 驱动是独立评审项）。
   *
   * 结果只有四类，调用方按 reason 分流：
   *   ok:true  replayed:false —— 本次预留生效，changed === 1；
   *   ok:true  replayed:true  —— 同一个操作号重发，库里早已生效，绝不二次 +1 版本；
   *   ok:false version_conflict / slot_consumed / turn_missing / operation_conflict —— 明确
   *            没预留（changed === 0），可以按事实改判，不需要查证；
   *   ok:false reason:'unknown' —— **结果未知**。调用方必须阻塞，先 verifyOperation 查证，
   *            查不出（'unknown'）就继续保持阻塞；此处不接受「重试一次看看」。
   */
  /**
   * 预留请求体构造（唯一判据）：合并提交与 reserveTurnSlot 共用同一份校验。
   */
  function reservationRequest({
    turnKey,
    expectedVersion,
    choiceId,
    slot,
    operationId,
    at = now(),
  } = {}) {
    const request = {
      turnKey: reservationArgument(turnKey, 'turnKey'),
      choiceId: reservationArgument(choiceId, 'choiceId'),
      slot: reservationArgument(slot, 'slot'),
      operationId: reservationArgument(operationId, 'operationId'),
      expectedVersion: Number(expectedVersion),
      at: Number(at),
    };
    if (!Number.isInteger(request.expectedVersion) || request.expectedVersion < 0) {
      throw Object.assign(new Error('turn reservation requires a non-negative expectedVersion'), {
        code: 'RESERVATION_ARGUMENT',
      });
    }
    if (!Number.isFinite(request.at)) request.at = now();
    return request;
  }

  /**
   * 「结果未知」的统一形状（预留与合并提交共用）。
   *
   * 合并提交的未知比预留的未知更大：它可能已经让检查点、绑定与预留一起落了盘。
   * 所以两条路径都只能返回 unknown，由调用方按 operationId 查证——在这里重试一次
   * 「看看」正是这个机制唯一会生产重复动作的地方。
   */
  function unknownOutcome(error, operationId) {
    return {
      ok: false,
      reason: 'unknown',
      changed: 0,
      operationId,
      error: errorDetail(error),
    };
  }

  async function reserveTurnSlot(options = {}) {
    const request = reservationRequest(options);
    try {
      return await requestWorker('turn-reserve', { reservation: request });
    } catch (error) {
      if (!isUnknownOutcome(error)) throw error;
      return unknownOutcome(error, request.operationId);
    }
  }

  /**
   * 三次权威写的合并提交（P9）：一次 Worker 往返、一个 BEGIN IMMEDIATE。
   *
   * 为什么名字里没有 publish：这个函数**不发布**任何东西。它记录的是「已授权、尚未发布」
   * 这个事实——检查点版本、首次绑定、确认槽占用；发布发生在它之后，而这三条恰恰是发布的
   * 前置条件（S3b：写入新版本和绑定后再允许发布）。一个跑在发布**之前**、产出的又正是
   * 「还没发布」的证据的方法如果叫 commit…Publish，会被读成「发布已经提交」。所以名字里
   * 不出现 publish/dispatch/resend 这类词——顺带保住 turn-fault-admission 那条「公开面上
   * 没有任何 dispatch/publish/resend 方法」的守卫，也就是让「恢复侧没有重发入口」这件事
   * 继续由公开面本身证明，而不是靠一张人工维护的豁免名单。
   *   * 为什么合并首先是正确性要求：三次写分处三个事务时，中途失败会留下
   * checkpoints=1 / bindings=0 / reservations=[] 这种部分状态（P8 磁盘失败实测），
   * 而 S3b 要求的正是「写入新版本和绑定后再允许发布」——三者本来就是一个原子单元，
   * 分开写等于把一个单元的实现细节当成了对外契约。性能是它的副产品：SQLite 只有
   * 一个写者，4 连接 × 4 次提交 = 16 次排队，合并后是 4 × 2 次。
   *
   * 语义与三个独立 API 逐字段一致，因为三步在 Worker 侧走的是同一份实现
   * （applyCheckpointWrite / applyBindingWrite / applyReservationWrite）；三个独立
   * API 仍然存在，就是这一份实现的三个单步入口。
   *
   * 结果形状：整单成功时把三步各自的结果原样放在 checkpoint / binding / reservation 上，
   * 与单独调用同一输入时 deepEqual；任一步被拒时 ok:false + reason + step，且库里
   * 一条都没有（Worker 已整体回滚）。重放同一 operationId 时 replayed:true、
   * 三步都不执行——否则第 a 步会被自己上一次提交推高的版本判成 version_conflict。
   */
  async function commitTurnAuthorization({ checkpoint = {}, binding = {}, reservation = {} } = {}) {
    const request = {
      checkpoint: checkpointRequest(checkpoint),
      binding: bindingRequest(binding),
      reservation: reservationRequest(reservation),
    };
    try {
      return await requestWorker('turn-commit-authorization', request);
    } catch (error) {
      if (!isUnknownOutcome(error)) throw error;
      return unknownOutcome(error, request.reservation.operationId);
    }
  }

  /**
   * 按操作 ID 查证：applied / absent / unknown。
   *
   * applied 与 absent 都只在**真的读到库**时成立；任何读取失败只能是 unknown。
   * 这里没有「错误就当 absent」的分支：一次 BUSY、一次 Worker 重启被当成「没写进去」，
   * 就是这个机制唯一会生产重复动作的方式。
   *
   * 三态值放在 state 字段上（附带 turnKey/version/slot 作为 applied 的证据），
   * 调用方写成 result.state === 'unknown' —— 字符串本身带不了这些证据。
   */
  async function verifyOperation(operationId) {
    const id = reservationArgument(operationId, 'operationId');
    try {
      const row = await requestWorker('turn-verify', { operationId: id });
      if (!row) return { state: 'absent', operationId: id };
      return {
        state: 'applied',
        operationId: id,
        turnKey: row.turnKey,
        choiceId: row.choiceId,
        slot: row.slot,
        version: row.version,
        deliveryState: row.deliveryState,
        at: row.at,
      };
    } catch (error) {
      return { state: 'unknown', operationId: id, error: errorDetail(error) };
    }
  }

  /**
   * 回合的预留投影：版本、已消费槽位、待交付三态。
   *
   * 这是诊断读：它失败就抛，不替调用方编一个「大概是空的」。需要据此做决定的地方走
   * verifyOperation（它把「读不到」明确成 unknown）。
   */
  async function readReservationState(turnKey) {
    const key = reservationArgument(turnKey, 'turnKey');
    const state = await requestWorker('turn-state', { turnKey: key });
    return {
      turnKey: key,
      version: state?.version === null || state?.version === undefined
        ? null
        : Number(state.version),
      consumed: Array.isArray(state?.consumed) ? state.consumed : [],
      pendingDelivery: state?.pendingDelivery ?? null,
    };
  }

  /**
   * 推进交付状态：预留后写 reserved，真正交付后写 delivered，交付结果无法确认时写 unknown。
   *
   * 已交付是终态（Worker 侧拒绝改回），否则一个已经发出去的动作会被写回「未知」再重发。
   */
  async function markDelivery({ operationId, state } = {}) {
    const id = reservationArgument(operationId, 'operationId');
    const next = String(state ?? '');
    if (!RESERVATION_DELIVERY_STATES.includes(next)) {
      throw Object.assign(
        new Error(`delivery state must be one of ${RESERVATION_DELIVERY_STATES.join('/')}`),
        { code: 'RESERVATION_STATE_INVALID' },
      );
    }
    return requestWorker('turn-mark-delivery', { operationId: id, state: next });
  }

  /**
   * 清理消费标记：只删过期的终态行，reserved 永远保留。
   *
   * 用注入的 now 与 retention，调用方不需要（也不能）自己算截止时间：窗口口径
   * 只有一处，测试才能靠注入时间而不是 sleep 30 分钟来验证。
   */
  async function cleanupReservations() {
    return requestWorker('turn-cleanup-reservations', {
      now: Math.trunc(Number(now())),
      retentionMs: reservationRetention,
    });
  }

  /** 消费记录三态计数；与管理操作分离，读不到就抛而不是编一个空值。 */
  async function reservationStats() {
    return requestWorker('turn-reservation-stats', {});
  }

  async function close() {
    // 先排空影子队列再掐 Worker：影子是旁路，但丢掉已入队的内容会让
    // 「关闭后重启仍能读回」变成随机结果。
    if (shadowEnabled) await shadowFlush();
    await queue.catch(() => {});
    const current = worker;
    worker = null;
    workerReady = null;
    if (current) await current.terminate().catch(() => {});
  }

  return {
    storage: 'sqlite',
    limits: {
      maxRecords: MAX_RECORDS,
      maxBytes: MAX_BYTES,
      maxMemory: MAX_MEMORY,
      maxAgeMs: MAX_AGE_MS,
    },
    deadLetter: deadLetters,
    save,
    get,
    memoryView() {
      pruneMemory();
      return [...memory.values()];
    },
    remove,
    shadowTurnSnapshot,
    shadowStats: shadowStatsNow,
    shadowFlush,
    readTurnSnapshot,
    saveTurnCheckpoint,
    readTurnCheckpoint,
    bindResponse,
    readResponseBinding,
    reserveTurnSlot,
    commitTurnAuthorization,
    verifyOperation,
    readReservationState,
    markDelivery,
    cleanupReservations,
    reservationStats,
    migrate,
    resolvePersistedCancel,
    retryDeadLetters,
    close,
    fingerprint(body) {
      return createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 12);
    },
    setPath(next) {
      dbPath = next;
      const current = worker;
      worker = null;
      workerReady = null;
      void current?.terminate().catch(() => {});
    },
  };
}

/**
 * C 形态（恢复形态）的测试包装：把「写入新版本和绑定后再允许发布」变成可执行的顺序。
 *
 * 为什么包在 store 上而不是改运行时：`src/api-responses.js` 的发布闸门至今没有接线
 * （§6 S3b「落地状态」未完成第 2 条），P8 要回答的是「如果接了线，成本与失败面长什么样」。
 * 运行时对 `store.save` 只调用一次，包装在它内部同步做完两件事：
 * 响应快照（save）→ 一次 commitTurnAuthorization（检查点 + 绑定 + 预留，同一个事务）。
 * 三次权威写为什么必须合成一次（P9）：分三次调用时中途失败会留下部分状态，
 * 而「写入新版本和绑定后再允许发布」要求三者同批成立——原子性不是优化项。
 *
 * 失败语义分两条，这是 C 形态最关键的一处：
 *   - 正常路径：两次写里任何一次失败，`save` **抛错**，运行时按 INTERNAL_ERROR 收尾，
 *     200 终态永远发不出去——「写失败则阻止发布」的唯一实现点就在这里；
 *   - 取消路径：返回 `{ok:false}`，交给运行时既有的 `CANCELLATION_PERSISTENCE_FAILED`
 *     终态契约处理（那条路径本来就有出口，不需要再抛一次）。
 *
 * 三处中断（§3.3）由 `interruptForTest(phase, detail)` 注入，默认 null：
 *   before-commit  提交前          —— 合并提交还没发出去
 *   after-commit   提交后、发布前  —— 三步都落盘，响应还没放行
 *   after-publish  发布后、回执前  —— 响应已放行，`confirmDelivery` 还没推进
 * 「回执」在这里就是 markDelivery('delivered')：它没有生产调用点，所以只能在包装里补，
 * 而且必须由调用方在响应真的发出去之后才调用。
 */
export function createRecoveryAdmission(store, {
  interruptForTest = null,
  slot = '0',
} = {}) {
  const pending = new Map();
  const metrics = { admitted: 0, refused: 0, interrupts: 0, receipts: 0 };

  function codedError(code, message) {
    return Object.assign(new Error(message), { code });
  }

  async function interruptAt(phase, detail) {
    if (!interruptForTest) return false;
    const hit = (await interruptForTest(phase, detail)) === true;
    if (hit) metrics.interrupts += 1;
    return hit;
  }

  async function admit(target, entry, options) {
    const result = await target.save(entry, options);
    // 快照没写成就不进入权威写：C 形态的第一步就是「写入新版本」，快照失败时
    // 连版本都不该存在。这里保持既有的 {ok:false} 返回，不加新的抛错点。
    if (!result?.ok) return result;
    const responseId = String(entry.id);
    const turnKey = `c-turn-${responseId}`;
    const conversationKey = `c-conv-${responseId}`;
    const operationId = `c-op-${responseId}`;
    try {
      if (await interruptAt('before-commit', { responseId, turnKey })) {
        throw codedError('C_ADMISSION_INTERRUPTED', 'interrupted before commit');
      }
      // 三次权威写合成一次调用（P9）：一个事务要么全成、要么全不成。分三次调用时，
      // 中途失败会在库里留下部分状态（P8 实测 checkpoints=1/bindings=0），而 S3b 要求的
      // 正是三者同批成立才允许发布——所以这里的合并不是优化，是正确性。
      const committed = await target.commitTurnAuthorization({
        checkpoint: {
          turnKey,
          conversationKey,
          sessionScope: 'c-form',
          status: 'working',
          version: 1,
        },
        binding: { responseId, turnKey, conversationKey, scope: '' },
        reservation: {
          turnKey,
          expectedVersion: 1,
          choiceId: `c-choice-${responseId}`,
          slot,
          operationId,
        },
      });
      // 拒绝里的 `unknown` 是「可能已经写进去」：C 形态没有阻塞执行者，所以只能当成
      // 不放行——放行一条结果未知的动作，正是这个机制唯一会重复执行的方式。
      // 内层错误原文要带出来：它区分了「被版本/槽位判据拒绝」与「磁盘写失败」。
      if (committed?.ok !== true) {
        const detail = committed?.error?.message ? ` (${committed.error.message})` : '';
        throw codedError(
          'C_ADMISSION_WRITE_REJECTED',
          `turn commit rejected: ${committed?.reason || 'unknown'}${detail}`,
        );
      }
      if (await interruptAt('after-commit', { responseId, turnKey, operationId })) {
        throw codedError('C_ADMISSION_INTERRUPTED', 'interrupted after commit');
      }
    } catch (error) {
      metrics.refused += 1;
      if (options?.cancelInfo) return { ok: false, error };
      throw error;
    }
    pending.set(responseId, { turnKey, conversationKey, operationId });
    metrics.admitted += 1;
    return result;
  }

  const wrapped = new Proxy(store, {
    get(target, property) {
      if (property === '__cAdmission') return { metrics, pending };
      if (property === 'save') return (entry, options = {}) => admit(target, entry, options);
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  return {
    store: wrapped,
    metrics,
    pending,
    /**
     * 回执：响应已经发出去之后调用。中断点在这里而不是 save 里，是因为「发布」
     * 发生在 save 返回之后——回执必须晚于发布，否则它证明不了发布已成立。
     */
    async confirmDelivery(responseId) {
      const record = pending.get(String(responseId ?? ''));
      if (!record) return { skipped: true, responseId };
      if (await interruptAt('after-publish', { responseId, ...record })) {
        throw codedError('C_ADMISSION_INTERRUPTED', 'interrupted after publish');
      }
      const marked = await store.markDelivery({ operationId: record.operationId, state: 'delivered' });
      pending.delete(String(responseId));
      metrics.receipts += 1;
      return marked;
    },
  };
}
