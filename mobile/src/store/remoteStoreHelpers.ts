/**
 * remoteStoreHelpers —— `remoteStore` 的本地持久化、行条关闭记忆、归档墓碑与活动态清扫辅助函数。
 */
import { parseDismissedSignatures, serializeDismissedSignatures } from '@shared/dismissedRails';
import { isRemoteUploadPath } from '@shared/mobileAttachmentPolicy';
import type { SessionSummary } from '../rpc/protocol';

export const PLAN_DISMISS_KEY = 'cs.planDismissed';
export const CHANGES_DISMISS_KEY = 'cs.changesDismissed';
export const SHADOW_DISMISS_KEY = 'cs.shadowRefusalDismissed';
export const CTX_OVERFLOW_DISMISS_KEY = 'cs.contextOverflowDismissed';
export const TOWER_DISMISS_KEY = 'cs.towerDismissed';
export const SWARM_DISMISS_KEY = 'cs.swarmDismissed';
export const WORKFLOW_DISMISS_KEY = 'cs.workflowDismissed';
export const RACE_NOTICE_DISMISS_KEY = 'cs.raceNoticeDismissed';

export function stripStaleActivity(
  summaries: SessionSummary[],
  dispatching: Record<string, boolean>,
  streamBySession: Record<string, { turnId: number; text: string; ended?: boolean }>,
): { dispatching?: Record<string, boolean>; streamBySession?: Record<string, { turnId: number; text: string; ended?: boolean }> } {
  let touched = false;
  const d = { ...dispatching };
  const s = { ...streamBySession };
  for (const sum of summaries) {
    if (sum.status === 'idle' || sum.status === 'error' || sum.status === 'closed') {
      if (d[sum.id] !== undefined) {
        delete d[sum.id];
        touched = true;
      }
      if (s[sum.id] !== undefined) {
        delete s[sum.id];
        touched = true;
      }
    }
  }
  return touched ? { dispatching: d, streamBySession: s } : {};
}

export function readDismissedMap(key: string): Record<string, string | undefined> {
  try {
    return parseDismissedSignatures(localStorage.getItem(key));
  } catch {
    return {};
  }
}

export function persistDismissedMap(key: string, val: Record<string, string | undefined>): void {
  try {
    localStorage.setItem(key, serializeDismissedSignatures(val));
  } catch {
    // ignore
  }
}

const ARCHIVE_TOMBSTONE_MS = 5_000;
const archiveTombstones = new Map<string, number>();

export function burySession(sessionId: string): void {
  const now = Date.now();
  for (const [id, until] of archiveTombstones) {
    if (until <= now) archiveTombstones.delete(id);
  }
  archiveTombstones.set(sessionId, now + ARCHIVE_TOMBSTONE_MS);
}

export function reviveSession(sessionId: string): void {
  archiveTombstones.delete(sessionId);
}

export function isSessionBuried(sessionId: string): boolean {
  const until = archiveTombstones.get(sessionId);
  if (until === undefined) return false;
  if (Date.now() >= until) {
    archiveTombstones.delete(sessionId);
    return false;
  }
  return true;
}

export function workspaceFileRefs(paths: string[] | undefined): string[] | undefined {
  if (!paths?.length) return undefined;
  const kept = paths.filter((p) => !isRemoteUploadPath(p));
  return kept.length > 0 ? kept : undefined;
}
