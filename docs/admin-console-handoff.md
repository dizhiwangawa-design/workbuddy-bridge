# 新管理控制台接入与替换交接文档

本文是当初把 `feat/admin-console-integration` 分支上的新管理界面**真正接入并替换原项目 `/admin` 管理界面**的可执行步骤与验收标准。
目标读者：在主仓库执行构建、重启服务并验收的维护者。

> **状态（1.0.0 已合入）：** 新界面连同 4 项曲线修复已压缩为单个提交 `6fa09a1` 合入 `main` 并推送，旧版 `scripts/*.js` 与旧 demo 均已删除。下文的「合并分支」步骤仅保留为历史记录：分支 `feat/admin-console-integration` 已在本地删除，仓库现在只剩 `main` 一个远端分支。

> 约定：下文 `<REPO>` 指代主仓库根目录（本机为 `/mnt/windata/awa/workbuddy-bridge`）。
> 所有命令都在 `<REPO>` 执行。本文**不包含**任何远端推送操作；如需推 GitHub/远端，由维护者自行决定。

---

## 1. 交接现状

### 1.1 分支与提交

新管理界面及其后端配套改动已经完成并验证，落在本机主仓库的本地分支引用 `refs/heads/feat/admin-console-integration`：

| 提交 | 内容 |
| --- | --- |
| `90aa31b` | 模块入口与 TS 化、三项初始修复与护栏测试 |
| `cb33b44` | 登录链接遮挡与单桶图表路径修复 |
| `8fa0951` | 网关滑块化、探测卡片、账号卡改版、Trace 追踪 |
| `8b76367` | 管理令牌持久化与 401 令牌输入页 |
| `6ee1a09` | 合并 `e9ba8e9`：Claude Code 2.1 兼容 + 安全审核模型/兜底模型后端 |
| `2be2950` | 「Claude Code 安全审核」管理面板 + 回归测试 + 文档 |
| `ccef3ba` | tooltip 平滑跟随鼠标、曲线钳制不过冲零基线 |
| `c11c34a` | KPI 小图与趋势图平滑化、比例优化 |
| `edca02e` | Telemetry Series 统一视觉语言、消除小图纵向压缩 |

主仓库当前 `HEAD` 停在 `e9ba8e9`（`codex/turn-admission`），**尚未合并上述分支**；主仓库磁盘工作区还有用户本人未提交的改动（忽略它们，不要 `git checkout` / `git reset` 覆盖）。

### 1.2 替换范围

新界面替换 `src/admin/public/` 下的全部静态资源（HTML/CSS/JS），并附带后端与管理接口配套变更：

- **前端（零框架，原生 ES Modules）**：`index.html` 改为五视图控制台（总览 / 账号池 / API 网关 / 实时请求 / 活跃热力）；脚本除入口 `app.js` 外全部为 `.ts`（`core.ts`、`controller.ts`、`statistics.ts`、`charts.ts`、`format.ts`、`accounts.ts`、`accounts-render.ts`、`credits-loader.ts`、`credits-render.ts`、`dialogs.ts`、`endpoints.ts`、`heat.ts`、`logs.ts`、`settings.ts`、`globals.d.ts`）；样式为 `base.css` → `dashboard.css` → `responsive.css`。
- **静态路由**：`src/admin/routes.ts` 用 `stripTypeScriptTypes` 下发 `.ts`，并做 `.js ↔ .ts` 同名回退，兼容源码直跑与 `dist` 两种形态。
- **后端配套**：
  - `src/http.js`：管理令牌持久化（首次 `?token=` 写入 `localStorage`，URL 抹除 `?token=`；裸访问 401 返回带缓存令牌自动验证/手工输入的 HTML 引导页）、`/api/login/sms/*`、`/api/pool/:name/action` 直连探测、Trace 上下文注入等；
  - `src/admin/probe.ts`：账号「测试」直连上游，不再启动 `codebuddy` CLI；
  - `src/trace-context.js`、`src/stats.js`、`src/api-attribution.js`、`src/api-server.js`、`src/accounts/usage.ts`：请求结构摘要（脱敏）、真实解码速度 `ttftMs`/`decodeMs`、24 小时小时桶、分类器/积分归因；
  - `src/login/session.ts`：与 handoff 登录配合的会话调整；
  - `apiCompat.classifierModel` / `classifierFallbackModel`：Claude Code auto 模式安全审核模型与触限兜底模型（`src/api-settings.js`、`src/api-runtime.js`、`src/protocols/anthropic.js`、`src/paths.js`，来自已合入的 `e9ba8e9`）。
- **测试**：新增 `test/api/admin-console-contract.test.mjs`、`classifier-settings.test.mjs`、`login-sms-api.test.mjs`、`pool-probe-direct.test.mjs`、`trace-attempts.test.mjs`；更新 `test/api/turn-architecture.test.mjs`、`test/run.mjs` 及若干积分/渲染用例。

---

## 2. 接入前置条件

1. **Node ≥ 22.18**（项目 `engines` 要求；本机实测 v24.x）。低于此版本无法原生剥 `.ts` 类型。
2. **依赖已安装**：`node_modules/typescript` 存在（`npm run build`、`npm run typecheck` 需要）。
   - 若 `NODE_ENV=production` 导致 devDependencies 被跳过：`npm install --include=dev`。
3. **保留主仓库工作区未提交改动**：合并前确认 `git status -uno` 中那些文件属于用户本人，不要执行 `git checkout .` / `git reset --hard`。
4. **确认当前管理页进程**：本机有用户进程 `node dist/bin/wb.js admin --port 7667`（PID 8928 于交接时）。接入完成后需由维护者自行重启它；**不要在未通知用户的情况下杀掉它**。
5. **管理令牌**：如监听非 `127.0.0.1`（如 `0.0.0.0`），必须设置 `WB_ADMIN_TOKEN`，否则 `startHttpServer` 拒绝启动。

---

## 3. 可执行接入步骤

### 步骤 1：合并分支（不改写历史、不推远端）

在 `<REPO>` 执行：

```bash
cd /mnt/windata/awa/workbuddy-bridge

# 先看新旧差异与待合并内容
git diff --stat HEAD refs/heads/feat/admin-console-integration
git log --oneline HEAD..refs/heads/feat/admin-console-integration

# 普通 merge（如果当前分支有用户未提交改动涉及同名文件，先让用户处理或另建干净工作树）
git merge --no-ff refs/heads/feat/admin-console-integration -m "merge: replace admin console with five-view TS dashboard"
```

> 如果当前分支就是 `codex/turn-admission` 且 `e9ba8e9` 已在历史上，Git 会把 `6ee1a09` 视为已包含内容的合并提交；冲突通常只出现在 `CHANGELOG.md` / `docs/architecture.md` 的相邻条目，保留双方内容即可。
> **禁止**使用 `git commit --amend` 或 `git push -f` 改写已有分支引用。

### 步骤 2：静态资源与类型门禁

```bash
npm run typecheck
node test/run.mjs
node test/api/admin-console-contract.test.mjs
node test/api/classifier-settings.test.mjs
node test/api/turn-architecture.test.mjs
```

`admin-console-contract` 会校验：页面引用的每个静态文件都存在、`app.js` 是唯一 `.js` 入口且模块图在 VM 中真实执行成功、CSS 加载顺序 `base → dashboard → responsive`、9 个 `[data-api-config]` 均为 `role="switch"` 滑块、图表不过冲基线与 tooltip 平滑跟随等契约。

### 步骤 3：构建发布产物（关键：替换 `dist/` 才会替换运行中服务的界面）

```bash
npm run build
```

`scripts/build-package.mjs` 会：
1. 用 `tsconfig.build.json` 把 `src/`、`bin/` 编译到 `dist/`（`rewriteRelativeImportExtensions` 把 `./x.ts` 改写为 `./x.js`）；
2. 把 `src/admin/public/` 下 `.html` / `.css` / `.js` 原样复制到 `dist/src/admin/public/`；
3. 自检 `dist/` 不含任何 `.ts`（`node_modules` 下禁止剥类型）。

**源码直跑**（`node bin/wb.js admin`）与 **`dist` 运行**（`node dist/bin/wb.js admin`）都会通过 `src/admin/routes.ts` 的 `.js ↔ .ts` 回退拿到同一套新界面；但正在运行中的进程会缓存模块，所以必须重启（步骤 5）。

### 步骤 4：发布包门禁（发布形态必跑）

```bash
npm run test:package
```

该命令真实 `npm pack` → 解包到临时 `node_modules` → 启动 CLI，是唯一能证明发布包可用的门禁。

### 步骤 5：重启管理页服务

由维护者按自己的部署方式重启服务，例如：

```bash
# 源码直跑（端口 7667）
WB_ADMIN_TOKEN='<你的令牌>' node bin/wb.js admin --port 7667 --host 0.0.0.0

# 或使用 dist 发布产物
WB_ADMIN_TOKEN='<你的令牌>' node dist/bin/wb.js admin --port 7667 --host 0.0.0.0
```

若是 systemd / supervisor / Docker 托管，按原方式重启对应 unit/container。重启后访问 `http://<host>:7667/admin?token=<你的令牌>`。

> 若之前以 `0.0.0.0` 暴露且未设 `WB_ADMIN_TOKEN`，服务会按安全约束拒绝启动，这是预期行为。

### 步骤 6：清理旧资源核对

新界面删除了 `src/admin/public/scripts/*.js` 中的旧模块（`core.js`、`charts.js`、`accounts.js` 等），替换为 `.ts`。`dist/` 因为步骤 3 会整目录重建，不会残留旧 `.js`。若手工复制过旧静态资源到别处（nginx/CDN），需同步清理缓存。

---

## 4. 验收标准

### 4.1 自动化门禁（必须全绿）

| 命令 | 期望 |
| --- | --- |
| `npm run typecheck` | 0 error |
| `node test/run.mjs` | 63 通过 |
| `node test/api/admin-console-contract.test.mjs` | 12 通过（含模块图执行、静态契约、图表契约与刻度稀疏化） |
| `node test/api/classifier-settings.test.mjs` | 3 通过（PATCH 读写、端到端兜底、前端预览与草稿保护） |
| `node test/api/turn-architecture.test.mjs` | 14 通过（脚本图具名导出护栏） |
| `node test/api/login-sms-api.test.mjs` | 全通过 |
| `node test/api/pool-probe-direct.test.mjs` | 全通过 |
| `node test/api/trace-attempts.test.mjs` | 2 通过 |
| `npm run build` | 构建成功，`dist/` 无 `.ts` |
| `npm run test:package` | 1 通过 |

当前基线（1.0.0 实测）：`node test/api/run.mjs` 除依赖外部包 `@deepseek-ai/dsh-llm` 的 `dsh-stats-patch.test.mjs` 外，65 个文件 / 806 项全绿。未安装该依赖时它在导入阶段失败，与改动无关。

### 4.2 浏览器人工验收（必须逐项通过）

使用浏览器打开 `/admin?token=<WB_ADMIN_TOKEN>`，**Console 0 error / 0 pageerror**，并按以下清单核对：

1. **令牌与刷新**
   - 带 `?token=` 首次进入后，地址栏 `?token=` 被抹除；
   - F5 刷新、直接访问裸 `/admin` 都能正常进入，不再报「需要管理令牌：?token=…」；
   - 使用错误/清空 `localStorage['wb-admin-token']` 后裸访问，返回状态码 401 的内联令牌输入页，输入正确令牌可进入。
2. **五视图结构**
   - 左侧导航为：总览、账号池、API 网关、实时请求、活跃热力；切换无白屏、无 JS 异常。
3. **总览与图表**
   - KPI 五张卡片数据来自真实 `/api/stats`（Token 总消耗、请求量&成功率、解码吞吐、缓存命中率、总积分）；
   - KPI 小图与 Telemetry Series 趋势图均为平滑曲线 + 渐变面积 + 实线零基线，全 0 序列贴在 x 轴上、不过冲到轴下；
   - 鼠标在趋势图上移动时，十字线、采样圆点与悬浮卡片跟随指针平滑移动，靠近左右边缘自动翻转不溢出；
   - Token / 请求数 / 吞吐量 / 积分 / 缓存率五个指标均可切换，图例可勾选 Token 的三个子系列；
   - 区间切换（今日/3 日/本周/本月/30 天/全部）数据随之变化，跨零点单桶不产生 SVG path 报错。
4. **账号池**
   - 账号卡展示真实 `creditUsage` 单账号区间消耗、今日签到、积分余额与进度、并发/权重调节；
   - 「测试」按钮走直连上游探测（不放起 `codebuddy` CLI），成功/失败结果带脱敏错误码与建议；
   - 「添加账号」弹窗提供官方授权页扫码与手机号验证码两条入口，官方授权链接可点击；失败/超时显示具体脱敏错误并可重试。
5. **API 网关**
   - 协议卡、总开关与 9 个子开关均为全站一致的滑块（`role="switch"`）；关闭总开关不会把 `anthropic`/`openai` 配置布尔值改写成 false；
   - 「测试 OpenAI 文本 / 测试 Anthropic 工具」展示结构化探测卡（耗时、命中账号、错误码与建议）；
   - 「Claude Code 安全审核」面板可填写「安全审核模型（Claude Code）」与「审核触限兜底模型」，右侧链路预览实时变化；点「保存审核配置」后 `/api/api-compat` 两个字段已持久化；5 秒轮询不覆盖未保存草稿；清空保存可恢复默认；
   - 发送带 `You are a security monitor for autonomous AI coding agents.` system 标记的 `/v1/messages` 请求：分类器请求使用 `effort = none`、出站模型被改写成 `classifierModel`；主审核模型 429 或冷却时切到 `classifierFallbackModel`；普通对话请求模型不被改写。
6. **实时请求与 Trace**
   - 「速度」列显示真实解码速度 `tout / decodeMs`，无采样显示 `—` 而非硬算；
   - 「暂停实时」期间表格冻结不被 5 秒轮询重绘，恢复后继续；
   - 点击记录打开 Trace 抽屉：请求结构摘要（脱敏，无正文/工具入参）、调度与尝试时间线、耗时分解瀑布均正常。
7. **活跃热力与响应式**
   - 热力图月份标签与格子对齐，悬浮格子显示当日 token/请求；柱状图 0 值不显示假柱体；
   - 深色/浅色主题切换正常；1440px 桌面、1020px、390px 移动端布局无横向溢出，面板文案不遮挡。

### 4.3 快速演示环境（可选验收辅助）

在临时目录起一套带假上游的演示环境，不接触真实账号与网络：

```bash
# 以本交接期间的演示脚本为例（脚本位于 /tmp/wb-verify/demo-server.mjs）
WB_DEMO_HOME=/tmp/wb-verify/home5 node /tmp/wb-verify/demo-server.mjs
# 打开 http://127.0.0.1:17666/admin?token=test-secret-token-123
```

> 演示脚本仅用于本地验收；正式部署不使用它。

---

## 5. 回滚方案

若上线后发现阻断问题且需要立刻恢复旧管理页：

1. 停止新服务进程；
2. 将主分支 `HEAD` 回退到合并前的提交（由维护者按实际 merge commit 的父提交执行 `git revert -m 1 <merge-commit>`，保持历史可追溯；**不要** `reset --hard` 覆盖共享分支）；
3. 重新 `npm run build` 并重启服务；
4. 数据目录（`WB_BRIDGE_HOME`：`config.json`、`accounts.json`、`pool.json`、`profiles/`）结构未变，无需迁移或回滚数据。

> 新界面没有引入新的持久化格式；`classifierModel` / `classifierFallbackModel` 是 `config.json` 中 `apiCompat` 的可选字符串字段，缺省为空，旧配置可直接兼容。

---

## 6. 常见问题与排障

| 症状 | 原因 | 处理 |
| --- | --- | --- |
| 页面报 `需要管理令牌：?token=…` | 老版本页面或用老浏览器禁用了 `localStorage` | 升级到本分支；在 401 输入页手工输入 `WB_ADMIN_TOKEN` |
| 静态脚本 404 或 `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` | `dist/` 里混入 `.ts`，或静态路由版本过旧 | 重跑 `npm run build`，确认 `src/admin/routes.ts` 的 `.js ↔ .ts` 回退已合入 |
| 图表不动 / console `Cannot find module '$/state'` | `app.js` 从 `core.ts` 引了不存在的 `$/state` | 确认 `core.ts` 导出 `$` / `state`，跑 `admin-console-contract` |
| 非回环监听启动失败 | 未设 `WB_ADMIN_TOKEN` | 设置令牌或仅监听 `127.0.0.1` |
| 账号「测试」启动 CLI | 未合入 `src/admin/probe.ts` 与 `http.js` 的直连探测 | 确认合并包含 `8fa0951` |
| 安全审核模型不生效 | `classifierModel` 为空或请求未带安全监控标识 | 空值表示跟随客户端请求模型；仅带 `AUTO_MODE_CLASSIFIER_MARKER` 的分类器请求改写 |
| 发布后前端仍是旧界面 | 只更新源码未重建 `dist/`，或进程未重启 | `npm run build` 后重启服务，强制刷新浏览器缓存 |

---

## 7. 关键文件速查

| 路径 | 职责 |
| --- | --- |
| `src/admin/public/index.html` | 五视图控制台结构与所有 `data-*` 契约 |
| `src/admin/public/scripts/app.js` | 唯一 `.js` 入口，只引 `$/state` 与控制器函数 |
| `src/admin/public/scripts/core.ts` | 令牌、state、`api()`、toast、通用工具 |
| `src/admin/public/scripts/controller.ts` | 事件委派、轮询、视图切换、保存/探测/登录动作 |
| `src/admin/public/scripts/charts.ts` / `format.ts` | 趋势图、tooltip、smoothPath、sparkSvg |
| `src/admin/public/scripts/settings.ts` | API 网关与 Claude Code 安全审核面板渲染 |
| `src/admin/routes.ts` | 静态资源安全路由与 `.ts` 剥类型/同名回退 |
| `src/admin/probe.ts` | 账号直连上游探测 |
| `src/http.js` | `/admin` 与 `/api/*`、令牌输入页、Trace 上下文、SMS 路由 |
| `test/api/admin-console-contract.test.mjs` | 前端模块图与静态/图表契约护栏 |
| `test/api/classifier-settings.test.mjs` | 安全审核模型与兜底端到端测试 |
