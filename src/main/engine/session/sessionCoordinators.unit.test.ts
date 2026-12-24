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
import { materializeTurnText, extractSearchText, SessionPersistenceCoordinator, type PersistenceHost } from './sessionPersistenceHelpers';
import { SessionUsageLedgerCoordinator, type UsageLedgerHost } from './sessionUsageLedgerCoordinator';
import { SessionUsageRuntimeCoordinator, type UsageRuntimeHost } from './sessionUsageRuntimeCoordinator';
import { SessionEventRouter, type EventRouterHost } from './sessionEventRouter';
import { resetTurnTextState, trackTurnTextEvent, type TurnTextTrackerHost } from './sessionEventHandlers';
import { SessionSwitchCoordinator, type SwitchHost } from './sessionSwitchCoordinator';
import { SessionPromptCoordinator, type PromptHost } from './sessionPromptCoordinator';
import { SessionRuntimeLifecycle, type RuntimeLifecycleHost } from './sessionRuntimeLifecycle';
import { SessionSubagentCoordinator, type SubagentHost } from './sessionSubagentCoordinator';
import { SessionWorktreeCoordinator, type WorktreeHost } from './sessionWorktreeCoordinator';
import { SessionLifecycleOpsCoordinator, type LifecycleOpsHost } from './sessionLifecycleOpsCoordinator';
import { SteerEchoTracker } from './steerEchoTracker';
import { TurnClock } from './turnClock';
import type { LiveSession } from './sessionTypes';
import type { FacetedEngineAdapter } from '../EngineAdapter';
import { MessageStore } from '../messageStore';
import { TurnInvariantMonitor } from '../turnInvariantMonitor';
import { evaluateLongSilenceInvariantsForSessions, pushOutboxSnapshotToTarget } from './sessionRuntimeFacadeHelpers';
import { OutboxStore } from '../../outbox/OutboxStore';
import { SessionQueueCoordinator, type QueueCoordinatorHost } from './sessionQueueCoordinator';
import { buildForkTextSeed, resolveForkFileLevel } from './sessionForkHelpers';
import { CommandCausalityTracker } from './commandCausality';
import { createTestLiveSession } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
import { isSameWorkspacePath } from '../../workspace/workspacePaths';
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

const TEST_ENGINE_ORDER: EngineId[] = ['codex', 'kimi', 'opencode', 'omp', 'antigravity', 'claude', 'dsh', 'pi'];

function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    themeMode: 'light',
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
    kimiHiddenModels: [],
    dshHiddenModels: [],
    codexHiddenModels: [],
    antigravityHiddenModels: [],
    opencodeHiddenModels: [],
    ompHiddenModels: [],
    piHiddenModels: [],
    engineOrder: [...TEST_ENGINE_ORDER],
    engineTurnTimeoutMin: 30,
    engineWireRuntime: false,
    subagentRoles: {},
    workspaceAutoTrust: false,
    claudeSkillProposals: false,
    dshCliPath: '',
    dshSourceDir: '',
    piCliPath: '',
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
      messageRevisionStamp: () => undefined,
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
      resolveCodexProviderForSession: vi.fn(async () => undefined),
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
    session.meta.codexProviderId = 'previous-provider';
    await coord.planEngineSwitch('s1', 'codex', { modelId: 'gpt-test' });
    expect(host.resolveCodexProviderForSession).toHaveBeenLastCalledWith(undefined);
    await coord.planEngineSwitch('s1', 'claude', { modelId: 'sonnet' });
    session.meta.engine = 'codex';
    await coord.planEngineSwitch('s1', 'codex', { modelId: 'gpt-test' });
    expect(host.resolveCodexProviderForSession).toHaveBeenLastCalledWith('previous-provider');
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
        flushAcceptedBoundaryAfterTurnClose: () => undefined,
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
      checkpointAllInFlight: () => undefined,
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

  it('7b. SessionRuntimeLifecycle.canSuspendAdapter 由未决交互（含后台）阻止挂起', () => {
    const session = makeSession({
      adapter: {} as LiveSession['adapter'],
      meta: { status: 'idle', engine: 'kimi' },
    });
    let messages: UnifiedMessage[] = [];
    const host = {
      sessions: new Map([['s1', session]]),
      isDispatching: () => false,
      hasPendingDispatchAbort: () => false,
      hasPendingSteer: () => false,
      steerEcho: { hasPending: () => false },
      undoingSessions: new Set<string>(),
      compactingSessions: new Set<string>(),
      turnOpen: new Set<string>(),
      goalStatus: new Map<string, string>(),
      hasActiveSwarm: () => false,
      messageStore: { isResident: () => true },
      getMessages: () => messages,
    };
    const lifecycle = { host, handshakes: { isStartingOrHandovering: () => false } };
    const canSuspendAdapter = (current: LiveSession) =>
      SessionRuntimeLifecycle.prototype.canSuspendAdapter.call(lifecycle, current);

    expect(canSuspendAdapter(session)).toBe(true);

    messages = [
      { kind: 'ask_user', id: 'a1', turnId: 1, requestId: 'q-answered', question: 'Q', options: [], answeredOptionId: 'ok', createdAt: 1 },
    ];
    expect(canSuspendAdapter(session)).toBe(true);

    messages = [
      { kind: 'permission', id: 'p1', turnId: 1, requestId: 'p-open', title: '审批', options: [], createdAt: 1 },
    ];
    expect(canSuspendAdapter(session)).toBe(false);

    messages = [
      { kind: 'ask_user', id: 'a2', turnId: 1, requestId: 'q-bg', question: 'Q', options: [], background: true, createdAt: 1 },
    ];
    expect(canSuspendAdapter(session)).toBe(false);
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
      emitSubagentApplyStatus: () => undefined,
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
      changes: { rebindRoot: async () => undefined, destroyRoot: async () => undefined },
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

  function makeLifecycleTestHost(opts: {
    dir: string;
    settings?: AppSettings;
    sessions?: Map<string, LiveSession>;
    trust?: LifecycleOpsHost['trust'];
    worktree?: Partial<LifecycleOpsHost['worktree']>;
    scanSettle?: Map<string, Promise<void>>;
    onAbsorb?: (hostId: string, sourceId: string, sourceCwd?: string) => void;
    onDestroyRoot?: (root: string) => void;
    onSaveMessages?: (sessionId: string, messages: UnifiedMessage[]) => void;
    onAppendSystemNote?: (sessionId: string, note: UnifiedMessage) => void;
    effectiveWorkspaceRoots?: (meta: SessionMeta) => string[];
  }): { host: LifecycleOpsHost; sessions: Map<string, LiveSession>; calls: string[] } {
    const sessions = opts.sessions ?? new Map<string, LiveSession>();
    const calls: string[] = [];
    const repo = join(opts.dir, 'default-repo');
    const host: LifecycleOpsHost = {
      sessions,
      settings: { get: () => opts.settings ?? makeSettings({ workspaceAutoTrust: false }) },
      userDataDir: opts.dir,
      trust: opts.trust ?? {
        isTrusted: async () => ({ trusted: true, source: 'engine' }),
        confirm: async () => {
          calls.push('trust.confirm');
          return { propagated: true };
        },
      },
      worktree: {
        create: async () => {
          calls.push('wt.create');
          return {
            worktree: {
              branch: 'feat/create',
              entries: [
                { repoRoot: repo, path: join(opts.dir, 'wt-create'), branch: 'feat/create', sourceRepo: repo, managed: true, baseCommit: 'HEAD' },
              ],
            },
            warnings: [],
          };
        },
        markOwnership: async () => {
          calls.push('wt.mark');
        },
        precheckDelete: async () => ({ dirty: false, hasCommits: false, entries: [] }),
        cleanup: async () => {
          calls.push('wt.cleanup');
        },
        ...opts.worktree,
      },
      createUntrustedWorkspaceError: (engine, cwd) => new Error(`untrusted:${engine}:${cwd}`),
      createWorktreeError: (code, msg) => new Error(`${code}:${msg}`),
      mapRootToWorktree: (wt, root) => {
        const entry = wt.entries.find((e) => isSameWorkspacePath(e.sourceRepo, root));
        if (!entry) return root;
        return entry.relCwd ? join(entry.path, ...entry.relCwd.split('/')) : entry.path;
      },
      sharesWorktree: (a, b) =>
        Boolean(a && b && a.entries.some((ea) => b.entries.some((eb) => isSameWorkspacePath(ea.path, eb.path)))),
      supportsAgentPreset: () => false,
      retainTowerSessionHint: () => undefined,
      messageStore: {
        evict: async () => undefined,
        delete: async () => undefined,
      },
      changes: {
        listMerged: async () => [],
        diffMerged: async (_id, _r, p) => ({ path: p, before: null, after: null }),
        revertMerged: async () => ({ reverted: [], conflicts: [] }),
        acceptMerged: async () => undefined,
        revertSafety: () => null,
        undoLastRevert: async () => [],
        link: () => undefined,
        absorb: (hostId, sourceId, sourceCwd) => {
          calls.push(`changes.absorb:${hostId}:${sourceId}`);
          opts.onAbsorb?.(hostId, sourceId, sourceCwd);
        },
        undoPreview: async () => null,
        undoRevert: async () => ({ reverted: [], conflicts: [] }),
        dropMark: async () => undefined,
        destroyRoot: async (root) => {
          calls.push(`changes.destroyRoot:${root}`);
          opts.onDestroyRoot?.(root);
        },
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
      scanSettle: opts.scanSettle ?? new Map(),
      getTarget: () => undefined,
      require: (id) => sessions.get(id)!,
      policyOf: (meta) => sessionPolicyFor(meta),
      effectiveWorkspaceRoots:
        opts.effectiveWorkspaceRoots ??
        ((meta) => (meta.workspaceRoots?.length ? meta.workspaceRoots : meta.cwd ? [meta.cwd] : [])),
      makeScratchDir: (id) => join(opts.dir, 'scratch', id),
      forkWindowFor: async () => undefined,
      nativeHandover: () => undefined,
      startRuntime: async () => undefined,
      trackStarting: async (_s, p) => p,
      saveMessages: async (sid, messages) => {
        opts.onSaveMessages?.(sid, messages);
      },
      appendSystemNote: async (sid, note) => {
        opts.onAppendSystemNote?.(sid, note);
      },
      getMessages: () => [],
      messagesFile: (id) => join(opts.dir, 'messages', `${id}.json`),
      isDispatching: () => false,
      raceActiveForHost: () => false,
      cancelTurnRetry: () => undefined,
      checkpointInFlightUsage: () => undefined,
      markRetiredEpoch: () => undefined,
      bumpAdapterEpoch: () => 0,
      clearPendingSteerEcho: () => undefined,
      abortPendingDispatches: () => false,
      clearSubagentTranscriptCache: () => undefined,
      flushBackgroundUsage: () => undefined,
      resetEngineBgTasks: () => undefined,
      releaseBuiltinMcpSession: () => undefined,
      emitLocal: () => undefined,
      onSessionClosed: () => undefined,
      pruneSubagentApplyPending: () => undefined,
      onSessionDeletedState: () => undefined,
      usageRows: () => [],
      dropUsageRowCacheEntry: () => undefined,
      dropSearchIndex: () => undefined,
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
      forgetSessionRuntimeStateOnClose: () => undefined,
      resetSessionMetaOnUndo: () => undefined,
    };
    return { host, sessions, calls };
  }

  it('11. shared XAgent 从 isolated worktree 多根父会话派生时继承父 cwd 与 workspaceRoots 并通过 absorbChanges', async () => {
    const dir = tmpDir('coord-xagent-shared-');
    const mainRoot1 = join(dir, 'repo1');
    const mainRoot2 = join(dir, 'repo2');
    const wtRoot1 = join(dir, 'wt-parent', 'repo1');
    const wtRoot2 = join(dir, 'wt-parent', 'repo2');
    const settings = makeSettings({
      workspaces: [{ id: 'ws-1', name: 'ws-1', folders: [mainRoot1, mainRoot2], createdAt: 1000 }],
    });
    const parent = makeSession({
      meta: makeMeta({
        id: 'parent-1',
        engine: 'antigravity',
        chatMode: 'work',
        cwd: wtRoot1,
        workspaceId: 'ws-1',
        workspaceRoots: [wtRoot1, wtRoot2],
        worktree: {
          branch: 'feat/parent',
          entries: [
            { repoRoot: mainRoot1, path: wtRoot1, branch: 'feat/parent', sourceRepo: mainRoot1, managed: true, baseCommit: 'HEAD' },
            { repoRoot: mainRoot2, path: wtRoot2, branch: 'feat/parent', sourceRepo: mainRoot2, managed: true, baseCommit: 'HEAD' },
          ],
        },
      }),
    });
    const sessions = new Map<string, LiveSession>([['parent-1', parent]]);
    const absorbed: Array<{ hostId: string; sourceId: string; sourceCwd?: string }> = [];
    const { host } = makeLifecycleTestHost({
      dir,
      settings,
      sessions,
      onAbsorb: (hostId, sourceId, sourceCwd) => absorbed.push({ hostId, sourceId, sourceCwd }),
    });

    const coord = new SessionLifecycleOpsCoordinator(host);
    const child = await coord.create({
      engine: 'kimi',
      cwd: wtRoot1,
      workspaceId: 'ws-1',
      parentSessionId: 'parent-1',
      derivedKind: 'xagent',
    });

    expect(child.cwd).toBe(wtRoot1);
    expect(child.workspaceRoots).toEqual([wtRoot1, wtRoot2]);
    expect(child.worktree).toBeUndefined();

    await coord.absorbChanges('parent-1', child.id);
    expect(absorbed).toEqual([{ hostId: 'parent-1', sourceId: child.id, sourceCwd: wtRoot1 }]);
  });

  it('12. worktree 模式 XAgent 在 worktree 父会话下走 forkFrom 并将 cwd 与 workspaceRoots 映射到新派生 worktree', async () => {
    const dir = tmpDir('coord-xagent-fork-');
    const mainRoot1 = join(dir, 'repo1');
    const mainRoot2 = join(dir, 'repo2');
    const wtParent1 = join(dir, 'wt-parent', 'repo1');
    const wtParent2 = join(dir, 'wt-parent', 'repo2');
    const wtChild1 = join(dir, 'wt-child', 'repo1');
    const wtChild2 = join(dir, 'wt-child', 'repo2');
    const settings = makeSettings({
      workspaces: [{ id: 'ws-1', name: 'ws-1', folders: [mainRoot1, mainRoot2], createdAt: 1000 }],
    });
    const parentWorktree = {
      branch: 'feat/parent',
      entries: [
        { repoRoot: mainRoot1, path: wtParent1, branch: 'feat/parent', sourceRepo: mainRoot1, managed: true, baseCommit: 'HEAD' },
        { repoRoot: mainRoot2, path: wtParent2, branch: 'feat/parent', sourceRepo: mainRoot2, managed: true, baseCommit: 'HEAD' },
      ],
    };
    const forkedWorktree = {
      branch: 'feat/child-fork',
      entries: [
        { repoRoot: mainRoot1, path: wtChild1, branch: 'feat/child-fork', sourceRepo: mainRoot1, managed: true, baseCommit: 'HEAD' },
        { repoRoot: mainRoot2, path: wtChild2, branch: 'feat/child-fork', sourceRepo: mainRoot2, managed: true, baseCommit: 'HEAD' },
      ],
    };
    const parent = makeSession({
      meta: makeMeta({
        id: 'parent-wt',
        engine: 'antigravity',
        chatMode: 'work',
        cwd: wtParent1,
        workspaceId: 'ws-1',
        workspaceRoots: [wtParent1, wtParent2],
        worktree: parentWorktree,
      }),
    });
    const sessions = new Map<string, LiveSession>([['parent-wt', parent]]);
    const forkCalls: Array<{ branch: string; engine: EngineId }> = [];
    const { host, calls } = makeLifecycleTestHost({
      dir,
      settings,
      sessions,
      worktree: {
        forkFrom: async (wt, engine) => {
          forkCalls.push({ branch: wt.branch, engine });
          return {
            worktree: forkedWorktree,
            warnings: [],
            pathMap: [
              { from: wtParent1, to: wtChild1 },
              { from: wtParent2, to: wtChild2 },
            ],
          };
        },
      },
    });

    const coord = new SessionLifecycleOpsCoordinator(host);
    const child = await coord.create({
      engine: 'codex',
      cwd: wtParent1,
      workspaceId: 'ws-1',
      worktree: { mode: 'new' },
      parentSessionId: 'parent-wt',
      derivedKind: 'xagent',
    });

    expect(forkCalls).toEqual([{ branch: 'feat/parent', engine: 'codex' }]);
    expect(calls).not.toContain('wt.create');
    expect(calls).toContain('wt.mark');
    expect(child.cwd).toBe(wtChild1);
    expect(child.workspaceRoots).toEqual([wtChild1, wtChild2]);
    expect(child.worktree).toEqual(forkedWorktree);
  });

  it('13. 跨引擎 XAgent 命中使用者 store 信任时向目标引擎 confirm 传播原生信任，未信任且关自动信任仍拒', async () => {
    const dir = tmpDir('coord-xagent-trust-');
    const root1 = join(dir, 'r1');
    const root2 = join(dir, 'r2');
    const parent = makeSession({
      meta: makeMeta({
        id: 'parent-ag',
        engine: 'antigravity',
        chatMode: 'work',
        cwd: root1,
        workspaceRoots: [root1, root2],
      }),
    });
    const sessions = new Map<string, LiveSession>([['parent-ag', parent]]);
    const confirmed: Array<{ engine: EngineId; cwd: string }> = [];
    const { host } = makeLifecycleTestHost({
      dir,
      sessions,
      trust: {
        isTrusted: async () => ({ trusted: true, source: 'store' }),
        confirm: async (engine, cwd) => {
          confirmed.push({ engine, cwd });
          return { propagated: true };
        },
      },
    });

    const coord = new SessionLifecycleOpsCoordinator(host);
    await coord.create({
      engine: 'codex',
      cwd: root1,
      parentSessionId: 'parent-ag',
      derivedKind: 'xagent',
    });
    expect(confirmed).toEqual([
      { engine: 'codex', cwd: root1 },
      { engine: 'codex', cwd: root2 },
    ]);

    const untrustedHost = makeLifecycleTestHost({
      dir,
      settings: makeSettings({ workspaceAutoTrust: false }),
      sessions: new Map([['parent-ag', parent]]),
      trust: {
        isTrusted: async () => ({ trusted: false, source: 'engine' }),
        confirm: async () => ({ propagated: false }),
      },
    }).host;
    await expect(
      new SessionLifecycleOpsCoordinator(untrustedHost).create({
        engine: 'codex',
        cwd: root1,
        parentSessionId: 'parent-ag',
        derivedKind: 'xagent',
      }),
    ).rejects.toThrow(`untrusted:codex:${root1}`);
  });

  it('14. 纯聊天父会话(chatMode=chat)派生 XAgent 保持 chat 模式与独立 scratch 目录，零 trust 校验/污染且删子不伤父', async () => {
    const dir = tmpDir('coord-xagent-chat-');
    const parentScratch = join(dir, 'scratch', 'parent-chat');
    const parent = makeSession({
      meta: makeMeta({
        id: 'parent-chat',
        engine: 'codex',
        chatMode: 'chat',
        cwd: parentScratch,
      }),
    });
    const sessions = new Map<string, LiveSession>([['parent-chat', parent]]);
    const trustChecks: string[] = [];
    const trustConfirms: string[] = [];
    const destroyedRoots: string[] = [];
    const { host, calls } = makeLifecycleTestHost({
      dir,
      sessions,
      settings: makeSettings({ workspaceAutoTrust: true }),
      trust: {
        isTrusted: async (_e, cwd) => {
          trustChecks.push(cwd);
          return { trusted: false, source: 'engine' };
        },
        confirm: async (_e, cwd) => {
          trustConfirms.push(cwd);
          return { propagated: false };
        },
      },
      onDestroyRoot: (r) => destroyedRoots.push(r),
    });

    const coord = new SessionLifecycleOpsCoordinator(host);
    const child = await coord.create({
      engine: 'claude',
      cwd: '',
      worktree: { mode: 'new' },
      parentSessionId: 'parent-chat',
      derivedKind: 'xagent',
    });

    expect(child.chatMode).toBe('chat');
    expect(child.cwd).toBe(join(dir, 'scratch', child.id));
    expect(child.cwd).not.toBe(parentScratch);
    expect(child.workspaceRoots).toBeUndefined();
    expect(child.workspaceId).toBeUndefined();
    expect(child.worktree).toBeUndefined();
    expect(trustChecks).toEqual([]);
    expect(trustConfirms).toEqual([]);
    expect(calls).not.toContain('wt.create');

    await coord.delete(child.id);
    expect(destroyedRoots).toEqual([child.cwd]);
    expect(sessions.has('parent-chat')).toBe(true);
  });

  it('15. 跨引擎多根信任与 worktree 隔离边界：同引擎免冗余 confirm、root2 未信任拦截/自动授权、worktree 建前不污染源仓', async () => {
    const dir = tmpDir('coord-xagent-trust-bounds-');
    const root1 = join(dir, 'r1');
    const root2 = join(dir, 'r2');
    const passthrough = join(dir, 'notes');
    const parent = makeSession({
      meta: makeMeta({
        id: 'parent-multi',
        engine: 'antigravity',
        chatMode: 'work',
        cwd: root1,
        workspaceRoots: [root1, root2],
      }),
    });

    // 1) 同引擎不触发 store 冗余 confirm
    const sameEngineConfirms: string[] = [];
    const sameHost = makeLifecycleTestHost({
      dir,
      sessions: new Map([['parent-multi', parent]]),
      trust: {
        isTrusted: async () => ({ trusted: true, source: 'store' }),
        confirm: async (_e, cwd) => {
          sameEngineConfirms.push(cwd);
          return { propagated: true };
        },
      },
    }).host;
    await new SessionLifecycleOpsCoordinator(sameHost).create({
      engine: 'antigravity',
      cwd: root1,
      parentSessionId: 'parent-multi',
      derivedKind: 'xagent',
    });
    expect(sameEngineConfirms).toEqual([]);

    // 2) root2 未信任且关自动信任 → 阻断
    const untrustedRoot2Host = makeLifecycleTestHost({
      dir,
      settings: makeSettings({ workspaceAutoTrust: false }),
      sessions: new Map([['parent-multi', parent]]),
      trust: {
        isTrusted: async (_e, cwd) => ({ trusted: isSameWorkspacePath(cwd, root1), source: 'store' }),
        confirm: async () => ({ propagated: false }),
      },
    }).host;
    await expect(
      new SessionLifecycleOpsCoordinator(untrustedRoot2Host).create({
        engine: 'codex',
        cwd: root1,
        parentSessionId: 'parent-multi',
        derivedKind: 'xagent',
      }),
    ).rejects.toThrow(`untrusted:codex:${root2}`);

    // 3) root2 未信任且开自动信任 → confirm(codex, root2) + root1 store 传播
    const autoConfirms: string[] = [];
    const autoHost = makeLifecycleTestHost({
      dir,
      settings: makeSettings({ workspaceAutoTrust: true }),
      sessions: new Map([['parent-multi', parent]]),
      trust: {
        isTrusted: async (_e, cwd) => ({ trusted: isSameWorkspacePath(cwd, root1), source: 'store' }),
        confirm: async (_e, cwd) => {
          autoConfirms.push(cwd);
          return { propagated: true };
        },
      },
    }).host;
    await new SessionLifecycleOpsCoordinator(autoHost).create({
      engine: 'codex',
      cwd: root1,
      parentSessionId: 'parent-multi',
      derivedKind: 'xagent',
    });
    expect(autoConfirms).toEqual([root2, root1]);

    // 4) worktree 模式：forkFrom 失败时不提前对已 store-trusted 源仓落原生 confirm；成功后只对非托管直通目录补 confirm
    const wtConfirms: string[] = [];
    const failingForkHost = makeLifecycleTestHost({
      dir,
      sessions: new Map([['parent-multi', parent]]),
      trust: {
        isTrusted: async () => ({ trusted: true, source: 'store' }),
        confirm: async (_e, cwd) => {
          wtConfirms.push(cwd);
          return { propagated: true };
        },
      },
      worktree: {
        create: async () => {
          throw new Error('git failed');
        },
      },
    }).host;
    await expect(
      new SessionLifecycleOpsCoordinator(failingForkHost).create({
        engine: 'codex',
        cwd: root1,
        worktree: { mode: 'new' },
        parentSessionId: 'parent-multi',
        derivedKind: 'xagent',
      }),
    ).rejects.toThrow('git failed');
    expect(wtConfirms).toEqual([]);

    const mixedParent = makeSession({
      meta: makeMeta({
        id: 'parent-mixed',
        engine: 'antigravity',
        chatMode: 'work',
        cwd: root1,
        workspaceRoots: [root1, passthrough],
      }),
    });
    const mixedConfirms: string[] = [];
    const mixedHost = makeLifecycleTestHost({
      dir,
      sessions: new Map([['parent-mixed', mixedParent]]),
      trust: {
        isTrusted: async () => ({ trusted: true, source: 'store' }),
        confirm: async (_e, cwd) => {
          mixedConfirms.push(cwd);
          return { propagated: true };
        },
      },
      worktree: {
        create: async () => ({
          worktree: {
            branch: 'feat/wt',
            entries: [
              { repoRoot: root1, path: join(dir, 'wt-r1'), branch: 'feat/wt', sourceRepo: root1, managed: true, baseCommit: 'HEAD' },
            ],
          },
          warnings: [],
        }),
      },
    }).host;
    const wtChild = await new SessionLifecycleOpsCoordinator(mixedHost).create({
      engine: 'codex',
      cwd: root1,
      worktree: { mode: 'new' },
      parentSessionId: 'parent-mixed',
      derivedKind: 'xagent',
    });
    expect(wtChild.cwd).toBe(join(dir, 'wt-r1'));
    expect(wtChild.workspaceRoots).toEqual([join(dir, 'wt-r1'), passthrough]);
    expect(mixedConfirms).toEqual([passthrough]);
  });

  it('16. 嵌套 worktree 降级 warnings(契约369) 透传至父会话系统注记，且 delete(worktreeForce) 仅清理子 worktree', async () => {
    const dir = tmpDir('coord-xagent-warn-del-');
    const repo = join(dir, 'repo');
    const wtParent = join(dir, 'wt-parent', 'repo');
    const wtChild = join(dir, 'wt-child', 'repo');
    const parentWorktree = {
      branch: 'feat/parent',
      entries: [{ repoRoot: repo, path: wtParent, branch: 'feat/parent', sourceRepo: repo, managed: true, baseCommit: 'HEAD' }],
    };
    const childWorktree = {
      branch: 'feat/child',
      entries: [{ repoRoot: repo, path: wtChild, branch: 'feat/child', sourceRepo: repo, managed: true, baseCommit: 'HEAD' }],
    };
    const parent = makeSession({
      meta: makeMeta({
        id: 'parent-wt-2',
        engine: 'codex',
        chatMode: 'work',
        cwd: wtParent,
        worktree: parentWorktree,
      }),
    });
    const sessions = new Map<string, LiveSession>([['parent-wt-2', parent]]);
    const savedChildNotes: UnifiedMessage[] = [];
    const parentNotes: UnifiedMessage[] = [];
    const cleanedBranches: string[] = [];
    const { host, calls } = makeLifecycleTestHost({
      dir,
      sessions,
      worktree: {
        forkFrom: async () => ({
          worktree: childWorktree,
          warnings: ['父分支已删除，已从源仓库当前状态重建'],
          pathMap: [{ from: wtParent, to: wtChild }],
        }),
        cleanup: async (wt) => {
          cleanedBranches.push(wt.branch);
          calls.push('wt.cleanup');
        },
      },
      onSaveMessages: (_sid, msgs) => savedChildNotes.push(...msgs),
      onAppendSystemNote: (_sid, note) => parentNotes.push(note),
    });

    const coord = new SessionLifecycleOpsCoordinator(host);
    const child = await coord.create({
      engine: 'kimi',
      title: 'Subagent (auditor)',
      cwd: wtParent,
      worktree: { mode: 'new' },
      parentSessionId: 'parent-wt-2',
      derivedKind: 'xagent',
    });

    expect(savedChildNotes).toHaveLength(1);
    const childNote = savedChildNotes[0];
    expect(childNote?.kind).toBe('system');
    if (childNote?.kind === 'system') expect(childNote.text).toContain('父分支已删除');
    expect(parentNotes).toHaveLength(1);
    const parentNote = parentNotes[0];
    expect(parentNote?.kind).toBe('system');
    if (parentNote?.kind === 'system') {
      expect(parentNote.text).toContain('Subagent (auditor)');
      expect(parentNote.text).toContain('父分支已删除');
    }

    await coord.delete(child.id, { worktreeForce: true });
    expect(cleanedBranches).toEqual(['feat/child']);
    expect(sessions.has('parent-wt-2')).toBe(true);
    expect(calls).not.toContain('wt.precheck');
  });

  it('17. absorbChanges 等待子会话 scanSettle 落定并在父会话切到同工作区另一根目录时仍正确吸纳', async () => {
    const dir = tmpDir('coord-xagent-absorb-settle-');
    const root1 = join(dir, 'r1');
    const root2 = join(dir, 'r2');
    const parent = makeSession({
      meta: makeMeta({
        id: 'parent-absorb',
        engine: 'codex',
        chatMode: 'work',
        cwd: root2,
        workspaceRoots: [root1, root2],
      }),
    });
    const child = makeSession({
      meta: makeMeta({
        id: 'child-absorb',
        engine: 'claude',
        chatMode: 'work',
        cwd: root1,
        workspaceRoots: [root1, root2],
        derivedKind: 'xagent',
        parentId: 'parent-absorb',
      }),
    });
    const sessions = new Map<string, LiveSession>([
      ['parent-absorb', parent],
      ['child-absorb', child],
    ]);
    let resolveScan!: () => void;
    const scanPromise = new Promise<void>((r) => {
      resolveScan = r;
    });
    let scanDone = false;
    const absorbed: Array<{ hostId: string; sourceId: string; sourceCwd?: string; afterScan: boolean }> = [];
    const { host } = makeLifecycleTestHost({
      dir,
      sessions,
      scanSettle: new Map([['child-absorb', scanPromise]]),
      onAbsorb: (hostId, sourceId, sourceCwd) => {
        absorbed.push({ hostId, sourceId, sourceCwd, afterScan: scanDone });
      },
    });

    const coord = new SessionLifecycleOpsCoordinator(host);
    const absorbPromise = coord.absorbChanges('parent-absorb', 'child-absorb');
    await Promise.resolve();
    expect(absorbed).toEqual([]);

    scanDone = true;
    resolveScan();
    await absorbPromise;
    expect(absorbed).toEqual([
      { hostId: 'parent-absorb', sourceId: 'child-absorb', sourceCwd: root1, afterScan: true },
    ]);
  });

  it('18. trackTurnTextEvent 分块增量累积 >1 MiB、预节流 4KB 尾窗实时摘要，并以 materializeTurnText 无损拼回', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const snippets: string[] = [];
    const turnText = new Map<string, string>();
    const turnTextChunks = new Map<string, string[]>();
    const turnTextTail = new Map<string, string>();
    const liveSnippets = new Map<string, string>();
    const liveSnippetAt = new Map<string, number>();

    const host: TurnTextTrackerHost = {
      turnOpen: new Set<string>(),
      turnFresh: new Set<string>(),
      turnText,
      turnTextChunks,
      turnTextTail,
      turnFallback: new Map<string, string>(),
      turnPlanDoc: new Map<string, string>(),
      liveSnippets,
      liveSnippetAt,
      emitLiveSnippet: (_sid: string, snippet: string) => snippets.push(snippet),
    };

    trackTurnTextEvent(host, 's-big', { type: 'turn.started', turnId: 1 });
    // 11,000 chunks * 100 chars ≈ 1.1 MiB（含 CRLF 与多字节字符），模拟高频流式 delta
    const expectedParts: string[] = [];
    const chunk = '中文A\r\n' + 'b'.repeat(94) + '\n'; // 100 UTF-16 chars
    for (let i = 0; i < 11_000; i += 1) {
      const part = i === 10_999 ? 'FINAL-TAIL-LINE 🚀' : chunk;
      expectedParts.push(part);
      trackTurnTextEvent(host, 's-big', { type: 'text.delta', turnId: 1, text: part });
      // 在前 150ms 窗口内只触发首帧摘要一次
      if (i === 5_000) vi.setSystemTime(1_200);
      if (i === 10_998) vi.setSystemTime(1_400);
    }

    // 150ms 节流生效：11,000 次 delta 只产出了极少数实时摘要，且尾窗有界
    expect(snippets.length).toBeLessThanOrEqual(5);
    expect(liveSnippets.get('s-big')).toContain('FINAL-TAIL-LINE 🚀');
    expect((turnTextTail.get('s-big') ?? '').length).toBeLessThanOrEqual(4_196);
    expect(turnTextChunks.get('s-big')?.length).toBe(11_000);

    // turn.ended 物化全部块并释放 chunk 缓冲，逐字无损等于原始拼接
    trackTurnTextEvent(host, 's-big', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    const fullExpected = expectedParts.join('');
    expect(fullExpected.length).toBeGreaterThan(1_050_000);
    expect(materializeTurnText(host, 's-big')).toBe(fullExpected);
    expect(turnText.get('s-big')).toBe(fullExpected);
    expect(turnTextChunks.has('s-big')).toBe(false);
    expect(turnTextTail.has('s-big')).toBe(false);
    expect(liveSnippetAt.has('s-big')).toBe(false);

    // 再测一次半途 tool.upsert 前置落 fallback 与 resetTurnTextState 清理
    trackTurnTextEvent(host, 's-big', { type: 'turn.started', turnId: 2 });
    trackTurnTextEvent(host, 's-big', { type: 'text.delta', turnId: 2, text: 'PRE-TOOL' });
    trackTurnTextEvent(host, 's-big', {
      type: 'tool.upsert',
      turnId: 2,
      toolCallId: 'tc-1',
      toolName: 'bash',
      status: 'in_progress',
      title: 'run',
    });
    expect(host.turnFallback.get('s-big')).toBe('PRE-TOOL');
    resetTurnTextState(host, 's-big');
    expect(turnText.get('s-big')).toBe('');
    expect(turnTextChunks.has('s-big')).toBe(false);
    expect(turnTextTail.has('s-big')).toBe(false);
  });

  it('19. evaluateLongSilenceInvariantsForSessions 跳过真实长回合(open turn)，对无 open turns 的卡死 running 会话触发静默取证', () => {
    const stubAdapter: FacetedEngineAdapter = {
      start: async () => ({ engineSessionId: 'eng-1' }),
      prompt: async () => undefined,
      cancel: async () => undefined,
      setModel: async () => undefined,
      setMode: async () => undefined,
      setPlanMode: async () => undefined,
      answerPermission: () => undefined,
      dispose: async () => undefined,
    };
    const silentFindings: Array<{ sessionId: string; code: string }> = [];
    const monitor = new TurnInvariantMonitor({
      onSilentInvariant: (sessionId, _engine, violation) => {
        silentFindings.push({ sessionId, code: violation.code });
      },
    });
    const evalSpy = vi.spyOn(monitor, 'evaluateSilentFinalize');
    try {
      const now = 1_000_000;
      const pastThreshold = now - 10 * 60_000 - 1;
      const withinThreshold = now - 10 * 60_000 + 1;

      // 1) 真实长回合：status=running 且存在未闭合 turn → 必须跳过
      monitor.observe('s-real-long', 'kimi', { type: 'turn.started', turnId: 1 });
      monitor.observe('s-real-long', 'kimi', { type: 'session.status', status: 'running' });

      // 2) 卡死 running：回合已正常结束但漏发 idle，hasOpenTurns===false 且超 10 分钟 → 必须取证
      monitor.observe('s-stuck-running', 'kimi', { type: 'turn.started', turnId: 1 });
      monitor.observe('s-stuck-running', 'kimi', { type: 'session.status', status: 'running' });
      monitor.observe('s-stuck-running', 'kimi', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });

      // 3) 卡死但未满 10 分钟门槛 → 跳过
      monitor.observe('s-fresh-stuck', 'kimi', { type: 'turn.started', turnId: 1 });
      monitor.observe('s-fresh-stuck', 'kimi', { type: 'session.status', status: 'running' });
      monitor.observe('s-fresh-stuck', 'kimi', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });

      // 4) idle 但超 10 分钟（且上一回合未漏 idle）→ 正常评估但无违例
      monitor.observe('s-idle-clean', 'kimi', { type: 'turn.started', turnId: 1 });
      monitor.observe('s-idle-clean', 'kimi', { type: 'session.status', status: 'running' });
      monitor.observe('s-idle-clean', 'kimi', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
      monitor.observe('s-idle-clean', 'kimi', { type: 'session.status', status: 'idle' });

      // 5) awaiting 无开回合（跨回合等待）→ 跳过
      monitor.observe('s-awaiting', 'kimi', { type: 'turn.started', turnId: 1 });
      monitor.observe('s-awaiting', 'kimi', { type: 'session.status', status: 'awaiting' });
      monitor.observe('s-awaiting', 'kimi', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });

      const sessions = new Map<string, LiveSession>([
        ['s-real-long', makeSession({ meta: { id: 's-real-long', status: 'running' }, adapter: stubAdapter, adapterLastUsedAt: pastThreshold })],
        ['s-stuck-running', makeSession({ meta: { id: 's-stuck-running', status: 'running' }, adapter: stubAdapter, adapterLastUsedAt: pastThreshold })],
        ['s-fresh-stuck', makeSession({ meta: { id: 's-fresh-stuck', status: 'running' }, adapter: stubAdapter, adapterLastUsedAt: withinThreshold })],
        ['s-idle-clean', makeSession({ meta: { id: 's-idle-clean', status: 'idle' }, adapter: stubAdapter, adapterLastUsedAt: pastThreshold })],
        ['s-awaiting', makeSession({ meta: { id: 's-awaiting', status: 'awaiting' }, adapter: stubAdapter, adapterLastUsedAt: pastThreshold })],
        ['s-no-adapter', makeSession({ meta: { id: 's-no-adapter', status: 'running' }, adapter: undefined, adapterLastUsedAt: pastThreshold })],
      ]);

      evaluateLongSilenceInvariantsForSessions(sessions, monitor, now);

      expect(evalSpy.mock.calls.map(([id]) => id)).toEqual(['s-stuck-running', 's-idle-clean']);
      expect(silentFindings).toEqual([
        { sessionId: 's-stuck-running', code: 'session.status.running-at-finalize' },
      ]);
    } finally {
      monitor.dispose();
    }
  });

  it('20. SessionPromptCoordinator.prompt 经过 planPromptDispatch 后仍保留 <referenced_session> 上下文并展开 ⟦SL:id⟧ 胶囊', async () => {
    const dispatchedPrompts: Array<{ text: string }> = [];
    const dispatchedCommands: Array<{ name: string; args: string }> = [];
    const session = makeSession({
      meta: { id: 's-sl', engine: 'kimi', cwd: '/tmp/nonexistent-sl-test' },
      adapter: {
        start: async () => ({ engineSessionId: 'eng-sl' }),
        prompt: async (text: string) => {
          dispatchedPrompts.push({ text });
        },
        cancel: async () => undefined,
        setModel: async () => undefined,
        setMode: async () => undefined,
        setPlanMode: async () => undefined,
        answerPermission: () => undefined,
        dispose: async () => undefined,
      },
    });
    let recoverModelFn: (() => Promise<boolean>) | undefined;
    const host: PromptHost = {
      sessions: new Map([['s-sl', session]]),
      settings: { get: () => ({ documentAttachments: { kimiKap: 'auto', opencodePdf: 'auto', overrides: [] } }) },
      messageStore: { remove: () => true },
      changes: { dropMark: async () => undefined, markPrompt: async () => undefined },
      agyRecovery: {
        pending: async () => undefined,
        notePrompt: () => undefined,
        cancel: async () => undefined,
        noteSteer: () => undefined,
        noteGoal: () => undefined,
        recoverModelUnavailableBeforeTurn: async () => (recoverModelFn ? recoverModelFn() : false),
      },
      turnClock: new TurnClock({ isActiveTurn: () => false, now: () => 1000, newId: () => 'id-sl' }),
      steerEcho: new SteerEchoTracker({
        hasSession: () => true,
        engineOf: () => 'kimi',
        forward: () => undefined,
        recordAudit: () => undefined,
      }),
      turnOrdering: {
        hasPendingSteer: () => false,
        dispatchOwnerFor: () => undefined,
        clearDispatchOwner: () => undefined,
        setDispatchOwner: () => undefined,
        waitCancelQuiescence: async () => undefined,
        armCancelQuiescence: () => undefined,
        flushAcceptedBoundaryAfterTurnClose: () => undefined,
        queueBoundarySteer: () => undefined,
      },
      dispatchingCount: new Map(),
      worktreeOpsBusy: new Set(),
      pendingDispatchAborts: new Map(),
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
      materializeSessionLinks: async () => '<referenced_session id="r1">Auth slice</referenced_session>',
      effectiveWorkspaceRoots: () => [],
      replaySeedBudgetForSync: () => 10_000,
      getMessages: () => [],
      persistMetas: () => undefined,
      forward: () => undefined,
      touch: () => undefined,
      refreshTowerSnapshot: async () => emptyTowerSnapshot(),
    };
    const coord = new SessionPromptCoordinator(host);
    const links = [{ id: 'l_auth', targetSessionId: 'r1', targetTitle: 'Auth', mode: 'read' as const, readScope: 'recent_3' as const }];

    // 1) 普通提问：不丢 <referenced_session>，展开有效 ⟦SL:l_auth⟧ 并剥除孤立 ⟦SL:orphan⟧
    await coord.prompt('s-sl', 'Compare ⟦SL:l_auth⟧ and ⟦SL:orphan⟧', undefined, undefined, 'u1', 'user', { sessionLinks: links });
    expect(dispatchedPrompts[0]?.text).toContain('<referenced_session id="r1">Auth slice</referenced_session>');
    expect(dispatchedPrompts[0]?.text).toContain('Compare [📖 Auth] and');
    expect(dispatchedPrompts[0]?.text).not.toContain('⟦SL:');

    // 2) 带 contextSeed 时同样保留 seed + <referenced_session> + 展开后的胶囊
    session.meta.contextSeed = 'SEED_HISTORY';
    await coord.prompt('s-sl', 'Follow up ⟦SL:l_auth⟧', undefined, undefined, 'u2', 'user', { sessionLinks: links });
    expect(dispatchedPrompts[1]?.text).toContain('SEED_HISTORY');
    expect(dispatchedPrompts[1]?.text).toContain('<referenced_session id="r1">Auth slice</referenced_session>');
    expect(dispatchedPrompts[1]?.text).toContain('[📖 Auth]');
    expect(dispatchedPrompts[1]?.text).not.toContain('⟦SL:');
    session.meta.contextSeed = undefined;

    // 3) 原生斜杠（claude /compact）：保持 '/' 在字节 0 并后置 <referenced_session>
    session.meta.engine = 'claude';
    host.runtimeSnaps.set('s-sl', { commands: [{ name: 'compact', description: 'compact' }] });
    await coord.prompt('s-sl', '/compact ⟦SL:l_auth⟧', undefined, undefined, 'u3', 'user', { sessionLinks: links });
    expect(dispatchedPrompts[2]?.text.startsWith('/compact [📖 Auth]')).toBe(true);
    expect(dispatchedPrompts[2]?.text).toContain('<referenced_session id="r1">Auth slice</referenced_session>');
    expect(dispatchedPrompts[2]?.text).not.toContain('⟦SL:');

    // 4) route.type === 'command'（opencode）：cmdAware.command 与无 command 兜底两条路径均保留参考上下文与展开胶囊
    session.meta.engine = 'opencode';
    host.runtimeSnaps.set('s-sl', { commands: [{ name: 'review', description: 'review' }] });
    session.adapter = {
      ...session.adapter!,
      command: async (name: string, args: string) => {
        dispatchedCommands.push({ name, args });
      },
    } as FacetedEngineAdapter;
    await coord.prompt('s-sl', '/review ⟦SL:l_auth⟧', undefined, undefined, 'u4', 'user', { sessionLinks: links });
    expect(dispatchedCommands).toHaveLength(1);
    expect(dispatchedCommands[0]!.args).toContain('<referenced_session id="r1">Auth slice</referenced_session>');
    expect(dispatchedCommands[0]!.args).toContain('[📖 Auth]');
    expect(dispatchedCommands[0]!.args).not.toContain('⟦SL:');

    delete (session.adapter as { command?: unknown }).command;
    await coord.prompt('s-sl', '/review ⟦SL:l_auth⟧', undefined, undefined, 'u5', 'user', { sessionLinks: links });
    expect(dispatchedPrompts[3]?.text).toContain('<referenced_session id="r1">Auth slice</referenced_session>');
    expect(dispatchedPrompts[3]?.text).toContain('[📖 Auth]');
    expect(dispatchedPrompts[3]?.text).not.toContain('⟦SL:');

    // 5) route.type === 'command' 走无 command 兜底且 ensurePreparedForTurn 期间 contextSeed 变更重规划，不得覆盖回裸 text
    let prepareCount = 0;
    host.hasNativeAccountRecovery = () => true;
    recoverModelFn = async () => {
      session.meta.contextSeed = 'RECOVERED_SEED';
      return true;
    };
    session.adapter = {
      ...session.adapter!,
      preparePrompt: async () => {
        prepareCount += 1;
        if (prepareCount === 1) {
          throw Object.assign(new Error('model unavailable'), { code: 'antigravity-model-unavailable' });
        }
      },
    } as FacetedEngineAdapter;
    await coord.prompt('s-sl', '/review ⟦SL:l_auth⟧', undefined, undefined, 'u6', 'user', { sessionLinks: links });
    expect(prepareCount).toBe(2);
    expect(dispatchedPrompts[4]?.text).toContain('<referenced_session id="r1">Auth slice</referenced_session>');
    expect(dispatchedPrompts[4]?.text).toContain('[📖 Auth]');
    expect(dispatchedPrompts[4]?.text).not.toContain('⟦SL:');

    // 6) extractSearchText 展开 ⟦SL:id⟧ 并剥除孤立标记，不泄露裸标记进搜索摘要（纯孤立标记不回退裸原文）
    const searchSnippet = extractSearchText({
      kind: 'user',
      id: 'u-search',
      turnId: 1,
      text: 'Compare ⟦SL:l_auth⟧ and ⟦SL:orphan⟧',
      sessionLinks: links,
      createdAt: 1,
    });
    expect(searchSnippet).toBe('Compare [📖 Auth] and');
    expect(searchSnippet).not.toContain('⟦SL:');
    expect(
      extractSearchText({
        kind: 'user',
        id: 'u-search-orphan',
        turnId: 2,
        text: '⟦SL:orphan⟧',
        createdAt: 2,
      }),
    ).toBe('');

    // 7) route.type === 'skill'：冷启动等待 ensureRuntime 后再检查 promptSkill，且 fallback 经 contextSeed 重规划不被裸 /skill 覆盖
    const skillCwd = mkdtempSync(join(tmpdir(), 'sl-skill-'));
    try {
      mkdirSync(join(skillCwd, '.agents', 'skills', 'sl-test-skill'), { recursive: true });
      writeFileSync(
        join(skillCwd, '.agents', 'skills', 'sl-test-skill', 'SKILL.md'),
        '---\nname: sl-test-skill\ndescription: test skill\n---\nbody\n',
        'utf8',
      );
      const dispatchedSkills: Array<{ name: string; path: string; payload: string }> = [];
      session.meta.engine = 'pi';
      session.meta.cwd = skillCwd;
      session.meta.contextSeed = undefined;
      host.runtimeSnaps.set('s-sl', { commands: [] });
      host.hasNativeAccountRecovery = () => false;
      recoverModelFn = undefined;

      // (a) 冷启动：adapter 初始为 undefined，ensureRuntime 注入 promptSkill，必须等待后命中原生 promptSkill
      session.adapter = undefined;
      host.ensureRuntime = async () => {
        session.adapter = {
          start: async () => ({ engineSessionId: 'eng-sl-skill' }),
          prompt: async (text: string) => {
            dispatchedPrompts.push({ text });
          },
          promptSkill: async (name: string, path: string, payload: string) => {
            dispatchedSkills.push({ name, path, payload });
          },
          cancel: async () => undefined,
          setModel: async () => undefined,
          setMode: async () => undefined,
          setPlanMode: async () => undefined,
          answerPermission: () => undefined,
          dispose: async () => undefined,
        } as FacetedEngineAdapter;
      };
      await coord.prompt('s-sl', '/sl-test-skill Compare ⟦SL:l_auth⟧ and ⟦SL:orphan⟧', undefined, undefined, 'u7', 'user', {
        sessionLinks: links,
      });
      expect(dispatchedSkills).toHaveLength(1);
      expect(dispatchedSkills[0]!.name).toBe('sl-test-skill');
      expect(dispatchedSkills[0]!.payload).toContain('<referenced_session id="r1">Auth slice</referenced_session>');
      expect(dispatchedSkills[0]!.payload).toContain('Compare [📖 Auth] and');
      expect(dispatchedSkills[0]!.payload).not.toContain('⟦SL:');

      // (b) adapter 不支持 promptSkill → 进入 skillReadInstruction fallback，即使随后 ensurePreparedForTurn 变更 contextSeed 并切出 promptSkill adapter，也绝不把 engineText 覆写为裸 '/sl-test-skill ...'
      const promptsBeforeSkillFallback = dispatchedPrompts.length;
      let skillPrepareCount = 0;
      host.ensureRuntime = async () => undefined;
      host.hasNativeAccountRecovery = () => true;
      recoverModelFn = async () => {
        session.meta.contextSeed = 'SKILL_RECOVERED_SEED';
        session.adapter = {
          ...session.adapter!,
          promptSkill: async (name: string, path: string, payload: string) => {
            dispatchedSkills.push({ name, path, payload });
          },
        } as FacetedEngineAdapter;
        return true;
      };
      session.adapter = {
        start: async () => ({ engineSessionId: 'eng-sl-skill-fb' }),
        prompt: async (text: string) => {
          dispatchedPrompts.push({ text });
        },
        preparePrompt: async () => {
          skillPrepareCount += 1;
          if (skillPrepareCount === 1) {
            throw Object.assign(new Error('model unavailable'), { code: 'antigravity-model-unavailable' });
          }
        },
        cancel: async () => undefined,
        setModel: async () => undefined,
        setMode: async () => undefined,
        setPlanMode: async () => undefined,
        answerPermission: () => undefined,
        dispose: async () => undefined,
      } as FacetedEngineAdapter;
      await coord.prompt('s-sl', '/sl-test-skill Verify ⟦SL:l_auth⟧', undefined, undefined, 'u8', 'user', {
        sessionLinks: links,
      });
      expect(skillPrepareCount).toBe(2);
      expect(dispatchedSkills).toHaveLength(1);
      expect(dispatchedPrompts).toHaveLength(promptsBeforeSkillFallback + 1);
      const fallbackText = dispatchedPrompts[promptsBeforeSkillFallback]!.text;
      expect(fallbackText).toContain('<referenced_session id="r1">Auth slice</referenced_session>');
      expect(fallbackText).toContain('SKILL.md');
      expect(fallbackText).toContain('Verify [📖 Auth]');
      expect(fallbackText).not.toContain('⟦SL:');

      // (c) dispatchContext + sessionLink envelope injected transiently into engine without leaking into user bubble / appended message
      const promptsBeforeDc = dispatchedPrompts.length;
      const appendedSpy = vi.spyOn(host, 'appendUserMessageFromPrompt');
      await coord.prompt('s-sl', 'Fix bug cleanly', undefined, undefined, 'u_dc_1', 'user', {
        dispatchContext: '<dispatch_source_context id="A">Context snippet</dispatch_source_context>',
        sessionLink: {
          version: 1,
          linkId: 'sl_dc_1',
          source: { sessionId: 'A', title: 'Origin A' },
          awaitReturn: true,
        },
      });
      expect(dispatchedPrompts).toHaveLength(promptsBeforeDc + 1);
      const dcText = dispatchedPrompts[promptsBeforeDc]!.text;
      expect(dcText).toContain('<session_link_dispatch ');
      expect(dcText).toContain('<dispatch_source_context id="A">Context snippet</dispatch_source_context>');
      expect(dcText).toContain('Fix bug cleanly');
      const storedDcCall = appendedSpy.mock.calls.find((c) => c[1]?.userMessageId === 'u_dc_1');
      expect(storedDcCall?.[1]?.text).toBe('Fix bug cleanly');
      expect(JSON.stringify(storedDcCall)).not.toContain('dispatch_source_context');

      // (d) Outbox auto-dequeue forwards dispatchContext to host.prompt while IPC push strips dispatchContext; appendUserMessageFromPrompt strips dispatchReadBudget
      const outboxDir = mkdtempSync(join(tmpdir(), 'sl-q-dc-'));
      try {
        const outbox = new OutboxStore({ filePath: join(outboxDir, 'outbox.json') });
        const queuePrompts: Array<{ text: string; extras?: unknown }> = [];
        const sentSnapshots: unknown[] = [];
        const qMeta: SessionMeta = {
          id: 's-q',
          engine: 'claude',
          title: 'Queue Target',
          cwd: '/repo',
          chatMode: 'work',
          modelId: 'sonnet',
          permissionMode: 'default',
          planMode: false,
          status: 'idle',
          createdAt: 1000,
          updatedAt: 2000,
          pinned: false,
        };
        const qLive = createTestLiveSession(qMeta);
        const qHost: QueueCoordinatorHost = {
          sessions: new Map([['s-q', qLive]]),
          outbox,
          commandCausality: new CommandCausalityTracker(),
          isDispatching: () => false,
          isUndoing: () => false,
          isClosing: () => false,
          isCancelling: () => false,
          isCompacting: () => false,
          worktreeOpBlocking: () => false,
          hasActiveTurnRetry: () => false,
          isShuttingDown: () => false,
          prompt: async (_sid, text, _atts, _eff, _uid, _org, userMsgExtras) => {
            queuePrompts.push({ text, extras: userMsgExtras });
            return { delivered: true };
          },
          steer: async () => true,
          cancelSteer: vi.fn(async () => 'cancelled' as const),
          setGoal: async () => undefined,
          newId: () => 'id-q',
          dispatchDelayMs: 0,
        };
        const qCoord = new SessionQueueCoordinator(qHost);
        qCoord.enqueue({
          sessionId: 's-q',
          id: 'qm-dc',
          text: 'Queued delegated task',
          dispatchContext: '<dispatch_source_context id="A">Source slice</dispatch_source_context>',
          sessionLink: {
            version: 1,
            linkId: 'sl_q_1',
            source: { sessionId: 'A', title: 'Host A' },
            awaitReturn: true,
            dispatchReadBudget: 12_000,
          },
        });
        pushOutboxSnapshotToTarget(
          {
            isDestroyed: () => false,
            send: (_ch, _sid, items) => sentSnapshots.push(items),
          },
          's-q',
          outbox.get('s-q'),
        );
        expect(JSON.stringify(sentSnapshots)).not.toContain('dispatchContext');

        qCoord.tryDispatchNext('s-q');
        await vi.waitFor(() => expect(queuePrompts).toHaveLength(1));
        expect((queuePrompts[0]!.extras as { dispatchContext?: string }).dispatchContext).toContain(
          '<dispatch_source_context id="A">Source slice</dispatch_source_context>',
        );

        const persistStore = new MessageStore(() => outboxDir);
        const persistence = new SessionPersistenceCoordinator({
          sessions: new Map(),
          messageStore: persistStore,
          settings: { get: () => ({ workspaces: [] }) },
          userDataDir: outboxDir,
          turnText: new Map(),
          turnFallback: new Map(),
          turnPlanDoc: new Map(),
          liveSnippets: new Map(),
          getTarget: () => undefined,
          persistMetas: () => undefined,
          isScratchChatDir: () => false,
          onMessagesReplaced: () => undefined,
          messagesFile: (id: string) => join(outboxDir, `${id}.json`),
          diskMtimeMs: () => 0,
          readHostSubagentTranscript: async () => undefined,
          readWorkflowAgentTranscript: async () => ({ entries: [] }),
          stripLegacyStaleCapabilities: () => undefined,
        });
        persistence.appendUserMessageFromPrompt('s-q', {
          userMessageId: 'u-strip-budget',
          text: 'Task body',
          sessionLink: {
            version: 1,
            linkId: 'sl_q_1',
            source: { sessionId: 'A', title: 'Host A' },
            awaitReturn: true,
            dispatchReadBudget: 12_000,
          },
        });
        const appended = persistStore.get('s-q').find((m) => m.id === 'u-strip-budget');
        expect(appended?.kind === 'user' ? appended.sessionLink?.linkId : undefined).toBe('sl_q_1');
        expect(appended?.kind === 'user' ? appended.sessionLink?.dispatchReadBudget : 'unexpected').toBeUndefined();
      } finally {
        rmSync(outboxDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(skillCwd, { recursive: true, force: true });
    }
  });

  it('21. SessionPromptCoordinator ack=dispatch 在 resolve 回执前冲刷合批队列，使 dispatching:true 先于回执可达', async () => {
    const batchedEvents: Array<{ sessionId: string; type: string; active?: boolean; status?: string }> = [];
    const flushedEvents: Array<{ sessionId: string; type: string; active?: boolean; status?: string }> = [];
    let releasePrompt!: () => void;
    const promptPending = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    const session = makeSession({
      meta: { id: 's-ack-flush', engine: 'omp', status: 'idle', engineSessionId: 'eng-omp-1' },
      adapter: {
        start: async () => ({ engineSessionId: 'eng-omp-1' }),
        prompt: async () => promptPending,
        cancel: async () => undefined,
        setModel: async () => undefined,
        setMode: async () => undefined,
        setPlanMode: async () => undefined,
        answerPermission: () => undefined,
        dispose: async () => undefined,
      },
    });
    const steerEcho = new SteerEchoTracker({
      hasSession: () => true,
      engineOf: () => 'omp',
      forward: () => undefined,
      recordAudit: () => undefined,
    });
    const turnClock = new TurnClock({ isActiveTurn: () => false, now: () => 1000, newId: () => 'c-ack' });
    const host: PromptHost = {
      sessions: new Map([['s-ack-flush', session]]),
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
        flushAcceptedBoundaryAfterTurnClose: () => undefined,
        queueBoundarySteer: () => undefined,
      },
      dispatchingCount: new Map(),
      worktreeOpsBusy: new Set(),
      pendingDispatchAborts: new Map(),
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
      ensureRuntime: async () => {
        host.forward('s-ack-flush', { type: 'session.status', status: 'starting' });
        host.forward('s-ack-flush', { type: 'session.status', status: 'idle' });
      },
      cancelTurnRetry: () => undefined,
      turnRetryOf: () => undefined,
      appendUserMessageFromPrompt: () => undefined,
      effectiveWorkspaceRoots: () => [],
      replaySeedBudgetForSync: () => 0,
      getMessages: () => [],
      persistMetas: () => undefined,
      forward: (sid, ev) => {
        batchedEvents.push({
          sessionId: sid,
          type: ev.type,
          ...(ev.type === 'session.dispatching' ? { active: ev.active } : {}),
          ...(ev.type === 'session.status' ? { status: ev.status } : {}),
        });
      },
      flushBatchNow: vi.fn(() => {
        flushedEvents.push(...batchedEvents.splice(0));
      }),
      touch: () => undefined,
      refreshTowerSnapshot: async () => emptyTowerSnapshot(),
    };
    const coord = new SessionPromptCoordinator(host);
    let sawFlushedDispatchingAtResolve = false;
    const ackPromise = coord
      .prompt('s-ack-flush', 'hello', undefined, undefined, 'u-ack-flush', 'user', undefined, 'dispatch')
      .then((res) => {
        sawFlushedDispatchingAtResolve = flushedEvents.some(
          (e) => e.sessionId === 's-ack-flush' && e.type === 'session.dispatching' && e.active === true,
        );
        return res;
      });

    const result = await ackPromise;
    expect(result).toEqual({ delivered: true });
    expect(host.flushBatchNow).toHaveBeenCalledTimes(1);
    expect(sawFlushedDispatchingAtResolve).toBe(true);
    expect(flushedEvents.some((e) => e.type === 'session.status' && e.status === 'idle')).toBe(true);

    releasePrompt();
    await vi.waitFor(() =>
      expect(
        batchedEvents.some((e) => e.sessionId === 's-ack-flush' && e.type === 'session.dispatching' && e.active === false),
      ).toBe(true),
    );
  });

  it('★ OMP 存量卡死 sidechat（>1MiB contextSeed 且 contextSeedIsHandover:true）：发送前按单帧字节上限自动收窄并成功投递', async () => {
    const oversizedSeed = `<history>\n${'中'.repeat(400_000)}\n</history>\n请基于以上上下文回答用户接下来的消息。`;
    const dispatchedTexts: string[] = [];
    const persistMetasNow = vi.fn(async () => undefined);
    const session = makeSession({
      meta: {
        id: 's-omp-stuck',
        engine: 'omp',
        sidechat: true,
        status: 'idle',
        permissionMode: 'default',
        contextSeed: oversizedSeed,
        contextSeedIsHandover: true,
        branchSeedTokens: 360_000,
        contextWindow: 1_000_000,
      },
      adapter: {
        start: async () => ({ engineSessionId: 'eng-omp-stuck' }),
        prompt: async (text: string) => {
          dispatchedTexts.push(text);
        },
        cancel: async () => undefined,
        setModel: async () => undefined,
        setMode: async () => undefined,
        setPlanMode: async () => undefined,
        answerPermission: () => undefined,
        assertReadOnlyEnforced: async () => ({
          enforcement: 'native-tool-fence',
          active: true,
          toolMode: 'read-only-tools',
        }),
        dispose: async () => undefined,
      },
    });
    const steerEcho = new SteerEchoTracker({
      hasSession: () => true,
      engineOf: () => 'omp',
      forward: () => undefined,
      recordAudit: () => undefined,
    });
    const turnClock = new TurnClock({ isActiveTurn: () => false, now: () => 1000, newId: () => 'c-omp-stuck' });
    const host: PromptHost = {
      sessions: new Map([[session.meta.id, session]]),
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
        flushAcceptedBoundaryAfterTurnClose: () => undefined,
        queueBoundarySteer: () => undefined,
      },
      dispatchingCount: new Map(),
      worktreeOpsBusy: new Set(),
      pendingDispatchAborts: new Map(),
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
      replaySeedBudgetForSync: () => 500_000,
      getMessages: () => [],
      persistMetas: () => undefined,
      persistMetasNow,
      forward: () => undefined,
      touch: () => undefined,
      refreshTowerSnapshot: async () => emptyTowerSnapshot(),
    };
    const coord = new SessionPromptCoordinator(host);
    await coord.prompt(session.meta.id, '请帮我总结', undefined, undefined, 'u-omp-stuck', 'user');

    expect(dispatchedTexts).toHaveLength(1);
    const frameBytes = Buffer.byteLength(
      `${JSON.stringify({ type: 'prompt', id: 'p1', message: dispatchedTexts[0] })}\n`,
      'utf8',
    );
    expect(frameBytes).toBeLessThanOrEqual(1_048_576);
    expect(dispatchedTexts[0]).toContain('请帮我总结');
    expect(persistMetasNow).toHaveBeenCalled();
    expect(session.meta.contextSeed).toBeUndefined();
    expect(session.meta.branchSeedTokens).toBeLessThan(360_000);
  });

  it('★ 非 sidechat fork() 辅助器：OMP 忙态/中断收敛走 trimToClosedTurn，禁态跳过且文本种子钳制在 1MiB UTF-8 帧预算内', async () => {
    const spy = vi.fn(() => ({
      parentOverflowing: false,
      engineSessionId: '/tmp/fork-omp.jsonl',
      claudeForkKind: false as const,
      ompForkFile: true,
    }));
    const ompMeta: SessionMeta = {
      id: 'p-omp',
      engine: 'omp',
      title: 'long',
      cwd: '/tmp/repo',
      chatMode: 'work',
      modelId: 'm-1m',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
      pinned: false,
      locked: false,
      engineSessionId: 'omp-src',
      contextWindow: 1_000_000,
    };

    const trimmed = resolveForkFileLevel(
      ompMeta,
      '/tmp/repo',
      undefined,
      { seedOnly: true, sourceCompacting: false, slotChanged: false, runtimeEnsureFailed: false },
      spy,
    );
    expect(trimmed?.ompForkFile).toBe(true);
    expect(spy).toHaveBeenCalledWith(ompMeta, '/tmp/repo', undefined, { trimToClosedTurn: true });

    spy.mockClear();
    expect(
      resolveForkFileLevel(
        ompMeta,
        '/tmp/repo',
        undefined,
        { seedOnly: true, sourceCompacting: true, slotChanged: false, runtimeEnsureFailed: false },
        spy,
      ),
    ).toBeUndefined();
    expect(
      resolveForkFileLevel(
        { ...ompMeta, contextSeed: '<history>pending</history>' },
        '/tmp/repo',
        undefined,
        { seedOnly: true, sourceCompacting: false, slotChanged: false, runtimeEnsureFailed: false },
        spy,
      ),
    ).toBeUndefined();
    expect(
      resolveForkFileLevel(
        ompMeta,
        '/tmp/repo',
        undefined,
        { seedOnly: true, sourceCompacting: false, slotChanged: false, runtimeEnsureFailed: true },
        spy,
      ),
    ).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();

    const bundle = await buildForkTextSeed({
      srcMeta: ompMeta,
      history: [{ kind: 'user', id: 'u1', turnId: 1, text: '中文超长'.repeat(120_000), createdAt: 1 }],
      lookupMeta: () => undefined,
      resolveWindow: async () => 1_000_000,
      hydrateSubagents: (msgs) => msgs,
    });
    expect(bundle.forkSeed.text.length).toBeGreaterThan(0);
    const frameBytes = Buffer.byteLength(
      `${JSON.stringify({ type: 'prompt', id: 'p1', message: `${bundle.forkSeed.text}\n\n继续提问` })}\n`,
      'utf8',
    );
    expect(frameBytes).toBeLessThanOrEqual(1_048_576);
  });
});
