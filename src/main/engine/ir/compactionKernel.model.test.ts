import { describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';
import type { EngineId } from '@shared/types';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import { ENGINE_PLUGINS } from '../plugins';
import {
  CompactionKernelController,
  createInitialCompactionState,
  reduceCompactionKernel,
  type CompactionKernelSignal,
} from './compactionKernel';
import type { CompactionKernelProfile } from './protocolProfile';

const ALL_ENGINE_IDS = Object.keys(ENGINE_PLUGINS) as EngineId[];
const ALL_PROFILES: readonly { readonly id: EngineId; readonly profile: CompactionKernelProfile }[] =
  ALL_ENGINE_IDS.map((id) => ({
    id,
    profile: ENGINE_PLUGINS[id].protocolProfile.compaction,
  }));

const PROFILE_VARIANTS: readonly CompactionKernelProfile[] = [
  ...ALL_PROFILES.map((p) => p.profile),
  {
    mode: 'control-rpc',
    autoTriggersSpontaneousTurn: false,
    noopMeansCancel: true,
    requiresProjectionRefreshAfter: false,
    emitsCard: false,
  },
  {
    mode: 'control-rpc',
    autoTriggersSpontaneousTurn: false,
    noopMeansCancel: false,
    requiresProjectionRefreshAfter: false,
    openCardMode: 'snapshot',
    settleCardMode: 'patch',
    enrichTitleOnTokenDrop: true,
  },
  {
    mode: 'rest-async',
    autoTriggersSpontaneousTurn: true,
    noopMeansCancel: true,
    requiresProjectionRefreshAfter: false,
    allowStandaloneCompleted: false,
    ignoreStartedDuringActiveTurn: true,
  },
];

const arbCompactionSignal: fc.Arbitrary<CompactionKernelSignal> = fc.oneof(
  fc.record({
    kind: fc.constant('compaction.signal' as const),
    phase: fc.constant('requested' as const),
    turnId: fc.integer({ min: 1, max: 5 }),
    tokensBefore: fc.option(fc.integer({ min: 1_000, max: 500_000 }), { nil: undefined }),
    silentOpen: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant('compaction.signal' as const),
    phase: fc.constant('started' as const),
    turnId: fc.integer({ min: 1, max: 5 }),
    compactionId: fc.option(fc.constantFrom('c-1', 'c-2', 'c-3', 'c-4'), { nil: undefined }),
    isAuto: fc.option(fc.boolean(), { nil: undefined }),
    tokensBefore: fc.option(fc.integer({ min: 1_000, max: 500_000 }), { nil: undefined }),
    contextMax: fc.option(fc.constant(200_000), { nil: undefined }),
    hasActivePrompt: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant('compaction.signal' as const),
    phase: fc.constant('completed' as const),
    turnId: fc.integer({ min: 1, max: 5 }),
    compactionId: fc.option(fc.constantFrom('c-1', 'c-2', 'c-3', 'c-4'), { nil: undefined }),
    isAuto: fc.option(fc.boolean(), { nil: undefined }),
    tokensBefore: fc.option(fc.integer({ min: 1_000, max: 500_000 }), { nil: undefined }),
    tokensAfter: fc.option(fc.integer({ min: 500, max: 100_000 }), { nil: undefined }),
    contextMax: fc.option(fc.constant(200_000), { nil: undefined }),
    hasActivePrompt: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant('compaction.signal' as const),
    phase: fc.constant('failed' as const),
    turnId: fc.integer({ min: 1, max: 5 }),
    compactionId: fc.option(fc.constantFrom('c-1', 'c-2', 'c-3', 'c-4'), { nil: undefined }),
    isAuto: fc.option(fc.boolean(), { nil: undefined }),
    reason: fc.constantFrom('timeout', 'rate limit', 'network error'),
  }),
  fc.record({
    kind: fc.constant('compaction.signal' as const),
    phase: fc.constantFrom('noop' as const, 'canceled' as const),
    turnId: fc.integer({ min: 1, max: 5 }),
    compactionId: fc.option(fc.constantFrom('c-1', 'c-2', 'c-3', 'c-4'), { nil: undefined }),
    fromReset: fc.boolean(),
    reason: fc.constant('cancelled'),
  }),
  fc.record({
    kind: fc.constant('compaction.control' as const),
    op: fc.constant('turn-ended' as const),
    turnId: fc.integer({ min: 1, max: 5 }),
    turnStatus: fc.constantFrom('completed' as const, 'failed' as const, 'interrupted' as const),
  }),
  fc.record({
    kind: fc.constant('compaction.control' as const),
    op: fc.constant('conversation-reset' as const),
    turnId: fc.integer({ min: 1, max: 5 }),
  }),
);

describe('CompactionKernel (K4) model property tests', () => {
  it('maintains paired card lifecycle, non-empty toolCallIds, and bounded dedup across all profile variants', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...PROFILE_VARIANTS),
        fc.array(arbCompactionSignal, { minLength: 1, maxLength: 35 }),
        (profile, signals) => {
          let state = createInitialCompactionState();
          let clock = 1_000;
          const seenSyntheticOpenIds = new Set<string>();
          const terminalCountByCard = new Map<string, number>();
          const resetUpgradeAllowed = new Set<string>();

          for (const sig of signals) {
            clock += 250;
            const prevResetTarget = state.resetCompletionTarget?.cardId;
            const res = reduceCompactionKernel(state, sig, profile, clock);
            state = res.state;
            if (state.resetCompletionTarget) {
              resetUpgradeAllowed.add(state.resetCompletionTarget.cardId);
            }

            const dedupCap = profile.autoCardDedupMax ?? 16;
            expect(state.settledCompactionIds.length).toBeLessThanOrEqual(dedupCap);
            expect(state.failedAutoTurnIds.length).toBeLessThanOrEqual(32);

            if (profile.emitsCard === false) {
              expect(res.frames).toEqual([]);
              continue;
            }

            if (sig.kind === 'compaction.signal' && sig.phase === 'noop' && profile.noopMeansCancel) {
              for (const f of res.frames) {
                expect(f.status).not.toBe('completed');
              }
            }

            for (const f of res.frames) {
              expect(f.kind).toBe('tool.upsert');
              expect(f.toolKind).toBe('compact');
              expect(f.toolCallId.trim().length).toBeGreaterThan(0);
              expect(typeof f.title).toBe('string');
              expect((f.title ?? '').length).toBeGreaterThan(0);
              if (f.status === 'in_progress') {
                // reuseCardWithinTurn 的 profile 允许同一张卡在回合内再次进入 in_progress
                // （已由下面 terminalCount 的同一条件豁免）；只有不复用的 profile 才要求
                // 每个 synthetic open id 只出现一次。
                if (!profile.reuseCardWithinTurn) {
                  expect(seenSyntheticOpenIds.has(f.toolCallId)).toBe(false);
                  seenSyntheticOpenIds.add(f.toolCallId);
                }
              } else if (f.status === 'completed' || f.status === 'failed' || f.status === 'canceled') {
                const isResetUpgrade =
                  f.status === 'completed' && prevResetTarget === f.toolCallId && resetUpgradeAllowed.has(f.toolCallId);
                if (isResetUpgrade) {
                  resetUpgradeAllowed.delete(f.toolCallId);
                } else if (!profile.reuseCardWithinTurn) {
                  terminalCountByCard.set(f.toolCallId, (terminalCountByCard.get(f.toolCallId) ?? 0) + 1);
                }
              }
            }
          }

          for (const count of terminalCountByCard.values()) {
            expect(count).toBe(1);
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it('superseding active manual card with a new compactionId allocates a fresh cardId instead of reopening the canceled card', () => {
    const profile: CompactionKernelProfile = {
      mode: 'prompt-command',
      autoTriggersSpontaneousTurn: false,
      noopMeansCancel: true,
      requiresProjectionRefreshAfter: false,
      openCardMode: 'snapshot',
      settleCardMode: 'patch',
      reuseCardWithinTurn: true,
    };
    let state = createInitialCompactionState();
    state = reduceCompactionKernel(
      state,
      { kind: 'compaction.signal', phase: 'requested', turnId: 1, silentOpen: false },
      profile,
      1_000,
    ).state;
    const first = reduceCompactionKernel(
      state,
      { kind: 'compaction.signal', phase: 'started', turnId: 1, compactionId: 'c-1', hasActivePrompt: false },
      profile,
      1_250,
    );
    state = first.state;
    const second = reduceCompactionKernel(
      state,
      { kind: 'compaction.signal', phase: 'started', turnId: 1, compactionId: 'c-2', hasActivePrompt: false },
      profile,
      1_500,
    );
    expect(second.frames.map((f) => [f.toolCallId, f.status])).toEqual([
      [first.cardId, 'canceled'],
      [second.cardId, 'in_progress'],
    ]);
    expect(second.cardId).not.toBe(first.cardId);
    const ended = reduceCompactionKernel(
      second.state,
      { kind: 'compaction.control', op: 'turn-ended', turnId: 1, turnStatus: 'completed' },
      profile,
      1_750,
    );
    expect(ended.frames.map((f) => [f.toolCallId, f.status])).toEqual([[second.cardId, 'canceled']]);
  });

  it('allocates distinct synthetic cardIds across sequential cycles and settles open cards on turn-ended', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...PROFILE_VARIANTS.filter((p) => p.emitsCard !== false)),
        fc.integer({ min: 2, max: 8 }),
        fc.constantFrom('completed' as const, 'failed' as const, 'interrupted' as const),
        (profile, cycles, fallbackStatus) => {
          let clock = 10_000;
          const emitted: Array<{ cardId: string; status: string | undefined }> = [];
          let seq = 0;
          const ctrl = new CompactionKernelController(
            profile,
            (frame) => {
              if (frame.kind === 'tool.upsert') {
                emitted.push({ cardId: frame.toolCallId, status: frame.status });
              }
            },
            {
              allocateCardId: (prefix) => {
                seq += 1;
                return `${prefix}-u${seq}`;
              },
              clock: { now: () => clock },
            },
          );

          const cycleCardIds: string[] = [];
          for (let i = 1; i <= cycles; i++) {
            clock += 1_000;
            const startRes = ctrl.submit({
              kind: 'compaction.signal',
              phase: 'started',
              turnId: i,
              isAuto: false,
              tokensBefore: 120_000,
              contextMax: 200_000,
            });
            expect(startRes.frames).toHaveLength(1);
            expect(startRes.frames[0]?.status).toBe('in_progress');
            expect(startRes.cardId).toBeTruthy();

            clock += 500;
            if (i === cycles) {
              const endRes = ctrl.submit({
                kind: 'compaction.control',
                op: 'turn-ended',
                turnId: i,
                turnStatus: fallbackStatus,
              });
              expect(endRes.frames).toHaveLength(1);
              expect(endRes.cardId).toBe(startRes.cardId);
              if (fallbackStatus === 'failed') {
                expect(endRes.frames[0]?.status).toBe('failed');
              } else if (fallbackStatus === 'completed' && !profile.noopMeansCancel) {
                expect(endRes.frames[0]?.status).toBe('completed');
              } else {
                expect(endRes.frames[0]?.status).toBe('canceled');
              }
            } else {
              const doneRes = ctrl.submit({
                kind: 'compaction.signal',
                phase: 'completed',
                turnId: i,
                tokensAfter: 12_000,
                contextMax: 200_000,
              });
              expect(doneRes.frames).toHaveLength(1);
              expect(doneRes.cardId).toBe(startRes.cardId);
              expect(doneRes.frames[0]?.status).toBe('completed');
            }
            cycleCardIds.push(startRes.cardId!);
          }

          expect(new Set(cycleCardIds).size).toBe(cycles);
          expect(ctrl.activeCard).toBeUndefined();
          expect(emitted).toHaveLength(cycles * 2);
        },
      ),
      { numRuns: 80 },
    );
  });

  it('deduplicates replayed compactionIds up to autoCardDedupMax without reopening settled cards', () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ minLength: 2, maxLength: 8 }), { minLength: 1, maxLength: 24 }),
        (rawIds) => {
          const ids = rawIds.map((s, i) => `cid-${i}-${s}`);
          let state = createInitialCompactionState();
          const profile = ENGINE_PLUGINS.dsh.protocolProfile.compaction;
          let clock = 1_000;

          for (const id of ids) {
            clock += 50;
            const s1 = reduceCompactionKernel(
              state,
              { kind: 'compaction.signal', phase: 'started', compactionId: id, isAuto: true, turnId: 1 },
              profile,
              clock,
            );
            state = s1.state;
            expect(s1.frames).toHaveLength(1);

            const s2 = reduceCompactionKernel(
              state,
              { kind: 'compaction.signal', phase: 'completed', compactionId: id, isAuto: true, turnId: 1 },
              profile,
              clock + 10,
            );
            state = s2.state;
            expect(s2.frames).toHaveLength(1);
          }

          const recent16 = ids.slice(-16);
          for (const settledId of recent16) {
            const replayStart = reduceCompactionKernel(
              state,
              { kind: 'compaction.signal', phase: 'started', compactionId: settledId, isAuto: true, turnId: 2 },
              profile,
              clock + 20,
            );
            expect(replayStart.dedupSkipped).toBe(true);
            expect(replayStart.frames).toEqual([]);
          }
        },
      ),
      { numRuns: 60 },
    );
  });
});
