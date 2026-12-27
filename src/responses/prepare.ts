/**
 * 请求准备：把客户端 body 归一成上游请求。
 *
 * 三处入口（HTTP create、execute、WS response.create）原本各抄一遍
 * prepareResponsesRequest 的参数，包括 continuationNudge 的判定条件。抄错一处
 * 就会出现「HTTP 注入了续跑提示、WS 没注入」这类只在单侧复现的差异，所以收成一个
 * 函数，WS 只是少一个 headers 维度。
 */

import { continuationNudgeApplies, continuationNudgeMode, responsesHasToolLoop } from '../continuation-nudge.js';
import { prepareResponsesRequest } from '../protocols/responses.js';

export interface PrepareOptions {
  config: any;
  history?: any[];
  /** HTTP 请求头；WS 没有，传 null。 */
  headers?: any;
  websocket?: boolean;
}

export function prepareResponseRequest(
  body: any,
  { config, history = [], headers = null, websocket = false }: PrepareOptions,
): any {
  const mode = continuationNudgeMode(config);
  const hasToolLoop = responsesHasToolLoop(body);
  const continuationNudge = websocket
    // WebSocket 会话拿不到 HTTP 请求头，靠 client_metadata 与工具往返识别。
    ? continuationNudgeApplies({ mode, body, hasToolLoop } as any)
    : continuationNudgeApplies({ mode, headers, body, hasToolLoop, protocol: 'responses' } as any);
  return prepareResponsesRequest(body, {
    defaultModel: config.defaultModel,
    toolsEnabled: config.tools,
    history,
    continuationNudge,
  } as any);
}
