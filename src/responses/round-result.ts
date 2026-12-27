/**
 * 一轮采样的结果归并。
 *
 * 只做纯数据变换：正文/推理缓存的生长、live 与终态的取舍、两轮结果的合并。
 * 不碰 writer、不碰上游、不碰台账——那些属于执行器与控制器。
 */

import { HARD_WRITE_BYTES, createTextCache } from '../stream-control.js';
import { mergeReasoning, mergeUsage, stripRepeatedPreamble } from '../continuation-retry.js';
import { runtimeError } from './errors.ts';

export interface RoundResult {
  content: string;
  reasoning: string;
  calls: any[];
  callsComplete: boolean;
  usage: any;
  finishReason: string | null;
  dsmlTruncated?: boolean;
}

export function createResponseTextCache({ hardBytes = HARD_WRITE_BYTES }: { hardBytes?: number } = {}) {
  return createTextCache({
    // The terminal output must remain consistent with every delta already sent
    // to a fast reader. The hard socket budget is the bounded final cache.
    maxBytes: Math.max(1, Number(hardBytes) || HARD_WRITE_BYTES),
    retain: 'error',
  });
}

export function appendResponseText(cache: { append(delta: string): void }, delta: string): void {
  try {
    cache.append(delta);
  } catch (error: any) {
    throw runtimeError(error.message, error.code || 'OUTPUT_TOO_LARGE');
  }
}

/**
 * 拼接续跑正文：剥掉第二轮开头重复的说明，剩下的接在第一轮之后。
 *
 * 为什么必须去重：第一轮的「接下来我会补 Sync 路由。」已经流给客户端了，第二轮
 * 又原样写一遍，终态里同一句话出现两次会让客户端以为进度重复了。剥重放在
 * `stripRepeatedPreamble`（纯函数，有单测）。
 */
export function joinContinuationText(first: unknown, second: unknown): string {
  const head = String(first ?? '');
  const next = String(second ?? '');
  const tail = stripRepeatedPreamble(head, next);
  if (!tail) return head;
  if (!head.trim()) return tail;
  // 中文句子直接接；英文/已有句末标点之间补一个空格，避免粘成一个词。
  const glue = /[。！？.!?;；:：\n]\s*$/.test(head) ? (head.trimEnd().endsWith('.') ? ' ' : '') : '';
  return `${head}${glue}${tail}`;
}

export interface LiveSnapshot {
  content?: string;
  reasoning?: string;
}

/**
 * 定稿一轮：live 只是「已经流出去的那部分」，scanner 收尾后的终态可能更长，
 * 所以只在 live 更长时取 live。
 *
 * 续跑轮必须跳过正文/推理：liveEncoder 不随轮次重置，它手里的正文是第一轮的累积；
 * 拿它盖第二轮会把 joinContinuationText 的去重结果原地冲掉（这正是「流式重复
 * 一遍、非流式不重复」的成因），推理侧则会让第一轮那段出现两次。
 */
export function settleRoundResult(
  value: RoundResult,
  {
    live = null as LiveSnapshot | null,
    continuationRound = false,
    parallelToolCalls = true,
  }: { live?: LiveSnapshot | null; continuationRound?: boolean; parallelToolCalls?: boolean } = {},
): RoundResult {
  if (live?.content && !continuationRound && live.content.length > value.content.length) {
    value.content = live.content;
  }
  if (live?.reasoning && !continuationRound && live.reasoning.length > value.reasoning.length) {
    value.reasoning = live.reasoning;
  }
  if (value.calls.length > 1 && parallelToolCalls === false) {
    value.calls = value.calls.slice(0, 1);
  }
  return value;
}

/**
 * 合并首轮与续跑轮的结果。
 *
 * 一次请求内部只续跑一次，且续跑的前提就是首轮零调用，所以调用表直接取第二轮；
 * 正文去重、推理拼接、用量取较大值各自有既有单测兜着。
 */
export function mergeContinuationRounds(first: RoundResult, second: RoundResult): RoundResult {
  return {
    content: joinContinuationText(first.content, second.content),
    reasoning: mergeReasoning(first.reasoning, second.reasoning),
    calls: second.calls,
    callsComplete: first.callsComplete && second.callsComplete,
    usage: mergeUsage(first.usage, second.usage),
    finishReason: second.finishReason,
  };
}
