# DeepSeek Harness（dsh）接入细节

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

