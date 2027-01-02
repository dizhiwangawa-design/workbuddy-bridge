# workbuddy-bridge

> 把 WorkBuddy 接成三种标准入口：**MCP 子 Agent**、**Anthropic Messages API** 与
> **OpenAI Chat Completions / Responses API**。Claude Code / DeepSeek Harness / Codex /
> Cursor / OpenCode / Windsurf / Gemini CLI / Cline 通用。登录一次，MCP 任务与 API 请求
> 共享同一套账号池和客户端 Key；API 直连 WorkBuddy 上游，不启动 CLI。
> 运行时要求 Node.js `>=22.18`（Responses 持久化使用内置 SQLite）。

![管理页：用量看板、账号池与 API 兼容配置](assets/pool-dashboard.png)

---

## 为什么需要它

WorkBuddy 本身能处理报表、PPT 和长链路调研，但它是「一个 App」；Windsurf、Cursor
这些客户端也各有自己的 MCP 生态，官方没有提供「反向 MCP」把 WorkBuddy 当子 Agent 调。
本项目补上这三条入口，并让它们共享同一份登录凭证、多账号隔离、号池调度、并发限制、
用量统计与管理界面：

1. **MCP**：任意 MCP 客户端通过 `workbuddy_task` 把任务交给 WorkBuddy（本路径用
   `codebuddy -p` 执行文件类长任务）。
2. **Anthropic Messages API**：`POST /v1/messages`，真实流式文本、`thinking`、
   `tool_use` / `tool_result` 与 `count_tokens`，直连上游。
3. **OpenAI Chat Completions / Responses API**：`/v1/chat/completions`、
   `/v1/responses`（HTTP/SSE 与原生 WebSocket）、`/v1/models`，直连上游。

三个入口共享：网页登录（二维码 / 官方登录页 / 手机号验证码）、多账号隔离（一个账号
一个独立配置目录与 HOME）、号池调度（权重、用量、并发与冷却；401 刷新、429 冷却、
失败换号）与协议归一化（结构化 `tool_calls` 与文本里的 DSML 调用隔离解析，最终只输出
一组合法 `tool_use`）。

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

模块化单体：一个进程、一套部署，内部按职责划边界（`src/turn/` 用户回合状态机由
`controller.ts` 固定「观察 → 判定 → 提交」顺序，`decision.ts` 是不碰网络与连接的纯函数）。
模块清单、依赖方向与后续拆分路线见 [docs/architecture.md](docs/architecture.md)。

## 快速开始

```bash
# 1. 前置：装好 WorkBuddy CLI（只需一次；仅用 Anthropic / OpenAI API 可跳过）
npm i -g @tencent-ai/codebuddy-code

# 2. 装桥接
git clone https://github.com/dizhiwangawa-design/workbuddy-bridge.git
cd workbuddy-bridge && npm install && npm link

# 3. 登录（终端出二维码；打开链接走官方登录页，支持扫码或手机号验证码）
wb login
# 也可以不走浏览器，直接在终端收验证码：
wb login --phone 13800138000

# 4. 注册到已安装的 Agent
wb install

# 5. 多账号再登一次，并从同名账号执行
wb login --account alice

# 6. 启动管理页、Anthropic API 与可选 OpenAI API
wb http --port 7666
#   Anthropic base URL  http://127.0.0.1:7666    （默认开启）
#   OpenAI base URL     http://127.0.0.1:7666/v1 （默认关闭）
#   Admin               http://127.0.0.1:7666/admin
#   Health              http://127.0.0.1:7666/health
```

`wb install` 会自动探测并写入这些客户端配置：Claude Code、DeepSeek Harness、Codex CLI、
Cursor、OpenCode、Windsurf、Gemini CLI、Cline。不在列表里的客户端用 `wb install --print`
拿一段通用 JSON 手工粘进去即可。完整安装步骤与客户端配置表见 [docs/install.md](docs/install.md)，
[DeepSeek Harness 的独立细节](docs/dsh.md)单独成文。

重启 Agent，然后直接说：

> 让 workbuddy 读一下 ./reports 里的 CSV，出一份中文月度总结

## 文档索引

| 主题 | 文档 |
|:---|:---|
| 架构、模块边界与迁移路线 | [docs/architecture.md](docs/architecture.md) |
| 完整安装步骤与各客户端配置 | [docs/install.md](docs/install.md) |
| Anthropic Messages API（`/v1/messages`、`thinking`、回合续跑约束） | [docs/anthropic-api.md](docs/anthropic-api.md) |
| OpenAI Chat / Responses API（`/v1/chat/completions`、`/v1/responses`、推理档位） | [docs/openai-api.md](docs/openai-api.md) |
| 号池：调度、并发、额度与落盘 | [docs/pool.md](docs/pool.md) |
| 登录流程（二维码 / 官方登录页 / 短信 / 凭证搬运） | [docs/login.md](docs/login.md) |
| DeepSeek Harness 接入细节 | [docs/dsh.md](docs/dsh.md) |
| 工具一览（MCP 工具集） | [docs/tools.md](docs/tools.md) |
| 多账号与站点元数据 | [docs/multi-account.md](docs/multi-account.md) |
| 配置项与环境变量 | [docs/configuration.md](docs/configuration.md) |
| 安全说明 | [docs/security.md](docs/security.md) |
| 常见问题 | [docs/faq.md](docs/faq.md) |
| 开发、测试约定与发布包验证 | [docs/development.md](docs/development.md) |
| 官方 wire-shape 验收样例 | [docs/wire-shape.md](docs/wire-shape.md) |
| 管理控制台交接（替换原 /admin 的接入步骤） | [docs/admin-console-handoff.md](docs/admin-console-handoff.md) |

## 管理界面

`wb http`（或只开管理服务 `wb admin`，默认端口 7667）会同时提供管理页与 API。管理页是
五个视图的原生控制台，零外部依赖、无构建步骤：**总览**（KPI 卡片 + Telemetry Series
时序图 + 实时请求流）、**账号池**、**API 网关**、**实时请求**、**活跃热力**。

- **顶部看板**：区间可切今日 / 近 3 日 / 本周 / 本月 / 近 30 日 / 全部；KPI 覆盖 Token 消耗、
  请求数与成功率、解码吞吐、缓存命中率与总积分；时序图支持 Token / 请求数 / 吞吐量 /
  积分 / 缓存率五个指标，曲线用单调三次插值（平滑且不过冲基线）。
- **账号池**：每张卡展示额度与剩余、今日负载、官方积分、状态与操作（登录、测试、设预算、
  重置冷却、调权重、启停、删除）。「测试」直接向上游发一次最小探测，不启动 CLI。
- **API 网关**：协议与运行时开关全部是滑块；上游地址、超时、鉴权策略、客户端 Key 与
  「测试 OpenAI 文本 / 测试 Anthropic 工具」探测。
- **实时请求与活跃热力**：请求流可暂停快照；热力图按 token 量分档，24 小时柱与月度柱
  来自真实统计桶。

详细说明、截图与验收标准见 [docs/admin-console-handoff.md](docs/admin-console-handoff.md)。

看板数据走 `GET /api/stats?range=today|3d|week|month|30d|all`，前端每 5 秒轮询一次。
管理接口 `/api/api-compat`、`/api/pool`、`/api/stats` 需要 `x-wb-token` 请求头；
首次用 `?token=` 打开页面后地址栏会被立刻抹掉。

## 发布与版本

```bash
npm run build          # tsc 产出 dist/（admin 静态资源一并复制，包内不含 .ts）
npm run test:package   # 真实 npm pack → 解包到临时 node_modules → 启动 CLI
```

开发态由 Node 原生剥类型直接运行 `.ts`（≥ 22.18），不需要构建；发布形态必须走 `dist/`。
测试约定、门禁与发布检查见 [docs/development.md](docs/development.md)。

## 参考与致谢

- [LinHaiJ/workbuddy-mcp](https://github.com/LinHaiJ/workbuddy-mcp)（MIT）——「单工具包装 CLI + 一键注册多客户端」的思路来源；本项目沿用 `run_workbuddy_task` 语义与 `WB_*` 命名。
- [jav1es/workbuddy-bridge](https://github.com/jav1es/workbuddy-bridge) —— 在其之上做的 MCP 桥接封装，验证了这条链路可行。
- reverse-proxy 项目仅作为 Anthropic / OpenAI 行为与回归基线；本项目的归一化管线、SSE encoder 和测试为独立实现，未复制其 GPL 源码。
- 官方 CLI 文档：[codebuddy.cn/docs/cli](https://www.codebuddy.cn/docs/cli/quickstart)
- 号池调度参考：[yasyf/cc-pool](https://github.com/yasyf/cc-pool)、[dhkts1/teamclaude-rs](https://github.com/dhkts1/teamclaude-rs)、[GPT-Load](https://www.gpt-load.com/)、[can1357/c2switcher](https://github.com/can1357/c2switcher)。

完整致谢与来源列表见 [docs/credits.md](docs/credits.md)。

## License

MIT
