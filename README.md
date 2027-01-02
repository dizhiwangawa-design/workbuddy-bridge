# workbuddy-bridge

> 把 WorkBuddy 接成三种标准入口：**MCP 子 Agent**、**Anthropic Messages API** 与
> **OpenAI Chat Completions / Responses API**。
>
> Claude Code / DeepSeek Harness / Codex / Cursor / OpenCode / Windsurf / Gemini CLI / Cline 通用。
>
> 登录一次，MCP 任务与 API 请求共享同一套账号池和客户端 Key；API 直连
> WorkBuddy 上游，不启动 CLI。运行时要求 Node.js `>=22.18`（Responses 持久化使用内置
> SQLite）。

![管理页：用量看板、账号池与 API 兼容配置](assets/pool-dashboard.png)
---

## 这解决什么问题

WorkBuddy 能力很强，但它是「一个 App」。你在 Claude Code 里写代码时想让它顺手处理一下报表、生成 PPT、跑一遍长链路调研，只能切窗口、复制粘贴、再把结果搬回来。

Windsurf、Cursor 这些客户端各有各的 MCP 生态，官方没有提供「反向 MCP」让它们把 WorkBuddy 当子 Agent 调。

本项目提供三条入口：

1. **MCP**：任意 MCP 客户端通过 `workbuddy_task` 把任务交给 WorkBuddy；这条路径仍用 `codebuddy -p` 执行文件类长任务。
2. **Anthropic Messages API**：标准 Anthropic SDK / 客户端直接请求 `/v1/messages`，支持真实流式文本、`thinking`、`tool_use` / `tool_result` 和 `count_tokens`；这条路径直接请求 WorkBuddy 上游，不启动 CLI。
3. **OpenAI Chat Completions / Responses API**：兼容客户端可使用
   `/v1/chat/completions`、`/v1/responses`（HTTP/SSE 与原生 WebSocket）、
   `/v1/models`；支持流式文本、function 工具、思考提示和 Responses 工具协议，
   直接请求 WorkBuddy 上游，不启动 CLI。

三个入口共享登录凭证、多账号隔离、号池调度、并发限制、用量统计和管理界面：

- **网页登录**：不用先手工登录一次，Agent、终端或管理页里直接出二维码 / 官方登录链接，也可用手机号验证码；
- **多账号隔离**：一个账号一个独立配置目录和 HOME，公司号 / 个人号互不污染；
- **号池调度**：按权重、用量、并发和冷却选号；401 刷新、429 冷却、失败换号；
- **协议归一化**：把结构化 `tool_calls` 与文本里的 DSML 调用隔离解析，最终只输出一组合法 `tool_use`。

## 架构

```
  Claude Code / DeepSeek Harness / Codex / Cursor / OpenCode / Windsurf …
        │                                 Anthropic / OpenAI SDK 与兼容客户端
        │ MCP (stdio / HTTP)                                   │ HTTP
        │ workbuddy_task / workbuddy_login / …   │ /v1/messages  /v1/chat/completions  /v1/responses
        ▼                                                      ▼
  workbuddy-bridge            ← 本项目
        ├── 账号与凭证：~/.workbuddy-bridge/profiles/<name>
        ├── 网页登录：官方 plugin handoff → 授权链接 / 二维码 / 手机验证码
        ├── 共享号池：鉴权 / 权重 / 并发 / 冷却 / 记账
        ├── 管理页：账号、用量、API 开关、客户端 Key
        ├── MCP 执行：codebuddy -p --output-format stream-json
        └── API 执行：协议转换 → 上游 SSE → DSML 清洗 → 标准协议响应
             取消/背压 → SQLite 或 0600 死信 → 审计和合法终态
                 │                                      │
                 ▼                                      ▼
       codebuddy CLI（仅 MCP / CLI）        WorkBuddy /v2/chat/completions
                 │                                      │
                 └───────────────► WorkBuddy 服务 ◄─────┘
```

MCP 路径继续使用 CLI，因此文件写入和工具执行语义与 WorkBuddy 本体一致。**登录不再依赖 CLI**：桥接直接调用 WorkBuddy 官方登录接口拿到授权链接（官方页同时支持扫码与手机号验证码），或直接走手机验证码接口，把 token 写进账号隔离目录。API 路径使用这份凭据直接请求 WorkBuddy 上游；只对已知通道签名做兼容清洗，不复用 reverse-proxy 的 GPL 源码。API 与 MCP 的账号并发、成功率和 token 记账进入同一号池。

代码层面是模块化单体：一个进程、一套部署，内部按职责划边界。用户回合（授权、待办、选择点、续跑预算）已经收进 `src/turn/`，由 `controller.ts` 固定“观察 → 判定 → 提交”的顺序；`decision.ts` 是不碰网络与连接的纯函数。模块清单、依赖方向与后续拆分路线见 [docs/architecture.md](docs/architecture.md)。开发时 TypeScript 由 Node 原生剥类型直接运行（≥ 22.18），不需要构建；发布包走 `npm run build` 产出 `dist/`，见[开发](#开发)一节的「发布包的构建与验证」。`npm run typecheck` 做严格类型检查。

## 快速开始

```bash
# 1. 前置：装好 WorkBuddy CLI（只需一次；仅用 Anthropic / OpenAI API 可跳过）
npm i -g @tencent-ai/codebuddy-code

# 2. 装桥接
git clone https://github.com/dizhiwangawa-design/workbuddy-bridge.git
cd workbuddy-bridge
npm install
npm link          # 之后可以直接用 wb 命令

# 3. 登录（终端里会打出二维码；打开链接是官方登录页，支持扫码或手机号验证码）
wb login

# 4. 注册到你已安装的 Agent
wb install

# 5. 有多个号？再登一次
wb login --account alice

# 也可以直接在终端用手机号验证码登录（不启动 CLI）
wb login --phone 13800138000

# 6. 启动管理页、Anthropic API 与可选 OpenAI API
wb http --port 7666
# 启动后默认地址：
# OpenAI base URL    http://127.0.0.1:7666/v1 （默认关闭）
# Anthropic base URL http://127.0.0.1:7666    （默认开启）
# Admin              http://127.0.0.1:7666/admin
# Health             http://127.0.0.1:7666/health
```

`wb install` 会自动探测并写入：

| 客户端 | 配置文件 |
|:---|:---|
| Claude Code | `~/.claude.json` |
| DeepSeek Harness | `~/.dsh/profiles/<profile>/cordis.patch.yml` |
| Codex CLI | `~/.codex/config.toml` |
| Cursor | `~/.cursor/mcp.json` |
| OpenCode | `~/.config/opencode/opencode.json` |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` |
| Gemini CLI | `~/.gemini/settings.json` |
| Cline (VS Code) | `.../saoudrizwan.claude-dev/settings/cline_mcp_settings.json` |

不在列表里的客户端：`wb install --print` 拿一段通用 JSON，手工粘进去即可。

重启 Agent，然后直接说：

> 让 workbuddy 读一下 ./reports 里的 CSV，出一份中文月度总结

## Anthropic Messages API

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

**Responses 已把自动推进限制为有界、可解释的动作。** 新工具 ID 必须匹配桥接实际发布过的调用且分类为 `received` 才可能形成进展，失败、未知、重复和无匹配回执都不能刷新额度；普通 `length` 保留为 `incomplete`，`tool_choice:none`、等待、重放和关闭救援时不会继续采样或发放客户端宽限；跨请求预算与一次性宽限也有固定上限。**这些规则的边界仍取决于客户端是否提供结构化失败回执和可靠执行证据，不能替代执行客户端自身的审批与幂等保护。** 详见[范围与回放](docs/turn-boundary-bridge-scope.md)。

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

## OpenAI Chat Completions / Responses API

管理页的 **OpenAI 协议** 开关只控制 OpenAI 路由；默认保持关闭，开启后可通过
同一端口使用以下接口（管理页继续提供独立 OpenAI 开关）：

> 第三方客户端里的 **API 地址 / API Base URL** 应填写
> `http://127.0.0.1:7666/v1`，不要填写 `/v1/responses` 或
> `/v1/chat/completions`。协议选择只决定生成请求使用哪条路由；模型目录始终从
> `http://127.0.0.1:7666/v1/models` 获取。

| 方法与路径 | 当前范围 |
|:---|:---|
| `POST /v1/chat/completions` | 流式 / 非流式文本、图片、function 工具与多轮 `tool` 续传 |
| `POST /v1/responses` | 非流式 JSON、SSE、`previous_response_id` 续接 |
| `WS /v1/responses` | 原生 `response.create` / `response.interrupt` 命令 |
| `GET /v1/responses/:id` | 查询保存的完成或取消片段 |
| `GET /v1/models` | 读取按 endpoint 与账号 UID 缓存的 WorkBuddy 模型目录；不可用时返回带 `wb_source:"fallback"` 的稳定列表 |
| `GET /v1/models/:id` | 查询目录中的单个模型；未找到返回 `404 model_not_found` |

```js
import OpenAI from 'openai';

const client = new OpenAI({
  apiKey: process.env.WB_API_KEY || 'loopback',
  baseURL: 'http://127.0.0.1:7666/v1',
});

const response = await client.chat.completions.create({
  model: 'deepseek-v4.1-flash',
  stream: false,
  messages: [{ role: 'user', content: '只回答两个字：收到' }],
});

console.log(response.choices[0].message.content);
```

OpenAI 工具由客户端自行执行。把响应中的 assistant 消息和带相同 `tool_call_id`
的 `role:"tool"` 结果加入历史，再发起下一轮：

```js
const tools = [{
  type: 'function',
  function: {
    name: 'read_file',
    description: '读取一个文本文件',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
  },
}];
const messages = [{ role: 'user', content: '读取 README.md' }];
const first = await client.chat.completions.create({
  model: 'deepseek-v4.1-flash',
  messages,
  tools,
});
const message = first.choices[0].message;
const call = message.tool_calls?.[0];
if (call) {
  messages.push(message);
  messages.push({
    role: 'tool',
    tool_call_id: call.id,
    content: '客户端执行工具后的文本结果',
  });
  await client.chat.completions.create({
    model: 'deepseek-v4.1-flash',
    messages,
    tools,
  });
}
```

OpenAI 与 Anthropic 路由共用客户端 Key，也共用现有号池和登录凭据。管理页 OpenAI
开关默认关闭，开启后生效；关闭时会同时关闭 Responses 持久化和续跑提示，这两个子开关
不能单独越过 OpenAI 主开关。协议边界如下：

> 当前适配目标是主流 SDK 的可互操作子集。Chat 旧的 `functions`、Responses 的
> `file_id` 与未声明工具类型不会被静默接受，而是返回明确 400。

- Chat `stream: true` 返回标准 SSE：文本立即转发，思考提示透传
  `reasoning_content`，最后只发送一个合法的 `finish_reason` 和 `[DONE]`。生产环境每
  15 秒发送一次 keepalive 空 `choices` chunk，不伪造完成或工具调用。
- 思考提示来自上游 `reasoning_content`，同样会过 DSML 扫描器：写进思考通道的
  `tool_calls` 会被剥离成真正的工具调用，`reasoning_content` 里不会留下原始标记。
- `tools` 支持 OpenAI function 工具；`tool_choice` 支持 `auto` / `none` /
  `required` / 指定函数。历史 assistant `tool_calls` 与 `role:"tool"` 的
  `tool_call_id` 可续传。关闭 API 配置中的工具开关时返回
  `400 tools_disabled`；旧版 `functions` / `function_call` 返回
  `400 tools_not_supported`。Chat 当前不支持 `parallel_tool_calls`；Responses
  支持 `parallel_tool_calls:false` 和 `allowed_tools`。
- 工具声明优先使用上游结构化 `tool_calls`；仅在结构调用无效时使用已有 DSML
  扫描器恢复文本形调用。未声明 tools 时清洗 DSML，不向客户端泄漏标记。
- Chat 与 Responses 接受 URL 和 data URL 图片；`file_id` 明确返回
  `400 file_id_not_supported`，不读取或上传文件。
- Responses 支持 `function`、`custom`、`namespace`、`local_shell`、`shell`、
  `apply_patch` 工具声明；其余未识别的工具返回 `400 unsupported_tool_type`。响应式
  客户端常驻声明的上游托管工具 `web_search*`、`web_fetch`、`computer_use*`、
  `file_search`、`code_interpreter`、`image_generation`、`mcp`、`container` 不会转给
  上游，也不报错：它们被静默剔除，指向它们的 `tool_choice` 降级为 `auto`。Codex 的
  `web_search` 取值为 `live` / `cached`（默认就是 `live`）时会声明
  `{type:"web_search"}`，dsh 的 `web_fetch` 同理；两者都走这条剔除路径，所以客户端
  侧不必再关掉内置搜索。Response 的 reasoning 事件来自上游文本，不代表新增了
  独立的私有推理通道。
- 上游给出 `finish_reason` 前的无完成原因断流会失败关闭并返回
  `502` / Responses failed 事件，不把半截回答伪装成正常完成。Responses 的
  `length` 截断返回 `status:"incomplete"`：明确达到 `max_output_tokens` 时原因是
  `max_output_tokens`，否则是扩展原因 `upstream_length_limit`。
- Chat 的 `n` 只能为 `1`。Embeddings、Audio、Batch、Fine-tuning 不在本次范围；
  Responses 的 `file_id`、MCP server/container 等未实现工具类型也明确拒绝。
- 客户端 Key、协议开关、错误形状沿用共享的 API 兼容层；远程访问仍需配置 Key。

### 推理档位

Chat Completions 的顶层 `reasoning_effort` 与 Responses 的
`reasoning.effort` 接受不区分大小写的 `none`、`minimal`、`low`、`medium`、
`high`、`xhigh`、`max`。`minimal` 按 `low` 处理；目标模型缺少精确档位时向上取
最近支持值，同时保留模型支持的 `medium` 与 `xhigh`。

档位能力来自所选账号的上游模型目录，不使用模型名前缀猜测：

- `supportedEfforts` 数组按该模型的真实集合归一化。
- 单值 `reasoning.effort` 表示该模型唯一的非关闭档位；例如声明 `medium` 的模型
  会接收 `medium`，不会因为客户端要求 `high` 就改成 `high`。
- 已知支持 reasoning 的模型在请求缺少档位时显式接收 `none`。
- **只有**「目录明确知道该模型且明确说它没有可用档位」才不发送（`wb_reasoning.known`
  为 `true` 且 `form: "none"`）。两种「目录给不出答案」都**透传客户端声明的档位**：
  模型不在目录里（未预热、超时），以及上游只是没写 `reasoning` 字段
  （`known: false`，真实目录 36 个模型里有 9 个，如 `default`、`glm-4.6`）。后者是
  本次修复的重点：元数据缺失不等于不支持，实测上游对这些模型照样接受任意档位。
- 客户端显式要求 `none` 时一律照发，不会因模型元数据被改写。
- Responses 的 `reasoning.effort` 回显实际转发值；它可能与客户端请求值不同。
- 401 换号重试后，三条协议都会按**新账号**的模型目录重新解析档位。历史上只有
  Anthropic 这么做，另两条会带着旧目录的结论继续发请求。
- 未知档位名返回 `400 invalid_reasoning_effort`。这是对 Chat 过去静默透传行为的
  有意变更。

模型目录在每个上游 endpoint 与账号 UID 的组合上缓存 10 分钟，模型列表和请求归一化
读取同一份快照。`GET /v1/models?refresh=true` 或
`GET /v1/models/:id?refresh=true` 强制刷新；刷新失败时继续使用旧快照，并把列表
来源标为 `stale`。模型行中的 `wb_reasoning` 字段展示归一化后的能力声明。
模型行同时输出 `input`、`input_modalities` 与
`architecture.input_modalities`；上游目录声明 `supportsImages:true` 时三者都会
包含 `image`，让客户端能在发请求前正确启用图片输入。

Responses 的持久化和可靠性规则：

- `store:true` 且管理设置开启 `responsesPersistence` 时，完成响应和主动取消/断连的
  可见片段写入 `node:sqlite` 数据库；最多 256 条、32 MiB、24 小时，内存热缓存最多
  64 条。`previous_response_id` 续接会按 `call_id` 配对工具历史，并支持内嵌 item 和
  output 早于 call 的稳定排序。
- 每条记录的文本总量上限 256 KiB，按**条目保底**分配：每个文本槽（assistant 文本、
  reasoning 摘要、`function_call.arguments`、`custom_tool_call.input`）先拿走
  `min(自身字节, 4 KiB)`，剩余预算再按顺序分配。这样一段大 `apply_patch` 不会把后面的
  assistant 消息清成空串。截断处写 `…[bridge-truncated: N bytes]`；
  被截断的 `function_call.arguments` 会替换为合法 JSON
  `{"_bridge_truncated":true,"bytes":N,"preview":"…"}`，避免回放拿到坏参数。
- **回合影子写入默认关闭，显式试点才开启。** 仅在 `responsesPersistence` 开启、
  请求显式 `store:true` 且运行时开启试点（`turnShadow:true` 或环境变量
  `WB_TURN_SHADOW=1`）时，正常收尾的回合投影才异步写入
  `turn_shadow_snapshot`；队列限长、饱和丢弃、失败只告警，不参与请求判定，
  也不保存正文、工具参数或原始签名。注入的 store 以自身的 `shadow` 门为准。
- SQLite 事务写入预算 2 秒；数据库失败时才写独立 JSONL 死信，权限固定 `0600`，
  预写、`response_id` 幂等，进程启动只重试一次，成功保存后原子移除。普通 RST 或
  WS 断连在 SQLite 成功时不会虚报死信成功。
- 主动取消先停止上游读取、释放号池租约、持久化片段，成功后才发送协议收尾。Chat 使用
  合法 `finish_reason:"stop"` + 单一 `[DONE]`；Anthropic 使用
  `message_delta(stop_reason:"canceled")` + `message_stop`。RST 不伪造成功取消，
  只保存已经可见的正文；半截工具参数不成为可执行调用，失败和超时也不伪装成取消。
- SSE 生产 keepalive 为 15 秒；流控软阈值 256 KiB、硬阈值 1 MiB。硬阈值触发时立即
  取消上游、释放租约并以 `BACKPRESSURE_OVERFLOW` 审计，writer 不保留无限原始事件或
  已发送正文。
- Responses WebSocket 同一连接最多持有一条活动生成租约；新 `response.create` 先中断
  并等待旧租约释放。主动 Close、RST、连接消失和心跳超时走同一个幂等取消路径。
  服务端协议 Ping 为 15 秒，Pong 宽限 10 秒；超时后先取消上游、释放租约，再关闭传输。
  测试夹具可用短间隔注入这些阈值，生产固定为 15 秒 / 10 秒。

Anthropic 的 `top_k`、`mcp_servers`、container、文档附件和流式响应中的工具块原位交错暂不支持；相关请求或
content block 明确返回 `400 invalid_request_error`。`cache_control` 仅作为缓存提示剥离不报错；
`tool_result` 中的图片会提取到紧随其后的 `user` 消息中以 `image_url` 转发给支持视觉的模型。
兼容 Claude Code 2.1+ 的 `thinking.type: "adaptive"`、`output_config.effort` 与消息内 `role: "system"`。 对 Claude Code auto 模式的安全审核（分类器）请求，桥接将推理档位固定为 `none` 以关闭思考、降低审核延迟；如需单独指定审核模型，可在管理页 API 设置中填写「安全审核模型」（对应 `classifierModel` 配置，留空则跟随客户端请求模型）。

## 号池：多账号 + 自动分配负载

v0.2 起，多个扫码账号不再只是「手动切换」，而是一个可调度的池子。`workbuddy_task` 不指定 `account` 时默认 `auto`，由调度器挑号；某个号挂了会自动换下一个。v0.3 补了完整用量看板；v0.4 加入 Anthropic API、DSML 安全归一化和共享号池的 API 并发控制；OpenAI Chat Completions 与 Responses 沿用同一号池、鉴权层和持久化取消路径。


### 调度规则

每一轮选号按顺序做两件事：

1. **硬过滤**：停用 / 未登录 / 冷却中 / 并发已满 / 当日预算用尽 → 本轮不参与
2. **排序取第一个**：
   - `balanced`（默认）：先给当前没在跑的号（突发流量不叠在同一个号上），再比「当日 token ÷ 权重」，最后比「最久未使用」
   - `round-robin`：按权重展开成环形队列顺序轮转，游标持久化，跨进程也能保持均匀

失败处理：

| 情况 | 处理 |
|:---|:---|
| 未登录 / 登录失效 | 标记 `unauthorized`，立刻换下一个号；重新扫码后自动恢复 |
| 429 / 额度不足 | 上游给了恢复时刻（`Retry-After`、`retry-after-ms`、`x-ratelimit-reset`、报文里的「将在 … 重置」）就按时刻冷却；给不出来才指数退避 1 → 2 → 4 … 分钟、上限 30 分钟。冷却绑定到失败模型 |
| 超时 / 调用方取消 | 不重试，原样返回 |
| 其他错误 | 记一次失败，原样返回 |

429 冷却记录绑定到请求模型，不把账号整体判死：同一账号显式请求其他模型仍可调度。
桥接不会因为 429 自动切换模型，默认模型和调用方指定的模型保持不变。旧版账号级冷却
记录仍按“全部模型冷却”迁移，直到自然过期或手动重置。

**换号有个前提**：任务还没产出任何内容。已经写了文件、或已经吐出半截答案的任务不会重跑——重复执行的副作用比失败更麻烦。

**只有一个号时换号等于原地重试**，只会把限流放大一轮：这种情况直接把 429 和 `Retry-After`
透给客户端，由调用方自己等，而不是替它反复撞墙。

### 单账号并发怎么开

一个账号能否同时承接多个请求，由该账号的 `maxConcurrency` 决定，默认 **1**（串行）。改它是运行时配置，
不需要重启，也不需要发版：

```bash
wb pool concurrency alice 3                  # 单号放到 3 个槽位
wb pool concurrency alice 1                  # 出问题立刻改回来
curl -X PATCH localhost:7667/api/pool/alice -d '{"maxConcurrency":3}'   # 等价的管理接口
```

管理面板的账号卡片上也有「并发 N」按钮，1–10 之间可调（写入前会夹在这个区间里，手滑写 999 不会打穿号池）。

档位建议：

| 场景 | 建议 |
|:---|:---|
| 单人使用、偶尔并行 | 1（默认）就够 |
| 2–3 个会话并行（编码代理多开） | **3** —— 实测安全区 |
| 批量任务 / 多客户端 | 3–5，并盯住 429 次数 |
| ≥8 | 不作为默认；短请求实测能过，长流式高并发没有验证 |

真实约束是三条取小：`账号数 × 每号槽位`（软件闸门）、上游 token 速率（未知，需实测）、当日额度剩余
（并发只缩短排队，不改变总配额，反而更早烧完）。并发上限提上去之前先看两个数——面板卡片的
**峰值并发**与**今日 429 次数**；爆发 429 就把槽位改回 1，这是配置项，随时可退。

`maxConcurrency=3` 时打 4 个并发，第 4 个会在选号阶段被拒（503 `POOL_EMPTY`，原因写明「并发已满」），
前 3 个不受影响。

### 额度怎么算

WorkBuddy 没有公开的额度查询接口，桥接只使用 CLI 或 API 实际返回的用量，所以这里刻意不编数字：

- **已用**：真实数据。MCP 路径从 CLI `result.usage` 取 `input_tokens` / `output_tokens` / `cache_read_input_tokens`；API 路径从上游 `usage.prompt_tokens` / `completion_tokens` 记账。
  实测 CLI 0.2.x 的 `input_tokens` **已经包含**缓存读取部分，所以总输入就是 `input_tokens`，不再二次相加——之前多算一遍会让用量虚高近一倍
- **剩余**：需要给账号设一个每日预算（`budgetTokens`）。设了才算得出剩余和百分比，并据此停派；不设就只显示用量，不做拦截
- **缓存命中率** = `cache_read_input_tokens ÷ input_tokens`（夹在 100% 以内：上游偶尔会报一个比
  `input_tokens` 还大的 cached，那是原生 Anthropic 口径，不是我们算错了）
- **三种速度口径互不替代**：

  | 指标 | 分子 / 分母 | 回答什么 |
  |:---|:---|:---|
  | 首字延迟 `ttftMs` | 请求发出 → 首个可见增量（正文 / 推理 / 工具调用任一） | 首字多慢 |
  | 解码速度 `decodeThroughput` | `decodeTokens ÷ decodeMs`（首增量 → 结束） | 模型本身多快，与 dsh 的 `decodeTokens/decodeMs` 同口径 |
  | 端到端吞吐 `throughput` | `output_tokens ÷ 全时长`（含排队、首字节、慢客户端写） | 这个客户端有多快 |

  面板 KPI 显示的是**解码速度**；首字延迟与端到端吞吐作为副行。只有后两者都观测不到时对应字段为
  `null`（而不是 0），避免把「没有样本」画成「速度是 0」
- **官方积分**：管理页通过官方积分接口显示各账号的可用积分、最近用量、过期与刷新时间；每 30 秒刷新一次。总积分只累加查询成功且可量化的余额：查询失败、未知和不限量都不混入有限积分，失败显示失败/`—` 而不是 `0`。积分历史按成功快照的周期已用量差值累计，周期回补记重置、失败和缓存命中不记用量；`/api/stats` 返回区间消耗、刷新完整度和分账号报告。本地 token / 每日预算属于桥接用量口径，不是官方积分，也不做费用换算

明细保留：小时桶 16 天、天桶 400 天、最近请求 160 条。够画一整年热力图，又不会让 `pool.json` 无限膨胀。

如果你们的部署能拿到官方额度（企业网关、内部计费接口等），可以用 `WB_QUOTA_CMD` 把真数据接进面板：

```bash
export WB_QUOTA_CMD='my-quota --account "$WB_ACCOUNT" --json'
# 需要输出：{"limit":120000,"used":48000,"remaining":72000,"unit":"tokens"}
```

调度仍以本地预算为准，外部额度只用于展示——避免一个探针失败就把整池停掉。

### 管理界面

```bash
wb http --port 7666   # 管理页默认 http://127.0.0.1:7666/admin
# 或只开管理服务：wb admin（默认 7667）
```

页面是五个视图的控制台：总览（KPI 卡片 + Telemetry Series 时序图 + 实时请求流）、账号池、API 网关、实时请求与活跃热力。

**顶部看板**，区间可切今日 / 近 3 日 / 本周 / 本月 / 近 30 日 / 全部：

| 区块 | 内容 |
|:---|:---|
| KPI | Token 消耗（输入 / 输出 / 缓存读写拆分）、请求数、解码速度（副行给首字与端到端）、缓存命中率、总积分（周期用量条 + 完整 / 部分 / 失败状态）、成功率环 |
| 时序图 | Token / 请求数 / 吞吐量 / 缓存率 / 积分五视图，积分图展示区间消耗、重置与刷新完整度；按区间自动切小时或按天聚合；曲线用单调三次插值（平滑且不过冲基线） |
| 最近请求 | 实时活动流：时间、模型、账号、token、耗时，失败的标红 |
| 工作回潮 | GitHub 风格年度热力图，按 token 量分五档；右侧是活跃天数、总请求、总 token、峰值日 |

环比取「等长的上一段」：今日对昨日同时段、本周对上周、30 天对前 30 天。「全部」区间没有上一段，显示 `—`。

**账号池**每张卡上能看到：

- **额度**：剩余 token / 预算、今日已用、缓存占比；没设预算时明确显示「未设每日预算」，不会假装是 0
- **负载**：今日请求数、成功率、今日 token / 预算、缓存命中率、当前并发 / 上限、峰值并发、今日 429、平均耗时
- **官方积分**：个人 / 企业、可用积分、周期用量条、本账号区间消耗/刷新/重置、最近用量（已用 / 总量）、过期时间、最近刷新时间；查询失败、未查询或不限量明确标识，不用 `0` 顶替
- **状态**：可用 / 冷却中（带倒计时）/ 未登录 / 已停用，左侧色条同步
- **操作**：登录（弹窗直接出二维码，官方页支持手机号验证码）、测试、设预算、重置冷却、调权重、启停、删除

**API 兼容区**支持：

- API 总开关，以及 Anthropic 与 OpenAI Chat Completions / Responses 的独立协议开关；
- 流式响应、工具调用、通道兼容清洗的运行时开关；OpenAI Chat 在关闭流式后会对 `stream:true` 返回 `400 streaming_disabled`；
- Responses 持久化与续跑提示的独立开关；OpenAI 关闭时二者不可用，持久化关闭时续跑提示不可用；
- Anthropic `thinking` 与 OpenAI `reasoning_effort`：按所选账号和 endpoint 的模型目录归一化档位，`/v1/models` 与请求转发读取同一份目录快照；
- 上游地址、默认模型（默认 `deepseek-v4.1-flash`）和首字节 / 空闲 / 总超时 / 排队等待；DSML 扫描上限由 `config.json` 的 `apiCompat.dsmlMaxBufferBytes` 配置；
- 排队等待 `queueWaitMs`（默认 5000）决定号池并发满时的处理：先在这段时间内退避重试选号，仍无可用账号才回 `503 POOL_EMPTY`；填 0 恢复「立刻失败」；
- 鉴权策略：所有连接要求 Key、远程连接要求 Key、信任反向代理；
- 客户端 Key 生成、全部重置、明文一次性查看 / 复制、掩码列表和删除；
- “测试 OpenAI 文本”和“测试 Anthropic 工具”：两者都走实际 runtime 与号池租约；Anthropic 测试执行一次 `tool_use` → `tool_result` 两轮探测，结果只显示 `ok`、账号、耗时和错误码，不显示提示词、token、完整 Key 或工具原文。

账号池标题汇总可用 / 总数、今日 token、今日请求数与当前调度策略，策略下拉即时生效。看板数据走 `GET /api/stats?range=today|3d|week|month|30d|all`，前端每 5 秒轮询一次。

### 命令行

```bash
wb pool                        # 表格总览
wb pool strategy round-robin   # 切换策略
wb pool weight alice 3         # 权重调到 3
wb pool disable alice          # 停用
wb pool reset alice            # 清冷却与失败计数
wb pool test alice             # 发一条最小请求验证
wb pool concurrency alice 3    # 单号并发槽位（1-10，超出会被夹住）

wb checkin                     # 全号池一键签到（领取当日积分）
wb checkin --no-claim          # 只查活动与今日状态，不领取
wb checkin --account alice     # 只签一个号
```

> 签到打的是 billing 端点（`/v2/billing/meter/*`），与聊天上游不同源，所以基址
> 单独配置（`apiCompat.checkinBaseUrl`，默认 `https://www.workbuddy.cn`），但走
> 同一套主机校验。签到**不占号池租约、不参与调度**：一个号签到失败不会影响它接
> 任务，也不会把号打进冷却。管理页的「一键签到」按钮与 `POST /api/checkin` 走的是
> 同一份实现。
>
> 官方积分查询同样打 billing 主机，基址可用 `apiCompat.creditsBaseUrl` 单独覆盖
> （默认 `https://www.workbuddy.cn`），并和聊天/签到一样走 `assertUpstreamHost`
> 校验。查询结果只做进程内 30 秒缓存，重启自动清空，不落盘。

> 并发计数是进程内运行态，重启后自动归零。同一个 bridge 进程内的 MCP 任务和 API 流会共同遵守账号的 `maxConcurrency`；如果分别启动多个 stdio MCP 进程或多个 HTTP 服务，各进程会独立计数，需要全局并发限制时应统一连接同一个 HTTP 服务。

### 号池落盘：为什么不是每个请求写一次

`pool.json` 接近 100 KB，其中约六成是面板的时序数据（`series.events` 160 条 + 小时 / 天桶）。
过去 `beginTask` 和 `endTask` 各做一次 `loadPool()` + `savePool()`，等于**每个请求两次全量解析 + 两次全量
重写**；12 并发时每波就是 24 次、约 2.3 MB 的同步 I/O。现在分两层：

| 写入类型 | 触发点 | 策略 |
|:---|:---|:---|
| 配置 / 结构 | `updateAccount`、`setStrategy`、加删账号、`syncPool` 对齐 | 同步立刻落盘 |
| 冷却 / 未登录 | 429、额度不足、`AUTH_REQUIRED`、重置冷却 | 同步落盘（丢了会立刻再撞一次限流） |
| 统计 | `beginTask` 的 `lastUsedAt`、`endTask` 的 req/token/ms/事件样本、`rrCursor` | 合并写：空闲 500 ms 后写，持续有流量时最多 2 秒一次 |

读取侧同样有缓存：只有磁盘签名（ino + mtime + size）变了才重新解析，所以「每个请求两次 100 KB 解析」
降到每秒一次 `statSync`。退出时会把合并窗口里的统计补完（`exit` + `SIGINT`/`SIGTERM`/`SIGHUP`，
没有别的信号处理者时才由这里 `exit(0)`，Ctrl+C 仍然可用）。

别的进程（`wb pool concurrency`、另一个 bridge）改了文件时按「**配置以磁盘为准、统计以内存为准**」合并：
用户刚改的槽位立刻生效，本进程还没落盘的计数也不会被一份更旧的快照覆盖。已知代价：对方写入时若把
尚未落盘的冷却带走了，那个号会再撞一次 429 才重新进冷却——所以冷却写是同步的。

实测（`node .wbperf/bench-pool-writes.mjs`，100 KB 的池）：一波 12 并发的 24 次 begin/end 从
**24 次 / 2.34 MB** 降到 **1 次 / 96 KB**；`beginTask` 从 1.04 ms 降到 0.01 ms，`endTask` 从
1.11 ms 降到 0.02 ms。

## 登录怎么工作的

WorkBuddy 的登录入口是官方登录页（也可以直接用手机号验证码）。桥接直接调用官方登录接口，**不再启动 `codebuddy` CLI，也不使用伪终端**：

1. `wb login`（或管理页「登录」、MCP `workbuddy_login`）向 `/v2/plugin/auth/state` 申请登录链接，生成二维码，并轮询 `/v2/plugin/auth/token`；
2. 打开链接（或扫码）后是官方登录页：既可以微信扫码，也可以切换成手机号 + 短信验证码。授权完成后轮询拿到 token，写入账号隔离目录并通知号池；
3. 也可以不经浏览器直接在终端走短信：`wb login --phone 13800138000`，按提示输入收到的验证码。需要企业绑定确认时会自动完成；遇到图形验证码或 OneID 登录会明确提示改用二维码 / 浏览器登录。

**为什么不复用旧 TUI：** `codebuddy` 每次启动都会立刻触发一次 `AuthRefresh`；WorkBuddy 的 refresh token 是一次性轮换的。旧登录同时让 CLI/TUI 与桥接持有同一对 token，任何一方刷新后另一方再刷新就会被上游判成重放，整条令牌链以 12153 吊销（旧 `verifyByProbe` 每 6 秒拉起一次 CLI 探测，正是冲突源）。新登录全部走桥接自己的 HTTP 调用，登录期间只有桥接这一个写入方；因此删除了 PTY 抓链接、ANSI 解析与 CLI 探测代码，也不再需要系统 `script` 命令或 `node-pty`。

拿到链接后：终端直接画二维码；同时若开了 `wb http`，手机浏览器打开 `http://<局域网IP>:7666/login` 也能看到同一张码。登录完成由官方登录页与桥接轮询感知，**不依赖手机回调到本机端口**，所以在远程服务器上也成立。

### 三种场景怎么选

| 场景 | 推荐做法 |
|:---|:---|
| 本机开发（有浏览器） | `wb login` 终端扫码，或直接 `wb login --phone <手机号>` |
| 局域网服务器 | `wb login` + `wb http --host 0.0.0.0`，手机连同一 WiFi 打开登录页；或直接 `--phone` |
| 无浏览器的云主机 / 容器 | 直接 `wb login --phone <手机号>`；或本机登录后 `wb export` → `wb import` |

需要企业微信 / OneID 等无法用短信完成的登录方式时，可以在有浏览器的机器上登录再搬凭证：

```bash
# 你的笔记本
wb login --account work
wb export work.tgz --account work

# 服务器
scp work.tgz server:~/
wb import work.tgz --account work
wb doctor            # 确认已登录
```

> `export` 出来的包里有 token，等同于账号权限。文件权限已强制 600，别传公网、别进 git。

## DeepSeek Harness（dsh）接入细节

dsh 的配置模型和别的客户端都不一样，前两点由 `wb install` 处理，第三点需要在
`llm-pi-ai` 模型条目中声明：

**1. 它不是 `mcpServers` JSON，而是一份 YAML patch 层。**

用户层在 `~/.dsh/profiles/<profile>/cordis.patch.yml`，顶层是数组，插入插件要用 `insert`：

```yaml
- insert:
    - id: mcp-workbuddy
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: workbuddy
        transport: stdio
        command: '/usr/local/bin/node'
        args:
          - '/opt/workbuddy-bridge/src/server.js'
```

**2. MCP 客户端本身是个插件，版本必须和 dsh 本体对齐。**

dsh 在启动时会做兼容性检查，不匹配就把整行**静默禁用**，日志里只留一句：

```
dsh: disabling profile plugin row "mcp-workbuddy": Plugin @deepseek-ai/dsh-mcp-client@0.0.1-rc.1
is incompatible with dsh 0.2.1-rc.5 ...
```

npm 上这个包的 `latest` 标签自 2026-08 起一直停在 `0.0.1-rc.1`，没跟着主线走（当前 `next` 是 `0.2.2-rc.1`）。包管理器在不带版本时会去解析 `latest`，所以 `pnpm add @deepseek-ai/dsh-mcp-client` 装到的是那个三个月前的老版本，它和现代 dsh 不兼容。

桥接因此完全不依赖 `latest`：先读出你的 dsh 版本，再装**同版本号**的插件（如 `@deepseek-ai/dsh-mcp-client@0.2.1-rc.5`）。手动安装时务必带上版本：


```bash
cd ~/.dsh/profiles/web
pnpm add @deepseek-ai/dsh-mcp-client@$(dsh --version)
```
升级 dsh 之后要重跑一次 wb install。​ 插件版本不会自动跟随：dsh 升级后，已装插件仍留在旧版本，启动时被静默禁用，日志里只有一行 disabling profile plugin row。
wb install 每次都会按当前 dsh 版本重新对齐，所以升级 dsh 后顺手重跑一次最省事。

配置生效后，工具在 dsh 里叫 `mcp__workbuddy__workbuddy_task`（MCP 服务器限定命名），其余用法不变。

> `wb install` 会写入 `~/.dsh/profiles/` 下所有已初始化的 profile。设 `WB_DSH_SKIP_PLUGIN_INSTALL=1` 可跳过插件安装、只写配置。

**3. 手写模型条目不会自动继承桥接的推理与图片能力。**

dsh 对不在其内置目录中的模型默认只宣告文本输入、不提供思考档位。否则它会在本地
拒绝图片，也不会向桥接发送 `reasoning.effort`。以 `deepseek-v4.1-flash` 为例：

```yaml
models:
  - id: deepseek-v4.1-flash
    name: DeepSeek-V4.1-Flash
    contextWindow: 1000000
    maxTokens: 128000
    input: [text, image]
    reasoningEfforts:
      off:
      low: low
      high: high
      max: max
```

路由级 `reasoning: high` 可指定默认档位。桥接的 `/v1/models` 已同步上游真实的
`input` 与 `wb_reasoning`，但当前 dsh 网络发现只采纳 id、名称和容量，因此手写条目
仍需把能力字段写在 `cordis.patch.yml` 中。

**4. dsh 的 tok/s 本身是虚高的，桥接改不了。**

dsh 的 `sessionStats` 折叠把速度算成 `ΣoutputTokens / Σ(t_message − t_firstToken)`。
纯工具调用步的可见内容（参数 JSON）在上游是一帧下发的，那个窗口塌成 0–3ms，
于是分子照算、分母近零 —— 两个真实会话里分别有 63.4% 与 44.5% 的输出 token 落在这种步上，
读数就成了 527 / 252 tok/s。

这不是桥接能修的（它在 dsh 包里），所以仓库里带了一份最小改动的 fork：
`vendor/dsh-session-stats-0.2.1-rc.5/`。它把零窗口步剔出 decode 统计，并按通道把
provider 报的总数拆成 `decodeFrameTokens` / `decodeTextTokens` / `decodeReasoningTokens`；
既有字段名与语义一个没改，`stateVersion` 从 1 提到 2 让旧缓存行整批重算。
同一批会话复算后为 193.5 / 141.3 tok/s。

部署方式、为什么门槛取 5ms、以及「拆分是比例归因而非精确计数」这一条限制，都在
`vendor/dsh-session-stats-0.2.1-rc.5/README.md` 里。要点：**loader 不允许只按 `id` 改插件名**
（会报 `patch: name mismatch for "session-stats" ... skipping`），必须禁用原行再 insert 新行：

```yaml
- id: session-stats
  disabled: true
- insert:
    - id: session-stats-patched
      name: 'dsh-session-stats-patched'
```

插件名由 profile 目录的 `node_modules` 解析，所以要把 fork 软链进去（与 `dsh-computer-use-linux`
同一套做法）。改完 `dsh --profile <p> --dump-config` 应看到 `disabled: true` 与新行、且无 mismatch 警告，
然后**重启 dsh** —— 插件树是启动时快照的，不重启不生效。

## 工具一览

| 工具 | 作用 |
|:---|:---|
| `workbuddy_task` | 核心。把任务交给 WorkBuddy，返回最终文本；文件写到 `cwd` |
| `workbuddy_login` | 返回二维码（图片 + 终端字符画 + 链接），发起官方登录；链接页同时支持扫码与手机号验证码 |
| `workbuddy_login_status` | 查进度；链接过期或超时后重新调用 `workbuddy_login` |
| `workbuddy_pool` | 查看号池负载与额度；切策略、启停、调权重、清冷却 |
| `workbuddy_checkin` | 多账号一键签到：先查活动状态，未领则领取当日积分(`dryRun=true` 只查不领) |
| `workbuddy_accounts` | 列出 / 切换默认 / 删除账号 |
| `workbuddy_doctor` | 环境自检 |

`workbuddy_task` 参数：

```jsonc
{
  "prompt": "整理 ./data 下的销售数据，输出 xlsx 和一段结论",  // 必填
  "cwd": "/path/to/project",   // WorkBuddy 读写文件的位置
  "model": "deepseek-v4.1-flash", // 默认模型
  "fallbackModel": "deepseek-v4.1-flash",  // 主模型限流时自动回退
  "timeoutMs": 900000,
  "account": "auto"   // 默认 auto = 号池自动挑；填具体名字则强制用该号，不做故障切换
}
```

长任务会通过 MCP progress 通知持续汇报，避免客户端以为卡死。

## 多账号

一个账号 = 一个独立的 `CODEBUDDY_CONFIG_DIR` + `HOME`。CodeBuddy 会把认证文件写在 `HOME` 下，所以两者必须一起隔离：

```bash
wb login --account work     # 公司号
wb login --account personal # 个人号
wb login --account work --phone 13800138000  # 手机号验证码登录
wb accounts use work
```

Agent 里也可以指定：`workbuddy_task(..., account: "personal")`。

不指定时默认 `auto`：由号池按负载挑号，某个号掉登录或被限流会自动换下一个。`wb accounts use` 设的「默认账号」只在显式不启用号池时作为兜底。

### 站点选择

官方 plugin handoff 不再按站点区分登录入口，登录链接统一由官方登录页发放。`--site cn|intl|enterprise|ioa` 作为账号元数据保留（兼容旧命令），不再改变请求地址；凭证里的 `domain` 以登录 token 为准。

## 配置

| 环境变量 | 默认 | 说明 |
|:---|:---|:---|
| `WB_COMMAND` | `codebuddy` | MCP / CLI 任务的命令路径；Anthropic / OpenAI API 不读取该命令 |
| `WB_BRIDGE_HOME` | `~/.workbuddy-bridge` | 桥接数据目录 |
| `WB_DEBUG` | – | `1` 打调试日志 |
| `WB_QUOTA_CMD` | – | 可选，外部额度探针命令，输出 JSON 供面板显示 |
| `WB_ADMIN_TOKEN` | – | 可选，给 `/admin`、号池、统计和 API 兼容管理接口加访问令牌 |

`~/.workbuddy-bridge/config.json` 里可改默认模型、超时、是否自动授权：

```jsonc
{
  "defaultAccount": "work",
  "defaults": {
    "model": "auto",
    "fallbackModel": "deepseek-v4.1-flash",
    "timeoutMs": 900000,
    "skipPermissions": true
  },
  "apiCompat": {
    "enabled": true,
    "openai": false,
    "anthropic": true,
    "anthropicEnabled": true,
    "responsesPersistence": true,
    "responsesNudge": false,
    "requireApiKey": false,
    "remoteRequireKey": true,
    "trustProxy": false,
    "defaultModel": "deepseek-v4.1-flash",
    "dsmlMaxBufferBytes": 2097152,
    "firstByteTimeoutMs": 60000,
    "idleTimeoutMs": 120000,
    "finishGraceMs": 2000,
    "queueWaitMs": 5000,
    "totalTimeoutMs": 600000
  }
}
```

客户端 Key 摘要存放在 `apiCompat.keys`，配置文件权限为 `0600`。一般通过管理页生成和删除，不需要手改。

号池状态单独一份 `~/.workbuddy-bridge/pool.json`：

```jsonc
{
  "strategy": "balanced",        // balanced | round-robin
  "maxAttempts": 3,              // 单次任务最多试几个号
  "accounts": {
    "alice": {
      "enabled": true,
      "weight": 2,
      "maxConcurrency": 1,          // 单号并发槽位，1–10；默认 1，建议 ≤3
      "budgetTokens": 120000,    // 0 = 不限额
      "today": { "req": 34, "ok": 34, "tokensIn": 50184, "tokensOut": 11016, "ms": 727600 }
    }
  }
}
```

一般不用手改：`wb pool …` 和管理界面都是写这个文件。

## 安全说明

- **默认自动授权（仅 MCP / CLI）**：任务会带 `--dangerously-skip-permissions`，WorkBuddy 请求的文件/网络操作直接执行。要留人工确认，把 `skipPermissions` 设成 `false`。
- **凭证在本地**：扫码凭证保存在 `~/.workbuddy-bridge/profiles/<name>`。Anthropic / OpenAI API 会读取该凭据直连上游，刷新后的 token 以原子写入和 `0600` 权限回写原文件；日志和测试输出不得打印 access token、refresh token 或客户端 Key 明文。
- **客户端 Key 只存摘要**：管理页生成后只展示一次明文，配置中只保存 SHA-256 摘要。非回环访问默认强制 Key；不要为了图省事关掉远程鉴权。
- **DSML 失败关闭**：识别到 DSML envelope 后，畸形、截断或超过 2 MiB 会终止响应，不回退为工具调用，也不把原始标记混入正文。
- **stdio 不污染**：MCP 的 stdout 是协议通道，桥接所有日志走 stderr 和 `~/.workbuddy-bridge/logs/`。
- **导出包敏感**：`wb export` 的 tgz 等同账号权限，自行保管。
- **管理接口门禁由监听地址决定**：回环监听时本机免令牌；**非回环监听且未设 `WB_ADMIN_TOKEN` 时
  `wb http` / `wb admin` 直接拒绝启动**（以前只打一行黄字建议）。设了令牌后，`/api/api-compat`、
  `/api/pool`、`/api/stats` 只接受 `x-wb-token` 请求头；URL 里的 `?token=` 仅用于首次打开管理页，
  页面会立刻用 `history.replaceState` 把它从地址栏抹掉（避免进浏览器历史与反代日志）。
  手机扫码场景建议用 SSH 端口转发，而不是 `--host 0.0.0.0`。
- **上游地址白名单**：`upstreamBaseUrl` 直接决定 accessToken 发往哪里，因此禁止指向本机/内网/
  链路本地地址（含 169.254.169.254 元数据）。自建网关需要内网时设 `WB_ALLOW_PRIVATE_UPSTREAM=1`；
  要限制到固定域名就设 `WB_UPSTREAM_ALLOW_HOSTS=gw.example.com,*.corp.example`。
- **上游地址与超时是热更新**：编辑后保存即生效，不需要重启。（旧版本在启动时把它们固化进闭包，
  PATCH 返回 200、页面显示已保存，但实际仍走老地址。）

## 常见问题

**需要 WorkBuddy 桌面端开着吗？**
不需要。MCP / CLI 任务驱动本机 `codebuddy`，Anthropic / OpenAI API 直接请求 WorkBuddy 上游，二者都能独立运行。

**没有 `codebuddy` 命令，Anthropic / OpenAI API 还能用吗？**
能。登录与 API 都不启动 CLI：只要账号目录里已有凭证（或用 `wb login` / `wb login --phone` 登录），API 就能用。MCP 与 `wb task` 仍需要 CLI。

**Agent 里看不到我让它生成的文件？**
文件写在 `cwd`，不会自动进入 Agent 上下文。让它 `cat` 或 `read` 一下就行。

**登录一直卡在 waiting_scan？**
先确认手机上是否真的点了授权；登录链接有有效期，超时重新 `wb login`。也可以直接打开链接在官方登录页输入手机号验证码，或用 `wb login --phone <手机号>` 在终端收验证码。

**`wb login --phone` 提示需要图形验证码或 OneID？**
上游返回 `captcha_required` 时会拒绝自动发送验证码，`oneid_required` 则说明该账号需要企业微信 / OneID 登录。改用不带 `--phone` 的 `wb login`，在官方登录页里完成对应流程即可。

**任务被客户端掐断？**
多数 MCP 客户端对单次工具调用有超时上限。把 `timeoutMs` 设小一点先拿中间结果，或改用 `wb http --mcp` 走 HTTP 传输。

**Anthropic / OpenAI SDK 报 401？**
回环地址默认免 Key；如果配置了 `requireApiKey=true`、从非回环地址访问，或经过可信反向代理，就需要在 `/admin` 生成 Key，并通过 `x-api-key` / `Authorization: Bearer` 发送。

**原来的 OpenAI 示例为什么还能用？**
Chat Completions 保持兼容并新增 SSE 与图片；要使用 Responses，可直接把 base URL
指向 `http://127.0.0.1:7666/v1`，开启管理页的 OpenAI 开关。`previous_response_id`
只在此前请求带 `store:true` 且持久化开启时生效。

**取消后还能续跑吗？**
可以。请求带 `store:true` 且 Responses 持久化开启时，取消会保存可见文本片段；用
`GET /v1/responses/:id` 查询该 `incomplete` 响应，再把它的 ID 作为
`previous_response_id`。不会保存半截工具参数，也不会把失败或上游超时标成取消。

**流式响应为什么只看到文本，工具块最后才出现？**
首版优先保证安全裁决：结构化工具调用和 DSML 都要等到上游结束才能确定最终结果。可见文本仍实时输出，`tool_use` 在响应末尾统一追加。

**Responses API 为什么需要 Node.js 22.18 或更高？**
Responses 的持久化直接使用 Node 内置 `node:sqlite`，不引入原生第三方数据库依赖；低于该版本的环境无法提供所需模块，启动持久化请求时会失败。源码直跑还依赖 Node 原生剥类型，`.ts` 从 22.18 起才默认可用。

## 开发

```bash
npm test
npm run test:live
```

### 发布包的构建与验证

`npm pack` 打出的包不能带 `.ts`：Node 拒绝为 `node_modules` 下的文件剥类型
（`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`；这是引擎行为，提高 Node 版本不解决）。
所以源码直跑能过，不代表发布包能启动。

```bash
npm run build          # tsc 产出 dist/：.ts 引用改写成 .js，admin 静态资源一并复制
npm run test:package   # 真实 npm pack → 解包到临时 node_modules → 启动 CLI
```

包内只有 `dist`，没有任何 `.ts`。`prepack` 保证 `npm pack` 前自动 build，
`prepublishOnly` 跑 `build` 与 `test:package`。只跑源码、或只看 `npm pack --dry-run`
的文件清单，都不足以证明发布包可用。

### 测试约定

**测试统一使用 `deepseek-v4.1-flash`。**

- 离线测试（`npm test`）不真正调用模型；假 CLI 的回包和断言里的模型名固定为 `deepseek-v4.1-flash`，不会引入未使用的旗舰模型名
- 需要真实链路验证时使用 `test:live`，默认模型固定为 `deepseek-v4.1-flash`：

```bash
npm run test:live
```

它会启动回环 HTTP 服务、使用现有账号池请求真实上游，并额外调用 `count_tokens`；脚本故意选择不存在的 `WB_COMMAND`，以验证 API 路径没有启动 CLI。输出只包含模型、字符数、估算标记和成功状态，不打印 token、客户端 Key、access token 或 refresh token。

慢读和内存上限可单独执行：

```bash
npm run test:load
```

该命令测量匿名 RSS、进程峰值 RSS、heap、external、writer 峰值 pending 字节、
上游是否被取消和租约是否归零；子进程使用有界 V8 old generation 与 semi-space，
硬阈值触发后必须确定退出。

也可以让脚本连接已经运行的 bridge：

```bash
WB_LIVE_BASE_URL=http://127.0.0.1:7666 \
WB_LIVE_API_KEY='<客户端 Key>' \
npm run test:live
```

复杂推理模型可能单价高、排队久，不建议拿它跑测试；功能联调用
`deepseek-v4.1-flash` 足够，复杂推理只在人工验收时单独执行。

默认 `npm test` 为离线测试，不联网、不消耗模型额度。覆盖 DSML 字符 / UTF-8
字节切分、2 MiB 熔断、结构化与 DSML 仲裁、Anthropic 请求转换、OpenAI Chat
流式 / 非流式、Responses HTTP/SSE/WS、模型目录、协议错误边界、SSE 双重 JSON
转义、官方 SDK 三轮 `tool_use/tool_result`、401 刷新、429 换号、并发上限、
SQLite 持久化和死信、主动取消、RST、WS Close、TCP 假死、慢读 keepalive、1 MiB
背压以及四层超时。管理页已做桌面端验收，不包含移动端验收。

## 官方 wire-shape 验收样例

以下命令要求 `wb http` 已启动、对应协议已在 `/admin` 开启，并已生成客户端 Key。
把 `WB_API_KEY` 只放在当前 shell 环境变量中；不要把真实 Key 写入脚本、日志或仓库。

OpenAI 非流式：

```bash
curl http://127.0.0.1:7666/v1/chat/completions \
  -H "Authorization: Bearer $WB_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek-v4.1-flash","messages":[{"role":"user","content":"只回复 ok"}],"stream":false}'
```

OpenAI 流式：

```bash
curl -N http://127.0.0.1:7666/v1/chat/completions \
  -H "Authorization: Bearer $WB_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek-v4.1-flash","messages":[{"role":"user","content":"数到 3"}],"stream":true}'
```

Anthropic 非流式：

```bash
curl http://127.0.0.1:7666/v1/messages \
  -H "x-api-key: $WB_API_KEY" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek-v4.1-flash","max_tokens":64,"messages":[{"role":"user","content":"只回复 ok"}]}'
```

这些是可选的真实链路样例，不属于默认 `npm test`。默认测试使用本地假上游与官方 SDK
离线校验同一条 wire-shape；工具往返分别覆盖 Anthropic `tool_use/tool_result` 与
OpenAI `tool_calls` + `role:"tool"`。

**wire-shape 回归**由离线假上游和官方 SDK 测试共同锁定：`test/api/sdk-roundtrip.test.mjs`
验证 Anthropic SDK 对 SSE 事件顺序、文本索引和 `tool_use.input` 的解析；
`test/api/openai-tool-roundtrip.test.mjs` 验证 OpenAI SDK 对 Chat completion /
`tool_calls` / 多轮 `role:"tool"` 的解析；`test/api/responses.test.mjs` 验证
Responses 的 SSE `sequence_number`、`output_item.done` 与 completed output 身份、
WS 命令和续接。`npm test` 不需要真实账号或网络。

真实链路冒烟测试使用官方 OpenAI SDK，并由脚本自动临时开启 OpenAI 开关，结束后恢复原设置：

```bash
npm run test:live:openai
node test/live/openai-live.mjs --thinking
node test/live/openai-live.mjs --tools
npm run test:live:responses
npm run test:live:codex
WB_LIVE_ACCOUNT=default npm run test:live:account
```

第一条验证普通文本，第二条用需要分步算术分析的提示验证思考型提示返回，第三条
用官方 SDK 验证真实上游的 `tool_calls` 与下一轮 `tool` 续传。它们均故意将
`WB_COMMAND` 指向不存在的路径，确认请求不依赖 CLI。离线测试还包含 Chat SSE、
Responses HTTP/SSE/WS、多步工具、取消持久化、断连和慢读；CLI 自身的工具执行不属于
API 路径。`test:live:responses` 使用临时响应库并在结束后无条件恢复号池开关与
API 设置，验证 Responses HTTP、SSE、原生 WS 和 `previous_response_id` 续接；
默认使用 `default` 号，可用 `WB_LIVE_ACCOUNT`、`WB_LIVE_MODEL` 覆盖。
`test:live:codex` 在隔离临时 `CODEX_HOME` 中调用本机 Codex CLI，通过 Responses
HTTP 完成一个多步编码任务：创建模块与测试、执行测试并生成 README。脚本会校验
生成文件、测试退出码、工具事件身份与号池租约归零；它复制桥接状态到临时目录并在
结束后删除，不读取现有 Codex 登录凭据。Codex 请求禁用其自带 web search，因为
Responses 兼容层只接受已声明的 function/custom/namespace/shell/apply_patch 工具。
`test:live:account` 固定只启用目标账号，依次验证 Chat 非流式、流式、
`tool_calls` / `tool` 续轮、真实客户端中断、取消片段持久化、租约 5 秒内归零；
成功时输出脱敏 JSON。上游 429 时以退出码 `2` 返回 `blocked:true`，不会打印
上游正文或凭据。模型默认固定为 `deepseek-v4.1-flash`；如需复测其他已确认
模型，可显式设置 `WB_LIVE_MODEL`，脚本不会自动切换模型。

```
src/
  server.js     MCP 工具定义
  api-server.js Anthropic / OpenAI / Responses 路由、鉴权和 API 管理接口
  api-runtime.js 账号选择、上游流、超时、SSE、协议编码和最终仲裁
  api-responses.js Responses HTTP/WS、续接、取消、租约与流控
  upstream-client.js WorkBuddy 上游请求与 token 刷新
  auth-store.js 隔离凭证读取与 0600 刷新回写
  protocols/anthropic.js Anthropic 请求转换与 SSE encoder
  protocols/openai.js OpenAI 请求校验、聚合与模型目录映射
  protocols/responses.js Responses 请求、工具、历史、事件与截断编码
  protocols/normalize.js 协议无关工具归一化出口
  responses-store.js SQLite 响应存储、内存上限与 0600 死信
  stream-control.js SSE writer、keepalive、背压与协议收尾
  websocket.js 原生 WS 帧、Ping/Pong 心跳与连接生命周期
  tool-calls.js DSML 扫描器、结构化 assembler、最终仲裁
  sse.js 任意分块 UTF-8 SSE parser 与 encoder
  login/        网页登录域（TS：client / credentials / session / sms / types / index）
  runner.js     codebuddy 进程封装 + stream-json 解析
  pool.js       号池状态：选号、记账、冷却、额度、落盘节流与内存缓存
  rate-limit.js 429 恢复时刻解析（Retry-After / x-ratelimit-reset / 报文日期）
  stats.js      用量时序：小时/天桶、区间聚合、热力图
  dispatch.js   选号 → 执行 → 失败换号
  accounts.js   多账号
  transfer.js   凭证导出导入
  install.js    各客户端注册（含 dsh 的 YAML patch 与插件版本对齐）
  admin/        管理页（TS + 原生静态资源：五视图控制台、静态路由与令牌注入；admin.js 仅兼容再导出）
  http.js       登录页 + 管理页 + 号池 API + Anthropic / OpenAI / Responses + WS
```

## 参考与致谢

- [LinHaiJ/workbuddy-mcp](https://github.com/LinHaiJ/workbuddy-mcp)（MIT）——「单工具包装 CLI + 一键注册多客户端」的思路来自这里，本项目的 `run_workbuddy_task` 语义与 `WB_*` 命名与之保持一致，方便迁移。
- [jav1es/workbuddy-bridge](https://github.com/jav1es/workbuddy-bridge) —— 在其之上做的 MCP 桥接封装，验证了这条链路可行。
- reverse-proxy 项目仅作为 Anthropic / OpenAI 行为与回归基线；本项目的归一化管线、SSE encoder 和测试为独立实现，未复制其 GPL 源码。
- 官方 CLI 文档：[codebuddy.cn/docs/cli](https://www.codebuddy.cn/docs/cli/quickstart)
- 号池调度参考：
  - [yasyf/cc-pool](https://github.com/yasyf/cc-pool) —— 「按余量而非请求数分配、会话开始前就选好号」的思路
  - [dhkts1/teamclaude-rs](https://github.com/dhkts1/teamclaude-rs) —— 最少使用轮转、额度进度条、冷却与优先级
  - [GPT-Load](https://www.gpt-load.com/) —— 权重调度、429 冷却、故障切换的工程做法
  - [can1357/c2switcher](https://github.com/can1357/c2switcher) —— 多账号用量看板的交互参考

## License

MIT
