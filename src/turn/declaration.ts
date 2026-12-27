/**
 * 模型状态声明的解析。
 *
 * 声明是"模型提议"，只能补充待办或提出等待点，**不能**解除已登记的等待，
 * 也不能自己给自己授权。解析失败一律按"没有声明"处理（fail-closed）。
 */

import type { ChoiceActions, DeclarationState, TurnDeclaration, TurnStep } from './types.ts';

/**
 * 状态声明的载波（开符 / 关键字 / 闭符）。
 *
 * 只在这里写字面量：整段剥离与流式过滤都从它派生。两处各写一份迟早漂移，
 * 而漂移的后果就是 R5——客户端看到的流与终态正文对不上。
 */
const CARRIER_OPEN = '<!--';
const CARRIER_KEYWORD = 'wb-turn';
const CARRIER_CLOSE = '-->';

/** 状态声明的载波。用 HTML 注释：即使漏剥也不会把元数据当正文显示。 */
const DECLARATION = new RegExp(
  CARRIER_OPEN + '\\s*' + CARRIER_KEYWORD + '\\s*([\\s\\S]*?)' + CARRIER_CLOSE,
  'gi',
);

const TURN_STATES = new Set<string>(['working', 'wait', 'final']);

/**
 * 从正文里剥出状态声明。
 *
 * @param text 上游正文
 * @returns 最后一条可解析的声明，以及剥掉声明后的可见正文
 */
export function extractTurnDeclaration(text: unknown): {
  declaration: TurnDeclaration | null;
  text: string;
} {
  const value = String(text ?? '');
  const found: TurnDeclaration[] = [];
  const visible = value.replace(DECLARATION, (whole: string, body: string) => {
    const parsed = parseTurnDeclaration(body);
    if (parsed) found.push(parsed);
    return parsed ? '' : whole;
  });
  return {
    declaration: found.length ? found[found.length - 1] : null,
    text: visible.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim(),
  };
}

/** 一段流式正文的切分结果：released 立刻可发，held 是等后续块补齐的尾巴。 */
export interface DeclarationStreamSlice {
  released: string;
  held: string;
}

/**
 * 把一段待定正文切成「现在就能发」与「必须压住」。
 *
 * 状态完全由 held 承载，所以这个函数是纯的：下一跳就是拿 held + 新块再喂进来。
 * 不能把未定的尾巴先放行——声明可能正好断在两块之间，一旦发出去就收不回来
 * （终态会剥掉它，客户端却已经看见了），这正是 R5 的形态。
 */
export function scanDeclarationStream(input: unknown): DeclarationStreamSlice {
  let released = '';
  let rest = String(input ?? '');
  for (;;) {
    const at = rest.indexOf(CARRIER_OPEN);
    if (at < 0) {
      // 末尾可能只是开符的半截（'<'、'<!'）：压住，等下一块决定它是不是声明。
      const keep = openerPrefixLength(rest);
      if (!keep) return { released: released + rest, held: '' };
      return {
        released: released + rest.slice(0, rest.length - keep),
        held: rest.slice(rest.length - keep),
      };
    }
    released += rest.slice(0, at);
    rest = rest.slice(at);
    const verdict = carrierVerdict(rest);
    if (verdict === 'hold') return { released, held: rest };
    if (verdict === 'open') {
      const end = rest.indexOf(CARRIER_CLOSE, CARRIER_OPEN.length);
      if (end < 0) return { released, held: rest };
      const whole = rest.slice(0, end + CARRIER_CLOSE.length);
      // 与整段剥离同一口径：解析不了的注释是普通正文，原样放行才和终态一致。
      if (!extractTurnDeclaration(whole).declaration) released += whole;
      rest = rest.slice(whole.length);
      continue;
    }
    // 前缀对不上就不是声明：放行这一个字符，继续往后找下一个开符。
    released += rest.slice(0, 1);
    rest = rest.slice(1);
  }
}

/**
 * 流式声明过滤器：按块吃可见正文，吐出可以立刻发给客户端的正文。
 *
 * 一个请求一个实例——压住的尾巴属于本轮流，跨请求复用会把上一轮的字漏进下一轮。
 */
export function createDeclarationStreamFilter(): {
  push(chunk: unknown): string;
  finish(): string;
} {
  let held = '';
  return {
    push(chunk: unknown): string {
      const text = String(chunk ?? '');
      if (!text) return '';
      const slice = scanDeclarationStream(held + text);
      held = slice.held;
      return slice.released;
    },
    /**
     * 本轮不再有增量时调用：压住的残段原样放行。
     *
     * 未闭合的声明在终态里同样不会被剥掉（正则只认闭合的那一段），扣着它就等于
     * 让流比正文少一段，流与终态又对不上。
     */
    finish(): string {
      const tail = held;
      held = '';
      return tail;
    },
  };
}

/**
 * 判断以开符开头的候选是不是声明。
 *
 * 'hold' 表示还看不出来（关键字没写完就被切开），只能等；'mismatch' 表示确定
 * 不是；'open' 表示关键字已匹配，后面全部是声明体。
 */
function carrierVerdict(candidate: string): 'hold' | 'mismatch' | 'open' {
  let index = CARRIER_OPEN.length;
  while (index < candidate.length && /\s/.test(candidate[index])) index += 1;
  for (let offset = 0; offset < CARRIER_KEYWORD.length; offset += 1) {
    const position = index + offset;
    if (position >= candidate.length) return 'hold';
    if (candidate[position] !== CARRIER_KEYWORD[offset]) return 'mismatch';
  }
  return 'open';
}

/** 末尾那截仍是开符前缀时返回其长度：它可能只是被切开，不能当正文发出去。 */
function openerPrefixLength(text: string): number {
  const longest = Math.min(text.length, CARRIER_OPEN.length - 1);
  for (let length = longest; length > 0; length -= 1) {
    if (CARRIER_OPEN.startsWith(text.slice(text.length - length))) return length;
  }
  return 0;
}

/**
 * 解析一条声明。
 *
 * @param body 声明 JSON
 */
export function parseTurnDeclaration(body: unknown): TurnDeclaration | null {
  let raw: any;
  try {
    raw = JSON.parse(String(body ?? '').trim());
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const state = String(raw.state || '').trim().toLowerCase();
  if (!TURN_STATES.has(state)) return null;
  const steps: TurnStep[] = Array.isArray(raw.steps)
    ? raw.steps
      .map((step: any): TurnStep | null => {
        const label = String(step?.label ?? step ?? '').trim().slice(0, 200);
        if (!label) return null;
        return {
          id: String(step?.id || label).trim().slice(0, 80),
          label,
          done: step?.done === true || String(step?.state || '').toLowerCase() === 'done',
        };
      })
      .filter((step: TurnStep | null): step is TurnStep => step !== null)
      .slice(0, 32)
    : [];
  const wait = state === 'wait'
    ? {
      choiceId: String(raw.choice ?? raw.choiceId ?? 'choice').trim().slice(0, 80),
      options: Array.isArray(raw.options)
        ? raw.options.map((option: unknown) => String(option ?? '').trim().slice(0, 120)).filter(Boolean).slice(0, 16)
        : [],
      // 每个选项背后"具体要做的那件事"。没有它就只能等用户确认具体动作：
      // 选项字母出现在参数里不等于用户批准了这个调用。
      actions: parseChoiceActions(raw.actions),
    }
    : null;
  return { state: state as DeclarationState, steps, wait };
}

/** 解析选择点的动作绑定：{ 选项: { tool, args } }。解析不了的项直接丢弃。 */
function parseChoiceActions(raw: unknown): ChoiceActions {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: ChoiceActions = {};
  for (const [option, action] of Object.entries(raw as Record<string, any>)) {
    if (!action || typeof action !== 'object') continue;
    const tool = String(action.tool ?? action.name ?? '').trim();
    if (!tool) continue;
    const args = action.args && typeof action.args === 'object' && !Array.isArray(action.args)
      ? action.args as Record<string, unknown>
      : {};
    out[String(option)] = { tool, args };
  }
  return out;
}
