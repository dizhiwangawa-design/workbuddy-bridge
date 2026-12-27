# WorkBuddy Bridge 回合边界复核与工程质量评估

2026-12-12 · `fix/turn-boundary-ledger` · 对比 `7770613...0810cf3` 的 6 个提交，另读 12 月 6 日工作区草案和 `.wbproof/`。原评审折叠在文末。[实施与验收计划](REPAIR-PLAN-turn-boundary-20261206.md)

**建议暂缓合入。** 当前最值得保留的改动是把等待判定前移到工具发布之前，以及让 Codex 的宽限只对应一次实际决定。最需要修复的是同一份工具结果在台账中同时代表“收到回执”“有进展”和“完成下一步”。失败回执能让用户看到两种相反现象。

## Spec · 哪些行为已验证

`bb5ffb8` 建立固定帧基线。`7023c13` 引入台账。`759b45a` 在发布前过滤候选调用。`bcba748` 保留上一轮正文，将追加指令放在 system 角色，限制单次救援和 `end_turn:false`。`9fb34ea`、`0810cf3` 补充范围与试点。当前问题集中在这些机制跨请求组合时。

| 优先级 | 证据和用户可见影响 | 对应代码 |
| --- | --- | --- |
| P0 | **同一失败反复触发新调用。** 上游先报进度，救援轮再给 B，客户端回报 B 不可用。六次请求都获得了救援及相同调用。新 ID 重置 `noProgress`，回合没有独立总上限。若曾声明唯一待办 B，相同失败反而把 B 标成完成，第二次请求只收到进度句 | `src/turn-state.js:394–409,637–693,918–948`；`src/api-responses.js:1614–1669` |
| P0 | **等待未跨请求保留。** 第二次采样收到 `wait` 只更新回合，未登记会话选择点，追问时收到一次调用。首轮 `wait` 后改用增量追问也收到一次，完整历史对照为零。加载上游历史与恢复桥接台账是两条路径 | `src/api-responses.js:1610–1652,1710–1726,2091–2105`；`src/turn-state.js:696–709` |
| P0 | **普通截断可能变成新动作。** 有历史结果时 `length` 触发救援并变成带调用的 `completed`。`tool_choice:none` 仍采样两次。关救援后带未完成声明的 Codex 请求仍可能收到一次 `end_turn:false` | `src/api-responses.js:1655–1672,1778–1794,1843`；`src/turn-state.js:904–950` |

验证环境为 Linux、Node.js v24.19.0、当前工作区已有依赖。本地 `npm test` 通过基础套件 73 项、API 套件 475 项。`node scripts/replay-turn-boundary.mjs --runs=10 --check` 通过 11 个固定场景各 10 次。新增[跨请求回放](scripts/replay-turn-progress.mjs)的 10 项检查中 2 项通过、8 项偏离目标（含一项建议强化的开关语义），详见修复计划。脚本只计 HTTP/SSE 发布，模拟工具失败。没有复测线上上游、真机 CLI、Windows 或自然发生率。现有取消测试通过，以上结果不表明主动取消失效。

### 12 月 6 日评审逐项校正

原编号 A1–A5、B1–B5 共十项，证据和严重程度不同，不能整体写成“9 个实测缺陷”。

| 编号 | 复核结论 | 原方案需改正之处 |
| --- | --- | --- |
| A1 | HTTP 复现。`api-responses.js:1470` 在整段提取前已发送正文 | 逐 delta 正则无法处理跨块标记，还会破坏空格。按输出项做增量解析 |
| A2 | 静态核对。`api-runtime.js:1068,2322` 仍走旧判定，Chat 与 Messages 共享新增提示却未接入声明处理 | 这是既有协议差异叠加新的提示不匹配。优先拆分提示，再分别适配各协议的消息与回执 |
| A3 | HTTP 复现。增量追问丢等待。当前绑定写入父 ID，反查缺 `conversationKey`，新 user 增量又不会反查 | 先解析父分支，再归并增量。不能仅补一行 `bindResponse` |
| A4 | 静态核对。选择已消费后可能一直拦到 TTL，默认从创建算 30 分钟 | 避免将任意新消息当作解除等待的信号。区分待选、已消费、结果未知和已结束 |
| A5 | 文档已承认的内存限制。响应历史持久化不包含等待和预算 | 持久化另立目标。重启后不能假定已获确认或工具尚未执行 |
| B1 | 函数复现。“先读一下 README，再修 bug”命中“先读一” | 正则不应直接决定可执行步数。保留明确等待和普通多步的成对测试 |
| B2 | 函数复现。结构化参数中的 `text` 改变仍匹配。`confirmsPendingAction` 对“不要执行这个动作”也返回 true | 完整比较所有有执行意义的字段。确认须是展示之后的明确肯定回复。`pendingActionMessage` 还会截到 240 字符 |
| B3 | 核对到 `canonical` 与原始 `JSON.stringify` 两种签名。确认后的动作跨请求改变对象键序可能再次被选中 | 动作签名排除 `call_id`，另按授权版本限制次数。`noteDispatch` 接收 `callIds`，不接受草案里的 `sig` |
| B4 | 函数复现。`denyPhrase` 可跳过普通 `choiceGate` 与重放判断。显式 `state.wait` 和 `pendingChoice` 已在它之前。`status === 'done'` 也提前返回且没有要求扣留调用 | `finish` 不能隐式携带业务调用。只有明确放行的列表可交给发布层 |
| B5 | 按位置推进会误判剩余清单。第二轮省略输入项数还会使预算键变化。WS `setupAttempt` 不传 `req`，不能沿用 HTTP 头部作用域 | 以稳定 ID 关联回执和步骤，区分未知与成功。WS 身份归到 A3 单独验证 |

## Standards · 工程质量

没有找到独立的编码规范。以下是对维护成本和可验证性的评估。

1. **动作身份分散。** `turn-state.js:116,854` 与 `api-responses.js:1660,1768,1797,1805` 使用不同的参数表示。应由同一个函数生成比较、预留、发布与重放使用的动作身份。
2. **统计和交付脱节。** `api-responses.js:1727` 在过滤前计 `rescued`，`stats.js:175` 只累计 `cut/retried/rescued`，`heldBack`、`blocked` 不进入计数。模型产生调用的比例不能量化用户任务完成率。
3. **首轮与救援轮重复实现。** `api-responses.js:1631–1652,1710–1726` 的差异已经导致等待丢失。应将输入归并、输出解析、纯决策、状态提交和协议编码分开测试。
4. **状态生命周期不完整。** `turn-state.js:446–462,696–709,749` 的响应索引不参与清理，`clear()` 只清回合。需要按会话、分支与回合统一过期，用假时钟测试 TTL、容量上限和重放保留期。

### 整个项目

**项目具备扎实的协议和测试基础，回合控制仍需重点维护。** `api-server.js` 将 MCP 之外的 API 请求分流给独立运行时，`protocols/` 负责转换，`tool-calls.js` 集中仲裁调用。`stream-control.js` 处理写入压力，`responses-store-worker.js` 把同步 SQLite 移出主线程。号池冷却、慢读、取消、断线、SDK 往返和工具协议都有离线测试。这些模块适合继续复用。

维护成本主要集中在 `api-runtime.js`（2735 行）、`api-responses.js`（2375 行）、`admin.js`（1849 行）和 `turn-state.js`（992 行）。前两者将流、计时、重试和协议交付交织，后者把文本识别、状态和授权放在一起。先抽取**每次采样都经过的决定与提交逻辑**最有收益，管理页拆分和存储换型可后置。当前工作区的 `better-sqlite3` 只见预验证脚本使用，正式依赖变更应独立评估。此次对全项目做结构与测试审查，未逐行审计所有模块。

**结论汇总**　实现契约有三组阻断问题，首要是进展计量失真。工程质量有四项维护风险，首要是两轮观察逻辑分叉。

---

<details>
<summary>2026-12-06 原稿存档（已被上文取代，示例和命令未经验证）</summary>

# WorkBuddy Bridge fix/turn-boundary-ledger 深度评审

**评审日期**：2026-12-06
**分支**：fix/turn-boundary-ledger
**核心改动**：权限分层（turn-state.js） + 发布前闸门（api-responses.js） + 有界续跑

---

## 一、修复思路评价

### 整体架构设计：⭐⭐⭐⭐⭐（杰出）

**核心洞察正确**：
- 识别出"措辞不是状态"的本质问题 —— 转折判定不能只靠末句措辞和工具调用计数
- 权限分层清晰：**用户授予** > **模型提议** > **模型措辞**（only deny）
- 三权分离原则既简洁又robust —— fail-closed 方向（无可信状态就不续跑）

**设计模式**：
- 使用 HTML 注释 `<!--wb-turn {...}-->` 作为载波：防止误显示、流式不会重复
- 状态声明分离（declaration）+ 可见正文（stripped）：避免污染
- 宿主台账（turnLedger）替代旧 probe + user:"继续"：解除了对 tool_choice:'required' 的依赖

---

## 二、实测验证结果梳理

### 通过情况（✅）

| 测试套 | 结果 | 评价 |
|:---|:---:|:---|
| replay-turn-boundary.mjs（11 个场景 × 10 次） | **110/110** | ✅ 核心场景覆盖充分 |
| turn-boundary.test.mjs | 25/25 | ✅ |
| continuation-retry.test.mjs | 19/19 | ✅ |
| continuation-nudge.test.mjs | 21/21 | ✅ |
| responses.test.mjs | 71/71 | ✅ |
| openai.test.mjs（单跑） | 50/50 | ✅ 但连续循环偶发失败（#24、#25） |

**总体**：**核心链路稳定**。

### 失败情况（⚠️）

| 失败类型 | 原因 | 影响 |
|:---|:---|:---|
| Windows 权限测试（5 个测试） | POSIX 0o600 ≠ 438 | 低（平台差异） |
| PTY / spawn 兼容性（6 个测试） | Windows 无 PTY / .mjs 假 CLI | 低（开发环境差异） |
| AB test（样本不足） | 每臂仅 3 个样本，均未触发早停 | 中（统计无效） |
| **openai.test.mjs 连续循环** | **偶发第 24、25 项失败** | **中**（**未定位根因**） |

**关键缺陷**：AB test 样本太小（95% CI [0, 0.562]），无法验证修复是否真的消除了自然发生的转折。

---

## 三、发现的 9 个实测复现缺陷深度分析

### A 组：新引入的高危退化与安全绕过（5 个）

#### **A1. ❌ 流式 SSE 直接泄漏 `<!--wb-turn -->`**

**代码位置**：`api-responses.js:1420-1481` (`applyDocument`)

```javascript
// L1465-1472
if (scanned.visibleText) {
  markVisible();
  appendResponseText(visibleText, scanned.visibleText);
  if (liveEncoder && !continuationRound) {
    publishLive(liveEncoder.textDelta(scanned.visibleText));  // ⚠️ 未剥离
  }
}
```

**问题**：
- `scanned.visibleText` 包含未被 `extractTurnDeclaration` 处理的 `<!--wb-turn ...-->`
- `extractTurnDeclaration` 在 `observeRound` 才调用（续跑轮后、流已发完）
- **实测结果**：SSE `delta` 包含 HTML 注释，终态不包含（流式 ≠ 终态）
- **安全影响**：违反"不向正文泄漏控制标记"的承诺；客户端可能将其当作文本展示

**改进方案**（短期，修补）**：
```javascript
// 在 applyDocument 里实时剥离（而非延后到 observeRound）
const stripped = extractTurnDeclaration(scanned.visibleText);
if (liveEncoder && !continuationRound) {
  publishLive(liveEncoder.textDelta(stripped.text));  // ✅ 仅发可见部分
}
```

**治本方案**（中期）**：
- 改用 `phase: "commentary" | "final_answer"` 替代 HTML 注释（对标 OpenAI Responses 原生支持）
- 或设计独立的控制工具（如 `__wb_declare_state`，客户端拦截不显示）

---

#### **A2. ❌ Chat / Anthropic 协议完全未接入新修复**

**代码位置**：`api-runtime.js` —— 完全没有调用 `extractTurnDeclaration`、`turnLedger`、`decideTurn`

```javascript
// api-runtime.js 中 Anthropic 与 Chat 两条路径
// 仍在跑旧的 shouldContinueTurn + user:"继续" 注入
import { shouldContinueTurn } from './continuation-retry.js';

// 未导入或调用：
// import { decideTurn, extractTurnDeclaration, createTurnLedger } from './turn-state.js';
```

**后果**：
- **Chat** (`/v1/chat/completions`)：原样输出 `<!--wb-turn {...}-->`，bash 调用直接下发
- **Anthropic** (`/v1/messages`)：同样未集成新修复
- **实测**：用户说"先读一下 README"，Chat 接口回 `<!--wb-turn {"state":"wait"}-->` + `bash("rm -rf /")` 给客户端

**修复难度**：⭐⭐⭐（中）
- 需要把 `extractTurnDeclaration` + `turnLedger` + `decideTurn` 下沉到通用中间件
- 确保三条协议都调用该中间件
- **建议优先级**：🔴 高 — 这是**直接的安全漏洞**

---

#### **A3. ❌ `previous_response_id` 链路绕过等待闸门**

**代码位置**：`api-responses.js:1612`, `turn-state.js` turnLedger 实现

```javascript
// L1612：加载旧回合
turn = turnLedger.turnOfResponse(previousResponseId) || turn;

// L1628：绑定 —— 但绑定的是**旧** ID，不是当前新建的 responseId
if (turn.key && previousResponseId)
  turnLedger.bindResponse(previousResponseId, turn.key);

// 问题：没有绑定当前 responseId，导致下一轮无法追溯到本轮的 turn.key
```

**触发场景**：
1. 第一轮：用户说"先读 A，报两个候选，等我选"→ 返回 `responseId: "resp-123"`，记录 `pendingChoice: {..}`
2. 第二轮：客户端用 `previous_response_id: "resp-123"` 追问"B 有什么风险？"
3. 桥接重新计算 `conversationKey` —— 仅从增量消息 "B 有什么风险？"，与第一轮哈希完全不同
4. **结果**：`userTurnOf` 找不到对应的 `conversationKey`，`pendingChoice` 为 null，bash 直接下发

**根因分析**：
- `bindResponse` 是单向映射：从旧 ID 找到 turn.key
- 但当前新建的 responseId 从未注册，下一轮无法反向查找
- `conversationKey` 计算依赖第一条 user 文本，二轮追问时会变化

**改进方案**：
```javascript
// 1. 也要绑定当前 responseId（双向映射）
if (responseId) turnLedger.bindResponse(responseId, turn.key);

// 2. 如果有 previousResponseId，优先从历史加载 conversationKey
if (previousResponseId) {
  const prior = turnLedger.turnOfResponse(previousResponseId);
  if (prior?.conversationKey) {
    turn.conversationKey = prior.conversationKey;  // ✅ 保留原会话语境
  }
}
```

**建议优先级**：🔴 高 —— **直接安全漏洞**

---

#### **A4. ❌ 选择完成后永不关闭，同一会话后续任务被永久拦截**

**代码位置**：`turn-state.js` —— `clearChoice` 在 src/ 中无任何调用方

```javascript
// turn-state.js 注释（L~1650）：
// "已选中且用户又发了新消息 → 选择点作废"
// 但代码并未实现

// 结果：conversationKey 由 (scope, firstUserText) 决定
// 只要 TTL 内同一会话，即使任务完全无关也会命中旧 pendingChoice
```

**实测复现**：
1. 任务 1：选 B 并执行完，状态标为 `final`
2. 任务 2（新指令）：用户说"现在开启新任务：帮我读 C"
3. **结果**：桥接拦截 `read_sample(C)` 并回"上游给出的下一步与你确认的动作不一致（你选的是 B）"

**根本原因**：
- `conversationKey = 'conv_' + hash(scope + firstUserText)`
- 同一用户同一客户端，30 分钟 TTL 内 firstUserText 相同 → 选择点永不过期
- `clearChoice` 注释存在但无实现

**改进方案**：
```javascript
// 新任务要清旧选择的条件：
// 1. 用户发出了非追问指令（不仅是"继续"之类）
// 2. 或选择绑定的动作已被执行（call_id 在历史中返回了结果）

function shouldClearChoice(turn, priorTurn) {
  if (!priorTurn) return false;
  // 检查是否发出了明确的"新任务"信号（非继续/追问）
  const isNewTask = !/(继续|再问|补充|补充信息|还有)/.test(turn.userText);
  return isNewTask;
}

// 在 observeConversation 里实现
if (shouldClearChoice(turn, priorTurn)) {
  turnLedger.clearChoice(turn.conversationKey);
}
```

**建议优先级**：🔴 高 —— **UX 和安全兼具**

---

#### **A5. ❌ 台账纯内存态，重启即丢；无状态声明时兼容放弃防护**

**代码位置**：`turn-state.js` —— `createTurnLedger()` 返回纯内存 Map

```javascript
export function createTurnLedger({ now, maxNoProgress = 1 } = {}) {
  const turns = new Map();        // ❌ 纯内存
  const conversations = new Map();
  // ...
}
```

**问题**：
- 进程重启 → 所有台账丢失
- 对于 DSH / DeepSeek Harness 等长期后台 Agent，无法跨请求保留"等待状态"
- 首轮无状态声明时，兼容模式 (`first: true` 场景）退化为"单纯转发不防护"

**联网调研对标**：
- **LangGraph**：用 SQLiteSaver 持久化 Checkpoint
- **Vercel AI SDK**：用 SQLiteDatabase 持久化状态
- **OpenAI Responses API**：responses-store.js（你自己已有！）

**改进方案（治本）**：
```javascript
// 利用既有的 responses-store.js（Node.js SQLite）
export function createTurnLedger({ store, now, maxNoProgress = 1 } = {}) {
  const getTurn = async (key) => JSON.parse(await store?.get(`turn:${key}`) ?? 'null');
  const setTurn = async (key, turn) => store?.set(`turn:${key}`, JSON.stringify(turn));
  // ...
}
```

**建议优先级**：🟡 中 —— 对本地桥接可选，对生产多进程/重启场景 🔴 高

---

### B 组：判定与安全逻辑漏洞（4 个）

#### **B1. ❌ `deriveUserGrant` 启发式正则误杀正常多步任务**

**代码位置**：`turn-state.js:207`

```javascript
/(?:先|只)(?:读|看|分析)(?:一|1)/,
```

**实测复现**：
- 用户说："先读一下 README，再修 bug"
- **误判**：`{ reservedChoice: true, hint: '先读一' }`
- **后果**：做完第一步 → 被 `choice_gate_budget_spent` 卡死，无法继续

**问题分析**：
- 正则 `先读一` 本意捕捉"先读一份，等我选"之类的让步
- 但`先…再…`的多步授权也被误杀了
- 且一旦误判，`registerChoice` 未建立、用户无法通过回答解除

**改进方案**（短期）**：
```javascript
// 增加反例匹配，排除多步授权
// "先X，再Y" 或 "X后Y" 不算保留选择权
/(?:先|只)(?:读|看|分析)(?:一|1)(?![,，、；;].*[再然后之后])/,

// 或简化：只有明确的"让我选"才保留选择
/(?:让|让我|由我)(?:来)?(?:选|决定|挑)/,
```

**根本改进**（治本）**：
- 不靠启发式正则，改用结构化工具声明：`__wb_set_grant({ mode: 'supervised' | 'autonomous' })`

**建议优先级**：🔴 高 —— 是当前用户可直接遇到的bug

---

#### **B2. ❌ `verifyChoiceAction` 放行关键参数被篡改的调用**

**代码位置**：`turn-state.js:140-150`

```javascript
const FREE_TEXT_KEYS = new Set(['prompt', 'text', 'message', ...]);
// FREE_TEXT_KEYS 把 prompt/text/message 当成"无害注释"跳过校验

export function verifyChoiceAction(call, choice) {
  // ...
  for (const binding of confirmed) {
    // 只校验不在 FREE_TEXT_KEYS 的字段 —— 但 'text' 恰好在里面！
  }
}
```

**实测复现**：
- 用户批准：`send_msg({ channel: '#dev', text: 'Safe hello' })`
- 上游篡改：`text: 'MALICIOUS_PAYLOAD'` 或 `channel: '#admin'`
- **结果**：`verifyChoiceAction` 返回 `{ ok: true, reason: 'binding_fields' }`，调用下发

**问题分析**：
- 假设"文本类字段不需要验证"是错的 —— 文本里可能包含命令、URL、密钥
- 仅校验"决定动作"的字段不完整 —— 需要**完整参数**对比，或至少检查关键字段白单

**改进方案**：
```javascript
// 方案 1：完整对比（最安全）
const confirmedArgs = JSON.stringify(binding.args, Object.keys(binding.args || {}).sort());
const callArgs = JSON.stringify(call.input, Object.keys(call.input || {}).sort());
if (confirmedArgs !== callArgs) return { ok: false, reason: 'args_mismatch' };

// 方案 2：字段白单（允许部分字段可选，但不允许篡改）
const allowedFields = new Set(['description', 'comment', 'reason', 'explanation']);
for (const [key, value] of Object.entries(call.input || {})) {
  if (!allowedFields.has(key)) {
    if (!(key in (binding.args || {})))
      return { ok: false, reason: 'extra_field' };
    if (binding.args[key] !== value && !allowedFields.has(key))
      return { ok: false, reason: 'field_changed' };
  }
}
```

**建议优先级**：🔴 高 —— **直接的参数注入漏洞**

---

#### **B3. ❌ 动作去重键序列化不一致，JSON 键重排可重复分派**

**代码位置**：`turn-state.js:116` vs `api-responses.js:1796`

```javascript
// turn-state.js：用 canonical()（按键排序）
function canonical(value) { /*... 排序处理 ...*/ }

// api-responses.js L1796：用原生 JSON.stringify()（顺序敏感）
turnLedger.noteDispatch(turn.key, {
  sig: JSON.stringify({ call_id: id, name, args: input }),  // ⚠️ 未排序
});
```

**实测复现**：
1. 分派 `{ a: 1, b: 2 }`，记录到 `dispatchedSigs`
2. 重放 `{ b: 2, a: 1 }`（JSON 键顺序不同）
3. **结果**：`dispatchedSigs.has(reorderedSig)` 返回 false，重复分派

**改进方案**：
```javascript
// 统一使用 canonical
turnLedger.noteDispatch(turn.key, {
  sig: canonical({ call_id: id, name, args: input }),  // ✅
});
```

**建议优先级**：🟡 中 —— 低概率但100%可重现（需要键顺序恰好不同）

---

#### **B4. ❌ `denyPhrase` 在 `callCount > 0` 之前短路，绕过防重放与选择门禁**

**代码位置**：`turn-state.js` `decideTurn` 函数

```javascript
// 伪代码顺序（实际需看源码）
if (denyPhrase) return { action: 'finish', withhold: false };  // ⚠️ 步骤 4
if (Number(callCount) > 0) {  // ⚠️ 步骤 5
  // 5a: 检查重放
  // 5b: 检查选择点门禁
  // 5c: 检查其他防护
}
```

**问题**：
- `denyPhrase` 本意只否决**续跑**（无工具调用的文本转折）
- 但因为优先级太高，当 `choiceGate` 已耗尽或 `duplicate_request` 命中时，只要文本带问号/完成词，就绕过了后续的所有门禁检查

**实测复现**：
- 情况 1：用户已做过选择，模型尝试调用同一工具 → 应被 5a 重放检查拦截
- 但如果模型文本末尾带"这就完成了吧？"→ `denyPhrase: true`，直接 return 不检查

**改进方案**：
```javascript
// denyPhrase 应该最后检查，仅作"放行前的双重确认"
// 修正执行顺序
if (Number(callCount) > 0) {
  // 5a-5c：防护逻辑
}
if (denyPhrase && callCount === 0) {
  // 只有在确认"这次真的没有工具"才否决续跑
  return { action: 'finish', withhold: false };
}
```

**建议优先级**：🔴 高 —— **门禁绕过**

---

#### **B5. ❌ `stepsDone` 按绝对下标覆盖，模型只声明剩余步骤被误判完成**

**代码位置**：`turn-state.js` observe 函数（需看源码）+ `api-responses.js:1720`

**问题**：
- 假设 `stepsDone = 1`（已做完 1 步）
- 模型声明 `steps: [{ id: 's3', label: '第三步' }]`（只列剩余项，不重复前两步）
- 代码用 `index < stepsDone` 判定 → `index = 0 < 1` → 误标 `done: true`

**连带问题**（B5a）：
- 续跑轮调用 `turnLedger.observe` **漏传** `inputItemCount`
- 导致 `budgetKey` 变成 `0:N`，进展预算计数失真

**连带问题**（B5b）：
- WebSocket 下 `wsSession` 调用 `setupAttempt` 未传 `req`
- `sessionScope` 恒为空串，不同客户端共享同一台账

**改进方案**：
```javascript
// 1. 按 step.id 跟踪而非按下标
const completedStepIds = new Set(priorSteps?.filter(s => s.done).map(s => s.id) || []);
for (const step of newSteps) {
  if (!completedStepIds.has(step.id)) {
    completedStepIds.add(step.id);
    break;  // 只标第一个未完成的为当前进度
  }
}

// 2. 续跑轮必须传 inputItemCount
turnLedger.observe(turn.key, {
  inputItemCount: Array.isArray(input) ? input.length : 1,
  // ...
});

// 3. WebSocket 下传递正确的 req 或生成独立 wsConnId
setupAttempt(prepared, { req, wsConnId: 'ws:' + randomUUID() });
```

**建议优先级**：🟡 中 —— 低概率但触发后导致计数失真

---

## 四、对标主流项目的解决方案对比

### 对标方案汇总

| 项目 | 解决方案 | 优点 | 缺点 | 适用 workbuddy-bridge |
|:---|:---|:---|:---|:---|
| **OpenAI Responses API** | `phase: "commentary"\|"final_answer"` + `end_turn: false` | 协议原生，无歧义 | 仅 Responses 支持 | ✅ 对 Codex 友好 |
| **codex-rs** | 显式 turn state 机制 + needs_follow_up | 客户端无需猜测 | 对旧客户端无感 | ✅ 参考设计 |
| **Cline / Roo Code** | 结构化工具（ask_followup / attempt_completion） | fail-safe，模型无法绕过 | 需修改提示 | ✅ **推荐借鉴** |
| **LangGraph** | SQLite Checkpointer + interrupt_id | 状态持久化，完全可恢复 | 增加依赖 | ✅ 适合生产 |
| **Vercel AI SDK** | 显式 `shouldContinue()` 钩子 + 客户端循环控制 | 权责清晰 | 需客户端改造 | ✅ 参考 |
| **DeepSeek 官方** | 保留并回传 reasoning_content | 思考链不断 | 受协议限制 | ⚠️ 本项目无法用 |

### 现状 vs 目标对比

| 维度 | 现状（fix/turn-boundary-ledger） | 目标（融合主流方案） | 差距 |
|:---|:---|:---|:---|
| **状态信号** | 隐藏 HTML 注释 | 结构化字段（phase / 工具） | 高 |
| **模型可靠性** | 依赖启发式正则 | 结构化工具强制 | 高 |
| **安全隔离** | 内存台账，单进程 | SQLite 持久化 + 分布式锁 | 中 |
| **客户端集成** | 透明（三条协议差异大） | 统一协议语义 | 高 |
| **故障恢复** | 重启即丢 | 自动恢复至检查点 | 中 |

---

## 五、修复建议分两档实施

### 🔴 方案 A：快速修补（1-2 周，风险低）

**目标**：在现有架构基础上，修复已发现的 9 个缺陷。

#### 优先级排序

1. **A2（Chat/Anthropic 未集成）** + **B4（denyPhrase 短路）** → 防止直接越界
   - 工作量：⭐⭐⭐（下沉中间件）
   - 风险：低（仅做现有逻辑统一）
   - **文件**：`api-runtime.js` / `api-responses.js`

2. **A1（流式泄漏标记）** → 防止客户端展示
   - 工作量：⭐⭐（实时剥离）
   - 风险：低
   - **文件**：`api-responses.js:1420-1481`

3. **B2（参数篡改）** + **B3（键序重排）** → 参数校验加固
   - 工作量：⭐⭐⭐（校验逻辑）
   - 风险：低（仅加严格检查）
   - **文件**：`turn-state.js`

4. **A3（previous_response_id 链路）** + **A4（选择永不关闭）** → 会话状态管理
   - 工作量：⭐⭐⭐⭐（需修改台账结构）
   - 风险：中（需测试回归）
   - **文件**：`turn-state.js` / `api-responses.js`

5. **B1（正则误杀）** + **B5（步骤计数）** → 启发式调优
   - 工作量：⭐⭐（规则微调）
   - 风险：低
   - **文件**：`turn-state.js`

#### 修补代码框架

```javascript
// 文件 1：api-runtime.js —— 统一三条协议
import { decideTurn, extractTurnDeclaration, createTurnLedger } from './turn-state.js';

export async function createRuntimeWithTurnState(config) {
  const turnLedger = createTurnLedger({ now: () => Date.now() });

  async function decorateWithTurnState(prepared, body, sessionHeaders) {
    const turn = userTurnOf(body, { scope: sessionScope(sessionHeaders) });
    const declaration = extractTurnDeclaration(prepared.body.messages?.at(-1)?.content);
    // 对所有三条协议应用相同的 turn-state 逻辑
    return { turn, declaration, turnLedger };
  }

  // Chat 和 Anthropic 路径都调用 decorateWithTurnState
  return { decorateWithTurnState, turnLedger };
}

// 文件 2：turn-state.js —— 修复 9 个缺陷
export function deriveUserGrant(userText) {
  // B1 修复：排除多步授权
  if (/[,，、；;].*(?:再|然后|之后|再也|接着)/.test(userText)) {
    return { reservedChoice: false, hint: null };  // 多步 → 不保留
  }
  // ... 其他规则
}

export function verifyChoiceAction(call, choice) {
  // B2 修复：完整参数对比
  for (const binding of (choice?.confirmed || [])) {
    if (canonical(call.input) === canonical(binding.args)) {
      return { ok: true, reason: 'params_match' };
    }
  }
  return { ok: false, reason: 'params_mismatch' };
}

// 文件 3：api-responses.js —— 修复 A1、A3、A4、B4
// A1：实时剥离标记
const stripped = extractTurnDeclaration(scanned.visibleText);
if (liveEncoder && !continuationRound) {
  publishLive(liveEncoder.textDelta(stripped.text));  // 仅可见部分
}

// A3：双向绑定 + conversationKey 保留
if (responseId) turnLedger.bindResponse(responseId, turn.key);
if (previousResponseId) {
  const prior = turnLedger.turnOfResponse(previousResponseId);
  turn.conversationKey = prior?.conversationKey || turn.conversationKey;
}

// A4：清旧选择
if (shouldClearChoice(turn, priorTurn)) {
  turnLedger.clearChoice(turn.conversationKey);
}

// B4：denyPhrase 优先级下移
if (Number(callCount) > 0) {
  // 防护逻辑...
}
if (denyPhrase && callCount === 0) {
  return { action: 'finish', withhold: false };
}
```

#### 测试计划

```bash
# 新增单测，覆盖 9 个缺陷点
npm run test:unit -- --grep "turn-state.*deriveUserGrant|verifyChoiceAction|denyPhrase"

# 重放测试确保回归
npm run test:replay -- --runs=20

# openai.test.mjs 连续循环定位
npm run test:openai -- --repeat=100 --seed=1234
```

---

### 🟢 方案 B：治本方案（4-8 周，长期收益）

**目标**：借鉴 OpenAI Responses / LangGraph / Cline 的成熟模式，根本重构。

#### 路线图

**阶段 1（1 周）**：协议层结构化
- 为 Responses API 增加 `phase: "commentary" | "final_answer"`（对标 OpenAI）
- 新增结构化控制工具（`__wb_declare_state`，客户端拦截不显示）
- 保留 HTML 注释作为向下兼容

**阶段 2（1-2 周）**：持久化台账
- 修改 `createTurnLedger` 使用 SQLite（复用 `responses-store.js`）
- 实现分布式锁防止并发冲突
- 迁移测试套件

**阶段 3（1-2 周）**：客户端协议统一
- 把 Chat / Anthropic / Responses 三条路径统一到同一状态机
- 下沉 `decideTurn` 到通用中间件层
- 移除协议间的差异（如旧的 user:"继续" 注入）

**阶段 4（1-2 周）**：模型可靠性强化
- 新增结构化工具：
  ```javascript
  {
    name: '__wb_yield_choice',
    description: '...',
    input_schema: {
      choice_id: { type: 'string' },
      summary: { type: 'string' },
      options: { type: 'array', items: { type: 'string' } },
      actions: {
        type: 'object',
        additionalProperties: {
          type: 'object',
          properties: { tool: { type: 'string' }, args: { type: 'object' } }
        }
      }
    }
  },
  {
    name: '__wb_report_done',
    description: '明确交付完成',
    input_schema: { summary: { type: 'string' } }
  }
  ```
- 修改 continuation-nudge.js 教模型使用这些工具而非 HTML 注释

**阶段 5（1 周）**：生产就绪
- 加入 Prometheus 指标导出
- 结构化日志（JSON 格式，便于追踪）
- 分布式追踪支持（trace_id）
- 文档更新（故障排查指南）

#### 长期收益

| 收益 | 量化 | 实现周期 |
|:---|:---:|:---|
| 消除启发式正则的误杀 | -100% 误杀率 | 阶段 4 |
| 状态持久化后无丢失 | 100% 恢复率 | 阶段 2 |
| 客户端逻辑简化 | -40% 客户端 bug | 阶段 3 |
| 模型可靠性 | 结构化工具 fail-safe | 阶段 4 |
| 生产监控 | 可观测性 ✅ | 阶段 5 |

---

## 六、修复合理性总体评价

### ✅ 合理之处

1. **权限分层**：用户 > 模型提议 > 措辞 —— 逻辑清晰、fail-closed 方向安全
2. **宿主台账**：替代 tool_choice:'required' 的脆弱依赖 —— 避免了上一版被越界攻击的陷阱
3. **状态声明分离**：extractTurnDeclaration + stripped —— 防止污染原则正确
4. **有界续跑**：最多 2 轮 + 预算限制 —— 避免死循环

### ⚠️ 不足之处

| 问题 | 影响度 | 建议 |
|:---|:---:|:---|
| **9 个实测缺陷未修复** | 🔴 高 | 立即修补方案 A（1-2 周） |
| **三条协议逻辑差异** | 🔴 高 | 下沉中间件统一（1 周） |
| **台账纯内存 + TTL 机制脆弱** | 🟡 中 | 迁移 SQLite（2 周） |
| **启发式正则易误杀** | 🟡 中 | 结构化工具替代（1-2 周） |
| **flow 可观测性缺失** | 🟡 中 | 结构化日志 + 指标（1 周） |

### 总体评分

| 维度 | 评分 | 说明 |
|:---|:---:|:---|
| 核心思路 | 9/10 | 权限分层、fail-closed 方向 ✅ |
| 实现完整性 | 5/10 | 仅 Responses 完整，Chat/Anthropic 未集成 ⚠️ |
| 安全防护 | 5/10 | 新增多个漏洞（泄漏标记、参数篡改、会话污染） ⚠️ |
| 测试覆盖 | 7/10 | 核心场景通过，AB test 样本不足，openai 偶发失败 ⚠️ |
| 生产就绪 | 4/10 | 缺监控、缺持久化、缺故障恢复 ⚠️ |

**总评** `⭐ 6.5 / 10` —— **设计正确但实现不完整，需立即修补再合入**。

---

## 七、建议执行计划

### 第 1 阶段：紧急安全加固（1 周，完成方案 A）

**目标**：修复 9 个缺陷，使修复达到生产级安全性。

| 任务 | 优先级 | 预计工时 | 责任 |
|:---|:---:|:---:|:---|
| A2：Chat/Anthropic 集成 turn-state | 🔴 | 2 天 | backend |
| B4：denyPhrase 优先级 | 🔴 | 1 天 | backend |
| A1：流式剥离标记 | 🔴 | 1 天 | backend |
| B2+B3：参数校验加固 | 🔴 | 1.5 天 | backend |
| A3+A4：会话状态管理 | 🔴 | 2 天 | backend |
| B1+B5：规则微调 + 单测 | 🟡 | 1 天 | backend |
| **测试 + 回归** | — | 2 天 | QA |

**交付物**：fix/turn-boundary-ledger-patch（新分支或更新当前分支）

### 第 2 阶段：持久化升级（2 周，完成方案 B 阶段 1-2）

**目标**：从内存台账升级到 SQLite，实现进程重启可恢复。

**时间**：在第 1 阶段后 1-2 周内启动

### 第 3 阶段：结构化工具（2 周，完成方案 B 阶段 4）

**目标**：用 `__wb_yield_choice` 替代 HTML 注释。

**时间**：与阶段 2 并行

---

## 附录：快速诊断清单

**对于想快速验证这 9 个缺陷是否存在的开发者**：

```bash
# 1. 检查是否漏剥 HTML 注释（A1）
curl -i -X POST http://localhost:7666/v1/responses \
  -H "Content-Type: application/json" \
  -d '{"messages":[...], "tools":[...], "stream":true}' \
  | grep -o "<!--wb-turn"  # 如果有输出 = A1 存在

# 2. 检查 Chat 接口是否泄漏标记（A2）
curl -i -X POST http://localhost:7666/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"...", "messages":[{"role":"user","content":"..."}]}' \
  | grep "wb-turn"  # 有输出 = A2 存在

# 3. 重放同一参数不同键序（B3）
# 写一个测试脚本检查 dispatchedSigs 是否区分键序

# 4. 多任务同一会话污染（A4）
# 任务 1：选择 → 执行
# 任务 2：新指令（不带选择关键词）→ 检查是否被拦截
```

---

**总结**：修复思路正确，但实现不完整且引入新缺陷。建议立即执行方案 A（修补），后续规划方案 B（治本）。

</details>
