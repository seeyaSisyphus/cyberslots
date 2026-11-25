import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { BackgroundLedger } from '../backgroundLedger';
import { QuestionKernelController, TurnLifecycleKernel } from '../ir';
import { SettledTools } from '../toolCard';
import { TurnUsageAccumulator } from '../turnUsage';
import { TurnWatchdog } from '../turnWatchdog';
import { OmpApprovalMode } from './approvalMode';
import { OmpBackgroundJobs } from './ompBackgroundJobs';
import { OmpControlPlane } from './ompControlPlane';
import { OmpSubagentBatch } from './ompSubagentBatch';
import { OmpSubagentCoordinator } from './ompSubagentCoordinator';
import { OmpTurnLifecycle } from './ompTurnLifecycle';
import { decodeOmpTaskToolCardFrame } from './ompWireDecoder';

function setup() {
  const events: EngineEvent[] = [];
  const settledTools = new SettledTools();
  const kernel = new TurnLifecycleKernel({
    sessionId: 'omp-tl-test',
    engine: 'omp',
    emit: (e) => events.push(e),
    toolCardOptions: { getCwd: () => '/tmp/project', settled: settledTools },
  });
  const turnUsage = new TurnUsageAccumulator();
  const bgLedger = new BackgroundLedger({ emit: () => {}, log: () => {} }, { pendingChannel: false });
  const turnWatchdog = new TurnWatchdog(() => 5, () => {}, () => {});
  const approvalMode = new OmpApprovalMode('default', {
    hasActiveTurn: () => false,
    hasSession: () => true,
    isDisposed: () => false,
    emitModes: () => {},
    pendingApprovalIds: () => [],
    approve: () => {},
    respawn: async () => 'default',
    reportError: () => {},
    reportStatus: () => {},
    logError: () => {},
  });

  let coord!: OmpSubagentCoordinator;
  const batch = new OmpSubagentBatch({
    settledTools,
    turnUsage,
    getTurnId: () => 1,
    getActiveTurnId: () => 1,
    isSessionSettled: () => false,
    emitSubagentStream: (k, f) => coord.onSubagentStream(k, f),
    emitSubagentCard: (v, x) => coord.emitSubagentCard(v, x),
    emitSubagentDuration: () => {},
  });
  const background = new OmpBackgroundJobs({
    bgLedger,
    emitFrame: (f) => kernel.applyIntent(f),
    getSpawnGen: () => 1,
    getToolTitle: () => undefined,
    findViewByEngineId: (id) => batch.findViewByEngineId(id),
    getSubagents: () => batch.subagents.values(),
    isAmbiguousId: (id) => batch.ambiguousIds.has(id),
    backfillSubagentResults: (t, at) => batch.backfillSubagentResults(t, at),
    emitSubagentCard: (v, x) => coord.emitSubagentCard(v, x),
    harvestSubagentUsage: () => batch.harvestSubagentUsage(),
  });
  coord = new OmpSubagentCoordinator({
    batch,
    background,
    settledTools,
    getCwd: () => '/tmp/project',
    getTurnId: () => 1,
    getActiveTurnId: () => 1,
    isSessionSettled: () => false,
    requireTransport: () => ({ request: vi.fn().mockResolvedValue({ success: true }) }),
    emitTaskToolCard: (input) => kernel.ingest(decodeOmpTaskToolCardFrame(input)),
  });
  const questionKernel = new QuestionKernelController(
    { flow: 'multi-step-form', settleOpenOnTurnEnd: true, supportsBackNavigation: true, defaultSkipOptionId: 'skip' },
    kernel,
  );
  const controlPlane = new OmpControlPlane({
    kernel,
    applyDecodeResult: (result) => kernel.applyDecodeResult(result),
    questionKernel,
    settleQuestionsOnTurnEnd: (opts) =>
      questionKernel.submit({
        kind: 'question.control',
        op: 'turn-ended',
        reason: opts?.reason ?? 'turn-end',
        ...(opts?.turnId === undefined ? {} : { turnId: opts.turnId }),
        forceSettle: true,
        emitResolved: opts?.emitResolved !== false,
      }),
    turnWatchdog,
    approvalMode,
    getCwd: () => '/tmp/project',
    getUnattended: () => false,
    getHostMcpServers: () => undefined,
    getTurnId: () => 1,
    hasActiveTurn: () => false,
    getTransport: () => undefined,
    requireTransport: () => ({ request: vi.fn().mockResolvedValue({ success: true }) }),
    emitError: (source, message, code) => events.push({ type: 'error', source, message, ...(code ? { code } : {}) }),
    emitQuestionRequest: (req) => kernel.ingest({ kind: 'permission.request', ...req, isQuestion: true }),
  });

  const tl = new OmpTurnLifecycle({
    kernel,
    turnWatchdog,
    turnUsage,
    bgLedger,
    approvalMode,
    background,
    batch,
    subagentCoord: coord,
    controlPlane,
    getCwd: () => '/tmp/project',
    getLastUsageUsed: () => undefined,
    getEffectiveContextWindow: () => undefined,
    requireTransport: () => ({ request: vi.fn().mockResolvedValue({ success: true }) }),
    emitError: (source, message, code, status, transient, retry) =>
      events.push({
        type: 'error',
        source,
        message,
        ...(code ? { code } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(transient !== undefined ? { transient } : {}),
        ...(retry?.text ? { retryText: retry.text } : {}),
      }),
    refreshContextUsage: async () => undefined,
  });

  return { tl, kernel, events, bgLedger };
}

describe('OmpTurnLifecycle', () => {
  it('opens turn, promotes narration blocks, and settles with idle status', () => {
    const { tl, events } = setup();
    const id = tl.openTurn(true);
    expect(id).toBe(1);
    tl.onMessageEnd({
      type: 'message_end',
      messageId: 'm1',
      message: {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'narration reply', narration: true }],
      },
    });
    expect(events).toContainEqual({ type: 'thinking.promote', turnId: 1, text: 'narration reply', messageId: 'm1' });

    tl.settleTurn('end_turn', { backgroundPending: false });
    expect(events.some((e) => e.type === 'turn.ended' && e.turnId === 1 && e.stopReason === 'end_turn')).toBe(true);
    expect(events.at(-1)).toEqual({ type: 'session.status', status: 'idle' });
  });

  it('tracks auto retry lifecycle and recovers cleanly', () => {
    const { tl, events } = setup();
    tl.openTurn(false);
    tl.onAutoRetryStart({ type: 'auto_retry_start', errorId: 42, attempt: 1, maxAttempts: 3, delayMs: 500 });
    tl.onAutoRetryEnd({ type: 'auto_retry_end', attempt: 1, success: true });
    expect(events.some((e) => e.type === 'turn.retry.scheduled' && e.retryId === 'omp-retry-42')).toBe(true);
    expect(events.some((e) => e.type === 'turn.retry.recovered' && e.retryId === 'omp-retry-42')).toBe(true);
  });

  it('routes prompt settlement through TurnLifecycleKernel and isolates stale epochs', async () => {
    const { tl, kernel, events } = setup();
    const pending = tl.beginPrompt('p-1');
    expect(kernel.key()).toEqual({ sessionId: 'omp-tl-test', adapterEpoch: 1 });
    expect(kernel.state()).toBe('running');

    const waitPromise = tl.waitPromptSettled(pending);
    tl.settleTurn('end_turn', { backgroundPending: false });
    await expect(waitPromise).resolves.toBeUndefined();
    expect(kernel.state()).toBe('idle');

    // Advancing epoch isolates any in-flight prompt opened in the previous epoch.
    const stale = tl.beginPrompt('p-2');
    const staleWait = tl.waitPromptSettled(stale);
    expect(kernel.advanceEpoch()).toBe(2);
    await expect(staleWait).rejects.toThrow('adapter-epoch-advanced');
    // Previous epoch turn.ended emitted only once (no duplicate on stale rejection).
    expect(events.filter((e) => e.type === 'turn.ended')).toHaveLength(1);
  });
});
