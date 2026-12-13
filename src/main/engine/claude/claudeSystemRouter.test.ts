import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent, ErrorRetryRateLimitPolicy, PlanEntry } from '@shared/types';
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
import { decodeClaudeInboundObject } from './claudeWireDecoder';

function decodeSystem(raw: Record<string, unknown>) {
  const out = decodeClaudeInboundObject(raw).event;
  if (out.kind !== 'system') throw new Error(`expected system event, got ${out.kind}`);
  return { system: out.system, sessionId: out.sessionId };
}

function decodeResult(raw: Record<string, unknown>) {
  const out = decodeClaudeInboundObject(raw).event;
  if (out.kind !== 'result') throw new Error(`expected result event, got ${out.kind}`);
  return out;
}

function setup(options?: {
  getRateLimitPolicy?: () => ErrorRetryRateLimitPolicy;
  abortBlockedRetry?: (turnId: number, opts?: { escalate?: boolean }) => Promise<void> | void;
}) {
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
  let caps = new Set<string>();
  let resolvedModel = '';
  let overflowTokens = 0;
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
  const subagents = new ClaudeSubagents({
    toolCards,
    getSessionId: () => 'sess-1',
    getTurnId: () => turnId,
    isDisposed: () => false,
    isTurnActive: () => true,
    hasInFlightForegroundWork: () => false,
    getLastActivityAt: () => Date.now(),
    getLastUsage: () => undefined,
    tryHandleMonitorNotification: (ev) => workflows.tryHandleMonitorNotification(ev),
    cancelOpenMonitorCards: (cb) => workflows.cancelOpenMonitorCards(cb),
    countAliveMonitors: () => workflows.countAliveMonitors(),
    emitBackgroundStatus: (s) => events.push({ type: 'background.status', ...s }),
    finishTurn: vi.fn(),
  });
  const questionKernel = new QuestionKernelController(CLAUDE_PROTOCOL_PROFILE.question, kernel);
  const controlPlane = new ClaudeControlPlane({
    kernel,
    steerKernel: new SteerKernelController(CLAUDE_PROTOCOL_PROFILE.steer, kernel),
    emitQuestionCard: vi.fn(),
    hasChild: () => false,
    send: () => true,
    hasCapability: (c) => caps.has(c),
    captureSession: vi.fn(),
    buildUserContent: (t) => [{ type: 'text', text: t }],
    getMode: () => 'default',
    isUnattended: () => false,
    isDisposed: () => false,
    isPromptActive: () => true,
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
      isPromptActive: () => true,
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
    updateLastApiInputTokens: vi.fn(),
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
    setEngineCapabilities: (next) => {
      caps = next;
    },
    clearOwnSessionId: vi.fn(),
    setResolvedModel: (m) => {
      resolvedModel = m;
    },
    beginInjectedTurn: () => {
      turnId += 1;
    },
    getTurnId: () => turnId,
    isPromptActive: () => true,
    isTurnHeld: () => subagents.turnHeld,
    setTurnHeld: (h) => {
      subagents.turnHeld = h;
    },
    recordCompactOverflowTokens: (used) => {
      overflowTokens = used;
      events.push({ type: 'usage.update', used, size: 0 });
    },
    ...(options?.getRateLimitPolicy ? { getRateLimitPolicy: options.getRateLimitPolicy } : {}),
    ...(options?.abortBlockedRetry ? { abortBlockedRetry: options.abortBlockedRetry } : {}),
  });
  const resultRouter = new ClaudeResultRouter(
    {
      kernel,
      usageProfile: CLAUDE_PROTOCOL_PROFILE.usage,
      toolCards,
      subagents,
      workflows,
      controlPlane,
      goalRuntime,
      messageRouter,
      systemRouter,
      captureSession: vi.fn(),
      getResetPendingOldSessionId: () => undefined,
      getModelId: () => 'claude-sonnet-4-6',
      getResolvedModel: () => resolvedModel,
      getTurnId: () => turnId,
      isDisposed: () => false,
      isPromptActive: () => true,
      hasTurnDone: () => true,
      completeTurnDone: vi.fn(),
      clearTurnTimersOnFinish: vi.fn(),
      emitUsageUpdate: vi.fn(),
    },
    false,
  );
  return {
    systemRouter,
    resultRouter,
    events,
    subagents,
    messageRouter,
    getCaps: () => caps,
    getResolvedModel: () => resolvedModel,
    getOverflowTokens: () => overflowTokens,
  };
}

describe('ClaudeSystemRouter', () => {
  it('filters TUI commands on init, captures capabilities, and emits compact boundary usage', () => {
    const { systemRouter, events, getCaps, getResolvedModel } = setup();
    const init = decodeSystem({
      type: 'system',
      subtype: 'init',
      model: 'claude-sonnet-4-6',
      capabilities: ['msg_lifecycle_v1'],
      slash_commands: ['clear', 'color', '__internal', 'effort'],
      skills: ['review'],
    });
    systemRouter.handleSystem(init.system, init.sessionId);
    expect(getResolvedModel()).toBe('claude-sonnet-4-6');
    expect(getCaps().has('msg_lifecycle_v1')).toBe(true);
    const cmds = events.find((e) => e.type === 'commands.update');
    expect(cmds && 'commands' in cmds ? cmds.commands.map((c) => c.name) : []).toEqual(['clear', 'effort', 'review']);

    systemRouter.compactPromptActive = true;
    const cb = decodeSystem({
      type: 'system',
      subtype: 'compact_boundary',
      compact_metadata: { pre_tokens: 80000, post_tokens: 12000 },
    });
    systemRouter.handleSystem(cb.system, cb.sessionId);
    expect(systemRouter.compactCardSettled).toBe(true);
    expect(events.at(-1)).toEqual({ type: 'usage.update', used: 12000, size: 0 });
  });

  it('guards task_started against child subagent tool_use_ids and emits retry threshold notice once', () => {
    const { systemRouter, events, subagents, messageRouter, getOverflowTokens } = setup();
    messageRouter.subagentToolUseIds.add('sub-child-1');
    const ts = decodeSystem({ type: 'system', subtype: 'task_started', tool_use_id: 'sub-child-1', is_backgrounded: true });
    systemRouter.handleSystem(ts.system, ts.sessionId);
    expect(subagents.asyncTaskIds.has('sub-child-1')).toBe(false);

    for (let i = 1; i <= 4; i++) {
      const retry = decodeSystem({ type: 'system', subtype: 'api_retry', attempt: i, error: 'rate limit' });
      systemRouter.handleSystem(retry.system, retry.sessionId);
    }
    expect(events.filter((e) => e.type === 'system.notice').length).toBe(1);

    systemRouter.compactPromptActive = false;
    const compactFail = decodeSystem({
      type: 'system',
      subtype: 'status',
      compact_result: 'failed',
      compact_error: 'prompt is too long: 205000 tokens > 200000 maximum',
    });
    systemRouter.handleSystem(compactFail.system, compactFail.sessionId);
    expect(getOverflowTokens()).toBe(205000);
    expect(events.some((e) => e.type === 'tool.upsert' && e.toolKind === 'compact' && e.status === 'failed')).toBe(true);
  });

  it('intercepts hard quota and 429 never policy in api_retry once, aborts turn, and settles as error', () => {
    const abortQuota = vi.fn();
    const hQuota = setup({ getRateLimitPolicy: () => 'delay', abortBlockedRetry: abortQuota });
    const quotaRetry = decodeSystem({
      type: 'system',
      subtype: 'api_retry',
      attempt: 1,
      max_retries: 5,
      error: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
      error_status: 429,
    });
    hQuota.systemRouter.handleSystem(quotaRetry.system, quotaRetry.sessionId);
    hQuota.systemRouter.handleSystem(quotaRetry.system, quotaRetry.sessionId);

    expect(abortQuota).toHaveBeenCalledTimes(1);
    expect(hQuota.events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(hQuota.events.find((e) => e.type === 'error')).toMatchObject({ transient: false, status: 429 });

    const abortedRes = decodeResult({
      type: 'result',
      subtype: 'success',
      is_error: true,
      terminal_reason: 'aborted_streaming',
      result: 'aborted',
      duration_ms: 50,
      num_turns: 1,
      total_cost_usd: 0,
      usage: { input_tokens: 0, output_tokens: 0 },
      modelUsage: {},
    });
    hQuota.resultRouter.handleResult(abortedRes);
    expect(hQuota.events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(hQuota.events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'error' });

    const abortNever = vi.fn();
    const hNever = setup({ getRateLimitPolicy: () => 'never', abortBlockedRetry: abortNever });
    const rateRetry = decodeSystem({
      type: 'system',
      subtype: 'api_retry',
      attempt: 1,
      max_retries: 5,
      error: 'HTTP 429 Too Many Requests',
      error_status: 429,
    });
    hNever.systemRouter.handleSystem(rateRetry.system, rateRetry.sessionId);
    expect(abortNever).toHaveBeenCalledTimes(1);
    expect(hNever.events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(hNever.events.find((e) => e.type === 'error')).toMatchObject({ transient: false, status: 429 });
    hNever.resultRouter.handleResult(abortedRes);
    expect(hNever.events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'error' });
  });

  it('retries abortBlockedRetry on next blocked api_retry frame when previous cancel rejected, emitting error only once', async () => {
    const abortFlaky = vi.fn().mockRejectedValueOnce(new Error('interrupt failed')).mockResolvedValue(undefined);
    const h = setup({ getRateLimitPolicy: () => 'delay', abortBlockedRetry: abortFlaky });
    const quotaRetry = decodeSystem({
      type: 'system',
      subtype: 'api_retry',
      attempt: 1,
      max_retries: 5,
      error: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
      error_status: 429,
    });
    h.systemRouter.handleSystem(quotaRetry.system, quotaRetry.sessionId);
    await Promise.resolve();
    await Promise.resolve();
    h.systemRouter.handleSystem(quotaRetry.system, quotaRetry.sessionId);
    await Promise.resolve();
    expect(abortFlaky).toHaveBeenCalledTimes(2);
    expect(h.events.filter((e) => e.type === 'error')).toHaveLength(1);

    // P0-2: 首次取消确认成功后若推进到 attempt=2，作废确认并传 escalate:true
    const abortEsc = vi.fn().mockResolvedValue(undefined);
    const hEsc = setup({ getRateLimitPolicy: () => 'delay', abortBlockedRetry: abortEsc });
    const retry1 = decodeSystem({
      type: 'system',
      subtype: 'api_retry',
      attempt: 1,
      max_retries: 5,
      error: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
      error_status: 429,
    });
    const retry2 = decodeSystem({
      type: 'system',
      subtype: 'api_retry',
      attempt: 2,
      max_retries: 5,
      error: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
      error_status: 429,
    });
    hEsc.systemRouter.handleSystem(retry1.system, retry1.sessionId);
    await Promise.resolve();
    await Promise.resolve();
    expect(abortEsc).toHaveBeenNthCalledWith(1, 1, { escalate: false });
    hEsc.systemRouter.handleSystem(retry2.system, retry2.sessionId);
    await Promise.resolve();
    expect(abortEsc).toHaveBeenCalledTimes(2);
    expect(abortEsc).toHaveBeenNthCalledWith(2, 1, { escalate: true });
    expect(hEsc.events.filter((e) => e.type === 'error')).toHaveLength(1);
  });
});
