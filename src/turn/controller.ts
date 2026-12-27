/**
 * 回合控制器：把"观察一轮"和"提交一次决定"收拢到回合域内部。
 *
 * 运行时（HTTP/SSE/上游）之前直接拼装台账调用，顺序一旦写错就会分叉——这正是
 * 第一轮与续跑轮各写一套状态更新的来源。这里把顺序固定下来：
 *   1. 开请求：认身份 → 观察用户消息与选择点的关系 → 首次观测 → 绑定 response
 *   2. 观察轮次：剥声明 → 登记选择点 → 展示待确认动作 → 写台账
 *   3. 判定：只把整理好的事实交给纯函数 decideTurn
 *   4. 提交：宽限、阻塞、分派、选择点分派，各只有一个入口
 *
 * 控制器不发送上游请求、不写 SSE、不碰账号；它只调用台账与判定。
 */

import { callSignature } from './action-signature.ts';
import { stepRescueExhausted } from './budget.ts';
import { pendingActionsMessage } from './choice.ts';
import { decideTurn } from './decision.ts';
import { extractTurnDeclaration } from './declaration.ts';
import { userTurnOf } from './identity.ts';
import { blockingDetailsOf, joinVisible } from './prompt.ts';
import { turnToolRoundTrips } from './progress.ts';
import type { PublishedCall, TurnLedger } from './ledger.ts';
import type { TurnIdentity } from './identity.ts';
import type {
  ResponseBinding,
  ToolCall,
  ToolReceipt,
  TurnDecision,
  TurnState,
} from './types.ts';

/** 一轮采样交给回合域的结构事实。 */
export interface RoundFacts {
  content: string;
  calls: ToolCall[];
  /** 措辞跳线：只能否决续跑，永不放行。由协议层计算后传入。 */
  denyPhrase?: boolean;
  toolsDeclared?: boolean;
  rescueEnabled?: boolean;
  envelopeTruncated?: boolean;
  /** 本轮上游的终止原因（finish_reason）：只有协议层读流时知道，回合域看不到。 */
  finishReason?: string | null;
  /** 客户端这一轮禁用了工具（tool_choice:'none'）：一条授权事实，来自请求而不是正文。 */
  toolChoiceNone?: boolean;
}

export interface ObserveResult {
  /** 剥掉声明、必要时附上待确认动作之后，真正要展示的正文。 */
  content: string;
  state: TurnState | null;
}

/** 一次请求范围内的回合视图。状态随观测推进，读 state 永远是最新的一轮。 */
export interface TurnRound {
  readonly turn: TurnIdentity;
  readonly roundTrips: { callIds: string[]; completedIds: string[]; receipts: ToolReceipt[] };
  readonly inputItemCount: number;
  readonly requestKey: string;
  readonly state: TurnState | null;
  /** 本次 response 的绑定记录；无 responseId 或被拒时为 null。 */
  readonly binding: ResponseBinding | null;

  observe(round: { content: string }): ObserveResult;
  decide(facts: RoundFacts): TurnDecision;

  /**
   * 本次请求内累计的两个观测量：归属命中数 / 已验证进展数。
   *
   * 运行时只在正常 finalize 路径上读它（取消/超时不计）。计数来源是台账上一次观测写出
   * 的 lastObservation，同一观测键的重放写 0——重放不是新的回执，不许再记一次。
   */
  readonly counters: { receiptMatched: number; progressVerified: number };

  /** 外部改过台账（宽限/阻塞）之后重新读取。 */
  reload(): TurnState | null;
  noteGrace(): void;
  noteBlocked(reason: string): void;
  /**
   * 本次真正发布的调用：签名（动作身份）与 call_id（回执身份）各就各位，不许互相代用。
   * 只给签名（字符串）仍然是合法形态——那就没有可匹配的回执，方向更严。
   */
  noteDispatch(calls: PublishedCall[], chosen?: string[]): void;
  noteChoiceDispatch(signatures: string[]): void;
  recordShown(actions: Array<{ tool?: unknown; args?: unknown }>): void;
}

export interface TurnController {
  /**
   * 开一次请求范围内的回合视图。
   *
   * responseId 由运行时生成，**必须**交给回合域：只有这里知道本次请求属于哪个
   * 回合，让运行时自己另存一份索引就必然与台账分叉。scope 同理——回合域不许
   * 用首句哈希或输入长度去猜会话身份。
   */
  begin(input: {
    body: { input?: unknown } | null | undefined;
    scope?: string;
    /** 本次请求的 response id；写入绑定索引，供下一次 previous_response_id 反查。 */
    responseId?: string | null;
    previousResponseId?: string | null;
  }): TurnRound;
}

/**
 * 创建回合控制器。
 *
 * 台账实例由调用方持有（跨请求累计无进展预算），控制器只负责一次请求内的
 * 顺序与提交。
 */
export function createTurnController({ ledger }: { ledger: TurnLedger }): TurnController {
  return {
    begin({ body, scope = '', responseId = null, previousResponseId = null }) {
      let turn = userTurnOf(body, { scope });
      // 父绑定只读，而且必须**先**读：会话观察与绑定写入都发生在后面，等那时再取父
      // 会话键就赶不上这次选择点查找了。范围不匹配时这里返回 null——继承会话键与
      // 反查回合受同一条严格对称的 scope 约束，不同 scope 的父绑定不提供任何东西。
      const parentConversation = previousResponseId
        ? ledger.conversationOfResponse(previousResponseId, { scope })
        : null;
      // 纯回执续跑（body 里没有新的用户文本）：只能靠上一条 response 的绑定接回
      // 原回合。范围不匹配或绑定已过期时这里返回 null，请求就退回"没有可信回合
      // 状态"的兼容路径——不拿首句哈希当替代判据。
      if (!turn.key && previousResponseId) {
        turn = ledger.turnOfResponse(previousResponseId, { scope }) || turn;
      }
      // 这条请求所属的会话：带 previous_response_id 且父绑定在同一个 scope 内时，
      // 客户端声明"我继续的是父会话"，绑定的会话键与新登记的等待点都记在这个会话上
      // ——记成那句追问自己的哈希键，下一次增量请求又看不见它，两种传输又分叉。
      const conversationKey = parentConversation || turn.conversationKey;
      // 未决选择点的可见范围 = 本次会话 + 父会话。**新用户消息仍然开新回合**（turn.key
      // 的口径一个字没改，授予范围照旧按最后一条用户文本算）；这里补的只是"哪些会话
      // 上的等待点还看得见"——否则客户端换传输方式（完整历史 vs 增量）就得到两种行为
      // （R4）。顺序即优先级：本次会话在前，继承来的父会话在后。
      const conversationKeys = [turn.conversationKey, parentConversation];
      const roundTrips = turnToolRoundTrips(body, turn.userIndex);
      // 本次请求的观测键：同一个请求状态只分派一次、只扣一次预算。
      const inputItemCount = Array.isArray(body?.input) ? body!.input.length : 0;
      const requestKey = `${turn.userIndex}:${inputItemCount}:${roundTrips.completedIds.length}`;
      // 选择点挂在会话上：用户会先追问再作答，追问会开新回合，选择点不能跟着丢。
      // 多键查找只在这里做一次（台账内部实现），控制器不另写一份判断。
      ledger.observeConversation(conversationKeys, {
        userText: turn.userText,
        userIndex: turn.userIndex,
      });
      // 观测量按请求累计：运行时在正常 finalize 路径上一次读走（取消/超时不计）。
      const counters = { receiptMatched: 0, progressVerified: 0 };
      // 一次请求至多真的追加一次内部采样（运行时把第二次 continue 改写成 block，不会再发
      // 采样）。所以自动推进轮数也至多在这里记一次——按 decision 次数记会虚增上限消耗。
      let countedAutoRound = false;
      function collect(next: TurnState | null): void {
        if (!next?.lastObservation) return;
        counters.receiptMatched += Number(next.lastObservation.receiptMatched) || 0;
        counters.progressVerified += Number(next.lastObservation.progressVerified) || 0;
      }

      let state = ledger.observe(turn.key, {
        userText: turn.userText,
        completedIds: roundTrips.completedIds,
        receipts: roundTrips.receipts,
        inputItemCount,
      });
      collect(state);
      // 绑定本次 response：必须在返回 TurnRound 之前落定——客户端下一次请求只会
      // 带 previous_response_id，这条索引是那时唯一能接回本回合的东西。三条不变量：
      // 1) 父绑定只读：这里只写 responseId 自己这一条，绝不改写 previousResponseId 的记录；
      // 2) 本次 response 绑到**本次回合**（turn.key），不是父回合——继承过来的只有会话键，
      //    回合身份、授予范围、预算都留在新回合上；
      // 3) 会话键取 conversationKey（有父时就是父会话），于是下一次增量请求仍能看见
      //    这个会话上的未决选择点。
      const bound = ledger.bindResponse({
        responseId,
        turnKey: turn.key,
        scope,
        parentId: previousResponseId,
        conversationKey,
      });

      const turnRound: TurnRound = {
        turn,
        roundTrips,
        inputItemCount,
        requestKey,
        binding: bound.binding,
        get state() {
          return state;
        },

        get counters() {
          // 拷贝一份：调用方读到的是本次请求的**当前**快照，拿不到能改台账的引用。
          return { ...counters };
        },

        observe({ content }) {
          const { declaration, text } = extractTurnDeclaration(content);
          let visible = text;
          // 模型提出等待点 → 宿主登记到会话上。登记之后模型无权撤销，
          // 只有针对该选择点的真实用户输入能解除。
          if (declaration?.state === 'wait' && declaration.wait) {
            // 登记在**这条请求所属的会话**上（有父时即父会话）：登记到追问自己的哈希键
            // 上会造出一个后续请求看不见的孤立等待点。
            ledger.registerChoice(conversationKey, declaration.wait);
            // 登记之后立刻把待确认动作**展示**给用户：只有展示过、被选中或确认的
            // 工具名与参数才有下发资格，所以这一步是授权链的起点，不能省。
            const listing = pendingActionsMessage(declaration.wait.actions);
            if (listing) visible = joinVisible(visible, listing);
          }
          state = ledger.observe(turn.key, {
            userText: turn.userText,
            declaration,
            completedIds: roundTrips.completedIds,
            // 分类跟着同一份观测进来：没有形状就没有"这算不算做成了"，不许猜成功。
            receipts: roundTrips.receipts,
            content: visible,
            inputItemCount,
          });
          collect(state);
          return { content: visible, state };
        },

        decide({
          calls,
          denyPhrase = false,
          toolsDeclared = false,
          rescueEnabled = true,
          envelopeTruncated = false,
          finishReason = null,
          toolChoiceNone = false,
        }) {
          // 耗尽说明要用的两件事实在这里整理：判定只吃整理好的事实，标签翻译只有一处。
          const details = blockingDetailsOf(state);
          const decision = decideTurn({
            state,
            callCount: calls.length,
            callNames: calls.map((call) => call.name),
            callSignatures: calls.map((call) => callSignature(call)),
            denyPhrase,
            toolsDeclared,
            hadToolProgress: roundTrips.completedIds.length > 0,
            maxNoProgress: ledger.maxNoProgress,
            // WB_CONTINUATION_RETRY=0 只关救援续跑；等待与去重是安全语义，不随它关。
            rescueEnabled,
            envelopeTruncated,
            // 原样透传：判定是纯函数，终止原因与工具策略都由运行时读好再交给它。
            finishReason,
            toolChoiceNone,
            // 选择点优先于其他判据：发布前校验"选项 + 动作"。查找范围含继承来的
            // 父会话——两种传输必须看到同一个等待点。
            pendingChoice: ledger.readChoice(conversationKeys),
            callInputs: calls.map((call) => ({ name: call.name, input: call.input ?? {} })),
            requestKey,
            completedLabels: details.completed,
            lastFailure: details.lastFailure,
            stepPublishExhausted: stepRescueExhausted(state),
            repeatPublish: (state?.repeatedPublishes ?? 0) > 0,
            autoRoundsExhausted: (state?.autoRounds ?? 0) >= ledger.maxAutoRounds,
          });
          // 桥接自己发起的推进要计数：一次 continue 就是一次内部救援采样。用户自己再发
          // 一条消息开的是新回合，不经过这里（见 ledger.noteAutoRound）。
          if (decision.action === 'continue' && !countedAutoRound) {
            countedAutoRound = true;
            ledger.noteAutoRound(turn.key);
            state = ledger.read(turn.key);
          }
          return decision;
        },

        reload() {
          state = ledger.read(turn.key);
          return state;
        },

        /** 交出一次"客户端原地再来一轮"的宽限；每个回合只有一次。 */
        noteGrace() {
          ledger.noteGrace(turn.key);
          state = ledger.read(turn.key);
        },

        noteBlocked(reason) {
          ledger.noteBlocked(turn.key, reason);
          state = ledger.read(turn.key);
        },

        noteDispatch(calls, chosen = []) {
          ledger.noteDispatch(turn.key, { calls, chosen, requestKey });
        },

        noteChoiceDispatch(signatures) {
          // 消费写进等待点真正所在的那个会话：继承来的等待点也必须被记账，否则
          // 同一授权在增量传输里能再发布一次。
          if (ledger.readChoice(conversationKeys)) {
            ledger.noteChoiceDispatch(conversationKeys, signatures);
          }
        },

        /** 桥接刚展示过的待确认动作先记进会话，下一条确认才能与它绑定。 */
        recordShown(actions) {
          ledger.recordShownPending(conversationKeys, actions);
        },
      };
      return turnRound;
    },
  };
}
