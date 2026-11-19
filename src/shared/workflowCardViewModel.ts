/**
 * workflowCardViewModel — 动态工作流卡（WorkflowCard）的双端纯派生视图模型。
 *
 * 将桌面 `WorkflowCard.tsx` 与手机 `TurnParts.tsx` 中重复的完成人数统计、
 * 单阶段进度态/结局分解态、统计行显示判据、底部扫描线门禁与实时计时算术
 * 合一至本模块（复用 `workflowMemberTally` / `workflowSummaryRender` / `workflowFailureView`）。
 */

import { isWorkflowHeaderExpanded, type WorkflowCardExpansion } from './workflowCardState';
import { workflowFailureView, type WorkflowFailureView } from './workflowFailure';
import { workflowMemberTally } from './workflowMembers';
import {
  workflowSummaryRender,
  type WorkflowSummaryPhaseLike,
  type WorkflowSummaryRender,
} from './workflowOutcome';
import {
  workflowStatusLabelKey,
  workflowStatusTone,
  type WorkflowStatusTone,
} from './workflowStatus';

export interface WorkflowUsageView {
  readonly totalTokens: number;
  readonly toolUses: number;
  readonly durationMs: number;
}

export interface WorkflowPhaseViewModel {
  readonly summary: WorkflowSummaryRender;
  readonly totalAgents: number;
  readonly isPhaseRunning: boolean;
  readonly isPhaseFailed: boolean;
  readonly isPhaseDone: boolean;
  readonly isPhaseEmpty: boolean;
}

export function countDoneAgentsInPhase(phase: WorkflowSummaryPhaseLike): number {
  let count = 0;
  for (const agent of phase.agents) {
    if (agent.state === 'done' || agent.state === 'failed' || agent.state === 'cancelled') {
      count += 1;
    }
  }
  return count;
}

/** 推导单个阶段的渲染计划与四态标志（运行态 `done/total` vs 终态结局分解）。 */
export function deriveWorkflowPhaseState(
  phase: WorkflowSummaryPhaseLike,
  active: boolean,
): WorkflowPhaseViewModel {
  const totalAgents = phase.agents.length;
  let runningAgents = 0;
  let doneAgents = 0;
  let failedAgents = 0;
  for (const agent of phase.agents) {
    if (agent.state === 'running') runningAgents += 1;
    else if (agent.state === 'done') doneAgents += 1;
    else if (agent.state === 'failed') failedAgents += 1;
  }
  const agentsDone = countDoneAgentsInPhase(phase);
  const isPhaseRunning = active && runningAgents > 0;
  const isPhaseFailed = failedAgents > 0 && !isPhaseRunning;
  const isPhaseDone = totalAgents > 0 && doneAgents === totalAgents;
  const isPhaseEmpty = totalAgents === 0;
  const summary = workflowSummaryRender({
    active,
    agentsDone,
    agentsTotal: totalAgents,
    phases: [phase],
  });
  return {
    summary,
    totalAgents,
    isPhaseRunning,
    isPhaseFailed,
    isPhaseDone,
    isPhaseEmpty,
  };
}

/** 计算实时走针耗时（运行中取引擎累计与墙钟最大；终态保持最后一次运行读数，避免向后小跳）。 */
export function computeLiveElapsedMs(params: {
  readonly active: boolean;
  readonly engineDurationMs?: number;
  readonly nowTick: number;
  readonly runBaseMs: number;
  readonly lastLiveMs: number;
}): number {
  if (!params.active) return params.lastLiveMs;
  return Math.max(params.engineDurationMs ?? 0, params.nowTick - params.runBaseMs);
}

/** 统计行仅在确有读数时渲染，避免「有说明、零读数」时渲染出空行。 */
export function hasWorkflowMetaRow(usage: WorkflowUsageView | undefined, liveElapsedMs: number): boolean {
  return Boolean(
    usage &&
      (usage.totalTokens > 0 ||
        usage.toolUses > 0 ||
        usage.durationMs > 0 ||
        liveElapsedMs > 0),
  );
}

/** 仅运行态且卡头下方确实存在可见分行内容时才挂载底部流光 `card-sweep`。 */
export function shouldShowWorkflowSweep(params: {
  readonly active: boolean;
  readonly open: boolean;
  readonly phaseCount: number;
  readonly hasMetaRow: boolean;
}): boolean {
  return params.active && (params.open || params.phaseCount > 0 || params.hasMetaRow);
}

export interface DeriveWorkflowCardViewModelInput {
  readonly status: string;
  readonly active: boolean;
  readonly fallbackSettled?: boolean;
  readonly open: boolean;
  readonly cardState: WorkflowCardExpansion;
  readonly agentsTotal?: number;
  readonly agentsDone?: number;
  readonly phases: readonly WorkflowSummaryPhaseLike[];
  readonly description?: string;
  readonly error?: string | null;
  readonly summary?: string | null;
  readonly usage?: WorkflowUsageView;
  readonly liveElapsedMs: number;
}

export interface WorkflowCardViewModel {
  readonly agentsTotal: number;
  readonly memberCount: number;
  readonly phaseCount: number;
  readonly agentsDone: number;
  readonly descText: string | undefined;
  readonly statusTone: WorkflowStatusTone;
  readonly statusLabelKey: ReturnType<typeof workflowStatusLabelKey>;
  readonly summary: WorkflowSummaryRender;
  readonly failure: WorkflowFailureView;
  readonly headerExpanded: boolean;
  readonly hasPhases: boolean;
  readonly hasMetaRow: boolean;
  readonly hasBottomContent: boolean;
  readonly showSweep: boolean;
  readonly displayElapsedMs: number;
}

/** 一次派生工作流卡头的计数、失败视图、状态样式、统计行与底部流光状态。 */
export function deriveWorkflowCardViewModel(input: DeriveWorkflowCardViewModelInput): WorkflowCardViewModel {
  const { agentsTotal, memberCount, phaseCount } = workflowMemberTally({
    agentsTotal: input.agentsTotal,
    phases: input.phases,
  });
  const agentsDone =
    input.agentsDone ??
    input.phases.reduce((sum, phase) => sum + countDoneAgentsInPhase(phase), 0);
  const descText = input.description?.trim() || undefined;
  const statusTone = input.fallbackSettled ? 'neutral' : workflowStatusTone(input.status);
  const statusLabelKey = workflowStatusLabelKey(input.status);
  const summary = workflowSummaryRender({
    active: input.active,
    agentsDone,
    agentsTotal,
    phases: input.phases,
  });
  const failure = workflowFailureView({
    status: input.status,
    error: input.error,
    summary: input.summary,
    memberCount,
  });
  const headerExpanded = isWorkflowHeaderExpanded(input.cardState, failure.headerIntent);
  const hasPhases = phaseCount > 0;
  const hasMetaRow = hasWorkflowMetaRow(input.usage, input.liveElapsedMs);
  const hasBottomContent = input.open || hasPhases || hasMetaRow;
  const showSweep = shouldShowWorkflowSweep({
    active: input.active,
    open: input.open,
    phaseCount,
    hasMetaRow,
  });
  const displayElapsedMs = input.active
    ? input.liveElapsedMs
    : Math.max(input.usage?.durationMs ?? 0, input.liveElapsedMs);

  return {
    agentsTotal,
    memberCount,
    phaseCount,
    agentsDone,
    descText,
    statusTone,
    statusLabelKey,
    summary,
    failure,
    headerExpanded,
    hasPhases,
    hasMetaRow,
    hasBottomContent,
    showSweep,
    displayElapsedMs,
  };
}
