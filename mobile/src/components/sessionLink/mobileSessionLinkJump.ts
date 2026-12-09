import type { SessionSummary } from '../../rpc/protocol';
import { useRemoteStore } from '../../store/remoteStore';

export function findMobileLinkedTarget(
  state: Pick<ReturnType<typeof useRemoteStore.getState>, 'sessions' | 'archivedSessions'>,
  targetSessionId: string,
): { meta: SessionSummary; archived: boolean } | undefined {
  const live = state.sessions.find((m) => m.id === targetSessionId);
  if (live) return { meta: live, archived: Boolean(live.archivedAt) };
  const archived = Array.isArray(state.archivedSessions)
    ? state.archivedSessions.find((m) => m.id === targetSessionId)
    : undefined;
  if (archived) return { meta: archived, archived: true };
  return undefined;
}

export function canJumpToMobileLinkedSessionId(
  state: Pick<ReturnType<typeof useRemoteStore.getState>, 'sessions' | 'archivedSessions'>,
  targetSessionId: string | undefined,
): boolean {
  return Boolean(targetSessionId && findMobileLinkedTarget(state, targetSessionId));
}

export function openMobileLinkedSession(targetSessionId: string): boolean {
  const found = findMobileLinkedTarget(useRemoteStore.getState(), targetSessionId);
  if (!found) return false;
  window.location.hash = found.archived ? `#session/${targetSessionId}?archive=1` : `#session/${targetSessionId}`;
  return true;
}
