import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_DEVICE_MONITOR_CONFIG } from '@shared/deviceMetrics';
import { defaultSTTSettings } from '@shared/stt';
import type { AppSettings, EngineEvent, EngineId, SessionMeta, UnifiedMessage, WorktreeEntry } from '@shared/types';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { SessionLifecycleOpsCoordinator, type LifecycleOpsHost } from './sessionLifecycleOpsCoordinator';
import { SessionPromptCoordinator, type PromptHost } from './sessionPromptCoordinator';
import { SessionRuntimeLifecycle, type RuntimeLifecycleHost } from './sessionRuntimeLifecycle';
import { SessionWorktreeCoordinator, type WorktreeHost } from './sessionWorktreeCoordinator';
import { TurnClock } from './turnClock';
import { SteerEchoTracker } from './steerEchoTracker';
import type { LiveSession } from './sessionTypes';
import type { WorktreeError } from '../../worktree/WorktreeService';

vi.mock('../../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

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
    errorRetry: { enabled: false, maxAttempts: 0, initialDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 },
    titleGen: { mode: 'program', baseUrl: '', apiKey: '', model: '' },
    workspaces: [],
    opencodeHiddenModels: [],
    ompHiddenModels: [],
    piHiddenModels: [],
    engineOrder: ['codex', 'kimi', 'opencode', 'omp', 'antigravity', 'claude', 'dsh', 'pi'] as EngineId[],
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

function makeSession(patch: Partial<SessionMeta> = {}): LiveSession {
  const meta: SessionMeta = {
    id: 's1',
    engine: 'kimi',
    title: 'Host control',
    cwd: '/tmp/project',
    chatMode: 'work',
    modelId: 'kimi-k2',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...patch,
  };
  return { meta, adapter: undefined, adapterEpoch: 0, adapterLastUsedAt: 0, bgAlive: 0, bgPending: 0 };
}

function lifecycleHost(session: LiveSession): LifecycleOpsHost {
  const sessions = new Map([[session.meta.id, session]]);
  const messages: UnifiedMessage[] = [];
  const settings = makeSettings();
  return {
    sessions,
    settings: { get: () => settings },
    userDataDir: mkdtempSync(join(tmpdir(), 'host-control-')),
    trust: {
      isTrusted: async () => ({ trusted: true, source: 'store' }),
      confirm: async () => ({ propagated: false }),
    },
    worktree: {
      create: async () => ({ worktree: { mode: 'new', branch: 'b', entries: [] }, warnings: [] }),
      markOwnership: async () => undefined,
      precheckDelete: async () => ({ dirty: false, hasCommits: false, entries: [] }),
      cleanup: async () => undefined,
    },
    createUntrustedWorkspaceError: (engine, cwd) => new Error(`${engine}:${cwd}`),
    createWorktreeError: (code, message) => new Error(`${code}:${message}`),
    mapRootToWorktree: (_wt, root) => root,
    sharesWorktree: () => false,
    supportsAgentPreset: () => false,
    retainTowerSessionHint: () => undefined,
    messageStore: { evict: async () => undefined, delete: async () => undefined },
    changes: {
      listMerged: async () => [],
      diffMerged: async (_id, _root, path) => ({ path, before: null, after: null }),
      revertMerged: async () => ({ reverted: [], conflicts: [] }),
      acceptMerged: async () => undefined,
      revertSafety: () => null,
      undoLastRevert: async () => [],
      link: () => undefined,
      absorb: () => undefined,
      undoPreview: async () => null,
      undoRevert: async () => ({ reverted: [], conflicts: [] }),
      dropMark: async () => undefined,
      destroyRoot: async () => undefined,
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
    compactingSessions: new Set(),
    worktreeOpsBusy: new Set(),
    retiredPromptMarks: new Map(),
    recoveredChangeSessions: new Set(),
    scanSettle: new Map(),
    getTarget: () => undefined,
    require: (id) => sessions.get(id)!,
    policyOf: (meta) => sessionPolicyFor(meta),
    effectiveWorkspaceRoots: (meta) => [meta.cwd],
    makeScratchDir: (id) => join(tmpdir(), id),
    forkWindowFor: async () => undefined,
    nativeHandover: () => undefined,
    startRuntime: async () => undefined,
    trackStarting: async (_s, p) => p,
    saveMessages: async () => undefined,
    getMessages: () => messages,
    messagesFile: (id) => join(tmpdir(), `${id}.json`),
    isDispatching: () => false,
    raceActiveForHost: () => false,
    cancelTurnRetry: () => undefined,
    checkpointInFlightUsage: () => undefined,
    markRetiredEpoch: () => undefined,
    bumpAdapterEpoch: () => 1,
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
}

function promptHost(session: LiveSession): PromptHost {
  const sessions = new Map([[session.meta.id, session]]);
  const turnClock = new TurnClock({ isActiveTurn: () => true, now: () => 1, newId: () => 'clock' });
  const steerEcho = new SteerEchoTracker({
    hasSession: (id) => sessions.has(id),
    engineOf: (id) => sessions.get(id)?.meta.engine,
    forward: () => undefined,
    recordAudit: () => undefined,
  });
  return {
    sessions,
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
    closingSessions: new Set(),
    undoingSessions: new Set(),
    compactingSessions: new Set(),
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
    require: (id) => sessions.get(id)!,
    ensureRuntime: async () => undefined,
    cancelTurnRetry: () => undefined,
    turnRetryOf: () => undefined,
    appendUserMessageFromPrompt: () => undefined,
    effectiveWorkspaceRoots: () => [],
    replaySeedBudgetForSync: () => 0,
    getMessages: () => [],
    persistMetas: () => undefined,
    forward: (_id, _event: EngineEvent) => undefined,
    touch: () => undefined,
    refreshTowerSnapshot: async () => undefined,
    isCancelling: () => true,
  };
}

function runtimeHost(session: LiveSession): RuntimeLifecycleHost {
  const sessions = new Map([[session.meta.id, session]]);
  return {
    sessions,
    settings: { get: () => ({ workspaceAutoTrust: false, engineDefaults: undefined }) },
    userDataDir: tmpdir(),
    messageStore: {
      readStartupFactsAsync: async () => ({ hasHistory: false, maxTurnId: 0 }),
      isResident: () => false,
      evict: async () => undefined,
      flushAll: async () => undefined,
      flush: () => undefined,
    },
    turnInvariants: { reset: () => undefined, forget: () => undefined },
    agyRecovery: { pending: async () => undefined, dispose: async () => undefined },
    turnClock: new TurnClock({ isActiveTurn: () => true, now: () => 1, newId: () => 'clock' }),
    steerEcho: { hasPending: () => false },
    usageLedger: { flush: async () => undefined },
    usageRollbackLedger: { flush: async () => undefined },
    usageCheckpointLedger: { append: async () => undefined, flush: async () => undefined },
    closingSessions: new Set(),
    undoingSessions: new Set(),
    compactingSessions: new Set(),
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
    retryPromptMarkers: new Map(),
    handoverReceipts: new Map(),
    goalStatus: new Map(),
    runtimeWireRecorders: new Map(),
    isShuttingDown: () => false,
    setShuttingDown: () => undefined,
    isDispatching: () => false,
    hasPendingDispatchAbort: () => false,
    require: (id) => sessions.get(id)!,
    ensureRuntime: async () => undefined,
    startRuntime: async () => undefined,
    buildAdapter: async () => {
      throw new Error('buildAdapter must not be reached by a rejected start');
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
    checkpointRow: (turnId, model, calls, input, output, cached, contextUsed, ts) => ({
      turnId,
      model,
      calls,
      input,
      output,
      cached,
      contextUsed,
      ts,
    }),
    flushBatch: () => undefined,
    persistMetas: () => undefined,
    persistMetasNow: async () => undefined,
    persistUsageRowCacheNow: async () => undefined,
    clearBackgroundTimers: () => undefined,
    disposeAccountPool: async () => undefined,
    setActiveAccountSlot: () => undefined,
    bumpOrderingEpoch: () => undefined,
    hasPendingSteer: () => false,
    resetEngineBgTasks: () => undefined,
    close: async () => undefined,
    getMessages: () => [],
    forward: () => undefined,
    onEngineEvent: () => undefined,
    adapterEpochFor: () => 0,
    worktree: { ensureAlive: async () => undefined, markOwnership: async () => undefined },
    trust: { isTrusted: async () => ({ trusted: true }), confirm: async () => undefined },
    createUntrustedWorkspaceError: (engine, cwd) => new Error(`${engine}:${cwd}`),
    isMissingResumeTarget: () => false,
    matchesLiveSessionRef: () => false,
    supportsModelNotFoundHeal: () => false,
    refreshOmpCatalog: async () => null,
  };
}

function worktreeHost(session: LiveSession): WorktreeHost {
  const sessions = new Map([[session.meta.id, session]]);
  const settings = makeSettings();
  const errorFactory = (code: WorktreeError['code'], message: string): WorktreeError =>
    Object.assign(new Error(message), { code });
  return {
    sessions,
    settings: { get: () => settings, set: (patch) => ({ ...settings, ...patch }) },
    messageStore: { stamp: () => 'revision' },
    changes: { rebindRoot: async () => undefined, destroyRoot: async () => undefined },
    dispatchingCount: new Map(),
    worktreeOpsBusy: new Set(),
    closingSessions: new Set(),
    undoingSessions: new Set(),
    compactingSessions: new Set(),
    rehomeTrimCache: new Map(),
    require: (id) => sessions.get(id)!,
    policyOf: (meta) => sessionPolicyFor(meta),
    getMessages: () => [],
    currentModelFor: () => 'kimi-k2',
    isSessionBusy: () => false,
    dispatchingBegin: () => undefined,
    dispatchingEnd: () => undefined,
    pinEngineSessionCwd: () => undefined,
    retireAdapter: () => undefined,
    bumpAdapterEpoch: () => 1,
    cancelTurnRetry: () => undefined,
    prepareCwdRehome: async () => undefined,
    trackStarting: async (_s, p) => p,
    rehomeRuntime: async () => undefined,
    replaySeedBudgetFor: async () => 0,
    forward: () => undefined,
    persistMetas: () => undefined,
    appendSystemNote: async () => undefined,
    userDataDir: tmpdir(),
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
    isWorktreeError: (err): err is WorktreeError => err instanceof Error && 'code' in err,
    createWorktreeError: errorFactory,
  };
}

describe('HostControlKernel production wiring', () => {
  it('startRuntime rejects closing and undoing sessions before adapter construction', async () => {
    const session = makeSession();
    const host = runtimeHost(session);
    const lifecycle = new SessionRuntimeLifecycle(host);
    host.closingSessions.add(session.meta.id);
    await expect(lifecycle.startRuntime(session)).rejects.toThrow(/closing|关闭/);
    host.closingSessions.clear();
    host.undoingSessions.add(session.meta.id);
    await expect(lifecycle.startRuntimeInner(session)).rejects.toThrow(/rolled back|回退/);
  });

  it('prompt applies host gates while manual prompt still waits for cancel quiescence', async () => {
    const session = makeSession();
    const compactingSessions = new Set<string>();
    const closingSessions = new Set<string>();
    const host: PromptHost = { ...promptHost(session), compactingSessions, closingSessions };
    const coordinator = new SessionPromptCoordinator(host);
    compactingSessions.add(session.meta.id);
    await expect(coordinator.prompt(session.meta.id, 'blocked')).rejects.toThrow(/compacting|压缩/);
    compactingSessions.clear();
    await expect(coordinator.prompt(session.meta.id, 'allowed while cancelling')).resolves.toEqual({ delivered: true });
    closingSessions.add(session.meta.id);
    await expect(coordinator.prompt(session.meta.id, 'blocked while closing')).rejects.toThrow(/closing|关闭/);
  });

  it('undo and compact reject their active mutex states', async () => {
    const session = makeSession();
    const host = lifecycleHost(session);
    const coordinator = new SessionLifecycleOpsCoordinator(host);
    host.undoingSessions.add(session.meta.id);
    await expect(coordinator.undoToMessage(session.meta.id, 'm1')).rejects.toThrow(/rolled back|回退/);
    host.undoingSessions.clear();
    host.compactingSessions!.add(session.meta.id);
    await expect(coordinator.compact(session.meta.id)).rejects.toThrow(/compaction|压缩/);
    rmSync(host.userDataDir, { recursive: true, force: true });
  });

  it('archive rejects locked, worktree-busy and compacting sessions', () => {
    const session = makeSession();
    const host = lifecycleHost(session);
    const coordinator = new SessionLifecycleOpsCoordinator(host);
    session.meta.locked = true;
    expect(() => coordinator.setArchived(session.meta.id, true)).toThrow(/locked|锁定/);
    session.meta.locked = false;
    host.worktreeOpsBusy!.add(session.meta.id);
    expect(() => coordinator.setArchived(session.meta.id, true)).toThrow(/workspace|工作区/);
    host.worktreeOpsBusy!.clear();
    host.compactingSessions!.add(session.meta.id);
    expect(() => coordinator.setArchived(session.meta.id, true)).toThrow(/running|执行中/);
    expect(session.meta.archived).not.toBe(true);
    rmSync(host.userDataDir, { recursive: true, force: true });
  });

  it('worktree operations reject closing, undoing and compacting sessions without running the operation', async () => {
    const session = makeSession();
    const closingSessions = new Set<string>();
    const undoingSessions = new Set<string>();
    const compactingSessions = new Set<string>();
    const host: WorktreeHost = { ...worktreeHost(session), closingSessions, undoingSessions, compactingSessions };
    const coordinator = new SessionWorktreeCoordinator(host);
    const operation = vi.fn(async () => 'done');
    for (const active of [closingSessions, undoingSessions, compactingSessions]) {
      active.add(session.meta.id);
      await expect(coordinator.runWorktreeOp(session, '迁移', 'migrating', operation)).rejects.toThrow(/current turn|执行中/);
      active.clear();
    }
    expect(operation).not.toHaveBeenCalled();
    await expect(coordinator.runWorktreeOp(session, '迁移', 'migrating', operation)).resolves.toBe('done');
  });

  it('close remains allowed and idempotent even when other operations are mutex-blocked', async () => {
    const session = makeSession({ status: 'running' });
    const host = lifecycleHost(session);
    const coordinator = new SessionLifecycleOpsCoordinator(host);
    host.undoingSessions.add(session.meta.id);
    host.compactingSessions!.add(session.meta.id);
    await coordinator.close(session.meta.id);
    await coordinator.close(session.meta.id);
    expect(session.meta.status).toBe('closed');
    expect(host.closingSessions.size).toBe(0);
    expect(host.closingInFlight.size).toBe(0);
    rmSync(host.userDataDir, { recursive: true, force: true });
  });

  it('statically proves all seven commands are evaluated in production coordinators', () => {
    const root = fileURLToPath(new URL('.', import.meta.url));
    const sf = ts.createSourceFile(
      'hostControlWiring.ts',
      [
        'sessionRuntimeLifecycle.ts',
        'sessionPromptCoordinator.ts',
        'sessionQueueCoordinator.ts',
        'sessionLifecycleOpsCoordinator.ts',
        'sessionWorktreeCoordinator.ts',
      ].map((file) => ts.sys.readFile(join(root, file)) ?? '').join('\n'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const commands = new Set<string>();
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'evaluateHostControlCommand') {
        const command = node.arguments[1];
        if (command && ts.isStringLiteral(command)) commands.add(command.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    expect(commands).toEqual(new Set(['startRuntime', 'prompt', 'undo', 'compact', 'archive', 'worktreeOp', 'close']));
  });
});
