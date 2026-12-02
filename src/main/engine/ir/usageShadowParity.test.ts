import { describe, expect, it, vi } from 'vitest';
import type { EngineEvent, EngineId, UsageInfo, UsageModelSegment } from '@shared/types';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import { ENGINE_PLUGINS } from '../plugins';
import {
  ShadowDualRunComparator,
  canonicalFrameToEngineEvent,
  resolveProtocolProfile,
  type UsageKernelProfile,
} from './index';
import { collectUsageEntries, computeTurnUsage } from '../claude/resultUsage';
import {
  UsageKernelController,
  type CumulativeUsageSnapshot,
} from './usageKernel';

const ALL_ENGINE_IDS = Object.keys(ENGINE_PLUGINS) as EngineId[];

function expectedLegacyBreakdown(
  raw: { input: number; cacheRead: number; cacheWrite?: number; output: number },
  rawInputIncludesCache: boolean,
): { inputTokens: number; cachedInputTokens: number; outputTokens: number } {
  const cacheWrite = raw.cacheWrite ?? 0;
  const inputTokens = rawInputIncludesCache ? raw.input + cacheWrite : raw.input + raw.cacheRead + cacheWrite;
  return { inputTokens, cachedInputTokens: raw.cacheRead, outputTokens: raw.output };
}

describe('UsageKernel (K3) shadow dual-run parity', () => {
  it('matches independent profile expectations for all 8 engines with 0 shadow mismatches', () => {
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
      ctrl.submit({ kind: 'usage.sample', lane: 'main-step', timing: { genMs: 400 }, raw: stepRaw, calls: 1, model: 'm-main' });

      const subRaw = { input: 100, cacheRead: 0, output: 30 };
      ctrl.submit({
        kind: 'usage.sample',
        lane: 'subagent',
        timing: { genMs: 100 },
        raw: subRaw,
        calls: 1,
        model: 'm-sub',
        mode: 'held',
      });

      const settled = ctrl.finish();
      const mainB = expectedLegacyBreakdown(stepRaw, profile.rawInputIncludesCache);
      const subB = expectedLegacyBreakdown(subRaw, profile.rawInputIncludesCache);
      const totalIn = mainB.inputTokens + (profile.foldSubagentIntoParent ? subB.inputTokens : 0);
      const totalCached = mainB.cachedInputTokens + (profile.foldSubagentIntoParent ? subB.cachedInputTokens : 0);
      const totalOut = mainB.outputTokens + (profile.foldSubagentIntoParent ? subB.outputTokens : 0);
      const segs: UsageModelSegment[] = [
        { model: 'm-main', ...mainB, calls: 1 },
      ];
      if (profile.foldSubagentIntoParent) {
        segs.push({ model: 'm-sub', inputTokens: subB.inputTokens, outputTokens: subB.outputTokens, calls: 1 });
        segs.sort((a, b) => (a.model < b.model ? -1 : 1));
      }
      const legacyUsage: UsageInfo = {
        inputTokens: totalIn,
        cachedInputTokens: totalCached,
        outputTokens: totalOut,
        totalTokens: totalIn + totalOut,
        apiCalls: profile.foldSubagentIntoParent ? 2 : 1,
        contextUsed: 24_000,
        contextMax: 128_000,
        byModel: segs,
        genMs: profile.foldSubagentIntoParent ? 500 : 400,
        mainGenMs: 400,
        ...(profile.foldSubagentIntoParent ? { subagentGenMs: 100 } : {}),
      };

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

  it('matches real Claude resultUsage collector + cumulative diff + negative reset across two turns', () => {
    let clock = 2_000;
    const profile: UsageKernelProfile = resolveProtocolProfile(ENGINE_PLUGINS.claude.protocolProfile).usage;
    const comparator = new ShadowDualRunComparator({
      sessionId: 'shadow-k3-claude-cum',
      engine: 'claude',
      kernel: 'usage',
      now: () => clock,
    });
    const ctrl = new UsageKernelController(profile, undefined, { now: () => clock });
    const legacyBaseline = new Map<string, CumulativeUsageSnapshot>();
    const mainBases = new Set(['claude-sonnet']);

    // 1. Resume seed baseline (input excluding cache=40k + cacheRead=10k = 50k normalized input, 10k cached, 2k output)
    collectUsageEntries({
      modelUsage: { 'claude-sonnet': { inputTokens: 40_000, cacheReadInputTokens: 10_000, outputTokens: 2_000 } },
      usageDelta: {},
      hasDelta: false,
      baseline: legacyBaseline,
      resumeBaselinePending: true,
      resultHasUsage: false,
    });
    ctrl.submit({
      kind: 'usage.sample',
      lane: 'main-cumulative',
      timing: { untimed: 'n/a' },
      breakdown: { inputTokens: 50_000, cachedInputTokens: 10_000, outputTokens: 2_000 },
      model: 'claude-sonnet',
      origin: 'resume-seed',
    });

    // 2. Turn 1: monotonic growth to (41k+11k=52k input, 11k cached, 2.3k output) -> delta (2k, 1k, 300)
    ctrl.submit({ kind: 'usage.control', op: 'turn-started', turnId: 1, atMs: clock });
    const muTurn1 = { 'claude-sonnet': { inputTokens: 41_000, cacheReadInputTokens: 11_000, outputTokens: 2_300 } };
    const collected1 = collectUsageEntries({
      modelUsage: muTurn1,
      usageDelta: {},
      hasDelta: false,
      baseline: legacyBaseline,
      resumeBaselinePending: false,
      resultHasUsage: true,
      supportsNegativeResetDetection: profile.supportsNegativeResetDetection,
    });
    const legacy1 = computeTurnUsage({
      entries: collected1.entries,
      segs: collected1.entries.map((e) => ({ model: e.model, breakdown: e.breakdown, calls: 2 })),
      apiCalls: 2,
      numTurns: 1,
      totalInput: 0,
      cacheRead: 0,
      output: 0,
      resumeBaselinePending: false,
      hasCumulativeUsage: true,
      hasDelta: false,
      windowUsage: muTurn1,
      mainBases,
      mainModelFallback: 'claude-sonnet',
    }).usage;
    ctrl.submit({
      kind: 'usage.sample',
      lane: 'main-cumulative',
      timing: { untimed: 'engine-no-signal' },
      turnId: 1,
      breakdown: { inputTokens: 52_000, cachedInputTokens: 11_000, outputTokens: 2_300 },
      calls: 2,
      model: 'claude-sonnet',
    });
    const settled1 = ctrl.finish({ turnId: 1 });
    comparator.recordLegacy({
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      usage: legacy1 ? { ...legacy1, untimedOutputTokens: 300 } : undefined,
    });
    comparator.recordKernel({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', usage: settled1 });

    // 3. Turn 2: negative reset (counter reset below Turn 1: 1k+500=1.5k input, 500 cached, 200 output)
    clock += 500;
    ctrl.submit({ kind: 'usage.control', op: 'turn-started', turnId: 2, atMs: clock });
    const muTurn2 = { 'claude-sonnet': { inputTokens: 1_000, cacheReadInputTokens: 500, outputTokens: 200 } };
    const collected2 = collectUsageEntries({
      modelUsage: muTurn2,
      usageDelta: {},
      hasDelta: false,
      baseline: legacyBaseline,
      resumeBaselinePending: false,
      resultHasUsage: true,
      supportsNegativeResetDetection: profile.supportsNegativeResetDetection,
    });
    const legacy2 = computeTurnUsage({
      entries: collected2.entries,
      segs: collected2.entries.map((e) => ({ model: e.model, breakdown: e.breakdown, calls: 1 })),
      apiCalls: 1,
      numTurns: 1,
      totalInput: 0,
      cacheRead: 0,
      output: 0,
      resumeBaselinePending: false,
      hasCumulativeUsage: true,
      hasDelta: false,
      windowUsage: muTurn2,
      mainBases,
      mainModelFallback: 'claude-sonnet',
    }).usage;
    ctrl.submit({
      kind: 'usage.sample',
      lane: 'main-cumulative',
      timing: { untimed: 'engine-no-signal' },
      turnId: 2,
      breakdown: { inputTokens: 1_500, cachedInputTokens: 500, outputTokens: 200 },
      calls: 1,
      model: 'claude-sonnet',
    });
    const settled2 = ctrl.finish({ turnId: 2 });
    comparator.recordLegacy({
      type: 'turn.ended',
      turnId: 2,
      stopReason: 'end_turn',
      usage: legacy2 ? { ...legacy2, untimedOutputTokens: 200 } : undefined,
    });
    comparator.recordKernel({ type: 'turn.ended', turnId: 2, stopReason: 'end_turn', usage: settled2 });

    expect(settled2).toMatchObject({ inputTokens: 1_500, cachedInputTokens: 500, outputTokens: 200 });
    expect(comparator.summary().mismatched).toBe(0);
    expect(comparator.summary().matched).toBe(2);
    expect(comparator.summary().pendingLegacy).toBe(0);
    expect(comparator.summary().pendingKernel).toBe(0);
  });
});
