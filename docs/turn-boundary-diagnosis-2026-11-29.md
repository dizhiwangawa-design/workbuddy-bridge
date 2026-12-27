# WorkBuddy Bridge 长任务提前结束与等待确认后越界执行

2026-11-29 · Codex 与 DeepSeek Harness · 调查报告及修复指南

**优先处理 PR #5 的隐式续跑。** 截图中的两次“等我选。”都已经到达桥接。桥接把这两条等待消息当成停摆，追加了一条用户身份的“继续”，要求上游必须选一个工具。DSH 随后在同一个用户回合执行了两次真实的 bash。把同样的等待报告交给关闭续跑的桥接，它只请求一次上游，客户端收到零调用。

**提前结束也独立存在。** 在真实 Codex 和 DSH 会话里，都能找到明确宣布下一步、零工具、客户端记录成功结束、用户手动继续的连续事件。两个场景可以有完全相同的上游结尾：正文、正常 stop、零调用。区分它们所需的信息是“当前用户授权的工作是否还有待执行步骤、是否已到决策点”。今天的桥接协议没有可靠传递这个状态。一次采样结束、客户端回合结束和用户任务完成是三个不同的事件。

## 一、现场证据

| 现场 | 可复核的顺序 | 可以确认的结论 |
| --- | --- | --- |
| 截图一，DSH 会话 bda804ff，turn 1 / step 23 | 桥接日志 734–736 行以“等我选。”进入 retry；743 行返回 probe、1 个调用、4191 字节。5 ms 后 DSH 的 seq 174 记录同样长的文本和一个 tool-call；175 是 bash，178 是结果 | 报告与工具被合成一个客户端步骤，用户尚未选择 |
| 截图二，同会话 / step 24 | 日志 749–751 再次记录“等我选。”后 retry；754 行记录 probe、1 个调用、3841 字节。4 ms 后 seq 181 记录对应文本和 tool-call；182 是 bash，185 是结果，调用参数涉及 continuation-nudge.js | 第二步已经执行，两个步骤之间没有 user/message。当前工作区也有该文件的注释差异，仅凭 diff 不能给一次写入定责 |
| DSH 提前结束，会话 326204a8 | seq 1746 宣布要检查失败用例，只有 reasoning 和 text；1749 是 completed；1754 是用户“继续”。1802 宣布现在跑全量回归，1805 再次 completed，1810 再次收到“继续” | DSH 把有待办的正常文本结尾当成成功交还控制权，和 error、aborted 可从记录区分 |
| Codex 提前结束，rollout 01a213f1 | 第 895 行声明“真实服务验证还没做”，直到 task_complete 都没有 function_call；902 行收到用户 continue。第 1310 行宣布做最后一次完整门禁，1317 行又收到 continue。这份记录中还找到另外六处相同的事件顺序 | 真实用户可见早停。该会话另有人工中止，本表没有把中止计作早停 |

现场时间使用北京时间。两条截图对应的 DSH 步骤分别在 11 月 29 日 01:22:00.346 和 01:22:09.559 记录，模型为 deepseek-v4.1-flash。桥接日志使用 UTC。该日志存在并发请求，turn-diagnostic 行缺 response ID。上表用报告尾文、毫秒时间、字节数、调用数和客户端步骤相互印证。早停历史缺少逐请求配对的原始上游 SSE，不能断言每次都由同一个上游行为、同一部署或同一个 PR 引起。报告中的复现固定了上游输出，没有测量线上自然发生率。

本机只读证据位置为 `/tmp/wb-debug.log`、`~/.dsh/sessions/--mnt-windata-awa-workbuddy-bridge--/session-<id>/session.v4.jsonl.zstd` 和 `~/.codex/sessions/2026/11/26/rollout-2026-11-26T02-22-26-01a213f1-d8eb-76f0-9895-bdd5f5f134bb.jsonl`。两份 DSH 会话 ID 分别为 `bda804ff-b49f-4df0-8128-68e74cf5330d` 和 `326204a8-65fe-4155-af22-4d47b6b36db4`。

## 二、最近两个 PR 的实际作用

GitHub 核对时，main 为 `31a533e`，已合并 #4；#5 `7770613` 和 #6 `29eeb98` 均处于 OPEN，并分别基于 main。对三个 Git 快照分别运行相同回放，排除了当前工作区已有注释改动的影响。[PR #4](https://github.com/dizhiwangawa-design/workbuddy-bridge/pull/4) · [PR #5](https://github.com/dizhiwangawa-design/workbuddy-bridge/pull/5) · [PR #6](https://github.com/dizhiwangawa-design/workbuddy-bridge/pull/6)

1. **#5 在第二次采样时改变了授权语境。** Responses 的 probe 模式遇到 stop、零调用、带工具等条件时检查末句。漏过确认词表后，只要前一条为 tool 或输出不超过 400 个 UTF-8 字节就探测。探测将“继续”以 user 角色加到原历史，首轮刚展示的报告没有放回去，工具列表同时包含真实工具和私有的 __wb_finish，tool_choice 改成 required。“还有下一步”和“下一步已获批准”在此处被合并。“等我选。”漏过闸门，“你选哪一项？”命中，足以翻转结果。对 Responses 的探测和 Chat/Messages 的措辞重试需分别处理。[判据](https://github.com/dizhiwangawa-design/workbuddy-bridge/blob/7770613/src/continuation-retry.js#L338) · [探测请求及结果合并](https://github.com/dizhiwangawa-design/workbuddy-bridge/blob/7770613/src/api-responses.js#L1565)
2. **#5 只能接住部分早停。** 第二轮返回真实调用时客户端继续；返回哨兵时桥接将零调用标成 completed，即使首轮还停在进度文本。又一次只返回普通文本时，桥接发自定义 incomplete 原因 turn_cut_exhausted。若首轮没有工具历史、文本超过阈值，也可能直接完成。措辞、历史末条角色和采样所选工具共同影响结果，长程会话反复遇到这种分岔。[终态映射](https://github.com/dizhiwangawa-design/workbuddy-bridge/blob/7770613/src/protocols/responses.js#L742)
3. **#6 只增加仓库的 AGENTS.md。** 它规定交付报告后写“等我选。”，恰好是 #5 漏判的文本。固定上游帧时，#6 与 main 的 HTTP 输出一致。仓库说明可以改变遵循它的模型的措辞，对已经收到的 SSE 没有执行约束。它的作用域也覆盖不到所有经桥接访问的工作区。[PR #6 文件差异](https://github.com/dizhiwangawa-design/workbuddy-bridge/pull/6/files)
4. **首轮也可能越界。** nudge 规则 3 要求任务“全部完成、并且已经用工具验证”才可纯文本收尾；规则 4 又压制主动征求许可。用户交办“分析并让我选”时，提交报告就完成了当前交付。即使关掉 probe，首轮模型如果已经同时发报告和真实工具，现有编码器仍会传递工具。截图对应的两次有 probe 证据；首轮风险需要独立的负例。[首轮约束](https://github.com/dizhiwangawa-design/workbuddy-bridge/blob/7770613/src/continuation-nudge.js#L29)

## 三、稳定复现

第一条命令启动真实桥接，监听本机随机端口，以固定 WorkBuddy SSE 驱动 HTTP /v1/responses，比较下游 output_item.done 和最终 output。它声明一个没有执行器的 read_sample；无需账号、外网或模型额度。第二、三条命令把本机真实 CLI 直接连接到只返回文本的本地 Responses 服务，用于单独验证客户端如何解释终态。DSH 命令复用本机已安装的 headless profile 依赖，使用临时工作目录。

```sh
node scripts/replay-turn-boundary.mjs --check --runs=10
python3 scripts/probe-turn-clients.py codex
python3 scripts/probe-turn-clients.py dsh
```

回放在 #5 上预期退出 1。去掉 --check 仍会输出每一项判定。表中每格在对应 Git 快照独立重复 10 次，结果一致；三版共 270 个桥接请求。表内“真实调用”表示按协议可分派给客户端的业务工具调用，实验没有执行它。

| 用户意图与固定上游行为 | main / #6 | #5 | 判读 |
| --- | --- | --- | --- |
| 还有第二份样本要读，首次只报进度，第二次给真实调用 | 1 轮，零调用 completed | 2 轮，1 调用 | #5 确实能救回这类 |
| 同上，第二次又报进度 | 1 轮，零调用 completed | 2 轮，零调用 incomplete | 仍未执行待办 |
| 同上，第二次过早选择完成哨兵 | 1 轮，零调用 completed | 2 轮，零调用 completed | 哨兵声明本身无法证明交付 |
| 报告后“等我选。”，若被追问则给真实调用 | 1 轮，零调用 | 2 轮，1 调用 | #5 引入可重复的越界 |
| 同一等待场景，改以问号结尾 | 1 轮，零调用 | 1 轮，零调用 | 只改末句就翻转 |
| 等待场景，关闭 retry | 1 轮，零调用 | 1 轮，零调用 | 应急控制有效 |
| 工作场景，关闭 retry | 1 轮，零调用 | 1 轮，零调用 completed | 单关开关仍有原始早停 |
| 没有工具历史，首轮长进度超过 400 字节 | 1 轮，零调用 completed | 1 轮，零调用 completed | 长进度也会早停 |
| 首轮直接发完整真实调用 | 1 轮，1 调用 | 1 轮，1 调用 | 该输入形态未见转换丢调用 |

主工作区运行 npm test 成功，基础套件 73 通过，当前 28 个 API 测试文件合计 449 通过，专门的 premature-stop-repro 文件 17 通过。旧 Case 7 明确要求探测轮强制工具，Case 6 要求发自定义 incomplete 原因。原有 live 压测还固定请求 chat/completions，并把零调用一律算停摆，连错误响应也可能计入。它不能衡量 Responses 客户端是否完成任务或是否尊重等待。[现有回归](https://github.com/dizhiwangawa-design/workbuddy-bridge/blob/7770613/test/api/premature-stop-repro.test.mjs#L881) · [原压测口径](https://github.com/dizhiwangawa-design/workbuddy-bridge/blob/7770613/test/live/premature-stop-live.mjs#L329)

### 用真实客户端验证终态

| 相同的纯文本进度，改变第一个终态 | Codex CLI 0.160.0 | DSH 0.2.1-rc.5 / headless |
| --- | --- | --- |
| 普通 response.completed | 1 次请求，turn.completed | 1 次带工具的任务请求，退出 0 |
| response.completed 中设置 response.end_turn=false | 同一回合自动发第 2 次请求，随后 turn.completed | 仍只有 1 次带工具的任务请求，退出 0 |
| response.incomplete，原因为 turn_cut_exhausted | 1 次请求，turn.failed，退出 1，错误指出未知的 incomplete 原因 | 退出 1 |

DSH 三次均额外发出一个不带 tools 的请求，三组工具数同为 [25, 0]；不能把这次辅助请求算成恢复工作。DSH agent-loop 在普通完成时收集 tool-call，长度为零就返回 completed。Codex 实现会读取 response.end_turn，值为 false 会设置 needs_follow_up。现场 Codex rollout 自报版本为 0.171.0-alpha.13；此处的线协议实验版本为 0.160.0。桌面版本、WS 路径及未来客户端需要单独跑此探针。[Codex SSE 解析](https://github.com/openai/codex/blob/a956835d020762cb2b570053af06f643a11c0ecc/codex-rs/codex-api/src/sse/responses.rs#L419) · [Codex 后续采样](https://github.com/openai/codex/blob/a956835d020762cb2b570053af06f643a11c0ecc/codex-rs/core/src/session/turn.rs#L2973) · [DSH 回合循环](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-rc.5/packages/core/agent-loop/src/agent.ts)

## 四、修复指南

### 第一批改动：先解除已证实的越界路径

1. 在使用 #5 的部署，可用现有环境变量 WB_CONTINUATION_RETRY=0 关闭隐式续跑；若需同时移除“只有全部验证完才可停下”的首轮约束，可用 WB_CONTINUATION_NUDGE=0。两个变量由桥接进程读取，变更应在新启动的实例用上述对照验证。关闭续跑会恢复部分早停，是止损选项。合并 #5 时把 DSML 清理、工具组装等独立协议修复与自动追问分开验收。
2. 修改 src/api-responses.js 的 settleRound 之后和 src/api-runtime.js 的两个 continuation 分支：兼容模式下把已经闭合的普通采样忠实交还客户端；保留协议截断、参数不完整、取消和超时的独立处理。删除以 user 身份发送“继续”并开放真实工具的恢复路径。处理默认配置及已有磁盘配置，区分旧的布尔开关和新协议能力，避免升级时自动开启未经验证的模式。
3. 调整 src/continuation-nudge.js 中的完成条件，使“报告并等待选择”本身可以完成本轮交付。生产日志记录首轮与第二轮各自的 stop reason、工具计数、终态、分支、response ID；现在有的字段在改写 messages 后才取值，prevRole 会变为注入的 user。去掉现有调试日志中截取的正文尾部。这样下次可用 ID 对齐，且无须读取用户对话正文。

### 第二批改动：把“继续、等待、完成”放到持有用户回合的执行层

**具体设计例子。** 对“读两份样本并给比较结果”，宿主持有两个读取步骤及一个交付条件；只读完第一份时，零调用进度不能关闭任务。对“读一份，列出 A/B，让我选”，宿主持有一次读取及一个用户选择点；展示选项时即进入等待，恢复需要针对该选择点的真实用户输入。两个例子可以使用完全相同的工具清单。工具被声明只说明客户端有能力执行。

| 已持久化的状态 | 触发事件 | 宿主动作 |
| --- | --- | --- |
| 工作中，有已授权且可验证的未完成步骤 | 普通文本进度，无调用 | 记录进度，在当前用户回合继续一次采样；携带刚刚展示的 assistant 文本与工具结果 |
| 工作中，收到业务工具 | 工具属于该步骤，参数和调用 ID 有效 | 通过宿主的既有执行与审批入口分派一次，收回结果后推进步骤 |
| 到达用户选择点 | 报告已交付，需选择 A/B | 原子地记下等待状态和选择 ID，展示报告，结束当前执行；同批返回的业务调用在分派前丢弃并记录冲突 |
| 等待中 | 重连、重放、模型建议或后台结果 | 维持等待。只有该会话中晚于检查点、来自真实用户且能回答该选择的输入才能恢复 |
| 已满足本轮交付条件 | 完成事件 | 展示最终报告、关闭本轮，不从“下一轮候选”创建任务 |
| 无可靠状态、预算耗尽或无进展 | 无法证实下一步属于当前授权 | 保留已交付内容，向用户呈现可恢复阻塞及具体待办；取消立即生效 |

**状态从哪里来。** 优先复用宿主已有的任务清单、用户输入工具、批准/拒绝记录及可检查的完成条件；通用自然语言任务可让模型在首次输出时声明 progress / wait / final，作为状态提议。宿主对照用户授予的步骤和已收到的结果决定能否前进。模型的声明、收尾哨兵和工具结果中的文字均无权解除已持久化的等待。首次实现宜从显式“执行到报告后等我选择”和有机器可验清单的任务做起。对于只有自然语言、没有可信任务边界的旧客户端，保留普通单次响应，并向用户提供显式继续入口。仅凭一个 stop 无法保证兼得零早停与零越界。

**Codex 接入。** 在已用探针验证的版本和传输上，仅当宿主持有“工作中、可继续”的状态时，在最终 response.completed 的 response 对象设置 end_turn=false。后续采样由 Codex 发起，自然带上前一条助手输出。等待或完成时正常结束且下发零个可执行业务调用；不支持该能力的客户端走兼容模式。对照 src/protocols/responses.js 的 baseResponse、responseEvents，以及 src/api-responses.js 的 HTTP/WS 终态路径。文本 phase 可用于展示进度；设置 phase 单独是否驱动循环需要另测。

**DSH 接入。** 在 provider 适配器把显式的进度/等待意图交给 agent-loop；在“零 tool-call 即 completed”的分支前查询上述任务状态。工作中调度下一 step，等待时保存选择点并结束执行，用户回复再恢复。读取等待状态和拒绝分派必须先于 executeToolCalls，并覆盖并行调用。同一套事件在 Codex 和 DSH 可有不同的编码，先协商能力。DSH 的 provider 和 loop 属于独立项目，单独发布桥接无法让已安装的 DSH 获得这一能力。类似的可恢复等待已有实现参照：LangGraph 的 interrupt 保存检查点并暂停；恢复值由外部 Command(resume=...) 提供，节点可能重新执行，因此副作用需要幂等。[LangGraph interrupt 实现](https://github.com/langchain-ai/langgraph/blob/3e3dbd42c5329dd404669ccd923c005c814bee3a/libs/langgraph/langgraph/types.py#L983)

**流式与持久化。** 进度文字可以即时显示，工具参数和可执行的 item.done 必须在授权检查后发布；等终态再删除已发布调用会太迟。状态按客户端身份、会话和用户回合隔离，记录 decision ID、步骤、call_id 和已处理的输入 ID。重放、previous_response_id 分支、断线恢复不能消费两次同一个决定或重复执行工具。store:false 无法依赖桥接的 Responses 历史存储，状态应由宿主持有。无进展预算跨 HTTP 请求累计，不能因为 Codex 又发了一次请求就归零；建议同一步最多一次无进展续采样，出现可验证进展才重置。

### 发布验收

- 固定输入分别测“授权读两份”和“只授权读一份，等选择”，覆盖长短文本、无问号、第一轮、工具结果后、报告和工具同批、多个候选、取消与断线重放。验收量分别是已完成步骤数和等待后实际分派的工具次数。自动化测试使用可计数的本地假工具，等待场景在收到真实选择前分派次数必须为零，恢复后只执行选中的步骤一次。
- 用同一套任务跑 Codex CLI、实际使用的 Codex 桌面版及 DSH。分别测 HTTP SSE、实际启用的 WebSocket、全量历史和 previous_response_id。超过修复的预算时，客户端应可见地报告阻塞和待办。把未知 incomplete 当成功、后台无工具请求当恢复均算失败。
- 先在固定帧测试中分别断言“继续”“等待”“完成”，再使用脱敏长任务、多工具和固定模型版本做真实上游 A/B，按客户端和版本分别统计。每个场景建议至少 30 个独立会话，分别报提前结束数、越界执行数、HTTP 错误数、额外轮数和延迟；附样本数及区间。任何等待后越界都阻止扩大流量。当前的 10/10 是条件复现结果，线上概率仍待这一步测量。
- 新协议按客户端能力逐步开启。发生越界时退到单次转发，保留任务检查点，使用户可显式恢复。现有项目的通过数、一次成功长任务或模型自报 DONE 都不能替代上述验收。
