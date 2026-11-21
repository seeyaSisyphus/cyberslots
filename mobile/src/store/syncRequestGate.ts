/**
 * Unified causal sync request gate for mobile RPC pulls and broadcasts.
 *
 * Combines:
 *  - Host monotonic `(producerEpoch, revision)` versioning (`RemoteSyncEnvelopeMeta`)
 *  - Legacy fallback pinning + client pull generation ordering when connected to an
 *    older desktop host that does not attach `sync` metadata
 *  - Global reset generation invalidating all pre-unpair/pre-repair in-flight pulls
 */
import {
  createEmptySyncCursorState,
  evaluateRemoteSync,
  reconcileVersionedCollection,
  reconcileVersionedRecord,
  switchSyncEpoch,
  type ReconcileCollectionResult,
  type ReconcileRecordResult,
  type RemoteSyncCursorState,
  type RemoteSyncEnvelopeMeta,
  type RemoteSyncLane,
  type SyncDecision,
} from '@shared/remoteSync';

export interface PullToken {
  readonly lane: RemoteSyncLane;
  readonly scopeKey: string;
  readonly gen: number;
  readonly resetGen: number;
}

interface LaneGateState {
  cursor: RemoteSyncCursorState;
  nextGen: number;
  latestCompletedLegacyGen: Map<string, number>;
  activePullPins: Map<number, Set<string>>;
}

function makeLaneState(authoritativeEpoch?: string): LaneGateState {
  return {
    cursor: createEmptySyncCursorState(authoritativeEpoch),
    nextGen: 0,
    latestCompletedLegacyGen: new Map(),
    activePullPins: new Map(),
  };
}

export class SyncRequestGate {
  private resetGen = 0;
  private authoritativeEpoch: string | undefined;
  private readonly lanes = new Map<RemoteSyncLane, LaneGateState>();

  private laneOf(lane: RemoteSyncLane): LaneGateState {
    let state = this.lanes.get(lane);
    if (!state) {
      state = makeLaneState(this.authoritativeEpoch);
      this.lanes.set(lane, state);
    }
    return state;
  }

  getAuthoritativeEpoch(): string | undefined {
    return this.authoritativeEpoch;
  }

  getCursor(lane: RemoteSyncLane): RemoteSyncCursorState {
    return this.laneOf(lane).cursor;
  }

  /**
   * Declares the active host epoch from `auth` handshake.
   * Same epoch (e.g. 1-RTT resume) preserves all cursors; changed epoch retires the
   * old epoch across all lanes without dropping queued local state.
   */
  setAuthoritativeEpoch(epoch: string | undefined): void {
    if (!epoch) return;
    if (this.authoritativeEpoch === epoch) return;
    this.authoritativeEpoch = epoch;
    for (const laneState of this.lanes.values()) {
      const switched = switchSyncEpoch(laneState.cursor, epoch, { authoritative: true });
      if (switched.changed) {
        laneState.cursor = switched.nextState;
      }
      laneState.latestCompletedLegacyGen.clear();
    }
  }

  /** Clears all host causal cursors & invalidates any currently in-flight RPC pulls. */
  resetAll(): void {
    this.resetGen += 1;
    this.authoritativeEpoch = undefined;
    this.lanes.clear();
  }

  /** Starts a tracked RPC pull for `lane` (optional entity/domain `scopeKey`). */
  beginPull(lane: RemoteSyncLane, scopeKey = '*'): PullToken {
    const state = this.laneOf(lane);
    state.nextGen += 1;
    const gen = state.nextGen;
    state.activePullPins.set(gen, new Set());
    return { lane, scopeKey, gen, resetGen: this.resetGen };
  }

  /** Checks whether `token` is still current with respect to `resetAll()` and legacy order. */
  isPullTokenValid(token: PullToken): boolean {
    if (token.resetGen !== this.resetGen) return false;
    const state = this.laneOf(token.lane);
    const prevLegacy = state.latestCompletedLegacyGen.get(token.scopeKey) ?? 0;
    return token.gen >= prevLegacy;
  }

  private consumePullToken(token: PullToken): { valid: boolean; pinnedKeys: Set<string>; state: LaneGateState } {
    const state = this.laneOf(token.lane);
    const pins = state.activePullPins.get(token.gen) ?? new Set<string>();
    state.activePullPins.delete(token.gen);
    if (token.resetGen !== this.resetGen) {
      return { valid: false, pinnedKeys: new Set(), state };
    }
    return { valid: true, pinnedKeys: pins, state };
  }

  /** Cancels an active pull (e.g. RPC failed/timed out) without advancing cursors. */
  abortPull(token: PullToken): void {
    this.lanes.get(token.lane)?.activePullPins.delete(token.gen);
  }

  /**
   * Records a pushed event for `(lane, entityKey)`.
   * Pushes always pin `entityKey` against concurrent legacy pulls, and when `sync`
   * is provided verify host causality via `evaluateRemoteSync`.
   */
  acceptPush(
    lane: RemoteSyncLane,
    entityKey: string,
    sync: RemoteSyncEnvelopeMeta | undefined,
  ): { accept: boolean; legacy: boolean; decision?: SyncDecision } {
    const state = this.laneOf(lane);
    for (const set of state.activePullPins.values()) {
      set.add(entityKey);
    }
    if (!sync) {
      return { accept: true, legacy: true };
    }
    const decision = evaluateRemoteSync(state.cursor, sync, {
      expectedLane: lane,
      authoritativeEpoch: this.authoritativeEpoch,
    });
    if (decision.accept) {
      state.cursor = decision.nextState;
    } else if (decision.epochChanged) {
      state.cursor = decision.nextState;
    }
    return { accept: decision.accept, legacy: false, decision };
  }

  /** Evaluates & commits a scalar/full-replace pull (e.g. `settings`, `antigravityWarmup`). */
  acceptScalarPull(
    token: PullToken,
    sync: RemoteSyncEnvelopeMeta | undefined,
  ): { accept: boolean; legacy: boolean; reason: string; pinnedKeys: Set<string> } {
    const { valid, pinnedKeys, state } = this.consumePullToken(token);
    if (!valid) {
      return { accept: false, legacy: false, reason: 'reset_invalidated', pinnedKeys };
    }
    if (!sync) {
      const prev = state.latestCompletedLegacyGen.get(token.scopeKey) ?? 0;
      if (token.gen < prev) {
        return { accept: false, legacy: true, reason: 'legacy_stale_gen', pinnedKeys };
      }
      if (pinnedKeys.has('*') || pinnedKeys.has(token.scopeKey)) {
        return { accept: false, legacy: true, reason: 'legacy_pinned_by_push', pinnedKeys };
      }
      state.latestCompletedLegacyGen.set(token.scopeKey, token.gen);
      return { accept: true, legacy: true, reason: 'legacy_accepted', pinnedKeys };
    }
    const decision = evaluateRemoteSync(state.cursor, sync, {
      expectedLane: token.lane,
      authoritativeEpoch: this.authoritativeEpoch,
    });
    if (decision.accept) {
      state.cursor = decision.nextState;
    }
    return {
      accept: decision.accept,
      legacy: false,
      reason: decision.reason,
      pinnedKeys,
    };
  }

  /**
   * Reconciles a pulled list against current items using host `sync` when present,
   * or legacy client generation + concurrent push pinning when connected to an older host.
   */
  resolveCollectionPull<T>(
    token: PullToken,
    currentItems: readonly T[],
    incomingItems: readonly T[],
    keyOf: (item: T) => string,
    sync: RemoteSyncEnvelopeMeta | undefined,
    options?: {
      preserveItem?: (item: T) => boolean;
      legacyPinnedMerge?: (current: readonly T[], incoming: readonly T[], pinnedKeys: ReadonlySet<string>) => T[];
    },
  ): ReconcileCollectionResult<T> & { pinnedKeys: Set<string> } {
    const { valid, pinnedKeys, state } = this.consumePullToken(token);
    if (!valid) {
      return {
        applied: false,
        legacy: false,
        items: [...currentItems],
        nextCursor: state.cursor,
        reason: 'epoch_mismatch',
        pinnedKeys,
      };
    }

    if (!sync) {
      const prev = state.latestCompletedLegacyGen.get(token.scopeKey) ?? 0;
      if (token.gen < prev) {
        return {
          applied: false,
          legacy: true,
          items: [...currentItems],
          nextCursor: state.cursor,
          reason: 'legacy_missing_sync',
          pinnedKeys,
        };
      }
      state.latestCompletedLegacyGen.set(token.scopeKey, token.gen);
      const items = options?.legacyPinnedMerge
        ? options.legacyPinnedMerge(currentItems, incomingItems, pinnedKeys)
        : defaultLegacyMergeCollection(currentItems, incomingItems, keyOf, pinnedKeys);
      return {
        applied: true,
        legacy: true,
        items,
        nextCursor: state.cursor,
        reason: 'legacy_missing_sync',
        pinnedKeys,
      };
    }

    const res = reconcileVersionedCollection(state.cursor, currentItems, incomingItems, keyOf, sync, {
      expectedLane: token.lane,
      authoritativeEpoch: this.authoritativeEpoch,
      preserveItem: (item) => Boolean(options?.preserveItem?.(item)),
    });
    if (res.applied) {
      state.cursor = res.nextCursor;
    }
    return { ...res, pinnedKeys };
  }

  /** Reconciles a keyed record snapshot (`key -> value`) with the same causal guarantee. */
  resolveRecordPull<T>(
    token: PullToken,
    currentRecord: Readonly<Record<string, T>>,
    incomingRecord: Readonly<Record<string, T>>,
    sync: RemoteSyncEnvelopeMeta | undefined,
    options?: { preserveKey?: (key: string, value: T) => boolean },
  ): ReconcileRecordResult<T> & { pinnedKeys: Set<string> } {
    const { valid, pinnedKeys, state } = this.consumePullToken(token);
    if (!valid) {
      return {
        applied: false,
        legacy: false,
        record: { ...currentRecord },
        nextCursor: state.cursor,
        reason: 'epoch_mismatch',
        pinnedKeys,
      };
    }
    if (!sync) {
      const prev = state.latestCompletedLegacyGen.get(token.scopeKey) ?? 0;
      if (token.gen < prev) {
        return {
          applied: false,
          legacy: true,
          record: { ...currentRecord },
          nextCursor: state.cursor,
          reason: 'legacy_missing_sync',
          pinnedKeys,
        };
      }
      state.latestCompletedLegacyGen.set(token.scopeKey, token.gen);
      const merged: Record<string, T> = {};
      for (const [k, cur] of Object.entries(currentRecord)) {
        if (pinnedKeys.has(k) || options?.preserveKey?.(k, cur)) {
          merged[k] = cur;
        }
      }
      for (const [k, inc] of Object.entries(incomingRecord)) {
        if (!pinnedKeys.has(k)) {
          merged[k] = inc;
        }
      }
      return {
        applied: true,
        legacy: true,
        record: merged,
        nextCursor: state.cursor,
        reason: 'legacy_missing_sync',
        pinnedKeys,
      };
    }
    const res = reconcileVersionedRecord(state.cursor, currentRecord, incomingRecord, sync, {
      expectedLane: token.lane,
      authoritativeEpoch: this.authoritativeEpoch,
      preserveKey: options?.preserveKey,
    });
    if (res.applied) {
      state.cursor = res.nextCursor;
    }
    return { ...res, pinnedKeys };
  }

  /**
   * Reconciles a scoped subset of keys (for example `sessionId\nbrowser` + `sessionId\ncomputer`
   * returned by `screencast.activity`) against per-key host revisions.
   */
  resolveScopedRecordPull<T>(
    token: PullToken,
    scopedKeys: readonly string[],
    currentByKey: Readonly<Record<string, T>>,
    incomingByKey: Readonly<Record<string, T>>,
    sync: RemoteSyncEnvelopeMeta | undefined,
  ): { applied: boolean; record: Record<string, T> } {
    const { valid, pinnedKeys, state } = this.consumePullToken(token);
    if (!valid) {
      return { applied: false, record: { ...currentByKey } };
    }
    if (!sync) {
      const prev = state.latestCompletedLegacyGen.get(token.scopeKey) ?? 0;
      if (token.gen < prev) {
        return { applied: false, record: { ...currentByKey } };
      }
      state.latestCompletedLegacyGen.set(token.scopeKey, token.gen);
      const out: Record<string, T> = {};
      for (const k of scopedKeys) {
        if (pinnedKeys.has(k)) {
          if (Object.hasOwn(currentByKey, k)) out[k] = currentByKey[k]!;
        } else if (Object.hasOwn(incomingByKey, k)) {
          out[k] = incomingByKey[k]!;
        }
      }
      return { applied: true, record: out };
    }
    if (sync.lane !== token.lane) {
      return { applied: false, record: { ...currentByKey } };
    }
    if (this.authoritativeEpoch && sync.producerEpoch !== this.authoritativeEpoch) {
      return { applied: false, record: { ...currentByKey } };
    }
    const switched = switchSyncEpoch(state.cursor, sync.producerEpoch, {
      authoritative: Boolean(this.authoritativeEpoch && sync.producerEpoch === this.authoritativeEpoch),
    });
    if (switched.rejectedRetired) {
      return { applied: false, record: { ...currentByKey } };
    }
    const base = switched.nextState;
    const nextByKeyRev = { ...base.byKeyRevision };
    const out: Record<string, T> = {};
    for (const k of scopedKeys) {
      const existingRev = Math.max(base.authoritativeRevision, nextByKeyRev[k] ?? 0);
      if (sync.revision <= existingRev) {
        if (Object.hasOwn(currentByKey, k)) out[k] = currentByKey[k]!;
      } else {
        nextByKeyRev[k] = sync.revision;
        if (Object.hasOwn(incomingByKey, k)) {
          out[k] = incomingByKey[k]!;
        }
      }
    }
    state.cursor = {
      producerEpoch: sync.producerEpoch,
      retiredEpochs: base.retiredEpochs,
      maxRevision: Math.max(base.maxRevision, sync.revision),
      authoritativeRevision: base.authoritativeRevision,
      byKeyRevision: nextByKeyRev,
    };
    return { applied: true, record: out };
  }
}

function defaultLegacyMergeCollection<T>(
  currentItems: readonly T[],
  incomingItems: readonly T[],
  keyOf: (item: T) => string,
  pinnedKeys: ReadonlySet<string>,
): T[] {
  if (pinnedKeys.size === 0) return [...incomingItems];
  const currentByKey = new Map<string, T>();
  for (const cur of currentItems) {
    currentByKey.set(keyOf(cur), cur);
  }
  const out: T[] = [];
  const seen = new Set<string>();
  for (const cur of currentItems) {
    const k = keyOf(cur);
    if (pinnedKeys.has(k) && !seen.has(k)) {
      out.push(cur);
      seen.add(k);
    }
  }
  for (const inc of incomingItems) {
    const k = keyOf(inc);
    if (seen.has(k)) continue;
    if (pinnedKeys.has(k) && !currentByKey.has(k)) {
      // Pinned by resolution push during legacy pull -> do not resurrect.
      seen.add(k);
      continue;
    }
    out.push(inc);
    seen.add(k);
  }
  return out;
}

export const remoteSyncGate = new SyncRequestGate();
