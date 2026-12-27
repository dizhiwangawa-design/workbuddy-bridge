/**
 * turn 模块的公开边界。
 *
 * 依赖方向（只允许从上往下）：
 *   controller (运行时侧) → ledger → budget → progress
 *   decision → choice / prompt / action-signature
 *   ledger / decision → declaration / identity
 *
 * 协议层只从这里取用回合能力，不直接引用内部文件——这样拆分方式可以继续演进，
 * 调用方不受影响。
 */

export {
  createDeclarationStreamFilter,
  extractTurnDeclaration,
  parseTurnDeclaration,
  scanDeclarationStream,
} from './declaration.ts';
export type { DeclarationStreamSlice } from './declaration.ts';
export {
  CONTINUATION_INSTRUCTION_HEAD,
  blockingDetailsOf,
  blockingMessage,
  choiceMismatchMessage,
  joinVisible,
} from './prompt.ts';
export type { BlockingDetails } from './prompt.ts';
export { hashTurnKey, inputItemText, isBridgeInjection, userTurnOf } from './identity.ts';
// actionSignature 是动作身份的唯一出口；callSignature 是同实现的兼容名。
export { actionSignature, callSignature, canonical, sameAction } from './action-signature.ts';
export {
  callMatchesOption,
  confirmsPendingAction,
  deriveUserGrant,
  parseChoiceReply,
  pendingActionMessage,
  pendingActionsMessage,
  verifyChoiceAction,
} from './choice.ts';
export { classifyToolReceipt, observeProgress, turnToolRoundTrips } from './progress.ts';
export type { ObservationProgress } from './progress.ts';
export {
  MAX_AUTO_ROUNDS,
  MAX_NO_PROGRESS,
  MAX_STEP_RESCUES,
  budgetKeyOf,
  chargeObservation,
  nextPublishStepId,
  stepRescueExhausted,
} from './budget.ts';
export { createTurnLedger } from './ledger.ts';
export { createTurnController } from './controller.ts';
export type { ConversationKeys, PublishedCall, TurnLedger } from './ledger.ts';
export type { ObserveResult, RoundFacts, TurnController, TurnRound } from './controller.ts';
export { decideTurn, resolveAllowedCalls } from './decision.ts';
export type { AllowlistBoundary, AllowlistInput, AllowlistOutcome } from './decision.ts';
export type {
  BindResponseInput,
  BindResponseOutcome,
  ChoiceAction,
  ChoiceActions,
  ChoiceConsumption,
  ChoicePoint,
  DecideTurnInput,
  DecisionAction,
  DispatchRecord,
  DeclarationState,
  LedgerWait,
  ReceiptKind,
  ResponseBinding,
  RoundObservation,
  ToolCall,
  ToolReceipt,
  TurnDecision,
  TurnDeclaration,
  TurnState,
  TurnStatus,
  TurnStep,
  WaitDeclaration,
} from './types.ts';
export type { TurnIdentity } from './identity.ts';
export type { SignatureCall } from './action-signature.ts';
