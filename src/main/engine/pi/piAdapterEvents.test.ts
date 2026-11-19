import { describe, expect, it, vi } from 'vitest';
import type { EngineEvent } from '@shared/types';
import {
  CompactionKernelController,
  DialectCensusTracker,
  RetryKernelController,
  TurnLifecycleKernel,
  TurnSettlementController,
} from '../ir';
import { QuestionFlowController } from '../lifecycle/questionFlowController';
import { TurnUsageAccumulator } from '../turnUsage';
import { TurnWatchdog } from '../turnWatchdog';
import {
  handlePiFrame,
  type PiEventHost,
  type PiPendingUi,
  type PiStreamBuffer,
  type PiTurnErrorState,
} from './piAdapterEvents';
import type { PiThinkingLevel } from './piProtocol';

function createHost(overrides: Partial<PiEventHost> = {}) {
  const events: EngineEvent[] = [];
  const kernel = new TurnLifecycleKernel({
    sessionId: 'pi:test',
    engine: 'pi',
    emit: (ev) => events.push(ev),
  });
  const turnSettlement = new TurnSettlementController(
    {
      quietWindowMs: 2_000,
      selfResumedQuietMs: 0,
      noOpVerifyMs: 45_000,
      supportsSpontaneousTurns: true,
      spontaneousStopReason: 'background',
      continuationFlagMode: 'spontaneous',
      supportsNoOpReplayGuard: false,
      watchdogKillStopReason: 'error',
      settleOpenQuestionsOnTurnEnd: false,
      spontaneousShowStats: false,
      keepDurationKey: true,
      keepUsageKey: true,
    },
    kernel,
  );
  const turnWatchdog = new TurnWatchdog(() => 30, vi.fn(), vi.fn());
  const compaction = new CompactionKernelController(
    {
      mode: 'control-rpc',
      autoTriggersSpontaneousTurn: false,
      noopMeansCancel: true,
      requiresProjectionRefreshAfter: false,
      emitsCard: false,
    },
    kernel,
  );
  const retryKernel = new RetryKernelController(
    {
      ownership: 'engine-frames',
      maxEngineAttempts: 3,
      supportsCancelRetry: true,
      retryableStopReasons: ['error'],
      emitsRetryFrames: true,
      noticeMode: 'none',
      settleOpenOnTurnEnd: false,
      defaultMaxAttempts: 3,
      requireActiveOnEnd: false,
      emitsCancelOnAbort: false,
    },
    kernel,
  );
  const questions = new QuestionFlowController<never>();
  const pendingUi = new Map<string, PiPendingUi>();
  const toolArgs = new Map<string, Record<string, unknown>>();
  const toolProgressAt = new Map<string, number>();
  const stream: PiStreamBuffer = { text: '', thinking: '', usage: undefined, repairNoticed: false };
  let turnError: PiTurnErrorState | undefined;
  let thinkingLevel: PiThinkingLevel = 'off';
  let contextUsed = 0;
  let sessionCostUsd = 0;
  let disposed = false;

  const host: PiEventHost = {
    isDisposed: () => disposed,
    kernel,
    dialectCensus: new DialectCensusTracker('pi'),
    turnWatchdog,
    compaction,
    retryKernel,
    turnSettlement,
    turnUsage: new TurnUsageAccumulator(),
    questions,
    pendingUi,
    toolArgs,
    toolProgressAt,
    stream,
    getTurnId: () => turnSettlement.turnId,
    isTurnActive: () => turnSettlement.isTurnActive(),
    isTurnCancelRequested: () => turnSettlement.isCancelRequested(),
    isSpontaneous: () => turnSettlement.isSpontaneous(),
    isCompactInFlight: () => false,
    getTurnError: () => turnError,
    setTurnError: (err) => {
      turnError = err;
    },
    getModelSlug: () => 'anthropic/claude-sonnet-4',
    setThinkingLevelAndEmit: (level) => {
      thinkingLevel = level;
    },
    getContextUsed: () => contextUsed,
    setContextUsed: (used) => {
      contextUsed = used;
    },
    getContextMax: () => 200_000,
    getSessionCostUsd: () => sessionCostUsd,
    addSessionCostUsd: (delta) => {
      sessionCostUsd += delta;
    },
    pauseWatchdog: () => turnWatchdog.pause(),
    resumeWatchdog: () => turnWatchdog.resume(),
    clearRetryTimer: vi.fn(),
    scheduleRetryResume: vi.fn(),
    ensureSpontaneousTurn: () => {
      if (!turnSettlement.isTurnActive()) {
        turnSettlement.submit({ kind: 'turn.settlement', op: 'spontaneous-started', origin: 'background' });
      }
    },
    settleCurrentTurn: vi.fn(),
    refreshSessionStats: vi.fn(),
    syncPersistedSessionFile: vi.fn(),
    onSteerBoundary: vi.fn(),
    ...overrides,
  };

  return {
    host,
    events,
    turnSettlement,
    turnWatchdog,
    pendingUi,
    stream,
    setDisposed: (v: boolean) => {
      disposed = v;
    },
    getThinkingLevel: () => thinkingLevel,
  };
}

describe('piAdapterEvents', () => {
  it('disposed 后丢弃迟到帧', () => {
    const h = createHost();
    h.turnSettlement.submit({ kind: 'turn.settlement', op: 'prompt-dispatched', emitFrames: false });
    h.setDisposed(true);
    handlePiFrame(h.host, {
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'late' },
    });
    expect(h.events).toEqual([]);
  });

  it('text_end 非前缀不一致时不拼接错字且只提示一次', () => {
    const h = createHost();
    h.turnSettlement.submit({ kind: 'turn.settlement', op: 'prompt-dispatched', emitFrames: false });
    handlePiFrame(h.host, {
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'abc' },
    });
    handlePiFrame(h.host, {
      type: 'message_update',
      assistantMessageEvent: { type: 'text_end', content: 'xyz123' },
    });
    expect(h.stream.text).toBe('xyz123');
    expect(h.events.filter((e) => e.type === 'text.delta')).toHaveLength(1);
    expect(h.events.filter((e) => e.type === 'system.notice')).toHaveLength(1);
  });

  it('extension_ui_request 超时后自动跳过结算并恢复看门狗', () => {
    vi.useFakeTimers();
    try {
      const h = createHost();
      const pauseSpy = vi.spyOn(h.turnWatchdog, 'pause');
      const resumeSpy = vi.spyOn(h.turnWatchdog, 'resume');
      h.turnSettlement.submit({ kind: 'turn.settlement', op: 'prompt-dispatched', emitFrames: false });
      h.turnWatchdog.arm();
      handlePiFrame(h.host, {
        type: 'extension_ui_request',
        id: 'ui-t',
        method: 'confirm',
        title: 'Proceed?',
        timeout: 500,
      });
      expect(h.pendingUi.has('ui-t')).toBe(true);
      expect(pauseSpy).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(500);
      expect(h.pendingUi.has('ui-t')).toBe(false);
      expect(resumeSpy).toHaveBeenCalledTimes(1);
      expect(h.events.some((e) => e.type === 'permission.resolved' && e.requestId === 'ui-t')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
