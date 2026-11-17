import { describe, expect, it, vi } from 'vitest';
import type { EngineEvent, EngineId } from '@shared/types';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import { ENGINE_PLUGINS } from '../plugins';
import { ShadowDualRunComparator, canonicalFrameToEngineEvent, resolveProtocolProfile } from './index';
import { RetryKernelController } from './retryKernel';

const ALL_ENGINE_IDS = Object.keys(ENGINE_PLUGINS) as EngineId[];

describe('RetryKernel (K5) shadow dual-run parity', () => {
  it('matches legacy turn.retry.* emissions across all 8 engine profiles with 0 mismatches', () => {
    for (const id of ALL_ENGINE_IDS) {
      let clock = 5_000;
      const profile = resolveProtocolProfile(ENGINE_PLUGINS[id].protocolProfile).retry;
      const emitsFrames = profile.emitsRetryFrames ?? profile.ownership === 'engine-frames';
      const comparator = new ShadowDualRunComparator({
        sessionId: `shadow-k5-${id}`,
        engine: id,
        kernel: 'retry',
        now: () => clock,
      });

      const ctrl = new RetryKernelController(
        profile,
        (frame) => {
          if (frame.kind.startsWith('turn.retry.')) {
            comparator.recordKernel(canonicalFrameToEngineEvent(frame));
          }
        },
        { clock: { now: () => clock } },
      );

      ctrl.submit({
        kind: 'retry.signal',
        phase: 'scheduled',
        retryId: `${id}-retry-1`,
        turnId: 1,
        attempt: 1,
        maxAttempts: 3,
        delayMs: 500,
        message: '429 rate limited',
      });
      if (emitsFrames) {
        comparator.recordLegacy({
          type: 'turn.retry.scheduled',
          turnId: 1,
          retryId: `${id}-retry-1`,
          attempt: 1,
          maxAttempts: 3,
          delayMs: 500,
          nextAt: 5_500,
          message: '429 rate limited',
        } as EngineEvent);
      }

      clock += 600;
      ctrl.submit({
        kind: 'retry.signal',
        phase: 'recovered',
        retryId: `${id}-retry-1`,
        turnId: 1,
        attempt: 1,
        source: 'engine',
      });
      if (emitsFrames) {
        comparator.recordLegacy({
          type: 'turn.retry.recovered',
          turnId: 1,
          retryId: `${id}-retry-1`,
          attempts: 1,
          source: 'engine',
        } as EngineEvent);
      }

      const summary = comparator.summary();
      expect(summary.mismatched).toBe(0);
      expect(summary.pendingLegacy).toBe(0);
      expect(summary.pendingKernel).toBe(0);
      expect(summary.matched).toBe(emitsFrames ? 2 : 0);
    }
  });

  it('matches legacy cancel and turn-end fallback transitions with 0 shadow mismatches', () => {
    let clock = 12_000;
    const comparator = new ShadowDualRunComparator({
      sessionId: 'shadow-k5-fallback',
      kernel: 'retry',
      now: () => clock,
    });

    const ctrl = new RetryKernelController(
      {
        ownership: 'engine-frames',
        maxEngineAttempts: 3,
        supportsCancelRetry: true,
        retryableStopReasons: ['error'],
        emitsRetryFrames: true,
        settleOpenOnTurnEnd: true,
        emitsCancelOnAbort: true,
      },
      (frame) => {
        if (frame.kind.startsWith('turn.retry.')) {
          comparator.recordKernel(canonicalFrameToEngineEvent(frame));
        }
      },
      { clock: { now: () => clock } },
    );

    ctrl.submit({
      kind: 'retry.signal',
      phase: 'scheduled',
      retryId: 'r-abort',
      turnId: 2,
      attempt: 1,
      maxAttempts: 3,
      delayMs: 250,
      message: '529',
    });
    ctrl.submit({ kind: 'retry.control', op: 'cancel', turnId: 2 });

    comparator.recordLegacy({
      type: 'turn.retry.scheduled',
      turnId: 2,
      retryId: 'r-abort',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 250,
      nextAt: 12_250,
      message: '529',
    } as EngineEvent);
    comparator.recordLegacy({
      type: 'turn.retry.cancelled',
      turnId: 2,
      retryId: 'r-abort',
    } as EngineEvent);

    clock += 400;
    ctrl.submit({
      kind: 'retry.signal',
      phase: 'scheduled',
      retryId: 'r-fail-end',
      turnId: 3,
      attempt: 2,
      maxAttempts: 3,
      delayMs: 300,
      message: '503',
    });
    ctrl.submit({
      kind: 'retry.control',
      op: 'turn-ended',
      turnId: 3,
      turnStatus: 'failed',
    });

    comparator.recordLegacy({
      type: 'turn.retry.scheduled',
      turnId: 3,
      retryId: 'r-fail-end',
      attempt: 2,
      maxAttempts: 3,
      delayMs: 300,
      nextAt: 12_700,
      message: '503',
    } as EngineEvent);
    comparator.recordLegacy({
      type: 'turn.retry.exhausted',
      turnId: 3,
      retryId: 'r-fail-end',
      attempts: 2,
      message: '503',
      source: 'engine',
    } as EngineEvent);

    const summary = comparator.summary();
    expect(summary.mismatched).toBe(0);
    expect(summary.matched).toBe(4);
  });
});
