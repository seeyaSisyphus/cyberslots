/**
 * sessionRuntimeMirror — 会话只读远程投影适配（从 SessionManager 外置）。
 *
 * 会话内生状态 `runtimeSnaps` / `bgTasks` / `messageStore rev` 保留在 `SessionManager`；
 * 本模块仅负责以只读适配口径提供远程投影视图（同时兼容既有单测桩上的旧方法名）。
 */
import type { PermissionMode, SlashCommandInfo } from '@shared/types';

export interface SessionRuntimeSnapView {
  models?: { current: string; available: string[] };
  thinking?: { current: string; available: string[]; model?: string };
  modes?: { current: PermissionMode; available: PermissionMode[]; planMode: boolean };
  commands?: SlashCommandInfo[];
}

export interface SessionMirrorSource {
  runtimeSnapshotFor?(sessionId: string): SessionRuntimeSnapView | undefined;
  remoteRuntimeSnapshot?(sessionId: string): SessionRuntimeSnapView | undefined;
  backgroundCountsFor?(sessionId: string): { alive: number; pending: number } | undefined;
  remoteBackgroundCounts?(sessionId: string): { alive: number; pending: number } | undefined;
  messageRevisionStamp?(sessionId: string): string | undefined;
  messageStampForRemote?(sessionId: string): string | undefined;
}

export function readRemoteRuntimeSnapshot(
  sessions: SessionMirrorSource,
  sessionId: string,
): SessionRuntimeSnapView | undefined {
  if (typeof sessions.runtimeSnapshotFor === 'function') {
    return sessions.runtimeSnapshotFor(sessionId);
  }
  return sessions.remoteRuntimeSnapshot?.(sessionId);
}

export function readRemoteBackgroundCounts(
  sessions: SessionMirrorSource,
  sessionId: string,
): { alive: number; pending: number } | undefined {
  if (typeof sessions.backgroundCountsFor === 'function') {
    return sessions.backgroundCountsFor(sessionId);
  }
  return sessions.remoteBackgroundCounts?.(sessionId);
}

export function readMessageStampForRemote(
  sessions: SessionMirrorSource,
  sessionId: string,
): string | undefined {
  if (typeof sessions.messageRevisionStamp === 'function') {
    return sessions.messageRevisionStamp(sessionId);
  }
  return sessions.messageStampForRemote?.(sessionId);
}
