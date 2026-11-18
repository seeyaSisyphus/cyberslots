import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import * as fc from 'fast-check';
import type { EngineId } from '@shared/types';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import { ENGINE_PLUGINS } from '../plugins';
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

const arbSignal: fc.Arbitrary<UsageKernelSignal> = fc.oneof(
  fc.record({
    kind: fc.constant('usage.sample' as const),
    lane: fc.constant('main-step' as const),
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
    breakdown: arbBreakdown,
    calls: fc.integer({ min: 0, max: 2 }),
    model: fc.constantFrom('m-main', 'm-sub', undefined),
    origin: fc.option(fc.constant('resume-seed' as const), { nil: undefined }),
  }),
  fc.record({
    kind: fc.constant('usage.sample' as const),
    lane: fc.constant('subagent' as const),
    raw: arbRaw,
    calls: fc.integer({ min: 0, max: 3 }),
    model: fc.constantFrom('m-sub', 'm-worker'),
    mode: fc.constantFrom('acc' as const, 'held' as const),
  }),
  fc.record({
    kind: fc.constant('usage.sample' as const),
    lane: fc.constant('background-pool' as const),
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
    op: fc.constantFrom('turn-started' as const, 'clear-in-flight' as const, 'turn-settled' as const),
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
            }
          }

          const snap = selectInFlightUsageSnapshot(state, { profile });
          if (snap) {
            expect(snap.inputTokens).toBeGreaterThanOrEqual(snap.cachedInputTokens);
            expect(snap.outputTokens).toBeGreaterThanOrEqual(0);
          }

          const settled = selectFinishTurnUsage(state, profile);
          if (settled) {
            expect(settled.inputTokens ?? 0).toBeGreaterThanOrEqual(settled.cachedInputTokens ?? 0);
            expect(settled.outputTokens ?? 0).toBeGreaterThanOrEqual(0);
            if (!settled.approx && settled.totalTokens !== undefined) {
              expect(settled.totalTokens).toBe((settled.inputTokens ?? 0) + (settled.outputTokens ?? 0));
            }
          }

          const bg = selectBackgroundPoolUsage(state);
          if (bg) {
            expect(bg.inputTokens ?? 0).toBeGreaterThanOrEqual(bg.cachedInputTokens ?? 0);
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
      { kind: 'usage.sample', lane: 'subagent', raw: { input: 500, output: 100 }, calls: 2, model: 'sub' },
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
      { kind: 'usage.sample', lane: 'main-cumulative', turnId: 1, model: 'claude-main', breakdown: { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 100 }, origin: 'resume-seed' },
      profile,
      120,
    ).state;
    state = reduceUsageKernel(
      state,
      { kind: 'usage.sample', lane: 'main-cumulative', turnId: 1, model: 'claude-main', breakdown: { inputTokens: 1500, cachedInputTokens: 300, outputTokens: 180 }, calls: 1 },
      profile,
      130,
    ).state;
    state = reduceUsageKernel(
      state,
      { kind: 'usage.sample', lane: 'main-cumulative', turnId: 2, model: 'claude-main', breakdown: { inputTokens: 1900, cachedInputTokens: 350, outputTokens: 220 }, calls: 1 },
      profile,
      140,
    ).state;

    const end1 = reduceUsageKernel(state, { kind: 'usage.control', op: 'turn-settled', turnId: 1 }, profile, 150);
    state = end1.state;
    expect(end1.settledUsage).toMatchObject({ inputTokens: 500, cachedInputTokens: 100, outputTokens: 80, apiCalls: 1 });

    // Late subagent usage for settled turn 1 while turn 2 is open -> MUST go to background pool, NOT pollute turn 2
    state = reduceUsageKernel(
      state,
      { kind: 'usage.sample', lane: 'subagent', turnId: 1, raw: { input: 300, cacheRead: 50, output: 40 }, calls: 1, model: 'sub-m' },
      profile,
      160,
    ).state;

    const end2 = reduceUsageKernel(state, { kind: 'usage.control', op: 'turn-settled', turnId: 2 }, profile, 170);
    state = end2.state;
    expect(end2.settledUsage).toMatchObject({ inputTokens: 400, cachedInputTokens: 50, outputTokens: 40, apiCalls: 1 });
    expect(end2.settledUsage?.byModel?.some((m) => m.model === 'sub-m')).toBe(false);

    const bg = reduceUsageKernel(state, { kind: 'usage.control', op: 'background-flushed' }, profile, 180);
    expect(bg.backgroundFlushed).toMatchObject({ inputTokens: 350, cachedInputTokens: 50, outputTokens: 40, apiCalls: 1 });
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
});
