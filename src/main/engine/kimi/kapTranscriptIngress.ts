/**
 * 兼容出口：KapTranscriptIngress 的公开面。
 * 共享状态/核心投影在 kapTranscriptIngressBase；task/subagent/background 等
 * 任务实体投影在 kapTranscriptIngressTasks（继承同一套 protected 状态，不复制）。
 */
import { KapTranscriptIngressTasks } from './kapTranscriptIngressTasks';

export {
  engineTurnOrdinal,
  goalToLegacySnapshot,
  mapTurnOutcomeToReason,
  mergeGoal,
} from './kapTranscriptIngressBase';
export type {
  KapAgentState,
  KapAuditSummary,
  KapConvAgentState,
  KapLeafLogger,
  KapRetryPhase,
  KapStoredTurn,
  KapSubagentPolicyPort,
  KapTranscriptIngressDeps,
  KapTranscriptStoreLike,
  MergeGoalInput,
  StepUsage,
  TranscriptRetry,
  TranscriptTask,
} from './kapTranscriptIngressBase';
export { buildKapInternalEvent } from './kapTranscriptIngressTasks';

export class KapTranscriptIngress extends KapTranscriptIngressTasks {}
