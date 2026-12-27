/**
 * 回合身份。
 *
 * 一个回合由「会话作用域 + 第一条真实用户文本」定位；会话键**不含**最后一条
 * user 的下标与文本，所以同一个会话的多条用户消息共享它——选择点必须挂在这里，
 * 否则用户每说一句话就换一个新回合，等待状态当场丢失。
 */

import { CONTINUATION_INSTRUCTION_HEAD } from './prompt.ts';

export interface TurnIdentity {
  key: string | null;
  conversationKey?: string | null;
  userText: string;
  userIndex: number;
}

/**
 * 从客户端原始 input 里找出"当前用户回合"。
 *
 * 关键性质：**最后一条真实 user 项的数组下标在一个回合内稳定**——回合推进时新增
 * 的是它后面的 function_call / function_call_output，不会把它往后挤。用户真的再说
 * 一句时，新 user 项追加到末尾，下标改变，于是自然开始新回合（新的授予范围）。
 */
export function userTurnOf(
  body: { input?: unknown } | null | undefined,
  { scope = '' }: { scope?: string } = {},
): TurnIdentity {
  const input = body?.input;
  if (!Array.isArray(input) && typeof input !== 'string') {
    return { key: null, conversationKey: null, userText: '', userIndex: -1 };
  }
  const rows: any[] = typeof input === 'string'
    ? [{ type: 'message', role: 'user', content: input }]
    : input;
  let lastUser = -1;
  let userText = '';
  let firstUserText = '';
  for (let index = 0; index < rows.length; index += 1) {
    const item = rows[index];
    if (!item || item.role !== 'user') continue;
    if (String(item.type || 'message') !== 'message') continue;
    const text = inputItemText(item);
    if (!text || isBridgeInjection(text)) continue;
    if (!firstUserText) firstUserText = text;
    lastUser = index;
    userText = text;
  }
  if (lastUser < 0) return { key: null, conversationKey: null, userText: '', userIndex: -1 };
  return {
    key: hashTurnKey(`${scope}\u0000${firstUserText}\u0000${lastUser}\u0000${userText}`),
    // 会话键**不含**最后一条 user 的下标与文本：同一个会话的多条用户消息共享它。
    conversationKey: 'conv_' + hashTurnKey(`${scope}\u0000${firstUserText}`),
    userText,
    userIndex: lastUser,
  };
}

/** 取一条 input 项的可见文本。 */
export function inputItemText(item: any): string {
  const content = item?.content;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .map((part: any) => (typeof part === 'string' ? part : String(part?.text ?? '')))
    .join('')
    .trim();
}

/** 桥接自己注入的文本不能当成用户原话：它不构成授予。 */
export function isBridgeInjection(text: string): boolean {
  return text.includes('wb-turn')
    || text.includes(CONTINUATION_INSTRUCTION_HEAD)
    || text.includes('运行约束（自动化编码循环');
}

/** 稳定、与内容绑定的回合键（FNV-1a）。 */
export function hashTurnKey(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return 'turn_' + hash.toString(16).padStart(8, '0') + '_' + value.length.toString(16);
}
