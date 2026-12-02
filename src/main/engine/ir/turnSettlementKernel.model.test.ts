import { describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';
import type { EngineId, TurnOrigin } from '@shared/types';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import { ENGINE_PLUGINS } from '../plugins';
import {
  computeSettleQuietDelayMs,
  createInitialTurnSettlementState,
  reduceTurnSettlement,
  type TurnSettlementEvidence,
} from './turnSettlementKernel';

const ALL_ENGINE_IDS = Object.keys(ENGINE_PLUGINS) as EngineId[];
const ALL_PROFILES = ALL_ENGINE_IDS.map((id) => ({
  id,
  profile: ENGINE_PLUGINS[id].protocolProfile.turnSettlement,
}));

const ORIGINS: readonly TurnOrigin[] = ['user', 'continuation', 'background', 'compaction', 'goal', 'subagent'];

const arbTurnSignal: fc.Arbitrary<TurnSettlementEvidence> = fc.oneof(
  fc.record({
    kind: fc.constant('turn.settlement' as const),
    op: fc.constant('prompt-dispatched' as const),
    origin: fc.constantFrom(...ORIGINS),
    preemptSpontaneous: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant('turn.settlement' as const),
    op: fc.constant('spontaneous-started' as const),
    origin: fc.constantFrom('continuation' as const, 'background' as const, 'compaction' as const, 'goal' as const),
    backgroundKind: fc.constantFrom('task' as const, 'compact' as const, 'goal-idle' as const),
  }),
  fc.record({
    kind: fc.constant('turn.settlement' as const),
    op: fc.constant('activity' as const),
  }),
  fc.record({
    kind: fc.constant('turn.settlement' as const),
    op: fc.constant('cancel-requested' as const),
  }),
  fc.record({
    kind: fc.constant('turn.settlement' as const),
    op: fc.constant('turn-finished' as const),
    stopReason: fc.option(fc.constantFrom('end_turn', 'background', 'error', 'cancelled'), { nil: undefined }),
    activeGoal: fc.option(fc.boolean(), { nil: undefined }),
  }),
  fc.record({
    kind: fc.constant('turn.settlement' as const),
    op: fc.constant('clock-tick' as const),
  }),
);

describe('TurnSettlementKernel (K2) fast-check properties across all 8 profiles', () => {
  it('safety: every turn.started carries valid origin, no duplicate turn.ended per turnId, no open turn after dispose', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ALL_PROFILES),
        fc.array(fc.tuple(arbTurnSignal, fc.integer({ min: 0, max: 35_000 })), { minLength: 1, maxLength: 50 }),
        ({ profile }, steps) => {
          let state = createInitialTurnSettlementState();
          let clock = 5_000;
          const startedIds = new Set<number>();
          const endedIds = new Set<number>();

          for (const [sig, delta] of steps) {
            clock += delta;
            const res = reduceTurnSettlement(state, sig, profile, clock);
            state = res.state;
            for (const f of res.frames) {
              if (f.kind === 'turn.started') {
                expect(f.origin).toBeDefined();
                expect(startedIds.has(f.turnId)).toBe(false);
                startedIds.add(f.turnId);
              }
              if (f.kind === 'turn.ended') {
                expect(startedIds.has(f.turnId)).toBe(true);
                expect(endedIds.has(f.turnId)).toBe(false);
                endedIds.add(f.turnId);
              }
            }
          }

          // Bounded liveness on dispose / watchdog kill
          if (state.activeTurn || state.activeSpontaneousTurn) {
            const closed = reduceTurnSettlement(
              state,
              { kind: 'turn.settlement', op: 'disposed', settleOpenTurn: true },
              profile,
              clock + 1,
            );
            state = closed.state;
            for (const f of closed.frames) {
              if (f.kind === 'turn.ended') {
                expect(endedIds.has(f.turnId)).toBe(false);
                endedIds.add(f.turnId);
              }
            }
          }
          expect(state.activeTurn).toBeUndefined();
          expect(state.activeSpontaneousTurn).toBeUndefined();
          expect(endedIds.size).toBe(startedIds.size);
        },
      ),
      { numRuns: 150 },
    );
  });

  it('bounded liveness: self-resumed quiet window or watchdog settles open spontaneous turns deterministically', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ALL_PROFILES.filter((p) => p.profile.supportsSpontaneousTurns)),
        ({ profile }) => {
          let state = createInitialTurnSettlementState();
          let clock = 1_000;
          const open = reduceTurnSettlement(
            state,
            {
              kind: 'turn.settlement',
              op: 'spontaneous-started',
              origin: 'background',
              backgroundKind: 'task',
              watchdogMs: 60_000,
            },
            profile,
            clock,
          );
          state = open.state;
          expect(state.activeTurn?.origin).toBe('background');

          const deadline =
            profile.selfResumedQuietMs > 0 ? Math.min(profile.selfResumedQuietMs, 60_000) : 60_000;
          clock += deadline + 1;
          const settled = reduceTurnSettlement(
            state,
            { kind: 'turn.settlement', op: 'clock-tick' },
            profile,
            clock,
          );
          expect(settled.state.activeTurn).toBeUndefined();
          expect(settled.frames.some((f) => f.kind === 'turn.ended')).toBe(true);
        },
      ),
      { numRuns: 60 },
    );
  });

  it('quiet window heuristic uses Profile noOpVerifyMs only when supportsNoOpReplayGuard=true and durationMs<1000', () => {
    for (const { profile } of ALL_PROFILES) {
      const noOpDelay = computeSettleQuietDelayMs({ inputTokens: 0, outputTokens: 0 }, 200, profile);
      const normalDelay = computeSettleQuietDelayMs({ inputTokens: 50, outputTokens: 20 }, 200, profile);
      expect(normalDelay).toBe(profile.quietWindowMs);
      if (profile.supportsNoOpReplayGuard) {
        expect(noOpDelay).toBe(profile.noOpVerifyMs);
      } else {
        expect(noOpDelay).toBe(profile.quietWindowMs);
      }
    }
  });

  it('supports overlapping spontaneous + compact turns, emits idle only when last open turn closes, and ignores mismatched turnId', () => {
    const profile = ENGINE_PLUGINS.codex.protocolProfile.turnSettlement;
    let state = createInitialTurnSettlementState();

    // 1. User prompt turn 1 opens
    const p1 = reduceTurnSettlement(state, { kind: 'turn.settlement', op: 'prompt-dispatched', origin: 'user' }, profile, 1_000);
    state = p1.state;
    expect(state.activeTurn?.turnId).toBe(1);

    // 2. Overlapping spontaneous turn 2 + compact turn 3 open while turn 1 is still open
    const s2 = reduceTurnSettlement(
      state,
      { kind: 'turn.settlement', op: 'spontaneous-started', allowOverlap: true, origin: 'background', backgroundKind: 'task' },
      profile,
      1_100,
    );
    state = s2.state;
    expect(s2.frames.map((f) => f.kind)).toEqual(['turn.started', 'session.status']);
    expect(state.spontaneousTurns?.map((t) => t.turnId)).toEqual([2]);

    const s3 = reduceTurnSettlement(
      state,
      { kind: 'turn.settlement', op: 'spontaneous-started', allowOverlap: true, origin: 'compaction', backgroundKind: 'compact' },
      profile,
      1_200,
    );
    state = s3.state;
    expect(state.spontaneousTurns?.map((t) => t.turnId)).toEqual([2, 3]);

    // 3. Mismatched turnId on turn-finished MUST be a no-op (never wipes activeTurn 1)
    const mismatch = reduceTurnSettlement(state, { kind: 'turn.settlement', op: 'turn-finished', turnId: 999 }, profile, 1_250);
    expect(mismatch.frames).toEqual([]);
    expect(mismatch.state.activeTurn?.turnId).toBe(1);
    expect(mismatch.state.spontaneousTurns?.map((t) => t.turnId)).toEqual([2, 3]);

    // 4. Settling turn 1 while turns 2 & 3 remain open MUST NOT emit idle
    const end1 = reduceTurnSettlement(state, { kind: 'turn.settlement', op: 'turn-finished', turnId: 1, stopReason: 'end_turn' }, profile, 1_300);
    state = end1.state;
    expect(end1.frames.some((f) => f.kind === 'session.status' && f.status === 'idle')).toBe(false);
    expect(end1.frames.some((f) => f.kind === 'turn.ended' && f.turnId === 1)).toBe(true);

    // 5. Settling turn 3 while turn 2 remains open MUST NOT emit idle
    const end3 = reduceTurnSettlement(state, { kind: 'turn.settlement', op: 'turn-finished', turnId: 3, stopReason: 'background', backgroundKind: 'compact' }, profile, 1_400);
    state = end3.state;
    expect(end3.frames.some((f) => f.kind === 'session.status' && f.status === 'idle')).toBe(false);
    expect(state.spontaneousTurns?.map((t) => t.turnId)).toEqual([2]);

    // 6. Settling the final turn 2 emits idle
    const end2 = reduceTurnSettlement(state, { kind: 'turn.settlement', op: 'turn-finished', turnId: 2, stopReason: 'background', backgroundKind: 'task' }, profile, 1_500);
    state = end2.state;
    expect(end2.frames.some((f) => f.kind === 'session.status' && f.status === 'idle')).toBe(true);
    expect(state.activeTurn).toBeUndefined();
    expect(state.spontaneousTurns).toBeUndefined();
    expect(state.activeSpontaneousTurn).toBeUndefined();
  });

  it('propagates subagentDurationMs from K3 usage.subagentGenMs onto turn.ended across finish/watchdog/dispose', () => {
    const profile = ENGINE_PLUGINS.omp.protocolProfile.turnSettlement;

    // 1. turn-finished derives subagentDurationMs from usage.subagentGenMs (>0) when omitted
    let s = createInitialTurnSettlementState();
    s = reduceTurnSettlement(s, { kind: 'turn.settlement', op: 'prompt-dispatched', origin: 'user' }, profile, 1_000).state;
    const ended = reduceTurnSettlement(
      s,
      {
        kind: 'turn.settlement',
        op: 'turn-finished',
        turnId: 1,
        stopReason: 'end_turn',
        usage: { inputTokens: 100, outputTokens: 40, genMs: 1_500, mainGenMs: 500, subagentGenMs: 1_000 },
      },
      profile,
      2_000,
    );
    const frame = ended.frames.find((f) => f.kind === 'turn.ended');
    expect(frame).toMatchObject({ kind: 'turn.ended', turnId: 1, subagentDurationMs: 1_000 });

    // 2. Explicit subagentDurationMs overrides usage.subagentGenMs if both provided; zero/missing omits key
    let s2 = createInitialTurnSettlementState();
    s2 = reduceTurnSettlement(s2, { kind: 'turn.settlement', op: 'prompt-dispatched', origin: 'user' }, profile, 1_000).state;
    const explicit = reduceTurnSettlement(
      s2,
      {
        kind: 'turn.settlement',
        op: 'turn-finished',
        turnId: 1,
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 5, subagentGenMs: 900 },
        subagentDurationMs: 750,
      },
      profile,
      2_000,
    );
    expect(explicit.frames.find((f) => f.kind === 'turn.ended')).toMatchObject({ subagentDurationMs: 750 });

    // 3. watchdog-killed & disposed propagate usage.subagentGenMs too, and omit when 0/missing
    let s3 = createInitialTurnSettlementState();
    s3 = reduceTurnSettlement(s3, { kind: 'turn.settlement', op: 'prompt-dispatched', origin: 'user' }, profile, 1_000).state;
    const killed = reduceTurnSettlement(
      s3,
      {
        kind: 'turn.settlement',
        op: 'watchdog-killed',
        message: 'timeout',
        usage: { inputTokens: 20, outputTokens: 10, subagentGenMs: 420 },
      },
      profile,
      3_000,
    );
    expect(killed.frames.find((f) => f.kind === 'turn.ended')).toMatchObject({ subagentDurationMs: 420 });

    let s4 = createInitialTurnSettlementState();
    s4 = reduceTurnSettlement(s4, { kind: 'turn.settlement', op: 'prompt-dispatched', origin: 'user' }, profile, 1_000).state;
    const disposedZero = reduceTurnSettlement(
      s4,
      {
        kind: 'turn.settlement',
        op: 'disposed',
        settleOpenTurn: true,
        usage: { inputTokens: 20, outputTokens: 10, subagentGenMs: 0 },
      },
      profile,
      4_000,
    );
    const disposedFrame = disposedZero.frames.find((f) => f.kind === 'turn.ended');
    expect(disposedFrame).toBeDefined();
    expect('subagentDurationMs' in disposedFrame!).toBe(false);
  });
});
