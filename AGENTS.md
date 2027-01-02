# AGENTS.md — 编码 Agent 的项目入口

本文件写给在这个仓库里工作的编码 Agent（Codex / Claude Code / Cursor / DSH 等）。
它记录**当前真实存在的约束**：目录边界、不可破坏的语义、验证方式。改代码前先读
第 3、4 节；改完后按第 6 节收尾。

---

## 1. 项目是什么

WorkBuddy 多账号桥接：把一个或多个扫码登录的 WorkBuddy 账号，包装成

- MCP 子 Agent（`workbuddy_task` / `workbuddy_login`，走 `codebuddy` CLI）；
- Anthropic Messages API 与 OpenAI Chat / Responses API（直连 WorkBuddy 上游）；
- 共享号池（鉴权、权重、并发、冷却、token 记账）；
- 单页数据看板（原生 HTML + ES Modules，无前端框架）。

形态：**一个 Node.js 项目、一个服务进程、一套部署方式**。没有微服务、没有
Monorepo、没有前端构建产物。注释与文档用中文，标识符用英文。

## 2. 环境与命令

- Node **>= 22.18**（`package.json` 的 `engines`）。源码里的 `.ts` 由 Node 原生
  剥类型直接运行，`node bin/wb.js serve` 不需要先编译。
- 类型门禁：`npm run typecheck`（`tsc --noEmit`，`strict` + `erasableSyntaxOnly`）。
- 依赖安装用 `npm install`。若环境里 `NODE_ENV=production`，devDependencies
  会被跳过，需要 `npm install --include=dev` 才能跑测试。
- 测试：
  ```bash
  npm run typecheck          # 类型
  node test/run.mjs          # 单元 / CLI 行为（当前 63 项）
  node test/api/run.mjs      # 协议与运行时（当前 65 个文件 / 806 项，不含 dsh-stats-patch，较慢）
  npm test                   # 以上三件事串起来
  npm run build              # tsc 产出 dist/（发布形态）
  npm run test:package       # 真实 npm pack → 临时 node_modules → 启动 CLI
  ```
  单文件调试：`node test/api/responses.test.mjs`。
  `npm run build` 与 `npm run test:package` 只在发布相关改动时跑，但**发布前必须跑
  `test:package`**：它真的打包、解包并启动 CLI，是唯一能证明发布包可用的门禁。
- 浏览器冒烟（可选，改管理页时用）：起一个带令牌的临时服务，打开
  `/admin?token=…`，确认 console 无报错、五视图（总览 / 账号池 / API 网关 / 实时请求 / 活跃热力）都渲染。
- 发布前必须跑 `npm run test:package`：真的 `npm pack`、解包到临时 `node_modules`
  并启动 CLI。`npm pack --dry-run` 只列文件清单，不证明可用；管理页静态资源由
  `build` 复制到 `dist/src/admin/public`。
- Live 测试（`test:live:*`）需要真实账号与网络，**不作为 CI 门禁**。

## 3. 架构地图

目标结构与决策记录在 [`docs/architecture.md`](docs/architecture.md)；这里是速查。

```
src/
├── turn/          回合域（已拆分，TypeScript）
│   ├── controller.ts   一次请求内的观察/判定/提交顺序
│   ├── ledger.ts       回合台账（回合、会话选择点、分派）
│   ├── decision.ts     纯函数判定，不碰网络/账号/存储
│   ├── declaration / identity / choice / progress / budget / prompt / types
│   └── index.ts        唯一公开边界
├── responses/     responses 运行时的叶子模块（TS）
│   ├── round-result / deadlines / response-events / history / prepare / ws-session
│   └── index.ts
├── checkin/       多账号签到（TS：client / result / service / index）
├── login/         网页登录（TS：client / credentials / session / sms / index）
├── accounts/      号池（TS）
│   ├── pool-store / scheduler / lease / cooldown / account-state / usage
│   ├── pool.ts         兼容入口（配置写、面板视图、再导出）
│   └── index.ts
├── admin/         管理页（TS + 原生静态资源）
│   ├── render.ts / routes.ts
│   └── public/{index.html,styles,scripts}
├── protocols/     协议适配（openai / anthropic / responses 的请求与事件编码）
├── api-runtime.js  Anthropic + OpenAI Chat 运行时（历史文件，尚未拆完）
├── api-responses.js Responses 运行时执行器（历史文件，尚未拆完）
├── pool.js        7 行兼容再导出 → accounts/index.ts
├── admin.js       7 行兼容再导出 → admin/index.ts
└── http.js / server.js / websocket.js / dispatch.js / ...
```

### 三种生命周期（不要混）

| 生命周期 | 负责 | 不负责 |
| --- | --- | --- |
| Request | HTTP/WS、取消、超时、交付 | 该不该继续用户回合 |
| Round | 一次上游采样、读流、解析工具 | 授权、待办、选择点 |
| Turn | 授权、待办、进展、选择点、续跑预算 | 连接、账号、SSE 细节 |

### 模块规则

1. 域模块（`turn/`、`responses/`、`accounts/`、`admin/`、`login/`）**只能从 `index.ts` 被引用**，
   协议层/运行时不得深引内部文件。
2. `turn/` 内部只允许相对引用自己；`decision.ts` 不得依赖台账、控制器或预算实现。
3. 新代码写 `.ts`，import 写全扩展名（`from './turn/index.ts'`）。
   只允许 Node 能擦除的语法：**禁 `enum` / `namespace` / 构造函数参数属性**
   （`tsconfig` 的 `erasableSyntaxOnly` 会拦）。
4. 既有 `.js` 可以继续被 `.ts` 引用（`allowJs`，不做 JS 类型检查）。
5. 边界由 [`test/api/turn-architecture.test.mjs`](test/api/turn-architecture.test.mjs)
   强制：新增域模块时同步加一条边界用例。
6. 协议适配器只负责协议转换，不直接修改回合台账；每一轮模型输出都必须经过
   统一的回合观察流程（`turn/controller.ts` 的 `observe`），不得在适配器里另开
   一套状态更新。

## 4. 不可破坏的语义

这些是踩过坑之后定下来的，修改前先读对应注释与用例：

1. **回合台账是唯一授权来源。** 用户授予决定能否继续；模型声明只能补充待办或
   提出等待点；模型措辞只能**否决**（`denyPhrase`），永远不能放行。
2. **首轮与续跑轮共用同一个 `observe`。** `turn/controller.ts` 固定
   「剥声明 → 登记选择点 → 展示待确认动作 → 写台账」的顺序；不要在任何地方
   再写第二套状态更新（这正是之前两轮行为分叉的根因）。
3. **租约幂等，且生命周期归 Request。** `acquire()` 占位后必须 `release(result)`；
   重复 release 不得重复记账。一个 Request 拥有租约，Round 只借用；同一请求内的
   救援采样复用同一租约；换号重试先结算旧租约再申请新租约。
   - 兼容入口 `beginTask/endTask/withAccountLease` 与新租约走同一套 `settle`。
4. **流式事件顺序。** 每个 `output_index` 只能出现一次 `response.output_item.added`；
   终态必须与已发出的 live 增量对齐（`responses/response-events.ts`）。
   取消、失败、正常收尾都走同一套对齐逻辑。
5. **取消/超时优先于判定。** 取消后不得再启动新一轮采样；取消持久化失败要有
   明确终态（`CANCELLATION_PERSISTENCE_FAILED`），不能让请求悬挂。
6. **持久化失败不能拖垮请求。** 号池落盘失败只 `warn` 并保留脏标记；死信写入
   失败同样不能改变请求结果。
7. **管理令牌只出现在页面 HTML。** 不写日志、不回显到 API；`/admin/assets/*`
   不含秘密，可以不要求令牌；页面本身必须要求令牌。
8. **不要在协议层重写回合/租约/事件逻辑。** 发现两处相似实现时，先找单点，
   再补回归用例，最后删掉另一份。
9. **回合决策不得执行网络请求或数据库写入。** `turn/decision.ts` 只接收整理好的
   事实并返回决定；需要 I/O 的事情属于执行器与存储层。
10. **工具调用只能通过统一的发布检查进入客户端输出。** 决策给出的允许调用
    （`withhold` / `keepSignatures` / 目标中的 `allowedCalls`）是唯一闸门，
    任何分支都不得绕过它直接把调用写进终态。
11. **四种身份必须分开。** 回合身份（turn key）、步骤身份（step id）、
    动作身份（`canonical` / `callSignature`）、调用 ID（`call_id`）不是一回事，
    不要互相代用；新增身份口径时同时给出生成、比较与去重规则。
12. **新增状态字段必须写清四件事**：初始化值、更新时机、过期/清理规则、
    恢复语义（重载、重跑、进程重启后如何重建）。没有这四项说明就不要加字段。

## 5. 代码风格

- 2 空格缩进、单引号、保留分号；ESM。
- 注释写「为什么」，不写「做了什么」。涉及判定/顺序/兼容性的地方必须有注释。
- 前端保持零外部依赖：不引 CDN、不引 React/Vue/Vite；样式按
  `base → dashboard → responsive` 顺序加载。
- 管理页纯渲染函数（`format` / `endpoints` / `accounts-render`）保持不碰 DOM，
  方便 Node 单测直接 import。
- 提交信息沿用现有风格：`fix(responses): …`、`feat(turn-state): …`、`docs: …`、
  `refactor(accounts): …`。

## 6. 工作流

1. 先读 [`docs/architecture.md`](docs/architecture.md) 中相关章节，再读对应测试。
2. 行为修复：先写/改用例复现，再改实现；不为了通过测试改弱断言。
3. 一次改动只做一类事：纯搬运、行为变更、文案调整分开提交。
4. 改完至少跑：`npm run typecheck` + 受影响测试文件；提交前跑 `node test/api/run.mjs`。
5. 边界变了就同步 `docs/architecture.md` 与 `test/api/turn-architecture.test.mjs`；
   用户可见行为变了就写 `CHANGELOG.md` 的 `Unreleased` 段。
6. 不要随手 `git checkout` / `reset` 工作区里别人的未提交改动；不要提交 `.wbperf/`、
   `.wbproof/` 等本地排查产物。
7. 除非用户明确要求，不要自行提交（commit）或推送。
8. 保持已有公开接口兼容：`src/pool.js`、`src/admin.js`、各域的 `index.ts`、
   运行时可注入的 `pick/begin/end` 都是兼容面。要改先加适配层并保留旧行为，
   不要直接删除调用点。

## 7. 测试约定

- 全部用 `node:test` + `node:assert/strict`；每个文件自建临时 `WB_BRIDGE_HOME`。
- 默认不联网、不真调模型：用 `http.createServer` 里的假上游。
- 断言面向**行为与协议字段**（事件类型、顺序、状态码、错误码），不要锁死实现字符串。
- 新增域模块必须更新 `turn-architecture` 边界用例；新增静态资源必须同步
  `public/index.html` 引用（测试会校验「引用的文件都存在」）。
- 当前基线：`node test/run.mjs` 63 项全绿；`node test/api/run.mjs` 除依赖外部包
  `@deepseek-ai/dsh-llm` 的 `dsh-stats-patch.test.mjs` 外，65 个文件 / 806 项 `fail 0`
  （未安装该依赖时该文件会在导入阶段失败，先确认与改动无关）。低于这个基线视为回归。

改动的专项检查：

- **回合决策**：补状态测试（action × reason × 边界），不要只测 happy path。
- **流式处理**：同时断言增量与终态一致，别只验其中一侧。
- **工具发布**：覆盖等待（wait）、重放（duplicate/replay）、取消（cancel）三条路径。
- **重构**：对比改动前后 `ℹ tests` 总数与测试文件数；数量意外减少按回归处理，
  先查是不是新文件没被 `test/api/run.mjs` 扫到。

## 8. 迁移现状（后续 Agent 请接着做）

已完成：

- `turn-state.js` → `turn/`（含 controller、纯 decision）
- `api-responses.js` 叶子模块 → `responses/`（round-result / deadlines /
  response-events / history / prepare / ws-session）
- `pool.js` → `accounts/`（含统一租约；两个 API 运行时已切到 `acquire` +
  `lease.release`）
- `admin.js` → `admin/`（原生静态资源 + 令牌注入 + 静态路由）

下一步（按依赖顺序，详见 `docs/architecture.md` 的路线表）：

1. `api-responses.js` 的 `setupAttempt` 拆成
   `round-executor` / `live-stream` / `cancellation` / `finalize`，
   用 `requestContext` / `roundContext` / `turnContext` 约束参数，避免闭包耦合
   变参数耦合。
2. `api-runtime.js` 抽出 Request 生命周期（deadline / cancel / failover）。
3. `continuation-retry.js` 与 `continuation-nudge.js` 收敛为单一的「措辞否决」实现。
4. `tool-calls.js`、`responses-store.js`、`stats.js` 按职责收口。

## 9. 常见坑

- Node < 22.18 无法加载 `.ts`，会直接报语法/模块错误。这是**开发**前提。
- `node_modules` 下的 `.ts` 无法剥类型：`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`，
  与 Node 版本无关（本机 v24.19 实测）。所以发布包不能带 `.ts`，必须 `npm run build`
  出 `dist/`；源码直跑通过不代表发布包可用。
- 域模块内部文件不是公开 API；深引会让下一次拆分变成大范围改调用点。
- `turn/decision.ts` 里不要 import 台账/HTTP/账号/Store；判定只吃整理好的事实。
- 改管理页时保留既有 `data-*` 与 `id`（`data-api-config`、`data-act`、
  `api-responses-*-switch` 等被测试与交互共同依赖）。
- `npm pack` 只带构建产物 `dist/`（外加 `README.md`、`LICENSE`）；新增运行期资源必须能被
  `npm run build` 复制进 `dist/`，否则发布包缺文件。判断标准不是源码路径，而是
  `npm run test:package` 解包后的目录。
- 流式/取消相关改动不要只跑非流式用例；`disconnect-resilience` 与
  `continuation-retry` 必须一起跑。
- 不要新增 `AGENTS.md` 之外的第二份 Agent 说明；需要调整约定时直接改本文件。
