import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent, PlanEntry } from '@shared/types';
import { QuestionKernelController, SteerKernelController, TurnLifecycleKernel, questionSettleReasonOfStop } from '../ir';
import { CLAUDE_PROTOCOL_PROFILE } from '../plugins/claude.plugin';
import { TurnUsageAccumulator } from '../turnUsage';
import { ClaudeAgentInit } from './claudeAgentInit';
import { ClaudeControlPlane } from './claudeControlPlane';
import { ClaudeGoalRuntime } from './claudeGoalRuntime';
import { ClaudeMessageRouter } from './claudeMessageRouter';
import { ClaudeSubagents } from './claudeSubagents';
import { ClaudeSystemRouter } from './claudeSystemRouter';
import { ClaudeWorkflows } from './claudeWorkflows';
import { decodeClaudeInboundObject } from './claudeWireDecoder';

function decodeSystem(raw: Record<string, unknown>) {
  const out = decodeClaudeInboundObject(raw).event;
  if (out.kind !== 'system') throw new Error(`expected system event, got ${out.kind}`);
  return { system: out.system, sessionId: out.sessionId };
}

function setup() {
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
    addBackgroundDurationMs: vi.fn(),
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
  });
  return {
    systemRouter,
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
});
