import { describe, expect, it } from 'vitest';
import type { EngineEvent, PermissionMode } from '@shared/types';
import { EngineSessionPipeline, TurnLifecycleKernel } from '../ir';
import { DEFAULT_KIMI_FALLBACK_PROFILE } from './KimiKapAdapter';
import { KapEventStream, type ActivePrompt, type KapBackgroundTurn, type KapEventStreamHost } from './kapEventStream';
import { KapSubagentEvents, type KapSubagentEventsHost } from './kapSubagentEvents';

function createEventStreamHarness(pipeline?: EngineSessionPipeline) {
  const events: EngineEvent[] = [];
  let curModel = '';
  let curSwarm = false;
  let curTower = false;
  let turnId = 0;
  let active: ActivePrompt | undefined;
  let bgTurns: KapBackgroundTurn[] = [];
  let compactTurn: number | undefined;
  let lastMainEngineTurnId: number | undefined;
  let lastGoalStatus: string | undefined;
  let mode: PermissionMode = 'default';
  let statusRefreshCount = 0;
  let hostDecodeCalls = 0;

  const kernel =
    pipeline?.turnKernel ??
    new TurnLifecycleKernel({
      sessionId: 'kap-stream-test',
      engine: 'kimi',
      emit: (e) => events.push(e),
      toolCardOptions: { getCwd: () => '/repo', cleanTitle: 'always' },
    });

  const subHost: KapSubagentEventsHost = {
    emitFrame: (frame) => kernel.applyIntent(frame),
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
    addSubagentStepUsage: (u, opts, turnId) => stream.addSubagentStepUsage(u, opts, turnId),
  };
  const subagentEvents = new KapSubagentEvents(subHost);

  const host: KapEventStreamHost = {
    applyDecodeResult: (result) => {
      hostDecodeCalls += 1;
      kernel.applyDecodeResult(result);
    },
    settleQuestionsOnTurnEnd: () => undefined,
    emitModels: (current) => kernel.ingest({ kind: 'models.update', current, available: [] }),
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
    clearActive: (target) => {
      if (active === target) active = undefined;
    },
    cancelPendingSteersOnTurnEnd: () => undefined,
    getBgTurns: () => bgTurns,
    setBgTurn: (turn) => {
      bgTurns = [...bgTurns.filter((item) => item.localTurn !== turn.localTurn), turn];
    },
    clearBgTurn: (localTurn) => {
      bgTurns = bgTurns.filter((turn) => turn.localTurn !== localTurn);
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
    isTerminated: () => false,
    emitIdleIfSessionQuiescent: () => {
      const extraTurnActive =
        (pipeline?.settlement.isTurnActive() ?? false) ||
        active !== undefined ||
        bgTurns.length > 0 ||
        compactTurn !== undefined;
      if (kernel.shouldEmitIdleOnFinally(false, extraTurnActive)) {
        kernel.setStatus('idle');
      }
    },
    holdTool: () => undefined,
    releaseTool: () => undefined,
    refreshStatus: () => {
      statusRefreshCount += 1;
    },
  };

  const stream = new KapEventStream(host, subagentEvents, kernel, undefined, pipeline?.settlement);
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
    getHostDecodeCalls: () => hostDecodeCalls,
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

  it('解码结果经 host.applyDecodeResult 注入会话管线（不再回退内核自身）', () => {
    const h = createEventStreamHarness();
    h.stream.onEvent('assistant.delta', { delta: 'hi' });
    expect(h.getHostDecodeCalls()).toBeGreaterThan(0);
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

  it('回合结束后迟到的 standalone error 帧不再借用已退休 turnId', () => {
    const h = createEventStreamHarness();
    h.stream.onEvent('turn.started', { turnId: 1 });
    h.stream.onEvent('error', {
      code: 'provider.rate_limit',
      message: 'in-turn',
      retryable: true,
    });
    h.stream.onEvent('turn.ended', { turnId: 1, reason: 'error', quotaExhausted: true });

    h.stream.onEvent('error', {
      code: 'provider.api_error',
      name: 'APIProviderQuotaExhaustedError',
      status_code: 429,
      retryable: false,
      message: "You've reached your monthly usage limit.",
    });

    const errors = h.events.filter((e) => e.type === 'error');
    const ended = h.events.find((e) => e.type === 'turn.ended');
    expect(ended).toMatchObject({ type: 'turn.ended', quotaExhausted: true });
    expect(errors).toHaveLength(2);
    expect(errors[0]?.turnId).toBeGreaterThan(0);
    expect(errors[1]).toMatchObject({
      type: 'error',
      source: 'provider',
      quotaExhausted: true,
      status: 429,
    });
    expect(errors[1]?.turnId).toBeUndefined();
  });

  it('active 回合 turn.ended 透传 quotaExhausted 标记', () => {
    const events: EngineEvent[] = [];
    const pipeline = new EngineSessionPipeline({
      engine: 'kimi',
      sessionId: 'kap-stream-test',
      emit: (e) => events.push(e),
      profile: DEFAULT_KIMI_FALLBACK_PROFILE,
      toolCardOptions: { getCwd: () => '/repo', cleanTitle: 'always' },
    });
    const h = createEventStreamHarness(pipeline);
    pipeline.settlement.submit({
      kind: 'turn.settlement',
      op: 'prompt-dispatched',
      turnId: 1,
      exactTurnId: true,
    });
    h.setActive({
      promptId: 'prompt-1',
      localTurn: 1,
      engineTurnId: 5,
      resolve: () => undefined,
    });
    h.stream.onEvent('turn.started', { turnId: 5, localTurn: 1, promptId: 'prompt-1' });
    h.stream.onEvent('turn.ended', {
      turnId: 5,
      localTurn: 1,
      reason: 'error',
      quotaExhausted: true,
    });

    const ended = events.find((e) => e.type === 'turn.ended');
    expect(ended).toMatchObject({
      type: 'turn.ended',
      stopReason: 'error',
      quotaExhausted: true,
    });
  });

  it('bgTurn 与 active.settled 后行为及 skill 回合 quotaExhausted 透传', () => {
    const h = createEventStreamHarness();
    h.stream.onEvent('turn.started', { turnId: 42 });
    h.stream.onEvent('turn.ended', {
      turnId: 42,
      reason: 'error',
      quotaExhausted: true,
    });
    expect(h.events.find((e) => e.type === 'turn.ended')).toMatchObject({
      type: 'turn.ended',
      stopReason: 'background',
      quotaExhausted: true,
    });

    // active.settled === true 时迟到的 standalone error 不得借用已结束回合 turnId
    h.setActive({
      promptId: 'p-done',
      localTurn: 9,
      engineTurnId: 90,
      settled: true,
      resolve: () => undefined,
    });
    h.stream.onEvent('error', {
      code: 'provider.connection_error',
      message: 'late error after settle',
    });
    const lateErr = h.events.filter((e) => e.type === 'error').at(-1);
    expect(lateErr).toMatchObject({ type: 'error', message: 'late error after settle' });
    expect(lateErr?.turnId).toBeUndefined();

    // 空串 localTurn 不得被 Number('')===0 误判为回合内错误
    h.stream.onEvent('error', {
      localTurn: '',
      code: 'provider.connection_error',
      message: 'empty localTurn after settle',
    });
    const emptyTurnErr = h.events.filter((e) => e.type === 'error').at(-1);
    expect(emptyTurnErr).toMatchObject({ type: 'error', message: 'empty localTurn after settle' });
    expect(emptyTurnErr?.turnId).toBeUndefined();

    // skill: active 回合收到 quotaExhausted 终态时标记 active.quotaExhausted
    let resolvedReason: string | undefined;
    const skillActive: ActivePrompt = {
      promptId: 'skill:demo',
      localTurn: 10,
      engineTurnId: 91,
      resolve: (reason) => {
        resolvedReason = reason;
      },
    };
    h.setActive(skillActive);
    h.stream.onEvent('turn.ended', {
      turnId: 91,
      reason: 'failed',
      quotaExhausted: true,
    });
    expect(resolvedReason).toBe('failed');
    expect(skillActive.quotaExhausted).toBe(true);
  });

  it('未注册非 main agentId 的 turn.ended 在 mainAgentId===undefined 时判 fromMain===false 且不结算主 active', () => {
    const events: EngineEvent[] = [];
    const pipeline = new EngineSessionPipeline({
      engine: 'kimi',
      sessionId: 'kap-stream-test',
      emit: (e) => events.push(e),
      profile: DEFAULT_KIMI_FALLBACK_PROFILE,
      toolCardOptions: { getCwd: () => '/repo', cleanTitle: 'always' },
    });
    const h = createEventStreamHarness(pipeline);
    pipeline.settlement.submit({
      kind: 'turn.settlement',
      op: 'prompt-dispatched',
      turnId: 1,
      exactTurnId: true,
      origin: 'user',
    });
    let resolvedReason: string | undefined;
    const active: ActivePrompt = {
      promptId: 'prompt-main',
      localTurn: 1,
      engineTurnId: 1,
      resolve: (reason) => {
        resolvedReason = reason;
      },
    };
    h.setActive(active);
    expect(h.stream.mainAgentId).toBeUndefined();

    h.stream.onEvent('assistant.delta', { agentId: 'unregistered-sub', delta: 'child text' });
    h.stream.onEvent('turn.ended', {
      agentId: 'unregistered-sub',
      turnId: 1,
      localTurn: 1,
      reason: 'completed',
    });

    expect(resolvedReason).toBeUndefined();
    expect(events.some((e) => e.type === 'text.delta')).toBe(false);
    expect(events.some((e) => e.type === 'turn.ended')).toBe(false);
    expect(events.some((e) => e.type === 'session.status' && e.status === 'idle')).toBe(false);
    expect(h.stream.mainAgentId).toBeUndefined();

    // 只有主 agentId='main' 到达才结算主 active
    h.stream.onEvent('turn.ended', {
      agentId: 'main',
      turnId: 1,
      localTurn: 1,
      reason: 'completed',
    });
    expect(resolvedReason).toBe('completed');
    expect(events.filter((e) => e.type === 'turn.ended')).toHaveLength(1);
  });

  it('bgTurn 与 finishCompactTurn 经 host.emitIdleIfSessionQuiescent() 收敛，存在其他活跃回合时不抢发 idle', () => {
    const h = createEventStreamHarness();
    h.stream.onEvent('compaction.started', {});
    h.stream.onEvent('turn.started', { agentId: 'main', turnId: 11 });
    h.stream.onEvent('compaction.completed', { result: { tokensBefore: 1000, tokensAfter: 400 } });
    // compactTurn 已结束但 bgTurn 11 仍在跑：不得抢发 idle
    expect(h.events.some((e) => e.type === 'session.status' && e.status === 'idle')).toBe(false);

    h.stream.onEvent('turn.ended', { agentId: 'main', turnId: 11, reason: 'completed' });
    expect(h.events.filter((e) => e.type === 'session.status' && e.status === 'idle')).toHaveLength(1);
  });
});
