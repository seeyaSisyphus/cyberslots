import { describe, expect, it, vi } from 'vitest';
import type { GoalClock } from '@shared/goalDuration';
import type { EngineId, SessionMeta } from '@shared/types';
import { RetryChain } from '../lifecycle/retryChain';
import { TurnOutputDurationTracker } from '../outputDuration';
import { RuntimeWireRecorder } from '../runtimeWire/recorder';
import {
  clearBgNoticeTimers,
  clearDeferredRealizeTimers,
  clearManagerBackgroundTimers,
  disposeAllManagerState,
  resetSessionCloseState,
  resetSessionDeleteState,
  resetTurnTransientState,
  type ManagerDisposeStateHost,
} from './sessionLifecycleReset';
import type { EngineHandoverReceipt, LiveSession } from './sessionTypes';

function makeHost(sessionId = 's1', engine: EngineId = 'codex') {
  const calls: string[] = [];
  const meta: SessionMeta = {
    id: sessionId,
    title: 'Test',
    engine,
    cwd: '/tmp/ws',
    modelId: 'gpt-5',
    chatMode: 'work',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    status: 'running',
    createdAt: 1,
    updatedAt: 2,
  };
  const retryChain = new RetryChain({
    now: () => 0,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>); },
  });
  const retryDispose = vi.spyOn(retryChain, 'dispose');
  let idleSweep: ReturnType<typeof setInterval> | null = setInterval(() => undefined, 60_000);
  let usageSweep: ReturnType<typeof setInterval> | null = setInterval(() => undefined, 60_000);
  let persistTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => undefined, 60_000);
  const bgTimer = setTimeout(() => undefined, 60_000);
  const realizeTimer = setTimeout(() => undefined, 60_000);

  const host: ManagerDisposeStateHost = {
    sessions: new Map([[sessionId, { meta } as LiveSession]]),
    turnInvariants: {
      evaluateSilentFinalize: (sid, eng) => {
        calls.push(`eval:${sid}:${eng}`);
        return [];
      },
      reset: (sid) => { calls.push(`reset:${sid}`); },
      forget: (sid) => { calls.push(`forgetInv:${sid}`); },
    },
    inFlightTurn: new Map([[sessionId, { turnId: 1, engine, model: 'gpt-5' }]]),
    turnOpen: new Set([sessionId]),
    turnFresh: new Set([sessionId]),
    liveSnippets: new Map([[sessionId, 'snippet']]),
    turnClock: {
      forgetSession: (sid) => { calls.push(`clockForget:${sid}`); },
      clearAll: () => { calls.push('clockClear'); },
    },
    turnError: new Map([[sessionId, { turnId: 1, source: 'engine', message: 'boom' }]]),
    userStopPending: new Set([sessionId]),
    turnText: new Map([[sessionId, 'partial']]),
    foldPrevPlanMode: new Map([[sessionId, true]]),
    deferredCompletion: new Set([sessionId]),
    pendingGoalDoneMsg: new Map([[sessionId, { kind: 'system', id: 'g1', turnId: -1, text: 'done', createdAt: 1 }]]),
    bgNoticeBuf: new Map([[sessionId, { names: ['worker'], count: 1, timer: bgTimer }]]),
    eventRouter: {
      forgetRuntimeFold: (sid) => { calls.push(`forgetFold:${sid}`); },
      forgetSession: (sid) => { calls.push(`forgetRouter:${sid}`); },
      clearAll: () => { calls.push('clearRouter'); },
    },
    flightRecorder: { forgetSession: (sid) => { calls.push(`forgetFlight:${sid}`); } },
    runtimeWireRecorders: new Map([[sessionId, new RuntimeWireRecorder({ engine })]]),
    goalStatus: new Map([[sessionId, 'active']]),
    goalClocks: new Map([[sessionId, { created: 1, baseAt: 1, baseSec: 0, shownSec: 0, wasActive: false } satisfies GoalClock]]),
    goalDispatchInFlight: new Set([sessionId]),
    handoverReceipts: new Map([[sessionId, {
      mode: 'full',
      turns: 1,
      droppedTurns: 0,
      truncated: false,
      seedChars: 0,
      native: false,
    } satisfies EngineHandoverReceipt]]),
    changes: { clear: (sid) => { calls.push(`changesClear:${sid}`); } },
    turnFallback: new Map([[sessionId, 'fallback']]),
    turnPlanDoc: new Map([[sessionId, 'plan']]),
    lastUsageSnapshot: new Map([[sessionId, { used: 10, size: 100 }]]),
    usageSeedCache: new Map([[sessionId, { stamp: 'r1', used: 10 }]]),
    rehomeTrimCache: new Map([[sessionId, { signature: 'sig', value: false }]]),
    turnOutputDuration: new Map([[sessionId, new TurnOutputDurationTracker()]]),
    turnIdBase: new Map([[sessionId, 2]]),
    maxSessionTurnId: new Map([[sessionId, 5]]),
    bgFlushTs: new Map([[sessionId, 123]]),
    deferredRealizeTimers: new Map([[sessionId, realizeTimer]]),
    retiredPromptMarks: new Map([[sessionId, new Set(['m1'])]]),
    pendingDispatchAborts: new Map([[sessionId, new Set([new AbortController()])]]),
    recoveredChangeSessions: new Set([sessionId]),
    scanSettle: new Map([[sessionId, Promise.resolve()]]),
    retryChains: new Map([[sessionId, retryChain]]),
    retryPromptMarkers: new Map([[sessionId, 'm1']]),
    steerCancelInFlight: new Map([[`${sessionId}\u0000m1`, { forwarded: false, refs: 1 }], ['other\u0000m2', { forwarded: false, refs: 1 }]]),
    seedPreserve: new Set([sessionId]),
    seedErroredTurns: new Set([sessionId]),
    seedInflight: new Map([[sessionId, Promise.resolve()]]),
    runtimeSnaps: new Map([[sessionId, { models: { current: 'm', available: ['m'] } }]]),
    persistenceCoordinator: { clearAll: () => { calls.push('clearPersist'); } },
    usageLedgerCoordinator: {
      clearAll: () => { calls.push('clearUsageLedger'); },
      disposeTimers: () => { calls.push('disposeUsageTimers'); },
    },
    steerEcho: { clearAll: () => { calls.push('clearSteer'); } },
    queueCoordinator: { clearAll: () => { calls.push('clearQueue'); } },
    outbox: { dispose: () => { calls.push('disposeOutbox'); } },
    commandCausality: { clearAll: () => { calls.push('clearCausality'); } },
    pendingDispatchMeta: new Map([[new AbortController(), { kind: 'prompt' }]]),
    compactingSessions: new Set([sessionId]),
    forkEngineInflight: new Map([[sessionId, Promise.resolve(meta)]]),
    worktreeOpsBusy: new Set([sessionId]),
    dispatchingCount: new Map([[sessionId, 1]]),
    subagentApplyPending: new Map([['codex', new Set([sessionId])]]),
    sharedSubagentApplyPending: new Set(['codex']),
    subagentEvidence: new Map([['codex', 'ack']]),
    closingSessions: new Set([sessionId]),
    closingInFlight: new Map([[sessionId, Promise.resolve()]]),
    adapterDisposals: new Map([[sessionId, Promise.resolve()]]),
    undoingSessions: new Set([sessionId]),
    removeSessionArtifacts: (deletedMeta) => { calls.push(`removeArtifacts:${deletedMeta.id}`); },
    dropTowerSnapshot: (sid) => { calls.push(`dropTower:${sid}`); },
    getIdleAdapterSweep: () => idleSweep,
    setIdleAdapterSweep: (t) => { idleSweep = t; },
    getUsageCheckpointSweep: () => usageSweep,
    setUsageCheckpointSweep: (t) => { usageSweep = t; },
    getPersistMetasTimer: () => persistTimer,
    setPersistMetasTimer: (t) => { persistTimer = t; },
  };
  return { host, meta, calls, retryDispose };
}

describe('sessionLifecycleReset (L1/L2/L3 convergence)', () => {
  it('L1 resetTurnTransientState clears only turn-level transient state', () => {
    const { host, calls } = makeHost('s1');
    resetTurnTransientState(host, 's1');

    expect(calls).toEqual(['reset:s1', 'clockForget:s1']);
    expect(host.inFlightTurn.size).toBe(0);
    expect(host.turnOpen.size).toBe(0);
    expect(host.turnFresh.size).toBe(0);
    expect(host.liveSnippets.size).toBe(0);
    expect(host.turnError.size).toBe(0);
    expect(host.userStopPending.size).toBe(0);
    // L2/L3 state remains intact at L1
    expect(host.turnText.get('s1')).toBe('partial');
    expect(host.goalStatus.get('s1')).toBe('active');
    clearBgNoticeTimers(host.bgNoticeBuf);
    clearDeferredRealizeTimers(host.deferredRealizeTimers);
    clearManagerBackgroundTimers(host);
  });

  it('L2 resetSessionCloseState builds on L1 and clears close-scoped state + bgNotice timers', () => {
    const { host, calls } = makeHost('s1');
    resetSessionCloseState(host, 's1');

    expect(calls).toEqual(['eval:s1:codex', 'reset:s1', 'clockForget:s1', 'forgetFold:s1']);
    expect(host.turnText.size).toBe(0);
    expect(host.foldPrevPlanMode.size).toBe(0);
    expect(host.deferredCompletion.size).toBe(0);
    expect(host.deferredRealizeTimers.size).toBe(0);
    expect(host.pendingGoalDoneMsg.size).toBe(0);
    expect(host.bgNoticeBuf.size).toBe(0);
    // L3 durable assets survive close() so restart/resume keeps fallback & seeds
    expect(host.turnFallback.get('s1')).toBe('fallback');
    expect(host.goalStatus.get('s1')).toBe('active');
    clearDeferredRealizeTimers(host.deferredRealizeTimers);
    clearManagerBackgroundTimers(host);
  });

  it('L3 resetSessionDeleteState builds on L2 and purges only the deleted session assets', () => {
    const { host, meta, calls, retryDispose } = makeHost('s1');
    resetSessionDeleteState(host, 's1', meta);

    expect(retryDispose).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([
      'eval:s1:codex',
      'reset:s1',
      'clockForget:s1',
      'forgetFold:s1',
      'forgetFlight:s1',
      'forgetInv:s1',
      'changesClear:s1',
      'removeArtifacts:s1',
      'forgetRouter:s1',
      'dropTower:s1',
    ]);
    expect(host.turnFallback.size).toBe(0);
    expect(host.turnPlanDoc.size).toBe(0);
    expect(host.goalStatus.size).toBe(0);
    expect(host.deferredRealizeTimers.size).toBe(0);
    expect(host.retryChains.size).toBe(0);
    expect([...host.steerCancelInFlight.keys()]).toEqual(['other\u0000m2']);
    clearManagerBackgroundTimers(host);
  });

  it('clearManagerBackgroundTimers & disposeAllManagerState clear every timer and collection', () => {
    const { host, calls } = makeHost('s1');
    clearManagerBackgroundTimers(host);
    expect(host.getIdleAdapterSweep()).toBeNull();
    expect(host.getUsageCheckpointSweep()).toBeNull();
    expect(host.getPersistMetasTimer()).toBeNull();

    disposeAllManagerState(host);
    expect(calls).toEqual([
      'disposeUsageTimers',
      'clearPersist',
      'clearUsageLedger',
      'clearRouter',
      'clearSteer',
      'clearQueue',
      'disposeOutbox',
      'clearCausality',
    ]);
    expect(host.steerCancelInFlight.size).toBe(0);
    expect(host.closingSessions.size).toBe(0);
    expect(host.undoingSessions.size).toBe(0);
    expect(host.subagentApplyPending.size).toBe(0);
    expect(host.pendingDispatchMeta.size).toBe(0);
  });
});
