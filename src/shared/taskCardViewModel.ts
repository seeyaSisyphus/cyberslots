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

export type TaskResultSource = 'output' | 'preview' | 'merge';
export type TaskTracking = 'live' | 'detached';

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
  readonly execBadge: TaskExecBadgeKind;
  readonly modelBadge: string | undefined;
  readonly inferredSource: 'inherited' | 'configured' | undefined;
  readonly modelInferred: boolean;
  readonly modelDrift: boolean;
  readonly roleBadge: { icon: string; label: string } | null;
  readonly statsMissing: boolean;
  readonly hasDetail: boolean;
  readonly hasBottomContent: boolean;
  readonly showSweep: boolean;
  readonly hasZoom: boolean;
}

/** 统一推导子代理 TaskCard 的视觉与详情门控状态，双端直接消费返回值。 */
export function deriveTaskCardViewModel(input: DeriveTaskCardViewModelInput): TaskCardViewModel {
  const {
    title,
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
  const showResult = shouldRenderSubagentResult({
    summary,
    taskPrompt,
    entries: transcript,
    receipt,
    statsPresent: Boolean(subagent?.stats),
  });
  const resultLabelKey: TaskResultLabelKey = receipt
    ? 'subagentReceipt'
    : active || bgFallbackSettled
      ? 'subagentBrief'
      : subagent?.resultSource === 'preview'
        ? 'subagentResultPreview'
        : 'subagentResult';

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
  const statsMissing = Boolean(subagent) && !receipt && !active && !bgFallbackSettled && !subagent?.stats;

  const hasDetail =
    legacyBatch ||
    Boolean(
      tailLength ||
        eventsCount ||
        summary ||
        subagent?.stats ||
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
  const hasBottomContent = Boolean(progressLine) || Boolean(activity) || (open && hasDetail);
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
    execBadge,
    modelBadge,
    inferredSource,
    modelInferred,
    modelDrift,
    roleBadge,
    statsMissing,
    hasDetail,
    hasBottomContent,
    showSweep,
    hasZoom,
  };
}
