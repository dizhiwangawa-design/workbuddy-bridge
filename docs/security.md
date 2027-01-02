# 安全说明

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

