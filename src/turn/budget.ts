/**
 * 无进展预算。
 *
 * 计数单位是**观测键**而不是"上游又回了一轮"：同一个键再次出现，说明这是同一
 * 请求的重复观测，或者同一结果的重放，两者都不该再扣一次预算，更不该被算成进展。
 *
 * 额度只由两种事实刷新（S1c-2）：
 *   1. **新步骤完成**：本次观测真的把某一步从未完成推成已完成（advanceSteps 的返回值）；
 *   2. **novel 签名的 received 回执**：这个动作签名在本回合此前**没有**发布过。
 * 同一签名换一批回执 ID 既不满足 1 也不满足 2，所以"变换 ID 不补充额度"（REPAIR-PLAN:43）。
 */

import { advanceSteps, observeProgress } from './progress.ts';
import type { TurnState } from './types.ts';

/** 默认允许的连续无进展轮数。跨请求累计，Codex 再发一次请求不等于有了进展。 */
export const MAX_NO_PROGRESS = 1;

/**
 * 每一步允许的**无进展救援**次数：首发不算救援，所以同一步最多发布 2 次
 * （REPAIR-PLAN:25 的 R1 行：默认同一步最多一次无进展救援）。
 *
 * 与 MAX_NO_PROGRESS 是两条独立的刹车：预算回答"这一回合还有没有额度"，
 * 这里回答"这一步已经被试过几次"。回执全是纯文本（分类只能是 received）时预算会被
 * 这一步一步地消耗，而"同一步第 3 次发布"必须被这条挡住，不能等预算自己算完。
 */
export const MAX_STEP_RESCUES = 1;

/**
 * 跨请求的**桥接自动采样轮数**上限：桥接自己发起的续跑轮（内部救援 + 一次性宽限）
 * 一共允许 8 轮。它限的不是用户回合数，也不是上游调用数，而是"桥接替用户多要了几轮"。
 *
 * 8 是**实验值，不是校准结果**：主计划要求这个值由正常长任务基线校准，而本环境拿不到
 * 基线，所以先取一个小而能被观察到的值跑实验。真机基线出来之后必须复核（复核方法见
 * SCHEME-B-COMPLETE-PLAN.md §7）——复核方向是"正常长任务会不会被它提前截断"，
 * 在那之前不要把诊断结论当成校准结论。
 */
export const MAX_AUTO_ROUNDS = 8;

/** 观测键：输入项数 + 已完成结果数。 */
export function budgetKeyOf(inputItemCount: number, completedIdsCount: number): string {
  return `${Number(inputItemCount) || 0}:${completedIdsCount}`;
}

/**
 * 下一次发布若发生，会落到哪一步上：第一个还没完成的步骤（没有待办时为 null）。
 *
 * 归属口径与 ledger.noteDispatch 完全一致——发布记录的 stepId、每步的 attempt 计数、
 * 每步的救援上限读的都是这一个函数，散成两份就会一边数一边不数。
 */
export function nextPublishStepId(state: TurnState): string | null {
  const step = state.steps.find((candidate) => !candidate.done);
  return step ? step.id : null;
}

/**
 * 这一步是否已经用完了它的发布次数。
 *
 * 判据只读 stepAttempts（发布计数），不看回执分类、不看正文：纯文本回执会被判成
 * received，那时只有"试过几次"这个事实还能挡住同一动作的第 3 次发布。
 */
export function stepRescueExhausted(
  state: TurnState | null | undefined,
  maxStepRescues = MAX_STEP_RESCUES,
): boolean {
  if (!state) return false;
  const stepId = nextPublishStepId(state);
  if (!stepId) return false;
  return (state.stepAttempts.get(stepId) ?? 0) >= 1 + maxStepRescues;
}

/**
 * 用一次观测推进预算。
 *
 * 归零只有两个来源（见文件头）：产生了**新步骤完成**，或产生了**novel 签名的 received
 * 回执**。同一签名换一批回执 ID 走的是 else 分支——这正是 R1"无限续杯"剩下的那个口子。
 *
 * @returns 是否真的消耗了一次预算名额（同一个观测键重复出现返回 false）
 */
export function chargeObservation(
  state: TurnState,
  { inputItemCount = 0, completedIds = [] }: { inputItemCount?: number; completedIds?: string[] } = {},
): boolean {
  const budgetKey = budgetKeyOf(inputItemCount, completedIds.length);
  if (state.budgetKey === budgetKey) {
    // 同一观测键的重放：既不扣费也不计数。观测量清零是刻意的——重放不是一次新的观测，
    // 记一次就等于把"回执到过一次"记成两次（计数器只认结构事实，不认重复投递）。
    state.lastObservation = { receiptMatched: 0, progressVerified: 0 };
    return false;
  }
  state.budgetKey = budgetKey;
  // 归属判据在 progress.ts：matched 只是观测量（失败回执也归属成功），能刷新额度的
  // 必须是"新的 + 分类为 received"那部分。
  const progress = observeProgress(state, completedIds);
  state.lastObservation = {
    receiptMatched: progress.matched,
    progressVerified: progress.verified.length,
  };
  const completedSteps = advanceSteps(state, progress.verified.length);
  // novel 只在分派记录里有（兼容形态没有 call_id，就没有记录）：读不到一律按"不 novel"
  // 处理，方向更严——宁可多消耗一次额度，也不靠缺失的记录刷新它。
  const novelProgress = progress.verified
    .some((id) => state.dispatchRecords.get(id)?.novel === true);
  if (completedSteps > 0 || novelProgress) {
    state.noProgress = 0;
  } else {
    state.noProgress += 1;
  }
  return true;
}
