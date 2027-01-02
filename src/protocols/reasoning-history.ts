/**
 * 历史思考的归一化。
 *
 * WorkBuddy 网关接受 assistant 消息上单独的 `reasoning_content` 字段作为「模型上一轮
 * 想过什么」的上下文；它和 assistant 正文是两个通道。把思考塞进正文（以前试过的
 * `<prior_reasoning>` 标签）会被模型当成「我上一轮说过的话」并照抄格式，泄漏到用户
 * 可见输出；放在 `reasoning_content` 里则只是上下文。
 *
 * 客户端回传同一段思考时会用多个别名（reasoning_content / reasoning / thinking /
 * reasoning_details / thinking_blocks），也可能塞进 content 数组的 thinking part，
 * 或者把更早的副本重复带着。这里统一折叠成单份 `reasoning_content`：去空、去重，
 * 不动正文。三条协议适配器与出站清洗器共用这一份实现，避免各写一份后口径漂移。
 */

type AnyRecord = Record<string, any>;

/** 客户端用来回放历史思考的顶层字段。 */
export const REPLAYED_REASONING_FIELDS: readonly string[] = Object.freeze([
  'reasoning_content',
  'reasoning',
  'reasoning_details',
  'thinking',
  'thinking_blocks',
]);

/** Chat Completions 不认识的 thinking 形状 content part 类型。 */
const REASONING_PART_TYPES = new Set([
  'thinking',
  'reasoning',
  'reasoning_text',
  'redacted_thinking',
  'summary_text',
]);

/**
 * 从任意结构化形状里收集思考文本。
 *
 * 与上游清洗器的规则一致：同一对象里多个别名通常携带同一份文本，只在第一个非空字段
 * 收集一次；reasoning_details 的占位字符串 `reasoning.text` 不是正文。
 */
export function collectReasoningText(value: any, hint: string | null, out: string[]): void {
  if (typeof value === 'string') {
    if (hint === 'reasoning_details' && value.trim().toLowerCase() === 'reasoning.text') return;
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectReasoningText(item, hint, out);
    return;
  }
  if (!value || typeof value !== 'object') return;
  let collected = false;
  for (const key of ['text', 'thinking', 'reasoning', 'content']) {
    if (!Object.hasOwn(value, key)) continue;
    const candidate = value[key];
    const usable = candidate !== null && candidate !== undefined
      && (typeof candidate !== 'string' || candidate.trim() !== '');
    if (!usable) continue;
    collectReasoningText(candidate, key, out);
    collected = true;
    break;
  }
  if (!collected) {
    for (const key of ['summary', 'parts']) {
      if (!Object.hasOwn(value, key)) continue;
      collectReasoningText(value[key], key, out);
      break;
    }
  }
}

export function isReasoningPart(part: any): boolean {
  return Boolean(part) && typeof part === 'object' && REASONING_PART_TYPES.has(part.type);
}

/**
 * 读出 assistant 消息里的历史思考，并返回去掉 thinking part 之后的内容。
 *
 * 不修改入参：OpenAI 适配器随后要重新构造消息，Responses 适配器要把内容再转一道形状。
 */
export function reasoningFromAssistantMessage(message: any): {
  pieces: string[];
  content: any;
  removedParts: boolean;
  hadFields: boolean;
} {
  const pieces: string[] = [];
  if (!message || typeof message !== 'object') {
    return { pieces, content: undefined, removedParts: false, hadFields: false };
  }
  let hadFields = false;
  for (const field of REPLAYED_REASONING_FIELDS) {
    if (!Object.hasOwn(message, field)) continue;
    hadFields = true;
    collectReasoningText(message[field], field, pieces);
  }
  let content = message.content;
  let removedParts = false;
  if (Array.isArray(content)) {
    const kept: any[] = [];
    for (const part of content) {
      if (isReasoningPart(part)) {
        collectReasoningText(part, null, pieces);
        removedParts = true;
      } else {
        kept.push(part);
      }
    }
    if (removedParts) content = kept;
  }
  return { pieces, content, removedParts, hadFields };
}

/** 去空、去重；`seen` 跨消息共享，用来丢掉客户端反复带回的旧副本。 */
export function dedupeReasoningPieces(pieces: unknown[], seen: Set<string>): string[] {
  const unique: string[] = [];
  for (const piece of pieces) {
    const text = typeof piece === 'string' ? piece.trim() : '';
    if (!text || seen.has(text)) continue;
    seen.add(text);
    unique.push(text);
  }
  return unique;
}

/**
 * 归一化整串 Chat 消息里的历史思考（原地修改）。
 *
 * 只动 assistant 消息：user / tool 消息上恰好叫 reasoning 的字段是数据，不是回放元数据。
 * 幂等：已经是规范 `reasoning_content` 的消息不计入 changed，也不会被重写。
 */
export function normalizeReasoningMessages(messages: any): number {
  if (!Array.isArray(messages)) return 0;
  const seen = new Set<string>();
  let changed = 0;
  for (const message of messages as AnyRecord[]) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) continue;
    if (message.role !== 'assistant') continue;
    const hadReasoning = Object.hasOwn(message, 'reasoning_content');
    const originalReasoning = message.reasoning_content;
    const hadAliases = REPLAYED_REASONING_FIELDS.some(
      (field) => field !== 'reasoning_content' && Object.hasOwn(message, field),
    );
    const extracted = reasoningFromAssistantMessage(message);
    for (const field of REPLAYED_REASONING_FIELDS) {
      if (field !== 'reasoning_content') delete message[field];
    }
    if (extracted.removedParts) message.content = extracted.content;
    const unique = dedupeReasoningPieces(extracted.pieces, seen);
    const nextReasoning = unique.length ? unique.join('\n') : undefined;
    if (nextReasoning === undefined) {
      delete message.reasoning_content;
    } else if (!hadReasoning || originalReasoning !== nextReasoning) {
      message.reasoning_content = nextReasoning;
    }
    // 只有思考的 assistant 消息仍需要合法的 content 槽，否则上游可能 400。
    if (message.content === undefined && message.tool_calls === undefined) {
      message.content = '';
      changed += 1;
      continue;
    }
    if (hadAliases || extracted.removedParts
      || hadReasoning !== (nextReasoning !== undefined)
      || (nextReasoning !== undefined && originalReasoning !== nextReasoning)) {
      changed += 1;
    }
  }
  return changed;
}

/** 取 Responses `reasoning` item 里可见的文本（summary 优先，兼容 content/text 形状）。 */
export function reasoningItemText(item: any): string {
  if (!item || typeof item !== 'object') return '';
  for (const key of ['summary', 'content', 'text']) {
    if (!Object.hasOwn(item, key)) continue;
    const pieces: string[] = [];
    collectReasoningText(item[key], key, pieces);
    const text = pieces.map((piece) => piece.trim()).filter(Boolean).join('\n');
    if (text) return text;
  }
  return '';
}

export interface PositionedMessage {
  message: AnyRecord;
  position: number;
}

export interface ReplayedReasoningEntry {
  position: number;
  text?: string;
  pieces?: string[];
}

/**
 * 把历史思考和它所属的 assistant 消息对齐。
 *
 * Responses 的输出顺序是 reasoning item 在前、assistant message / function_call 在后，
 * 所以优先挂到同一轮里紧随其后的 assistant 消息（包括工具调用块）。这样不会凭空多出
 * 一条只有 reasoning_content 的 assistant 消息；只有确实找不到同一轮归属时才新建。
 */
export function attachReplayedReasoning(
  entries: PositionedMessage[],
  reasoningEntries: ReplayedReasoningEntry[],
): void {
  if (!reasoningEntries.length) return;
  const ordered = [...reasoningEntries].sort((a, b) => a.position - b.position);
  const seen = new Set<string>();
  for (const entry of ordered) {
    const raw = entry.text !== undefined ? [entry.text] : (entry.pieces || []);
    for (const piece of raw) {
      const text = typeof piece === 'string' ? piece.trim() : '';
      if (!text || seen.has(text)) continue;
      seen.add(text);
      const target = reasoningTarget(entries, entry.position);
      if (!target) {
        const fresh = { role: 'assistant', content: null, reasoning_content: text };
        let index = entries.findIndex((candidate) => candidate.position > entry.position);
        if (index < 0) index = entries.length;
        entries.splice(index, 0, { message: fresh, position: entry.position });
        continue;
      }
      const existing = typeof target.reasoning_content === 'string' ? target.reasoning_content : '';
      if (!existing) target.reasoning_content = text;
      else if (!existing.split('\n').includes(text)) target.reasoning_content = `${existing}\n${text}`;
    }
  }
}

/** 同一轮里优先找后继 assistant；没有就退回同一轮的前驱 assistant。 */
function reasoningTarget(entries: PositionedMessage[], position: number): AnyRecord | null {
  for (const entry of entries) {
    if (entry.position < position) continue;
    if (entry.position === position) {
      if (entry.message.role === 'assistant') return entry.message;
      continue;
    }
    if (entry.message.role === 'user') break;
    if (entry.message.role === 'assistant') return entry.message;
  }
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.position >= position) continue;
    if (entry.message.role === 'user') break;
    if (entry.message.role === 'assistant') return entry.message;
  }
  return null;
}
