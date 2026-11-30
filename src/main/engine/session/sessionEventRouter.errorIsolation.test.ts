/**
 * Phase 0.3 · SessionEventRouter 错误隔离与 fold 失败重水合信号验证：
 *  1) messageStore.fold 抛错时不中断事件投递、不输出 half-baked ops，且携带 resync: true
 *     （turn.ended 同步省略可能残缺的 digest），后续正常事件仍可继续 fold；
 *  2) flushBatch 中 domainEvents 订阅器抛错不得阻断 IPC target.send 向桌面端下发批次。
 */
import { describe, expect, it, vi } from 'vitest';

import type { EngineEventEnvelope, SessionMeta, TowerSnapshot } from '@shared/types';
import { SessionEventRouter, type EventRouterHost } from './sessionEventRouter';
import type { LiveSession } from './sessionTypes';

function makeSession(id: string): LiveSession {
  const meta: SessionMeta = {
    id,
    engine: 'kimi',
    title: 'Error Isolation Test',
    cwd: '',
    chatMode: 'chat',
    modelId: 'kimi-k2',
    permissionMode: 'default',
    planMode: false,
    status: 'running',
    createdAt: 1000,
    updatedAt: 1000,
    pinned: false,
  };
  return {
    meta,
    adapter: undefined,
    adapterEpoch: 0,
    adapterLastUsedAt: 0,
    bgAlive: 0,
    bgPending: 0,
  };
}

function emptyTower(): TowerSnapshot {
  return {
    status: 'ok',
    base: 'main',
    mode: 'branch',
    missions: [],
    roster: [],
    reviewGate: [],
    inboxCount: 0,
    findingsCount: 0,
    readAt: 0,
  };
}

function makeRouterHarness(opts: {
  fold?: EventRouterHost['messageStore']['fold'];
  tap?: (batch: EngineEventEnvelope[]) => void;
}) {
  let batchQueue: EngineEventEnvelope[] = [];
  let batchTimer: ReturnType<typeof setTimeout> | null = null;
  const sentPayloads: EngineEventEnvelope[][] = [];

  const host: EventRouterHost = {
    sessions: new Map([
      ['s1', makeSession('s1')],
      ['s2', makeSession('s2')],
    ]),
    settings: {
      get: () => ({
        errorRetry: { enabled: false, maxAttempts: 0, initialDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 },
        notifications: { taskComplete: false, question: false, error: false },
        language: 'zh',
      }),
    },
    messageStore: {
      fold: opts.fold ?? (() => []),
      append: () => undefined,
      flush: () => undefined,
      snapshot: async () => undefined,
      digestOf: () => '1:m1:2',
    },
    changes: {
      noteTurnEnded: () => undefined,
      scanTurnEnd: async () => undefined,
      onTurnStart: async () => undefined,
      rebindRoot: async () => undefined,
      noteFileCapable: () => undefined,
      noteShellPaths: () => undefined,
      noteOpaqueWrite: () => undefined,
      noteEdit: () => undefined,
      noteToolTerminal: () => undefined,
    },
    turnInvariants: { observe: () => undefined },
    turnOrdering: {
      dropRetiredEvent: () => undefined,
      beforeEngineEvent: () => undefined,
      retireTurn: () => undefined,
      dispatchOwnerFor: () => undefined,
      completeTurnStart: () => ({ source: 'self-resumed' }),
    },
    turnError: new Map(),
    retryChains: new Map(),
    userStopPending: new Set(),
    retryPromptMarkers: new Map(),
    foldPrevPlanMode: new Map(),
    runtimeSnaps: new Map(),
    lastUsageSnapshot: new Map(),
    usageSeedCache: new Map(),
    seedPreserve: new Set(),
    seedErroredTurns: new Set(),
    seedInflight: new Map(),
    deferredCompletion: new Set(),
    scanSettle: new Map(),
    goalDispatchInFlight: new Set(),
    goalStatus: new Map(),
    goalClocks: new Map(),
    pendingGoalDoneMsg: new Map(),
    steerCancelInFlight: new Map(),
    turnText: new Map(),
    turnOpen: new Set(),
    turnFresh: new Set(),
    turnFallback: new Map(),
    turnPlanDoc: new Map(),
    liveSnippets: new Map(),
    batchWindowMs: 50,
    isShuttingDown: () => false,
    getTarget: () => ({
      isDestroyed: () => false,
      send: (_channel, payload) => {
        sentPayloads.push(payload as EngineEventEnvelope[]);
      },
    }),
    notify: () => undefined,
    uniqueWorktreeEntries: () => [],
    getBatchQueue: () => batchQueue,
    setBatchQueue: (q) => {
      batchQueue = q;
    },
    getBatchTimer: () => batchTimer,
    setBatchTimer: (t) => {
      batchTimer = t;
    },
    bgTasksFor: () => undefined,
    withSessionTurnId: (_id, ev) => ev,
    observeAgyRecovery: () => undefined,
    unattendedAutoForAccountRecovery: () => false,
    trackTurnOutputDuration: (_id, ev) => ev,
    trackUsageCheckpoint: () => undefined,
    noteAdapterUse: () => undefined,
    recordSubagentApplyEvidence: () => undefined,
    stampTurnClock: () => undefined,
    clearTurnClock: () => undefined,
    flushBackgroundUsage: () => undefined,
    markRetiredEpoch: () => undefined,
    bumpAdapterEpoch: () => 0,
    persistMetas: () => undefined,
    sweepIdleAdapters: () => undefined,
    flushEngineSubagentApply: () => undefined,
    deliverSessionSystemNote: () => undefined,
    getMessages: () => [],
    seedHistoryFor: async () => undefined,
    noteRuntimeSnap: () => undefined,
    syncContextWindowForModel: () => undefined,
    scheduleDeferredRealize: () => undefined,
    queueBgNotice: () => undefined,
    announceGoalDone: () => undefined,
    flushPendingSteerEcho: () => undefined,
    cancelPendingSteerEcho: () => undefined,
    notifyBuiltinMcpTurnEnded: () => undefined,
    replaySeedBudgetForSync: () => 0,
    queueSeedDocumentUpgrade: () => undefined,
    refreshTowerSnapshot: async () => emptyTower(),
    dropTowerSnapshot: () => undefined,
    emitLiveSnippet: () => undefined,
    emitLocal: () => undefined,
    forward: () => undefined,
    onEngineEvent: () => undefined,
    prompt: async () => ({ delivered: true }),
  };

  const router = new SessionEventRouter(host);
  if (opts.tap) {
    router.domainEvents.onEnvelopeBatch((batch) => opts.tap?.([...batch]));
  }
  return { router, sentPayloads };
}

describe('SessionEventRouter error isolation', () => {
  it('messageStore.fold 抛错时下发 resync: true、省略 ops 与 turn.ended digest，且不阻塞后续事件', () => {
    const fold = vi
      .fn<EventRouterHost['messageStore']['fold']>()
      .mockImplementationOnce(() => {
        throw new Error('corrupt fold state');
      })
      .mockImplementationOnce(() => {
        throw new Error('corrupt turn end fold');
      })
      .mockImplementationOnce(() => [{ op: 'appendText', id: 'm2', text: 'ok' }]);

    const { router, sentPayloads } = makeRouterHarness({ fold });

    router.forward('s1', { type: 'text.delta', turnId: 1, text: 'bad' });
    router.forward('s1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    router.forward('s2', { type: 'text.delta', turnId: 1, text: 'ok' });
    router.flushBatchNow();

    expect(sentPayloads).toHaveLength(1);
    const batch = sentPayloads[0]!;
    expect(batch).toHaveLength(3);

    expect(batch[0]!.sessionId).toBe('s1');
    expect(batch[0]!.resync).toBe(true);
    expect(batch[0]!.ops).toBeUndefined();

    expect(batch[1]!.sessionId).toBe('s1');
    expect(batch[1]!.resync).toBe(true);
    expect(batch[1]!.digest).toBeUndefined();

    expect(batch[2]!.sessionId).toBe('s2');
    expect(batch[2]!.resync).toBeUndefined();
    expect(batch[2]!.ops).toEqual([{ op: 'appendText', id: 'm2', text: 'ok' }]);
  });

  it('domainEvents.onEnvelopeBatch 抛错不得阻断桌面 IPC target.send', () => {
    const { router, sentPayloads } = makeRouterHarness({
      tap: () => {
        throw new Error('remote tap boom');
      },
    });

    router.forward('s1', { type: 'text.delta', turnId: 1, text: 'hello' });
    expect(() => router.flushBatchNow()).not.toThrow();
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]).toHaveLength(1);
    expect(sentPayloads[0]![0]!.sessionId).toBe('s1');
  });

  it('nextRuntimePatch 抛错时标 resync: true、清空陈旧 runtimeFold 并省略 ops/runtimePatch', () => {
    const fold = vi.fn<EventRouterHost['messageStore']['fold']>(() => [{ op: 'appendText', id: 'm1', text: 'x' }]);
    const { router, sentPayloads } = makeRouterHarness({ fold });

    const badRuntimeEv: Parameters<SessionEventRouter['forward']>[1] = JSON.parse(
      '{"type":"background.tasks","snapshot":null}',
    );
    expect(() => router.forward('s1', badRuntimeEv)).not.toThrow();
    router.forward('s2', { type: 'usage.update', used: 100, size: 2000 });
    router.flushBatchNow();

    expect(sentPayloads).toHaveLength(1);
    const batch = sentPayloads[0]!;
    expect(batch).toHaveLength(2);
    expect(batch[0]!.sessionId).toBe('s1');
    expect(batch[0]!.resync).toBe(true);
    expect(batch[0]!.ops).toBeUndefined();
    expect(batch[0]!.runtimePatch).toBeUndefined();
    expect(batch[1]!.sessionId).toBe('s2');
    expect(batch[1]!.runtimePatch?.usage).toEqual({ used: 100, size: 2000 });
  });
});
