/**
 * Host monotonic sync version tracker (`(producerEpoch, revision)` per sync lane).
 *
 * Binds `producerEpoch` to the current host epoch from `RemoteSessionResume` so client
 * reconnects and epoch resets cleanly invalidate stale out-of-order frames.
 */
import { resolveSyncTargetForRemoteEvent } from '@shared/remoteEventContracts';
import type { RemoteSyncEnvelopeMeta, RemoteSyncLane } from '@shared/remoteSync';

export class RemoteSyncVersionTracker {
  private epochSnapshot = '';
  private readonly counters = new Map<RemoteSyncLane, number>();

  constructor(private readonly getEpoch: () => string) {}

  private ensureCurrentEpoch(): string {
    const epoch = this.getEpoch();
    if (epoch !== this.epochSnapshot) {
      this.epochSnapshot = epoch;
      this.counters.clear();
    }
    return epoch;
  }

  reset(): void {
    this.counters.clear();
    this.epochSnapshot = this.getEpoch();
  }

  peek(lane: RemoteSyncLane): number {
    this.ensureCurrentEpoch();
    return this.counters.get(lane) ?? 0;
  }

  next(lane: RemoteSyncLane, key = '*', authoritative?: boolean): RemoteSyncEnvelopeMeta {
    const producerEpoch = this.ensureCurrentEpoch();
    const rev = (this.counters.get(lane) ?? 0) + 1;
    this.counters.set(lane, rev);
    return {
      lane,
      producerEpoch,
      revision: rev,
      key,
      ...(authoritative ? { authoritative: true } : {}),
    };
  }

  stampAuthoritative(lane: RemoteSyncLane, key = '*', authoritative = true): RemoteSyncEnvelopeMeta {
    return this.next(lane, key, authoritative);
  }

  stampEvent(method: string, params: unknown): RemoteSyncEnvelopeMeta | undefined {
    const target = resolveSyncTargetForRemoteEvent(method, params);
    if (!target) return undefined;
    return this.next(target.lane, target.key, target.authoritative ? true : undefined);
  }
}
