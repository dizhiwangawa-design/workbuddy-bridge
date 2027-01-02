/**
 * 单次入站 API 请求的追踪上下文（AsyncLocalStorage）。
 *
 * 为什么不改三个运行时/执行器的函数签名：Anthropic、Chat、Responses 三条链路的
 * attempt/continuation 调用层次不同，逐层传 traceId 很容易在续跑或 WS 路径漏传；
 * ALS 在同一个异步调用链内自动携带 { traceId, summary, attemptNo }，只在租约结算的
 * 唯一收口 withClientKeyAttribution 里读取一次。
 *
 * 隐私边界：summary 只记录结构计数（消息数、角色分布、工具名/数量、提示词字符数），
 * 绝不记录消息正文、系统提示词全文、工具入参值或 token。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

const storage = new AsyncLocalStorage();

export function runWithTraceContext(traceId, fn) {
  return storage.run({ traceId: String(traceId || randomUUID()), summary: null, attemptNo: 0 }, fn);
}

export function getTraceContext() {
  return storage.getStore() || null;
}

function textChars(content) {
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const part of content) {
    if (part && typeof part.text === 'string') n += part.text.length;
    else if (part && typeof part.content === 'string') n += part.content.length;
    else if (part && part.input !== undefined) n += JSON.stringify(part.input || '').length;
  }
  return n;
}

function countMessages(messages, summary) {
  if (!Array.isArray(messages)) return;
  summary.messageCount += messages.length;
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    const role = String(m.role || 'other');
    summary.roles[role] = (summary.roles[role] || 0) + 1;
    summary.promptChars += textChars(m.content);
    const tcs = Array.isArray(m.tool_calls) ? m.tool_calls : [];
    summary.historyToolCalls += tcs.length;
    if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part && (part.type === 'tool_use' || part.type === 'function_call')) summary.historyToolCalls += 1;
      }
    }
  }
}

function collectToolNames(tools, summary) {
  if (!Array.isArray(tools)) return;
  summary.hasTools = summary.hasTools || tools.length > 0;
  for (const t of tools) {
    const name = t?.function?.name || t?.name;
    if (typeof name === 'string' && name && !summary.toolNames.includes(name) && summary.toolNames.length < 16) {
      summary.toolNames.push(name.slice(0, 80));
    }
  }
}

/** 从入站请求体提取脱敏结构摘要；只算结构，不存正文。 */
export function summarizeTraceBody(body = {}) {
  const summary = {
    messageCount: 0,
    promptChars: 0,
    roles: Object.create(null),
    hasTools: Boolean(body.tool_choice || (Array.isArray(body.tools) && body.tools.length)),
    toolCount: Array.isArray(body.tools) ? body.tools.length : 0,
    toolNames: [],
    historyToolCalls: 0,
    maxTokens: Number(body.max_tokens || body.max_output_tokens || 0) || null,
    stream: body.stream === true,
    reasoningEffort: body.reasoning_effort || body.reasoning?.effort || null,
    parallelToolCalls: body.parallel_tool_calls !== undefined ? Boolean(body.parallel_tool_calls) : null,
  };
  collectToolNames(body.tools, summary);
  if (Array.isArray(body.messages)) countMessages(body.messages, summary);
  if (Array.isArray(body.input)) {
    countMessages(body.input.filter((x) => x && typeof x === 'object' && (x.role || x.type === 'message')), summary);
  } else if (typeof body.input === 'string') {
    summary.messageCount += 1;
    summary.promptChars += body.input.length;
    summary.roles.user = 1;
  }
  if (body.system) {
    summary.roles.system = (summary.roles.system || 0) + 1;
    summary.promptChars += typeof body.system === 'string' ? body.system.length : textChars(body.system);
  }
  if (typeof body.instructions === 'string') {
    summary.roles.system = (summary.roles.system || 0) + 1;
    summary.promptChars += body.instructions.length;
  }
  return summary;
}

export function setTraceSummary(summary) {
  const ctx = storage.getStore();
  if (ctx) ctx.summary = summary;
}
