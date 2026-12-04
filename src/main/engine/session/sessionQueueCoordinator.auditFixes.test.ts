/**
 * 对抗审计缺陷（B1/B2/B3/B4/B5/B7）回归测试 —— 直接驱动真实的
 * `OutboxStore` + `CommandCausalityTracker` + `SessionQueueCoordinator` +
 * `SessionEventRouter` + `SessionRuntimeLifecycle`，零绕过内部逻辑。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => join(tmpdir(), 'cyberslots-test-userdata'), getVersion: () => '0.1.0', getName: () => 'CyberSlots' },
  BrowserWindow: class {},
}));
vi.mock('../../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { DEFAULT_DEVICE_MONITOR_CONFIG } from '@shared/deviceMetrics';
import { defaultSTTSettings } from '@shared/stt';
import type { AppSettings, EngineEvent, EngineId, PromptDeliveryResult, SessionMeta, TowerSnapshot } from '@shared/types';
import { OutboxStore } from '../../outbox/OutboxStore';
import { RetryChain } from '../lifecycle/retryChain';
import { CommandCausalityTracker } from './commandCausality';
import { SessionEventRouter, type EventRouterHost } from './sessionEventRouter';
import { SessionQueueCoordinator, type QueueCoordinatorHost } from './sessionQueueCoordinator';
import { SessionRuntimeLifecycle, type RuntimeLifecycleHost } from './sessionRuntimeLifecycle';
import type { LiveSession } from './sessionTypes';

const tmpDirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeMeta(patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    engine: 'kimi',
    title: 'Audit Test',
    cwd: '/tmp/proj',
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

function makeCoordinatorHarness(opts: {
  sessionPatch?: Omit<Partial<LiveSession>, 'meta'> & { meta?: Partial<SessionMeta> };
  dispatchDelayMs?: number;
  promptImpl?: QueueCoordinatorHost['prompt'];
  setGoalImpl?: QueueCoordinatorHost['setGoal'];
  hostPatch?: Partial<QueueCoordinatorHost>;
} = {}) {
  const dir = makeTmpDir('qcoord-audit-');
  const outboxPath = join(dir, 'outbox.json');
  const outbox = new OutboxStore({ filePath: outboxPath, debounceMs: 50 });
  const commandCausality = new CommandCausalityTracker();
  const sessions = new Map<string, LiveSession>([['s1', makeSession(opts.sessionPatch)]]);
  let idSeq = 0;
  let activeRetry = false;
  let closing = false;
  let shuttingDown = false;
  const consumedEvents: string[] = [];

  const promptCalls: Array<{ text: string; commandId?: string }> = [];
  const promptMock: QueueCoordinatorHost['prompt'] =
    opts.promptImpl ??
    (async (sid, text, _atts, _eff, _uid, _origin, _extras, _ack, _skip, commandId, onAccepted): Promise<PromptDeliveryResult> => {
      if (commandId) commandCausality.registerDispatch(commandId, sid, 'queue');
      promptCalls.push({ text, commandId });
      onAccepted?.();
      return { delivered: true };
    });

  const setGoalMock: QueueCoordinatorHost['setGoal'] =
    opts.setGoalImpl ??
    (async (_sid, _obj, _atts, _uid, _cmdId, onAccepted) => {
      onAccepted?.();
    });

  const host: QueueCoordinatorHost = {
    sessions,
    outbox,
    commandCausality,
    isDispatching: () => false,
    isUndoing: () => false,
    isClosing: () => closing,
    isCancelling: () => false,
    worktreeOpBlocking: () => false,
    hasActiveTurnRetry: () => activeRetry,
    isShuttingDown: () => shuttingDown,
    prompt: promptMock,
    steer: async () => false,
    cancelSteer: async () => 'unknown',
    setGoal: setGoalMock,
    onQueueConsumed: (_sid, item) => consumedEvents.push(item.id),
    newId: () => `id-${++idSeq}`,
    dispatchDelayMs: opts.dispatchDelayMs ?? 100,
    ...opts.hostPatch,
  };

  const coordinator = new SessionQueueCoordinator(host);
  return {
    outboxPath,
    outbox,
    commandCausality,
    sessions,
    coordinator,
    promptCalls,
    consumedEvents,
    setRetryActive: (v: boolean) => {
      activeRetry = v;
    },
    setClosing: (v: boolean) => {
      closing = v;
    },
    setShuttingDown: (v: boolean) => {
      shuttingDown = v;
    },
  };
}

function makeEventRouterHarness(
  sessions: Map<string, LiveSession>,
  coordinator: SessionQueueCoordinator,
  commandCausality: CommandCausalityTracker,
) {
  let batchQueue: Parameters<EventRouterHost['setBatchQueue']>[0] = [];
  let batchTimer: ReturnType<typeof setTimeout> | null = null;
  const retryChains = new Map<string, RetryChain>();

  const host: EventRouterHost = {
    sessions,
    settings: { get: () => makeSettings() },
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
    retryChains,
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
    commandCausality,
    queueCoordinator: coordinator,
    isShuttingDown: () => false,
    getTarget: () => undefined,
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
  return { router, host, retryChains };
}

describe('SessionQueueCoordinator / Router / Causality 对抗审计修复回归', () => {
  it('B1: 延迟窗口退出与引擎受理前抛错均保留 Outbox 队列项，绝不提前消费丢单', async () => {
    vi.useFakeTimers();

    // 1) dispatchDelayMs 窗口内关闭/销毁（clearAll + flushSync）：项仍在盘上，未被消费
    const h1 = makeCoordinatorHarness({ dispatchDelayMs: 500 });
    h1.sessions.get('s1')!.meta.status = 'running';
    const enq1 = h1.coordinator.enqueue({ sessionId: 's1', text: 'must-survive-quit' });
    expect(h1.outbox.get('s1')).toHaveLength(1);

    h1.sessions.get('s1')!.meta.status = 'idle';
    h1.coordinator.tryDispatchNext('s1');
    vi.advanceTimersByTime(350); // 旧实现已在此时删除队列项
    expect(h1.outbox.get('s1').map((x) => x.id)).toEqual([enq1.enqueued!.id]);

    h1.coordinator.clearAll();
    h1.outbox.flushSync();
    const reloaded = new OutboxStore({ filePath: h1.outboxPath });
    expect(reloaded.get('s1').map((x) => x.text)).toEqual(['must-survive-quit']);
    expect(h1.promptCalls).toHaveLength(0);

    // 2) 进入 prompt() 后但在 onAccepted 之前抛错（如 CLI 缺失 / cwd 失效）：仍保留在队列且 command 回退为 queued
    let rejectPreAccept = true;
    const h2 = makeCoordinatorHarness({
      dispatchDelayMs: 50,
      promptImpl: async (sid, _text, _atts, _eff, _uid, _origin, _extras, _ack, _skip, cmdId, onAccepted) => {
        if (cmdId) h2.commandCausality.registerDispatch(cmdId, sid, 'queue');
        if (rejectPreAccept) {
          throw new Error('CLI executable missing');
        }
        onAccepted?.();
        return { delivered: true };
      },
    });
    const enq2 = h2.coordinator.enqueue({ sessionId: 's1', text: 'pre-accept-err', commandId: 'cmd-b1' });
    await vi.advanceTimersByTimeAsync(60);

    expect(h2.outbox.get('s1').map((x) => x.id)).toEqual([enq2.enqueued!.id]);
    expect(h2.consumedEvents).toEqual([]);
    expect(h2.commandCausality.entryOf('cmd-b1')?.status).toBe('queued');

    // 不得出现 500ms 死循环连环轰炸
    await vi.advanceTimersByTimeAsync(1000);
    expect(h2.outbox.get('s1').map((x) => x.id)).toEqual([enq2.enqueued!.id]);

    // 恢复正常受理后：直到 onAccepted 触发才删除并推进 causality
    rejectPreAccept = false;
    h2.coordinator.tryDispatchNext('s1');
    await vi.advanceTimersByTimeAsync(60);
    expect(h2.outbox.get('s1')).toHaveLength(0);
    expect(h2.consumedEvents).toEqual([enq2.enqueued!.id]);
  });

  it('B1 post-accept: 已受理后抛错不再将同一条消息放回队列（防重复执行）', async () => {
    vi.useFakeTimers();
    const h = makeCoordinatorHarness({
      dispatchDelayMs: 50,
      promptImpl: async (_sid, _text, _atts, _eff, _uid, _origin, _extras, _ack, _skip, _cmdId, onAccepted) => {
        onAccepted?.();
        throw new Error('stream aborted mid-turn');
      },
    });
    h.coordinator.enqueue({ sessionId: 's1', text: 'already-accepted', commandId: 'cmd-post' });
    await vi.advanceTimersByTimeAsync(60);
    expect(h.outbox.get('s1')).toHaveLength(0);
  });

  it('B2: starting→idle、onHostAttached 持久化恢复、Goal complete/blocked 与重试取消均可出队', async () => {
    vi.useFakeTimers();
    const h = makeCoordinatorHarness({
      sessionPatch: { meta: { status: 'starting' } },
      dispatchDelayMs: 20,
    });
    const { router, retryChains } = makeEventRouterHarness(h.sessions, h.coordinator, h.commandCausality);

    // 1) starting 期间入队（noRetry 探测被 status 阻塞）→ session.status='idle' 触发出队
    h.coordinator.enqueue({ sessionId: 's1', text: 'queued-while-starting' });
    expect(h.outbox.get('s1')).toHaveLength(1);
    router.onEngineEvent('s1', { type: 'session.status', status: 'idle' } as EngineEvent);
    await vi.advanceTimersByTimeAsync(30);
    expect(h.promptCalls.map((c) => c.text)).toEqual(['queued-while-starting']);

    // 2) onRuntimeIdle：即使 status 事件在 trackStarting cleared s.starting 前发出，finally 后也能出队
    const live = h.sessions.get('s1')!;
    let releaseStart!: () => void;
    live.starting = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const rlHost: Pick<RuntimeLifecycleHost, 'onRuntimeIdle'> = {
      onRuntimeIdle: (sid) => h.coordinator.onSessionStatus(sid, 'idle'),
    };
    const rl = new SessionRuntimeLifecycle(rlHost as RuntimeLifecycleHost);
    void rl.trackStarting(live, live.starting);
    h.coordinator.enqueue({ sessionId: 's1', text: 'queued-during-starting-promise' });
    live.meta.status = 'idle';
    // trackStarting 未完成前 status='idle' 仍被 live.starting 阻塞
    h.coordinator.onSessionStatus('s1', 'idle');
    await vi.advanceTimersByTimeAsync(30);
    expect(h.promptCalls).toHaveLength(1);

    releaseStart();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(30);
    expect(h.promptCalls.map((c) => c.text)).toEqual([
      'queued-while-starting',
      'queued-during-starting-promise',
    ]);

    // 3) 重启恢复：Outbox 预置条目 + 会话 idle → onHostAttached 主动探测出队
    const hBoot = makeCoordinatorHarness({ dispatchDelayMs: 20 });
    hBoot.outbox.enqueue({ sessionId: 's1', text: 'persisted-across-restart' });
    hBoot.coordinator.onHostAttached();
    await vi.advanceTimersByTimeAsync(30);
    expect(hBoot.promptCalls.map((c) => c.text)).toEqual(['persisted-across-restart']);

    // 4) 重试取消 + Goal complete 出队
    h.sessions.get('s1')!.meta.status = 'idle';
    h.setRetryActive(true);
    h.coordinator.enqueue({ sessionId: 's1', text: 'after-retry-cancel' });
    const retryChain = new RetryChain({
      now: () => Date.now(),
      setTimeout,
      clearTimeout,
    });
    retryChain.start({
      retryId: 'retry-audit-1',
      failedTurnId: 1,
      maxAttempts: 3,
      message: 'transient error',
      config: { initialDelayMs: 5000, maxDelayMs: 30_000, jitterRatio: 0 },
    });
    retryChains.set('s1', retryChain);
    h.setRetryActive(false);
    router.cancelTurnRetry('s1', 'user-cancel');
    await vi.advanceTimersByTimeAsync(30);
    expect(h.promptCalls.at(-1)?.text).toBe('after-retry-cancel');

    h.sessions.get('s1')!.meta.status = 'running';
    h.coordinator.enqueue({ sessionId: 's1', text: 'after-goal-complete' });
    h.sessions.get('s1')!.meta.status = 'idle';
    router.onEngineEvent('s1', {
      type: 'goal.update',
      goal: { objective: 'obj', status: 'complete', tokensUsed: 0, timeUsedSeconds: 0, roundsStarted: 1, maxGoalRounds: 5 },
    } as EngineEvent);
    await vi.advanceTimersByTimeAsync(30);
    expect(h.promptCalls.at(-1)?.text).toBe('after-goal-complete');
  });

  it('B3 + B4: 无 backgroundKind 的 background turn_ended 扣留出队；backgroundPending=true 延迟结算 causality 到 turn_end 落地', async () => {
    vi.useFakeTimers();
    const h = makeCoordinatorHarness({ dispatchDelayMs: 20 });
    const { router } = makeEventRouterHarness(h.sessions, h.coordinator, h.commandCausality);
    const settledEvents: Array<{ ok: boolean; reason: string }> = [];
    h.commandCausality.onSettled('cmd-b4', (s) => settledEvents.push({ ok: s.ok, reason: s.reason }));

    // commandId 绑定到 s1 turn 7
    const enq = h.coordinator.enqueue({ sessionId: 's1', text: 'cmd-turn', commandId: 'cmd-b4' });
    await vi.advanceTimersByTimeAsync(30);
    expect(h.commandCausality.entryOf('cmd-b4')?.status).toBe('dispatched');
    h.commandCausality.bindTurnStarted('s1', 0, 7, 'cmd-b4');
    expect(h.commandCausality.entryOf('cmd-b4')?.status).toBe('bound');
    expect(h.outbox.get('s1')).toHaveLength(0);
    void enq;

    // 排入下一条等待本回合收口的消息
    h.sessions.get('s1')!.meta.status = 'running';
    h.coordinator.enqueue({ sessionId: 's1', text: 'next-after-bg' });

    // 后台回合中间收口（backgroundPending=true, backgroundKind=undefined）：不得结算 cmd-b4 也不得提前派发 next-after-bg
    h.sessions.get('s1')!.meta.status = 'idle';
    router.onEngineEvent('s1', {
      type: 'turn.ended',
      turnId: 7,
      stopReason: 'background',
      backgroundPending: true,
    } as EngineEvent);
    await vi.advanceTimersByTimeAsync(40);
    expect(h.commandCausality.entryOf('cmd-b4')?.status).toBe('bound');
    expect(settledEvents).toEqual([]);
    expect(h.promptCalls.map((c) => c.text)).toEqual(['cmd-turn']);

    // onDeferredRealized 调用 flushDeferredSettlement 后，cmd-b4 才终态结算
    const flushed = h.commandCausality.flushDeferredSettlement('s1');
    expect(flushed).toHaveLength(1);
    expect(flushed[0]?.settledCommandIds).toContain('cmd-b4');
    expect(settledEvents).toEqual([{ ok: true, reason: 'completed' }]);
    expect(h.commandCausality.entryOf('cmd-b4')).toBeUndefined();

    // backgroundPending=false 但仍无 backgroundKind（如续跑前过渡空隙）：继续扣留出队
    router.onEngineEvent('s1', {
      type: 'turn.ended',
      turnId: 7,
      stopReason: 'background',
      backgroundPending: false,
    } as EngineEvent);
    await vi.advanceTimersByTimeAsync(40);
    expect(h.promptCalls.map((c) => c.text)).toEqual(['cmd-turn']);

    // 有明确 backgroundKind 且非 pending 时放行出队
    router.onEngineEvent('s1', {
      type: 'turn.ended',
      turnId: 8,
      stopReason: 'background',
      backgroundPending: false,
      backgroundKind: 'task',
    } as EngineEvent);
    await vi.advanceTimersByTimeAsync(40);
    expect(h.promptCalls.map((c) => c.text)).toEqual(['cmd-turn', 'next-after-bg']);
  });

  it('B5: onSessionClosed 只取消 inflight 命令，仍在 Outbox 排队的 queued 命令保持 queued 供恢复后重用', async () => {
    vi.useFakeTimers();
    const h = makeCoordinatorHarness({ dispatchDelayMs: 500 });
    const inflightSettled: Array<{ reason: string; ok: boolean }> = [];
    h.commandCausality.onSettled('cmd-inflight', (s) => inflightSettled.push({ reason: s.reason, ok: s.ok }));

    // 先有一条已派发在途（dispatched）+ 一条仍在排队（queued）
    h.coordinator.enqueue({ sessionId: 's1', text: 'inflight-msg', commandId: 'cmd-inflight' });
    await vi.advanceTimersByTimeAsync(510);
    expect(h.commandCausality.entryOf('cmd-inflight')?.status).toBe('dispatched');

    h.sessions.get('s1')!.meta.status = 'running';
    h.coordinator.enqueue({ sessionId: 's1', text: 'queued-survives-close', commandId: 'cmd-queued' });
    expect(h.commandCausality.entryOf('cmd-queued')?.status).toBe('queued');

    h.coordinator.onSessionClosed('s1');
    await Promise.resolve();
    expect(h.commandCausality.entryOf('cmd-inflight')).toBeUndefined();
    expect(inflightSettled).toEqual([{ reason: 'closed', ok: false }]);
    expect(h.commandCausality.entryOf('cmd-queued')?.status).toBe('queued');
    expect(h.outbox.get('s1')).toHaveLength(1);
  });

  it('B7: Outbox 去重丢弃时不得向 CommandCausalityTracker 写入幽灵 queued 账目', () => {
    const h = makeCoordinatorHarness({ sessionPatch: { meta: { status: 'running' } } });
    const r1 = h.coordinator.enqueue({ sessionId: 's1', text: 'same-text', clientId: 'dup-client-b7', commandId: 'cmd-first' });
    const r2 = h.coordinator.enqueue({ sessionId: 's1', text: 'same-text', clientId: 'dup-client-b7', commandId: 'cmd-dup' });

    expect(r1.enqueued?.commandId).toBe('cmd-first');
    expect(r2.items).toHaveLength(1);
    expect(r2.enqueued?.id).toBe(r1.enqueued?.id);
    expect(r2.commandId).toBe('cmd-first');
    expect(h.commandCausality.entryOf('cmd-first')?.status).toBe('queued');
    expect(h.commandCausality.entryOf('cmd-dup')).toBeUndefined();
  });

  it('B8: 队列项落库后但在引擎受理前中止并已回滚（delivered:false, persisted:true, rolledBack:true）时，绝不提前出队也不遗留 orphaned dispatched 因果项', async () => {
    vi.useFakeTimers();
    const h = makeCoordinatorHarness({
      dispatchDelayMs: 50,
      promptImpl: async (sid, _text, _atts, _eff, _uid, _origin, _extras, _ack, _skip, cmdId) => {
        if (cmdId) h.commandCausality.registerDispatch(cmdId, sid, 'queue');
        return { delivered: false, reason: 'aborted', persisted: true, rolledBack: true, phase: 'marking' };
      },
    });

    const enq = h.coordinator.enqueue({ sessionId: 's1', text: 'abort-after-persist', commandId: 'cmd-b8' });
    await vi.advanceTimersByTimeAsync(60);

    expect(h.outbox.get('s1').map((x) => x.id)).toEqual([enq.enqueued!.id]);
    expect(h.consumedEvents).toEqual([]);
    expect(h.commandCausality.entryOf('cmd-b8')?.status).toBe('queued');

    // steerQueued 空闲直发同样遵守同一判据
    const h2 = makeCoordinatorHarness({
      promptImpl: async (sid, _text, _atts, _eff, _uid, _origin, _extras, _ack, _skip, cmdId) => {
        if (cmdId) h2.commandCausality.registerDispatch(cmdId, sid, 'queue');
        return { delivered: false, reason: 'aborted', persisted: true };
      },
    });
    const enq2 = h2.coordinator.enqueue({ sessionId: 's1', text: 'steer-idle-abort', commandId: 'cmd-b8-steer' });
    const steerRes = await h2.coordinator.steerQueued('s1', enq2.enqueued!.id);
    expect(steerRes.outcome).toBe('rejected');
    expect(h2.outbox.get('s1').map((x) => x.id)).toEqual([enq2.enqueued!.id]);
    expect(h2.commandCausality.entryOf('cmd-b8-steer')?.status).toBe('queued');
  });

  it('engine 取消冻结自动派发，同代迟到确认消费原 outbox 并重绑真实回合', async () => {
    vi.useFakeTimers();
    const h = makeCoordinatorHarness({ dispatchDelayMs: 0 });
    const enq = h.coordinator.enqueue({ sessionId: 's1', text: 'late-confirm', commandId: 'cmd-late' });
    const id = enq.enqueued!.id;
    h.outbox.setSteering('s1', id, true);
    h.commandCausality.attachSteeredCommand('cmd-late', 's1', 0);

    h.coordinator.onSteerCancelled('s1', id, 'engine');
    h.coordinator.tryDispatchNext('s1');
    await vi.advanceTimersByTimeAsync(10);
    expect(h.promptCalls).toEqual([]);
    expect(h.outbox.get('s1').map((item) => item.id)).toEqual([id]);
    // engine 取消同步解除 steered 因果绑定（退回 queued，防止后续/重试回合误绑），
    // 待同代真实迟到确认到达时由 onSteerConfirmed 精确重绑到真实回合。
    expect(h.commandCausality.entryOf('cmd-late')?.status).toBe('queued');

    h.coordinator.onSteerConfirmed('s1', id, 2);
    expect(h.outbox.get('s1')).toEqual([]);
    expect(h.commandCausality.entryOf('cmd-late')).toMatchObject({ status: 'steered', turnId: 2 });
  });

  it('engine 取消 hold 到期自动释放，无需手工补调 tryDispatchNext 即可自动派发', async () => {
    vi.useFakeTimers();
    const h = makeCoordinatorHarness({ dispatchDelayMs: 0 });
    const enq = h.coordinator.enqueue({ sessionId: 's1', text: 'release-after-hold', commandId: 'cmd-hold' });
    const id = enq.enqueued!.id;
    h.outbox.setSteering('s1', id, true);
    h.coordinator.onSteerCancelled('s1', id, 'engine');
    h.coordinator.tryDispatchNext('s1');
    expect(h.promptCalls).toEqual([]);

    await vi.advanceTimersByTimeAsync(4_001);
    expect(h.promptCalls).toHaveLength(1);
    expect(h.promptCalls[0]?.text).toBe('release-after-hold');
  });

  it('split-handoff 窗口内 session.status(idle) 与 onDispatchingEnded 不抢跑出队，超时后自动到期续发', async () => {
    vi.useFakeTimers();
    let awaitingHandoff = true;
    const h = makeCoordinatorHarness({
      dispatchDelayMs: 0,
      hostPatch: {
        isAwaitingSplitTurnHandoff: () => awaitingHandoff,
        steerPolicyOf: () => ({ ackMode: 'confirmable', turnTopology: 'hybrid', handoffTimeoutMs: 50 }),
      },
    });
    const steered = h.coordinator.enqueue({ sessionId: 's1', text: 'in-handoff', commandId: 'cmd-steer' });
    const queued = h.coordinator.enqueue({ sessionId: 's1', text: 'waiting-next', commandId: 'cmd-next' });
    h.outbox.setSteering('s1', steered.enqueued!.id, true);

    // 交接期先收到 idle / dispatchingEnded，blockReason 必须拦截
    h.coordinator.onSessionStatus('s1', 'idle');
    h.coordinator.onDispatchingEnded('s1');
    await vi.advanceTimersByTimeAsync(600);
    expect(h.promptCalls).toEqual([]);
    expect(h.outbox.get('s1').map((x) => x.id)).toEqual([steered.enqueued!.id, queued.enqueued!.id]);

    // 交接超时触发 engine cancel + 退出 handoff：先持 hold 不抢发，4s 到期后自动续发
    awaitingHandoff = false;
    h.coordinator.onSteerCancelled('s1', steered.enqueued!.id, 'engine');
    h.coordinator.onSplitHandoffChanged('s1', false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.promptCalls).toEqual([]);

    await vi.advanceTimersByTimeAsync(3_010);
    expect(h.promptCalls.map((c) => c.text)).toEqual(['in-handoff']);
  });

  it('user cancel m2 不误清 m1 的 engine-cancel hold 定时器，到期仍自动派发 m1', async () => {
    vi.useFakeTimers();
    const h = makeCoordinatorHarness({ dispatchDelayMs: 0 });
    const e1 = h.coordinator.enqueue({ sessionId: 's1', text: 'first-m1', commandId: 'cmd-m1' });
    const e2 = h.coordinator.enqueue({ sessionId: 's1', text: 'second-m2', commandId: 'cmd-m2' });
    const id1 = e1.enqueued!.id;
    const id2 = e2.enqueued!.id;
    h.outbox.setSteering('s1', id1, true);
    h.outbox.setSteering('s1', id2, true);
    h.commandCausality.attachSteeredCommand('cmd-m1', 's1', 0);
    h.commandCausality.attachSteeredCommand('cmd-m2', 's1', 0);

    // m1 收到 engine cancel 进入 4s 冻结保护期（同时避免触发立即出队）
    h.coordinator.onSteerCancelled('s1', id1, 'engine');
    expect(h.promptCalls).toEqual([]);

    // m2 在保护期内由用户撤回，但会话仍运行（未 idle/turn.ended），m1 保护定时器不得被清掉
    await vi.advanceTimersByTimeAsync(1_000);
    h.sessions.get('s1')!.meta.status = 'running';
    h.coordinator.onSteerCancelled('s1', id2, 'user');
    expect(h.commandCausality.entryOf('cmd-m2')?.status).toBe('queued');
    expect(h.promptCalls).toEqual([]);

    // 将状态恢复空闲但仍处于 4s 窗内 -> 到期自动派发，不得依赖人工补调 tryDispatchNext
    h.sessions.get('s1')!.meta.status = 'idle';
    await vi.advanceTimersByTimeAsync(3_100);
    expect(h.promptCalls.map((c) => c.text)).toEqual(['first-m1']);
  });

  it('onTurnEnded treats stopReason cancelled/interrupted as userStopped even without opts.userStopped', async () => {
    vi.useFakeTimers();
    for (const stopReason of ['cancelled', 'interrupted'] as const) {
      const h = makeCoordinatorHarness({ dispatchDelayMs: 50, sessionPatch: { meta: { status: 'running' } } });
      h.coordinator.enqueue({ sessionId: 's1', text: `held-${stopReason}`, id: `q-${stopReason}` });

      h.sessions.get('s1')!.meta.status = 'idle';
      h.coordinator.onTurnEnded('s1', { stopReason });
      h.coordinator.onDispatchingEnded('s1');
      await vi.advanceTimersByTimeAsync(100);

      expect(h.coordinator.isUserStopped('s1')).toBe(true);
      expect(h.promptCalls).toEqual([]);
      expect(h.outbox.get('s1').map((x) => x.id)).toEqual([`q-${stopReason}`]);

      // 引擎自起 turn.started 不得解除停止闩锁，仅宿主显式用户新输入可解除。
      h.coordinator.onTurnStarted('s1');
      expect(h.coordinator.isUserStopped('s1')).toBe(true);
      h.coordinator.onUserPromptDispatched('s1');
      expect(h.coordinator.isUserStopped('s1')).toBe(false);
    }
  });

  it('enqueueCron({ effort }) forwards materialized effort on dequeue dispatch and idle steerQueued fallback', async () => {
    const efforts: Array<string | undefined> = [];
    const h = makeCoordinatorHarness({
      dispatchDelayMs: 0,
      sessionPatch: { meta: { status: 'running' } },
      promptImpl: async (_sid, _text, _atts, effort, _uid, _origin, _extras, _ack, _skip, _cmdId, onAccepted) => {
        efforts.push(effort);
        onAccepted?.();
        return { delivered: true };
      },
    });
    h.coordinator.enqueueCron('s1', 'cron-job', undefined, 'Nightly', { effort: 'high' });

    // 1. Dequeue after active turn ends preserves effort
    h.sessions.get('s1')!.meta.status = 'idle';
    h.coordinator.onTurnEnded('s1', { stopReason: 'end_turn' });
    await vi.waitFor(() => expect(efforts).toEqual(['high']));

    // 2. Idle steerQueued fallback also forwards queued effort
    h.sessions.get('s1')!.meta.status = 'running';
    h.coordinator.enqueueCron('s1', 'cron-steer', undefined, 'Nightly2', { effort: 'xhigh' });
    const queued = h.outbox.get('s1')[0]!;
    h.sessions.get('s1')!.meta.status = 'idle';
    await h.coordinator.steerQueued('s1', queued.id);
    expect(efforts).toEqual(['high', 'xhigh']);
  });

  it('enqueueCron({ modelId, effort }) defers setModel to dequeue and fails closed without blocking next queued item', async () => {
    const events: string[] = [];
    let failNextSetModel = false;
    const h = makeCoordinatorHarness({
      dispatchDelayMs: 0,
      sessionPatch: { meta: { status: 'running', modelId: 'old-model' } },
      hostPatch: {
        setModel: async (sid, modelId) => {
          events.push(`setModel:${modelId}`);
          if (failNextSetModel) throw new Error('invalid model');
          h.sessions.get(sid)!.meta.modelId = modelId;
        },
      },
      promptImpl: async (_sid, text, _atts, effort, _uid, _origin, _extras, _ack, _skip, _cmdId, onAccepted) => {
        events.push(`prompt:${text}:${effort ?? ''}`);
        onAccepted?.();
        return { delivered: true };
      },
    });

    // 1. Busy enqueue does not call setModel yet; dequeue switches model before prompt
    h.coordinator.enqueueCron('s1', 'cron-ok', undefined, 'Nightly', { modelId: 'kimi-k2', effort: 'high' });
    expect(events).toEqual([]);
    h.sessions.get('s1')!.meta.status = 'idle';
    h.coordinator.onTurnEnded('s1', { stopReason: 'end_turn' });
    await vi.waitFor(() => expect(events).toEqual(['setModel:kimi-k2', 'prompt:cron-ok:high']));

    // 2. When setModel fails on dequeue, fail-closed: settle command with error, skip prompt, advance queue to next item
    events.length = 0;
    failNextSetModel = true;
    h.sessions.get('s1')!.meta.status = 'running';
    const badCmdId = h.coordinator.enqueueCron('s1', 'cron-bad', undefined, 'Bad', { modelId: 'bad-model', effort: 'max' });
    h.coordinator.enqueue({ sessionId: 's1', text: 'user-after' });
    let settled: { ok: boolean; reason: string; error?: string } | undefined;
    h.commandCausality.onSettled(badCmdId, (s) => {
      settled = { ok: s.ok, reason: s.reason, error: s.error };
    });

    h.sessions.get('s1')!.meta.status = 'idle';
    h.coordinator.onTurnEnded('s1', { stopReason: 'end_turn' });
    await vi.waitFor(() => expect(events).toEqual(['setModel:bad-model', 'prompt:user-after:']));
    expect(settled).toMatchObject({ ok: false, reason: 'error' });
    expect(settled?.error).toContain('bad-model');
    expect(settled?.error).toContain('invalid model');
  });

  it('enqueueCron 区分定时（cron）与手动（auto）并在出队与空闲 steerQueued 两条路径保持一致', async () => {
    const dispatched: Array<{ text: string; origin: string | undefined }> = [];
    const h = makeCoordinatorHarness({
      dispatchDelayMs: 0,
      sessionPatch: { meta: { status: 'running' } },
      promptImpl: async (_sid, text, _atts, _effort, _uid, origin, _extras, _ack, _skip, _cmdId, onAccepted) => {
        dispatched.push({ text, origin });
        onAccepted?.();
        return { delivered: true };
      },
    });

    // 1) 自动出队路径：定时 cron → 'cron'，手动 cron → 'auto'，旧无字段 cron → 'cron'，auto → 'auto'，用户 → 'user'
    const schedCmd = h.coordinator.enqueueCron('s1', 'sched-cron', undefined, 'Nightly');
    const manualCmd = h.coordinator.enqueueCron('s1', 'manual-cron', undefined, 'RunNow', { manual: true });
    h.coordinator.enqueue({ sessionId: 's1', text: 'legacy-cron', source: 'cron', cronTaskName: 'Legacy' });
    h.coordinator.enqueue({ sessionId: 's1', text: 'auto-item', source: 'auto' });
    h.coordinator.enqueue({ sessionId: 's1', text: 'user-item' });

    expect(h.commandCausality.entryOf(schedCmd)?.origin).toBe('cron');
    expect(h.commandCausality.entryOf(manualCmd)?.origin).toBe('auto');
    expect(h.outbox.get('s1')[0]?.unattendedAuto).toBe(true);
    expect(h.outbox.get('s1')[1]?.unattendedAuto).toBe(false);

    h.sessions.get('s1')!.meta.status = 'idle';
    for (let i = 0; i < 5; i++) {
      h.coordinator.onTurnEnded('s1', { stopReason: 'end_turn' });
      await vi.waitFor(() => expect(dispatched.length).toBe(i + 1));
    }
    expect(dispatched).toEqual([
      { text: 'sched-cron', origin: 'cron' },
      { text: 'manual-cron', origin: 'auto' },
      { text: 'legacy-cron', origin: 'cron' },
      { text: 'auto-item', origin: 'auto' },
      { text: 'user-item', origin: 'user' },
    ]);

    // 2) 空闲 steerQueued 回落路径：定时 cron → 'cron'，手动 cron → 'auto'
    dispatched.length = 0;
    h.sessions.get('s1')!.meta.status = 'running';
    h.coordinator.enqueueCron('s1', 'steer-sched', undefined, 'Nightly');
    h.coordinator.enqueueCron('s1', 'steer-manual', undefined, 'RunNow', { manual: true });
    const [schedItem, manualItem] = h.outbox.get('s1');
    h.sessions.get('s1')!.meta.status = 'idle';
    await h.coordinator.steerQueued('s1', schedItem!.id);
    await h.coordinator.steerQueued('s1', manualItem!.id);
    expect(dispatched).toEqual([
      { text: 'steer-sched', origin: 'cron' },
      { text: 'steer-manual', origin: 'auto' },
    ]);
  });

  it('engine-maintenance 门禁：opencode 凭据待同步重启期间阻塞出队，维护完成后立即恢复派发', async () => {
    let maintenancePending = true;
    const h = makeCoordinatorHarness({
      dispatchDelayMs: 0,
      sessionPatch: { meta: { engine: 'opencode', status: 'idle' } },
      hostPatch: {
        isEngineMaintenancePending: (engine) => engine === 'opencode' && maintenancePending,
      },
    });

    h.coordinator.enqueue({ sessionId: 's1', text: 'queued-during-maintenance' });
    await new Promise((r) => setTimeout(r, 30));
    expect(h.promptCalls).toHaveLength(0);

    // 维护完成并触发清除通知 → 立刻出队，无需等到下一轮轮询定时器
    maintenancePending = false;
    h.coordinator.onEngineMaintenanceCleared('opencode');
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(1));
    expect(h.promptCalls[0]?.text).toBe('queued-during-maintenance');
  });
});
