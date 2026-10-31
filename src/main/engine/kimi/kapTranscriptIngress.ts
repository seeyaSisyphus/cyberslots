/**
 * 兼容出口：KapTranscriptIngress 的公开面保持不变。
 * 共享状态/核心投影在 kapTranscriptIngressBase；task/subagent/background 等
 * 任务实体投影在 kapTranscriptIngressTasks（继承同一套 protected 状态，不复制）。
 */
import { KapTranscriptIngressTasks } from './kapTranscriptIngressTasks';

export { engineTurnOrdinal, goalToLegacySnapshot, mergeGoal } from './kapTranscriptIngressBase';
export type {
  KapAgentState,
  KapApplyResult,
  KapAuditSummary,
  KapFrameState,
  KapLeafLogger,
  KapRetryPhase,
  KapStepEntry,
  KapSubagentPolicyPort,
  KapTranscriptIngressDeps,
  KapTranscriptStoreLike,
  KapTurnEntry,
  MergeGoalInput,
  StepUsage,
  TranscriptAttachment,
  TranscriptFrame,
  TranscriptInteraction,
  TranscriptMarker,
  TranscriptMeta,
  TranscriptOp,
  TranscriptOpsFrame,
  TranscriptOpsPayload,
  TranscriptPrompt,
  TranscriptResetFrame,
  TranscriptResetPayload,
  TranscriptRetry,
  TranscriptSnapshot,
  TranscriptStep,
  TranscriptTask,
  TranscriptTaskRef,
  TranscriptTodo,
  TranscriptTurn,
} from './kapTranscriptIngressBase';
export { buildKapInternalEvent } from './kapTranscriptIngressTasks';

export class KapTranscriptIngress extends KapTranscriptIngressTasks {}
