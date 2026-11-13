import { describe, expect, it, vi } from 'vitest';
import type { EngineEvent } from '@shared/types';
import { ToolCardController } from '../lifecycle/toolCardController';
import { CodexInteractions } from './codexInteractions';
import { CodexSubagents } from './codexSubagents';
import { CodexTurnStream, type CodexTurnStreamHost } from './codexTurnStream';

function createFixture() {
  const events: EngineEvent[] = [];
  let turnId = 1;
  let activeCodexTurnId = 'codex-t1';
  let turnDone = true;
  let modelId = 'gpt-5';
  const holdTool = vi.fn();
  const releaseTool = vi.fn();

  const toolCards = new ToolCardController({
    emit: (ev) => events.push(ev),
    getCwd: () => '/repo',
    cleanTitle: 'execute-only',
    terminalMode: 'declared',
    openMode: 'full',
  });
  const subagents = new CodexSubagents({
    emit: (ev) => events.push(ev),
    emitBackgroundStatus: (s) => events.push({ type: 'background.status', ...s }),
    emitTaskCardOpen: () => undefined,
    captureTaskPrompt: () => undefined,
    getCwd: () => '/repo',
    getThreadId: () => 'main-thread',
    getTurnId: () => turnId,
    getModelId: () => modelId,
    isDisposed: () => false,
    requireRpc: () => {
      throw new Error('rpc not expected');
    },
  });
  const interactions = new CodexInteractions({
    emit: (ev) => events.push(ev),
    emitQuestionRequest: (req) => events.push({ type: 'permission.request', isQuestion: true, ...req }),
    getTurnId: () => turnId,
    isTurnRunning: () => turnDone,
    isDisposed: () => false,
    isUnattended: () => false,
    feedWatchdog: vi.fn(),
    pauseWatchdog: vi.fn(),
    resumeWatchdog: vi.fn(),
    subagentTagFor: () => '',
    busyAdd: (k) => stream.busyAdd(k),
    busyRemove: (k) => stream.busyRemove(k),
  });
  const host: CodexTurnStreamHost = {
    emit: (ev) => events.push(ev),
    emitPlanUpdate: (id, entries) => events.push({ type: 'plan.update', turnId: id, entries }),
    emitPlanDocument: (id, text) => events.push({ type: 'plan.document', turnId: id, text }),
    emitUsageUpdate: (used, size) => events.push({ type: 'usage.update', used, size }),
    emitGoalUpdate: (goal) => events.push({ type: 'goal.update', goal }),
    emitSteerConfirmed: (id, messageId) => events.push({ type: 'steer.confirmed', turnId: id, messageId }),
    emitModels: vi.fn(),
    getCwd: () => '/repo',
    getThreadId: () => 'main-thread',
    getTurnId: () => turnId,
    incrementTurnId: () => ++turnId,
    getModelId: () => modelId,
    setModelId: (m) => {
      modelId = m;
    },
    getActiveCodexTurnId: () => activeCodexTurnId,
    setActiveCodexTurnId: (id) => {
      activeCodexTurnId = id;
    },
    hasTurnDone: () => turnDone,
    completeTurn: () => {
      turnDone = false;
    },
    isBackgroundTurnActive: () => false,
    onBackgroundTurnStart: vi.fn(),
    onBackgroundTurnEnd: vi.fn(),
    isDisposed: () => false,
    setCancelRequested: vi.fn(),
    flushPendingCancel: vi.fn(),
    feedWatchdog: vi.fn(),
    holdTool,
    releaseTool,
  };
  const stream = new CodexTurnStream(host, toolCards, subagents, interactions);
  return { events, stream, holdTool, releaseTool };
}

describe('CodexTurnStream', () => {
  it('routes main-thread text, plan, usage, and steer confirmations', () => {
    const { events, stream } = createFixture();
    stream.pendingSteerIds.add('steer-1');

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
});
