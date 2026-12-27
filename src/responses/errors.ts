/**
 * Responses 运行时共用的错误工厂。
 *
 * 放在独立模块，是因为 round-result / deadlines 这类叶子模块也要抛同样的错误，
 * 而它们不应该反过来依赖顶层编排文件（那会形成环）。
 */

import { ApiError } from '../api-errors.js';

export function runtimeError(
  message: string,
  code: string,
  {
    status = 502,
    type = 'api_error',
    retryable = false,
  }: { status?: number; type?: string; retryable?: boolean } = {},
): ApiError {
  return new ApiError(status, message, { type, code, retryable });
}
