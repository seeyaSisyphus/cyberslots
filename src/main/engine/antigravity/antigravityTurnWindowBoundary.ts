/**
 * antigravityTurnWindowBoundary — Antigravity 多波次单回合 ACP 交付边界判定。
 *
 * 协议事实（agy 1.5.x+ 实测）：
 *   单次 ACP `session/prompt` 回合内可能经历多轮「PLANNER_RESPONSE(toolCalls=[]) → SYSTEM_MESSAGE
 *   → 后续 PLANNER_RESPONSE(...)」的自唤醒续跑，直到最后一次终结 PLANNER_RESPONSE 后才返回
 *   `PromptResponse(end_turn)`；而回合结束后的竞态窗内也可能已有下一回合的 `SYSTEM_MESSAGE`
 *   与 `PLANNER_RESPONSE` 落盘（尚未经本回合 ACP 流出）。
 *
 * 本模块仅凭本回合 ACP 真实交付的文本尾部、非空白文本总长与工具调用数，在窗口事件中定位
 * 「已确认由本回合 ACP 交付的最末步骤索引」：
 *   · 位于该索引之前的 `SYSTEM_MESSAGE` 属于同回合中段通知，绝不因前序空工具 PLANNER 截断；
 *   · 位于该索引之后的 `SYSTEM_MESSAGE` 仍严格截断，留给尾随器投影下一回合。
 */

import type { AntigravityTaskCompletion } from './antigravityBackgroundTask';
import type { AntigravitySubagentFailure, AntigravitySubagentMessage } from './antigravityContinuation';
import type { AntigravityTranscriptStep } from './antigravityTranscriptWatch';

export interface AntigravityWindowStepHost {
  readonly cwd: string;
  readonly turnActive: boolean;
  readonly hasUnboundTranscriptBinding: boolean;
  hasSubagentChild(childId: string): boolean;
  bindFromTranscript(): void;
  settleSwarmMessage(msg: AntigravitySubagentMessage, expectContinuation: boolean | undefined): void;
  markSubagentMessageHandled(msg: AntigravitySubagentMessage): void;
  markSubagentFailureHandled(failure: AntigravitySubagentFailure): void;
  completeSettledWindowWakeup(msg: AntigravitySubagentMessage, stepIndex?: number, wakeupCount?: number): boolean;
  clearBackgroundFailureLatch(): void;
  settleSubagentCompletion(msg: AntigravitySubagentMessage, expectContinuation: boolean | undefined): void;
  failSettledWindowWakeup(failure: AntigravitySubagentFailure, stepIndex?: number, wakeupCount?: number): unknown;
  failWorker(failure: AntigravitySubagentFailure): void;
  settleSubagentFailure(failure: AntigravitySubagentFailure, settled: unknown): void;
  reactivateFromTranscriptWindow(childId: string, wakeupCount: number): boolean;
  upsertPlannerCall(call: { resultStepIndex: number; name: string; args: Record<string, unknown> }): void;
  handleGenericStep(step: Extract<AntigravityTranscriptStep, { kind: 'generic' }>): boolean;
  linkBackgroundTask(taskId: string): void;
  settleWorkflowTask(task: AntigravityTaskCompletion): boolean;
  hasCommandTask(taskId: string): boolean;
  hasUnlinkedCommandTasks(): boolean;
  settleCommandTask(task: AntigravityTaskCompletion, expectContinuation?: boolean): void;
}

export function buildWindowStepRouteCallbacks(host: AntigravityWindowStepHost, prePrompt: boolean) {
  return {
    onBeforeSubagentSteps: () => {
      if (!prePrompt || host.hasUnboundTranscriptBinding) {
        host.bindFromTranscript();
      }
    },
    onSwarmSubagentMessage: (msg: AntigravitySubagentMessage, hasLaterPlanner: boolean) =>
      host.settleSwarmMessage(msg, prePrompt || hasLaterPlanner ? false : undefined),
    onMarkSubagentMessageHandled: (msg: AntigravitySubagentMessage) => host.markSubagentMessageHandled(msg),
    onMarkSubagentFailureHandled: (failure: AntigravitySubagentFailure) => host.markSubagentFailureHandled(failure),
    onFinalSubagentMessage: (
      childId: string,
      msg: AntigravitySubagentMessage,
      hasLaterPlanner: boolean,
      hadWakeupBefore: boolean,
      lastWakeupStepIndex?: number,
      wakeupCount?: number,
    ) => {
      if (!host.hasSubagentChild(childId) && hadWakeupBefore) {
        if (host.completeSettledWindowWakeup(msg, lastWakeupStepIndex, wakeupCount)) {
          host.clearBackgroundFailureLatch();
        }
        return;
      }
      host.settleSubagentCompletion(msg, prePrompt || hasLaterPlanner ? false : undefined);
    },
    onFinalSubagentFailure: (
      childId: string,
      failure: AntigravitySubagentFailure,
      hadWakeupBefore: boolean,
      lastWakeupStepIndex?: number,
      wakeupCount?: number,
    ) => {
      const settled =
        !host.hasSubagentChild(childId) && hadWakeupBefore
          ? host.failSettledWindowWakeup(failure, lastWakeupStepIndex, wakeupCount)
          : undefined;
      if (prePrompt) {
        if (!settled) host.failWorker(failure);
        return;
      }
      host.settleSubagentFailure(failure, settled);
    },
    onTrailingSubagentWakeup: (childId: string, wakeupCount: number) =>
      host.reactivateFromTranscriptWindow(childId, wakeupCount),
    onWorkflowPlannerCall: (call: { resultStepIndex: number; name: string; args: Record<string, unknown> }) => {
      if (!prePrompt) host.upsertPlannerCall(call);
    },
    onGenericStep: (step: Extract<AntigravityTranscriptStep, { kind: 'generic' }>) => {
      if (prePrompt) return false;
      return host.handleGenericStep(step);
    },
    onBackgroundTaskStarted: (taskId: string) => {
      if (prePrompt || !host.turnActive) host.linkBackgroundTask(taskId);
    },
    onTaskCompletion: (task: AntigravityTaskCompletion, startedTaskIds: ReadonlySet<string>) => {
      if (prePrompt) {
        if (!host.settleWorkflowTask(task)) {
          host.settleCommandTask(task, false);
        }
        return;
      }
      if (
        !host.settleWorkflowTask(task) &&
        (host.hasCommandTask(task.taskId) ||
          ((!host.turnActive || !startedTaskIds.has(task.taskId)) && host.hasUnlinkedCommandTasks()))
      ) {
        host.settleCommandTask(task);
      }
    },
  };
}

export interface AntigravityAcpTurnEvidence {
  /** 本回合经 ACP `agent_message_chunk` 交付的文本尾部（最近 2048 字符）。 */
  readonly textTail: string;
  /** 本回合经 ACP `agent_message_chunk` 交付的非空白字符总长。 */
  readonly textNonWsLen: number;
  /** 本回合经 ACP `tool_call` 交付的父会话工具调用总数。 */
  readonly toolCallCount: number;
}

export interface TurnWindowBoundaryEvent {
  readonly step?: {
    readonly kind: string;
    readonly content?: string;
    readonly incomplete?: true;
    readonly toolCalls?: readonly unknown[];
  };
}

/** 统计非空白字符数（ACP 会在多段正文之间插入额外换行，按非空白字符比对消除格式噪声）。 */
export function countNonWhitespace(text: string): number {
  if (!text) return 0;
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code > 32 && code !== 160 && code !== 0x3000) count += 1;
  }
  return count;
}

function normalizeTextTail(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function plannerContentMatchesTail(acpTailNorm: string, plannerContent: string): boolean {
  const planNorm = normalizeTextTail(plannerContent);
  if (!acpTailNorm || !planNorm) return false;
  if (acpTailNorm.length >= planNorm.length) {
    return acpTailNorm.endsWith(planNorm);
  }
  return planNorm.endsWith(acpTailNorm);
}

/**
 * 返回窗口内「可确认已被本回合 ACP 交付」的最末事件下标；无足够证据时返回 -1（退回保守截断）。
 *
 * 判定不变量：
 *   1. `cumTextNonWs` 一旦超过 `evidence.textNonWsLen`（已进入尚未经本回合 ACP 播放的后续回合正文），立即停止；
 *   2. 仅当某个 `planner` 步骤满足「正文尾部命中 `evidence.textTail`」或「携带工具调用且累计工具数
 *      `<= evidence.toolCallCount`」时，推进已确认边界；
 *   3. 文本与工具均为空证据时恒返回 -1，绝不误跨后继回合。
 */
export function resolveAcpConfirmedEndIndex(
  events: readonly TurnWindowBoundaryEvent[],
  evidence: AntigravityAcpTurnEvidence | undefined,
): number {
  if (!evidence) return -1;
  const hasTextEvidence = evidence.textNonWsLen > 0;
  const hasToolEvidence = evidence.toolCallCount > 0;
  if (!hasTextEvidence && !hasToolEvidence) return -1;

  const acpTailNorm = hasTextEvidence ? normalizeTextTail(evidence.textTail) : '';
  let cumTextNonWs = 0;
  let cumToolCalls = 0;
  let confirmedIdx = -1;

  for (let i = 0; i < events.length; i += 1) {
    const step = events[i]?.step;
    if (!step || step.kind !== 'planner') continue;
    const stepTools = step.toolCalls?.length ?? 0;
    const stepText = step.content ?? '';
    const stepTextNonWs = countNonWhitespace(stepText);
    cumToolCalls += stepTools;
    cumTextNonWs += stepTextNonWs;

    if (hasTextEvidence && cumTextNonWs > evidence.textNonWsLen) break;
    if (!hasTextEvidence && hasToolEvidence && cumToolCalls > evidence.toolCallCount) break;

    const textMatched =
      hasTextEvidence && stepTextNonWs > 0 && plannerContentMatchesTail(acpTailNorm, stepText);
    const toolMatched =
      hasToolEvidence && stepTools > 0 && cumToolCalls <= evidence.toolCallCount;

    if (textMatched || toolMatched) {
      confirmedIdx = i;
    }
  }
  return confirmedIdx;
}

export interface TurnWindowStopDecisionInput {
  readonly index: number;
  readonly acpConfirmedEndIdx: number;
  readonly seenTerminalPlanner: boolean;
  readonly tailBoundary: number;
  readonly isSystemNotify: boolean;
  readonly isSubagentNotify: boolean;
  readonly isNewStep: boolean;
  readonly stopOnSubagentNotify: boolean;
  readonly hasLookaheadMatch: () => boolean;
}

/** 判定 `scanTurnWindow` 是否应在当前事件处截断（保留尾随/下轮通知给尾随器）。 */
export function shouldBreakTurnWindowScan(input: TurnWindowStopDecisionInput): boolean {
  if (input.acpConfirmedEndIdx >= 0 && input.index < input.acpConfirmedEndIdx) return false;
  if (
    (input.seenTerminalPlanner && input.isSystemNotify) ||
    (input.index > input.tailBoundary && (input.isSubagentNotify || input.isSystemNotify))
  ) {
    return true;
  }
  if (
    input.stopOnSubagentNotify &&
    (input.isSubagentNotify || (input.isNewStep && input.isSystemNotify)) &&
    !input.hasLookaheadMatch()
  ) {
    return true;
  }
  return false;
}

export interface DrainUnreadTailOptions<TStep extends { stepIndex: number }> {
  readonly resolved: string | undefined;
  readonly prevFile: string | undefined;
  readonly watchOffset: number;
  readonly maxSeenStepIndex: number;
  readonly fileSizeOf: (file: string) => number;
  readonly findOffsetAfterStep: (file: string, minStepIndex: number) => number;
  readonly streamCompleteLines: (
    file: string,
    offset: number,
    onLine: (line: string) => void,
  ) => { consumedOffset: number };
  readonly parseStep: (line: string) => TStep | undefined;
}

/** 读取 `[watchOffset .. EOF]` 内未消费步骤并计算推进后的游标与最大步号。 */
export function collectUnreadTailSteps<TStep extends { stepIndex: number }>(
  opts: DrainUnreadTailOptions<TStep>,
): { file: string | undefined; watchOffset: number; maxSeenStepIndex: number; steps: TStep[] } {
  if (!opts.resolved) {
    return { file: opts.prevFile, watchOffset: opts.watchOffset, maxSeenStepIndex: opts.maxSeenStepIndex, steps: [] };
  }
  const startOffset =
    opts.prevFile !== opts.resolved || opts.fileSizeOf(opts.resolved) < opts.watchOffset
      ? opts.findOffsetAfterStep(opts.resolved, opts.maxSeenStepIndex)
      : opts.watchOffset;
  let maxSeen = opts.maxSeenStepIndex;
  const steps: TStep[] = [];
  const { consumedOffset } = opts.streamCompleteLines(opts.resolved, startOffset, (line) => {
    const step = opts.parseStep(line);
    if (!step || step.stepIndex <= maxSeen) return;
    maxSeen = step.stepIndex;
    steps.push(step);
  });
  return { file: opts.resolved, watchOffset: consumedOffset, maxSeenStepIndex: maxSeen, steps };
}

export interface UnreadTailStepLike {
  readonly kind: string;
  readonly status?: string;
  readonly backgroundTaskId?: string;
  readonly taskCompletion?: AntigravityTaskCompletion;
  readonly subagentMessage?: AntigravitySubagentMessage;
  readonly subagentFailure?: AntigravitySubagentFailure;
}

export interface FlushUnreadBackgroundCallbacks {
  readonly onBeforeSystemSettle?: () => void;
  readonly onBackgroundTaskStarted?: (taskId: string) => void;
  readonly onTaskCompletion: (task: AntigravityTaskCompletion) => void;
  readonly onSubagentMessage: (msg: AntigravitySubagentMessage) => void;
  readonly onSubagentFailure: (failure: AntigravitySubagentFailure) => void;
}

/**
 * 新用户 prompt 跳游标前同步冲刷尚未消费的后台终态通知（契约 654：均按无接续结算，不打开投影回合）。
 * 返回 `sawNonSystem` 供适配器决定是否需要在发新 prompt 前同步 ACP 转录游标。
 */
export function flushUnreadBackgroundSteps(
  steps: readonly UnreadTailStepLike[],
  cb: FlushUnreadBackgroundCallbacks,
): { flushed: number; sawNonSystem: boolean } {
  if (steps.length === 0) return { flushed: 0, sawNonSystem: false };
  let flushed = 0;
  let sawNonSystem = false;
  let preparedSystem = false;
  for (const step of steps) {
    if (step.kind === 'system') {
      if (!preparedSystem) {
        preparedSystem = true;
        cb.onBeforeSystemSettle?.();
      }
      if (step.subagentFailure) {
        cb.onSubagentFailure(step.subagentFailure);
        flushed += 1;
      } else if (step.taskCompletion) {
        cb.onTaskCompletion(step.taskCompletion);
        flushed += 1;
      } else if (step.subagentMessage) {
        cb.onSubagentMessage(step.subagentMessage);
        flushed += 1;
      }
      continue;
    }
    sawNonSystem = true;
    if (step.kind === 'generic' && step.status === 'RUNNING' && step.backgroundTaskId) {
      cb.onBackgroundTaskStarted?.(step.backgroundTaskId);
    }
  }
  return { flushed, sawNonSystem };
}

