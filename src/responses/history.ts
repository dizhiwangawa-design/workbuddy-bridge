/**
 * previous_response_id 的历史加载。
 *
 * 只有一处实现：HTTP create、WS 会话、execute 三条入口都走它。历史加载失败必须
 * 是确定的 API 错误（persistence 关闭 / 记录过期），不能悄悄退化成空历史——
 * 那会让客户端续上一个已经丢上下文的回合。
 */

import { ApiError } from '../api-errors.js';
import { historyForResponse, resumedPrior } from '../protocols/responses.js';

export interface HistoryDeps {
  store: any;
  ensureDeadLetterRetry: () => Promise<void>;
}

export function createHistoryLoader({ store, ensureDeadLetterRetry }: HistoryDeps) {
  return async function loadHistory(
    previousResponseId: string | null | undefined,
    persistence: boolean | undefined,
  ): Promise<{ messages: any[]; prior: any[] }> {
    if (!previousResponseId) return { messages: [], prior: [] };
    if (!persistence) throw new ApiError(
      400,
      'previous_response_id requires Responses persistence',
      { code: 'persistence_disabled' },
    );
    if (!store.get) return { messages: [], prior: [] };
    await ensureDeadLetterRetry();
    const record = await store.get(previousResponseId);
    if (!record) throw new ApiError(404, 'previous response was not found or expired', {
      code: 'previous_response_not_found',
    });
    return {
      messages: historyForResponse(record),
      prior: resumedPrior(record),
    };
  };
}
