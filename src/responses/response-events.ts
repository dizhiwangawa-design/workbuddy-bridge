/**
 * 终态事件与实时增量流的对齐。
 *
 * 这里只有两件事：
 *   1. `buildProtocolEvents`：把终态响应体翻译成协议事件。续跑会把 prior 输出塞在
 *      响应体前面，但事件只描述**本回合**，所以 id/index/item 必须从 prior 之后取。
 *   2. `buildCancelEvents`：把终态事件与「已经流出去的 live 增量」对齐——重复的
 *      added/done 去掉、delta 按已发长度裁剪、output_index 与 live 顺序一致。
 *
 * 取消、失败、正常收尾都必须走同一套对齐，否则同一个 output_index 会出现两次
 * added，严格客户端会挂两个 item 或直接报协议错。
 */

import { responseEvents } from '../protocols/responses.js';

export interface LiveSnapshot {
  output?: any[];
  content?: string;
  reasoning?: string;
}

interface ProtocolEvent {
  type: string;
  data: any;
  markRemoved?: boolean;
}

export function buildProtocolEvents(
  finalBody: any,
  { prior, retainItemIdentity = true }: { prior: any[]; retainItemIdentity?: boolean },
): ProtocolEvent[] {
  // Continuations include prior output in the response body. Protocol
  // events describe only the current turn; IDs, indexes and item payloads
  // must therefore come from output after the resumed prefix.
  const currentOutput = finalBody.output.slice(prior.length);
  const message = currentOutput.find((item: any) => item.type === 'message');
  const reasoning = currentOutput.find((item: any) => item.type === 'reasoning');
  const callOutputs = currentOutput.filter((item: any) => (
    item.type !== 'message' && item.type !== 'reasoning'
  ));
  const calls = callOutputs.map((item: any) => {
    let input = {};
    try {
      input = item.type === 'custom_tool_call'
        ? { input: item.input }
        : JSON.parse(item.arguments || '{}');
    } catch {
      input = {};
    }
    return { id: item.call_id, name: item.name, input };
  });
  const registry = new Map(calls.map((call: any) => {
    const item = callOutputs.find((candidate: any) => candidate.call_id === call.id);
    return [call.name, {
      kind: item?.type === 'custom_tool_call' ? 'custom' : 'function',
      name: call.name,
      flattened: call.name,
    }];
  }));
  const events = responseEvents({
    // Build events against this turn's output only. prior items remain in
    // finalBody.output and are included in the terminal response, but they
    // must never be selected as the identity/index of a resumed delta.
    response: { ...finalBody, output: currentOutput },
    reasoning: reasoning?.summary?.map((part: any) => part.text).join('') || '',
    content: message?.content?.map((part: any) => part.text).join('') || '',
    calls,
    registry,
    finishType: finalBody.status === 'incomplete'
      ? 'response.incomplete'
      : finalBody.status === 'failed'
        ? 'response.failed'
        : 'response.completed',
  } as any) as ProtocolEvent[];
  for (const item of events.slice(2)) {
    if (item.data.response) item.data.response = finalBody;
    if (typeof item.data.output_index === 'number') {
      item.data.output_index += prior.length;
    }
    if (item.data.item && retainItemIdentity) {
      const finalItem = finalBody.output[item.data.output_index];
      if (finalItem) item.data.item = finalItem;
    }
  }
  return events;
}

// live 的 output_index 按到达顺序分配，终态必须与它逐项对齐——
// output_index 等于该 item 在 response.output 里的下标是同一条不变量。
// 只搬 id 不搬顺序会让「正文先到」的响应出现流与终态错位（正文重复挂载）。
export function alignLiveOutputIds(finalBody: any, live: LiveSnapshot | null, priorLength = 0): any {
  if (!live?.output?.length) return finalBody;
  const head = finalBody.output.slice(0, priorLength);
  const tail = finalBody.output.slice(priorLength);
  // 同类型可能有多个块（并行工具调用），必须按**出现次序**配对，不能只按类型取第一个，
  // 否则两个 function_call 会拿到同一个 live id，身份就串了。
  const queues = new Map<string, Array<{ liveItem: any; position: number }>>();
  const queueFor = (type: string) => {
    if (!queues.has(type)) queues.set(type, []);
    return queues.get(type)!;
  };
  for (const [position, liveItem] of live.output.entries()) {
    queueFor(liveItem.type).push({ liveItem, position });
  }
  // 带 live 身份的块按 live 顺序排在前面，其余（未走 live 的调用）保持原有相对顺序。
  const withLive: Array<{ item: any; liveItem: any; index: number }> = [];
  const withoutLive: any[] = [];
  for (const item of tail) {
    const queue = queues.get(item.type);
    const match = queue?.shift();
    if (match) withLive.push({ item, liveItem: match.liveItem, index: match.position });
    else withoutLive.push(item);
  }
  withLive.sort((a, b) => a.index - b.index);
  finalBody.output = [
    ...head,
    ...withLive.map((entry) => ({ ...entry.item, id: entry.liveItem.id })),
    ...withoutLive,
  ];
  return finalBody;
}

export function buildCancelEvents(
  finalBody: any,
  {
    prior,
    live = null,
    closedTypes = [],
    finalDeltas = false,
    finalReasoningDeltas = false,
  }: {
    prior: any[];
    live?: LiveSnapshot | null;
    closedTypes?: string[];
    finalDeltas?: boolean;
    finalReasoningDeltas?: boolean;
  },
): ProtocolEvent[] {
  const closedTypeSet = new Set(closedTypes);
  const closedIds = new Set(
    (live?.output || [])
      .filter((item) => closedTypeSet.has(item.type))
      .map((item) => item.id),
  );
  alignLiveOutputIds(finalBody, live, prior.length);
  const events = buildProtocolEvents(finalBody, { prior, retainItemIdentity: false }).slice(2);
  for (const event of events) {
    // live 已经完整关闭的块，终态里的 done 系列一律跳过，避免同一 item 被关闭两次。
    const closedHere = closedIds.has(event.data.item?.id)
      || closedIds.has(event.data.item_id);
    const doneLike = event.type === 'response.output_item.done'
      || event.type.endsWith('_text.done')
      || event.type.endsWith('_part.done')
      || event.type.endsWith('_arguments.done')
      || event.type.endsWith('_input.done');
    if (closedHere && doneLike) {
      event.markRemoved = true;
      continue;
    }
    const duplicateLiveItem = live
      && event.type === 'response.output_item.added'
      && ['message', 'reasoning'].includes(event.data.item?.type);
    const duplicateLiveContent = live && (
      (
        event.type === 'response.content_part.added'
        && live.output!.some((item) => item.type === 'message')
      )
      || (
        event.type === 'response.reasoning_summary_part.added'
        && live.output!.some((item) => item.type === 'reasoning')
      )
    );
    if (duplicateLiveItem || duplicateLiveContent) {
      event.markRemoved = true;
      continue;
    }
    if (event.data.item) {
      const liveItem = live?.output?.find((item) => item.type === event.data.item.type);
      if (liveItem) event.data.item = { ...event.data.item, id: liveItem.id };
    }
    if (event.type === 'response.output_text.delta' && event.data.delta) {
      event.data.delta = finalDeltas
        ? event.data.delta
        : event.data.delta.slice((live?.content || '').length);
      if (!event.data.delta) {
        event.markRemoved = true;
        continue;
      }
    }
    if (event.type === 'response.reasoning_summary_text.delta' && event.data.delta) {
      event.data.delta = finalReasoningDeltas
        ? event.data.delta
        : event.data.delta.slice((live?.reasoning || '').length);
      if (!event.data.delta) {
        event.markRemoved = true;
        continue;
      }
    }
  }
  return events
    .filter((event) => !event.markRemoved)
    .map((event) => {
      delete event.markRemoved;
      return event;
    });
}
