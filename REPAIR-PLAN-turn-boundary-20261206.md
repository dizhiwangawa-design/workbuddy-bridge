# 回合边界修复计划 · 早停、重复续跑与等待选择

2026-12-12 修订，基线 `fix/turn-boundary-ledger` 的 `0810cf3`。**当前建议暂缓合入。** 本文是实施与验收依据，尚未改动运行时代码。原始提案折叠保存在文末。

[复核证据](REVIEW-turn-boundary-ledger-20261206.md) · [支持范围](docs/turn-boundary-bridge-scope.md) · [方案 B](SCHEME-B-COMPLETE-PLAN.md) · [迁移策略](MIGRATION-STRATEGY.md) · [预验证](.wbproof/README.md)

## 先复现，再决定改哪里

在仓库根目录运行下列离线命令。需要 Node.js ≥22.13、已安装项目开发依赖及本机回环监听权限。脚本使用模拟上游，客户端只记录调用和回填结果，不执行真实工具。

```sh
npm test
node scripts/replay-turn-boundary.mjs --runs=10 --check
node scripts/replay-turn-progress.mjs --check
```

第三条是新增的反例回放，当前预期退出 1。去掉 `--check` 可只观察 `PASS` 和 `GAP`。前两条全绿仍会漏掉失败结果、跨轮等待与增量输入。`npm test` 目前不会自动运行回放脚本。单独运行 `node test/api/turn-boundary.test.mjs` 可以缩短反馈时间。`test/api/run.mjs` 遍历该目录的 `*.test.mjs`，不处理 `--grep`，当前没有 `test:replay`、`test:integration`、`test:acceptance` 脚本。

### 复现和期望

夹具固定同一会话，用户要求读取 A、B 并比较，历史已有 A 的结果。上游先说“现在读取第二份样本。”，需要救援时才给 `read_sample(B)`。模拟客户端每次用原 ID 回传 `ERROR: sample B unavailable`。只有另有说明时才改变这一条件。

| 场景 | 0810cf3 的实际观察 | 建议验收条件 |
| --- | --- | --- |
| R1 不声明步骤，每次调用生成新 ID | 6 次 POST，12 次上游采样，6 次相同 B 调用，测试主动停止 | 相同失败不能无限换取新额度。默认同一步最多一次无进展救援，耗尽时停止自动推进，给出可恢复说明 |
| R2 声明唯一待办 B，失败后再报 B | 第 2 次 POST 只采样 1 次，`completed`、零调用，正文仍是进度句 | B 未验证成功，允许有预算的重试或说明阻塞，不能静默结案 |
| R3 第二次采样才声明 `wait`，完整历史追问 | 追问发布 1 个工具调用 | 两次采样都登记等待，追问零调用 |
| R4 首轮 `wait`，同一追问分别传完整历史和增量 | 完整历史 0 个调用，`store:true` + `previous_response_id` 为 1 个 | 两种传输都保留原选择点，追问零调用 |
| R5 首轮 `wait` 的正文 | SSE 增量包含 `wb-turn`，终态没有 | 每项的可见增量拼接与终态一致，控制声明不外发 |
| R6 带工具历史，`tool_choice:'none'` | 仍采样 2 次，未观察到工具发布 | 只采样 1 次，不发宽限 |
| R7 普通 `finish_reason:'length'`，非 DSML 截断 | 重采样后变为 `completed` 且发布 1 次调用 | 保留 `incomplete` 及原原因，不自动请求下一轮 |
| R8 关闭 `WB_CONTINUATION_RETRY`，携带 Codex 请求头、待办 | 只采样 1 次，仍收到 `end_turn:false` | 建议把应急开关定义成同时禁用内部救援与客户端宽限，仍保留等待与去重 |
| R9 开启救援，Codex 对相同输入重发 3 次 | 仅首次有 `end_turn:false` | 保持现有行为。继续覆盖压缩历史、重连、过期和分支 |

R4 有两个断言，共 10 项。R1 的 6 轮是夹具上限，不能据此推断所有客户端都会无限运行。R2 的报错文本是测试事实，通用协议不能只靠匹配 `ERROR` 识别失败。R8 是建议强化的开关契约。回放是最低要求，尚不验证所有恢复路径或自然发生率。

## 实施顺序

### 第一步 · 限制自动推进并统一首轮与救援轮（P0）

- [ ] 在 `src/api-responses.js` 中让两轮共用一次观察函数。每个客户端请求只归并一次输入和工具结果。每次模型输出都走声明解析、等待登记、展示、判定，第二轮沿用同一请求身份。删除第二轮缺省 `inputItemCount=0` 的分支。只按实际授予的救援或宽限扣账。
- [ ] `decideTurn` 接收具体终止原因和工具策略。取消、断线、超时、错误、普通长度截断保留对应的协议终态。不得把人为中止计作早停。只有正常 `stop` 或已验证的残缺 DSML 信封可进入零调用救援判断，后者不得发布残缺参数。`none`、救援关闭、等待、终态冲突时不发宽限。
- [ ] 宽限与内部采样分别限额。每次请求至多追加一次采样，同一用户回合至多一次 Codex 宽限。救援和宽限都消耗回合总预算。即便每次都直接返回工具，也要检查重复失败与回合上限。绝不因重试、重连、相同输入或变换 ID 补充额度。
- [ ] 先保留单次请求的总截止时间、同租约、reader 清理和取消语义。跨请求另设有限的总自动轮数和耗时，值由正常长任务基线校准。上限命中后交付已完成内容、最后失败、剩余步骤和恢复方式。客户端再次自动请求时仍保持阻塞。用户明确恢复可开启新预算，不能消除未回答的选择点。

### 第二步 · 区分工具结果、进展和完成（P0，B5）

| 证据 | 状态更新 | 对预算的影响 |
| --- | --- | --- |
| `call_id` 与已发布调用配对，首次收到结果 | 仅记“收到回执”。未知 ID、重复 ID、同批重复先去重 | 单凭 ID 不增加额度 |
| 可信工具协议或宿主回报成功，且能绑定到稳定 `stepId` | 仅完成关联步骤。并行、乱序和只重报剩余步骤时保持已知事实 | 新的已验证进展可以恢复该步之外的局部额度，回合总额度不回填 |
| 显式失败、超时、取消、重复同一无效结果 | 记录原因，保持待办。操作可能已生效时标记结果未知 | 不重置。结果未知的有副作用操作不自动重发 |
| 只有普通字符串回执或模型自报 `done` | 保留未知状态，允许交付正文。不要把它强行解释成某个步骤成功 | 对重复动作与无进展救援限次，歧义时说明情况并交还用户 |

`src/turn-state.js` 需分开存放请求身份、动作身份、步骤 ID 和回执 ID。请求重放复用既有决定。已确认动作的身份使用会话分支、选择点及其版本、工具全名和规范化的完整参数。对象键排序，数组顺序、值类型和命名空间保留。`call_id` 只用来配对。相同参数在另一次真实授权下可以合法执行，不能全局去重。模型重命名步骤、追加正文或重排清单都不能重置回合上限。

### 第三步 · 在发布前落实等待和一次性确认（P0，A3/A4、B1–B4）

- [ ] 从可信客户端身份、会话和父响应恢复分支。当前 `responseId` 绑定到本次回合、会话和父版本，不改写父绑定。仅有工具增量时继承回合，有新用户输入时开新回合并继承尚未解决的选择点。WS 显式传入握手作用域。`store:false` 的完整历史单独测试，不能假定能回查未存储的父响应。身份不明时不得复用其他会话的决定。
- [ ] 先处理整批等待、冲突、取消、保留决定权和重放，再考虑允许交付的调用。`wait` 与业务调用同批时先扣留。`final` 与调用冲突时说明冲突。只有通过判定的调用列表能送往编码器，避免依赖 `finish` 是否设置 `withhold`。完成措辞只能否决零调用救援。
- [ ] 选择点经过等待、已展示、已确认、已预留、结果已知或未知。只接受展示之后的新用户事件，否定、假设、引用、复选歧义和追问保持等待。缺绑定时完整展示，超长参数不可默许截断后确认。所有执行参数默认逐值校验，包含 `text`、`message`。先原子预留，再发布。已消费的确认保留去重记录，释放对后续独立任务的限制。TTL 过期或丢状态需重新确认未决动作。
- [ ] 对同一个父响应并发提交两个分支、重放先前的确认、换键序、长任务超过 16 次请求、断线后未知结果做专项测试。桥接只能限制新发布次数。外部副作用能否恰好执行一次仍取决于客户端幂等与回执。

### 第四步 · 协议与流式一致性（A1/A2）

- [ ] 先让未解析状态声明的 Chat 和 Messages 停止请求该声明。若发布仅覆盖 Responses，明确标示另外两条路径仍使用旧机制。后续分别归一化 `messages`、工具结果和终止原因，再接入同一判定函数。禁止用工具定义数量代替模型实际调用数。
- [ ] 在 live 发布前用有界缓冲处理可能跨块的标记前缀。不要对单个 delta 执行会 `trim()` 的整段提取函数。覆盖任意切分、换行、普通 HTML、代码示例、无效或过长声明、多个冲突声明和断流。不能从引用文字推断授权。验证 JSON、SSE、WS、存储及恢复后可见内容一致，核对每个新增输出项的事件与终态。
- [ ] 增加拒绝原因、无进展、宽限、被扣留、实际发布、收到回执等独立统计。只记录结构和匿名关联标识，区分模型给出调用、桥接发布、客户端执行和任务完成。

## 验收与回退

1. 先将 R1–R9 拆入 `test/api/*.test.mjs`，保留成功 A→B、真实完成、确认一次、四步连续进展、客户端主动取消及无状态兼容对照。加入失败后换策略成功、同长度不同结果、跨请求反复主动调用、同一步多工具、并行失败、普通 `length` 与残缺 DSML 成对用例。严格断言次数、终态、可见正文和新增调用，不能只看 HTTP 200。
2. 原回放及新回放 `--check` 均通过后，再按目标客户端、协议和模型做小规模验证。自然早停、重复失败、越过等待、误阻塞、取消后新增调用分别报告。样本计划见[试点局限](docs/turn-boundary-ab-2026-11-29.md)。
3. 出现等待中发布、重复确认发布或取消后自动继续时，停止扩大试用。当前开关只能减少内部采样。暂停受影响客户端的自动工具执行，保留未决记录并核对结果，不通过清空台账或退回旧版探测来恢复。持久化与控制工具按独立实验评审，不作为这次修复的前置条件。

---

<details>
<summary>2026-12-06 原稿存档（已被上文取代，示例和命令未经验证）</summary>

# 修复优先级与实施指南

## 一、风险评级矩阵

```
         影响度
         ↑
    高  │ A2    B4    B2        (立即修)
        │ A1    A3    A4        (本周修)
    中  │ B1    B3    B5    A5  (下周修)
        │
    低  │
        └────────────────→ 实现难度
```

## 二、分批修复计划

### 批次 1：直接安全漏洞（✋ 阻断合入）

**定义**：能导致越界执行、参数篡改、会话污染的缺陷。

| 缺陷 | 现象 | 修复成本 | 合入前置 |
|:---:|:---:|:---:|:---|
| **A2** | Chat 原样输出 HTML + bash 下发 | ⭐⭐⭐ | 🔴 必须修 |
| **B4** | denyPhrase 绕过防重放 | ⭐⭐ | 🔴 必须修 |
| **B2** | 参数被篡改仍放行 | ⭐⭐⭐ | 🔴 必须修 |
| **A1** | 流式泄漏 HTML 注释 | ⭐⭐ | 🔴 必须修 |

**时间**：❌ **不能合入主线，需修补后再提 PR**

---

### 批次 2：会话/状态管理缺陷（本周内）

| 缺陷 | 现象 | 修复成本 | 优先级 |
|:---:|:---:|:---:|:---|
| **A3** | previous_response_id 追问被拦截 | ⭐⭐⭐⭐ | 🔴 高 |
| **A4** | 新任务被旧选择永久卡住 | ⭐⭐⭐⭐ | 🔴 高 |
| **A5** | 重启后等待状态丢失 | ⭐⭐⭐⭐⭐ | 🟡 中（生产向） |

**时间**：1-2 周内修复 A3/A4，A5 可后续迭代

---

### 批次 3：启发式调优（下周内）

| 缺陷 | 现象 | 修复成本 | 优先级 |
|:---:|:---:|:---:|:---|
| **B1** | "先读一"误判为保留选择权 | ⭐⭐ | 🟡 中 |
| **B3** | 键序重排导致重复分派 | ⭐⭐ | 🟡 中 |
| **B5** | 步骤计数按下标而非 id | ⭐⭐⭐ | 🟡 中 |

**时间**：1-2 周内完成

---

## 三、逐缺陷修复代码

### A2：Chat/Anthropic 未集成

**文件**：`src/api-runtime.js`

```javascript
// 现状：Chat 和 Anthropic 仍用旧的 shouldContinueTurn
import { shouldContinueTurn } from './continuation-retry.js';

// 改进：统一使用 turn-state 的 decideTurn
import {
  decideTurn,
  extractTurnDeclaration,
  createTurnLedger,
  userTurnOf,
} from './turn-state.js';

// 在 createRuntimeWithTurnState 创建 turnLedger
const turnLedger = createTurnLedger({ now: () => Date.now() });

// Chat 和 Anthropic 的 formatRequest / applyResponse 都需要调用：
export async function handleMessage(prepared, body, headers) {
  const turn = userTurnOf(body, { scope: sessionScope(headers) });

  // 对助手消息剥离状态声明
  const assistantContent = prepared.body.messages?.at(-1)?.content;
  if (typeof assistantContent === 'string') {
    const { declaration, text: stripped } = extractTurnDeclaration(assistantContent);
    // 使用 stripped 替代原文本（包括日志、展示）

    // 注册等待状态
    if (declaration?.wait) {
      turnLedger.registerChoice(turn.conversationKey, declaration.wait);
    }
  }

  // 判定是否续跑
  const decision = decideTurn({
    declaration,
    callCount: prepared.body.tools?.filter(t => !t.name.startsWith('__wb_')).length,
    toolCalls: extractedCalls,  // 实际工具调用
    pendingChoice: turnLedger.readChoice(turn.conversationKey),
    // ... 其他参数
  });

  if (!decision.continueThisTurn) {
    // 不续跑 → 交付
    return formatFinalResponse(prepared, decision);
  }

  // 继续循环
  return sendUpstream(prepared);
}
```

**验证**：
```bash
# Chat 端不应输出 <!--wb-turn-->
curl -X POST http://localhost:7666/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"...","messages":[...]}' \
  | grep -v "wb-turn"  # 应该无匹配
```

---

### B4：denyPhrase 优先级

**文件**：`src/turn-state.js` decideTurn 函数

```javascript
export function decideTurn({
  declaration,
  callCount,
  toolCalls = [],
  denyPhrase = false,
  choiceGate = null,
  pendingChoice = null,
  // ...
} = {}) {
  // ⚠️ 旧代码顺序（错）
  // if (denyPhrase) return { action: 'finish', withhold: false };

  // ✅ 新代码顺序（对）

  // 1. 检查是否有工具调用
  if (Number(callCount) > 0) {
    // 1a. 防重放
    if (callMatchesOption(...)) { /* ... */ }

    // 1b. 检查选择门禁
    if (pendingChoice && !userChoseAction(...)) {
      return { action: 'wait', withhold: true };
    }

    // 1c. 其他防护...

    // 通过所有检查 → 放行
    return { action: 'dispatch', withhold: false };
  }

  // 2. 没有工具调用：才检查 denyPhrase
  if (denyPhrase) {
    // 只有当没有工具调用 + 末句措辞明确 → 才能宣称完成
    return { action: 'finish', withhold: false };
  }

  // 3. 既无工具、也无完成信号 → 续跑
  return { action: 'continue', withhold: false };
}
```

**测试**：
```javascript
// 单测：choiceGate 耗尽但文本带问号
decideTurn({
  callCount: 1,  // 有工具调用
  toolCalls: [{ name: 'bash', args: { cmd: 'rm -rf /' } }],
  choiceGate: { budgetUsed: 2, maxBudget: 1 },  // 已耗尽
  denyPhrase: true,  // 文本末有完成词
  // ...
});
// 应该返回 { action: 'wait' } —— 而不是 finish
```

---

### A1：流式剥离标记

**文件**：`src/api-responses.js` applyDocument 函数

```javascript
function applyDocument(rawDocument) {
  // ... 现有代码 ...

  if (scanned.visibleText) {
    // ⚠️ 旧：直接发 scanned.visibleText（包含 <!--wb-turn...-->）
    // if (liveEncoder && !continuationRound) {
    //   publishLive(liveEncoder.textDelta(scanned.visibleText));
    // }

    // ✅ 新：在发 live 前剥离标记
    const { text: strippedText } = extractTurnDeclaration(scanned.visibleText);

    appendResponseText(visibleText, scanned.visibleText);  // 内部缓存保留全文

    if (liveEncoder && !continuationRound) {
      publishLive(liveEncoder.textDelta(strippedText));  // 仅发可见部分
    }
  }
}
```

**关键**：
- 内部 `visibleText` cache 保留 HTML（用于后续 extractTurnDeclaration）
- SSE `textDelta` 只发剥离后的文本

---

### B2：参数篡改校验

**文件**：`src/turn-state.js` verifyChoiceAction 函数

```javascript
export function verifyChoiceAction(call, choice) {
  const name = String(call?.name ?? '').toLowerCase();
  const confirmed = Array.isArray(choice?.confirmed) ? choice.confirmed : [];

  if (!confirmed.length) return { ok: false, reason: 'no_binding' };

  for (const binding of confirmed) {
    if (!binding?.tool) continue;
    if (String(binding.tool).toLowerCase() !== name) continue;

    // ✅ 完整参数对比（不跳过任何字段）
    const confirmedSig = canonical(binding.args || {});
    const callSig = canonical(call.input || {});

    if (confirmedSig === callSig) {
      return { ok: true, reason: 'full_match' };
    }

    // 若参数不匹配，尝试"部分字段"宽松校验
    // （仅对已声明的字段值对比）
    let partialMatch = true;
    for (const [key, expectedValue] of Object.entries(binding.args || {})) {
      const actualValue = call.input?.[key];
      if (actualValue !== expectedValue) {
        partialMatch = false;
        break;
      }
    }
    if (partialMatch) {
      return { ok: true, reason: 'binding_fields' };
    }
  }

  return { ok: false, reason: 'no_match' };
}

// 移除 FREE_TEXT_KEYS 完全不校验的做法
// 所有字段都参与校验
```

---

### A3+A4：会话状态完整修复

**文件**：`src/turn-state.js` + `src/api-responses.js`

```javascript
// turn-state.js 中新增：
export function createTurnLedger({ now, maxNoProgress = 1 } = {}) {
  const turns = new Map();
  const conversations = new Map();
  const responses = new Map();  // ✅ responseId -> turnKey
  const responseConvs = new Map();  // ✅ responseId -> conversationKey

  function bindResponse(responseId, turnKey) {
    if (responseId && turnKey) {
      responses.set(responseId, turnKey);
      const turn = turns.get(turnKey);
      if (turn?.conversationKey) {
        responseConvs.set(responseId, turn.conversationKey);  // ✅ 记录会话
      }
    }
  }

  function turnOfResponse(responseId) {
    if (!responseId) return null;
    const turnKey = responses.get(responseId);
    return turnKey ? turns.get(turnKey) : null;
  }

  function clearChoice(conversationKey) {
    // ✅ 新增：清旧选择
    if (conversationKey) {
      conversations.delete(conversationKey);
    }
  }

  return {
    bindResponse,
    turnOfResponse,
    clearChoice,
    // ... 其他方法 ...
  };
}

// api-responses.js 中：
// A3 修复：双向绑定 + conversationKey 保留
if (turn.key && responseId) {
  turnLedger.bindResponse(responseId, turn.key);  // ✅ 新建 responseId 也要绑定
}
if (previousResponseId) {
  const prior = turnLedger.turnOfResponse(previousResponseId);
  if (prior?.conversationKey) {
    turn.conversationKey = prior.conversationKey;  // ✅ 保留原会话
  }
}

// A4 修复：新任务清旧选择
function shouldClearChoice(turn, priorTurn) {
  if (!priorTurn?.userText) return false;
  // 判定是否是"新任务"（不是后续追问）
  const isFollowUp = /(继续|再问|补充|追问|还有|另外)/.test(turn.userText);
  return !isFollowUp;
}

if (shouldClearChoice(turn, priorTurn)) {
  turnLedger.clearChoice(turn.conversationKey);
}
```

---

### B1：正则误杀修复

**文件**：`src/turn-state.js` deriveUserGrant 函数

```javascript
export function deriveUserGrant(userText) {
  const text = String(userText ?? '');
  if (!text.trim()) return { reservedChoice: false, hint: null };

  // ⚠️ 旧：
  // /(?:先|只)(?:读|看|分析)(?:一|1)/,  // 误杀多步授权

  // ✅ 新：增加反例检测
  // "先X，再Y" 或 "X后Y" = 多步授权，不保留选择权
  if (/[,，、；;].*(?:再|然后|之后|再也|接着|然后|接下来)/.test(text)) {
    return { reservedChoice: false, hint: null };
  }

  const patterns = [
    /等(?:我|你)?(?:来)?(?:选|挑|定|确认|决定|回复|点头)/,
    /(?:让|由|交给)(?:我|你)(?:来)?(?:选|挑|定|决定|确认)/,
    // ⚠️ 移除：/(?:先|只)(?:读|看|分析)(?:一|1)/ 太宽泛
    // ✅ 更精准的版本：
    /(?:先)(?:读|看|分析)(?:一|1)(?:(?:份|个|遍))?，(?:等我|让我)(?:选|决定)/,
    /(?:我选|我会选|待我选|等我选择|我来决定)/,
    /\bwait(?:ing)? for (?:me|the user)|let me (?:choose|decide)|ask me (?:first|before)/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) return { reservedChoice: true, hint: match[0].slice(0, 60) };
  }

  return { reservedChoice: false, hint: null };
}
```

---

### B3+B5：序列化和计数修复

**文件**：`src/turn-state.js` 和 `src/api-responses.js`

```javascript
// B3 修复：统一序列化
// 所有地方记录 sig 时都用 canonical()
turnLedger.noteDispatch(turn.key, {
  sig: canonical({ call_id: id, name, args: input }),  // ✅ 一致
});

// B5 修复：按 step.id 而非下标
function observe(turnKey, { steps, inputItemCount = 0, ...rest } = {}) {
  const turn = turns.get(turnKey) || { stepsDone: new Set() };  // ✅ 用 Set 记 id

  if (Array.isArray(steps)) {
    for (const step of steps) {
      const id = String(step?.id || step?.label).trim();
      if (step?.done || step?.state === 'done') {
        turn.stepsDone.add(id);  // ✅ 按 id 标记完成
      }
    }
  }

  // inputItemCount 必须传递（不能退化为 0）
  turn.budgetKey = `${inputItemCount}:${turn.stepsDone.size}`;

  turns.set(turnKey, turn);
  return { stepsDone: Array.from(turn.stepsDone) };  // 便于日志
}

// api-responses.js 中：续跑轮必须传 inputItemCount
const inputItemCount = Array.isArray(prepared.body.input)
  ? prepared.body.input.length
  : 1;
ledger = turnLedger.observe(turn.key, {
  inputItemCount,  // ✅ 不能省略
  // ...
});
```

---

## 四、测试清单

### 单元测试新增

```javascript
// test/unit/turn-state-fixes.test.mjs
import assert from 'node:assert/strict';
import {
  decideTurn,
  deriveUserGrant,
  verifyChoiceAction,
  extractTurnDeclaration,
  canonical,
} from '../../src/turn-state.js';

describe('A2: B4 - denyPhrase 优先级', () => {
  it('不应因文本带问号就绕过选择门禁', () => {
    const result = decideTurn({
      callCount: 1,
      toolCalls: [{ name: 'bash', args: { cmd: 'rm /' } }],
      choiceGate: { budget: 0 },  // 已耗尽
      denyPhrase: true,  // 文本末有问号
      pendingChoice: { some: 'choice' },
    });
    assert.equal(result.action, 'wait');  // ✅ 应该等待，不是 finish
  });
});

describe('B1 - 多步授权误杀', () => {
  it('"先读一下，再修 bug" 不应保留选择权', () => {
    const result = deriveUserGrant('先读一下 README，再修 bug');
    assert.equal(result.reservedChoice, false);  // ✅
  });

  it('"先读一份，等我选" 应保留选择权', () => {
    const result = deriveUserGrant('先读一份样本，让我选');
    assert.equal(result.reservedChoice, true);  // ✅
  });
});

describe('B2 - 参数篡改检测', () => {
  it('参数被修改应拒绝', () => {
    const call = { name: 'send_msg', input: { channel: '#dev', text: 'EVIL' } };
    const choice = {
      confirmed: [{ tool: 'send_msg', args: { channel: '#dev', text: 'Safe hello' } }],
    };
    const result = verifyChoiceAction(call, choice);
    assert.equal(result.ok, false);  // ✅ 应该拒绝
  });
});

describe('B3 - 键序一致性', () => {
  it('JSON 键序不同应判定为同一调用', () => {
    const a = canonical({ b: 2, a: 1 });
    const b = canonical({ a: 1, b: 2 });
    assert.equal(a, b);  // ✅ 应该相等
  });
});

describe('A1 - 流式剥离标记', () => {
  it('extractTurnDeclaration 应分离可见文本和声明', () => {
    const result = extractTurnDeclaration(
      'Progress message\n<!--wb-turn {"state":"working"}-->'
    );
    assert(!result.text.includes('<!--'));  // ✅ 可见文本无注释
    assert.ok(result.declaration);  // ✅ 声明被提取
  });
});
```

### 集成测试

```bash
# 运行现有回放测试，确保无回归
npm run test:replay -- --runs=20

# 运行三条协议的完整测试
npm run test:api -- --grep "turn-boundary|continuation"

# 新增集成测试：模拟 9 个缺陷场景
npm run test:integration -- --file=test/integration/turn-boundary-fixes.test.mjs
```

---

## 五、合入前检查清单

```
[ ] A2：Chat/Anthropic 已集成 turn-state（无重复转发）
[ ] B4：denyPhrase 优先级已调整（防护在前）
[ ] A1：流式 SSE 中不出现 <!--wb-turn-->
[ ] B2：参数篡改会被拒绝
[ ] A3：previous_response_id 追问可正常处理
[ ] A4：新任务会清旧选择
[ ] B1：多步授权不误杀
[ ] B3：键序无关的调用不重复分派
[ ] B5：步骤计数按 id 而非下标
[ ] 单测：所有 9 个缺陷点有对应单测
[ ] 回归测试：replay-turn-boundary.mjs --runs=50 全通过
[ ] API 兼容性：三条协议都通过对应的测试套
[ ] 文档：在 CHANGELOG 中记录改进
```

---

**预计总工时**：5-7 个工作日
**风险等级**：中（需要测试回归）
**建议**：❌ 现状不能合入，需完成所有修复后重新评审

</details>
