import { describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';
import type { EngineId } from '@shared/types';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import { ENGINE_PLUGINS } from '../plugins';
import {
  createInitialRetryState,
  reduceRetryKernel,
  RetryKernelController,
  type RetryKernelSignal,
} from './retryKernel';
import type { RetryKernelProfile } from './protocolProfile';

const ALL_ENGINE_IDS = Object.keys(ENGINE_PLUGINS) as EngineId[];
const PROFILE_VARIANTS: readonly RetryKernelProfile[] = [
  ...ALL_ENGINE_IDS.map((id) => ENGINE_PLUGINS[id].protocolProfile.retry),
  {
    ownership: 'engine-frames',
    maxEngineAttempts: 3,
    supportsCancelRetry: true,
    retryableStopReasons: ['error'],
    emitsRetryFrames: true,
    noticeMode: 'first-per-chain',
    settleOpenOnTurnEnd: true,
    defaultMaxAttempts: 5,
    emitsCancelOnAbort: true,
  },
  {
    ownership: 'hybrid',
    maxEngineAttempts: 3,
    supportsCancelRetry: false,
    retryableStopReasons: ['error'],
    emitsRetryFrames: false,
    noticeMode: 'threshold',
    noticeThreshold: 3,
  },
  {
    ownership: 'engine-frames',
    maxEngineAttempts: 3,
    supportsCancelRetry: false,
    retryableStopReasons: ['error'],
    emitsRetryFrames: false,
    noticeMode: 'first-per-chain',
  },
];

const arbSignal: fc.Arbitrary<RetryKernelSignal> = fc.oneof(
  fc.record({
    kind: fc.constant('retry.signal' as const),
    phase: fc.constant('scheduled' as const),
    retryId: fc.constantFrom('r-1', 'r-2'),
    turnId: fc.integer({ min: 1, max: 4 }),
    attempt: fc.integer({ min: 1, max: 5 }),
    maxAttempts: fc.option(fc.integer({ min: 1, max: 6 }), { nil: undefined }),
    delayMs: fc.option(fc.integer({ min: 0, max: 5_000 }), { nil: undefined }),
    message: fc.constantFrom('rate limited', 'overloaded', 'timeout'),
    noticeText: fc.option(fc.constant('retrying...'), { nil: undefined }),
    preserveSameTurnChain: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant('retry.signal' as const),
    phase: fc.constant('attempt-started' as const),
    turnId: fc.integer({ min: 1, max: 4 }),
  }),
  fc.record({
    kind: fc.constant('retry.signal' as const),
    phase: fc.constantFrom('recovered' as const, 'exhausted' as const, 'cancelled' as const),
    retryId: fc.constantFrom('r-1', 'r-2'),
    turnId: fc.integer({ min: 1, max: 4 }),
    attempt: fc.integer({ min: 1, max: 5 }),
    message: fc.constant('final error'),
  }),
  fc.record({
    kind: fc.constant('retry.control' as const),
    op: fc.constant('progress' as const),
  }),
  fc.record({
    kind: fc.constant('retry.control' as const),
    op: fc.constant('cancel' as const),
    turnId: fc.integer({ min: 1, max: 4 }),
  }),
  fc.record({
    kind: fc.constant('retry.control' as const),
    op: fc.constant('turn-started' as const),
    clearActive: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant('retry.control' as const),
    op: fc.constant('turn-ended' as const),
    turnId: fc.integer({ min: 1, max: 4 }),
    turnStatus: fc.constantFrom('completed' as const, 'failed' as const, 'cancelled' as const),
  }),
);

describe('RetryKernel (K5) model property tests', () => {
  it('enforces frame validity, attempt bounds, notice dedup, and cancel idempotence across all profile variants', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...PROFILE_VARIANTS),
        fc.array(arbSignal, { minLength: 1, maxLength: 35 }),
        (profile, signals) => {
          let state = createInitialRetryState();
          let clock = 10_000;
          const emitsRetryFrames = profile.emitsRetryFrames ?? profile.ownership === 'engine-frames';

          for (const sig of signals) {
            clock += 200;
            const res = reduceRetryKernel(state, sig, profile, clock);
            state = res.state;

            expect(state.announcedKeys.length).toBeLessThanOrEqual(64);
            expect(state.consecutiveFailures).toBeGreaterThanOrEqual(0);

            for (const f of res.frames) {
              if (f.kind.startsWith('turn.retry.')) {
                expect(emitsRetryFrames).toBe(true);
              }
              if (f.kind === 'turn.retry.scheduled') {
                expect(f.attempt).toBeGreaterThanOrEqual(1);
                expect(f.maxAttempts).toBeGreaterThanOrEqual(f.attempt);
                expect(f.delayMs).toBeGreaterThanOrEqual(0);
                expect(f.retryId.trim().length).toBeGreaterThan(0);
              }
            }

            if (sig.kind === 'retry.control' && sig.op === 'turn-ended' && profile.settleOpenOnTurnEnd) {
              expect(state.active).toBeUndefined();
            }

            if (sig.kind === 'retry.control' && sig.op === 'cancel') {
              const secondCancel = reduceRetryKernel(state, sig, profile, clock + 1);
              expect(secondCancel.settled).toBe(false);
              expect(secondCancel.frames).toEqual([]);
              state = secondCancel.state;
            }
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it('guarantees threshold mode emits at most one notice per turn and resets consecutive count on progress', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5 }),
        fc.array(fc.constantFrom('retry-with-attempt', 'retry-bare', 'progress', 'turn-started'), {
          minLength: 1,
          maxLength: 30,
        }),
        (threshold, steps) => {
          let noticesInCurrentTurn = 0;
          const ctrl = new RetryKernelController(
            {
              ownership: 'hybrid',
              maxEngineAttempts: 3,
              supportsCancelRetry: false,
              retryableStopReasons: ['error'],
              emitsRetryFrames: false,
              noticeMode: 'threshold',
              noticeThreshold: threshold,
            },
            (frame) => {
              if (frame.kind === 'system.notice') noticesInCurrentTurn += 1;
              expect(frame.kind.startsWith('turn.retry.')).toBe(false);
            },
          );

          for (const step of steps) {
            if (step === 'turn-started') {
              ctrl.submit({ kind: 'retry.control', op: 'turn-started' });
              expect(noticesInCurrentTurn).toBeLessThanOrEqual(1);
              noticesInCurrentTurn = 0;
              expect(ctrl.currentState.consecutiveFailures).toBe(0);
            } else if (step === 'progress') {
              ctrl.submit({ kind: 'retry.control', op: 'progress' });
              expect(ctrl.currentState.consecutiveFailures).toBe(0);
            } else {
              ctrl.submit({
                kind: 'retry.signal',
                phase: 'scheduled',
                turnId: 1,
                ...(step === 'retry-with-attempt' ? { attempt: 1 } : {}),
                message: 'overloaded',
              });
              expect(noticesInCurrentTurn).toBeLessThanOrEqual(1);
            }
          }
        },
      ),
      { numRuns: 80 },
    );
  });

  it('deduplicates multi-step chains and emits at most one wave notification on recover/cancel', () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom('s1', 's2', 's3'), { minLength: 1, maxLength: 6 }),
        fc.constantFrom('completed' as const, 'cancelled' as const, 'failed' as const),
        (steps, outcome) => {
          const emitted: string[] = [];
          const ctrl = new RetryKernelController(
            {
              ownership: 'engine-frames',
              maxEngineAttempts: 5,
              supportsCancelRetry: false,
              retryableStopReasons: ['error'],
              emitsRetryFrames: true,
              settleOpenOnTurnEnd: true,
            },
            (f) => emitted.push(f.kind),
          );

          steps.forEach((stepId, idx) => {
            ctrl.submit({
              kind: 'retry.signal',
              phase: 'scheduled',
              retryId: `main:${stepId}:${idx}`,
              stepId,
              wireTurnId: 'wt-1',
              turnId: 1,
              attempt: idx + 1,
              maxAttempts: 5,
              delayMs: 100,
              message: '503',
            });
          });

          emitted.length = 0;
          ctrl.submit({
            kind: 'retry.control',
            op: 'turn-ended',
            turnId: 1,
            wireTurnId: 'wt-1',
            turnStatus: outcome,
          });

          if (outcome === 'failed') {
            expect(emitted.every((k) => k === 'turn.retry.exhausted')).toBe(true);
            expect(emitted.length).toBeGreaterThanOrEqual(1);
          } else {
            expect(emitted).toHaveLength(1);
            expect(emitted[0]).toBe(outcome === 'cancelled' ? 'turn.retry.cancelled' : 'turn.retry.recovered');
          }
        },
      ),
      { numRuns: 60 },
    );
  });
});
