/**
 * Cross-end state synchronization primitives (shared pure logic, zero runtime deps).
 *
 * Models monotonic host causality `(producerEpoch, revision)` per sync lane so
 * pull/pull, push/pull, and push/push interleavings never let stale snapshots
 * overwrite newer state or resurrect items deleted before the pull started.
 */

export type RemoteSyncLane =
  | 'xagent'
  | 'sessionLinks'
  | 'approvals'
  | 'crons'
  | 'cronRuns'
  | 'settings'
  | 'notifications'
  | 'subagentApply'
  | 'queues'
  | 'sessions'
  | 'digests'
  | 'toolActivity'
  | 'antigravityWarmup';

export interface RemoteSyncHead<L extends RemoteSyncLane = RemoteSyncLane> {
  lane: L;
  /** Host epoch (matches host's current RemoteSessionResume hostEpoch). */
  producerEpoch: string;
  /** Strictly monotonic revision within producerEpoch (>= 1). */
  revision: number;
}

export interface RemoteSyncEnvelopeMeta<L extends RemoteSyncLane = RemoteSyncLane> extends RemoteSyncHead<L> {
  /** Entity key inside lane, or '*' for whole-lane snapshots. */
  key: string;
  /** True when the payload represents the full active set as of `revision`. */
  authoritative?: boolean;
}

export interface RemoteSyncCursorState {
  producerEpoch?: string;
  /** Bounded FIFO of retired epochs so delayed frames cannot regress the epoch. */
  retiredEpochs: string[];
  /** Highest revision observed in this epoch (across all keys). */
  maxRevision: number;
  /** Highest authoritative ('*') snapshot revision applied in this epoch. */
  authoritativeRevision: number;
  /** Per-key highest applied revision strictly above authoritativeRevision. */
  byKeyRevision: Record<string, number>;
}

export interface SyncDecision {
  accept: boolean;
  reason:
    | 'accepted'
    | 'legacy_missing_sync'
    | 'invalid_sync'
    | 'lane_mismatch'
    | 'epoch_mismatch'
    | 'retired_epoch'
    | 'stale_authoritative'
    | 'stale_key';
  epochChanged: boolean;
  nextState: RemoteSyncCursorState;
}

export interface SyncDecisionOptions {
  expectedLane?: RemoteSyncLane;
  authoritativeEpoch?: string;
}

const MAX_RETIRED_EPOCHS = 16;

export function createEmptySyncCursorState(producerEpoch?: string): RemoteSyncCursorState {
  return {
    ...(producerEpoch ? { producerEpoch } : {}),
    retiredEpochs: [],
    maxRevision: 0,
    authoritativeRevision: 0,
    byKeyRevision: {},
  };
}

export function isValidRemoteSyncMeta(raw: unknown): raw is RemoteSyncEnvelopeMeta {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.lane === 'string' &&
    r.lane.length > 0 &&
    typeof r.producerEpoch === 'string' &&
    r.producerEpoch.length > 0 &&
    typeof r.revision === 'number' &&
    Number.isInteger(r.revision) &&
    r.revision >= 0 &&
    typeof r.key === 'string' &&
    r.key.length > 0 &&
    (r.authoritative === undefined || typeof r.authoritative === 'boolean')
  );
}

/**
 * Transitions cursor to `nextEpoch`. When `authoritative` is true (e.g., from an `auth`
 * handshake), even a previously retired epoch name becomes active again.
 */
export function switchSyncEpoch(
  state: RemoteSyncCursorState,
  nextEpoch: string,
  options?: { authoritative?: boolean },
): { changed: boolean; rejectedRetired: boolean; nextState: RemoteSyncCursorState } {
  if (!nextEpoch) return { changed: false, rejectedRetired: false, nextState: state };
  if (state.producerEpoch === nextEpoch) {
    return { changed: false, rejectedRetired: false, nextState: state };
  }
  const wasRetired = state.retiredEpochs.includes(nextEpoch);
  if (wasRetired && !options?.authoritative) {
    return { changed: false, rejectedRetired: true, nextState: state };
  }
  const retired = state.retiredEpochs.filter((e) => e !== nextEpoch);
  if (state.producerEpoch) retired.push(state.producerEpoch);
  while (retired.length > MAX_RETIRED_EPOCHS) retired.shift();
  return {
    changed: true,
    rejectedRetired: false,
    nextState: {
      producerEpoch: nextEpoch,
      retiredEpochs: retired,
      maxRevision: 0,
      authoritativeRevision: 0,
      byKeyRevision: {},
    },
  };
}

/** Prune per-key revisions that are already covered by `authoritativeRevision`. */
function pruneCoveredKeys(byKeyRevision: Record<string, number>, authoritativeRevision: number): Record<string, number> {
  if (authoritativeRevision <= 0) return { ...byKeyRevision };
  const next: Record<string, number> = {};
  for (const [k, rev] of Object.entries(byKeyRevision)) {
    if (rev > authoritativeRevision) next[k] = rev;
  }
  return next;
}

/**
 * Evaluates whether `incoming` sync metadata causally supersedes the client's stored
 * cursor for the target lane (or key) and returns the updated cursor state.
 */
export function evaluateRemoteSync(
  state: RemoteSyncCursorState,
  incoming: RemoteSyncEnvelopeMeta | undefined,
  options?: SyncDecisionOptions,
): SyncDecision {
  if (!incoming) {
    return { accept: false, reason: 'legacy_missing_sync', epochChanged: false, nextState: state };
  }
  if (!isValidRemoteSyncMeta(incoming)) {
    return { accept: false, reason: 'invalid_sync', epochChanged: false, nextState: state };
  }
  if (options?.expectedLane && incoming.lane !== options.expectedLane) {
    return { accept: false, reason: 'lane_mismatch', epochChanged: false, nextState: state };
  }
  if (options?.authoritativeEpoch && incoming.producerEpoch !== options.authoritativeEpoch) {
    return { accept: false, reason: 'epoch_mismatch', epochChanged: false, nextState: state };
  }

  const switched = switchSyncEpoch(state, incoming.producerEpoch, {
    authoritative: Boolean(options?.authoritativeEpoch && incoming.producerEpoch === options.authoritativeEpoch),
  });
  if (switched.rejectedRetired) {
    return { accept: false, reason: 'retired_epoch', epochChanged: false, nextState: state };
  }

  const base = switched.nextState;
  const isAuthoritative = incoming.authoritative === true || incoming.key === '*';

  if (isAuthoritative) {
    if (incoming.revision <= base.authoritativeRevision) {
      return { accept: false, reason: 'stale_authoritative', epochChanged: switched.changed, nextState: base };
    }
    const pruned = pruneCoveredKeys(base.byKeyRevision, incoming.revision);
    return {
      accept: true,
      reason: 'accepted',
      epochChanged: switched.changed,
      nextState: {
        producerEpoch: incoming.producerEpoch,
        retiredEpochs: base.retiredEpochs,
        maxRevision: Math.max(base.maxRevision, incoming.revision),
        authoritativeRevision: incoming.revision,
        byKeyRevision: pruned,
      },
    };
  }

  const currentFloor = Math.max(base.authoritativeRevision, base.byKeyRevision[incoming.key] ?? 0);
  if (incoming.revision <= currentFloor) {
    return { accept: false, reason: 'stale_key', epochChanged: switched.changed, nextState: base };
  }
  return {
    accept: true,
    reason: 'accepted',
    epochChanged: switched.changed,
    nextState: {
      producerEpoch: incoming.producerEpoch,
      retiredEpochs: base.retiredEpochs,
      maxRevision: Math.max(base.maxRevision, incoming.revision),
      authoritativeRevision: base.authoritativeRevision,
      byKeyRevision: {
        ...base.byKeyRevision,
        [incoming.key]: incoming.revision,
      },
    },
  };
}

export interface ReconcileCollectionResult<T> {
  applied: boolean;
  legacy: boolean;
  items: T[];
  nextCursor: RemoteSyncCursorState;
  reason: SyncDecision['reason'];
}

/**
 * Reconciles an authoritative collection snapshot against current client state:
 *  - Missing items with known revision `<= snapRev` are removed ("missing means deleted").
 *  - Items touched at revision `> snapRev` are kept even if absent/older in the snapshot.
 *  - Incoming items whose key already moved to revision `> snapRev` (e.g. deleted by a
 *    newer push) are NOT resurrected.
 */
export function reconcileVersionedCollection<T>(
  cursor: RemoteSyncCursorState,
  currentItems: readonly T[],
  incomingItems: readonly T[],
  keyOf: (item: T) => string,
  sync: RemoteSyncEnvelopeMeta | undefined,
  options?: SyncDecisionOptions & { preserveItem?: (item: T) => boolean },
): ReconcileCollectionResult<T> {
  if (!sync) {
    return {
      applied: false,
      legacy: true,
      items: [...currentItems],
      nextCursor: cursor,
      reason: 'legacy_missing_sync',
    };
  }
  // Inspect pre-prune per-key revisions against incoming snapshot revision BEFORE evaluateRemoteSync prunes `<= snapRev`.
  const switched = switchSyncEpoch(cursor, sync.producerEpoch, {
    authoritative: Boolean(options?.authoritativeEpoch && sync.producerEpoch === options.authoritativeEpoch),
  });
  const priorByKey = switched.rejectedRetired ? cursor.byKeyRevision : switched.nextState.byKeyRevision;
  const decision = evaluateRemoteSync(cursor, sync, options);
  if (!decision.accept) {
    return {
      applied: false,
      legacy: false,
      items: [...currentItems],
      nextCursor: decision.nextState,
      reason: decision.reason,
    };
  }

  const snapRev = sync.revision;
  const incomingByKey = new Map<string, T>();
  for (const item of incomingItems) {
    incomingByKey.set(keyOf(item), item);
  }

  const out: T[] = [];
  const seen = new Set<string>();

  for (const cur of currentItems) {
    const k = keyOf(cur);
    if (seen.has(k)) continue;
    const keyRev = priorByKey[k] ?? 0;
    if (keyRev > snapRev) {
      out.push(cur);
      seen.add(k);
      continue;
    }
    const fresh = incomingByKey.get(k);
    if (fresh !== undefined) {
      out.push(fresh);
      seen.add(k);
    } else if (options?.preserveItem?.(cur)) {
      out.push(cur);
      seen.add(k);
    }
  }

  for (const inc of incomingItems) {
    const k = keyOf(inc);
    if (seen.has(k)) continue;
    const keyRev = priorByKey[k] ?? 0;
    if (keyRev > snapRev) continue; // Do not resurrect entities deleted/updated at a higher host revision.
    out.push(inc);
    seen.add(k);
  }

  return {
    applied: true,
    legacy: false,
    items: out,
    nextCursor: decision.nextState,
    reason: 'accepted',
  };
}

export interface ReconcileRecordResult<T> {
  applied: boolean;
  legacy: boolean;
  record: Record<string, T>;
  nextCursor: RemoteSyncCursorState;
  reason: SyncDecision['reason'];
}

/**
 * Reconciles a keyed record snapshot (`key -> value`) with the same causal guarantee:
 * keys updated/deleted at `revision > snapRev` survive an older authoritative pull.
 */
export function reconcileVersionedRecord<T>(
  cursor: RemoteSyncCursorState,
  currentRecord: Readonly<Record<string, T>>,
  incomingRecord: Readonly<Record<string, T>>,
  sync: RemoteSyncEnvelopeMeta | undefined,
  options?: SyncDecisionOptions & { preserveKey?: (key: string, value: T) => boolean },
): ReconcileRecordResult<T> {
  if (!sync) {
    return {
      applied: false,
      legacy: true,
      record: { ...currentRecord },
      nextCursor: cursor,
      reason: 'legacy_missing_sync',
    };
  }
  const switched = switchSyncEpoch(cursor, sync.producerEpoch, {
    authoritative: Boolean(options?.authoritativeEpoch && sync.producerEpoch === options.authoritativeEpoch),
  });
  const priorByKey = switched.rejectedRetired ? cursor.byKeyRevision : switched.nextState.byKeyRevision;
  const decision = evaluateRemoteSync(cursor, sync, options);
  if (!decision.accept) {
    return {
      applied: false,
      legacy: false,
      record: { ...currentRecord },
      nextCursor: decision.nextState,
      reason: decision.reason,
    };
  }

  const snapRev = sync.revision;
  const out: Record<string, T> = {};

  for (const [k, curVal] of Object.entries(currentRecord)) {
    const keyRev = priorByKey[k] ?? 0;
    if (keyRev > snapRev) {
      out[k] = curVal;
    } else if (Object.prototype.hasOwnProperty.call(incomingRecord, k)) {
      out[k] = incomingRecord[k]!;
    } else if (options?.preserveKey?.(k, curVal)) {
      out[k] = curVal;
    }
  }

  for (const [k, incVal] of Object.entries(incomingRecord)) {
    if (Object.prototype.hasOwnProperty.call(out, k)) continue;
    const keyRev = priorByKey[k] ?? 0;
    if (keyRev > snapRev) continue;
    out[k] = incVal;
  }

  return {
    applied: true,
    legacy: false,
    record: out,
    nextCursor: decision.nextState,
    reason: 'accepted',
  };
}

export function isRemoteSyncNewer(
  incoming: Pick<RemoteSyncHead, 'producerEpoch' | 'revision'>,
  current: Pick<RemoteSyncHead, 'producerEpoch' | 'revision'> | undefined,
): boolean {
  if (!current) return true;
  if (incoming.producerEpoch !== current.producerEpoch) return true;
  return incoming.revision > current.revision;
}
