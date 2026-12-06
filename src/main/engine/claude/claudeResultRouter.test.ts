import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent, PlanEntry, UsageInfo } from '@shared/types';
import { QuestionKernelController, SteerKernelController, TurnLifecycleKernel, questionSettleReasonOfStop } from '../ir';
import { CLAUDE_PROTOCOL_PROFILE } from '../plugins/claude.plugin';
import { TurnUsageAccumulator } from '../turnUsage';
import { ClaudeAgentInit } from './claudeAgentInit';
import { ClaudeControlPlane } from './claudeControlPlane';
import { ClaudeGoalRuntime } from './claudeGoalRuntime';
import { ClaudeMessageRouter } from './claudeMessageRouter';
import { ClaudeResultRouter } from './claudeResultRouter';
import { ClaudeSubagents } from './claudeSubagents';
import { ClaudeSystemRouter } from './claudeSystemRouter';
import { ClaudeWorkflows } from './claudeWorkflows';
import { decodeClaudeInboundObject, type ClaudeDecodedResult } from './claudeWireDecoder';

function decodeResult(raw: Record<string, unknown>): ClaudeDecodedResult {
  const out = decodeClaudeInboundObject(raw).event;
  if (out.kind !== 'result') throw new Error(`expected result event, got ${out.kind}`);
  return out;
}

function setup(overrides?: { promptActive?: boolean; hasTurnDone?: boolean; hasResumeId?: boolean }) {
  const events: EngineEvent[] = [];
  const kernel = new TurnLifecycleKernel({
    sessionId: 'sess-1',
    engine: 'claude',
    emit: (e) => events.push(e),
    toolCardOptions: { getCwd: () => '/tmp/proj', cleanTitle: 'execute-only' },
  });
  const emitFrame = (f: Parameters<typeof kernel.applyIntent>[0]) => kernel.applyIntent(f);
  const toolCards = kernel.toolCards;
  let turnId = 1;
  let promptActive = overrides?.promptActive ?? true;
  let turnDoneCount = 0;
  const agentInit = new ClaudeAgentInit(
    {
      emitFrame,
      toolCards,
      hasChild: () => false,
      send: () => true,
      getCwd: () => '/tmp/proj',
      getCliEntry: () => undefined,
      getMode: () => 'default',
      getPlan: () => false,
      getPendingModePushCount: () => 0,
      getTurnId: () => turnId,
      emitSubagentsUpdate: vi.fn(),
    },
    {},
  );
  const workflows = new ClaudeWorkflows({
    toolCards,
    backgroundUsage: new TurnUsageAccumulator(),
    getCwd: () => '/tmp/proj',
    getTurnId: () => turnId,
    registerBackground: () => true,
    settleBackground: vi.fn(),
    revokeBackground: vi.fn(),
    isBackgroundAlive: () => true,
    onMonitorSettled: vi.fn(),
  });
  let finishTurnFn: (stopReason: string, startedAt?: number, usage?: UsageInfo, durationMs?: number) => void =
    vi.fn();
  const subagents = new ClaudeSubagents({
    toolCards,
    getSessionId: () => 'sess-1',
    getTurnId: () => turnId,
    isDisposed: () => false,
    isTurnActive: () => promptActive,
    hasInFlightForegroundWork: () => false,
    getLastActivityAt: () => Date.now(),
    getLastUsage: () => undefined,
    tryHandleMonitorNotification: (ev) => workflows.tryHandleMonitorNotification(ev),
    cancelOpenMonitorCards: (cb) => workflows.cancelOpenMonitorCards(cb),
    countAliveMonitors: () => workflows.countAliveMonitors(),
    emitBackgroundStatus: (s) => events.push({ type: 'background.status', ...s }),
    finishTurn: (sr, sa, u, d) => finishTurnFn(sr, sa, u, d),
  });
  const questionKernel = new QuestionKernelController(CLAUDE_PROTOCOL_PROFILE.question, kernel);
  const controlPlane = new ClaudeControlPlane({
    kernel,
    steerKernel: new SteerKernelController(CLAUDE_PROTOCOL_PROFILE.steer, kernel),
    emitQuestionCard: vi.fn(),
    hasChild: () => false,
    send: () => true,
    hasCapability: () => false,
    captureSession: vi.fn(),
    buildUserContent: (t) => [{ type: 'text', text: t }],
    getMode: () => 'default',
    isUnattended: () => false,
    isDisposed: () => false,
    isPromptActive: () => promptActive,
    isInjectedTurnActive: () => false,
    getTurnId: () => turnId,
    pauseTurnWatchdog: vi.fn(),
    resumeTurnWatchdog: vi.fn(),
    onGoalProposalApproved: vi.fn(),
    questionKernel,
    settleQuestionsOnTurnEnd: (opts) =>
      questionKernel.submit({
        kind: 'question.control',
        op: 'turn-ended',
        reason: questionSettleReasonOfStop(opts.stopReason, opts.userStopped),
        ...(opts.turnId === undefined ? {} : { turnId: opts.turnId }),
        forceSettle: true,
        emitResolved: true,
      }),
  });
  const goalRuntime = new ClaudeGoalRuntime(
    {
      emitFrame,
      emitGoalUpdate: (goal) => events.push({ type: 'goal.update', goal }),
      emitUsageUpdate: (used, size) => events.push({ type: 'usage.update', used, size }),
      hasChild: () => false,
      send: () => true,
      sendInterrupt: vi.fn(),
      captureSession: vi.fn(),
      getTurnId: () => turnId,
      isDisposed: () => false,
      isPromptActive: () => promptActive,
      getResetPendingOldSessionId: () => undefined,
      isResumingSpawn: () => false,
      hasCurrentTurnActivity: () => false,
      clearCancelRequested: vi.fn(),
    },
    { mode: 'default', plan: false },
  );
  const messageRouter = new ClaudeMessageRouter({
    emitFrame,
    toolCards,
    subagents,
    workflows,
    agentInit,
    getCwd: () => '/tmp/proj',
    getTurnId: () => turnId,
    isInternalCommandDone: () => false,
    updateLastApiInputTokens: (t) => {
      goalRuntime.lastApiInputTokens = t;
    },
    emitPlanUpdate: (tid: number, entries: PlanEntry[]) => events.push({ type: 'plan.update', turnId: tid, entries }),
  });
  const systemRouter = new ClaudeSystemRouter({
    emitFrame,
    toolCards,
    agentInit,
    controlPlane,
    goalRuntime,
    messageRouter,
    subagents,
    workflows,
    captureSession: vi.fn(),
    setEngineCapabilities: vi.fn(),
    clearOwnSessionId: vi.fn(),
    setResolvedModel: vi.fn(),
    beginInjectedTurn: () => {
      turnId += 1;
    },
    getTurnId: () => turnId,
    isPromptActive: () => promptActive,
    isTurnHeld: () => subagents.turnHeld,
    setTurnHeld: (h) => {
      subagents.turnHeld = h;
    },
    recordCompactOverflowTokens: vi.fn(),
  });
  const resultRouter = new ClaudeResultRouter(
    {
      kernel,
      toolCards,
      subagents,
      workflows,
      controlPlane,
      goalRuntime,
      messageRouter,
      systemRouter,
      captureSession: vi.fn(),
      getResetPendingOldSessionId: () => undefined,
      getModelId: () => 'sonnet',
      getResolvedModel: () => 'claude-sonnet-4-6',
      getTurnId: () => turnId,
      isDisposed: () => false,
      isPromptActive: () => promptActive,
      hasTurnDone: () => overrides?.hasTurnDone ?? true,
      completeTurnDone: () => {
        turnDoneCount += 1;
        promptActive = false;
      },
      clearTurnTimersOnFinish: vi.fn(),
      emitUsageUpdate: (used, size, costUsd) =>
        events.push({ type: 'usage.update', used, size, ...(costUsd !== undefined ? { costUsd } : {}) }),
    },
    !(overrides?.hasResumeId ?? false),
  );
  finishTurnFn = (sr, sa, u, d) => resultRouter.finishTurn(sr, sa, u, d);
  return {
    resultRouter,
    systemRouter,
    messageRouter,
    goalRuntime,
    subagents,
    events,
    nextTurn: () => {
      turnId += 1;
    },
    getTurnDoneCount: () => turnDoneCount,
  };
}

describe('ClaudeResultRouter', () => {
  it('computes turn usage, emits usage.update + turn.ended, and settles internal commands', () => {
    const { resultRouter, goalRuntime, events, getTurnDoneCount } = setup();
    let internalText: string | undefined;
    goalRuntime.internalCommandDone = (t) => {
      internalText = t;
      goalRuntime.internalCommandDone = undefined;
    };
    resultRouter.handleResult(
      decodeResult({
        type: 'result',
        subtype: 'success',
        result: 'effort set',
        modelUsage: { 'claude-sonnet-4-6': { inputTokens: 1000, outputTokens: 50, contextWindow: 200000 } },
      }),
    );
    expect(internalText).toBe('effort set');
    expect(resultRouter.lastModelUsage.has('claude-sonnet-4-6')).toBe(true);
    expect(getTurnDoneCount()).toBe(0);

    resultRouter.handleResult(
      decodeResult({
        type: 'result',
        subtype: 'success',
        num_turns: 2,
        duration_ms: 850,
        total_cost_usd: 0.02,
        usage: { input_tokens: 400, output_tokens: 100 },
        model_usage_since_last_result: {
          'claude-sonnet-4-6': { inputTokens: 400, outputTokens: 100, contextWindow: 200000 },
        },
      }),
    );
    expect(events.some((e) => e.type === 'usage.update' && e.used === 400 && e.size === 200000 && e.costUsd === 0.02)).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'turn.ended', stopReason: 'end_turn', durationMs: 850 });
    expect(getTurnDoneCount()).toBe(1);
  });

  it('holds turn when async subagents remain active', () => {
    const { resultRouter, subagents, getTurnDoneCount } = setup();
    subagents.asyncTaskIds.add('agent-tool-1');
    resultRouter.handleResult(
      decodeResult({
        type: 'result',
        subtype: 'success',
        usage: { input_tokens: 100, output_tokens: 25 },
        duration_ms: 300,
      }),
    );
    expect(subagents.turnHeld).toBe(true);
    expect(getTurnDoneCount()).toBe(0);
  });

  it('emits showStats on injected turns only when the turn produced visible output and clears turnOutputChars on finish', () => {
    const { resultRouter, messageRouter, goalRuntime, events, nextTurn } = setup({ promptActive: false, hasTurnDone: false });

    // Empty injected turn (e.g. coalesced task-notification): no showStats, no fabricated usage.
    goalRuntime.injectedTurnActive = true;
    resultRouter.handleResult(
      decodeResult({
        type: 'result',
        subtype: 'success',
        is_error: false,
        num_turns: 0,
        duration_ms: 12,
        usage: {},
      }),
    );
    const emptyEnd = events.find((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
    expect(emptyEnd?.stopReason).toBe('background');
    expect(emptyEnd?.showStats).toBeUndefined();
    expect(emptyEnd?.usage).toBeUndefined();

    // Visible injected turn: showStats=true, and turnOutputChars resets after finish.
    nextTurn();
    goalRuntime.injectedTurnActive = true;
    messageRouter.turnOutputChars = 120;
    messageRouter.markVisibleOutput();
    resultRouter.handleResult(
      decodeResult({
        type: 'result',
        subtype: 'success',
        is_error: false,
        num_turns: 1,
        duration_ms: 900,
        usage: { input_tokens: 300, output_tokens: 30 },
      }),
    );
    const endedList = events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
    expect(endedList[1]?.showStats).toBe(true);
    expect(messageRouter.turnOutputChars).toBe(0);
    expect(messageRouter.turnHasVisibleOutput).toBe(false);
  });
});
