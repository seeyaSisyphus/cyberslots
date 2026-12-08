import type { RemoteStore } from './remoteStore';

export const MOBILE_VOLATILE_SESSION_LIMIT = 32;
export const MOBILE_DIGEST_SESSION_LIMIT = 256;

export type MobileVolatileState = Pick<
  RemoteStore,
  'digests' | 'runtimeBySession' | 'streamBySession' | 'thinkingBySession' | 'metaBySession' |
  'taskProgressByKey' | 'dispatching' | 'sessions'
>;
type VolatilePrunePatch = Partial<Pick<
  RemoteStore,
  'digests' | 'runtimeBySession' | 'streamBySession' | 'thinkingBySession' | 'metaBySession' | 'taskProgressByKey' | 'dispatching'
>>;

function evictionCandidates(
  ids: ReadonlySet<string>,
  protectedIds: ReadonlySet<string>,
  touchedAt: ReadonlyMap<string, number>,
  maxEntries: number,
): string[] {
  if (ids.size <= maxEntries) return [];
  return [...ids]
    .filter((id) => !protectedIds.has(id))
    .sort((a, b) => (touchedAt.get(a) ?? 0) - (touchedAt.get(b) ?? 0))
    .slice(0, ids.size - maxEntries);
}

function pruneRecord<T>(record: Record<string, T>, evicted: ReadonlySet<string>): Record<string, T> {
  const next = { ...record };
  for (const id of evicted) delete next[id];
  return next;
}

export function pruneMobileVolatileSessions(
  state: MobileVolatileState,
  activeSessionId: string | null,
  touchedAt: Map<string, number>,
  maxEntries = MOBILE_VOLATILE_SESSION_LIMIT,
  maxDigestEntries = MOBILE_DIGEST_SESSION_LIMIT,
): VolatilePrunePatch {
  const protectedIds = new Set<string>();
  if (activeSessionId) protectedIds.add(activeSessionId);
  for (const [id, stream] of Object.entries(state.streamBySession)) if (!stream.ended) protectedIds.add(id);
  for (const [id, stream] of Object.entries(state.thinkingBySession)) if (!stream.ended) protectedIds.add(id);
  for (const [id, dispatching] of Object.entries(state.dispatching)) if (dispatching) protectedIds.add(id);
  for (const session of state.sessions) {
    if (session.status === 'running' || session.status === 'starting' || session.status === 'awaiting') protectedIds.add(session.id);
  }
  for (const [id, digest] of Object.entries(state.digests)) {
    if (digest.bgActive || digest.engineBgActive || digest.xagentActive || (digest.bg?.alive ?? 0) > 0 || (digest.bg?.pending ?? 0) > 0) protectedIds.add(id);
  }

  const volatileIds = new Set<string>();
  for (const record of [state.runtimeBySession, state.streamBySession, state.thinkingBySession, state.metaBySession]) {
    for (const id of Object.keys(record)) volatileIds.add(id);
  }
  for (const key of Object.keys(state.taskProgressByKey)) volatileIds.add(key.split('\0')[0]!);
  const evictedVolatile = new Set(evictionCandidates(volatileIds, protectedIds, touchedAt, maxEntries));
  const evictedDigests = new Set(evictionCandidates(new Set(Object.keys(state.digests)), protectedIds, touchedAt, maxDigestEntries));
  const patch: VolatilePrunePatch = {};
  if (evictedDigests.size > 0) patch.digests = pruneRecord(state.digests, evictedDigests);
  if (evictedVolatile.size > 0) {
    patch.runtimeBySession = pruneRecord(state.runtimeBySession, evictedVolatile);
    patch.streamBySession = pruneRecord(state.streamBySession, evictedVolatile);
    patch.thinkingBySession = pruneRecord(state.thinkingBySession, evictedVolatile);
    patch.metaBySession = pruneRecord(state.metaBySession, evictedVolatile);
    patch.dispatching = pruneRecord(state.dispatching, evictedVolatile);
    patch.taskProgressByKey = Object.fromEntries(
      Object.entries(state.taskProgressByKey).filter(([key]) => !evictedVolatile.has(key.split('\0')[0]!)),
    ) as VolatilePrunePatch['taskProgressByKey'];
  }
  for (const id of new Set([...evictedVolatile, ...evictedDigests])) touchedAt.delete(id);
  return patch;
}
