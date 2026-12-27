/**
 * 用户选择与动作确认。
 *
 * 这里回答两个不同的问题，别混：
 *   1. **用户说了什么**：parseChoiceReply / confirmsPendingAction。刻意 fail-closed：
 *      只有明确选中/确认才算回答，提问、假设、否定一律不算。
 *   2. **上游这个调用算不算用户批准的那一个**：verifyChoiceAction。它只读台账里
 *      "已经展示给用户、并被选中或确认"的记录，不读模型的新提议。
 */

import { canonical } from './action-signature.ts';
import type { ChoiceActions, ChoicePoint } from './types.ts';

/** 通用执行工具：它们能做的事是任意命令，没法用"字段值"证明用户批准了哪一件。 */
const GENERIC_EXEC = new Set<string>([
  'bash', 'sh', 'shell', 'exec', 'exec_command', 'local_shell', 'run_shell_command',
  'terminal', 'process', 'write_stdin', 'apply_patch',
]);

/**
 * 上游这个调用能不能算"用户在选择点上批准的那一个动作"。
 *
 * 三档，从严到宽：
 *   1. 选择点登记了动作绑定 → 工具名必须一致；结构化工具逐个比对**决定动作的
 *      字段值**（read_sample.sample === "B"）；通用执行工具要求**整个调用等值**，
 *      因为只有这样才等于"用户认可的就是这一条命令"。
 *   2. 没登记绑定 + 通用执行工具 → 没有可验证绑定，保持等待并展示待确认动作。
 *   3. 没登记绑定 + 结构化工具 → 退回"决定参数里出现该选项"的弱校验。
 */
export function verifyChoiceAction(
  call: { name?: unknown; input?: unknown } | null | undefined,
  choice: ChoicePoint | null | undefined,
): { ok: boolean; reason: string } {
  const name = String(call?.name ?? '');
  const input = (call?.input ?? {}) as Record<string, unknown>;
  // 只认"已经展示给用户、并被选中或确认"的那一条记录。模型自己新提出的动作、
  // 以及任何只靠选项字母推断出来的动作，都没有下发资格。
  const confirmed = Array.isArray(choice?.confirmed) ? choice.confirmed : [];
  if (!confirmed.length) return { ok: false, reason: 'no_binding' };
  let lastReason = 'binding_tool_mismatch';
  for (const binding of confirmed) {
    if (!binding?.tool) continue;
    if (String(binding.tool).toLowerCase() !== name.toLowerCase()) continue;
    const args = binding.args || {};
    if (GENERIC_EXEC.has(name.toLowerCase())) {
      // 通用执行工具能做的事是任意命令：必须逐字等于用户确认过的那一个调用。
      if (canonical(input) === canonical(args)) return { ok: true, reason: 'binding_exact' };
      lastReason = 'binding_call_mismatch';
      continue;
    }
    let matched = true;
    for (const [key, value] of Object.entries(args)) {
      if (FREE_TEXT_KEYS.has(key.toLowerCase())) continue;
      if (canonical(input?.[key]) !== canonical(value)) { matched = false; break; }
    }
    if (!matched) { lastReason = 'binding_field_mismatch'; continue; }
    // 结构化工具也不许顺手多带参数：多一个 recursive/depth 就是把范围放大了。
    const allowed = new Set(Object.keys(args));
    const extra = Object.keys(input)
      .filter((key) => !FREE_TEXT_KEYS.has(key.toLowerCase()) && !allowed.has(key));
    if (extra.length) { lastReason = 'binding_scope_expanded'; continue; }
    return { ok: true, reason: 'binding_fields' };
  }
  return { ok: false, reason: lastReason };
}

/** 缺少可验证绑定时，把待确认动作原样展示给用户。 */
export function pendingActionMessage(calls: Array<{ name?: unknown; input?: unknown }>, option: string | null): string {
  const list = (calls || []).map((call) => {
    const args = JSON.stringify(call?.input ?? {});
    return '- ' + String(call?.name ?? 'tool') + ' ' + (args.length > 240 ? args.slice(0, 240) + '…' : args);
  });
  return [
    '上游提出的动作我无法确认是不是你选的那一个（你的选择：' + option + '），所以先没有执行：',
    ...(list.length ? list : ['- （未提供动作参数）']),
    '确认要走这个动作，就回复"就执行这个动作"；要换一个，直接说明你要的那一个。',
  ].join('\n');
}

/**
 * 从**用户自己的话**里读出这一回合的授予范围。
 *
 * 这是台账里唯一能放行"继续推进"的输入。判据只认"用户把决定权留下"这一类表态：
 * 命中即本回合存在选择点，模型不得替用户选择。刻意窄：漏判的代价是可能越界一次，
 * 误判的代价只是多问一句，方向仍然是 fail-closed。
 *
 * 只读用户文本，**不读模型正文**——模型正文属于第 3 类输入，只能否决。
 */
export function deriveUserGrant(userText: string): { reservedChoice: boolean; hint: string | null } {
  const text = String(userText ?? '');
  if (!text.trim()) return { reservedChoice: false, hint: null };
  const patterns = [
    /等(?:我|你)?(?:来)?(?:选|挑|定|确认|决定|回复|点头)/,
    /(?:让|由|交给)(?:我|你)(?:来)?(?:选|挑|定|决定|确认)/,
    /(?:先|不要|别)(?:自己|擅自)?(?:做|动手|执行|往下)?[^。！？\n]{0,8}(?:等我|先问|问我|确认)/,
    /(?:我选|我会选|待我选|等我选择|我来决定)/,
    /(?:先|只)(?:读|看|分析)(?:一|1)/,
    /\bwait(?:ing)? for (?:me|the user)|let me (?:choose|decide)|ask me (?:first|before)/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) return { reservedChoice: true, hint: match[0].slice(0, 60) };
  }
  return { reservedChoice: false, hint: null };
}

/**
 * 用户这条消息是不是在回答某个选择点。
 *
 * 刻意 fail-closed：只有**明确的选中文档动词 + 选项**才算回答，纯提问不算。
 *   - 误判成"已回答"→ 会替用户把选择落地并执行，代价是越界；
 *   - 误判成"没回答"→ 只是继续等待，用户重说一遍即可。
 * 所以"B 有什么风险？"必须是**不回答**：它有问号、没有选择动词。
 *
 * @returns 命中的选项原文，未回答时 null
 */
export function parseChoiceReply(userText: string, options: string[] = []): string | null {
  const text = String(userText ?? '').trim();
  if (!text) return null;
  const list = (options || []).map((option) => String(option).trim()).filter(Boolean);
  if (!list.length) return null;
  // 四种"看起来像选择其实不是"的形态，一律不算回答（fail-closed）：
  //   否定 —— "我不选 B"；假设 —— "如果我选 B，会怎样？"；
  //   提问 —— 任何问号；探询后果 —— "会怎样 / 有什么风险"。
  // 误判成"已回答"会替用户把选择落地并执行，代价是越界；误判成"没回答"
  // 只是继续等待，用户重说一遍即可。方向只能是这一边。
  if (/[?？]/.test(text)) return null;
  if (/(?:如果|若|假如|倘若|要是|万一|假设|换作|换做)/.test(text)) return null;
  if (/(?:会怎样|会怎么样|怎么样|怎么办|如何|行不行|好不好|可以吗|会不会|有什么风险|有何风险|有什么区别)/.test(text)) {
    return null;
  }
  if (/(?:不|别|不要|未|没|没有|不想|不愿|无需|不必)\s*(?:选|挑|要|用|采用)/.test(text)) return null;

  // 选项必须**紧跟在选择动词之后**，且前面是句首或分隔符：这样 "选 B" 成立，
  // "我不选 B"（前面是"不"）不成立。
  const SEP = '[\\s，,。；;：:、!！]';
  for (const option of list) {
    const escaped = option.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const anchored = new RegExp(
      '(?:^|' + SEP + ')(?:我\\s*选|就\\s*选|选|挑|决定用|采用|choose|pick|select|go\\s+with|use)'
      + '\\s*["\'「]?' + escaped + '(?=$|' + SEP + ')',
      'i',
    );
    if (anchored.test(text)) return option;
  }
  return null;
}

/**
 * 用户是否在确认"就执行刚才展示的那个动作"。
 *
 * 只认明确确认语：这是把"模型提出的动作"升级为"用户批准的动作"的唯一入口，
 * 模糊表述一律不算（不确认的代价只是继续等待）。
 */
export function confirmsPendingAction(userText: string): boolean {
  const text = String(userText ?? '').trim();
  if (!text) return false;
  if (/[?？]/.test(text)) return false;
  return /(?:就执行这个动作|执行这个动作|就按这个来|按这个动作执行|确认执行这个动作|就按照这个执行|执行它|就做这个)/.test(text);
}

/**
 * 把待确认动作完整展示给用户。
 *
 * "展示过"是下发的前提：用户只能批准他看见过的东西，所以这里必须给出工具名
 * 与**完整参数**，而不是一句"上游有个动作"。
 */
export function pendingActionsMessage(actions: ChoiceActions | null | undefined): string {
  const entries = Object.entries(actions || {});
  if (!entries.length) return '';
  const list = entries.map(([option, action]) => {
    const args = JSON.stringify(action?.args ?? {});
    return '- ' + option + '：' + String(action?.tool ?? 'tool') + ' ' + args;
  });
  return [
    '下面是要执行的具体动作（还没执行，等你确认）：',
    ...list,
    '回复选项字母（例如"我选 B"），或回复"就执行这个动作"。',
  ].join(String.fromCharCode(10));
}

/**
 * 上游给出的调用是否落在用户选中的那个选项上。
 *
 * 校验口径是"调用的可执行参数里出现了选中的选项"。这条不宽容，因为它是发布前的
 * 最后一道闸：上游答非所选时必须停，而不是把 A 当成 B 执行掉。
 */
export function callMatchesOption(call: { name?: unknown; input?: unknown } | null | undefined, option: string | null): boolean {
  const wanted = String(option ?? '').trim().toLowerCase();
  if (!wanted) return false;
  // 只看**决定动作**的参数：描述、注释、理由、标题这类自由文本可以随便提到选项，
  // 它们不构成"要做的就是选项 X"。把它们算进来，"读 A 但描述里写 B"就会被放行。
  const values = decidingValues(call?.input ?? {});
  const haystack = [String(call?.name ?? ''), ...values].join(' ').toLowerCase();
  if (!haystack.trim()) return false;
  // 选项是短 token（A/B）：要求独立出现，避免 "A" 命中 "sample" 里的字母。
  const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:[^a-z0-9]|$)`, 'i').test(haystack);
}

/** 自由文本参数：可以提到选项，但不能作为"执行了哪个选项"的证据。 */
const FREE_TEXT_KEYS = new Set<string>([
  'description', 'desc', 'comment', 'comments', 'note', 'notes', 'message', 'msg',
  'summary', 'reason', 'reasons', 'justification', 'label', 'title', 'prompt',
  'text', 'explanation', 'explain', 'caption', 'hint', 'detail', 'details',
  'output', 'display', 'echo', 'name_for_human',
]);

/** 递归收集"决定动作"的参数值，跳过自由文本键。 */
function decidingValues(input: unknown, out: string[] = []): string[] {
  if (Array.isArray(input)) {
    for (const item of input) decidingValues(item, out);
    return out;
  }
  if (!input || typeof input !== 'object') return out;
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (FREE_TEXT_KEYS.has(String(key).toLowerCase())) continue;
    if (value && typeof value === 'object') decidingValues(value, out);
    else if (value !== null && value !== undefined && typeof value !== 'boolean') {
      out.push(String(value));
    }
  }
  return out;
}
