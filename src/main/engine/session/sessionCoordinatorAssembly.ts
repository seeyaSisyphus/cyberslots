import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type {
  AppSettings,
  EngineEvent,
  EngineEventEnvelope,
  EngineId,
  EngineSwitchPlan,
  PermissionMode,
  PromptDeliveryResult,
  QueuedMessage,
  ResolvedSubagentDef,
  SessionMeta,
  SlashCommandInfo,
  SubagentApplyStatus,
  TowerSnapshot,
  UnifiedMessage,
  WorkflowAgentTranscript,
} from '@shared/types';
import { IPC } from '@shared/ipc';
import type { SessionPolicy } from '@shared/sessionPolicy';
import { OutboxStore } from '../../outbox';
import { isPathWithin, pathKeyOf } from '../../util/pathFlavor';
import type { NotifyOptions } from '../../notify';
import type { SettingsStore } from '../../config/settings';
import type { DirectUsageRecorder } from '../../usage/directUsage';
import { UsageLedger, type LedgerEngineId, type UsageRow } from '../../usage/usageLedger';
import type { DerivedUsageSnapshot } from '../../usage/derivedCostRollup';
import type { TrustService } from '../../trust/trustService';
import type { WorktreeError, worktreeService } from '../../worktree/WorktreeService';
import type { PromptOrigin } from '../automatedPromptGuard';
import type { BuiltinMcpProvider } from '../builtinMcp';
import { notifyBuiltinMcpTurnEnded, releaseBuiltinMcpSession } from '../builtinMcp';
import type { ChangeTracker } from '../changeTracker';
import type { FacetedEngineAdapter, SteerCancelResult } from '../EngineAdapter';
import type { MessageStartupFacts, MessageStore } from '../messageStore';
import type { RetryCancelReason, RetryRecord } from '../lifecycle/retryChain';
import { addProtocolIssueListener, shouldCaptureProtocolIssueIncident } from '../ir/protocolIssue';
import type { PermissionHandler } from '../permissionRouter';
import type { FlightRecorder } from '../runtimeWire/flightRecorder';
import type { CwdRehomeHost } from '../sessionRehome';
import type { TurnInvariantMonitor } from '../turnInvariantMonitor';
import type { SessionAccountRecovery } from '../engineAccountRecovery';
import type { CommandCausalityTracker } from './commandCausality';
import { SessionPromptCoordinator, type PromptHost } from './sessionPromptCoordinator';
import { hasInFlightSteerCancel } from './hostControlState';
import { settleRaceHandoffOnTurnEnd } from './sessionRaceHandoffHelper';
import type { SessionLinkDraftItem } from '@shared/sessionLink';
import { canSessionTriggerXAgent, isXAgentDispatchUnavailableError } from '@shared/xagentDispatch';
import { SessionPersistenceCoordinator } from './sessionPersistenceHelpers';
import { SessionUsageLedgerCoordinator } from './sessionUsageLedgerCoordinator';
import { SessionUsageRuntimeCoordinator } from './sessionUsageRuntimeCoordinator';
import { SessionUsageAsyncCoordinator } from './sessionUsageCostAsync';
import { SessionEventRouter } from './sessionEventRouter';
import { SessionSwitchCoordinator } from './sessionSwitchCoordinator';
import { SessionRuntimeLifecycle, type RuntimeLifecycleHost } from './sessionRuntimeLifecycle';
import { SessionSubagentCoordinator, type SubagentHost } from './sessionSubagentCoordinator';
import { SessionWorktreeCoordinator, type WorktreeHost } from './sessionWorktreeCoordinator';
import { SessionLifecycleOpsCoordinator, type LifecycleOpsHost } from './sessionLifecycleOpsCoordinator';
import { SessionChangeRollupCoordinator } from './sessionChangeRollupCoordinator';
import { clearDeferredRealizeTimers } from './sessionLifecycleReset';
import { SessionQueueCoordinator, type QueueCoordinatorHost } from './sessionQueueCoordinator';
import { SessionSwarmCoordinator } from './sessionSwarmCoordinator';
import { TurnClock } from './turnClock';
import type { SteerEchoTracker } from './steerEchoTracker';
import type { SteerLifecycleCoordinator } from './steerLifecycleCoordinator';
import { sessionCatalogReadyFromFile, ShadowGitGuard, type ShadowGitGuardHost } from './shadowGitGuard';
import type { SessionStateBags } from './sessionManagerState';
import { BackgroundTaskRegistry } from '../backgroundTaskRegistry';
import type { TurnOrdering } from './turnOrdering';
import type { LiveSession, RenderTarget } from './sessionTypes';
import type { SeedStats } from '../historySeed';
import type { SeedHistoryForOptions, SeedHistoryForResult } from './sessionSwitchCoordinator';
import { isUnfinishedSubagentCard } from '../subagentHandoverProgress';

export interface SessionRegistryHooks {
  readHostSubagentTranscript: (
    engine: EngineId,
    parentEngineId: string,
    agentId: string,
  ) => Promise<WorkflowAgentTranscript>;
  stripLegacyStaleCapabilities: (meta: SessionMeta) => boolean;
  tagsUsageRepairedOnWrite: (engine: EngineId | string | undefined) => boolean;
  supportsAgentPreset: (engine: EngineId) => boolean;
  checkTargetModelIssue: (engine: EngineId, modelId: string) => Promise<EngineSwitchPlan['targetModelIssue']>;
  hasNativeAccountRecovery: (engine: EngineId) => boolean;
  isMissingResumeTarget: (engine: EngineId, engineSessionId: string, cwd?: string) => boolean;
  matchesLiveSessionRef: (engine: EngineId, cwd: string, priorId: string, newId: string) => boolean;
  supportsModelNotFoundHeal: (engine: EngineId) => boolean;
  listEngineIds: () => EngineId[];
  attachHostConfigProviders: (
    getSettings: () => AppSettings,
    onApplyChange: (engine: EngineId) => void,
  ) => void;
  restartSharedHostForSubagents: (engine: EngineId) => 'restarted' | 'external-adopted' | undefined;
  subagentApplyDegradedReason: (settings: AppSettings, engine: EngineId) => 'external' | 'residual' | undefined;
  externalEngineRunning: (engine: EngineId) => boolean;
  stopSharedHostSync: (engine: EngineId) => void;
}

export interface SessionCoordinatorAssemblyDeps {
  userDataDir: string;
  getUserDataDir: () => string;
  metaFile: string;
  batchWindowMs: number;
  markPromptTimeoutMs: number;
  settings: SettingsStore;
  directUsage: DirectUsageRecorder;
  state: SessionStateBags;
  messageStore: MessageStore;
  getChanges: () => ChangeTracker;
  agyRecovery: SessionAccountRecovery;
  turnInvariants: TurnInvariantMonitor;
  flightRecorder: FlightRecorder;
  turnOrdering: TurnOrdering;
  steerLifecycle: SteerLifecycleCoordinator;
  commandCausality: CommandCausalityTracker;
  builtinMcpProviders: Map<string, BuiltinMcpProvider>;
  worktree: typeof worktreeService;
  trust: TrustService;
  documentFailureCache: PromptHost['documentFailureCache'];
  notify: (opts: NotifyOptions) => void;
  createUntrustedWorkspaceError: (engine: EngineId, cwd: string, profileId?: string) => Error;
  isWorktreeError: (err: unknown) => err is WorktreeError;
  createWorktreeError: (
    code: WorktreeError['code'],
    message: string,
    residues?: readonly import('@shared/worktreeIsolate').WorktreeCleanupResidue[],
  ) => WorktreeError;
  mapRootToWorktree: WorktreeHost['mapRootToWorktree'];
  mapWorktreeToRoot: WorktreeHost['mapWorktreeToRoot'];
  sharesWorktree: WorktreeHost['sharesWorktree'];
  uniqueWorktreeEntries: WorktreeHost['uniqueWorktreeEntries'];
  retainTowerSessionHint: (meta: SessionMeta) => void;
  emitShadowEvent: ShadowGitGuardHost['emitShadowEvent'];
  registry: SessionRegistryHooks;
  readWorkflowAgentTranscript: (dir: string, agentId: string) => Promise<WorkflowAgentTranscript>;
  refreshOmpCatalog: RuntimeLifecycleHost['refreshOmpCatalog'];
  resolveModelContextWindow: (engine: EngineId, modelId: string, codexProviderId?: string) => Promise<number | undefined>;
  resolveMaxEngineContextWindow?: (engine: EngineId, hiddenSlugs?: ReadonlySet<string>, codexProviderId?: string) => Promise<number | undefined>;
  resolveCodexProviderForSession?: (sessionProviderId?: string) => Promise<import('../modelContextWindow').CodexProviderSessionScope | undefined>;
  supportsRuntimeFork?: (engine: EngineId) => boolean;
  resolveSubagentDefsForMeta: (meta: SessionMeta, settings: AppSettings) => ResolvedSubagentDef[];
  nowMs?: () => number;
  nextId?: () => string;
  adapterFactoryInjected?: boolean;

  // Manager accessors & delegates
  isShuttingDown: () => boolean;
  setShuttingDown: (value: boolean) => void;
  isDesktopActiveSession?: (sessionId: string) => boolean;
  disposeStandbyPools?: () => Promise<void>;
  getTarget: () => RenderTarget | undefined;
  getBatchQueue: () => EngineEventEnvelope[];
  setBatchQueue: (q: EngineEventEnvelope[]) => void;
  getBatchTimer: () => ReturnType<typeof setTimeout> | null;
  setBatchTimer: (t: ReturnType<typeof setTimeout> | null) => void;
  hasSteerPending: (sessionId: string) => boolean;
  getOnEngineIdleForCliUpdate: SubagentHost['getOnEngineIdleForCliUpdate'];
  getPermissionInterceptor: () => PermissionHandler | undefined;
  dispatchPermissionRoute: (requestId: string, optionId?: string | string[], note?: string) => boolean;
  singleActiveSessionForEngine: (engine: EngineId) => string | undefined;
  pushOutboxSnapshot: (sessionId: string, items: QueuedMessage[]) => void;
  pushOutboxDispatchNotice: (sessionId: string) => void;
  require: (sessionId: string) => LiveSession;
  policyOf: (meta: Pick<SessionMeta, 'raceId' | 'sidechat' | 'derivedKind'>) => SessionPolicy;
  isDispatching: (sessionId: string) => boolean;
  isUndoing: (sessionId: string) => boolean;
  isSessionBusy: (sessionId: string) => boolean;
  hasPendingWork: (sessionId: string, ignoreIdleAdapter?: boolean, ignoreStarting?: boolean) => boolean;
  worktreeOpBlocking: (sessionId: string) => boolean;
  liveRaceWriteLockKey?: (sessionId: string) => string | undefined;
  turnRetryOf: (sessionId: string) => RetryRecord | undefined;
  prompt: (
    sessionId: string,
    text: string,
    attachments?: string[],
    effort?: string,
    userMessageId?: string,
    origin?: PromptOrigin,
    userMsgExtras?: Parameters<SessionPromptCoordinator['prompt']>[6],
    ack?: 'dispatch',
    skipAccountRecoveryWait?: boolean,
    commandId?: string,
    onAccepted?: () => void,
  ) => Promise<PromptDeliveryResult>;
  steer: QueueCoordinatorHost['steer'];
  cancelSteer: (sessionId: string, messageId: string) => Promise<SteerCancelResult>;
  setGoal: QueueCoordinatorHost['setGoal'];
  forward: (sessionId: string, event: EngineEvent) => EngineEventEnvelope | void;
  emitLocal: (sessionId: string, event: EngineEvent) => void;
  derivedFamilyTimestamps: (metas: readonly SessionMeta[]) => Map<string, number>;
  derivedSessionSources: (sessionId: string) => Array<{ id: string; isRace: boolean }>;
  derivedClosedSnapshots: (sessionId: string) => DerivedUsageSnapshot[];
  hasActiveDerived: (sessionId: string) => boolean;
  hasPendingDerivedContinuation: (sessionId: string) => boolean;
  isScratchChatDir: (meta: SessionMeta) => boolean;
  messagesFile: (sessionId: string) => string;
  diskMtimeMs: (sessionId: string) => number;
  usageRows: (
    sessionId: string,
    fallbackModel?: string,
    fallbackEngine?: LedgerEngineId,
    sessionCreatedAt?: number,
    derivedKind?: SessionMeta['derivedKind'],
  ) => UsageRow[];
  repairLedgerRows: (sessionId: string, engine: LedgerEngineId, rows: readonly UsageRow[]) => UsageRow[];
  authoritativeRowsFor: (sessionId: string) => ReturnType<SessionUsageLedgerCoordinator['authoritativeRowsFor']>;
  messageRevisionStamp: (sessionId: string) => string | undefined;
  getMessages: (sessionId: string) => UnifiedMessage[];
  saveMessages: (
    sessionId: string,
    messages: UnifiedMessage[],
    opts?: { copyTranscriptsFrom?: string; skipUsageCache?: boolean },
  ) => Promise<void>;
  knownContextWindowFor: (engine: EngineId, modelId: string, excludeSessionId?: string, codexProvider?: import('../modelContextWindow').CodexProviderSessionScope) => number | undefined;
  persistMetas: () => void;
  persistMetasNow: () => Promise<void>;
  persistMetasOrThrow: () => Promise<void>;
  notifyMetasChanged: () => void;
  persistUsageRowCacheNow: () => Promise<void>;
  raceRoleSessionsOf: (parentSessionId: string) => string[];
  raceActiveForHost: (sessionId: string) => boolean;
  notifyTaskComplete: (meta: SessionMeta) => void;
  flushBackgroundUsage: (sessionId: string, adapter?: FacetedEngineAdapter) => void;
  checkpointInFlightUsage: (sessionId: string, adapter?: FacetedEngineAdapter) => void;
  ownUsageCost: (sessionId: string) => ReturnType<SessionUsageRuntimeCoordinator['ownUsageCost']>;
  bgTasksFor: (sessionId: string) => BackgroundTaskRegistry | undefined;
  resetEngineBgTasks: (s: LiveSession) => void;
  withSessionTurnId: (sessionId: string, event: EngineEvent) => EngineEvent;
  trackTurnOutputDuration: (sessionId: string, event: EngineEvent) => EngineEvent;
  trackUsageCheckpoint: (sessionId: string, event: EngineEvent) => void;
  noteAdapterUse: (s: LiveSession) => void;
  stampTurnClock: (sessionId: string) => void;
  clearTurnClock: (sessionId: string) => void;
  markRetiredEpoch: (s: LiveSession, epoch?: number) => void;
  bumpAdapterEpoch: (s: LiveSession) => number;
  adapterEpochFor: (s: LiveSession) => number;
  sweepIdleAdapters: () => void;
  flushEngineSubagentApply: (engine: EngineId) => void;
  deliverSessionSystemNote: (sessionId: string, note: UnifiedMessage) => void;
  appendSystemNote: (sessionId: string, note: UnifiedMessage) => Promise<void>;
  appendSystemText: (sessionId: string, text: string) => Promise<void>;
  seedHistoryFor: (
    sessionId: string,
    opts?: SeedHistoryForOptions,
  ) => Promise<SeedHistoryForResult>;
  noteRuntimeSnap: (
    sessionId: string,
    patch: {
      models?: { current: string; available: string[] };
      thinking?: { current: string; available: string[]; model?: string };
      modes?: { current: PermissionMode; available: PermissionMode[]; planMode: boolean };
      commands?: SlashCommandInfo[];
    },
  ) => void;
  syncContextWindowForModel: (sessionId: string, modelId: string) => void;
  scheduleDeferredRealize: (sessionId: string) => void;
  queueBgNotice: (sessionId: string, name?: string) => void;
  cancelBgNotice?: (sessionId: string) => void;
  announceGoalDone: (sessionId: string, objective: string, timeUsedSeconds: number) => void;
  flushPendingRaceDoneMsgs?: (sessionId: string) => Promise<void>;
  patchRaceResultCardHandoff?: (
    sessionId: string,
    raceId: string,
    updater: (
      prev: import('@shared/types').RaceResultHandoffState | undefined,
    ) => import('@shared/types').RaceResultHandoffState | undefined,
  ) => Promise<boolean>;
  flushPendingSteerEcho: (sessionId: string, messageId: string, turnId?: number) => void;
  cancelPendingSteerEcho: (sessionId: string, messageId: string, preserveLateConfirmation?: boolean) => void;
  replaySeedBudgetForSync: (sessionId: string) => number;
  replaySeedBudgetFor: (sessionId: string) => Promise<number>;
  queueSeedDocumentUpgrade: (sessionId: string, expectedSeed: string) => void;
  notifySubagentApply: (engine: EngineId) => void;
  notifyEngineIdleListeners: (engine: EngineId) => void;
  isEngineMaintenancePending: (engine: EngineId) => boolean;
  refreshTowerSnapshot: (sessionId: string) => Promise<TowerSnapshot | null>;
  dropTowerSnapshot: (sessionId: string) => void;
  emitLiveSnippet: (sessionId: string, snippet: string) => void;
  onEngineEvent: (sessionId: string, event: EngineEvent, adapterEpoch?: number) => void;
  ensureRuntime: (s: LiveSession, opts?: { unattendedAuto?: boolean }) => Promise<void>;
  startRuntime: (s: LiveSession, opts?: { unattendedAuto?: boolean }) => Promise<void>;
  trackStarting: (s: LiveSession, p: Promise<void>) => Promise<void>;
  buildAdapter: (
    meta: SessionMeta,
    resumeSessionId: string | undefined,
    startupFacts: MessageStartupFacts | undefined,
    adapterEpoch: number,
  ) => Promise<FacetedEngineAdapter>;
  injectPendingNativeHandover: (s: LiveSession, adapter: FacetedEngineAdapter) => Promise<void>;
  usageSnapshotFor: (sessionId: string) => { used: number; size: number } | undefined;
  applySidechatDefaults: (meta: SessionMeta) => Promise<SessionMeta>;
  close: (sessionId: string) => Promise<void>;
  forwardPatchedMessage: (sessionId: string, message: UnifiedMessage, afterId: string | null) => void;
  documentPlan: (s: LiveSession) => { nativeExtensions: Set<string>; forcedExtractExtensions: Set<string> };
  activeTurnIdForCancel: (sessionId: string) => number;
  cancelHostSubagent: (subagentId: string, sessionId: string) => Promise<boolean> | undefined;
  cancelTurnRetry: (sessionId: string, reason: RetryCancelReason, emit?: boolean) => void;
  appendUserMessageFromPrompt: PromptHost['appendUserMessageFromPrompt'];
  effectiveWorkspaceRoots: (meta: SessionMeta) => string[];
  rehomeHost: () => CwdRehomeHost;
  announceSeedDowngrade: (
    sessionId: string,
    engine: EngineId,
    stats: SeedStats | undefined,
    budget: number,
  ) => Promise<void>;
  seedUsageOnStart: (s: LiveSession, startupFacts?: MessageStartupFacts) => Promise<void>;
  sessionMaxTurnId: (sessionId: string, startupFacts?: MessageStartupFacts) => number;
  flushBatch: () => void;
  flushBatchNow: () => void;
  clearBackgroundTimers: () => void;
  disposeAccountPool: () => Promise<void>;
  cancel: (sessionId: string) => Promise<unknown>;
  canSuspendAdapter: (s: LiveSession) => boolean;
  suspendAdapter: (s: LiveSession, reason: string) => void;
  knownModelsFor: (sessionId: string) => { current: string; available: string[] } | undefined;
  dispatchingBegin: (sessionId: string) => void;
  dispatchingEnd: (sessionId: string) => void;
  pinEngineSessionCwd: (s: LiveSession) => void;
  retireAdapter: (s: LiveSession) => FacetedEngineAdapter | undefined;
  prepareCwdRehome: (
    s: LiveSession,
    trailingNote: string | undefined,
    mergeNote?: { id: string; text: string },
  ) => Promise<void>;
  rehomeRuntime: (s: LiveSession, adapter: FacetedEngineAdapter | undefined) => Promise<void>;
  makeScratchDir: (id: string) => string;
  forkWindowFor: (engine: EngineId, modelId: string, persisted?: number) => Promise<number | undefined>;
  nativeHandover: LifecycleOpsHost['nativeHandover'];
  clearPendingSteerEcho: (sessionId: string) => void;
  abortPendingDispatches: (sessionId: string) => boolean;
  clearSubagentTranscriptCache: (sessionId: string) => void;
  pruneSubagentApplyPending: (sessionId: string) => void;
  onSessionDeletedState: (sessionId: string, deletedMeta: SessionMeta) => void;
  onAdapterEpochBumped: (sessionId: string, nextEpoch: number) => void;
  forgetSessionRuntimeStateOnClose: (sessionId: string) => void;
  prepareRaceContextHandover: LifecycleOpsHost['prepareRaceContextHandover'];
  isProviderHandovering?: (sessionId: string) => boolean;
  materializeSessionLinks?: (
    hostSessionId: string,
    links: readonly SessionLinkDraftItem[],
    totalBudget?: number,
  ) => Promise<string>;
}

export interface AssembledSessionCoordinators {
  offProtocolIssue: () => void;
  turnClock: TurnClock;
  outbox: OutboxStore;
  queueCoordinator: SessionQueueCoordinator;
  steerLifecycle: SteerLifecycleCoordinator;
  steerEcho: SteerEchoTracker;
  usageLedger: UsageLedger;
  usageRollbackLedger: UsageLedger;
  usageCheckpointLedger: UsageLedger;
  persistenceCoordinator: SessionPersistenceCoordinator;
  usageLedgerCoordinator: SessionUsageLedgerCoordinator;
  usageRuntimeCoordinator: SessionUsageRuntimeCoordinator;
  usageAsyncCoordinator: SessionUsageAsyncCoordinator;
  eventRouter: SessionEventRouter;
  switchCoordinator: SessionSwitchCoordinator;
  promptCoordinator: SessionPromptCoordinator;
  runtimeLifecycle: SessionRuntimeLifecycle;
  subagentCoordinator: SessionSubagentCoordinator;
  worktreeCoordinator: SessionWorktreeCoordinator;
  lifecycleOpsCoordinator: SessionLifecycleOpsCoordinator;
  swarmCoordinator: SessionSwarmCoordinator;
  shadowGuard: ShadowGitGuard;
}

/** 收口装配 SessionManager 的 10 个核心协调器、协议监控、Outbox 与 ShadowGit 守卫。 */
export function assembleSessionCoordinators(deps: SessionCoordinatorAssemblyDeps): AssembledSessionCoordinators {
  const { state } = deps;
  deps.turnInvariants.setViolationHandlers({
    onRuntimeViolation: (sessionId, _engine, violation) => {
      deps.flightRecorder.captureIncident({
        sessionId,
        trigger: 'invariant-violation',
        detail: violation.code,
        codes: [violation.code],
      });
    },
    onSilentInvariant: (sessionId, _engine, violation) => {
      deps.flightRecorder.captureIncident({
        sessionId,
        trigger: 'finalize-invariant',
        detail: violation.code,
        codes: [violation.code],
      });
    },
  });

  const offProtocolIssue = addProtocolIssueListener((issue, severity) => {
    if (!shouldCaptureProtocolIssueIncident(issue, severity)) return;
    const sid = issue.sessionId ?? deps.singleActiveSessionForEngine(issue.engine);
    if (!sid) return;
    deps.flightRecorder.captureIncident({
      sessionId: sid,
      trigger: 'protocol-issue',
      detail: issue.detail,
      issues: [issue],
    });
  });

  const nowMs = deps.nowMs ?? (() => Date.now());
  const nextId = deps.nextId ?? randomUUID;
  const isCancelling = (id: string) =>
    hasInFlightSteerCancel(state.steerCancelInFlight, id) || state.userStopPending.has(id);

  const turnClock = new TurnClock({
    isActiveTurn: (sessionId) => {
      const s = state.sessions.get(sessionId);
      return !!s && (s.meta.status === 'running' || s.meta.status === 'awaiting' || deps.isDispatching(sessionId));
    },
    now: () => nowMs(),
    newId: () => nextId(),
  });

  const outbox = new OutboxStore({
    filePath: join(deps.userDataDir, 'outbox.json'),
  });

  let eventRouter!: SessionEventRouter;
  let usageLedgerCoordinator!: SessionUsageLedgerCoordinator;
  let usageRuntimeCoordinator!: SessionUsageRuntimeCoordinator;
  let subagentCoordinator!: SessionSubagentCoordinator;
  let runtimeLifecycle!: SessionRuntimeLifecycle;

  outbox.onChange((sessionId, items) => {
    deps.pushOutboxSnapshot(sessionId, items);
    eventRouter.domainEvents.emitOutboxSnapshot(sessionId, items);
  });

  const queueCoordinator = new SessionQueueCoordinator({
    sessions: state.sessions,
    outbox,
    commandCausality: deps.commandCausality,
    isDispatching: deps.isDispatching,
    isUndoing: deps.isUndoing,
    isCompacting: (sessionId) => state.compactingSessions.has(sessionId),
    isCancelling,
    liveRaceWriteLockKey: deps.liveRaceWriteLockKey,
    hostHandoffLease: state.hostHandoffLease,
    isClosing: (sessionId) => state.closingSessions.has(sessionId),
    isAccountHandovering: (sessionId) =>
      deps.agyRecovery.isHandovering(sessionId) ||
      runtimeLifecycle.isHandovering(sessionId) ||
      deps.agyRecovery.pendingOutcome(sessionId) !== undefined,
    worktreeOpBlocking: deps.worktreeOpBlocking,
    hasActiveTurnRetry: (sessionId) => deps.turnRetryOf(sessionId) !== undefined,
    isShuttingDown: deps.isShuttingDown,
    isAwaitingSplitTurnHandoff: (sessionId) => steerLifecycle.isAwaitingSplitTurnHandoff(sessionId),
    steerPolicyOf: (sessionId) => steerLifecycle.policyOf(sessionId),
    prompt: deps.prompt,
    setModel: (sessionId, modelId) => subagentCoordinator.setModel(sessionId, modelId),
    rehomeAntigravitySlotForModel: (sessionId, modelId, effort) =>
      runtimeLifecycle.rehomeAntigravitySlotForModel(sessionId, modelId, effort),
    clampAntigravityEffortForSession: (sessionId, effort, modelIdOverride) =>
      runtimeLifecycle.clampAntigravityEffortForSession(sessionId, effort, modelIdOverride),
    steer: deps.steer,
    cancelSteer: deps.cancelSteer,
    setGoal: deps.setGoal,
    onQueueConsumed: (sessionId, item) => eventRouter.domainEvents.emitOutboxConsumed(sessionId, item),
    onUserSteerAccepted: (sessionId) => eventRouter.domainEvents.emitUserTurnDispatched(sessionId),
    onQueueDispatchError: (sessionId, _item, error) => {
      if (isXAgentDispatchUnavailableError(error)) deps.pushOutboxDispatchNotice(sessionId);
    },
    canDispatchXAgent: (sessionId) => {
      const meta = state.sessions.get(sessionId)?.meta;
      return !!meta && canSessionTriggerXAgent({ ...meta, xagentEnabled: deps.settings.get().xagent?.enabled });
    },
    isEngineMaintenancePending: (engine) => deps.isEngineMaintenancePending(engine),
    newId: () => nextId(),
  });
  // 单测常以 `{ get: () => ... } as never` 最小替身构造 SessionManager（未实现 onChanged），按能力探测后订阅。
  const offSettingsChanged =
    typeof deps.settings?.onChanged === 'function'
      ? deps.settings.onChanged((next, before) => {
          if (before?.xagent?.enabled === false && next.xagent?.enabled !== false) {
            queueCoordinator.onDispatchCapabilityRestored();
          }
          if (next.shadowGit) {
            deps.getChanges().setLimits(next.shadowGit);
          }
        })
      : undefined;

  const steerLifecycle = deps.steerLifecycle;
  const steerEcho = steerLifecycle.echo;

  const usageLedger = new UsageLedger(join(deps.userDataDir, 'usage-ledger.json'));
  const usageRollbackLedger = new UsageLedger(join(deps.userDataDir, 'usage-rollback-ledger.json'));
  const usageCheckpointLedger = new UsageLedger(join(deps.userDataDir, 'usage-checkpoint-ledger.json'));

  const swarmCoordinator = new SessionSwarmCoordinator({
    sessions: state.sessions,
    userDataDir: deps.userDataDir,
    forward: deps.forward,
  });

  const persistenceCoordinator = new SessionPersistenceCoordinator({
    sessions: state.sessions,
    messageStore: deps.messageStore,
    settings: deps.settings,
    userDataDir: deps.userDataDir,
    readHostSubagentTranscript: deps.registry.readHostSubagentTranscript,
    readWorkflowAgentTranscript: deps.readWorkflowAgentTranscript,
    derivedFamilyTimestamps: deps.derivedFamilyTimestamps,
    stripLegacyStaleCapabilities: deps.registry.stripLegacyStaleCapabilities,
    turnText: state.turnText,
    turnTextChunks: state.turnTextChunks,
    turnFallback: state.turnFallback,
    turnPlanDoc: state.turnPlanDoc,
    liveSnippets: state.liveSnippets,
    getTarget: deps.getTarget,
    persistMetas: deps.persistMetas,
    isScratchChatDir: deps.isScratchChatDir,
    onMessagesReplaced: (sessionId, messages) => usageLedgerCoordinator.onMessagesReplaced(sessionId, messages),
    messagesFile: deps.messagesFile,
    diskMtimeMs: deps.diskMtimeMs,
    domainEvents: {
      emitPlanImplemented: (sessionId, messageId) => eventRouter.domainEvents.emitPlanImplemented(sessionId, messageId),
      emitRaceResultPatched: (sessionId) => eventRouter.domainEvents.emitRaceResultPatched?.(sessionId),
    },
    emitNoteAppended: (sessionId, note) => deps.forward(sessionId, { type: 'session.noteAppended', message: note }),
  });

  usageLedgerCoordinator = new SessionUsageLedgerCoordinator({
    sessions: state.sessions,
    messageStore: deps.messageStore,
    settings: deps.settings,
    userDataDir: deps.userDataDir,
    tagsUsageRepairedOnWrite: deps.registry.tagsUsageRepairedOnWrite,
    usageLedger,
    usageRollbackLedger,
    usageCheckpointLedger,
    directUsage: deps.directUsage,
    messagesFile: deps.messagesFile,
    diskMtimeMs: deps.diskMtimeMs,
    usageRows: deps.usageRows,
  });

  usageRuntimeCoordinator = new SessionUsageRuntimeCoordinator({
    sessions: state.sessions,
    settings: deps.settings,
    tagsUsageRepairedOnWrite: deps.registry.tagsUsageRepairedOnWrite,
    resolveModelContextWindow: deps.resolveModelContextWindow,
    resolveCodexProviderForSession: deps.resolveCodexProviderForSession,
    usageRollbackLedger,
    usageCheckpointLedger,
    usageLedger,
    turnOpen: state.turnOpen,
    turnOutputDuration: state.turnOutputDuration,
    turnIdBase: state.turnIdBase,
    maxSessionTurnId: state.maxSessionTurnId,
    bgFlushTs: state.bgFlushTs,
    deferredCompletion: state.deferredCompletion,
    deferredRealizeTimers: state.deferredRealizeTimers,
    lastUsageSnapshot: state.lastUsageSnapshot,
    usageSeedCache: state.usageSeedCache,
    inFlightTurn: state.inFlightTurn,
    policyOf: deps.policyOf,
    messageRevisionStamp: deps.messageRevisionStamp,
    getMessages: deps.getMessages,
    knownContextWindowFor: deps.knownContextWindowFor,
    persistMetas: deps.persistMetas,
    forward: deps.forward,
    raceRoleSessionsOf: deps.raceRoleSessionsOf,
    usageRows: deps.usageRows,
    repairLedgerRows: deps.repairLedgerRows,
    authoritativeRowsFor: deps.authoritativeRowsFor,
    notifyTaskComplete: deps.notifyTaskComplete,
    flushBackgroundUsage: deps.flushBackgroundUsage,
    ownUsageCost: deps.ownUsageCost,
    derivedSessionSources: deps.derivedSessionSources,
    derivedClosedSnapshots: deps.derivedClosedSnapshots,
    hasActiveDerived: deps.hasActiveDerived,
    hasPendingDerivedContinuation: deps.hasPendingDerivedContinuation,
    isDispatching: deps.isDispatching,
    onDeferredRealized: (sessionId) => {
      eventRouter.closeBackgroundChangeSegment(sessionId);
      notifyBuiltinMcpTurnEnded(deps.builtinMcpProviders.values(), sessionId);
      deps.commandCausality.flushDeferredSettlement(sessionId);
      queueCoordinator.onBackgroundIdleTimeout(sessionId);
      const engine = state.sessions.get(sessionId)?.meta.engine;
      if (engine) deps.notifyEngineIdleListeners(engine);
    },
    onBackgroundTasksDrained: (sid) => {
      eventRouter.closeBackgroundChangeSegment(sid);
      queueCoordinator.onBackgroundIdleTimeout(sid);
      const engine = state.sessions.get(sid)?.meta.engine;
      if (engine) deps.notifyEngineIdleListeners(engine);
    },
  });

  const usageAsyncCoordinator = new SessionUsageAsyncCoordinator({
    sessions: state.sessions,
    settings: deps.settings,
    messageStore: deps.messageStore,
    usageLedgerCoordinator,
    usageLedger,
    usageRollbackLedger,
    usageCheckpointLedger,
    directUsage: deps.directUsage,
    messagesFile: deps.messagesFile,
    policyOf: deps.policyOf,
    raceRoleSessionsOf: deps.raceRoleSessionsOf,
    derivedSessionSources: deps.derivedSessionSources,
    derivedClosedSnapshots: deps.derivedClosedSnapshots,
    tagsUsageRepairedOnWrite: deps.registry.tagsUsageRepairedOnWrite,
    turnUsageCosts: (sessionId, turns) => usageRuntimeCoordinator.turnUsageCosts(sessionId, turns),
  });

  const clearDeferredCompletion = (sessionId: string): boolean => {
    const had = state.deferredCompletion.delete(sessionId);
    clearDeferredRealizeTimers(state.deferredRealizeTimers, sessionId);
    return had;
  };

  eventRouter = new SessionEventRouter({
    notify: deps.notify,
    uniqueWorktreeEntries: deps.uniqueWorktreeEntries,
    effectiveWorkspaceRoots: deps.effectiveWorkspaceRoots,
    sessions: state.sessions,
    settings: deps.settings,
    messageStore: deps.messageStore,
    get changes() { return deps.getChanges(); },
    turnInvariants: deps.turnInvariants,
    turnOrdering: deps.turnOrdering,
    commandCausality: deps.commandCausality,
    queueCoordinator,
    notifyBuiltinMcpTurnEnded: (sessionId) => notifyBuiltinMcpTurnEnded(deps.builtinMcpProviders.values(), sessionId),
    turnError: state.turnError,
    retryChains: state.retryChains,
    userStopPending: state.userStopPending,
    userStopPendingOpenTurn: state.userStopPendingOpenTurn,
    retryPromptMarkers: state.retryPromptMarkers,
    foldPrevPlanMode: state.foldPrevPlanMode,
    runtimeSnaps: state.runtimeSnaps,
    lastUsageSnapshot: state.lastUsageSnapshot,
    usageSeedCache: state.usageSeedCache,
    seedPreserve: state.seedPreserve,
    seedErroredTurns: state.seedErroredTurns,
    seedInflight: state.seedInflight,
    deferredCompletion: state.deferredCompletion,
    scanSettle: state.scanSettle,
    goalDispatchInFlight: state.goalDispatchInFlight,
    goalStatus: state.goalStatus,
    goalClocks: state.goalClocks,
    pendingGoalDoneMsg: state.pendingGoalDoneMsg,
    steerCancelInFlight: state.steerCancelInFlight,
    turnText: state.turnText,
    turnTextChunks: state.turnTextChunks,
    turnTextTail: state.turnTextTail,
    liveSnippetAt: state.liveSnippetAt,
    turnOpen: state.turnOpen,
    turnFresh: state.turnFresh,
    turnFallback: state.turnFallback,
    turnPlanDoc: state.turnPlanDoc,
    liveSnippets: state.liveSnippets,
    batchWindowMs: deps.batchWindowMs,
    isShuttingDown: deps.isShuttingDown,
    getTarget: deps.getTarget,
    getBatchQueue: deps.getBatchQueue,
    setBatchQueue: deps.setBatchQueue,
    getBatchTimer: deps.getBatchTimer,
    setBatchTimer: deps.setBatchTimer,
    bgTasksFor: deps.bgTasksFor,
    withSessionTurnId: deps.withSessionTurnId,
    observeAgyRecovery: (sessionId, event) => deps.agyRecovery.observe(sessionId, event),
    hasPendingAccountRecovery: (sessionId) => deps.agyRecovery.pendingOutcome(sessionId) !== undefined,
    unattendedAutoForAccountRecovery: (sessionId) => deps.agyRecovery.unattendedAutoFor(sessionId),
    bindAccountRecoveryCommandId: (sessionId, commandId) => deps.agyRecovery.bindCommandId(sessionId, commandId),
    trackTurnOutputDuration: deps.trackTurnOutputDuration,
    trackUsageCheckpoint: deps.trackUsageCheckpoint,
    noteAdapterUse: deps.noteAdapterUse,
    recordSubagentApplyEvidence: (engine, evidence) =>
      subagentCoordinator.recordSubagentApplyEvidence(engine, evidence),
    recordSubagentApplyState: (engine, sessionId, applied, evidence, key, reverted) =>
      subagentCoordinator.recordSubagentApplyState(engine, sessionId, applied, evidence, key, reverted),
    stampTurnClock: deps.stampTurnClock,
    clearTurnClock: deps.clearTurnClock,
    flushBackgroundUsage: deps.flushBackgroundUsage,
    onIncidentTrigger: (sessionId, trigger, detail) => {
      deps.flightRecorder.captureIncident({ sessionId, trigger, detail, codes: [detail] });
    },
    markRetiredEpoch: deps.markRetiredEpoch,
    bumpAdapterEpoch: deps.bumpAdapterEpoch,
    persistMetas: deps.persistMetas,
    sweepIdleAdapters: deps.sweepIdleAdapters,
    flushEngineSubagentApply: deps.flushEngineSubagentApply,
    notifyEngineIdleListeners: deps.notifyEngineIdleListeners,
    deliverSessionSystemNote: deps.deliverSessionSystemNote,
    getMessages: deps.getMessages,
    seedHistoryFor: deps.seedHistoryFor,
    noteRuntimeSnap: deps.noteRuntimeSnap,
    syncContextWindowForModel: (sessionId, modelId) =>
      deps.syncContextWindowForModel(sessionId, modelId ?? ''),
    scheduleDeferredRealize: deps.scheduleDeferredRealize,
    clearDeferredCompletion,
    hasActiveDerived: deps.hasActiveDerived,
    hasPendingDerivedContinuation: deps.hasPendingDerivedContinuation,
    queueBgNotice: deps.queueBgNotice,
    cancelBgNotice: deps.cancelBgNotice,
    announceGoalDone: deps.announceGoalDone,
    flushPendingRaceDoneMsgs: deps.flushPendingRaceDoneMsgs,
    flushPendingSteerEcho: deps.flushPendingSteerEcho,
    cancelPendingSteerEcho: deps.cancelPendingSteerEcho,
    replaySeedBudgetForSync: deps.replaySeedBudgetForSync,
    queueSeedDocumentUpgrade: deps.queueSeedDocumentUpgrade,
    currentSeedOrigin: (sessionId) => deps.agyRecovery.currentSeedOrigin?.(sessionId),
    clearRetryRetainedAgyAttempt: (sessionId) => deps.agyRecovery.clearRetryRetainedAttempt?.(sessionId),
    notifySubagentApply: deps.notifySubagentApply,
    refreshTowerSnapshot: (sessionId) =>
      deps.refreshTowerSnapshot(sessionId).then(
        (snap) =>
          snap ?? {
            status: 'unreadable',
            missions: [],
            roster: [],
            reviewGate: [],
            inboxCount: 0,
            findingsCount: 0,
            readAt: Date.now(),
          },
      ),
    dropTowerSnapshot: deps.dropTowerSnapshot,
    refreshSwarmSnapshot: (sessionId) => swarmCoordinator.refresh(sessionId),
    emitLiveSnippet: deps.emitLiveSnippet,
    emitLocal: deps.emitLocal,
    forward: deps.forward,
    onEngineEvent: deps.onEngineEvent,
    prompt: deps.prompt,
    cancelSession: deps.cancel,
    onTurnSettledWithCommand: (sessionId, event, settledCommandId) => {
      settleRaceHandoffOnTurnEnd(
        {
          raceHandoffTurnSettlement: state.raceHandoffTurnSettlement,
          patchRaceResultCardHandoff: deps.patchRaceResultCardHandoff,
        },
        sessionId,
        event,
        settledCommandId,
      );
    },
  });

  const switchCoordinator = new SessionSwitchCoordinator({
    sessions: state.sessions,
    settings: deps.settings,
    trust: deps.trust,
    userDataDir: deps.userDataDir,
    messageStore: deps.messageStore,
    resolveModelContextWindow: deps.resolveModelContextWindow,
    resolveCodexProviderForSession: deps.resolveCodexProviderForSession,
    ...(deps.resolveMaxEngineContextWindow ? { resolveMaxEngineContextWindow: deps.resolveMaxEngineContextWindow } : {}),
    handoverReceipts: state.handoverReceipts,
    forkEngineInflight: state.forkEngineInflight,
    compactingSessions: state.compactingSessions,
    worktree: deps.worktree,
    ...(deps.supportsRuntimeFork ? { supportsRuntimeFork: deps.supportsRuntimeFork } : {}),
    supportsAgentPreset: deps.registry.supportsAgentPreset,
    checkTargetModelIssue: deps.registry.checkTargetModelIssue,
    runtimeSnaps: state.runtimeSnaps,
    lastUsageSnapshot: state.lastUsageSnapshot,
    usageSeedCache: state.usageSeedCache,
    seedInflight: state.seedInflight,
    require: deps.require,
    hasPendingWork: deps.hasPendingWork,
    isUndoing: deps.isUndoing,
    isClosing: (sessionId) => state.closingSessions.has(sessionId),
    isHandovering: (sessionId) =>
      deps.agyRecovery.isHandovering(sessionId) || runtimeLifecycle.isHandovering(sessionId),
    isProviderHandovering: deps.isProviderHandovering,
    isWorktreeOpBlocking: deps.worktreeOpBlocking,
    isSessionBusy: deps.isSessionBusy,
    getHydratedMessagesAsync: (sessionId) => deps.messageStore.getHydratedAsync(sessionId),
    dropUsageRowCacheEntry: (sessionId) => usageLedgerCoordinator.dropCacheEntry(sessionId),
    persistMetasOrThrow: deps.persistMetasOrThrow,
    persistMetasNow: deps.persistMetasNow,
    ensureRuntime: deps.ensureRuntime,
    usageSnapshotFor: deps.usageSnapshotFor,
    persistMetas: deps.persistMetas,
    getMessages: deps.getMessages,
    saveMessages: deps.saveMessages,
    deliverSessionSystemNote: deps.deliverSessionSystemNote,
    appendSystemNote: deps.appendSystemNote,
    applySidechatDefaults: deps.applySidechatDefaults,
    close: deps.close,
    forward: deps.forward,
    forwardPatchedMessage: deps.forwardPatchedMessage,
    documentPlan: deps.documentPlan,
    resetSwarmOnSwitch: (id) => swarmCoordinator.onUndo(id),
    agyRecovery: deps.agyRecovery,
  });

  const promptCoordinator = new SessionPromptCoordinator({
    sessions: state.sessions,
    settings: deps.settings,
    newId: () => nextId(),
    messageStore: deps.messageStore,
    get changes() { return deps.getChanges(); },
    agyRecovery: deps.agyRecovery,
    turnClock,
    steerEcho: steerLifecycle,
    steerPolicyOf: (sessionId) => steerLifecycle.policyOf(sessionId),
    onSteerDispatching: (sessionId, messageId, epoch, turnId) => {
      deps.turnInvariants.noteSteerEpoch(sessionId, epoch);
      deps.turnInvariants.noteSteerAccepted(sessionId, messageId, {
        epoch,
        ...(turnId !== undefined && turnId > 0 ? { turnId } : {}),
      });
    },
    onSteerRejected: (sessionId, messageId) => {
      deps.turnInvariants.rollbackSteerAccepted(sessionId, messageId);
    },
    onFallbackSteerCancelled: (sessionId, messageId, reason) => {
      steerLifecycle.emitFallbackSteerCancelled(sessionId, messageId, reason);
    },
    dispatchingCount: state.dispatchingCount,
    worktreeOpsBusy: state.worktreeOpsBusy,
    pendingDispatchAborts: state.pendingDispatchAborts,
    pendingDispatchMeta: state.pendingDispatchMeta,
    retiredPromptMarks: state.retiredPromptMarks,
    closingSessions: state.closingSessions,
    undoingSessions: state.undoingSessions,
    compactingSessions: state.compactingSessions,
    liveRaceWriteLockKey: deps.liveRaceWriteLockKey,
    hostHandoffLease: state.hostHandoffLease,
    flushPendingRaceDoneMsgs: deps.flushPendingRaceDoneMsgs,
    raceHandoffTurnSettlement: state.raceHandoffTurnSettlement,
    isHandovering: (sessionId) =>
      deps.agyRecovery.isHandovering(sessionId) || runtimeLifecycle.isHandovering(sessionId),
    isProviderHandovering: deps.isProviderHandovering,
    userStopPending: state.userStopPending,
    userStopPendingOpenTurn: state.userStopPendingOpenTurn,
    turnOpen: state.turnOpen,
    seedInflight: state.seedInflight,
    seedPreserve: state.seedPreserve,
    documentFailureCache: deps.documentFailureCache,
    sharesWorktree: deps.sharesWorktree,
    mapRootToWorktree: deps.mapRootToWorktree,
    hasNativeAccountRecovery: deps.registry.hasNativeAccountRecovery,
    seedErroredTurns: state.seedErroredTurns,
    handoverReceipts: state.handoverReceipts,
    usageSeedCache: state.usageSeedCache,
    lastUsageSnapshot: state.lastUsageSnapshot,
    runtimeSnaps: state.runtimeSnaps,
    retryPromptMarkers: state.retryPromptMarkers,
    steerCancelInFlight: state.steerCancelInFlight,
    goalDispatchInFlight: state.goalDispatchInFlight,
    goalStatus: state.goalStatus,
    markPromptTimeoutMs: deps.markPromptTimeoutMs,
    turnOrdering: deps.turnOrdering,
    activeTurnIdForCancel: deps.activeTurnIdForCancel,
    cancelHostSubagent: deps.cancelHostSubagent,
    notifyBuiltinMcpTurnEnded: (sessionId) => notifyBuiltinMcpTurnEnded(deps.builtinMcpProviders.values(), sessionId),
    require: deps.require,
    ensureRuntime: deps.ensureRuntime,
    cancelTurnRetry: (sessionId, reason) =>
      deps.cancelTurnRetry(sessionId, reason === 'session-closed' ? 'closed' : reason),
    turnRetryOf: deps.turnRetryOf,
    appendUserMessageFromPrompt: deps.appendUserMessageFromPrompt,
    effectiveWorkspaceRoots: deps.effectiveWorkspaceRoots,
    replaySeedBudgetForSync: deps.replaySeedBudgetForSync,
    getMessages: deps.getMessages,
    persistMetas: deps.persistMetas,
    persistMetasNow: deps.persistMetasNow,
    forward: deps.forward,
    flushBatchNow: deps.flushBatchNow,
    emitLocal: deps.emitLocal,
    onSyntheticEngineEvent: (sessionId, event) => {
      const rawTid = (event as { turnId?: number }).turnId;
      const base = state.turnIdBase.get(sessionId) ?? 0;
      const normalized =
        typeof rawTid === 'number' && rawTid > 0 && base > 0
          ? ({ ...event, turnId: Math.max(1, rawTid - base) } as EngineEvent)
          : event;
      const isPreTurnSentinel = rawTid === 0 && (event.type === 'turn.ended' || event.type === 'error');
      eventRouter.onEngineEvent(
        sessionId,
        normalized,
        undefined,
        isPreTurnSentinel ? { skipTurnInvariants: true } : undefined,
      );
    },
    touch: (meta) => {
      meta.updatedAt = nowMs();
      deps.persistMetas();
    },
    refreshTowerSnapshot: deps.refreshTowerSnapshot,
    commandCausality: deps.commandCausality,
    isCancelling,
    onUserPromptDispatched: (sessionId) => queueCoordinator.onUserPromptDispatched(sessionId),
    onUserTurnDispatched: (sessionId) => eventRouter.domainEvents.emitUserTurnDispatched(sessionId),
    onUserCancel: (sessionId) => queueCoordinator.onUserCancel(sessionId),
    materializeSessionLinks: deps.materializeSessionLinks,
    currentSeedOrigin: (sessionId) => deps.agyRecovery.currentSeedOrigin?.(sessionId),
    onDispatchingEnded: (sessionId) => {
      queueCoordinator.onDispatchingEnded(sessionId);
      const engine = state.sessions.get(sessionId)?.meta.engine;
      if (engine) deps.notifyEngineIdleListeners(engine);
    },
    onDispatchAbortCleared: (sessionId) => {
      const engine = state.sessions.get(sessionId)?.meta.engine;
      if (engine) deps.notifyEngineIdleListeners(engine);
    },
  });

  runtimeLifecycle = new SessionRuntimeLifecycle({
    sessions: state.sessions,
    settings: deps.settings,
    userDataDir: deps.userDataDir,
    worktree: deps.worktree,
    trust: deps.trust,
    createUntrustedWorkspaceError: deps.createUntrustedWorkspaceError,
    isMissingResumeTarget: deps.registry.isMissingResumeTarget,
    matchesLiveSessionRef: deps.registry.matchesLiveSessionRef,
    supportsModelNotFoundHeal: deps.registry.supportsModelNotFoundHeal,
    refreshOmpCatalog: deps.refreshOmpCatalog,
    messageStore: deps.messageStore,
    turnInvariants: deps.turnInvariants,
    agyRecovery: deps.agyRecovery,
    turnClock,
    steerEcho,
    usageLedger,
    usageRollbackLedger,
    usageCheckpointLedger,
    closingSessions: state.closingSessions,
    undoingSessions: state.undoingSessions,
    compactingSessions: state.compactingSessions,
    worktreeOpsBusy: state.worktreeOpsBusy,
    seedInflight: state.seedInflight,
    turnRetryOf: deps.turnRetryOf,
    adapterDisposals: state.adapterDisposals,
    turnIdBase: state.turnIdBase,
    lastUsageSnapshot: state.lastUsageSnapshot,
    inFlightTurn: state.inFlightTurn,
    turnOpen: state.turnOpen,
    turnFresh: state.turnFresh,
    liveSnippets: state.liveSnippets,
    turnError: state.turnError,
    userStopPending: state.userStopPending,
    userStopPendingOpenTurn: state.userStopPendingOpenTurn,
    retryChains: state.retryChains,
    retryPromptMarkers: state.retryPromptMarkers,
    handoverReceipts: state.handoverReceipts,
    goalStatus: state.goalStatus,
    runtimeWireRecorders: state.runtimeWireRecorders,
    isShuttingDown: deps.isShuttingDown,
    setShuttingDown: deps.setShuttingDown,
    isDesktopActiveSession: deps.isDesktopActiveSession,
    disposeStandbyPools: deps.disposeStandbyPools,
    onAdapterEpochBumped: deps.onAdapterEpochBumped,
    isDispatching: deps.isDispatching,
    hasPendingDispatchAbort: (sessionId) => (state.pendingDispatchAborts.get(sessionId)?.size ?? 0) > 0,
    hasPendingWork: deps.hasPendingWork,
    require: deps.require,
    ensureRuntime: deps.ensureRuntime,
    startRuntime: deps.startRuntime,
    buildAdapter: deps.buildAdapter,
    injectPendingNativeHandover: deps.injectPendingNativeHandover,
    seedHistoryFor: deps.seedHistoryFor,
    rehomeHost: deps.rehomeHost,
    announceSeedDowngrade: deps.announceSeedDowngrade,
    seedUsageOnStart: deps.seedUsageOnStart,
    sweepIdleAdapters: deps.sweepIdleAdapters,
    sessionMaxTurnId: (sessionId, startupFacts) =>
      startupFacts ? deps.sessionMaxTurnId(sessionId, startupFacts) : 0,
    flushBackgroundUsage: deps.flushBackgroundUsage,
    checkpointInFlightUsage: deps.checkpointInFlightUsage,
    checkpointAllInFlight: () => usageRuntimeCoordinator.checkpointAllInFlight(),
    flushBatch: deps.flushBatch,
    persistMetas: deps.persistMetas,
    persistMetasNow: deps.persistMetasNow,
    notifyMetasChanged: deps.notifyMetasChanged,
    persistUsageRowCacheNow: deps.persistUsageRowCacheNow,
    clearBackgroundTimers: deps.clearBackgroundTimers,
    disposeAccountPool: deps.disposeAccountPool,
    setActiveAccountSlot: (slot) => deps.agyRecovery.activateSlot(slot),
    appendSystemText: deps.appendSystemText,
    cancel: deps.cancel,
    close: deps.close,
    getMessages: deps.getMessages,
    forward: deps.forward,
    onEngineEvent: deps.onEngineEvent,
    adapterEpochFor: deps.adapterEpochFor,
    resetModelFailureLimitFor: (s) => { s.modelFailureCount?.clear(); },
    clearSessionRuntimeModels: (sessionId) => {
      eventRouter.clearRuntimeModelsAndThinking(sessionId);
      const snap = state.runtimeSnaps.get(sessionId);
      if (!snap) return;
      const next = { ...snap };
      delete next.models;
      delete next.thinking;
      state.runtimeSnaps.set(sessionId, next);
    },
    onRuntimeIdle: (sessionId) => queueCoordinator.onSessionStatus(sessionId, 'idle'),
    onStartingSettled: (sessionId) => {
      const engine = state.sessions.get(sessionId)?.meta.engine;
      if (engine) deps.notifyEngineIdleListeners(engine);
    },
    onBackgroundCleared: (sessionId) => {
      eventRouter.closeBackgroundChangeSegment(sessionId);
      if (state.deferredCompletion.has(sessionId) && !state.turnOpen.has(sessionId)) {
        deps.scheduleDeferredRealize(sessionId);
      }
      queueCoordinator.onBackgroundIdleTimeout(sessionId);
      const engine = state.sessions.get(sessionId)?.meta.engine;
      if (engine) deps.notifyEngineIdleListeners(engine);
    },
    bumpOrderingEpoch: (sessionId) => deps.turnOrdering.bumpEpoch(sessionId),
    hasPendingSteer: (sessionId) => deps.turnOrdering.hasPendingSteer(sessionId),
    clearTurnOrdering: () => deps.turnOrdering.clearAll(),
    resetEngineBgTasks: deps.resetEngineBgTasks,
    hasActiveSwarm: (id) => swarmCoordinator.hasActiveSwarm(id),
    refreshSwarmSnapshot: (id) => swarmCoordinator.refresh(id),
  });
  if (deps.adapterFactoryInjected) {
    Object.defineProperty(runtimeLifecycle, 'lastSpawnAt', { get: () => 0, set: () => undefined });
  }

  subagentCoordinator = new SessionSubagentCoordinator({
    sessions: state.sessions,
    settings: deps.settings,
    messageStore: deps.messageStore,
    subagentApplyPending: state.subagentApplyPending,
    adapterSubagentApplyPending: state.adapterSubagentApplyPending,
    adapterSubagentApplyKeys: state.adapterSubagentApplyKeys,
    sharedSubagentApplyPending: state.sharedSubagentApplyPending,
    subagentEvidence: state.subagentEvidence,
    listEngineIds: deps.registry.listEngineIds,
    attachHostConfigProviders: deps.registry.attachHostConfigProviders,
    restartSharedHostForSubagents: deps.registry.restartSharedHostForSubagents,
    subagentApplyDegradedReason: (engine) => deps.registry.subagentApplyDegradedReason(deps.settings.get(), engine),
    externalEngineRunning: deps.registry.externalEngineRunning,
    stopSharedHostSync: deps.registry.stopSharedHostSync,
    resolveSubagentDefsForMeta: deps.resolveSubagentDefsForMeta,
    turnOpen: state.turnOpen,
    dispatchingCount: state.dispatchingCount,
    pendingDispatchAborts: state.pendingDispatchAborts,
    undoingSessions: state.undoingSessions,
    goalStatus: state.goalStatus,
    require: deps.require,
    getMessages: deps.getMessages,
    hasSteerPending: deps.hasSteerPending,
    policyOf: deps.policyOf,
    canSuspendAdapter: deps.canSuspendAdapter,
    suspendAdapter: deps.suspendAdapter,
    ensureRuntime: deps.ensureRuntime,
    flushBackgroundUsage: deps.flushBackgroundUsage,
    markRetiredEpoch: deps.markRetiredEpoch,
    bumpAdapterEpoch: deps.bumpAdapterEpoch,
    forward: deps.forward,
    persistMetas: deps.persistMetas,
    knownModelsFor: deps.knownModelsFor,
    noteRuntimeSnap: deps.noteRuntimeSnap,
    syncContextWindowForModel: deps.syncContextWindowForModel,
    clampAntigravityEffortForSession: (sessionId, effort, modelIdOverride) =>
      runtimeLifecycle.clampAntigravityEffortForSession(sessionId, effort, modelIdOverride),
    getPermissionInterceptor: deps.getPermissionInterceptor,
    dispatchPermissionRoute: deps.dispatchPermissionRoute,
    resetEngineBgTasks: deps.resetEngineBgTasks,
    emitSubagentApplyStatus: (status: SubagentApplyStatus) => eventRouter.domainEvents.emitSubagentApplied(status),
    getOnEngineIdleForCliUpdate: deps.getOnEngineIdleForCliUpdate,
  });

  const worktreeCoordinator = new SessionWorktreeCoordinator({
    sessions: state.sessions,
    settings: deps.settings,
    userDataDir: deps.userDataDir,
    trust: deps.trust,
    worktree: deps.worktree,
    changes: deps.getChanges(),
    notify: deps.notify,
    mapRootToWorktree: deps.mapRootToWorktree,
    mapWorktreeToRoot: deps.mapWorktreeToRoot,
    sharesWorktree: deps.sharesWorktree,
    uniqueWorktreeEntries: deps.uniqueWorktreeEntries,
    isWorktreeError: deps.isWorktreeError,
    createWorktreeError: deps.createWorktreeError,
    messageStore: deps.messageStore,
    dispatchingCount: state.dispatchingCount,
    worktreeOpsBusy: state.worktreeOpsBusy,
    closingSessions: state.closingSessions,
    undoingSessions: state.undoingSessions,
    compactingSessions: state.compactingSessions,
    isCancelling,
    liveRaceWriteLockKey: deps.liveRaceWriteLockKey,
    hostHandoffLease: state.hostHandoffLease,
    rehomeTrimCache: state.rehomeTrimCache,
    require: deps.require,
    policyOf: deps.policyOf,
    getMessages: deps.getMessages,
    currentModelFor: (sessionId) =>
      state.runtimeSnaps.get(sessionId)?.models?.current || state.sessions.get(sessionId)?.meta.modelId || '',
    isSessionBusy: deps.isSessionBusy,
    dispatchingBegin: deps.dispatchingBegin,
    dispatchingEnd: deps.dispatchingEnd,
    pinEngineSessionCwd: deps.pinEngineSessionCwd,
    retireAdapter: deps.retireAdapter,
    bumpAdapterEpoch: deps.bumpAdapterEpoch,
    cancelTurnRetry: deps.cancelTurnRetry,
    prepareCwdRehome: deps.prepareCwdRehome,
    trackStarting: deps.trackStarting,
    rehomeRuntime: deps.rehomeRuntime,
    replaySeedBudgetFor: deps.replaySeedBudgetFor,
    forward: deps.forward,
    persistMetas: deps.persistMetas,
    appendSystemNote: deps.appendSystemNote,
    branchOut: {
      nextId,
      hydrateUnfinishedSubagents: (sessionId, messages) =>
        deps.messageStore.hydrateMessagesSync(sessionId, messages, (m) => isUnfinishedSubagentCard(m)),
      saveMessages: deps.saveMessages,
      deleteMessages: (sessionId) => deps.messageStore.delete(sessionId),
      dropUsageRowCacheEntry: (sessionId) => usageLedgerCoordinator.dropCacheEntry(sessionId),
      removeSeedFile: (sessionId) => persistenceCoordinator.contextSeedStore.removeSeedFile(sessionId),
      persistMetasOrThrow: deps.persistMetasOrThrow,
      usageSnapshotFor: deps.usageSnapshotFor,
      forkWindowFor: (engine, modelId, persisted, codexProviderId) => switchCoordinator.forkWindowFor(engine, modelId, persisted, codexProviderId),
      supportsRuntimeFork: (engine) => deps.supportsRuntimeFork?.(engine) ?? true,
      ensureRuntime: deps.ensureRuntime,
      resolveInheritedAntigravitySlot: (srcMeta, targetEngine, targetModel) =>
        switchCoordinator.resolveInheritedAntigravitySlot(srcMeta, targetEngine, targetModel),
      inheritedBranchTitle: (meta) => switchCoordinator.inheritedBranchTitle(meta),
      agyRecovery: deps.agyRecovery,
      resolveModelContextWindow: deps.resolveModelContextWindow,
      notifyMetasChanged: deps.notifyMetasChanged,
      prompt: (...args) => deps.prompt(...args),
      markPlanImplemented: (sessionId, messageId) => persistenceCoordinator.markPlanImplemented(sessionId, messageId),
      close: deps.close,
    },
  });

  const changeRollupCoordinator = new SessionChangeRollupCoordinator({
    getSessionMeta: (sessionId) => state.sessions.get(sessionId)?.meta,
    listSessionIds: () => state.sessions.keys(),
    policyOf: (meta) => deps.policyOf(meta),
    effectiveWorkspaceRoots: (meta) => deps.effectiveWorkspaceRoots(meta),
    changes: deps.getChanges(),
    scanSettle: state.scanSettle,
    emitChangesInvalidated: (sessionId) => eventRouter.domainEvents.emitSessionChangesInvalidated(sessionId),
  });

  const lifecycleOpsCoordinator = new SessionLifecycleOpsCoordinator({
    sessions: state.sessions,
    settings: deps.settings,
    userDataDir: deps.userDataDir,
    trust: deps.trust,
    worktree: deps.worktree,
    createUntrustedWorkspaceError: deps.createUntrustedWorkspaceError,
    createWorktreeError: deps.createWorktreeError,
    mapRootToWorktree: deps.mapRootToWorktree,
    sharesWorktree: deps.sharesWorktree,
    supportsAgentPreset: deps.registry.supportsAgentPreset,
    retainTowerSessionHint: deps.retainTowerSessionHint,
    messageStore: deps.messageStore,
    get changes() { return deps.getChanges(); },
    usageRollbackLedger,
    usageCheckpointLedger,
    finalizeDeletedSessionUsage: (sessionId, deletedMeta, rows) =>
      usageRuntimeCoordinator.finalizeDeletedSessionUsage(sessionId, deletedMeta, rows),
    closingSessions: state.closingSessions,
    closingInFlight: state.closingInFlight,
    undoingSessions: state.undoingSessions,
    compactingSessions: state.compactingSessions,
    worktreeOpsBusy: state.worktreeOpsBusy,
    liveRaceWriteLockKey: deps.liveRaceWriteLockKey,
    hostHandoffLease: state.hostHandoffLease,
    retiredPromptMarks: state.retiredPromptMarks,
    recoveredChangeSessions: state.recoveredChangeSessions,
    queueCoordinator,
    scanSettle: state.scanSettle,
    changeRollup: changeRollupCoordinator,
    getTarget: deps.getTarget,
    require: deps.require,
    policyOf: deps.policyOf,
    effectiveWorkspaceRoots: deps.effectiveWorkspaceRoots,
    makeScratchDir: deps.makeScratchDir,
    forkWindowFor: deps.forkWindowFor,
    nativeHandover: deps.nativeHandover,
    startRuntime: deps.startRuntime,
    ensureRuntime: deps.ensureRuntime,
    trackStarting: deps.trackStarting,
    saveMessages: deps.saveMessages,
    appendSystemNote: deps.appendSystemNote,
    getMessages: deps.getMessages,
    messagesFile: deps.messagesFile,
    isDispatching: deps.isDispatching,
    raceActiveForHost: deps.raceActiveForHost,
    cancelTurnRetry: deps.cancelTurnRetry,
    checkpointInFlightUsage: deps.checkpointInFlightUsage,
    markRetiredEpoch: deps.markRetiredEpoch,
    bumpAdapterEpoch: deps.bumpAdapterEpoch,
    clearPendingSteerEcho: deps.clearPendingSteerEcho,
    abortPendingDispatches: deps.abortPendingDispatches,
    clearSubagentTranscriptCache: deps.clearSubagentTranscriptCache,
    flushBackgroundUsage: deps.flushBackgroundUsage,
    clearDeferredCompletion,
    hasActiveDerived: deps.hasActiveDerived,
    isHandovering: (sessionId) =>
      deps.agyRecovery.isHandovering(sessionId) || runtimeLifecycle.isHandovering(sessionId),
    closeOrderingSession: (sessionId) => deps.turnOrdering.closeSession(sessionId),
    resetEngineBgTasks: deps.resetEngineBgTasks,
    releaseBuiltinMcpSession: (sessionId) => releaseBuiltinMcpSession(deps.builtinMcpProviders.values(), sessionId),
    emitLocal: deps.emitLocal,
    onSessionClosed: (sessionId) => {
      eventRouter.domainEvents.emitSessionClosed(sessionId);
    },
    onSessionArchived: (sessionId) => {
      eventRouter.domainEvents.emitSessionArchived(sessionId);
    },
    onUndoBlockerCleared: (sessionId) => {
      const engine = state.sessions.get(sessionId)?.meta.engine;
      if (engine) deps.notifyEngineIdleListeners(engine);
    },
    onRaceResultCardsReset: (sessionId, cards) => {
      if (cards.length === 0) return;
      const target = deps.getTarget();
      for (const card of cards) {
        if (target && !target.isDestroyed()) {
          try {
            target.send(IPC.sessionRaceResultPatched, { sessionId, message: card, removedIds: [] });
          } catch {
            /* ignore */
          }
        }
        eventRouter.domainEvents.emitRaceResultPatched?.(sessionId);
      }
    },
    pruneSubagentApplyPending: deps.pruneSubagentApplyPending,
    onSessionDeletedState: deps.onSessionDeletedState,
    usageRows: deps.usageRows,
    dropUsageRowCacheEntry: (sessionId) => usageLedgerCoordinator.dropCacheEntry(sessionId),
    dropSearchIndex: (sessionId) => persistenceCoordinator.dropSearchIndex(sessionId),
    flushBatchNow: deps.flushBatchNow,
    replaySeedBudgetForSync: deps.replaySeedBudgetForSync,
    queueSeedDocumentUpgrade: deps.queueSeedDocumentUpgrade,
    forward: deps.forward,
    notifyMetasChanged: deps.notifyMetasChanged,
    persistMetas: deps.persistMetas,
    prepareRaceContextHandover: deps.prepareRaceContextHandover,
    forgetSessionRuntimeStateOnClose: deps.forgetSessionRuntimeStateOnClose,
    isCancelling,
    resetSessionMetaOnUndo: (sessionId) => {
      state.goalClocks.delete(sessionId);
      if (state.goalStatus.delete(sessionId)) deps.forward(sessionId, { type: 'goal.update', goal: null });
      swarmCoordinator.onUndo(sessionId);
    },
    refreshSwarmSnapshot: (id, o) => swarmCoordinator.refresh(id, o),
    pickBalancedAntigravitySlot: (options) => deps.agyRecovery.pickBalancedSlot(options),
    pickUsableAntigravitySlot: (options) => deps.agyRecovery.pickUsableSlot(options),
    isAntigravitySlotUsable: (slot) => deps.agyRecovery.isSlotUsable(slot),
    hasRestrictedAntigravitySlot: () => deps.agyRecovery.hasRestrictedSlot(),
    isAntigravitySlotModelUnavailable: (slot, modelId) => deps.agyRecovery.isSlotModelUnavailable(slot, modelId),
    antigravityCatalogSupportForSlot: (slot, modelId) => deps.agyRecovery.catalogSupportForSlot(slot, modelId),
    hasConfirmedAntigravityModelSlot: (modelId, excludeSlot) =>
      deps.agyRecovery.hasConfirmedModelSlot(modelId, excludeSlot),
    antigravitySlotEffortsForModel: (slot, modelId) => deps.agyRecovery.slotEffortsForModel(slot, modelId),
  });

  const allRootsForMeta = (meta: SessionMeta | undefined): string[] => {
    if (!meta) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    const add = (r: string | undefined): void => {
      if (!r) return;
      const k = pathKeyOf(r);
      if (seen.has(k)) return;
      seen.add(k);
      out.push(r);
    };
    add(meta.cwd);
    for (const r of deps.effectiveWorkspaceRoots(meta)) add(r);
    for (const entry of meta.worktree?.entries ?? []) add(entry.path);
    return out;
  };

  const resolveEffectiveArchive = (
    meta: SessionMeta,
  ): { archived: boolean; archivedAt?: number; updatedAt?: number; createdAt?: number } => {
    if (meta.archived === true) {
      return { archived: true, archivedAt: meta.archivedAt, updatedAt: meta.updatedAt, createdAt: meta.createdAt };
    }
    if (!deps.policyOf(meta).familyLinked) {
      return { archived: false, archivedAt: meta.archivedAt, updatedAt: meta.updatedAt, createdAt: meta.createdAt };
    }
    // 隐藏派生子会话（赛马角色/XAgent）不可被用户单独归档：向上沿 parentId 继承宿主归档态与归档时刻；
    // 若宿主已删除、缺失 parentId 或引用成环（未能到达非 familyLinked 可见宿主），只要派生子会话已非活跃/派发中即按归档态以自身时间计龄。
    const isBusy = (): boolean =>
      meta.status === 'running' ||
      meta.status === 'starting' ||
      meta.status === 'awaiting' ||
      deps.isDispatching(meta.id);
    const orphanArchiveResult = (): { archived: boolean; archivedAt?: number; updatedAt?: number; createdAt?: number } =>
      isBusy()
        ? { archived: false, archivedAt: meta.archivedAt, updatedAt: meta.updatedAt, createdAt: meta.createdAt }
        : { archived: true, archivedAt: meta.updatedAt ?? meta.createdAt, updatedAt: meta.updatedAt, createdAt: meta.createdAt };
    const visited = new Set<string>([meta.id]);
    let cur: SessionMeta | undefined = meta;
    // 到达非 familyLinked 的可见宿主即止步（与 resolveChangeFamilyRoot 同口径），绝不沿 fork/切引擎/branch-to-worktree 的 parentId 继续爬到已归档或已删前代会话。
    while (cur && deps.policyOf(cur).familyLinked && cur.parentId && !visited.has(cur.parentId)) {
      visited.add(cur.parentId);
      const parent: SessionMeta | undefined = state.sessions.get(cur.parentId)?.meta;
      if (!parent) return orphanArchiveResult();
      if (parent.archived === true) {
        return {
          archived: true,
          archivedAt: parent.archivedAt ?? parent.updatedAt ?? parent.createdAt,
          updatedAt: meta.updatedAt,
          createdAt: meta.createdAt,
        };
      }
      cur = parent;
    }
    if (cur && deps.policyOf(cur).familyLinked) return orphanArchiveResult();
    return { archived: false, archivedAt: meta.archivedAt, updatedAt: meta.updatedAt, createdAt: meta.createdAt };
  };

  const shadowGuard = new ShadowGitGuard({
    listSessions: () =>
      [...state.sessions.values()].flatMap((s) => {
        const roots = allRootsForMeta(s.meta);
        const wtEntryPaths = (s.meta.worktree?.entries ?? []).map((e) => e.path).filter(Boolean);
        const effArchive = resolveEffectiveArchive(s.meta);
        const common = {
          id: s.meta.id,
          ...effArchive,
        };
        return roots.length > 0
          ? roots.map((cwd) => ({
              ...common,
              cwd,
              // 用 isPathWithin 兼容 monorepo 子目录 worktree（entry.relCwd），防止活子目录会话被误判为死库。
              hasWorktreeMeta: wtEntryPaths.some((ep) => isPathWithin(cwd, ep)),
            }))
          : [{ ...common, cwd: '', hasWorktreeMeta: false }];
      }),
    sessionCatalogReady: () => sessionCatalogReadyFromFile(deps.metaFile),
    forward: deps.forward,
    sweepShadow: (liveRoots, opts) => deps.getChanges().sweepShadow(liveRoots, opts),
    isRepoLocked: (root) => deps.getChanges().isShadowRepoLocked(root),
    gcShadow: (root, keepSessionIds, opts, control) =>
      deps.getChanges().gcShadow(root, keepSessionIds, opts, control),
    listShadowRepos: () => deps.getChanges().listShadowRepos(),
    destroyShadowRepo: (name) => deps.getChanges().destroyShadowRepo(name),
    userDataDir: deps.getUserDataDir,
    emitShadowEvent: deps.emitShadowEvent,
  });

  const changes = deps.getChanges();
  changes.setLimits(deps.settings.get().shadowGit);
  changes.onShadowRefused = (root, refusal) => shadowGuard.publishRefusal(root, refusal);
  changes.onShadowRecovered = (root) => shadowGuard.clearRefusal(root);
  changes.siblingSessionsForRoot = (root) => {
    const key = pathKeyOf(root);
    const ids: string[] = [];
    for (const [id, live] of state.sessions) {
      if (live.meta.archived) continue;
      if (allRootsForMeta(live.meta).some((r) => pathKeyOf(r) === key)) {
        ids.push(id);
      }
    }
    return ids;
  };
  changes.sessionCwdFor = (id) => state.sessions.get(id)?.meta.cwd;
  changes.sessionWorkspaceRootsFor = (id) => allRootsForMeta(state.sessions.get(id)?.meta);
  changes.isSessionArchived = (id) => state.sessions.get(id)?.meta.archived === true;
  changes.gcLiveSessionIdsForRoot = (root) => {
    const key = pathKeyOf(root);
    const ids: string[] = [];
    for (const [id, live] of state.sessions) {
      if (resolveEffectiveArchive(live.meta).archived) continue;
      if (allRootsForMeta(live.meta).some((r) => pathKeyOf(r) === key)) ids.push(id);
    }
    return ids;
  };
  changes.changeFamilyRootFor = (id) => changeRollupCoordinator.resolveChangeFamilyRoot(id);
  changes.onChangesVisible = (id) => changeRollupCoordinator.onChangesVisible(id);
  queueMicrotask(() => changeRollupCoordinator.autoLinkAll());

  return {
    offProtocolIssue: () => {
      offProtocolIssue();
      offSettingsChanged?.();
      changeRollupCoordinator.dispose();
    },
    turnClock,
    outbox,
    queueCoordinator,
    steerLifecycle,
    steerEcho,
    usageLedger,
    usageRollbackLedger,
    usageCheckpointLedger,
    persistenceCoordinator,
    usageLedgerCoordinator,
    usageRuntimeCoordinator,
    usageAsyncCoordinator,
    eventRouter,
    switchCoordinator,
    promptCoordinator,
    runtimeLifecycle,
    subagentCoordinator,
    worktreeCoordinator,
    lifecycleOpsCoordinator,
    swarmCoordinator,
    shadowGuard,
  };
}
