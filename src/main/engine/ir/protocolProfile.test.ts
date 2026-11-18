import { describe, expect, it, vi } from 'vitest';
import type { EngineEvent, EngineId } from '@shared/types';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import { ENGINE_PLUGINS, resolvePluginProtocolProfile } from '../plugins';
import {
  EVIDENCE_FRAME_KINDS,
  ShadowDualRunComparator,
  validateEvidenceFrame,
} from './index';

describe('P2 ProtocolProfile, Evidence IR, and ShadowDualRunComparator', () => {
  it('attaches valid ProtocolProfile directly on all 8 MainEnginePlugins with version overrides', () => {
    const ids = Object.keys(ENGINE_PLUGINS) as EngineId[];
    expect(ids).toHaveLength(8);
    for (const id of ids) {
      const resolved = resolvePluginProtocolProfile(id);
      expect(resolved?.kernels.background).toBe('authoritative');
      expect(resolved?.kernels.turnSettlement).toBe('authoritative');
      expect(resolved?.kernels.usage).toBe('authoritative');
      expect(resolved?.kernels.compaction).toBe('authoritative');
      expect(resolved?.kernels.retry).toBe('authoritative');
      expect(resolved?.kernels.question).toBe('authoritative');
      expect(resolved?.kernels.subagentCard).toBe('authoritative');
      expect(resolved?.turnSettlement.quietWindowMs).toBeGreaterThan(0);
    }

    const claudeOld = resolvePluginProtocolProfile('claude', '2.1.200');
    expect(claudeOld?.versionGates?.goalCommand).toBe(true);
    expect(claudeOld?.versionGates?.forwardSubagentText).toBe(false);
    expect(claudeOld?.versionGates?.subagentModelOverridesAll).toBe(true);

    const claudeNew = resolvePluginProtocolProfile('claude', '2.1.251');
    expect(claudeNew?.versionGates?.forwardSubagentText).toBe(true);
    expect(claudeNew?.versionGates?.subagentModelOverridesAll).toBe(false);

    const dshOld = resolvePluginProtocolProfile('dsh', '0.1.3-alpha.1');
    expect(dshOld?.versionGates?.protocolCompatible).toBe(true);
    expect(dshOld?.versionGates?.nativeHandoverAvailable).toBe(false);

    const kimiLegacy = resolvePluginProtocolProfile('kimi', '2.5.2');
    expect(kimiLegacy?.versionGates?.supportsConversationV1).toBe(false);
  });

  it('declares background.scenarioLifecycle across all 8 MainEnginePlugins', () => {
    const ids = Object.keys(ENGINE_PLUGINS) as EngineId[];
    const valid = new Set([
      'spontaneous-two-turn',
      'intra-or-spontaneous',
      'held-single-turn',
      'dispatch-pending',
      'subagent-intra-turn',
      'unsupported',
    ]);
    for (const id of ids) {
      const profileLifecycle = resolvePluginProtocolProfile(id)?.background.scenarioLifecycle;
      expect(profileLifecycle, `${id} missing background.scenarioLifecycle`).toBeTruthy();
      expect(valid.has(profileLifecycle!)).toBe(true);
    }
  });

  it('validates all Evidence IR kinds and rejects malformed frames', () => {
    const samples = [
      { kind: 'bg.evidence', action: 'dispatched', key: 'bg-1', atMs: 100 },
      { kind: 'turn.signal', phase: 'turn-finished', turnId: 1, stopReason: 'end_turn', origin: 'user', atMs: 200 },
      { kind: 'usage.sample', lane: 'main-step', raw: { input: 10, output: 5 }, atMs: 300 },
      { kind: 'compaction.signal', phase: 'started', compactionId: 'c1', atMs: 400 },
      { kind: 'retry.signal', phase: 'scheduled', retryId: 'r1', attempt: 1, maxAttempts: 3, atMs: 500 },
      { kind: 'question.signal', phase: 'requested', flowId: 'q1', turnId: 1, atMs: 600 },
      { kind: 'subagent.signal', phase: 'opened', toolCallId: 'sub-1', turnId: 1, atMs: 700 },
    ] as const;

    expect(samples.map((s) => s.kind)).toEqual([...EVIDENCE_FRAME_KINDS]);
    for (const sample of samples) {
      expect(validateEvidenceFrame(sample)).toEqual({ ok: true });
    }
    expect(validateEvidenceFrame({ kind: 'subagent.signal', phase: 'opened', toolCallId: '' }).ok).toBe(false);
    expect(validateEvidenceFrame({ kind: 'turn.signal', phase: 'activity', atMs: Number.NaN }).ok).toBe(false);
  });

  it('ShadowDualRunComparator filters conclusion subsequences per kernel with injected clock', () => {
    let clock = 10_000;
    const mismatches: Array<{ kernelId?: string; reason: string; observedAtMs?: number }> = [];
    const comparator = new ShadowDualRunComparator({
      sessionId: 'sess-p2-shadow',
      engine: 'claude',
      kernel: 'background',
      now: () => clock,
      onMismatch: (m) => mismatches.push({ kernelId: m.kernelId, reason: m.reason, observedAtMs: m.observedAtMs }),
    });

    // Interleaved unrelated events are ignored in per-kernel comparison
    const textEv: EngineEvent = { type: 'text.delta', turnId: 1, text: 'noise' };
    const bgStart: EngineEvent = { type: 'background.status', change: 'started', alive: 1, pending: 0, title: 'job' };
    const bgDoneLegacy: EngineEvent = { type: 'background.status', change: 'terminated', alive: 0, pending: 1 };
    const bgDoneKernel: EngineEvent = { type: 'background.status', change: 'terminated', alive: 0, pending: 0 };

    comparator.recordLegacy(textEv);
    comparator.recordLegacy(bgStart);
    comparator.recordKernel(bgStart);
    clock = 10_500;
    comparator.recordLegacy(bgDoneLegacy);
    comparator.recordKernel(bgDoneKernel);

    const summary = comparator.summary();
    expect(summary.matched).toBe(1);
    expect(summary.mismatched).toBe(1);
    expect(mismatches).toEqual([
      { kernelId: 'background', reason: 'pending:1!=0', observedAtMs: 10_500 },
    ]);
  });
});
