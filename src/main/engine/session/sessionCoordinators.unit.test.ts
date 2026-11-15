/**
 * 契约 448 · `src/main/engine/session/*.ts` 协调器纯单测（零 electron / 零全局单例 mock / 零类型强转）。
 *
 * 验证全部 10 个抽取协调器均可仅凭纯 `*Host` 依赖注入独立构造、驱动真实业务分支并完整释放状态：
 *  1) SessionPersistenceCoordinator
 *  2) SessionUsageLedgerCoordinator
 *  3) SessionUsageRuntimeCoordinator
 *  4) SessionEventRouter
 *  5) SessionSwitchCoordinator
 *  6) SessionPromptCoordinator
 *  7) SessionRuntimeLifecycle
 *  8) SessionSubagentCoordinator
 *  9) SessionWorktreeCoordinator
 * 10) SessionLifecycleOpsCoordinator
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_DEVICE_MONITOR_CONFIG } from '@shared/deviceMetrics';
import { type AppSettings, type EngineEvent, type EngineId, type SessionMeta, type TowerSnapshot, type UnifiedMessage, type WorktreeEntry } from '@shared/types';
import { defaultSTTSettings } from '@shared/stt';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { SessionPersistenceCoordinator, type PersistenceHost } from './sessionPersistenceHelpers';
import { SessionUsageLedgerCoordinator, type UsageLedgerHost } from './sessionUsageLedgerCoordinator';
import { SessionUsageRuntimeCoordinator, type UsageRuntimeHost } from './sessionUsageRuntimeCoordinator';
import { SessionEventRouter, type EventRouterHost } from './sessionEventRouter';
import { SessionSwitchCoordinator, type SwitchHost } from './sessionSwitchCoordinator';
import { SessionPromptCoordinator, type PromptHost } from './sessionPromptCoordinator';
import { SessionRuntimeLifecycle, type RuntimeLifecycleHost } from './sessionRuntimeLifecycle';
import { SessionSubagentCoordinator, type SubagentHost } from './sessionSubagentCoordinator';
import { SessionWorktreeCoordinator, type WorktreeHost } from './sessionWorktreeCoordinator';
import { SessionLifecycleOpsCoordinator, type LifecycleOpsHost } from './sessionLifecycleOpsCoordinator';
import { SteerEchoTracker } from './steerEchoTracker';
import { RemoteQueueAckTracker } from './remoteQueueAckTracker';
import { TurnClock } from './turnClock';
import type { LiveSession } from './sessionTypes';
import { MessageStore } from '../messageStore';
import type { WorktreeError } from '../../worktree/WorktreeService';

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmpDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function makeMeta(patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    engine: 'kimi',
    title: 'Unit Test Session',
    cwd: '',
    chatMode: 'chat',
    modelId: 'kimi-k2',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1000,
    updatedAt: 1000,
    pinned: false,
    ...patch,
  };
}

function makeSession(patch: Omit<Partial<LiveSession>, 'meta'> & { meta?: Partial<SessionMeta> } = {}): LiveSession {
  const { meta, ...rest } = patch;
  return {
    meta: makeMeta(meta),
    adapter: undefined,
    adapterEpoch: 0,
    adapterLastUsedAt: 0,
    bgAlive: 0,
    bgPending: 0,
    ...rest,
  };
}

const TEST_ENGINE_ORDER: EngineId[] = ['codex', 'kimi', 'opencode', 'omp', 'antigravity', 'claude', 'dsh', 'pi', 'qoder'];

function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    themeMode: 'light',
    motionPack: 'standard',
    language: 'zh',
    closeBehavior: 'tray',
    folderPickerMode: 'builtin',
    folderPickerStart: 'home',
    defaultPermissionMode: 'default',
    defaultPlanMode: false,
    sendKey: 'enter',
    cronParallelConcurrency: 5,
    notifications: { taskComplete: false, question: false, error: false },
    errorRetry: { enabled: false, maxAttempts: 1, initialDelayMs: 100, maxDelayMs: 1000, jitterRatio: 0 },
    titleGen: { mode: 'program', baseUrl: '', apiKey: '', model: '' },
    workspaces: [],
    opencodeHiddenModels: [],
    ompHiddenModels: [],
    engineOrder: [...TEST_ENGINE_ORDER],
    engineTurnTimeoutMin: 30,
    engineWireRuntime: false,
    subagentRoles: {},
    workspaceAutoTrust: false,
    claudeSkillProposals: false,
    dshCliPath: '',
    dshSourceDir: '',
    piCliPath: '',
    qoderCliPath: '',
    antigravityCliPath: '',
    antigravityAutoSwitch: false,
    browserUse: {
      enabled: false,
      mode: 'managed',
      warmStart: true,
      navWhitelist: [],
      devtoolsWhitelist: [],
      agentTabs: false,
      devtoolsReadPolicy: 'ask',
    },
    computerUse: false,
    computerUseMode: 'foreground',
    controlGlow: 'computer',
    pet: 'overlay',
    documentAttachments: { kimiKap: 'auto', opencodePdf: 'auto', overrides: [] },
    browser: {
      urlOpenPreference: 'ask',
      partitionScope: 'project',
      ownershipRules: [],
      trustedCerts: [],
      tabLimit: 8,
      viewLruLimit: 3,
      viewportDefault: 'adaptive',
      devtoolsMode: 'detach',
      annotateDefaultAction: 'send',
      envAnnotateConfirm: true,
      ntlmWhitelist: '',
      passwordManager: true,
      pageNotifications: true,
      permissions: {
        geolocation: 'ask',
        notifications: 'ask',
        media: 'ask',
        pointerLock: 'ask',
        fullscreen: 'allow',
        openExternal: 'ask',
      },
      popupBounds: null,
    },
    fsGuard: [],
    shadowGit: {
      maxFiles: 200_000,
      maxBytes: 4 * 1024 ** 3,
      minFreeBytes: 1.5 * 1024 ** 3,
      maxRepoBytes: 2 * 1024 ** 3,
      allowDriveRoot: false,
    },
    deviceMonitor: {
      thresholdPercent: DEFAULT_DEVICE_MONITOR_CONFIG.overloadThresholdPercent,
      minDurationSec: DEFAULT_DEVICE_MONITOR_CONFIG.overloadMinDurationSec,
    },
    mcpServers: [],
    skills: [],
    userPricing: [],
    pricingExcluded: [],
    displayCurrency: 'usd',
    cnyRate: 7.2,
    usageGrouping: { enabled: false },
    mcpManager: true,
    skillManager: true,
    race: {
      enableRacerC: false,
      defaultPreJudgeMode: 'off',
      worktreeIsolation: false,
      diffReview: false,
      raceReport: false,
      snapshotReplay: false,
      diffArena: false,
      roleLibrary: false,
      resumeTimeline: false,
      roles: {
        racerA: { engine: 'codex', modelId: '', effort: '' },
        racerB: { engine: 'kimi', modelId: '', effort: '' },
        racerC: { engine: 'opencode', modelId: '', effort: '' },
        judge: { engine: 'codex', modelId: '', effort: '' },
        builder: { engine: 'codex', modelId: '', effort: '' },
        auditor: { engine: 'codex', modelId: '', effort: '' },
        preJudge: { engine: 'codex', modelId: '', effort: '' },
      },
    },
    quickOpen: false,
    quickOpenIndexLimit: 1000,
    aiVault: false,
    budgetGuard: false,
    cliEnabled: false,
    externalTriggers: false,
    notifyCenter: false,
    agentStatus: false,
    onboardingCompleted: false,
    logRetentionDays: 14,
    codeCollapseThreshold: 20,
    htmlPreviewEnabled: true,
    htmlPreviewExternalResources: false,
    panelDefaultWidth: 800,
    treeMiniWidth: 240,
    stt: defaultSTTSettings(),
    ...overrides,
  };
}

function emptyTowerSnapshot(): TowerSnapshot {
  return {
    status: 'not-initialized',
    missions: [],
    roster: [],
    reviewGate: [],
    inboxCount: 0,
    findingsCount: 0,
    readAt: 0,
  };
}

describe('契约 448 · session/*.ts 协调器纯 Mock Host 独立单测（零 electron）', () => {
  it('1. SessionPersistenceCoordinator 支持检索、单会话清理与 clearAll 全量释放', async () => {
    const dir = tmpDir('coord-persist-');
    const sessions = new Map<string, LiveSession>([['s1', makeSession()]]);
    const messages = new Map<string, UnifiedMessage[]>([
      [
        's1',
        [{ id: 'm1', kind: 'text', turnId: 1, text: 'needle-in-haystack', streaming: false, createdAt: 1 }],
      ],
    ]);
    const host: PersistenceHost = {
      sessions,
      messageStore: {
        append: () => undefined,
        patch: () => true,
        flush: () => undefined,
        snapshot: async () => undefined,
        remove: () => true,
        replaceAll: () => undefined,
        whenIdle: async () => undefined,
        flushAll: async () => undefined,
        isResident: (id) => messages.has(id),
        revOf: () => 1,
        get: (id) => messages.get(id) ?? [],
      },
      settings: { get: () => ({ workspaces: [] }) },
      userDataDir: dir,
      turnText: new Map([['s1', 'draft']]),
      turnFallback: new Map(),
      turnPlanDoc: new Map(),
      liveSnippets: new Map(),
      getTarget: () => undefined,
      persistMetas: () => undefined,
      isScratchChatDir: () => false,
      onMessagesReplaced: () => undefined,
      messagesFile: (id) => join(dir, 'messages', `${id}.json`),
      diskMtimeMs: () => 100,
      readHostSubagentTranscript: async () => ({ entries: [], unavailable: true }),
      readWorkflowAgentTranscript: async () => ({ entries: [], missing: true }),
      stripLegacyStaleCapabilities: () => undefined,
    };

    const coord = new SessionPersistenceCoordinator(host);
    const hits = await coord.search({ query: 'needle-in-haystack' });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.sessionId).toBe('s1');

    coord.dropSearchIndex('s1');
    coord.clearAll();
    const afterClear = await coord.search({ query: 'needle-in-haystack' });
    expect(afterClear).toHaveLength(1);
  });

  it('2. SessionUsageLedgerCoordinator 缓存行并在 dropCacheEntry / clearAll 撤销待落盘定时器', () => {
    vi.useFakeTimers();
    const dir = tmpDir('coord-ledger-');
    const sessions = new Map<string, LiveSession>([['s1', makeSession()]]);
    const msg: UnifiedMessage = {
      id: 'm1',
      kind: 'turn_end',
      turnId: 1,
      stopReason: 'end_turn',
      modelId: 'kimi-k2',
      engine: 'kimi',
      usage: {
        apiCalls: 1,
        inputTokens: 120,
        outputTokens: 30,
        cachedInputTokens: 0,
        contextUsed: 150,
      },
      createdAt: 1000,
    };
    let getCalls = 0;
    const host: UsageLedgerHost = {
      sessions,
      messageStore: {
        evictIfIdle: () => true,
        isResident: () => true,
        stamp: () => 'rev-1',
        diskStamp: () => undefined,
        get: () => {
          getCalls += 1;
          return [msg];
        },
        mutatedAtOfIfResident: () => 500,
      },
      settings: { get: () => ({ cnyRate: 7.2, usageGrouping: { enabled: false } }) },
      userDataDir: dir,
      usageLedger: { entries: () => [] },
      usageRollbackLedger: { entries: () => [] },
      usageCheckpointLedger: { entries: () => [] },
      directUsage: { entries: () => [] },
      messagesFile: (id) => join(dir, 'messages', `${id}.json`),
      diskMtimeMs: () => 500,
      tagsUsageRepairedOnWrite: () => false,
      usageRows: () => [],
    };

    const coord = new SessionUsageLedgerCoordinator(host);
    expect(coord.usageRows('s1')).toHaveLength(1);
    expect(coord.usageRows('s1')).toHaveLength(1);
    expect(getCalls).toBe(1);

    coord.dropCacheEntry('s1');
    expect(coord.usageRows('s1')).toHaveLength(1);
    expect(getCalls).toBe(2);

    coord.clearAll();
    expect(coord.getUsageRowCache().size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('3. SessionUsageRuntimeCoordinator 纯回调解析模型上下文窗口并转发 usage.update', async () => {
    const forwarded: Array<{ id: string; event: EngineEvent }> = [];
    const lastUsageSnapshot = new Map<string, { used: number; size: number }>([['s1', { used: 500, size: 100_000 }]]);
    const sessions = new Map<string, LiveSession>([['s1', makeSession({ meta: { modelId: 'kimi-k3' } })]]);
    const host: UsageRuntimeHost = {
      sessions,
      settings: {
        get: () => ({
          cnyRate: 7.2,
          usageGrouping: { enabled: false },
          notifications: { taskComplete: false, question: false, error: false },
        }),
      },
      usageRollbackLedger: { entries: () => [] },
      usageCheckpointLedger: {
        entries: () => [],
        append: async () => undefined,
        removeTurns: async () => undefined,
      },
      resolveModelContextWindow: async () => 256_000,
      turnOpen: new Set(),
      turnOutputDuration: new Map(),
      turnIdBase: new Map(),
      maxSessionTurnId: new Map(),
      bgFlushTs: new Map(),
      deferredCompletion: new Set(),
      deferredRealizeTimers: new Map(),
      lastUsageSnapshot,
      usageSeedCache: new Map(),
      inFlightTurn: new Map(),
      policyOf: (meta) => sessionPolicyFor(meta),
      messageStampForRemote: () => undefined,
      getMessages: () => [],
      knownContextWindowFor: () => undefined,
      persistMetas: () => undefined,
      forward: (id, event) => forwarded.push({ id, event }),
      raceRoleSessionsOf: () => [],
      usageRows: () => [],
      repairLedgerRows: (_id, _eng, rows) => [...rows],
      authoritativeRowsFor: () => [],
      notifyTaskComplete: () => undefined,
      flushBackgroundUsage: () => undefined,
      tagsUsageRepairedOnWrite: () => false,
      ownUsageCost: () => null,
    };

    const coord = new SessionUsageRuntimeCoordinator(host);
    expect(coord.usageSnapshotFor('s1')).toEqual({ used: 500, size: 100_000 });
    coord.syncContextWindowForModel('s1', 'kimi-k3');
    await Promise.resolve();
    await Promise.resolve();
    expect(lastUsageSnapshot.get('s1')).toEqual({ used: 500, size: 256_000 });
    expect(forwarded).toContainEqual({
      id: 's1',
      event: { type: 'usage.update', used: 500, size: 256_000, origin: 'model-switch' },
    });
  });

  it('4. SessionEventRouter forgetSession / clearAll 撤销批量定时器并清理本地监听', () => {
    vi.useFakeTimers();
    let batchQueue: Parameters<EventRouterHost['setBatchQueue']>[0] = [];
    let batchTimer: ReturnType<typeof setTimeout> | null = null;
    const droppedBatches: number[] = [];
    const sentPayloads: unknown[] = [];
    const host: EventRouterHost = {
      sessions: new Map([['s1', makeSession()]]),
      settings: {
        get: () => ({
          errorRetry: { enabled: false, maxAttempts: 0, initialDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 },
          notifications: { taskComplete: false, question: false, error: false },
          language: 'zh',
        }),
      },
      messageStore: {
        fold: () => [],
        append: () => undefined,
        flush: () => undefined,
        snapshot: async () => undefined,
        digestOf: () => '',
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
      getTarget: () => ({ isDestroyed: () => false, send: (_c, payload) => sentPayloads.push(payload) }),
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
      getEngineEventTap: () => undefined,
      failDroppedRemoteOps: (b) => droppedBatches.push(b.length),
      bgTasksFor: () => undefined,
      withSessionTurnId: (_id, ev) => ev,
      observeAgyRecovery: () => undefined,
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
      refreshTowerSnapshot: async () => emptyTowerSnapshot(),
      dropTowerSnapshot: () => undefined,
      emitLiveSnippet: () => undefined,
      emitLocal: () => undefined,
      forward: () => undefined,
      onEngineEvent: () => undefined,
      prompt: async () => ({ delivered: true }),
    };

    const router = new SessionEventRouter(host);
    const localSeen: EngineEvent[] = [];
    router.subscribe('s1', (ev) => localSeen.push(ev));
    router.emitLocal('s1', { type: 'session.dispatching', active: true });
    expect(localSeen).toHaveLength(1);

    router.forgetSession('s1');
    router.emitLocal('s1', { type: 'session.dispatching', active: false });
    expect(localSeen).toHaveLength(1);

    router.forward('s1', { type: 'text.delta', turnId: 1, text: 'hi' });
    expect(batchQueue).toHaveLength(1);
    expect(batchTimer).not.toBeNull();

    router.clearAll();
    expect(batchTimer).toBeNull();
    expect(batchQueue).toHaveLength(0);
    expect(droppedBatches).toEqual([1]);
    expect(sentPayloads).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('5. SessionSwitchCoordinator 经注入的 resolveModelContextWindow / checkTargetModelIssue 规划切引擎', async () => {
    const dir = tmpDir('coord-switch-');
    const store = new MessageStore(() => dir);
    const session = makeSession({ meta: { cwd: dir, engine: 'claude', modelId: 'sonnet', contextWindow: 200_000 } });
    const host: SwitchHost = {
      sessions: new Map([['s1', session]]),
      settings: { get: () => makeSettings() },
      messageStore: store,
      resolveModelContextWindow: async () => 128_000,
      handoverReceipts: new Map(),
      forkEngineInflight: new Map(),
      compactingSessions: new Set(),
      runtimeSnaps: new Map(),
      lastUsageSnapshot: new Map(),
      usageSeedCache: new Map(),
      seedInflight: new Map(),
      worktree: {
        forkFrom: async () => ({ worktree: { mode: 'new', branch: 'b', entries: [] }, warnings: [], pathMap: [] }),
        markOwnership: async () => undefined,
        cleanup: async () => undefined,
      },
      supportsAgentPreset: () => false,
      checkTargetModelIssue: async () => undefined,
      require: () => session,
      hasPendingWork: () => false,
      ensureRuntime: async () => undefined,
      usageSnapshotFor: () => undefined,
      persistMetas: () => undefined,
      getMessages: () => [],
      saveMessages: async () => undefined,
      deliverSessionSystemNote: () => undefined,
      appendSystemNote: async () => undefined,
      applySidechatDefaults: async (m) => m,
      close: async () => undefined,
      forward: () => undefined,
      forwardPatchedMessage: () => undefined,
      documentPlan: () => ({ nativeExtensions: new Set(), forcedExtractExtensions: new Set() }),
    };

    const coord = new SessionSwitchCoordinator(host);
    const plan = await coord.planEngineSwitch('s1', 'kimi', { modelId: 'kimi-k2' });
    expect(plan.targetModelId).toBe('kimi-k2');
    expect(plan.window).toBe(128_000);
    expect(plan.tier).toBe('ok');
  });

  it('6. SessionPromptCoordinator dispatching 计数与 pending dispatch abort 正常工作', () => {
    const ctrl = new AbortController();
    const pendingDispatchAborts = new Map([['s1', new Set([ctrl])]]);
    const dispatchingCount = new Map<string, number>();
    const steerEcho = new SteerEchoTracker({
      hasSession: () => true,
      engineOf: () => 'kimi',
      forward: () => undefined,
      recordAudit: () => undefined,
    });
    const turnClock = new TurnClock({
      isActiveTurn: () => false,
      now: () => 1000,
      newId: () => 'id-1',
    });
    const session = makeSession();
    const host: PromptHost = {
      sessions: new Map([['s1', session]]),
      settings: { get: () => ({ documentAttachments: { kimiKap: 'auto', opencodePdf: 'auto', overrides: [] } }) },
      messageStore: { remove: () => true },
      changes: { dropMark: async () => undefined, markPrompt: async () => undefined },
      agyRecovery: {
        pending: async () => undefined,
        notePrompt: () => undefined,
        cancel: async () => undefined,
        noteSteer: () => undefined,
        noteGoal: () => undefined,
      },
      turnClock,
      steerEcho,
      turnOrdering: {
        hasPendingSteer: () => false,
        dispatchOwnerFor: () => undefined,
        clearDispatchOwner: () => undefined,
        setDispatchOwner: () => undefined,
        waitCancelQuiescence: async () => undefined,
        armCancelQuiescence: () => undefined,
        queueBoundarySteer: () => undefined,
      },
      dispatchingCount,
      worktreeOpsBusy: new Set(),
      pendingDispatchAborts,
      pendingDispatchMeta: new Map(),
      retiredPromptMarks: new Map(),
      undoingSessions: new Set(),
      userStopPending: new Set(),
      turnOpen: new Set(),
      seedInflight: new Map(),
      seedPreserve: new Set(),
      seedErroredTurns: new Set(),
      handoverReceipts: new Map(),
      usageSeedCache: new Map(),
      lastUsageSnapshot: new Map(),
      runtimeSnaps: new Map(),
      retryPromptMarkers: new Map(),
      steerCancelInFlight: new Map(),
      goalDispatchInFlight: new Set(),
      goalStatus: new Map(),
      markPromptTimeoutMs: 100,
      documentFailureCache: { rememberFromError: () => undefined },
      sharesWorktree: () => false,
      mapRootToWorktree: (_wt, root) => root,
      hasNativeAccountRecovery: () => false,
      activeTurnIdForCancel: () => 0,
      notifyBuiltinMcpTurnEnded: () => undefined,
      require: () => session,
      ensureRuntime: async () => undefined,
      cancelTurnRetry: () => undefined,
      turnRetryOf: () => undefined,
      appendUserMessageFromPrompt: () => undefined,
      effectiveWorkspaceRoots: () => [],
      replaySeedBudgetForSync: () => 0,
      getMessages: () => [],
      persistMetas: () => undefined,
      forward: () => undefined,
      touch: () => undefined,
      refreshTowerSnapshot: async () => emptyTowerSnapshot(),
    };

    const coord = new SessionPromptCoordinator(host);
    coord.dispatchingBegin('s1');
    expect(coord.isDispatching('s1')).toBe(true);
    coord.dispatchingEnd('s1');
    expect(coord.isDispatching('s1')).toBe(false);

    expect(coord.abortPendingDispatches('s1')).toBe(true);
    expect(ctrl.signal.aborted).toBe(true);
  });

  it('7. SessionRuntimeLifecycle disposeAll 清空全部状态与计时台账并释放依赖', async () => {
    const dir = tmpDir('coord-rt-');
    let shuttingDown = false;
    const disposed = { agy: 0, flushAll: 0, ledger: 0, rollback: 0, checkpoint: 0, pool: 0, bgTimers: 0 };
    const forgotten: string[] = [];
    const turnClock = new TurnClock({ isActiveTurn: () => true, now: () => 1000, newId: () => 'c1' });
    const clearAllClock = vi.spyOn(turnClock, 'clearAll');
    const session = makeSession();
    const host: RuntimeLifecycleHost = {
      sessions: new Map([['s1', session]]),
      settings: { get: () => ({ workspaceAutoTrust: false, engineDefaults: undefined }) },
      userDataDir: dir,
      messageStore: {
        readStartupFactsAsync: async () => ({ hasHistory: false, maxTurnId: 0 }),
        isResident: () => false,
        evict: async () => undefined,
        flushAll: async () => {
          disposed.flushAll += 1;
        },
        flush: () => undefined,
      },
      turnInvariants: {
        reset: () => undefined,
        forget: (id) => forgotten.push(id),
      },
      agyRecovery: {
        pending: async () => undefined,
        dispose: async () => {
          disposed.agy += 1;
        },
      },
      turnClock,
      steerEcho: { hasPending: () => false },
      usageLedger: {
        flush: async () => {
          disposed.ledger += 1;
        },
      },
      usageRollbackLedger: {
        flush: async () => {
          disposed.rollback += 1;
        },
      },
      usageCheckpointLedger: {
        append: async () => undefined,
        flush: async () => {
          disposed.checkpoint += 1;
        },
      },
      closingSessions: new Set(),
      undoingSessions: new Set(),
      adapterDisposals: new Map(),
      turnIdBase: new Map(),
      lastUsageSnapshot: new Map(),
      inFlightTurn: new Map(),
      turnOpen: new Set(),
      turnFresh: new Set(),
      liveSnippets: new Map(),
      turnError: new Map(),
      userStopPending: new Set(),
      retryChains: new Map(),
      retryPromptMarkers: new Map([['s1', 'mark']]),
      handoverReceipts: new Map(),
      goalStatus: new Map(),
      runtimeWireRecorders: new Map([['s1', {}]]),
      isShuttingDown: () => shuttingDown,
      setShuttingDown: (v) => {
        shuttingDown = v;
      },
      isDispatching: () => false,
      hasPendingDispatchAbort: () => false,
      require: () => session,
      ensureRuntime: async () => undefined,
      startRuntime: async () => undefined,
      buildAdapter: async () => {
        throw new Error('not needed');
      },
      injectPendingNativeHandover: async () => undefined,
      seedHistoryFor: async () => ({ wrote: false }),
      rehomeHost: () => ({
        getMessages: () => [],
        lookupSessionMeta: () => undefined,
        effectiveModelId: () => '',
        settings: () => makeSettings(),
        persistMetas: () => undefined,
        seedHistoryFor: async () => ({ wrote: false }),
        patchNoteById: () => undefined,
        appendSystemNote: async () => undefined,
      }),
      announceSeedDowngrade: async () => undefined,
      seedUsageOnStart: async () => undefined,
      sweepIdleAdapters: () => undefined,
      sessionMaxTurnId: () => 0,
      flushBackgroundUsage: () => undefined,
      checkpointInFlightUsage: () => undefined,
      checkpointRow: (turnId, model, apiCalls, inputTokens, outputTokens, cachedInputTokens, contextUsed, timestamp) => ({
        ts: timestamp,
        turnId,
        model,
        calls: apiCalls,
        input: inputTokens,
        output: outputTokens,
        cached: cachedInputTokens,
        contextUsed,
      }),
      flushBatch: () => undefined,
      persistMetas: () => undefined,
      persistMetasNow: async () => undefined,
      persistUsageRowCacheNow: async () => undefined,
      clearBackgroundTimers: () => {
        disposed.bgTimers += 1;
      },
      disposeAccountPool: async () => {
        disposed.pool += 1;
      },
      setActiveAccountSlot: () => undefined,
      bumpOrderingEpoch: () => undefined,
      hasPendingSteer: () => false,
      resetEngineBgTasks: () => undefined,
      close: async () => undefined,
      getMessages: () => [],
      forward: () => undefined,
      onEngineEvent: () => undefined,
      adapterEpochFor: () => 0,
      worktree: {
        ensureAlive: async () => undefined,
        markOwnership: async () => undefined,
      },
      trust: {
        isTrusted: async () => ({ trusted: true }),
        confirm: async () => undefined,
      },
      createUntrustedWorkspaceError: (engine, cwd) => new Error(`untrusted:${engine}:${cwd}`),
      isMissingResumeTarget: () => false,
      matchesLiveSessionRef: () => false,
      supportsModelNotFoundHeal: () => false,
      refreshOmpCatalog: async () => null,
    };

    const lc = new SessionRuntimeLifecycle(host);
    await lc.disposeAll();
    expect(shuttingDown).toBe(true);
    expect(clearAllClock).toHaveBeenCalledTimes(1);
    expect(forgotten).toEqual(['s1']);
    expect(host.retryPromptMarkers.size).toBe(0);
    expect(host.runtimeWireRecorders.size).toBe(0);
    expect(disposed).toEqual({ agy: 1, flushAll: 1, ledger: 1, rollback: 1, checkpoint: 1, pool: 1, bgTimers: 1 });
  });

  it('8. SessionSubagentCoordinator 附着配置回调、追踪并修剪待生效状态', () => {
    const applyPending = new Map<EngineId, Set<string>>();
    const attached = vi.fn();
    const session = makeSession({
      meta: { engine: 'omp', status: 'running' },
      adapter: {
        start: async () => ({ engineSessionId: 'e1' }),
        prompt: async () => undefined,
        cancel: async () => undefined,
        setModel: async () => undefined,
        setMode: async () => undefined,
        setPlanMode: async () => undefined,
        answerPermission: () => undefined,
        dispose: async () => undefined,
      },
    });
    const host: SubagentHost = {
      sessions: new Map([['s1', session]]),
      settings: { get: () => makeSettings() },
      messageStore: { patch: () => true },
      subagentApplyPending: applyPending,
      sharedSubagentApplyPending: new Set(),
      subagentEvidence: new Map(),
      turnOpen: new Set(),
      dispatchingCount: new Map(),
      pendingDispatchAborts: new Map(),
      undoingSessions: new Set(),
      goalStatus: new Map(),
      require: () => session,
      getMessages: () => [],
      hasSteerPending: () => false,
      policyOf: (meta) => sessionPolicyFor(meta),
      canSuspendAdapter: () => false,
      suspendAdapter: () => undefined,
      ensureRuntime: async () => undefined,
      flushBackgroundUsage: () => undefined,
      markRetiredEpoch: () => undefined,
      bumpAdapterEpoch: () => 0,
      forward: () => undefined,
      persistMetas: () => undefined,
      knownModelsFor: () => undefined,
      noteRuntimeSnap: () => undefined,
      syncContextWindowForModel: () => undefined,
      getPermissionInterceptor: () => undefined,
      getOnSubagentApplyStatus: () => undefined,
      getOnEngineIdleForCliUpdate: () => undefined,
      listEngineIds: () => ['omp', 'kimi'],
      attachHostConfigProviders: attached,
      restartSharedHostForSubagents: () => undefined,
      subagentApplyDegradedReason: () => undefined,
      externalEngineRunning: () => false,
      stopSharedHostSync: () => undefined,
      resolveSubagentDefsForMeta: () => [],
    };

    const coord = new SessionSubagentCoordinator(host);
    coord.attachHostConfigProviders();
    expect(attached).toHaveBeenCalledTimes(1);

    coord.markSubagentApplyPending('omp', 's1');
    expect(applyPending.get('omp')?.has('s1')).toBe(true);
    coord.pruneSubagentApplyPending('s1');
    expect(applyPending.get('omp')?.has('s1') ?? false).toBe(false);
  });

  it('9. SessionWorktreeCoordinator 借助注入 userDataDir 清理残留隔离工作区实体', () => {
    const dir = tmpDir('coord-wt-');
    const wtDir = join(dir, 'worktrees', 'wt-stale');
    mkdirSync(wtDir, { recursive: true });
    let current = makeSettings({
      workspaces: [
        { id: 'w-keep', name: 'Normal', folders: [join(dir, 'repo-normal')], createdAt: 1 },
        { id: 'w-stale', name: 'Stale', folders: [wtDir], createdAt: 2 },
      ],
    });
    const session = makeSession();
    const errorFactory = (code: WorktreeError['code'], message: string): Error =>
      new Error(`${code}:${message}`);
    const isWtErr = (err: unknown): err is WorktreeError =>
      typeof err === 'object' && err !== null && 'code' in err && err instanceof Error;
    const host: WorktreeHost = {
      sessions: new Map([['s1', session]]),
      settings: {
        get: () => current,
        set: (patch) => {
          current = { ...current, ...patch };
          return current;
        },
      },
      messageStore: { stamp: () => 'rev-1' },
      dispatchingCount: new Map(),
      worktreeOpsBusy: new Set(),
      rehomeTrimCache: new Map(),
      require: () => session,
      policyOf: (meta) => sessionPolicyFor(meta),
      getMessages: () => [],
      currentModelFor: () => 'kimi-k2',
      isSessionBusy: () => false,
      dispatchingBegin: () => undefined,
      dispatchingEnd: () => undefined,
      pinEngineSessionCwd: () => undefined,
      retireAdapter: () => undefined,
      bumpAdapterEpoch: () => 0,
      cancelTurnRetry: () => undefined,
      prepareCwdRehome: async () => undefined,
      trackStarting: async (_s, p) => p,
      rehomeRuntime: async () => undefined,
      replaySeedBudgetFor: async () => 0,
      forward: () => undefined,
      persistMetas: () => undefined,
      appendSystemNote: async () => undefined,
      userDataDir: dir,
      trust: { isTrusted: async () => ({ trusted: true, source: 'store' }), confirm: async () => ({ propagated: false }) },
      worktree: {
        stashResidues: async () => [],
        findOrphanedCheckouts: async () => [],
        create: async () => ({ worktree: { mode: 'new', branch: 'b', entries: [] }, warnings: [] }),
        precheckDelete: async () => ({ dirty: false, hasCommits: false, entries: [] }),
        currentBranch: async () => 'main',
        mergePrecheck: async () => ({ dirty: false, mergeable: true, nothingToMerge: false, entries: [] }),
        pendingSummary: async () => ({ ahead: 0, merging: false, dirty: false }),
        manageScanCheckouts: async () => [],
        manageScanBranches: async () => [],
        manageRemoveCheckout: async () => ({ branch: 'b', branchKept: false }),
        manageDeleteBranch: async () => undefined,
        quickCommit: async () => [],
        ensureAlive: async () => undefined,
        mergeApply: async () => ({ conflicted: false, readyToFinalize: true, entries: [] }),
        mergeAbort: async () => undefined,
        mergeFinalizeEntry: async () => ({ tip: 'abc' }),
        mergeCleanupEntry: async () => 'removed',
        carryChanges: async () => ({ warnings: [] }),
        cleanup: async () => undefined,
        markOwnership: async () => undefined,
      },
      notify: () => undefined,
      mapRootToWorktree: (_wt, root) => root,
      mapWorktreeToRoot: (_wt, root) => root,
      sharesWorktree: () => false,
      uniqueWorktreeEntries: (): ReadonlyArray<WorktreeEntry> => [],
      isWorktreeError: isWtErr,
      createWorktreeError: errorFactory,
    };

    const coord = new SessionWorktreeCoordinator(host);
    coord.sweepWorktreeWorkspaceEntities();
    expect(current.workspaces.map((w) => w.id)).toEqual(['w-keep']);
  });

  it('10. SessionLifecycleOpsCoordinator 创建/删除会话并通过 Host 完成 worktree/消息/状态清零', async () => {
    const dir = tmpDir('coord-lcops-');
    const repo = join(dir, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, 'README.md'), 'hi');

    const sessions = new Map<string, LiveSession>();
    const calls: string[] = [];
    const ack = new RemoteQueueAckTracker({ isTargetUsable: () => false, send: () => undefined });
    const host: LifecycleOpsHost = {
      sessions,
      settings: { get: () => makeSettings({ workspaceAutoTrust: true }) },
      userDataDir: dir,
      trust: {
        isTrusted: async () => ({ trusted: false, source: 'store' }),
        confirm: async () => {
          calls.push('trust.confirm');
          return { propagated: false };
        },
      },
      worktree: {
        create: async () => ({
          worktree: {
            mode: 'new',
            branch: 'feat/x',
            entries: [{ repoRoot: repo, path: join(dir, 'wt-x'), branch: 'feat/x', sourceRepo: repo, managed: true, baseCommit: 'HEAD' }],
          },
          warnings: [],
        }),
        markOwnership: async () => { calls.push('wt.mark'); },
        precheckDelete: async () => ({ dirty: false, hasCommits: false, entries: [] }),
        cleanup: async () => { calls.push('wt.cleanup'); },
      },
      createUntrustedWorkspaceError: (engine, cwd) => new Error(`untrusted:${engine}:${cwd}`),
      createWorktreeError: (code, msg) => new Error(`${code}:${msg}`),
      mapRootToWorktree: (_wt, root) => root,
      sharesWorktree: () => false,
      supportsAgentPreset: () => false,
      retainTowerSessionHint: () => undefined,
      messageStore: {
        evict: async () => { calls.push('msg.evict'); },
        delete: async () => { calls.push('msg.delete'); },
      },
      changes: {
        listMerged: async () => [],
        diffMerged: async (_id, _r, p) => ({ path: p, before: null, after: null }),
        revertMerged: async () => ({ reverted: [], conflicts: [] }),
        acceptMerged: async () => undefined,
        revertSafety: () => null,
        undoLastRevert: async () => [],
        link: () => undefined,
        absorb: () => undefined,
        undoPreview: async () => null,
        undoRevert: async () => ({ reverted: [], conflicts: [] }),
        dropMark: async () => undefined,
        destroyRoot: async () => { calls.push('changes.destroyRoot'); },
        auditList: async () => ({ entries: [], widened: 0 }),
        baselineChangedPaths: async () => [],
        noteEdit: () => undefined,
        noteShellEvidence: () => [],
      },
      usageRollbackLedger: { append: async () => undefined },
      usageCheckpointLedger: { removeTurns: async () => undefined },
      usageLedger: { append: async () => undefined },
      closingSessions: new Set(),
      closingInFlight: new Map(),
      undoingSessions: new Set(),
      retiredPromptMarks: new Map(),
      recoveredChangeSessions: new Set(),
      remoteQueueAck: ack,
      scanSettle: new Map(),
      getTarget: () => undefined,
      require: (id) => sessions.get(id)!,
      policyOf: (meta) => sessionPolicyFor(meta),
      effectiveWorkspaceRoots: (meta) => (meta.cwd ? [meta.cwd] : []),
      makeScratchDir: (id) => join(dir, 'scratch', id),
      forkWindowFor: async () => undefined,
      nativeHandover: () => undefined,
      startRuntime: async () => undefined,
      trackStarting: async (_s, p) => p,
      saveMessages: async () => undefined,
      getMessages: () => [],
      messagesFile: (id) => join(dir, 'messages', `${id}.json`),
      isDispatching: () => false,
      raceActiveForHost: () => false,
      cancelTurnRetry: () => undefined,
      checkpointInFlightUsage: () => undefined,
      markRetiredEpoch: () => undefined,
      bumpAdapterEpoch: () => 0,
      clearPendingSteerEcho: () => undefined,
      abortPendingDispatches: () => false,
      clearSubagentTranscriptCache: () => { calls.push('persist.clearSubagentCache'); },
      flushBackgroundUsage: () => undefined,
      resetEngineBgTasks: () => undefined,
      releaseBuiltinMcpSession: () => undefined,
      emitLocal: () => undefined,
      onSessionClosed: () => { calls.push('onSessionClosed'); },
      pruneSubagentApplyPending: () => { calls.push('pruneSubagent'); },
      onSessionDeletedState: () => { calls.push('onSessionDeletedState'); },
      usageRows: () => [],
      dropUsageRowCacheEntry: () => { calls.push('dropUsageCache'); },
      dropSearchIndex: () => { calls.push('dropSearchIndex'); },
      flushBatchNow: () => undefined,
      replaySeedBudgetForSync: () => 0,
      queueSeedDocumentUpgrade: () => undefined,
      forward: () => undefined,
      notifyMetasChanged: () => undefined,
      persistMetas: () => undefined,
      prepareRaceContextHandover: async () => ({
        messages: [],
        receipt: { channel: 'text', turns: 0, seedCount: 0, chars: 0 },
        handover: { channel: 'text', seed: '' },
        seedTokens: 0,
      }),
      forgetSessionRuntimeStateOnClose: () => { calls.push('forgetCloseState'); },
      resetSessionMetaOnUndo: () => undefined,
    };

    const coord = new SessionLifecycleOpsCoordinator(host);
    const meta = await coord.create({
      engine: 'kimi',
      cwd: repo,
      worktree: { mode: 'new' },
    });
    expect(sessions.has(meta.id)).toBe(true);
    expect(calls).toContain('trust.confirm');
    expect(calls).toContain('wt.mark');

    await coord.delete(meta.id);
    expect(sessions.has(meta.id)).toBe(false);
    expect(calls).toEqual(
      expect.arrayContaining([
        'forgetCloseState',
        'onSessionClosed',
        'pruneSubagent',
        'onSessionDeletedState',
        'dropUsageCache',
        'dropSearchIndex',
        'changes.destroyRoot',
        'msg.delete',
        'wt.cleanup',
      ]),
    );
  });
});
