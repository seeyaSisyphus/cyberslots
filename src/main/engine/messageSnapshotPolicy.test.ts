import { describe, expect, it } from 'vitest';

import {
  AUTO_SNAPSHOT_COOLDOWN_MS,
  AUTO_SNAPSHOT_HARD_BYTES_MULTIPLIER,
  LARGE_SNAPSHOT_COOLDOWN_MIN_BYTES,
  SNAPSHOT_BYTES_MAX_THRESHOLD,
  SNAPSHOT_BYTES_THRESHOLD,
  SNAPSHOT_OPS_MAX_THRESHOLD,
  SNAPSHOT_OPS_THRESHOLD,
  computeSnapshotThresholds,
  decideSnapshotSchedule,
  mergeEarliestDeadline,
  snapshotCooldownElapsed,
  type SnapshotScheduleFacts,
} from './messageSnapshotPolicy';

function baseFacts(overrides: Partial<SnapshotScheduleFacts> = {}): SnapshotScheduleFacts {
  return {
    mode: 'auto',
    now: 100_000,
    historyBytes: 8 * 1024 * 1024,
    journalOps: 0,
    journalBytes: 0,
    dirty: true,
    lastSnapshotAt: 95_000,
    snapInFlight: false,
    deferredCompactPending: false,
    autoSnapDeadlineAt: undefined,
    reason: 'auto',
    awaitFresh: false,
    shuttingDown: false,
    ...overrides,
  };
}

describe('messageSnapshotPolicy', () => {
  it('computeSnapshotThresholds scales linearly and clamps at floor/ceiling', () => {
    expect(computeSnapshotThresholds(0)).toEqual({
      ops: SNAPSHOT_OPS_THRESHOLD,
      bytes: SNAPSHOT_BYTES_THRESHOLD,
    });
    expect(computeSnapshotThresholds(4 * 1024 * 1024)).toEqual({
      ops: SNAPSHOT_OPS_THRESHOLD,
      bytes: SNAPSHOT_BYTES_THRESHOLD,
    });
    expect(computeSnapshotThresholds(8 * 1024 * 1024)).toEqual({
      ops: SNAPSHOT_OPS_THRESHOLD * 2,
      bytes: SNAPSHOT_BYTES_THRESHOLD * 2,
    });
    expect(computeSnapshotThresholds(512 * 1024 * 1024)).toEqual({
      ops: SNAPSHOT_OPS_MAX_THRESHOLD,
      bytes: SNAPSHOT_BYTES_MAX_THRESHOLD,
    });
  });

  it('snapshotCooldownElapsed handles small histories, missing lastSnapshotAt, and exact boundary', () => {
    expect(
      snapshotCooldownElapsed({
        now: 10_001,
        lastSnapshotAt: 10_000,
        snapshotBytes: LARGE_SNAPSHOT_COOLDOWN_MIN_BYTES - 1,
        cooldownMs: AUTO_SNAPSHOT_COOLDOWN_MS,
        largeSnapshotBytes: LARGE_SNAPSHOT_COOLDOWN_MIN_BYTES,
      }),
    ).toBe(true);

    expect(
      snapshotCooldownElapsed({
        now: 10_001,
        lastSnapshotAt: 0,
        snapshotBytes: LARGE_SNAPSHOT_COOLDOWN_MIN_BYTES,
        cooldownMs: AUTO_SNAPSHOT_COOLDOWN_MS,
        largeSnapshotBytes: LARGE_SNAPSHOT_COOLDOWN_MIN_BYTES,
      }),
    ).toBe(true);

    expect(
      snapshotCooldownElapsed({
        now: 10_000 + AUTO_SNAPSHOT_COOLDOWN_MS - 1,
        lastSnapshotAt: 10_000,
        snapshotBytes: LARGE_SNAPSHOT_COOLDOWN_MIN_BYTES,
        cooldownMs: AUTO_SNAPSHOT_COOLDOWN_MS,
        largeSnapshotBytes: LARGE_SNAPSHOT_COOLDOWN_MIN_BYTES,
      }),
    ).toBe(false);

    expect(
      snapshotCooldownElapsed({
        now: 10_000 + AUTO_SNAPSHOT_COOLDOWN_MS,
        lastSnapshotAt: 10_000,
        snapshotBytes: LARGE_SNAPSHOT_COOLDOWN_MIN_BYTES,
        cooldownMs: AUTO_SNAPSHOT_COOLDOWN_MS,
        largeSnapshotBytes: LARGE_SNAPSHOT_COOLDOWN_MIN_BYTES,
      }),
    ).toBe(true);
  });

  it('mergeEarliestDeadline picks the earliest defined timestamp', () => {
    expect(mergeEarliestDeadline(undefined, undefined)).toBeUndefined();
    expect(mergeEarliestDeadline(1200, undefined)).toBe(1200);
    expect(mergeEarliestDeadline(undefined, 900)).toBe(900);
    expect(mergeEarliestDeadline(1200, 900)).toBe(900);
    expect(mergeEarliestDeadline(800, 900)).toBe(800);
    expect(mergeEarliestDeadline(900, 900)).toBe(900);
  });

  it('auto mode skips when shutting down, in-flight, or at/below BOTH thresholds', () => {
    const { ops, bytes } = computeSnapshotThresholds(8 * 1024 * 1024);
    expect(
      decideSnapshotSchedule(baseFacts({ shuttingDown: true, journalOps: ops + 1 })),
    ).toEqual({
      action: 'skip',
      flushJournal: false,
      clearTimer: false,
      deferredCompactPending: false,
    });
    expect(
      decideSnapshotSchedule(baseFacts({ snapInFlight: true, journalOps: ops + 1, deferredCompactPending: true })),
    ).toEqual({
      action: 'skip',
      flushJournal: false,
      clearTimer: false,
      deferredCompactPending: true,
    });
    expect(
      decideSnapshotSchedule(baseFacts({ journalOps: ops, journalBytes: bytes })),
    ).toEqual({
      action: 'skip',
      flushJournal: false,
      clearTimer: false,
      deferredCompactPending: false,
    });
  });

  it('auto mode defers during cooldown up to exact 2x hard bytes limit and preserves deferredCompactPending when merging earlier deadline', () => {
    const { ops, bytes } = computeSnapshotThresholds(8 * 1024 * 1024);
    const hardLimit = bytes * AUTO_SNAPSHOT_HARD_BYTES_MULTIPLIER;

    // Exact 2x limit still defers during cooldown; existing earlier deadline wins and deferredCompactPending stays true.
    expect(
      decideSnapshotSchedule(
        baseFacts({
          journalOps: ops,
          journalBytes: hardLimit,
          lastSnapshotAt: 95_000,
          now: 100_000,
          autoSnapDeadlineAt: 102_000,
          deferredCompactPending: true,
        }),
      ),
    ).toEqual({
      action: 'defer',
      flushJournal: false,
      clearTimer: false,
      deadlineAt: 102_000,
      deferredCompactPending: true,
    });

    // Newly computed earlier deadline replaces later existing deadline while preserving deferredCompactPending.
    expect(
      decideSnapshotSchedule(
        baseFacts({
          journalOps: ops + 1,
          journalBytes: bytes,
          lastSnapshotAt: 95_000,
          now: 100_000,
          autoSnapDeadlineAt: 120_000,
          deferredCompactPending: true,
        }),
      ),
    ).toEqual({
      action: 'defer',
      flushJournal: false,
      clearTimer: false,
      deadlineAt: 95_000 + AUTO_SNAPSHOT_COOLDOWN_MS,
      deferredCompactPending: true,
    });

    // 1 byte past 2x hard limit runs immediately.
    expect(
      decideSnapshotSchedule(
        baseFacts({
          journalOps: 0,
          journalBytes: hardLimit + 1,
          lastSnapshotAt: 95_000,
          now: 100_000,
          deferredCompactPending: true,
        }),
      ),
    ).toEqual({
      action: 'run',
      flushJournal: false,
      clearTimer: true,
      deferredCompactPending: false,
    });
  });

  it('request mode preserves awaitFresh, legacy-offload, reconciled, clean-skip, and cooldown-defer rules', () => {
    const { bytes } = computeSnapshotThresholds(8 * 1024 * 1024);
    const hardLimit = bytes * AUTO_SNAPSHOT_HARD_BYTES_MULTIPLIER;

    // Clean large history skips non-awaitFresh non-legacy-offload request.
    expect(
      decideSnapshotSchedule(baseFacts({ mode: 'request', reason: 'explicit', dirty: false })),
    ).toEqual({
      action: 'skip',
      flushJournal: false,
      clearTimer: false,
      deferredCompactPending: false,
    });

    // Clean large history with legacy-offload runs anyway.
    expect(
      decideSnapshotSchedule(baseFacts({ mode: 'request', reason: 'legacy-offload', dirty: false })),
    ).toEqual({
      action: 'run',
      flushJournal: false,
      clearTimer: true,
      deferredCompactPending: false,
    });

    // awaitFresh bypasses !dirty, cooldown, and snapInFlight (caller handles chain wait).
    expect(
      decideSnapshotSchedule(
        baseFacts({ mode: 'request', reason: 'explicit', dirty: false, awaitFresh: true, snapInFlight: true }),
      ),
    ).toEqual({
      action: 'run',
      flushJournal: false,
      clearTimer: true,
      deferredCompactPending: false,
    });

    // reconciled bypasses cooldown when dirty.
    expect(
      decideSnapshotSchedule(baseFacts({ mode: 'request', reason: 'reconciled', dirty: true })),
    ).toEqual({
      action: 'run',
      flushJournal: false,
      clearTimer: true,
      deferredCompactPending: false,
    });

    // Ordinary large dirty request in cooldown with journalBytes <= 2x hard limit flushes journal & defers.
    expect(
      decideSnapshotSchedule(
        baseFacts({
          mode: 'request',
          reason: 'explicit',
          dirty: true,
          journalBytes: hardLimit,
          lastSnapshotAt: 95_000,
          now: 100_000,
          autoSnapDeadlineAt: 104_000,
        }),
      ),
    ).toEqual({
      action: 'defer',
      flushJournal: true,
      clearTimer: false,
      deadlineAt: 104_000,
      deferredCompactPending: true,
    });

    // Exceeding 2x hard limit runs immediately even during cooldown.
    expect(
      decideSnapshotSchedule(
        baseFacts({
          mode: 'request',
          reason: 'explicit',
          dirty: true,
          journalBytes: hardLimit + 1,
          lastSnapshotAt: 95_000,
          now: 100_000,
        }),
      ),
    ).toEqual({
      action: 'run',
      flushJournal: false,
      clearTimer: true,
      deferredCompactPending: false,
    });
  });
});
