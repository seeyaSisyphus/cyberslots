import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import * as fc from 'fast-check';
import type { EngineId } from '@shared/types';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import { TurnUsageAccumulator } from '../turnUsage';
import { ENGINE_PLUGINS } from '../plugins';
import type { GenTiming, UsageSampleEvidence } from './evidenceTypes';
import type { CanonicalFrame } from './types';
import {
  addBreakdown,
  breakdownOf,
  bucketsToBreakdown,
  createInitialUsageState,
  cumulativeOf,
  diffCumulative,
  normalizeBreakdown,
  reduceUsageKernel,
  selectBackgroundPoolUsage,
  selectFinishTurnUsage,
  selectInFlightUsageSnapshot,
  type CumulativeUsageSnapshot,
  type NormalizedUsageDelta,
  type UsageKernelSignal,
} from './usageKernel';

const ALL_ENGINE_IDS = Object.keys(ENGINE_PLUGINS) as EngineId[];
const ALL_PROFILES = ALL_ENGINE_IDS.map((id) => ({
  id,
  profile: ENGINE_PLUGINS[id].protocolProfile.usage,
}));

const arbRaw = fc.record({
  input: fc.nat({ max: 100_000 }),
  cacheRead: fc.nat({ max: 100_000 }),
  cacheWrite: fc.nat({ max: 50_000 }),
  output: fc.nat({ max: 100_000 }),
});

const arbBreakdown = fc.record({
  inputTokens: fc.nat({ max: 100_000 }),
  cachedInputTokens: fc.nat({ max: 100_000 }),
  outputTokens: fc.nat({ max: 100_000 }),
});

const arbTiming: fc.Arbitrary<GenTiming> = fc.oneof(
  fc.record({ genMs: fc.integer({ min: 0, max: 30_000 }) }),
  fc.record({ untimed: fc.constantFrom('engine-no-signal' as const, 'lost' as const, 'n/a' as const) }),
);

const arbSignal: fc.Arbitrary<UsageKernelSignal> = fc.oneof(
  fc.record({
    kind: fc.constant('usage.sample' as const),
    lane: fc.constant('main-step' as const),
    timing: arbTiming,
    raw: arbRaw,
    calls: fc.integer({ min: 0, max: 3 }),
    model: fc.constantFrom('m-main', 'm-sub', undefined),
    mode: fc.constantFrom('acc' as const, 'held' as const, 'in-flight' as const),
    used: fc.option(fc.nat({ max: 200_000 }), { nil: undefined }),
    size: fc.option(fc.nat({ max: 200_000 }), { nil: undefined }),
  }),
  fc.record({
    kind: fc.constant('usage.sample' as const),
    lane: fc.constant('main-cumulative' as const),
    timing: arbTiming,
    breakdown: arbBreakdown,
    calls: fc.integer({ min: 0, max: 2 }),
    model: fc.constantFrom('m-main', 'm-sub', undefined),
    origin: fc.option(fc.constant('resume-seed' as const), { nil: undefined }),
  }),
  fc.record({
    kind: fc.constant('usage.sample' as const),
    lane: fc.constant('subagent' as const),
    timing: arbTiming,
    raw: arbRaw,
    calls: fc.integer({ min: 0, max: 3 }),
    model: fc.constantFrom('m-sub', 'm-worker'),
    mode: fc.constantFrom('acc' as const, 'held' as const),
  }),
  fc.record({
    kind: fc.constant('usage.sample' as const),
    lane: fc.constant('background-pool' as const),
    timing: arbTiming,
    raw: arbRaw,
    calls: fc.integer({ min: 1, max: 2 }),
    model: fc.constantFrom('m-bg', undefined),
  }),
  fc.record({
    kind: fc.constant('usage.sample' as const),
    lane: fc.constant('approx-chars' as const),
    chars: fc.integer({ min: 1, max: 2_000 }),
    dedupToolCalls: fc.integer({ min: 0, max: 5 }),
  }),
  fc.record({
    kind: fc.constant('usage.sample' as const),
    lane: fc.constant('context-pressure' as const),
    used: fc.nat({ max: 200_000 }),
    size: fc.integer({ min: 1_000, max: 200_000 }),
    origin: fc.option(fc.constant('compaction' as const), { nil: undefined }),
  }),
  fc.record({
    kind: fc.constant('usage.control' as const),
    op: fc.constantFrom('turn-started' as const, 'clear-in-flight' as const, 'take-held' as const, 'turn-settled' as const),
  }),
);

describe('UsageKernel (K3) model properties', () => {
  it('maintains conservation, normalized cache subset, and segment sum invariants across all 8 profiles', () => {
    for (const { profile } of ALL_PROFILES) {
      fc.assert(
        fc.property(fc.array(arbSignal, { minLength: 1, maxLength: 50 }), (signals) => {
          let state = createInitialUsageState();
          let clock = 10_000;
          for (const sig of signals) {
            clock += 50;
            const res = reduceUsageKernel(state, sig, profile, clock);
            state = res.state;
            for (const f of res.frames) {
              if (f.kind === 'usage.update') {
                expect(f.used).toBeGreaterThanOrEqual(0);
                expect(f.size).toBeGreaterThanOrEqual(0);
              }
              if (f.kind === 'usage.subagent-duration') {
                expect(Number.isFinite(f.durationMs)).toBe(true);
                expect(f.durationMs).toBeGreaterThan(0);
              }
            }
          }

          const snap = selectInFlightUsageSnapshot(state, { profile });
          if (snap) {
            expect(snap.inputTokens).toBeGreaterThanOrEqual(snap.cachedInputTokens);
            expect(snap.outputTokens).toBeGreaterThanOrEqual(0);
            expect(snap.untimedOutputTokens ?? 0).toBeLessThanOrEqual(snap.outputTokens);
            expect(snap.untimedSubagentOutputTokens ?? 0).toBeLessThanOrEqual(snap.untimedOutputTokens ?? 0);
          }

          const settled = selectFinishTurnUsage(state, profile);
          if (settled) {
            expect(settled.inputTokens ?? 0).toBeGreaterThanOrEqual(settled.cachedInputTokens ?? 0);
            expect(settled.outputTokens ?? 0).toBeGreaterThanOrEqual(0);
            if (!settled.approx && settled.totalTokens !== undefined) {
              expect(settled.totalTokens).toBe((settled.inputTokens ?? 0) + (settled.outputTokens ?? 0));
            }
            expect(settled.untimedOutputTokens ?? 0).toBeLessThanOrEqual(settled.outputTokens ?? 0);
            expect(settled.untimedSubagentOutputTokens ?? 0).toBeLessThanOrEqual(settled.untimedOutputTokens ?? 0);
            const expectedGenMs = (settled.mainGenMs ?? 0) + (settled.subagentGenMs ?? 0);
            if (expectedGenMs > 0) expect(settled.genMs).toBe(expectedGenMs);
            else expect(settled.genMs).toBeUndefined();
          }

          const bg = selectBackgroundPoolUsage(state);
          if (bg) {
            expect(bg.inputTokens ?? 0).toBeGreaterThanOrEqual(bg.cachedInputTokens ?? 0);
            expect(bg.untimedOutputTokens ?? 0).toBeLessThanOrEqual(bg.outputTokens ?? 0);
          }
        }),
        { numRuns: 30 },
      );
    }
  });

  it('per-model segments sum identically to turn totals when every credit specifies a model', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            raw: arbRaw,
            calls: fc.integer({ min: 1, max: 3 }),
            model: fc.constantFrom('model-a', 'model-b', 'model-c'),
            held: fc.boolean(),
          }),
          { minLength: 1, maxLength: 20 },
        ),
        (items) => {
          const profile = ENGINE_PLUGINS.claude.protocolProfile.usage;
          let state = createInitialUsageState();
          let clock = 1000;
          for (const item of items) {
            clock += 10;
            state = reduceUsageKernel(
              state,
              {
                kind: 'usage.sample',
                lane: 'main-step',
                timing: { genMs: 20 },
                raw: item.raw,
                calls: item.calls,
                model: item.model,
                mode: item.held ? 'held' : 'acc',
              },
              profile,
              clock,
            ).state;
          }
          const finished = reduceUsageKernel(
            state,
            { kind: 'usage.control', op: 'turn-settled' },
            profile,
            clock + 10,
          ).settledUsage;
          expect(finished).toBeDefined();
          const segs = finished?.byModel ?? [];
          const segIn = segs.reduce((s, e) => s + e.inputTokens, 0);
          const segOut = segs.reduce((s, e) => s + e.outputTokens, 0);
          const segCached = segs.reduce((s, e) => s + (e.cachedInputTokens ?? 0), 0);
          const segCalls = segs.reduce((s, e) => s + (e.calls ?? 0), 0);
          expect(segIn).toBe(finished!.inputTokens);
          expect(segOut).toBe(finished!.outputTokens);
          expect(segCached).toBe(finished!.cachedInputTokens ?? 0);
          expect(segCalls).toBe(finished!.apiCalls);
        },
      ),
      { numRuns: 60 },
    );
  });

  it('gates subagent folding, negative reset detection, and approx fallback purely via UsageKernelProfile', () => {
    // foldSubagentIntoParent=false omits subagent credits from turn totals
    let sPi = createInitialUsageState();
    sPi = reduceUsageKernel(
      sPi,
      { kind: 'usage.sample', lane: 'subagent', timing: { genMs: 120 }, raw: { input: 500, output: 100 }, calls: 2, model: 'sub' },
      ENGINE_PLUGINS.pi.protocolProfile.usage,
      100,
    ).state;
    expect(selectFinishTurnUsage(sPi, ENGINE_PLUGINS.pi.protocolProfile.usage)).toBeUndefined();

    // allowApproxFallback=true vs false
    let sChars = createInitialUsageState();
    sChars = reduceUsageKernel(
      sChars,
      { kind: 'usage.sample', lane: 'approx-chars', chars: 340, dedupToolCalls: 2 },
      ENGINE_PLUGINS.claude.protocolProfile.usage,
      200,
    ).state;
    expect(selectFinishTurnUsage(sChars, ENGINE_PLUGINS.claude.protocolProfile.usage)).toMatchObject({
      approx: true,
      outputTokens: 200,
      apiCalls: 3,
      apiCallsEstimated: true,
    });
    expect(selectFinishTurnUsage(sChars, ENGINE_PLUGINS.codex.protocolProfile.usage)).toBeUndefined();

    // supportsNegativeResetDetection=true vs false
    expect(diffCumulative(cumulativeOf(10_000, 0, 500), cumulativeOf(800, 0, 40), true)).toEqual({
      inputTokens: 800,
      cachedInputTokens: 0,
      outputTokens: 40,
    });
    expect(diffCumulative(cumulativeOf(10_000, 0, 500), cumulativeOf(800, 0, 40), false)).toEqual({
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
    });

    // bucketsToBreakdown respects rawInputIncludesCache idempotently
    expect(normalizeBreakdown(bucketsToBreakdown({ input: 1000, cacheRead: 400, output: 50 }, true))).toEqual({
      inputTokens: 1000,
      cachedInputTokens: 400,
      outputTokens: 50,
    });
    expect(normalizeBreakdown(bucketsToBreakdown({ input: 600, cacheRead: 400, cacheWrite: 100, output: 50 }, false))).toEqual({
      inputTokens: 1100,
      cachedInputTokens: 400,
      outputTokens: 50,
    });
  });

  it('isolates overlapping turnId slots, preserves cumulative baselines across turns, and routes post-settle subagent usage to background pool', () => {
    const profile = ENGINE_PLUGINS.claude.protocolProfile.usage;
    let state = createInitialUsageState();

    // Open two overlapping turns 1 and 2
    state = reduceUsageKernel(state, { kind: 'usage.control', op: 'turn-started', turnId: 1 }, profile, 100).state;
    state = reduceUsageKernel(state, { kind: 'usage.control', op: 'turn-started', turnId: 2 }, profile, 110).state;

    // Seed cumulative baseline, then credit turn 1 then turn 2
    state = reduceUsageKernel(
      state,
      { kind: 'usage.sample', lane: 'main-cumulative', timing: { untimed: 'n/a' }, turnId: 1, model: 'claude-main', breakdown: { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 100 }, origin: 'resume-seed' },
      profile,
      120,
    ).state;
    state = reduceUsageKernel(
      state,
      { kind: 'usage.sample', lane: 'main-cumulative', timing: { untimed: 'engine-no-signal' }, turnId: 1, model: 'claude-main', breakdown: { inputTokens: 1500, cachedInputTokens: 300, outputTokens: 180 }, calls: 1 },
      profile,
      130,
    ).state;
    state = reduceUsageKernel(
      state,
      { kind: 'usage.sample', lane: 'main-cumulative', timing: { untimed: 'engine-no-signal' }, turnId: 2, model: 'claude-main', breakdown: { inputTokens: 1900, cachedInputTokens: 350, outputTokens: 220 }, calls: 1 },
      profile,
      140,
    ).state;

    const end1 = reduceUsageKernel(state, { kind: 'usage.control', op: 'turn-settled', turnId: 1 }, profile, 150);
    state = end1.state;
    expect(end1.settledUsage).toMatchObject({ inputTokens: 500, cachedInputTokens: 100, outputTokens: 80, apiCalls: 1, untimedOutputTokens: 80 });

    // Late subagent usage for settled turn 1 while turn 2 is open -> MUST go to background pool, NOT pollute turn 2
    state = reduceUsageKernel(
      state,
      { kind: 'usage.sample', lane: 'subagent', timing: { genMs: 777 }, turnId: 1, raw: { input: 300, cacheRead: 50, output: 40 }, calls: 1, model: 'sub-m' },
      profile,
      160,
    ).state;

    const end2 = reduceUsageKernel(state, { kind: 'usage.control', op: 'turn-settled', turnId: 2 }, profile, 170);
    state = end2.state;
    expect(end2.settledUsage).toMatchObject({ inputTokens: 400, cachedInputTokens: 50, outputTokens: 40, apiCalls: 1, untimedOutputTokens: 40 });
    expect(end2.settledUsage?.byModel?.some((m) => m.model === 'sub-m')).toBe(false);

    const bg = reduceUsageKernel(state, { kind: 'usage.control', op: 'background-flushed' }, profile, 180);
    expect(bg.backgroundFlushed).toMatchObject({ inputTokens: 350, cachedInputTokens: 50, outputTokens: 40, apiCalls: 1, genMs: 777 });
  });

  it('enforces compile-time brand separation between CumulativeUsageSnapshot and NormalizedUsageDelta', () => {
    const cum = cumulativeOf(1_000, 200, 50);
    const delta = breakdownOf(100, 20, 10);

    expectTypeOf<CumulativeUsageSnapshot>().not.toMatchTypeOf<Parameters<typeof addBreakdown>[1]>();
    expectTypeOf<NormalizedUsageDelta>().not.toMatchTypeOf<Parameters<typeof diffCumulative>[1]>();

    const diffed = diffCumulative(cum, cumulativeOf(1_250, 250, 75));
    expect(addBreakdown(delta, diffed)).toEqual({
      inputTokens: 350,
      cachedInputTokens: 70,
      outputTokens: 35,
    });
  });

  it('G6 time algebra: monotonicity, snapshot/finish parity, held/inFlight migration, and finish mainGenMs override across all 8 profiles', () => {
    const stepArb = fc.oneof(
      fc.record({
        kind: fc.constant('main-step' as const),
        mode: fc.constantFrom('acc' as const, 'held' as const, 'in-flight' as const),
        out: fc.integer({ min: 0, max: 500 }),
        genMs: fc.integer({ min: 0, max: 5_000 }),
        untimed: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant('subagent' as const),
        mode: fc.constantFrom('acc' as const, 'held' as const),
        out: fc.integer({ min: 0, max: 300 }),
        genMs: fc.integer({ min: 0, max: 4_000 }),
        untimed: fc.boolean(),
      }),
      fc.record({ kind: fc.constant('take-held' as const) }),
      fc.record({ kind: fc.constant('clear-in-flight' as const) }),
    );

    for (const { id, profile } of ALL_PROFILES) {
      fc.assert(
        fc.property(
          fc.array(stepArb, { minLength: 1, maxLength: 30 }),
          fc.option(fc.integer({ min: 1, max: 10_000 }), { nil: undefined }),
          (steps, finishMainGenMs) => {
            let state = createInitialUsageState();
            state = reduceUsageKernel(state, { kind: 'usage.control', op: 'turn-started', turnId: 1 }, profile, 100).state;
            let clock = 100;
            let expectedMain = 0;
            let expectedSub = 0;
            let expectedUntimedMain = 0;
            let expectedUntimedSub = 0;
            let expectedHeldMain = 0;
            let expectedHeldSub = 0;
            let expectedHeldUntimedMain = 0;
            let expectedHeldUntimedSub = 0;
            let expectedInFlightMain = 0;
            let expectedInFlightUntimedMain = 0;

            for (const step of steps) {
              clock += 10;
              if (step.kind === 'take-held') {
                state = reduceUsageKernel(state, { kind: 'usage.control', op: 'take-held', turnId: 1 }, profile, clock).state;
                expectedHeldMain = 0;
                expectedHeldSub = 0;
                expectedHeldUntimedMain = 0;
                expectedHeldUntimedSub = 0;
                const slotAfter = state.turnSlots?.[1]!;
                expect(slotAfter.heldMainGenMs).toBe(0);
                expect(slotAfter.heldSubagentGenMs).toBe(0);
                expect(slotAfter.heldUntimedMainOutput).toBe(0);
                expect(slotAfter.heldUntimedSubagentOutput).toBe(0);
                continue;
              }
              if (step.kind === 'clear-in-flight') {
                state = reduceUsageKernel(state, { kind: 'usage.control', op: 'clear-in-flight', turnId: 1 }, profile, clock).state;
                expectedInFlightMain = 0;
                expectedInFlightUntimedMain = 0;
                const slotAfter = state.turnSlots?.[1]!;
                expect(slotAfter.inFlightMainGenMs).toBe(0);
                expect(slotAfter.inFlightSubagentGenMs).toBe(0);
                expect(slotAfter.inFlightUntimedMainOutput).toBe(0);
                expect(slotAfter.inFlightUntimedSubagentOutput).toBe(0);
                continue;
              }
              const timing: GenTiming = step.untimed ? { untimed: 'engine-no-signal' } : { genMs: step.genMs };
              const effectiveMs = step.untimed ? 0 : step.genMs;
              const prevSlot = state.turnSlots?.[1]!;
              const res = reduceUsageKernel(
                state,
                {
                  kind: 'usage.sample',
                  lane: step.kind,
                  mode: step.mode,
                  timing,
                  turnId: 1,
                  breakdown: { inputTokens: 10, cachedInputTokens: 0, outputTokens: step.out },
                  calls: step.out > 0 ? 1 : 0,
                },
                profile,
                clock,
              );
              state = res.state;
              const curSlot = state.turnSlots?.[1]!;

              // Monotonicity on acc/held/inFlight within open turn
              expect(curSlot.mainGenMs).toBeGreaterThanOrEqual(prevSlot.mainGenMs);
              expect(curSlot.subagentGenMs).toBeGreaterThanOrEqual(prevSlot.subagentGenMs);
              expect(curSlot.untimedMainOutput).toBeGreaterThanOrEqual(prevSlot.untimedMainOutput);
              expect(curSlot.untimedSubagentOutput).toBeGreaterThanOrEqual(prevSlot.untimedSubagentOutput);

              if (step.kind === 'main-step') {
                if (step.mode === 'acc') {
                  if (effectiveMs > 0) expectedMain += effectiveMs;
                  else expectedUntimedMain += step.out;
                } else if (step.mode === 'held') {
                  if (effectiveMs > 0) expectedHeldMain += effectiveMs;
                  else expectedHeldUntimedMain += step.out;
                } else {
                  if (effectiveMs > 0) expectedInFlightMain += effectiveMs;
                  else expectedInFlightUntimedMain += step.out;
                }
              } else if (profile.foldSubagentIntoParent !== false) {
                if (step.mode === 'acc') {
                  if (effectiveMs > 0) expectedSub += effectiveMs;
                  else expectedUntimedSub += step.out;
                } else {
                  if (effectiveMs > 0) expectedHeldSub += effectiveMs;
                  else expectedHeldUntimedSub += step.out;
                }
                if (effectiveMs > 0) {
                  expect(res.frames).toEqual([{ kind: 'usage.subagent-duration', turnId: 1, durationMs: effectiveMs }]);
                } else {
                  expect(res.frames).toEqual([]);
                }
              } else {
                expect(res.frames).toEqual([]);
              }

              // Wait: `take-held` in the step array reopened nothing; re-open turnId 1 only if settled above
              if (!state.turnSlots?.[1]) {
                state = reduceUsageKernel(state, { kind: 'usage.control', op: 'turn-started', turnId: 1 }, profile, clock + 1).state;
                expectedMain = 0;
                expectedSub = 0;
                expectedUntimedMain = 0;
                expectedUntimedSub = 0;
                expectedHeldMain = 0;
                expectedHeldSub = 0;
                expectedHeldUntimedMain = 0;
                expectedHeldUntimedSub = 0;
                expectedInFlightMain = 0;
                expectedInFlightUntimedMain = 0;
              }
            }

            // Snapshot reflects acc + held + inFlight
            const snapWithInFlight = selectInFlightUsageSnapshot(state, { profile, turnId: 1 });
            if (snapWithInFlight) {
              expect(snapWithInFlight.mainGenMs ?? 0, id).toBe(expectedMain + expectedHeldMain + expectedInFlightMain);
              expect(snapWithInFlight.subagentGenMs ?? 0, id).toBe(expectedSub + expectedHeldSub);
              expect(snapWithInFlight.untimedOutputTokens ?? 0, id).toBe(
                expectedUntimedMain + expectedHeldUntimedMain + expectedInFlightUntimedMain + expectedUntimedSub + expectedHeldUntimedSub,
              );
              expect(snapWithInFlight.untimedSubagentOutputTokens ?? 0, id).toBe(expectedUntimedSub + expectedHeldUntimedSub);
            }

            // After clear-in-flight, snapshot and finish (without mainGenMs override) match identically
            state = reduceUsageKernel(state, { kind: 'usage.control', op: 'clear-in-flight', turnId: 1 }, profile, clock + 20).state;
            const snapClean = selectInFlightUsageSnapshot(state, { profile, turnId: 1 });
            const settledNatural = reduceUsageKernel(
              state,
              { kind: 'usage.control', op: 'turn-settled', turnId: 1 },
              profile,
              clock + 30,
            ).settledUsage;

            if (snapClean) {
              expect(settledNatural).toBeDefined();
              expect(settledNatural!.mainGenMs).toBe(snapClean.mainGenMs);
              expect(settledNatural!.subagentGenMs).toBe(snapClean.subagentGenMs);
              expect(settledNatural!.untimedOutputTokens).toBe(snapClean.untimedOutputTokens);
              expect(settledNatural!.untimedSubagentOutputTokens).toBe(snapClean.untimedSubagentOutputTokens);
            }

            // Optional finish mainGenMs override sets mainGenMs and clears untimedMain while preserving untimedSubagent
            if (finishMainGenMs !== undefined) {
              const view = state.turnSlots?.[1];
              expect(view).toBeDefined();
              const settledOverride = reduceUsageKernel(
                state,
                { kind: 'usage.control', op: 'turn-settled', turnId: 1, mainGenMs: finishMainGenMs },
                profile,
                clock + 40,
              ).settledUsage;
              expect(settledOverride?.mainGenMs).toBe(finishMainGenMs);
              expect(settledOverride?.subagentGenMs).toBe(expectedSub + expectedHeldSub || undefined);
              expect(settledOverride?.genMs).toBe(finishMainGenMs + expectedSub + expectedHeldSub);
              expect(settledOverride?.untimedSubagentOutputTokens).toBe(
                expectedUntimedSub + expectedHeldUntimedSub || undefined,
              );
              expect(settledOverride?.untimedOutputTokens).toBe(
                expectedUntimedSub + expectedHeldUntimedSub || undefined,
              );
            }
          },
        ),
        { numRuns: 25, seed: 20_261_202 },
      );
    }
  });

  it('G6 atomic subagent batch, zero-token timing, settled routing to background, and compile-time GenTiming enforcement', () => {
    // Compile-time check: billing lanes require timing; non-billing lanes do not carry timing
    type MainStep = Extract<UsageSampleEvidence, { lane: 'main-step' }>;
    type SubagentLane = Extract<UsageSampleEvidence, { lane: 'subagent' }>;
    type ContextLane = Extract<UsageSampleEvidence, { lane: 'context-pressure' }>;
    expectTypeOf<MainStep['timing']>().toEqualTypeOf<GenTiming>();
    expectTypeOf<SubagentLane['timing']>().toEqualTypeOf<GenTiming>();
    expectTypeOf<ContextLane>().not.toMatchTypeOf<{ timing: GenTiming }>();

    // 1. Atomic subagent batch via TurnUsageAccumulator emits ONE usage.subagent-duration frame and credits subagentGenMs once
    const emitted: CanonicalFrame[] = [];
    const acc = new TurnUsageAccumulator({
      profile: ENGINE_PLUGINS.omp.protocolProfile.usage,
      emit: (frame) => emitted.push(frame),
    });
    acc.openTurn(1);
    acc.addSubagentBatch(
      [
        { raw: { input: 100, output: 30 }, calls: 1, model: 'worker-a' },
        { raw: { input: 200, cacheRead: 50, output: 40 }, calls: 2, model: 'worker-b' },
      ],
      { timing: { genMs: 1_500 }, turnId: 1 },
    );
    expect(emitted).toEqual([{ kind: 'usage.subagent-duration', turnId: 1, durationMs: 1_500 }]);

    // Zero-token subagent duration sample advances subagentGenMs & emits frame without untimed output
    acc.addSubagent(undefined, { timing: { genMs: 250 }, turnId: 1 });
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toEqual({ kind: 'usage.subagent-duration', turnId: 1, durationMs: 250 });

    const snap = acc.snapshotTurnInFlight(1)!;
    expect(snap).toMatchObject({
      inputTokens: 350,
      cachedInputTokens: 50,
      outputTokens: 70,
      apiCalls: 3,
      subagentGenMs: 1_750,
    });
    expect(snap.untimedOutputTokens).toBeUndefined();

    const settled = acc.finishTurn(1)!;
    expect(settled).toMatchObject({
      inputTokens: 350,
      cachedInputTokens: 50,
      outputTokens: 70,
      apiCalls: 3,
      genMs: 1_750,
      subagentGenMs: 1_750,
    });
    expect(settled.untimedOutputTokens).toBeUndefined();

    // 2. Late batch on settled turn 1 goes to background pool (no frame emitted)
    const framesBeforeLate = emitted.length;
    acc.addSubagentBatch(
      [{ raw: { input: 80, output: 20 }, calls: 1, model: 'worker-late' }],
      { timing: { genMs: 600 }, turnId: 1 },
    );
    acc.addSubagentBatch(
      [{ raw: { input: 10, output: 15 }, calls: 1, model: 'worker-untimed' }],
      { timing: { untimed: 'engine-no-signal' }, turnId: 1 },
    );
    expect(emitted).toHaveLength(framesBeforeLate);
    const bg = acc.takeBackground()!;
    expect(bg).toMatchObject({
      inputTokens: 90,
      outputTokens: 35,
      apiCalls: 2,
      genMs: 600,
      untimedOutputTokens: 15,
    });
    expect(acc.takeBackground()).toBeUndefined();

    // 3. Zero-token main-step with genMs > 0 surfaces in snapshot & finish without untimedOutputTokens
    acc.openTurn(2);
    acc.add(undefined, { timing: { genMs: 320 }, turnId: 2 });
    expect(acc.isEmpty(2)).toBe(false);
    expect(acc.snapshotTurnInFlight(2)).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      apiCalls: 0,
      mainGenMs: 320,
    });
    expect(acc.finishTurn(2)).toMatchObject({
      genMs: 320,
      mainGenMs: 320,
    });
  });

  it('snapshot / cumulative 兜底结算在无主线时长时将输出记入 untimedOutputTokens', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.addSubagent(undefined, { timing: { genMs: 1_500 } });
    const settled = acc.finish({
      fallbackSnapshot: { inputTokens: 120, outputTokens: 800, apiCalls: 1 },
    })!;
    expect(settled).toMatchObject({
      inputTokens: 120,
      outputTokens: 800,
      genMs: 1_500,
      subagentGenMs: 1_500,
      untimedOutputTokens: 800,
    });
    expect(settled.mainGenMs).toBeUndefined();
  });
});
