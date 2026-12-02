/**
 * P4.1 Conformance: Plugin Port Architecture, Metadata Deduplication, Explicit SessionPort & 9th-Engine Drill.
 *
 * Verifies:
 *  1. `turnSettleQuietMs` is strictly unified across `ENGINE_TURN_SETTLE_QUIET_MS`, `ENGINE_MANIFESTS`,
 *     and `ENGINE_PLUGINS[*].protocolProfile.turnSettlement.quietWindowMs`.
 *  2. Derived helpers (`catalogHydrationMode`, `accountPoolKind`, `localArtifactScheme`) stay aligned with
 *     `MainEnginePlugin` capability ports (`catalogProvider`, `accountPoolProvider`, `sharedHostLifecycle`).
 *  3. `src/main/app/sessionPort.ts` has zero coupling to `SessionManager` class / `Pick<SessionManager, ...>`.
 *  4. Data-driven 9th virtual engine (`fake-engine`) drill: synthetic `ProtocolProfile` runs cleanly
 *     through `TurnSettlementController`, `UsageKernelController`, `QuestionKernelController`,
 *     `CompactionKernelController`, `RetryKernelController`, `reduceBackgroundKernel`, and
 *     `validateCanonicalFrame` without any per-engine switch/if logic, plus fail-closed negative drills.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import { ENGINE_TURN_SETTLE_QUIET_MS } from '@shared/engineCapabilities';
import {
  ENGINE_IDS,
  ENGINE_MANIFESTS,
  accountPoolKind,
  catalogHydrationMode,
  localArtifactScheme,
} from '@shared/engines';
import { buildFoldCtx } from '@shared/foldContext';
import { foldMessages } from '@shared/messageFold';
import type { EngineEvent, EngineId } from '@shared/types';
import { ENGINE_PLUGINS } from '../../src/main/engine/plugins';
import {
  CompactionKernelController,
  QuestionKernelController,
  RetryKernelController,
  TurnLifecycleKernel,
  TurnSettlementController,
  UsageKernelController,
  createInitialBackgroundState,
  defineProtocolProfile,
  reduceBackgroundKernel,
  resolveProtocolProfile,
  validateCanonicalFrame,
  type CanonicalFrame,
} from '../../src/main/engine/ir';

describe('P4.1 Conformance: Unified manifest/plugin contracts, explicit SessionPort & 9th-engine drill', () => {
  it.each(ENGINE_IDS)(
    'unifies quietWindowMs, catalogHydrationMode, accountPoolKind & localArtifactScheme for %s',
    (engine: EngineId) => {
      const manifest = ENGINE_MANIFESTS[engine];
      const plugin = ENGINE_PLUGINS[engine];

      expect(plugin.protocolProfile.turnSettlement.quietWindowMs).toBe(manifest.turnSettleQuietMs);
      expect(ENGINE_TURN_SETTLE_QUIET_MS[engine]).toBe(manifest.turnSettleQuietMs);

      const expectedHydration = catalogHydrationMode(engine);
      if (plugin.catalogProvider) {
        expect(plugin.catalogProvider.mode).toBe(expectedHydration);
      }

      const poolKind = accountPoolKind(engine);
      if (plugin.accountPoolProvider) {
        expect(poolKind).toBe(plugin.accountPoolProvider.kind);
      } else {
        expect(poolKind).toBe('none');
      }

      expect(['kap-attachment', 'pdf-inline', 'file-path']).toContain(localArtifactScheme(engine));
    },
  );

  it('keeps SessionPort free of SessionManager class imports or Pick<SessionManager> coupling', () => {
    const src = readFileSync(join(process.cwd(), 'src', 'main', 'app', 'sessionPort.ts'), 'utf8');
    // Strip block & line comments so docstrings citing the forbidden pattern do not self-trigger
    const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    expect(codeOnly).not.toMatch(/import\s+type\s*\{\s*SessionManager\s*\}/);
    expect(codeOnly).not.toMatch(/Pick\s*<\s*SessionManager/);
    expect(codeOnly).toMatch(/export interface SessionQueryPort\s*\{/);
    expect(codeOnly).toMatch(/export interface SessionCommandPort\s*\{/);

    const smSrc = readFileSync(join(process.cwd(), 'src', 'main', 'engine', 'SessionManager.ts'), 'utf8');
    expect(smSrc).toMatch(/export class SessionManager implements SessionPort\s*\{/);
  });

  it('virtual 9th engine (fake-engine) runs data-driven lifecycle kernels end-to-end without engine branching', () => {
    // 1. Define virtual 9th engine ProtocolProfile purely from data
    const fakeProfile = resolveProtocolProfile(
      defineProtocolProfile({
        kernels: {
          background: 'authoritative',
          turnSettlement: 'authoritative',
          usage: 'authoritative',
          compaction: 'authoritative',
          retry: 'authoritative',
          question: 'authoritative',
          subagentCard: 'authoritative',
        },
        background: {
          keyed: true,
          pendingChannel: false,
          pendingTtlMs: 5_000,
          retiredMax: 16,
          underflowPolicy: 'ignore',
          survivableAcrossTurnKinds: ['subagent'],
        },
        turnSettlement: {
          quietWindowMs: 2_500,
          selfResumedQuietMs: 1_500,
          supportsSpontaneousTurns: true,
          spontaneousStopReason: 'background',
          continuationFlagMode: 'spontaneous',
          supportsNoOpReplayGuard: true,
        },
        usage: {
          accountingSource: 'delta',
          rawInputIncludesCache: false,
          foldSubagentIntoParent: true,
          allowApproxFallback: false,
        },
        compaction: {
          mode: 'control-rpc',
          autoTriggersSpontaneousTurn: false,
          noopMeansCancel: true,
          requiresProjectionRefreshAfter: false,
        },
        retry: {
          ownership: 'engine-frames',
          maxEngineAttempts: 2,
          supportsCancelRetry: true,
          retryableStopReasons: ['error'],
          emitsRetryFrames: true,
          noticeMode: 'first-per-chain',
          settleOpenOnTurnEnd: false,
        },
        question: {
          flow: 'single-request',
          settleOpenOnTurnEnd: true,
          supportsBackNavigation: false,
          defaultSkipOptionId: 'skip',
          emitResolvedOnSettleOpen: false,
          clearFlowsOnSettleOpen: true,
        },
        subagentCard: {
          cardMode: 'patch',
          closeDebounceMs: 0,
          splitCardsSupported: false,
        },
      }),
    );

    const emitted: EngineEvent[] = [];
    const clock = { now: () => 1_000, setTimeout: () => 0, clearTimeout: () => undefined };
    const kernel = new TurnLifecycleKernel({
      sessionId: 'fake-engine-drill',
      emit: (e) => emitted.push(e),
    });
    const settlement = new TurnSettlementController(fakeProfile.turnSettlement, kernel, clock);
    const usage = new UsageKernelController(fakeProfile.usage, kernel, clock);
    const question = new QuestionKernelController(fakeProfile.question, kernel, { clock });
    const compaction = new CompactionKernelController(fakeProfile.compaction, kernel, { clock });
    const retry = new RetryKernelController(fakeProfile.retry, kernel, { clock });

    let bg = createInitialBackgroundState();
    bg = reduceBackgroundKernel(
      bg,
      { kind: 'bg.evidence', action: 'dispatched', key: 'fake-bg-1', taskKind: 'subagent' },
      fakeProfile.background,
      1_000,
    ).state;
    expect(bg.aliveCount).toBe(1);

    settlement.submit({ kind: 'turn.settlement', op: 'prompt-dispatched', turnId: 1, origin: 'user', atMs: 1_000 });
    usage.submit({ kind: 'usage.sample', turnId: 1, lane: 'main-step', timing: { genMs: 100 }, raw: { input: 80, output: 20 }, calls: 1, atMs: 1_010 });
    compaction.submit({ kind: 'compaction.signal', phase: 'requested', atMs: 1_020 });
    retry.submit({ kind: 'retry.signal', phase: 'attempt-started', turnId: 1, attempt: 1, message: 'transient', atMs: 1_030 });
    question.submit({
      kind: 'question.signal',
      phase: 'requested',
      requestId: 'fq-1',
      turnId: 1,
      header: 'Confirm fake-engine action?',
      options: [{ optionId: 'yes', name: 'Yes' }],
      atMs: 1_040,
    });
    question.submit({ kind: 'question.signal', phase: 'answered', requestId: 'fq-1', selected: ['yes'], atMs: 1_050 });
    expect(question.getQuestion('fq-1')?.outcome).toBe('answered');

    const settledUsage = usage.finish({ turnId: 1 });
    settlement.submit({
      kind: 'turn.settlement',
      op: 'turn-finished',
      turnId: 1,
      stopReason: 'end_turn',
      usage: settledUsage,
      atMs: 1_100,
    });
    expect(emitted.some((e) => e.type === 'turn.ended' && e.stopReason === 'end_turn')).toBe(true);

    // Fold emitted events cleanly through foldMessages
    let folded: ReturnType<typeof foldMessages> = [];
    for (const ev of emitted) {
      folded = foldMessages(folded, ev, buildFoldCtx({ event: ev, lang: 'en' }));
    }
    expect(folded.some((m) => m.kind === 'turn_end')).toBe(true);
  });

  it('negative fail-closed drill rejects malformed CanonicalFrames and missing required metadata', () => {
    // Malformed CanonicalFrame must fail validation loudly
    const badTurnEnd: CanonicalFrame = {
      kind: 'turn.ended',
      turnId: Number.NaN,
      stopReason: 'end_turn',
    };
    expect(validateCanonicalFrame(badTurnEnd).ok).toBe(false);

    // Missing required toolCallId on tool.upsert must fail fail-closed without any unsafe cast
    const badTool: CanonicalFrame = {
      kind: 'tool.upsert',
      mode: 'patch',
      turnId: 1,
      toolCallId: '',
      title: 'Empty id',
      toolKind: 'other',
      status: 'in_progress',
    };
    expect(validateCanonicalFrame(badTool).ok).toBe(false);
  });
});
