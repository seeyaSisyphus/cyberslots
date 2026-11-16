import { describe, expect, it, vi } from 'vitest';

import { AntigravityTurnSuppression } from './antigravityTurnSuppression';

function makeHost() {
  return {
    info: vi.fn(),
    debug: vi.fn(),
  };
}

describe('AntigravityTurnSuppression', () => {
  it('uses initialQuietMs when zero replay content arrived, then marks idle suppressed', async () => {
    vi.useFakeTimers();
    try {
      const s = new AntigravityTurnSuppression(makeHost(), {
        initialQuietMs: 50,
        activeQuietMs: 400,
        maxSettleMs: 2_000,
      });
      let settled = false;
      s.beginReplay();
      expect(s.replay).toBe(1);
      const wait = s.waitForReplaySettled().then(() => {
        settled = true;
      });
      s.endReplay();
      expect(s.replay).toBe(1);

      await vi.advanceTimersByTimeAsync(49);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await wait;
      expect(settled).toBe(true);
      expect(s.replay).toBe(0);
      expect(s.idleSuppressed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('extends activeQuietMs on every non-meta replay frame and ignores meta updates', async () => {
    vi.useFakeTimers();
    try {
      const s = new AntigravityTurnSuppression(makeHost(), {
        initialQuietMs: 40,
        activeQuietMs: 200,
        maxSettleMs: 1_500,
      });
      s.beginReplay();
      expect(
        s.shouldSuppressUpdate({
          turnActive: false,
          backgroundPending: false,
          idleUpdatesSuppressed: false,
          isMetaUpdate: true,
          existingToolUpdate: false,
        }),
      ).toBeUndefined();
      // Meta frame alone must NOT promote quiet window to activeQuietMs.
      s.endReplay();
      let settled = false;
      const wait = s.waitForReplaySettled().then(() => {
        settled = true;
      });

      // Content frame arriving inside initialQuietMs promotes and slides activeQuietMs.
      await vi.advanceTimersByTimeAsync(20);
      expect(
        s.shouldSuppressUpdate({
          turnActive: false,
          backgroundPending: false,
          idleUpdatesSuppressed: false,
          isMetaUpdate: false,
          existingToolUpdate: false,
        }),
      ).toEqual({ reason: 'post-cancel-or-replay' });

      await vi.advanceTimersByTimeAsync(150);
      expect(settled).toBe(false);
      // Sliding frame resets 200ms window.
      expect(
        s.shouldSuppressUpdate({
          turnActive: false,
          backgroundPending: false,
          idleUpdatesSuppressed: false,
          isMetaUpdate: false,
          existingToolUpdate: true,
        }),
      ).toEqual({ reason: 'post-cancel-or-replay' });

      await vi.advanceTimersByTimeAsync(199);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await wait;
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps continuous replay sliding strictly at maxSettleMs', async () => {
    vi.useFakeTimers();
    try {
      const s = new AntigravityTurnSuppression(makeHost(), {
        initialQuietMs: 50,
        activeQuietMs: 200,
        maxSettleMs: 500,
      });
      s.beginReplay();
      s.noteReplayActivity();
      s.endReplay();
      let settled = false;
      const wait = s.waitForReplaySettled().then(() => {
        settled = true;
      });

      for (let i = 0; i < 4; i += 1) {
        await vi.advanceTimersByTimeAsync(100);
        s.noteReplayActivity();
        expect(settled).toBe(false);
      }
      await vi.advanceTimersByTimeAsync(100);
      await wait;
      expect(settled).toBe(true);
      expect(s.replay).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('blocks existingToolUpdate during replay > 0, allows it after replay under post-cancel/idle', () => {
    const s = new AntigravityTurnSuppression(makeHost(), { initialQuietMs: 0, activeQuietMs: 0 });
    s.beginReplay();
    expect(
      s.shouldSuppressUpdate({
        turnActive: false,
        backgroundPending: false,
        idleUpdatesSuppressed: false,
        isMetaUpdate: false,
        existingToolUpdate: true,
      }),
    ).toEqual({ reason: 'post-cancel-or-replay' });
    s.endReplay();
    expect(s.replay).toBe(0);

    s.suppressPostCancel(3);
    expect(
      s.shouldSuppressUpdate({
        turnActive: false,
        backgroundPending: false,
        idleUpdatesSuppressed: true,
        isMetaUpdate: false,
        existingToolUpdate: true,
      }),
    ).toBeUndefined();
  });

  it('unblocks pre-turn replay waiters immediately on suppressPostCancel while staying suppressed', async () => {
    vi.useFakeTimers();
    try {
      const s = new AntigravityTurnSuppression(makeHost(), {
        initialQuietMs: 50,
        activeQuietMs: 500,
        maxSettleMs: 2_000,
      });
      s.beginReplay();
      s.noteReplayActivity();
      s.endReplay();
      const beforeGen = s.cancelGeneration;
      let resolved = false;
      const wait = s.waitForReplaySettled().then(() => {
        resolved = true;
      });

      s.suppressPostCancel(1);
      await wait;
      expect(resolved).toBe(true);
      expect(s.cancelGeneration).toBe(beforeGen + 1);
      expect(s.postCancel).toBe(true);
      expect(s.replay).toBe(1);

      s.cancelReplaySettlements();
      expect(s.replay).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('settles synchronously when expectReplay is false and zero replay frames arrived', () => {
    const s = new AntigravityTurnSuppression(makeHost(), {
      initialQuietMs: 50,
      activeQuietMs: 500,
      maxSettleMs: 2_000,
    });
    s.beginReplay();
    expect(s.replay).toBe(1);
    s.endReplay({ expectReplay: false });
    expect(s.replay).toBe(0);
    expect(s.idleSuppressed).toBe(true);

    // If non-meta frames arrived during session/resume anyway, keep activeQuietMs window.
    vi.useFakeTimers();
    try {
      s.beginReplay();
      s.noteReplayActivity();
      s.endReplay({ expectReplay: false });
      expect(s.replay).toBe(1);
    } finally {
      s.cancelReplaySettlements();
      vi.useRealTimers();
    }
  });
});
