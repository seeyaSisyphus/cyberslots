import { describe, expect, it } from 'vitest';
import type { EngineEvent, PermissionMode } from '@shared/types';
import { ToolCardController } from '../lifecycle/toolCardController';
import { KapEventStream, type ActivePrompt, type KapEventStreamHost } from './kapEventStream';
import { KapSubagentEvents, type KapSubagentEventsHost } from './kapSubagentEvents';

function createEventStreamHarness() {
  const events: EngineEvent[] = [];
  let curModel = '';
  let curSwarm = false;
  let curTower = false;
  let turnId = 0;
  let active: ActivePrompt | undefined;
  let bgTurn: { engineTurnId: number; localTurn: number } | undefined;
  let compactTurn: number | undefined;
  let lastMainEngineTurnId: number | undefined;
  let lastGoalStatus: string | undefined;
  let mode: PermissionMode = 'default';
  let statusRefreshCount = 0;

  const toolCards = new ToolCardController({
    emit: (e) => events.push(e),
    getCwd: () => '/repo',
    cleanTitle: 'always',
    terminalMode: 'full',
    openMode: 'patch',
  });

  const subHost: KapSubagentEventsHost = {
    emitBackgroundStatus: (s) => events.push({ type: 'background.status', ...s }),
    emitBackgroundTaskUpsert: (task) => events.push({ type: 'background.task.upsert', task }),
    emitBackgroundTaskSettled: (taskId, status) =>
      events.push({ type: 'background.task.settled', taskId, status }),
    emitBackgroundTaskReset: () => events.push({ type: 'background.task.reset' }),
    emitTowerMembers: (running, total) => events.push({ type: 'tower.members', running, total }),
    emitPlanUpdate: (tid, entries) => events.push({ type: 'plan.update', turnId: tid, entries }),
    emitCardPatch: (card) => events.push(card),
    displayView: () => ({ title: 'tool', toolKind: 'other' }),
    getCwd: () => '/repo',
    getSessionId: () => 'sess-1',
    getTurnId: () => turnId,
    getCurrentTurn: () => turnId,
    getWireGen: () => 0,
    isDisposed: () => false,
    isTerminated: () => false,
    feedWatchdog: () => undefined,
    audit: () => undefined,
    api: async () => ({ items: [] }),
    markSubagentHistoryReady: () => undefined,
    applyTaskFrame: () => undefined,
    applyTaskList: () => undefined,
    addStepUsage: (u, opts) => stream.addStepUsage(u, opts),
  };
  const subagentEvents = new KapSubagentEvents(subHost, toolCards);

  const host: KapEventStreamHost = {
    emit: (e) => events.push(e),
    emitGoalUpdate: (goal) => events.push({ type: 'goal.update', goal }),
    emitUsageUpdate: (used, size) => events.push({ type: 'usage.update', used, size }),
    emitSwarmUpdate: (a) => events.push({ type: 'swarm.update', active: a }),
    emitTowerUpdate: (a) => events.push({ type: 'tower.update', active: a }),
    emitBgTurnEnded: (input) =>
      events.push({
        type: 'turn.ended',
        turnId: input.turnId,
        stopReason: 'background',
        backgroundKind: input.goalActive ? undefined : 'goal-idle',
        showStats: true,
        usage: input.usage,
        durationMs: input.durationMs,
        backgroundPending: input.backgroundPending,
      }),
    emitModels: (current) => events.push({ type: 'models.update', current, available: [] }),
    syncModeFromEngine: (reported) => {
      if (reported.perm) mode = reported.perm;
      return false;
    },
    requestPendingInteractions: () => undefined,
    displayView: () => ({ title: 'read a.ts', toolKind: 'read' }),
    getCatalogEntries: () => [{ model: 'kimi-k2', displayName: 'Kimi K2', contextSize: 128_000 }],
    getConfiguredModelId: () => 'kimi-k2',
    getCurModel: () => curModel,
    setCurModel: (m) => {
      curModel = m;
    },
    getCurSwarm: () => curSwarm,
    setCurSwarm: (a) => {
      curSwarm = a;
    },
    getCurTower: () => curTower,
    setCurTower: (a) => {
      curTower = a;
    },
    getTurnId: () => turnId,
    incrementTurnId: () => ++turnId,
    setTurnIdIfGreater: (n) => {
      if (n > turnId) turnId = n;
    },
    getActive: () => active,
    getBgTurn: () => bgTurn,
    setBgTurn: (t) => {
      bgTurn = t;
    },
    getCompactTurn: () => compactTurn,
    setCompactTurn: (t) => {
      compactTurn = t;
    },
    getLastMainEngineTurnId: () => lastMainEngineTurnId,
    setLastMainEngineTurnId: (id) => {
      lastMainEngineTurnId = id;
    },
    getLastGoalStatus: () => lastGoalStatus,
    setLastGoalStatus: (s) => {
      lastGoalStatus = s;
    },
    syncGoalPoll: () => undefined,
    stopGoalPoll: () => undefined,
    isTerminated: () => false,
    holdTool: () => undefined,
    releaseTool: () => undefined,
    refreshStatus: () => {
      statusRefreshCount += 1;
    },
  };

  const stream = new KapEventStream(host, toolCards, subagentEvents);
  return {
    stream,
    events,
    setActive: (a: ActivePrompt | undefined) => {
      active = a;
    },
    setCompactTurn: (t: number | undefined) => {
      compactTurn = t;
    },
    getMode: () => mode,
    getStatusRefreshCount: () => statusRefreshCount,
  };
}

describe('KapEventStream', () => {
  it('主线自发回合（bgTurn）根据 goalActive 决定是否附带 goal-idle，并正确折叠 step usage', () => {
    const h = createEventStreamHarness();
    h.stream.onEvent('goal.updated', { snapshot: { objective: '完成任务', status: 'paused' } });
    h.stream.onEvent('turn.started', { turnId: 42 });
    h.stream.onEvent('assistant.delta', { delta: 'hi ' });
    h.stream.onEvent('thinking.delta', { delta: 'hmm' });
    h.stream.onEvent('turn.step.completed', {
      calls: 1,
      usage: { inputOther: 100, inputCacheRead: 50, inputCacheCreation: 20, output: 15 },
    });
    expect(h.stream.snapshotInFlightUsage()).toMatchObject({
      inputTokens: 170,
      cachedInputTokens: 50,
      outputTokens: 15,
    });

    h.stream.onEvent('turn.ended', { turnId: 42, durationMs: 321 });
    const ended = h.events.find((e) => e.type === 'turn.ended');
    expect(ended).toMatchObject({
      type: 'turn.ended',
      stopReason: 'background',
      backgroundKind: 'goal-idle',
      durationMs: 321,
      usage: { inputTokens: 170, cachedInputTokens: 50, outputTokens: 15 },
    });
  });

  it('compaction.started 与 compaction.completed 配对同一张压缩卡并关闭合成回合', () => {
    const h = createEventStreamHarness();
    h.stream.onEvent('compaction.started', {});
    h.stream.onEvent('compaction.completed', {
      result: { tokensBefore: 8000, tokensAfter: 1200 },
    });

    const cards = h.events.filter((e) => e.type === 'tool.upsert');
    expect(cards).toHaveLength(2);
    expect(cards[0]?.toolCallId).toBe(cards[1]?.toolCallId);
    expect(cards[0]?.status).toBe('in_progress');
    expect(cards[1]?.status).toBe('completed');
    expect(h.getStatusRefreshCount()).toBe(1);
  });

  it('agent.status.updated 同步 model / permission / swarmMode / towerMode', () => {
    const h = createEventStreamHarness();
    h.stream.onEvent('agent.status.updated', {
      model: 'kimi-k2',
      permission: 'yolo',
      swarmMode: true,
      towerMode: true,
      contextTokens: 4000,
      maxContextTokens: 128000,
    });
    expect(h.getMode()).toBe('yolo');
    expect(h.events.some((e) => e.type === 'swarm.update' && e.active)).toBe(true);
    expect(h.events.some((e) => e.type === 'tower.update' && e.active)).toBe(true);
    expect(h.events.some((e) => e.type === 'usage.update' && e.used === 4000 && e.size === 128000)).toBe(true);
  });
});
