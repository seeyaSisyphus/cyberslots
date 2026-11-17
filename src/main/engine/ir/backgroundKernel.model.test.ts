import { describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';
import type { EngineId } from '@shared/types';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import { ENGINE_PLUGINS } from '../plugins';
import {
  createInitialBackgroundState,
  reduceBackgroundKernel,
  type ExtendedBackgroundEvidence,
} from './backgroundKernel';

const ALL_ENGINE_IDS = Object.keys(ENGINE_PLUGINS) as EngineId[];
const ALL_PROFILES = ALL_ENGINE_IDS.map((id) => ({
  id,
  profile: ENGINE_PLUGINS[id].protocolProfile.background,
}));

const KEY_POOL = ['k1', 'k2', 'k3', 'async:1:job1', 'async:1:job2', undefined] as const;
const KIND_POOL = ['bash', 'eval', 'subagent', 'task', 'monitor', 'workflow', undefined] as const;

const arbEvidence: fc.Arbitrary<ExtendedBackgroundEvidence> = fc.oneof(
  fc.record({
    kind: fc.constant('bg.evidence' as const),
    action: fc.constantFrom(
      'dispatched' as const,
      'completed' as const,
      'failed' as const,
      'canceled' as const,
      'revoked' as const,
      'continuation-claimed' as const,
      'epoch-reset' as const,
      'ttl-sweep' as const,
      'snapshot-sync' as const,
    ),
    key: fc.constantFrom(...KEY_POOL),
    taskKind: fc.constantFrom(...KIND_POOL),
    title: fc.option(fc.constantFrom('job-a', 'job-b'), { nil: undefined }),
    expectContinuation: fc.option(fc.boolean(), { nil: undefined }),
    underflowPolicy: fc.option(fc.constantFrom('compensate' as const, 'ignore' as const), { nil: undefined }),
  }),
  fc.record({
    kind: fc.constant('bg.evidence.ext' as const),
    op: fc.constant('drain' as const),
  }),
  fc.record({
    kind: fc.constant('bg.evidence.ext' as const),
    op: fc.constant('settle-on-continuation' as const),
  }),
);

describe('BackgroundKernel (K1) fast-check properties across all 8 profiles', () => {
  it('safety: non-negative counters, bounded tombstones, pending=0 when disabled, and zero mutation for exempt kinds', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ALL_PROFILES),
        fc.array(fc.tuple(arbEvidence, fc.integer({ min: 0, max: 60_000 })), { minLength: 1, maxLength: 60 }),
        ({ profile }, steps) => {
          let state = createInitialBackgroundState();
          let clock = 1_000;
          for (const [ev, delta] of steps) {
            clock += delta;
            const prevState = state;
            const res = reduceBackgroundKernel(state, ev, profile, clock);
            state = res.state;

            // Safety invariants
            expect(state.aliveCount).toBeGreaterThanOrEqual(0);
            expect(state.pendingCount).toBeGreaterThanOrEqual(0);
            expect(state.retired.length).toBeLessThanOrEqual(profile.retiredMax);
            if (!profile.pendingChannel) {
              expect(state.pendingCount).toBe(0);
            }
            for (const event of res.events) {
              expect(event.alive).toBeGreaterThanOrEqual(0);
              expect(event.pending).toBeGreaterThanOrEqual(0);
              expect(event.alive).toBe(state.aliveCount);
              expect(event.pending).toBe(state.pendingCount);
            }
            if (
              ev.kind === 'bg.evidence' &&
              ev.taskKind !== undefined &&
              profile.exemptTaskKinds.includes(ev.taskKind) &&
              (ev.action === 'dispatched' ||
                ev.action === 'completed' ||
                ev.action === 'failed' ||
                ev.action === 'canceled' ||
                ev.action === 'snapshot-sync')
            ) {
              expect(state.aliveCount).toBe(prevState.aliveCount);
              expect(state.pendingCount).toBe(prevState.pendingCount);
              expect(res.events).toHaveLength(0);
            }
            if (ev.kind === 'bg.evidence' && ev.action === 'epoch-reset') {
              expect(state.aliveCount).toBe(0);
              expect(state.pendingCount).toBe(0);
              expect(state.live.size).toBe(0);
              expect(state.retired).toHaveLength(0);
            }
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it('idempotency: duplicate terminal settlements and duplicate dispatches on keyed profiles never double-count', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ALL_PROFILES.filter((p) => p.profile.keyed)),
        fc.constantFrom('k1', 'k2', 'async:2:x'),
        ({ profile }, key) => {
          let state = createInitialBackgroundState();
          const d1 = reduceBackgroundKernel(state, { kind: 'bg.evidence', action: 'dispatched', key }, profile, 100);
          state = d1.state;
          expect(state.aliveCount).toBe(1);

          // Duplicate dispatch while live -> no-op
          const d2 = reduceBackgroundKernel(state, { kind: 'bg.evidence', action: 'dispatched', key }, profile, 110);
          state = d2.state;
          expect(state.aliveCount).toBe(1);
          expect(d2.events).toHaveLength(0);

          // First settlement -> decrements
          const s1 = reduceBackgroundKernel(
            state,
            { kind: 'bg.evidence', action: 'completed', key, expectContinuation: false },
            profile,
            200,
          );
          state = s1.state;
          expect(state.aliveCount).toBe(0);
          expect(s1.events).toHaveLength(1);

          // Duplicate settlement -> idempotent no-op even on compensate profiles
          const s2 = reduceBackgroundKernel(
            state,
            { kind: 'bg.evidence', action: 'completed', key, underflowPolicy: 'compensate' },
            profile,
            210,
          );
          state = s2.state;
          expect(state.aliveCount).toBe(0);
          expect(s2.events).toHaveLength(0);

          // Tombstone behavior matches profile.retiredMax
          const d3 = reduceBackgroundKernel(state, { kind: 'bg.evidence', action: 'dispatched', key }, profile, 220);
          if (profile.retiredMax > 0) {
            expect(d3.state.aliveCount).toBe(0);
            expect(d3.events).toHaveLength(0);
          } else {
            expect(d3.state.aliveCount).toBe(1);
            expect(d3.events).toHaveLength(1);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it('bounded liveness: ttl-sweep after deadline + drain settles alive & pending to zero', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ALL_PROFILES),
        fc.array(fc.constantFrom('job-1', 'job-2', 'job-3'), { minLength: 1, maxLength: 5 }),
        ({ profile }, keys) => {
          let state = createInitialBackgroundState();
          let clock = 1_000;
          for (const key of keys) {
            state = reduceBackgroundKernel(
              state,
              { kind: 'bg.evidence', action: 'dispatched', key, taskKind: 'bash' },
              profile,
              clock,
            ).state;
          }
          clock += 10;
          state = reduceBackgroundKernel(
            state,
            { kind: 'bg.evidence', action: 'completed', key: keys[0], taskKind: 'bash', expectContinuation: true },
            profile,
            clock,
          ).state;

          const horizon = Math.max(profile.pendingTtlMs, profile.perJobCeilingMs ?? 0) + 1;
          clock += horizon;
          state = reduceBackgroundKernel(state, { kind: 'bg.evidence', action: 'ttl-sweep' }, profile, clock).state;
          expect(state.pendingCount).toBe(0);

          state = reduceBackgroundKernel(state, { kind: 'bg.evidence.ext', op: 'drain' }, profile, clock + 1).state;
          expect(state.aliveCount).toBe(0);
          expect(state.pendingCount).toBe(0);
        },
      ),
      { numRuns: 100 },
    );
  });
});
