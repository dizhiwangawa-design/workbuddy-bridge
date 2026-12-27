/**
 * 签到域的公开边界。
 *
 * 入口层（CLI / MCP / 管理页 REST）只从这里取用；内部文件不是公开 API，
 * 下次再拆分时不需要改调用点。
 */
export {
  DEFAULT_CHECKIN_BASE_URL,
  DEFAULT_TIMEOUT_MS,
  buildCheckinHeaders,
  checkinBaseUrl,
  claimDailyCheckin,
  fetchCheckinStatus,
} from './client.ts';
export type { CheckinCredentials, CheckinRawResponse, CheckinRequestContext } from './client.ts';
export { classifyClaim, classifyStatus } from './result.ts';
export type {
  CheckinOutcome,
  CheckinStatus,
  ClaimClassification,
  StatusClassification,
} from './result.ts';
export { checkinForAccount, runCheckin } from './service.ts';
export type {
  AccountCheckinResult,
  CheckinOptions,
  CheckinRunResult,
  CheckinSummary,
} from './service.ts';
