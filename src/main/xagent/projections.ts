/**
 * projections — 将 XAgentTaskRecord 投影为父会话可见视图与宿主机后台任务事件（owner: 'host'）。
 */

import type { BackgroundTaskStatus, BackgroundTaskView } from '@shared/backgroundTask';
import { engineDisplayLabel, type EngineEvent } from '@shared/types';
import { isXAgentActiveStatus } from '@shared/xagentStateMachine';
import type { XAgentTaskPublicView, XAgentTaskRecord, XAgentTaskStatus } from '@shared/xagent';

export function toPublicTaskView(task: XAgentTaskRecord, now = Date.now()): XAgentTaskPublicView {
  const endTs = task.endedAt ?? now;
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
    case 'timed_out':
      return 'failed';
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
