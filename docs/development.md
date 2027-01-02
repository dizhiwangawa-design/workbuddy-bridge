# 开发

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

