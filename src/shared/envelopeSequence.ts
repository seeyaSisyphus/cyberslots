/**
 * Monotonic envelope sequencing & cursor tracking shared across main, desktop renderer,
 * and mobile PWA.
 *
 * Guarantees deterministic ordering per `(sessionId, lane)` using `(producerEpoch, seq)`
 * while staying backward-compatible with unsequenced test/legacy payloads (missing
 * `producerEpoch` or `seq` bypasses the monotonic rejection gate).
 */

/** Logical event lane so tool approvals & system broadcasts never collide with session streams. */
export type EngineEventLane = 'session' | 'system' | 'tool-approval';

/** Monotonic cursor tracked per `(sessionId, lane)` (or per session on mobile runtime pushes). */
export interface EnvelopeCursor {
  producerEpoch: number;
  seq: number;
}

/** Build a stable cursor key scoped by session and lane. */
export function envelopeCursorKey(sessionId: string, lane: EngineEventLane = 'session'): string {
  return `${sessionId}\0${lane}`;
}

/** Classification of an incoming `(producerEpoch, seq)` relative to a tracked cursor. */
export type EnvelopeSequenceKind = 'unsequenced' | 'stale' | 'contiguous' | 'gap';

/**
 * Determine whether an incoming sequenced payload is stale relative to `cursor`.
 * Missing `epoch` or `seq` never triggers rejection (synthetic fixtures / legacy hosts).
 */
export function isSequenceStale(
  cursor: EnvelopeCursor | undefined,
  epoch: number | undefined,
  seq: number | undefined,
): boolean {
  if (epoch === undefined || seq === undefined || !cursor) return false;
  if (epoch < cursor.producerEpoch) return true;
  if (epoch > cursor.producerEpoch) return false;
  return seq <= cursor.seq;
}

/**
 * Classify incoming `(epoch, seq)` (or coalesced contiguous range `[seqStart, seq]`)
 * against `cursor` for ordered consumers that recover gaps:
 * - `'unsequenced'`: missing `epoch` or `seq`
 * - `'stale'`: older epoch, duplicate `seq`, or earlier `seq` (entire range `<= cursor.seq`) in the same epoch
 * - `'contiguous'`: first sequenced frame (`!cursor`), bumped epoch, or exact `start === cursor.seq + 1`
 * - `'gap'`: same epoch with missing frames before `start` (`start > cursor.seq + 1`) or partial overlap
 */
export function classifyEnvelopeSequence(
  cursor: EnvelopeCursor | undefined,
  epoch: number | undefined,
  seq: number | undefined,
  seqStart?: number,
): EnvelopeSequenceKind {
  if (epoch === undefined || seq === undefined) return 'unsequenced';
  if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(seq)) return 'unsequenced';
  const start = seqStart ?? seq;
  if (!Number.isSafeInteger(start) || start > seq) return 'unsequenced';
  if (!cursor) return 'contiguous';
  if (epoch < cursor.producerEpoch) return 'stale';
  if (epoch > cursor.producerEpoch) return 'contiguous';
  if (seq <= cursor.seq) return 'stale';
  return start === cursor.seq + 1 ? 'contiguous' : 'gap';
}

/**
 * Advance a cursor map for `(key, epoch, seq)` if the payload is newer (or unsequenced).
 * Returns `{ accepted: false }` when `(epoch, seq)` is older or duplicate.
 */
export function advanceEnvelopeCursor(
  cursors: Map<string, EnvelopeCursor>,
  key: string,
  epoch: number | undefined,
  seq: number | undefined,
): boolean {
  if (epoch === undefined || seq === undefined) return true;
  if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(seq)) return true;
  const prev = cursors.get(key);
  if (isSequenceStale(prev, epoch, seq)) return false;
  cursors.set(key, { producerEpoch: epoch, seq });
  return true;
}

/**
 * Main-process monotonic sequence allocator per `(sessionId, lane)`.
 * `producerEpoch` starts at `initialEpoch` and only advances on explicit reset.
 */
export class MainEnvelopeSequencer {
  private epoch: number;
  private readonly seqByKey = new Map<string, number>();

  constructor(initialEpoch: number = Date.now()) {
    this.epoch = initialEpoch;
  }

  get currentEpoch(): number {
    return this.epoch;
  }

  /** Stamp the next strictly increasing `{ lane, producerEpoch, seq }` for `(sessionId, lane)`. */
  next(
    sessionId: string,
    lane: EngineEventLane = 'session',
  ): { lane: EngineEventLane; producerEpoch: number; seq: number } {
    const key = envelopeCursorKey(sessionId, lane);
    const seq = (this.seqByKey.get(key) ?? 0) + 1;
    this.seqByKey.set(key, seq);
    return { lane, producerEpoch: this.epoch, seq };
  }

  /** Bump `producerEpoch` and clear per-session sequence counters (e.g. host reset / clearAll). */
  bumpEpoch(): number {
    this.epoch = Math.max(this.epoch + 1, Date.now());
    this.seqByKey.clear();
    return this.epoch;
  }

  /** Read last issued sequence for a session/lane without advancing it (used by runtime pushes). */
  peekSeq(sessionId: string, lane: EngineEventLane = 'session'): number {
    return this.seqByKey.get(envelopeCursorKey(sessionId, lane)) ?? 0;
  }

  /** Forget sequence tracking for a deleted/forgotten session. */
  forgetSession(sessionId: string): void {
    const prefix = `${sessionId}\0`;
    for (const key of [...this.seqByKey.keys()]) {
      if (key.startsWith(prefix)) this.seqByKey.delete(key);
    }
  }
}
