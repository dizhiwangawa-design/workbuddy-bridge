# OpenAI Chat Completions / Responses API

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

