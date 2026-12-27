# 架构：模块化单体、回合域拆分与渐进式重构

本文记录当前架构约束、已经落地的模块边界，以及后续拆分路线。它不是愿景稿：
**“已落地”一节里的每一项都能在代码里找到对应文件，并由用例守住。**

## 0. 不变的前提

- 一个 Node.js 项目、一个服务进程、一套部署方式（`node bin/wb.js serve`）。
- 不引入 Monorepo、微服务或框架运行时；模块边界靠目录、依赖方向与用例守住。
- 开发态不产出构建目录：TypeScript 由 Node 原生剥类型直接运行。发布包必须走 `dist/`，
  因为 `node_modules` 下无法剥类型（见第 8 节）。

## 1. 三种生命周期

无限续跑、等待点被穿透、重复分派这几类问题，根子都是把三种生命周期混在一起。
代码里必须能一眼看出某段逻辑属于哪一层：

| 生命周期 | 生命周期长度 | 负责 | 明确不负责 |
| --- | --- | --- | --- |
| **Request** | 一次客户端请求 | HTTP/WS、取消、超时、响应交付、上游失败切换 | 是否该继续这个用户回合 |
| **Round** | 一次逻辑采样 | 发上游请求、读流、解析工具、流式增量与编码 | 授权、待办、等待点 |
| **Turn** | 一次真实用户回合（可跨多个 Request） | 授权、待办、进展、选择点、续跑预算、宽限 | 连接、账号、SSE 细节 |

约束：一个 Turn 包含多个 Request，一个 Request 包含多个 Round。只有 Turn 域能
返回 `continue / wait / dispatch / finish / block`；Request 层只执行它，不改判。

## 2. 已落地：`src/turn/`

`turn-state.js`（992 行，文本解析、授权、状态、决策混在一起）已拆为 12 个模块：

| 文件 | 行数 | 职责 | 依赖 |
| --- | ---: | --- | --- |
| `types.ts` | 567 | 领域类型（TurnState / TurnDeclaration / ChoicePoint / TurnDecision） | 无 |
| `declaration.ts` | 212 | 从正文剥出状态声明并解析，另含流式声明过滤器 | types |
| `identity.ts` | 85 | 回合键、会话键、input 文本、桥接注入识别 | prompt |
| `action-signature.ts` | 61 | 动作身份：`canonical`（语义等值）与 `actionSignature`（唯一出口；`callSignature` 只是别名） | 无 |
| `choice.ts` | 224 | 用户选择解析、确认语、动作绑定校验、待确认动作展示 | action-signature, types |
| `progress.ts` | 194 | 工具往返、回执分类与匹配、步骤完成推进 | types |
| `budget.ts` | 110 | 观测键、无进展预算、每步救援与自动推进上限 | progress, types |
| `ledger.ts` | 848 | 台账：回合/会话/选择点/绑定与提交 | action-signature, budget, choice, types |
| `decision.ts` | 437 | `decideTurn` / `resolveAllowedCalls`：纯函数判定，不碰 I/O | action-signature, choice, prompt, types |
| `controller.ts` | 303 | 请求内编排：开请求 → 观察轮次 → 判定 → 提交 | 上述全部 |
| `prompt.ts` | 111 | 宿主可见文本：续跑前缀、耗尽四要素说明、答非所选说明 | types |
| `index.ts` | 82 | 唯一公开边界 | — |

上表的行数是**本次核对**（2026-12-12，`wc -l` 实测）；上一版记的是拆分刚完成时的数字，
S1a–S4 落地后已经漂移。行数不作为约束，职责与依赖方向才是。

依赖方向（只允许向下）：

```mermaid
flowchart TD
    C[controller] --> L[ledger]
    C --> D[decision]
    C --> E[declaration]
    C --> I[identity]
    L --> B[budget]
    L --> CH[choice]
    B --> P[progress]
    CH --> S[action-signature]
    D --> CH
    D --> PR[prompt]
    D --> S
    E --> T[types]
    I --> PR
```

护栏由 `test/api/turn-architecture.test.mjs` 守住：

1. `src/turn/*` 只能相对引用模块内部文件，不得反向 import 协议层或运行时；
2. `decision.ts` 不读台账、不碰控制器/预算实现，只接收整理好的事实；
3. 协议层只允许从 `src/turn/index.ts` 取用，不得深引内部文件。

### 2.1 判定契约

```js
decideTurn({ state, callCount, callNames, callSignatures, callInputs, denyPhrase,
             toolsDeclared, hadToolProgress, maxNoProgress, rescueEnabled,
             envelopeTruncated, pendingChoice, requestKey, completedLabels, lastFailure,
             stepPublishExhausted, repeatPublish, autoRoundsExhausted,
             finishReason, toolChoiceNone })
```

输入分两类，不要混：**回合事实**（`state`、待办、`pendingChoice`、预算余量）来自台账；
**本轮事实**（`finishReason`、`toolChoiceNone`、`envelopeTruncated`、`call*`）由协议层
读流与请求体后传入——回合域自己看不到 socket，也不许去猜。`completedLabels` /
`lastFailure` 是耗尽文案的素材，同样由调用方整理好（**本次核对**：上一版签名漏了
`completedLabels`、`lastFailure`、`stepPublishExhausted`、`repeatPublish`、
`autoRoundsExhausted`、`finishReason`、`toolChoiceNone` 这七个字段）。

返回动作之一（另有兼容态 `compat`，目标折叠进 `finish`）。**每个动作都显式列出
本批允许发布的调用**：`allowedCalls` 必填（§6 S2），运行时只认这一份列表，并且按
**次数**消费——同一签名在列表里出现两次，才允许发布两个同签名调用。

| 动作 | 含义 | `allowedCalls`（本批允许发布的调用） |
| --- | --- | --- |
| `dispatch` | 发布经过校验的工具调用 | `has_calls` 是本批逐条签名；单项确认（`choice_selected`）只给落在所选选项上的那一个 |
| `continue` | 允许内部追加一次采样 | `[]` |
| `wait` | 等用户选择/确认，可附 `choiceNote` | `[]` |
| `finish` | 正常交付 | 默认 `[]`；`denied_tripwire` 给本批全部调用，`declared_final` 与调用同批时给 `[]` 并说明冲突 |
| `block` | 无法继续，附 `blocking` 说明 | `[]` |
| `compat` | 无可信回合状态，忠实单次转发 | `[]` |

**`finish` 也可以非空，差别在闸门理由**：措辞只否决续跑，永远没有权力丢弃模型
已经做出的动作，所以 `denied_tripwire` 必须把本批全部候选显式交出去；反过来，
模型同时声明「已交付」并发出调用是冲突，`declared_final` 扣留本批并把冲突说明交给
用户（这正是踩过「正文命中完成措辞，把 reasoning 通道解析出的 `function_call` 一起
清空」之后定下的规则）。

边界由纯函数 `resolveAllowedCalls` 收口：列表缺失、非数组、含非字符串、含本批候选
之外的签名，一律扣留本批**全部**调用并给出白名单里的原因；`dispatch` 却列不出任何
候选同样按扣留处理。**没有**「没有列表就缺省放行」这条回退路径。

`decision.ts` 里没有任何网络、连接、账号或编码知识；措辞只能通过 `denyPhrase`
作为**否决**跳线进入，永远不能放行。

#### 判定顺序（本次核对，按 `decision.ts` 现行分支）

1. 本回合已登记等待 / 会话上存在未答选择点 → `wait`，零发布。**先于措辞**：等待生效于
   第一个可执行调用被发布之前，报告与工具同批返回也走这里。
2. `finishReason === 'length'` 且不是残缺信封 → `finish` / `max_output_tokens`，零发布。
   截断是结构事实，措辞没有权力把它讲成"做完了"，所以这条也排在措辞之前（§3.2）。
3. 措辞否决（`denyPhrase`）→ `finish` / `denied_tripwire`，交出本批**全部**候选；
   但 `tool_choice:'none'` 下仍是空列表，原因记为 `tool_choice_none`。
4. 有调用：同一观测键重放 → `duplicate_request`；已选步骤重放 → `duplicate_chosen_step`；
   选择点已经用掉预算 → `wait` / `choice_gate_budget_spent`；每步发布次数用完 →
   `block` / `step_rescue_exhausted`；`tool_choice:'none'` → `finish` / `tool_choice_none`；
   否则 `dispatch` / `has_calls`。显式确认的选择点也受 `tool_choice:'none'` 约束：
   消费记录先写、调用仍零发布。
5. 零调用：已交付报告的等待点 → `wait`；残缺工具信封 → 一次有界 `continue`
   （`tool_choice:'none'`、救援关闭、自动轮数到顶、无进展额度用尽时都**不**续）；
   没有可信回合状态 → `compat`；待办已全部完成 → `finish` / `steps_completed`；
   仍有待办 → `continue` / `pending_steps`（同样受上面四个条件约束）；
   `tool_choice:'none'` → `finish` / `tool_choice_none`；预算耗尽 → `block`；
   否则 `finish` / `no_pending_steps`。

#### 预算与进展口径（本次核对）

- **进展只由回执提供，且是三个条件同时成立**：这是一条**新的**回执、它**匹配**桥接真的
  发布过的调用（签名与 `call_id` 各自就位，不许互相代用）、分类结果是 `received`。
  分类只看结构标记，不看文本——工具回执正文里本来就可能出现 `ERROR`。
- **推进按 `stepId` 归属，不按数量**：第 3 条回执推进的是它归属的那一步，而不是"回执多
  了一条就算前进"。
- **额度归零条件**：有新步骤完成，**或**出现一个 novel 签名的 `received` 回执。同一个动作
  换个 `call_id` 重跑不算 novel，因此不会刷新无进展预算。
- `MAX_STEP_RESCUES = 1`：每一步最多 1 次无进展救援（`budget.ts`）。判据只读步骤的发布
  计数（`stepAttempts`），不读回执分类——纯文本回执会被判成 `received`，那时只有"这一步
  试过几次"还挡得住重复发布。
- `MAX_AUTO_ROUNDS = 8`：跨请求的自动推进轮数上限。**这是实验值，不是校准值**；真机
  基线还没取到，见 `SCHEME-B-COMPLETE-PLAN.md` §7。
- 交给客户端的宽限（`end_turn:false`）与内部救援**消耗同一份回合预算**：一个回合只有
  一次自动推进的机会，走内部续跑还是走客户端续跑都由同一个上限收敛。
- 预算耗尽时交付的是**四要素文案**：已经完成什么 / 最后一次失败是什么（工具名 + 步骤
  标签，不含参数与模型正文）/ 还剩哪些步骤 / 用户怎么恢复。文案由 `prompt.ts` 组装，
  运行时只做交接，不另拼标签。

### 2.2 控制器契约

运行时不再自己拼台账调用。一次请求只拿一个视图：

```js
const turnRound = turnController.begin({ body, scope, previousResponseId });
turnRound.observe({ content })   // 剥声明 → 登记选择点 → 展示待确认动作 → 写台账
turnRound.decide({ calls, denyPhrase, toolsDeclared, rescueEnabled, envelopeTruncated })
turnRound.noteGrace() / noteBlocked() / noteDispatch() / noteChoiceDispatch() / recordShown()
turnRound.state                   // 最新台账状态（只读视图）
```

顺序固定在 `controller.ts`：**先剥声明，再登记选择点，再展示动作，最后写台账**。
首轮与续跑轮都调用同一个 `observe`，这正是“第二轮漏掉选择点登记、动作展示和
`inputItemCount`”那类分叉不可能再发生的原因。

### 2.3 发布闸门（切换已完成，本次核对）

发布过滤只读 `allowedCalls`：白名单为空 → 一个调用也不发；新增判定分支时忘记写
列表会被 `tsc` 当场拦住，不再放大权限。闸门只有这一份真值，规则如下（均在
`resolveAllowedCalls` 与 `api-responses.js` 的发布点上落地）：

- **必填**：`TurnDecision.allowedCalls: string[]` 是必填字段，不是可选提示。
- **按次数消费，不是名单**：列表是配额。同一签名在列表里出现两次，才允许发布两个
  同签名调用；出现一次就只能发一个。
- **坏输入一律扣留本批全部调用**，并给出白名单里的原因，不抛错、不回落到"没列表就
  全放行"：缺失（`allowed_calls_missing`）、非数组（`allowed_calls_not_array`）、
  含非字符串（`allowed_calls_not_string`）、含本批候选之外的签名
  （`allowed_calls_unknown_signature`）。列表合法但不够用（候选不在列表里，或配额已
  用完）记 `allowed_calls_excess`；`dispatch` 却列不出任何候选记
  `allowed_calls_empty_on_dispatch`——那是判定与事实自相矛盾，不能混进正常等待。
- **`denied_tripwire` 反过来要把本批全部调用交出去**：措辞只能否决续跑，没有权力丢弃
  模型已经做出的动作。**`declared_final` 与调用同批时零发布**，并把冲突说明写进正文
  （"两者冲突，桥接一个都没有执行"），不是静默丢弃。
- **闸门位置固定在发布之前**：等待与阻塞先落定，函数调用没有进终态就不会有
  `output_item.done` 发出去，断线重放同样拿不到；过滤后的 `result.calls` 是编码、存储与
  重放的**唯一**来源，三条传输看到同一份调用。
- **观测量只在正常 finalize 记**：`candidate` 在进闸门时定（被拦在外面的也是候选），
  `withheld` / `reserved` 在闸门里定，`written` 要等交付真的没被取消才算——取消与超时
  的请求一个都不进这四个数。

`withhold` / `keepSignatures` 降级为**派生兼容字段**，只为既有断言保留：

- `keepSignatures` 恒等于 `allowedCalls`；
- `withhold` = `allowedCalls.length === 0 && callCount > 0`。

运行时一个字都不读它们——读了就会长出第二份真值，闸门随即能两边各说一套。

### 2.4 S3b 权威恢复的边界（存储内核已在，运行时未接线）

`responses-store.js` 已提供 `commitTurnAuthorization`、`verifyOperation`、`markDelivery` 和
`readReservationState`，并由 Worker 以短事务保证检查点、绑定与预留的一致性。这些 API
本身不改变回合域的权威来源；当前 `TurnRound` 仍由内存 `ledger` 驱动，Responses 发布点
也没有在编码前等待权威提交，所以重启恢复、发布前预留和未知结果阻塞都不属于线上能力。

接入时不能把 `reserveTurnSlot()` 直接插在 `noteDispatch()` 后面：`noteDispatch()` 会先
推进内存版本，而数据库预留使用父版本 CAS，失败会留下两份版本事实。正确边界是新增
`TurnAdmission`（由 `controller.ts` 暴露，I/O 仍在运行时/存储层）：

1. `begin` 阶段按 `previous_response_id + scope` 读取并严格校验检查点与绑定；不能证明的父状态
   直接 `recovery_blocked`，不猜测授权。
2. `decide` 和 `allowedCalls` 过滤仍由现有回合域完成；准入层计算包含分派、选择消费和预算
   的候选下一状态，但在权威事务成功前不提交真实内存状态。
3. 发布前一次 `commitTurnAuthorization` 写检查点、绑定和 reservation；仅 `ok` 或同
   `operationId` 的 `replayed` 允许进入 SSE/JSON/WS 编码。`unknown` 必须先查证，仍未知就阻塞。
4. 交付确认后 `markDelivery('delivered')`；发布前中断保留 `reserved`，发布后回执不明标为
   `unknown`，两者都禁止自动重发。

S3b 默认关闭，先对新会话固定分组灰度。完成 `turn-admission-runtime` 的三种传输、重启、
竞争、三处中断和 `unknown` 阻塞用例前，只能把当前实现称为“存储安全内核”，不能称为权威恢复。

## 3. 已落地：`src/responses/`（api-responses 第一刀）

`api-responses.js` 从 2372 行降到 1815 行，先把周边叶子职责搬出去：

| 文件 | 职责 |
| --- | --- |
| `responses/round-result.ts` | 正文/推理缓存、`joinContinuationText`、live 与终态取舍、两轮结果合并 |
| `responses/deadlines.ts` | 首字/空闲/总预算/finish grace/keepalive；clear 即置空 |
| `responses/response-events.ts` | 终态事件翻译、live 增量与终态对齐、取消事件去重与裁剪 |
| `responses/history.ts` | `previous_response_id` 历史加载 |
| `responses/prepare.ts` | HTTP/WS 共用的请求归一与续跑提示判定 |
| `responses/ws-session.ts` | WebSocket 会话编排（替换、串行、租约结算） |
| `responses/errors.ts` | 运行时错误工厂（叶子模块共用，避免环） |

仍然留在 `api-responses.js` 的是「一次请求的执行胶水」：`setupAttempt` 里的上游采样、
live 增量发布、取消与持久化、`create` 的号池重试。它现在是 2046 行（**本次核对**，
`wc -l` 实测；上一版记的 1815 是第一次拆分后的数字，S1a–S4 让执行器又长回来一截），
但剩下的部分是一个**边界明确**的执行器，不再混杂所有职责。

下一刀的目标（按依赖顺序）：

| 模块 | 从 `setupAttempt` 拿走什么 | 前置条件 |
| --- | --- | --- |
| `round-executor` | `requestRound` / `consumeSse` / `applyDocument` / `snapshot` | `RoundState` 对象（scanner、缓存、usage） |
| `live-stream` | `transform` / `emit` / `publish*` / `start`、liveEncoder 生命周期 | `RequestContext`（writer/transport/sendWs） |
| `cancellation` | `cancel` / `terminalFailure` / `persistFinal` | `RequestContext` + `RoundState` |
| `finalize` | 终态响应体组装、终态发布、`end_turn` | 上面三者 |
| `responses-runtime` | `create` 的号池重试与 `execute` | 其余就位 |

关键设计约束（也是这次没有一口气搬完的原因）：不能把闭包耦合变成参数耦合。
上下文按生命周期切成三个对象，模块只拿自己需要的那一份：

```js
const requestContext = { requestId, config, deadline, signal, lease, writer };
const roundContext = { scanner, reasoningScanner, structuredCalls, usage };
const turnContext = { turnId, conversationId, ledger };
```

### 3.1 流式声明过滤与终态一致（本次核对）

状态声明（`<!--wb-turn {…}-->`）是给宿主看的元数据，**任何一条 live 增量里都不许出现**。
两处剥离必须同源：

- 载波文字（开符 / 关键字 / 闭符）只在 `turn/declaration.ts` 定义一次，整段剥离
  （`extractTurnDeclaration`）与流式过滤（`scanDeclarationStream` /
  `createDeclarationStreamFilter`）都从它派生。写第二份就必然漂移，漂移的后果正是
  客户端看到的流与终态正文对不上。
- 过滤器**按请求**创建：压住的尾巴属于本轮流，跨请求复用会把上一轮的字漏进下一轮。
- 三种情况必须压住，不能先发出去再回收：可能是开符前缀的尾巴（`<`、`<!`）、关键字
  还没写完（`<!--wb`）、以及已确认是声明但还没见到闭符的整段。声明可能正好断在两块
  之间，一旦发出去就收不回来——终态会剥掉它，客户端却已经看见了（复核前的 R5 形态）。
- `finish()` 把压住的残段**原样放行**：未闭合的声明在终态里同样不会被剥掉（正则只认
  闭合的那一段），扣着它就等于让流比正文少一段。解析不了的注释同理，它是普通正文。

由此得到的验收口径是逐字节的：把 SSE 或 WS 的全部可见增量拼起来，与终态 `output` 正文
**完全相等**。SSE 与 WS 共用同一条 live 路径（`responses/ws-session` 只换 transport），
所以两条传输的这条断言是同一条实现的两处观测，而非两套逻辑。

### 3.2 终态语义（本次核对）

对外状态只有三种：`completed`、`incomplete`、`failed`（`failed` 由 `error` 触发）。
非 `completed` 的两种都要说清原因：截断、取消、预算中断走 `incomplete` 并带
`incomplete_details.reason`，它是这一轮**唯一**的解释。

- **普通长度截断（非残缺 DSML 信封）直接给终态**：`status: "incomplete"`、
  `incomplete_details.reason: "max_output_tokens"`、零发布。复核前的重放里这一格是
  `length` → `completed` 且还发布过 1 次调用，等于把半截正文讲成"做完了"。
- **原因口径不放大**：只有客户端这次真的设了 `max_output_tokens`，才用
  `max_output_tokens` 解释；没设上限却这么说就是替上游编理由，此时沿用既有的
  `upstream_length_limit`。
- **残缺工具信封仍允许一次有界续跑**：那是"话没说完"的结构证据，不是终态；对外仍按
  截断上报，且残缺调用一条都不发布。
- **`turn_cut_exhausted` 已退役**：Codex 把它当未知 incomplete 原因直接退出（
  `api-responses.js` 的注释记录为实测 exit 1）。预算耗尽改为 "completed + 四要素正文"
  的可恢复阻塞（§2.1）。
- **`end_turn: false` 只对应本次请求真的发放过的那一次宽限**：不能因为"回合里还有步骤"
  就发。应急开关 `WB_CONTINUATION_RETRY=0` 与 `tool_choice: 'none'` 下都不发——把自动
  续跑换到客户端去发，等于开关没生效。
- 取消、失败与正常收尾共用同一套 live/终态对齐（见 `AGENTS.md` §4.4）；取消持久化失败
  仍要给出明确终态，不能让请求悬挂。

## 4. 已落地：`src/accounts/` 与租约

`pool.js`（957 行）现在是 10 行兼容再导出，实现按职责拆开：

| 文件 | 职责 |
| --- | --- |
| `accounts/pool-store.ts` | 磁盘读取/保存/合并/退出钩子（缓存与写合并） |
| `accounts/scheduler.ts` | 选号：硬过滤 + balanced / round-robin |
| `accounts/lease.ts` | 租约：占位、结算、幂等释放、`acquire` |
| `accounts/cooldown.ts` | 限流分类与冷却（模型级 / 账号级） |
| `accounts/account-state.ts` | 条目整形、inflight、跨天归档、可用性 |
| `accounts/usage.ts` | 用量、预算、7 日曲线、外部额度探针 |
| `accounts/pool.ts` | 兼容入口：配置写、面板视图、再导出 |

租约契约：

```js
const { lease, reason, retryAt } = acquire({ model, exclude });
if (!lease) return poolEmpty(reason, retryAt);
let result;
try {
  result = await executeRound({ account: lease.account, ... });
  return result;
} finally {
  lease.release(result);   // 幂等；省略结果按失败结算
}
```

- 同一个请求里的救援采样复用原租约：不重新占位、不重复记账。
- 换号重试：显式结束旧租约，再申请新租约（`dispatch.js` 已按这个形状迁移）。
- `beginTask` / `endTask` 保留为兼容入口，与 `lease.release` 走同一套 `settle`。

两个 API 运行时现在都走租约：

- `api-responses` 在 `create()` 里 `acquire`，租约沿 `execute()` → `setupAttempt()` 传下去，
  由 attempt 的 `release` 结算一次；同一请求的救援采样复用同一个租约（有回归用例
  钉住“只占位一次、只结算一次”），换号重试则是旧租约结算后重新 `acquire`。
- `api-runtime` 的 Anthropic / OpenAI 路径按 attempt 申请与结算；模型目录探测、
  工具探针的每次计费请求各占一个租约（探针的第二轮显式 `beginLease` 同一账号）。
- 测试若仍注入 `pick/begin/end`，`createLeaseAcquirer` 会把它们包成租约，
  保证 `begin` / `end` 各调用一次且 `release` 幂等；新测试应直接注入 `acquire`。

## 5. 已落地：`src/admin/`（管理页拆分）

`admin.js`（1849 行，页面模板 + CSS + 交互全挤在一个字符串里）拆成原生静态资源：

| 路径 | 职责 |
| --- | --- |
| `admin/routes.ts` | 静态资源路由：前缀校验、解码、路径穿越拦截、MIME |
| `admin/render.ts` | 读取 `index.html`，注入令牌 / 数据目录 |
| `public/index.html` | 页面骨架（原有 `data-*` 属性全部保留） |
| `public/styles/{base,dashboard,responsive}.css` | 设计令牌与基线 / 组件 / 断点，按序加载 |
| `public/scripts/*.js` | 原生 ES Modules：`core`、`format`、`charts`、`statistics`、`credits-render`、`credits-loader`、`accounts`、`accounts-render`、`settings`、`endpoints`、`dialogs`、`app` |

比最初设想的 7 个脚本多了 `format` / `endpoints` / `accounts-render`：把纯渲染函数
从 DOM 模块里分出来，Node 单测可以直接 `import`，不必再用 vm 从 HTML 里抠字符串。

关键行为：

- 令牌不再拼进脚本正文，改为一次注入 `window.__WB_ADMIN__={token:"…"}`（`<` 转义为
  `\u003c`，避免值里出现 `</script>` 提前闭合）；`?token=` 仍会被 `replaceState` 抹掉。
- `/admin/assets/*` 不要求管理令牌（资源不含秘密），页面本身仍然要令牌。
- 路径穿越（含 `%2e%2e`）在 decode 后拒绝，再用 resolve 前缀做二次校验。
- 首屏仍是零外部依赖、无构建步骤；断网也能打开。

验证：

- `admin-api` 10 项（含新增的令牌注入、静态资源、穿越拦截）。
- 浏览器实测：页面渲染、KPI / 图表 / 号池 / API 四块、添加账号弹窗、区间切换均正常，
  console 无报错。
- `npm run test:package`：真实 `npm pack` 后解包到临时 `node_modules` 并启动 CLI；
  admin 静态资源由 build 复制到 `dist/src/admin/public`。

## 5.5 已落地：`src/checkin/`（多账号签到域）

签到是**独立域**，不是号池的一部分：它打的是 billing 端点
（`/v2/billing/meter/*`），与聊天上游 `/v2/chat/completions` 不同源、不同
超时语义、不同错误码表。

| 文件 | 职责 |
| --- | --- |
| `checkin/client.ts` | 纯 HTTP：请求头、超时/取消合并、原始响应 |
| `checkin/result.ts` | 纯函数：业务码 → outcome，不碰网络与磁盘 |
| `checkin/service.ts` | 编排：账号遍历、有界并发、401 刷新重试一次、汇总 |
| `checkin/index.ts` | 唯一公开边界，CLI / MCP / REST 三处入口都只经它取用 |

三条硬约束（改动前先读）：

1. **与调度正交。** 签到不 `acquire` 租约、不占并发槽、不改
   `enabled/weight/cooldown` 与用量统计。签到失败绝不能把可用号打进冷却——
   这与「换号重试先结算旧租约」是同一条原则的另一面。
2. **结果里没有 token。** 结果对象会直接进 MCP 输出与管理页 HTML，
   所以只允许「账号名 + 脱敏原因」。
3. **outcome 必须区分「已领」「只查未领」「领取」。**
   `claimed` / `preview` / `already_claimed` 三者不可合并：dry-run 曾被显示成
   「已领取」，看板上就是一句假话（已补回归用例）。

签到基址是 `apiCompat.checkinBaseUrl`（默认 `https://www.workbuddy.cn`），
与聊天上游 `upstreamBaseUrl` 分开配置，但**走同一套主机校验**
（`assertUpstreamHost`）：两个地址都会携带 accessToken，放过任一条就等于开了
一条把 token 送进内网的路径。

## 5.6 已落地：`src/credits/`（官方积分查询域）

积分查询是独立域：它读账号凭据、访问 WorkBuddy billing 接口、做短缓存与聚合，
不参与聊天调度和租约结算。CLI / MCP / REST 仍只从 `credits/index.ts` 取用。
积分基址读取 `apiCompat.creditsBaseUrl`（未设时回退 `checkinBaseUrl`，再回退
`https://www.workbuddy.cn`），因为同样会带 accessToken，和聊天/签到共用
`assertUpstreamHost` 校验。

| 文件 | 职责 |
| --- | --- |
| `credits/client.ts` | 纯 HTTP：请求头、超时、包码表与三类官方接口 |
| `credits/result.ts` | 纯函数：响应归一化、包去重、有限积分与不限量聚合 |
| `credits/service.ts` | 编排：账号遍历、有界并发、401 刷新重试一次、缓存与可选停用 |
| `credits/types.ts` | 跨模块共享的类型，不放 I/O |
| `credits/index.ts` | 唯一公开边界 |

**积分状态四要素（`service.ts` 的进程内缓存）：**

1. **初始化值**：服务启动时 `cache` / `inflight` 为空，没有跨进程或落盘初始值。
2. **更新时机**：仅当某个账号的真实上游查询成功或失败结算时写入 `cache`；`force`
   跳过已有条目并重新查询，管理页 30 秒轮询显式带 `refresh=1`，避免服务端 TTL
   把页面刷新合并成 60 秒一次。同账号 in-flight Promise 复用，避免同轮叠加。
3. **过期/清理**：默认 TTL 30 秒（`DEFAULT_CACHE_TTL_MS`），过期后下一次查询重取；
   显式 `invalidateAccountCredits` / `invalidateAllCredits` 可立即清空；账号数量或
   进程生命周期变化不会让旧条目无限增长到服务之外。
4. **恢复语义**：缓存不持久化，重启后全部清空；第一次查询按真实上游响应重建。
   查询失败也形成一次显式 `ok:false`，不会以 `0` 回填成功结果。

聚合口径：`total` 只累加 `ok && !unlimited && typeof usageLeft === 'number'` 的账号；
`total: null` 表示没有可量化余额而不是 0；`complete` 仅在所有非空账号都贡献了有限
余额时为 `true`，失败、不限量、未知或空号池都会让有限总额不完整。`failedAccounts`
单独列出失败账号。`unlimited: true` 永远不混入有限积分。自动停用是显式 opt-in，默认关闭；
只有成功、个人、非不限量且余额严格为 `0` 时才调用 `disableAccount`，其同步异常或
异步 rejection 都不改变查询结果。管理页不提供该开关。

管理页的 `credits-render.js` / `credits-loader.js` 是纯函数模块：loader 固定每 30 秒
轮询 `/api/credits`，手动刷新使用 `/api/credits?refresh=1`，页面隐藏、弹窗打开或
图表 hover 时暂停，单 in-flight 防止重叠，并以代际号丢弃过期响应。积分请求失败只
影响积分区，不阻塞号池、统计或 API 配置加载。

## 6. 渐进式路线

| 阶段 | 目标 | 状态 | 验证 |
| --- | --- | --- | --- |
| 1 | `turn-state.js` → `src/turn/`（含控制器） | ✅ 本次 |
| 2 | `api-responses.js` 拆出叶子模块 | 🟡 第一刀完成（`responses/` 六个模块） | `responses`、`disconnect-resilience` |
| 2b | 拆出 `round-executor` / `live-stream` / `cancellation` / `finalize` | 计划 | `continuation-retry`、`server-close`、`slow-reader` |
| 3 | `api-runtime.js` 抽出 Request 生命周期（deadline/cancel/failover） | 计划 | `disconnect-resilience`、`failover`、`concurrency` |
| 4 | `continuation-retry.js` / `continuation-nudge.js` 收敛为“措辞否决”单一实现 | 计划 | `continuation-nudge`、`turn-boundary` |
| 5 | `pool.js` → `accounts/`（调度/冷却/租约/持久化分开） | ✅ 第一刀完成（含租约） | `pool-runtime`、`pool-persistence`、`pool-lease` |
| 6 | `admin.js` 页面与路由拆分、静态资源外置 | ✅ 第一刀完成（`src/admin/` + public） | `admin-api` |
| 7 | `tool-calls.js`、`responses-store.js` 收口 | 计划 | `dsml`、`sdk-roundtrip` |
| 8 | 发布形态：`tsc` 产出 `dist/`，包内无 `.ts`，`prepack` / `prepublishOnly` 串起构建 | ✅ 本次 | `npm run build`、`npm run test:package` |
| 9 | 新增 `src/checkin/` 域（CLI / MCP / 管理页三入口） | ✅ 本次 | `checkin`、`turn-architecture` |

迁移规则：一次只切一个模块；先补用例再动代码；纯搬运与行为变更不同批提交。
每个阶段结束后 `npm run typecheck`、`npm test` 必须全绿；发布形态相关改动再加
`npm run test:package`。

## 7. 新增模块的写法

- 新代码用 `.ts`；在老 `.js` 里 import 时写全扩展名：`from './turn/index.ts'`；
- 只允许可擦除语法（无 `enum` / `namespace` / 构造函数参数属性），
  `tsconfig` 的 `erasableSyntaxOnly` 会拦住；
- 模块内文件互相相对引用，对外只暴露 `index.ts`；
- 领域类型放 `types.ts`，逻辑文件不重复声明形状；
- 注释写“为什么”，不写“做了什么”。

## 8. TypeScript 的两种运行方式：源码直跑与 dist 发布

同一份源码有两种执行形态，要求不同，不能互相替代。

**源码直跑（开发）**：Node ≥ 22.18 原生剥类型（本机验证版本 24.19），
`node bin/wb.js serve` 直接跑 `src` 下的 `.ts`，**不需要构建、没有额外部署步骤**。
`npm run typecheck` 用 `tsc --noEmit` 做严格类型检查（`strict` +
`erasableSyntaxOnly` + `verbatimModuleSyntax`）。`package.json` 的 `engines` 是
`>=22.18`：低于该版本跑不了源码态的 `.ts`。

**dist 发布（`npm pack` / `npm publish`）**：

```bash
npm run build          # tsc（allowJs + rewriteRelativeImportExtensions）产出 dist/
npm run test:package   # npm pack → 解包到临时 node_modules → 启动 CLI
```

- `allowJs` + `rewriteRelativeImportExtensions` 让 `.ts` 与既有 `.js` 里的
  `./x.ts` 引用在产物里都变成 `./x.js`；
- 管理页静态资源（`src/admin/public/**`）复制到 `dist/src/admin/public`，运行时按
  原相对路径读取；
- 包内只有 `dist`，**没有任何 `.ts` 文件**；
- `prepack` 钩子在 `npm pack` 前自动 build，`prepublishOnly` 跑 `build` 与
  `test:package`。

### 8.1 为什么必须构建：node_modules 下无法剥类型

这是 P0 的结论，推翻了本文档上一版「没有构建产物」的说法。Node 拒绝为
`node_modules` 下的文件剥类型，**这是引擎的硬限制，提高 Node 版本不解决**。
本机 v24.19.0 复现（直接用依赖自带的 `.ts`）：

```
$ node -e "import('./node_modules/@anthropic-ai/sdk/src/error.ts').catch(e => console.log(e.code))"
ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING
# Stripping types is currently unsupported for files under node_modules, for
# "file:///…/node_modules/@anthropic-ai/sdk/src/error.ts"
```

由此得到三条结论：

1. 只带 `.ts` 的包装进 `node_modules` 后一律加载失败，与 Node 版本无关；
2. **源码直跑通过 ≠ 发布包可用**——前者从不经过 `node_modules`；
3. **`npm pack --dry-run` 通过 ≠ 发布包可用**——它只列文件，不解包、不启动。

`npm run test:package` 就是为这三条存在的：真的 `npm pack`、真的解包到临时
`node_modules`、真的从那里启动 CLI。低版本 Node（< 22.18）仍然跑不了源码态的
`.ts`，但那是**开发**前提，不是发布包的前提——发布产物是 `.js`。

## 9. 验证

```bash
npm run typecheck          # 类型检查（src/**/*.ts）
node test/run.mjs          # 单元与 CLI 行为（73 项）
node test/api/run.mjs      # 协议与运行时（全量 API 用例）
npm run build              # 产出 dist/（发布形态）
npm run test:package       # 真实 npm pack → 解包到临时 node_modules → 启动 CLI
```

改了 import 扩展名、`package.json` 的发布清单，或新增运行期资源时，
`npm run test:package` 必须跑：这三类改动只有在**解包后启动**时才会暴露。
