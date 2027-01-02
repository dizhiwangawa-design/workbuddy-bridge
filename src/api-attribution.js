import { getTraceContext } from './trace-context.js';

export function clientKeyAttribution(clientKey, apiProtocol) {
  return {
    apiProtocol,
    clientKeyId: String(clientKey?.id || ''),
    clientKeyName: String(clientKey?.name || ''),
  };
}

export function withClientKeyAttribution(result, clientKey, apiProtocol) {
  const value = result && typeof result === 'object' ? result : {};
  const trace = getTraceContext();
  // 同一上下文里若先结算了一次失败尝试再重试成功，第二次结算的 attemptNo 递增；
  // Anthropic 工具探针两轮都在同一上下文时同样递增，前端据此排「尝试 1 / 尝试 2」。
  const attempt = trace ? ++trace.attemptNo : null;
  return {
    ...value,
    meta: {
      ...(value.meta && typeof value.meta === 'object' ? value.meta : {}),
      ...clientKeyAttribution(clientKey, apiProtocol),
      ...(trace ? { traceId: trace.traceId, attempt, summary: trace.summary || null } : {}),
    },
  };
}
