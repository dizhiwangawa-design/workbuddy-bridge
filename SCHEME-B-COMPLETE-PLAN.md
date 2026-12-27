# 方案 B 评审稿 · 持久化与结构化信号

2026-12-27 · **v2.2 落地复核版** · 基线 `feature/daily`（工作区含未提交改动，源码行号以本次工作区为准）。原稿示例与命令不能直接执行；当前仅将 Responses 的内存判定、发布闸门、影子写和观测接入运行时，S3b 权威恢复仍不接线。

**当前权威验证（以本节为准）**：`npm test` 退出 0，基础测试 76 项、API 58 个文件共 730 项，零失败/零跳过；`npm run build` 生成 96 个文件；`npm run test:package` 真实解包到 `node_modules` 后启动通过；`node scripts/replay-turn-progress.mjs --check` 10/10；`node scripts/replay-turn-boundary.mjs --runs=10 --check` 11 组各 10/10（110/110）；`git diff --check` 通过。未验证真实 WorkBuddy 模型自然发生率、Chat/Anthropic 闸门、并发超过两进程的尾延迟和长期 WAL 增长。

旧的 v2.1 取证数据仍保留在下方附录段落，不能覆盖本节当前结论。可复用的部分已裁剪为一组带前置条件的子集（§6）：取证口径见 §0，逐条勘误见 §2，设计评估见 §4，与仓库既有路线的贴合见 §5。

## 0. 取证口径与限制

本次复审分两类证据。**只读核对**：逐条查证 `src/`、`test/`、`docs/`、`package.json`、`bin/wb.js`，结论附 `文件:行号`。**定向执行**：只跑离线、可复现、不写业务数据的命令——原稿 DDL 在 `node:sqlite` 内存库复跑、三组「事务内读改写」延迟测量、同进程两连接与跨进程两进程的写冲突、`Date` 绑定失败复现。

全部证据的底稿在[事实取证附录](docs/scheme-b-evidence-2026-12-12.md)：每条的复现命令与输出、证据分级（实测 / 只读核对 / 未取得）、以及与本文 K1–K20 的映射表。

旧 v2.1 离线复核记录（2026-12-12）：当时 API 只有 505 项，进展回放 3/10；这段历史数据保留用于说明本次修复前的差距，不再作为当前状态。当前结果见文首权威验证与[取证附录 §8](docs/scheme-b-evidence-2026-12-12.md)。

本轮尚未验证：真实 WorkBuddy 模型与客户端自然发生率、Chat/Anthropic 的统一闸门、并发超过两进程的尾延迟、长期 WAL/checkpoint 增长，以及 `.wbproof` 脚本的独立结果。发布构建和打包门禁已经完成；这些剩余结论仍须标「未验证」并给出验证方法。

一条测量环境限制要先说：`/tmp` 是 `tmpfs`（`df -T /tmp`），fsync 近乎免费，所以本文的延迟数字**只说明量级，不代表目标盘**。

## 1. 结论

**方向对，地基错，不能按原稿排期。** 原稿的三条判断——台账在内存里、结构化信号靠正则、默认拒绝的发布白名单没落地——在代码里都成立（§4）。但原稿把它们打包成 4–6 周重构，并默认了四样不存在的东西：

1. `better-sqlite3` 直连是新存储。实际上 `src/` 只用 `node:sqlite`，且只在 Worker 里用（`src/responses-store-worker.js:2,36`）；`better-sqlite3` 在 `src/` 零引用（§2 K2）。
2. 上游会给 `phase: commentary / final_answer`。实际上上游只有一个端点一种协议，`phase` 在 `src/**/*.ts` 零命中（§2 K15）。
3. 三条协议已有统一状态机，只需「下沉」。实际上回合判定只接在 `/v1/responses` 一条路上（`src/api-responses.js:39-42,208`），`src/api-runtime.js` 里 `createTurnController`/`decideTurn` 零命中（§2 K17）。
4. 存在 `npm run test:acceptance`、`init-db`、`cleanup-db`、`/metrics`、`config/bridge.yml`。实际全部不存在（§2 K5–K9）。

更硬的一条：原稿的 `TurnCheckpointer` 类**在本仓库的两个 SQLite 驱动上都跑不起来**——它把 `new Date()` 直接绑定成 SQL 参数，`node:sqlite` 报 `ERR_INVALID_ARG_TYPE: Provided value cannot be bound to SQLite parameter 3.`，`better-sqlite3` 报 `TypeError: SQLite3 can only bind numbers, strings, bigints, buffers, and null`（§3.2）。所以它的问题是「不可执行」，不是「能跑但写得不对」。

### 1.1 五个前提的判定

| 前提 | 判定 | 证据 | 影响 |
| --- | --- | --- | --- |
| 结构化声明优于正则 | **部分成立** | 声明载体已经是结构化的 `<!-- wb-turn {...} -->`，由 `src/turn/declaration.ts:11` 解析；换成工具 schema 不改变「模型是否可信」这一层 | 保留「建议」定位，不必换载体 |
| 台账需要持久化 | **成立，缺口真实** | `src/turn/ledger.ts:88-92` 的内存 Map，重启全丢；`docs/turn-boundary-bridge-scope.md` 已承认「台账仅在当前运行时内存在」 | 值得做，但落点不是新建 Checkpointer（见本表「SQLite 检查点是治本方案」一行） |
| 控制工具可注入并拦截 | **仅 Responses 已接回合闸门，未证明可强制** | 注入可行；拦截只有 `src/api-responses.js:1436,1455`；上游只接受裸字符串 `tool_choice`，裸名字不构成强制（`src/upstream-client.js` 的 `workbuddyToolChoice`） | 只能当「建议信号」，不能当授权或完成证明 |
| 三协议统一状态机 | **不成立（是新增，不是下沉）** | `src/api-runtime.js` 零回合判定；Chat/Anthropic 把上游调用直接写进响应（`src/api-runtime.js:1198-1205`） | 成本被原稿低估，且要先决定闸门要不要覆盖那两条路 |
| SQLite 检查点是治本方案 | **方向对，路径重复建设** | `src/responses-store.js` 已是 `node:sqlite`+Worker 的持久化层；`docs/architecture.md` §6 阶段 7 正是它的收口 | 在既有 store 上扩，而不是并列第二个 SQLite 层 |

### 1.2 可裁剪子集：保留 / 裁剪 / 放弃

| 处置 | 内容 | 理由 |
| --- | --- | --- |
| **保留** | 台账、选择点、响应绑定的持久化缺口本身 | 有真实用户可见后果：重启后选择点、待办、预算全丢 |
| **保留** | 「缺省不放行」的发布闸门（`allowedCalls` 落地） | `AGENTS.md` §4.10 要求统一检查，`docs/architecture.md` §2.3 将其列为目标，代码里只有定义（`src/turn/types.ts:141`），零消费 |
| **保留** | 结构化声明作为**建议** | 已在用，能力边界已钉死：不能授权、不能解除等待、不能补预算 |
| **裁剪** | 表结构：不要五张表 + 锁表 + 审计表 | 只需要回合、选择点、响应绑定三件事；审计另有死信与日志 |
| **裁剪** | 时间口径：毫秒整数，不用 `Date` | 两个驱动都不接受 `Date` 绑定（§3.2） |
| **裁剪** | 去重身份：语义身份使用 `canonical`，与回执 ID 分离 | 原稿把 `callId` 放进签名，导致同一动作换 ID 即被误判为新动作 |
| **放弃** | 分布式锁 | 单进程异步请求仍可交错；Worker 串行化单次操作，不保证跨请求或跨进程原子性。用版本校验与条件预留（§6） |
| **放弃** | `phase` 分支 | 当前解析链未提供，不能推断所有上游都不发送（§4.2） |
| **放弃** | Prometheus + 结构化日志层 | 现有 `src/log.js` + `src/stats.js` + `/api/stats` 够用；引入 `prom-client` 会是本项目第一条运行时监控依赖 |
| **放弃** | 4–6 周排期、100% 指标、三份新运维文档 | 无基线可校准，且与 `docs/architecture.md` 冲突 |

## 2. 事实勘误表（针对下方存档原稿）

“不存在”指当前仓库不具备，拟新增的接口不是设计错误，但不能作为现有验收命令。行号一律指**源码**；原稿位置按小节名定位——存档原稿整段不改，插入本文后行号会下移，故不引用原稿行号。

| # | 原稿位置 | 原稿说法 | 核查 | 事实 | 判定 |
| --- | --- | --- | --- | --- | --- |
| K1 | §1.2 / §3.1 / §5 | 新建 `src/turn-ledger-persistent.js`、`src/turn-state-v2.js`、`src/turn-middleware.js`、`src/control-tools.js`、`src/api-responses-v2.js`、`src/api-runtime-v2.js` | 对照 `AGENTS.md` §3 与目录 | 已有 `src/turn/`（12 文件 + `index.ts` 唯一出口）、`src/responses/`；协议层只从 `src/turn/index.ts` 取用，边界由 `test/api/turn-architecture.test.mjs` 强制 | **不成立**（命名与边界双重冲突） |
| K2 | §1.2 代码块 | `import Database from 'better-sqlite3'` | `grep` 全仓 | `src/` 只用 `node:sqlite`（`src/responses-store-worker.js:2,36`）；`better-sqlite3` 在 `src/` 零引用，只被 `.wbproof/sqlite-perf-test.mjs:22` 使用；它仍是 production 依赖（`package.json:49`）但无运行期消费者，且 `.wbproof` 不在发布白名单 | **不成立** |
| K3 | §1.2 全篇 | `.run(new Date(), …)` | 定向执行 | `node:sqlite` 报 `ERR_INVALID_ARG_TYPE`；`better-sqlite3` v13 报 `TypeError: SQLite3 can only bind numbers, strings, bigints, buffers, and null` | **不可执行** |
| K4 | §1.1 DDL | 五张表 + 外键 + 索引 | 内存库复跑 | 与首版结论一致：建表成功（6 张表，含 `sqlite_sequence`），`conversation_choice` 插入报 `foreign key mismatch`，`response_binding` 报 `FOREIGN KEY constraint failed` | **成立**（根因见 §3） |
| K5 | §四 验收 / §八 | `npm run test:acceptance`、`npm run db:vacuum` | `package.json:24-46` | 21 条脚本中没有这两条；`REPAIR-PLAN-turn-boundary-20261206.md:17` 亦自述不存在 | **虚构** |
| K6 | §5.2 | `node bin/wb.js init-db`；`npm start` 之后即初始化 | `bin/wb.js` 命令分派 | 子命令只有 login/install/serve/http/task/accounts/pool/admin/export/import/doctor/help；`serve` 是 stdio MCP（`bin/wb.js:248-250`），**HTTP 服务是 `http` 子命令**（`bin/wb.js:252-258`）；`npm start` = `serve`，不起 HTTP | **虚构** |
| K7 | §5.3 | `node bin/wb.js cleanup-db` | 同上 | 不存在 | **虚构** |
| K8 | §4.2 / §四 / §5.3 | Prometheus 指标、`http://localhost:7666/metrics` | 路由与依赖 | `/metrics` 路由不存在（`src/http.js` 路由表无此项）；无 `prom-client` 依赖；`wb_turn_total` 等指标名在 `src/` 零命中。端口 7666 确实是对照值（`src/http.js:219-220`） | **一半对**（端口对，端点与依赖不存在） |
| K9 | §5.2 | `config/bridge.yml` | 目录与配置来源 | 无 `config/` 目录；真实来源是环境变量 + `BRIDGE_HOME/config.json`（`src/paths.js:12-16`） | **虚构** |
| K10 | §5.1–5.3 | `docs/architecture-v2.md`、`docs/operational-guide.md`、`docs/maintainer-checklist.md` | `docs/` 目录 | 三份都不存在；`docs/` 现有 `architecture.md`、两篇 review、三篇 turn-boundary、`superpowers/` | **虚构** |
| K11 | §四 全部用例 | `describe`/`it`、`test/validation/`、`import { startBridge, createTestClient } from '../helpers.js'` | 测试约定 | `test/api/` 33 个文件全部 `node:test`（`describe(` 零命中）；`test/helpers.js` 不存在；`test/api/run.mjs` 只枚举同目录 `*.test.mjs` 逐个 `spawnSync`，**不支持 `--grep`** | **与约定不符** |
| K12 | §四 | `createTurnCheckpointer` / `queryChoice` / `recordDispatch` / `hasDispatched` | 全仓 `grep` | `src/` 与 `test/` 零命中 | **虚构** |
| K13 | §四 | Anthropic 请求带 `previous_response_id`；`chat.completions.create(x, { isResponses: true })`；同段混用 `resp2.pending_choice` 与 `resp.choices[0]` | 协议字段 | `previous_response_id` 只存在于 Responses 路径；OpenAI SDK 支持第二个 `options?: RequestOptions`，但 `isResponses` 不能把 Chat 请求切换到 Responses（见附录 B6）；两处断言分属不同协议 | **不成立** |
| K14 | §四 性能验收 | checkpoint < 10ms、锁等待 < 50ms | 定向测量 | 三组中位数 0.002 / 0.006 / 0.009 ms，10ms 上限远高于这些中位数，不能代表实际部署的尾延迟；没有原稿的应用锁表；同进程第二个写连接只会「立即 locked」或「等满 `busy_timeout` 再 locked」 | **需重定基线** |
| K15 | §1.2 / §2.2 / §3.1 | 用 `phase: commentary / final_answer` 判交付 | 上游与解析层 | 三个前端协议共用同一上游端点 `POST /v2/chat/completions` 的 SSE（`src/upstream-client.js:176,204`）；三处解析（`src/api-runtime.js:740,2012`、`src/api-responses.js:1194`）均未提取模型阶段；`src/` 里 21 处 `phase` 全是 `cancelInfo.phase`，`*.ts` 零命中 | **当前无法取得** |
| K16 | §2.1 / §3.1 | 注入三个 `__wb_*` 并让模型「必须」调用 | 真机记录与代码 | 上游只接受裸字符串 `tool_choice`，且裸名字**不构成强制**；只有 `'required'` 可用，它强制「发出某个调用」而非指定哪一个。`__wb_finish` 哨兵实现过、真机测过 13 次，随后从运行时解绑：`src/continuation-retry.js:47-84` 三个导出零引用，`src/api-responses.js:1377` 的 `sentinelUsed` 初始化 `false` 后从不置 `true` | **可行但不可保证**；且与现役契约冲突（`test/api/turn-boundary.test.mjs:309` 断言不得暴露私有工具） |
| K17 | §3.1 | 「通用中间件，三条协议共享」 | 接线事实 | 回合判定只接在 Responses（`src/api-responses.js:39-42,208`）；`src/api-runtime.js` 零命中；Chat/Anthropic 无发布闸门，调用被逐个写进响应（`src/api-runtime.js:1198-1205`） | **前提不成立**（统一是新增能力） |
| K18 | §2.2 | 用 `withhold` 表达发布闸门 | 消费点 | 现役闸门是 `withhold === true`（`src/api-responses.js:1436-1442`，缺省即放行）+ `keepSignatures`（`1455-1466`，仅「选中项」一条分支）；`allowedCalls` 只在 `src/turn/types.ts:141` 定义，零消费 | **依赖未落地能力** |
| K19 | §1.1 / §1.2 | 预算、已完成步骤、`dispatched_sigs`、`accessed_at` 都进表 | 代码静态核对 | `_merge` 未维护预算和已完成步骤；`dispatched_sigs` 有初始化及 `recordDispatch` 更新，`accessed_at` 有命中更新，但不同操作不是一次原子提交；`registerChoice` 不落 `actions`，`INSERT OR REPLACE` 还会抹掉既有 `confirmed`/`shown_message` | **成立（缺陷）**，且违反 `AGENTS.md` §4.12 |
| K20 | §1.2 / §八 | 「100% 防止误杀和绕过」「参数篡改 100% 拦截」 | 无证据 | 无任何用例或测量支撑；且现役代码有同口径缺陷：`state.dispatched` 把客户端回传的 `call_id`（`src/turn/ledger.ts:270,279`）与 `callSignature` 字符串（`src/api-responses.js:1487-1489` → `ledger.ts:341`）混在一个 Set，而判定用签名去查它（`src/turn/decision.ts:144-151`） | **不可证**，并暴露前置缺陷 |

## 3. 数据库验证（更新）

### 3.1 首版结论复现

首版那段脚本再跑一次，结果一字不差：建表成功（6 张表，含 `sqlite_sequence`），`INSERT INTO conversation_choice` 报 `foreign key mismatch - "conversation_choice" referencing "turn_checkpoint"`，`INSERT INTO response_binding` 报 `FOREIGN KEY constraint failed`。命令与首版相同，见下方 v1 摘要；用的是 `:memory:`，不写业务数据库。

### 3.2 数据库与身份补充发现

1. **外键缺陷比首版写的更宽。** `cleanup()` 第一步就是 `DELETE FROM conversation_choice`，同一条 mismatch 在这里也会触发，而被同一个 `try` 包住的后续两条清理（锁、回合）**永不执行**——按此示例无法完成 TTL 清理（不是线上事故记录）。另外 `response_binding`、`turn_audit_log` 没有 `DELETE` 语句、外键也没有 `ON DELETE CASCADE`：存在这些子记录时删除父行会受阻。
2. **锁不覆盖任何跨请求窗口。** 取锁在事务内、释放在同一调用的 `finally`：事务回滚会把锁行一起回滚；提交后崩溃会留下一条 30s 行，而取锁端**从不检查 `expires_at`**。两个请求会都「取锁成功」。
3. **`new Date()` 绑定不了。** 见 K3——「整体不可执行」而不是「写错」。
4. **签名口径与仓库相反。** 原稿把 `callId` 放进动作身份；仓库的动作身份是 `name + canonical(input)`（`src/turn/action-signature.ts:42-45`），去重键是 `name` + NUL + `JSON.stringify(input)`（同文件 `:35-39`）——同一动作换 ID，原稿判「未分派」，重放去重直接失效。

5. **重复初始化失败（v2.1 实测）。** 同一内存库第二次 `db.exec(ddl)` 报 `index idx_conversation_key already exists`。原稿仅建表有 `IF NOT EXISTS`；迁移需版本化，并测试中断重跑。另见附录 A2 的审计外键问题。

### 3.3 后续验证清单（在首版基础上增补）

首版列的仍有效：无选择点响应、同会话多回合、分支重放、选择点过期、重复初始化、事务回滚、`PRAGMA foreign_key_check`；时间统一毫秒整数、显式 `busy_timeout`；两连接竞争只允许一个预留成功；在「提交前 / 提交后发布前 / 发布后回执前」三处中断并验证恢复。

本次增补：

- 实际 `BRIDGE_HOME/responses` 同类文件系统的隔离测试目录上的事务延迟与 fsync 成本——`tmpfs` 的数字不可外推；
- 慢盘下两进程写同一库时的 `error.code` 分布（本机跨进程 600 次写 0 失败，但那是在 `tmpfs` 上）；
- `busy_timeout` 与实际写超时同量纲的风险：Worker 的 `busy_timeout` 是 2000ms（`src/responses-store.js:14,345`），主线程写超时也是 2000ms——同进程第二连接实测「等满 2002ms 后仍然失败」，不是「等一会儿就成功」；
- 独立 `:memory:` 连接默认不共享数据库，不能模拟同一文件上的写争用——用它做并发断言会得到假结论。


## 4. 设计逐条评估

### 4.1 共用回合决策

原稿的判断：遇业务调用直接 `dispatch_business`，同批 `yield_choice` 被忽略；`continue` 无上限。

仓库事实：判定已经是纯函数（`src/turn/decision.ts`），输出 6 档动作、21 条分支；等待类分支优先于业务调用，未决选择点期间业务调用会被扣留；预算写进每一条 `continue` 的前置（`decision.ts:168-171,186-193`）；台账写入在控制器（`src/turn/controller.ts:172-184`），判定函数不碰存储，且有边界用例强制（`test/api/turn-architecture.test.mjs`）。

结论：**统一观察已修复 R3，但预算条件不等于跨请求收敛**。`progress.ts` 按新回执 ID 推进步骤，`budget.ts` 据此清零；`decision.ts:129–141` 的 `final/denyPhrase` 还可早于普通去重返回。S1/S2 必须补上这些缺口。控制工具不得出现在客户端调用列表——而这句仓库已经用契约表达了（`test/api/turn-boundary.test.mjs:309`）。原稿自己的代码也自相矛盾：注释写着「检查选择点/防重放」，实现里业务调用分支直接返回，没有做那件事。

### 4.2 模型结构化声明与控制工具

原稿的判断：模型必须结构化声明，替代正则；`phase` 作为 Responses 的第二信号。

仓库事实分三层：

- **声明已存在**，载体是 HTML 注释（`src/turn/declaration.ts:11`），字段 `state ∈ {working, wait, final}` / `steps` / `wait`。能力边界已钉死：只能补待办、只能登记一次等待点、只能在无等待时声明 `final`；不能授权、不能解除等待、不能补预算、不能撤回已完成步骤。
- **`phase` 取不到**（K15）。上游是单一 Chat Completions SSE，`src/` 的 `phase` 全是本地取消阶段。
- **工具形态的信号被试过又撤掉**（K16）。`__wb_finish` 哨兵在 `/v1/responses` 上真机验证过「上游接受额外工具 + 接受 `required`」，同时测出「上游拒绝具名 `tool_choice` 对象」。之后运行时不再注入它，三个导出成了死代码，用例转而断言「不得暴露桥接私有工具」。

结论：**「结构化」这层不新，缺的是「可信度」**。把声明从注释换成工具 schema，不会让模型更可信，只会多一条被客户端误执行的路径。`__wb_report_progress` 尤其不能当完成证明——主计划要求分开「模型自报完成」和「工具结果验证」，代码尚未完成（`REPAIR-PLAN-turn-boundary-20261206.md` 第二步的状态表）。

### 4.3 检查点与并发提交

原稿的判断：SQLite 五张表 + 分布式锁 + 原子预留。

仓库事实：`src/responses-store.js` 已经是这一层的雏形，只是对象不同——它按 **response id** 存一份可回放的响应体（5 列），配 24h / 256 条 / 32MiB 淘汰、8MiB 单条上限、Worker 写入、常规插入失败返回 `{ok:false}`，仅带 `cancelInfo` 时尝试写死信。它**不存**回合、步骤、选择点、动作去重。`docs/architecture.md` §6 阶段 7 明写「`tool-calls.js`、`responses-store.js` 收口」。

结论：**缺口真实，落点不在新建 Checkpointer**。在既有 store 上扩一种记录，比并列第二个 SQLite 层更贴合：Worker、`execArgv` 白名单、死信、尺寸淘汰、写超时都是踩过坑换来的（见 `src/responses-store.js:17-28` 的注释），另建一份等于把这些坑再踩一遍。

原稿三条并发论断里，前两条成立（`INSERT OR REPLACE` 会覆盖未过期占用；先读后改 JSON 数组无法原子消费确认），第三条「分布式锁」不成立（§3.2 第 2 条）。

### 4.4 协议统一

原稿的判断：三条协议差异大，下沉到通用中间件。

仓库事实：差异不是「三条各有一套」，而是**只有一条有判定**。`/v1/responses` 接了 `createTurnController`；Chat 与 Anthropic 走 `src/api-runtime.js`，那里没有回合判定、没有发布闸门，`arbitration.calls` 直接写进响应（`:1198-1205`）。同时三条协议的**上游是同一个**（单端点 Chat SSE），所以「归一化」的对象应是上游文档，不是三份前端形状。

结论：**方向对，命名与顺序要改**。原稿的「中间件 + 三协议适配」会把判定塞进所有协议都能调用的位置，而现在恰恰要先回答「Chat/Anthropic 该不该有闸门」——这是产品决定，不是重构决定。`REPAIR-PLAN-turn-boundary-20261206.md` 第四步把它列为独立项，`docs/architecture.md` §6 阶段 3–4 也排了更稳的顺序。

### 4.5 灰度与观测

原稿的判断：Prometheus + 结构化日志 + `trace_id`。

仓库事实：观测是 `src/log.js`（文本日志）+ `src/stats.js`（聚合）+ `/api/stats`（管理页）；现有 `scope` / `conversationKey` / `responseId` 是关联线索，不足以证明恢复时的主体隔离，其中「`responseId` 对同一会话的不同请求不同」这条原稿说对了。`REPAIR-PLAN-turn-boundary-20261206.md` 第四步第 3 条已经要求「拒绝原因、无进展、宽限、被扣留、实际发布、收到回执等独立统计」，并要求「只记录结构化和匿名关联标识」——与原稿「不存用户原文」一致。

结论：**指标方向可采纳，载体应换成现有 `/api/stats`**。引入 `prom-client` 会成为本项目第一条运行时监控依赖，并不违反零前端依赖，但当前不必新增维护成本，而 Prometheus 服务发现还需要本项目没有的部署故事。

## 5. 与项目更改的贴合性

### 5.1 对照 `docs/architecture.md` §6 路线表

| 阶段 | 目标 | 状态 | 与本议题的关系 |
| --- | --- | --- | --- |
| 1 | `turn-state.js` → `src/turn/` | ✅ | **直接**：台账本体在这里，持久化要动的是 `ledger.ts` |
| 2 | `api-responses.js` 拆叶子模块 | 🟡 | 间接：判定消费点仍在执行器里 |
| 2b | `round-executor` / `live-stream` / `cancellation` / `finalize` | 计划 | 间接：闸门改造会与它抢同一段代码 |
| 3 | `api-runtime.js` 抽 Request 生命周期 | 计划 | 间接：Chat/Anthropic 要接判定，必须先有这一层 |
| 4 | `continuation-retry` / `continuation-nudge` 收敛为措辞否决 | 计划 | **间接但耦合**：nudge 是声明格式的唯一教学来源，合流前要把教学职责抽出去 |
| 5 | `pool.js` → `accounts/` | ✅ | 无 |
| 6 | `admin.js` 拆分 | ✅ | 无 |
| 7 | `tool-calls.js`、`responses-store.js` 收口 | 计划 | **直接**：优先复用已有 Worker 和生命周期 |
| 8 | 发布形态 `dist/` | ✅ | 无（但持久化若新增运行期资源，必须能被 build 复制进 `dist/`） |

一句话：**方案 B 的存储部分应挂到阶段 7 上，而不是另开一条并行路线**；阶段 1 的 `ledger.ts` 是它的输入契约。

### 5.2 与修复计划、复核结论的定位

`REPAIR-PLAN-turn-boundary-20261206.md:74` 写得很直接：「持久化与控制工具按独立实验评审，**不作为这次修复的前置条件**」。`REVIEW-turn-boundary-ledger-20261206.md` 的 A5 项同样是「持久化另立目标。重启后不能假定已获确认或工具尚未执行」。

这与本文结论一致，并给出三条硬约束：

1. 持久化不能用来「修」当前合入阻塞项——那些是台账语义问题（同一份工具结果同时代表回执、进展和完成），不是存储问题；
2. 首次落盘必须是**影子写**：内存台账继续做唯一权威，落盘失败只 `warn`并计数，不改变业务判定；
3. 恢复语义必须显式声明，不能靠「读回来就行」——见 §5.4 第 3 条。

### 5.3 与 `responses-store` 的重叠区

| 能力 | `responses-store` 已有 | 原稿设想或待补能力 | 处置 |
| --- | --- | --- | --- |
| 引擎与连接 | Worker + `node:sqlite` + WAL/FULL/`busy_timeout` | 主线程同步 `better-sqlite3` | 复用 |
| 失败语义 | `{ok:false}`，取消才尝试死信 | 影子可降级，权威预留不可降级 | 分开处理 |
| 淘汰 | 24h / 256 条 / 32MiB | TTL 30min + 第二个定时清理 | 只复用清理触发器，按引用和重放窗口另定保留规则 |
| 对象 | 响应快照（response id） | 回合 / 选择点 / 绑定 | 新增，但同库同 Worker |
| 并发 | 队列串行 + 写超时 | 分布式锁 | 短事务与版本条件更新，不建锁表 |
| 内容最小化 | 正文按槽截断、超 8MiB 拒存 | 「默认不存用户原文」 | 截断不等于脱敏；新增台账单独投影 |

### 5.4 与 `AGENTS.md` 不可破坏语义的冲突

1. **§3 规则 1（域模块只从 `index.ts` 引用）**：原稿的 `turn-middleware.js` / `turn-state-v2.js` 并列在 `src/` 下，会绕开 `src/turn/index.ts`。仅领域状态与投影规则进入 `src/turn/`，存储 I/O 留在阶段 7 的 store，并同步 `test/api/turn-architecture.test.mjs`。
2. **§4.9（判定不得做 I/O）**：原稿把 `recordDispatch` / `registerChoice` / `checkpoint` 写进 `decideTurn`，直接违反。仓库的形状是「判定纯函数 + 控制器提交」。
3. **§4.12（新增状态字段必须写清初始化、更新时机、过期/清理、恢复语义）**：原稿的 DDL 有列、代码不写（K19）。这条必须正面回答，尤其是「重启后哪些字段可信」：现状是 `progressCredited` 为空集而 `dispatched` 被客户端回执重建（`src/turn/ledger.ts:260` 对 `:270`），重启后旧结果会被当成「新进展」，`noProgress` 归零——**持久化若照抄这个形状，等于把预算重置能力写进磁盘**。
4. **§4.10（统一发布检查）**：`allowedCalls` 是目标形式，目前允许过渡字段。落地前不能声称「发布已经白名单化」。
5. **§4.11（四种身份分开）**：K20 的 `dispatched` 混用是现役违规，必须先修，否则持久化会把它固化成磁盘格式。

## 6. 裁剪后的可执行子集

**范围：只改 Responses 的 HTTP（JSON/SSE）和 WS。** S1、S2 是[主修复计划](REPAIR-PLAN-turn-boundary-20261206.md)的实现切片，不另造第二套判定。S4 最小计数先行；S1 → S2 → 内存版验收 → S3a 影子验证 → S3b 有条件恢复。S3 不阻塞内存修复，控制工具和跨协议统一均不在此范围。下文是目标契约，不是现有功能；`src/turn/` 仍只依赖域内模块，I/O 由运行时调用 store 完成。

### S1 身份与进展分开提交（可以开始）

1. **绑定请求链。** `controller.begin` 接收当前 `responseId` 和父 ID，运行时传入 HTTP/WS 的可信主体与会话范围。父绑定只读，当前 ID 另建绑定，包含会话、回合、分支及父版本。仅回执继承原回合；新用户消息开新回合但保留未决选择。不能只用首句哈希、输入长度或空 scope 恢复授权。读绑定先查过期；`prune/clear` 同步清理索引。覆盖 R4、双分支、同首句不同会话、WS 重连及无父快照场景。
2. **拆分身份。** `call_id` 仅配对回执；`stepId` 随已登记步骤稳定；逻辑动作按工具名与完整 `canonical(input)` 比较，含 `text/message`，不得继续用原始 JSON 键序。一次确认的去重键含主体、会话、选择点版本和授权槽；子分支共享同一消费记录。普通步骤按步骤与尝试编号区分。换 ID、换键序、重放同一确认不重复发布；新授权、独立步骤和有预算的合法重试不因同参数被永久拦住。
3. **进展单独判定。** `progress.ts` 区分收到、失败、未知、可验证进展与完成。仅新且匹配的结果可推进对应步骤；未知、重复、无匹配和失败均不能按数量推进或刷新额度。缺少够用的证据时不猜成功，也不能仅匹配 `ERROR`。`budget.ts` 同时约束每步救援和整个回合的自动推进，含模型主动重复调用和客户端宽限；重放不重复扣费、不重新赠送额度。按主计划冻结上限与耗尽文案后再启用，耗尽可解释、可恢复。本切片的取值：每步最多 1 次无进展救援（主计划已冻结）；跨请求总自动轮数暂定 **8**（`MAX_AUTO_ROUNDS`，超限走耗尽文案且客户端再次自动请求仍保持阻塞），这是**实验值不是校准结果**，见 §7 最后一行。

**验收**：R1 在夹具主动停止前自行收敛；R2 失败后有界重试或解释，不把进度句当完成。另测同批重复 ID、等长不同结果、多工具一步、四步顺利完成、失败后换策略成功。新增回归放 `test/api/*.test.mjs`；纯身份迁移与预算策略分提交，不能改弱已有正例。

### S2 单一发布闸门（依赖 S1 的身份契约）

`TurnDecision.allowedCalls` 从可选改为必填的本批签名列表。每次判定默认 `[]`；边界遇缺失、无效或无法对应本批候选的列表，扣留并记原因。仅 `dispatch` 能给出非空列表。与 `docs/architecture.md` §2.1 现行 `finish` 可携带调用的语义不同，切换时同步更新类型、文档、过滤器和测试。不要只改默认值。

| 输入 | 唯一允许的结果 |
| --- | --- |
| 取消、超时、等待、未确认、重复请求、`tool_choice:none` | 零新调用；取消后不再采样，`none` 不发宽限 |
| `final` 与调用同批 | 扣留并说明冲突；完成措辞只否决零调用救援，不替代调用核验 |
| 正常首轮工具调用（含无声明） | 通过协议和回合检查后显式 `dispatch`，保持并行顺序及允许的数量 |
| 单项确认，混入其他调用或同一动作两次 | 只预留并发布匹配的一项；签名按次数消费，不用 `includes` 放行所有副本 |
| 普通 `length` / 残缺 DSML | 前者保留 `incomplete`，后者单独按有界策略判定，不发布残缺调用 |

**一处必须在切换前定掉的冲突**：现行 `decision.ts:129` 的 `declared_final` 与 `:132-136` 的 `denied_tripwire` 都以 `finish` 返回，且当前都会发布本批调用；`:134` 的注释明确记着「措辞没有权力丢弃模型已经做出的动作」（踩过：正文命中完成措辞，把 reasoning 通道解析出的 function_call 一起清空）。若按上表把 `finish` 一律压成 `[]`，`denied_tripwire` 会重新吞掉真实调用。所以规则应写成「每个动作都显式给出本批允许发布的列表」，而不是「只有 `dispatch` 能给非空」：`denied_tripwire` 的列表等于本批全部调用；`declared_final` 与调用同批时为空并说明冲突（与[主修复计划](REPAIR-PLAN-turn-boundary-20261206.md)第三步「`final` 与调用冲突时说明冲突」一致）。二者差别不在动作名，在闸门理由。

**提交点**：控制器在同一同步步骤复核最新版本、消费确认并预留，不在检查与预留间 `await`。运行时只向编码、存储和重放路径交付过滤后结果，不自行改判。取消在交付前再检查；无法确认是否已送达时保留“结果未知”，不自动重发。预留不是执行成功。多进程权威预留另见 S3b。

**验收与回退**：原 M2/M3/N3/Q3/Q4/P 及首轮合法调用必须保持；补空列表、同父并发、重放超过 16 请求、断流与取消。验证 JSON/SSE/WS、存储与重放一致。先只比较新旧判定，不双发；切换后异常暂停受影响分支，保留已消费记录。不得用开关静默降级到旧的缺省放行。

### S3 持久化实验（阶段 7；当前不启用）

**S3a 影子验证**：默认关闭，显式试点；`responsesPersistence=false` 或未明确 `store:true` 不写新台账，不能借取消死信绕过。仅内存版做业务决定；经现有 Worker 提交有版本的最小快照，独立读回比对版本、未决状态、预算和去重结果，不向请求路径恢复、不再次执行或发布。队列限长，低优先级，饱和跳过并计数；影子失败仅告警，不拖延正常响应与取消持久化。测试重启后**离线读回投影**，不是线上恢复。影子有缺口的旧会话不得直接升级为权威记录。

| 逻辑记录（均有作用域、格式版本和毫秒时间） | 初始化与更新 | 过期和恢复规则 |
| --- | --- | --- |
| 回合版本 | 新回合版本 0，写入步骤 ID/状态、已计入回执摘要、每步及总预算、宽限、父版本；每次提交递增 | 按最后有效更新计算 TTL；保留分支引用的版本，不能拿最新版本覆盖旧父。旧回执重放不重置预算 |
| 选择与消费 | 初始未确认；记录展示版本、动作摘要、确认槽和预留状态，预留后只向已知结果或未知推进 | 等待按开启时间过期，过期不授予；消费标记至少覆盖可重放窗口。只存摘要不能还原参数，需重新展示并确认，不从摘要自动执行 |
| 响应绑定 | 当前响应 ID 首次绑定不可覆盖，指向同范围的回合版本，父 ID 可空；不要求存在选择点 | 绑定与可回查快照协调回收；缺父、过期、版本不支持或范围不匹配均不得恢复旧授权 |

不直接序列化 Map/Set，不保存正文、步骤原文、原始 `callSignature` 或完整参数。使用显式字段投影与版本化摘要；不能保证稳定主体、摘要可比性或回执映射的会话不入恢复试点。复用清理触发器，不复用响应快照的淘汰语义；活动状态、父版本与消费标记不得被静默提前淘汰。未确定容量与最大重放窗口前不得启用 S3b。

**S3b 权威恢复**：独立评审，仅新会话固定分组。单个 Worker 操作内短事务校验父版本，按共享确认槽条件更新（受影响行数必须为 1），写入新版本和绑定后再允许发布；响应快照另写时必须区分“已预留、未交付、结果未知”。两个连接竞争只允许一个成功。超时不代表回滚，按操作 ID 查证；无法查证则阻塞，不用内存重试。恢复只继承可证明的约束，不能证明有效的确认必须重新取得。停用时先停止新分组，旧会话排空或重新确认，见[迁移策略](MIGRATION-STRATEGY.md)。

**S3b 最小运行时接线（计划，当前未实现）**：S3b 不能在 `api-responses.js` 里直接调用 `reserveTurnSlot` 后继续编码。必须先增加一个由 `turn/controller.ts` 暴露的准入边界（建议命名 `admitDispatch` / `TurnAdmission`），让“内存投影、权威事务、发布后回执”保持同一顺序：

1. **请求开始恢复**：当显式试点开关命中时，先按 `previous_response_id + scope` 读取持久化绑定和检查点；严格校验范围、父版本、TTL 与 schema 版本。可恢复的只是已经写入数据库的约束和待确认选择点；父快照缺失、过期、scope 不匹配或字段无法证明时，返回 `recovery_blocked`，不猜测授权，也不自动执行。
2. **判定后生成投影**：继续由 `turnRound.observe()` / `turnRound.decide()` 产生唯一的 `TurnDecision`。过滤 `allowedCalls` 后，如果没有调用，只提交检查点和当前 response 绑定；如果有调用，准入层必须先计算包含本次 `noteDispatch`、选择消费、预算和版本的**候选下一状态**，不能先改真实内存再等数据库结果。
3. **发布前原子提交**：以当前持久化版本作为 `expectedVersion`，用稳定的 `operationId`（同一 response 重试必须复用）和稳定 `slot`（选择点版本 + 动作位置）调用一次 `commitTurnAuthorization`。该事务同时写检查点、response binding 和 reservation；只有 `ok:true` 或同操作号的 `replayed:true` 才能提交候选状态并进入 SSE/JSON/WS 编码。`version_conflict`、`slot_consumed`、`turn_missing` 等确定性拒绝一律零发布；`unknown` 先查 `verifyOperation`，查不清就 `recovery_blocked`。
4. **发布后回执**：编码并确认响应确实交付后调用 `markDelivery({ state: 'delivered' })`。发布前进程中断保留 `reserved`，不能当作已执行；发布后到回执前中断标记 `unknown`，恢复端只能查证，不能自动重发。`markDelivery` 失败也必须转为未知状态，不能让客户端看到“已确认”却在库里保留可重放槽位。
5. **灰度与停用**：默认关闭，只允许新会话固定分组进入；影子记录不得直接升级为权威记录。停用先停止新分组，再等待 `reserved` 排空或要求用户重新确认；`reserved` 不得因普通响应 TTL 被删除。

**接线验收**：新增 `turn-admission-runtime`（正常、重复 operation、版本冲突、提交前中断、提交后发布前中断、发布后回执前中断、`unknown` 阻塞、scope 不匹配、进程重启恢复）用例；测试必须证明同一请求在 SSE、JSON、WS 三种交付路径都只经过一个准入点。未有这些用例前，S3b 仍只能称为“存储安全内核”。

**准入**：先提交可执行迁移和重复初始化、外键检查、回滚、清理、并发、三处中断（§3.3）及磁盘失败测试；在部署同类磁盘对比关闭/影子/恢复三组请求延迟、排队、取消持久化失败率和数据库增长。上线阈值须在试点前确定。未验证不启用。

**落地状态（2026-12-27，实测口径；下方旧行号只作历史基线）**

已完成：

- **可执行的版本化迁移**（`schema_migrations`，当前版本 4）：所有建表与建索引均 `IF NOT EXISTS`；重复初始化三次版本与台账稳定；
  迁移中途失败按 SAVEPOINT 回滚当前步、已完成步骤照常提交；并发迁移已串行化（整段一个 `BEGIN IMMEDIATE`）并有界重试
  （10/20/40ms，预算取 `writeTimeoutMs`）；真实盘 ext4 上两 store 同时 `migrate()` 连跑 4 组 ×5 轮全过（修前同脚本 4/5 红）。
- **两处数据库缺陷已修**：审计流水**不再有外键**（append-only 诊断数据，键是会话不是回合；原稿的 mismatch 就来自把 `conversationKey`
  写进指向 `turn_checkpoint.id` 的列）；`PRAGMA foreign_keys = ON` 显式打开并在启动时 `PRAGMA foreign_key_check` 自证，孤儿行直接拒绝起库。
- **S3a 影子写入已实现，默认关闭**：门是 `config.responsesPersistence !== false` 且请求带 `store:true`；`shadowTurnSnapshot` 同步入队、
  不 await；队列限长 64、饱和丢弃并计数；失败只 `warn`。投影只有 9 个字段（身份 + 版本 + 状态 + 三个 FNV-1a 摘要 + 预算 + 时间），
  正文、工具参数、原始 `callSignature` 一律不进。实测开启影子的端到端延迟中位数增量 **+0.79ms**。
- **三处中断与磁盘失败已有用例**（`turn-fault-admission` 6 条）：提交前中断后库里没有半条；提交后发布前中断能读回快照但**读不出“已发布”**；
  发布后回执前中断表现为「已发布、结果未知」——表里没有 result 列、公开面没有重发入口。
- **S3b 的安全内核已实现（仅存储层，未接线）**：`reserveTurnSlot` 在单事务内校验父版本、靠 `(turn_key, choice_id, slot)` 唯一索引裁决槽位、
  `INSERT` 与 `UPDATE` 两条都断言 `changes === 1`；同一 `operationId` 重发返回 `replayed` 且版本不再 +1；`verifyOperation` 三态
  （`applied`/`absent`/`unknown`）与 `delivery_state` 三态（`reserved`/`delivered`/`unknown`）。真实盘两连接竞争 5 轮，每轮恰好一个成功。

**未完成，因此 S3b 现在不具备开启条件**（状态已随 P5–P7 更新，2026-12-27）：

1. **仍没有生产调用点**：`turn_checkpoint` / `response_binding` / `turn_reservation` 的 API 和测试存在，但 `src/turn/ledger.ts` 仍是内存驱动，运行时没有恢复、投影或准入协调器。不能把存储 API 的存在写成“已持久化”。
2. **发布闸门仍未接线**：`allowedCalls` 只控制内存过滤；没有调用点在 `result.calls` 编码前完成检查点、绑定和 reservation 的原子提交。直接在现有 `noteDispatch` 后补数据库写会产生版本错位，因此必须先实现上面的准入边界。
3. **消费标记保留期已实现**：只删 `delivered` / `unknown` 且超期的行，**`reserved` 任何年龄都不删**（删掉等于重开确认槽）；
   默认 30 分钟、可注入。剩一项未定：重放窗口的实际长度（谁能重放、重放多久），所以「覆盖可重放窗口」仍只是参数化而非已证明。
4. **阻塞策略仍无人执行**：`verifyOperation` 返回 `unknown` 时要求调用方阻塞，当前没有调用方；也没有发布后 `markDelivery('delivered'/'unknown')` 的生产回执。
5. **部署测量已补一半**：A/B/C 三组实测见下表；但那是**单进程、顺序 60 请求**，没有 >2 并发的分位数，
   也没有磁盘失败与三处中断在 C 形态下的复跑。

**三组实测（2026-12-13，`/dev/nvme0n1p2 ext4` 88% 占用，60 请求 + 5 预热，同机同夹具）**

| 组 | 含义 | p50 | p95 | p99 | 相对 A 的 p95 增量 |
| --- | --- | --- | --- | --- | --- |
| A | 关闭（不写新台账） | 3.829ms | 4.259ms | 4.979ms | — |
| B | 影子（S3a，异步队列） | 4.925ms | 5.694ms | 7.770ms | **+1.435ms**（重复跑 1.35–2.58ms） |
| C | 恢复形态（三次同步落盘后再放行） | 9.102ms | 10.502ms | 12.396ms | **+6.244ms**（重复跑 6.20–7.38ms） |

附加指标：队列峰值 A 0 / B 1 / C 1，`dropped` 三组均为 0；取消持久化失败 0/10（B、C 各 10 次持久化全成功）；
库增长 A 139,264B → B 229,376B（+1.50KB/请求）→ C 278,528B（+2.32KB/请求）。
C 的单次提交可从 p50 交叉验证：(9.102−4.925)/3 ≈ 1.39ms/次，与 §8.5 的 1.305ms 同量级。

**阈值建议（建议，不是既有阈值；已于 P8/P9 更正一次）**：B 的准入建议是 p95 增量 ≤5ms、p99 ≤20ms、`dropped=0`、取消失败 0/10、库增长 ≤2KB/请求——
**单连接**实测全部满足。C 的延迟项（原建议 p95 ≤10ms、p99 ≤30ms）在单连接顺序 60 请求下也通过。

**但那个 ≤10ms 阈值是错的，此处更正**：它来自单连接顺序测量，而真实部署是多连接并发。在部署盘上按连接数实测
「一个请求带一次同步提交」的 p95（`store:true` 的既有快照落盘路径，与 S3a 无关）：

| 并发连接 | p95 | 相对单连接 |
| --- | --- | --- |
| 1 | 5.9ms | — |
| 2 | 24–27ms | ×4.5 |
| 4 | 56–82ms | ×11 |

把三次写合并成一个事务（P9）确实改善了中位数与 p99（4 连接 p50 9.6→7.6ms、p99 447→339ms），
但**p95 没有改善**（合并后 4 连接实测 p95 104ms，合并前 71–88ms，落在同一噪声带内）。

**根因（2026-12-13 实测，推翻了此前“SQLite 单写者排队”的解释）**：把测量逐层剥离后，
4 连接 p95 的百毫秒级尾延迟既不在应用逻辑、也不在提交次数，而在 **`PRAGMA synchronous=FULL` 在 ext4 上的 fsync 尖峰**。
同一 workload（4 进程 × 200 次提交，`journal_mode=WAL`、`busy_timeout=5000`、单条 INSERT）只改这一个 pragma：

| `synchronous` | 墙钟 | 超过 100ms 的提交数 | 各进程 max |
| --- | --- | --- | --- |
| `FULL` | **1537ms** | **4 / 800** | 9.1 / **933** / 333 / **1231ms** |
| `NORMAL` | **61ms** | **0 / 800** | 1.7 / 3.2 / 3.2 / 18.4ms |

两种设置下 **p50 都是 1.2–1.4ms**（提交本身很快），但 `FULL` 每 800 次提交会有约 4 次落在 100ms–1.2s 的尖峰里，
p95 恰好落在尖峰附近，于是被少数离群值整体抬高。改用 `wal_autocheckpoint=0` 或 `=8192` 都消不掉（三组设置各 3 次离群、max 都在 933ms 附近），
这进一步排除了“checkpoint 抖动”这个候选。

**这改变了 C 的结论性质**：它不再是“写入模型太重”，而是「**同步提交的尾部在此设备上不可预测**」。
因此 C 形态在 4 连接下 p95 约 70–104ms、不可接线；而 B 的尾延迟同样来自 `store:true` 那一次既有快照提交
（影子写入本身是异步的），所以那部分是**现役形态成本**，不是 S3a 引入的。

两个可行方向（都是设计决策，需在接线前定）：

1. **按动作风险分级**：只在有副作用的调用上做同步权威写（`synchronous=FULL`），普通回合走影子。
   代价是少数请求吃到百毫秒级尾延迟，收益是“一个确认只执行一次”只在高风险动作上承诺。
2. **换同步级别并接受语义弱化**：`synchronous=NORMAL` 下 WAL 在掉电后可能丢失最近若干已提交事务。
   对回合台账/可重放的确认记录是否可接受，取决于「丢一次确认」与「重放一次动作」哪个危害更大——
   这不是仓库内能测出来的，需要产品判断。

边界：以上全部是**单机、单库、4 进程、200 次提交**的测量。真实部署的并发基数、磁盘水位（当前 88%）与后台负载都会改变尖峰频率；
`p95` 在尖峰稀少时本身不稳定，上线前应按「尖峰率 × 峰值」设阈值，而不是只看单一分位数。

**注意 C 的含义**：C 是「恢复形态」——在请求路径上同步做权威写入，用来测成本。它**不是**权威恢复，
ledger 仍由内存驱动，`turnKey` 是合成值。任何把 C 的数字读成「权威恢复已开启」的结论都是错的。

启动期风险已处理：`openDatabase` 现在用独立的启动预算（`max(busyTimeoutMs, 5000)`，指数退避 + 抖动、有界），
与请求路径的 `writeTimeoutMs` 分开。两个新 store 同时首启在真实盘连跑 5 轮全过。但要说清一条：
**这条修复在本机的自然并发下无法被证伪**——70ms 预算下自然 5 轮也能过，只有加 200ms 外部锁或把重试置空才复现失败。
所以它是「在 200ms 争用窗口下确实必要」，不是「已证明自然场景下必要」。

### S4 观测先于放量

`src/stats.js:147–179` 目前只累加 `cut/retried/rescued`；`rescued` 在过滤前计数，不等于已发布。保留旧口径，新增候选、扣留、预留、实际写出、匹配回执、已验证进展、阻塞、宽限、影子丢弃和版本冲突；按调用或事件计数，拒绝原因用有限枚举。`/api/stats` 及管理页兼容旧快照，禁止记录正文、参数和原始身份。至少测“候选 1、扣留 1、写出 0”和“写出 1、重放回执两次只计 1”，经过落盘和重载后仍一致。

### 合入与放量分开验收

独立切片可以合入测试分支，要求 `npm test`、关联反例及既有边界回放通过，未覆盖项不得新增退化。对外宣称解决回合问题前，主计划 R1–R9 必须逐项结案，包括独立的 R5 流式过滤和 R8 开关约定；若 R8 未采纳先记录产品决定，不把预期失败算作通过。离线通过不等于真实模型可靠率。发布包涉及 Worker 或新资源时另跑 `npm run test:package`。

## 7. 仍需真机或目标环境才能定论

| 问题 | 为什么现在不能定论 | 验证方法 |
| --- | --- | --- |
| 上游是否真的没有 `phase` 或等价字段 | 现有证据只到「仓库不读它」，没到「上游不发它」 | 分模型与版本检查脱敏字段集合；未观察到不等于永不存在 |
| 目标盘上的事务成本与锁行为 | **已实测（本次）**：`~/.workbuddy-bridge` 在 `/dev/nvme0n1p2 ext4`（92% 占用）。单进程 2000 次 WAL + `synchronous=FULL` + `busy_timeout=2000` 事务：p50 **1.305ms** / p95 **1.529ms** / p99 **1.684ms** / max 6.93ms；`/tmp`（tmpfs）同条件 p50 仅 0.011ms，**相差约 120 倍**。两进程并发各 300 次：`error.code` 为空、锁等待被 busy_timeout 吸收，p95 仍 1.37ms，但尾延迟出现 **430ms** 尖峰。**结论：单次提交 1–2ms 可用，但同步提交嵌进请求路径会吃掉一截流式预算，影子写入必须走低优先级队列**；剩一项未取得——并发 >2 时的分位数与 `SQLITE_BUSY` 比例 |
| 客户端会不会执行未知工具 | Responses 有用例拦住；Anthropic/Chat 没有（`anthropic-http` 无 tool_use 块数断言，`openai.test.mjs:1086-1090` 只查下标 `[0]`） | 三条协议各造一次「多出一个调用」的请求，看客户端行为 |
| 注入工具的调用率 | `.wbproof/model-reliability-test.mjs` 测的是 Anthropic SDK 直连，不是部署路径，且自述「不能给出上线结论」 | 在真实部署路径上按协议采样，报告调用率与误触发率 |
| 纯文本失败回执判不出失败（`replay-turn-progress` 的 R2 行仍是 GAP） | 三条协议都没有结构化的「工具成功/失败」位：Anthropic 的 `is_error` 在 `src/protocols/anthropic.js:161` 就被压成 `[tool_error]` 文本，Responses/Chat 的回执只有 `output` 文本；而 §6 S1 禁止按文本判失败，于是「失败只写在文本里」的回执被判 `received` 并完成该步骤 | 让客户端/工具在回执里带结构化失败标记（`is_error` / `{ok:false}`）后再验识别率；在此之前由每步救援上限兜底（同一步最多 2 次发布 + 四要素说明），R2 只能验到「有界 + 解释」，验不到「识别失败」 |
| 跨请求总自动轮数该设多少（当前取 8，`MAX_AUTO_ROUNDS`） | 主计划只说「值由正常长任务基线校准」，本环境拿不到基线；8 是**先跑起来的实验值**，不是校准结果 | 真机采样「单个请求被桥接自动续跑的轮数」分布与上限命中率；若正常长任务在 8 轮被拦住，按 12/16 重测后收紧；命中后要能看到用户恢复率 |

## 8. 风险与已路由的处理

| 风险 | 处置 |
| --- | --- |
| 原稿示例被当成可复制代码 | §2 标 K1–K3；§3.2 记录「不可执行」而非「写错」 |
| 影子写被当成「已持久化」对外承诺 | §6 S3a 默认关闭，仅离线比对；S3b 单独准入 |
| 重启后预算被重置（现役形状） | §5.4 第 3 条，S3 验收必须覆盖 |
| 在 Chat/Anthropic 上静默加闸门 | §4.4 明确这是产品决定，不由本方案代答 |
| 未经证实的「100%」指标进入验收 | §2 K20 否决，§1.2 放弃 |
| 与阶段 7 抢同一段代码 | §5.1 / §5.3 指定优先落点，S3 前置依赖写清 |
| `test/api/slow-reader.test.mjs` 的 `peakRssBytes < 160MB` 断言**不稳定**（同一份代码、同一条命令：连跑 5 次全红，实测 178.5–182.0 MB；之后又连跑 4 次全绿） | **我先前的判断是错的，此处更正**：我一度写成「迁移把基线抬高约 30MB，不是抖动」，后续复测推翻了它——同一工作树、只改过文档与迁移代码（迁移代码不参与该测试的流式路径），它从 5 连红变成 4 连绿。可复现的结论只有一条：**这条断言对宿主内存压力敏感，不能当合并门禁，也不能据此判定迁移引入回归**。实测 `node test/api/run.mjs` 现在 **44 个文件 exit 0**（含它）。处置：用例保留（它仍是唯一能拦流式背压泄漏的用例），但「它红」只作为需要隔离复测的信号；若持续红，按 §7 的方式单独测量再定位 |
| 迁移收口（stage 7）需要重估这条 RSS 预算 | 阈值 160MB 的来历没有记录在仓库里（无注释说明基线怎么选的）。若后续它反复在 170–185MB 之间摆动，说明阈值与运行环境不匹配，应按「隔离 + 三次取中位数」重新定，并在注释里写清测量方法与机器规格；**不得为了让门禁变绿而直接调大而不说明** |

---

## 附：v1 评审摘要（2026-12-12 首版，结论已被上文取代）

### 可采用的设计与阻断项

| 设计 | 原稿问题 | 实施约束 |
| --- | --- | --- |
| 共用回合决策 | §2.2 遇业务调用直接 `dispatch_business`，同批 `yield_choice` 被忽略。`progress` 和 `default_continue` 可能反复续跑 | 先检查整批冲突和未决选择。任何业务调用必须经过确认、去重和预算检查。缺失信号默认单次交付。控制工具不得出现在客户端调用列表 |
| 模型结构化声明 | `phase` 是否能从实际上游取得尚未验证。原稿假设模型总能正确调用私有工具，且 `report_progress` 能证明已完成 | 仅作为建议。不能授予权限、解除等待、自动补充额度或让未确认步骤完成。工具重名、指定工具、`none`、无工具、畸形声明均需兼容。定义内部控制调用与结果如何在历史中配对 |
| 检查点 | §1.1 允许同会话多个回合，却把非唯一 `turn_checkpoint.conversation_key` 用作父键。`response_binding` 还依赖可选的选择点 | 建独立会话父表，回合引用会话，响应引用回合，选择点引用会话和所属分支。没有选择点也能保存响应。只给回合表的会话列加 UNIQUE 会破坏多回合 |
| 并发提交 | `INSERT OR REPLACE` 可以覆盖未过期占用。先读后改 JSON 数组无法原子消费确认。`_merge` 未完整保存预算与已完成步骤，`registerChoice` 未保存动作绑定 | 单机优先复用现有 `node:sqlite` worker 模式，短事务内检查状态版本、唯一预留授权、扣预算、写响应绑定。提交后发布，结果未知不自动重发。不得在上游请求期间持有写事务 |
| 灰度与观测 | `responseId` 对同一会话的不同请求不同，无法单独做身份隔离。SQLite WAL 没有多机协调能力 | 限定同机本地盘。以稳定的主体、会话、父版本隔离。默认不存用户原文、完整参数或模型正文。`store:false` 默认不新增内容持久化，另行说明最小元数据及保留期 |

### 数据库验证

已在 Node.js v24.19.0 内存库执行原稿第一段 SQL 并开启外键。建表成功，插入选择点报 `foreign key mismatch`，插入不含选择点的普通响应报 `FOREIGN KEY constraint failed`。可在仓库根目录复核，命令不会写入业务数据库。

```sh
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
]) {
  try { db.exec(sql); console.log('inserted'); } catch (e) { console.log(e.message); }
}
db.close();
JS
```

后续验证需要覆盖无选择点响应、同会话多回合、分支重放、选择点过期、重复初始化、事务回滚与 `PRAGMA foreign_key_check`。时间统一为毫秒整数，显式设置 `busy_timeout`。两个独立连接竞争同一确认时只允许一个预留成功。分别在提交前、提交后发布前、发布后回执前中断并验证恢复。

### 实施决策

1. 先在内存实现上使两套回放全部通过。以同一输入序列验证新旧状态差异，尤其关注跨请求预算和选择点。禁止拿模型声明正确率替代等待期间零发布的验收。
2. 持久化按[迁移方案](MIGRATION-STRATEGY.md)仅做影子写入。保留一份权威决定。性能用真实事务和目标磁盘测量，另测事件循环延迟。现有 `.wbproof` 脚本不能作为放量条件。
3. 控制工具在目标 WorkBuddy 上游做单独的兼容实验。先确认可用模型、工具目录、回执配对和实际客户端行为，再决定是否移除旧载体。任何客户端都无须依赖尚未实现的私有 API。

---

<details>
<summary>2026-12-06 原稿存档（已被上文取代，示例和命令未经验证）</summary>

# 方案 B 完整实施规划 - 治本重构

> 借鉴 OpenAI Responses / Cline / LangGraph 的成熟模式
> 状态：从内存正则 → 结构化持久化 → 完全可观测

---

## 一、全景架构设计

### 1.1 现状 vs 目标

```
现状（fix/turn-boundary-ledger）
├── 状态载体：HTML 注释 <!--wb-turn {...}-->
├── 判定方式：启发式正则 + 字符串匹配
├── 存储方式：内存 Map（进程重启丢失）
├── 客户端适配：三条协议差异大（Chat/Anthropic/Responses）
├── 可观测性：单行诊断日志
└── 安全隔离：weak（TTL + conversationKey 哈希冲突）

目标（方案 B）
├── 状态信号：✅ 结构化字段（phase / 控制工具）
├── 判定方式：✅ 模型必须结构化声明（工具 schema）
├── 存储方式：✅ SQLite Checkpointer（可恢复）
├── 客户端适配：✅ 统一协议（三条路统一语义）
├── 可观测性：✅ 结构化日志 + Prometheus 指标 + trace_id
└── 安全隔离：✅ 强隔离（responseId-based，支持分布式）
```

### 1.2 核心改进点

| 改进 | 实现方式 | 收益 |
|:---|:---|:---|
| **状态信号** | `phase: "commentary"\|"final_answer"` + 控制工具 | 协议原生，模型无歧义 |
| **模型可靠性** | 结构化工具代替正则 | 100% 防止误杀和绕过 |
| **持久化** | SQLite Checkpointer（模型 → LangGraph） | 进程重启/多机部署可恢复 |
| **安全隔离** | responseId-based 分布式锁 | 多客户端/多进程无污染 |
| **可观测性** | structured log + trace + metrics | 生产级监控和故障诊断 |
| **客户端集成** | 统一状态机（三条协议合一） | -40% 客户端逻辑 |

---

## 二、分阶段实施计划

### 总耗时：4-6 周

```
阶段 1: 核心持久化 (1 周)
  ├─ SQLite schema 设计 & Checkpointer 实现
  ├─ turn-ledger 迁移到持久化存储
  └─ 分布式锁与并发控制

阶段 2: 结构化信号 (1-1.5 周)
  ├─ 新增控制工具（__wb_yield_choice / __wb_report_done）
  ├─ phase 字段集成（Responses API）
  ├─ turn-state.js 重写（结构化判定）
  └─ continuation-nudge.js 更新（教模型用新工具）

阶段 3: 协议统一 (1-1.5 周)
  ├─ 下沉 turn-state 到通用中间件
  ├─ Chat / Anthropic / Responses 统一状态机
  └─ 移除协议间差异（user:"继续" 注入等）

阶段 4: 可观测性 & 文档 (1-2 周)
  ├─ 结构化日志（JSON 格式）
  ├─ Prometheus 指标导出
  ├─ Distributed tracing（trace_id）
  ├─ 故障排查指南
  └─ API 文档更新
```

---

## 三、详细实现方案

### 阶段 1：核心持久化

#### 1.1 SQLite Schema 设计

```sql
-- 核心表：回合元数据
CREATE TABLE IF NOT EXISTS turn_checkpoint (
  id TEXT PRIMARY KEY,  -- turnKey
  conversation_key TEXT NOT NULL,
  session_scope TEXT NOT NULL,
  user_text TEXT,
  first_user_text TEXT,

  -- 状态声明
  state TEXT CHECK (state IN ('working', 'wait', 'final')),
  steps JSON,  -- [{ id, label, done }]
  pending_choice JSON,  -- { choiceId, options, actions }

  -- 计数与预算
  input_item_count INTEGER DEFAULT 0,
  completed_step_ids JSON DEFAULT '[]',  -- [step_id, ...]
  no_progress_budget_used INTEGER DEFAULT 0,

  -- 防护状态
  dispatched_sigs JSON DEFAULT '[]',  -- canonical 序列化的调用签名
  choice_gate_budget_used INTEGER DEFAULT 0,

  -- 时间戳
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  accessed_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 会话级选择点
CREATE TABLE IF NOT EXISTS conversation_choice (
  conversation_key TEXT PRIMARY KEY,
  choice_id TEXT,
  options JSON,  -- [{ option, action: { tool, args } }, ...]
  confirmed JSON,  -- [{ tool, args }, ...]  已用户确认的
  shown_message TEXT,  -- 展示给用户的完整动作清单

  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  expires_at DATETIME,  -- TTL（30 分钟）

  FOREIGN KEY (conversation_key) REFERENCES turn_checkpoint(conversation_key)
);

-- 回合历史（previous_response_id 链路）
CREATE TABLE IF NOT EXISTS response_binding (
  response_id TEXT PRIMARY KEY,
  turn_key TEXT NOT NULL,
  conversation_key TEXT NOT NULL,

  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,

  FOREIGN KEY (turn_key) REFERENCES turn_checkpoint(id),
  FOREIGN KEY (conversation_key) REFERENCES conversation_choice(conversation_key)
);

-- 防止并发冲突的分布式锁
CREATE TABLE IF NOT EXISTS turn_lock (
  lock_key TEXT PRIMARY KEY,  -- turnKey or conversationKey
  owner_id TEXT NOT NULL,  -- wsConnId / sessionId
  acquired_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  expires_at DATETIME NOT NULL,

  CONSTRAINT valid_ttl CHECK (expires_at > acquired_at)
);

-- 用于故障诊断的完整日志
CREATE TABLE IF NOT EXISTS turn_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_key TEXT NOT NULL,
  event_type TEXT NOT NULL,  -- 'state_change', 'choice_registered', 'dispatch', 'rescue', 'error'
  event_data JSON,
  timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,

  FOREIGN KEY (turn_key) REFERENCES turn_checkpoint(id)
);

-- 索引
CREATE INDEX idx_conversation_key ON turn_checkpoint(conversation_key);
CREATE INDEX idx_session_scope ON turn_checkpoint(session_scope);
CREATE INDEX idx_response_id ON response_binding(response_id);
CREATE INDEX idx_lock_expires ON turn_lock(expires_at);
CREATE INDEX idx_audit_turn ON turn_audit_log(turn_key, timestamp);
```

#### 1.2 Checkpointer 实现

```javascript
// src/turn-ledger-persistent.js
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';

export class TurnCheckpointer {
  constructor(dbPath, { cleanupIntervalMs = 60000 } = {}) {
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');  // 性能与安全平衡
    this.db.pragma('timeout = 5000');  // 锁超时

    this.ownerId = `turn-ledger:${randomUUID()}`;
    this.lockTTLMs = 30000;  // 30 秒分布式锁
    this.checkpointTTLMs = 30 * 60 * 1000;  // 30 分钟会话保留

    this._initSchema();
    this._startCleanup(cleanupIntervalMs);
  }

  _initSchema() {
    // 执行上面定义的 SQL schema
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS turn_checkpoint (
        id TEXT PRIMARY KEY,
        conversation_key TEXT NOT NULL,
        ... (所有字段)
      );
      ... (其他表)
    `);
  }

  _startCleanup(intervalMs) {
    this.cleanupTimer = setInterval(() => {
      try {
        const now = new Date();

        // 清理过期的会话选择点
        this.db.prepare(`
          DELETE FROM conversation_choice
          WHERE expires_at < ?
        `).run(now);

        // 清理过期的分布式锁
        this.db.prepare(`
          DELETE FROM turn_lock
          WHERE expires_at < ?
        `).run(now);

        // 清理超过 TTL 的回合
        const ttlBoundary = new Date(Date.now() - this.checkpointTTLMs);
        this.db.prepare(`
          DELETE FROM turn_checkpoint
          WHERE accessed_at < ? AND state = 'final'
        `).run(ttlBoundary);
      } catch (error) {
        console.warn('Checkpointer cleanup error:', error);
      }
    }, intervalMs);
    this.cleanupTimer.unref?.();
  }

  /**
   * 获取或创建回合检查点
   * @param {string} turnKey
   * @param {object} data
   * @returns {object}
   */
  checkpoint(turnKey, data = {}) {
    const transaction = this.db.transaction(() => {
      // 尝试获取分布式锁
      const lockKey = data.conversationKey || turnKey;
      this._acquireLock(lockKey);

      // 查询现有回合
      let checkpoint = this.db.prepare(`
        SELECT * FROM turn_checkpoint WHERE id = ?
      `).get(turnKey);

      if (!checkpoint) {
        // 新建回合
        checkpoint = {
          id: turnKey,
          conversation_key: data.conversationKey,
          session_scope: data.scope || '',
          user_text: data.userText || '',
          first_user_text: data.firstUserText || '',
          state: 'working',
          steps: JSON.stringify(data.steps || []),
          pending_choice: null,
          dispatched_sigs: JSON.stringify([]),
          created_at: new Date(),
          updated_at: new Date(),
        };

        this.db.prepare(`
          INSERT INTO turn_checkpoint (
            id, conversation_key, session_scope, user_text, first_user_text,
            state, steps, dispatched_sigs, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          checkpoint.id,
          checkpoint.conversation_key,
          checkpoint.session_scope,
          checkpoint.user_text,
          checkpoint.first_user_text,
          checkpoint.state,
          checkpoint.steps,
          checkpoint.dispatched_sigs,
          checkpoint.created_at,
          checkpoint.updated_at,
        );
      } else {
        // 更新 accessed_at
        this.db.prepare(`
          UPDATE turn_checkpoint SET accessed_at = ? WHERE id = ?
        `).run(new Date(), turnKey);
      }

      // 合并输入数据
      return this._merge(checkpoint, data);
    });

    try {
      return transaction();
    } finally {
      this._releaseLock(data.conversationKey || turnKey);
    }
  }

  _acquireLock(lockKey) {
    const expiresAt = new Date(Date.now() + this.lockTTLMs);
    try {
      this.db.prepare(`
        INSERT OR REPLACE INTO turn_lock (lock_key, owner_id, expires_at)
        VALUES (?, ?, ?)
      `).run(lockKey, this.ownerId, expiresAt);
    } catch (error) {
      throw new Error(`Failed to acquire lock for ${lockKey}: ${error.message}`);
    }
  }

  _releaseLock(lockKey) {
    this.db.prepare(`
      DELETE FROM turn_lock WHERE lock_key = ? AND owner_id = ?
    `).run(lockKey, this.ownerId);
  }

  _merge(checkpoint, data) {
    // 合并状态更新
    if (data.state) checkpoint.state = data.state;
    if (data.steps) checkpoint.steps = JSON.stringify(data.steps);
    if (data.pendingChoice) checkpoint.pending_choice = JSON.stringify(data.pendingChoice);

    // 更新数据库
    this.db.prepare(`
      UPDATE turn_checkpoint SET state = ?, steps = ?, pending_choice = ?, updated_at = ?
      WHERE id = ?
    `).run(
      checkpoint.state,
      checkpoint.steps,
      checkpoint.pending_choice,
      new Date(),
      checkpoint.id,
    );

    return checkpoint;
  }

  /**
   * 注册选择点
   */
  registerChoice(conversationKey, choiceData) {
    const expiresAt = new Date(Date.now() + this.checkpointTTLMs);

    this.db.prepare(`
      INSERT OR REPLACE INTO conversation_choice (
        conversation_key, choice_id, options, expires_at
      ) VALUES (?, ?, ?, ?)
    `).run(
      conversationKey,
      choiceData.choiceId,
      JSON.stringify(choiceData.options || []),
      expiresAt,
    );

    this._auditLog(conversationKey, 'choice_registered', { choiceData });
  }

  /**
   * 记录分派
   */
  recordDispatch(turnKey, { callId, name, args }) {
    const sig = this._canonical({ callId, name, args });

    const checkpoint = this.db.prepare(`
      SELECT dispatched_sigs FROM turn_checkpoint WHERE id = ?
    `).get(turnKey);

    if (!checkpoint) return;

    const sigs = JSON.parse(checkpoint.dispatched_sigs || '[]');
    if (!sigs.includes(sig)) {
      sigs.push(sig);
      this.db.prepare(`
        UPDATE turn_checkpoint SET dispatched_sigs = ? WHERE id = ?
      `).run(JSON.stringify(sigs), turnKey);
    }

    this._auditLog(turnKey, 'dispatch', { callId, name });
  }

  /**
   * 检查是否已分派过
   */
  hasDispatched(turnKey, { callId, name, args }) {
    const sig = this._canonical({ callId, name, args });
    const checkpoint = this.db.prepare(`
      SELECT dispatched_sigs FROM turn_checkpoint WHERE id = ?
    `).get(turnKey);

    if (!checkpoint) return false;
    const sigs = JSON.parse(checkpoint.dispatched_sigs || '[]');
    return sigs.includes(sig);
  }

  _canonical(value) {
    // 与 turn-state.js 的 canonical() 保持一致
    if (Array.isArray(value)) return '[' + value.map(v => this._canonical(v)).join(',') + ']';
    if (typeof value === 'object' && value !== null) {
      return '{' + Object.keys(value).sort()
        .filter(k => value[k] !== undefined)
        .map(k => JSON.stringify(k) + ':' + this._canonical(value[k]))
        .join(',') + '}';
    }
    return JSON.stringify(value);
  }

  _auditLog(turnKey, eventType, eventData) {
    this.db.prepare(`
      INSERT INTO turn_audit_log (turn_key, event_type, event_data)
      VALUES (?, ?, ?)
    `).run(turnKey, eventType, JSON.stringify(eventData));
  }

  close() {
    clearInterval(this.cleanupTimer);
    this.db.close();
  }
}

export function createTurnCheckpointer(config) {
  return new TurnCheckpointer(config.storagePath || './.workbuddy-bridge/turn-ledger.db', {
    cleanupIntervalMs: config.cleanupIntervalMs || 60000,
  });
}
```

---

### 阶段 2：结构化信号与新工具

#### 2.1 新增控制工具定义

```javascript
// src/control-tools.js
/**
 * 控制工具：模型用来声明状态、等待用户、完成任务。
 * 这些工具对客户端不可见（桥接拦截），仅用于宿主状态管理。
 */

export const CONTROL_TOOLS = {
  /**
   * 在等待用户选择/确认时调用
   *
   * 用途：替代旧的 HTML 注释 <!--wb-turn {"state":"wait"}-->
   * 模型必须结构化声明"下一步是什么"，不能模糊说"等你选"
   */
  wb_yield_choice: {
    name: '__wb_yield_choice',
    description: '在需要用户选择或确认时调用。模型必须明确列出选项和每个选项对应的具体动作。',
    input_schema: {
      type: 'object',
      properties: {
        choice_id: {
          type: 'string',
          description: '选择点的唯一 ID，用于后续追踪',
          maxLength: 80,
        },
        summary: {
          type: 'string',
          description: '对当前进度的一句话总结',
          maxLength: 500,
        },
        options: {
          type: 'array',
          items: { type: 'string', maxLength: 100 },
          minItems: 1,
          maxItems: 10,
          description: '选项列表（如 ["A", "B", "继续", "停止"]）',
        },
        actions: {
          type: 'object',
          description: '每个选项对应的具体动作',
          additionalProperties: {
            type: 'object',
            properties: {
              tool: {
                type: 'string',
                description: '要调用的工具名称',
                maxLength: 100,
              },
              args: {
                type: 'object',
                description: '工具的参数',
              },
            },
            required: ['tool', 'args'],
          },
        },
      },
      required: ['choice_id', 'summary', 'options', 'actions'],
    },
  },

  /**
   * 在任务真正完成时调用
   *
   * 用途：替代旧的 HTML 注释 <!--wb-turn {"state":"final"}-->
   * 模型必须结构化声明"任务完成了"，不能只靠文本末尾的标点符号
   */
  wb_report_done: {
    name: '__wb_report_done',
    description: '当任务全部完成并已验证时调用。这是交付的正式信号。',
    input_schema: {
      type: 'object',
      properties: {
        summary: {
          type: 'string',
          description: '对任务完成情况的总结',
          maxLength: 1000,
        },
        output_location: {
          type: 'string',
          description: '可选：输出文件/目录的路径',
          maxLength: 500,
        },
      },
      required: ['summary'],
    },
  },

  /**
   * 进度报告（可选，仅用于提高可见性）
   *
   * 用途：替代旧的 <!--wb-turn {"state":"working", "steps":[...]}-->
   * 模型可选地调用此工具来明确报告进度
   */
  wb_report_progress: {
    name: '__wb_report_progress',
    description: '可选：报告当前进度。对任务执行不影响，仅用于提高可见性。',
    input_schema: {
      type: 'object',
      properties: {
        completed_steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', maxLength: 80 },
              label: { type: 'string', maxLength: 200 },
            },
          },
          description: '已完成的步骤列表',
        },
        next_steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', maxLength: 80 },
              label: { type: 'string', maxLength: 200 },
            },
          },
          description: '接下来要做的步骤',
        },
      },
    },
  },
};

/**
 * 判断工具是否是控制工具（桥接需要拦截）
 */
export function isControlTool(toolName) {
  return toolName.startsWith('__wb_');
}

/**
 * 提取并处理控制工具调用
 * @param {array} toolCalls 完整工具调用列表
 * @returns {{ control: array, business: array }}
 */
export function separateToolCalls(toolCalls = []) {
  const control = [];
  const business = [];

  for (const call of toolCalls) {
    if (isControlTool(call.name)) {
      control.push(call);
    } else {
      business.push(call);
    }
  }

  return { control, business };
}
```

#### 2.2 turn-state.js 重写（结构化判定）

```javascript
// src/turn-state-v2.js —— 新版本（替代旧 turn-state.js）
import { canonical, parseChoiceReply } from './turn-state.js';  // 复用工具函数

/**
 * 新版 turn-state：从启发式正则 → 结构化声明 + SQLite 持久化
 */

export class TurnState {
  constructor(checkpointer, { now = () => Date.now() } = {}) {
    this.checkpointer = checkpointer;
    this.now = now;
  }

  /**
   * 核心判定：这一轮是否应该续跑
   *
   * 决策树（极大简化，0 歧义）：
   * 1. 有业务工具调用?
   *    - 是 → 检查选择点/防重放，放行
   *    - 否 → 下一步
   * 2. 有控制工具调用?
   *    - wb_report_done → 交付
   *    - wb_yield_choice → 等待用户
   *    - wb_report_progress → 更新进度，继续
   * 3. 有 phase: "final_answer"?
   *    - 是 → 交付（Responses API）
   * 4. 否则 → 续跑或交付取决于预算
   */
  decideTurn({
    businessToolCalls = [],  // 业务工具（非控制工具）
    controlToolCalls = [],   // 控制工具
    visibleText = '',
    phase = null,            // Responses API 的 phase 字段
    turn = {},
    checkpointer = null,
  } = {}) {
    const checkpoint = checkpointer || this.checkpointer;

    // 1. 业务工具调用
    if (businessToolCalls.length > 0) {
      return {
        action: 'dispatch_business',
        toolCalls: businessToolCalls,
        withhold: false,
      };
    }

    // 2. 控制工具调用
    for (const call of controlToolCalls) {
      if (call.name === '__wb_report_done') {
        const { summary } = call.input || {};
        checkpoint.recordDispatch(turn.key, {
          callId: call.id,
          name: '__wb_report_done',
          args: { summary },
        });

        return {
          action: 'finish',
          reason: 'explicit_completion',
          summary: summary || '任务完成',
          withhold: false,
        };
      }

      if (call.name === '__wb_yield_choice') {
        const { choice_id, summary, options, actions } = call.input || {};

        // 注册选择点
        checkpoint.registerChoice(turn.conversationKey, {
          choiceId: choice_id,
          options: options || [],
          actions: actions || {},
        });

        checkpoint.recordDispatch(turn.key, {
          callId: call.id,
          name: '__wb_yield_choice',
          args: { choice_id },
        });

        return {
          action: 'wait_choice',
          choiceId: choice_id,
          summary: summary,
          options: options,
          pendingActions: actions,
          withhold: true,  // ✅ 不下发业务工具
        };
      }

      if (call.name === '__wb_report_progress') {
        const { completed_steps, next_steps } = call.input || {};

        checkpoint.checkpoint(turn.key, {
          state: 'working',
          steps: next_steps || [],
          completedStepIds: (completed_steps || []).map(s => s.id),
        });

        return {
          action: 'continue',
          reason: 'progress_reported',
          visibleText: visibleText,
        };
      }
    }

    // 3. Responses API phase 信号
    if (phase === 'final_answer') {
      return {
        action: 'finish',
        reason: 'phase_final_answer',
        withhold: false,
      };
    }

    // 4. 预算判定
    const cp = checkpoint.checkpoint(turn.key);
    const noProgressBudget = cp.no_progress_budget_used >= cp.maxNoProgress;

    if (noProgressBudget) {
      return {
        action: 'block',
        reason: 'no_progress_budget_exhausted',
        withhold: true,
        blockingMessage: '上一轮没有取得进展。请通过选择点或修改指令重新开始。',
      };
    }

    // 默认：继续
    return {
      action: 'continue',
      reason: 'default_continue',
    };
  }

  /**
   * 验证用户对选择点的回答
   */
  verifyUserChoice(conversationKey, userText, choice) {
    const selectedOption = parseChoiceReply(userText, choice?.options || []);
    if (!selectedOption) {
      return { ok: false, reason: 'not_a_choice_reply' };
    }

    const action = choice?.actions?.[selectedOption];
    if (!action) {
      return { ok: false, reason: 'no_binding_for_option' };
    }

    return {
      ok: true,
      option: selectedOption,
      action: action,  // { tool, args }
    };
  }

  /**
   * 验证模型提出的业务工具是否符合已确认的选择
   */
  verifyBusinessToolMatchesChoice(toolCall, confirmedChoice) {
    if (!confirmedChoice || !confirmedChoice.action) {
      return { ok: false, reason: 'no_confirmed_choice' };
    }

    const { tool: expectedTool, args: expectedArgs } = confirmedChoice.action;

    if (String(toolCall.name).toLowerCase() !== String(expectedTool).toLowerCase()) {
      return { ok: false, reason: 'tool_mismatch' };
    }

    // 参数完整对比
    const actualSig = canonical(toolCall.input || {});
    const expectedSig = canonical(expectedArgs || {});

    if (actualSig === expectedSig) {
      return { ok: true, reason: 'full_match' };
    }

    return { ok: false, reason: 'args_mismatch' };
  }
}

export function createTurnState(checkpointer, options) {
  return new TurnState(checkpointer, options);
}
```

#### 2.3 更新 continuation-nudge.js

```javascript
// src/continuation-nudge.js —— 更新模型提示

export const CONTINUATION_NUDGE_V2 = `${CONTINUATION_NUDGE_MARKER}
1. 这是一次连续的代理回合。任务未完成时，你的回复必须包含至少一个工具调用；
   只输出文字而不调用工具会被运行环境当作任务结束，用户必须手动催促才能继续。

2. 需要让用户看懂进度时，可以用一两句话说明"在做什么、为什么"，然后立刻发出工具调用。
   说明不等于执行：不要只写计划却不调用工具。

3. 只有任务全部完成、并且已经用工具验证过结果之后，才可以调用 __wb_report_done 来正式交付。

4. 需要用户做选择或确认时：
   - 不要尝试替用户决定，必须调用 __wb_yield_choice
   - 在 options 里列出可选项（如 ["A", "B", "选 A", "选 B", "继续", "停止"]）
   - 在 actions 里为每个选项绑定具体的工具调用：
     {
       "A": { "tool": "read_file", "args": { "path": "A.txt" } },
       "B": { "tool": "read_file", "args": { "path": "B.txt" } },
       "继续": { "tool": "compare", "args": { "left": "A", "right": "B" } }
     }
   - 不要在 actions 里写虚拟或模糊的东西

5. 补丁应用失败（上下文不匹配、范围过大）时，把改动拆成更小的 hunk 重试；
   同一处连续失败两次后，改为读取原文重写整段，并说明卡在哪里，不要无限重试。

6. （可选）如果想让用户看见进度，可以调用 __wb_report_progress 来明确报告已完成和未完成的步骤。
   这个调用不会影响任务执行，仅用于改进可见性。

示例：
---
用户："帮我读两份文件，列出区别，然后让我选用哪一份的结果。"

回合 1：
我先读取两份文件...
<tool_call>read_file(path="file_a.txt")</tool_call>

回合 2（继续）：
现在读第二份...
<tool_call>read_file(path="file_b.txt")</tool_call>

回合 3（继续）：
我已经读了两份文件。这是两个版本的区别：
- 版本 A: 包含特性 X
- 版本 B: 包含特性 Y

请选择你想采用的版本：
<tool_call>__wb_yield_choice(
  choice_id="compare_versions",
  summary="已读两份文件，列出区别，等你选择",
  options=["版本 A", "版本 B"],
  actions={
    "版本 A": { "tool": "process_result", "args": { "source": "A" } },
    "版本 B": { "tool": "process_result", "args": { "source": "B" } }
  }
)</tool_call>

（用户选："我选版本 B"）

回合 4：
<tool_call>process_result(source="B")</tool_call>

回合 5（继续）：
处理完成！结果已保存到 /output/result.txt。
<tool_call>__wb_report_done(summary="已完成两份文件的比较和处理，结果保存到 /output/result.txt")</tool_call>
---`;
```

---

### 阶段 3：协议统一

#### 3.1 通用中间件

```javascript
// src/turn-middleware.js —— 适用于所有三条协议

export async function setupTurnStateMiddleware(prepared, body, context) {
  const {
    checkpointer,
    sessionHeaders,
    previousResponseId,
    scope = '',
  } = context;

  // 1. 识别当前用户回合
  const turn = identifyUserTurn(body, { scope });

  // 2. 加载历史（如果有 previous_response_id）
  let priorTurn = null;
  if (previousResponseId) {
    priorTurn = checkpointer.lookupResponse(previousResponseId);
    if (priorTurn?.conversationKey) {
      turn.conversationKey = priorTurn.conversationKey;  // ✅ 保留会话语境
    }
  }

  // 3. 创建或加载检查点
  const checkpoint = checkpointer.checkpoint(turn.key, {
    conversationKey: turn.conversationKey,
    scope: turn.scope,
    userText: turn.userText,
    firstUserText: turn.firstUserText,
  });

  // 4. 检查待确认的选择点
  const pendingChoice = checkpointer.queryChoice(turn.conversationKey);

  // 5. 判定是否应该在工具列表中注入控制工具
  const shouldInjectControlTools = body.tools && Array.isArray(body.tools) && body.tools.length > 0;

  if (shouldInjectControlTools) {
    // 注入控制工具到请求
    prepared.body.tools = [
      ...(prepared.body.tools || []),
      CONTROL_TOOLS.wb_yield_choice,
      CONTROL_TOOLS.wb_report_done,
      CONTROL_TOOLS.wb_report_progress,
    ];
  }

  // 6. 注入系统约束（替代旧的 continuation-nudge）
  if (shouldInjectControlTools && continuationNudgeMode(context.config) !== 'off') {
    prepared.body.messages = prepared.body.messages || [];
    prepared.body.messages.push({
      role: 'system',
      content: CONTINUATION_NUDGE_V2,
    });
  }

  // 7. 返回可供后续处理使用的上下文
  return {
    turn,
    checkpoint,
    pendingChoice,
    turnState: createTurnState(checkpointer),
  };
}

/**
 * 处理上游响应（所有协议通用）
 */
export async function processTurnStateResponse(response, context) {
  const { turn, checkpoint, turnState, protocol } = context;
  const { separateToolCalls } = await import('./control-tools.js');

  // 1. 分离业务工具和控制工具
  const toolCalls = extractToolCalls(response);
  const { control, business } = separateToolCalls(toolCalls);

  // 2. 执行核心判定
  const decision = turnState.decideTurn({
    businessToolCalls: business,
    controlToolCalls: control,
    visibleText: response.text || '',
    phase: response.phase || null,  // Responses API
    turn,
    checkpointer: checkpoint,
  });

  // 3. 根据决策调整响应
  if (decision.withhold && business.length > 0) {
    // ✅ 发布前闸门：去掉业务工具
    return sanitizeResponse(response, {
      toolCalls: [],  // 不下发
      message: decision.blockingMessage || '等待用户操作',
      phase: decision.phase || 'final_answer',
    });
  }

  // 4. 记录分派
  for (const call of business) {
    checkpoint.recordDispatch(turn.key, {
      callId: call.id,
      name: call.name,
      args: call.input || {},
    });
  }

  // 5. 更新检查点
  if (decision.reason === 'explicit_completion') {
    checkpoint.checkpoint(turn.key, { state: 'final' });
  } else if (decision.reason === 'wait_choice') {
    checkpoint.checkpoint(turn.key, { state: 'wait' });
  }

  return {
    response,
    decision,
    toolCalls: business,  // 仅业务工具下发给客户端
  };
}
```

#### 3.2 三条协议的集成点

```javascript
// src/api-responses-v2.js —— Responses API 新版本
export async function createResponsesRuntime(config) {
  const checkpointer = createTurnCheckpointer(config);

  async function handleRequest(prepared, body, { headers, previousResponseId }) {
    // 通用中间件
    const turnContext = await setupTurnStateMiddleware(prepared, body, {
      checkpointer,
      sessionHeaders: headers,
      previousResponseId,
      scope: sessionScope(headers),
      config,
    });

    // ... 正常的 upstream 请求处理 ...
    const response = await sendUpstream(prepared);

    // 处理上游响应
    const { decision, toolCalls } = await processTurnStateResponse(response, {
      ...turnContext,
      protocol: 'responses',
    });

    // 根据决策：
    // - withhold: true → 不下发业务工具
    // - action: 'finish' → 交付
    // - action: 'continue' → 续跑

    return formatResponsesOutput(response, { decision, toolCalls });
  }

  return { handleRequest };
}

// src/api-runtime-v2.js —— Chat / Anthropic 新版本
export async function createRuntimeUnified(config) {
  const checkpointer = createTurnCheckpointer(config);

  async function handleMessage(prepared, body, { headers, previousResponseId, protocol }) {
    // 通用中间件（相同）
    const turnContext = await setupTurnStateMiddleware(prepared, body, {
      checkpointer,
      sessionHeaders: headers,
      previousResponseId,
      scope: sessionScope(headers),
      config,
    });

    // ... 正常处理 ...
    const response = await sendUpstream(prepared);

    // 处理上游响应（相同）
    const { decision, toolCalls } = await processTurnStateResponse(response, {
      ...turnContext,
      protocol,  // 'chat' or 'anthropic'
    });

    // 格式化输出（协议相关）
    if (protocol === 'chat') {
      return formatOpenAIResponse(response, { decision, toolCalls });
    } else {
      return formatAnthropicResponse(response, { decision, toolCalls });
    }
  }

  return { handleMessage };
}
```

---

### 阶段 4：可观测性

#### 4.1 结构化日志

```javascript
// src/structured-logger.js

export class StructuredLogger {
  constructor(config = {}) {
    this.minLevel = config.minLevel || 'info';
    this.format = config.format || 'json';  // 'json' or 'text'
  }

  log(level, message, data = {}) {
    const timestamp = new Date().toISOString();
    const logEntry = {
      timestamp,
      level,
      message,
      ...data,
    };

    if (this.format === 'json') {
      console.log(JSON.stringify(logEntry));
    } else {
      console.log(`[${timestamp}] ${level.toUpperCase()}: ${message}`, data);
    }
  }

  // 核心事件
  turnStarted(turnKey, { scope, userText, firstUserText }) {
    this.log('info', 'Turn started', {
      event: 'turn_started',
      turn_key: turnKey,
      scope,
      user_text_preview: userText.slice(0, 100),
    });
  }

  choiceRegistered(conversationKey, { choiceId, options }) {
    this.log('info', 'Choice point registered', {
      event: 'choice_registered',
      conversation_key: conversationKey,
      choice_id: choiceId,
      option_count: options.length,
    });
  }

  toolDispatched(turnKey, { toolName, callId }) {
    this.log('info', 'Tool dispatched', {
      event: 'tool_dispatched',
      turn_key: turnKey,
      tool_name: toolName,
      call_id: callId,
    });
  }

  turnDecision(turnKey, decision) {
    this.log('info', `Turn decision: ${decision.action}`, {
      event: 'turn_decision',
      turn_key: turnKey,
      action: decision.action,
      reason: decision.reason,
      withhold: decision.withhold,
    });
  }

  error(message, error, context = {}) {
    this.log('error', message, {
      error_message: error.message,
      error_code: error.code,
      stack: error.stack,
      ...context,
    });
  }
}

export function createLogger(config) {
  return new StructuredLogger(config);
}
```

#### 4.2 Prometheus 指标

```javascript
// src/metrics.js

import prometheus from 'prom-client';

const register = new prometheus.Registry();

// 核心指标
export const metrics = {
  // 计数器：回合数、工具调用数
  turnTotal: new prometheus.Counter({
    name: 'wb_turn_total',
    help: '总回合数',
    registers: [register],
  }),

  toolDispatchTotal: new prometheus.Counter({
    name: 'wb_tool_dispatch_total',
    help: '工具分派总数',
    labelNames: ['tool_name', 'status'],  // status: success/withheld
    registers: [register],
  }),

  choiceRegisteredTotal: new prometheus.Counter({
    name: 'wb_choice_registered_total',
    help: '选择点注册总数',
    registers: [register],
  }),

  // 直方图：响应时间
  responseTimeDuration: new prometheus.Histogram({
    name: 'wb_response_time_seconds',
    help: '响应时间分布',
    buckets: [0.1, 0.5, 1, 2, 5, 10],
    registers: [register],
  }),

  // 仪表：当前活跃回合数
  activeTurnsGauge: new prometheus.Gauge({
    name: 'wb_active_turns',
    help: '当前活跃回合数',
    registers: [register],
  }),

  // 计数器：各类错误
  errorTotal: new prometheus.Counter({
    name: 'wb_error_total',
    help: '错误总数',
    labelNames: ['error_type'],
    registers: [register],
  }),
};

export function getMetricsEndpoint() {
  return register.metrics();
}
```

---

## 四、验收标准

### ✅ 功能验收

```javascript
// 验收脚本：test/validation/acceptance-test.mjs

import assert from 'node:assert/strict';
import { startBridge, createTestClient } from '../helpers.js';

describe('方案 B 验收标准', () => {
  describe('1. 结构化信号', () => {
    it('模型应该能调用 __wb_yield_choice', async () => {
      const client = createTestClient();
      const response = await client.chat.completions.create({
        model: 'gpt-4',
        messages: [{ role: 'user', content: '先读 A，再读 B，让我选' }],
        tools: CONTROL_TOOLS_INCLUDED,
      });

      const toolCall = response.choices[0].message.tool_calls?.find(
        c => c.function.name === '__wb_yield_choice'
      );
      assert.ok(toolCall, '应该调用 __wb_yield_choice');

      const args = JSON.parse(toolCall.function.arguments);
      assert(args.options?.length > 0, '应该有选项列表');
      assert(args.actions, '应该有绑定动作');
    });

    it('模型应该能调用 __wb_report_done', async () => {
      // ... 类似测试
    });
  });

  describe('2. 持久化与恢复', () => {
    it('进程重启后应该恢复选择点', async () => {
      // 1. 注册选择点
      const checkpointer = createTurnCheckpointer(config);
      checkpointer.registerChoice('conv_123', {
        choiceId: 'choice1',
        options: ['A', 'B'],
        actions: { A: { tool: 'run_a', args: {} } },
      });

      // 2. 保存到 SQLite
      checkpointer.close();

      // 3. 重新打开（模拟进程重启）
      const checkpointer2 = createTurnCheckpointer(config);
      const retrieved = checkpointer2.queryChoice('conv_123');

      assert.equal(retrieved.choiceId, 'choice1');
      assert.deepEqual(retrieved.options, ['A', 'B']);
    });

    it('previous_response_id 链路应该正确恢复会话上下文', async () => {
      // 1. 第一轮请求，注册选择点
      const resp1 = await client.messages.create({
        model: '...',
        messages: [{ role: 'user', content: '先读 A' }],
      });
      const responseId1 = resp1.id;

      // 2. 第二轮用 previous_response_id 追问
      const resp2 = await client.messages.create({
        model: '...',
        messages: [{ role: 'user', content: 'B 有什么风险？' }],
        previous_response_id: responseId1,
      });

      // 3. 检查选择点是否被保留
      assert.ok(resp2.pending_choice, '应该保留旧的选择点');
    });
  });

  describe('3. 安全隔离', () => {
    it('新任务不应被旧选择污染', async () => {
      // 1. 任务 1：选择 A
      await client.messages.create({
        model: '...',
        messages: [{ role: 'user', content: '选 A' }],
      });

      // 2. 任务 2：完全新指令（非追问）
      const resp = await client.messages.create({
        model: '...',
        messages: [{ role: 'user', content: '现在开始新任务：读取 C' }],
      });

      // 3. 检查是否正常处理（不被旧选择卡住）
      assert.ok(resp.choices[0].message.content, '应该正常响应');
      assert(!resp.pending_choice || resp.pending_choice.choiceId !== 'old_choice',
        '不应保留旧选择');
    });

    it('JSON 键序不同不应导致重复分派', async () => {
      const checkpointer = createTurnCheckpointer(config);
      const turnKey = 'turn_123';

      // 1. 分派 { a: 1, b: 2 }
      checkpointer.recordDispatch(turnKey, {
        callId: 'call1',
        name: 'bash',
        args: { a: 1, b: 2 },
      });

      // 2. 检查 { b: 2, a: 1 } 是否已分派
      const dispatched = checkpointer.hasDispatched(turnKey, {
        callId: 'call2',
        name: 'bash',
        args: { b: 2, a: 1 },
      });

      assert.ok(dispatched, '键序不同应该识别为同一个调用');
    });
  });

  describe('4. 协议统一', () => {
    it('Chat / Anthropic / Responses 应该有相同的状态机', async () => {
      // 场景：同一个用户回合 A，用三条协议分别调用
      const userTurn = { userText: '先读 A，让我选' };

      // Chat 路径
      const chatResp = await openai.chat.completions.create({...});

      // Anthropic 路径
      const anthropicResp = await anthropic.messages.create({...});

      // Responses 路径
      const responsesResp = await openai.chat.completions.create({...}, {
        isResponses: true
      });

      // 应该：都检测到选择点，都拦截业务工具
      for (const resp of [chatResp, anthropicResp, responsesResp]) {
        assert.ok(
          resp.pending_choice || resp.choices[0].finish_reason === 'choice_point',
          '三条协议都应该检测到选择点'
        );
      }
    });
  });

  describe('5. 可观测性', () => {
    it('应该生成结构化日志', async () => {
      const logs = [];
      const originalLog = console.log;
      console.log = (msg) => logs.push(msg);

      try {
        const client = createTestClient({ logger: 'json' });
        await client.messages.create({ ... });

        const parsed = logs.map(l => JSON.parse(l));
        const events = parsed.filter(l => l.event);

        assert.ok(events.length > 0, '应该有结构化事件日志');
        assert.ok(events.some(e => e.event === 'turn_started'), '应该有 turn_started');
        assert.ok(events.some(e => e.event === 'turn_decision'), '应该有 turn_decision');
      } finally {
        console.log = originalLog;
      }
    });

    it('应该暴露 Prometheus 指标', async () => {
      const metricsText = await fetch('http://localhost:7666/metrics').then(r => r.text());

      assert.ok(metricsText.includes('wb_turn_total'), '应该有 wb_turn_total 指标');
      assert.ok(metricsText.includes('wb_tool_dispatch_total'), '应该有工具分派计数');
      assert.ok(metricsText.includes('wb_response_time_seconds'), '应该有响应时间分布');
    });
  });
});
```

### ⚡ 性能验收

```javascript
// test/validation/performance-test.mjs

describe('性能验收', () => {
  it('SQLite 检查点操作 < 10ms', async () => {
    const checkpointer = createTurnCheckpointer(config);
    const start = Date.now();

    for (let i = 0; i < 100; i++) {
      checkpointer.checkpoint(`turn_${i}`, {
        conversationKey: 'conv_1',
        userText: 'test',
      });
    }

    const elapsed = (Date.now() - start) / 100;
    assert.ok(elapsed < 10, `checkpoint 应该 < 10ms，实际 ${elapsed}ms`);
  });

  it('分布式锁争用 < 50ms', async () => {
    const checkpointer = createTurnCheckpointer(config);
    const promises = Array.from({ length: 10 }, (_, i) =>
      Promise.resolve().then(() => {
        const start = Date.now();
        checkpointer.checkpoint(`shared_turn`, { ... });
        return Date.now() - start;
      })
    );

    const times = await Promise.all(promises);
    const avg = times.reduce((a, b) => a + b, 0) / times.length;
    assert.ok(avg < 50, `平均锁等待应该 < 50ms，实际 ${avg}ms`);
  });
});
```

---

## 五、交接文档

### 5.1 架构概览文档

**文件**：`docs/architecture-v2.md`

````markdown
# WorkBuddy Bridge - 方案 B 架构文档

## 核心改进

### 从启发式到结构化
- **旧**：HTML 注释 `<!--wb-turn {...}-->` + 正则判定
- **新**：结构化工具 `__wb_yield_choice`、`__wb_report_done` + SQL 持久化

### 从内存到持久化
- **旧**：内存 Map，进程重启丢失
- **新**：SQLite + 分布式锁，支持多进程/重启

### 从差异到统一
- **旧**：Chat/Anthropic/Responses 三套逻辑
- **新**：通用中间件 + 协议适配层

## 关键组件

### 1. TurnCheckpointer（持久化）
- SQLite 存储
- 分布式锁
- TTL 自动清理
- 见 `src/turn-ledger-persistent.js`

### 2. TurnState（判定）
- 结构化判定树（无歧义）
- 安全隔离验证
- 见 `src/turn-state-v2.js`

### 3. 通用中间件
- 所有协议共享
- 见 `src/turn-middleware.js`

### 4. 控制工具
- `__wb_yield_choice`：等待用户
- `__wb_report_done`：交付完成
- 见 `src/control-tools.js`

## 状态机流程

\`\`\`
[用户输入] → [turn-middleware] → [上游请求]
  ↓
[上游响应] → [分离工具] → [业务 vs 控制]
  ↓
[TurnState.decideTurn]
  ├─ 业务工具 → 验证 & 分派
  ├─ 控制工具 → 更新状态
  ├─ phase 字段 → Responses API
  └─ 预算 → 续跑或交付
  ↓
[输出调整] → [客户端]
\`\`\`

## 安全隔离

- **responseId-based**：每个响应独立追踪
- **分布式锁**：防止并发冲突
- **参数完整对比**：防止篡改
- **键序规范化**：防止重复分派

## 可观测性

- 结构化日志（JSON）
- Prometheus 指标
- Distributed trace（trace_id）
- 见 `src/structured-logger.js` 和 `src/metrics.js`
````

### 5.2 操作手册

**文件**：`docs/operational-guide.md`

````markdown
# 操作手册

## 部署

### 1. 初始化数据库
\`\`\`bash
# 自动初始化（首次启动时）
npm start

# 或手动初始化
node bin/wb.js init-db
\`\`\`

### 2. 配置持久化参数
\`\`\`javascript
// config/bridge.yml
turnLedger:
  storagePath: ~/.workbuddy-bridge/turn-ledger.db
  cleanupIntervalMs: 60000
  checkpointTTLMs: 1800000  # 30 分钟
  lockTTLMs: 30000  # 30 秒
\`\`\`

### 3. 监控指标
\`\`\`bash
# Prometheus
curl http://localhost:7666/metrics

# 结构化日志
tail -f ~/.workbuddy-bridge/bridge.log | jq '.event'
```

## 故障排查

### 场景 1：用户卡在等待选择
```
排查步骤：
1. 检查 SQLite 是否有 conversation_choice 记录
   sqlite> SELECT * FROM conversation_choice WHERE conversation_key='conv_xxx';
2. 检查选择是否过期
   SELECT expires_at FROM conversation_choice WHERE conversation_key='conv_xxx';
3. 手动清理（如果过期）
   DELETE FROM conversation_choice WHERE conversation_key='conv_xxx';
4. 用户重新提问
```

### 场景 2：工具重复分派
```
排查步骤：
1. 检查 turn_audit_log
   SELECT * FROM turn_audit_log WHERE event_type='dispatch' ORDER BY timestamp DESC LIMIT 10;
2. 验证 canonical 序列化一致性
   # 运行单测
   npm test -- --grep "canonical"
```

### 场景 3：进程重启后选择点丢失
```
这不应该发生（已持久化）。如果发生：
1. 检查 SQLite 是否正常
   sqlite3 ~/.workbuddy-bridge/turn-ledger.db ".tables"
2. 检查 cleanup 是否不小心删了
   SELECT COUNT(*) FROM conversation_choice;
3. 查看日志
   grep "cleanup" ~/.workbuddy-bridge/bridge.log
```
````

### 5.3 维护者清单

**文件**：`docs/maintainer-checklist.md`

````markdown
# 维护者清单

## 周期维护

- [ ] 每周检查 SQLite 数据库大小
  ```bash
  ls -lh ~/.workbuddy-bridge/turn-ledger.db*
  ```

- [ ] 每月清理过期记录
  ```bash
  node bin/wb.js cleanup-db
  ```

- [ ] 检查指标（内存泄漏、锁竞争）
  ```
  访问 http://localhost:7666/metrics
  - wb_active_turns 应该和实际活跃会话匹配
  - wb_lock_wait_seconds 应该 < 100ms
  ```

## 升级流程

1. 备份 SQLite 数据库
   ```bash
   cp ~/.workbuddy-bridge/turn-ledger.db{,.backup-$(date +%Y%m%d)}
   ```

2. 更新代码并重启
   ```bash
   npm update
   npm start
   ```

3. 验证
   - [ ] 旧数据是否能正确加载（查询 response_binding 表）
   - [ ] 新选择是否能正确保存
   - [ ] 指标是否正常

## 常见问题

**Q: SQLite 数据库被锁定**
A: 增加 timeout（已在代码中设为 5000ms）
   或检查是否有多个进程同时访问

**Q: 分布式锁总是超时**
A: 检查 `lockTTLMs` 配置是否太小
   或检查是否有很慢的 SQL 查询

**Q: 旧选择点未正确清理**
A: 检查 `checkpointTTLMs` 和 cleanup interval
   或运行 `npm run db:vacuum` 收缩数据库
````

---

## 六、风险与缓解

| 风险 | 影响 | 缓解方案 |
|:---|:---:|:---|
| SQLite 锁竞争 | 高并发时超时 | WAL 模式 + 分布式锁 TTL 调优 |
| 数据库膨胀 | 存储占用增加 | 自动 cleanup + vacuum |
| 旧 API 不兼容 | 客户端集成失败 | 保留 HTML 注释作为向下兼容 |
| 迁移期间数据丢失 | 用户体验中断 | 备份 + 验证脚本 |

---

## 七、时间与资源

```
总耗时：4-6 周

阶段 1（1 周）：Checkpointer + Schema
  - 1 人 × 1 周

阶段 2（1-1.5 周）：控制工具 + TurnState-v2
  - 1 人 × 1-1.5 周
  - 需 PM 审核提示模板

阶段 3（1-1.5 周）：协议统一 + 测试
  - 1-2 人 × 1-1.5 周
  - 需充分的集成测试

阶段 4（1-2 周）：可观测性 + 文档
  - 1 人 × 1-2 周（可与其他阶段并行）

总计：1 FTE 投入 4-6 周
```

---

## 八、成功指标

✅ **完成标志**

- [ ] 所有验收测试通过
- [ ] `npm run test:acceptance` 100% pass
- [ ] 无内存泄漏（监控一周）
- [ ] SQLite 操作 < 10ms（P99）
- [ ] 文档完整（架构 + 操作手册）
- [ ] 至少 1 周现场测试无故障

✅ **性能基准**

- 单个 turn checkpoint：< 5ms
- 分布式锁等待：< 50ms
- 自动 cleanup：每 1 分钟
- 数据库大小稳定（无膨胀）

✅ **安全验证**

- 密钥泄漏扫描：0 issues
- 参数篡改测试：100% 拦截
- 权限隔离：多用户无污染

</details>
