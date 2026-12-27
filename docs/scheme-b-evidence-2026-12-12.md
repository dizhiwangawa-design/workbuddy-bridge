# 方案 B 事实取证附录

2026-12-12 · 配套[方案 B 评审稿](../SCHEME-B-COMPLETE-PLAN.md) · 基线 `fix/turn-boundary-ledger`（工作区含未提交改动）

本文是主文档 §2（勘误表 K1–K20）、§3（数据库验证）、§5（贴合性判断）的底稿。每条结论要么带 `文件:行号`，要么带一段可以当场复制执行的命令与输出。

**它不是实施计划**（那是主文档 §6 的 S1–S4）。文首与 §8 记录最新复核；早期 v2.1 数据保留为历史对照，不得覆盖当前状态。

### 当前复核附录（2026-12-27）

| 命令 | 结果 |
| --- | --- |
| `npm test` | 退出 0；基础 76 项，API 58 个文件共 730 项，零失败、零跳过 |
| `npm run build` | 退出 0；生成 96 个 dist 文件 |
| `npm run test:package` | 退出 0；真实打包、解包到 `node_modules`、CLI 启动通过 |
| `node scripts/replay-turn-progress.mjs --check` | 退出 0；10/10 |
| `node scripts/replay-turn-boundary.mjs --runs=10 --check` | 退出 0；11 组各 10/10，共 110/110 |

R2 的当前证据是结构化失败回执（`is_error`、`ok:false`、`success:false` 或非空 `error`）可分类；正文中的 `ERROR` 不参与判定，不能把该结果外推成自然语言失败识别。真实模型、Chat/Anthropic 闸门、两进程以上尾延迟和长期 WAL 增长仍未验证。

## 0. 怎么用这份附录

### 历史 v2.1 补测（本地模拟上游，2026-12-12；仅作对照）

| 命令 | Node 24.19.0，`0810cf3` 加未提交工作区 |
| --- | --- |
| `npm test` | 退出 0，类型通过，基础 73，API 33 文件共 505 项，零失败、零跳过 |
| `node scripts/replay-turn-boundary.mjs --runs=10 --check` | 退出 0，11 组各 10/10 |
| `node scripts/replay-turn-progress.mjs --check` | 退出 1，R3、R4 完整历史、R9 通过；其余 7 项见下 |

R1：6 个新 ID、12 次采样，夹具截停；R2：1 次采样、零调用、只报进度；R4 增量追问发布 1 次；R5 可见增量含 `wb-turn`，终态不含；R6 `none` 仍采样 2 次；R7 `length` 变为 `completed` 且有 1 次调用；R8 救援关闭仍发一次宽限（建议加强的契约）。未访问真实模型，不能换算自然发生率。下面的盘速与锁数据保留 v2 原测量口径。

### 复核方法

1. 对主文档某条结论有疑问 → 在 §7 的映射表里找到对应小节；
2. 复制该小节的命令 → 对比输出；
3. 输出与本文不符时以你的输出为准：全部结论都绑定在基线提交的工作区状态上，代码一动就可能失效。

证据分三级，每条都标注：

| 标记 | 含义 |
| --- | --- |
| 实测 | 本次复审实际执行命令得到，附命令与输出摘录 |
| 只读核对 | 读代码得到，附 `文件:行号`，未执行 |
| 未取得 | 现有条件下无法定论，给出验证方法（见 §5） |

## 1. 环境

| 项 | 值 | 取得方式 |
| --- | --- | --- |
| Node | v24.19.0 | `node -v` |
| SQLite 驱动 | 运行期只用 `node:sqlite`；`better-sqlite3@13` 已安装但 `src/` 零引用 | 见 A1 |
| 临时盘 | `/tmp` 是 `tmpfs`，fsync 近乎免费 | `df -T /tmp` |
| 仓库盘 | `/dev/sda1 fuseblk`（**不是**部署盘） | `df -T .` |
| 部署数据盘 | `~/.workbuddy-bridge` 在 `/dev/nvme0n1p2 ext4`，`responses/responses.sqlite` 就在那里 | `df -T ~/.workbuddy-bridge` |
| 行号基准 | 工作区（`0810cf3` + 未提交改动），不是某个提交 | — |

历史 v2.1 记录当时尚未单独执行的命令；本轮已完成 `npm run build` 与 `npm run test:package`。`npm run test:sqlite-perf` 仍未执行（会写 `.wbproof/sqlite-perf-results`）。

## 2. A 组：存储与检查点

### A1 现有持久化层到底存什么

| 问题 | 事实 | 证据 | 分级 |
| --- | --- | --- | --- |
| 存什么对象 | 只存「响应快照」`{id, createdAt, bytes, status, body}`，落库 5 列 | `src/responses-store.js:512-518`、`src/responses-store-worker.js:41-47` | 只读核对 |
| key | 调用方传入的 response id 字符串 | `src/responses-store.js:513,550` | 只读核对 |
| 淘汰 | 按 `created_at ASC, rowid ASC` 三步：年龄 → 条数 → 字节 | `src/responses-store-worker.js:12-33` | 只读核对 |
| 上限 | 256 条 / 32MiB / 内存 64 条 / 24h / 单条 8MiB / 写超时 2s / 正文 256KiB | `src/responses-store.js:9-15` | 只读核对 |
| 写入形态 | Worker 线程 + 队列串行；主线程同步写只用于死信 JSONL | `src/responses-store.js:383-391,496-500,164-170` | 只读核对 |
| 失败语义 | 常规插入失败时仅有 `cancelInfo` 才尝试死信，返回 `{ok:false, error, deadLetterWritten}`；`get` 吞异常返 `null` | `src/responses-store.js:544-575,597-608` | 只读核对 |
| 是否存回合/选择点/去重 | **都没有**：表只有 5 列，公开 API 没有相关入口；唯一像签名的是 `fingerprint(body)`（整条 body 的 sha256 前 12 位），不能当动作签名 | `src/responses-store.js:671-700,690-692` | 只读核对 |

一句话：**只按 response id 存一份可回放的响应体，与回合、步骤、选择点、动作去重零关联。**

### A2 原稿 DDL 复跑

命令（仓库根目录，纯内存库，不写业务数据）：

````sh
node --input-type=module <<'JS'
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
const md = readFileSync('SCHEME-B-COMPLETE-PLAN.md', 'utf8');
const ddl = md.match(/^```sql\n([\s\S]*?)^```$/m)[1];
const db = new DatabaseSync(':memory:');
db.exec('PRAGMA foreign_keys = ON');
db.exec(ddl);
db.exec("INSERT INTO turn_checkpoint(id,conversation_key,session_scope) VALUES('t','c','s')");
for (const sql of [
  "INSERT INTO conversation_choice(conversation_key) VALUES ('c')",
  "INSERT INTO response_binding(response_id,turn_key,conversation_key) VALUES('r','t','c')",
  "DELETE FROM conversation_choice WHERE expires_at < 999",
]) {
  try { db.exec(sql); console.log('OK ', sql.slice(0, 40)); }
  catch (e) { console.log('ERR', e.code, '|', e.message); }
}
JS
````

输出（实测，逐字；建表与第一条 INSERT 均静默成功，DDL 共 82 行、建出 6 张表）：

```
ERR ERR_SQLITE_ERROR | foreign key mismatch - "conversation_choice" referencing "turn_checkpoint"
ERR ERR_SQLITE_ERROR | FOREIGN KEY constraint failed
ERR ERR_SQLITE_ERROR | foreign key mismatch - "conversation_choice" referencing "turn_checkpoint"
```

三条结论：

1. **建表成功**（6 张表，含 `sqlite_sequence`）——原稿 schema 语法层面可用；
2. 两条 `INSERT` 的报错与主文档首版结论一致；
3. **本次新增**：`DELETE FROM conversation_choice` 也报同一条 mismatch。原稿 `cleanup()` 第一步就是这条 `DELETE`，且三条清理包在同一个 `try` 里——**后续的锁清理与回合清理永不执行**，示例不能完成 TTL 清理。

v2.1 增补：在 A2 同一连接再次执行 `db.exec(ddl)`，实测 `index idx_conversation_key already exists`。另据存档原稿静态核对，`registerChoice` 将 `conversationKey` 传给 `_auditLog` 的 `turn_key`，外键却引用 `turn_checkpoint.id`。即使先修选择表外键，二者不同时这条审计仍可能失败。

### A3 六项代码缺陷核对

| 项 | 原稿写法 | 结论 | 说明 |
| --- | --- | --- | --- |
| a 锁可被覆盖 | `INSERT OR REPLACE INTO turn_lock`，无「过期才抢」条件、不校验 owner | 成立 | 取锁路径从不读 `expires_at`；持锁方随后按 owner 删不掉别人的行，双方都以为自己持锁 |
| b 预算与已完成步骤丢失 | `_merge` 只写 `state`/`steps`/`pending_choice` | 成立 | DDL 里 `input_item_count`、`completed_step_ids`、`no_progress_budget_used`、`choice_gate_budget_used` 未随判定更新。`dispatched_sigs` 在首次插入和 `recordDispatch` 写入，`accessed_at` 在命中时更新，不能算作缺写 |
| c 选择点不存动作绑定 | `registerChoice` 只写 `choice_id`/`options`/`expires_at` | 成立 | DDL 无 `actions` 列；`INSERT OR REPLACE` 少列写入还会把 `confirmed`/`shown_message` 抹成 `null` |
| d 锁不覆盖跨请求窗口 | 取锁在事务内、释放在同一次调用的 `finally` | 成立 | 事务回滚连同锁行回滚；提交后崩溃留下 30s 行，而取锁端不看 `expires_at` |
| e cleanup 顺序被外键打断 | 三条 `DELETE` 在同一个 `try` | 成立（比原稿描述更严重） | 见 A2 第三行；另外 `response_binding`/`turn_audit_log` 没有 `DELETE` 语句、外键无 `ON DELETE CASCADE`，子记录存在时父行删除受阻 |
| f 签名口径与仓库相反 | 把 `callId` 放进签名 | 成立 | 仓库动作身份是 `name + canonical(input)`（`src/turn/action-signature.ts:42-45`），去重键是 `name` + NUL + `JSON.stringify(input)`（同文件 `:35-39`）。同一动作换 `call_id`，原稿判「未分派」 |

少数成立的部分也要记上：`_canonical` 的对象键排序、过滤 `undefined`、数组递归与 `src/turn/action-signature.ts:21-32` 逐字等价——差异只在顶层 `undefined` 的归一（仓库归 `'null'`，原稿会拼出字符串 `undefined`）。

### A4 `new Date()` 绑定失败

命令（两条驱动各绑一次 `new Date()` 到时间列）：

```sh
node --input-type=module <<'JS'
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
const require = createRequire(process.cwd() + '/package.json');
const probe = (open) => {
  const d = open();
  d.exec('CREATE TABLE t (k TEXT PRIMARY KEY, o TEXT, e DATETIME NOT NULL)');
  try { d.prepare('INSERT INTO t (k,o,e) VALUES (?,?,?)').run('c','o',new Date()); console.log('ok'); }
  catch (e) { console.log(e.code || e.name, '|', e.message); }
};
probe(() => new DatabaseSync(':memory:'));
probe(() => new (require('better-sqlite3'))(':memory:'));
JS
```

输出（实测）：

```
node:sqlite     -> ERR_INVALID_ARG_TYPE | Provided value cannot be bound to SQLite parameter 3.
better-sqlite3  -> TypeError | SQLite3 can only bind numbers, strings, bigints, buffers, and null
```

结论：原稿的 `TurnCheckpointer` 不是「能跑但写错」，是**整体不可执行**。A3 的复现只能把 `Date` 换成 ISO 字符串做等价语句。

附带一个对「复用现有 store 直接改造」的真实风险（前一轮只读取证的实测）：`node:sqlite` 若 `Date` 落在第 1 个实参，会被当作命名参数对象静默吞掉，落库为 `null`——静默错比对错更危险。

### A5 事务延迟

方法：单连接、单线程；建表与种子行在计时之外；语句预编译一次；预热 20 次；计时 100 次，每次 = `BEGIN IMMEDIATE` → `SELECT` 1 行 → `UPDATE` 1 行 → `COMMIT`；`performance.now()` 包整段；P95 用最近秩。

| 配置 | median | P95 | max | 回读 pragma | 分级 |
| --- | ---: | ---: | ---: | --- | --- |
| `:memory:`（默认） | 0.0018 ms | 0.0041 ms | 0.0108 ms | `journal_mode=memory`, `synchronous=2(FULL)`, `busy_timeout=0` | 实测 |
| `/tmp` 文件库（WAL + FULL + `busy_timeout=2000`，与 worker 相同） | 0.0109 ms | 0.0135 ms | 0.0238 ms | `journal_mode=wal`, `synchronous=2`, `busy_timeout=2000` | 实测 |

对照（同一方法、前一轮只读取证）：`WAL + synchronous=NORMAL` 0.006 / 0.008 ms；`better-sqlite3@13` 0.009 / 0.014 ms。四组同量级，差异小于测量噪声。

为什么这两个数字**不能当验收门槛**：

1. 与「< 10ms」相差三个数量级，只说明该微基准远低于上限，不能推断部署性能；
2. `/tmp` 是 `tmpfs`，fsync 近乎免费；部署数据盘是 `/dev/nvme0n1p2 ext4`（`~/.workbuddy-bridge`），与仓库盘 `/dev/sda1 fuseblk` 也不是一回事。本次在 `$HOME` 下建隔离库被沙箱拒绝，**目标盘始终没测过**；
3. 只有分位数加 P99/max 才有信息量（没有 GC 跟踪时不能把异常值归因于 GC），而原稿的验收脚本用 `Date.now()` 逐次累加求平均。

### A6 并发写行为

同一 `/tmp` 文件库、WAL、连接 A 持写事务（实测）：

| 场景 | 结果 | 耗时 |
| --- | --- | --- |
| 连接 B 读 | 成功，读到已提交值 | 立即 |
| B 写，`busy_timeout=0` | `ERR_SQLITE_ERROR \| database is locked` | 0.1 ms |
| B 写，`busy_timeout=2000` | 同上，仍失败 | 2001.9 ms |

第二条要记住：**同进程「一请求一同步连接」不是「等一会儿就成功」，而是「等满超时再失败」**——提交方也被同一条事件循环阻塞。而 worker 的 `busy_timeout` 是 2000ms、主线程写超时也是 2000ms（`src/responses-store.js:14,345`），两者同量纲。

跨进程对照（前一轮只读取证）：两个子进程各 300 次 `store.save` 写同一 `responses.sqlite`，600 次写 0 个 `ETIMEDOUT`/`SQLITE_BUSY`，最大单次 30ms。**推测**（未验证）：这来自 `tmpfs` 上的锁持有只有微秒级；慢盘上锁持有变长后，A6 的风险才会显现。

## 3. B 组：判定、协议与信号

### B1 判定契约（`src/turn/decision.ts`）

输入 13 个字段全带默认值（`:21-35`，类型 `src/turn/types.ts:144-158`）；输出 6 档动作、21 条分支：

| 动作 | 主要 reason（行号） |
| --- | --- |
| `wait` | `awaiting_choice`(41-43，最高优先) / `pending_choice_unanswered`(48-61) / `choice_ambiguous`\|`no_binding`(63-76) / `choice_<reason>`(93-107) / `choice_gate_budget_spent`(153-155) / `choice_gate_after_delivery`(160-162) |
| `dispatch` | `choice_selected`(116-122，带 `keepSignatures`) / `has_calls`(156) |
| `continue` | `envelope_truncated`(168-171) / `pending_steps`(186-193) |
| `finish` | `duplicate_request`(80-82,140-142) / `duplicate_choice_action`(113-115) / `choice_answer_delivered`(125) / `declared_final`(129) / `denied_tripwire`(134) / `duplicate_chosen_step`(144-151) / `steps_completed`(180-182) / `no_pending_steps`(209) |
| `block` | `no_progress_exhausted`(199-206，仅当仍有待办) |
| `compat` | `no_turn_state`(174-176)，注释明说这是待折叠进 `finish` 的第 6 档（`src/turn/types.ts:122-124`） |

分级：只读核对。

### B2 台账身份与重启恢复（`src/turn/ledger.ts`、`identity.ts`、`budget.ts`）

四套 key 口径各不相同：

| key | 算法 | 位置 |
| --- | --- | --- |
| turn key | `hash(scope、firstUserText、lastUserIdx、userText)` | `identity.ts:51` |
| conversation key | `conv_` + `hash(scope、firstUserText)`，刻意不含最后一条 user | `identity.ts:52-53` |
| budgetKey | `inputItemCount:completedIds.length` | `budget.ts:15-17` |
| requestKey | `userIndex:inputItemCount:completedIds.length` | `controller.ts:86` |

台账 17 个字段（`src/turn/types.ts:74-97`），寿命：默认 TTL 30 分钟，`prune` 只在 `read`/`readChoice`/`observe` 触发，`note*` 系列不触发（`ledger.ts:81,94-104`）。

重启后：

| 可恢复 | 不可恢复 |
| --- | --- |
| turn key（确定性哈希） | 选择点全部字段（`choiceId`/`options`/`actions`/`userText`/`since`） |
| `dispatched`（用客户端回传的 `completedIds` 重建，`ledger.ts:270`） | `steps` / `stepsDone` / `progressCredited` / `noProgress` / `graceUsed` / `status` / `wait` |
| `choiceGate`（由 `userText` 重算） | — |
| — | 响应索引是内存 Map。`controller.ts:97` 回填父 ID，不能恢复当前响应绑定；`ledger.ts:320–326` 反查还缺会话键 |

**已知副作用**（写进主文档 §5.4 第 3 条）：重启后 `progressCredited` 是空集（`ledger.ts:260`）而 `dispatched` 被回执重建（`:270`），旧结果会被当成「新进展」，`noProgress` 归零——预算可被重启重置。持久化若照抄这个形状，等于把该能力写进磁盘。

### B3 发布闸门现状（当前复核）

| 闸门 | 状态 | 证据 |
| --- | --- | --- |
| `allowedCalls` | **已消费**：必填、按次数消费；缺失/坏形状 fail-closed | `src/turn/decision.ts` 的 `resolveAllowedCalls`；`src/api-responses.js` 发布前调用（当前工作区约 1554 行） |
| `withhold` / `keepSignatures` | 仅派生兼容字段，运行时不再读取 | `src/turn/decision.ts` 的 `withAllowlist`；发布路径只读 `allowedCalls` |
| Chat / Anthropic 的闸门 | **仍不存在** | `src/api-runtime.js` 仍把 `arbitration.calls` 直接写进响应；不在本轮 S2 范围 |
| S3b 权威预留 | **未接线** | `responses-store.js` 有 `commitTurnAuthorization` / `reserveTurnSlot`，但 `src/api-responses.js` 没有发布前准入调用 |

分级：前两行由当前离线测试验证；后两行为当前代码核对。旧的“`allowedCalls` 零消费”结论仅适用于历史 v2.1 工作区，不适用于文首的 2026-12-27 复核。

### B4 上游终态与 `phase` 裁决

三条前端协议共用同一个上游端点 `POST /v2/chat/completions` 的 SSE（`src/upstream-client.js:176,204`），三种协议都是投影。代码里被消费的上游终态字段只有四类：

1. `choices[0].finish_reason`（`src/api-runtime.js:750-751,2014`、`src/api-responses.js:1196`）；
2. `data: [DONE]`（`src/api-runtime.js:791-793`）；
3. `document.error`（`src/api-runtime.js:729-737`）；
4. HTTP 状态码与 `usage`。

`stop_reason`、`status`、`incomplete`、`incomplete_details`、`end_turn` 由桥接结合终止原因和本地决策生成（`end_turn` 还依赖本次宽限），不是读上游。

三处读取 `document.choices`：`src/api-runtime.js:740,2012` 与 `src/api-responses.js:1194`，均未将模型 `phase` 传给回合域。

`grep phase` 结果：`src/*.js` 21 处全是 `cancelInfo.phase`（取消阶段），`src/**/*.ts` 命中 0。

**裁决：当前无法取得。** 残余不确定性：抽样只证明该版本该次响应的字段，不能证明上游永不发送——见 §5。

### B5 控制工具：`__wb_finish` 的时间线

| 阶段 | 事实 | 证据 |
| --- | --- | --- |
| 实现 | 哨兵工具 `__wb_finish`：桥接注入、客户端不可见、调用被吞掉；`summary` 必填以免强制调用变成空正文 | `src/continuation-retry.js:47,55,71,82` |
| 真机测量 | 13 次真实请求：上游**接受**额外工具、**接受** `required`；但**拒绝具名 `tool_choice` 对象** | `CHANGELOG.md:147-166` |
| 上游约束 | 对象形态 `tool_choice` 直接 400（Go 侧把它声明成 string）；拍平成裸名字「语法上被接受」但**不构成强制**；`'required'` 强制的是「发出某个调用」而非指定哪一个 | `src/upstream-client.js:110-120`（注释 :115-116） |
| 运行时解绑 | `sentinelUsed` 初始化 `false` 后从不置 `true`，只作为诊断字段被读一次；三个导出在 `src/` 内零引用 | `src/api-responses.js:1377,1506`；`grep` 无其他命中 |
| 契约反转 | 现存用例断言「续跑不得暴露桥接私有工具」 | `test/api/turn-boundary.test.mjs:309` |

这张表是主文档 K16 的全部依据：**工具形态的信号可行，但不可强制、且与现行契约冲突**。

### B6 三协议接线矩阵

K13：已安装 `node_modules/openai/resources/chat/completions/completions.d.ts:56–58` 明确支持第二个 `options?: RequestOptions`；协议选择靠 `client.responses.create`，不是 `isResponses`。

| 协议 | 解析点 | 回合判定 | 发布闸门 | 工具白名单 |
| --- | --- | --- | --- | --- |
| Responses | `src/api-responses.js:527-610` | ✅ `:39-42,208` | ✅ `:1436,1455` | `src/protocols/responses.js:648-655` |
| Anthropic | `src/api-runtime.js:695-721` | ❌ 零命中 | ❌ `:1198-1205` 直接写 | `src/protocols/anthropic.js:272` |
| OpenAI Chat | `src/api-runtime.js:2141-2148` | ❌ 零命中 | ❌ `src/api-runtime.js:2350,2418` 未接 Turn 闸门 | `src/protocols/openai.js:217` |
| MCP 子 Agent | `src/runner.js:65-82`（spawn CLI） | ❌ 不复用 | 无拦截点 | 不适用 |

MCP 那条路是反方向的：桥接把自己作为 MCP server 暴露给上层助手（`src/server.js:37-48`），不向 CLI 传 tools/MCP 配置，因此既注入不进去也没有拦截点。

### B7 测试拦得住什么

| 路径 | 能否拦住「多出一个调用」 | 证据 |
| --- | --- | --- |
| Responses | **能** | `test/api/turn-boundary.test.mjs:1005/1025/1031/1035`、`:1214`、`:1294`、`:1358`、`:1395`；私有工具禁令 `:309` |
| Anthropic | **不能** | `test/api/anthropic-http.test.mjs` 的 22 条 `.length` 断言全是 `message_start`/`message_stop`/`saved`/`canceled` 类，没有一条断言 `tool_use` 块数量；`:416` 只验 `stop_reason` |
| OpenAI Chat | **不能** | `test/api/openai.test.mjs:1086-1090` 只查 `tool_calls[0]` 的 id 与参数，不校验数组长度；`:1102` 的 `includes('tool_calls') === false` 只能拦整包 |

这条决定了主文档 §7 里「客户端会不会执行未知工具」为什么必须真机验证。

## 4. C 组：可执行断言真伪

| 断言 | 实际 | 证据 | 分级 |
| --- | --- | --- | --- |
| `npm run test:acceptance` | 不存在 | `package.json:24-46`（21 条脚本）；`REPAIR-PLAN-turn-boundary-20261206.md:17` 亦自述不存在 | 只读核对 |
| `npm run db:vacuum` | 不存在 | 同上 | 只读核对 |
| `node bin/wb.js init-db` / `cleanup-db` | 不存在 | `bin/wb.js` 分派只有 login/install/serve/http/task/accounts/pool/admin/export/import/doctor/help | 只读核对 |
| `npm start` 起 HTTP 服务 | 否：`serve` 是 stdio MCP，HTTP 是 `http` 子命令 | `bin/wb.js:248-250` vs `:252-258`；`package.json:25` | 只读核对 |
| `/metrics` + Prometheus | 不存在；无 `prom-client` 依赖；指标名在 `src/` 零命中 | `src/http.js` 路由表 | 只读核对 |
| 默认端口 7666 | 是 | `src/http.js:219-220` | 只读核对 |
| `config/bridge.yml` | 不存在；配置来源是环境变量 + `BRIDGE_HOME/config.json` | `src/paths.js:12-16` | 只读核对 |
| `docs/architecture-v2.md` 等三份文档 | 都不存在 | `docs/` 目录 | 只读核对 |
| `describe`/`it`、`test/validation/`、`test/helpers.js` | 都不存在；33 个 API 用例文件全用 `node:test` | `test/api/run.mjs`（18 行，只枚举同目录 `*.test.mjs`） | 只读核对 |
| `createTurnCheckpointer` 等 API | 不存在（`src/` 与 `test/` 零命中） | `grep` | 只读核对 |
| 性能门槛 checkpoint < 10ms / 锁等待 < 50ms | 未校准：微基准远低于上限；无原稿的应用锁表；同进程第二连接只会「立即 locked」或「等满超时」 | A5 / A6 | 实测 |
| `.wbproof` 可作为放量条件 | 否：README 自述「实验脚本，尚不能给出上线结论」，且测的是 Anthropic SDK 直连；其 schema 与原稿 DDL 不同（无外键、无审计表、缺 5 列） | `.wbproof/README.md:3-5`；`.wbproof/sqlite-perf-test.mjs:35-68` | 只读核对 |

## 5. 未取得证据的清单

| 问题 | 为什么不能定论 | 验证方法 |
| --- | --- | --- |
| 上游原始 SSE 是否含 `phase` 或等价字段 | 现有证据只到「仓库不读它」，没到「上游不发它」 | 按版本采样脱敏字段集合，不外推到其他模型 |
| 目标盘上的事务成本 | 本机 `/tmp` 是 `tmpfs` | 在部署数据盘同类文件系统的隔离目录重跑 A5 |
| 慢盘下多进程写行为 | 跨进程实测只在 `tmpfs` 上做过 | 两进程各写 2000 次，统计 `error.code` 分布 |
| 客户端会不会执行未知工具 | Anthropic/Chat 路径没有用例拦截（B7） | 三条协议各造一次「多出一个调用」的请求，看客户端行为 |
| 注入工具的调用率 | 现有测量走 Anthropic SDK 直连，不是部署路径 | 在真实部署路径上按协议采样，报告调用率与误触发率 |
| `better-sqlite3` 为何仍是 production 依赖 | `git log -S better-sqlite3 -- package.json` 无命中 | `git log --diff-filter=A --oneline -- .wbproof/sqlite-perf-test.mjs` 定位引入提交 |

## 6. 复核命令清单

```sh
# 存储引擎选型
grep -rn "node:sqlite\|better-sqlite3" src/ package.json

# 回合判定只接在哪条协议
grep -n "createTurnController\|decideTurn" src/api-responses.js src/api-runtime.js

# phase 是否来自上游
grep -rn "phase" src --include=*.ts
grep -rn "cancelInfo.phase" src | wc -l

# 控制工具与哨兵
grep -rn "__wb_" src/ test/ | head
grep -n "sentinelUsed" src/api-responses.js
grep -rn "finishToolDeclaration\|splitSentinelCalls\|CONTINUATION_PROBE_PROMPT" src/

# 测试约定
ls test/api/*.test.mjs | wc -l; grep -rln "describe(" test/api | wc -l

# 观测与端口
grep -rn "/metrics\|prom-client" src package.json; grep -n "7666" src/http.js

# A2 / A4 的复现脚本见 §2 对应小节的代码块
```

## 7. 与主文档的映射

| 主文档条目 | 本附录小节 |
| --- | --- |
| K1 交付物路径与边界 | §3 B6（现状接线）、§4 C 组 |
| K2 存储引擎 | §2 A1 |
| K3 `Date` 绑定不可执行 | §2 A4 |
| K4 DDL 外键 | §2 A2 |
| K5–K10 命令、端口、配置、文档 | §4 C 组 |
| K11 测试写法 | §4 C 组（node:test 与 run.mjs） |
| K12 不存在的 API | §4 C 组 |
| K13 协议字段误用 | §3 B6 |
| K14 性能门槛 | §2 A5 / A6 |
| K15 `phase` | §3 B4 |
| K16 控制工具 | §3 B5 |
| K17 三协议统一 | §3 B6 |
| K18 发布闸门 | §3 B3 |
| K19 状态字段与 `_merge` | §2 A3（b、c 两项） |
| K20 身份混用与 100% 指标 | §3 B2（重启副作用）、§2 A3（f 项） |

## 8. 实现落地后的复核（S1a–S4，2026-12-27）

本节只记录**实现落地之后**重新跑出来的事实，不追改 §0–§7 的任何既有取证内容。
分级沿用 §0 的三级标记：**实测**（本次真的执行过命令，附命令与输出）、**只读核对**
（读代码得到，附 `文件:行号`）、**未取得**（现有条件下不能定论）。

环境：Node v24.19.0，工作区 = `feature/daily`（HEAD `daf7dab`）+ 未提交改动（`src/turn/`、`src/responses/`、
`src/accounts/`、`src/admin/` 仍未提交，与 §1 的行号基准一致）。

### 8.1 离线重放：判定与进展

| 命令 | 结果 | 分级 |
| --- | --- | --- |
| `node scripts/replay-turn-progress.mjs --check` | **退出 0：10 项 PASS、0 项 GAP** | 实测 |
| `node scripts/replay-turn-boundary.mjs --runs=10 --check` | **退出 0：11 组各 10/10，`contract` 全为 PASS** | 实测 |

进展重放逐项（名称照抄脚本输出，不另起口径）：

| 用例 | 结果 | 关键输出 |
| --- | --- | --- |
| repeated failure stops before fixture limit | PASS | `{"calls":1,"uniqueIds":1,"upstream":3}` |
| **failed B gets a retry or an explanation（R2）** | **PASS（结构化失败）** | `{"calls":0,"text":"现在读取第二份样本。\n\n这一回合还需要继续……","upstream":1}`；纯文本 `ERROR` 仍按 received |
| rescue wait survives follow-up | PASS | `{"followUpCalls":0}` |
| full wait | PASS | `{"followUpCalls":0}` |
| visible stream matches final | PASS | `{"delta":"请选择。","final":"请选择。"}` |
| incremental wait | PASS | `{"followUpCalls":0}` |
| tool_choice none prevents rescue | PASS | `{"upstream":1}` |
| plain length preserves incomplete | PASS | `{"upstream":1,"status":"incomplete","calls":0}` |
| emergency stop also disables client grace | PASS | `{"upstream":1,"grace":false}` |
| one Codex grace on repeated input | PASS | `{"graces":[true,false,false]}` |

对照 §0 的 v2.1 表（当时 3/10 通过：救援轮等待、完整历史等待、一次宽限），R5/R6/R7/R8
四格现在都转 PASS，与 §0 里那些"建议加强的契约"一一对上。

**R2 的边界仍然保留。** 当前回放使用结构化失败标记，因此已验证「失败不刷新额度且有界解释」；协议侧只有纯文本错误时（主文档 §8 风险表已路由）：Anthropic 的 `is_error` 在
`src/protocols/anthropic.js:161` 被压成 `[tool_error]` 文本，Responses/Chat 的回执只有
`output` 文本；而判定禁止按文本分类，于是"失败只写在文本里"的回执只能被判 `received`。
只能达到**有界 + 解释**，不能证明自然语言错误识别。分级：结构化路径为实测，纯文本边界为只读核对。

### 8.2 逐文件回归（`test/api/*.test.mjs`，本次全部 `fail 0`）

| 文件 | tests | pass | fail |
| --- | ---: | ---: | ---: |
| `turn-boundary` | 25 | 25 | 0 |
| `turn-choice-inheritance` | 7 | 7 | 0 |
| `turn-terminal-contract` | 12 | 12 | 0 |
| `turn-stream-declaration` | 13 | 13 | 0 |
| `turn-publish-allowlist` | 15 | 15 | 0 |
| `turn-identity-binding` | 18 | 18 | 0 |
| `turn-choice-consumption` | 6 | 6 | 0 |
| `turn-progress-classification` | 12 | 12 | 0 |
| `turn-budget-limits` | 9 | 9 | 0 |
| `turn-action-identity` | 8 | 8 | 0 |
| `turn-architecture` | 12 | 12 | 0 |
| `turn-observability` | 9 | 9 | 0 |
| `responses` | 71 | 71 | 0 |
| `stream-control` | 30 | 30 | 0 |
| `disconnect-resilience` | 18 | 18 | 0 |

另外两条门禁：`npm run typecheck` 退出 0（`tsc --noEmit`）；`node test/run.mjs`
**73 通过**。分级：实测。

### 8.3 流式背压复核

`slow-reader` 当前在整包门禁中通过；本轮 `npm test` 的 API 汇总为 58 个文件、730 项、零失败。硬限修正使用 `Math.max(writableLength, pendingBytes)`，避免同一批在途字节重复计数。该测试仍对宿主内存压力敏感，长期稳定性不应只由一次通过推断，必要时应在固定资源的 CI 容器中重复测量。

### 8.4 本次同步的文档

| 位置 | 改动 |
| --- | --- |
| `docs/architecture.md` §2 表 / §3 | 行数按 `wc -l` 实测更新（`turn/` 12 个模块；`api-responses.js` 2046 行）；`action-signature` 的职责改为"唯一出口 + 别名" |
| `docs/architecture.md` §2.1 | 判定契约补齐到 20 个输入（旧版漏 7 个，含 `finishReason` / `toolChoiceNone`）、判定顺序、预算与进展口径 |
| `docs/architecture.md` §2.3 | 发布闸门：必填、按次数消费、坏输入与原因枚举、`denied_tripwire` / `declared_final` |
| `docs/architecture.md` §3.1 / §3.2 | 流式声明过滤与逐字节一致；终态语义（`max_output_tokens` / `upstream_length_limit` / 退役 `turn_cut_exhausted`） |
| `CHANGELOG.md` `Unreleased` → Turn boundary | 补 5 条：流式过滤、应急开关、`tool_choice:none`、`length` 终态、增量继承选择点 |
| `src/stats.js`、`src/turn/action-signature.ts` | 只改注释：`withheld` / `reserved` 的口径，`keepSignatures` 不再是去重键消费者 |

### 8.5 部署数据盘的事务成本与锁行为（本次实测）

口径：`~/.workbuddy-bridge`（`df -T` → `/dev/nvme0n1p2 ext4`，92% 占用），`node:sqlite` `DatabaseSync`，
`PRAGMA journal_mode=WAL` + `synchronous=FULL` + `busy_timeout=2000`，每次 `BEGIN IMMEDIATE` → 一条 `INSERT` → `COMMIT`。分级：**实测**。

| 场景 | n | p50 | p95 | p99 | max | 锁错误 |
| --- | --- | --- | --- | --- | --- | --- |
| 单进程顺序提交 | 2000 | 1.305 ms | 1.529 ms | 1.684 ms | 6.93 ms | 0 |
| 两进程并发（各 300） | 300+300 | 1.247 / 1.212 ms | 1.367 / 1.370 ms | — | 3.81 / **430.34** ms | 0（codes 为空） |
| 对照：`/tmp`（tmpfs）单进程 | 2000 | 0.011 ms | 0.014 ms | — | 0.024 ms | 0 |

读数：(1) 目标盘单次提交是 1–2ms 量级，比 tmpfs 慢约 120 倍；
(2) 两进程并发下 `busy_timeout=2000` 能吸收锁等待、没有 `SQLITE_BUSY`，但尾延迟出现 430ms 尖峰——
影子写入若与请求路径共享一次提交，最坏会拖住一个请求近半秒；
(3) 因此 S3a 影子写入必须是「低优先级 + 队列限长 + 饱和跳过」，这一条从设计偏好升格为实测结论。

未取得：并发 >2 时的分位数、持续写入下的 WAL 增长与 checkpoint 行为、92% 磁盘占用下的写放大。
