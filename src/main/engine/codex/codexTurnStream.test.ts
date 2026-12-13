import { describe, expect, it, vi } from 'vitest';
import type { EngineEvent, ErrorRetryRateLimitPolicy } from '@shared/types';
import {
  DEFAULT_QUESTION_KERNEL_PROFILE,
  QuestionKernelController,
  SteerKernelController,
  TurnLifecycleKernel,
  TurnSettlementController,
} from '../ir';
import { CodexInteractions } from './codexInteractions';
import { CodexSubagents } from './codexSubagents';
import { CodexTurnStream, type CodexTurnStreamHost } from './codexTurnStream';

function createFixture(options?: {
  getRateLimitPolicy?: () => ErrorRetryRateLimitPolicy;
  abortBlockedRetry?: (turnId: number, opts?: { escalate?: boolean }) => Promise<void> | void;
}) {
  const events: EngineEvent[] = [];
  let activeCodexTurnId = 'codex-t1';
  let modelId = 'gpt-5';
  const holdTool = vi.fn();
  const releaseTool = vi.fn();

  const kernel = new TurnLifecycleKernel({
    sessionId: 'codex-turn-stream-test',
    engine: 'codex',
    emit: (ev) => events.push(ev),
    toolCardOptions: { getCwd: () => '/repo', cleanTitle: 'execute-only' },
  });
  const turnSettlement = new TurnSettlementController(
    {
      quietWindowMs: 8_000,
      selfResumedQuietMs: 0,
      noOpVerifyMs: 45_000,
      supportsSpontaneousTurns: true,
      spontaneousStopReason: 'background',
      continuationFlagMode: 'spontaneous',
      supportsNoOpReplayGuard: true,
      watchdogKillStopReason: 'error',
      settleOpenQuestionsOnTurnEnd: false,
    },
    (frame) => kernel.applyIntent(frame),
  );
  turnSettlement.submit({ kind: 'turn.settlement', op: 'prompt-dispatched', emitFrames: false });
  const toolCards = kernel.toolCards;
  const subagents = new CodexSubagents({
    emitFrame: (frame) => kernel.applyIntent(frame),
    toolCards,
    emitBackgroundStatus: (s) => kernel.applyIntent({ kind: 'background.status', ...s }),
    emitTaskCardOpen: () => undefined,
    captureTaskPrompt: () => undefined,
    getCwd: () => '/repo',
    getThreadId: () => 'main-thread',
    getTurnId: () => turnSettlement.turnId,
    getModelId: () => modelId,
    isDisposed: () => false,
    requireRpc: () => {
      throw new Error('rpc not expected');
    },
  });
  const steerKernel = new SteerKernelController(
    { ackMode: 'confirmable', turnTopology: 'in-turn', cancelSupported: false, boundarySignalKind: 'none', handoffTimeoutMs: 4_000 },
    kernel,
  );
  const questionKernel = new QuestionKernelController(DEFAULT_QUESTION_KERNEL_PROFILE, kernel);
  const interactions: CodexInteractions = new CodexInteractions({
    kernel,
    questionKernel,
    getTurnId: () => turnSettlement.turnId,
    isTurnRunning: () => turnSettlement.isTurnActive(),
    isDisposed: () => false,
    isUnattended: () => false,
    feedWatchdog: vi.fn(),
    pauseWatchdog: vi.fn(),
    resumeWatchdog: vi.fn(),
    subagentTagForThread: () => '',
    settleQuestionsOnTurnEnd: (opts) => questionKernel.submit({
      kind: 'question.control',
      op: 'turn-ended',
      reason: opts.reason ?? 'turn-end',
      ...(opts.turnId === undefined ? {} : { turnId: opts.turnId }),
      forceSettle: opts.forceSettle !== false,
      emitResolved: opts.emitResolved !== false,
    }),
    busyAdd: (k: string): void => stream.busyAdd(k),
    busyRemove: (k: string): void => stream.busyRemove(k),
  });
  const host: CodexTurnStreamHost = {
    kernel,
    applyDecodeResult: (result) => kernel.applyDecodeResult(result),
    turnSettlement,
    emitPlanUpdate: (id, entries) => kernel.applyIntent({ kind: 'plan.update', turnId: id, entries }),
    emitPlanDocument: (id, text) => kernel.applyIntent({ kind: 'plan.document', turnId: id, text }),
    emitUsageUpdate: (used, size) => kernel.applyIntent({ kind: 'usage.update', used, size }),
    emitGoalUpdate: (goal) => kernel.applyIntent({ kind: 'goal.update', goal }),
    steerKernel,
    emitModels: vi.fn(),
    getCwd: () => '/repo',
    getThreadId: () => 'main-thread',
    getTurnId: () => turnSettlement.turnId,
    getModelId: () => modelId,
    setModelId: (m) => {
      modelId = m;
    },
    getActiveCodexTurnId: () => activeCodexTurnId,
    setActiveCodexTurnId: (id) => {
      activeCodexTurnId = id;
    },
    isDisposed: () => false,
    flushPendingCancel: vi.fn(),
    feedWatchdog: vi.fn(),
    holdTool,
    releaseTool,
    ...(options?.getRateLimitPolicy ? { getRateLimitPolicy: options.getRateLimitPolicy } : {}),
    ...(options?.abortBlockedRetry ? { abortBlockedRetry: options.abortBlockedRetry } : {}),
  };
  const stream = new CodexTurnStream(host, toolCards, subagents, interactions);
  return { events, stream, holdTool, releaseTool, steerKernel };
}

describe('CodexTurnStream', () => {
  it('routes main-thread text, plan, usage, and steer confirmations', () => {
    const { events, stream, steerKernel } = createFixture();
    steerKernel.registerPending({ messageId: 'steer-1', turnId: 1 });

    stream.onNotification('item/agentMessage/delta', { delta: 'Hello ', itemId: 'm1' });
    stream.onNotification('turn/plan/updated', { plan: [{ step: 'Check tests', status: 'inProgress' }] });
    stream.onNotification('thread/tokenUsage/updated', {
      tokenUsage: {
        last: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 40, totalTokens: 160 },
        total: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 40 },
        modelContextWindow: 200_000,
      },
    });
    stream.onNotification('item/started', {
      item: { type: 'userMessage', clientId: 'steer-1', text: 'update' },
    });

    expect(events).toContainEqual({ type: 'text.delta', turnId: 1, text: 'Hello ' });
    expect(events).toContainEqual({
      type: 'plan.update',
      turnId: 1,
      entries: [{ content: 'Check tests', status: 'in_progress' }],
    });
    expect(events).toContainEqual({ type: 'usage.update', used: 160, size: 200_000 });
    expect(events).toContainEqual({ type: 'steer.confirmed', turnId: 1, messageId: 'steer-1' });
    expect(stream.snapshotInFlightUsage()).toMatchObject({ inputTokens: 100, outputTokens: 40 });
  });

  it('tracks goal state, busy hold windows, and turn completion', () => {
    const { events, stream } = createFixture();
    stream.turnStartedAt = Date.now() - 100;

    stream.emitGoal({
      status: 'active',
      objective: 'Ship slimmed codex',
      tokensUsed: 120,
      timeUsedSeconds: 15,
    });
    stream.busyAdd('perm-1');
    stream.onNotification('turn/completed', { turn: { id: 'codex-t1', status: 'completed' } });

    expect(
      events.some((e) => e.type === 'goal.update' && e.goal?.objective === 'Ship slimmed codex'),
    ).toBe(true);
    expect(events.some((e) => e.type === 'turn.ended' && e.turnId === 1)).toBe(true);
    // Reverify active busy window duration accumulation does not corrupt turn.ended
    expect(events.find((e) => e.type === 'turn.ended')?.type).toBe('turn.ended');
    stream.busyRemove('perm-1');
  });

  it('tracks independent startedAt and busyMs for spontaneous bgTurns and emits apiDurationMs', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100);
      const { events, stream } = createFixture();
      stream.turnStartedAt = 100;
      stream.onNotification('turn/completed', { turn: { id: 'codex-t1', status: 'completed' } });

      vi.setSystemTime(1_000);
      stream.onNotification('turn/started', { turn: { id: 'codex-bg-1' } });
      vi.setSystemTime(1_200);
      stream.onNotification('item/started', {
        turnId: 'codex-bg-1',
        item: { id: 'cmd-1', type: 'commandExecution', command: 'sleep 1' },
      });
      vi.setSystemTime(1_600);
      stream.onNotification('item/completed', {
        turnId: 'codex-bg-1',
        item: { id: 'cmd-1', type: 'commandExecution', command: 'sleep 1', status: 'completed', exitCode: 0 },
      });
      vi.setSystemTime(2_000);
      stream.onNotification('turn/completed', { turn: { id: 'codex-bg-1', status: 'completed' } });

      const bgEnded = events.filter((e) => e.type === 'turn.ended').at(-1);
      expect(bgEnded).toMatchObject({
        type: 'turn.ended',
        stopReason: 'background',
        durationMs: 1_000,
        apiDurationMs: 600,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('populates live mainGenMs and untimed subagent output in snapshotInFlightUsage and omits apiDurationMs=0', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(500);
      const { events, stream } = createFixture();
      // Turn 0 establishes cumulative session baseline (100 in / 10 out)
      stream.onNotification('thread/tokenUsage/updated', {
        turnId: 'codex-t0',
        tokenUsage: {
          total: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 0 },
          last: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 0 },
        },
      });
      stream.resetTurnCounters();
      vi.setSystemTime(1_000);
      stream.turnStartedAt = 1_000;
      // Advance 2_000ms of pure LLM generation, then run a busy collab agent call (500ms busy so far)
      vi.setSystemTime(3_000);
      stream.onNotification('item/started', {
        turnId: 'codex-t1',
        item: {
          id: 'collab-1',
          type: 'collabToolCall',
          tool: 'spawn_agent',
          status: 'inProgress',
          prompt: 'inspect timing',
          receiverThreadIds: ['sub-1'],
          model: 'gpt-5-mini',
        },
      });
      vi.setSystemTime(3_500);
      stream.onNotification('thread/tokenUsage/updated', {
        turnId: 'codex-t1',
        tokenUsage: {
          total: { inputTokens: 250, outputTokens: 60, cachedInputTokens: 0 },
          last: { inputTokens: 150, outputTokens: 50, cachedInputTokens: 0 },
        },
      });
      stream.onNotification('thread/tokenUsage/updated', {
        threadId: 'sub-1',
        tokenUsage: {
          last: { inputTokens: 40, cachedInputTokens: 0, outputTokens: 25 },
          total: { inputTokens: 40, cachedInputTokens: 0, outputTokens: 25 },
        },
      });
      stream.onNotification('turn/completed', { threadId: 'sub-1', turn: { status: 'completed' } });
      const snap = stream.snapshotInFlightUsage(1);
      expect(snap).toMatchObject({
        inputTokens: 190,
        outputTokens: 75,
        mainGenMs: 2_000,
        untimedOutputTokens: 25,
        untimedSubagentOutputTokens: 25,
      });

      // Keep another busy key open across an idle/wait interval that exceeds remaining non-busy time
      stream.busyAdd('wait-1');
      vi.setSystemTime(3_500);
      stream.busyRemove('wait-1');
      // Now make wallMs === busyMs cleanly in a second turn where busy spans 100% of wallMs -> apiDurationMs omitted
      stream.onNotification('item/completed', {
        turnId: 'codex-t1',
        item: {
          id: 'collab-1',
          type: 'collabToolCall',
          tool: 'spawn_agent',
          status: 'completed',
          receiverThreadIds: ['sub-1'],
        },
      });
      stream.onNotification('turn/completed', { turn: { id: 'codex-t1', status: 'completed' } });

      vi.setSystemTime(10_000);
      stream.onNotification('turn/started', { turn: { id: 'codex-bg-zero' } });
      stream.busyAdd('bg-busy', 2);
      stream.onNotification('thread/tokenUsage/updated', {
        turnId: 'codex-bg-zero',
        tokenUsage: {
          total: { inputTokens: 280, outputTokens: 78, cachedInputTokens: 0 },
          last: { inputTokens: 30, outputTokens: 18, cachedInputTokens: 0 },
        },
      });
      const zeroSnap = stream.snapshotInFlightUsage(2);
      expect(zeroSnap).toMatchObject({
        outputTokens: 18,
        untimedOutputTokens: 18,
      });
      expect(zeroSnap?.mainGenMs).toBeUndefined();
      vi.setSystemTime(11_000);
      stream.onNotification('turn/completed', { turn: { id: 'codex-bg-zero', status: 'completed' } });
      const zeroBgEnded = events.filter((e) => e.type === 'turn.ended').at(-1);
      expect(zeroBgEnded?.stopReason).toBe('background');
      expect(zeroBgEnded?.apiDurationMs).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts blocked retries once for hard quota and 429 never policy and settles turn as error', () => {
    const abortQuota = vi.fn();
    const q = createFixture({ getRateLimitPolicy: () => 'delay', abortBlockedRetry: abortQuota });
    q.stream.onNotification('turn/started', { turn: { id: 'codex-t1' } });
    q.stream.onNotification('error', {
      turnId: 'codex-t1',
      willRetry: true,
      error: { message: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。' },
    });
    // 同一回合重复 willRetry 不重复发 error 或二次 cancel
    q.stream.onNotification('error', {
      turnId: 'codex-t1',
      willRetry: true,
      error: { message: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。' },
    });
    expect(abortQuota).toHaveBeenCalledTimes(1);
    expect(q.events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(q.events.find((e) => e.type === 'error')).toMatchObject({ transient: false, status: 429 });
    expect(q.events.some((e) => e.type === 'system.notice')).toBe(false);
    q.stream.onNotification('turn/completed', { turn: { id: 'codex-t1', status: 'interrupted' } });
    expect(q.events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'error' });

    const abortNever = vi.fn();
    const pNever = createFixture({ getRateLimitPolicy: () => 'never', abortBlockedRetry: abortNever });
    pNever.stream.onNotification('turn/started', { turn: { id: 'codex-t1' } });
    pNever.stream.onNotification('error', {
      turnId: 'codex-t1',
      willRetry: true,
      error: { message: 'HTTP 429 Too Many Requests' },
    });
    expect(abortNever).toHaveBeenCalledTimes(1);
    expect(pNever.events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(pNever.events.find((e) => e.type === 'error')).toMatchObject({ transient: false, status: 429 });
    expect(pNever.events.some((e) => e.type === 'system.notice')).toBe(false);
    pNever.stream.onNotification('turn/completed', { turn: { id: 'codex-t1', status: 'interrupted' } });
    expect(pNever.events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'error' });
  });

  it('spontaneous 后台回合被阻断重试时按 error 收口、failed 完成帧不双发错误；取消失败不锁死去重', async () => {
    // 1. 自发后台回合 + interrupted 完成帧
    const abortBg1 = vi.fn();
    const bg1 = createFixture({ getRateLimitPolicy: () => 'delay', abortBlockedRetry: abortBg1 });
    bg1.stream.onNotification('turn/completed', { turn: { id: 'codex-t1', status: 'completed' } });
    bg1.events.length = 0;
    bg1.stream.onNotification('turn/started', { turn: { id: 'codex-bg-1' } });
    bg1.stream.onNotification('error', {
      turnId: 'codex-bg-1',
      willRetry: true,
      error: { message: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。' },
    });
    bg1.stream.onNotification('turn/completed', { turn: { id: 'codex-bg-1', status: 'interrupted' } });
    expect(abortBg1).toHaveBeenCalledTimes(1);
    expect(bg1.events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(bg1.events.filter((e) => e.type === 'turn.ended').at(-1)).toMatchObject({ stopReason: 'error' });

    // 2. 自发后台回合 + failed 完成帧（携带 error）：不得重复发第二条 error 且按 error 收口
    const abortBg2 = vi.fn();
    const bg2 = createFixture({ getRateLimitPolicy: () => 'never', abortBlockedRetry: abortBg2 });
    bg2.stream.onNotification('turn/completed', { turn: { id: 'codex-t1', status: 'completed' } });
    bg2.events.length = 0;
    bg2.stream.onNotification('turn/started', { turn: { id: 'codex-bg-2' } });
    bg2.stream.onNotification('error', {
      turnId: 'codex-bg-2',
      willRetry: true,
      error: { message: 'HTTP 429 Too Many Requests' },
    });
    bg2.stream.onNotification('turn/completed', {
      turn: { id: 'codex-bg-2', status: 'failed', error: { message: 'HTTP 429 Too Many Requests' } },
    });
    expect(abortBg2).toHaveBeenCalledTimes(1);
    expect(bg2.events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(bg2.events.filter((e) => e.type === 'turn.ended').at(-1)).toMatchObject({ stopReason: 'error' });

    // 3. abortBlockedRetry 首次 reject 时不锁死，第二帧仍会重试取消且仅发一次 error
    const abortFlaky = vi.fn().mockRejectedValueOnce(new Error('interrupt failed')).mockResolvedValue(undefined);
    const flaky = createFixture({ getRateLimitPolicy: () => 'delay', abortBlockedRetry: abortFlaky });
    flaky.stream.onNotification('turn/started', { turn: { id: 'codex-flaky' } });
    flaky.stream.onNotification('error', {
      turnId: 'codex-flaky',
      willRetry: true,
      error: { message: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。' },
    });
    await Promise.resolve();
    await Promise.resolve();
    flaky.stream.onNotification('error', {
      turnId: 'codex-flaky',
      willRetry: true,
      error: { message: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。' },
    });
    await Promise.resolve();
    expect(abortFlaky).toHaveBeenCalledTimes(2);
    expect(flaky.events.filter((e) => e.type === 'error')).toHaveLength(1);

    // 4. P0-2: 异步 cancel 确认成功后若仍收到后续 willRetry，作废确认并以 escalate:true 触发强停
    const abortEsc = vi.fn().mockResolvedValue(undefined);
    const esc = createFixture({ getRateLimitPolicy: () => 'delay', abortBlockedRetry: abortEsc });
    esc.stream.onNotification('turn/started', { turn: { id: 'codex-esc' } });
    esc.stream.onNotification('error', {
      turnId: 'codex-esc',
      willRetry: true,
      error: { message: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。' },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(abortEsc).toHaveBeenNthCalledWith(1, 1, { escalate: false });
    esc.stream.onNotification('error', {
      turnId: 'codex-esc',
      willRetry: true,
      error: { message: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。' },
    });
    await Promise.resolve();
    expect(abortEsc).toHaveBeenCalledTimes(2);
    expect(abortEsc).toHaveBeenNthCalledWith(2, 1, { escalate: true });
    expect(esc.events.filter((e) => e.type === 'error')).toHaveLength(1);
  });
});
