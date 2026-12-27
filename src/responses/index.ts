/**
 * Responses 运行时模块边界。
 *
 * 目标结构（渐进落地）：
 *   responses/round-result    一轮结果的归并与拼接
 *   responses/deadlines       定时器板（首字/空闲/总预算/grace/keepalive）
 *   responses/response-events 终态事件与 live 增量对齐
 *   responses/history         previous_response_id 历史加载
 *   responses/prepare         请求归一（HTTP / WS 共用）
 *   responses/ws-session      WebSocket 会话编排
 *
 * 仍然留在 api-responses.js 的是「一次请求的执行胶水」：setupAttempt 闭包里的
 * 上游采样、live 增量发布、取消与持久化。下一步会按
 *   round-executor / live-stream / cancellation / finalize / responses-runtime
 * 再切，切之前先把这些叶子模块稳定下来。
 */

export { runtimeError } from './errors.ts';
export {
  appendResponseText,
  createResponseTextCache,
  joinContinuationText,
  mergeContinuationRounds,
  settleRoundResult,
} from './round-result.ts';
export type { LiveSnapshot, RoundResult } from './round-result.ts';
export { createDeadlineTimers } from './deadlines.ts';
export type { DeadlineConfig, DeadlineKind, DeadlineTimers } from './deadlines.ts';
export { alignLiveOutputIds, buildCancelEvents, buildProtocolEvents } from './response-events.ts';
export { createHistoryLoader } from './history.ts';
export { prepareResponseRequest } from './prepare.ts';
export { createWsSessionFactory } from './ws-session.ts';
