/**
 * 有效进展。
 *
 * 进展只由**新的、能对应上桥接自己分派过的调用的、且不表示失败的回执**提供，永远不由
 * 正文提供——正文重复多少次都不算做了事。步骤的 done 由它派生，不由模型反复重发的
 * 声明决定。
 *
 * 判据分两层（S1c-1）：
 *   1. **分类**（classifyToolReceipt）：一条 `*_output` → received / failed / unknown，
 *      只看结构化标记。看不懂就记 unknown，绝不替上游猜成成功。
 *   2. **归属**（freshProgressIds + advanceSteps）：call_id 必须落在台账的分派记录里
 *      （桥接真的发布过这一次调用），才按记录里的 stepId 落到**那一步**上；按数量推进
 *      会把"一步多工具"推成两步。
 */

import type { ReceiptKind, ToolReceipt, TurnState } from './types.ts';

/**
 * 结构化失败标记 —— 只有这四个，正文一个字都不看。
 *
 * 为什么禁止匹配正文（§6 S1 第 3 条）：工具回执可以合法包含 `ERROR` 字样（日志、
 * grep 结果、编译输出），按文本判失败会把**成功**的执行判成失败，逼出一轮多余的重试；
 * 反过来，真实失败也可能被模型改写成"已完成"的措辞。判据只能来自协议位的结构化事实。
 */
const FAILURE_MARKERS: ReadonlyArray<(output: Record<string, unknown>) => boolean> = [
  (output) => output.ok === false,
  (output) => output.success === false,
  (output) => isNonEmpty(output.error),
];

/** 非空：null/undefined/false/空串/空数组/空对象都算"没有错误信息"。 */
function isNonEmpty(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === '') return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length > 0;
  return true;
}

/**
 * 把一条 `*_output` 项分类。纯函数：不读台账、不管步数、不看正文。
 *
 * 形状不认识（不是对象、不是 `*_output`、缺 call_id）→ unknown：这种回执连"对应哪
 * 一次发布"都答不了，让它算进展等于把归属判据整个取消。
 */
export function classifyToolReceipt(item: unknown): ToolReceipt {
  if (!item || typeof item !== 'object') return { callId: '', kind: 'unknown' };
  const record = item as Record<string, unknown>;
  if (!String(record.type ?? '').endsWith('_output')) return { callId: '', kind: 'unknown' };
  const callId = String(record.call_id ?? '').trim();
  if (!callId) return { callId: '', kind: 'unknown' };
  if (record.is_error === true) return { callId, kind: 'failed' };
  const output = record.output;
  // 文本回执结构正常：正文里有什么字样都不影响分类（那条红线由 FAILURE_MARKERS 守住）。
  if (output && typeof output === 'object') {
    const markers = output as Record<string, unknown>;
    if (FAILURE_MARKERS.some((marker) => marker(markers))) return { callId, kind: 'failed' };
  }
  return { callId, kind: 'received' };
}

/**
 * 当前回合里已经发生的工具往返（不含桥接注入）。
 *
 * 台账用它做三件事：判断"这一步是否真的执行过"（completedIds 的计数口径不动）、给选择点
 * 回合的分派预算计数，以及把回执分类交给观测（receipts）。
 *
 * 回执只带 call_id，工具名得从同一次输入里那条 `*_call` 项取：耗尽说明要写"最后失败
 * 的是哪个工具"，而工具名属于调用项、不属于回执项。先扫一遍调用项建表再配回执，是因为
 * 两者的先后顺序由客户端决定，不能靠"调用一定在回执前面"。
 */
export function turnToolRoundTrips(
  body: { input?: unknown } | null | undefined,
  userIndex = -1,
): { callIds: string[]; completedIds: string[]; receipts: ToolReceipt[] } {
  const input = Array.isArray(body?.input) ? body!.input as any[] : [];
  const callIds: string[] = [];
  const toolNames = new Map<string, string>();
  for (let index = userIndex + 1; index < input.length; index += 1) {
    const item = input[index];
    if (!String(item?.type || '').endsWith('_call')) continue;
    const id = String(item.call_id || item.id || '').trim();
    if (!id) continue;
    callIds.push(id);
    const name = String(item.name || '').trim();
    if (name) toolNames.set(id, name);
  }
  const completedIds: string[] = [];
  const receipts: ToolReceipt[] = [];
  for (let index = userIndex + 1; index < input.length; index += 1) {
    const item = input[index];
    if (!String(item?.type || '').endsWith('_output')) continue;
    const receipt = classifyToolReceipt(item);
    // 有名字才带上这个键：缺名字时形状保持 {callId, kind}，调用方按形状比对的用例不吃惊。
    const tool = receipt.callId ? toolNames.get(receipt.callId) : '';
    if (tool) receipt.tool = tool;
    receipts.push(receipt);
    // 计数口径与分类口径分开：缺 call_id 的回执没有身份，进不了任何按 ID 记的表。
    if (receipt.callId) completedIds.push(receipt.callId);
  }
  return { callIds, completedIds, receipts };
}

/**
 * 挑出本次观测里"已验证进展"，并计入已授信集合。三个条件缺一不可：
 *
 *   1. **matched**：call_id 在 dispatchRecords 里 —— 桥接自己发布过这一次调用。客户端
 *      自带的历史回执匹配不上，上游换一批 result ID 也匹配不上，"无限续杯"在这里断掉。
 *   2. **kind 是 received**：failed 与 unknown 都不算进展——失败是"没做成"，unknown 是
 *      "我不会读"。两者都不许刷新额度（否则失败循环靠换 ID 就能一直续命）。
 *   3. **新**：不在 progressCredited 里，且同一批里只算第一次出现（同一 call_id 在一批里
 *      重复出现是一条回执被复制，不是做了一件事）。
 *
 * @returns 真正新计入进展的 call_id（调用方只看数量决定要不要刷新额度）
 */
export function freshProgressIds(state: TurnState, completedIds: string[]): string[] {
  return observeProgress(state, completedIds).verified;
}

/** 一次观测的两种口径：归属命中（matched）与已验证进展（verified）。 */
export interface ObservationProgress {
  /**
   * 本次观测里匹配上分派记录的回执数（call_id 去重）。
   *
   * 只看**归属**，不看分类：失败的回执也是"桥接发的那一次调用回来了"，这个数回答的是
   * "回执能不能对上发布"，与"这算不算做成了"分开计（后者是 verified）。去重只由观测键
   * 承担：同一观测键重放不再计一次（见 budget.chargeObservation）。
   */
  matched: number;
  /** 本次观测里真正新计入进展的 call_id（既刷新额度的候选，也用于定位步骤）。 */
  verified: string[];
}

/**
 * 把一批回执观测一次：同时给出 matched 与 verified。
 *
 * 判据与上一版完全一致（matched / received / 新），只是把"归属命中"也数出来——面板要
 * 分清"回执对上了"和"回执证明了进展"，否则"上游在回执、但一步都没做成"这种循环在统计
 * 上看起来与正常推进一样。
 */
export function observeProgress(state: TurnState, completedIds: string[]): ObservationProgress {
  const verified: string[] = [];
  const seen = new Set<string>();
  let matched = 0;
  for (const value of completedIds) {
    const id = String(value);
    if (seen.has(id)) continue;
    seen.add(id);
    if (!state.dispatchRecords.has(id)) continue;
    matched += 1;
    // 已计入过的不再算进展：同一 call_id 换内容也不许把额度再刷新一次。
    if (state.progressCredited.has(id)) continue;
    if (state.receiptKinds.get(id) !== 'received') continue;
    state.progressCredited.add(id);
    verified.push(id);
  }
  return { matched, verified };
}

/**
 * 一个已落地的工具结果 = **它对应的那一步**被执行过（不是"随便推进一步"）。
 *
 * 为什么不再按数量推进：一次分派可以带多个调用（一步多工具），两条成功回执都落在同一个
 * stepId 上；按 freshCount 推进就会把下一步一起推开，那一步再也不会被执行。定位只走
 * progressCredited × dispatchRecords —— 数据在台账里，"哪一步"这件事只能由分派记录回答。
 *
 * 参数 freshCount 只表示"本次观测有没有新的已验证进展"（budget 的判据），不参与定位。
 *
 * 只从"已经声明待办"之后算起：声明之前的发布记录 stepId 为 null，那些回执照样算进展、
 * 照样刷新额度，但不替任何一步记完成——否则第一个待办步骤会凭空变成已完成。
 *
 * @returns 本次观测**新推成完成**的步骤数：budget 的另一个归零来源就是它（"产生了新步骤
 * 完成"），所以这里必须把"真的变了"数出来，而不是把"有进展"当成"有步骤完成"。
 */
export function advanceSteps(state: TurnState, freshCount: number): number {
  if (!freshCount) return 0;
  const credited = new Set<string>();
  for (const id of state.progressCredited) {
    const stepId = state.dispatchRecords.get(id)?.stepId;
    if (stepId) credited.add(stepId);
  }
  if (!credited.size) return 0;
  let completed = 0;
  state.steps = state.steps.map((step) => {
    if (!credited.has(step.id) || step.done) return step;
    completed += 1;
    return { ...step, done: true };
  });
  // stepsDone 的语义不变：**前缀**已完成数（observe 用它派生 done，不认空洞）。
  let prefix = 0;
  while (prefix < state.steps.length && state.steps[prefix].done) prefix += 1;
  state.stepsDone = Math.max(state.stepsDone, prefix);
  return completed;
}
