import {
  isTerminalBackgroundTaskStatus,
  type BackgroundTaskKind,
  type BackgroundTaskStatus,
} from './backgroundTask';
import type {
  BackgroundTaskKind as DerivedBackgroundTaskKind,
  BackgroundRailTask as DerivedBackgroundRailTask,
} from './backgroundRailState';
import type { ToolCallStatus } from './types';

/** 原生台账九种 kind + 消息派生的 `command`。 */
export type BackgroundRailKind = BackgroundTaskKind | DerivedBackgroundTaskKind;
export type BackgroundRailTaskStatus = BackgroundTaskStatus | ToolCallStatus;
export type BackgroundRailLabelKey = 'bgRailMonitor' | 'bgRailSubagent' | 'bgRailCommand' | 'bgRailOther';

/** 双端行条共用的任务形状（原生台账 / 消息派生在此归一）。 */
export interface BackgroundRailItem {
  /** 来源前缀防 native id 与消息 id 撞车。 */
  key: string;
  kind: BackgroundRailKind;
  status: BackgroundRailTaskStatus;
  title: string;
  progressText?: string;
  error?: string;
  eventCount?: number;
  elapsedMs?: number;
  /** 本地时钟的终态落定时刻，由移动端收帧锚点换算。 */
  settledAt?: number;
  messageId?: string;
  /** Host-owned（如 `xagent:<taskId>`）且当前可中止时的原始任务 id。 */
  hostCancelId?: string;
}

export interface BackgroundNativeTaskLike {
  id: string;
  kind: BackgroundTaskKind;
  status: BackgroundTaskStatus;
  title: string;
  progressText?: string;
  error?: string;
  eventCount?: number;
  elapsedMs?: number;
  messageId?: string;
  owner?: 'engine' | 'host';
  cancellable?: boolean;
}

export type BackgroundDerivedTaskLike = Pick<
  DerivedBackgroundRailTask,
  'messageId' | 'kind' | 'status' | 'title' | 'detail' | 'eventCount' | 'elapsedTimeMs'
>;

export interface BackgroundRailItemTiming {
  elapsedMs?: number;
  settledAt?: number;
}

export interface BackgroundCountsLike {
  alive: number;
  pending: number;
}

export interface BackgroundCountsState {
  counts: BackgroundCountsLike;
  countsTotal: number;
  countsOnly: boolean;
  countsSignature: string;
  askCount: number;
  hasAskReturn: boolean;
  active: boolean;
}

export interface BackgroundRailViewState extends BackgroundCountsState {
  signature: string;
}

export function backgroundKindLabelKey(kind: BackgroundRailKind): BackgroundRailLabelKey {
  switch (kind) {
    case 'monitor':
      return 'bgRailMonitor';
    case 'subagent':
      return 'bgRailSubagent';
    case 'command':
    case 'shell':
    case 'terminal':
      return 'bgRailCommand';
    default:
      return 'bgRailOther';
  }
}

export function isHostCancellableXAgentTask(
  task: Pick<BackgroundNativeTaskLike, 'id' | 'owner' | 'cancellable'>,
): boolean {
  return task.owner === 'host' && task.cancellable === true && task.id.startsWith('xagent:');
}

export function isActiveBackgroundItem(item: { status: BackgroundRailTaskStatus }): boolean {
  return !isTerminalBackgroundTaskStatus(item.status as BackgroundTaskStatus);
}

export function selectPrimaryBackgroundItem<T extends { status: BackgroundRailTaskStatus }>(
  items: readonly T[],
): T | undefined {
  let primary: T | undefined;
  for (const item of items) {
    if (isActiveBackgroundItem(item)) primary = item;
  }
  return primary ?? items[items.length - 1];
}

export function normalizeNativeBackgroundItem(
  task: BackgroundNativeTaskLike,
  timing: BackgroundRailItemTiming = {},
): BackgroundRailItem {
  const hostCancelId = isHostCancellableXAgentTask(task) ? task.id : undefined;
  return {
    key: `native:${task.id}`,
    kind: task.kind,
    status: task.status,
    title: task.title,
    progressText: task.progressText,
    ...(task.error !== undefined ? { error: task.error } : {}),
    eventCount: task.eventCount,
    elapsedMs: timing.elapsedMs ?? task.elapsedMs,
    settledAt: timing.settledAt,
    messageId: task.messageId,
    ...(hostCancelId !== undefined ? { hostCancelId } : {}),
  };
}

export function normalizeDerivedBackgroundItem(task: BackgroundDerivedTaskLike): BackgroundRailItem {
  return {
    key: `derived:${task.messageId}`,
    kind: task.kind,
    status: task.status,
    title: task.title,
    progressText: task.detail,
    eventCount: task.eventCount,
    elapsedMs: task.elapsedTimeMs,
    messageId: task.messageId,
  };
}

export function backgroundRailItemSignature(items: readonly BackgroundRailItem[]): string {
  return items
    .filter(isActiveBackgroundItem)
    .map((item) => `${item.key}:${item.kind}:${item.status}`)
    .sort()
    .join('|');
}

/** `baseSignature: null` 表示无基础数据；空字符串仍是有效基础签名（如仅有终态任务）。 */
export function mergeAskReturnSignature(
  baseSignature: string | null,
  askReturnKey: string | null = null,
): string {
  if (askReturnKey === null) return baseSignature ?? '';
  if (baseSignature === null) return `xagent|ask:${askReturnKey}`;
  return `${baseSignature}|ask:${askReturnKey}`;
}

export function resolveBackgroundCountsState(args: {
  counts?: BackgroundCountsLike;
  hasTaskLedger: boolean;
  visibleItemCount: number;
  askReturnCount?: number;
}): BackgroundCountsState {
  const counts = { alive: args.counts?.alive ?? 0, pending: args.counts?.pending ?? 0 };
  const countsTotal = counts.alive + counts.pending;
  const countsOnly = !args.hasTaskLedger && args.visibleItemCount === 0 && countsTotal > 0;
  const askCount = Math.max(0, args.askReturnCount ?? 0);
  const hasAskReturn = askCount > 0;
  return {
    counts,
    countsTotal,
    countsOnly,
    countsSignature: countsOnly ? `bgPending:${counts.alive}:${counts.pending}` : '',
    askCount,
    hasAskReturn,
    active: args.visibleItemCount > 0 || countsOnly || hasAskReturn,
  };
}

export function resolveBackgroundRailViewState(args: {
  allItems: readonly BackgroundRailItem[];
  visibleItemCount: number;
  counts?: BackgroundCountsLike;
  hasTaskLedger: boolean;
  askReturnCount?: number;
  /** 优先传稳定任务 id 集；只有投影缺少列表时才退回数量。 */
  askReturnKey?: string | null;
}): BackgroundRailViewState {
  const countsState = resolveBackgroundCountsState(args);
  const itemsSignature = backgroundRailItemSignature(args.allItems);
  // 只有终态项时仍要给出可隐藏的非空签名；终态后续退场仍沿用同一份条目，不会误复活。
  const latestTerminal = args.allItems
    .filter((item) => !isActiveBackgroundItem(item))
    .sort((a, b) => (b.settledAt ?? 0) - (a.settledAt ?? 0))[0];
  const terminalOnlySignature = itemsSignature
    ? ''
    : latestTerminal
      ? `${latestTerminal.key}:${latestTerminal.kind}:${latestTerminal.status}`
      : '';
  const baseSignature = countsState.countsOnly
    ? countsState.countsSignature
    : itemsSignature || terminalOnlySignature;
  const signature = mergeAskReturnSignature(
    baseSignature || null,
    countsState.hasAskReturn ? (args.askReturnKey ?? String(countsState.askCount)) : null,
  );
  return { ...countsState, signature };
}
