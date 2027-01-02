# 官方 wire-shape 验收样例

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

