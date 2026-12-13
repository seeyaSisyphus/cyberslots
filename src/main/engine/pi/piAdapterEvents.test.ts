import { describe, expect, it, vi } from 'vitest';
import type { EngineEvent } from '@shared/types';
import {
  CompactionKernelController,
  DEFAULT_QUESTION_KERNEL_PROFILE,
  DialectCensusTracker,
  QuestionKernelController,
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
  const questions = new QuestionFlowController<never>({ questionKernel: new QuestionKernelController() });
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
    applyDecodeResult: (result) => kernel.applyDecodeResult(result),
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

  it('注入 K6：extension_ui_request 落在同一本账，已 settled 的 id 重放不出卡/不进 awaiting', () => {
    const kernel = new QuestionKernelController(DEFAULT_QUESTION_KERNEL_PROFILE);
    const questions = new QuestionFlowController<never>({
      questionKernel: kernel,
    });
    const h = createHost({ questions });
    h.turnSettlement.submit({ kind: 'turn.settlement', op: 'prompt-dispatched', emitFrames: false });
    const request = { type: 'extension_ui_request' as const, id: 'ui-k6', method: 'input' as const, title: 'Name?' };
    handlePiFrame(h.host, request);
    expect(kernel.getQuestion('ui-k6')?.status).toBe('pending');
    expect(h.events.filter((e) => e.type === 'permission.request')).toHaveLength(1);
    expect(h.events.filter((e) => e.type === 'session.status' && e.status === 'awaiting')).toHaveLength(1);

    // 作答路径会先删本地 pending，再由 K6 收卡。
    h.pendingUi.delete('ui-k6');
    questions.settle('ui-k6', 'answered', { emitResolved: false });
    expect(kernel.getQuestion('ui-k6')?.status).toBe('settled');

    // 服务端重放同一 id：K6 保留原结论，绝不再出卡 / 切回 awaiting。
    handlePiFrame(h.host, request);
    expect(kernel.getQuestion('ui-k6')?.status).toBe('settled');
    expect(h.events.filter((e) => e.type === 'permission.request')).toHaveLength(1);
    expect(h.events.filter((e) => e.type === 'session.status' && e.status === 'awaiting')).toHaveLength(1);
  });

  it('出卡点只在 opened.reopened=true 时带 reopen；普通 requested 省略该键', () => {
    const plain = createHost();
    plain.turnSettlement.submit({ kind: 'turn.settlement', op: 'prompt-dispatched', emitFrames: false });
    handlePiFrame(plain.host, { type: 'extension_ui_request', id: 'ui-plain', method: 'input', title: 'Name?' });
    const plainReq = plain.events.find((e) => e.type === 'permission.request');
    expect(plainReq).toBeDefined();
    expect(plainReq !== undefined && 'reopen' in plainReq).toBe(false);

    const questions = new QuestionFlowController<never>({ questionKernel: new QuestionKernelController() });
    vi.spyOn(questions, 'openQuestion').mockReturnValue({
      requestId: 'ui-reopen',
      status: 'pending',
      multi: false,
      options: [],
      openedAt: 1,
      background: false,
      blocking: true,
      persistence: 'turn',
      reopened: true,
    });
    const h = createHost({ questions });
    h.turnSettlement.submit({ kind: 'turn.settlement', op: 'prompt-dispatched', emitFrames: false });
    handlePiFrame(h.host, { type: 'extension_ui_request', id: 'ui-reopen', method: 'input', title: 'Name?' });
    expect(h.events.find((e) => e.type === 'permission.request')).toMatchObject({
      requestId: 'ui-reopen',
      reopen: true,
    });
  });

  it('accumulates per-call durationMs, deduplicates responseId replays, ignores toolResult duration, and credits 0-token abort duration', () => {
    const h = createHost();
    h.turnSettlement.submit({ kind: 'turn.settlement', op: 'prompt-dispatched', emitFrames: false });

    // Assistant step 1
    handlePiFrame(h.host, {
      type: 'message_end',
      message: {
        role: 'assistant',
        responseId: 'pi-r1',
        durationMs: 1_100,
        usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 0 },
        content: [{ type: 'text', text: 'step1' }],
      },
    });

    // Duplicate replay with same responseId
    handlePiFrame(h.host, {
      type: 'message_end',
      message: {
        role: 'assistant',
        responseId: 'pi-r1',
        durationMs: 1_100,
        usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 0 },
        content: [{ type: 'text', text: 'step1' }],
      },
    });

    // toolResult message_end with durationMs MUST be ignored
    handlePiFrame(h.host, {
      type: 'message_end',
      message: {
        role: 'toolResult',
        durationMs: 500,
        timestamp: 123456,
      },
    });

    // Zero-token aborted assistant message_end with durationMs > 0 credits mainGenMs without inflating apiCalls
    handlePiFrame(h.host, {
      type: 'message_end',
      message: {
        role: 'assistant',
        responseId: 'pi-abort',
        stopReason: 'aborted',
        durationMs: 400,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        content: [],
      },
    });

    const finished = h.host.turnUsage.finish();
    expect(finished).toMatchObject({
      inputTokens: 110,
      outputTokens: 20,
      cachedInputTokens: 10,
      apiCalls: 1,
      mainGenMs: 1_500,
      genMs: 1_500,
    });
  });

  it('auto_retry_start 硬配额剥离 turn.retry.scheduled 避免集中总闸重复触发 abortEngineRetry', () => {
    const abortEngineRetry = vi.fn();
    const h = createHost({ abortEngineRetry });
    h.turnSettlement.submit({ kind: 'turn.settlement', op: 'prompt-dispatched', emitFrames: false });
    handlePiFrame(h.host, {
      type: 'auto_retry_start',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 2_000,
      errorMessage: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
    });
    expect(h.events.some((e) => e.type === 'turn.retry.scheduled')).toBe(false);
    expect(abortEngineRetry).toHaveBeenCalledTimes(1);

    // P2-1: 回合非活跃（settled 后迟到帧）时不再覆写 turnError，也不再触发 abortEngineRetry
    h.turnSettlement.submit({ kind: 'turn.settlement', op: 'turn-finished', stopReason: 'error', emitIdle: false });
    h.host.setTurnError(undefined);
    handlePiFrame(h.host, {
      type: 'auto_retry_start',
      attempt: 2,
      maxAttempts: 3,
      delayMs: 4_000,
      errorMessage: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
    });
    expect(abortEngineRetry).toHaveBeenCalledTimes(1);
    expect(h.host.getTurnError()).toBeUndefined();
  });
});
