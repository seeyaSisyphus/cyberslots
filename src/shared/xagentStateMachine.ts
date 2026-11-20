/**
 * xagentStateMachine — 子任务状态机纯转换守卫与终态映射。
 */

import type { XAgentCloseReason, XAgentParentSignal, XAgentTaskRecord, XAgentTaskStatus } from './xagent';

export type XAgentTerminalStatus = 'completed' | 'failed' | 'cancelled' | 'timed_out';

const TERMINAL_STATUSES: ReadonlySet<XAgentTaskStatus> = new Set([
  'completed',
  'failed',
  'cancelled',
  'timed_out',
]);

const ALLOWED_TRANSITIONS = new Map<XAgentTaskStatus, ReadonlySet<XAgentTaskStatus>>([
  ['spawning', new Set<XAgentTaskStatus>(['running', 'awaiting_approval', 'completed', 'failed', 'cancelled', 'timed_out'])],
  ['running', new Set<XAgentTaskStatus>(['awaiting_approval', 'completed', 'failed', 'cancelled', 'timed_out'])],
  ['awaiting_approval', new Set<XAgentTaskStatus>(['running', 'completed', 'failed', 'cancelled', 'timed_out'])],
]);

export function isXAgentTerminalStatus(status: XAgentTaskStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

export function isXAgentActiveStatus(status: XAgentTaskStatus): boolean {
  return !TERMINAL_STATUSES.has(status);
}

export function findActiveXAgentChildUser<T extends Pick<XAgentTaskRecord, 'id' | 'childSessionId' | 'status'>>(
  tasks: readonly T[],
  childSessionId: string,
  excludeTaskId?: string,
): T | undefined {
  return tasks.find(
    (task) => task.id !== excludeTaskId && task.childSessionId === childSessionId && isXAgentActiveStatus(task.status),
  );
}

export function isXAgentRestartInterrupted(
  task: Pick<XAgentTaskRecord, 'status' | 'closeReason' | 'interruptedByRestart'>,
): boolean {
  return task.status === 'failed' && task.closeReason === 'failed' && task.interruptedByRestart === true;
}

export function canResumeXAgentTask(
  task: Pick<
    XAgentTaskRecord,
    | 'status'
    | 'closeReason'
    | 'interruptedByRestart'
    | 'childSessionId'
    | 'initialPrompt'
    | 'parentClosedAt'
    | 'supersededByTaskId'
  >,
): boolean {
  return (
    task.parentClosedAt === undefined &&
    task.supersededByTaskId === undefined &&
    isXAgentRestartInterrupted(task) &&
    Boolean(task.childSessionId || task.initialPrompt?.trim())
  );
}

export function canTransitionXAgentStatus(from: XAgentTaskStatus, to: XAgentTaskStatus): boolean {
  if (from === to) return true;
  return ALLOWED_TRANSITIONS.get(from)?.has(to) ?? false;
}

export function transitionXAgentStatus(from: XAgentTaskStatus, to: XAgentTaskStatus): XAgentTaskStatus {
  if (!canTransitionXAgentStatus(from, to)) {
    throw new Error(`Invalid xagent status transition: ${from} -> ${to}`);
  }
  return to;
}

export function mapTurnStopReasonToXAgentStatus(
  stopReason: string,
  opts?: { timedOut?: boolean; parentClosed?: boolean },
): { status: XAgentTerminalStatus; closeReason: XAgentCloseReason } {
  if (opts?.timedOut) {
    return { status: 'timed_out', closeReason: 'timed_out' };
  }
  if (opts?.parentClosed) {
    return { status: 'cancelled', closeReason: 'parent_closed' };
  }
  const normalized = stopReason.trim().toLowerCase();
  if (normalized === 'timeout' || normalized === 'timed_out') {
    return { status: 'timed_out', closeReason: 'timed_out' };
  }
  if (
    normalized === 'cancelled' ||
    normalized === 'canceled' ||
    normalized === 'interrupted' ||
    normalized === 'abort' ||
    normalized === 'aborted'
  ) {
    return { status: 'cancelled', closeReason: 'cancelled' };
  }
  if (normalized === 'error' || normalized === 'failed' || normalized === 'errored' || normalized === 'crashed') {
    return { status: 'failed', closeReason: 'failed' };
  }
  return { status: 'completed', closeReason: 'normal' };
}

export type SendPreconditionResult =
  | { ok: true }
  | { ok: false; code: 'task_terminal' | 'task_spawning' | 'task_awaiting_approval'; reason: string };

export function checkCanSendToXAgentTask(status: XAgentTaskStatus): SendPreconditionResult {
  if (isXAgentTerminalStatus(status)) {
    return { ok: false, code: 'task_terminal', reason: `Task is already in terminal state (${status})` };
  }
  if (status === 'spawning') {
    return { ok: false, code: 'task_spawning', reason: 'Task is still spawning; wait until running before sending' };
  }
  if (status === 'awaiting_approval') {
    return { ok: false, code: 'task_awaiting_approval', reason: 'Task is awaiting user approval on parent session' };
  }
  return { ok: true };
}

export interface XAgentSignalSourceTask {
  parentSessionId: string;
  status: XAgentTaskStatus;
  closeReason?: XAgentCloseReason;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
}

/** 计算单个宿主会话名下 XAgent 任务的排序冒泡信号（活跃时间戳与是否在跑）。 */
export function summarizeXAgentParentSignal(
  tasks: readonly Pick<XAgentSignalSourceTask, 'status' | 'closeReason' | 'startedAt' | 'updatedAt' | 'endedAt'>[],
): XAgentParentSignal | undefined {
  let activeAt = 0;
  let active = false;
  for (const t of tasks) {
    if (t.closeReason === 'parent_closed') continue;
    const ts = Math.max(t.endedAt ?? 0, t.updatedAt ?? 0, t.startedAt ?? 0);
    if (ts > activeAt) activeAt = ts;
    if (isXAgentActiveStatus(t.status)) active = true;
  }
  return activeAt > 0 || active ? { activeAt, active } : undefined;
}

/** 按宿主会话 ID 批量汇总 XAgent 任务的排序冒泡信号。 */
export function summarizeXAgentParentSignals(
  tasks: readonly XAgentSignalSourceTask[],
): Record<string, XAgentParentSignal> {
  const out: Record<string, XAgentParentSignal> = {};
  for (const t of tasks) {
    if (!t.parentSessionId || t.closeReason === 'parent_closed') continue;
    const ts = Math.max(t.endedAt ?? 0, t.updatedAt ?? 0, t.startedAt ?? 0);
    const isActive = isXAgentActiveStatus(t.status);
    if (ts <= 0 && !isActive) continue;
    const prev = out[t.parentSessionId];
    if (!prev) {
      out[t.parentSessionId] = { activeAt: ts, active: isActive };
    } else {
      if (ts > prev.activeAt) prev.activeAt = ts;
      if (isActive) prev.active = true;
    }
  }
  return out;
}
