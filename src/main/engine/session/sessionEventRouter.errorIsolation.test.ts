/**
 * Phase 0.3 · SessionEventRouter 错误隔离与 fold 失败重水合信号验证：
 *  1) messageStore.fold 抛错时不中断事件投递、不输出 half-baked ops，且携带 resync: true
 *     （turn.ended 同步省略可能残缺的 digest），后续正常事件仍可继续 fold；
 *  2) flushBatch 中 domainEvents 订阅器抛错不得阻断 IPC target.send 向桌面端下发批次。
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { foldMessages } from '@shared/messageFold';
import { applyOpsTolerant, diffMessages } from '@shared/messageOps';
import type { EngineEventEnvelope, SessionMeta, TowerSnapshot, UnifiedMessage } from '@shared/types';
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
  flush?: EventRouterHost['messageStore']['flush'];
  tap?: (batch: EngineEventEnvelope[]) => void;
  notify?: EventRouterHost['notify'];
  getMessages?: EventRouterHost['getMessages'];
  questionNotify?: boolean;
  notifyBuiltinMcpTurnEnded?: EventRouterHost['notifyBuiltinMcpTurnEnded'];
  hasPendingAccountRecovery?: EventRouterHost['hasPendingAccountRecovery'];
  retryChains?: Map<string, unknown>;
}) {
  let batchQueue: EngineEventEnvelope[] = [];
  let batchTimer: ReturnType<typeof setTimeout> | null = null;
  const sentPayloads: EngineEventEnvelope[][] = [];
  const rawSent: Array<EngineEventEnvelope | EngineEventEnvelope[]> = [];

  const host: EventRouterHost = {
    sessions: new Map([
      ['s1', makeSession('s1')],
      ['s2', makeSession('s2')],
    ]),
    settings: {
      get: () => ({
        errorRetry: { enabled: false, maxAttempts: 0, initialDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 },
        notifications: { taskComplete: false, question: opts.questionNotify ?? false, error: false },
        language: 'zh',
      }),
    },
    messageStore: {
      fold: opts.fold ?? (() => []),
      append: () => undefined,
      flush: opts.flush ?? (() => undefined),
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
    retryChains: (opts.retryChains as EventRouterHost['retryChains']) ?? new Map(),
    hasPendingAccountRecovery: opts.hasPendingAccountRecovery,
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
        rawSent.push(payload as EngineEventEnvelope | EngineEventEnvelope[]);
      },
    }),
    notify: opts.notify ?? (() => undefined),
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
    getMessages: opts.getMessages ?? (() => []),
    seedHistoryFor: async () => undefined,
    noteRuntimeSnap: () => undefined,
    syncContextWindowForModel: () => undefined,
    scheduleDeferredRealize: () => undefined,
    queueBgNotice: () => undefined,
    announceGoalDone: () => undefined,
    flushPendingSteerEcho: () => undefined,
    cancelPendingSteerEcho: () => undefined,
    notifyBuiltinMcpTurnEnded: opts.notifyBuiltinMcpTurnEnded ?? (() => undefined),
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
  return { router, host, sentPayloads, rawSent };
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

  it('emitExternalEnvelope 先排空 session 批次、通知并折叠 ops，且 permission.resolved 原位结清', () => {
    let storeMsgs: UnifiedMessage[] = [];
    let viewMsgs: UnifiedMessage[] = [];
    const tapped: EngineEventEnvelope[] = [];
    const notify = vi.fn(() => {
      // notify MUST observe prior messages only (before permission card folds in)
      expect(storeMsgs.some((m) => m.kind === 'permission')).toBe(false);
    });
    const flush = vi.fn();

    const { router, rawSent } = makeRouterHarness({
      questionNotify: true,
      notify,
      flush,
      getMessages: () => storeMsgs,
      tap: (batch) => tapped.push(...batch),
      fold: (_sid, ev, ctx) => {
        const next = foldMessages(storeMsgs, ev, ctx);
        const ops = diffMessages(storeMsgs, next);
        storeMsgs = next;
        return ops;
      },
    });

    // Queue a session-lane tool_call without flushing it yet.
    router.forward('s1', {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'call-click',
      title: 'computer click',
      status: 'in_progress',
    });
    expect(rawSent).toHaveLength(0);

    // Emit external permission.request (e.g. ComputerService / BrowserService) immediately.
    const reqEnv = router.emitExternalEnvelope({
      sessionId: 's1',
      ts: 2000,
      lane: 'tool-approval',
      event: {
        type: 'permission.request',
        turnId: 0,
        requestId: 'computer:req-1',
        isQuestion: false,
        origin: 'computer',
        title: 'Computer click',
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      },
    });

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', kind: 'question', requestId: 'computer:req-1' }));
    expect(reqEnv.ops?.length).toBeGreaterThan(0);

    // Causal order: queued session batch flushed BEFORE single external envelope.
    expect(rawSent).toHaveLength(2);
    expect(Array.isArray(rawSent[0])).toBe(true);
    expect(Array.isArray(rawSent[1])).toBe(false);

    // Desktop view applying flushed session batch then tool-approval ops never hits a missing anchor.
    const onMissing = vi.fn();
    for (const item of rawSent) {
      const envs = Array.isArray(item) ? item : [item];
      for (const env of envs) {
        if (env.ops?.length) viewMsgs = applyOpsTolerant(viewMsgs, env.ops, onMissing);
      }
    }
    expect(onMissing).not.toHaveBeenCalled();
    const pendingPerm = viewMsgs.find((m) => m.kind === 'permission' && m.requestId === 'computer:req-1');
    expect(pendingPerm).toMatchObject({
      kind: 'permission',
      origin: 'computer',
    });
    expect(pendingPerm?.kind === 'permission' ? pendingPerm.answeredOptionId : 'wrong').toBeUndefined();

    // Replaying duplicate requestId must NOT notify again.
    const dupEnv = router.emitExternalEnvelope({
      sessionId: 's1',
      ts: 2050,
      lane: 'tool-approval',
      event: {
        type: 'permission.request',
        turnId: 0,
        requestId: 'computer:req-1',
        isQuestion: false,
        origin: 'computer',
        title: 'Computer click',
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      },
    });
    expect(notify).toHaveBeenCalledTimes(1);
    if (dupEnv.ops?.length) viewMsgs = applyOpsTolerant(viewMsgs, dupEnv.ops, onMissing);

    // Resolving emits patch ops that settle both store and Desktop view, plus notifies DomainEventBus.
    const resEnv = router.emitExternalEnvelope({
      sessionId: 's1',
      ts: 3000,
      lane: 'tool-approval',
      event: {
        type: 'permission.resolved',
        requestId: 'computer:req-1',
        optionId: 'allow',
      },
    });
    expect(resEnv.ops?.length).toBeGreaterThan(0);
    viewMsgs = applyOpsTolerant(viewMsgs, resEnv.ops ?? [], onMissing);
    expect(onMissing).not.toHaveBeenCalled();
    expect(viewMsgs.find((m) => m.kind === 'permission' && m.requestId === 'computer:req-1')).toMatchObject({
      answeredOptionId: 'allow',
    });
    expect(tapped.some((e) => e.event.type === 'permission.resolved' && e.event.requestId === 'computer:req-1')).toBe(true);
    // Out-of-turn external approval/replay/resolution flushes messageStore immediately when ops are produced.
    expect(flush).toHaveBeenCalledTimes(3);
    expect(flush).toHaveBeenCalledWith('s1');
  });

  it('emitExternalEnvelope 折叠或运行时归约抛错时遵循契约 583 发 resync: true 且省略 ops/runtimePatch/digest，并清理陈旧状态与跳过非 live 会话', () => {
    const fold = vi
      .fn<EventRouterHost['messageStore']['fold']>()
      .mockImplementation((_sid, ev) => {
        if (ev.type === 'permission.request') throw new Error('external fold boom');
        if (ev.type === 'background.tasks') return [{ op: 'appendText', id: 'm-ok', text: 'partial' }];
        return [];
      });
    const notify = vi.fn();
    const { router, rawSent } = makeRouterHarness({ fold, notify, questionNotify: true });

    // Seed runtimeFolds on s1 so we can verify incoming raw.resync=true also clears it.
    router.forward('s1', { type: 'usage.update', used: 50, size: 1000 });
    router.flushBatchNow();

    // 1) Message fold throws: resync: true strips pre-populated runtimePatch & digest.
    const foldErrEnv = router.emitExternalEnvelope({
      sessionId: 's1',
      ts: 1000,
      lane: 'tool-approval',
      runtimePatch: { usage: { used: 9, size: 99 } },
      digest: 'stale-digest-1',
      event: {
        type: 'permission.request',
        turnId: 0,
        requestId: 'computer:req-err-1',
        isQuestion: false,
        origin: 'computer',
        title: 'Click',
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      },
    });

    expect(foldErrEnv.resync).toBe(true);
    expect(foldErrEnv.ops).toBeUndefined();
    expect(foldErrEnv.runtimePatch).toBeUndefined();
    expect(foldErrEnv.digest).toBeUndefined();

    // 2) Runtime fold failure after message fold succeeded forces resync: true and strips ops/runtimePatch/digest.
    const badRuntimeEv: Parameters<SessionEventRouter['forward']>[1] = JSON.parse(
      '{"type":"background.tasks","snapshot":null}',
    );
    const rtErrEnv = router.emitExternalEnvelope({
      sessionId: 's1',
      ts: 1100,
      lane: 'tool-approval',
      digest: 'stale-digest-2',
      event: badRuntimeEv,
    });
    expect(rtErrEnv.resync).toBe(true);
    expect(rtErrEnv.ops).toBeUndefined();
    expect(rtErrEnv.runtimePatch).toBeUndefined();
    expect(rtErrEnv.digest).toBeUndefined();

    // 3) Pre-set raw.resync=true strips ops/runtimePatch/digest and clears runtimeFolds so identical usage re-emits.
    const preResyncEnv = router.emitExternalEnvelope({
      sessionId: 's1',
      ts: 1150,
      lane: 'tool-approval',
      resync: true,
      ops: [{ op: 'appendText', id: 'm-stale', text: 'stale' }],
      runtimePatch: { usage: { used: 7, size: 70 } },
      digest: 'stale-digest-3',
      event: { type: 'usage.update', used: 50, size: 1000 },
    });
    expect(preResyncEnv.resync).toBe(true);
    expect(preResyncEnv.ops).toBeUndefined();
    expect(preResyncEnv.runtimePatch).toBeUndefined();
    expect(preResyncEnv.digest).toBeUndefined();

    const afterClearEnv = router.emitExternalEnvelope({
      sessionId: 's1',
      ts: 1200,
      lane: 'tool-approval',
      event: { type: 'usage.update', used: 50, size: 1000 },
    });
    expect(afterClearEnv.runtimePatch?.usage).toEqual({ used: 50, size: 1000 });

    // 4) Non-live session skips notify, message fold, and runtime fold cleanly.
    const notifyBefore = notify.mock.calls.length;
    const missingEnv = router.emitExternalEnvelope({
      sessionId: 'missing-session',
      ts: 1250,
      lane: 'tool-approval',
      event: { type: 'usage.update', used: 88, size: 999 },
    });
    expect(notify).toHaveBeenCalledTimes(notifyBefore);
    expect(missingEnv.ops).toBeUndefined();
    expect(missingEnv.runtimePatch).toBeUndefined();
    expect(rawSent).toHaveLength(6);
  });

  it('自动重试、账号故障恢复或 backgroundPending 延迟完成期间不提前调用 notifyBuiltinMcpTurnEnded（防止中途销毁内置浏览器 agent 标签页）', () => {
    const mcpTurnEnded = vi.fn();
    let recovering = false;
    const retryChains = new Map<string, unknown>();
    const { router } = makeRouterHarness({
      notifyBuiltinMcpTurnEnded: mcpTurnEnded,
      hasPendingAccountRecovery: () => recovering,
      retryChains,
    });

    const fakeActiveRetry = {
      get: () => ({ attempt: 1, timer: {} }),
      isActive: () => true,
      schedule: () => undefined,
      cancel: () => undefined,
      onTurnStarted: () => undefined,
      onTurnEnded: () => undefined,
      clear: () => undefined,
    };

    // 1) 自动重试进行中 → 不回收
    retryChains.set('s1', fakeActiveRetry);
    router.onEngineEvent('s1', { type: 'turn.started', turnId: 1 });
    router.onEngineEvent('s1', { type: 'turn.ended', turnId: 1, stopReason: 'error' });
    expect(mcpTurnEnded).not.toHaveBeenCalled();
    retryChains.clear();

    // 2) 账号故障切换恢复中 → 不回收
    recovering = true;
    router.onEngineEvent('s1', { type: 'turn.started', turnId: 2 });
    router.onEngineEvent('s1', { type: 'turn.ended', turnId: 2, stopReason: 'error' });
    expect(mcpTurnEnded).not.toHaveBeenCalled();
    recovering = false;

    // 3) backgroundPending 延迟完成 → 不回收（留给 onDeferredRealized 真正静默后回收）
    router.onEngineEvent('s1', { type: 'turn.started', turnId: 3 });
    router.onEngineEvent('s1', { type: 'turn.ended', turnId: 3, stopReason: 'end_turn', backgroundPending: true });
    expect(mcpTurnEnded).not.toHaveBeenCalled();

    // 4) 正常回合终态 → 回收
    router.onEngineEvent('s1', { type: 'turn.started', turnId: 4 });
    router.onEngineEvent('s1', { type: 'turn.ended', turnId: 4, stopReason: 'end_turn' });
    expect(mcpTurnEnded).toHaveBeenCalledTimes(1);
    expect(mcpTurnEnded).toHaveBeenLastCalledWith('s1');

    // 5) 即使在重试中，用户主动停止（userStopped=true）仍立即回收
    retryChains.set('s1', fakeActiveRetry);
    router.onEngineEvent('s1', { type: 'turn.started', turnId: 5 });
    router.onEngineEvent('s1', { type: 'turn.ended', turnId: 5, stopReason: 'cancelled', userStopped: true });
    expect(mcpTurnEnded).toHaveBeenCalledTimes(2);
  });

  it('emitExternalEnvelope 在折叠与 IPC 下发之后通知 router.subscribe 订阅者（browser:* / computer:* 审批中继链路）', () => {
    let storeMsgs: UnifiedMessage[] = [];
    const subEvents: Array<{ type: string; requestId?: string; rawSentCountAtFire: number; foldedBeforeNotify: boolean }> = [];
    const { router, rawSent } = makeRouterHarness({
      questionNotify: true,
      getMessages: () => storeMsgs,
      fold: (_sid, ev, ctx) => {
        const next = foldMessages(storeMsgs, ev, ctx);
        const ops = diffMessages(storeMsgs, next);
        storeMsgs = next;
        return ops;
      },
    });

    router.subscribe('s1', (ev) => {
      subEvents.push({
        type: ev.type,
        requestId: 'requestId' in ev ? ev.requestId : undefined,
        rawSentCountAtFire: rawSent.length,
        foldedBeforeNotify: storeMsgs.some((m) => m.kind === 'permission' && m.requestId === 'browser:req-sub-1'),
      });
    });

    router.emitExternalEnvelope({
      sessionId: 's1',
      ts: 1000,
      lane: 'tool-approval',
      event: {
        type: 'permission.request',
        turnId: 0,
        requestId: 'browser:req-sub-1',
        isQuestion: false,
        origin: 'browser',
        title: '[Browser] click uid=7',
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      },
    });

    router.emitExternalEnvelope({
      sessionId: 's1',
      ts: 2000,
      lane: 'tool-approval',
      event: {
        type: 'permission.resolved',
        requestId: 'browser:req-sub-1',
        optionId: 'allow',
      },
    });

    expect(subEvents).toEqual([
      {
        type: 'permission.request',
        requestId: 'browser:req-sub-1',
        rawSentCountAtFire: 1,
        foldedBeforeNotify: true,
      },
      {
        type: 'permission.resolved',
        requestId: 'browser:req-sub-1',
        rawSentCountAtFire: 2,
        foldedBeforeNotify: true,
      },
    ]);
  });

  it('R1 M2: session.meta cwd move passes preserveIsolateHistory for symlinked multi-root and effectiveWorkspaceRoots fallback', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cs-m2-move-'));
    const realA = join(tmp, 'real-a');
    const realB = join(tmp, 'real-b');
    const symB = join(tmp, 'sym-b');
    const outside = join(tmp, 'outside');
    try {
      mkdirSync(realA);
      mkdirSync(realB);
      mkdirSync(outside);
      symlinkSync(realB, symB, process.platform === 'win32' ? 'junction' : 'dir');

      const rebindRoot = vi.fn(async () => undefined);
      const { host, router } = makeRouterHarness({});
      host.changes.rebindRoot = rebindRoot;
      host.effectiveWorkspaceRoots = (m) => (m.workspaceId === 'ws-legacy' ? [realA, realB] : m.workspaceRoots ?? []);

      // 1) workspaceRoots 存 symlink 路径，engine 报告 realpath -> 仍须 preserveIsolateHistory: true
      const s1 = host.sessions.get('s1')!;
      s1.meta.cwd = realA;
      s1.meta.workspaceRoots = [realA, symB];
      router.onEngineEvent('s1', { type: 'session.meta', patch: { cwd: realB } });
      expect(rebindRoot).toHaveBeenLastCalledWith('s1', realB, true, { preserveIsolateHistory: true });

      // 2) legacy workspaceId 会话（workspaceRoots 为空）经 effectiveWorkspaceRoots 命中 -> 仍须 preserveIsolateHistory: true
      const s2 = host.sessions.get('s2')!;
      s2.meta.cwd = realA;
      s2.meta.workspaceId = 'ws-legacy';
      s2.meta.workspaceRoots = undefined;
      router.onEngineEvent('s2', { type: 'session.meta', patch: { cwd: realB } });
      expect(rebindRoot).toHaveBeenLastCalledWith('s2', realB, true, { preserveIsolateHistory: true });

      // 3) 搬出多根工作区外 -> 不传 preserveIsolateHistory
      router.onEngineEvent('s2', { type: 'session.meta', patch: { cwd: outside } });
      expect(rebindRoot).toHaveBeenLastCalledWith('s2', outside, true, undefined);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
