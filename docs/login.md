# 登录怎么工作的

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

