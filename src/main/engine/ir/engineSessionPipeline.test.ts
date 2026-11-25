import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import type { EngineEvent } from '@shared/types';
import {
  DEFAULT_COMPACTION_KERNEL_PROFILE,
  DEFAULT_QUESTION_KERNEL_PROFILE,
  DEFAULT_RETRY_KERNEL_PROFILE,
  DEFAULT_SUBAGENT_CARD_KERNEL_PROFILE,
  DEFAULT_USAGE_KERNEL_PROFILE,
  EngineSessionPipeline,
  TurnLifecycleKernel,
  createLegacyKernelModes,
  defineProtocolProfile,
  decodeResult,
  type ProtocolProfile,
} from './index';

function makeProfile(overrides?: Partial<ProtocolProfile>): ProtocolProfile {
  return defineProtocolProfile({
    kernels: createLegacyKernelModes({
      background: 'authoritative',
      turnSettlement: 'authoritative',
      usage: 'authoritative',
      compaction: 'authoritative',
      retry: 'authoritative',
      question: 'authoritative',
      subagentCard: 'authoritative',
    }),
    background: {
      keyed: true,
      pendingChannel: true,
      pendingTtlMs: 5_000,
      retiredMax: 16,
      underflowPolicy: 'compensate',
      exemptTaskKinds: ['task'],
      survivableAcrossTurnKinds: ['task'],
    },
    turnSettlement: {
      quietWindowMs: 120,
      selfResumedQuietMs: 80,
      noOpVerifyMs: 400,
      supportsSpontaneousTurns: true,
      spontaneousStopReason: 'background',
      continuationFlagMode: 'spontaneous',
      supportsNoOpReplayGuard: true,
      watchdogKillStopReason: 'cancelled',
      settleOpenQuestionsOnTurnEnd: true,
    },
    usage: {
      ...DEFAULT_USAGE_KERNEL_PROFILE,
      accountingSource: 'delta',
    },
    compaction: {
      ...DEFAULT_COMPACTION_KERNEL_PROFILE,
      mode: 'control-rpc',
    },
    retry: {
      ...DEFAULT_RETRY_KERNEL_PROFILE,
    },
    question: {
      ...DEFAULT_QUESTION_KERNEL_PROFILE,
      settleOpenOnTurnEnd: true,
    },
    subagentCard: {
      ...DEFAULT_SUBAGENT_CARD_KERNEL_PROFILE,
    },
    versionOverrides: [
      {
        range: '>=2.0.0',
        patch: {
          turnSettlement: { quietWindowMs: 250 },
        },
      },
    ],
    ...overrides,
  });
}

describe('TurnLifecycleKernel multi-slot isolation & EngineSessionPipeline (P3.1)', () => {
  it('isolates concurrent foreground, spontaneous-bg, and compact slots and blocks settled-slot hijacking (BP-ENG-020)', async () => {
    const events: EngineEvent[] = [];
    const anomalies: string[] = [];
    const kernel = new TurnLifecycleKernel({
      sessionId: 's-multi',
      engine: 'codex',
      emit: (e) => events.push(e),
      onLifecycleAnomaly: (detail) => anomalies.push(detail),
    });

    const fg = kernel.beginPrompt({ kind: 'foreground', engineTurnId: 'eng-fg-1' });
    const bg = kernel.beginPrompt({ kind: 'spontaneous-bg', engineTurnId: 'eng-bg-1' });
    const cmp = kernel.beginPrompt({ kind: 'compact' });

    expect(kernel.openSlots().map((s) => s.kind)).toEqual([
      'foreground',
      'spontaneous-bg',
      'compact',
    ]);
    expect(kernel.slotForEngineTurnId('eng-fg-1')?.localTurnId).toBe(1);
    expect(kernel.slotForEngineTurnId('eng-bg-1')?.localTurnId).toBe(2);
    expect(kernel.bindEngineTurnId(3, 'eng-cmp-1')).toBe(true);

    // Settling bg + compact does NOT prematurely end foreground or flip session to idle
    bg.settle('background');
    cmp.settle('end_turn');
    await expect(bg.whenSettled()).resolves.toMatchObject({ status: 'turnSettled', turnId: 2, stopReason: 'background' });
    await expect(cmp.whenSettled()).resolves.toMatchObject({ status: 'turnSettled', turnId: 3 });
    expect(kernel.state()).toBe('running');
    expect(kernel.hasOpenTurn()).toBe(true);
    expect(kernel.openSlots().map((s) => s.localTurnId)).toEqual([1]);

    // Late frames targeting settled bg slot 2 MUST be locked out without disturbing foreground slot 1
    kernel.ingest({ kind: 'text.delta', turnId: 2, text: 'late hijack' });
    kernel.ingest({ kind: 'turn.started', turnId: 2, origin: 'background' });
    expect(kernel.bindEngineTurnId(2, 'eng-bg-reopen')).toBe(false);
    expect(anomalies).toContain('late-frame-on-settled-slot:text.delta:2');
    expect(anomalies).toContain('locked-slot-reopen:2');
    expect(anomalies).toContain('locked-slot-bind:2:eng-bg-reopen');
    expect(events.some((e) => e.type === 'text.delta' && e.turnId === 2)).toBe(false);
    expect(kernel.state()).toBe('running');

    // Now settle foreground slot 1 -> session becomes idle
    fg.settle('end_turn');
    await expect(fg.whenSettled()).resolves.toMatchObject({ status: 'turnSettled', turnId: 1, stopReason: 'end_turn' });
    expect(kernel.state()).toBe('idle');
    expect(kernel.openSlots()).toEqual([]);
  });

  it('keeps backward compatibility when a new foreground beginPrompt supersedes an unresolved foreground turn without killing concurrent bg slot', async () => {
    const events: EngineEvent[] = [];
    const kernel = new TurnLifecycleKernel({
      sessionId: 's-compat',
      engine: 'kimi',
      emit: (e) => events.push(e),
    });

    const fg1 = kernel.beginPrompt();
    const bg = kernel.beginPrompt({ kind: 'spontaneous-bg' });
    const fg2 = kernel.beginPrompt();

    await expect(fg1.whenSettled()).resolves.toMatchObject({
      status: 'commandRejected',
      reason: 'superseded-by-new-prompt',
    });
    expect(kernel.openSlots().map((s) => s.localTurnId)).toEqual([1, 2, 3]);

    bg.settle('background');
    fg1.settle('cancelled');
    fg2.settle('end_turn');
    expect(kernel.state()).toBe('idle');
  });

  it('resolves ProtocolProfile versionOverrides and drives K1-K7 inside EngineSessionPipeline cleanly', () => {
    const events: EngineEvent[] = [];
    let now = 1_000;
    const timers = new Map<number, () => void>();
    let timerId = 0;

    const pipeline = new EngineSessionPipeline({
      engine: 'codex',
      sessionId: 's-pipe',
      profile: makeProfile(),
      engineVersion: '2.1.0',
      emit: (e) => events.push(e),
      clock: {
        now: () => now,
        setTimeout: (fn) => {
          const id = ++timerId;
          timers.set(id, fn);
          return id;
        },
        clearTimeout: (handle) => {
          timers.delete(handle as number);
        },
      },
    });

    expect(pipeline.profile.turnSettlement.quietWindowMs).toBe(250);

    // K1 background dispatch & snapshot reconcile
    pipeline.submitBackground({
      kind: 'bg.evidence.ext',
      op: 'dispatched-with-opts',
      key: 'job-1',
      taskKind: 'subagent',
      title: 'researcher',
    });
    expect(pipeline.backgroundState().aliveCount).toBe(1);
    pipeline.reconcileSnapshot([{ key: 'job-1', kind: 'subagent', status: 'completed', title: 'researcher' }]);
    expect(pipeline.backgroundState().aliveCount).toBe(0);
    expect(events.some((e) => e.type === 'background.status')).toBe(true);

    // K6 question requested + auto-settle on turn.ended via applyDecodeResult
    pipeline.question.submit({
      kind: 'question.signal',
      phase: 'requested',
      requestId: 'q-1',
      turnId: 1,
      header: 'Confirm?',
      options: [{ optionId: 'yes', name: 'Yes' }],
    });
    expect(pipeline.question.pendingCount()).toBe(1);

    pipeline.applyDecodeResult(
      decodeResult([
        { kind: 'turn.started', turnId: 1 },
        { kind: 'text.delta', turnId: 1, text: 'hello' },
        { kind: 'turn.ended', turnId: 1, stopReason: 'end_turn' },
      ]),
    );
    expect(pipeline.question.pendingCount()).toBe(0);

    // Clean disposal cancels pending background timers and closes kernel
    pipeline.dispose();
    expect(pipeline.isDisposed()).toBe(true);
    expect(timers.size).toBe(0);
  });

  it('derives normal turn-end settle/emit from profile.question, forces abort/dispose, and never duplicates frames', () => {
    const events: EngineEvent[] = [];
    const quietProfile = makeProfile({
      question: {
        ...DEFAULT_QUESTION_KERNEL_PROFILE,
        settleOpenOnTurnEnd: false,
        emitResolvedOnSettleOpen: false,
      },
    });
    const pipeline = new EngineSessionPipeline({
      engine: 'codex',
      sessionId: 's-question-profile-defaults',
      profile: quietProfile,
      emit: (event) => events.push(event),
    });
    pipeline.question.submit({
      kind: 'question.signal',
      phase: 'requested',
      requestId: 'q-quiet',
      turnId: 1,
      header: 'quiet',
      options: [],
    });
    pipeline.applyDecodeResult(
      decodeResult([
        { kind: 'turn.started', turnId: 1 },
        { kind: 'turn.ended', turnId: 1, stopReason: 'end_turn' },
      ]),
    );
    expect(pipeline.question.pendingCount()).toBe(1);
    expect(events.some((event) => event.type === 'permission.resolved')).toBe(false);

    // abort 始终强制：profile 关闭也要收口，且重复 settle 不重复帧。
    pipeline.settleQuestionsOnTurnEnd({ reason: 'cancel' });
    pipeline.settleQuestionsOnTurnEnd({ reason: 'cancel' });
    expect(pipeline.question.pendingCount()).toBe(0);
    expect(events.filter((event) => event.type === 'permission.resolved')).toHaveLength(1);
    pipeline.dispose();
  });

  it('background turn end settles turn cards, keeps session cards, and emits one bare resolved', () => {
    const events: EngineEvent[] = [];
    const pipeline = new EngineSessionPipeline({
      engine: 'codex',
      sessionId: 's-question-background-end',
      profile: makeProfile({
        question: {
          ...DEFAULT_QUESTION_KERNEL_PROFILE,
          settleOpenOnTurnEnd: true,
          emitResolvedOnSettleOpen: true,
        },
      }),
      emit: (event) => events.push(event),
    });
    pipeline.question.submit({
      kind: 'question.signal',
      phase: 'requested',
      requestId: 'q-turn',
      turnId: 1,
      header: 'turn',
      options: [],
    });
    pipeline.question.submit({
      kind: 'question.signal',
      phase: 'requested',
      requestId: 'q-bg',
      turnId: 1,
      background: true,
      header: 'bg',
      options: [],
    });
    pipeline.applyDecodeResult(
      decodeResult([
        { kind: 'turn.started', turnId: 1 },
        { kind: 'turn.ended', turnId: 1, stopReason: 'background' },
      ]),
    );
    expect(pipeline.question.getQuestion('q-turn')?.status).toBe('settled');
    expect(pipeline.question.getQuestion('q-bg')?.status).toBe('pending');
    const resolved = events.filter(
      (event): event is Extract<EngineEvent, { type: 'permission.resolved' }> =>
        event.type === 'permission.resolved',
    );
    expect(resolved).toEqual([{ type: 'permission.resolved', requestId: 'q-turn' }]);
    pipeline.dispose();
  });

  it('forwards settleOpenTurn: false to settlement.submit on dispose', () => {
    const events: EngineEvent[] = [];
    const pipeline = new EngineSessionPipeline({
      engine: 'codex',
      sessionId: 's-pipe-no-settle',
      profile: makeProfile(),
      emit: (e) => events.push(e),
    });

    pipeline.settlement.submit({ kind: 'turn.settlement', op: 'prompt-dispatched', turnId: 1, origin: 'user', atMs: 1_000 });
    events.length = 0;

    pipeline.dispose({ settleOpenTurn: false });
    expect(pipeline.isDisposed()).toBe(true);
    expect(events.some((e) => e.type === 'turn.ended')).toBe(false);
  });
});
