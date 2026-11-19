/**
 * monitorCardViewModel — 桌面与移动端 MonitorCard 状态与耗时派生真源（契约 24 / 契约 347）。
 *
 * 桌面在 running 态缺失 elapsedMs 时允许用本机 `startedAt` 外推；
 * 移动端因主机/手机可能存在时钟差，必须省略 `localStartedAt`（只采信主进程算好的 elapsedMs / durationMs）。
 * `fallbackSettled` 表示重启/回合末未收到终态：显示状态未知，不再按活跃任务外推耗时。
 */

import { isToolCallActive } from './toolCallActivity';

export type MonitorStatusKey =
  | 'bgMonitorWatching'
  | 'bgMonitorTimedOut'
  | 'bgMonitorCanceled'
  | 'bgMonitorFailed'
  | 'bgMonitorDone'
  | 'subagentMemberUnknown';

export interface DeriveMonitorCardInput {
  status?: string;
  fallbackSettled?: boolean;
  timedOut?: boolean;
  elapsedMs?: number;
  durationMs?: number;
  /** 仅桌面传 m.startedAt；移动端严禁传，避免跨机时钟漂移（契约 347）。 */
  localStartedAt?: number;
  now?: number;
}

export interface MonitorCardViewModel {
  active: boolean;
  failed: boolean;
  canceled: boolean;
  statusKey: MonitorStatusKey;
  elapsed: number | undefined;
}

export function deriveMonitorCardViewModel(input: DeriveMonitorCardInput): MonitorCardViewModel {
  const { status, fallbackSettled, timedOut, elapsedMs, durationMs, localStartedAt, now } = input;
  const active = isToolCallActive({ status, bgFallbackSettled: fallbackSettled });
  const failed = status === 'failed';
  const canceled = status === 'canceled';
  const statusKey: MonitorStatusKey = active
    ? 'bgMonitorWatching'
    : (status === 'in_progress' || status === 'pending') && fallbackSettled
      ? 'subagentMemberUnknown'
      : timedOut
        ? 'bgMonitorTimedOut'
        : canceled
          ? 'bgMonitorCanceled'
          : failed
            ? 'bgMonitorFailed'
            : 'bgMonitorDone';
  const elapsed =
    elapsedMs ??
    (active && localStartedAt != null ? (now ?? Date.now()) - localStartedAt : undefined) ??
    durationMs;

  return { active, failed, canceled, statusKey, elapsed };
}
