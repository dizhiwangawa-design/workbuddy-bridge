# 常见问题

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

