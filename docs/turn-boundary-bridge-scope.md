# 回合边界的桥接侧兼容范围

2026-11-29 · 适用于 `fix/turn-boundary-ledger` 分支

本文件明确本次修复**做什么、不做什么**，以及每一条保证的证据强度。目的只有一个：
不让"桥接修好了"被读成"客户端也修好了"。

## 一、范围声明

**只做桥接兼容。** 不改 DeepSeek Harness、不改 Codex、不改任何客户端源码。
所有行为都在 `workbuddy-bridge` 这一层完成，客户端按它原本的规则运行。

## 二、桥接现在保证什么

| 保证 | 证据 |
| --- | --- |
| 用户未选择前，可执行调用**不发布、不分派**（报告与工具同批、并行调用、断线重放都走同一道闸） | `test/api/turn-boundary.test.mjs` B/C/N/Q1；真机 wait：Codex/DSH 越界命令各 0 次 |
| 只有**展示过且被选中或确认**的工具名与参数才下发；结构化工具校验字段值并拒绝扩大范围的额外参数；通用执行工具要求整个调用等值 | M/M2/M3/N3/Q3/Q4 |
| 一个确认只对应一个调用；同批重复、后续请求再给、同一确认重放都不产生第二次分派 | Q4/P |
| 已授权且仍有待办时，在同一用户回合内有界续跑，并带回刚展示的正文 | A/I；真机 four：Codex/DSH 各 8 次上游请求、A/B/C/D 各执行 1 次 |
| 无进展预算跨请求累计，耗尽后交付**可恢复的阻塞正文**（不是未知 incomplete 原因） | G/L2 |
| `end_turn=false` 只在本次确实发放了一次性宽限时出现 | L/L2；Codex four 退出 0、`turn.completed` |

## 三、桥接**不**保证什么

1. **不保证客户端自己会继续。** 客户端若坚持"零 tool-call 即任务结束"，桥接只能
   在单个 HTTP 响应内把工作推进到位；它不能让客户端改变判定规则。
2. **不提供跨进程的等待持久化。** 台账是内存态：进程重启后选择点与回合状态丢失，
   该会话退回兼容语义（忠实单次转发），此时原始早停可能复现。过期（默认 30 分钟）
   同样解除等待。
3. **不给没有可信状态的会话兜底。** 首轮无工具往返、模型也不声明状态时，桥接走兼容
   模式：一次转发、原样交还。这是刻意的 fail-closed，不是遗漏。
4. **不测量也不承诺线上自然发生率。** 见第五节。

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
| `/v1/responses` 回归（`test/api/turn-boundary.test.mjs`） | 强：25 例，全部走正常入口 |
| 真机 Codex 0.160.0 / DSH 0.2.1-rc.5 的 four 与 wait | 中：各 1 次冷启动观测，非统计样本 |
| 线上自然发生率 | **未测**（见 `docs/turn-boundary-ab-2026-11-29.md`） |

## 六、升级与回退

- `WB_CONTINUATION_RETRY=0` 只关**救援续跑**；等待、绑定与去重属安全语义，不随它关。
- 发生越界时，退到"单次转发"即可：等待状态仍在台账里，用户可以显式恢复。
- 选择点绑定不到具体动作时不会放行，而是把待确认动作展示给用户。
