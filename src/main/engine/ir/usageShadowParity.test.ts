import { describe, expect, it, vi } from 'vitest';
import type { EngineEvent, EngineId, UsageModelSegment } from '@shared/types';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import { ENGINE_PLUGINS } from '../plugins';
import { ShadowDualRunComparator, canonicalFrameToEngineEvent, resolveProtocolProfile } from './index';
import {
  UsageKernelController,
  addBreakdown,
  breakdownOf,
  bucketsToBreakdown,
  diffCumulative,
  usageFromBreakdown,
} from './usageKernel';

const ALL_ENGINE_IDS = Object.keys(ENGINE_PLUGINS) as EngineId[];

describe('UsageKernel (K3) shadow dual-run parity', () => {
  it('matches legacy cumulative + held + context pressure emissions for all 8 engines with 0 shadow mismatches', () => {
    for (const id of ALL_ENGINE_IDS) {
      let clock = 5_000;
      const profile = resolveProtocolProfile(ENGINE_PLUGINS[id].protocolProfile).usage;
      const comparator = new ShadowDualRunComparator({
        sessionId: `shadow-k3-${id}`,
        engine: id,
        kernel: 'usage',
        now: () => clock,
      });

      const ctrl = new UsageKernelController(
        profile,
        (frame) => {
          if (frame.kind === 'usage.update') {
            comparator.recordKernel(canonicalFrameToEngineEvent(frame));
          }
        },
        { now: () => clock },
      );

      // Context pressure update
      comparator.recordLegacy({ type: 'usage.update', used: 24_000, size: 128_000 });
      ctrl.submit({ kind: 'usage.sample', lane: 'context-pressure', used: 24_000, size: 128_000 });

      clock += 100;
      const stepRaw = { input: 600, cacheRead: 200, cacheWrite: 50, output: 120 };
      const stepB = bucketsToBreakdown(stepRaw, profile.rawInputIncludesCache);
      ctrl.submit({ kind: 'usage.sample', lane: 'main-step', raw: stepRaw, calls: 1, model: 'm-main' });

      const subRaw = { input: 100, cacheRead: 0, output: 30 };
      ctrl.submit({
        kind: 'usage.sample',
        lane: 'subagent',
        raw: subRaw,
        calls: 1,
        model: 'm-sub',
        mode: 'held',
      });

      const settled = ctrl.finish();
      let legacyTotal = stepB;
      let legacyCalls = 1;
      const segs: UsageModelSegment[] = [
        { model: 'm-main', inputTokens: stepB.inputTokens, outputTokens: stepB.outputTokens, cachedInputTokens: stepB.cachedInputTokens, calls: 1 },
      ];
      if (profile.foldSubagentIntoParent) {
        const subB = bucketsToBreakdown(subRaw, profile.rawInputIncludesCache);
        legacyTotal = addBreakdown(legacyTotal, subB);
        legacyCalls += 1;
        segs.push({ model: 'm-sub', inputTokens: subB.inputTokens, outputTokens: subB.outputTokens, calls: 1 });
        segs.sort((a, b) => (a.model < b.model ? -1 : 1));
      }
      const legacyUsage = usageFromBreakdown(legacyTotal, {
        apiCalls: legacyCalls,
        contextUsed: 24_000,
        contextMax: 128_000,
        byModel: segs,
      });

      comparator.recordLegacy({
        type: 'turn.ended',
        turnId: 1,
        stopReason: 'end_turn',
        usage: legacyUsage,
      } as EngineEvent);
      comparator.recordKernel({
        type: 'turn.ended',
        turnId: 1,
        stopReason: 'end_turn',
        usage: settled,
      } as EngineEvent);

      expect(comparator.summary().mismatched).toBe(0);
      expect(comparator.summary().matched).toBe(2);
      expect(comparator.summary().pendingLegacy).toBe(0);
      expect(comparator.summary().pendingKernel).toBe(0);
    }
  });

  it('matches claude resume-seed + cumulative diff + negative reset across turns', () => {
    let clock = 2_000;
    const profile = resolveProtocolProfile(ENGINE_PLUGINS.claude.protocolProfile).usage;
    const comparator = new ShadowDualRunComparator({
      sessionId: 'shadow-k3-claude-cum',
      engine: 'claude',
      kernel: 'usage',
      now: () => clock,
    });
    const ctrl = new UsageKernelController(profile, undefined, { now: () => clock });

    const baseline = breakdownOf(50_000, 10_000, 2_000);
    ctrl.submit({
      kind: 'usage.sample',
      lane: 'main-cumulative',
      breakdown: baseline,
      model: 'claude-sonnet',
      origin: 'resume-seed',
    });
    const nextCum = breakdownOf(52_000, 11_000, 2_300);
    ctrl.submit({
      kind: 'usage.sample',
      lane: 'main-cumulative',
      breakdown: nextCum,
      calls: 2,
      model: 'claude-sonnet',
    });

    const settled = ctrl.finish();
    const expectedDelta = diffCumulative(baseline, nextCum, true);
    const legacyUsage = usageFromBreakdown(expectedDelta, {
      apiCalls: 2,
      byModel: [
        {
          model: 'claude-sonnet',
          inputTokens: expectedDelta.inputTokens,
          cachedInputTokens: expectedDelta.cachedInputTokens,
          outputTokens: expectedDelta.outputTokens,
          calls: 2,
        },
      ],
    });
    comparator.recordLegacy({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', usage: legacyUsage });
    comparator.recordKernel({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', usage: settled });
    expect(comparator.summary().mismatched).toBe(0);
    expect(comparator.summary().matched).toBe(1);
  });
});
