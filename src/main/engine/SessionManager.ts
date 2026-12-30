/**
 * SessionManager — owns every live engine session: creates adapters,
 * routes their events to the renderer, persists session metadata, and
 * guarantees no orphan child processes on shutdown.
 */

import { app } from 'electron';
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { GitShipClaimant } from '@shared/gitShip';
import type { SessionLinkDraftItem, SessionLinkPromptMeta } from '@shared/sessionLink';

import type {
  AppSettings,
  ChatSelection,
  CronRailDecision,
  CronRailState,
  EngineEvent,
  EngineEventEnvelope,
  EngineId,
  KimiCatalogModel,
  EngineSwitchFit,
  EngineSwitchOptions,
  EngineSwitchPlan,
  GoalControlAction,
  PermissionMode,
  PromptDeliveryResult,
  QueuedMessage,
  ResolvedSubagentDef,
  SessionMeta,
  SessionUsageCost,
  ShadowRefusal,
  SubagentApplyStatus,
  SubagentTranscriptEntry,
  TurnUsageCost,
  TurnUsageCostRequest,
  UnifiedMessage,
  UsageInfo,
  UsageStatsQuery,
  UsageStatsResult,
  WebDebugCard,
  WorkflowAgentTranscript,
  SwarmBoardView,
  SwarmSnapshot,
  TowerSnapshot,
  TowerBranchList,
  TowerInboxView,
} from '@shared/types';
import { antigravityAccountPoolSupported, type AntigravityAccountSlotId } from '@shared/antigravity';
import type { SwitchProviderRequest, SwitchProviderResult } from '@shared/codexProvider';
import type { EffortSwitchEffect } from '@shared/effortSwitchEffect';
import type { ModelSwitchEffect } from '@shared/modelSwitchEffect';
import type { SessionFamilyNode } from '@shared/sessionFamily';
import { sessionPolicyFor, type SessionPolicy } from '@shared/sessionPolicy';
import { hasActiveBackgroundWork as hasActiveBgWork } from '@shared/toolPresentation';
import { assertSessionWriteControlAllowed, resolveAdapterMcpAccess } from './session/sessionAccessGuard';
import { hasInFlightSteerCancel } from './session/hostControlState';
import { type RaceBuilderChangeSummary, type RaceBuilderRevertResult, type RaceGroup } from '@shared/race';
import type { PassiveRaceResultCardRequest } from '../app/sessionPort';
import type {
  CancelSessionResult,
  SearchHit,
  SessionChangeDiff,
  SessionChangeEntry,
  SessionMessagesTailResult,
  SessionRevertResult,
  SessionSearchRequest,
  SessionWorkspaceUpdateRequest,
  SessionWorkspaceUpdateResult,
  ShadowMaintResult,
  UndoPreview,
  WorktreeBranchToWorktreeRequest,
  WorktreeBranchToWorktreeResult,
  WorktreeDeletePrecheck,
  WorktreeImplementPlanRequest,
  WorktreeImplementPlanResult,
  WorktreeIsolatePrecheck,
  WorktreeIsolatePrecheckRequest,
  WorktreeManageList,
  WorktreeManageRemoveCheckoutResult,
  WorktreeMergeApplyResult,
  WorktreeMergeFinalizeRequest,
  WorktreeMergeFinalizeResult,
  WorktreeMergePrecheck,
  WorktreeMigrateRequest,
  WorktreeMigrateResult,
  WorktreePendingSummary,
  WorktreeQuickCommitResult,
  WorkspaceCreateRequest,
  WorkspaceCreateResult,
} from '@shared/ipc';
import { type OutboxMutationResult, type SessionCreateRequest, type SessionRaceResultPatchRequest } from '@shared/ipc';
import {
  asRateLimitPolicyAware,
  asSteerable,
  asMcpAccessSyncable,
  asSteerBoundaryNotifying,
  type FacetedEngineAdapter,
  type SteerCancelResult,
} from './EngineAdapter';
import { ChangeTracker } from './changeTracker';
import { disposePluginStandbyPools, invalidatePluginStandbySlot } from './plugins';
import type { WarmUpOutcome } from './session/sessionRuntimeLifecycle';
import { type MarkReadOptions } from './session/markReadPatch';
import type { OutboxEnqueueInput, OutboxMoveDirection, OutboxStore } from '../outbox';
import { CommandCausalityTracker, type CommandSettlement } from './session/commandCausality';
import { compatAudit } from './compatAudit';
import type { SessionQueueCoordinator } from './session/sessionQueueCoordinator';
import type { TurnClock } from './session/turnClock';
import type { SteerEchoTracker } from './session/steerEchoTracker';
import { hasOpenToolCards as messagesHaveOpenToolCards, TurnOrdering } from './session/turnOrdering';
import { SteerLifecycleCoordinator } from './session/steerLifecycleCoordinator';
import type { ShadowGitGuard } from './session/shadowGitGuard';
import type { BackgroundTaskRegistry } from './backgroundTaskRegistry';
import type { BackgroundTaskSnapshot } from '@shared/backgroundTask';
import { TurnInvariantMonitor } from './turnInvariantMonitor';
import { MessageStore, type MessageStartupFacts } from './messageStore';
import {
  CURRENT_RECONCILE_VERSION,
  isMetaIndexUsableForDigest,
  MessageMetaIndexStore,
  type MessageMetaIndexEntry,
} from './messageMetaIndex';
import { sliceSnapshotWindowAsync } from './messageStoreRecovery';
import type { EngineCliUpdateBlocker } from './engineCliUpdate';
import { getObservedEngineVersion } from './cliUpdateState';
import { log } from '../log/logger';
import type { UsageLedger, LedgerEngineId, UsageRow } from '../usage/usageLedger';
import { type AuthoritativeRow } from '../usage/phantomCheckpointRows';
import { type DerivedUsageSnapshot } from '../usage/derivedCostRollup';
import type { DirectUsageRecorder } from '../usage/directUsage';
import { RuntimeWireRecorder, isRuntimeWireRecorderEnabled } from './runtimeWire/recorder';
import { routeWireFrameBySession } from './runtimeWire/sessionRoute';
import { FlightRecorder, shouldEnableFlightRecorder, type IncidentBundleResult } from './runtimeWire/flightRecorder';
import {
  createSessionAccountRecovery,
  disposeEngineAccountPool,
  type AntigravityActiveSessionHint,
  type SessionAccountRecovery,
} from './engineAccountRecovery';
import {
  createKimiTrustBridge,
  createMessageReconcileHooks,
  createSessionRegistryOps,
  readWorkflowSubagentTranscript,
} from './engineHostBridges';
import { type PromptOrigin } from './automatedPromptGuard';
import {
  adaptLegacyToolProvider,
  collectBuiltinMcp,
  type BuiltinMcpProvider,
} from './builtinMcp';
import type { BuiltinMcpHttpGateway } from '../infra/builtinMcpHttpGateway';
import { resolveSessionMcpAccess } from './mcp/sessionMcpAccess';
import type { SessionMcpRouter } from './mcp/SessionMcpRouter';
import type { PermissionHandler } from './permissionRouter';
import { fetchKimiCatalog, engineEffortsFor as resolveEngineEffortsFor, refreshOmpCatalog } from './engineCatalogFacade';
import type { BrowserToolProvider, ComputerToolProvider } from './toolProviders';
import type { SettingsStore } from '../config/settings';
import { trustService, UntrustedWorkspaceError } from '../trust/trustService';
import { codexProviderScopeForSession, resolveMaxEngineContextWindow, resolveModelContextWindow } from './modelContextWindow';
import { readCodexConfigAsync } from '../config/engineConfigs';
import { notifyWithSession } from '../notify';
import { L } from '../i18n';
import { isRemoteVisible } from '@shared/remote';
import { canonicalWorkspaceRoot, workspacePathKey } from '../workspace/workspacePaths';
import { gitReadRaw } from '../worktree/gitRunner';
import { resolveRepoLockKey } from '../worktree/repoWriteGate';
import { invalidateGitClassifyInflight } from '../worktree/sessionGitState';
import {
  mapRootToWorktree,
  mapWorktreeToRoot,
  sharesWorktree,
  uniqueWorktreeEntries,
  WorktreeError,
  worktreeService,
} from '../worktree/WorktreeService';
import { documentFailureCache } from './documentFailureCache';
import { shadowEventBus } from './shadowGitObserver';
import { retainTowerSessionHint } from '../tower/towerMigration';
import type { RetryCancelReason, RetryChain, RetryRecord } from './lifecycle/retryChain';
import { type SeedStats } from './historySeed';
import { type NativeCodec, type NativeCodecStats } from './codec';
import { IDLE_CAP_MIN_GRACE_MS, runtimePolicyOf } from './session/sessionStartGate';
import { type CwdRehomeHost } from './sessionRehome';
import {
  type EngineHostRefs,
  ENGINE_REGISTRY,
  buildEngineAdapterFromRegistry,
  buildKimiSecondaryModelConfig,
  codexSubagentOverrideArgsFor,
  engineDescriptorOf,
  resolvePluginProtocolProfile,
  resolveSubagentDefsForMeta,
} from './engineRegistry';
import type { TurnSettlementKernelProfile } from './ir';
import type {
  EngineHandoverReceipt,
  LiveSession,
  RenderTarget,
  SessionManagerOptions,
  SubagentTranscriptCacheEntry,
} from './session/sessionTypes';
import { projectMetasForBroadcast } from './session/sessionTypes';
import { SessionPersistenceCoordinator, reconcileLoadedMessages } from './session/sessionPersistenceHelpers';
import { SessionUsageLedgerCoordinator, normalizeModelName, rowSegments } from './session/sessionUsageLedgerCoordinator';
import type { SessionUsageRuntimeCoordinator } from './session/sessionUsageRuntimeCoordinator';
import { SessionUsageAsyncCoordinator } from './session/sessionUsageCostAsync';
import type { SessionDomainEventPort } from './session/domainEventPort';
import type { SessionEventRouter } from './session/sessionEventRouter';
import type { SessionSwitchCoordinator } from './session/sessionSwitchCoordinator';
import { hasActiveEngineBackgroundWork, type SessionPromptCoordinator } from './session/sessionPromptCoordinator';
import type { SessionRuntimeLifecycle } from './session/sessionRuntimeLifecycle';
import type { SessionSubagentCoordinator } from './session/sessionSubagentCoordinator';
import type { SessionWorktreeCoordinator } from './session/sessionWorktreeCoordinator';
import type { SessionLifecycleOpsCoordinator } from './session/sessionLifecycleOpsCoordinator';
import type { SessionSwarmCoordinator } from './session/sessionSwarmCoordinator';
import { assembleSessionCoordinators } from './session/sessionCoordinatorAssembly';
import { createSessionManagerState, type RuntimeSnapEntry } from './session/sessionManagerState';
import {
  applySidechatSessionDefaults,
  computeMessageRevisionStamp,
  ensureSessionBgTasks,
  evaluateLongSilenceInvariantsForSessions,
  injectSessionHostEvent,
  patchRuntimeSnapEntry,
  pushAllOutboxSnapshotsToTarget,
  pushOutboxDispatchNoticeToTarget,
  pushOutboxSnapshotToTarget,
  resetSessionEngineBgTasks,
  seedSessionUsageOnStart,
  singleActiveSessionIdForEngine,
  writeSessionsAtomically,
  writeSessionsAtomicallyStrict,
} from './session/sessionRuntimeFacadeHelpers';
import { switchCodexSessionProvider } from './session/sessionProviderSwitch';
import {
  clearBgNoticeTimers as clearBgNoticeTimerEntries,
  clearDeferredRealizeTimers as clearDeferredRealizeTimerEntries,
  clearManagerBackgroundTimers,
  disposeAllManagerState,
  resetSessionCloseState,
  resetSessionDeleteState,
} from './session/sessionLifecycleReset';
import { SessionTowerOps } from './session/sessionTowerOps';
import {
  announceGoalDone as deliverGoalDoneNotice,
  appendSessionSystemText,
  deliverSessionSystemNote as deliverSystemNoteMessage,
  flushBgNotice as flushSessionBgNotice,
  queueBgNotice as queueSessionBgNotice,
} from './session/sessionNoticeOps';
import { SessionDerivedRegistry } from './session/sessionDerivedRegistry';

export type {
  AdapterFactoryContext,
  EngineHandoverReceipt,
  SessionManagerClock,
  SessionManagerOptions,
} from './session/sessionTypes';
export { WorkspaceMissingError, projectMetasForBroadcast } from './session/sessionTypes';
export type { BrowserToolProvider, ComputerToolProvider } from './toolProviders';
import type { SessionPort } from '../app/sessionPort';

export class SessionManager implements SessionPort {
  private readonly nowMs: () => number;
  private readonly nextId: () => string;
  private readonly persistenceCoordinator: SessionPersistenceCoordinator;
  private readonly usageLedgerCoordinator: SessionUsageLedgerCoordinator;
  private readonly usageRuntimeCoordinator: SessionUsageRuntimeCoordinator;
  private readonly usageAsyncCoordinator: SessionUsageAsyncCoordinator;
  private readonly eventRouter: SessionEventRouter;
  private readonly switchCoordinator: SessionSwitchCoordinator;
  private readonly promptCoordinator: SessionPromptCoordinator;
  private readonly runtimeLifecycle: SessionRuntimeLifecycle;
  private readonly subagentCoordinator: SessionSubagentCoordinator;
  private readonly worktreeCoordinator: SessionWorktreeCoordinator;
  private readonly lifecycleOpsCoordinator: SessionLifecycleOpsCoordinator;
  private readonly derivedRegistry = new SessionDerivedRegistry();
  private readonly engineIdleListeners = new Map<EngineId, Set<() => void>>();
  private readonly engineMaintenanceGates = new Map<EngineId, Set<() => boolean>>();
  private readonly towerOps: SessionTowerOps;
  private readonly swarmCoordinator: SessionSwarmCoordinator;
  private sharedMcpRouter: SessionMcpRouter | undefined;
  private builtinMcpGateway: BuiltinMcpHttpGateway | undefined;
  private readonly gatewayServerDisposers = new Map<string, () => void>();
  private get hostsForRegistry(): EngineHostRefs {
    return {
      kapHost: this.kapHost,
      opencodeHost: this.opencodeHost,
      opencodeHub: this.opencodeHub,
      dshHost: this.dshHost,
      dshCatalog: this.dshCatalog,
      ...(this.sharedMcpRouter ? { sharedMcpRouter: this.sharedMcpRouter } : {}),
      ...(this.builtinMcpGateway ? { builtinMcpGateway: this.builtinMcpGateway } : {}),
    };
  }
  private get adapterEpochDrops(): number { return this.eventRouter.getAdapterEpochDrops(); }
  private get usageRowCache() { return this.usageLedgerCoordinator.getUsageRowCache(); }
  private get persistUsageCacheTimer() { return this.usageLedgerCoordinator.getPersistUsageCacheTimer(); }
  private set persistUsageCacheTimer(v: NodeJS.Timeout | null) { this.usageLedgerCoordinator.setPersistUsageCacheTimer(v); }
  private get warmupUsageRowCacheTimer() { return this.usageLedgerCoordinator.getWarmupUsageRowCacheTimer(); }
  private set warmupUsageRowCacheTimer(v: NodeJS.Timeout | null) { this.usageLedgerCoordinator.setWarmupUsageRowCacheTimer(v); }
  private get persistUsageCacheChain() { return this.usageLedgerCoordinator.getPersistUsageCacheChain(); }

  private readonly runtimeWireRecorders = new Map<string, RuntimeWireRecorder>();
  private readonly smState = createSessionManagerState(this.runtimeWireRecorders);
  private get sessions() { return this.smState.sessions; }
  private get forkEngineInflight() { return this.smState.forkEngineInflight; }
  private get handoverReceipts() { return this.smState.handoverReceipts; }
  private get goalStatus() { return this.smState.goalStatus; }
  private get goalClocks() { return this.smState.goalClocks; }
  private get goalDispatchInFlight() { return this.smState.goalDispatchInFlight; }
  private get pendingGoalDoneMsg() { return this.smState.pendingGoalDoneMsg; }
  private get bgNoticeBuf() { return this.smState.bgNoticeBuf; }
  private get closingSessions() { return this.smState.closingSessions; }
  private get closingInFlight() { return this.smState.closingInFlight; }
  private get recoveredChangeSessions() { return this.smState.recoveredChangeSessions; }
  private get turnText() { return this.smState.turnText; }
  private get turnOpen() { return this.smState.turnOpen; }
  private get turnOutputDuration() { return this.smState.turnOutputDuration; }
  private get turnFresh() { return this.smState.turnFresh; }
  private get turnFallback() { return this.smState.turnFallback; }
  private get turnPlanDoc() { return this.smState.turnPlanDoc; }
  private get liveSnippets() { return this.smState.liveSnippets; }
  private get scanSettle() { return this.smState.scanSettle; }
  private get turnIdBase() { return this.smState.turnIdBase; }
  private get maxSessionTurnId() { return this.smState.maxSessionTurnId; }
  private get bgFlushTs() { return this.smState.bgFlushTs; }
  private get deferredCompletion() { return this.smState.deferredCompletion; }
  private get deferredRealizeTimers() { return this.smState.deferredRealizeTimers; }
  private get steerCancelInFlight() { return this.smState.steerCancelInFlight; }
  private get retiredPromptMarks() { return this.smState.retiredPromptMarks; }
  private get undoingSessions() { return this.smState.undoingSessions; }
  private get runtimeSnaps() { return this.smState.runtimeSnaps; }
  private get foldPrevPlanMode() { return this.smState.foldPrevPlanMode; }
  private get inFlightTurn() { return this.smState.inFlightTurn; }
  private get turnError() { return this.smState.turnError; }
  private get retryChains() { return this.smState.retryChains; }
  private get retryPromptMarkers() { return this.smState.retryPromptMarkers; }
  private get adapterDisposals() { return this.smState.adapterDisposals; }
  private get lastUsageSnapshot() { return this.smState.lastUsageSnapshot; }
  private get usageSeedCache() { return this.smState.usageSeedCache; }
  private get rehomeTrimCache() { return this.smState.rehomeTrimCache; }
  private get seedPreserve() { return this.smState.seedPreserve; }
  private get seedErroredTurns() { return this.smState.seedErroredTurns; }
  private get seedInflight() { return this.smState.seedInflight; }
  private get subagentApplyPending() { return this.smState.subagentApplyPending; }
  private get sharedSubagentApplyPending() { return this.smState.sharedSubagentApplyPending; }
  private get subagentEvidence() { return this.smState.subagentEvidence; }
  private get dispatchingCount() { return this.smState.dispatchingCount; }
  private get worktreeOpsBusy() { return this.smState.worktreeOpsBusy; }
  private get pendingDispatchAborts() { return this.smState.pendingDispatchAborts; }
  private get pendingDispatchMeta() { return this.smState.pendingDispatchMeta; }
  private get userStopPending() { return this.smState.userStopPending; }
  private get compactingSessions() { return this.smState.compactingSessions; }
  private readonly providerHandoverSessions = new Set<string>();

  private readonly turnClock: TurnClock;
  private target: RenderTarget | undefined;
  private readonly changes = new ChangeTracker();
  private readonly turnInvariants = new TurnInvariantMonitor({
    steerProfileOf: (_sessionId, engine) => resolvePluginProtocolProfile(engine)?.steer,
    usageTimingProfileOf: (_sessionId, engine) => resolvePluginProtocolProfile(engine)?.usage.timing,
    checkTimingDeficit: false,
  });
  private readonly flightRecorder = new FlightRecorder({
    userDataDir: () => this.userDataDir,
    getRecorder: (sessionId) => this.runtimeWireRecorders.get(sessionId),
    getSessionInfo: (sessionId) => {
      const s = this.sessions.get(sessionId);
      return s
        ? { engine: s.meta.engine, engineVersion: getObservedEngineVersion(s.meta.engine), cwd: s.meta.cwd }
        : undefined;
    },
  });
  private readonly offProtocolIssue: () => void;
  private readonly steerLifecycle = new SteerLifecycleCoordinator({
    hasSession: (sessionId) => this.sessions.has(sessionId),
    engineOf: (sessionId) => this.sessions.get(sessionId)?.meta.engine,
    forward: (sessionId, event) => this.forward(sessionId, event),
    recordAudit: (engine, kind, detail, raw) => compatAudit.record(engine, kind, detail, raw),
    policyOf: (sessionId) => {
      const session = this.sessions.get(sessionId);
      const declared = session ? ENGINE_REGISTRY[session.meta.engine]?.protocolProfile?.steer : undefined;
      const adapter = asSteerable(session?.adapter);
      return {
        ackMode: adapter
          ? (adapter.steerConfirmable === true ? 'confirmable' : 'boundary-emulated')
          : (declared?.ackMode ?? 'boundary-emulated'),
        turnTopology: adapter?.steerTurnTopology ?? declared?.turnTopology ?? 'in-turn',
        handoffTimeoutMs: adapter?.steerHandoffTimeoutMs ?? declared?.handoffTimeoutMs ?? 4_000,
      };
    },
    adapterEpoch: (sessionId) => this.sessions.get(sessionId)?.adapterEpoch ?? 0,
    observeHostEvent: (sessionId, event) =>
      this.turnInvariants.observe(sessionId, this.sessions.get(sessionId)?.meta.engine, event),
    onHandoffChanged: (sessionId, active) => this.queueCoordinator?.onSplitHandoffChanged(sessionId, active),
    onSteerCancelled: (sessionId, messageId, reason) =>
      this.queueCoordinator?.onSteerCancelled(sessionId, messageId, reason),
    onAdapterEpochBumped: (sessionId, cancelledSteerCount) =>
      this.queueCoordinator?.onAdapterEpochBumped(sessionId, cancelledSteerCount),
    toolCallExists: (sessionId, toolCallId) =>
      this.getMessages(sessionId).some((m) => m.kind === 'tool_call' && m.toolCallId === toolCallId),
    hasOpenToolCards: (sessionId, turnId) => messagesHaveOpenToolCards(this.getMessages(sessionId), turnId),
    hasStreamingTail: (sessionId, turnId, incomingType, incomingMessageId) => {
      const last = this.getMessages(sessionId).at(-1);
      if (!last || last.turnId !== turnId || (last.kind !== 'text' && last.kind !== 'thinking') || last.streaming !== true) return false;
      if (
        incomingMessageId !== undefined &&
        last.messageId !== undefined &&
        last.messageId !== incomingMessageId &&
        ((incomingType === 'text.delta' && last.kind === 'text') || (incomingType === 'thinking.delta' && last.kind === 'thinking'))
      ) return false;
      return true;
    },
    log: (level, message, data) => log[level]('session', message, data),
  });
  private readonly turnOrdering = new TurnOrdering({
    turnOpen: (sessionId) => this.turnOpen.has(sessionId),
    activeTurnId: (sessionId) => this.activeTurnIdForCancel(sessionId),
    adapterEpoch: (sessionId) => this.sessions.get(sessionId)?.adapterEpoch ?? 0,
    toolCallExists: (sessionId, toolCallId) =>
      this.getMessages(sessionId).some((m) => m.kind === 'tool_call' && m.toolCallId === toolCallId),
    hasOpenToolCards: (sessionId, turnId) => messagesHaveOpenToolCards(this.getMessages(sessionId), turnId),
    hasStreamingTail: (sessionId, turnId, incomingType, incomingMessageId) => {
      const last = this.getMessages(sessionId).at(-1);
      if (!last || last.turnId !== turnId || (last.kind !== 'text' && last.kind !== 'thinking') || last.streaming !== true) {
        return false;
      }
      if (
        incomingMessageId !== undefined &&
        last.messageId !== undefined &&
        last.messageId !== incomingMessageId &&
        ((incomingType === 'text.delta' && last.kind === 'text') ||
          (incomingType === 'thinking.delta' && last.kind === 'thinking'))
      ) {
        return false;
      }
      return true;
    },
    onCancelQuiescenceTimeout: (sessionId, turnId, epoch) => this.retireCancelQuiescenceAdapter(sessionId, turnId, epoch),
    log: (level, message, data) => log[level]('session', message, data),
  }, this.steerLifecycle);
  private shuttingDown = false;
  private static readonly DEFERRED_REALIZE_QUIET_MS = 1_500;
  private readonly steerEcho: SteerEchoTracker;
  private readonly MARK_PROMPT_TIMEOUT_MS = 8_000;

  /** 读取 runtime 快照；会话不存在返回 undefined（随删除清理）。 */
  runtimeSnapshotFor(sessionId: string): RuntimeSnapEntry | undefined {
    if (!this.sessions.has(sessionId)) return undefined;
    return this.runtimeSnaps.get(sessionId);
  }

  remoteRuntimeSnapshot(sessionId: string): RuntimeSnapEntry | undefined {
    return this.runtimeSnapshotFor(sessionId);
  }

  /** 读取后台任务计数（bgAlive/bgPending）。 */
  backgroundCountsFor(sessionId: string): { alive: number; pending: number } | undefined {
    const rec = this.sessions.get(sessionId);
    if (!rec) return undefined;
    return { alive: rec.bgAlive ?? 0, pending: rec.bgPending ?? 0 };
  }

  remoteBackgroundCounts(sessionId: string): { alive: number; pending: number } | undefined {
    return this.backgroundCountsFor(sessionId);
  }

  /** 跨引擎后台任务台账快照（`background.task.*` 的权威全量视图）。 */
  backgroundTasksSnapshot(sessionId: string): BackgroundTaskSnapshot | null {
    return this.bgTasksFor(sessionId)?.snapshot() ?? null;
  }

  /** 只读 sidechat 实际生效工具模式（Pi 回落全关工具等）：供远程 runtime 视图透出。 */
  readOnlyToolModeFor(sessionId: string): 'read-only-tools' | 'tools-disabled' | 'unknown' | undefined {
    return this.sessions.get(sessionId)?.readOnlyToolMode;
  }

  private isSessionHandovering(sessionId: string): boolean {
    return this.agyRecovery.isHandovering(sessionId) || this.runtimeLifecycle.isHandovering(sessionId);
  }

  private bgTasksFor(sessionId: string): BackgroundTaskRegistry | undefined {
    return ensureSessionBgTasks(
      this.sessions,
      sessionId,
      (id) => this.isSessionHandovering(id),
      (id, ev) => this.forward(id, ev),
      (sid, snap) => this.usageRuntimeCoordinator.onBackgroundTasksSnapshot(sid, snap),
    );
  }

  private resetEngineBgTasks(s: LiveSession): void {
    resetSessionEngineBgTasks(s);
  }

  /** 远程摘要签名：驻留或 pendingEvict 用 store rev；未驻留合并 `.json` 与 `.journal.jsonl`。 */
  messageRevisionStamp(sessionId: string): string | undefined {
    return computeMessageRevisionStamp(this.messageStore, (id) => this.messagesFile(id), sessionId);
  }

  messageStampForRemote(sessionId: string): string | undefined {
    return this.messageRevisionStamp(sessionId);
  }

  private noteRuntimeSnap(sessionId: string, patch: Partial<RuntimeSnapEntry>): void {
    patchRuntimeSnapEntry(this.runtimeSnaps, sessionId, patch);
  }

  /** 清理受 Antigravity 同槽重登/降级/登出/CLI 变更影响的会话运行时模型与思考档快照，避免旧 Pro 列表覆盖新目录。 */
  clearAntigravityRuntimeModels(slot?: AntigravityAccountSlotId | 'active'): void {
    for (const [id, s] of this.sessions) {
      if (!antigravityAccountPoolSupported(s.meta.engine)) continue;
      const bound = s.meta.antigravityAccountSlot;
      const matches =
        slot === undefined
          ? true
          : slot === 'active'
            ? bound === undefined
            : bound === slot || bound === undefined;
      if (!matches) continue;
      this.eventRouter.clearRuntimeModelsAndThinking(id);
      const snap = this.runtimeSnaps.get(id);
      if (!snap || (snap.models === undefined && snap.thinking === undefined)) continue;
      const next = { ...snap };
      delete next.models;
      delete next.thinking;
      this.runtimeSnaps.set(id, next);
    }
  }

  /** kimi KAP 目录（server 级共享缓存，见 `KapServerHost.fetchModelCatalog`）。
   *  目录水合同时取展示名与思考档位；会话优先消费 `models.update.catalog`，
   *  双端设置页经本方法读取同一份 server 目录。`throwOnError=true` 用于管理面失败重试。 */
  kimiCatalog(force = false, throwOnError = false, allowStart = true): Promise<KimiCatalogModel[]> {
    return fetchKimiCatalog(this.kapHost, force, throwOnError, allowStart);
  }

  kimiCatalogSnapshot(force = false, allowStart = true): Promise<{ models: KimiCatalogModel[]; revision: number }> {
    return this.kapHost.fetchModelCatalogSnapshot(force, true, allowStart);
  }

  kimiCatalogRevision(): number {
    return this.kapHost.catalogRevision;
  }

  /** 引擎运行时目录 → 指定模型的思考档位值域与默认档（远程手机端选择器
   *  水合用）。opencode = /config/providers 的 reasoning variants 键名；
   *  dsh = session/modelCatalog 的 reasoning.efforts；omp = 模型目录 thinking[]
   *  （off/auto + 精细档，与桌面 effort.ts 的 omp 值域同口径）。目录拉取失败/模型
   *  无声明/引擎不适用 → undefined（手机端选择器保持隐藏）。 */
  async engineEffortsFor(engine: EngineId, modelId: string, antigravityCatalogKey?: string): Promise<{ efforts: string[]; defaultEffort?: string } | undefined> {
    return resolveEngineEffortsFor(engine, modelId, {
      opencode: this.opencodeHost,
      dsh: this.dshCatalog,
      ...(antigravityCatalogKey ? { antigravityCatalogKey } : {}),
      antigravityCliPath: this.settings.get().antigravityCliPath || undefined,
    });
  }

  /** 逐 token IPC 合批（P0）：每帧（16ms）最多一次 webContents.send，
   *  多会话并发时把 IPC 唤醒从 N×token 频率降到 ~60 次/秒。 */
  private batchQueue: EngineEventEnvelope[] = [];

  /** 窄领域事件订阅港（主进程跨子系统消费 Session / 工具事件，替代手写回调散接）。 */
  get domainEvents(): SessionDomainEventPort {
    return this.eventRouter.domainEvents;
  }

  /** 外部工具信封（Browser / Computer 审批）经路由器统一盖 monotonic 序并走领域总线。 */
  emitExternalEnvelope(envelope: EngineEventEnvelope): EngineEventEnvelope {
    return this.eventRouter.emitExternalEnvelope(envelope);
  }

  /** 会话是否有主进程来源的投递在途（cron/赛马/远端发送等 dispatching 计数 >0）。 */
  isDispatching(sessionId: string): boolean {
    return this.promptCoordinator.isDispatching(sessionId);
  }

  /** 会话是否正在执行「回退到某个提问」事务（undo-to-prompt）。 */
  isUndoing(sessionId: string): boolean {
    return this.undoingSessions.has(sessionId);
  }
  isCompacting(sessionId: string): boolean {
    return this.compactingSessions.has(sessionId);
  }
  /** 会话是否正在执行会改动工作区文件的事务（undo / worktree 操作，不含仅调上下文的 compacting）。 */
  isWorkspaceBusy(sessionId: string): boolean {
    return this.undoingSessions.has(sessionId) || this.worktreeOpsBusy.has(sessionId);
  }
  private batchTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly BATCH_WINDOW_MS = 16;
  /** 空闲扫描周期：低频兜底，正常路径由「adapter 就绪/会话回 idle」即时触发。 */
  private readonly ADAPTER_SWEEP_INTERVAL_MS = 30 * 1000;
  private idleAdapterSweep: ReturnType<typeof setInterval> | null = null;

  /** 在途用量检查点周期：纯闪退兜底（强杀最多丢最后一个间隔），低频且仅在
   *  快照值有变化时写盘。 */
  private readonly USAGE_CHECKPOINT_SWEEP_MS = 30 * 1000;
  private usageCheckpointSweep: ReturnType<typeof setInterval> | null = null;

  /** 消息文件异步写串行链（sessionId → promise）：保顺序、防并发覆盖。 */
  /** 桌面当前正在浏览的焦点会话：纳入主进程常驻淘汰保护（仅 1 条），
   *  避免定时 sweep 或后台读路径把当前会话从内存驱逐引发切回重读抖动。 */
  private desktopActiveSessionId: string | undefined;

  /** 会话消息的主进程权威存储（内存 + journal + 快照）：引擎事件在 forward() 里
   *  折叠落库，渲染层只是同一份折叠的展示侧、永不落盘——渲染层卡顿/崩溃不再
   *  影响数据安全（2026-09-20 渲染层冻结 33 分钟致磁盘停更事故的根治）。 */
  private readonly messageMetaIndex = new MessageMetaIndexStore(() => this.userDataDir);

  private readonly messageStore = new MessageStore(
    // 与 `metaFile` 同因：目录**构造期**捕获（此处是惰性闭包，首次调用发生在
    // 构造函数体之后，届时 `this.userDataDir` 已落定）。写成现取
    // `app.getPath('userData')` 会让迟到写落到别的用例目录 —— 本套件
    // `messageStore.test.ts` 的 `managers[]` + `flushMessageWrites()` 收尾
    // 正是为对抗这个形态（见该文件头注释的 A/B 撞车实录）。
    () => join(this.userDataDir, 'messages'),
    // 会话创建时刻经闭包从 sessions 现取（meta 已在构造期 loadPersistedMetas 落定）：
    // 它是「哪些行是 fork/换引擎继承来的」判据（见 `@shared/usageSummary`）。
    (messages, sessionId) =>
      reconcileLoadedMessages(
        messages,
        this.sessions.get(sessionId)?.meta.createdAt,
        this.raceById,
        this.sessions.get(sessionId)?.meta.engine,
        sessionId,
        createMessageReconcileHooks(),
      ),
    // 常驻预算淘汰的忙碌保护：在跑回合 / 在途投递 / 隔离区写操作 / 后台任务账本
    // 非零的会话绝不可被淘汰（淘汰是「先快照再摘表」，撞上在写的会话会丢数据）；
    // 同时保护当前桌面焦点会话（最多 1 条），避免后台扫描或定时 sweep 误驱逐。
    (sessionId) => sessionId === this.desktopActiveSessionId || this.hasPendingWork(sessionId) || this.isEphemeralSession(sessionId),
    this.messageMetaIndex,
    (sessionId) => this.isEphemeralSession(sessionId),
  );

  private isEphemeralSession(sessionId: string): boolean {
    const meta = this.sessions.get(sessionId)?.meta;
    return meta ? this.policyOf(meta).ephemeral : false;
  }

  /** 会话在途工作判据（消息常驻淘汰 + 退出闸门共用）；已删会话不算，
   *  `ignoreIdleAdapter` 排除空闲进程，`ignoreStarting` 排除「裸启动/warmup」
   *  （进程正在起但还没有任何回合在跑）。 */
  hasPendingWork(sessionId: string, ignoreIdleAdapter = false, ignoreStarting = false): boolean {
    return this.promptCoordinator.hasPendingWork(sessionId, ignoreIdleAdapter, ignoreStarting);
  }

  /** 派生历史快照：冻结模型归属 + 派生所有权下的崩溃收口 —— fork / 切引擎预检 / 真切共用同一语义。 */
  private handoverHistorySnapshot(
    sessionId: string,
    fallbackModel: string,
  ): { raw: UnifiedMessage[]; recovered: UnifiedMessage[] } {
    return this.switchCoordinator.handoverHistorySnapshot(sessionId, fallbackModel);
  }

  /** 派生历史（fork / 切引擎）的源忙碌判据：真在跑（回合/投递/后台任务…）或正在压缩。 */
  private handoverSourceBusy(sessionId: string): boolean {
    return this.switchCoordinator.handoverSourceBusy(sessionId);
  }

  /** 忙源派生的**会话事实公告**（fork / 切引擎共用，不走 toast）。 */
  private async appendBusyHandoverNote(branchSessionId: string, worktreeForked: boolean): Promise<void> {
    return this.switchCoordinator.appendBusyHandoverNote(branchSessionId, worktreeForked);
  }

  /** 渲染层重载后主动刷一遍。 */
  private readonly usageLedger: UsageLedger;
  private readonly usageRollbackLedger: UsageLedger;
  private readonly usageCheckpointLedger: UsageLedger;
  private metaWriteChain: Promise<void> = Promise.resolve();
  private persistMetasTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly userDataDir: string;
  private readonly offAgySlotInvalidated: () => void;
  private readonly offAgySlotCredentialsChanged: () => void;
  private readonly agyRecovery: SessionAccountRecovery = createSessionAccountRecovery({
    rootDir: () => join(this.userDataDir, 'antigravity'),
    cliPath: () => this.settings.get().antigravityCliPath,
    meta: (id) => this.sessions.get(id)?.meta,
    enabled: (meta) => ENGINE_REGISTRY[meta.engine]?.hasNativeAccountRecovery === true && this.settings.get().antigravityAutoSwitch === true && !meta.archived,
    handover: (sessionId, slot, replayOriginal, options) => this.handoverAntigravityAccount(sessionId, slot, replayOriginal, options),
    announce: (sessionId, text) => this.appendSystemText(sessionId, text),
    resume: async (id, text, atts, effort, commandId, extras) => {
      const resumeExtras = { ...(extras ?? {}), dispatchKind: 'recovery-resume' as const };
      const res = await this.prompt(id, text, atts, effort, undefined, 'auto', resumeExtras, 'dispatch', true, commandId);
      if (!res.delivered) {
        const err = new Error(`Antigravity failover resume aborted (${res.reason})`);
        err.name = 'AbortError';
        throw err;
      }
    },
    hasActiveRetry: (id) => this.turnRetryOf(id) !== undefined,
    resumeGoal: (id, obj, atts, commandId) =>
      this.setGoal(id, obj, atts, undefined, commandId, undefined, undefined, true),
    onRecoveryAborted: (sessionId, reason, commandId) => {
      if (!commandId) return;
      if (this.turnRetryOf(sessionId) !== undefined) return;
      const entry = this.commandCausality.entryOf(commandId);
      if (!entry || entry.status !== 'dispatched') return;
      const error = reason === 'error' ? this.turnError.get(sessionId)?.message : undefined;
      this.commandCausality.settleCommand(commandId, reason, error);
      this.commandCausality.settleUnboundSteered(sessionId, reason, error);
    },
    activeSessions: () => this.activeAccountRecoverySessions(),
  });

  constructor(
    private readonly settings: SettingsStore,
    private readonly opencodeHost: EngineHostRefs['opencodeHost'],
    private readonly opencodeHub: EngineHostRefs['opencodeHub'],
    private readonly kapHost: EngineHostRefs['kapHost'],
    private readonly dshHost: EngineHostRefs['dshHost'],
    private readonly dshCatalog: EngineHostRefs['dshCatalog'],
    private readonly directUsage: DirectUsageRecorder,
    private readonly options: SessionManagerOptions = {},
  ) {
    const smRef = this;
    this.nowMs = options.clock ? () => options.clock!.now() : () => Date.now();
    this.nextId = options.idGenerator ?? randomUUID;
    this.userDataDir = app.getPath('userData');
    // dsh 宿主是**单连接多逻辑流**：采集必须按帧里的 sessionId 路由到会话采集器，
    // 路由不到就丢（见 runtimeWire/sessionRoute.ts）。tap 常驻但只在有采集器时落帧。
    // 单测会以空桩构造本类（dshHost 为 {}），故按能力探测而非直接调用。
    if (typeof this.dshHost?.setWireTap === 'function') {
      this.dshHost.setWireTap({
        onOutbound: (frame) => this.routeRuntimeWireFrame('out', frame),
        onInbound: (frame) => this.routeRuntimeWireFrame('in', frame),
      });
    }
    this.towerOps = new SessionTowerOps({
      sessions: this.sessions,
      forward: (sessionId, event) => this.forward(sessionId, event),
    });

    const registry = createSessionRegistryOps(() => this.hostsForRegistry);
    const assembled = assembleSessionCoordinators({
      userDataDir: this.userDataDir,
      getUserDataDir: () => app.getPath('userData'),
      metaFile: this.metaFile,
      batchWindowMs: this.BATCH_WINDOW_MS,
      markPromptTimeoutMs: this.MARK_PROMPT_TIMEOUT_MS,
      settings: this.settings,
      directUsage: this.directUsage,
      state: this.smState,
      messageStore: this.messageStore,
      getChanges: () => smRef.changes,
      agyRecovery: this.agyRecovery,
      turnInvariants: this.turnInvariants,
      flightRecorder: this.flightRecorder,
      turnOrdering: this.turnOrdering,
      steerLifecycle: this.steerLifecycle,
      commandCausality: this.commandCausality,
      builtinMcpProviders: this.builtinMcpProviders,
      worktree: worktreeService,
      trust: trustService,
      documentFailureCache,
      notify: (opts) => notifyWithSession(opts),
      createUntrustedWorkspaceError: (engine, cwd, profileId) => new UntrustedWorkspaceError(engine, cwd, profileId),
      isWorktreeError: (err): err is WorktreeError => err instanceof WorktreeError,
      createWorktreeError: (code, message, residues) => new WorktreeError(code, message, residues),
      mapRootToWorktree,
      mapWorktreeToRoot,
      sharesWorktree,
      uniqueWorktreeEntries,
      retainTowerSessionHint,
      emitShadowEvent: (ev) => shadowEventBus.emitEvent(ev),
      registry,
      readWorkflowAgentTranscript: readWorkflowSubagentTranscript,
      refreshOmpCatalog,
      resolveCodexProviderForSession: async (sessionProviderId) => codexProviderScopeForSession(await readCodexConfigAsync(), sessionProviderId),
      resolveModelContextWindow: (engine, modelId, codexProviderId) =>
        resolveModelContextWindow(engine, modelId, { opencodeHost: this.opencodeHost, dshCatalog: this.dshCatalog, codexProviderId }),
      resolveMaxEngineContextWindow: (engine, hiddenSlugs, codexProviderId) =>
        resolveMaxEngineContextWindow(
          engine,
          { opencodeHost: this.opencodeHost, dshCatalog: this.dshCatalog, codexProviderId },
          hiddenSlugs,
        ),
      supportsRuntimeFork: (engine) =>
        ENGINE_REGISTRY[engine]?.capability.fork.state === 'native' ||
        ENGINE_REGISTRY[engine]?.usesRuntimeForkSource === true,
      nowMs: () => this.nowMs(),
      nextId: () => this.nextId(),
      adapterFactoryInjected: Boolean(this.options.adapterFactory),
      resolveSubagentDefsForMeta,
      isShuttingDown: () => this.shuttingDown,
      setShuttingDown: (value) => { this.shuttingDown = value; },
      isDesktopActiveSession: (sessionId) => sessionId === this.desktopActiveSessionId,
      disposeStandbyPools: () => disposePluginStandbyPools(),
      getTarget: () => this.target,
      getBatchQueue: () => this.batchQueue,
      setBatchQueue: (q) => { this.batchQueue = q; },
      getBatchTimer: () => this.batchTimer,
      setBatchTimer: (t) => { this.batchTimer = t; },
      hasSteerPending: (sessionId) => this.steerLifecycle.hasPending(sessionId),
      getOnEngineIdleForCliUpdate: () => this.onEngineIdleForCliUpdate,
      getPermissionInterceptor: () => this.permissionInterceptor,
      dispatchPermissionRoute: (requestId, optionId, note) => this.permissionRouter.dispatch(requestId, optionId, note),
      singleActiveSessionForEngine: (engine) => this.singleActiveSessionForEngine(engine),
      pushOutboxSnapshot: (sessionId, items) => this.pushOutboxSnapshot(sessionId, items),
      pushOutboxDispatchNotice: (sessionId) => this.pushOutboxDispatchNotice(sessionId),
      require: (sessionId) => this.require(sessionId),
      policyOf: (meta) => this.policyOf(meta),
      isDispatching: (sessionId) => this.isDispatching(sessionId),
      isUndoing: (sessionId) => this.isUndoing(sessionId),
      isSessionBusy: (sessionId) => this.isSessionBusy(sessionId),
      hasPendingWork: (sessionId, ignoreIdleAdapter, ignoreStarting) => this.hasPendingWork(sessionId, ignoreIdleAdapter, ignoreStarting),
      worktreeOpBlocking: (sessionId) => this.worktreeOpBlocking(sessionId),
      liveRaceWriteLockKey: (sessionId) => this.liveRaceWriteLockKey(sessionId),
      flushPendingRaceDoneMsgs: (sessionId) => this.flushPendingRaceDoneMsgs(sessionId),
      turnRetryOf: (sessionId) => this.turnRetryOf(sessionId),
      prompt: (...args) => this.prompt(...args),
      steer: (...args) => this.steer(...args),
      cancelSteer: (...args) => this.cancelSteer(...args),
      setGoal: (...args) => this.setGoal(...args),
      forward: (sessionId, event) => this.forward(sessionId, event),
      emitLocal: (sessionId, event) => this.emitLocal(sessionId, event),
      derivedFamilyTimestamps: (metas) => this.derivedFamilyTimestamps(metas),
      derivedSessionSources: (sessionId) => this.derivedRegistry.derivedSessionSources(sessionId),
      derivedClosedSnapshots: (sessionId) => this.derivedRegistry.derivedClosedSnapshots(sessionId),
      hasActiveDerived: (sessionId) => this.derivedRegistry.hasActiveDerived(sessionId),
      hasPendingDerivedContinuation: (sessionId) => this.derivedRegistry.hasPendingDerivedContinuation(sessionId),
      isScratchChatDir: (meta) => this.isScratchChatDir(meta),
      messagesFile: (sessionId) => this.messagesFile(sessionId),
      diskMtimeMs: (sessionId) => this.diskMtimeMs(sessionId),
      usageRows: (...args) => this.usageRows(...args),
      repairLedgerRows: (sessionId, engine, rows) => this.repairLedgerRows(sessionId, engine, rows),
      authoritativeRowsFor: (sessionId) => this.authoritativeRowsFor(sessionId),
      messageRevisionStamp: (sessionId) => this.messageRevisionStamp(sessionId),
      getMessages: (sessionId) => this.getMessages(sessionId),
      saveMessages: (sessionId, messages, opts) => this.saveMessages(sessionId, messages, opts),
      knownContextWindowFor: (engine, modelId, excludeSessionId, codexProviderId) => this.knownContextWindowFor(engine, modelId, excludeSessionId, codexProviderId),
      persistMetas: () => this.persistMetas(),
      persistMetasNow: () => this.persistMetasNow(),
      persistMetasOrThrow: () => this.persistMetasOrThrow(),
      notifyMetasChanged: () => this.notifyMetasChanged(),
      persistUsageRowCacheNow: () => this.persistUsageRowCacheNow(),
      raceRoleSessionsOf: (sessionId) => this.raceRoleSessionsOf(sessionId),
      raceActiveForHost: (sessionId) => this.raceActiveForHost(sessionId),
      notifyTaskComplete: (meta) => this.notifyTaskComplete(meta),
      flushBackgroundUsage: (...args) => this.flushBackgroundUsage(...args),
      checkpointInFlightUsage: (sessionId, adapter) => this.checkpointInFlightUsage(sessionId, adapter),
      ownUsageCost: (sessionId) => this.ownUsageCost(sessionId),
      bgTasksFor: (sessionId) => this.bgTasksFor(sessionId),
      resetEngineBgTasks: (s) => this.resetEngineBgTasks(s),
      withSessionTurnId: (sessionId, event) => this.withSessionTurnId(sessionId, event),
      trackTurnOutputDuration: (sessionId, event) => this.trackTurnOutputDuration(sessionId, event),
      trackUsageCheckpoint: (sessionId, event) => this.trackUsageCheckpoint(sessionId, event),
      noteAdapterUse: (s) => this.noteAdapterUse(s),
      stampTurnClock: (sessionId) => this.stampTurnClock(sessionId),
      clearTurnClock: (sessionId) => this.clearTurnClock(sessionId),
      markRetiredEpoch: (s, epoch) => this.markRetiredEpoch(s, epoch),
      bumpAdapterEpoch: (s) => this.bumpAdapterEpoch(s),
      adapterEpochFor: (s) => this.adapterEpochFor(s),
      sweepIdleAdapters: () => this.sweepIdleAdapters(),
      flushEngineSubagentApply: (engine) => this.flushEngineSubagentApply(engine),
      notifyEngineIdleListeners: (engine) => this.notifyEngineIdleListeners(engine),
      isEngineMaintenancePending: (engine) => this.isEngineMaintenancePending(engine),
      deliverSessionSystemNote: (sessionId, note) => this.deliverSessionSystemNote(sessionId, note),
      appendSystemNote: (sessionId, note) => this.appendSystemNote(sessionId, note),
      appendSystemText: (sessionId, text) => this.appendSystemText(sessionId, text),
      seedHistoryFor: (sessionId, opts) => this.seedHistoryFor(sessionId, opts),
      noteRuntimeSnap: (sessionId, patch) => this.noteRuntimeSnap(sessionId, patch),
      syncContextWindowForModel: (sessionId, modelId) => this.syncContextWindowForModel(sessionId, modelId),
      scheduleDeferredRealize: (sessionId) => this.scheduleDeferredRealize(sessionId),
      queueBgNotice: (sessionId, name) => this.queueBgNotice(sessionId, name),
      cancelBgNotice: (sessionId) => this.clearBgNoticeTimers(sessionId),
      announceGoalDone: (sessionId, objective, timeUsedSeconds) => this.announceGoalDone(sessionId, objective, timeUsedSeconds),
      patchRaceResultCardHandoff: (sessionId, raceId, updater) => this.patchRaceResultCardHandoff(sessionId, raceId, updater),
      flushPendingSteerEcho: (sessionId, messageId, turnId) => this.flushPendingSteerEcho(sessionId, messageId, turnId),
      cancelPendingSteerEcho: (sessionId, messageId, preserveLateConfirmation) =>
        this.cancelPendingSteerEcho(sessionId, messageId, preserveLateConfirmation),
      replaySeedBudgetForSync: (sessionId) => this.replaySeedBudgetForSync(sessionId),
      replaySeedBudgetFor: (sessionId) => this.replaySeedBudgetFor(sessionId),
      queueSeedDocumentUpgrade: (sessionId, expectedSeed) => this.queueSeedDocumentUpgrade(sessionId, expectedSeed),
      notifySubagentApply: (engine) => this.notifySubagentApply(engine),
      refreshTowerSnapshot: (sessionId) => this.refreshTowerSnapshot(sessionId),
      dropTowerSnapshot: (sessionId) => this.dropTowerSnapshot(sessionId),
      emitLiveSnippet: (sessionId, snippet) => this.emitLiveSnippet(sessionId, snippet),
      onEngineEvent: (...args) => this.onEngineEvent(...args),
      ensureRuntime: (s, opts) => this.ensureRuntime(s, opts),
      startRuntime: (s, opts) => this.startRuntime(s, opts),
      trackStarting: (s, p) => this.trackStarting(s, p),
      buildAdapter: (meta, resumeSessionId, startupFacts, adapterEpoch) => this.buildAdapter(meta, resumeSessionId, startupFacts, adapterEpoch),
      injectPendingNativeHandover: (s, adapter) => this.injectPendingNativeHandover(s, adapter),
      usageSnapshotFor: (sessionId) => this.usageSnapshotFor(sessionId),
      applySidechatDefaults: (meta) => this.applySidechatDefaults(meta),
      close: (sessionId) => this.close(sessionId),
      forwardPatchedMessage: (sessionId, message, afterId) => this.forwardPatchedMessage(sessionId, message, afterId),
      documentPlan: (s) => this.documentPlan(s),
      activeTurnIdForCancel: (sessionId) => this.activeTurnIdForCancel(sessionId),
      cancelHostSubagent: (subagentId, sessionId) => this.dispatchHostSubagentCancel(subagentId, sessionId),
      cancelTurnRetry: (sessionId, reason, emit) => this.cancelTurnRetry(sessionId, reason, emit),
      appendUserMessageFromPrompt: (sessionId, opts) => this.appendUserMessageFromPrompt(sessionId, opts),
      effectiveWorkspaceRoots: (meta) => this.effectiveWorkspaceRoots(meta),
      rehomeHost: () => this.rehomeHost(),
      announceSeedDowngrade: (sessionId, engine, stats, budget) => this.announceSeedDowngrade(sessionId, engine, stats, budget),
      seedUsageOnStart: (s, startupFacts) => this.seedUsageOnStart(s, startupFacts),
      sessionMaxTurnId: (sessionId, startupFacts) => startupFacts ? this.sessionMaxTurnId(sessionId, startupFacts) : 0,
      flushBatch: () => this.flushBatch(),
      flushBatchNow: () => this.flushBatchNow(),
      clearBackgroundTimers: () => this.clearBackgroundTimers(),
      disposeAccountPool: () => {
        this.offAgySlotInvalidated();
        this.offAgySlotCredentialsChanged();
        return disposeEngineAccountPool();
      },
      cancel: (sessionId) => this.cancel(sessionId),
      canSuspendAdapter: (s) => this.canSuspendAdapter(s),
      suspendAdapter: (s, reason) => this.suspendAdapter(s, reason),
      knownModelsFor: (sessionId) => this.knownModelsFor(sessionId),
      dispatchingBegin: (sessionId) => this.dispatchingBegin(sessionId),
      dispatchingEnd: (sessionId) => this.dispatchingEnd(sessionId),
      pinEngineSessionCwd: (s) => this.pinEngineSessionCwd(s),
      retireAdapter: (s) => this.retireAdapter(s),
      prepareCwdRehome: (s, trailingNote, mergeNote) => this.prepareCwdRehome(s, trailingNote, mergeNote),
      rehomeRuntime: (s, adapter) => this.rehomeRuntime(s, adapter),
      makeScratchDir: (id) => this.makeScratchDir(id),
      forkWindowFor: (engine, modelId, persisted) => this.forkWindowFor(engine, modelId, persisted),
      nativeHandover: (codec, dir, model, history, preset, modelProvider) =>
        this.nativeHandover(codec, dir, model, history, preset, modelProvider),
      clearPendingSteerEcho: (sessionId) => this.clearPendingSteerEcho(sessionId),
      abortPendingDispatches: (sessionId) => this.abortPendingDispatches(sessionId),
      clearSubagentTranscriptCache: (sessionId) => this.clearSubagentTranscriptCache(sessionId),
      pruneSubagentApplyPending: (sessionId) => this.pruneSubagentApplyPending(sessionId),
      onSessionDeletedState: (sessionId, deletedMeta) => this.onSessionDeletedState(sessionId, deletedMeta),
      // 惰性闭包：`setSharedMcp()` 在构造之后才由 index.ts 注入，严禁传值快照。
      onAdapterEpochBumped: (sessionId, nextEpoch) =>
        this.sharedMcpRouter?.retireDirectSession({
          cyberslotsSessionId: sessionId,
          maxAdapterEpochExclusive: nextEpoch,
        }),
      forgetSessionRuntimeStateOnClose: (sessionId) => this.forgetSessionRuntimeStateOnClose(sessionId),
      prepareRaceContextHandover: (snapshot, engine, modelId, cwd, agentPreset, modelProvider) =>
        this.prepareRaceContextHandover(snapshot, engine, modelId, cwd, agentPreset, modelProvider),
      isProviderHandovering: (sessionId) => this.providerHandoverSessions.has(sessionId),
      materializeSessionLinks: (hostSessionId, links, totalBudget) =>
        this.sessionLinkMaterializer
          ? this.sessionLinkMaterializer(hostSessionId, links, totalBudget)
          : Promise.resolve(''),
    });

    this.offProtocolIssue = assembled.offProtocolIssue;
    this.turnClock = assembled.turnClock;
    this.outbox = assembled.outbox;
    this.queueCoordinator = assembled.queueCoordinator;
    this.steerEcho = assembled.steerEcho;
    this.usageLedger = assembled.usageLedger;
    this.usageRollbackLedger = assembled.usageRollbackLedger;
    this.usageCheckpointLedger = assembled.usageCheckpointLedger;
    this.persistenceCoordinator = assembled.persistenceCoordinator;
    this.usageLedgerCoordinator = assembled.usageLedgerCoordinator;
    this.usageRuntimeCoordinator = assembled.usageRuntimeCoordinator;
    this.usageAsyncCoordinator = assembled.usageAsyncCoordinator;
    this.eventRouter = assembled.eventRouter;
    this.switchCoordinator = assembled.switchCoordinator;
    this.promptCoordinator = assembled.promptCoordinator;
    this.runtimeLifecycle = assembled.runtimeLifecycle;
    this.subagentCoordinator = assembled.subagentCoordinator;
    this.worktreeCoordinator = assembled.worktreeCoordinator;
    this.lifecycleOpsCoordinator = assembled.lifecycleOpsCoordinator;
    this.swarmCoordinator = assembled.swarmCoordinator;
    this.shadowGuard = assembled.shadowGuard;

    this.loadPersistedMetas();
    this.offAgySlotInvalidated = this.agyRecovery.onSlotInvalidated((slot, reason) => {
      void invalidatePluginStandbySlot(slot);
      void this.runtimeLifecycle.reconcileInvalidatedAntigravitySlot(slot, reason);
    });
    this.offAgySlotCredentialsChanged = this.agyRecovery.onSlotCredentialsChanged((slot) => {
      void invalidatePluginStandbySlot(slot);
      this.runtimeLifecycle.suspendIdleAdaptersForAntigravitySlot(slot);
    });
    void this.runtimeLifecycle.reconcileUnavailableAntigravitySlots();
    this.loadUsageRowCache();
    this.scheduleWarmupUsageRowCache();
    this.idleAdapterSweep = setInterval(() => {
      this.sweepIdleAdapters();
      this.evaluateLongSilenceInvariants();
      void this.messageStore.enforceResidentCapFully(this.desktopActiveSessionId).catch(() => undefined);
    }, this.ADAPTER_SWEEP_INTERVAL_MS);
    this.idleAdapterSweep.unref?.();
    this.usageCheckpointSweep = setInterval(() => this.sweepUsageCheckpoints(), this.USAGE_CHECKPOINT_SWEEP_MS);
    this.usageCheckpointSweep.unref?.();
    trustService.setKimiTrustBridge(createKimiTrustBridge(this.kapHost));
    this.sweepWorktreeWorkspaceEntities();
  }

  /** 生命周期策略唯一入口：按 raceId/sidechat 改变语义的判断一律经此，禁止内联散落。
   *  语义见 `@shared/sessionPolicy`；赛马业务（结果卡/家族写入/用量归并计算）不走这里。 */
  private policyOf(meta: Pick<SessionMeta, 'raceId' | 'sidechat' | 'derivedKind'>): SessionPolicy {
    return sessionPolicyFor(meta);
  }

  /** 共享 server 引擎的全局子代理配置接线（组合根调用一次，早于任何 spawn）。 */
  attachHostConfigProviders(): void {
    this.subagentCoordinator.attachHostConfigProviders();
  }

  /** 内存压力分级回收：合并搜索索引分级裁剪、子代理转录缓存回收与消息库异步排空（仅上报真实完成释放增量）。 */
  reclaimMemory(level: 'warn' | 'critical'): Record<string, number> {
    const search = this.persistenceCoordinator.reclaimSearchIndex(level);
    const caches = this.persistenceCoordinator.reclaimMemory(level === 'critical', { skipSearchIndex: true });
    const store = this.messageStore.reclaimMemory(level, this.desktopActiveSessionId);
    return {
      searchEntries: search.evictedEntries,
      searchBytes: search.evictedBytes,
      transcriptsCleared: caches.transcriptsCleared,
      cleanEvicted: store.cleanEvicted,
      dirtyCompleted: store.completedDelta,
    };
  }

  /** 压力/子进程膨胀泄压：按重启代价挂起空闲适配器（严禁回收进 standby 池；不动 MessageStore）。 */
  reclaimIdleAdapters(
    level: 'warn' | 'critical',
    reason: 'memory pressure' | 'child process bloat' = 'memory pressure',
  ): { suspended: number } {
    const idle = [...this.sessions.values()].filter((s) => this.runtimeLifecycle.canSuspendAdapter(s));
    const maxSuspend = level === 'critical' ? Number.POSITIVE_INFINITY : 2;
    idle.sort((a, b) => {
      const costDiff = runtimePolicyOf(a.meta.engine).restartCost - runtimePolicyOf(b.meta.engine).restartCost;
      if (costDiff !== 0) return costDiff;
      return a.adapterLastUsedAt - b.adapterLastUsedAt;
    });
    const minIdleMs = level === 'critical' ? 0 : IDLE_CAP_MIN_GRACE_MS;
    let suspended = 0;
    for (let i = 0; i < idle.length && suspended < maxSuspend; i += 1) {
      const s = idle[i]!;
      if (Date.now() - s.adapterLastUsedAt < minIdleMs) continue;
      this.runtimeLifecycle.suspendAdapter(s, reason, { evictMode: 'none' });
      suspended += 1;
    }
    return { suspended };
  }

  /** 启动清扫：旧版本曾把隔离会话的 worktree 检出路径（userData/worktrees/...） 持久化为工作区实体且只增不减。 */
  private sweepWorktreeWorkspaceEntities(): void {
    this.worktreeCoordinator.sweepWorktreeWorkspaceEntities();
  }

  /** 启动期残留自动 stash 扫描（只读）：崩溃/强杀/断电若落在自动 stash 通道的 */
  async sweepStashResidues(): Promise<void> {
    return this.worktreeCoordinator.sweepStashResidues();
  }

  /** 启动期孤儿隔离检出扫描（契约 367，只读 + 通知中心点名，**绝不自动删**） */
  async sweepOrphanedCheckouts(): Promise<void> {
    return this.worktreeCoordinator.sweepOrphanedCheckouts();
  }

  /** Renderer webContents that receives engine events. */
  attach(target: RenderTarget): void {
    this.target = target;
    this.pushAllOutboxSnapshots();
    this.queueCoordinator.onHostAttached();
  }

  private pushOutboxSnapshot(sessionId: string, items: QueuedMessage[]): void {
    pushOutboxSnapshotToTarget(this.target, sessionId, items);
  }

  private pushOutboxDispatchNotice(sessionId: string): void {
    pushOutboxDispatchNoticeToTarget(this.target, sessionId);
  }

  private pushAllOutboxSnapshots(): void {
    pushAllOutboxSnapshotsToTarget(this.target, this.outbox.snapshot());
  }

  outboxSnapshot(): Record<string, QueuedMessage[]> {
    return this.outbox.snapshot();
  }

  outboxList(sessionId: string): QueuedMessage[] {
    return this.outbox.get(sessionId);
  }

  outboxEnqueue(req: OutboxEnqueueInput): OutboxMutationResult {
    return this.queueCoordinator.enqueue(req);
  }

  outboxFlushSync(): void {
    this.outbox.flushSync();
  }

  outboxFlushSyncOrThrow(): void {
    this.outbox.flushSyncOrThrow();
  }

  outboxRemove(sessionId: string, itemId: string): OutboxMutationResult {
    return this.queueCoordinator.remove(sessionId, itemId);
  }

  outboxMove(sessionId: string, itemId: string, direction: OutboxMoveDirection): OutboxMutationResult {
    return this.queueCoordinator.move(sessionId, itemId, direction);
  }

  outboxSteer(sessionId: string, itemId: string): Promise<OutboxMutationResult> {
    return this.queueCoordinator.steerQueued(sessionId, itemId);
  }

  outboxCancelSteer(sessionId: string, itemId: string): Promise<OutboxMutationResult> {
    return this.queueCoordinator.cancelSteerQueued(sessionId, itemId);
  }

  outboxReplaceAll(next: Record<string, QueuedMessage[]>): void {
    this.outbox.replaceAll(next);
    this.queueCoordinator.reconcilePersistedOutboxCausality();
  }

  commandIdForTurn(sessionId: string, turnId: number, producerEpoch?: number): string | undefined {
    const epoch = producerEpoch ?? this.sessions.get(sessionId)?.adapterEpoch ?? 0;
    return this.commandCausality.commandIdForTurn(sessionId, epoch, turnId);
  }

  onCommandSettled(commandId: string, listener: (settlement: CommandSettlement) => void): () => void {
    return this.commandCausality.onSettled(commandId, listener);
  }

  /** N 路内置 MCP 工具提供方（browser / computer / 未来通用 MCP 服务）；key 为 provider.id。 */
  private readonly builtinMcpProviders = new Map<string, BuiltinMcpProvider>();
  private get permissionRouter() { return this.derivedRegistry.permissionRouter; }
  private get subagentCancelHandlers() { return this.derivedRegistry.subagentCancelHandlers; }
  private get permissionInterceptor() { return this.derivedRegistry.permissionInterceptor; }
  /** 接入共享宿主 MCP 路由与 Streamable HTTP 网关，并同步已登记的全部内置 provider。 */
  setSharedMcp(router: SessionMcpRouter, gateway: BuiltinMcpHttpGateway): void {
    this.sharedMcpRouter = router;
    this.builtinMcpGateway = gateway;
    for (const provider of this.builtinMcpProviders.values()) {
      this.syncGatewayServerForProvider(provider);
    }
  }

  /** 对活跃会话触发实时 MCP 权限对账（经 McpAccessSyncable facet 统一收口，覆盖共享宿主与直连租约引擎）。 */
  syncMcpSessions(engine?: EngineId): void {
    for (const s of this.sessions.values()) {
      if (engine && s.meta.engine !== engine) continue;
      if (!s.adapter || s.meta.status === 'closed') continue;
      const syncable = asMcpAccessSyncable(s.adapter);
      if (syncable) {
        void syncable.syncMcpAccess().catch((err) => {
          log.debug('session', 'MCP live sync deferred for retry', {
            sessionId: s.meta.id,
            engine: s.meta.engine,
            err: err instanceof Error ? err.message : String(err),
          });
        });
      }
    }
  }

  private syncGatewayServerForProvider(provider: BuiltinMcpProvider): void {
    this.gatewayServerDisposers.get(provider.id)?.();
    this.gatewayServerDisposers.delete(provider.id);
    const srv = this.builtinMcpGateway && provider.gatewayMcpServer?.();
    if (srv) {
      this.gatewayServerDisposers.set(provider.id, this.builtinMcpGateway!.registerServer(srv));
    }
  }

  /** 注册通用内置 MCP 提供方（按 provider.id 去重），返回取消函数。 */
  registerBuiltinMcpProvider(provider: BuiltinMcpProvider): () => void {
    this.builtinMcpProviders.set(provider.id, provider);
    this.syncGatewayServerForProvider(provider);
    return () => {
      if (this.builtinMcpProviders.get(provider.id) === provider) {
        this.builtinMcpProviders.delete(provider.id);
        this.gatewayServerDisposers.get(provider.id)?.();
        this.gatewayServerDisposers.delete(provider.id);
      }
    };
  }

  setBrowserTools(provider: BrowserToolProvider | undefined): void {
    if (!provider) {
      this.builtinMcpProviders.delete('browser');
      this.gatewayServerDisposers.get('browser')?.();
      this.gatewayServerDisposers.delete('browser');
    } else {
      this.registerBuiltinMcpProvider(adaptLegacyToolProvider('browser', 'browser', provider, (ctx) => ctx.settings.browserUse.enabled));
    }
  }

  setComputerTools(provider: ComputerToolProvider | undefined): void {
    if (!provider) {
      this.builtinMcpProviders.delete('computer');
      this.gatewayServerDisposers.get('computer')?.();
      this.gatewayServerDisposers.delete('computer');
    } else {
      this.registerBuiltinMcpProvider(adaptLegacyToolProvider('computer', 'computer', provider, (ctx) => ctx.settings.computerUse));
    }
  }

  private get raceRoleSessionsOf() { return this.derivedRegistry.raceRoleSessionsOf; }
  private set raceRoleSessionsOf(fn: (parentSessionId: string) => string[]) {
    this.derivedRegistry.raceRoleSessionsOf = fn;
  }

  setRaceRoleSessionsResolver(resolver: (parentSessionId: string) => string[]): void {
    this.derivedRegistry.raceRoleSessionsOf = resolver;
  }

  /** 注册派生子会话解析器（用量归并到宿主对话总账），返回取消函数。 */
  registerDerivedSessionsResolver(
    kind: string,
    resolver: (parentSessionId: string) => string[],
  ): () => void {
    return this.derivedRegistry.registerDerivedSessionsResolver(kind, resolver);
  }

  /** 注册已删派生子会话的持久化用量快照提供者（子会话销毁后仍保留总账归并）。 */
  registerDerivedUsageResolver(
    kind: string,
    resolver: (parentSessionId: string) => DerivedUsageSnapshot[],
  ): () => void {
    return this.derivedRegistry.registerDerivedUsageResolver(kind, resolver);
  }

  /** 注册宿主在途派生任务判定器（归档前拦截在跑子代理）。 */
  registerDerivedActiveResolver(kind: string, resolver: (parentSessionId: string) => boolean): () => void {
    return this.derivedRegistry.registerDerivedActiveResolver(kind, resolver);
  }

  /** 注册宿主派生任务自动回传待处理判定器（阻塞延迟完成兑现与未读点亮）。 */
  registerDerivedContinuationResolver(kind: string, resolver: (parentSessionId: string) => boolean): () => void {
    return this.derivedRegistry.registerDerivedContinuationResolver(kind, resolver);
  }

  /** 注册派生任务虚拟家族节点提供器（排序期冒泡，不改写宿主 updatedAt）。 */
  registerDerivedFamilyResolver(kind: string, resolver: () => SessionFamilyNode[]): () => void {
    return this.derivedRegistry.registerDerivedFamilyResolver(kind, resolver);
  }

  /** 计算全量家族时间戳（真实会话 ∪ 派生虚拟节点，防遗漏已释放派生任务）。 */
  derivedFamilyTimestamps(metas: readonly SessionMeta[]): Map<string, number> {
    return this.derivedRegistry.derivedFamilyTimestamps(metas);
  }

  registerPermissionHandler(prefix: string, handler: PermissionHandler): () => void {
    return this.permissionRouter.register(prefix, handler);
  }

  registerSubagentCancelHandler(
    prefix: string,
    handler: (subagentId: string, sessionId: string) => Promise<boolean> | boolean,
  ): () => void {
    return this.derivedRegistry.registerSubagentCancelHandler(prefix, handler);
  }

  private dispatchHostSubagentCancel(subagentId: string, sessionId: string): Promise<boolean> | undefined {
    return this.derivedRegistry.dispatchHostSubagentCancel(subagentId, sessionId);
  }

  private get raceById() { return this.derivedRegistry.raceById; }

  setRaceLookup(lookup: (raceId: string) => RaceGroup | undefined): void {
    this.derivedRegistry.raceById = lookup;
  }

  private get raceActiveForHost() { return this.derivedRegistry.raceActiveForHost; }

  setRaceActiveResolver(resolver: (sessionId: string) => boolean): void {
    this.derivedRegistry.raceActiveForHost = resolver;
  }

  setRaceWriteLockResolver(resolver: (sessionId: string) => string | undefined): void {
    this.derivedRegistry.raceWriteLockKeyForHost = resolver;
  }

  liveRaceWriteLockKey(sessionId: string): string | undefined {
    return this.derivedRegistry.raceWriteLockKeyForHost(sessionId);
  }

  /** Exit ① 宿主接管原子单飞租约：已被占用则返回 `null` 防双端并发接管。 */
  acquireHandoffLease(sessionId: string): string | null {
    if (this.smState.hostHandoffLease.has(sessionId)) return null;
    const token = this.nextId();
    this.smState.hostHandoffLease.set(sessionId, token);
    return token;
  }

  /** 验令牌释放 Exit ① 接管租约，并立即唤醒 Outbox 队列避免入队项滞留。 */
  releaseHandoffLease(sessionId: string, token: string): void {
    if (this.smState.hostHandoffLease.get(sessionId) !== token) return;
    this.smState.hostHandoffLease.delete(sessionId);
    this.queueCoordinator.tryDispatchNext(sessionId);
  }

  /** 赛马退出写锁（进 done / interrupted）时立即唤醒宿主 Outbox 排队项。 */
  onRaceWriteLockChanged(sessionId: string): void {
    this.queueCoordinator.tryDispatchNext(sessionId);
  }

  /** 会话是否处于显式中止/撤回 steer 在途（与 sessionCoordinatorAssembly 共用复合键判定）。 */
  isCancelling(sessionId: string): boolean {
    return hasInFlightSteerCancel(this.smState.steerCancelInFlight, sessionId) || this.userStopPending.has(sessionId);
  }

  /** 宽口径后台任务活跃判定（覆盖 bgAlive/bgPending 与全部 bgTasks 非终态项）。 */
  hasActiveBackgroundWork(sessionId: string): boolean {
    return hasActiveBgWork(this.backgroundCountsFor(sessionId), this.backgroundTasksSnapshot(sessionId)?.tasks);
  }

  private sessionLinkMaterializer?: (
    hostSessionId: string,
    links: readonly SessionLinkDraftItem[],
    totalBudget?: number,
  ) => Promise<string>;

  setSessionLinkMaterializer(
    fn: (hostSessionId: string, links: readonly SessionLinkDraftItem[], totalBudget?: number) => Promise<string>,
  ): void {
    this.sessionLinkMaterializer = fn;
  }

  /** 文档附件处理计划：nativeExtensions = 可直接走引擎原生通道的扩展名 */
  private documentPlan(s: LiveSession): {
    nativeExtensions: Set<string>;
    forcedExtractExtensions: Set<string>;
  } {
    return this.promptCoordinator.documentPlan(s);
  }

  /** 过滤掉「本可原生发送、但策略判定改本地提取」的文档附件。 */
  private withoutForcedExtractedDocuments(
    attachments: string[] | undefined,
    forcedExtractExtensions: ReadonlySet<string>,
  ): string[] | undefined {
    return this.promptCoordinator.withoutForcedExtractedDocuments(attachments, forcedExtractExtensions);
  }

  setPermissionInterceptor(fn: PermissionHandler | undefined): void {
    this.derivedRegistry.permissionInterceptor = fn;
  }

  /** 全量会话列表（含 sidechat/赛马角色会话）。按家族时间戳降序：子分支的活动
   *  在排序期冒泡到根（computeFamilyTimestamps，宇宙取全量会话），父级自身
   *  updatedAt 保持真实 —— 展示时间与排序解耦。 */
  list(): SessionMeta[] {
    const metas = [...this.sessions.values()].map((s) => s.meta);
    const familyTimes = this.derivedFamilyTimestamps(metas);
    return metas.sort((a, b) => (familyTimes.get(b.id) ?? b.updatedAt) - (familyTimes.get(a.id) ?? a.updatedAt));
  }

  /** 广播口径的会话列表（剥掉 contextSeed；落盘不受影响 —— 见
   *  projectMetasForBroadcast 里「为什么只剥广播不剥落盘」）。 */
  listForBroadcast(): SessionMeta[] {
    return projectMetasForBroadcast(this.list());
  }

  /** 切引擎交接的瞬时回执（只读；缺席 = undefined，调用方回落自身推算）。
   *  返回浅拷贝，防调用方改到内部台账。 */
  handoverReceipt(sessionId: string): EngineHandoverReceipt | undefined {
    const r = this.handoverReceipts.get(sessionId);
    return r ? { ...r } : undefined;
  }

  /** 赛马完整历史的交接准备：复用切引擎的窗口与 codec 流程，不创建额外交付会话。 */
  async prepareRaceContextHandover(
    snapshot: import('@shared/raceContext').RaceContextSnapshot,
    engine: EngineId,
    modelId: string,
    cwd: string,
    agentPreset?: string,
    modelProvider?: string,
  ): Promise<import('@shared/raceContext').RaceSessionHandover> {
    return this.switchCoordinator.prepareRaceContextHandover(snapshot, engine, modelId, cwd, agentPreset, modelProvider);
  }

  async create(req: SessionCreateRequest): Promise<SessionMeta> {
    return this.lifecycleOpsCoordinator.create(req);
  }

  /** 主进程赛马角色专用：快照不进入 SessionCreateRequest/IPC，渲染层无法伪造历史。 */
  async createRaceRole(req: SessionCreateRequest, snapshot?: import('@shared/raceContext').RaceContextSnapshot): Promise<SessionMeta> {
    return this.lifecycleOpsCoordinator.createRaceRole(req, snapshot);
  }

  private dispatchingBegin(sessionId: string): void {
    this.promptCoordinator.dispatchingBegin(sessionId);
  }

  private dispatchingEnd(sessionId: string): void {
    this.promptCoordinator.dispatchingEnd(sessionId);
  }

  /** 叫停该会话所有「尚未交到引擎」的投递（prompt/steer 的转写期）；
   *  返回是否确有在途投递。 */
  private abortPendingDispatches(sessionId: string): boolean {
    return this.promptCoordinator.abortPendingDispatches(sessionId);
  }

  /** best-effort 提问 mark 快照：独立超时 + 会话删除/undo 后丢弃迟到结果。 */
  private markPromptBestEffort(
    sessionId: string,
    root: string,
    messageId: string,
    signal: AbortSignal,
    shareRunningTurn = false,
  ): Promise<void> {
    return this.promptCoordinator.markPromptBestEffort(sessionId, root, messageId, signal, shareRunningTurn);
  }

  /** 清掉定时器与登记态；emit=true 时同步一条 turn.retry.cancelled 给渲染层。 */
  private cancelTurnRetry(sessionId: string, reason: RetryCancelReason, emit = true): void {
    this.eventRouter.cancelTurnRetry(sessionId, reason, emit);
  }

  /** 渲染层「取消自动重试」按钮：waiting 只清定时器；running 顺带中断当前重试回合。 */
  cancelAutoRetry(sessionId: string): void {
    this.eventRouter.cancelAutoRetry(sessionId);
  }

  /** 渲染层「立即重试」按钮：waiting 期跳过剩余冷却并立即触发下一次重试。 */
  retryAutoRetryNow(sessionId: string): boolean {
    return this.eventRouter.retryAutoRetryNow(sessionId);
  }

  /** 只读查询：该会话现存的链实例（未起过链/已结清并删表 → undefined），**不创建**。 */
  /** 该会话的重试链实例（无链 → undefined）。**只读诊断接缝**：返回的是内核对象本身，
   *  仅供测试/诊断查询 `get()`，生产写操作一律走下面的具名方法（cancel/fail/fire）。
   *  公开而非 private：既有单测需要强制 running 相位时用 `chain.begin(retryId)`（真实
   *  API），私有字段直读正是 G6 要消灭的旁路。 */
  retryChainFor(sessionId: string): RetryChain | undefined {
    return this.eventRouter.retryChainFor(sessionId);
  }

  /** 当前会话的重试链记录（无链/已结清 → undefined）；只读。 */
  private turnRetryOf(sessionId: string): RetryRecord | undefined {
    return this.eventRouter.turnRetryOf(sessionId);
  }

  /** 取该会话的重试链，首次起链时按 sessionId 绑定钩子懒创建。 */
  private ensureRetryChain(sessionId: string): RetryChain {
    return this.eventRouter.ensureRetryChain(sessionId);
  }

  private async fireTurnRetry(sessionId: string): Promise<void> {
    return this.eventRouter.fireTurnRetry(sessionId);
  }

  /** turn.ended 到达时推进重试状态机；只补发 retry 事件，不拦截原事件。 */
  private handleTurnEndedRetry(sessionId: string, event: Extract<EngineEvent, { type: 'turn.ended' }>): void {
    this.eventRouter.handleTurnEndedRetry(sessionId, event);
  }

  /** 投递在途事件包装：cron/赛马/回退重放等主进程来源的 prompt 没有渲染层 */
  async prompt(
    sessionId: string,
    text: string,
    attachments?: string[],
    effort?: string,
    userMessageId?: string,
    origin: PromptOrigin = 'user',
    /** 渲染层组装的完整用户消息字段（选区魔法贴/网页调试卡/赛马结果卡）——主进程据此把
     *  用户消息落库（渲染层不再负责落盘）。 */
    userMsgExtras?: Parameters<SessionPromptCoordinator['prompt']>[6],
    ack?: 'dispatch',
    skipAccountRecoveryWait = false,
    commandId?: string,
    onAccepted?: () => void,
    onPostAckError?: (info: { reason: string; turnStarted: boolean }) => void,
  ): Promise<PromptDeliveryResult> {
    return this.persistenceCoordinator.contextSeedStore.withReady(
      () =>
        this.promptCoordinator.prompt(
          sessionId,
          text,
          attachments,
          effort,
          userMessageId,
          origin,
          userMsgExtras,
          ack,
          skipAccountRecoveryWait,
          commandId,
          onAccepted,
          onPostAckError,
        ),
      { sessionId, strict: true },
    );
  }

  private async promptInner(
    sessionId: string,
    text: string,
    attachments: string[] | undefined,
    effort: string | undefined,
    userMessageId: string | undefined,
    origin: PromptOrigin,
    signal: AbortSignal,
    markDispatched: () => void,
    userMsgExtras?: {
      selections?: ChatSelection[];
      webDebugCard?: WebDebugCard;
      raceResult?: Extract<UnifiedMessage, { kind: 'user' }>['raceResult'];
      displayText?: string;
    },
    /** 投递阶段账本（由 prompt() 持有）：落库点回报「已落库」、各等待段回报阶段，
     *  供中止分支区分「从未落库」与「已落库未送达」。 */
    dispatchState?: { markPersisted: () => void; setPhase: (p: 'marking') => void },
  ): Promise<void> {
    return this.promptCoordinator.promptInner(sessionId, text, attachments, effort, userMessageId, origin, signal, markDispatched, userMsgExtras, dispatchState);
  }

  /** Lazily revive the engine process for sessions closed by app restart. */
  private ensureRuntime(s: LiveSession, opts?: { unattendedAuto?: boolean }): Promise<void> {
    return this.persistenceCoordinator.contextSeedStore.withReady(
      () => this.runtimeLifecycle.ensureRuntime(s, opts),
      { sessionId: s.meta.id },
    );
  }

  /** Wait briefly for an async dispose on a suspended adapter. */
  private awaitAdapterDisposal(sessionId: string): Promise<void> {
    return this.runtimeLifecycle.awaitAdapterDisposal(sessionId);
  }

  /** Spawn + 握手；create（后台）与 ensureRuntime（懒唤醒）共用。 */
  private noteAdapterUse(s: LiveSession): void {
    this.runtimeLifecycle.noteAdapterUse(s);
  }

  /** Registers an in-flight startRuntime promise; only the registrar's own */
  private trackStarting(s: LiveSession, p: Promise<void>): Promise<void> {
    return this.runtimeLifecycle.trackStarting(s, p);
  }

  private async startRuntime(s: LiveSession, opts?: { unattendedAuto?: boolean }): Promise<void> {
    return this.runtimeLifecycle.startRuntime(s, opts);
  }

  /** @param healBudget 本次启动链上还剩几次「模型失效自愈」机会。 */
  private async startRuntimeInner(
    s: LiveSession,
    healBudget = 1,
    agySwitchBudget = 2,
    desiredSwitchBudget = 2,
    opts?: { unattendedAuto?: boolean },
  ): Promise<void> {
    return this.runtimeLifecycle.startRuntimeInner(s, healBudget, agySwitchBudget, desiredSwitchBudget, opts);
  }

  /** 登记「该事件世代已预期消亡」：换代后的残留帧只 debug/计数，不刷 WARN。
   *  幂等；会话对象随 delete 一并回收，无需额外清理。 */
  private markRetiredEpoch(s: LiveSession, epoch: number = s.adapterEpoch ?? 0): void {
    this.runtimeLifecycle.markRetiredEpoch(s, epoch);
  }

  /** *摘引用但不推进 epoch**：rehome 等「会话仍存活、旧回合终态仍须广播」的 路径专用（契约 210）。 */
  private retireAdapter(s: LiveSession): FacetedEngineAdapter | undefined {
    return this.runtimeLifecycle.retireAdapter(s);
  }

  /** 推进事件世代（与 `retireAdapter` 配对；摘引用与 bump 分开是为了让 rehome
   *  的 dispose 窗口内旧终态仍可见）。 */
  private bumpAdapterEpoch(s: LiveSession): number {
    const epoch = this.runtimeLifecycle.bumpAdapterEpoch(s);
    this.turnInvariants.noteSteerEpoch(s.meta.id, epoch);
    return epoch;
  }

  /** 当前活跃或最近回合的 turnId（宿主注入 `tool.upsert` 归属用）。 */
  currentTurnId(sessionId: string): number {
    return this.activeTurnIdForCancel(sessionId);
  }

  private activeTurnIdForCancel(sessionId: string): number {
    return this.inFlightTurn.get(sessionId)?.turnId ?? this.maxSessionTurnId.get(sessionId) ?? 0;
  }

  private retireCancelQuiescenceAdapter(sessionId: string, turnId: number, epoch: number): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    const adapter = this.retireAdapter(s);
    this.onEngineEvent(sessionId, {
      type: 'turn.ended',
      turnId,
      stopReason: 'cancelled',
      userStopped: true,
    }, epoch);
    this.bumpAdapterEpoch(s);
    void adapter?.dispose().catch(() => undefined);
  }

  /** 摘除当前适配器引用并**同步推进事件世代**：这是「旧代消亡」的唯一正确姿势。 */
  private detachAdapter(s: LiveSession): FacetedEngineAdapter | undefined {
    return this.runtimeLifecycle.detachAdapter(s);
  }

  /** cwd 绑死引擎：用户显式换 cwd 前若 engineSessionCwd 缺省，先钉在旧 cwd 上 —— */
  private pinEngineSessionCwd(s: LiveSession): void {
    this.runtimeLifecycle.pinEngineSessionCwd(s);
  }

  /** 会话是否运行在应用自管的 scratch 目录（纯聊天会话；含其 fork 继承父会话 scratch 目录的情况）。 */
  private isScratchChatDir(meta: SessionMeta): boolean {
    return this.runtimeLifecycle.isScratchChatDir(meta);
  }

  /** 判断一个已存在的 adapter 是否可以安全挂起。 */
  private canSuspendAdapter(s: LiveSession): boolean {
    return this.runtimeLifecycle.canSuspendAdapter(s);
  }

  /** 空闲 adapter 的 LRU + TTL 收口。 */
  private sweepIdleAdapters(): void {
    this.runtimeLifecycle.sweepIdleAdapters();
  }

  /** 挂起单个会话的引擎进程（dispose adapter，保留 engineSessionId 与磁盘历史， 下次发送懒唤醒并按原会话续接）。 */
  private suspendAdapter(s: LiveSession, reason: string): void {
    this.runtimeLifecycle.suspendAdapter(s, reason);
  }

  /** 标记子代理配置「待生效」。 */
  private markSubagentApplyPending(engine: EngineId, onlySessionId?: string): void {
    this.subagentCoordinator.markSubagentApplyPending(engine, onlySessionId);
  }

  /** 该引擎是否所有会话都可安全停 engine（共享 server 重启的前置条件）。 */
  private engineFullyIdle(engine: EngineId): boolean {
    return this.subagentCoordinator.engineFullyIdle(engine);
  }

  /** 该引擎当前「挡着共享 server 换代」的会话数（一条真源：既做换代判据， 也做 UI 报数）。 */
  private engineBusySessions(engine: EngineId): number {
    return this.subagentCoordinator.engineBusySessions(engine);
  }

  /** 共享 server 引擎：全引擎空闲时重启 server 让新配置生效（引擎侧会话
   *  持久化 + adapter 懒重连，重启无损）。忙则留待 idle 事件再试。 */
  private flushSharedSubagentApply(engine: EngineId): void {
    this.subagentCoordinator.flushSharedSubagentApply(engine);
  }

  /** 尽力让待生效配置落地：能挂起的立刻挂起，剩下的留到空闲（sweep / 回合收尾 会再次调用）。 */
  private flushSubagentApplyPending(engine: EngineId): void {
    this.subagentCoordinator.flushSubagentApplyPending(engine);
  }

  /** 该引擎此刻是否「改得动但写不进对方进程」/「想清除但清不掉」： - `external`：kimi 复用用户自跑的 web 实例，且确实配了统一子代理模型 （inherit 时没有要写的东西，不算降级）。 */
  private subagentApplyDegradedFor(engine: EngineId): 'external' | 'residual' | undefined {
    return this.subagentCoordinator.subagentApplyDegradedFor(engine);
  }

  /** 单引擎生效状态的唯一计算点（推送与快照共用：分两处各算一套必然漂移）。 */
  private computeSubagentApplyStatus(engine: EngineId): SubagentApplyStatus {
    return this.subagentCoordinator.computeSubagentApplyStatus(engine);
  }

  private notifySubagentApply(engine: EngineId): void {
    this.subagentCoordinator.notifySubagentApply(engine);
  }

  /** 全量快照：**每个有子代理能力的引擎都出条目**（含 pending=0 的）。 */
  subagentApplyStatusSnapshot(): SubagentApplyStatus[] {
    return this.subagentCoordinator.subagentApplyStatusSnapshot();
  }

  /** 某会话此刻是否仍挡着「它自己的改动」生效（会话级引擎：codex/omp）。 */
  subagentApplyPendingFor(engine: EngineId, sessionId: string): boolean {
    return this.subagentCoordinator.subagentApplyPendingFor(engine, sessionId);
  }

  /** 渲染层重载（窗口重开 / did-finish-load）后回放待生效状态：pending 是主进程 */
  pushSubagentApplyStatus(): void {
    this.subagentCoordinator.pushSubagentApplyStatus();
  }

  /** 注册引擎空闲监听（引擎全部会话进入可安全停机态时触发），返回退订函数。 */
  addEngineIdleListener(engine: EngineId, fn: () => void): () => void {
    let set = this.engineIdleListeners.get(engine);
    if (!set) {
      set = new Set();
      this.engineIdleListeners.set(engine, set);
    }
    set.add(fn);
    return () => {
      set!.delete(fn);
      if (set!.size === 0) this.engineIdleListeners.delete(engine);
    };
  }

  /** 注册引擎维护门禁（如 opencode 凭据待重启同步）：返回 true 时暂停该引擎排队出队。 */
  registerEngineMaintenanceGate(engine: EngineId, isPending: () => boolean): () => void {
    let set = this.engineMaintenanceGates.get(engine);
    if (!set) {
      set = new Set();
      this.engineMaintenanceGates.set(engine, set);
    }
    set.add(isPending);
    return () => {
      set!.delete(isPending);
      if (set!.size === 0) this.engineMaintenanceGates.delete(engine);
    };
  }

  /** 该引擎当前是否处于「待停机维护 / 重启同步」阶段。 */
  isEngineMaintenancePending(engine: EngineId): boolean {
    const set = this.engineMaintenanceGates.get(engine);
    if (!set || set.size === 0) return false;
    for (const fn of set) {
      try {
        if (fn()) return true;
      } catch (err) {
        log.warn('session', 'engine maintenance gate check failed', { engine }, err);
      }
    }
    return false;
  }

  /** 通知排队协调器：引擎维护完成，立即恢复同引擎排队派发。 */
  notifyEngineMaintenanceCleared(engine: EngineId): void {
    this.queueCoordinator.onEngineMaintenanceCleared(engine);
  }

  /** 引擎回到空闲 / 回合收尾时的统一收口：会话级挂起 + 共享 server 重启
   *  + 排队中的引擎 CLI 升级（用户点了升级但当时有对话在跑） + 外部空闲回调。 */
  private flushEngineSubagentApply(engine: EngineId): void {
    this.subagentCoordinator.flushEngineSubagentApply(engine);
    this.notifyEngineIdleListeners(engine);
  }

  /** 在途忙闸归零时通知全部引擎空闲监听（回合结束/出错、撤回、dispatch 结束等共用）。 */
  private notifyEngineIdleListeners(engine: EngineId): void {
    // 用在途忙闸（engineCliUpdateBlockers === 0）而非 engineFullyIdle：后者会因
    // 陈旧工具卡/paused goal/常驻消息库永久为假，导致外部凭据延迟同步死锁。
    if (this.engineCliUpdateBlockers(engine) === 0) {
      const listeners = this.engineIdleListeners.get(engine);
      if (listeners) {
        for (const fn of [...listeners]) {
          try {
            fn();
          } catch (err) {
            log.warn('session', 'engine idle listener error', { engine }, err);
          }
        }
      }
    }
  }

  /** 引擎 CLI 升级的排队收口钩子（组合根接线：flushQueuedEngineCliUpdate）。
   *  未接线时（单测/未启用）静默跳过。 */
  onEngineIdleForCliUpdate: ((engine: EngineId) => void) | undefined;

  /** 会话关闭/删除：从待生效集合摘除（进程都没了，无需再挂起），防 pending 计数虚高
   *  （设置页「N 个对话执行结束后自动生效」会一直挂着不收敛）。 */
  private pruneSubagentApplyPending(sessionId: string): void {
    this.subagentCoordinator.pruneSubagentApplyPending(sessionId);
  }

  /** 单独取消**运行中的后台子代理**（不打断主回合；只对实现了 `cancelSubagent` 的 适配器可用）。 */
  async cancelSubagents(
    sessionId: string,
    subagentIds: string[],
  ): Promise<{ cancelled: number; noop: number; failed: number }> {
    return this.promptCoordinator.cancelSubagents(sessionId, subagentIds);
  }

  async cancel(sessionId: string): Promise<CancelSessionResult> {
    return this.promptCoordinator.cancel(sessionId);
  }

  /** 预热：选中会话时提前唤醒引擎（已在跑则无操作）， 使模型/思考深度/命令等 models.update 事件即时就绪。 */
  async warmUp(sessionId: string): Promise<void> {
    return this.persistenceCoordinator.contextSeedStore.withReady(
      () => this.runtimeLifecycle.warmUp(sessionId),
      { sessionId },
    );
  }

  /** 带诊断结论的预热（区分 already-resident / started / skipped / failed）。 */
  async warmUpDetailed(sessionId: string): Promise<WarmUpOutcome> {
    return this.persistenceCoordinator.contextSeedStore.withReady(
      () => this.runtimeLifecycle.warmUpDetailed(sessionId),
      { sessionId },
    );
  }

  /** 会话当前是否已绑定存活的引擎适配器实例（零 I/O）。 */
  hasLiveAdapter(sessionId: string): boolean {
    return Boolean(this.sessions.get(sessionId)?.adapter);
  }

  /** 会话是否仍存在（含重启后懒恢复的「已持久化待唤醒」状态）。 */
  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** O(1) 元数据读取：高频赛马投影/派发不得用 list() 触发全量家族排序。 */
  metaOf(sessionId: string): SessionMeta | undefined {
    return this.sessions.get(sessionId)?.meta;
  }

  /** 会话是否已归档（归档 = 只读查看态，定时任务应暂停调度）。 */
  isArchived(sessionId: string): boolean {
    return !!this.sessions.get(sessionId)?.meta.archived;
  }

  /** 会话是否正在接收/执行消息 — cron 任务在对话里继续时跳过忙会话， 避免并发插话打断正在进行的回合。 */
  isSessionBusy(sessionId: string): boolean {
    return this.promptCoordinator.isSessionBusy(sessionId);
  }

  /** 自动发送会被安全门拦截的当前状态（running/awaiting；否则 null）。 */
  automatedPromptBlockingStatus(sessionId: string): 'running' | 'awaiting' | null {
    return this.promptCoordinator.automatedPromptBlockingStatus(sessionId);
  }

  /** 等待中止静默与已结束上一回合的 adapter.prompt 收尾（含 dispatchingEnd）。 */
  waitTurnQuiescence(sessionId: string, signal?: AbortSignal): Promise<void> {
    return this.promptCoordinator.waitTurnQuiescence(sessionId, signal);
  }

  pendingAccountRecovery(sessionId: string) {
    return this.agyRecovery.pendingOutcome(sessionId);
  }

  /**
   * Sidechat: fork an existing session into an independent branch.
   * Preferred path is the engine's native session/fork; kimi CLI 0.29.1
   * rejects it (-32601, scripts/probe-fork.mjs), so we fall back to a
   * fresh engine session seeded with the serialized parent history on
   * first prompt. Either way the full parent context is preserved (native
   * engineSessionId or contextSeed) and the folded history is copied into
   * the branch's message store so it survives restarts — but the branch
   * records forkSeedCount so SideChatPanel can hide that inherited history
   * and only render questions asked inside the branch (§4.8).
   */
  fork(sessionId: string, opts?: { sidechat?: boolean }): Promise<SessionMeta> {
    return this.persistenceCoordinator.contextSeedStore.withReady(
      () => this.switchCoordinator.fork(sessionId, opts),
      { sessionId, strict: true },
    );
  }

  /** 将只读 sidechat 分支转正为挂在原父会话下的正式 fork（保留原 sidechat 不关闭）。 */
  promoteSidechat(sidechatId: string, opId?: string): Promise<SessionMeta> {
    return this.persistenceCoordinator.contextSeedStore.withReady(
      () => this.switchCoordinator.promoteSidechat(sidechatId, opId),
      { sessionId: sidechatId, strict: true },
    );
  }

  private async applySidechatDefaults(meta: SessionMeta): Promise<SessionMeta> {
    return applySidechatSessionDefaults({
      meta,
      settings: this.settings,
      sessions: this.sessions,
      setPlanMode: (id, active) => this.setPlanMode(id, active),
      setEffort: (id, effort) =>
        this.setEffort(id, effort).then(
          () => undefined,
          (err) => {
            log.warn('session', 'sidechat default effort set failed', { sessionId: id, effort }, err);
          },
        ),
    });
  }

  /** “换引擎继续聊”入口：同会话同目标引擎的并发请求汇合到同一个 promise。 */
  forkToEngine(
    sessionId: string,
    engine: SessionMeta['engine'],
    opts?: EngineSwitchOptions,
  ): Promise<SessionMeta> {
    return this.persistenceCoordinator.contextSeedStore.withReady(
      () => this.switchCoordinator.forkToEngine(sessionId, engine, opts),
      { sessionId, strict: true },
    );
  }

  /** 等待启动期外置 contextSeed 异步水合完成（测试与显式冷启同步用）。 */
  whenContextSeedsReady(): Promise<void> {
    return this.persistenceCoordinator.contextSeedStore.whenReady();
  }

  /** 切引擎的目标模型/思考档/preset 解析 —— **唯一真源**：`planEngineSwitch`（预检） */
  private resolveSwitchTarget(
    src: { meta: SessionMeta },
    engine: SessionMeta['engine'],
    opts?: EngineSwitchOptions,
  ): {
    engineChanged: boolean;
    targetModel: string;
    targetEffort: string | undefined;
    targetPreset: string | undefined;
    targetPermissionMode: PermissionMode;
  } {
    return this.switchCoordinator.resolveSwitchTarget(src, engine, opts);
  }

  /** 切引擎预检（纯测量）：**不建会话、不建 worktree、不写盘、不改 meta** —— 「拒绝/让用户决策」必须发生在任何副作用之前，所以双端先问这里再动手。 */
  async planEngineSwitch(
    sessionId: string,
    engine: SessionMeta['engine'],
    opts?: EngineSwitchOptions,
    /** 要不要算「正文全留」档的取舍（`EngineSwitchPlan.keepProseFit`）：**双端决策框要，
     *  内部调用不要**。它是 over 档唯一的重活（逐条量工具输出 + 一次真渲染，大历史实测
     *  数十到数百毫秒且占主进程），而 fork 侧与 cron 只用到 window/tier/turns/estTokens
     *  —— 顺手算一遍等于白付一次整份序列化的钱（fork 内再调一次）。
     *  它**只服务双端决策框**：台账/回执/公告读的都是 fork 时的真种子统计，与这里无关
     *  （cron 台账读 `handoverReceipt`，不是 plan）。 */
    needProseFit = true,
  ): Promise<EngineSwitchPlan> {
    return this.switchCoordinator.planEngineSwitch(sessionId, engine, opts, needProseFit);
  }

  /** 同 engine+model 的**已学窗口**（会话 meta 由引擎回合实报回填）。 */
  private knownContextWindowFor(
    engine: SessionMeta['engine'],
    modelId: string,
    /** 排除某会话（切模型桥接必须排除**自己**：setModel 已把 meta.modelId 改成
     *  新模型，而 meta.contextWindow 还是旧模型的值 —— 不排除就会把旧窗口当成
     *  新模型的「已学窗口」返回，A3 行条不消失 / 切小窗漏报超窗）。 */
    excludeSessionId?: string,
    codexProvider?: import('./modelContextWindow').CodexProviderSessionScope,
  ): number | undefined {
    return this.switchCoordinator.knownContextWindowFor(engine, modelId, excludeSessionId, codexProvider);
  }

  /** 目标引擎当前是否具备**可用**的原生交接 codec。 */
  private nativeHandoverCapable(
    engine: SessionMeta['engine'],
    targetModel: string,
    history: UnifiedMessage[],
  ): boolean {
    return this.switchCoordinator.nativeHandoverCapable(engine, targetModel, history);
  }

  /** over 档的出路测算：给出「正文全留、工具输出按预算回填」档的确切取舍 （保留几条完整输出、丢掉几条、是否另有整轮省略/硬截断）。 */
  private keepProseFitFor(plan: EngineSwitchPlan, history: UnifiedMessage[], engine: SessionMeta['engine']): { keepProseFit?: EngineSwitchFit } {
    return this.switchCoordinator.keepProseFitFor(plan, history, engine);
  }

  /** 原生交接（最高保真档）：把统一消息日志（IR）经目标引擎的 codec 合成为 */
  private nativeHandover(
    codec: NativeCodec,
    cwd: string,
    model: string,
    history: UnifiedMessage[],
    agentPreset?: string,
    modelProvider?: string,
  ): { engineSessionId: string; chars: number; path: string; stats: NativeCodecStats } | undefined {
    return this.switchCoordinator.nativeHandover(codec, cwd, model, history, agentPreset, modelProvider);
  }

  /** **协议级**原生交接的延迟注入（只有 `inject` 没有 `encode` 的 codec）。 */
  private async injectPendingNativeHandover(s: LiveSession, adapter: FacetedEngineAdapter): Promise<void> {
    return this.switchCoordinator.injectPendingNativeHandover(s, adapter);
  }

  /** 撤掉 fork 时为协议级交接预写的回执（见 `forkToEngineInner` 的 pendingInject 分支）。 */
  private dropPendingHandoverReceipt(sessionId: string): void {
    this.switchCoordinator.dropPendingHandoverReceipt(sessionId);
  }

  /** 「引擎侧上下文降级 → 本地历史重播」的**如实披露**（双端同达：走 appendSystemNote → noteAppended → 手机端 refetch）。 */
  private async announceSeedDowngrade(
    sessionId: string,
    engine: SessionMeta['engine'],
    stats: SeedStats | undefined,
    budget: number | undefined,
  ): Promise<void> {
    return this.switchCoordinator.announceSeedDowngrade(sessionId, engine, stats, budget);
  }

  /** 「丢上下文→重播」的窗口感知预算（内存快照 → meta.contextWindow → 40k 地板）， 再按引擎收敛到 `handoverSeedBudget` 的单条投递上限。 */
  private replaySeedBudgetForSync(sessionId: string): number {
    return this.switchCoordinator.replaySeedBudgetForSync(sessionId);
  }

  /** 同上，但**多一路目录解析**（`resolveModelContextWindow`，带 2.5s 超时）——用于
   *  async 上下文（补种、undo）。超时/失败即回落同步两源，绝不阻塞主流程超过 2.5s。 */
  private async replaySeedBudgetFor(sessionId: string): Promise<number> {
    return this.switchCoordinator.replaySeedBudgetFor(sessionId);
  }

  /** fork 的**窗口解析**（决策 B，2026-09-27；2026-10-02 改为返回窗口本身而非预算）： **优先持久化窗口** → 目录解析（带超时） → undefined（诚实未知）。 */
  private async forkWindowFor(engine: SessionMeta['engine'], modelId: string, persisted?: number): Promise<number | undefined> {
    return this.switchCoordinator.forkWindowFor(engine, modelId, persisted);
  }

  /** 把「种子文档升级」登记为 `seedInflight`：紧接着的 prompt 会 await 它（M2 的 「错误卡后立刻重发」机制），避免旧（只有路径）种子先被用掉、升级结果又因 种子不等被丢弃。 */
  private queueSeedDocumentUpgrade(sessionId: string, expectedSeed: string): void {
    this.switchCoordinator.queueSeedDocumentUpgrade(sessionId, expectedSeed);
  }

  /** 把本会话当前历史序列化进 `contextSeed`（下一条 prompt 自动附带重播）。 */
  private seedHistoryFor(
    sessionId: string,
    opts?: { branchSeed?: 'replace' | 'add'; replayOriginal?: boolean },
  ): Promise<{ wrote: boolean; stats?: SeedStats; budget?: number }> {
    return this.persistenceCoordinator.contextSeedStore.withReady(
      () => this.switchCoordinator.seedHistoryFor(sessionId, opts),
      { sessionId, strict: true },
    );
  }

  /** 分支标题继承：源会话仍是默认哨兵（新会话/New chat）时，沿 parentId 找 最近的非默认祖先标题。 */
  private inheritedBranchTitle(meta: SessionMeta): string {
    return this.switchCoordinator.inheritedBranchTitle(meta);
  }

  async compact(sessionId: string): Promise<void> {
    return this.lifecycleOpsCoordinator.compact(sessionId);
  }

  /** 原生「继续生成」：调用实现了 `Continuable` facet 的适配器，以空 prompt 续跑 上一回合失败且可续的请求（dsh `conversationContinuation`）。 */
  async continueTurn(sessionId: string): Promise<boolean> {
    return this.promptCoordinator.continueTurn(sessionId);
  }

  /** 本会话 AI 编辑过的文件清单（含 +/- 与变更类型）。 */
  async changesList(
    sessionId: string,
    opts?: import('@shared/changesVisibility').ChangesListOptions,
  ): Promise<SessionChangeEntry[]> {
    return this.lifecycleOpsCoordinator.changesList(sessionId, opts);
  }

  /** 主动调度并等待指定宿主会话的历史补账落定（供 `audit_repair` 线索采集消费）。 */
  awaitChangeRecovery(sessionId: string): Promise<void> {
    return this.lifecycleOpsCoordinator.awaitChangeRecovery(sessionId);
  }

  /** 单文件编辑前/后内容（diff 视图）。主对话入口会解析到实际归属会话。 */
  changesDiff(sessionId: string, path: string): Promise<SessionChangeDiff> {
    return this.lifecycleOpsCoordinator.changesDiff(sessionId, path);
  }

  /** 回退（默认只撤销实际归属会话的改动；force = 整文件恢复到基线）；path 省略 = 全部。
   *  已归档会话是只读查看态：不允许回退文件。 */
  changesRevert(sessionId: string, path?: string, force?: boolean): Promise<SessionRevertResult> {
    return this.lifecycleOpsCoordinator.changesRevert(sessionId, path, force);
  }

  /** 接受（保留改动、标记已接受）；path 省略 = 全部。主对话入口会落到实际归属会话。 */
  async changesAccept(sessionId: string, path?: string): Promise<void> {
    return this.lifecycleOpsCoordinator.changesAccept(sessionId, path);
  }

  /** 变更面板「撤销回退」入口的可用性（上次回退的反悔快照文件清单）。 */
  changesRevertSafety(sessionId: string): { files: string[]; ts: number } | null {
    return this.lifecycleOpsCoordinator.changesRevertSafety(sessionId);
  }

  /** 撤销上次回退：恢复回退前内容并重新挂账（单槽消费）。已归档会话只读，不可撤销回退。 */
  async changesUndoRevert(sessionId: string): Promise<string[]> {
    return this.lifecycleOpsCoordinator.changesUndoRevert(sessionId);
  }

  // ---------------------------------------------------------- GitShipSessionsPort

  async changesForPlan(sessionId: string): Promise<SessionChangeEntry[]> {
    const s = this.sessions.get(sessionId);
    if (s) {
      const roots = new Set<string>(this.effectiveWorkspaceRoots(s.meta));
      for (const e of s.meta.worktree?.entries ?? []) roots.add(e.path);
      for (const r of roots) {
        if (!r) continue;
        try {
          invalidateGitClassifyInflight(workspacePathKey(canonicalWorkspaceRoot(r)));
        } catch {
          invalidateGitClassifyInflight(workspacePathKey(r));
        }
      }
    }
    this.lifecycleOpsCoordinator.invalidateChangesSession(sessionId);
    if (s) {
      this.changes.clearDiffCachesForSession?.(sessionId, s.meta.cwd);
    } else {
      this.changes.clearDiffCaches?.();
    }
    return this.lifecycleOpsCoordinator.changesList(sessionId, { mode: 'safetyGate' });
  }

  async pathClaimants(
    sessionId: string,
    checkoutTop: string,
    absPaths: readonly string[],
  ): Promise<ReadonlyMap<string, ReadonlyArray<GitShipClaimant>>> {
    const norm = (p: string): string => {
      try {
        return workspacePathKey(canonicalWorkspaceRoot(p));
      } catch {
        return workspacePathKey(p);
      }
    };
    const topKey = norm(checkoutTop);
    const topPrefix = topKey.endsWith('/') ? topKey : `${topKey}/`;
    const candidateSessionIds: string[] = [];
    for (const s of this.sessions.values()) {
      if (s.meta.id === sessionId) continue;
      const roots = this.effectiveWorkspaceRoots(s.meta);
      const allRoots = [...roots, ...(s.meta.worktree?.entries.map((e) => e.path) ?? [])];
      const overlaps = allRoots.some((r) => {
        if (!r) return false;
        const rk = norm(r);
        const rPrefix = rk.endsWith('/') ? rk : `${rk}/`;
        return rk === topKey || rk.startsWith(topPrefix) || topKey.startsWith(rPrefix);
      });
      if (overlaps) candidateSessionIds.push(s.meta.id);
    }
    return this.changes.pathClaimants(sessionId, checkoutTop, absPaths, {
      candidateSessionIds,
      titleOf: (id) => this.sessions.get(id)?.meta.title,
    });
  }

  assertGitWritable(
    sessionId: string,
    action: 'gitCommit' | 'gitPush',
    opts?: { enforceRemoteVisible?: boolean },
  ): void {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(L('会话不存在', 'Session not found'));
    if (opts?.enforceRemoteVisible && !isRemoteVisible(s.meta)) {
      throw new Error(L('该会话在远程端不可见，禁止操作', 'Session is not visible to remote clients'));
    }
    if (s.meta.chatMode !== 'work') {
      throw new Error(L('纯聊天会话不支持 Git 提交/推送', 'Chat sessions cannot run Git commit or push'));
    }
    if (s.meta.archived) {
      throw new Error(L('已归档会话不支持 Git 提交/推送', 'Archived sessions cannot run Git commit or push'));
    }
    if (s.meta.raceId || s.meta.derivedKind === 'raceRole') {
      throw new Error(L('赛马会话不允许直接执行 Git 提交/推送', 'Race sessions cannot run Git commit or push directly'));
    }
    if (s.meta.derivedKind === 'xagent') {
      throw new Error(L('跨引擎子代理会话不允许直接执行 Git 提交/推送', 'XAgent child sessions cannot run Git commit or push directly'));
    }
    assertSessionWriteControlAllowed(s.meta, action);
    if (action === 'gitCommit') {
      const hasActiveDerived =
        this.derivedRegistry.hasActiveDerived(sessionId) || this.raceActiveForHost(sessionId);
      const isBusySession = (m: SessionMeta): boolean =>
        m.status === 'starting' ||
        m.status === 'running' ||
        m.status === 'awaiting' ||
        this.derivedRegistry.hasActiveDerived(m.id) ||
        this.raceActiveForHost(m.id) ||
        this.isDispatching(m.id) ||
        this.undoingSessions.has(m.id) ||
        this.compactingSessions.has(m.id) ||
        this.worktreeOpsBusy.has(m.id);
      // 沿 changesRollupToParent 边做 BFS（排除 fork/sidechat/独立 worktree/已关闭/报错子会话），覆盖孙代与非 status 忙态。
      const queue: string[] = [sessionId];
      const visited = new Set<string>([sessionId]);
      let activeChild = false;
      while (queue.length > 0 && !activeChild) {
        const cur = queue.shift()!;
        for (const x of this.sessions.values()) {
          if (x.meta.parentId !== cur || x.meta.archived || x.meta.worktree || visited.has(x.meta.id)) continue;
          if (!sessionPolicyFor(x.meta).changesRollupToParent) continue;
          visited.add(x.meta.id);
          if (isBusySession(x.meta)) {
            activeChild = true;
            break;
          }
          queue.push(x.meta.id);
        }
      }
      if (hasActiveDerived || activeChild) {
        throw new Error(L('有活跃派生子任务正在执行，结束后才能提交', 'Wait for active derived tasks to finish before committing'));
      }
    }
  }

  runGitWrite<T>(sessionId: string, _action: 'commit', fn: () => Promise<T>): Promise<T> {
    const s = this.require(sessionId);
    return this.worktreeCoordinator.runWorktreeOp(s, '提交', 'committing', fn);
  }

  async invalidateChangesForTarget(targetKey: string, scope: 'checkout' | 'repo'): Promise<void> {
    invalidateGitClassifyInflight(targetKey, scope);
    const norm = (p: string): string => {
      try {
        return workspacePathKey(canonicalWorkspaceRoot(p));
      } catch {
        return workspacePathKey(p);
      }
    };
    const needle = scope === 'checkout' ? norm(targetKey) : targetKey;
    const needlePrefix = needle.endsWith('/') ? needle : `${needle}/`;
    const affectedRoots = new Set<string>(scope === 'checkout' ? [targetKey] : []);
    const lockCache = new Map<string, string>();
    const topCache = new Map<string, string>();
    const getLockKey = async (r: string): Promise<string> => {
      const k = norm(r);
      const cached = lockCache.get(k);
      if (cached !== undefined) return cached;
      const lk = await resolveRepoLockKey(r);
      lockCache.set(k, lk);
      return lk;
    };
    const getTopKey = async (r: string): Promise<string> => {
      const k = norm(r);
      const cached = topCache.get(k);
      if (cached !== undefined) return cached;
      const res = await gitReadRaw(r, ['rev-parse', '--show-toplevel'], 5000);
      const top = res.code === 0 && res.stdout.trim() ? norm(res.stdout.trim()) : k;
      topCache.set(k, top);
      return top;
    };
    const matchedSessionIds: string[] = [];
    for (const s of this.sessions.values()) {
      if (s.meta.chatMode !== 'work') continue;
      const roots = new Set<string>(this.effectiveWorkspaceRoots(s.meta));
      for (const e of s.meta.worktree?.entries ?? []) roots.add(e.path);
      let matched = false;
      for (const r of roots) {
        if (!r) continue;
        if (scope === 'checkout') {
          const rk = norm(r);
          if (rk === needle || (rk.startsWith(needlePrefix) && (await getTopKey(r)) === needle)) {
            matched = true;
            affectedRoots.add(r);
          }
        } else {
          if ((await getLockKey(r)) === needle) {
            matched = true;
            affectedRoots.add(r);
          }
        }
      }
      if (matched) {
        matchedSessionIds.push(s.meta.id);
      }
    }
    if (affectedRoots.size > 0) {
      this.changes.clearDiffCaches?.([...affectedRoots]);
    }
    for (const sid of matchedSessionIds) {
      this.lifecycleOpsCoordinator.invalidateChangesSession(sid);
      this.eventRouter.domainEvents.emitSessionChangesInvalidated(sid);
    }
  }

  /** 把赛马 Builder 会话挂到主对话的变更台账（同 cwd 才挂接；幂等）。 */
  linkChanges(hostSessionId: string, builderSessionId: string): void {
    this.lifecycleOpsCoordinator.linkChanges(hostSessionId, builderSessionId);
  }

  /** 同步汇总多任赛马执行者会话的待处理改动摘要（供换执行者 UI 判定，零 git spawn）。 */
  sessionTouchedSummary(sessionIds: readonly string[], cwd: string): RaceBuilderChangeSummary | undefined {
    const refusedReason = cwd ? this.shadowGuard.refusalForCwd(cwd)?.reason : undefined;
    return this.lifecycleOpsCoordinator.sessionTouchedSummary(sessionIds, cwd, refusedReason);
  }

  /** 倒序干净回退多任赛马执行者改动，并将反悔快照托管给宿主会话。 */
  revertBuilderSessions(
    hostSessionId: string | undefined,
    sessionIds: readonly string[],
    root: string,
  ): Promise<RaceBuilderRevertResult> {
    return this.lifecycleOpsCoordinator.revertBuilderSessions(hostSessionId, sessionIds, root);
  }

  /** XAgent shared 子会话删除前吸纳台账。 */
  absorbChanges(host: string, source: string) {
    return this.lifecycleOpsCoordinator.absorbChanges(host, source);
  }

  /** 补齐历史赛马角色会话的宿主家族挂接（幂等；旧数据迁移用）。
   *
   *  2026-09-25 之前的赛马角色会话落盘时没有 parentId —— 于是「按更新时间
   *  排序」时角色会话的活动顶不起宿主行（用户实证：宿主显示 13:41，同名
   *  下角色会话已到 21:47）。挂接只写 family 关系，绝不物理改写宿主
   *  updatedAt（红线见契约 22「会话展示时间与家族排序键解耦」）。
   *
   *  调用方在启动时传入 raceId → 宿主会话 id 的投影；只对**尚无 parentId**
   *  的角色会话落值，已有挂接（或角色会话/宿主已被删）一律跳过，重复启动
   *  无副作用。
   */
  linkRaceRoleFamilies(hostOfRace: (raceId: string) => string | undefined): void {
    this.lifecycleOpsCoordinator.linkRaceRoleFamilies(hostOfRace);
  }

  /** 回退到某提问将撤销的本会话文件清单 + 未归属变更计数；null = 该提问无快照（旧消息/cron 注入）。
   *  已归档会话只读：不提供回退预览。 */
  undoPreview(sessionId: string, messageId: string): Promise<UndoPreview | null> {
    return this.lifecycleOpsCoordinator.undoPreview(sessionId, messageId);
  }

  /** 只读查询某次提问对应首个已落账物理回合的文件变更清单（零 git subprocess）。 */
  turnChanges(sessionId: string, messageId: string): ReturnType<SessionLifecycleOpsCoordinator['turnChanges']> {
    return this.lifecycleOpsCoordinator.turnChanges(sessionId, messageId);
  }

  /** 只读批量返回本会话内「已落账且存在非 netNoop 文件变更」的提问 messageId 列表（零 git subprocess）。 */
  turnChangesSummary(sessionId: string): ReturnType<SessionLifecycleOpsCoordinator['turnChangesSummary']> {
    return this.lifecycleOpsCoordinator.turnChangesSummary(sessionId);
  }

  /** 只读读取某次提问对应物理回合中单文件的 `before → after` 快照正文。 */
  turnFileDiff(
    sessionId: string,
    messageId: string,
    path: string,
  ): ReturnType<SessionLifecycleOpsCoordinator['turnFileDiff']> {
    return this.lifecycleOpsCoordinator.turnFileDiff(sessionId, messageId, path);
  }

  /** 查询主进程权威消息库中是否存在指定消息 ID。 */
  messageExists(sessionId: string, messageId: string): boolean {
    return this.lifecycleOpsCoordinator.messageExists(sessionId, messageId);
  }

  /** 冷态感知的消息存在性查询（零同步读盘、零常驻污染，供 `session:message-exists` IPC）。 */
  async messageExistsAsync(sessionId: string, messageId: string): Promise<boolean> {
    if (!this.sessions.has(sessionId)) return false;
    return this.messageStore.messageExistsAsync(sessionId, messageId);
  }

  /**
   * 回退到某个提问：还原文件 → 截断消息（先全量备份）→ 重置引擎
   * 上下文（下次 prompt 以截断后历史作 contextSeed 新建引擎会话）。
   * 返回被移除的提问内容供输入框回填。
   */
  undoToMessage(
    sessionId: string,
    messageId: string,
  ): ReturnType<SessionLifecycleOpsCoordinator['undoToMessage']> {
    return this.persistenceCoordinator.contextSeedStore.withReady(
      async () => {
        const res = await this.lifecycleOpsCoordinator.undoToMessage(sessionId, messageId);
        // undo 截断后内存 contextSeed 已由剩余历史重建（截空时为 undefined）；清除陈旧水合失败记录，
        // 并在截空时主动删除磁盘遗留 .txt，避免旧故障阻断新首轮或把 undo 前的旧种子复活。
        const meta = this.sessions.get(sessionId)?.meta;
        if (meta && !meta.contextSeed) {
          this.persistenceCoordinator.contextSeedStore.removeSeedFile(sessionId);
        } else {
          this.persistenceCoordinator.contextSeedStore.clearFailedHydrate(sessionId);
        }
        return res;
      },
      { sessionId },
    );
  }

  /** Steer the running turn; false = not supported / not steerable (re-queue). */
  async steer(
    sessionId: string,
    text: string,
    attachments?: string[],
    messageId?: string,
    displayText?: string,
    selections?: ChatSelection[],
    dispatchSpec?: Parameters<SessionPromptCoordinator['steer']>[6],
    commandId?: string,
    webDebugCard?: WebDebugCard,
    sessionLinks?: SessionLinkDraftItem[],
    bypassRaceHostLockKey?: string,
  ): Promise<boolean> {
    const effectiveMessageId = messageId?.trim() ? messageId : this.nextId();
    return this.promptCoordinator.steer(
      sessionId,
      text,
      attachments,
      effectiveMessageId,
      displayText,
      selections,
      dispatchSpec,
      commandId,
      webDebugCard,
      sessionLinks,
      bypassRaceHostLockKey,
    );
  }

  /** 撤回一条已被引擎受理、尚未消费的 steer（「引导中」撤回）。 */
  async cancelSteer(sessionId: string, messageId: string): Promise<SteerCancelResult> {
    return this.promptCoordinator.cancelSteer(sessionId, messageId);
  }

  /** 登记待确认的 steer 回显（实现与超时兜底语义见
   *  session/steerEchoTracker.ts）。 */
  private trackPendingSteerEcho(
    sessionId: string,
    messageId: string,
    text: string,
    attachments?: string[],
    selections?: ChatSelection[],
    dispatchSpec?: Parameters<SessionPromptCoordinator['trackPendingSteerEcho']>[5],
    commandId?: string,
    webDebugCard?: WebDebugCard,
    sessionLinks?: SessionLinkDraftItem[],
  ): void {
    this.promptCoordinator.trackPendingSteerEcho(
      sessionId,
      messageId,
      text,
      attachments,
      selections,
      dispatchSpec,
      commandId,
      webDebugCard,
      sessionLinks,
    );
  }

  /** 取消登记（注入被拒/会话关闭）：不回显、只清定时器。 */
  private cancelPendingSteerEcho(sessionId: string, messageId: string, preserveLateConfirmation = false): void {
    this.promptCoordinator.cancelPendingSteerEcho(sessionId, messageId, preserveLateConfirmation);
  }

  /** 真实 steer.confirmed 的回显出口。 */
  private flushPendingSteerEcho(sessionId: string, messageId: string, turnId = 0): void {
    this.promptCoordinator.flushPendingSteerEcho(sessionId, messageId, turnId);
  }

  private clearPendingSteerEcho(sessionId: string): void {
    this.promptCoordinator.clearPendingSteerEcho(sessionId);
  }

  /** Engine-native goal (codex thread/goal 或 kimi KAP goal_objective)。 */
  async setGoal(
    sessionId: string,
    objective: string,
    attachments?: string[],
    userMessageId?: string,
    commandId?: string,
    onAccepted?: () => void,
    extras?: { selections?: ChatSelection[]; displayText?: string; bypassRaceHostLockKey?: string },
    skipAccountRecoveryWait = false,
  ): Promise<void> {
    return this.promptCoordinator.setGoal(
      sessionId,
      objective,
      attachments,
      userMessageId,
      commandId,
      onAccepted,
      extras,
      skipAccountRecoveryWait,
    );
  }

  async controlGoal(sessionId: string, action: GoalControlAction): Promise<void> {
    return this.promptCoordinator.controlGoal(sessionId, action);
  }

  /** 原生 swarm 模式开关（kimi KAP）。 */
  async setSwarm(sessionId: string, active: boolean): Promise<void> {
    return this.promptCoordinator.setSwarm(sessionId, active);
  }

  swarmSnapshotFor(id: string): SwarmSnapshot | null { return this.swarmCoordinator.snapshotFor(id); }
  swarmBoardFor(id: string): Promise<SwarmBoardView> { return this.swarmCoordinator.boardFor(id); }
  refreshSwarmSnapshot(id: string, o?: { force?: boolean }): Promise<SwarmSnapshot | null> { return this.swarmCoordinator.refresh(id, o); }

  /** 原生塔模式开关（kimi KAP）。 */
  async setTower(sessionId: string, active: boolean, base?: string): Promise<void> {
    return this.promptCoordinator.setTower(sessionId, active, base);
  }

  // ---------------------------------------------------------------- 本轮计时

  /** 本轮执行已流逝毫秒 + 回合身份（实现与跨端乱序/单调性语义见
   *  session/turnClock.ts）。无活跃回合返回 undefined。 */
  turnElapsedFor(sessionId: string): { id: string; ms: number } | undefined {
    return this.promptCoordinator.turnElapsedFor(sessionId);
  }

  /** 空闲→忙碌跳变盖章（已忙碌不重盖，语义见 session/turnClock.ts）。 */
  private stampTurnClock(sessionId: string): void {
    this.promptCoordinator.stampTurnClock(sessionId);
  }

  /** 回表（非运行态 / 回合收尾，语义见 session/turnClock.ts）。 */
  private clearTurnClock(sessionId: string): void {
    this.promptCoordinator.clearTurnClock(sessionId);
  }

  // ---------------------------------------------------------------- 塔（Tower）

  towerSnapshotFor(sessionId: string): TowerSnapshot | null {
    return this.towerOps.snapshotFor(sessionId);
  }

  towerRunningFor(sessionId: string): number | undefined {
    return this.towerOps.runningFor(sessionId);
  }

  async towerBranchesFor(sessionId: string): Promise<TowerBranchList> {
    return this.towerOps.branchesFor(sessionId);
  }

  async towerInboxFor(sessionId: string): Promise<TowerInboxView> {
    return this.towerOps.inboxFor(sessionId);
  }

  pushTowerMemberCount(sessionId: string): void {
    this.towerOps.pushMemberCount(sessionId);
  }

  async refreshTowerSnapshot(
    sessionId: string,
    opts?: { force?: boolean },
  ): Promise<TowerSnapshot | null> {
    return this.towerOps.refreshSnapshot(sessionId, opts);
  }

  private dropTowerSnapshot(sessionId: string): void {
    this.towerOps.drop(sessionId);
  }

  async setModel(sessionId: string, modelId: string): Promise<ModelSwitchEffect | undefined> {
    return this.subagentCoordinator.setModel(sessionId, modelId);
  }

  /** KAP 会话锁接管：仅在用户确认另一个 Kimi Code 进程已退出时调用。 */
  async takeoverSession(sessionId: string): Promise<void> {
    return this.subagentCoordinator.takeoverSession(sessionId);
  }

  /** KAP 会话重载：重读 config / 插件 / 技能 / 子代理目录；引擎忙碌时回 40901，
   *  由调用方决定排队或提示。 */
  async reloadSession(sessionId: string): Promise<void> {
    return this.subagentCoordinator.reloadSession(sessionId);
  }

  async switchAntigravityAccount(sessionId: string, slot: AntigravityAccountSlotId): Promise<SessionMeta> {
    return this.runtimeLifecycle.switchAntigravityAccountManual(sessionId, slot);
  }

  /** 会话级切换 Codex `[model_providers.*]`：事务化落盘（失败回滚）+ 隔离重启线程 + 有历史时携带本地上下文。 */
  async switchProvider(req: SwitchProviderRequest): Promise<SwitchProviderResult> {
    return this.persistenceCoordinator.contextSeedStore.withReady(
      () =>
        switchCodexSessionProvider(
          {
            sessions: this.sessions,
            closingSessions: this.closingSessions,
            undoingSessions: this.undoingSessions,
            compactingSessions: this.compactingSessions,
            messageStore: this.messageStore,
            isShuttingDown: () => this.shuttingDown,
            require: (id) => this.require(id),
            hasPendingWork: (id, ignoreIdleAdapter, ignoreStarting) =>
              this.hasPendingWork(id, ignoreIdleAdapter, ignoreStarting),
            getMessages: (id) => this.getMessages(id),
            seedHistoryFor: (id, opts) => this.seedHistoryFor(id, opts),
            persistMetasOrThrow: () => this.persistMetasOrThrow(),
            close: (id) => this.close(id),
            forward: (id, ev) => this.forward(id, ev),
            notifyMetasChanged: () => this.notifyMetasChanged(),
            appendSystemText: (id, text) => this.appendSystemText(id, text),
            clearSessionRuntimeModels: (id) => {
              this.eventRouter.clearRuntimeModelsAndThinking(id);
              const snap = this.runtimeSnaps.get(id);
              if (!snap || (snap.models === undefined && snap.thinking === undefined)) return;
              const next = { ...snap };
              delete next.models;
              delete next.thinking;
              this.runtimeSnaps.set(id, next);
            },
            removeSeedFile: (id) => this.persistenceCoordinator.contextSeedStore.removeSeedFile(id),
            restoreSeedFile: (id, seed) => this.persistenceCoordinator.contextSeedStore.restoreSeedFile(id, seed),
            retireOrForceDisposeAdapter: (s) => {
              const old = this.detachAdapter(s);
              s.meta.status = 'closed';
              if (old) void old.dispose().catch(() => undefined);
            },
            providerSwitchEpochOf: (id) => this.subagentCoordinator.providerSwitchEpochOf(id),
            bumpProviderSwitchEpoch: (id) => this.subagentCoordinator.bumpProviderSwitchEpoch(id),
            onRuntimeIdle: (id) => this.queueCoordinator?.onSessionStatus?.(id, 'idle'),
            runSerializedModelWrite: (id, task) => this.subagentCoordinator.runSerializedModelWrite(id, task),
            serializeProviderHandover: (id, s, task) => this.runtimeLifecycle.serializeProviderHandover(id, s, task),
            onProviderHandoverChange: (id, active) => {
              if (active) this.providerHandoverSessions.add(id);
              else this.providerHandoverSessions.delete(id);
            },
            setModelDirect: (id, modelId, expectedProviderEpoch) => {
              if (
                !this.sessions.has(id) ||
                this.closingSessions.has(id) ||
                this.providerHandoverSessions.has(id) ||
                (expectedProviderEpoch !== undefined &&
                  this.subagentCoordinator.providerSwitchEpochOf(id) !== expectedProviderEpoch)
              ) {
                return Promise.resolve();
              }
              return this.setModel(id, modelId);
            },
            setEffortDirect: (id, effort, expectedProviderEpoch) => {
              if (
                !this.sessions.has(id) ||
                this.closingSessions.has(id) ||
                this.providerHandoverSessions.has(id) ||
                (expectedProviderEpoch !== undefined &&
                  this.subagentCoordinator.providerSwitchEpochOf(id) !== expectedProviderEpoch)
              ) {
                return;
              }
              return this.setEffort(id, effort).then(
                () => undefined,
                (err) => {
                  log.warn('session', 'direct effort set failed', { sessionId: id, effort }, err);
                },
              );
            },
          },
          req,
        ),
      { sessionId: req.sessionId, strict: true },
    );
  }

  async rehomeAntigravitySlotForModel(sessionId: string, modelId: string, effort?: string): Promise<boolean> {
    return this.runtimeLifecycle.rehomeAntigravitySlotForModel(sessionId, modelId, effort);
  }

  clampAntigravityEffortForSession(
    sessionId: string,
    effort: string | undefined,
    modelIdOverride?: string,
  ): string | undefined {
    return this.runtimeLifecycle.clampAntigravityEffortForSession(sessionId, effort, modelIdOverride);
  }

  /** 子代理模型会话覆盖：写 meta 并持久化，随后通知活跃 adapter（claude 会在
   *  下一条消息回合边界重启生效）。模型值 'inherit' 会压过全局具体模型。 */
  async setSubagentModel(sessionId: string, engine: EngineId, slug: string, model: string): Promise<void> {
    return this.subagentCoordinator.setSubagentModel(sessionId, engine, slug, model);
  }

  /** settings.subagentRoles 变更后刷新活跃会话的 adapter（defs 已是合并态）。 */
  refreshSubagentRoles(changed?: EngineId[]): void {
    this.subagentCoordinator.refreshSubagentRoles(changed);
  }

  /** 引擎内置代理覆盖变更（进程级 env 开关 + 同名接管，如 claude「Explore 跟随主模型」）：与 */
  refreshBuiltinAgentOverrides(changed?: EngineId[]): void {
    this.subagentCoordinator.refreshBuiltinAgentOverrides(changed);
  }

  /** 外部入口：请求某引擎的子代理配置落地。 */
  requestSubagentApply(engine: EngineId): void {
    this.subagentCoordinator.requestSubagentApply(engine);
  }

  /** 引擎 CLI 升级的忙闸：该引擎此刻**确有在途工作**的会话数（0 = 可安全停全部进程）。 */
  engineCliUpdateBlockers(engine: EngineId): number {
    return this.subagentCoordinator.engineCliUpdateBlockers(engine);
  }

  /** 忙闸明细：与计数同一实现（不会分叉），只用于留痕/诊断，不含会话标题等用户内容。 */
  engineCliUpdateBlockersDetail(engine: EngineId): EngineCliUpdateBlocker[] {
    return this.subagentCoordinator.engineCliUpdateBlockersDetail(engine);
  }

  /** 引擎 CLI 升级：停掉该引擎全部进程并**等死透**。 */
  /**
   * 该引擎当前是否有**外部实例**在跑（本程序未托管、由用户自己启动并被 adopt 的那一份）。
   *
   * 为什么升级要用它挡在破坏性阶段之前：`engineCliUpdateBlockers` 只数本程序的会话，
   * 外部实例没有会话 → 忙闸给出 0，npm 就会在用户正在用的那份 CLI 上替换包文件；
   * 停引擎也停不掉它（`kapHost.stop()` 只收自己 spawn 的子进程）。结果是版本表显示
   * 新版本、用户手里的 server 仍跑旧代码。实现失败一律降级 false（不得让升级异常）。
   */
  externalEngineRunning(engine: EngineId): boolean {
    return this.subagentCoordinator.externalEngineRunning(engine);
  }

  async stopEngineForCliUpdate(engine: EngineId): Promise<void> {
    return this.subagentCoordinator.stopEngineForCliUpdate(engine);
  }

  /** kimi KAP 统一子代理模型  host ensure 参数（全局作用域、server 重启生效）。
   *
   *  这里给的是**语义态**，不是最终 wire 形态：wire 由 KapServerHost.patchSecondaryModel
   *  按 server 现状自适应补全（引擎的 POST /config 是 deepMerge 语义，只覆盖不删除，
   *  写错形态会留下非法配置）。 */
  private kimiSecondaryModelConfig(settings: AppSettings): { key: string; payload: Record<string, unknown> } | undefined {
    return buildKimiSecondaryModelConfig(settings);
  }

  /** codex 子代理角色 -> 临时 role toml + -c agents.*.config_file 覆盖。
   *  文件按内容指纹写 userData/codex-agents（绝对路径，永不改写用户 ~/.codex）。
   *  角色清单走 resolveSubagentDefs（内置 ⊕ 已存 ⊕ 会话覆盖）——codex 是 spawn 级
   *  配置，只读全局表会让会话级覆盖永远到不了引擎。 */
  private codexSubagentOverrideArgs(meta: SessionMeta): string[] {
    return codexSubagentOverrideArgsFor(this.resolveSubagentDefs(meta));
  }

  /**
   * 本会话的**运行期 wire 采集器**（默认关；见 runtimeWire/recorder.ts）。
   *
   * 只做两件事：按开关决定是否创建、按会话复用同一实例。路径令牌优先用 home 与
   * 会话 cwd —— 这两处是诊断帧里最常见的泄漏源。
   */
  private singleActiveSessionForEngine(engine: EngineId): string | undefined {
    return singleActiveSessionIdForEngine(this.sessions, engine);
  }

  private evaluateLongSilenceInvariants(): void {
    evaluateLongSilenceInvariantsForSessions(this.sessions, this.turnInvariants, this.nowMs());
  }

  private runtimeWireRecorderFor(meta: SessionMeta): RuntimeWireRecorder | undefined {
    const s = this.settings.get();
    if (
      !isRuntimeWireRecorderEnabled() &&
      s.engineWireRuntime !== true &&
      !shouldEnableFlightRecorder({
        engine: meta.engine,
        settings: s,
        engineVersion: getObservedEngineVersion(meta.engine),
      })
    ) {
      return undefined;
    }
    const existing = this.runtimeWireRecorders.get(meta.id);
    if (existing) return existing;
    // 上界：只保留最近 16 个会话的采集器（默认关，开了也不许随会话数无限长）。
    if (this.runtimeWireRecorders.size >= 16) {
      const oldest = this.runtimeWireRecorders.keys().next().value;
      if (oldest !== undefined) this.runtimeWireRecorders.delete(oldest);
    }
    const recorder = new RuntimeWireRecorder(
      { engine: meta.engine, maxFrames: 2000 },
      [
        { from: app.getPath('home'), to: '<home>' },
        { from: meta.cwd, to: '<cwd>' },
      ],
    );
    this.runtimeWireRecorders.set(meta.id, recorder);
    return recorder;
  }

  /** dsh 宿主帧 → 会话采集器（按帧内 sessionId 路由；路由不到丢弃，防跨会话串帧）。 */
  private routeRuntimeWireFrame(direction: 'in' | 'out', frame: unknown): void {
    if (this.runtimeWireRecorders.size === 0) return;
    routeWireFrameBySession(this.runtimeWireRecorders, direction, frame);
  }

  /** 导出本会话的运行期采集（候选夹具：wire + snapshot，source=runtime-capture）。 */
  exportRuntimeWireCapture(
    sessionId: string,
    scenario: string,
  ): { wire: string; snapshot: Record<string, unknown> } | undefined {
    const recorder = this.runtimeWireRecorders.get(sessionId);
    if (!recorder) return undefined;
    return recorder.exportFixture({ scenario });
  }

  /** 用户点「报告问题」或手动触发取证：将内存环形缓冲原子落盘到 userData/engine-wire。 */
  reportSessionIncident(sessionId: string, note?: string): IncidentBundleResult | undefined {
    return this.flightRecorder.captureIncident({
      sessionId,
      trigger: 'user-report',
      detail: note?.trim() || 'user-reported',
    });
  }
  /** 全局角色表 ⊕ 会话覆盖 ⊖ 最终下发 defs（model='inherit' 折叠为 undefined）。
   *  角色清单取 mergedSubagentRoles（内置 ⊕ 已存）——与 UI 同源：内置角色即便从没
   *  在设置页存过也会出现在列表里，其会话级覆盖必须能一路走到引擎（否则面板可点、
   *  defs 里却查无此角色，覆盖静默失效）。
   *  **未改动的内置角色除外**：它们本来就不在旧 defs 里（旧实现只看已存表），
   *  纳入会凭空产生非空指纹 —— codex/claude 的 `subagents.update` 会把「零配置」
   *  误报成「有改动待生效」，codex 还会拿空 description/prompt 写壳覆盖原生角色。
   *  即：只有「非内置」或「确有 model/prompt 增量」的角色才下发。 */
  private resolveSubagentDefs(meta: SessionMeta): ResolvedSubagentDef[] {
    return resolveSubagentDefsForMeta(meta, this.settings.get());
  }

  /** 持久化并按引擎能力热推会话级思考深度（null = 清除，回落到引擎默认解析链）；返回实际生效时机。 */
  async setEffort(sessionId: string, effort: string | null): Promise<EffortSwitchEffect> {
    const effective = effort
      ? (this.clampAntigravityEffortForSession(sessionId, effort) ?? effort)
      : effort;
    return this.subagentCoordinator.setEffort(sessionId, effective);
  }

  /** 权限档写入口。 */
  async setMode(sessionId: string, mode: PermissionMode): Promise<PermissionMode> {
    return this.subagentCoordinator.setMode(sessionId, mode);
  }

  /** 计划模式独立开关：与 setMode 的权限轴解耦 —— 进/出 plan 不动
   *  meta.permissionMode，修复单枚举时代「退 plan 丢 yolo」（2026-08-07）。 */
  async setPlanMode(sessionId: string, active: boolean): Promise<boolean> {
    return this.subagentCoordinator.setPlanMode(sessionId, active);
  }

  answerPermission(
    sessionId: string,
    requestId: string,
    optionId?: string | string[],
    note?: string,
  ): void | Promise<void> {
    return this.subagentCoordinator.answerPermission(sessionId, requestId, optionId, note);
  }

  /** Push a user-message echo to the renderer for prompts sent from main (cron/race/remote).
   *  messageId 可选：远端发送传与 prompt(...) 相同的 id，使 user.echo 落盘后
   *  undo-to-prompt 链路完整（cron/race 老调用方不传，行为不变）。
   *  sentAsGoal：远程 goal 提交（session.goalSet）的目标内容回显 —— 引擎 goal
   *  通道不产出用户消息，不落 echo 的话目标文本在两端消息流里都不可见。 */
  announceUser(
    sessionId: string,
    text: string,
    attachments?: string[],
    messageId?: string,
    opts?: { sentAsGoal?: boolean; selections?: ChatSelection[] },
  ): void {
    this.forward(sessionId, {
      type: 'user.echo',
      turnId: 0,
      text,
      attachments,
      ...(opts?.selections?.length ? { selections: opts.selections } : {}),
      ...(messageId ? { messageId } : {}),
      ...(opts?.sentAsGoal ? { sentAsGoal: true } : {}),
    });
  }

  /** 渲染层来源提问的用户消息落库（主进程权威消息库的职责）——仅当携带 */
  private appendUserMessageFromPrompt(
    sessionId: string,
    opts: {
      userMessageId?: string;
      text: string;
      attachments?: string[];
      selections?: ChatSelection[];
      webDebugCard?: WebDebugCard;
      raceResult?: Extract<UnifiedMessage, { kind: 'user' }>['raceResult'];
      sentAsGoal?: boolean;
      sessionLinks?: SessionLinkDraftItem[];
      sessionLink?: SessionLinkPromptMeta;
    },
  ): boolean {
    return this.persistenceCoordinator.appendUserMessageFromPrompt(sessionId, opts);
  }

  /** 定时任务在绑定会话忙碌时改为插入主进程 OutboxStore 排队队列（与用户手打排队同一
   *  FIFO，回合结束自动出队发送；原子持久化，应用重启不丢）；返回因果关联 commandId。 */
  enqueueCron(
    sessionId: string,
    text: string,
    attachments: string[] | undefined,
    taskName: string,
    opts?: { modelId?: string; effort?: string; manual?: boolean },
  ): string {
    return this.lifecycleOpsCoordinator.enqueueCron(sessionId, text, attachments, taskName, opts);
  }

  readonly outbox: OutboxStore;
  readonly commandCausality = new CommandCausalityTracker(
    () => this.nowMs(),
    () => this.nextId(),
    (sessionId) => this.steerLifecycle.isAwaitingSplitTurnHandoff(sessionId),
    (sessionId) => this.steerLifecycle.policyOf(sessionId),
    (sessionId, turnId, commandId, reason) =>
      this.steerLifecycle.hasPendingNextTurnClaim(sessionId, turnId, commandId, reason),
  );
  private readonly queueCoordinator: SessionQueueCoordinator;

  /** 手机端在会话忙碌时排队（session.enqueue RPC）：折进渲染层同一 outbox FIFO */
  enqueueRemote(
    sessionId: string,
    text: string,
    attachments?: string[],
    clientId?: string,
    goal?: boolean,
    extras: Parameters<SessionLifecycleOpsCoordinator['enqueueRemote']>[5] = {},
  ): Promise<boolean> {
    return this.lifecycleOpsCoordinator.enqueueRemote(sessionId, text, attachments, clientId, goal, extras);
  }

  /** 手机端引导已委托桌面的排队消息（session.steerQueued RPC）：转发渲染层 */
  steerRemoteQueued(sessionId: string, id: string, text: string): Promise<boolean> {
    return this.lifecycleOpsCoordinator.steerRemoteQueued(sessionId, id, text);
  }

  /** 当前会话是否处于用户停止扣留态（`userStopLatch`）或停止/撤回在途。 */
  isUserStopped(sessionId: string): boolean {
    return this.queueCoordinator?.isUserStopped(sessionId) === true || this.userStopPending.has(sessionId);
  }

  /** 当前会话是否处于队列错误锁存态（`errorHoldLatch`）。 */
  isErrorHeld(sessionId: string): boolean {
    return this.queueCoordinator?.isErrorHeld(sessionId) === true;
  }

  /** 手机端删除排队项（session.removeQueued RPC）：转发渲染层按 id 出队
   *  （幂等：未命中视为已删，回执 ok）。 */
  removeRemoteQueued(sessionId: string, id: string): Promise<boolean> {
    return this.lifecycleOpsCoordinator.removeRemoteQueued(sessionId, id);
  }

  /** 手机端拖拽排序（session.moveQueued RPC）：转发渲染层按 id 移到同序位。 */
  moveRemoteQueued(sessionId: string, id: string, to: number): Promise<boolean> {
    return this.lifecycleOpsCoordinator.moveRemoteQueued(sessionId, id, to);
  }

  rename(sessionId: string, title: string): void {
    this.lifecycleOpsCoordinator.rename(sessionId, title);
  }

  markRead(sessionId: string, opts?: MarkReadOptions): void {
    this.lifecycleOpsCoordinator.markRead(sessionId, opts);
  }

  markReadBatch(sessionIds: readonly string[], opts?: MarkReadOptions): string[] {
    return this.lifecycleOpsCoordinator.markReadBatch(sessionIds, opts);
  }

  /** 归档/还原 — 只改展示态，不碰引擎进程与消息数据（区别于删除）。 */
  setArchived(sessionId: string, archived: boolean): void {
    this.lifecycleOpsCoordinator.setArchived(sessionId, archived);
    if (archived && this.desktopActiveSessionId === sessionId) {
      this.desktopActiveSessionId = undefined;
    }
  }

  /** 置顶/取消置顶 — 只改展示态（侧栏「置顶对话」分组），不碰引擎进程。 */
  setPinned(sessionId: string, pinned: boolean): void {
    this.lifecycleOpsCoordinator.setPinned(sessionId, pinned);
  }

  /** 锁定/解锁对话 — 只改展示态；锁定时禁止归档，必须解锁后才能归档。 */
  setLocked(sessionId: string, locked: boolean): void {
    this.lifecycleOpsCoordinator.setLocked(sessionId, locked);
  }

  /** 「定时任务去向」rail：fork / 切引擎产出新会话时写入一次性快照
   *  （成员资格冻结，行内容对这批 id 实时读取）；不碰引擎进程。 */
  setCronRail(sessionId: string, rail: CronRailState): void {
    this.lifecycleOpsCoordinator.setCronRail(sessionId, rail);
  }

  /** rail 表态落定（decision 写入后永久消失，不再因源会话变化重新点亮）。 */
  resolveCronRail(sessionId: string, decision: CronRailDecision): void {
    this.lifecycleOpsCoordinator.resolveCronRail(sessionId, decision);
  }

  // ---------------------------------------------------------- session workspace

  /** 会话当前生效的根目录（优先会话快照；旧数据回退工作区实体定义）。 */
  effectiveWorkspaceRoots(meta: SessionMeta): string[] {
    return this.worktreeCoordinator.effectiveWorkspaceRoots(meta);
  }

  /** 创建命名工作区。同集合已存在 → 复用（不产生重复实体）。 */
  async workspaceCreate(req: WorkspaceCreateRequest): Promise<WorkspaceCreateResult> {
    return this.worktreeCoordinator.workspaceCreate(req);
  }

  /** 工作区创建后只允许重命名；目录集合通过会话 slot 增删产生。 */
  async workspaceRename(id: string, name: string): Promise<WorkspaceCreateResult> {
    return this.worktreeCoordinator.workspaceRename(id, name);
  }

  /** 从侧栏移除工作区实体。绑定会话保留自己的 workspaceRoots 快照继续工作。 */
  workspaceRemove(id: string): AppSettings {
    return this.worktreeCoordinator.workspaceRemove(id);
  }

  /** 会话级工作区变更（唯一入口）： - members = 完整目录集合 → 增删目录；单目录自动恢复为普通项目。 */
  async sessionWorkspaceUpdate(req: SessionWorkspaceUpdateRequest): Promise<SessionWorkspaceUpdateResult> {
    return this.worktreeCoordinator.sessionWorkspaceUpdate(req);
  }

  /** 在飞回合的最后一次可用快照入账（close / rehome 共用；同 turnId 覆盖式
   *  merge，不叠加）。调用方必须在 dispose **之前**传入适配器。 */
  private checkpointInFlightUsage(sessionId: string, adapter: FacetedEngineAdapter | undefined): void {
    this.usageRuntimeCoordinator.checkpointInFlightUsage(sessionId, adapter);
  }

  /** 会话工作区变化后的引擎热重启：dispose 旧进程 → 以 engineSessionId 续接。 */
  private async rehomeRuntime(s: LiveSession, adapter: FacetedEngineAdapter | undefined): Promise<void> {
    return this.runtimeLifecycle.rehomeRuntime(s, adapter);
  }

  async close(sessionId: string): Promise<void> {
    return this.lifecycleOpsCoordinator.close(sessionId);
  }

  async delete(sessionId: string, opts?: { worktreeForce?: boolean }): Promise<void> {
    await this.persistenceCoordinator.contextSeedStore.withReady(
      () => this.lifecycleOpsCoordinator.delete(sessionId, opts),
      { sessionId },
    );
    await this.changes.flushLedgers(sessionId);
  }

  /** worktree 删除预检（渲染层确认框数据源）；非 worktree 会话 = null。 */
  async worktreeDeletePrecheck(sessionId: string): Promise<WorktreeDeletePrecheck | null> {
    return this.worktreeCoordinator.worktreeDeletePrecheck(sessionId);
  }

  /** worktree 实时分支（头部 chip）；读失败/非 worktree 回落 meta 记录值或 null。 */
  async worktreeCurrentBranch(sessionId: string): Promise<string | null> {
    return this.worktreeCoordinator.worktreeCurrentBranch(sessionId);
  }

  // ------------------------------------------------------------ worktree 合流 / 迁移

  /** 本会话或共享同一检出的会话是否有 worktree 写操作占用（prompt/steer 拦截与 Exit ① 静默校验共用）。 */
  worktreeOpBlocking(sessionId: string): boolean {
    return this.promptCoordinator.worktreeOpBlocking(sessionId);
  }

  /** 合流预检（只读）；非 worktree 会话 = null。 */
  async worktreeMergePrecheck(sessionId: string): Promise<WorktreeMergePrecheck | null> {
    return this.worktreeCoordinator.worktreeMergePrecheck(sessionId);
  }

  /** 全部未归档 worktree 会话的轻量待合流汇总（侧栏/手机端「仅看待合流」筛选 数据源）。 */
  async worktreePendingSummary(): Promise<WorktreePendingSummary> {
    return this.worktreeCoordinator.worktreePendingSummary();
  }

  // ------------------------------------------------------------ 隔离工作区管理界面（契约 370）

  /** 管理列表（设置页「Worktree 隔离」管理视图数据源）：WorktreeService 全量 探测 + 会话台账反查组装归属四态真源（session 字段；WorktreeService 不碰 sessions）。 */
  async worktreeManageList(): Promise<WorktreeManageList> {
    return this.worktreeCoordinator.worktreeManageList();
  }

  /** 管理界面删除检出（契约 370 三段式闸：忙禁用 → 脏 force → 分支保留语义）。 */
  async worktreeManageRemoveCheckout(req: { path: string; force?: boolean }): Promise<WorktreeManageRemoveCheckoutResult> {
    return this.worktreeCoordinator.worktreeManageRemoveCheckout(req);
  }

  /** 管理界面删除遗留任务分支（挂检出拒绝 / 未合入 force 闸在 WorktreeService）。 */
  async worktreeManageDeleteBranch(req: { repoRoot: string; branch: string; force?: boolean }): Promise<void> {
    return this.worktreeCoordinator.worktreeManageDeleteBranch(req);
  }

  /** 程序化快速提交（合流面板/手机抽屉「立即提交」）：固定纯 git 路径，不经引擎。 */
  async worktreeQuickCommit(req: { sessionId: string; title: string }): Promise<WorktreeQuickCommitResult> {
    return this.worktreeCoordinator.worktreeQuickCommit(req);
  }

  /** 合流第一步：worktree 内 merge 基分支（检出丢失先按分支重建）。 */
  async worktreeMergeApply(sessionId: string): Promise<WorktreeMergeApplyResult> {
    return this.worktreeCoordinator.worktreeMergeApply(sessionId);
  }

  /** 冲突态中止（merge --abort）。 */
  async worktreeMergeAbort(sessionId: string): Promise<void> {
    return this.worktreeCoordinator.worktreeMergeAbort(sessionId);
  }

  /** 合流收尾编排：逐仓 ff 基分支（原子）→ 全部成功且 cleanup → 删检出 + 删任务分支（内容已含入基线才删）→ returnToSource → 会话反映射回源目录 热重启。 */
  async worktreeMergeFinalize(req: WorktreeMergeFinalizeRequest): Promise<WorktreeMergeFinalizeResult> {
    return this.worktreeCoordinator.worktreeMergeFinalize(req);
  }

  /** 中途迁移（WT-43）：普通 work 会话 → 隔离会话。 */
  async worktreeMigrate(req: WorktreeMigrateRequest): Promise<WorktreeMigrateResult> {
    return this.worktreeCoordinator.worktreeMigrate(req);
  }

  /** 普通工作区会话（含 Plan 审批挂起态）派生隔离 Worktree 资格预检。 */
  async worktreeIsolatePrecheck(req: WorktreeIsolatePrecheckRequest): Promise<WorktreeIsolatePrecheck> {
    return this.worktreeCoordinator.worktreeIsolatePrecheck(req);
  }

  /** 普通空闲 work 会话派生独立隔离 Worktree 会话。 */
  worktreeBranchToWorktree(req: WorktreeBranchToWorktreeRequest): Promise<WorktreeBranchToWorktreeResult> {
    return this.persistenceCoordinator.contextSeedStore.withReady(
      () => this.worktreeCoordinator.worktreeBranchToWorktree(req),
      { sessionId: req.sessionId, strict: true },
    );
  }

  /** Plan 审批卡一键派生独立隔离 Worktree 并派发实施指令。 */
  worktreeImplementPlanInWorktree(req: WorktreeImplementPlanRequest): Promise<WorktreeImplementPlanResult> {
    return this.persistenceCoordinator.contextSeedStore.withReady(
      () => this.worktreeCoordinator.worktreeImplementPlanInWorktree(req),
      { sessionId: req.sessionId, strict: true },
    );
  }

  private get noticeOpsHost() {
    return {
      sessions: this.sessions,
      settings: this.settings,
      messageStore: this.messageStore,
      pendingGoalDoneMsg: this.pendingGoalDoneMsg,
      bgNoticeBuf: this.bgNoticeBuf,
      forward: (sessionId: string, event: EngineEvent) => this.forward(sessionId, event),
      nowMs: () => this.nowMs(),
      nextId: () => this.nextId(),
    };
  }

  private deliverSessionSystemNote(sessionId: string, note: UnifiedMessage): void {
    deliverSystemNoteMessage(this.noticeOpsHost, sessionId, note);
  }

  private announceGoalDone(sessionId: string, objective: string, timeUsedSeconds: number): void {
    deliverGoalDoneNotice(this.noticeOpsHost, sessionId, objective, timeUsedSeconds);
  }

  private queueBgNotice(sessionId: string, name?: string): void {
    queueSessionBgNotice(this.noticeOpsHost, sessionId, name);
  }

  private flushBgNotice(sessionId: string): void {
    flushSessionBgNotice(this.noticeOpsHost, sessionId);
  }

  async appendSystemNote(sessionId: string, note: UnifiedMessage): Promise<void> {
    this.deliverSessionSystemNote(sessionId, note);
    await this.messageStore.whenIdle(sessionId);
  }

  /** 把 `detail` 原位写回本会话**最后一条切换分割线**（`⇄ …` 系统消息），并同步 渲染层内存。 */
  private patchDividerDetail(sessionId: string, detail: string): UnifiedMessage | undefined {
    return this.switchCoordinator.patchDividerDetail(sessionId, detail);
  }

  private rehomeHost(): CwdRehomeHost {
    return this.switchCoordinator.rehomeHost();
  }

  private prepareCwdRehome(
    s: LiveSession,
    trailingNote: string | undefined,
    mergeNote?: { id: string; text: string },
  ): Promise<void> {
    return this.persistenceCoordinator.contextSeedStore.withReady(
      () => this.switchCoordinator.prepareCwdRehome(s, trailingNote, mergeNote),
      { sessionId: s.meta.id, strict: true },
    );
  }

  /** 把「主进程已改写库内容」这件事送到渲染层：**只带 ops**（`put` 原位替换） */
  private forwardPatchedMessage(sessionId: string, message: UnifiedMessage, afterId: string | null): void {
    this.eventRouter.forwardPatchedMessage(sessionId, message, afterId);
  }

  /** 渲染层直发系统公告的 IPC 入口（自动切号等）：统一走 appendSystemNote
   *  落盘 + noteAppended 回声，手机端经 remoteService invalidate 重拉可见。 */
  async appendSystemText(sessionId: string, text: string): Promise<void> {
    const s = this.require(sessionId);
    await appendSessionSystemText(this.noticeOpsHost, s.meta.id, text);
  }

  private seedUsageOnStart(s: LiveSession, startupFacts?: MessageStartupFacts): Promise<void> {
    return seedSessionUsageOnStart({
      session: s,
      startupFacts,
      lastUsageSnapshot: this.lastUsageSnapshot,
      sessions: this.sessions,
      messageStore: this.messageStore,
      onEvent: (id, ev) => this.onEngineEvent(id, ev),
    });
  }

  /** 远端 buildRuntimeView 的 usage 回落（与 bg / shadowRefusal 同构）：事件缓存 缺失（引擎自手机连上以来未启动过）时从消息库种子推导，保证手机端冷连接 即见上下文占用。 */
  usageSnapshotFor(sessionId: string): { used: number; size: number } | undefined {
    return this.usageRuntimeCoordinator.usageSnapshotFor(sessionId);
  }

  /** 非阻塞读取实时上下文用量快照（零消息库读取，供远端预读 usageFallback 保持 lastUsageSnapshot 优先）。 */
  liveUsageSnapshotFor(sessionId: string): { used: number; size: number } | undefined {
    return this.usageRuntimeCoordinator.liveUsageSnapshotFor(sessionId);
  }

  /** 切模型后把上下文窗口即时同步到双端：目录/习得值已知且与当前缓存不同 时，合成一帧带 origin:'model-switch' 的 usage.update（标记为桥接帧， 非引擎实时上报）。 */
  private syncContextWindowForModel(sessionId: string, modelId: string): void {
    this.usageRuntimeCoordinator.syncContextWindowForModel(sessionId, modelId);
  }

  /** 切模型桥接的 used 兜底：**不读消息库**（usageSnapshotFor 的懒加载在大历史上
   *  实测 2.7s/458MB，切模型不能变成一次同步整库加载）。只认交接分支的占用种子。 */
  private seedSnapshotForBridge(sessionId: string): { used: number; size: number } | undefined {
    return this.usageRuntimeCoordinator.seedSnapshotForBridge(sessionId);
  }

  // ------------------------------------------------------- shadow-git 维护

  /** 影子 git 判拒状态 + 容量维护（判拒去重、单飞、7 天 gc 节流与 marker 语义
   *  见 session/shadowGitGuard.ts）。判拒是**工作区级能力状态**，不是对话事件 ——
   *  只广播瞬态事件，绝不写进消息流。 */
  private readonly shadowGuard: ShadowGitGuard;

  /** 会话所属工作区的判拒状态（null = 未拒用 / 尚未探测）。渲染层行条与手机端
   *  runtime 投影的同一真源：进程内记忆，重启后首次快照探测时重新学习。 */
  shadowRefusalFor(sessionId: string): ShadowRefusal | null {
    const cwd = this.sessions.get(sessionId)?.meta.cwd;
    if (!cwd) return null;
    return this.shadowGuard.refusalForCwd(cwd);
  }

  shadowMaintenance(
    mode: 'startup' | 'clean' | 'gc' | 'prune-archived',
    opts?: import('./session/shadowGitGuard').ShadowMaintenanceOptions,
  ): Promise<ShadowMaintResult> {
    return this.shadowGuard.maintenance(mode, opts);
  }

  listShadowRepos(): Promise<import('@shared/ipc').ShadowRepoInfo[]> {
    return this.shadowGuard.inspectRepos();
  }

  destroyShadowRepo(name: string): Promise<{ freedBytes: number }> {
    return this.shadowGuard.destroyRepo(name);
  }

  // -------------------------------------------------- message persistence

  /** 会话工作目录（工具服务解析模型传来的相对路径用）。 */
  cwdOf(sessionId: string): string | undefined {
    return this.worktreeCoordinator.cwdOf(sessionId);
  }

  /** 会话「额外工作区根」（多根会话中除 cwd 外的其余根）—— 斜线命令扫描用。 */
  extraRootsOf(sessionId: string): string[] {
    return this.worktreeCoordinator.extraRootsOf(sessionId);
  }

  /** 登记桌面当前正在查看的焦点会话（仅用于常驻预算保护，不产生落盘或广播；已归档/不存在自动清零）。 */
  noteDesktopActiveSession(sessionId: string | undefined): void {
    const s = sessionId ? this.sessions.get(sessionId) : undefined;
    this.desktopActiveSessionId = s && !s.meta.archived ? sessionId : undefined;
  }

  /** 会话消息读取统一走 messageStore（内存权威；懒加载磁盘快照+journal）。
   *  孤儿态收敛在 store 加载期完成（读路径不再回写磁盘）：执行中/后台未结
   *  会话始终驻留内存，天然跳过收敛——与旧「busy 时不收敛」同语义。 */
  getMessages(sessionId: string): UnifiedMessage[] {
    return this.messageStore.get(sessionId);
  }

  peekCachedMessages(sessionId: string): UnifiedMessage[] | undefined {
    return this.messageStore.peekLoaded(sessionId);
  }

  async getMessagesAsync(sessionId: string): Promise<UnifiedMessage[]> {
    return this.messageStore.getAsync(sessionId);
  }

  /** 非驻留异步冷读（供手机 digests / tail / outline / 用量扫描；绝不写入 MessageStore.states）。 */
  async readMessagesColdAsync(sessionId: string): Promise<{ messages: UnifiedMessage[]; stamp: string; resident: boolean; degraded?: boolean }> {
    if (!this.sessions.has(sessionId)) return { messages: [], stamp: '0', resident: false };
    return this.messageStore.readMessagesColdAsync(sessionId);
  }

  /** 异步读取跨驻留态内容戳（零同步 fs、零 states 写入）。 */
  readMessagesStampAsync(sessionId: string): Promise<string | undefined> {
    return this.messageStore.readMessagesStampAsync(sessionId);
  }

  /** O(1) 纯消息事实伴生索引读取（仅在未驻留、无待写盘、完整磁盘戳一致且 reconciledClean 时命中）。 */
  peekMetaIndexForDigest(sessionId: string, diskFullStamp: string): MessageMetaIndexEntry | undefined {
    if (this.messageStore.isResident(sessionId) || this.messageStore.hasUnsettledDiskWrites(sessionId)) {
      return undefined;
    }
    const entry = this.messageMetaIndex.get(sessionId);
    return isMetaIndexUsableForDigest(entry, diskFullStamp) ? entry : undefined;
  }

  /** 4 门控通过后的轻量快照窗口读取（51 MB 文件堆峰 < 4 MiB），不满足任一门控返回 null。 */
  async readSnapshotWindowAsync(
    sessionId: string,
    opts: { offset?: number; limit: number; beforeId?: string; refreshIds?: readonly string[] },
  ): Promise<{ total: number; items: UnifiedMessage[]; refreshed: UnifiedMessage[]; remainingRefreshIds: string[] } | null> {
    if (this.messageStore.isResident(sessionId) || this.messageStore.hasUnsettledDiskWrites(sessionId)) {
      return null;
    }
    const diskFull = await this.messageStore.readMessagesStampAsync(sessionId);
    if (!diskFull || diskFull.includes('|')) return null;
    const entry = this.messageMetaIndex.get(sessionId);
    if (
      !entry ||
      entry.snapshotStamp !== diskFull ||
      entry.reconcileVersion !== CURRENT_RECONCILE_VERSION ||
      !entry.reconciledClean ||
      entry.hasRaceResultCard
    ) {
      return null;
    }
    return sliceSnapshotWindowAsync(join(this.userDataDir, 'messages', `${sessionId}.json`), opts);
  }

  /** 无 journal 冷快照的有界反向摘要扫描（不满足则返回 null 由调用方回退 readMessagesColdAsync）。 */
  scanColdDigestTailAsync(
    sessionId: string,
    isSatisfied: (reversed: readonly UnifiedMessage[], sawUser: boolean) => boolean,
  ): Promise<{ messages: UnifiedMessage[]; stamp: string } | null> {
    return this.messageStore.scanColdDigestTailAsync(sessionId, isSatisfied);
  }

  /** 全量还原外置侧车转录的同步读取（供手机 JSON 导出等同步完整导出路径）。 */
  getHydratedMessagesSync(sessionId: string): UnifiedMessage[] {
    if (!this.sessions.has(sessionId)) return [];
    return this.messageStore.getHydratedSync(sessionId);
  }

  /** 全量还原外置侧车转录的异步读取（供诊断日志包导出等异步完整导出路径）。 */
  async getHydratedMessagesAsync(sessionId: string): Promise<UnifiedMessage[]> {
    if (!this.sessions.has(sessionId)) return [];
    return this.messageStore.getHydratedAsync(sessionId);
  }

  /** 桌面渲染层水合专用读取：异步冷加载 + 剥离终态大子代理转录（展开时按需取回）。 */
  getMessagesForDesktop(sessionId: string): Promise<UnifiedMessage[]> {
    if (!this.sessions.has(sessionId)) return Promise.resolve([]);
    return this.messageStore.getForDesktopAsync(sessionId);
  }

  /** 热冷统一消息分页读取（单页严格 ≤512 KiB，冷态零同步读盘、不污染常驻缓存）。 */
  getMessagePage(
    sessionId: string,
    req?: import('@shared/messagePage').MessagePageRequest,
  ): Promise<import('@shared/messagePage').MessagePageResult> {
    if (!this.sessions.has(sessionId)) {
      return Promise.resolve({
        sessionId,
        storeRev: 0,
        totalCount: 0,
        startIndex: 0,
        endIndex: 0,
        hasBefore: false,
        hasAfter: false,
        messages: [],
        approxBytes: 0,
      });
    }
    return this.messageStore.getMessagePageAsync(sessionId, req);
  }

  /** 会话全史轻索引（回合目录 / 待办计划 / 切换前错误 / 赛马锚点，冷态不触发常驻污染）。 */
  getHistoryIndex(sessionId: string): Promise<import('@shared/messagePage').MessageHistoryIndex> {
    if (!this.sessions.has(sessionId)) {
      return Promise.resolve({
        sessionId,
        storeRev: 0,
        totalCount: 0,
        tailId: null,
        latestTurnId: 0,
        turns: [],
        preSwitchErrorIds: [],
        raceAnchors: [],
      });
    }
    return this.messageStore.getHistoryIndexAsync(sessionId);
  }

  /** 按需读取单条消息的完整外置正文（工具卡/用户选区/超大文本统一无损回读）。 */
  async readMessageBody(
    sessionId: string,
    messageId: string,
  ): Promise<import('@shared/messagePage').MessageBodyResult | null> {
    if (!this.sessions.has(sessionId)) return null;
    return (await this.messageStore.readMessageBodyAsync(sessionId, messageId)) ?? null;
  }

  /** 冷态感知单条原始消息读取（供远端 `session.messageBody` 在冷会话上保留结构化字段，零常驻污染）。 */
  async readMessageColdAwareAsync(
    sessionId: string,
    messageId: string,
  ): Promise<UnifiedMessage | undefined> {
    if (!this.sessions.has(sessionId)) return undefined;
    return this.messageStore.readMessageColdAwareAsync(sessionId, messageId);
  }

  /** 按需同步读取单条用户消息的外置选区（供手机端 `session.messageBody` 复用）。 */
  readUserSelectionsSync(
    sessionId: string,
    msg: Extract<UnifiedMessage, { kind: 'user' }>,
  ): import('@shared/types').ChatSelection[] | undefined {
    if (!this.sessions.has(sessionId)) return undefined;
    return this.messageStore.readUserSelectionsSync(sessionId, msg);
  }

  /** 实况卡片专用轻量尾段读取：只取最近 `maxTurns`（默认 2）轮，避免全量读盘与常驻抖动。 */
  getRecentTurnsForDesktop(sessionId: string, maxTurns = 2): Promise<SessionMessagesTailResult> {
    if (!this.sessions.has(sessionId)) {
      return Promise.resolve({ messages: [], omittedTurns: 0, hasEarlier: false, complete: true });
    }
    return this.messageStore.getRecentTurnsForDesktopAsync(sessionId, maxTurns);
  }

  /** 按需异步读取单张子代理卡的完整转录（支持内联与侧车外置，零截断）。 */
  async readMessageTranscript(
    sessionId: string,
    messageId: string,
  ): Promise<SubagentTranscriptEntry[] | null> {
    if (!this.sessions.has(sessionId)) return null;
    return (await this.messageStore.readTranscriptAsync(sessionId, messageId)) ?? null;
  }

  /** 按需同步读取单张子代理卡的完整转录（供手机端 `session.messageBody` / `race.messageBody` 复用）。 */
  readMessageTranscriptSync(
    sessionId: string,
    messageId: string,
  ): SubagentTranscriptEntry[] | undefined {
    if (!this.sessions.has(sessionId)) return undefined;
    return this.messageStore.readTranscriptSync(sessionId, messageId);
  }

  /** 按需异步读取单张工具卡的外置 `diff` / `text` / `patch` / `input` / `taskPrompt`（支持内联与侧车外置，零截断）。 */
  async readMessageToolBlobs(
    sessionId: string,
    messageId: string,
  ): Promise<{
    diff?: { path: string; oldText?: string; newText?: string };
    text?: string;
    patch?: string;
    input?: string;
    taskPrompt?: string;
  } | null> {
    if (!this.sessions.has(sessionId)) return null;
    return (await this.messageStore.readToolBlobsAsync(sessionId, messageId)) ?? null;
  }

  /** 按需同步读取单张工具卡的外置 `diff` / `text` / `patch` / `input` / `taskPrompt`（供手机端 `session.messageBody` / `race.messageBody` 复用）。 */
  readMessageToolBlobsSync(
    sessionId: string,
    messageId: string,
  ):
    | {
        diff?: { path: string; oldText?: string; newText?: string };
        text?: string;
        patch?: string;
        input?: string;
        taskPrompt?: string;
      }
    | undefined {
    if (!this.sessions.has(sessionId)) return undefined;
    return this.messageStore.readToolBlobsSync(sessionId, messageId);
  }

  /** Workflow 子代理执行过程：按 (messageId, agentId) 读该 agent 的逐字转录。 */
  async workflowAgentTranscript(
    sessionId: string,
    messageId: string,
    agentId: string,
  ): Promise<WorkflowAgentTranscript> {
    return this.persistenceCoordinator.workflowAgentTranscript(sessionId, messageId, agentId);
  }

  private cacheSubagentTranscript(key: string, entry: SubagentTranscriptCacheEntry): void {
    this.persistenceCoordinator.cacheSubagentTranscript(key, entry);
  }

  private clearSubagentTranscriptCache(sessionId: string): void {
    this.persistenceCoordinator.clearSubagentTranscriptCache(sessionId);
  }

  /** 远程（手机端）标记计划消息「已实施」：主进程直写后立即同步渲染层内存
   * （sessionPlanImplemented 推送），渲染层视图经推送按 id 定格。 */
  async markPlanImplemented(sessionId: string, messageId: string): Promise<boolean> {
    const meta = this.sessions.get(sessionId)?.meta;
    if (meta) assertSessionWriteControlAllowed(meta, 'planImplement');
    return this.persistenceCoordinator.markPlanImplemented(sessionId, messageId);
  }

  /** 就地改写落库的赛马结果卡（交付态翻案：人工放行）。 */
  async patchRaceResultCard(req: SessionRaceResultPatchRequest): Promise<boolean> {
    return this.persistenceCoordinator.patchRaceResultCard(req);
  }

  /**
   * Tier 1 被动赛马结果卡交付：
   * - 宿主已有同 `raceId` 卡，或 `immediate === true`，或宿主当前不在 `running`/`awaiting` → 立即落库/原位 patch；
   * - 宿主正忙且尚无卡 → 暂存 `pendingRaceDoneMsgs`（按 raceId 合并），在回合边界（`turn.ended` / `idle` / `promptInner` / Exit ①）落盘后再回调 `onPersisted`。
   */
  async deliverPassiveRaceResultCard(req: PassiveRaceResultCardRequest): Promise<boolean> {
    const { sessionId, raceId, prompt, delivery, lang, onPersisted, immediate } = req;
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    const busy = s.meta.status === 'running' || s.meta.status === 'awaiting' || this.turnOpen.has(sessionId);
    const hasExisting = this.messageStore
      .get(sessionId)
      .some((m) => (m.kind === 'race_result' || m.kind === 'user') && m.raceResult?.raceId === raceId);
    if (!immediate && busy && !hasExisting) {
      let bucket = this.smState.pendingRaceDoneMsgs.get(sessionId);
      if (!bucket) {
        bucket = new Map();
        this.smState.pendingRaceDoneMsgs.set(sessionId, bucket);
      }
      const prev = bucket.get(raceId);
      const mergedOnPersisted =
        prev?.onPersisted && onPersisted
          ? () => {
              prev.onPersisted?.();
              onPersisted();
            }
          : (onPersisted ?? prev?.onPersisted);
      bucket.set(raceId, { raceId, prompt, delivery, lang, onPersisted: mergedOnPersisted });
      return true;
    }
    await this.persistenceCoordinator.appendOrPatchPassiveRaceResultCard({
      sessionId,
      raceId,
      prompt,
      delivery,
      lang,
    });
    onPersisted?.();
    return true;
  }

  /** 回合边界（turn.ended / idle / promptInner / Exit ①）冲刷暂存的被动赛马结果卡，持久化成功后再盖回执。 */
  async flushPendingRaceDoneMsgs(sessionId: string): Promise<void> {
    const bucket = this.smState.pendingRaceDoneMsgs.get(sessionId);
    if (!bucket || bucket.size === 0) return;
    const entries = [...bucket.values()];
    this.smState.pendingRaceDoneMsgs.delete(sessionId);
    for (const entry of entries) {
      try {
        await this.persistenceCoordinator.appendOrPatchPassiveRaceResultCard({
          sessionId,
          raceId: entry.raceId,
          prompt: entry.prompt,
          delivery: entry.delivery,
          lang: entry.lang,
        });
        entry.onPersisted?.();
      } catch (err) {
        log.warn('session', 'flush pending race result card failed', { sessionId, raceId: entry.raceId }, err);
      }
    }
  }

  async patchRaceResultCardHandoff(
    sessionId: string,
    raceId: string,
    updater: (
      prev: import('@shared/types').RaceResultHandoffState | undefined,
    ) => import('@shared/types').RaceResultHandoffState | undefined,
  ): Promise<boolean> {
    return this.persistenceCoordinator.patchRaceResultCardHandoff(sessionId, raceId, updater);
  }

  async clearHostPlanExitRequestId(sessionId: string): Promise<void> {
    return this.persistenceCoordinator.clearHostPlanExitRequestId(sessionId);
  }

  /** 整包替换（fork/切引擎历史复制、undo 截断后的整体写）。 */
  saveMessages(
    sessionId: string,
    messages: UnifiedMessage[],
    opts?: { copyTranscriptsFrom?: string; skipUsageCache?: boolean },
  ): Promise<void> {
    return this.persistenceCoordinator.saveMessages(sessionId, messages, opts);
  }

  async flushMessageWrites(sessionId?: string): Promise<void> {
    return this.persistenceCoordinator.flushMessageWrites(sessionId);
  }

  /** 磁盘快照 mtime（未驻留会话的内容戳依据；缺失返回 0 = 永不复用旧缓存）。 */
  private diskMtimeMs(sessionId: string): number {
    try {
      return statSync(this.messagesFile(sessionId)).mtimeMs;
    } catch {
      return 0;
    }
  }

  private messagesFile(sessionId: string): string {
    // 构造期捕获的目录（与 `metaFile` / messageStore 同源）：本函数被 3s 防抖的
    // `warmupUsageRowCache` 与异步写链调用，现取目录同样会让迟到写串到别的用例。
    return join(this.userDataDir, 'messages', `${sessionId}.json`);
  }
  // -------------------------------------------------------- global search
  // -------------------------------------------------------- global search

  /** 跨会话全文搜索：先匹配标题，再按家族时间戳降序扫描消息文件匹配内容。 */
  async search(req: SessionSearchRequest): Promise<SearchHit[]> {
    return this.persistenceCoordinator.search(req);
  }

  // -------------------------------------------------------- usage stats

  /** 模型名归一（聚合 key）：claude 别名槽位（sonnet/opus/haiku/fable/default/custom）
   *  解析为实际后端模型（读 ~/.claude/settings.json env，非别名原样返回）——不限引擎
   *  （引擎切换/分叉后 claude 时期写入的行挂在当前引擎下）；全引擎统一去
   *  `provider/modelID` 前缀（opencode/omp 的 slug 及 kimi 等透传上游名）；剥离方括号
   *  后缀（上下文窗口/档位标记，如 `deepseek-v4-pro[1M]`、`minimax-m3[1m]`）；最终转小写
   *  （`MiniMax-M3`/`minimax-m3` 合桶）。
   *
   *  **冒号前缀**（`wb:global:deepseek-v4.1-flash`、`deepseek:deepseek-flash`、
   *  `openrouter/qwen/qwen3.8-27b:free`）同样剥掉 —— 那是 cc-switch 生成目录里的
   *  供应商分段，不是模型身份的一部分。不剥的后果是**按模型明细整行消失**：
   *  费率表按裸模型名建键，查不到费率的段 `costUsd = 0`，而 `ownUsageCost` 的
   *  byModel 只收 `costUsd > 0` 的桶 → 该模型在面板里连行都没有（2026-09-25 用户
   *  实测：会话 2.66 亿 token 里 2.17 亿的 `wb:global:…` 整段不见，只剩 k3 与
   *  deepseek-flash 两行）。与 `modelContextWindow` 的冒号后缀兜底同一判据
   *  （那边从目录侧、这边从用量侧），两处必须同口径。 */
  static normalizeModelName(model: string): string {
    return normalizeModelName(model);
  }

  /** 实例端口形态，供通过 `SessionQueryPort` 消费而不直接值引用 `SessionManager` 类。 */
  normalizeModelName(model: string): string {
    return SessionManager.normalizeModelName(model);
  }

  private loadUsageRowCache(): void {
    this.usageLedgerCoordinator.loadUsageRowCache();
  }
  private schedulePersistUsageRowCache(): void {
    this.usageLedgerCoordinator.schedulePersistUsageRowCache();
  }

  private async persistUsageRowCacheNow(): Promise<void> {
    return this.usageLedgerCoordinator.persistUsageRowCacheNow();
  }

  private scheduleWarmupUsageRowCache(): void {
    this.usageLedgerCoordinator.scheduleWarmupUsageRowCache();
  }

  /** 索引预算闸：用插入序做 LRU（淘汰从队头、刷新移到尾部），O(1)。 */
  private dropSearchIndex(sessionId: string): void {
    this.persistenceCoordinator.dropSearchIndex(sessionId);
  }

  /** 单个会话累计估算费用（会话顶栏「本对话累计用量」）： = 会话自身消耗（ownUsageCost）+ 赛马归并 —— 本对话作为宿主发起的全部 赛马的角色会话消耗。 */
  sessionUsageCost(sessionId: string): SessionUsageCost {
    return this.usageRuntimeCoordinator.sessionUsageCost(sessionId);
  }

  /** 非驻留异步版单会话累计费用：冷会话全程走 `readMessagesColdAsync`，零同步读盘、不污染常驻集。 */
  sessionUsageCostAsync(sessionId: string): Promise<SessionUsageCost> {
    return this.usageAsyncCoordinator.sessionUsageCostAsync(sessionId);
  }

  /** 单回合预估费用异步入口：冷读定位目标 `turn_end`，零 `MessageStore.get()`。 */
  sessionTurnUsageCostsAsync(
    sessionId: string,
    messageIds: ReadonlySet<string>,
  ): Promise<TurnUsageCost[]> {
    return this.usageAsyncCoordinator.sessionTurnUsageCostsAsync(sessionId, messageIds);
  }

  /** 读取单会话当前累计用量与费用快照（不含赛马归并；用于派生会话终止回收前留档）。 */
  snapshotSessionUsage(sessionId: string): {
    usage: UsageInfo;
    costUsd?: number;
    resolvedModel?: string;
    genMs?: number;
    rateMs?: number;
    rateOutput?: number;
  } | undefined {
    return this.usageRuntimeCoordinator.snapshotSessionUsage(sessionId);
  }

  /** 单会话自身消耗（不含赛马归并） */
  private ownUsageCost(sessionId: string): {
    cost: SessionUsageCost;
    rows: { calls: number; input: number; output: number; cached: number };
    genMs: number;
    rateMs: number;
    rateOutput: number;
  } | null {
    return this.usageRuntimeCoordinator.ownUsageCost(sessionId);
  }

  /** 单条回答（turn_end 统计行）费用估算：渲染层传当前消息快照批量计算， 因此新回合无需等消息文件落盘，历史行也能按当前费率表即时重算。 */
  turnUsageCosts(sessionId: string, turns: TurnUsageCostRequest[]): TurnUsageCost[] {
    return this.usageRuntimeCoordinator.turnUsageCosts(sessionId, turns);
  }

  private static rowSegments(row: UsageRow) {
    return rowSegments(row);
  }

  /** 聚合各会话消息文件里的 turn_end 用量（含统一折算 USD 的费用估算）：requests 口径为 */
  usageStats(query: UsageStatsQuery): UsageStatsResult {
    return this.usageLedgerCoordinator.usageStats(query);
  }

  /** 异步全量用量统计：冷会话零 `statSync`/`readFileSync`，有界并发 + 8ms 时间片让出事件循环。 */
  usageStatsAsync(query: UsageStatsQuery): Promise<UsageStatsResult> {
    return this.usageAsyncCoordinator.usageStatsAsync(query);
  }

  /** 会话的**权威来源行**（幻影检查点行判据的比对基）：消息文件 `turn_end` ∪ 回退台账 ∪ 删除台账。 */
  private authoritativeRowsFor(sessionId: string): AuthoritativeRow[] {
    return this.usageLedgerCoordinator.authoritativeRowsFor(sessionId);
  }

  /** 台账里的 claude 累计行 → 逐回合增量（单点，读侧与写侧共用）。 */
  private repairLedgerRows(sessionId: string, engine: LedgerEngineId, rows: readonly UsageRow[]): UsageRow[] {
    return this.usageLedgerCoordinator.repairLedgerRows(sessionId, engine, rows);
  }

  /** 缓存条目的**内容新鲜度**（行命中与「缓存的 mtimeMs 是否可信」共用同一判据）： - 驻留：条目必须由**本代**（本进程）算出，且 `r<rev>` 与当前内容戳一致。 */
  private usageRowCacheFresh(
    sessionId: string,
    hit: { resident?: boolean; gen?: string; stamp?: string; diskStamp?: string; coldStamp?: string },
  ): boolean {
    return this.usageLedgerCoordinator.usageRowCacheFresh(sessionId, hit);
  }

  private usageRows(
    sessionId: string,
    fallbackModel?: string,
    fallbackEngine?: LedgerEngineId,
    /** 本会话创建时刻（继承行判据）。**删除路径必须显式传入**：该路径已先执行
     *  `this.sessions.delete(sessionId)`，回读恒为 undefined → `isInheritedTurnEnd`
     *  对每行都返回 false，继承行过滤静默失效并沉淀进全局台账（实测 46 条目 /
     *  770 行 / 5.37e9 token 与存活会话逐指纹重复）。其余调用点缺省回读 meta。 */
    sessionCreatedAt?: number,
    /** 会话派生类型（XAgent 子会话 forced `questions: 0`）。**删除路径必须显式传入**（sessions 已删）。 */
    derivedKind?: SessionMeta['derivedKind'],
  ): UsageRow[] {
    return this.usageLedgerCoordinator.usageRows(
      sessionId,
      fallbackModel,
      fallbackEngine,
      sessionCreatedAt,
      derivedKind,
    );
  }

  /** Kill every child process — called on app quit (anti-orphan). */
  async disposeAll(): Promise<void> {
    this.offProtocolIssue();
    this.eventRouter.disposeAllSessionResources();
    await this.runtimeLifecycle.disposeAll();
    this.sharedMcpRouter?.retireAllDirectSessions();
    await this.changes.flushLedgers();
    await this.messageMetaIndex.dispose();
    this.turnInvariants.dispose();
    this.towerOps.clearAll();
    disposeAllManagerState(this.lifecycleResetHost);
    this.runtimeWireRecorders.clear();
  }

  // ---------------------------------------------------------------- private

  private activeAccountRecoverySessions(): AntigravityActiveSessionHint[] {
    const out: AntigravityActiveSessionHint[] = [];
    for (const s of this.sessions.values()) {
      if (ENGINE_REGISTRY[s.meta.engine]?.hasNativeAccountRecovery !== true) continue;
      if (s.meta.archived || s.meta.antigravityAccountSlot === undefined) continue;
      const busy =
        s.meta.status === 'running' ||
        s.meta.status === 'awaiting' ||
        s.meta.status === 'starting' ||
        (this.dispatchingCount.get(s.meta.id) ?? 0) > 0 ||
        this.agyRecovery.isHandovering(s.meta.id) ||
        this.turnOpen.has(s.meta.id) ||
        hasActiveEngineBackgroundWork(s);
      if (!busy) continue;
      out.push({
        sessionId: s.meta.id,
        slot: s.meta.antigravityAccountSlot,
        modelId: s.desiredModel || s.meta.modelId,
      });
    }
    return out;
  }

  private async handoverAntigravityAccount(
    sessionId: string,
    slot: AntigravityAccountSlotId,
    replayOriginal: boolean,
    options?: {
      activateSlot?: boolean;
      skipSeed?: boolean;
      seedOpts?: import('./engineAccountRecovery').AntigravityHandoverSeedOptions;
    },
  ): Promise<void> {
    return this.runtimeLifecycle.handoverAntigravityAccount(
      sessionId,
      slot,
      replayOriginal,
      options?.activateSlot ?? true,
      options,
    );
  }

  /** 适配器事件 sink 的唯一构造点：捕获 `(sessionId, epoch)`，事件到达时按会话 当前代比对。 */
  private adapterEventSink(sessionId: string, adapterEpoch: number): (event: EngineEvent) => void {
    return (event: EngineEvent): void => this.onEngineEvent(sessionId, event, adapterEpoch);
  }

  /** @param adapterEpoch 构造期捕获的事件世代（见 LiveSession.adapterEpoch）：
   *  本适配器的 sink 绑定这个号，之后会话只要推进 epoch（close/rehome/suspend/
   *  CLI 升级/engine-exited），它的任何帧都会在 onEngineEvent 入口被丢弃。 */
  private async buildAdapter(meta: SessionMeta, resumeSessionId?: string, startupFacts?: MessageStartupFacts, adapterEpoch = 0): Promise<FacetedEngineAdapter> {
    const sink = this.adapterEventSink(meta.id, adapterEpoch);
    if (this.options.adapterFactory) {
      const injected = await this.options.adapterFactory(meta.engine, meta.id, {
        meta,
        sink,
        resumeSessionId,
        startupFacts,
        adapterEpoch,
        waitForTurnStart: () => this.changes.waitForTurnStart(meta.id),
      });
      asSteerBoundaryNotifying(injected)?.setSteerBoundaryListener(() => {
        if ((this.sessions.get(meta.id)?.adapterEpoch ?? 0) === adapterEpoch) this.turnOrdering.noteSteerBoundary(meta.id);
      });
      asRateLimitPolicyAware(injected)?.setRateLimitPolicyGetter(() => this.settings.get().errorRetry.rateLimitPolicy ?? 'delay');
      return injected;
    }
    const settings = this.settings.get();
    const extraRoots = this.extraRootsOf(meta.id);
    const adapterAccess = resolveAdapterMcpAccess(meta, settings, () =>
      collectBuiltinMcp(this.builtinMcpProviders.values(), {
        sessionId: meta.id,
        meta,
        settings,
        engine: meta.engine,
      }),
    );
    const builtinMcp = adapterAccess.builtinMcp;
    const mcpEntries = adapterAccess.mcpEntries;
    const effectiveResumeSessionId = engineDescriptorOf(meta.engine).isResumeBlockedByCwd(meta, resumeSessionId)
      ? undefined
      : resumeSessionId;
    const quietResumeFallback = effectiveResumeSessionId
      ? !(startupFacts ?? await this.messageStore.readStartupFactsAsync(meta.id, () => false)).hasHistory
      : undefined;
    const runtimeWire = this.runtimeWireRecorderFor(meta);
    const subagentDefs = this.resolveSubagentDefs(meta);
    const adapter = await buildEngineAdapterFromRegistry({
      meta,
      settings,
      userDataDir: this.userDataDir,
      sink,
      hosts: this.hostsForRegistry,
      adapterEpoch,
      resolveLiveMcpAccess: () =>
        resolveSessionMcpAccess(
          this.sessions.get(meta.id)?.meta ?? meta,
          this.settings.get(),
          this.builtinMcpProviders.values(),
        ),
      resumeSessionId,
      effectiveResumeSessionId,
      quietResumeFallback,
      startupFacts,
      extraRoots,
      readOnly: adapterAccess.readOnly,
      toolAccess: adapterAccess.toolAccess,
      readOnlyPromptProfile: adapterAccess.readOnlyPromptProfile,
      builtinMcp,
      mcpEntries,
      runtimeWire,
      subagentDefs,
    });
    asSteerBoundaryNotifying(adapter)?.setSteerBoundaryListener(() => {
      if ((this.sessions.get(meta.id)?.adapterEpoch ?? 0) === adapterEpoch) {
        this.turnOrdering.noteSteerBoundary(meta.id);
      }
    });
    asRateLimitPolicyAware(adapter)?.setRateLimitPolicyGetter(() => this.settings.get().errorRetry.rateLimitPolicy ?? 'delay');
    if (
      effectiveResumeSessionId &&
      !quietResumeFallback &&
      'hydrateSubagents' in adapter &&
      typeof adapter.hydrateSubagents === 'function'
    ) {
      try {
        adapter.hydrateSubagents(
          await this.messageStore.getHydratedAsync(
            meta.id,
            (m) => Boolean(m.content?.subagent?.transcriptIds?.length),
          ),
        );
      } catch (err) {
        await adapter.dispose().catch(() => undefined);
        throw err;
      }
    }
    return adapter;
  }

  /** 适配器局部回合号 → 会话全局回合号（同一适配器代内 base 恒定、局部号 单调递增 → 全局号单调）。 */
  private withSessionTurnId(sessionId: string, event: EngineEvent): EngineEvent {
    return this.usageRuntimeCoordinator.withSessionTurnId(sessionId, event);
  }

  /** LLM 输出流耗时（t/s 分母）跟踪：在 turn.ended 上补 outputDurationMs。 */
  private trackTurnOutputDuration(sessionId: string, event: EngineEvent): EngineEvent {
    return this.usageRuntimeCoordinator.trackTurnOutputDuration(sessionId, event);
  }

  private sessionMaxTurnId(sessionId: string, startupFacts: MessageStartupFacts): number {
    return this.usageRuntimeCoordinator.sessionMaxTurnId(sessionId, startupFacts);
  }

  /** **冲账**：把「引擎已发生、但不属于任何在途回合」的用量落成兜底台账行。 */
  /**
   * 路径 B 的静默窗复核：账本归零只登记「待兑现」，等引擎真正静默后再落完成语义。
   *
   * 为什么不能当场兑现：引擎在最后一个后台子代理结束时**立刻自起接续回合**，
   * `background.status{alive:0,pending:0}` 与接续回合的 `turn.started` 走同一批
   * 事件、到达顺序无保证。只看「此刻 turnOpen 为空」就会在引擎刚要开跑时盖章报喜
   * （2026-11-09 真机实证：10:35:31 通知任务完成，引擎随后又干了 13 分钟）。
   *
   * 判据是**活性**而非时钟：窗口内只要还有任何引擎事件（`adapterLastUsedAt` 前进
   * 或回合仍在开），就顺延一轮；`adapterLastUsedAt` 此前只用于「能不能杀」，这里
   * 复用同一信号回答「在不在跑」。
   */
  private scheduleDeferredRealize(sessionId: string): void {
    this.usageRuntimeCoordinator.scheduleDeferredRealize(sessionId);
  }

  private flushBackgroundUsage(sessionId: string, adapterOverride?: FacetedEngineAdapter): void {
    this.usageRuntimeCoordinator.flushBackgroundUsage(sessionId, adapterOverride);
  }

  /** 引擎事件中枢的兜底记账钩子（onEngineEvent 在 withSessionTurnId 之后调用 —— event.turnId 已是会话全局号，与渲染层 turn_end 行同空间，去重键天然对齐）。 */
  private trackUsageCheckpoint(sessionId: string, event: EngineEvent): void {
    this.usageRuntimeCoordinator.trackUsageCheckpoint(sessionId, event);
  }

  /** 周期检查点（纯闪退兜底）：在途回合快照值有变化才 merge 写盘；同回合键
   *  覆盖为最新累计值（非增量，永不叠加），强杀最多丢最后一个间隔。 */
  private sweepUsageCheckpoints(): void {
    this.usageRuntimeCoordinator.sweepUsageCheckpoints();
  }

  /** 宿主服务受控事件注入白名单口（不经 adapterEpoch/withSessionTurnId/turnOrdering）。
   *  仅放行 tool.upsert / permission.request|resolved / background.task.*，关闭状态拒收。 */
  injectHostEvent(sessionId: string, event: EngineEvent): boolean {
    return injectSessionHostEvent({
      sessionId,
      event,
      shuttingDown: this.shuttingDown,
      sessions: this.sessions,
      isHandovering: (id) => this.isSessionHandovering(id),
      backgroundTasksSnapshot: (id) => this.backgroundTasksSnapshot(id),
      bgTasksFor: (id) => this.bgTasksFor(id),
      turnOpen: this.turnOpen,
      messageStore: this.messageStore,
      maybeNotify: (meta, ev) => this.maybeNotify(meta, ev),
      emitLocal: (id, ev) => this.emitLocal(id, ev),
      forward: (id, ev) => this.forward(id, ev),
    });
  }

  private onEngineEvent(sessionId: string, event: EngineEvent, adapterEpoch?: number): void {
    this.eventRouter.onEngineEvent(sessionId, event, adapterEpoch);
  }

  /** Goal 完成通知（聚焦与否都入中心；OS toast 由中心判失焦）— 调用方已判过「曾活跃」。 */
  private notifyGoalComplete(meta: SessionMeta, objective: string): void {
    this.eventRouter.notifyGoalComplete(meta, objective);
  }

  /** 「任务完成」通知统一出口：turn.ended 正常路径与后台 drain（路径 B）
   *  共用 —— 先落库通知中心（永不丢），失焦弹窗由中心判定。 */
  private notifyTaskComplete(meta: SessionMeta): void {
    this.eventRouter.notifyTaskComplete(meta);
  }

  /** 事件通知：先落库通知中心（永不丢），OS toast 仅失焦时由中心补弹。 */
  private maybeNotify(meta: SessionMeta, event: EngineEvent): void {
    this.eventRouter.maybeNotify(meta, event);
  }

  /** 显式撤回在途时的 `steer.cancelled` 跟踪键。 */
  private steerCancelKey(sessionId: string, messageId: string): string {
    return this.promptCoordinator.steerCancelKey(sessionId, messageId);
  }

  private forward(sessionId: string, event: EngineEvent): EngineEventEnvelope | undefined {
    return this.eventRouter.forward(sessionId, event);
  }

  /** 立即冲刷在途合批（不等 16ms 窗口到点）：用于「必须排在某个 IPC / 远程订阅边界之前」的信封序场景。 */
  flushBatchNow(): void {
    this.eventRouter.flushBatchNow();
  }

  /** 合批窗口到点：一次性把积压事件发给渲染层；目标销毁/退出时清空。 */
  private flushBatch(): void {
    this.eventRouter.flushBatch();
  }

  /** 会话元数据变更监听（返回取消函数）；persistMetas 完成时触发。 */
  onMetasChanged(listener: () => void): () => void {
    return this.eventRouter.onMetasChanged(listener);
  }

  /** 立即广播台账变更（不等 persistMetas 的 200ms 防抖落盘）。 */
  notifyMetasChanged(): void {
    this.eventRouter.notifyMetasChanged();
  }

  private emitMetasChanged(): void {
    this.eventRouter.emitMetasChanged();
  }

  /** 内部订阅某会话的引擎事件（返回取消函数）；赛马编排器据此观察
   *  turn.ended 推进阶段，与 renderer 事件转发互不影响。 */
  subscribe(sessionId: string, cb: (event: EngineEvent) => void): () => void {
    return this.eventRouter.subscribe(sessionId, cb);
  }

  private emitLocal(sessionId: string, event: EngineEvent): void {
    this.eventRouter.emitLocal(sessionId, event);
  }

  /** 本回合正文重置点（turnText/fallback/计划文档一并清）。 */
  private resetTurnText(sessionId: string, opts?: { keepPlanDoc?: boolean }): void {
    this.eventRouter.resetTurnText(sessionId, opts);
  }

  private trackTurnText(sessionId: string, event: EngineEvent): void {
    this.eventRouter.trackTurnText(sessionId, event);
  }

  /** 最新一个回合的助手正文（赛马角色间产物交接用）。 */
  transcript(sessionId: string): string {
    return this.persistenceCoordinator.transcript(sessionId);
  }

  /** 会话实时运行摘要（优先内存 liveSnippets，回退到最近 assistant 文本消息）。 */
  getLiveSnippet(sessionId: string): string | undefined {
    return this.persistenceCoordinator.getLiveSnippet(sessionId);
  }

  /** 监听会话实时输出变动（萌宠等气泡订阅）。 */
  onLiveActivity(listener: (sessionId: string, snippet: string) => void): () => void {
    return this.persistenceCoordinator.onLiveActivity(listener);
  }

  private emitLiveSnippet(sessionId: string, snippet: string): void {
    this.persistenceCoordinator.emitLiveSnippet(sessionId, snippet);
  }

  /** 赛马交接/计时用的引擎身份（引擎 id + 引擎侧会话 id）；会话不存在 → undefined。 */
  engineRef(sessionId: string): { engine: EngineId; engineSessionId?: string } | undefined {
    const m = this.sessions.get(sessionId)?.meta;
    return m ? { engine: m.engine, engineSessionId: m.engineSessionId } : undefined;
  }

  adapterEpochOf(sessionId: string): number {
    return this.sessions.get(sessionId)?.adapterEpoch ?? 0;
  }

  turnSettlementProfileFor(sessionId: string, engineVersion?: string): TurnSettlementKernelProfile | undefined {
    const s = this.sessions.get(sessionId);
    return s ? resolvePluginProtocolProfile(s.meta.engine, engineVersion)?.turnSettlement : undefined;
  }

  /** 赛马费用估算用的会话模型名（用户选择值，可能为 claude 别名槽位，
   *  调用方须经 SessionManager.normalizeModelName 归一）；会话不存在 → undefined。 */
  sessionModelOf(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.meta.modelId;
  }

  /** Builder 改动的文本摘要（供审计角色对照 diff）；无改动返回空串， 占位文案由调用方（auditPrompt）决定。 */
  async changesDigest(sessionId: string): Promise<string> {
    return this.lifecycleOpsCoordinator.changesDigest(sessionId);
  }

  /** 汇总历任 Builder 会话的改动摘要（换执行者复审时保留前任改动）。 */
  async changesDigestMany(sessionIds: readonly string[]): Promise<string> {
    return this.lifecycleOpsCoordinator.changesDigestMany(sessionIds);
  }

  private require(sessionId: string): LiveSession {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`unknown session: ${sessionId}`);
    return s;
  }

  /** 刷新该会话自身的 updatedAt 后落盘（排序期家族冒泡由 computeFamilyTimestamps 承载）。 */
  private touch(meta: SessionMeta): void {
    meta.updatedAt = this.nowMs();
    this.persistMetas();
  }

  /** 纯聊天会话的 scratch 目录根（应用自管，非用户工作区）。 */
  scratchRoot(): string {
    return this.runtimeLifecycle.scratchRoot();
  }

  /** 会话删除时清理其自管产物（仅 `delete()` 调用；**不可**挂 `close()`） */
  private removeSessionArtifacts(meta: SessionMeta): void {
    this.persistenceCoordinator.removeSessionArtifacts(meta);
  }

  scratchDirOf(id: string): string {
    return this.runtimeLifecycle.scratchDirOf(id);
  }

  private makeScratchDir(id: string): string {
    return this.runtimeLifecycle.makeScratchDir(id);
  }

  private get metaFile(): string {
    return join(this.userDataDir, 'sessions.json');
  }

  /** sessions.json 防抖 + 异步原子写：状态变更频繁但无需每次同步阻塞
   *  事件循环；退出时由 disposeAll 强制 flush。 */
  private persistMetas(): void {
    if (this.persistMetasTimer) return;
    this.persistMetasTimer = setTimeout(() => {
      this.persistMetasTimer = null;
      void this.persistMetasNow();
    }, 200);
  }

  persistMetasNow(): Promise<void> {
    if (this.persistMetasTimer) {
      clearTimeout(this.persistMetasTimer);
      this.persistMetasTimer = null;
    }
    const file = this.metaFile;
    const run = (): Promise<void> =>
      writeSessionsAtomically(file, this.list(), this.persistenceCoordinator.contextSeedStore);
    const next = this.metaWriteChain.then(run, run);
    this.metaWriteChain = next;
    next.finally(() => this.emitMetasChanged()).catch(() => {});
    return next;
  }

  /** 严格同步写盘：复用 `metaWriteChain` 串行队列并在写入失败时原样抛出，供事务提交方回滚。 */
  persistMetasOrThrow(): Promise<void> {
    if (this.persistMetasTimer) {
      clearTimeout(this.persistMetasTimer);
      this.persistMetasTimer = null;
    }
    const file = this.metaFile;
    const run = (): Promise<void> =>
      writeSessionsAtomicallyStrict(file, this.list(), this.persistenceCoordinator.contextSeedStore);
    const next = this.metaWriteChain.then(run, run);
    this.metaWriteChain = next.catch(() => undefined);
    next.then(() => this.emitMetasChanged()).catch(() => undefined);
    return next;
  }

  private adapterEpochFor(s: LiveSession): number {
    return s.adapterEpoch ?? 0;
  }

  private knownModelsFor(sessionId: string): { current: string; available: string[] } | undefined {
    return this.runtimeSnaps.get(sessionId)?.models;
  }

  private get lifecycleResetHost() {
    const sm = this;
    return {
      ...sm.smState,
      turnInvariants: sm.turnInvariants,
      turnClock: sm.turnClock,
      eventRouter: sm.eventRouter,
      flightRecorder: sm.flightRecorder,
      changes: sm.changes,
      discardOpenPendingTurn: (sessionId: string) => sm.changes.discardOpenPendingTurn(sessionId),
      persistenceCoordinator: sm.persistenceCoordinator,
      usageLedgerCoordinator: sm.usageLedgerCoordinator,
      usageAsyncCoordinator: sm.usageAsyncCoordinator,
      steerEcho: sm.steerEcho,
      queueCoordinator: sm.queueCoordinator,
      outbox: sm.outbox,
      commandCausality: sm.commandCausality,
      removeSessionArtifacts: (meta: SessionMeta) => sm.removeSessionArtifacts(meta),
      dropTowerSnapshot: (sessionId: string) => sm.dropTowerSnapshot(sessionId),
      dropSwarmSnapshot: (sessionId: string) => sm.swarmCoordinator.drop(sessionId),
      clearSwarm: () => sm.swarmCoordinator.clearAll(),
      getIdleAdapterSweep: () => sm.idleAdapterSweep,
      setIdleAdapterSweep: (timer: ReturnType<typeof setInterval> | null) => { sm.idleAdapterSweep = timer; },
      getUsageCheckpointSweep: () => sm.usageCheckpointSweep,
      setUsageCheckpointSweep: (timer: ReturnType<typeof setInterval> | null) => { sm.usageCheckpointSweep = timer; },
      getPersistMetasTimer: () => sm.persistMetasTimer,
      setPersistMetasTimer: (timer: ReturnType<typeof setTimeout> | null) => { sm.persistMetasTimer = timer; },
    };
  }

  private clearBgNoticeTimers(sessionId?: string): void {
    clearBgNoticeTimerEntries(this.bgNoticeBuf, sessionId);
  }

  private clearDeferredRealizeTimers(sessionId?: string): void {
    clearDeferredRealizeTimerEntries(this.deferredRealizeTimers, sessionId);
  }

  private forgetSessionRuntimeStateOnClose(sessionId: string): void {
    this.eventRouter.disposeSessionResources(sessionId);
    resetSessionCloseState(this.lifecycleResetHost, sessionId);
  }

  private onSessionDeletedState(sessionId: string, deletedMeta: SessionMeta): void {
    this.sharedMcpRouter?.forgetDirectSession(sessionId);
    this.eventRouter.disposeSessionResources(sessionId);
    if (this.desktopActiveSessionId === sessionId) this.desktopActiveSessionId = undefined;
    resetSessionDeleteState(this.lifecycleResetHost, sessionId, deletedMeta);
    this.runtimeWireRecorders.delete(sessionId);
    this.worktreeCoordinator.invalidatePendingSummaryCache();
    this.eventRouter.domainEvents.emitSessionDeleted(sessionId);
  }

  private clearBackgroundTimers(): void {
    clearManagerBackgroundTimers(this.lifecycleResetHost);
  }


  private loadPersistedMetas(): void {
    this.persistenceCoordinator.loadPersistedMetas(this.metaFile);
    const liveIds = new Set(this.sessions.keys());
    this.messageMetaIndex.pruneOrphans(liveIds);
    void this.messageStore.sweepStaleUndoBackupsAsync(liveIds).catch(() => undefined);
  }
}
