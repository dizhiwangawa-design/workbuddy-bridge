# 回合边界的桥接侧兼容范围

2026-12-12 复核 · `fix/turn-boundary-ledger`，`0810cf3`。真机观察来自 2026-11-29，以下区分固定输入下的结果与尚未成立的普遍保证。

## 一、范围声明

本轮修改集中于 `/v1/responses`。桥接决定是否**发布**工具调用，客户端决定是否执行。Chat Completions 和 Anthropic Messages 共享提示，但还在用旧判定；MCP 子任务走 CLI。没有修改 Codex、DSH 或其他客户端。

## 二、在什么条件下有效

| 已有证据 | 不能外推的情况 |
| --- | --- |
| `test/api/turn-boundary.test.mjs` B/C/N/Q1 与真机 wait：特定报告同批带工具、重放及等待测试未观察到越界执行 | 救援轮才登记等待、增量追问都能复现额外发布；WS 未沿用 HTTP 请求头作用域 |
| M/M2/M3/N3/Q3/Q4/P：所测工具和参数、同批重复和同一确认重放得到过滤 | 结构化工具忽略某些文本参数，展示可能被截断，确认和去重未覆盖所有表达及对象键序 |
| A/I 与真机 four：固定帧下按顺序推进，首轮可见报告带回上游 | 新 ID 不证明工具成功，失败结果可能重置预算或提前勾掉步骤 |
| G/L/L2：所测无进展序列有阻塞交付；同一回合重复请求只授予一次宽限 | 单次请求上限不等于整个用户回合有界。普通 `length`、工具禁用及关闭救援下的宽限另有反例 |

## 三、不能保证什么

1. 不能改变客户端对零调用、完成或等待的解释。`completed` 表示一次响应结束，不证明任务成功。
2. 台账仅在当前运行时内存在。进程重启或过期后不能由响应历史自动恢复授权、待办和已消费的决定。默认 TTL 30 分钟，回合按最近更新时间、选择点按打开时间计算。
3. 首轮无工具历史、无声明、无特殊截断时通常单次转发。这不能证明用户授权了上游返回的任何调用。需要用户决策的动作应在客户端保留审批。
4. 固定帧和小样本试点都不能确定自然发生率或长期收益。

## 四、DSH 需要它自己的改动（本次未做）

以下结论来自对已安装 `@deepseek-ai/dsh-*` 0.2.1-rc.5 发布包的源码检查，未经真机补丁验证：

| 位置 | 事实 |
| --- | --- |
| `dsh-agent-loop/lib/index.js:1164-1165` | `if (toolCalls.length === 0) return { kind: "completed" }` —— 零 tool-call 直接判定本步完成 |
| `dsh-agent-loop/lib/index.js:981/1000-1007` | `turnEnds` 是**真值判断**：任何新 kind 都会直接结束 turn；"不结束"只能让 `step()` 返回 `null` |
| `dsh-llm-pi-ai/lib/index.js:1470`（调用点 :1634） | `mapStopReason` 把上游终态压成 5 值 `FinishReason`，没有承载"还有待办/等待中"的位置 |
| `@earendil-works/pi-ai/dist/api/openai-responses-shared.js:475-489` | `end_turn` 在第一级翻译就被丢弃；整个依赖树只有未被引用的 `openai-codex-responses.js` 读它 |
| `dsh-llm/lib/types.d.ts:131` `FinishReasonMap` | 封闭联合，要扩就得改这里 |
| `dsh-tools/index.d.ts:328` | `ScheduledToolPreparation` 是 `dispatch|post-result|final-result` 封闭联合，**没有 drop 变体** |

结论：agent-loop 里没有 park/等待原语，所以 **DSH 原生"等待用户选择"做不到**；
桥接侧能做的是"在单个响应内把该做的做完"，这一条已经真机验证（four 帧 A/B/C/D 各一次）。

## 五、证据强度

| 类别 | 强度 |
| --- | --- |
| 固定帧复现（`scripts/replay-turn-boundary.mjs`，11 例 × 10 次） | 强：110/110 稳定 |
| `/v1/responses` 回归（`test/api/turn-boundary.test.mjs`） | 强：25 例，含 HTTP 入口和台账函数测试 |
| 真机 Codex 0.160.0 / DSH 0.2.1-rc.5 的 four 与 wait | 中：各 1 次冷启动观测，非统计样本 |
| 跨请求失败及等待回放 | `node scripts/replay-turn-progress.mjs --check`：2 项通过，8 项偏离目标，含拟加强的应急开关要求 |
| 线上自然发生率 | [两臂各 3 次的试点](turn-boundary-ab-2026-11-29.md)不足以估计 |

## 六、升级与回退

- `WB_CONTINUATION_RETRY=0` 只关内部救援采样，不能关闭所有客户端续跑。未完成声明仍可能触发一次 Codex 宽限。
- 若观察到重复或未确认调用，先暂停相关客户端的自动执行，核对已执行记录。不要依靠重启、清台账或只关救援来撤回已经发布的调用。
- [复核详情](../REVIEW-turn-boundary-ledger-20261206.md)与[修复和验收顺序](../REPAIR-PLAN-turn-boundary-20261206.md)。
