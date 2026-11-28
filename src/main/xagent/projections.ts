/**
 * projections — 将 XAgentTaskRecord 投影为父会话可见视图与宿主机后台任务事件（owner: 'host'）。
 */

import type { BackgroundTaskStatus, BackgroundTaskView } from '@shared/backgroundTask';
import { captureTaskPrompt } from '@shared/subagentTranscript';
import { cutText } from '@shared/text';
import {
  engineDisplayLabel,
  type EngineEvent,
  type SubagentTranscriptEntry,
  type ToolCallContent,
  type ToolCallStatus,
} from '@shared/types';
import { canResumeXAgentTask, isXAgentActiveStatus } from '@shared/xagentStateMachine';
import type { XAgentLiveProgress, XAgentTaskPublicView, XAgentTaskRecord, XAgentTaskStatus } from '@shared/xagent';

export function xagentToolCallId(taskId: string): string {
  return `xagent:${taskId}`;
}

function compactToolContent(raw: ToolCallContent): ToolCallContent | undefined {
  const cleaned: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (val !== undefined) cleaned[key] = val;
  }
  return Object.keys(cleaned).length > 0 ? (cleaned as ToolCallContent) : undefined;
}

function buildXAgentSubagentMeta(
  task: XAgentTaskRecord,
  opts?: {
    resolvedModel?: string;
    active?: boolean;
    stats?: NonNullable<ToolCallContent['subagent']>['stats'];
  },
): NonNullable<ToolCallContent['subagent']> {
  const agentType = engineDisplayLabel(task.engine, { short: true });
  const configured = task.modelId;
  const observed = opts?.resolvedModel ?? task.resolvedModel;
  const model = observed || configured;
  const modelSource = observed
    ? 'engine'
    : configured
      ? 'configured'
      : 'inherited';
  const drift = !!(configured && observed && configured !== observed);
  return {
    agentType,
    ...(task.role ? { name: task.role } : {}),
    ...(model ? { model, modelSource } : {}),
    ...(configured ? { configured } : {}),
    ...(drift ? { drift: true } : {}),
    ids: opts?.active ? [xagentToolCallId(task.id)] : [],
    ...(opts?.stats ? { stats: opts.stats } : {}),
  };
}

export function summarizeXAgentObjective(prompt?: string): string | undefined {
  if (!prompt) return undefined;
  for (const raw of prompt.split(/\r?\n/)) {
    const normalized = raw.trim().replace(/\s+/g, ' ');
    if (!normalized) continue;
    if (normalized.length <= 96) return normalized;
    return `${cutText(normalized, 95)}…`;
  }
  return undefined;
}

function xagentCardTitle(task: XAgentTaskRecord, initialPromptOrTitle?: string): string {
  const obj = summarizeXAgentObjective(initialPromptOrTitle);
  if (obj) return obj;
  return engineDisplayLabel(task.engine, { short: true });
}

export function buildXAgentToolOpenEvent(
  task: XAgentTaskRecord,
  turnId: number,
  initialPrompt?: string,
  opts?: { progressLine?: string },
): EngineEvent {
  const promptCaptured = initialPrompt !== undefined ? captureTaskPrompt(initialPrompt) : undefined;
  const title = xagentCardTitle(task, initialPrompt);
  const content = compactToolContent({
    ...(promptCaptured ?? {}),
    background: true,
    bgTracking: 'live',
    subagent: buildXAgentSubagentMeta(task, { active: true }),
    progress: { line: opts?.progressLine ?? 'Spawning…', activity: { at: task.updatedAt } },
  });
  return {
    type: 'tool.upsert',
    turnId,
    toolCallId: xagentToolCallId(task.id),
    toolName: 'xagent',
    toolKind: 'task',
    title,
    status: 'in_progress',
    ...(content ? { content } : {}),
  };
}

export function buildXAgentToolPatchEvent(
  task: XAgentTaskRecord,
  turnId: number,
  patch: {
    progress?: ToolCallContent['progress'];
    resolvedModel?: string;
  },
): EngineEvent {
  const subagent =
    patch.resolvedModel !== undefined
      ? buildXAgentSubagentMeta(task, { resolvedModel: patch.resolvedModel, active: true })
      : undefined;
  const content = compactToolContent({
    background: true,
    ...(patch.progress ? { progress: patch.progress } : {}),
    ...(subagent ? { subagent } : {}),
  });
  return {
    type: 'tool.upsert',
    turnId,
    toolCallId: xagentToolCallId(task.id),
    toolName: 'xagent',
    toolKind: 'task',
    status: 'in_progress',
    ...(content ? { content } : {}),
  };
}

export function buildXAgentToolTerminalEvent(
  task: XAgentTaskRecord,
  turnId: number,
  opts?: {
    title?: string;
    resolvedModel?: string;
    text?: string;
    toolCallCount?: number;
    transcript?: readonly SubagentTranscriptEntry[];
  },
): EngineEvent {
  const status: ToolCallStatus =
    task.status === 'completed' ? 'completed' : task.status === 'cancelled' ? 'canceled' : 'failed';
  const totalTokens = (task.usage?.inputTokens ?? 0) + (task.usage?.outputTokens ?? 0);
  const totalDurationMs = Math.max(0, (task.endedAt ?? Date.now()) - task.startedAt);
  const totalToolUseCount = opts?.toolCallCount;
  const stats =
    totalTokens > 0 || totalDurationMs > 0 || (totalToolUseCount ?? 0) > 0
      ? {
          ...(totalTokens > 0 ? { totalTokens } : {}),
          ...(totalDurationMs > 0 ? { totalDurationMs } : {}),
          ...(totalToolUseCount && totalToolUseCount > 0 ? { totalToolUseCount } : {}),
        }
      : undefined;
  const text = opts?.text ?? task.resultSummary ?? task.error;
  const line =
    status === 'completed'
      ? 'Completed'
      : status === 'canceled'
        ? 'Cancelled'
        : task.error || 'Failed';
  const transcript = opts?.transcript && opts.transcript.length > 0 ? [...opts.transcript] : undefined;
  const content = compactToolContent({
    background: false,
    ...(text !== undefined ? { text } : {}),
    subagent: buildXAgentSubagentMeta(task, {
      resolvedModel: opts?.resolvedModel,
      active: false,
      stats,
    }),
    progress: {
      line,
      ...(transcript ? { transcript } : {}),
    },
  });
  return {
    type: 'tool.upsert',
    turnId,
    toolCallId: xagentToolCallId(task.id),
    toolName: 'xagent',
    toolKind: 'task',
    title: xagentCardTitle(task, opts?.title),
    status,
    ...(content ? { content } : {}),
  };
}

export function toPublicTaskView(
  task: XAgentTaskRecord,
  now = Date.now(),
  liveProgress?: XAgentLiveProgress,
): XAgentTaskPublicView {
  const endTs = task.endedAt ?? now;
  const activeLiveProgress = liveProgress && isXAgentActiveStatus(task.status) ? liveProgress : undefined;
  return {
    taskId: task.id,
    parentSessionId: task.parentSessionId,
    ...(task.childSessionId ? { childSessionId: task.childSessionId } : {}),
    engine: task.engine,
    ...(task.modelId ? { modelId: task.modelId } : {}),
    ...(task.resolvedModel ? { resolvedModel: task.resolvedModel } : {}),
    ...(task.role ? { role: task.role } : {}),
    access: task.access,
    status: task.status,
    ...(task.closeReason ? { closeReason: task.closeReason } : {}),
    startedAt: task.startedAt,
    updatedAt: task.updatedAt,
    ...(task.endedAt !== undefined ? { endedAt: task.endedAt } : {}),
    elapsedMs: Math.max(0, endTs - task.startedAt),
    ...(task.pendingApproval
      ? {
          pendingApproval: {
            requestId: task.pendingApproval.requestId,
            title: task.pendingApproval.title,
            ...(task.pendingApproval.summary ? { summary: task.pendingApproval.summary } : {}),
          },
        }
      : {}),
    ...(task.resultSummary !== undefined ? { resultSummary: task.resultSummary } : {}),
    ...(task.error !== undefined ? { error: task.error } : {}),
    ...(task.usage ? { usage: task.usage } : {}),
    ...(task.costUsd !== undefined ? { costUsd: task.costUsd } : {}),
    ...(task.returnedToParent !== undefined ? { returnedToParent: task.returnedToParent } : {}),
    ...(canResumeXAgentTask(task) ? { resumable: true } : {}),
    ...(task.resumeCount !== undefined ? { resumeCount: task.resumeCount } : {}),
    ...(task.lastResumeMode ? { lastResumeMode: task.lastResumeMode } : {}),
    ...(task.retaskedFromTaskId ? { retaskedFromTaskId: task.retaskedFromTaskId } : {}),
    ...(task.supersededByTaskId ? { supersededByTaskId: task.supersededByTaskId } : {}),
    ...(task.retaskMode ? { retaskMode: task.retaskMode } : {}),
    ...(activeLiveProgress ? { liveProgress: activeLiveProgress } : {}),
  };
}

function mapStatusToBackgroundTaskStatus(status: XAgentTaskStatus): BackgroundTaskStatus {
  switch (status) {
    case 'spawning':
    case 'running':
    case 'awaiting_approval':
      return 'running';
    case 'completed':
      return 'completed';
    case 'cancelled':
      return 'canceled';
    case 'failed':
      return 'failed';
    case 'timed_out':
      return 'timed_out';
  }
}

export function toHostBackgroundTask(task: XAgentTaskRecord, detail?: { progressText?: string; lastEvent?: string }): BackgroundTaskView {
  const label = engineDisplayLabel(task.engine, { short: true });
  const effectiveModel = task.modelId ?? task.resolvedModel;
  const titleParts = [label];
  if (task.role) titleParts.push(task.role);
  if (effectiveModel) titleParts.push(effectiveModel);
  const progressText =
    detail?.progressText ??
    (task.status === 'awaiting_approval'
      ? 'awaiting approval'
      : isXAgentActiveStatus(task.status)
        ? detail?.lastEvent
        : undefined);
  const lastEvent =
    detail?.lastEvent ??
    (task.status === 'awaiting_approval' ? 'awaiting approval' : undefined);
  const bgStatus = mapStatusToBackgroundTaskStatus(task.status);
  const tokens = task.usage ? (task.usage.inputTokens ?? 0) + (task.usage.outputTokens ?? 0) : undefined;
  const structuredDetail =
    task.role || effectiveModel || tokens !== undefined || task.costUsd !== undefined
      ? {
          ...(task.role ? { agentType: task.role } : {}),
          ...(effectiveModel ? { model: effectiveModel } : {}),
          ...(tokens !== undefined ? { tokens } : {}),
          ...(task.costUsd !== undefined ? { cost: task.costUsd } : {}),
        }
      : undefined;
  return {
    id: `xagent:${task.id}`,
    kind: 'subagent',
    engine: task.engine,
    owner: 'host',
    source: 'derived',
    tracking: 'live',
    cancellable: isXAgentActiveStatus(task.status),
    title: titleParts.join(' · '),
    status: bgStatus,
    startedAt: task.startedAt,
    updatedAt: task.updatedAt,
    ...(task.endedAt !== undefined ? { endedAt: task.endedAt } : {}),
    ...(progressText ? { progressText } : {}),
    ...(lastEvent ? { lastEvent } : {}),
    ...(structuredDetail ? { detail: structuredDetail } : {}),
    ...(task.status === 'timed_out' ? { timedOut: true } : {}),
    ...(task.error ? { error: task.error } : {}),
  };
}

export function buildHostBackgroundEvent(
  task: XAgentTaskRecord,
  detail?: { progressText?: string; lastEvent?: string },
): EngineEvent {
  const bg = toHostBackgroundTask(task, detail);
  if (isXAgentActiveStatus(task.status)) {
    return {
      type: 'background.task.upsert',
      task: bg,
    };
  }
  return {
    type: 'background.task.settled',
    taskId: bg.id,
    status: bg.status === 'running' ? 'completed' : bg.status,
    endedAt: task.endedAt ?? Date.now(),
    ...(task.status === 'timed_out' ? { timedOut: true } : {}),
    ...(task.error ? { error: task.error } : {}),
  };
}
