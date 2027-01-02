# Anthropic Messages API

启动 `wb http` 后，同一个服务同时提供管理页和 Anthropic 兼容入口：

| 方法与路径 | 说明 |
|:---|:---|
| `POST /v1/messages` | 支持流式 / 非流式文本、图片输入、`thinking`、`tool_use` 和 `tool_result` |
| `POST /v1/messages/count_tokens` | 本地保守估算，响应带 `estimated:true` 与 `estimator:"wb-conservative-v1"` |
| `GET /admin` | 独立开关 Anthropic / OpenAI、Responses 持久化与续跑提示，管理客户端 Key |

官方 SDK 示例：

```js
import Anthropic from '@anthropic-ai/sdk';

const client = new Anthropic({
  // 本机回环连接默认免 Key；远程连接必须在 /admin 生成 Key。
  apiKey: process.env.WB_API_KEY || 'loopback',
  baseURL: 'http://127.0.0.1:7666',
});

const response = await client.messages.create({
  model: 'deepseek-v4.1-flash',
  max_tokens: 256,
  messages: [{ role: 'user', content: '只回答两个字：收到' }],
});

console.log(response.content);
```

工具由客户端执行。服务端只返回 Anthropic `tool_use`；客户端执行工具后，用同一个 ID 回传 `tool_result`，下一轮请求即可继续对话：

```js
const first = await client.messages.create({
  model: 'deepseek-v4.1-flash',
  max_tokens: 512,
  tools: [{
    name: 'read_file',
    description: '读取一个文本文件',
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
  }],
  messages: [{ role: 'user', content: '读取 ./README.md 并总结' }],
});

const toolUse = first.content.find((block) => block.type === 'tool_use');
if (toolUse) {
  const messages = [
    { role: 'user', content: '读取 ./README.md 并总结' },
    { role: 'assistant', content: first.content },
    {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: toolUse.id,
        content: '客户端执行工具后得到的文本结果',
      }],
    },
  ];
  await client.messages.create({
    model: 'deepseek-v4.1-flash',
    max_tokens: 512,
    tools: [/* 与上一轮相同 */],
    messages,
  });
}
```

### API 行为与边界

- **共享登录与号池**：读取现有扫码账号的隔离凭证，使用相同的权重、`maxConcurrency`、401 刷新、429 冷却和记账逻辑；不需要单独登录。
- **不启动 CLI**：`/v1/messages` 直接访问 WorkBuddy 上游。移除本机 `codebuddy` 命令后，API 仍可工作；MCP / `wb task` 才会依赖 CLI。
- **鉴权**：回环地址默认免客户端 Key；非回环连接、`requireApiKey=true` 或 `trustProxy=true` 时必须提供 `x-api-key` 或 `Authorization: Bearer`。管理页只保存 Key 的 SHA-256 摘要，明文仅展示一次。
- **真实流式**：可见文本到达即转发。工具调用延后到响应结束统一裁决，随后按 Anthropic 事件格式追加 `tool_use` blocks。
- **结构优先**：合法结构化 `tool_calls` 优先；只有结构化调用全部无效时才回退到文本 DSML。两者同时有效会记录安全 warning，只包含模型、请求 ID、账号、数量和参数哈希，不记录原始参数。
- **DSML 上限**：扫描器默认最多缓冲 2 MiB。超限、畸形或截断时失败关闭，不向正文泄漏 DSML，流式错误后不发送 `message_stop`。
- **推理通道同样过扫描器**：模型有时把工具调用写进思考而非正文。三条协议都为 reasoning 单独跑一个 DSML 扫描器，把调用剥离出来并入仲裁，推理正文里只留可见部分；正文与推理各自独立缓冲，互不串味。推理是辅助通道，**片段畸形只丢弃并告警，不判整轮失败**（正文通道仍然失败关闭）。
- **四层超时**：首字节 60 秒、流中空闲 120 秒、`finish_reason` 后宽限 2 秒、总时长 600 秒。流开始后无法安全换号，只会终止当前响应；账号 inflight 始终释放。
- **SSE 保活**：`message_start` 后每 15 秒发送一次 Anthropic `ping`，防止下游代理因短暂无事件而断开。ping 不代表上游出现了新内容。
- **乱序工具结果**：user message 中排在 text/image 后的 `tool_result` 会自动移到最前，并保持 result 组与剩余块各自的相对顺序；引用未知 `tool_use_id` 的请求返回 400。

### 回合续跑约束

部分客户端把“零工具调用”当作交还控制权。模型在长任务中只报进度就停止时，用户可能需要手动催促。但用户要求先看报告、再决定下一步时，同样的停止是正确行为。

`src/continuation-nudge.js` 为 Responses、Chat Completions 和 Anthropic Messages 共享提示。请求带工具且未显式禁用工具时，在最后一条 user 后插入 system 约束，没有 user 时才追加到末尾。重复提示不会再次插入。

| 模式 | 何时注入 |
| --- | --- |
| `off` | 永不（配置 `false` 或 `WB_CONTINUATION_NUDGE=0`） |
| `auto`（默认） | Responses；或识别为编码 Agent、已有工具往返的其他请求 |
| `always` | 满足工具条件即注入（`WB_CONTINUATION_NUDGE=1`） |

提示要求任务未完成时配合工具调用，允许简短说明进度，并请求模型用 `wb-turn` 声明工作中、等待选择或已交付。它不能代替用户确认。当前只有 Responses 解析这类声明；Responses 的流式增量会先经过有界过滤器，合法声明不会外发，未闭合的声明则按普通正文与终态一致交付。

关闭方式三选一：管理页「回合续跑约束」开关、管理接口
`PATCH /api/api-compat` 传 `{"continuationNudge": false}`、或环境变量
`WB_CONTINUATION_NUDGE=0`。环境变量作为应急开关优先于磁盘配置。

这是提示层约束，不是硬拦截：它降低模型提前收尾的概率，但不改变客户端「无工具调用
即结束」的判定逻辑。真实客户端验证见 `test/live/codex-client-smoke.mjs` 与
`test/live/dsh-client-smoke.mjs`。

### 回合截停续跑（判定层）

提示约束与自动救援是两个独立开关。以下描述 `fix/turn-boundary-ledger` 分支的行为。MCP 子任务不走这些 HTTP 采样逻辑。

- **Responses**：根据进程内台账、用户输入、工具回执、模型声明及截断信息判断。单次请求内至多追加一次救援采样，复用租约与总截止时间，带回首轮 assistant 正文并追加 system 指令。输入和缓存 token 取两轮较大值，输出与推理 token 累加。无进展时可能返回阻塞说明，或给识别出的 Codex 客户端一次 `end_turn:false` 宽限。
- **Chat / Messages**：仍由 `shouldContinueTurn` 判断结束原因、工具策略、末句和续跑次数，救援时追加 user 角色指令。没有 Responses 的跨请求台账，不能假定三种入口的等待行为相同。

**Responses 已把自动推进限制为有界、可解释的动作。** 新工具 ID 必须匹配桥接实际发布过的调用且分类为 `received` 才可能形成进展，失败、未知、重复和无匹配回执都不能刷新额度；普通 `length` 保留为 `incomplete`，`tool_choice:none`、等待、重放和关闭救援时不会继续采样或发放客户端宽限；跨请求预算与一次性宽限也有固定上限。**这些规则的边界仍取决于客户端是否提供结构化失败回执和可靠执行证据，不能替代执行客户端自身的审批与幂等保护。** 详见[范围与回放](turn-boundary-bridge-scope.md)。

**可观测性**：`pool.series.continuation` 记 `CONTINUATION_KEYS` 里的 13 个累计值，
另带按白名单归一化的 `withholdReasons`；`buildStats` 把它透出到
`stats.continuation`——

| 字段 | 含义 |
| --- | --- |
| `cut` | 判定为截停的次数 |
| `retried` | 真的又发了一轮续跑请求的次数 |
| `rescued` | 续跑后当轮拿到了工具调用的次数 |
| `candidate` / `withheld` / `reserved` / `written` | 进入发布闸门的候选数、被扣留数、被白名单选择性保留的数、最终写入终态的数 |
| `receiptMatched` / `progressVerified` | 能归属到已发布调用的回执数、其中真正验证了进展的数 |
| `blocked` / `grace` | 以阻塞说明交付的次数、发放一次性客户端宽限的次数 |
| `shadowDropped` / `versionConflict` | 影子队列饱和丢弃数、版本冲突数 |

`rescued` 在 Responses 最终过滤前计数；是否真的发布要看 `candidate / withheld / written`。
这些计数只记录结构和有限枚举，不写正文、参数或原始身份。

**关闭方式（当前二选一）**：`PATCH /api/api-compat` 传
`{"continuationRetry": false}`、或环境变量 `WB_CONTINUATION_RETRY=0`。环境变量作为
应急开关优先于磁盘配置。默认开启。关闭后不再内部救援，也不发放桥接控制的 Codex 宽限；客户端仍可主动重发，重发请求继续受等待、去重和发布闸门约束。管理页目前只有「回合续跑约束」（提示层的
`continuationNudge`）开关，判定层的 `continuationRetry` 还没有对应的界面开关，
`stats.continuation` 也还没有在面板上展示。

回归测试见 `test/api/turn-boundary.test.mjs`、`test/api/continuation-retry.test.mjs` 与
`test/api/continuation-retry-unit.test.mjs`。用 `node scripts/replay-turn-progress.mjs` 可离线查看跨请求反例。

### Anthropic thinking

`thinking.type` 为必填字段，只接受 `enabled` 或 `disabled`。缺失 `thinking` 或
`thinking.type:"disabled"` 在模型能力已知时向上游转发 `none`；`thinking:{}`、缺少
`type`、未知 `type`、缺少预算或非法 `budget_tokens` 返回
`400 invalid_request_error`。

启用 thinking 时，预算按以下区间映射为具名档位，再按目标模型目录中的支持集合
选择最近值：介于两个支持档位之间时向上取，高于模型最高档时取最高档。

| `budget_tokens` | 初始档位 |
|:---|:---|
| `< 4096` | `low` |
| `4096..16383` | `high` |
| `>= 16384` | `max` |

流式响应使用 `thinking` 内容块、`thinking_delta` 和 `signature_delta`；非流式响应
在正文前返回 `{type:"thinking",thinking:string,signature:""}`。上游没有可验证的
thinking 签名，因此 `signature` 固定为空字符串；严格校验签名的客户端会退化成普通
文本（pi-ai 的 `allowEmptySignature` 分支），而不是报错。

**历史里的思考会归一化后回传，但只走独立的 `reasoning_content` 字段**：

- Chat：assistant 消息上的 `reasoning_content` / `reasoning` / `thinking` 等别名（含
  `content` 数组里的 thinking part）统一折叠成单份 `reasoning_content`，去空、跨轮去重；
  OpenAI 适配器不再丢弃历史思考。
- Anthropic：assistant 的历史 `thinking` 块转成 `reasoning_content`，只取文本；
  `signature` 与 `redacted_thinking` 的密文不回放。
- Responses：客户端回传的 `reasoning` item 取 summary 文本，挂到同一轮对应的
  assistant 消息（优先工具调用块）的 `reasoning_content` 上；持久化记录里的
  `reasoning.summary` 同样保留。
- 为什么不再整条丢弃：WorkBuddy 网关接受 assistant 的 `reasoning_content` 作为历史
  思考上下文，它和可见正文是两个通道；把思考折进 assistant 正文才会让模型把思考当成
  自己上一轮说过的话并继承格式（曾因此泄漏 `<prior_reasoning>`）。独立字段既保住多轮
  推理连续性，又避免正文被污染；去重和只留一份是为了防止长会话反复累加旧思维链。
- `include: ["reasoning.encrypted_content"]` 与 `encrypted_content` **不支持**：上游
  不产生该字段，桥接无法伪造，只能忽略。依赖加密思考回放的客户端会退化成普通文本。

流式和非流式的 usage 都在 `output_tokens_details.reasoning_tokens` 中报告 reasoning
token。上游可能在 `reasoning_tokens:0` 时仍通过 `reasoning_content` 返回有效的思考
内容，判断是否思考时应同时检查这两个信号。

`none` 是尽最大努力关闭，不保证所有上游模型都停止思考。三条协议用同一套判定：
**只有客户端显式要求关闭**（Anthropic `thinking.type:"disabled"`、Responses
`reasoning.effort:"none"`、Chat `reasoning_effort:"none"`）时，bridge 才隐藏上游返回的
reasoning 正文；若此时上游仍返回非空 `reasoning_content`，服务端为该请求记录一条不含
正文的 warning，并如实保留上游报告的 reasoning token。**没写档位不等于要求关闭**——
那种请求照常返回推理正文，否则会静默砍掉既有功能。

`count_tokens` 是确定性本地估算，不是 Anthropic 官方 tokenizer。中英文混合和长上下文可能有明显误差，**不得用于精确计费或裁剪刚好达到上下文上限的请求**；实际请求仍应处理上游的 `context_length_exceeded`。

