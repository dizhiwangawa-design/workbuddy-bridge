// 用户回合台账：桥接自己持有「当前用户回合」的状态。
//
// 为什么需要这一层：在它之前，"有文字、零调用"这一种上游结尾只有一个判据——
// 末句措辞（continuation-retry.js 的 ANNOUNCE/AWAIT 词表）加结构事实
// （prevRole==='tool' 或输出字节数）。这两个判据分不开下面两个**上游帧完全相同**
// 的场景：
//   A. 用户授权「读完两份样本并比较」，读完第一份，报「现在读取第二份」就停；
//   B. 用户规定「先读一份，列出 A/B，等我选」，交付报告后停下等选择。
// 实测（scripts/replay-turn-boundary.mjs，10/10）：两者都命中 probe 分支，B 因此
// 在用户选择前就执行了真实工具；只把 B 的末句改成问号，同一个上游帧立刻不续跑。
// 措辞不是状态，句子标点不能决定"能不能执行"。
//
// 本文件把三类输入分开，权限只来自第一类：
//   1. **用户授予**：用户自己的话里是否保留了决定权（deriveUserGrant）。用户是
//      授权方，所以这是唯一能决定"能不能继续推进"的来源。
//   2. **模型提议**：正文里的状态声明（extractTurnDeclaration）。它只能补充待办
//      或提出等待点，不能解除已登记的等待，也不能自己给自己授权。
//   3. **模型措辞**：降级为**只能否决**的跳线（denyPhrase）。命中即不续跑；命中
//      永远不构成放行。没有可信状态时默认不续跑，于是危险方向天然安全。

/** 状态声明的载波。用 HTML 注释：即使漏剥也不会把元数据当正文显示。 */
const DECLARATION = /<!--\s*wb-turn\s*([\s\S]*?)-->/gi;

/** 续跑指令的固定开头，用于把桥接注入与用户原话分开。 */
export const CONTINUATION_INSTRUCTION_HEAD = '【回合续跑】';

/**
 * 从正文里剥出状态声明。
 *
 * @param {string} text 上游正文
 * @returns {{ declaration: object|null, text: string }}
 */
export function extractTurnDeclaration(text) {
  const value = String(text ?? '');
  const found = [];
  const visible = value.replace(DECLARATION, (whole, body) => {
    const parsed = parseTurnDeclaration(body);
    if (parsed) found.push(parsed);
    return parsed ? '' : whole;
  });
  return {
    declaration: found.length ? found[found.length - 1] : null,
    text: visible.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim(),
  };
}

const TURN_STATES = new Set(['working', 'wait', 'final']);

/**
 * 解析一条声明。解析失败按"没有声明"处理——fail-closed：没有可信状态就不续跑。
 *
 * @param {string} body 声明 JSON
 * @returns {object|null}
 */
export function parseTurnDeclaration(body) {
  let raw;
  try {
    raw = JSON.parse(String(body ?? '').trim());
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const state = String(raw.state || '').trim().toLowerCase();
  if (!TURN_STATES.has(state)) return null;
  const steps = Array.isArray(raw.steps)
    ? raw.steps
      .map((step) => {
        const label = String(step?.label ?? step ?? '').trim().slice(0, 200);
        if (!label) return null;
        return {
          id: String(step?.id || label).trim().slice(0, 80),
          label,
          done: step?.done === true || String(step?.state || '').toLowerCase() === 'done',
        };
      })
      .filter(Boolean)
      .slice(0, 32)
    : [];
  const wait = state === 'wait'
    ? {
      choiceId: String(raw.choice ?? raw.choiceId ?? 'choice').trim().slice(0, 80),
      options: Array.isArray(raw.options)
        ? raw.options.map((option) => String(option ?? '').trim().slice(0, 120)).filter(Boolean).slice(0, 16)
        : [],
      // 每个选项背后"具体要做的那件事"。没有它就只能等用户确认具体动作：
      // 选项字母出现在参数里不等于用户批准了这个调用。
      actions: parseChoiceActions(raw.actions),
    }
    : null;
  return { state, steps, wait };
}

/** 解析选择点的动作绑定：{ 选项: { tool, args } }。解析不了的项直接丢弃。 */
function parseChoiceActions(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [option, action] of Object.entries(raw)) {
    if (!action || typeof action !== 'object') continue;
    const tool = String(action.tool ?? action.name ?? '').trim();
    if (!tool) continue;
    const args = action.args && typeof action.args === 'object' && !Array.isArray(action.args)
      ? action.args
      : {};
    out[String(option)] = { tool, args };
  }
  return out;
}

/** 通用执行工具：它们能做的事是任意命令，没法用"字段值"证明用户批准了哪一件。 */
const GENERIC_EXEC = new Set([
  'bash', 'sh', 'shell', 'exec', 'exec_command', 'local_shell', 'run_shell_command',
  'terminal', 'process', 'write_stdin', 'apply_patch',
]);

/** 稳定序列化：对象按键排序，便于做"这一个具体调用"的等值比较。 */
function canonical(value) {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (typeof value === 'object') {
    return '{' + Object.keys(value).sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => JSON.stringify(key) + ':' + canonical(value[key]))
      .join(',') + '}';
  }
  return JSON.stringify(value);
}

/**
 * 上游这个调用能不能算"用户在选择点上批准的那一个动作"。
 *
 * 三档，从严到宽：
 *   1. 选择点登记了动作绑定 → 工具名必须一致；结构化工具逐个比对**决定动作的
 *      字段值**（read_sample.sample === "B"）；通用执行工具要求**整个调用等值**，
 *      因为只有这样才等于"用户认可的就是这一条命令"。
 *   2. 没登记绑定 + 通用执行工具 → 没有可验证绑定，保持等待并展示待确认动作。
 *   3. 没登记绑定 + 结构化工具 → 退回"决定参数里出现该选项"的弱校验。
 *
 * @returns {{ ok: boolean, reason: string }}
 */
export function verifyChoiceAction(call, choice) {
  const name = String(call?.name ?? '');
  const input = call?.input ?? {};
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
export function pendingActionMessage(calls, option) {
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
 *
 * @param {string} userText 当前用户回合的原话
 * @returns {{ reservedChoice: boolean, hint: string|null }}
 */
export function deriveUserGrant(userText) {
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
 * 从客户端原始 input 里找出"当前用户回合"。
 *
 * 关键性质：**最后一条真实 user 项的数组下标在一个回合内稳定**——回合推进时新增
 * 的是它后面的 function_call / function_call_output，不会把它往后挤。用户真的再说
 * 一句时，新 user 项追加到末尾，下标改变，于是自然开始新回合（新的授予范围）。
 *
 * @param {object} body 客户端请求体（未归一化）
 * @returns {{ key: string|null, userText: string, userIndex: number }}
 */
export function userTurnOf(body, { scope = '' } = {}) {
  const input = body?.input;
  if (!Array.isArray(input) && typeof input !== 'string') {
    return { key: null, userText: '', userIndex: -1 };
  }
  const rows = typeof input === 'string'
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
    // 选择点必须挂在会话上，否则用户每说一句话就换一个新回合，等待状态当场丢失。
    conversationKey: 'conv_' + hashTurnKey(`${scope}\u0000${firstUserText}`),
    userText,
    userIndex: lastUser,
  };
}

/**
 * 用户这条消息是不是在回答某个选择点。
 *
 * 刻意 fail-closed：只有**明确的选中文档动词 + 选项**才算回答，纯提问不算。
 *   - 误判成"已回答"→ 会替用户把选择落地并执行，代价是越界；
 *   - 误判成"没回答"→ 只是继续等待，用户重说一遍即可。
 * 所以"B 有什么风险？"必须是**不回答**：它有问号、没有选择动词。
 *
 * @param {string} userText 用户原话
 * @param {string[]} options 选择点声明的选项
 * @returns {string|null} 命中的选项原文
 */
export function parseChoiceReply(userText, options = []) {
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
export function confirmsPendingAction(userText) {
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
export function pendingActionsMessage(actions) {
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
 *
 * @param {{name:string, input?:object}} call 待分派的调用
 * @param {string} option 用户选中的选项
 * @returns {boolean}
 */
export function callMatchesOption(call, option) {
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
const FREE_TEXT_KEYS = new Set([
  'description', 'desc', 'comment', 'comments', 'note', 'notes', 'message', 'msg',
  'summary', 'reason', 'reasons', 'justification', 'label', 'title', 'prompt',
  'text', 'explanation', 'explain', 'caption', 'hint', 'detail', 'details',
  'output', 'display', 'echo', 'name_for_human',
]);

/** 递归收集"决定动作"的参数值，跳过自由文本键。 */
function decidingValues(input, out = []) {
  if (Array.isArray(input)) {
    for (const item of input) decidingValues(item, out);
    return out;
  }
  if (!input || typeof input !== 'object') return out;
  for (const [key, value] of Object.entries(input)) {
    if (FREE_TEXT_KEYS.has(String(key).toLowerCase())) continue;
    if (value && typeof value === 'object') decidingValues(value, out);
    else if (value !== null && value !== undefined && typeof value !== 'boolean') {
      out.push(String(value));
    }
  }
  return out;
}

/**
 * 当前回合里已经发生的工具往返（不含桥接注入）。
 *
 * 台账用它做两件事：判断"这一步是否真的执行过"，以及给选择点回合的
 * 分派预算计数（已经执行过一次的步骤不该再执行一次）。
 *
 * @param {object} body 客户端请求体（未归一化）
 * @param {number} userIndex 当前用户回合的起点
 * @returns {{ callIds: string[], completedIds: string[] }}
 */
export function turnToolRoundTrips(body, userIndex = -1) {
  const input = Array.isArray(body?.input) ? body.input : [];
  const callIds = [];
  const completedIds = [];
  for (let index = userIndex + 1; index < input.length; index += 1) {
    const item = input[index];
    const type = String(item?.type || '');
    if (type.endsWith('_call')) {
      const id = String(item.call_id || item.id || '').trim();
      if (id) callIds.push(id);
    } else if (type.endsWith('_output')) {
      const id = String(item.call_id || '').trim();
      if (id) completedIds.push(id);
    }
  }
  return { callIds, completedIds };
}

function inputItemText(item) {
  const content = item?.content;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (typeof part === 'string' ? part : String(part?.text ?? '')))
    .join('')
    .trim();
}

function isBridgeInjection(text) {
  return text.includes('wb-turn')
    || text.includes(CONTINUATION_INSTRUCTION_HEAD)
    || text.includes('运行约束（自动化编码循环');
}

function hashTurnKey(value) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return 'turn_' + hash.toString(16).padStart(8, '0') + '_' + value.length.toString(16);
}

/**
 * 回合台账。只存结构化状态：授予范围、步骤、等待点、分派计数、无进展预算。
 * 正文与推理不入台账——判定不需要，且可能含用户数据。
 */
export function createTurnLedger({
  now = Date.now,
  ttlMs = 30 * 60 * 1000,
  maxNoProgress = 1,
} = {}) {
  const turns = new Map();
  // response id → 回合 key，供 previous_response_id 模式接回同一回合。
  const responses = new Map();
  // 会话 → 选择点。选择点必须活得比"一条用户消息"长：用户会先追问，再作答。
  const conversations = new Map();

  function prune() {
    const at = now();
    for (const [key, state] of turns) {
      if (at - state.updatedAt > ttlMs) turns.delete(key);
    }
    // 选择点同样必须有寿终：否则一次没被回答的等待会一直挡着同一会话里的后续工作，
    // 而且会话表会无界增长。过期即解除等待，回到"没有可信状态"的兼容语义。
    for (const [key, choice] of conversations) {
      if (at - choice.openedAt > ttlMs) conversations.delete(key);
    }
  }

  return {
    read(key) {
      if (!key) return null;
      prune();
      const state = turns.get(key);
      return state
        ? {
          ...state,
          dispatched: new Set(state.dispatched),
          chosen: new Set(state.chosen),
          progressCredited: new Set(state.progressCredited),
          dispatchedByRequest: new Map(state.dispatchedByRequest),
        }
        : null;
    },

    /**
     * 登记一个选择点（模型 propose、宿主登记）。
     *
     * 挂在会话上而不是回合上：用户会先追问几次再作答，而追问会开新回合。
     */
    registerChoice(conversationKey, { choiceId, options = [], actions = {} } = {}) {
      if (!conversationKey) return;
      const existing = conversations.get(conversationKey);
      // 已经登记过的不覆盖：等待一旦落盘，模型无权换掉它的选项集。
      if (existing?.choiceId === choiceId) return;
      if (existing) return;
      conversations.set(conversationKey, {
        choiceId,
        options: options.map((option) => String(option).trim()).filter(Boolean),
        // 动作绑定：{ 选项: { tool, args } }。选项字母本身不是授权。
        actions: actions && typeof actions === 'object' ? actions : {},
        // 已经展示给用户、等待被选中的具体动作；下发只认这里面的记录。
        confirmed: [],
        // 桥接临时展示过的动作（没有预先绑定那些）。展示即登记，下一条确认才能绑上。
        pendingShown: [],
        // 该选择点已经下发过的调用签名：同一个动作只下发一次。
        dispatchedSigs: new Set(),
        selected: null,
        selectedAtUserIndex: -1,
        openedAt: now(),
      });
    },

    /**
     * 观察一条新的用户消息与选择点的关系。
     *
     * - 未选中：这条消息若明确选了某个选项 → 记为选中；否则保留等待（用户只是追问）。
     * - 已选中且用户又发了新消息 → 选择点作废，用户已经往前走了。
     */
    observeConversation(conversationKey, { userText = '', userIndex = -1 } = {}) {
      if (!conversationKey) return null;
      const choice = conversations.get(conversationKey);
      if (!choice) return null;
      // 追问、上游给错动作都不解除选择点：只有明确的选中/确认才会写入。
      // 过期由 ttl 负责，不靠"用户又说了一句"来清空。
      const selected = parseChoiceReply(userText, choice.options);
      if (selected) {
        choice.selected = selected;
        // 选中选项 = 选中它背后那一个**已经展示过**的动作。没有登记动作就没有绑定。
        choice.confirmed = choice.actions?.[selected] ? [choice.actions[selected]] : [];
        choice.selectedAtUserIndex = Number(userIndex);
        return choice;
      }
      if (confirmsPendingAction(userText)) {
        // "就执行这个动作"只有在**唯一候选**时才是明确确认。多候选就有歧义，
        // 继续保持等待，让用户点名一项。
        const bound = Object.values(choice.actions || {});
        const candidates = bound.length ? bound : choice.pendingShown;
        const unique = candidates.filter((action, index) => candidates.findIndex(
          (other) => other.tool === action.tool && canonical(other.args) === canonical(action.args),
        ) === index);
        if (unique.length === 1) {
          choice.selected = '__pending__';
          choice.confirmed = [unique[0]];
          choice.selectedAtUserIndex = Number(userIndex);
        } else if (unique.length > 1) {
          choice.ambiguous = true;
        }
      }
      return choice;
    },

    /**
     * 登记桥接刚刚**展示**给用户的待确认动作。
     *
     * 临时展示过的动作必须先进台账，下一条确认才能与它绑定；不先登记就等于
     * "用户确认了一个桥接没有记录的动作"，无从校验。
     */
    recordShownPending(conversationKey, actions = []) {
      const choice = conversationKey ? conversations.get(conversationKey) : null;
      if (!choice) return;
      const seen = new Set(choice.pendingShown.map((a) => a.tool + '\u0000' + canonical(a.args)));
      for (const action of actions) {
        const tool = String(action?.tool ?? '').trim();
        if (!tool) continue;
        const key = tool + '\u0000' + canonical(action.args || {});
        if (seen.has(key)) continue;
        seen.add(key);
        choice.pendingShown.push({ tool, args: action.args || {} });
      }
    },

    /** 记下一次选择点分派，保证同一个动作只下发一次。 */
    noteChoiceDispatch(conversationKey, signatures = []) {
      const choice = conversationKey ? conversations.get(conversationKey) : null;
      if (!choice) return;
      for (const sig of signatures) choice.dispatchedSigs.add(String(sig));
    },

    /** 读会话上的选择点（不改状态）。 */
    readChoice(conversationKey) {
      if (!conversationKey) return null;
      prune();
      return conversations.get(conversationKey) || null;
    },

    clearChoice(conversationKey) {
      if (conversationKey) conversations.delete(conversationKey);
    },

    /**
     * 记录一轮的观测结果。
     *
     * 合并顺序固定：先补授予与既有往返，再记声明，最后推进等待状态、衰减预算。
     * 声明只能收窄（working→final/wait）或补充待办；把 wait 变回 working 只有
     * 新用户回合一条路（新的 key，新台账）。
     */
    observe(key, {
      userText = '',
      declaration = null,
      completedIds = [],
      content = '',
      inputItemCount = 0,
    } = {}) {
      if (!key) return null;
      prune();
      let state = turns.get(key);
      if (!state) {
        const grant = deriveUserGrant(userText);
        state = {
          key,
          status: 'working',
          // 选择点：用户把决定权留下了，本回合的分派预算只有一步。
          choiceGate: grant.reservedChoice,
          grantHint: grant.hint,
          steps: [],
          wait: null,
          delivered: false,
          graceUsed: false,
          noProgress: 0,
          // 已经计入"有效进展"的工具结果 call_id。进展只由**新的有效工具结果**
          // 提供，永远不由正文提供 —— 正文重复多少次都不算做了事。
          progressCredited: new Set(),
          // 已经有几个待办步骤真的被执行过（按顺序推进）。步骤的 done 由它派生，
          // 不由模型反复重发的声明决定——声明只能"还有待办"，不能撤回已完成。
          stepsDone: 0,
          // 上一次消耗预算的观测键（输入项数 + 结果数）。同一个键再次出现说明
          // 这是同一请求的重复观测、或同一结果的重放：既不增加进展，也不再扣预算。
          budgetKey: null,
          // 本次请求（同一个观测键）已经分派过的签名：同一请求永远不分派两次。
          dispatchedByRequest: new Map(),
          // 回合内已经执行过的工具往返：既有的 + 桥接分派的。
          dispatched: new Set(Object.values(completedIds)),
          chosen: new Set(),
          updatedAt: now(),
        };
        turns.set(key, state);
      }
      state.updatedAt = now();
      for (const id of completedIds) state.dispatched.add(id);

      if (declaration) {
        if (declaration.steps.length) {
          state.steps = declaration.steps.map((step, index) => ({
            id: step.id,
            label: step.label,
            // 位置在 stepsDone 之前的一律算完成：模型下一轮很可能把整张清单
            // 原样重发一遍，不能让"重发"把已经做完的步骤又变回待办。
            done: step.done || index < state.stepsDone,
          }));
        }
        if (declaration.state === 'wait' && declaration.wait && !state.wait) {
          state.wait = {
            choiceId: declaration.wait.choiceId,
            options: declaration.wait.options,
            userText,
            since: now(),
          };
          state.status = 'waiting';
        } else if (declaration.state === 'final' && !state.wait) {
          state.status = 'done';
        }
      }

      const text = String(content ?? '').trim();
      // 「交付」= 这一回合里模型给出过正文。等待场景里它是"报告已发出"的事实，
      // 与措辞无关：任何正文都算交付，是否进入等待由 choiceGate 决定。
      if (text) state.delivered = true;

      // ---- 无进展预算 ----------------------------------------------------
      //
      // 计数单位是**观测键**而不是"上游又回了一轮"：同一个键再次出现，说明这是
      // 同一请求的重复观测，或者是同一结果的重放，两者都不该再扣一次预算，
      // 更不该被算成进展。
      //
      // 进展只由**新的有效工具结果**提供。正文（哪怕写着"完成了"）不算：
      // 否则模型重复同一句话就能无限续命。
      const budgetKey = `${Number(inputItemCount) || 0}:${completedIds.length}`;
      if (state.budgetKey !== budgetKey) {
        state.budgetKey = budgetKey;
        const fresh = completedIds.filter((id) => !state.progressCredited.has(String(id)));
        for (const id of fresh) state.progressCredited.add(String(id));
        if (fresh.length) {
          state.noProgress = 0;
          // 一个已落地的工具结果 = 一个待办步骤被执行过。但只从"已经声明待办"
          // 之后算起：声明之前的工具往返属于上一段工作，把它算进来会让第一个
          // 待办步骤凭空变成"已完成"，那一步就再也不会被执行。
          if (state.steps.length) {
            state.stepsDone = Math.min(state.steps.length, state.stepsDone + fresh.length);
            state.steps = state.steps.map((step, index) => ({
              ...step,
              done: step.done || index < state.stepsDone,
            }));
          }
        } else {
          state.noProgress += 1;
        }
      }
      return this.read(key);
    },

    /** previous_response_id 模式：把一条 response 绑到某个回合上。 */
    bindResponse(responseId, key) {
      if (!responseId || !key) return;
      responses.set(String(responseId), key);
    },

    /** 由 previous_response_id 反查回合（input 里只有增量时使用）。 */
    turnOfResponse(responseId) {
      if (!responseId) return null;
      const key = responses.get(String(responseId));
      if (!key) return null;
      const state = turns.get(key);
      return state ? { key, userText: '', userIndex: -1 } : null;
    },

    /** 交出一次"客户端原地再来一轮"的宽限；每个回合只有一次。 */
    noteGrace(key) {
      const state = turns.get(key);
      if (!state) return;
      state.graceUsed = true;
      state.updatedAt = now();
    },

    /** 记下已分派的步骤签名，供"同一请求/选择后重放"去重。 */
    noteDispatch(key, { callIds = [], chosen = [], requestKey = null } = {}) {
      const state = turns.get(key);
      if (!state) return;
      for (const id of callIds) state.dispatched.add(String(id));
      for (const id of chosen) state.chosen.add(String(id));
      if (requestKey !== null) {
        // 每个请求只留一条记录，避免长回合无限增长。
        state.dispatchedByRequest.set(String(requestKey), [...callIds]);
        if (state.dispatchedByRequest.size > 16) {
          const oldest = state.dispatchedByRequest.keys().next().value;
          state.dispatchedByRequest.delete(oldest);
        }
      }
      state.updatedAt = now();
    },

    /** 预算耗尽：落一个可恢复的阻塞原因。 */
    noteBlocked(key, reason) {
      const state = turns.get(key);
      if (!state) return;
      state.status = 'blocked';
      state.blockedReason = String(reason || '').slice(0, 400);
      state.updatedAt = now();
    },

    get maxNoProgress() {
      return maxNoProgress;
    },

    clear() {
      turns.clear();
    },

    get size() {
      return turns.size;
    },
  };
}

/**
 * 回合决策：这一步该分派、该续跑、该等待，还是该收尾。
 *
 * 判据只来自三处：用户授予（choiceGate）、台账里的步骤与分派计数、结构事实
 * （本轮调用数、是否已有工具往返）。**没有一条判据读模型正文措辞**；措辞只在
 * denyPhrase 里作为只能否决的跳线出现。
 *
 * @returns {{ action: string, reason: string, pending: object[], blocking: string|null }}
 */
export function decideTurn({
  state = null,
  callCount = 0,
  callNames = [],
  callSignatures = [],
  callInputs = [],
  denyPhrase = false,
  toolsDeclared = false,
  hadToolProgress = false,
  maxNoProgress = 1,
  rescueEnabled = true,
  envelopeTruncated = false,
  pendingChoice = null,
  requestKey = null,
} = {}) {
  const pending = state ? state.steps.filter((step) => !step.done) : [];
  const base = { pending, blocking: null };

  // 1. 本回合已登记等待：分派必须为零。排在所有判据之前——等待生效于第一个
  //    可执行调用被发布或分派之前，所以报告与工具同批返回也走这里。
  if (state?.wait || state?.status === 'waiting') {
    return { action: 'wait', reason: 'awaiting_choice', withhold: true, ...base };
  }

  // 2. 会话上存在选择点：它就是这一回合的授权边界，优先于措辞与结构判据。
  if (pendingChoice) {
    // 2a. 用户还没回答：追问照常得到回答（正文照发），但一个调用也不许分派。
    if (!pendingChoice.selected) {
      const candidates = Object.values(pendingChoice.actions || {});
      return {
        action: 'wait',
        reason: 'pending_choice_unanswered',
        withhold: true,
        choiceNote: [pendingActionsMessage(pendingChoice.actions),
          candidates.length ? '请选定一项（例如"我选 B"），我再执行。' :
            (pendingChoice.ambiguous ? '有多个候选动作，请先选定一项。' : '')].filter(Boolean)
          .join(String.fromCharCode(10, 10)),
        recordShown: callInputs.map((call) => ({ tool: call?.name, args: call?.input ?? {} })),
        ...base,
      };
    }
    // 2b. 已回答：只有落在所选选项上的动作才允许发布。
    if (!Array.isArray(pendingChoice.confirmed) || !pendingChoice.confirmed.length) {
      // 没有可验证的确认记录：要么没绑定过动作，要么"就执行这个动作"有歧义。
      return {
        action: 'wait',
        reason: pendingChoice.ambiguous ? 'choice_ambiguous' : 'no_binding',
        withhold: true,
        choiceNote: [pendingActionsMessage(pendingChoice.actions),
          pendingChoice.ambiguous ? '有多个候选动作，请先选定一项（例如"我选 B"）。' : '',
          pendingActionMessage(callInputs, pendingChoice.selected)].filter(Boolean)
          .join(String.fromCharCode(10, 10)),
        recordShown: callInputs.map((call) => ({ tool: call?.name, args: call?.input ?? {} })),
        ...base,
      };
    }
    if (Number(callCount) > 0) {
      // 先卸掉重放：同一个请求状态已经为这个选择点分派过一次，就不再分派。
      // 这条必须在"选项校验"之前，否则重放会把同一个已选步骤再执行一遍。
      if (requestKey && state?.dispatchedByRequest?.has(String(requestKey))) {
        return { action: 'finish', reason: 'duplicate_request', withhold: true, ...base };
      }
      const inputs = callInputs.length ? callInputs : callNames.map((name) => ({ name }));
      // 逐个核验"这个调用是不是用户在选择点上批准的那一个动作"。
      const verdicts = inputs.map((call) => ({
        call,
        ...verifyChoiceAction(call, pendingChoice),
      }));
      const accepted = verdicts.findIndex((verdict) => verdict.ok);
      const rejected = accepted < 0 ? verdicts[0] : null;
      if (rejected) {
        // 没有可验证绑定 → 把待确认动作原样摆给用户；有绑定但对不上 → 说明不一致。
        return {
          action: 'wait',
          reason: 'choice_' + rejected.reason,
          withhold: true,
          choiceNote: rejected.reason === 'no_binding'
            // 没有可验证绑定：把声明过的动作与上游刚提出的那个调用都摆出来，
            // 让用户看见到底要执行什么之后再决定是否确认。
            ? [pendingActionsMessage(pendingChoice.actions),
               pendingActionMessage(inputs, pendingChoice.selected)].filter(Boolean).join(String.fromCharCode(10, 10))
            : choiceMismatchMessage(pendingChoice.selected, pendingChoice.confirmed),
          ...base,
        };
      }
      // 每次单项确认只下发**一个**与记录完全匹配的调用。
      const sigs = callSignatures.length
        ? callSignatures
        : inputs.map((call) => String(call?.name ?? '') + '\u0000' + canonical(call?.input ?? {}));
      const chosenSig = sigs[accepted];
      if (pendingChoice.dispatchedSigs && pendingChoice.dispatchedSigs.has(String(chosenSig))) {
        return { action: 'finish', reason: 'duplicate_choice_action', withhold: true, ...base };
      }
      return {
        action: 'dispatch',
        reason: 'choice_selected',
        withhold: false,
        keepSignatures: [String(chosenSig)],
        ...base,
      };
    }
    // 2c. 已回答但这一轮只有正文：正文交付即收尾，选择点留给下一次请求。
    return { action: 'finish', reason: 'choice_answer_delivered', withhold: false, ...base };
  }

  // 3. 模型显式声明本回合已交付：收尾。声明只能收窄，不能放行。
  if (state?.status === 'done') return { action: 'finish', reason: 'declared_final', ...base };

  // 4. 措辞跳线：只能否决**续跑**，永不放行，也**不得**吞掉上游真的发出的调用。
  //    这一条踩过：正文是"done"时 denies 命中，把 reasoning 通道里解析出来的
  //    function_call 一起清空了——措辞没有权力丢弃模型已经做出的动作。
  if (denyPhrase) return { action: 'finish', reason: 'denied_tripwire', withhold: false, ...base };

  // 5. 有可执行调用。
  if (Number(callCount) > 0) {
    // 5a. 同一个请求状态只分派一次。断线重连、客户端重试、以及验收里的"重放同一
    //     请求体"都会带着同一个观测键回来：再分派一次就是把已经做过的事做第二遍。
    if (requestKey && state?.dispatchedByRequest?.has(String(requestKey))) {
      return { action: 'finish', reason: 'duplicate_request', withhold: true, ...base };
    }
    // 5b. 用户已经选过、这一个选择步骤刚被分派过：重放不得再执行。
    if (
      state?.chosen.size > 0
      && callSignatures.length > 0
      && callSignatures.every((sig) => state.dispatched.has(String(sig)))
    ) {
      return { action: 'finish', reason: 'duplicate_chosen_step', withhold: true, ...base };
    }
    // 5c. 用户留下了决定权，而本回合的那一步已经执行过：候选步骤必须等真实选择。
    if (state?.choiceGate && state.dispatched.size > 0 && !state.chosen.size) {
      return { action: 'wait', reason: 'choice_gate_budget_spent', withhold: true, ...base };
    }
    return { action: 'dispatch', reason: 'has_calls', withhold: false, ...base };
  }

  // 6. 零调用。用户留下了决定权且已交付报告：进入等待，不再要求上游补一轮。
  if (state?.choiceGate && state.delivered) {
    return { action: 'wait', reason: 'choice_gate_after_delivery', withhold: true, ...base };
  }

  // 7. 信封被截断：模型把工具调用标记写进正文却没写完。这是"话没说完"的
  //    最强结构证据，不依赖任何措辞或回合声明——半截参数既不可执行，交还客户端
  //    也只会让用户看到一段断句。允许一次有界续跑；对外仍报 length/incomplete。
  //    必须排在兼容模式之前：截断本身就是"这一轮没说完"的证据，不需要额外的回合状态。
  if (envelopeTruncated && toolsDeclared && rescueEnabled && state?.noProgress <= maxNoProgress) {
    return { action: 'continue', reason: 'envelope_truncated', ...base };
  }

  // 8. 零调用且没有可信状态：兼容模式，忠实单次转发，不追加任何授权。
  if (!state || (!state.steps.length && !hadToolProgress)) {
    return { action: 'compat', reason: 'no_turn_state', ...base };
  }

  // 9. 声明过的待办已经全部执行完：收尾。不能再因为"本回合有工具历史"去续跑——
  //    那会把一次完整交付拖进无进展预算，最后给用户贴一段假的"尚未完成"。
  if (state?.steps.length && !pending.length) {
    return { action: 'finish', reason: 'steps_completed', ...base };
  }

  // 10. 已授权且仍有待办（声明步骤，或本回合已有工具往返但没做完）：同回合继续。
  //    应急开关关掉的只是"救援续跑"，等待与去重属于安全，不受它影响。
  if (
    (pending.length || hadToolProgress)
    && toolsDeclared
    && rescueEnabled
    && state.noProgress <= maxNoProgress
  ) {
    return { action: 'continue', reason: 'pending_steps', ...base };
  }

  // 10. 预算耗尽。只有"模型明确声明还有待办步骤"时才向用户交付阻塞说明：
  //     那时确实有已知的活儿没干完。若只是本回合有工具往返、模型没声明任何待办，
  //     它很可能已经做完了——这种情况再贴一段"尚未完成"就是误伤，会污染每一次
  //     正常收尾。按忠实收尾处理（第 11 条），代价只是多花了一轮采样。
  if (pending.length) {
    return {
      action: 'block',
      reason: 'no_progress_exhausted',
      pending,
      blocking: blockingMessage(pending),
    };
  }

  // 11. 没有待办：本轮交付完成。
  return { action: 'finish', reason: 'no_pending_steps', ...base };
}

/**
 * 上游答非所选时给用户看的一句话。
 *
 * 必须说清"我没有执行它"以及"你选的是什么"，否则用户只看到一轮空白，会以为
 * 桥接把请求丢了。
 */
export function choiceMismatchMessage(selected, confirmed = null) {
  const lines = [
    '上游给出的下一步与你确认的动作不一致（你选的是 ' + selected + '），所以我没有执行它。',
  ];
  const shown = Array.isArray(confirmed) ? confirmed : [];
  if (shown.length) {
    for (const action of shown) {
      lines.push('你确认过的是：' + action.tool + ' ' + JSON.stringify(action.args || {}));
    }
    lines.push('等待状态还在，换成那个动作用一个请求就会下发。');
  } else {
    lines.push('请再确认一次要哪一步，我按你的选择重做。');
  }
  return lines.join('\n');
}

/**
 * 预算耗尽时给用户看的话：必须写清"还差什么"，让用户一句话就能恢复。
 *
 * 也是 Codex 的直接要求：它把未知 incomplete 原因当错误退出（exit 1），所以阻塞
 * 必须用正常 completed + 正文交付，不能用自定义 incomplete reason。
 */
export function blockingMessage(pending) {
  const labels = (pending || []).map((step) => step.label).filter(Boolean);
  const list = labels.length ? labels.map((label) => `- ${label}`).join('\n') : '- （还有未完成的步骤）';
  return [
    '这一回合还需要继续，但连续几轮没有拿到可执行的工具调用，我先停在这里。',
    '尚未完成：',
    list,
    '回复"继续"我就接着做；如果你要换方向，直接告诉我新的做法。',
  ].join('\n');
}
