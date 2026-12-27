/**
 * 回合台账：桥接自己持有「当前用户回合」的状态。
 *
 * 为什么需要这一层：在它之前，"有文字、零调用"这一种上游结尾只有一个判据——
 * 末句措辞（continuation-retry 的 ANNOUNCE/AWAIT 词表）加结构事实
 * （prevRole==='tool' 或输出字节数）。这两个判据分不开下面两个**上游帧完全相同**
 * 的场景：
 *   A. 用户授权「读完两份样本并比较」，读完第一份，报「现在读取第二份」就停；
 *   B. 用户规定「先读一份，列出 A/B，等我选」，交付报告后停下等选择。
 * 实测（scripts/replay-turn-boundary.mjs，10/10）：两者都命中 probe 分支，B 因此
 * 在用户选择前就执行了真实工具；只把 B 的末句改成问号，同一个上游帧立刻不续跑。
 * 措辞不是状态，句子标点不能决定"能不能执行"。
 *
 * 权限只来自用户授予；模型声明只能补充待办或提出等待点；模型措辞只能否决。
 */

import { actionSignature, canonical } from './action-signature.ts';
import {
  MAX_AUTO_ROUNDS,
  chargeObservation,
  nextPublishStepId,
} from './budget.ts';
import { confirmsPendingAction, deriveUserGrant, parseChoiceReply } from './choice.ts';
import type {
  BindResponseInput,
  BindResponseOutcome,
  ChoiceActions,
  ChoiceConsumption,
  ChoicePoint,
  DispatchRecord,
  ReceiptKind,
  ResponseBinding,
  RoundObservation,
  TurnState,
} from './types.ts';

/**
 * 一次真正下发的调用：签名定位动作身份，call_id 定位它能对应上哪一条回执。
 *
 * 两种身份各就各位（§4.11）：签名进 dispatchedActions，call_id 进 dispatchRecords。
 * 只给签名（兼容形态）时动作去重照旧，但没有可匹配的回执——那一次发布不会被任何
 * 回执认领，方向是更严，不是更松。
 */
export type PublishedCall = string | { signature?: string; callId?: string | null };

/**
 * 选择点查找的会话键输入：一个会话键，或"本次会话 + 继承来的父会话"。
 *
 * 为什么允许复数：客户端两种传输方式都对同一件事负责——完整历史，或
 * previous_response_id + 只带新一句话的增量 input。后者的输入首句就是那句追问，
 * 算出来的会话键与首轮不同；只认一个键，同一个等待点在两种传输下就有两种行为（R4）。
 *
 * 顺序即优先级：本次会话在前，继承来的父会话在后。读写都先落在第一个真的有选择点的
 * 会话上，因此"用户选中了 A"这种状态迁移写进的是那个等待点真正所在的会话。
 */
export type ConversationKeys = string | null | undefined
  | ReadonlyArray<string | null | undefined>;

export interface TurnLedger {
  read(key: string | null | undefined): TurnState | null;

  registerChoice(
    conversationKey: string | null | undefined,
    wait?: { choiceId?: string; options?: string[]; actions?: ChoiceActions },
  ): void;

  observeConversation(
    conversationKeys: ConversationKeys,
    info?: { userText?: string; userIndex?: number },
  ): ChoicePoint | null;

  recordShownPending(
    conversationKeys: ConversationKeys,
    actions?: Array<{ tool?: unknown; args?: unknown }>,
  ): void;

  noteChoiceDispatch(conversationKeys: ConversationKeys, signatures?: string[]): void;

  readChoice(conversationKeys: ConversationKeys): ChoicePoint | null;

  clearChoice(conversationKeys: ConversationKeys): void;

  observe(key: string | null | undefined, observation?: RoundObservation): TurnState | null;

  bindResponse(input: BindResponseInput): BindResponseOutcome;

  turnOfResponse(
    responseId: string | null | undefined,
    options?: { scope?: string },
  ): { key: string; conversationKey?: string | null; userText: string; userIndex: number } | null;

  /**
   * 只读地取一条绑定所属的会话键（增量请求继承未决选择点用）。
   *
   * 与 turnOfResponse 共用同一处会话范围比较：不同 scope 的父绑定一个字都不提供，
   * 否则另一个会话拿着抄来的 response id 就能看见本会话的选择点。这里不改写父绑定。
   */
  conversationOfResponse(
    responseId: string | null | undefined,
    options?: { scope?: string },
  ): string | null;

  /** 只读地看一条绑定（同样先查过期）：给验收与排障用，不参与判定。 */
  readResponse(responseId: string | null | undefined): ResponseBinding | null;

  /**
   * 交出一次"客户端原地再来一轮"的宽限。
   *
   * 宽限**也消耗回合预算**（REPAIR-PLAN:43）：它只是把"要不要重试"的决定交给客户端，
   * 不是给回合补一次额度。所以发完宽限之后，下一次自动推进（内部救援或再一次宽限）
   * 必须没有额度。
   */
  noteGrace(key: string | null | undefined): void;

  /** 记一轮**桥接自己发起**的自动推进（内部救援续跑）。MAX_AUTO_ROUNDS 读的就是它。 */
  noteAutoRound(key: string | null | undefined): void;

  noteDispatch(
    key: string | null | undefined,
    info?: {
      /** 兼容形态：只有动作签名，没有 call_id（不写分派记录）。 */
      signatures?: string[];
      /** 新形态：签名 + call_id，写分派记录。 */
      calls?: PublishedCall[];
      chosen?: string[];
      requestKey?: string | null;
    },
  ): void;

  noteBlocked(key: string | null | undefined, reason: string): void;

  readonly maxNoProgress: number;

  /** 跨请求的自动推进轮数上限（当前是实验值 8，见 budget.ts）。 */
  readonly maxAutoRounds: number;

  clear(): void;

  readonly size: number;
}

/**
 * 消费键：会话范围 + 会话 + 选择点版本 + 授权槽。
 *
 * 前两项由 conversationKey 一项承载——identity.ts 的会话键本身就是
 * `scope \0 firstUserText` 的哈希，会话范围已经在里面。后两项才是"哪一条授权"。
 * 字段顺序固定、槽位放最后（槽里是动作签名，可能含分隔符），因此拼接不会让两个
 * 不同的身份元组撞成同一个键。
 */
function consumptionKey(conversationKey: string, version: number, slot: string): string {
  return `${conversationKey}|v${version}|${slot}`;
}

/**
 * 会话键归一：去空、去重、保持给出顺序（顺序就是查找优先级）。
 *
 * 去空是必需的：没有输入文本、也没有可继承的父会话时两个键都是空，归一成空数组之后
 * 后续判断只有"没找到"一条路径，不必再为每个调用点各写一次空值分支。
 */
function conversationList(keys: ConversationKeys): string[] {
  const raw: ReadonlyArray<string | null | undefined> = Array.isArray(keys) ? keys : [keys];
  const out: string[] = [];
  for (const item of raw) {
    const key = typeof item === 'string' ? item.trim() : '';
    if (!key || out.includes(key)) continue;
    out.push(key);
  }
  return out;
}

/**
 * 这一次发布消耗的是哪一个授权槽。
 *
 * - 按选项选中：槽是选项字母（用户批准的是"B"这个选项，不是一个动作字节串）；
 * - 确认待定动作：槽是那条动作的签名（用户批准的就是那一个具体调用）。
 *
 * 与 decision.ts 2b 里的同一口径必须一致：那边读、这边写，两侧漂移就再也命中不了。
 */
function choiceSlot(choice: ChoicePoint, published: string): string {
  if (choice.selected === '__pending__') return String(published ?? '');
  return String(choice.selected ?? '');
}

/**
 * 把 { tool, args } 形状的动作换成动作签名。
 *
 * choice.confirmed / pendingShown / 展示动作都是 { tool, args }，而 actionSignature 要
 * { name, input }：这个转换只能有一处。散着写三份就必然漂移，而漂移的后果是"同一个
 * 动作"在一处算相同、在另一处算不同（去重失效或误拦）。
 */
function choiceActionSignature(action: { tool?: unknown; args?: unknown } | null | undefined): string {
  return actionSignature({ name: action?.tool, input: action?.args || {} });
}

/**
 * 这次确认指的还是不是上一次确认的那一个动作。
 *
 * "已确认过恰好一个动作、且与这次候选语义相同"才算同一个——多个候选本来就有歧义，
 * 不能拿它当"同一个授权"。
 */
function sameAuthorizedAction(
  choice: ChoicePoint,
  next: { tool?: unknown; args?: unknown } | null | undefined,
): boolean {
  const confirmed = Array.isArray(choice.confirmed) ? choice.confirmed : [];
  if (confirmed.length !== 1) return false;
  return choiceActionSignature(confirmed[0]) === choiceActionSignature(next);
}

/**
 * 一条 response 的台账记录：绑定投影 + 它所属的会话键。
 *
 * 为什么绑定投影恰好六个字段、会话键分开放：绑定投影是兼容面
 * （test/api/turn-identity-binding 把它的字段集钉死），而"这条 response 属于哪个
 * 会话"必须与绑定同时落盘——它没有别的来源（回合键不是会话键，增量输入首句的哈希
 * 更不是）。两者共用同一个 Map 与同一条 prune 规则，不会各自漂移。
 *
 * 四件事（AGENTS.md §4.12）：
 * 1. 初始化值：绑定时写入。调用方给本次回合的会话键；带 previous_response_id 且父
 *    绑定在**同一个会话范围**内时，写父绑定所属的那个会话键——客户端说"我继续的是
 *    这条 response"时，会话身份以父绑定为准，输入首句哈希只是它的一种推导。
 *    拿不到任何一个会话键时为 null。
 * 2. 更新时机：只写一次，与 responseId 的首次绑定同时落定；同一 responseId 的重放
 *    保留首次值（与 turnKey / scope 同一条不可覆盖规则）。
 * 3. 过期/清理规则：与绑定完全同寿——boundAt 超过 ttl，或它指向的回合已不在台账里，
 *    prune 时整条删除；clear() 一并清空，不做单条淘汰。
 * 4. 恢复语义：不持久化。进程重启后记录为空 → 没有可继承的会话键，增量请求退回
 *    "只看本次会话键"的严口径：缺失只会让未决选择点看不见，不会把别的会话的选择点
 *    拉进来。
 */
interface ResponseRecord {
  binding: ResponseBinding;
  conversationKey: string | null;
}

/**
 * 创建一份内存台账。
 *
 * 只存结构化状态：授予范围、步骤、等待点、分派计数、无进展预算。
 * 正文与推理不入台账——判定不需要，且可能含用户数据。
 */
export function createTurnLedger({
  now = Date.now,
  ttlMs = 30 * 60 * 1000,
  maxNoProgress = 1,
  maxAutoRounds = MAX_AUTO_ROUNDS,
}: {
  now?: () => number;
  ttlMs?: number;
  maxNoProgress?: number;
  /**
   * 只在需要验证"上限命中会收敛"时下调；生产默认就是 MAX_AUTO_ROUNDS（8）。
   * 不给它另设一套生产取值——上限只有一个来源。
   */
  maxAutoRounds?: number;
} = {}): TurnLedger {
  const turns = new Map<string, TurnState>();
  // response id → 绑定记录，供 previous_response_id 模式接回同一回合。记录里带
  // 会话范围与父版本：只存 turnKey 时既查不了过期，也比不了范围。
  const responses = new Map<string, ResponseRecord>();
  // 会话 → 选择点。选择点必须活得比"一条用户消息"长：用户会先追问，再作答。
  const conversations = new Map<string, ChoicePoint>();

  /**
   * 在给定的会话键里找第一个真的有选择点的会话。
   *
   * 只查一处、只写一处：读写都走它，选择点的可见范围因此在这个文件里只有一个定义，
   * 控制器不必（也不许）再手写一份"先看本次会话、再看父会话"的判断。
   */
  function choiceEntry(keys: ConversationKeys): { key: string; choice: ChoicePoint } | null {
    for (const key of conversationList(keys)) {
      const choice = conversations.get(key);
      if (choice) return { key, choice };
    }
    return null;
  }

  function prune(): void {
    const at = now();
    for (const [key, state] of turns) {
      if (at - state.updatedAt > ttlMs) turns.delete(key);
    }
    // 绑定索引必须有同样的寿终：只清回合不清索引，索引会无界增长，而且过期之后
    // 仍能被 previous_response_id 反查回来——那等于授权没有过期。回合先被删掉
    // 的绑定也无用（反查到的回合不存在），一并清掉，让两张表真正一起收敛。
    // 会话键就记在同一条记录里，所以它随绑定一起消失——不存在"绑定没了、会话键还在"的
    // 中间态（那会让过期绑定继续把选择点借给增量请求）。
    for (const [responseId, record] of responses) {
      if (at - record.binding.boundAt > ttlMs || !turns.has(record.binding.turnKey)) {
        responses.delete(responseId);
      }
    }
    // 选择点同样必须有寿终：否则一次没被回答的等待会一直挡着同一会话里的后续工作，
    // 而且会话表会无界增长。过期即解除等待，回到"没有可信状态"的兼容语义。
    for (const [key, choice] of conversations) {
      if (at - choice.openedAt > ttlMs) conversations.delete(key);
    }
  }

  /**
   * 按 response id 取绑定，并施加**严格对称**的会话范围比较。
   *
   * 这是范围比较的唯一实现：turnOfResponse 与会话键继承都走它，两处判据不会各自漂移。
   * 三种情形分开（S1a）：
   * 1) 两边都空：合法兼容——没有会话头的客户端也能靠 previous_response_id 续跑；
   * 2) 带范围绑定的记录不接受空范围请求：抄到 response id 的人只要省掉会话头就能接回
   *    别人的回合，而"HTTP 无会话头"恰恰是最容易构造的形态；
   * 3) 空范围绑定的记录也不接受带范围请求：请求突然宣称会话身份时不认旧绑定，退回
   *    兼容路径，而不是猜它是不是同一个会话。
   */
  function scopedRecord(
    responseId: string | null | undefined,
    scope: string,
  ): ResponseRecord | null {
    if (!responseId) return null;
    prune();
    const record = responses.get(String(responseId));
    if (!record) return null;
    if (record.binding.scope !== String(scope)) return null;
    return record;
  }

  /**
   * 记一次提交：版本 +1 并刷新存活时间。
   *
   * 只有写状态的入口能调它；read / decide / readChoice 这些只读路径不许改版本。
   */
  function commit(state: TurnState): void {
    state.version += 1;
    state.updatedAt = now();
  }

  const ledger: TurnLedger = {
    read(key) {
      if (!key) return null;
      prune();
      const state = turns.get(key);
      return state
        ? {
          ...state,
          // 两份身份各拷一份：就地改副本的 Set 不得回写台账（动作签名 / 调用 ID
          // 是两种事实，拷贝也必须各自独立）。
          dispatchedActions: new Set(state.dispatchedActions),
          dispatchedCallIds: new Set(state.dispatchedCallIds),
          chosen: new Set(state.chosen),
          progressCredited: new Set(state.progressCredited),
          dispatchedByRequest: new Map(state.dispatchedByRequest),
          // 三张新表同样是身份来源：就地改副本必须改不动台账，否则一次只读判定就能把
          // "哪一步、第几次"写脏。
          dispatchRecords: new Map(state.dispatchRecords),
          stepAttempts: new Map(state.stepAttempts),
          receiptKinds: new Map(state.receiptKinds),
          // lastFailure / lastObservation 是两条**引用型**事实：就地改副本同样不得回写台账。
          lastFailure: state.lastFailure ? { ...state.lastFailure } : null,
          lastObservation: { ...state.lastObservation },
        }
        : null;
    },

    /**
     * 登记一个选择点（模型 propose、宿主登记）。
     *
     * 挂在会话上而不是回合上：用户会先追问几次再作答，而追问会开新回合。
     *
     * 替换规则（这是"同一参数被永久拦住"在确认路径上的解法）：
     * - **未消费**（consumed 为空）：一律不覆盖。等待一旦落盘，模型无权撤掉一个还等着
     *   用户回答的等待点——覆盖它等于把用户还没答的问题偷偷换成另一个问题，而授权
     *   边界的唯一来源是用户，不是模型。
     * - **已消费**：允许登记新的授权。旧消费记录随旧选择点一起丢掉、新选择点从
     *   version 0 重新起算，否则一条已经被回答过的等待会永久占住这个会话，同一参数
     *   再也开不出新选择点。
     */
    registerChoice(conversationKey, wait = {}) {
      if (!conversationKey) return;
      const existing = conversations.get(conversationKey);
      if (existing && existing.consumed.size === 0) return;
      const { choiceId, options = [], actions = {} } = wait;
      conversations.set(conversationKey, {
        // 会话键记在自己身上：消费记录的"范围 + 会话"两项、以及判定侧的成分比对都读它。
        conversationKey,
        choiceId: choiceId as string,
        options: options.map((option) => String(option).trim()).filter(Boolean),
        // 动作绑定：{ 选项: { tool, args } }。选项字母本身不是授权。
        actions: actions && typeof actions === 'object' ? actions : {},
        // 已经展示给用户、等待被选中的具体动作；下发只认这里面的记录。
        confirmed: [],
        // 桥接临时展示过的动作（没有预先绑定那些）。展示即登记，下一条确认才能绑上。
        pendingShown: [],
        // 新授权从 0 起算；上一次授权的消费记录不搬过来，否则新授权会被旧记录拦住。
        version: 0,
        consumed: new Map<string, ChoiceConsumption>(),
        selected: null,
        selectedAtUserIndex: -1,
        openedAt: now(),
      });
    },

    /**
     * 观察一条新的用户消息与选择点的关系。
     *
     * - 未选中：这条消息若明确选了某个选项 → 记为选中；否则保留等待（用户只是追问）。
     * - 已选中：这条消息不再改选中项。选择点靠 ttl 过期，不靠"用户又说了一句"作废——
     *   作废会把一条已经发布过的授权连带丢掉，而发布历史只能由消费记录回答。
     */
    observeConversation(conversationKeys, { userText = '', userIndex = -1 } = {}) {
      const choice = choiceEntry(conversationKeys)?.choice || null;
      if (!choice) return null;
      // 追问、上游给错动作都不解除选择点：只有明确的选中/确认才会写入。
      // 过期由 ttl 负责，不靠"用户又说了一句"来清空。
      const selected = parseChoiceReply(userText, choice.options);
      if (selected) {
        // 选中是一次状态迁移：版本 +1，此前版本的消费记录随之失配——新的一条授权
        // 因此可以再发布。反过来，"同一句话原样重放"不改变状态就不涨版本，重放必须
        // 仍然命中旧记录；在重放上涨版本等于让去重自己作废。
        if (choice.selected !== selected) choice.version += 1;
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
          const next = unique[0];
          // 迁移的条件是**被授权的那一个动作真的变了**，不是"用户换了个说法"。
          // 已经选中选项 A（槽 = 'A'）之后再听到"就执行这个动作"，而它指的仍是同一个
          // 动作时，改口径（字母 → 签名）或涨版本都会把上一条消费记录当场作废：同一个
          // 授权于是能再发布一次，同一件事被执行两遍。动作没变就什么都不动——判定侧
          // 算出的槽仍是 'A'、版本仍是消费时那一个，命中旧记录。
          if (!sameAuthorizedAction(choice, next)) {
            // 授权对象真的换了（含从"没有绑定"确认到某条展示过的动作）：这才是一次迁移。
            choice.version += 1;
            choice.selected = '__pending__';
            choice.confirmed = [next];
            choice.selectedAtUserIndex = Number(userIndex);
          }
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
    recordShownPending(conversationKeys, actions = []) {
      const choice = choiceEntry(conversationKeys)?.choice || null;
      if (!choice) return;
      // 去重键必须与 decision / 发布检查同一口径：一律走 actionSignature（同一处转换）。
      const seen = new Set(choice.pendingShown.map((action) => choiceActionSignature(action)));
      for (const action of actions) {
        const tool = String(action?.tool ?? '').trim();
        if (!tool) continue;
        const key = choiceActionSignature({ tool, args: action.args });
        if (seen.has(key)) continue;
        seen.add(key);
        choice.pendingShown.push({ tool, args: (action.args || {}) as Record<string, unknown> });
      }
    },

    /**
     * 记下一次选择点消费：**这一条授权**已经发布过，同一个动作不许再发第二次。
     *
     * 只接受真的消耗了一条授权的调用：没有选中项时什么都不写。否则一次普通分派
     * 就会把一个还等着用户回答的等待点标成"已消费"，模型随即可以把它替换掉——
     * 那等于让模型自己解除等待。
     */
    noteChoiceDispatch(conversationKeys, signatures = []) {
      // 消费写进等待点真正所在的那个会话（可能是继承来的父会话），否则记录会落在
      // 一个没人在等的空会话上，去重当场失效。
      const choice = choiceEntry(conversationKeys)?.choice || null;
      if (!choice) return;
      // 一次确认只对应一个调用（decision 的 allowedCalls 在这种分支上恰好一条，
      // keepSignatures 只是它的派生投影），所以取第一条签名定槽就够了；对选项选中
      // 而言槽与签名无关，多写只会撞同一个键。
      const slot = choiceSlot(choice, String(signatures[0] ?? ''));
      if (!slot) return;
      // 消费本身也是一次状态迁移：先涨版本，记录里写的必须是**涨过之后**的版本，
      // 重放时读到的版本才与它相等。换一条授权时版本必然不同，旧记录自然失配。
      choice.version += 1;
      const key = consumptionKey(choice.conversationKey, choice.version, slot);
      const at = now();
      const existing = choice.consumed.get(key);
      if (existing) {
        existing.at = at;
        return;
      }
      choice.consumed.set(key, {
        conversationKey: choice.conversationKey,
        choiceId: String(choice.choiceId ?? ''),
        version: choice.version,
        slot,
        at,
      });
    },

    /** 读会话上的选择点（不改状态）；给多个键时按顺序取第一个命中。 */
    readChoice(conversationKeys) {
      prune();
      return choiceEntry(conversationKeys)?.choice || null;
    },

    clearChoice(conversationKeys) {
      for (const key of conversationList(conversationKeys)) conversations.delete(key);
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
      receipts = [],
      content = '',
      inputItemCount = 0,
    } = {}) {
      if (!key) return null;
      prune();
      let state = turns.get(key);
      const created = !state;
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
          progressCredited: new Set<string>(),
          // 已经有几个待办步骤真的被执行过（按顺序推进）。步骤的 done 由它派生，
          // 不由模型反复重发的声明决定——声明只能"还有待办"，不能撤回已完成。
          stepsDone: 0,
          // 上一次消耗预算的观测键（输入项数 + 结果数）。同一个键再次出现说明
          // 这是同一请求的重复观测、或同一结果的重放：既不增加进展，也不再扣预算。
          budgetKey: null,
          // 本次请求（同一个观测键）已经分派过的签名：同一请求永远不分派两次。
          dispatchedByRequest: new Map<string, string[]>(),
          // 动作身份与调用身份分开存（§4.11）：既有往返带来的是 call_id，只进
          // dispatchedCallIds；桥接分派的签名由 noteDispatch 写进 dispatchedActions。
          dispatchedActions: new Set<string>(),
          dispatchedCallIds: new Set(Object.values(completedIds)),
          // 历史回执不进分派记录：它回答的是"桥接自己发布过哪一次调用"，而 completedIds
          // 是客户端的事实。播种进这里就等于把匹配判据改成恒真（无限续杯的来源）。
          dispatchRecords: new Map<string, DispatchRecord>(),
          stepAttempts: new Map<string, number>(),
          // 建立回合这一次不猜任何回执的形状：分类只由随后观测的 receipts 写入。
          receiptKinds: new Map<string, ReceiptKind>(),
          // 还没有回执，也没有重复发布；自动推进轮数从 0 起算（见 types.ts 的四项说明）。
          lastFailure: null,
          repeatedPublishes: 0,
          autoRounds: 0,
          lastObservation: { receiptMatched: 0, progressVerified: 0 },
          chosen: new Set<string>(),
          updatedAt: now(),
          // 新回合从 0 起算；建立它的这一次 observe 只写初值（见 types.ts 的四项说明）。
          version: 0,
        };
        turns.set(key, state);
      }
      // 创建之后固定引用，闭包（steps.map）里也能保持非空类型。
      const current: TurnState = state;
      // 建立回合的这一次只写初值；其后每次观测都是一次提交（版本 +1）。
      if (created) current.updatedAt = now();
      else commit(current);
      for (const id of completedIds) current.dispatchedCallIds.add(id);
      // 回执分类必须在 chargeObservation 之前落定：进展判据在 budget 里按 state 读它，
      // 顺序反了就会用上一份回执的分类去判这一份（重放时尤其明显）。
      for (const receipt of receipts) {
        // 缺 call_id 的回执连身份都没有：不写表（写进去只会让"未知"冒充一条事实）。
        if (!receipt?.callId) continue;
        const callId = String(receipt.callId);
        current.receiptKinds.set(callId, receipt.kind);
        // "最后失败"只认能归属到桥接自己发布的那一条：归属不明的失败说不清是哪一步，
        // 写进耗尽说明就是把一个猜出来的原因讲给用户听。工具名与步骤 id 两点之外一个
        // 字段都不留——参数与正文会随这段文字进终态正文。
        const record = receipt.kind === 'failed' ? current.dispatchRecords.get(callId) : null;
        if (record) {
          current.lastFailure = { tool: String(receipt.tool ?? ''), stepId: record.stepId ?? '' };
        }
      }

      if (declaration) {
        if (declaration.steps.length) {
          // 步骤身份的稳定规则：**按位置**沿用首次登记的 id。
          //
          // 模型每一轮都会把清单重发一遍，措辞会被细化，它给的 id 也可能每轮不同。
          // 直接采信模型本轮的 id，"这一步"的身份就跟着换，跨轮比较（这一步做完
          // 没有、进展记在哪一步）立刻失去共同坐标——位置是这张清单唯一稳定的坐标。
          // 所以：index 落在上一张清单范围内的位置，id 一律沿用首次登记的值；label 允许
          // 更新（同一位置的说法被细化是正常的）；只有新出现的位置才采用本轮给的 id。
          //   - 清单变短：保留的前 N 个位置仍对上原来那 N 步，多出来的尾部随清单消失，
          //     旧 id 不搬到别的位置上；
          //   - 清单变长：新增的尾部位置在本轮首次登记，采用模型本轮的 id；
          //   - 中间插入：插入位置起整体顺移，各位置沿用自己位置的旧 id（即"该位置的
          //     步骤换了内容"）。这是刻意的取舍：位置稳定优先于支持就地插入。
          const previous = current.steps;
          current.steps = declaration.steps.map((step, index) => ({
            id: index < previous.length ? previous[index].id : step.id,
            label: step.label,
            // 位置在 stepsDone 之前的一律算完成：模型下一轮很可能把整张清单
            // 原样重发一遍，不能让"重发"把已经做完的步骤又变回待办。
            done: step.done || index < current.stepsDone,
          }));
        }
        if (declaration.state === 'wait' && declaration.wait && !current.wait) {
          current.wait = {
            choiceId: declaration.wait.choiceId,
            options: declaration.wait.options,
            userText,
            since: now(),
          };
          current.status = 'waiting';
        } else if (declaration.state === 'final' && !current.wait) {
          current.status = 'done';
        }
      }

      const text = String(content ?? '').trim();
      // 「交付」= 这一回合里模型给出过正文。等待场景里它是"报告已发出"的事实，
      // 与措辞无关：任何正文都算交付，是否进入等待由 choiceGate 决定。
      if (text) current.delivered = true;

      // 无进展预算：计数单位是观测键，不是"上游又回了一轮"（见 budget.ts）。
      chargeObservation(current, { inputItemCount, completedIds });
      return ledger.read(key);
    },

    /**
     * previous_response_id 模式：把一条 response 绑到某个回合上。
     *
     * 首次绑定不可覆盖：同一个 responseId 已经绑在别的回合或别的会话上时保留首次
     * 值，并返回被拒信号。后写覆盖会让一条旧 response 改指向新回合，把上一个回合
     * 的授权范围直接搬给新回合——而这条索引是 previous_response_id 唯一的凭据。
     * 父版本由台账自己按 parentId 反查，调用方只给结构性事实。
     */
    bindResponse({ responseId, turnKey, scope = '', parentId = null, conversationKey = null } = {}) {
      if (!responseId || !turnKey) return { accepted: false, rejected: 'invalid', binding: null };
      // 先清过期：过期的那条不算"首次值"，否则同一 responseId 永远绑不上新回合。
      prune();
      const id = String(responseId);
      const nextScope = String(scope ?? '');
      const existing = responses.get(id);
      if (existing) {
        const same = existing.binding.turnKey === String(turnKey)
          && existing.binding.scope === nextScope;
        // 同值重放不改 boundAt：boundAt 记的是"首次绑定"这个事实，不是最近一次写。
        return {
          accepted: same,
          rejected: same ? null : 'conflict',
          binding: { ...existing.binding },
        };
      }
      const parentRecord = parentId ? responses.get(String(parentId)) : null;
      const parentState = parentRecord ? turns.get(parentRecord.binding.turnKey) : null;
      const record: ResponseRecord = {
        binding: {
          responseId: id,
          turnKey: String(turnKey),
          scope: nextScope,
          parentId: parentId ? String(parentId) : null,
          // 父为空、父反查不到、或父回合已经过期：一律记 null，不猜一个版本出来。
          parentVersion: parentState ? parentState.version : null,
          boundAt: now(),
        },
        // 会话键由调用方给出（本次回合的会话键，或继承来的父会话键）；没有就是 null，
        // 之后这条绑定不向任何增量请求提供会话键——方向更严，不放宽。
        conversationKey: conversationKey ? String(conversationKey) : null,
      };
      responses.set(id, record);
      return { accepted: true, rejected: null, binding: { ...record.binding } };
    },

    /**
     * 由 previous_response_id 反查回合（input 里只有增量时使用）。
     *
     * 先查过期（prune 已经删掉过期的绑定），再比会话范围：范围不匹配就返回 null，
     * 不删记录也不猜替代判据。少这一步，另一个会话拿着抄来的 response id 就能接回
     * 原回合，把上一个会话的授权继承过去。
     */
    turnOfResponse(responseId, { scope = '' } = {}) {
      const record = scopedRecord(responseId, scope);
      if (!record) return null;
      // 绑定还在但回合已经不在了（进程重启后重建、或回合先过期）：同样不恢复。
      const state = turns.get(record.binding.turnKey);
      if (!state) return null;
      return {
        key: record.binding.turnKey,
        // 会话键随记录一起交出去：纯增量续跑的下一次请求还要靠它找回同一个会话上的
        // 未决选择点。这里只是多了一个字段，只读 key 的既有调用方行为不变。
        conversationKey: record.conversationKey,
        userText: '',
        userIndex: -1,
      };
    },

    conversationOfResponse(responseId, { scope = '' } = {}) {
      const record = scopedRecord(responseId, scope);
      return record ? record.conversationKey || null : null;
    },

    readResponse(responseId) {
      if (!responseId) return null;
      prune();
      const record = responses.get(String(responseId));
      return record ? { ...record.binding } : null;
    },

    /**
     * 交出一次"客户端原地再来一轮"的宽限；每个回合只有一次。
     *
     * 宽限也消耗回合预算（REPAIR-PLAN:43）：额度直接推到上限之外，于是下一次自动推进
     * ——无论是内部救援续跑还是第二次宽限——都不再有额度。它同时记一轮自动推进，
     * 因为"让客户端再要一轮"确实是桥接自己发起的推进。
     */
    noteGrace(key) {
      const state = key ? turns.get(key) : null;
      if (!state) return;
      state.graceUsed = true;
      state.noProgress = Math.max(state.noProgress, maxNoProgress + 1);
      state.autoRounds += 1;
      commit(state);
    },

    /**
     * 记一轮桥接自己发起的自动推进（内部救援续跑）。
     *
     * 只数**桥接的**推进：用户再发一条消息开的是新回合（回合键含最后一条用户文本），
     * 那个预算本来就该重算，不该被这里的总轮数吃掉。
     */
    noteAutoRound(key) {
      const state = key ? turns.get(key) : null;
      if (!state) return;
      state.autoRounds += 1;
      commit(state);
    },

    /**
     * 记下一次真的下发：动作签名进 dispatchedActions（去重用），call_id 进 dispatchRecords
     * （回执归属用）。
     *
     * 为什么必须同时收两种身份：签名回答"这个动作发过没有"，call_id 回答"这条回执对应哪
     * 一次发布"。只收签名时匹配判据无处可查，只收 call_id 时动作去重无处可查（同一个动作
     * 换一个 call_id 重发就漏过去了）。§4.11：两种身份不许互相代用。
     *
     * 兼容形态只有签名（旧调用点与单测）：动作集合照旧写，分派记录不写——没有 call_id 就
     * 没有能匹配上的回执，这一步方向更严，不会放宽任何判据。
     */
    noteDispatch(key, { signatures = [], calls = [], chosen = [], requestKey = null } = {}) {
      const state = key ? turns.get(key) : null;
      if (!state) return;
      // 两种入参形态合并成一张发布清单：字符串只有签名（兼容形态），对象另带 call_id。
      const published: Array<{ signature: string; callId: string }> = [];
      for (const signature of signatures) published.push({ signature: String(signature), callId: '' });
      for (const call of calls) {
        const signature = String(typeof call === 'string' ? call : call?.signature ?? '');
        const callId = String(typeof call === 'string' ? '' : call?.callId ?? '').trim();
        if (signature) published.push({ signature, callId });
      }
      // 归属在写记录**之前**算：本次发布属于"当时第一个未完成的步骤"，与回执何时回来无关。
      const stepId = nextPublishStepId(state);
      // 同一次发布里的多个调用算一次分派：一步多工具不是"重试过一次"。
      const attempt = stepId ? (state.stepAttempts.get(stepId) ?? 0) + 1 : 0;
      for (const entry of published) {
        // novel 必须在 add **之前**取：add 之后同一个签名就"发过了"，那一问永远答 true。
        // 它回答的是"这个动作此前有没有发过"，与本批里前一条同签名条目也要区分开。
        const novel = !state.dispatchedActions.has(entry.signature);
        state.dispatchedActions.add(entry.signature);
        if (!novel) state.repeatedPublishes += 1;
        // 没有 call_id 就没有能匹配上的回执：宁可不记，也不记一条永远匹配不上的假记录。
        if (!entry.callId) continue;
        state.dispatchRecords.set(entry.callId, {
          signature: entry.signature,
          stepId,
          attempt,
          novel,
          at: now(),
        });
      }
      if (stepId && published.length) state.stepAttempts.set(stepId, attempt);
      for (const id of chosen) state.chosen.add(String(id));
      if (requestKey !== null) {
        // 每个请求只留一条记录，避免长回合无限增长。
        state.dispatchedByRequest.set(
          String(requestKey),
          published.map((entry) => entry.signature),
        );
        if (state.dispatchedByRequest.size > 16) {
          const oldest = state.dispatchedByRequest.keys().next().value;
          if (oldest !== undefined) state.dispatchedByRequest.delete(oldest);
        }
      }
      commit(state);
    },

    /** 预算耗尽：落一个可恢复的阻塞原因。 */
    noteBlocked(key, reason) {
      const state = key ? turns.get(key) : null;
      if (!state) return;
      state.status = 'blocked';
      state.blockedReason = String(reason || '').slice(0, 400);
      commit(state);
    },

    get maxNoProgress() {
      return maxNoProgress;
    },

    get maxAutoRounds() {
      return maxAutoRounds;
    },

    clear() {
      // 三张表必须一起清：只清回合会留下能反查回已删回合的绑定（索引无界增长，
      // 且清空之后还能恢复授权），会话选择点也会继续挡着后续请求。
      turns.clear();
      responses.clear();
      conversations.clear();
    },

    get size() {
      return turns.size;
    },
  };

  return ledger;
}
