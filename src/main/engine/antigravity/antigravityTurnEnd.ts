/**
 * antigravityTurnEnd — 回合终态事件载荷（P3 第十六刀，回合状态机第二小步）。
 *
 * 从 `AntigravityAdapter.finishTurn` 搬出两个事件的**纯构建**：
 *   · `error`（若本回合有错）：`code` 缺省回落 message（消费侧据 code 做重试/提示）；
 *   · `turn.ended`：自起接续回合（`selfResumed`）在 `background` 收尾时带
 *     `backgroundKind:'task'`，并按剩余子代理活性透传 `backgroundPending`，
 *     配额错误同时透传到 error 与 turn.ended，usage 只在真有值时出现。
 *
 * 为什么不把 emit 一起搬：事件顺序（先 cancelPending → usage 广播 → error → turn.ended →
 * idle）是编排职责，留在适配器；这里只保证**载荷形状**正确且可单测。
 */
import type { UsageInfo } from '@shared/types';
import type { AcpTurnEndMeta } from '../acp/acpTurnDriver';
import {
  createInitialTurnSettlementState,
  reduceTurnSettlement,
  type CanonicalFrame,
  type TurnSettlementKernelProfile,
} from '../ir';
import type { AntigravityTaskCompletion } from './antigravityBackgroundTask';

const ANTIGRAVITY_TURN_END_PROFILE: TurnSettlementKernelProfile = {
  quietWindowMs: 2_000,
  selfResumedQuietMs: 30_000,
  noOpVerifyMs: 45_000,
  supportsSpontaneousTurns: true,
  spontaneousStopReason: 'background',
  continuationFlagMode: 'spontaneous',
  supportsNoOpReplayGuard: true,
  spontaneousShowStats: false,
  keepDurationKey: true,
  keepUsageKey: false,
  errorCodeFallbackToMessage: true,
  watchdogKillStopReason: 'error',
  settleOpenQuestionsOnTurnEnd: false,
};

export interface AntigravityTurnEndInput {
  turnId: number;
  stopReason: string;
  /** 回合是引擎自起接续（后台任务续跑），不是用户新回合。 */
  selfResumed: boolean;
  /** 本回合错误（已分类）；无错为 undefined。 */
  error?: { message: string; code?: string; transient?: boolean; quotaExhausted?: boolean };
  /** 本回合用量（`turnUsage.finish()`）；无用量为 undefined。 */
  usage?: UsageInfo;
  /** 回合时长；0/未起表时为 undefined（不伪造 0ms）。 */
  durationMs?: number;
  /** 本回合结束后仍有后台子代理或待接续结果。 */
  backgroundPending?: boolean;
  /** 解析出的模型；空串为 undefined。 */
  resolvedModel?: string;
  /** 自起接续/错误回合有用户可见输出时为 true（契约 575）。 */
  showStats?: boolean;
}

export interface AntigravityTurnEndFrames {
  errorFrame?: Extract<CanonicalFrame, { kind: 'error' }>;
  turnEndedFrame: Extract<CanonicalFrame, { kind: 'turn.ended' }>;
}

export function buildAntigravityTurnEnd(input: AntigravityTurnEndInput): AntigravityTurnEndFrames {
  const { turnId, stopReason, error } = input;
  const isSelfResumedBg = input.selfResumed && stopReason === 'background';
  const includeBgPending = isSelfResumedBg ? input.backgroundPending === true : input.backgroundPending === true ? true : undefined;
  const openState = {
    ...createInitialTurnSettlementState(turnId),
    activeTurn: {
      turnId,
      origin: (input.selfResumed ? 'continuation' : 'user') as 'continuation' | 'user',
      startedAtMs: 0,
      ...(input.selfResumed ? { backgroundKind: 'task' as const } : {}),
      keepDurationKey: true,
    },
  };
  const { frames } = reduceTurnSettlement(
    openState,
    {
      kind: 'turn.settlement',
      op: 'turn-finished',
      turnId,
      stopReason,
      ...(input.selfResumed ? {} : { backgroundKind: undefined }),
      ...(includeBgPending !== undefined ? { backgroundPending: includeBgPending } : {}),
      ...(input.usage ? { usage: input.usage } : {}),
      ...(input.durationMs && input.durationMs > 0 ? { durationMs: input.durationMs } : {}),
      ...(input.resolvedModel ? { resolvedModel: input.resolvedModel } : {}),
      ...(input.showStats !== undefined ? { showStats: input.showStats } : {}),
      ...(error
        ? {
            errorMessage: error.message,
            ...(error.code !== undefined ? { errorCode: error.code } : {}),
            ...(error.transient !== undefined ? { errorTransient: error.transient } : {}),
            ...(error.quotaExhausted ? { quotaExhausted: true } : {}),
          }
        : {}),
      emitIdle: false,
      atMs: 0,
    },
    ANTIGRAVITY_TURN_END_PROFILE,
    0,
  );
  const errorFrame = frames.find((f): f is Extract<CanonicalFrame, { kind: 'error' }> => f.kind === 'error');
  const turnEndedFrame = frames.find((f): f is Extract<CanonicalFrame, { kind: 'turn.ended' }> => f.kind === 'turn.ended');
  if (!turnEndedFrame) {
    throw new Error('reduceTurnSettlement did not produce turn.ended for antigravityTurnEnd');
  }
  return {
    ...(errorFrame ? { errorFrame } : {}),
    turnEndedFrame: {
      ...turnEndedFrame,
      resolvedModel: input.resolvedModel ? input.resolvedModel : undefined,
    },
  };
}

export interface AntigravityTurnEndMetaInput {
  readonly selfResumed: boolean;
  readonly stopReason: string;
  readonly hasVisibleOutput: boolean;
  readonly error?: { message: string; code?: string; transient?: boolean; quotaExhausted?: boolean };
  readonly backgroundPending: boolean;
  readonly resolvedModel?: string;
}

/** 计算 ACP turn.ended 附加元数据：仅当后台/错误回合确实产生了用户可见输出时才置 showStats=true（契约 575）。 */
export function prepareAntigravityTurnEndMeta(input: AntigravityTurnEndMetaInput): AcpTurnEndMeta {
  const backgroundPending =
    input.selfResumed && input.stopReason === 'background'
      ? input.backgroundPending
      : input.backgroundPending
        ? true
        : undefined;
  const showStats =
    input.hasVisibleOutput && (input.stopReason === 'background' || input.stopReason === 'error')
      ? true
      : undefined;
  return {
    ...(input.error === undefined ? {} : { error: input.error }),
    ...(backgroundPending === undefined ? {} : { backgroundPending }),
    ...(showStats === undefined ? {} : { showStats }),
    resolvedModel: input.resolvedModel || undefined,
  };
}

export interface AntigravitySpontaneousSyncHost {
  readonly selfResumed: boolean;
  readonly projectingTranscript: boolean;
  readonly hasTurnResponse: boolean;
  readonly stopReason: string;
  readonly syncTranscript: () => {
    runningTaskIds: string[];
    taskState: { startedTaskIds: readonly string[]; completions: readonly AntigravityTaskCompletion[] };
    contextUsed?: number;
    usage?: UsageInfo;
  };
  readonly applyTranscriptUsage: (summary: { contextUsed?: number; usage?: UsageInfo }) => void;
  readonly bindSubagentsFromTranscript: () => void;
  readonly scheduleSubagentBinding: () => void;
  readonly promoteBackgroundAtTurnEnd: (
    runningTaskIds: string[],
    taskState: { startedTaskIds: readonly string[]; completions: readonly AntigravityTaskCompletion[] },
  ) => void;
}

/** ACP 侧静默收口的自起接续回合：推进转录游标与步号、补账 CHECKPOINT/PLANNER 用量并推进新派发后台态。 */
export function syncAntigravitySpontaneousTurnEnd(host: AntigravitySpontaneousSyncHost): void {
  if (!host.selfResumed || host.projectingTranscript || host.hasTurnResponse || host.stopReason === 'cancelled') {
    return;
  }
  const sync = host.syncTranscript();
  host.applyTranscriptUsage(sync);
  host.bindSubagentsFromTranscript();
  host.scheduleSubagentBinding();
  host.promoteBackgroundAtTurnEnd(sync.runningTaskIds, sync.taskState);
}
