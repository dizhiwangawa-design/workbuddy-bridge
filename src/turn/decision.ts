/**
 * 回合决策：这一步该分派、该续跑、该等待，还是该收尾。
 *
 * 判据只来自三处：用户授予（choiceGate）、台账里的步骤与分派计数、结构事实
 * （本轮调用数、是否已有工具往返）。**没有一条判据读模型正文措辞**；措辞只在
 * denyPhrase 里作为只能否决的跳线出现。
 *
 * 这个文件保持纯函数：不碰 HTTP、WebSocket、账号、上游发送方式或 SSE 编码，
 * 只读已经整理好的事实与状态，返回一个明确的决定。
 *
 * 发布白名单（§6 S2）：每个动作都**显式**给出本批允许发布的调用（allowedCalls），
 * 运行时只认这一份列表并按次数消费。差别不在动作名，在闸门理由——dispatch 给出通过
 * 校验的签名，denied_tripwire 给出本批全部候选（措辞没有权力丢弃模型已经做出的
 * 动作），declared_final 与调用同批时给空列表并说明冲突。
 */

import { actionSignature } from './action-signature.ts';
import {
  pendingActionMessage,
  pendingActionsMessage,
  verifyChoiceAction,
} from './choice.ts';
import { blockingMessage, choiceMismatchMessage } from './prompt.ts';
import type { DecideTurnInput, TurnDecision } from './types.ts';

/**
 * 白名单边界：四种坏输入。每一种都必须扣留本批**全部**调用——缺列表不等于没限制，
 * 那正是切换前「没有字段就缺省放行」的漏洞（§6 S2 明令禁止静默降级）。
 */
export type AllowlistBoundary = 'missing' | 'not_array' | 'not_string' | 'unknown_signature';

export interface AllowlistInput {
  /**
   * 判定给出的允许发布列表。类型上必填，运行时仍按 unknown 读它：
   * 执行器是 JS，契约由类型守住，边界必须自己再挡一次坏形状。
   */
  allowedCalls: unknown;
  /** 本批候选签名，按本批顺序排列；重复的保留（[A,A] 是两条候选，不是一条）。 */
  candidates: string[];
  /** 合法的空列表扣留调用时记的原因：就是判定自己的 reason，口径只有一处。 */
  emptyReason: string;
  /** 判定动作。dispatch 却列不出任何候选是自相矛盾，要单独记一条。 */
  action?: string;
}

export interface AllowlistOutcome {
  /** 放行的候选下标（保持本批顺序）。 */
  keep: number[];
  /** 扣留的候选下标。 */
  dropped: number[];
  /** 扣留原因（WITHHOLD_REASONS 里的有限枚举）；没有扣留时为 null。 */
  reason: string | null;
}

/**
 * 把「判定允许发布什么」落到「本批到底发布哪几个」：闸门的唯一实现。
 *
 * 为什么按下标而不是按签名返回：同一个签名在本批里可以出现多次，而"发布第二个 A"
 * 与"发布第三个 A"是两条不同的调用（各带自己的 call_id）。按签名放行再用集合去重
 * 只能发出一个——那正是 §6 S2 要换掉的 includes + seen 行为。
 */
export function resolveAllowedCalls({
  allowedCalls,
  candidates,
  emptyReason,
  action = '',
}: AllowlistInput): AllowlistOutcome {
  const batch = candidates.map((signature) => String(signature));
  const all = batch.map((_, index) => index);
  const holdAll = (reason: string): AllowlistOutcome => ({ keep: [], dropped: all, reason });
  // 1. 边界：缺失、非数组、含非字符串、含本批候选之外的签名 —— 全部扣留。
  if (allowedCalls === undefined || allowedCalls === null) return holdAll('allowed_calls_missing');
  if (!Array.isArray(allowedCalls)) return holdAll('allowed_calls_not_array');
  if (allowedCalls.some((signature) => typeof signature !== 'string')) {
    return holdAll('allowed_calls_not_string');
  }
  const known = new Set(batch);
  if (allowedCalls.some((signature) => !known.has(String(signature)))) {
    return holdAll('allowed_calls_unknown_signature');
  }
  // 2. 按次消费：列表是配额，不是名单。同一个签名出现两次才允许两个同签名调用。
  const quota = new Map<string, number>();
  for (const signature of allowedCalls) {
    const key = String(signature);
    quota.set(key, (quota.get(key) ?? 0) + 1);
  }
  const keep: number[] = [];
  const dropped: number[] = [];
  batch.forEach((signature, index) => {
    const left = quota.get(signature) ?? 0;
    if (left <= 0) {
      dropped.push(index);
      return;
    }
    quota.set(signature, left - 1);
    keep.push(index);
  });
  if (!dropped.length) return { keep, dropped, reason: null };
  // 3. 空列表：判定自己说了为什么（等待、未确认、重放……），原因照抄，不另造口径。
  if (!allowedCalls.length) {
    return {
      keep,
      dropped,
      // dispatch 却给不出任何候选：判定与事实矛盾，单独一条，别混进正常等待的原因里。
      reason: action === 'dispatch' ? 'allowed_calls_empty_on_dispatch' : String(emptyReason),
    };
  }
  // 4. 列表合法但不够用：没在列表里的候选，或同签名的配额已经用完。
  return { keep, dropped, reason: 'allowed_calls_excess' };
}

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
  completedLabels = [],
  lastFailure = null,
  stepPublishExhausted = false,
  repeatPublish = false,
  autoRoundsExhausted = false,
  finishReason = null,
  toolChoiceNone = false,
}: DecideTurnInput = {}): TurnDecision {
  const pending = state ? state.steps.filter((step) => !step.done) : [];
  const base = { pending, blocking: null as string | null };
  const callTotal = Number(callCount) || 0;

  /**
   * 本批候选签名：判定负责说「允许发布哪些」，运行时负责核对「本批到底有哪些」，
   * 两边必须是同一个口径，所以都从 actionSignature 取——不在这里另拼字符串。
   * 签名不可得而本批确有调用时返回空列表，闸门会读成「一个都不许发布」（更严方向）。
   */
  function candidateSignatures(): string[] {
    if (callSignatures.length) return callSignatures.map((signature) => String(signature));
    return callInputs.map((call) => actionSignature(call));
  }

  /**
   * 判定结果的唯一构造点（§6 S2）：allowedCalls 必填，keepSignatures / withhold
   * 只是它的派生投影——切换期留给既有断言读，运行时只读 allowedCalls，不再看这两位。
   * 派生而不独立赋值，是为了不出现「两份真值互相漂移」。
   */
  function withAllowlist(next: Omit<TurnDecision, 'keepSignatures' | 'withhold'>): TurnDecision {
    return {
      ...next,
      keepSignatures: next.allowedCalls,
      // 与旧语义等价的派生：这一批一个都不许发布，且本批确有调用可扣。
      withhold: next.allowedCalls.length === 0 && callTotal > 0,
    };
  }

  /**
   * 耗尽交付：四要素（已完成 / 最后失败 / 剩余步骤 / 恢复方式）全部来自调用方整理好的
   * 事实。这个文件仍然只做判定——不会去台账里找标签，也不会读工具参数或正文。
   * 耗尽一律零发布：action 是 block、本批调用一条都不该发出去。
   */
  function exhausted(reason: string): TurnDecision {
    return withAllowlist({
      action: 'block',
      reason,
      allowedCalls: [],
      ...base,
      blocking: blockingMessage(pending, { completed: completedLabels, lastFailure }),
    });
  }

  // 1. 本回合已登记等待：分派必须为零。排在所有判据之前——等待生效于第一个
  //    可执行调用被发布或分派之前，所以报告与工具同批返回也走这里。
  if (state?.wait || state?.status === 'waiting') {
    return withAllowlist({ action: 'wait', reason: 'awaiting_choice', allowedCalls: [], ...base });
  }

  // 2. 会话上存在选择点：它就是这一回合的授权边界，优先于措辞与结构判据。
  if (pendingChoice) {
    // 2a. 用户还没回答：追问照常得到回答（正文照发），但一个调用也不许分派。
    if (!pendingChoice.selected) {
      const candidates = Object.values(pendingChoice.actions || {});
      return withAllowlist({
        action: 'wait',
        reason: 'pending_choice_unanswered',
        allowedCalls: [],
        choiceNote: [pendingActionsMessage(pendingChoice.actions),
          candidates.length ? '请选定一项（例如"我选 B"），我再执行。' :
            (pendingChoice.ambiguous ? '有多个候选动作，请先选定一项。' : '')].filter(Boolean)
          .join(String.fromCharCode(10, 10)),
        recordShown: callInputs.map((call) => ({ tool: call?.name, args: call?.input ?? {} })),
        ...base,
      });
    }
    // 2b. 已回答：只有落在所选选项上的动作才允许发布。
    if (!Array.isArray(pendingChoice.confirmed) || !pendingChoice.confirmed.length) {
      // 没有可验证的确认记录：要么没绑定过动作，要么"就执行这个动作"有歧义。
      return withAllowlist({
        action: 'wait',
        reason: pendingChoice.ambiguous ? 'choice_ambiguous' : 'no_binding',
        allowedCalls: [],
        choiceNote: [pendingActionsMessage(pendingChoice.actions),
          pendingChoice.ambiguous ? '有多个候选动作，请先选定一项（例如"我选 B"）。' : '',
          pendingActionMessage(callInputs, pendingChoice.selected)].filter(Boolean)
          .join(String.fromCharCode(10, 10)),
        recordShown: callInputs.map((call) => ({ tool: call?.name, args: call?.input ?? {} })),
        ...base,
      });
    }
    if (callTotal > 0) {
      // 先卸掉重放：同一个请求状态已经为这个选择点分派过一次，就不再分派。
      // 这条必须在"选项校验"之前，否则重放会把同一个已选步骤再执行一遍。
      if (requestKey && state?.dispatchedByRequest?.has(String(requestKey))) {
        return withAllowlist({ action: 'finish', reason: 'duplicate_request', allowedCalls: [], ...base });
      }
      const inputs: Array<{ name?: unknown; input?: unknown }> = callInputs.length
        ? callInputs
        : callNames.map((name) => ({ name }));
      // 逐个核验"这个调用是不是用户在选择点上批准的那一个动作"。
      const verdicts = inputs.map((call) => ({
        call,
        ...verifyChoiceAction(call, pendingChoice),
      }));
      const accepted = verdicts.findIndex((verdict) => verdict.ok);
      const rejected = accepted < 0 ? verdicts[0] : null;
      if (rejected) {
        // 没有可验证绑定 → 把待确认动作原样摆给用户；有绑定但对不上 → 说明不一致。
        return withAllowlist({
          action: 'wait',
          reason: 'choice_' + rejected.reason,
          allowedCalls: [],
          choiceNote: rejected.reason === 'no_binding'
            // 没有可验证绑定：把声明过的动作与上游刚提出的那个调用都摆出来，
            // 让用户看见到底要执行什么之后再决定是否确认。
            ? [pendingActionsMessage(pendingChoice.actions),
               pendingActionMessage(inputs, pendingChoice.selected)].filter(Boolean).join(String.fromCharCode(10, 10))
            : choiceMismatchMessage(String(pendingChoice.selected), pendingChoice.confirmed),
          ...base,
        });
      }
      // 每次单项确认只下发**一个**与记录完全匹配的调用。
      // 兜底签名只能来自 actionSignature：这里曾手写过一份拼接，口径与别处漂移过。
      const sigs = callSignatures.length
        ? callSignatures
        : inputs.map((call) => actionSignature(call));
      const chosenSig = sigs[accepted];
      // 2b·消费判断：四个身份成分全部对上，才算"这一条授权已经发布过"。
      //   - 会话范围 + 会话：记录与本选择点同属一个 conversationKey（会话键里已含 scope）；
      //   - 版本：选择点每迁移一次状态就 +1，于是换了一条新授权（新版本）之后旧记录
      //     不再命中——同一个参数不会被永久钉死；
      //   - 槽：按选项选中时是选项字母，确认待定动作时是那条动作的签名。这个口径必须与
      //     ledger.noteChoiceDispatch 的写侧一致：那边写、这边读，漂移就再也命中不了。
      // 判定不引台账（§4.9：只吃整理好的事实），所以按成分逐项比对，不再重复拼一次
      // 消费键的字符串格式。
      const slot = pendingChoice.selected === '__pending__'
        ? String(chosenSig)
        : String(pendingChoice.selected ?? '');
      const records = pendingChoice.consumed ? [...pendingChoice.consumed.values()] : [];
      const alreadyConsumed = records.some((record) => record
        && record.conversationKey === pendingChoice.conversationKey
        && record.choiceId === String(pendingChoice.choiceId ?? '')
        && record.version === pendingChoice.version
        && record.slot === slot);
      if (alreadyConsumed) {
        return withAllowlist({ action: 'finish', reason: 'duplicate_choice_action', allowedCalls: [], ...base });
      }
      // 本轮请求明确禁用了工具：即使选择点已经确认、上游也确实返回了匹配调用，
      // 这一轮仍然不能把调用交给客户端。等待与消费记录已在前面处理；这里是
      // `tool_choice:'none'` 的零发布边界，而不是一条可被确认绕过的新授权。
      if (toolChoiceNone) {
        return withAllowlist({ action: 'finish', reason: 'tool_choice_none', allowedCalls: [], ...base });
      }
      return withAllowlist({
        action: 'dispatch',
        reason: 'choice_selected',
        // 一条确认只放行**一条**调用：列表里只写一次，所以同批里重复的同一动作
        // 不会被发布两次（按次消费，不是 includes 放行所有副本）。
        allowedCalls: [String(chosenSig)],
        ...base,
      });
    }
    // 2c. 已回答但这一轮只有正文：正文交付即收尾，选择点留给下一次请求。
    return withAllowlist({ action: 'finish', reason: 'choice_answer_delivered', allowedCalls: [], ...base });
  }

  // 3. 模型显式声明本回合已交付：收尾。声明只能收窄，不能放行。
  //    与调用同批时两者冲突：不替用户执行一个模型同时说"做完了"的动作，也不假装
  //    没看见它（那就是措辞吞掉了真实调用）。扣留 + 说明，冲突留给用户判断。
  if (state?.status === 'done') {
    const candidates = candidateSignatures();
    const conflict = callTotal > 0;
    return withAllowlist({
      action: 'finish',
      reason: 'declared_final',
      allowedCalls: [],
      ...base,
      ...(conflict ? {
        choiceNote: '模型这一轮同时声明「已完成」并发出 '
          + String(callTotal) + ' 个工具调用：两者冲突，桥接一个都没有执行。'
          + (candidates.length ? '' : '（本批调用连签名都列不出来。）')
          + '如果这一步还需要做，请直接说明要做什么。',
      } : {}),
    });
  }

  // 3b. 普通长度截断：上游不是"说完了"，而是在输出上限处被硬切断了。
  //     这一轮既不是"还有待办"，也不是"残缺的工具信封"（后者由第 7 条处理），
  //     而是**正文本身就是半截的**。自动再采样只会把同一段半截内容重写一遍，还会
  //     把被截断那一轮里解析出来的调用当成有效发布（R7）。
  //     所以直接给终态：不续跑、零发布、对外保持 incomplete 并带上原终止原因。
  //     排在措辞与发布判据之前：截断是结构事实，措辞没有权力把它讲成"做完了"。
  if (String(finishReason) === 'length' && !envelopeTruncated) {
    return withAllowlist({
      action: 'finish',
      reason: 'max_output_tokens',
      allowedCalls: [],
      incompleteReason: 'max_output_tokens',
      ...base,
    });
  }

  // 4. 措辞跳线：只能否决**续跑**，永不放行，也**不得**吞掉上游真的发出的调用。
  //    这一条踩过：正文是"done"时 denies 命中，把 reasoning 通道里解析出来的
  //    function_call 一起清空了——措辞没有权力丢弃模型已经做出的动作。所以这里
  //    显式把本批全部候选交出去：动作名仍是 finish，区别在闸门理由。
  if (denyPhrase) {
    return withAllowlist({
      action: 'finish',
      reason: toolChoiceNone ? 'tool_choice_none' : 'denied_tripwire',
      allowedCalls: toolChoiceNone ? [] : candidateSignatures(),
      ...base,
    });
  }

  // 5. 有可执行调用。
  if (callTotal > 0) {
    // 5a. 同一个请求状态只分派一次。断线重连、客户端重试、以及验收里的"重放同一
    //     请求体"都会带着同一个观测键回来：再分派一次就是把已经做过的事做第二遍。
    if (requestKey && state?.dispatchedByRequest?.has(String(requestKey))) {
      return withAllowlist({ action: 'finish', reason: 'duplicate_request', allowedCalls: [], ...base });
    }
    // 5b. 用户已经选过、这一个选择步骤刚被分派过：重放不得再执行。
    if (
      state
      && state.chosen.size > 0
      && callSignatures.length > 0
      && callSignatures.every((sig) => state.dispatchedActions.has(String(sig)))
    ) {
      return withAllowlist({ action: 'finish', reason: 'duplicate_chosen_step', allowedCalls: [], ...base });
    }
    // 5c. 用户留下了决定权，而本回合的那一步已经执行过：候选步骤必须等真实选择。
    // 保持迁移前的并集语义：拆开之前这里判的是"签名 ∪ call_id 非空"，拆开之后
    // 必须显式写成两边的或，少一项就会让 choiceGate 多放行一步。
    if (
      state?.choiceGate
      && (state.dispatchedActions.size > 0 || state.dispatchedCallIds.size > 0)
      && !state.chosen.size
    ) {
      return withAllowlist({ action: 'wait', reason: 'choice_gate_budget_spent', allowedCalls: [], ...base });
    }
    // 5d. 每步救援上限：这一步的发布次数已经用完，再发一次就是同一动作的第 3 次尝试。
    //     判据只读 stepAttempts（发布计数），不看回执分类——纯文本回执会被判成 received，
    //     那时只有"这一步试过几次"这个事实还挡得住重复发布（REPAIR-PLAN:25）。
    if (stepPublishExhausted) return exhausted('step_rescue_exhausted');
    // 5e. tool_choice:'none'：调用方明确要求本批零工具调用。去重、等待和耗尽判据
    //     是安全收窄，已经先执行；这里必须把正常发布路径截在发布之前。否则仅靠
    //     编码层过滤会让判定契约本身仍声称这批调用可发布，换一个消费者就会越权。
    if (toolChoiceNone) {
      return withAllowlist({ action: 'finish', reason: 'tool_choice_none', allowedCalls: [], ...base });
    }
    // 5e. 正常发布：本批通过校验的调用就是列表本身（重复的按次数保留，发布也按次）。
    return withAllowlist({
      action: 'dispatch',
      reason: 'has_calls',
      allowedCalls: candidateSignatures(),
      ...base,
    });
  }

  // 6. 零调用。用户留下了决定权且已交付报告：进入等待，不再要求上游补一轮。
  if (state && state.choiceGate && state.delivered) {
    return withAllowlist({ action: 'wait', reason: 'choice_gate_after_delivery', allowedCalls: [], ...base });
  }

  // 7. 信封被截断：模型把工具调用标记写进正文却没写完。这是"话没说完"的
  //    最强结构证据，不依赖任何措辞或回合声明——半截参数既不可执行，交还客户端
  //    也只会让用户看到一段断句。允许一次有界续跑；对外仍报 length/incomplete。
  //    必须排在兼容模式之前：截断本身就是"这一轮没说完"的证据，不需要额外的回合状态。
  //    tool_choice:'none' 时这条也要收住：残缺信封再续一轮同样是"自动再采样"，
  //    调用方已经说过本回合不用工具，桥接不能靠重采样把一次授予之外的轮次补回来（R6）。
  if (envelopeTruncated && !toolChoiceNone && toolsDeclared && rescueEnabled && !autoRoundsExhausted
    && (state?.noProgress ?? Number.POSITIVE_INFINITY) <= maxNoProgress) {
    return withAllowlist({ action: 'continue', reason: 'envelope_truncated', allowedCalls: [], ...base });
  }

  // 8. 零调用且没有可信状态：兼容模式，忠实单次转发，不追加任何授权。
  if (!state || (!state.steps.length && !hadToolProgress)) {
    return withAllowlist({ action: 'compat', reason: 'no_turn_state', allowedCalls: [], ...base });
  }

  // 9. 声明过的待办已经全部执行完：收尾。不能再因为"本回合有工具历史"去续跑——
  //    那会把一次完整交付拖进无进展预算，最后给用户贴一段假的"尚未完成"。
  if (state.steps.length > 0 && !pending.length) {
    return withAllowlist({ action: 'finish', reason: 'steps_completed', allowedCalls: [], ...base });
  }

  // 10. 已授权且仍有待办（声明步骤，或本回合已有工具往返但没做完）：同回合继续。
  //    应急开关关掉的只是"救援续跑"，等待与去重属于安全，不受它影响。
  //    同理受 tool_choice:'none' 约束：这里有工具往返也只是历史事实，不是这一次的授权。
  if (
    (pending.length || hadToolProgress)
    && !toolChoiceNone
    && toolsDeclared
    && rescueEnabled
    && !autoRoundsExhausted
    && !stepPublishExhausted
    && (state?.noProgress ?? Number.POSITIVE_INFINITY) <= maxNoProgress
  ) {
    return withAllowlist({ action: 'continue', reason: 'pending_steps', allowedCalls: [], ...base });
  }

  // 10b. tool_choice:'none'：调用方这一轮明确不许用工具，桥接就到此为止。
  //      上面两条 continue 已经被挡住，这里再挡住"耗尽"那条路——它会给客户端交
  //      一次 end_turn:false 的宽限，等于把同一次自动推进换到客户端去发（R6）。
  //      等待、去重、扣留在前面几条里照旧生效：它们只收窄，与本条无关。
  if (toolChoiceNone) {
    return withAllowlist({ action: 'finish', reason: 'tool_choice_none', allowedCalls: [], ...base });
  }

  // 10. 预算耗尽。交付耗尽说明要有理由，四条各自对应一种"确实停在这里"的事实：
  //     - 这一步的发布次数用完：同一动作已经被重复试过，不做第 3 次；
  //     - 自动推进轮数用完：桥接替用户多要的轮数到顶（MAX_AUTO_ROUNDS）；
  //     - 模型明确声明还有待办步骤：确实有已知的活儿没干完；
  //     - 本回合出现过重复发布：模型在原地转（R1 的"同一签名换一批回执 ID"）。
  //     若只是本回合有工具往返、模型没声明任何待办、也没有任何重复发布，它很可能已经
  //     做完了——那时再贴一段"尚未完成"就是误伤。按忠实收尾处理（第 11 条），代价只是
  //     多花了一轮采样。
  if (stepPublishExhausted) return exhausted('step_rescue_exhausted');
  if (autoRoundsExhausted) return exhausted('auto_rounds_exhausted');
  if (pending.length || repeatPublish) return exhausted('no_progress_exhausted');

  // 11. 没有待办：本轮交付完成。
  return withAllowlist({ action: 'finish', reason: 'no_pending_steps', allowedCalls: [], ...base });
}
