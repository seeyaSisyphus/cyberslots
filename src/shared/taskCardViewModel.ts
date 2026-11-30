/**
 * taskCardViewModel — 子代理任务卡（TaskCard）与后台等待卡的纯派生视图模型（双端 SSOT）。
 *
 * 将桌面 `MessageItem.tsx` 与手机 `TurnParts.tsx` 中原先逐字复制的两份派生规则
 * 收归单一纯函数，确保以下口径在双端 100% 一致：
 * - `briefInBubble` / `briefOnly` / `showResult`（任务书与结果摘要去重判据，复用 `shouldRenderSubagentResult`）
 * - `resultLabelKey`（`subagentReceipt` / `subagentBrief` / `subagentResultPreview` / `subagentResult`）
 * - `execBadge`（运行中才挂执行态微标，终态一律清标）
 * - `modelBadge` / `inferredSource` / `modelInferred` / `modelDrift` / `roleBadge`
 * - `statsMissing` / `hasDetail` / `showSweep`（底缘流光仅在运行态且卡头下方确有内容时启用）
 */

import { shouldRenderSubagentResult, type TranscriptEntryLike } from './subagentTranscript';
import { subagentRoleBadge } from './subagentPresets';
import { taskExecBadge, type TaskExecBadgeKind } from './taskExecBadge';
import type { ToolCallStatus } from './types';

export type TaskResultSource = 'output' | 'preview' | 'merge';
export type TaskTracking = 'live' | 'detached';
export type TaskCardTerminalBadge = 'done' | 'failed' | 'canceled' | 'unknown' | 'none';

export interface TaskCardSettledStats {
  readonly totalTokens?: number;
  readonly totalDurationMs?: number;
  readonly totalToolUseCount?: number;
}

function finiteNonNeg(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function normalizeSubagentStats(rawStats: unknown): TaskCardSettledStats | undefined {
  if (!rawStats || typeof rawStats !== 'object') return undefined;
  const s = rawStats as Record<string, unknown>;
  const totalTokens = finiteNonNeg(s.totalTokens);
  const totalDurationMs = finiteNonNeg(s.totalDurationMs);
  const totalToolUseCount = finiteNonNeg(s.totalToolUseCount);
  if (totalTokens === undefined && totalDurationMs === undefined && totalToolUseCount === undefined) {
    return undefined;
  }
  return {
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(totalDurationMs !== undefined ? { totalDurationMs } : {}),
    ...(totalToolUseCount !== undefined ? { totalToolUseCount } : {}),
  };
}

function resolveSettledStats(input: {
  active: boolean;
  receipt?: boolean;
  bgTracking?: TaskTracking;
  bgFallbackSettled?: boolean;
  legacyBatch: boolean;
  normalizedStats: TaskCardSettledStats | undefined;
  durationMs?: number;
}): TaskCardSettledStats | undefined {
  // Detached/receipt/fallback-settled cards have no reliable terminal execution duration.
  if (input.active || input.receipt || input.bgFallbackSettled || input.bgTracking === 'detached') {
    return undefined;
  }
  // Legacy multi-member batches store last-writer member stats, so never show member tokens/tools as batch stats.
  const s = input.legacyBatch ? undefined : input.normalizedStats;
  const totalTokens = s?.totalTokens;
  const engineDurationMs = s?.totalDurationMs;
  const cardDurationMs =
    typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs > 0
      ? input.durationMs
      : undefined;
  const totalDurationMs = engineDurationMs ?? cardDurationMs;
  const totalToolUseCount = s?.totalToolUseCount;
  if (totalTokens === undefined && totalDurationMs === undefined && totalToolUseCount === undefined) {
    return undefined;
  }
  return {
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(totalDurationMs !== undefined ? { totalDurationMs } : {}),
    ...(totalToolUseCount !== undefined ? { totalToolUseCount } : {}),
  };
}

export interface TaskCardSubagentInput {
  readonly name?: string;
  readonly agentType?: string;
  readonly model?: string;
  readonly modelsUsed?: readonly string[];
  readonly modelSource?: 'engine' | 'inherited' | 'configured';
  readonly configured?: string;
  readonly drift?: boolean;
  readonly runEpoch?: number;
  readonly transcriptIds?: readonly string[];
  readonly stats?: unknown;
  readonly resultSource?: TaskResultSource;
}

export interface DeriveTaskCardViewModelInput {
  readonly title?: string;
  readonly status?: ToolCallStatus | string;
  readonly active: boolean;
  readonly open: boolean;
  readonly wait: boolean;
  readonly receipt?: boolean;
  readonly background?: boolean;
  readonly bgTracking?: TaskTracking;
  readonly bgFallbackSettled?: boolean;
  readonly taskPrompt?: string;
  readonly taskPromptMissing?: boolean;
  readonly summary?: string;
  readonly durationMs?: number;
  readonly progressLine?: string;
  readonly activity?: unknown;
  readonly eventsCount: number;
  readonly tailLength: number;
  readonly transcript: readonly TranscriptEntryLike[];
  readonly subagent?: TaskCardSubagentInput;
  /** 移动端叠加态合并后的真实成员列表（含 overlay / progress 渠道）；缺省回退 `subagent.transcriptIds`。 */
  readonly transcriptIds?: readonly string[];
  readonly eventsDeferred?: boolean;
  readonly tailDeferred?: boolean;
  readonly transcriptDeferred?: boolean;
  readonly detailDeferred?: boolean;
  readonly detailMatchesTaskPrompt?: boolean;
}

export type TaskResultLabelKey =
  | 'subagentReceipt'
  | 'subagentBrief'
  | 'subagentResultPreview'
  | 'subagentResult';

export interface TaskCardViewModel {
  readonly legacyMembers: readonly string[];
  readonly legacyBatch: boolean;
  readonly briefInBubble: boolean;
  readonly briefOnly: boolean;
  readonly showResult: boolean;
  readonly resultLabelKey: TaskResultLabelKey;
  readonly terminalBadge: TaskCardTerminalBadge;
  readonly execBadge: TaskExecBadgeKind;
  readonly modelBadge: string | undefined;
  readonly inferredSource: 'inherited' | 'configured' | undefined;
  readonly modelInferred: boolean;
  readonly modelDrift: boolean;
  readonly roleBadge: { icon: string; label: string } | null;
  readonly statsPresent: boolean;
  readonly statsMissing: boolean;
  readonly settledStats: TaskCardSettledStats | undefined;
  readonly expandedStats: TaskCardSettledStats | undefined;
  readonly hasDetail: boolean;
  readonly hasBottomContent: boolean;
  readonly showSweep: boolean;
  readonly hasZoom: boolean;
}

function resolveTerminalBadge(input: {
  active: boolean;
  status?: ToolCallStatus | string;
  receipt?: boolean;
  bgTracking?: TaskTracking;
  bgFallbackSettled?: boolean;
}): TaskCardTerminalBadge {
  if (input.bgFallbackSettled) return 'unknown';
  if (input.active) return 'none';
  if (input.status === 'failed') return 'failed';
  if (input.status === 'canceled') return 'canceled';
  if (input.status === 'completed' && !input.receipt && input.bgTracking !== 'detached') {
    return 'done';
  }
  return 'none';
}

/** 统一推导子代理 TaskCard 的视觉与详情门控状态，双端直接消费返回值。 */
export function deriveTaskCardViewModel(input: DeriveTaskCardViewModelInput): TaskCardViewModel {
  const {
    title,
    status,
    active,
    open,
    wait,
    receipt,
    background,
    bgTracking,
    bgFallbackSettled,
    taskPrompt,
    taskPromptMissing,
    summary,
    durationMs,
    progressLine,
    activity,
    eventsCount,
    tailLength,
    transcript,
    subagent,
    transcriptIds,
    eventsDeferred,
    tailDeferred,
    transcriptDeferred,
    detailDeferred,
    detailMatchesTaskPrompt,
  } = input;

  const legacyMembers = transcriptIds ?? subagent?.transcriptIds ?? [];
  const legacyBatch = legacyMembers.length > 1;
  const briefInBubble = Boolean(taskPrompt);
  const briefOnly = receipt
    ? false
    : summary !== undefined
      ? Boolean(summary) && (briefInBubble ? summary === taskPrompt : active)
      : Boolean(detailDeferred && detailMatchesTaskPrompt);
  const normalizedStats = normalizeSubagentStats(subagent?.stats);
  const statsPresent = !legacyBatch && Boolean(normalizedStats);
  const showResult = shouldRenderSubagentResult({
    summary,
    taskPrompt,
    entries: transcript,
    receipt,
    statsPresent,
  });
  const resultLabelKey: TaskResultLabelKey = receipt
    ? 'subagentReceipt'
    : active || bgFallbackSettled
      ? 'subagentBrief'
      : subagent?.resultSource === 'preview'
        ? 'subagentResultPreview'
        : 'subagentResult';

  const terminalBadge = resolveTerminalBadge({
    active,
    status,
    receipt,
    bgTracking,
    bgFallbackSettled,
  });

  const execBadge = taskExecBadge(
    { background, tracking: bgTracking, wait },
    active ? 'running' : 'settled',
  );
  const modelBadge = subagent?.modelsUsed?.length ? subagent.modelsUsed.join('→') : subagent?.model;
  const rawInferredSource = !subagent?.modelsUsed?.length && modelBadge ? subagent?.modelSource : undefined;
  const inferredSource =
    rawInferredSource === 'inherited' || rawInferredSource === 'configured'
      ? rawInferredSource
      : undefined;
  const modelInferred = inferredSource !== undefined;
  const modelDrift = Boolean(modelBadge) && !subagent?.modelsUsed?.length && subagent?.drift === true && Boolean(subagent?.configured);
  const roleBadge = subagentRoleBadge(subagent?.agentType, title);
  const statsMissing = Boolean(subagent) && !receipt && !active && !bgFallbackSettled && !normalizedStats;
  const settledStats = resolveSettledStats({
    active,
    receipt,
    bgTracking,
    bgFallbackSettled,
    legacyBatch,
    normalizedStats,
    durationMs,
  });
  // Keep expanded stats aligned with settledStats (preserving durationMs fallback) while avoiding raw member stats on legacyBatch.
  const expandedStats = active ? normalizedStats : legacyBatch ? undefined : (settledStats ?? normalizedStats);

  const hasDetail =
    legacyBatch ||
    Boolean(
      tailLength ||
        eventsCount ||
        summary ||
        normalizedStats ||
        transcript.length ||
        taskPrompt ||
        taskPromptMissing ||
        bgTracking === 'detached' ||
        bgFallbackSettled ||
        statsMissing ||
        eventsDeferred ||
        tailDeferred ||
        transcriptDeferred ||
        detailDeferred,
    );
  const hasBottomContent =
    Boolean(progressLine) || Boolean(activity) || (!active && !open && Boolean(settledStats)) || (open && hasDetail);
  const showSweep = active && hasBottomContent;
  const hasZoom =
    !(subagent?.runEpoch !== undefined && legacyMembers.length === 0) &&
    (transcript.length > 0 ||
      Boolean(taskPrompt) ||
      Boolean(transcriptDeferred || eventsDeferred || tailDeferred));

  return {
    legacyMembers,
    legacyBatch,
    briefInBubble,
    briefOnly,
    showResult,
    resultLabelKey,
    terminalBadge,
    execBadge,
    modelBadge,
    inferredSource,
    modelInferred,
    modelDrift,
    roleBadge,
    statsPresent,
    statsMissing,
    settledStats,
    expandedStats,
    hasDetail,
    hasBottomContent,
    showSweep,
    hasZoom,
  };
}
