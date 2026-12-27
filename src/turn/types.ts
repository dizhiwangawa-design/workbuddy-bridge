/**
 * 回合（Turn）领域类型。
 *
 * 三种生命周期的边界（Request / Round / Turn）在类型上也必须清楚：
 *   - Request 只关心 HTTP/WS、取消与交付，不进入这里；
 *   - Round 只提供本次采样的结构事实（正文、调用、是否截断）；
 *   - Turn 才是这些类型的宿主：授予、待办、等待点、进展与预算。
 *
 * 本文件只放数据形状，不放逻辑；所有模块单向依赖它，避免环形引用。
 */

/** 回合状态机：working → waiting/done，预算耗尽 → blocked。 */
export type TurnStatus = 'working' | 'waiting' | 'done' | 'blocked';

/** 模型状态声明允许的三种收窄方向。 */
export type DeclarationState = 'working' | 'wait' | 'final';

export interface TurnStep {
  id: string;
  label: string;
  done: boolean;
}

/**
 * 一条工具回执的分类。**只看结构化标记**，不看正文（§6 S1 第 3 条）。
 *
 * 为什么必须分开三档而不是"成功/失败"两档：看不懂的回执既不能算失败（那会把一次
 * 正常执行判成失败，逼出多余的救援），也不能算成功（那正是"上游换个措辞就算做了
 * 一件事"的漏洞）。unknown 就是"我不会读，也不替它猜"。
 */
export type ReceiptKind = 'received' | 'failed' | 'unknown';

/**
 * 一条 `*_output` 回执的分类产物。
 *
 * callId 为空串表示这条回执缺 call_id：它无从归属到任何一次发布，因此永远不计入
 * 进展——记账之前就要有身份，缺身份不是"猜一个"的理由。
 *
 * tool 只放**工具名**（来自同一次输入里那条 `*_call` 项），供耗尽说明里写"最后失败
 * 的是哪个工具"。参数与正文一个字都不进来：这段文字会出现在用户可见的终态正文里。
 */
export interface ToolReceipt {
  callId: string;
  kind: ReceiptKind;
  tool?: string;
}

/**
 * 桥接真正发布过的**一次调用**（dispatchRecords 的值）。
 *
 * 为什么记录只挂 call_id 而不复用动作签名：§4.11 的两种身份。签名回答"这个动作发过
 * 没有"，call_id 回答"这条回执对应的是哪一次发布"。回执只带 call_id，所以归属只能
 * 从这里反查；把两者互相当用，就会出现"换一个 call_id 重发同一个动作"被当成新进展。
 *
 * 四件事（AGENTS.md §4.12）见 TurnState.dispatchRecords。
 */
export interface DispatchRecord {
  /** 这次发布对应的动作签名（actionSignature 的产物）。 */
  signature: string;
  /** 发布当时第一个未完成的步骤；没有待办时为 null——这次发布不属于任何一步。 */
  stepId: string | null;
  /** 该步骤的第几次分派；stepId 为 null 时记 0（没有步骤就没有"第几次"）。 */
  attempt: number;
  /**
   * 这个签名在**本回合此前**有没有发布过（发布那一刻的口径，不含本次发布）。
   *
   * 为什么单独立一项：回执的归属（call_id 在分派记录里）只回答"是我发的"，回答不了
   * "这一发是不是又一次同样的动作"。R1 的无限续杯正是换了一批回执 ID 重发同一个动作，
   * 归属判据对它恒真，于是回执能无限刷新额度。novel 把"这个动作第一次发"和"这个动作
   * 又发了一次"分开，预算只认前者（见 budget.ts 的归零条件）。
   *
   * 四件事（AGENTS.md §4.12）：
   * 1. 初始化值：没有——它随分派记录一起写，没有 call_id 就没有记录，也没有这一项。
   * 2. 更新时机：noteDispatch 在写记录那一刻按 dispatchedActions 判定（先判定后入集）。
   * 3. 过期/清理规则：随分派记录一起过期（回合 ttl / clear()），不做单条淘汰。
   * 4. 恢复语义：不跨进程保存。重启后没有分派记录 → 回执一条都匹配不上，更谈不上
   *    novel；缺失只会让额度消耗得更快，不会凭空刷新它。
   */
  novel: boolean;
  at: number;
}

/** 选择点背后"具体要做的那件事"。选项字母本身不是授权。 */
export interface ChoiceAction {
  tool: string;
  args: Record<string, unknown>;
}

export type ChoiceActions = Record<string, ChoiceAction>;

export interface WaitDeclaration {
  choiceId: string;
  options: string[];
  actions: ChoiceActions;
}

/** 从模型正文里剥出来的状态声明。 */
export interface TurnDeclaration {
  state: DeclarationState;
  steps: TurnStep[];
  wait: WaitDeclaration | null;
}

/**
 * 一条"授权槽已发布"的消费记录。
 *
 * 为什么不再用 `Set<string>` 只装签名：签名集合只能回答"这个动作发过没有"，它没有版本、
 * 没有槽位，于是"换一条新授权之后同一个动作该不该再发一次"这个问题永远只能答"发过了"
 * —— 把同一参数永久钉死。带上身份才答得了：**同一条授权**已经发布过就停，换一条授权
 * （新版本、新选择点）就是新的一次发布。
 *
 * 四件事（AGENTS.md §4.12）：
 * 1. 初始化值：不预先创建；每消费一次写入一条，字段全部来自台账自己的事实，
 *    不存正文、不存参数。
 * 2. 更新时机：noteChoiceDispatch 在真的下发之后写入；键已存在时不新增，只刷新 at。
 * 3. 过期/清理规则：随选择点一起过期（openedAt + ttl）；registerChoice 换新授权时
 *    整张表随旧选择点一起消失，不做单条淘汰。
 * 4. 恢复语义：不跨进程保存。重启后记录为空 = 没有可信的"已发布"事实，于是既不会
 *    凭空放行（判定仍然要求用户选中过），也不会凭空拦住（新授权从 version 0 重新起算）。
 */
export interface ChoiceConsumption {
  /** 会话范围 + 会话：两者都在 conversationKey 里（identity.ts 的会话键已含 scope）。 */
  conversationKey: string;
  choiceId: string;
  /** 消费发生时选择点的状态版本；与 ChoicePoint.version 相等才说明"这一条授权已发布"。 */
  version: number;
  /** 授权槽：按选项选中时是选项字母；确认待定动作时是那条动作的 actionSignature。 */
  slot: string;
  at: number;
}

/** 挂在会话上的选择点：活得比一条用户消息长。 */
export interface ChoicePoint {
  /** 所属会话键（含会话范围）。消费记录与判定都从这里取"范围 + 会话"这条身份。 */
  conversationKey: string;
  choiceId: string;
  options: string[];
  actions: ChoiceActions;
  /** 已经展示给用户、并被选中或确认的动作；下发只认这里。 */
  confirmed: ChoiceAction[];
  /** 桥接临时展示过、但没有预先绑定的动作。展示即登记。 */
  pendingShown: ChoiceAction[];
  /**
   * 选择点状态版本：回答"现在等着用户回答的这一条授权，还是不是刚才那一条"。
   *
   * 为什么不是布尔"已消费"标记：消费要能被**新授权**覆盖，而"已消费"和一串消费记录
   * 是同一个事实的两种投影；另造一个布尔量就多出一处需要同步的真值来源。版本推进时，
   * 旧版本的消费记录自然不再命中，新授权从 0 重新起算。
   *
   * 四件事（AGENTS.md §4.12）：
   * 1. 初始化值：登记时写 0（registerChoice 新建选择点那一次不算一次迁移）。
   * 2. 更新时机：每次**状态迁移** +1——选中项真的变了（含变成 `__pending__`）、
   *    一次消费（noteChoiceDispatch）各算一次。同一句话重放不改变状态，因此不涨版本；
   *    否则重放会把自己的消费记录作废，去重当场失效。
   * 3. 过期/清理规则：随选择点一起过期（openedAt + ttl）；clear() 后整体消失；
   *    registerChoice 换新授权时新选择点重新从 0 起。
   * 4. 恢复语义：不跨进程保存。重启后选择点不存在，版本随之消失；重建的选择点从 0 起，
   *    旧消费记录一并丢失，代价只是"少一次去重"，永远不会凭空放行一条调用。
   */
  version: number;
  /**
   * 已消费的授权槽：消费键（会话范围 + 会话 + 版本 + 槽）→ 消费记录。
   *
   * 四件事（AGENTS.md §4.12）：
   * 1. 初始化值：登记时为空表；只有真的下发过一次授权才写入。
   * 2. 更新时机：noteChoiceDispatch 每次消费写一条；版本推进后旧键不再命中。
   * 3. 过期/清理规则：随选择点一起过期（openedAt + ttl）；clear() 后整体消失；
   *    换新授权时整张表丢弃。规模由"这个选择点被回答过几次"决定，天然有界。
   * 4. 恢复语义：不跨进程保存。重启后为空 → 回到"没有可信发布事实"的兼容语义：
   *    判定仍然要求用户先选中，因此不会放宽授权。
   */
  consumed: Map<string, ChoiceConsumption>;
  selected: string | null;
  selectedAtUserIndex: number;
  openedAt: number;
  ambiguous?: boolean;
}

/** 回合上已登记的等待点（比选择点少：没有动作绑定）。 */
export interface LedgerWait {
  choiceId: string;
  options: string[];
  userText: string;
  since: number;
}

/**
 * 回合台账里的一份状态。只存结构化事实：授予范围、步骤、等待点、分派计数、
 * 无进展预算。正文与推理不入台账（判定不需要，且可能含用户数据）。
 */
export interface TurnState {
  key: string;
  status: TurnStatus;
  /** 用户把决定权留下了：本回合的分派预算只有一步。 */
  choiceGate: boolean;
  grantHint: string | null;
  steps: TurnStep[];
  wait: LedgerWait | null;
  delivered: boolean;
  graceUsed: boolean;
  noProgress: number;
  /** 已经计入"有效进展"的工具结果 call_id。进展只由新的有效工具结果提供。 */
  progressCredited: Set<string>;
  stepsDone: number;
  /** 上一次消耗预算的观测键（输入项数 + 结果数）。 */
  budgetKey: string | null;
  /** 本次请求（同一个观测键）已经分派过的签名。 */
  dispatchedByRequest: Map<string, string[]>;
  /**
   * 回合内已经分派过的**动作签名**（actionSignature 的产物）。动作身份只在这里。
   *
   * 为什么不再和调用 ID 共用一个 Set：这两者是 §4.11 里必须分开的两种身份。一个
   * 逻辑动作可以换一个 call_id 重发，一次 call_id 也只对应一次回执；混在一起时
   * "这个动作做过没有"只能靠"集合非空"近似回答，两种事实互相冒充。
   *
   * 四件事（AGENTS.md §4.12）：
   * 1. 初始化值：回合建立时为空集。completedIds 是 call_id，一个都不进这里。
   * 2. 更新时机：noteDispatch 写入桥接已经分派的签名（一次提交）。
   * 3. 过期/清理规则：随回合一起过期（updatedAt + ttl）；clear() 后整体消失；不做
   *    单条淘汰——规模由本回合分派过的步骤数决定，天然有界。
   * 4. 恢复语义：不跨进程保存。重载/重跑/进程重启后回合按「会话范围 + 首条用户文本」
   *    重建、本集合为空；它只用于本回合内去重，为空只会少放行、不会多放行。
   */
  dispatchedActions: Set<string>;
  /**
   * 回合内已经出现过回执的**调用 ID**（call_id）。只回答"有没有回执"这一个事实。
   *
   * 四件事（AGENTS.md §4.12）：
   * 1. 初始化值：回合建立时装 completedIds 的全部值（既有工具结果的 call_id）。
   * 2. 更新时机：每次 observe 把新的 completedIds 并进来。
   * 3. 过期/清理规则：随回合一起过期（updatedAt + ttl）；clear() 后整体消失；不做
   *    单条淘汰——受一次回合内的往返数约束。
   * 4. 恢复语义：不跨进程保存。重启后重建的回合只有这次请求重新带来的 completedIds；
   *    判定只把它当粗粒度的"有回执"事实（choiceGate 的并集语义），缺失只会更严格。
   */
  dispatchedCallIds: Set<string>;
  /**
   * 桥接自己发布过的调用：call_id → 分派记录。**回执的归属只认这张表。**
   *
   * 为什么不能拿 dispatchedCallIds 当匹配判据：那张表的初始化值是客户端历史回执，
   * 于是"回执能对应上桥接分派过的调用"这个判据恒真——上游每换一批 result ID 就能
   * 把预算清零、把步骤按数量往前推（无限续杯）。这里只装**桥接真的发布过**的调用，
   * 历史回执一条都不进：那个事实属于客户端，不属于桥接的分派。
   *
   * 四件事（AGENTS.md §4.12）：
   * 1. 初始化值：回合建立时为空表；completedIds 一条都不进。
   * 2. 更新时机：noteDispatch 在真的下发之后按 call_id 写一条（同一 call_id 再发布一次
   *    时覆盖为最新一次，记录的是"这一次发布的归属"）。没有 call_id 的调用不写假记录。
   * 3. 过期/清理规则：随回合一起过期（updatedAt + ttl）；clear() 后整体消失；不做单条
   *    淘汰——规模由本回合真的发布过的调用数决定，天然有界。
   * 4. 恢复语义：不跨进程保存。重启后为空 → 旧回执全部 unmatched → 不推进、不刷新额度。
   *    这是**刻意选的更严方向**：宁可少算一步（用户再问一句就能恢复），也不能把"上游
   *    换了一批 ID"当成新进展（那会把未完成的工作静默结案）。
   */
  dispatchRecords: Map<string, DispatchRecord>;
  /**
   * 每个步骤被分派过几次：stepId → attempt 计数。答案只属于步骤身份，不来自回执。
   *
   * 四件事（AGENTS.md §4.12）：
   * 1. 初始化值：回合建立时为空表（还没有任何一步被分派过）。
   * 2. 更新时机：noteDispatch 每次真的下发时，对**当时第一个未完成的步骤** +1；同一次
   *    发布里的多个调用只算一次——它们是一次分派，不是两次（否则一步多工具会把 attempt
   *    虚增成"重试过"）。
   * 3. 过期/清理规则：随回合一起过期；clear() 后整体消失；不做单条淘汰——键是步骤 id，
   *    规模由本回合声明过的步骤数决定。清单变短后残留的键无害：同一 id 的步骤再出现时
   *    接着数，这正是"第几次"的语义。
   * 4. 恢复语义：不跨进程保存。重启后为空 → 每步的 attempt 从 1 重新起算。本切片只把
   *    attempt 写进分派记录、**不参与任何判据**，所以丢表不放宽现有判定；将来若拿它做
   *    每步预算，重启等于多给一次尝试——与 progressCredited 丢失同方向，是刻意接受的代价。
   */
  stepAttempts: Map<string, number>;
  /**
   * 本回合每条回执的分类：call_id → received / failed / unknown。
   *
   * 为什么分类要落在台账上而不是只活在一次观测里：进展判据在 budget 里读 state（同一个
   * 观测键可能被重放），而"这条回执当时是怎么判的"必须与 progressCredited 同一来源，
   * 否则重放时同一份回执会被判成两种结论。
   *
   * 四件事（AGENTS.md §4.12）：
   * 1. 初始化值：回合建立时为空表；即使建表那一次带着 completedIds，分类也要由下一次
   *    观测的 receipts 写入——建立回合时不猜任何回执的形状。
   * 2. 更新时机：每次 observe 按本次观测的 receipts 逐条写入；同一 call_id 来了新回执时
   *    覆盖为最新分类（后到的回执才是"这条调用现在怎么样了"的事实）。
   * 3. 过期/清理规则：随回合一起过期；clear() 后整体消失；不做单条淘汰——规模受一次
   *    回合内的回执数约束。
   * 4. 恢复语义：不跨进程保存。重启后为空 → 已出现过的回执全部"分类未知" → 不计入进展、
   *    不推进步骤、不刷新额度。这是**刻意的更严方向**（看不懂时不许猜成功）。
   */
  receiptKinds: Map<string, ReceiptKind>;
  /**
   * 最近一条**能归属到桥接自己发布**的失败回执：仅 (工具名, 步骤 id)，不含参数与正文。
   *
   * 为什么要把这个事实留在台账上：耗尽说明必须写清"最后失败的是什么"，而提示词一旦
   * 从回执原文或动作参数里取料，就会把工具输出、用户数据带进终态正文。这里只留两个
   * 结构字段，标签由判定侧按步骤清单翻译。
   *
   * 四件事（AGENTS.md §4.12）：
   * 1. 初始化值：回合建立时为 null（还没发生任何回执）。
   * 2. 更新时机：observe 逐条写回执分类时，kind=failed **且** call_id 在分派记录里才写
   *    （归属不明的失败说不清是哪一步，宁可不说也不猜）；后到的失败覆盖先到的。
   * 3. 过期/清理规则：随回合一起过期（updatedAt + ttl）；clear() 后整体消失；不做单条
   *    淘汰——只保留"最近一条"，规模恒定为 1。
   * 4. 恢复语义：不跨进程保存。重启后为空 → 耗尽说明省略"最后失败"这一段，其余三段
   *    照旧；丢这个事实只会少一句说明，不会放宽任何判据。
   */
  lastFailure: { tool: string; stepId: string } | null;
  /**
   * 本回合有多少次发布是**重复签名**（novel=false 的条目数）。
   *
   * 为什么需要它：判定要区分"模型收尾了"和"模型在原地打转"。耗尽且没有待办时，只有
   * 真的发生过重复发布才值得向用户交还一段说明；否则那段"尚未完成"就是误伤。
   *
   * 四件事（AGENTS.md §4.12）：
   * 1. 初始化值：回合建立时 0。
   * 2. 更新时机：noteDispatch 每写一条 novel=false 的分派记录 +1（兼容形态没有 call_id，
   *    不写记录，也不计）；只增不减。
   * 3. 过期/清理规则：随回合一起过期；clear() 后整体消失；不做单条淘汰——一个计数。
   * 4. 恢复语义：不跨进程保存。重启后回到 0 → 判定按"没有重复发布"处理，结果是更倾向
   *    正常收尾而不是贴说明，方向是少打扰用户。
   */
  repeatedPublishes: number;
  /**
   * 本回合已经**由桥接自己**自动推进过几轮（内部救援续跑 + 一次性宽限各算一轮）。
   *
   * 为什么要一个计数而不是布尔：MAX_AUTO_ROUNDS 是跨请求的总轮数上限（当前取 8，
   * 那是先跑起来的实验值、不是校准结果，真机基线出来后再收紧），判据必须是
   * "已经自动推进过几轮"这个连续量。
   *
   * 四件事（AGENTS.md §4.12）：
   * 1. 初始化值：回合建立时 0。
   * 2. 更新时机：controller.decide 返回 continue（内部救援续跑，每次请求至多一次）时
   *    +1；ledger.noteGrace 发放一次性宽限时 +1。用户自己发的新请求不计数——那不是
   *    桥接的自动推进。
   * 3. 过期/清理规则：随回合一起过期；clear() 后整体消失；不做单条淘汰——一个计数。
   * 4. 恢复语义：不跨进程保存。重启后回到 0，等于重新给满一整份总轮数预算；当前上限是
   *    Infinity，所以这个丢失在行为上不可见，收紧上限时要按这个方向重新评估。
   */
  autoRounds: number;
  /**
   * 最近一次**计入预算**的观测的观测量：归属命中数 + 已验证进展数。
   *
   * 为什么落在状态上而不是只活在一次调用里：这两个数要由运行时在正常 finalize 路径上
   * 读出去落盘（stats.js 的 receiptMatched / progressVerified），而观测发生在台账内部。
   * 放在这里就不必给 observe 换返回值（它的调用点与单测都按 TurnState 写）。
   *
   * 四件事（AGENTS.md §4.12）：
   * 1. 初始化值：回合建立时为 {0,0}。
   * 2. 更新时机：每次 observe 都重写，由 budget.chargeObservation 写——包括**同一观测键
   *    的重放**，那时两个数都写 0：重放不是一次新的观测，不许再计一次。
   * 3. 过期/清理规则：随回合一起过期；clear() 后整体消失；每次观测整条覆盖，规模恒定。
   * 4. 恢复语义：不跨进程保存。重启后为空/0，只影响统计面板的增量，不参与任何判定。
   */
  lastObservation: { receiptMatched: number; progressVerified: number };
  chosen: Set<string>;
  updatedAt: number;
  /**
   * 回合提交版本：只在进程内单调递增，读出的深拷贝改不动它。
   *
   * 四件事（AGENTS.md §4.12）：
   * 1. 初始化值：回合建立时写 0（建立那一次 observe 只写初值，不算一次提交）。
   * 2. 更新时机：其后每次提交各 +1 —— observe（新一轮观测）、noteGrace、
   *    noteDispatch、noteBlocked 各算一次；read / decide 这条只读路径不动它。
   * 3. 过期/清理规则：随回合一起过期（updatedAt + ttl）；clear() 之后回合整体
   *    消失，同一段输入再请求会重新建立回合并从 0 开始。
   * 4. 恢复语义：不跨进程保存。重载/重跑/进程重启后回合由「会话范围 + 首条用户
   *    文本」重新建立、版本重新从 0 计；它只是"这一回合变过几次"的观测口径，
   *    不参与授权判断，所以重启丢版本不会放宽任何判据。
   */
  version: number;
  blockedReason?: string;
}

/**
 * 一条 response → 回合的绑定记录。
 *
 * 为什么不是一张 `Map<responseId, turnKey>`：previous_response_id 模式下一次
 * 请求只有增量，回合身份全靠这条索引反查，而反查必须能回答四个问题——属于哪个
 * 会话范围、属于哪个回合、由哪一版父回合派生、什么时候绑的。只存 turnKey 时
 * 这四个事实一个都查不到（既查不了过期，也比不了会话范围）。
 *
 * 四件事（AGENTS.md §4.12）：
 * 1. 初始化值：由 ledger.bindResponse 首次绑定时整条写入；字段只来自调用方给的
 *    结构化事实（responseId / turnKey / scope / parentId + 台账里的父版本），
 *    不存正文、参数或原始 callSignature。
 * 2. 更新时机：写过之后不可覆盖——同一 responseId 再绑到别的回合/会话会被拒，
 *    台账保留首次值；只有整条记录过期被清掉之后，同一个 responseId 才可能重绑。
 * 3. 过期/清理规则：boundAt 比台账 ttl 老，或它指向的回合已经不在台账里，
 *    prune 时整条删除；clear() 连同回合、会话选择点一起清空。
 * 4. 恢复语义：进程重启后索引为空，旧 response 反查不到回合，请求退回"没有可信
 *    回合状态"的兼容路径（忠实单次转发），不会凭空恢复任何授权。
 */
export interface ResponseBinding {
  responseId: string;
  turnKey: string;
  /** 建立绑定那次请求的会话范围；空串表示调用方没给会话身份（HTTP 无会话头）。 */
  scope: string;
  /** 派生这条绑定的上一条 response（previous_response_id）；没有父时为 null。 */
  parentId: string | null;
  /** 绑定瞬间父回合的版本号；没有父、或父反查不到回合时为 null。 */
  parentVersion: number | null;
  boundAt: number;
}

/** 一次绑定请求的结果。accepted=false 时 binding 是台账里已经存在的那条首次值。 */
export interface BindResponseOutcome {
  accepted: boolean;
  /** conflict：已有未过期绑定属于别的回合/会话；invalid：缺 responseId 或 turnKey。 */
  rejected: 'conflict' | 'invalid' | null;
  binding: ResponseBinding | null;
}

/** 一次绑定请求的输入：父版本由台账自己按 parentId 反查，不让调用方猜。 */
export interface BindResponseInput {
  responseId?: string | null;
  turnKey?: string | null;
  scope?: string;
  parentId?: string | null;
  /**
   * 这条 response 所属的会话（identity.ts 的会话键，会话范围已经含在键里）。
   *
   * 为什么绑定要记住会话：增量请求（previous_response_id + 只带新一句话的 input）算
   * 出来的会话键是那句追问自己的哈希，与首轮完全不同。只按本次会话键找选择点，首轮
   * 登记的等待点当场丢失，同一句追问在"完整历史"与"增量"两种传输下得到两种行为（R4）。
   * 继承是只读的：父绑定一个字都不改，本次绑定仍然绑到**本次**回合。
   *
   * 四件事（AGENTS.md §4.12）见 ledger 的 ResponseRecord——它与绑定投影是同一个记录，
   * 只为了让兼容面（绑定投影恰好六个字段）不变而分了两层。
   */
  conversationKey?: string | null;
}

/** 一次 Round 的观测产物：给台账的唯一输入。 */
export interface RoundObservation {
  userText?: string;
  declaration?: TurnDeclaration | null;
  completedIds?: string[];
  /**
   * 本次观测里每条 `*_output` 回执的分类（与 completedIds 描述同一次观测）。
   *
   * 缺省表示"形状未知"：不传分类就拿不到进展——看不懂时不许猜成功。只有 call_id 的回执
   * 会出现在 completedIds 里（观测键按它计数，语义不动），分类则另外决定它算不算进展。
   */
  receipts?: ToolReceipt[];
  content?: string;
  inputItemCount?: number;
}

/**
 * 判定动作。只五档，取消/超时/协议错误由运行时优先处理，不进入这里。
 *   dispatch — 发布经过校验的工具调用
 *   continue — 允许内部追加一次采样
 *   wait     — 等待用户选择或确认
 *   finish   — 正常交付结果
 *   block    — 无法继续，向用户说明原因
 */
export type DecisionAction =
  | 'dispatch'
  | 'continue'
  | 'wait'
  | 'finish'
  | 'block'
  // 兼容分支：没有可信回合状态时忠实单次转发。属于待收敛的第六档，
  // 目标是折叠进 finish（不追加任何授权），而不是新增一种能力。
  | 'compat';

export interface TurnDecision {
  action: DecisionAction;
  reason: string;
  /** 尚未完成的步骤。 */
  pending: TurnStep[];
  blocking: string | null;
  /**
   * 本批**允许发布**的调用签名（actionSignature 的产物），按**次数**消费：
   * 同一个签名在列表里出现两次，才允许发布两个同签名调用。
   *
   * 为什么必填而不是可选空数组：可选字段的「没写」会被读成「没有限制」，那正是
   * 旧的缺省放行（§6 S2 明令禁止静默降级）。必填之后，新增判定分支若忘记给出
   * 列表，类型门禁当场报错，而不是悄悄把权限放大一圈。
   *
   * 四件事（AGENTS.md §4.12）：
   * 1. 初始化值：每次判定整条给出，不跨调用继承——它不是状态，只是这一次交付的
   *    许可清单；收尾动作也可以非空（措辞没有权力丢弃模型已经做出的动作）。
   * 2. 更新时机：只由 decideTurn 写；运行时只读不写，也不补默认值。
   * 3. 过期/清理规则：一次交付用完即弃，不落后台、不进统计。
   * 4. 恢复语义：不持久化。重载/重跑/重启后回到「没有列表」的状态，而缺失在闸门
   *    边界是**扣留**（记原因），不是放行。
   */
  allowedCalls: string[];
  /**
   * 派生兼容字段：恒等于 allowedCalls。切换期留给既有断言读取，运行时不再读它。
   * 派生而不是独立赋值，是为了不让「两份真值」互相漂移。
   */
  keepSignatures: string[];
  /**
   * 派生兼容字段：allowedCalls 为空且本批确有调用（这一批一个都不许发布）。
   * 同样只为既有断言保留；运行时改成只读 allowedCalls，不再看这一位。
   */
  withhold: boolean;
  /**
   * 本次交付的协议终态原因（对应 `incomplete_details.reason`）；缺省表示正常收尾。
   *
   * 为什么判定要说这一句：`finishReason:'length'` 在运行时可见，但"被输出上限掐断"
   * 与"上游自己截断了"对外是两个不同的原因，而续跑轮的终止原因会覆盖首轮——两轮
   * 之后这个事实就没了。判定把它随决定一起交出来，运行时不必再猜一次。
   *
   * 四件事（AGENTS.md §4.12）：
   * 1. 初始化值：不给（undefined）——没有终态原因就是正常收尾。
   * 2. 更新时机：只由 decideTurn 在确认终态的那一条分支写，运行时只读不改。
   * 3. 过期/清理规则：一次交付用完即弃，不落后台、不进统计。
   * 4. 恢复语义：不持久化。缺失时运行时回到既有的按 finishReason 推导口径（更保守：
   *    没有判定作保就按上游截断解释），不会凭空给出一个更强的原因。
   */
  incompleteReason?: string;
  /** 需要补发给用户的说明（待确认动作、答非所选、完成声明与调用同批的冲突）。 */
  choiceNote?: string;
  /** 桥接刚刚展示过的待确认动作，必须先进台账才能被下一条确认绑定。 */
  recordShown?: Array<{ tool?: unknown; args?: unknown }>;
}

export interface DecideTurnInput {
  state?: TurnState | null;
  callCount?: number;
  callNames?: string[];
  callSignatures?: string[];
  callInputs?: Array<{ name?: string; input?: unknown }>;
  denyPhrase?: boolean;
  toolsDeclared?: boolean;
  hadToolProgress?: boolean;
  maxNoProgress?: number;
  rescueEnabled?: boolean;
  envelopeTruncated?: boolean;
  pendingChoice?: ChoicePoint | null;
  requestKey?: string | null;
  /** 已完成步骤的标签（耗尽说明的"已完成"一段）；没有就空数组。 */
  completedLabels?: string[];
  /**
   * 最近一条失败回执的归属，已经翻译成**标签**：只有工具名与步骤标签。
   * 判定不读台账，所以标签由控制器整理好再交进来（见 prompt.blockingDetailsOf）。
   */
  lastFailure?: { tool?: string; stepLabel?: string } | null;
  /** 下一个发布目标（第一个待办步骤）的发布次数已经用完：再发布必须走 block。 */
  stepPublishExhausted?: boolean;
  /** 本回合出现过重复签名发布：耗尽时说明"在原地转"是有依据的，不是误伤。 */
  repeatPublish?: boolean;
  /** 本回合的自动推进轮数已经到顶（MAX_AUTO_ROUNDS）。 */
  autoRoundsExhausted?: boolean;
  /**
   * 本轮上游的终止原因（`finish_reason`）。
   *
   * 为什么回合域要看到它：被 `max_output_tokens` 掐断与"模型自己说完了"在结构上
   * 长得一样——都是零调用 + 一段正文。看不到终止原因，普通长度截断就会被判成"还有
   * 待办"再要一轮，把一次半截交付二次污染成"完成"（R7）。
   */
  finishReason?: string | null;
  /**
   * 客户端这一轮禁用了工具（`tool_choice:'none'`）。
   *
   * 这是一条授权事实，不是措辞：调用方明确说了本回合不用工具，桥接再替它自动要一轮
   * 就落到了这次授予之外（R6）。等待、去重、扣留照旧——它们只收窄，不放行。
   */
  toolChoiceNone?: boolean;
}

/** 协议侧最小的调用形状：判定只看名字与参数。 */
export interface ToolCall {
  name: string;
  input?: Record<string, unknown>;
}
