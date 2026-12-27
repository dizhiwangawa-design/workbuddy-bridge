// 「回合被截停」（turn cut）的判定与续跑工具。
//
// 背景：codex / dsh 这类客户端把「模型这一轮没有发出工具调用」当作任务结束。
// 模型在长任务中途写一句「接着把 manifest 挂到 Sync 路由」就停下，客户端据此判定
// 完成、把控制权交还用户。`continuation-nudge.js` 的提示词侧补救已三次实测无效：
// 把指令放在首个/中途/末尾 system 或末尾 user，4/4 全部被遵守——约束送到了，但
// 它管不住客户端的判定规则。所以补救必须在**判定层级**：桥接层看到「宣布下一步
// 却不发工具调用」时，自己再要一轮。
//
// 判定方向是刻意不对称的（这是防误伤的护栏，不是可以放宽的地方）：
//   - 误判「该续」→ 多发一轮请求，终态照样给用户，代价小；
//   - 误判「不该续」→ 用户永远收不到最终答复，代价大。
// 所以「已完成」一侧宽进（末句或尾部出现完成措辞就不再续），「宣布」一侧窄出
// （必须是明确的宣布句型）。
//
// 本文件只放纯函数（判定谓词、续跑指令、去重合并、开关解析），便于单测；
// 网络与状态机留在 api-responses.js 的 run() 里。

/**
 * 追加给上游的续跑指令。
 *
 * 措辞要求（都是踩过的坑）：
 *   - 「直接执行下一步」压住「再描述一遍计划」；
 *   - 「不要复述已经做过的事」压住重复正文——重复的说明会原样出现在终态里，
 *     专门有用例守着。
 */
export const CONTINUATION_RETRY_PROMPT =
  '继续。直接执行下一步，不要再描述计划或复述已经做过的事。';

/**
 * 带逃逸口的续跑指令。
 *
 * 只在「救援轮强制工具调用」的协议上使用：强制调用会让真的做完了的回合也被逼出一次
 * 多余操作，所以必须同时给模型一个诚实收尾的出口。不带逃逸口时不能用强制——那等于
 * 逼模型去做已经不需要做的事。
 */
export const CONTINUATION_RETRY_PROMPT_WITH_DONE =
  CONTINUATION_RETRY_PROMPT
  + '如果你判断任务已经全部完成、没有下一步可做，只回复 DONE（不要调用任何工具）。';

/** 模型用它表示「确实做完了」。桥接会在合并正文前把它剥掉，不给用户看。 */
export function isDoneMarker(text) {
  return /^done[.!。！]?$/i.test(String(text ?? '').trim());
}

/** 探测轮的哨兵工具名：桥接注入、客户端不可见、调用会被吞掉。 */
export const FINISH_TOOL_NAME = '__wb_finish';

/**
 * 哨兵声明。
 *
 * summary 必须存在且必填：强制调用若不带参数，模型会给出一个空正文的调用，
 * 吞掉之后客户端只看到空内容，dsh 会把它当作 EMPTY_RESPONSE。
 */
export function finishToolDeclaration() {
  return {
    type: 'function',
    function: {
      name: FINISH_TOOL_NAME,
      description: 'Call this ONLY when the task is fully done and verified; put a one-line summary into summary.',
      parameters: {
        type: 'object',
        properties: { summary: { type: 'string' } },
        required: ['summary'],
      },
    },
  };
}

/** 把哨兵调用从真实调用里分出来：哨兵绝不能下发给客户端。 */
export function splitSentinelCalls(calls) {
  const real = [];
  const sentinel = [];
  for (const call of calls || []) {
    if (String(call?.name || '').trim() === FINISH_TOOL_NAME) sentinel.push(call);
    else real.push(call);
  }
  return { real, sentinel };
}

/** 探测轮指令：二选一，没有第三种。 */
export const CONTINUATION_PROBE_PROMPT = '继续。如果还有下一步没做完，直接调用工具执行它，不要描述计划或复述已经做过的事。如果你确认任务已经全部完成，只调用 '
  + FINISH_TOOL_NAME
  + '，并把一句话总结放进 summary。';

/** 判定只看正文末尾若干字符：正文中间提到「接下来」不该触发。 */
const TAIL_CHARS = 220;

/**
 * 动作动词集：宣布型措辞后面必须真的跟一个动作，否则只是「接下来你可以…」。
 *
 * 这张表是判定能否接住「推一步断一步」的关键，缺一个词就等于漏一类现场。
 * 2026-11-26 的实测漏词（全部来自真实会话，之前一致命中不到）：
 *   「我先确认 JS 原始实现…」（确认）、「我再查一下配置文件」（查/查一下）、
 *   「我先核对一下实现」（核对）、「我先定位问题」（定位）、「我来分析一下」（分析）。
 * 编码 Agent 的措辞集中在「查证类」而不是「写入类」，所以这里必须两类都收。
 */
const ACTION = '把|补|改|加|写|跑|看|做|实现|处理|修|删|移|挂|接|检查|验证|执行|运行|创建|新增|更新|替换|开始|继续|重新'
  // 查证类（编码 Agent 最高频）
  + '|确认|核实|核对|查|找|搜|读|打开|定位|分析|排查|对比|比对|复现|测试|试跑|调试'
  // 部署 / 生命周期类：真实会话里「现在启动全新实例」「精确停服、提交该修正」
  + '|启动|重启|停服|停机|部署|发布|提交|推送|合并|回滚'
  // 整理 / 汇总类：「给出可据以接手的完成度快照」「按四层口径汇总」
  + '|汇总|整理|梳理|归拢|收尾|补全|进入|推进|落地|对齐|校准|复核|复算|跑通';
/**
 * 宣布与动作之间允许出现的模态词。
 *
 * 「继续」在这里是模态而不是动作：真实会话里「我**继续**核对代码规模」的谓词是
 * 「核对」，把「继续」只当动作会让「我继续 + 动词」整句漏判。
 */
const MODAL = '就|再|会|将|要|去|来|先|马上|立刻|需要|继续|开始|着手|进一步|逐一|逐个|一并'
  // 副词：「现在精确停服」「先仔细核对」——副词插在模态与动词之间，之前整句漏判。
  + '|精确|准确|仔细|认真|严格|彻底|完整|全面|重新|再次|直接|立即|尽快';

/**
 * 宣布型措辞。中英混合，覆盖实测到的两类形态：
 *   1. 纯宣布：「接下来我会…」「我先…」「Let me…」「Next, …」
 *   2. 里程碑 + 宣布：「`Store` 已修复并编译通过。接着把 manifest 挂到 Sync 路由」
 *
 * 每条都要求「宣布词 + 动作动词」，这条约束让「接下来你可以在面板查看」这类
 * 真正的收尾建议不会误触发。
 */
const ANNOUNCE_PATTERNS = [
  // 接下来 / 下一步 / 然后我 / 随后我 (+ 我/模态词) + 动作
  new RegExp(`(?:^|[。！？；：，,.;!?\\n\\s])(?:接下来|下一步|下面(?:我)?|然后|随后)(?:我)?(?:${MODAL})*(?:${ACTION})`),
  // 接着 / 接着说…：单独的「接着」后必须跟动作
  new RegExp(`(?:^|[。！？；：，,.;!?\\n\\s])接着(?:我)?(?:${MODAL})*(?:${ACTION})`),
  // 现在(我)(就)(去|来|把|补|…)
  new RegExp(`(?:^|[。！？；：，,.;!?\\n\\s])现在(?:我)?(?:${MODAL})*(?:${ACTION})`),
  // 第一人称意志：我会 / 我将 / 我先 / 我这就
  new RegExp(`我(?:会|将|先|接着|这就|马上|立刻|继续|开始|着手|进一步)(?:${MODAL})*(?:${ACTION})`),
  // 我再 / 我来 / 我去 + 动作：「我再查一下配置」「我来分析一下」。
  // 这两类在真实会话里和「我先…」一样常见，之前整体漏判。
  new RegExp(`我(?:再|来|去|需要|得)(?:${MODAL})*(?:${ACTION})`),
  // 句首或跟在冒号后的「继续」：「测试继续通过」不会被命中
  // 无主语的祈使句：句首或句号后直接是「先收尾…」「再核对一次…」「最后确认…」。
  // 编码 Agent 在长任务里极常用省略主语的写法（实测 5/10 条真实停摆句属于这类）。
  // 只在真正的句子边界后成立：逗号/冒号后的短句多为叙述，不是宣布。
  // 且必须带一个前导词或模态词，否则「共改动 3 个文件」这类也会被当成动作。
  new RegExp(`(?:^|[。！？\n])\s*(?:(?:再|先|然后|接着|最后|另外|同时|随后)(?:${MODAL})*|(?:${MODAL})+)(?:${ACTION})`),
  // 逗号后的顺序副词例外：「…，再单独创建 X。」是真实停摆现场（全句以「我改成…」
  // 开头，宣布落在第二个分句），限制在句末标点后就整句漏判。只放顺序副词、不放
  // 裸模态词：「，就/会/将」确实可能是叙述，而「再做一遍 Y」不会。
  new RegExp(`[，,](?:再|然后|接着|最后|另外|同时|随后)(?:${MODAL}|单独|独立|自行|逐个|按需)*(?:${ACTION})`),
  /(?:^|[。！？；：\n])\s*继续/,
  // 英文：let me / i'll / i will / next / then i / now (i|we)
  /(?:^|[.!?;:,\n]\s*)(?:let me|let's|next[,:]?\s|then i(?:'ll| will| need)?|now (?:i|we))\b/i,
  /\b(?:i'll|i will|i'm going to|i am going to|i need to)\b/i,
];

/**
 * 「在等用户拍板」的措辞。
 *
 * 与宣布型互斥：宣布是「我要去做」，确认等待是「你点头我才做」。后者若被判成截停，
 * 桥接会替用户答应下来——实测「发现两个方向，我先确认是否需要改动数据库，再继续。」
 * 原本会被续跑。
 *
 * 只判末句，切分必须走 lastSentence（句末标点）：**不能按逗号切**，上面那句唯一
 * 的逗号后面是「再继续。」，按逗号切会把「是否需要」切走，闸当场失效。
 */
const AWAIT_CONFIRMATION_PATTERNS = [
  /[?？]\s*$/,
  /请(?:你|您)?确认|确认后|等(?:你|您)回复|需要(?:你|您)确认|是否需要|要不要|可以吗|行不行|好不好/,
  /please confirm|should i\b|let me know|do you want me to|would you like/i,
];

/** 本轮末句是否在等用户确认。 */
export function awaitsConfirmation(text) {
  const sentence = lastSentence(text);
  if (!sentence.trim()) return false;
  return AWAIT_CONFIRMATION_PATTERNS.some((pattern) => pattern.test(sentence));
}

/**
 * 一条脱敏的判定诊断。
 *
 * 只报结构性事实：多轮误修的困难始终是分不清「上游没发工具调用」还是「桥接吞了」，
 * 一行就够，不必靠体感。禁止写入正文、token 与凭据。
 */
export function stallDiagnostic({
  proto, finishReason, retryReason, visibleBytes, callCount, prevRole,
  announce = null, completion = null, sentinel = null,
}) {
  return 'turn-diagnostic ' + JSON.stringify({
    proto,
    finishReason: finishReason ?? null,
    retryReason,
    visibleBytes: Number(visibleBytes) || 0,
    callCount: Number(callCount) || 0,
    prevRole: prevRole ?? null,
    announce,
    completion,
    sentinel,
  });
}

/**
 * 「已完成」措辞，宽进：命中就不再续跑。
 *
 * 分两档：
 *   - STRONG：整个尾部命中即算完成（「测试通过」「全绿」「tests pass」）；
 *   - WEAK：只认**末句**，避免「已修复并编译通过。接着把 X」被当成收尾。
 */
const STRONG_FINAL_PATTERNS = [
  /(?:测试|用例|suite)[^。.!?\n]{0,20}(?:通过|全绿)/i,
  /\btests? (?:all )?(?:pass|passed|are passing|green)\b/i,
  /\ball (?:steps|tasks|checks|tests) (?:are )?(?:complete|done|pass)/i,
  /(?:全部|均|都)(?:完成|通过|已修复)/,
  /(?:没有|无)(?:遗留|待办|剩余|未完成)/,
];

/**
 * 条件从句里的「通过 / 完成」不是断言。
 *
 * 真实停摆：「…现在做最后一次完整门禁并检查 diff 范围；如果全部通过，就提交这次
 * Sync 收口。」——「全部通过」是**条件**，命中 STRONG 后整轮被判完成、救援放弃，
 * 客户端随即停摆（日志里表现为 retryReason=completion 且 prevRole=tool）。
 */
const CONDITIONAL_LEAD = /(?:如果|若|一旦|假如|倘若|只要|除非|待|等到)[^。！？!?\n]*$/;

function inConditionalClause(text, index) {
  return CONDITIONAL_LEAD.test(text.slice(Math.max(0, index - 40), index));
}

/** STRONG 逐条扫描，跳过落在条件从句里的命中。 */
function strongCompletion(tail) {
  for (const pattern of STRONG_FINAL_PATTERNS) {
    const flags = pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g';
    const global = new RegExp(pattern.source, flags);
    for (let match = global.exec(tail); match; match = global.exec(tail)) {
      if (!inConditionalClause(tail, match.index)) return true;
      if (match.index === global.lastIndex) global.lastIndex += 1;
    }
  }
  return false;
}

/** WEAK 全是末尾锚定，单次匹配即可；同样跳过条件从句。 */
function weakCompletion(sentence) {
  for (const pattern of WEAK_FINAL_PATTERNS) {
    const match = pattern.exec(sentence);
    if (match && !inConditionalClause(sentence, match.index)) return true;
  }
  return false;
}

const WEAK_FINAL_PATTERNS = [
  /(?:完成|搞定|结束|收工)(?:了)?[。！!.]?$/,
  /(?:通过|全绿)(?:了)?[。！!.]?$/,
  /修好了/,
  /\b(?:done|finished|complete|completed|all set|everything works)\b[.!]?$/i,
];

/** 取正文末尾若干字符用于判定。 */
export function tailOf(text, limit = TAIL_CHARS) {
  const value = String(text ?? '');
  if (value.length <= limit) return value;
  return value.slice(-limit);
}

/**
 * 取末句：结论通常落在最后一句，而中间句可能只是里程碑。
 *
 * 代码块的收尾（```）不当作句末，否则一整段代码会被切走。
 */
export function lastSentence(text) {
  const value = String(text ?? '').replace(/```[\s\S]*?```/g, ' ');
  const parts = value.split(/(?<=[。！？!?\n])|(?<=[.]\s)/).map((part) => part.trim()).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : value.trim();
}

/**
 * 正文是否在「宣告完成」。宽进：判定为完成只是不续跑，代价可接受。
 *
 * @param {string} text 本轮正文
 * @returns {boolean}
 */
export function announcesCompletion(text) {
  const tail = tailOf(text).trim();
  if (!tail) return false;
  const sentence = lastSentence(tail);
  const weak = weakCompletion(sentence);

  if (!weak) {
    return strongCompletion(tail);
  }

  // WEAK 命中时不能直接判完成：真实会话里有「我先核对…避免把目录数量误报成
  // 功能完成。」这种句子——末句以「完成」结尾，但它是**说明**而不是收尾。
  // 判定刻意不对称（误续只多一轮，误判不续用户永远收不到答复），所以只要
  // 同一段尾部里存在明确的「我将要做 X」，就以它为准。
  if (sentence !== tail && announcesNextStepStrong(tail)) return false;
  if (announcesNextStepStrong(tail)) return false;
  return true;
}

/**
 * 「宣布下一步」的强证据：句子里有主语 + 意志/祈使 + 动作。
 *
 * 与 announcesNextStep 的区别：这里不依赖尾部 220 字窗，只看给定字符串本身，
 * 供 announcesCompletion 做冲突消解用。
 */
function announcesNextStepStrong(text) {
  const value = String(text ?? '');
  if (!value.trim()) return false;
  return ANNOUNCE_PATTERNS.some((pattern) => pattern.test(value));
}

/**
 * 正文是否在「宣布下一步」。窄出：必须是明确的「宣布词 + 动作」句型。
 *
 * @param {string} text 本轮正文
 * @returns {boolean}
 */
export function announcesNextStep(text) {
  const tail = tailOf(text);
  if (!tail.trim()) return false;
  return ANNOUNCE_PATTERNS.some((pattern) => pattern.test(tail));
}

/**
 * 本次回合要不要续跑。
 *
 * 条件全部满足才续（宁可不续）：开关 → finish_reason → 有工具 → tool_choice →
 * 本轮没有工具调用 → 未超上限 → 不是完成措辞 → 确实是宣布型收尾。
 *
 * @param {object} options
 * @param {boolean} options.enabled 开关（config.continuationRetry，含环境变量覆盖）
 * @param {string|null} options.finishReason 上游给的收尾原因
 * @param {boolean} options.toolsDeclared 本次请求是否声明了工具
 * @param {string|object|null} options.toolChoice 客户端的 tool_choice
 * @param {number} options.callCount 本轮解析出的工具调用数
 * @param {string} options.content 本轮正文
 * @param {number} [options.retries] 已经续跑过的次数
 * @param {number} [options.maxRetries] 上限，默认 1
 * @returns {{ retry: boolean, reason: string }}
 */
export function shouldContinueTurn({
  enabled = true,
  finishReason = null,
  toolsDeclared = false,
  toolChoice = null,
  callCount = 0,
  content = '',
  retries = 0,
  maxRetries = 1,
  dsmlTruncated = false,
  prevRole = null,
  structuralRescue = false,
  mode = 'phrase',
  visibleBytes = null,
  shortOutputBytes = 400,
} = {}) {
  if (!enabled) return { retry: false, reason: 'disabled' };
  // 信封被截断（模型把工具调用标记写进正文却没写完）是「话没说完」的最强证据：
  // 这一轮既没有可执行的工具调用，正文又停在半截，不做续跑就只能把控制权交回用户。
  // 对外仍报 length/incomplete（半截参数不可执行，客户端必须知道没完成），但这里
  // 要放行一次续跑——两者不冲突：续跑拿到的新一轮若正常收尾，终态随之更新。
  // 其余 finish_reason（content_filter / tool_calls）仍走原有逻辑。
  const truncated = Boolean(dsmlTruncated);
  if (!truncated && String(finishReason || '') !== 'stop') {
    return { retry: false, reason: 'finish_reason' };
  }
  if (!toolsDeclared) return { retry: false, reason: 'no_tools' };
  if (toolChoice === 'none' || toolChoice?.type === 'none') {
    return { retry: false, reason: 'tool_choice_none' };
  }
  if (Number(callCount) > 0) return { retry: false, reason: 'has_tool_calls' };
  if (Number(retries) >= Number(maxRetries)) return { retry: false, reason: 'retry_exhausted' };
  // 确认等待要独立短路：它既不是截停也不是收尾，排在两者之间才能既不续跑
  // 也不被完成措辞顺手放过。
  if (awaitsConfirmation(content)) return { retry: false, reason: 'awaiting_confirmation' };
  // 探测模式：判定退化为结构事实，不再看措辞。
  //
  // 上一轮刚给过工具结果，或者这一轮短得像一句进度说明，就值得追问一次；追问轮
  // 强制模型二选一（继续做 / 调用哨兵表示做完），由它的选择决定终态，而不是由
  // 我们猜它的句子语义。完成措辞与宣布措辞在这里只作诊断对比，不参与判定。
  if (mode === 'probe') {
    const bytes = Number.isFinite(Number(visibleBytes))
      ? Number(visibleBytes)
      : String(content ?? '').length;
    if (prevRole === 'tool' || bytes <= Number(shortOutputBytes)) {
      return { retry: true, reason: 'probe' };
    }
    return { retry: false, reason: 'long_output' };
  }
  if (announcesCompletion(content)) return { retry: false, reason: 'completion' };
  // 刚跑完工具、这一轮却零调用：模型多半只是叙述了一句就停了。这条判据只看结构，
  // 不依赖措辞表——措辞是开放集合，补不完（66 个动词、30 个模态词仍然漏）。
  // 只在调用方同时提供了「逃逸口 + 强制工具」的兜底时才启用，否则误续会逼模型多做事。
  if (structuralRescue && prevRole === 'tool') {
    return { retry: true, reason: 'turn_cut_structural' };
  }
  if (!announcesNextStep(content)) return { retry: false, reason: 'no_announcement' };
  return { retry: true, reason: 'turn_cut' };
}

/**
 * 解析续跑开关：环境变量 > 设置项 > 默认开启。
 *
 * 与 `continuation-nudge.js` 同优先级：defaultConfig 总会写默认值，让设置项
 * 优先会让 `WB_CONTINUATION_RETRY=0` 永远不生效，而这个变量的定位正是运维
 * 应急开关。
 *
 * @param {object} [config] apiCompat 配置
 * @returns {boolean}
 */
export function continuationRetryEnabled(config) {
  const override = String(process.env.WB_CONTINUATION_RETRY ?? '').trim();
  if (override) {
    if (/^(0|false|no|off)$/i.test(override)) return false;
    if (/^(1|true|yes|on)$/i.test(override)) return true;
  }
  if (typeof config?.continuationRetry === 'boolean') return config.continuationRetry;
  return true;
}

/**
 * 剥掉续跑正文开头重复的上一轮说明。
 *
 * 续跑指令说了「不要复述」，但上游仍可能把同一句说明再写一遍；同一句出现在
 * 终态里两次会让客户端以为进度重复了。只剥**前缀**：正文中段提到同样的话是
 * 正常的引用，不能动。
 *
 * @param {string} previous 上一轮正文
 * @param {string} next 续跑正文
 * @returns {string}
 */
export function stripRepeatedPreamble(previous, next) {
  const before = String(previous ?? '').trim();
  const after = String(next ?? '').trim();
  if (!before || !after) return String(next ?? '');
  // 整段相同：续跑没有新内容，保留一份就够。
  if (after === before) return '';
  if (after.startsWith(before)) {
    return after.slice(before.length).replace(/^[\s。.!?]+/, '').trim();
  }
  // 只重复了上一轮的末句：按句切分找最长公共前缀句。
  const sentences = before
    .split(/(?<=[。！？.!?\n])/)
    .map((part) => part.trim())
    .filter(Boolean);
  for (let count = Math.min(sentences.length, 4); count >= 1; count -= 1) {
    const prefix = sentences.slice(sentences.length - count).join('');
    if (prefix && after.startsWith(prefix)) {
      return after.slice(prefix.length).replace(/^[\s。.!?]+/, '').trim();
    }
  }
  return after;
}

/**
 * 把续跑回合的工具调用合并进第一轮，`call_id` 保持唯一。
 *
 * 两轮的 id 撞车时必须改名，否则客户端的 `function_call_output` 会配错对。
 *
 * @param {Array<{id:string,name:string,input:object}>} first
 * @param {Array<{id:string,name:string,input:object}>} next
 * @param {{requestId?: string, usedIds?: Set<string>}} [options]
 * @returns {Array<{id:string,name:string,input:object}>}
 */
export function mergeToolCalls(first, next, { requestId = '', usedIds = null } = {}) {
  const used = usedIds instanceof Set ? usedIds : new Set();
  const out = [];
  const stem = `toolu_${requestId || 'continuation'}`;
  for (const call of [...(first || []), ...(next || [])]) {
    let id = String(call?.id || '').trim();
    if (!id || used.has(id)) id = `${stem}_${out.length}`;
    let suffix = out.length;
    while (used.has(id)) {
      suffix += 1;
      id = `${stem}_${suffix}`;
    }
    used.add(id);
    out.push({ ...call, id });
  }
  return out;
}

/**
 * 合并两轮 usage：续跑是**同一个** response，但输入侧和输出侧的算法不一样。
 *
 * 输入侧取两轮的**较大值**，不能相加：第二轮把全部上下文（含第一轮的输出）重发了
 * 一遍，所以 1200 本身就是终态的真实上下文占用，加出来 2200 是把同一份上下文数了
 * 两次。这个数直接喂给客户端的上下文占用统计（codex / dsh 按它算剩余窗口），
 * 加了就凭空占掉一倍窗口。cached 输入是输入侧的一部分，同口径取较大值。
 *
 * 输出侧仍然相加：两轮都真的生成了 token，不累加就是少记账。
 */
export function mergeUsage(first, next) {
  const a = first || {};
  const b = next || {};
  const max = (key) => Math.max(Number(a[key]) || 0, Number(b[key]) || 0);
  const sum = (key) => (Number(a[key]) || 0) + (Number(b[key]) || 0);
  return {
    prompt_tokens: max('prompt_tokens'),
    completion_tokens: sum('completion_tokens'),
    reasoning_tokens: sum('reasoning_tokens'),
    cached_tokens: max('cached_tokens'),
  };
}

/** 合并推理通道：两轮摘要依次拼接，中间补一个空行分隔。 */
export function mergeReasoning(first, next) {
  const a = String(first ?? '').trim();
  const b = String(next ?? '').trim();
  if (!a) return b;
  if (!b) return a;
  return `${a}\n\n${b}`;
}
