import { describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';
import type { EngineId } from '@shared/types';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import { ENGINE_PLUGINS } from '../plugins';
import {
  bucketsToBreakdown,
  createInitialUsageState,
  diffCumulative,
  normalizeBreakdown,
  reduceUsageKernel,
  selectBackgroundPoolUsage,
  selectFinishTurnUsage,
  selectInFlightUsageSnapshot,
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
    expect(diffCumulative({ inputTokens: 10_000, cachedInputTokens: 0, outputTokens: 500 }, { inputTokens: 800, cachedInputTokens: 0, outputTokens: 40 }, true)).toEqual({
      inputTokens: 800,
      cachedInputTokens: 0,
      outputTokens: 40,
    });
    expect(diffCumulative({ inputTokens: 10_000, cachedInputTokens: 0, outputTokens: 500 }, { inputTokens: 800, cachedInputTokens: 0, outputTokens: 40 }, false)).toEqual({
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
});
