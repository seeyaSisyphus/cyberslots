import { mkdirSync } from 'node:fs';
import { mkdir as mkdirAsync } from 'node:fs/promises';
import { join } from 'node:path';

import { isCustomAcpEngine } from '@shared/engines';
import {
  assertCustomAcpReadyForRuntime,
  canWarmUpCustomAcp,
  ensureSessionStartTrust,
  isLiveNonResumableCustomAcp,
} from './sessionCustomAcpGuards';
import { projectBackgroundActivity } from '@shared/backgroundTask';
import { projectSessionCapabilities } from '@shared/engineCapabilities';
import { redactErrorRaw } from '@shared/errorDetail';
import { keepsAdapterResident } from '@shared/interactionPolicy';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import {
  antigravityAccountPoolSupported,
  formatAntigravityAccountLabel,
  isAntigravityAccountSlot,
  type AntigravityAccountSlotId,
} from '@shared/antigravity';
import { isKnownEngineId, type AppSettings, type EngineEvent, type EngineId, type GoalInfo, type SessionMeta, type SessionWorktree, type UnifiedMessage } from '@shared/types';
import { isUsageSeedScanCandidate } from '@shared/usageSeed';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import type { UsageLedger } from '../../usage/usageLedger';
import { workspacePathKey } from '../../workspace/workspacePaths';
import {
  isAntigravityModelUnavailableError,
  type SessionAccountRecovery,
} from '../engineAccountRecovery';
import {
  antigravityCatalogKeyForSlot,
  antigravityCatalogViews,
  assertAntigravityPreStartSlotValid,
  assertAntigravitySlotValidForHandover,
  cachedAntigravityVersion,
  commitBuiltAdapterAntigravityMeta,
  formatAntigravityInvalidatedMigrationNotice,
  formatAntigravityPreStartMigrationNotice,
  isAntigravitySessionMigrationAborted,
  isAntigravitySlotValidForCommit,
  pickAntigravityFallbackModel,
  resolveAntigravitySlotModelFallback,
  tryActivateAntigravitySlot,
  type AntigravitySlotModelFallback,
} from '../engineCatalogFacade';
import { asContextWindowAware, asStandbyPoolDetachable, type FacetedEngineAdapter } from '../EngineAdapter';
import { auditAdapterCapabilities } from '../engineCapabilityAudit';
import { attributeStartupError } from '../engineError';
import { hasUnsettledToolCards } from '../historyRecovery';
import { evaluateHostControlCommand } from '../ir';
import { buildHostControlState, formatHostControlStartRejection } from './hostControlState';
import type { RetryChain } from '../lifecycle/retryChain';
import type { MessageStartupFacts, MessageStore } from '../messageStore';
import { isModelNotFoundError, isStartupModelUnavailableError, pickReplacementModel } from '../modelHeal';
import { CWD_BOUND_SESSION_ENGINES, cwdBoundResumeBlocked } from '../sessionCwdBinding';
import { emitRehomeOutcome, hasConversationalHistory, type CwdRehomeHost } from '../sessionRehome';
import type { TurnInvariantMonitor } from '../turnInvariantMonitor';
import type { SeedStats } from '../historySeed';
import type { SeedHistoryForOptions, SeedHistoryForResult } from './sessionSwitchCoordinator';
import { attestReadOnlyAndAnnounce, ensureWorktreeAliveForSession } from './sessionAccessGuard';
import { resetTurnTransientState } from './sessionLifecycleReset';
import type { TurnErrorEntry } from './sessionTypes';
import type { TurnClock } from './turnClock';
import type { SteerEchoTracker } from './steerEchoTracker';
import { BackgroundLivenessReconciler } from './backgroundLivenessReconciler';
import {
  SessionHandshakeMachine,
  type RuntimeCurrencyContext,
  type SessionHandshakeSnapshot,
} from './sessionHandshakeMachine';
import { pruneTurnSlotsBeforeEpoch, type InFlightTurnStore } from './inFlightTurnTracker';
import {
  buildRuntimeReadyLogPayload,
  canSuspendAdapterCore,
  captureStartEnqueueSnapshot,
  isStartEnqueueStillCurrent,
  isWarmUpBlockedByModelFailures,
  SessionStartGate,
  selectIdleAdaptersForAntigravitySlot,
  selectIdleAdaptersToSuspend,
  shouldDetachStandbyOnPressure,
  shouldEvictOnSuspend,
  type StartEnqueueSnapshot,
} from './sessionStartGate';
import {
  ADAPTER_DISPOSE_WAIT_MS,
  assertSpawnCwd,
  type EngineHandoverReceipt,
  type LiveSession,
  WorkspaceMissingError,
} from './sessionTypes';

export interface RuntimeLifecycleHost {
  readonly sessions: Map<string, LiveSession>;
  readonly settings: { get: () => Pick<AppSettings, 'workspaceAutoTrust' | 'engineDefaults'> & { antigravityCliPath?: string } };
  readonly userDataDir: string;
  readonly messageStore: Pick<MessageStore, 'readStartupFactsAsync' | 'isResident' | 'evict' | 'flushAll' | 'flush'>;
  readonly turnInvariants: Pick<TurnInvariantMonitor, 'reset' | 'forget'> &
    Partial<Pick<TurnInvariantMonitor, 'evaluateSilentFinalize'>>;
  readonly agyRecovery: Pick<SessionAccountRecovery, 'pending' | 'dispose'> &
    Partial<
      Pick<
        SessionAccountRecovery,
        | 'hasSlot'
        | 'isLoggedOut'
        | 'isSlotUsable'
        | 'isAutoSwitchExcluded'
        | 'hasRestrictedSlot'
        | 'pickBalancedSlot'
        | 'pickUsableSlot'
        | 'autoSwitchEnabled'
        | 'failoverModelUnavailableSlot'
        | 'isSlotModelUnavailable'
        | 'clampEffortForSlot'
        | 'pickRehomeSlotForModel'
        | 'slotEmail'
        | 'runManualHandover'
        | 'isHandovering'
      >
    >;
  readonly turnClock: Pick<TurnClock, 'forgetSession' | 'clearAll'>;
  readonly steerEcho: Pick<SteerEchoTracker, 'hasPending'>;
  readonly usageLedger: Pick<UsageLedger, 'flush'>;
  readonly usageRollbackLedger: Pick<UsageLedger, 'flush'>;
  readonly usageCheckpointLedger: Pick<UsageLedger, 'flush'>;
  readonly closingSessions: Set<string>;
  readonly undoingSessions: Set<string>;
  readonly compactingSessions?: Set<string>;
  readonly worktreeOpsBusy?: ReadonlySet<string>;
  readonly seedInflight?: { has(id: string): boolean };
  turnRetryOf?: (sessionId: string) => unknown;
  readonly adapterDisposals: Map<string, Promise<void>>;
  readonly turnIdBase: Map<string, number>;
  readonly lastUsageSnapshot: Map<string, { used: number; size: number }>;
  readonly inFlightTurn: InFlightTurnStore;
  readonly turnOpen: Set<string>;
  readonly turnFresh: Set<string>;
  readonly liveSnippets: Map<string, string>;
  readonly turnError: Map<string, TurnErrorEntry>;
  readonly userStopPending: Set<string>;
  readonly userStopPendingOpenTurn?: Set<string>;
  readonly retryChains: Map<string, RetryChain>;
  readonly retryPromptMarkers: Map<string, string>;
  readonly handoverReceipts: Map<string, EngineHandoverReceipt>;
  readonly goalStatus: Map<string, GoalInfo['status']>;
  readonly runtimeWireRecorders: Map<string, unknown>;
  /** 适配器换代/销毁时推进直连 MCP 会话代次水位并吊销旧代租约（0 分支必选回调）。 */
  onAdapterEpochBumped: (sessionId: string, nextEpoch: number) => void;
  isShuttingDown: () => boolean;
  setShuttingDown: (value: boolean) => void;
  isDesktopActiveSession?: (sessionId: string) => boolean;
  disposeStandbyPools?: () => Promise<void>;
  isDispatching: (sessionId: string) => boolean;
  hasPendingDispatchAbort: (sessionId: string) => boolean;
  hasPendingWork?: (sessionId: string, ignoreIdleAdapter?: boolean, ignoreStarting?: boolean) => boolean;
  require: (sessionId: string) => LiveSession;
  ensureRuntime: (s: LiveSession, opts?: { unattendedAuto?: boolean }) => Promise<void>;
  startRuntime: (s: LiveSession, opts?: { unattendedAuto?: boolean }) => Promise<void>;
  buildAdapter: (
    meta: SessionMeta,
    resumeSessionId: string | undefined,
    startupFacts: MessageStartupFacts | undefined,
    adapterEpoch: number,
  ) => Promise<FacetedEngineAdapter>;
  injectPendingNativeHandover: (s: LiveSession, adapter: FacetedEngineAdapter) => Promise<void>;
  seedHistoryFor: (
    sessionId: string,
    opts?: SeedHistoryForOptions,
  ) => Promise<SeedHistoryForResult>;
  rehomeHost: () => CwdRehomeHost;
  announceSeedDowngrade: (
    sessionId: string,
    engine: EngineId,
    stats: SeedStats | undefined,
    budget: number,
  ) => Promise<void>;
  seedUsageOnStart: (s: LiveSession, startupFacts?: MessageStartupFacts) => Promise<void>;
  sweepIdleAdapters: () => void;
  sessionMaxTurnId: (sessionId: string, startupFacts?: MessageStartupFacts) => number;
  flushBackgroundUsage: (sessionId: string, adapter?: FacetedEngineAdapter) => void;
  checkpointInFlightUsage: (sessionId: string, adapter?: FacetedEngineAdapter) => void;
  checkpointAllInFlight: () => void;
  flushBatch: () => void;
  persistMetas: () => void;
  persistMetasNow: () => Promise<void>;
  notifyMetasChanged?: () => void;
  persistUsageRowCacheNow: () => Promise<void>;
  clearBackgroundTimers: () => void;
  disposeAccountPool: () => Promise<void>;
  setActiveAccountSlot: (slot: AntigravityAccountSlotId) => void;
  appendSystemText?: (sessionId: string, text: string) => Promise<void>;
  cancel?: (sessionId: string) => Promise<unknown>;
  bumpOrderingEpoch: (sessionId: string) => void;
  hasPendingSteer: (sessionId: string) => boolean;
  clearTurnOrdering?: () => void;
  resetEngineBgTasks: (s: LiveSession) => void;
  close: (sessionId: string) => Promise<void>;
  getMessages: (sessionId: string) => UnifiedMessage[];
  forward: (sessionId: string, event: EngineEvent) => void;
  onEngineEvent: (sessionId: string, event: EngineEvent, adapterEpoch: number) => void;
  adapterEpochFor: (s: LiveSession) => number;
  resetModelFailureLimitFor?: (s: LiveSession) => void;
  clearSessionRuntimeModels?: (sessionId: string) => void;
  hasActiveSwarm?: (sessionId: string) => boolean;
  refreshSwarmSnapshot?: (sessionId: string) => Promise<unknown>;
  onRuntimeIdle?: (sessionId: string) => void;
  onStartingSettled?: (sessionId: string) => void;
  onBackgroundCleared?: (sessionId: string) => void;
  readonly worktree: {
    ensureAlive: (wt: SessionWorktree) => Promise<void>;
    markOwnership: (wt: SessionWorktree, owner: { sessionId: string; engine: EngineId }) => Promise<void>;
  };
  readonly trust: {
    isTrusted: (engine: EngineId, cwd: string, profileId?: string) => Promise<{ trusted: boolean }>;
    confirm: (engine: EngineId, cwd: string, profileId?: string) => Promise<unknown>;
  };
  createUntrustedWorkspaceError: (engine: EngineId, cwd: string, profileId?: string) => Error;
  isMissingResumeTarget: (engine: EngineId, engineSessionId: string, cwd?: string) => boolean;
  matchesLiveSessionRef: (engine: EngineId, cwd: string, priorId: string, newId: string) => boolean;
  supportsModelNotFoundHeal: (engine: EngineId) => boolean;
  refreshOmpCatalog: () => Promise<{ models?: Array<{ slug: string }> } | null | undefined>;
}

export type WarmUpOutcome = 'already-resident' | 'started' | 'skipped' | 'failed';

export interface StartRuntimeOuterTiming {
  readonly outerStartTs: number;
  readonly preflightMs: number;
  readonly queueMs: number;
  readonly gapMs: number;
}

/** 引擎运行时生命周期：懒唤醒、按引擎分档并发/节流启动、模型自愈、按成本空闲挂起与优雅退出。 */
export class SessionRuntimeLifecycle {
  private static readonly SPAWN_MIN_GAP_MS = 800;
  private readonly MAX_CONCURRENT_SPAWNS = 2;
  private readonly MAX_CONCURRENT_LIGHT_STARTS = 6;
  private readonly MAX_RESIDENT_ADAPTERS = 6;
  private readonly MAX_RESIDENT_SHARED_HOST_ADAPTERS = 16;
  private readonly startGate = new SessionStartGate(this.MAX_CONCURRENT_SPAWNS, this.MAX_CONCURRENT_LIGHT_STARTS);
  private lastSpawnAt = 0;
  private readonly bgReconciler = new BackgroundLivenessReconciler();
  private readonly handshakes = new SessionHandshakeMachine();
  /** 本次在途启动共享的可变无人值守上下文：后到汇合进 `s.starting` 的定时 Cron 可实时升级标记，启动收尾即清除。 */
  private readonly activeStarts = new Map<string, { unattendedAuto?: boolean }>();

  constructor(private readonly host: RuntimeLifecycleHost) {}

  handshakeState(sessionId: string): SessionHandshakeSnapshot {
    return this.handshakes.stateOf(sessionId);
  }

  isHandovering(sessionId: string): boolean {
    return this.handshakes.isHandovering(sessionId);
  }

  serializeProviderHandover<T>(
    sessionId: string,
    s: LiveSession,
    task: () => Promise<T>,
  ): Promise<T> {
    return this.handshakes.serializeHandover(
      sessionId,
      'provider',
      s.meta.engine,
      task,
      { gen: s.runtimeGen, epoch: s.adapterEpoch },
    );
  }

  private currencyContext(s: LiveSession): RuntimeCurrencyContext {
    return {
      liveInMap: this.host.sessions.get(s.meta.id),
      session: s,
      closing: this.host.closingSessions.has(s.meta.id),
      undoing: this.host.undoingSessions.has(s.meta.id),
      shuttingDown: this.host.isShuttingDown(),
    };
  }

  noteAdapterUse(s: LiveSession): void {
    s.adapterLastUsedAt = Date.now();
  }

  trackStarting(s: LiveSession, p: Promise<void>): Promise<void> {
    const tracked = p.finally(() => {
      if (s.starting === tracked) {
        s.starting = undefined;
        if (s.meta.status === 'idle') {
          this.host.onRuntimeIdle?.(s.meta.id);
        }
        this.host.onStartingSettled?.(s.meta.id);
      }
    });
    s.starting = tracked;
    return tracked;
  }

  async ensureRuntime(s: LiveSession, opts?: { unattendedAuto?: boolean }): Promise<void> {
    this.noteAdapterUse(s);
    if (this.host.isShuttingDown()) {
      throw new Error(L('应用正在退出，引擎已停止', 'The app is shutting down — the engine has stopped'));
    }
    if (this.host.closingSessions.has(s.meta.id)) {
      throw new Error(L('会话正在关闭，请稍后重试', 'Session is closing — try again shortly'));
    }
    if (this.host.undoingSessions.has(s.meta.id)) {
      throw new Error(L('会话正在回退，请稍后重试', 'Session is rolling back — try again shortly'));
    }
    const genAtAwait = s.runtimeGen ?? 0;
    let awaitedStarting = false;
    if (s.starting) {
      if (opts?.unattendedAuto !== undefined) {
        const active = this.activeStarts.get(s.meta.id);
        if (active) {
          if (opts.unattendedAuto === true) active.unattendedAuto = true;
          else if (active.unattendedAuto === undefined) active.unattendedAuto = false;
        }
      }
      awaitedStarting = true;
      try {
        await s.starting;
      } catch (err) {
        if (
          (s.runtimeGen ?? 0) !== genAtAwait ||
          s.closedByUser ||
          this.host.isShuttingDown() ||
          this.host.closingSessions.has(s.meta.id)
        ) {
          return;
        }
        throw err;
      }
    }
    if (
      awaitedStarting &&
      (
        (s.runtimeGen ?? 0) !== genAtAwait ||
        s.closedByUser ||
        this.host.isShuttingDown() ||
        this.host.closingSessions.has(s.meta.id)
      )
    ) {
      return;
    }
    if (s.adapter) return;
    await this.trackStarting(s, this.host.startRuntime(s, opts));
  }

  async warmUpDetailed(sessionId: string): Promise<WarmUpOutcome> {
    await this.host.agyRecovery.pending(sessionId);
    const s = this.host.sessions.get(sessionId);
    if (!s || !isKnownEngineId(s.meta.engine)) return 'skipped';
    if (s.adapter) return 'already-resident';
    if (isCustomAcpEngine(s.meta.engine)) {
      const genAtCheck = s.runtimeGen ?? 0;
      const profileAtCheck = s.meta.customAcpEngineId;
      const allowed = await canWarmUpCustomAcp(s.meta, {
        isScratchChatDir: this.isScratchChatDir(s.meta),
        isTrusted: (eng, cwd, pid) => this.host.trust.isTrusted(eng, cwd, pid),
      });
      if (!allowed) return 'skipped';
      const latest = this.host.sessions.get(sessionId);
      if (
        !latest ||
        latest !== s ||
        (latest.runtimeGen ?? 0) !== genAtCheck ||
        !isCustomAcpEngine(latest.meta.engine) ||
        latest.meta.customAcpEngineId !== profileAtCheck
      ) {
        return 'skipped';
      }
      if (latest.adapter) return 'already-resident';
    }
    if (isWarmUpBlockedByModelFailures(s, this.host.supportsModelNotFoundHeal(s.meta.engine))) {
      return 'skipped';
    }
    try {
      await this.host.ensureRuntime(s);
      return s.adapter ? 'started' : 'skipped';
    } catch {
      return 'failed';
    }
  }

  async warmUp(sessionId: string): Promise<void> {
    await this.warmUpDetailed(sessionId);
  }

  private assertStartRuntimeAllowed(s: LiveSession): void {
    if (this.host.isShuttingDown()) {
      throw new Error(L('应用正在退出，引擎已停止', 'The app is shutting down — the engine has stopped'));
    }
    const state = buildHostControlState({
      status: s.meta.status,
      closing: this.host.closingSessions.has(s.meta.id),
      undoing: this.host.undoingSessions.has(s.meta.id),
      compacting: this.host.compactingSessions?.has(s.meta.id),
      dispatching: this.host.isDispatching(s.meta.id),
      worktreeBusy: false,
      archived: s.meta.archived,
      locked: s.meta.locked,
      cancelling: false,
      raceWriteLocked: false,
      handoffTakingOver: false,
    });
    const decision = evaluateHostControlCommand(state, 'startRuntime');
    if (!decision.allowed) {
      throw new Error(formatHostControlStartRejection(decision.reason));
    }
  }

  private startEnqueueCurrent(s: LiveSession, snapshot: StartEnqueueSnapshot): boolean {
    return isStartEnqueueStillCurrent({
      session: s,
      currentSession: this.host.sessions.get(s.meta.id),
      isShuttingDown: this.host.isShuttingDown(),
      isClosing: this.host.closingSessions.has(s.meta.id),
      snapshot,
    });
  }

  async startRuntime(s: LiveSession, opts?: { unattendedAuto?: boolean }): Promise<void> {
    this.assertStartRuntimeAllowed(s);
    if (!isKnownEngineId(s.meta.engine)) {
      throw new Error(
        L(
          `引擎 "${s.meta.engine}" 已退役或不可用，历史记录保持只读；可切引擎或分支后继续`,
          `Engine "${s.meta.engine}" is retired or unavailable; history remains read-only — switch or fork to continue`,
        ),
      );
    }
    assertCustomAcpReadyForRuntime(s.meta, Boolean(s.adapter));
    const startTs = Date.now();
    // 在任何 await / 排队之前捕获代际与关闭态边界，防等待 StartGate 期间会话被 close 后仍把旧启动拉起。
    const enqueueSnapshot = captureStartEnqueueSnapshot(s);
    this.noteAdapterUse(s);
    const startCtx: { unattendedAuto?: boolean } =
      opts?.unattendedAuto !== undefined ? { unattendedAuto: opts.unattendedAuto } : {};
    this.activeStarts.set(s.meta.id, startCtx);
    try {
      if (s.meta.worktree) {
        const wt = s.meta.worktree;
        await ensureWorktreeAliveForSession(s.meta, this.host.worktree, wt, (err) => {
          log.warn('worktree', 'ownership re-mark failed', { sessionId: s.meta.id }, err instanceof Error ? err : undefined);
        });
      }
      try {
        await this.ensureWorkspaceDirReady(s.meta);
      } catch (err) {
        this.host.flushBackgroundUsage(s.meta.id, s.adapter);
        this.detachAdapter(s);
        if (this.host.sessions.get(s.meta.id) === s && !this.host.undoingSessions.has(s.meta.id)) {
          this.reportRuntimeStartFailure(s.meta, Date.now() - startTs, err, 'preflight');
        }
        throw err;
      }
      await ensureSessionStartTrust({
        meta: s.meta,
        isScratchChatDir: this.isScratchChatDir(s.meta),
        workspaceAutoTrust: this.host.settings.get().workspaceAutoTrust,
        isTrusted: (eng, cwd, pid) => this.host.trust.isTrusted(eng, cwd, pid),
        confirm: (eng, cwd, pid) => this.host.trust.confirm(eng, cwd, pid),
        createUntrustedError: (eng, cwd, pid) => this.host.createUntrustedWorkspaceError(eng, cwd, pid),
      });
      if (!this.startEnqueueCurrent(s, enqueueSnapshot)) {
        log.info('session', 'engine runtime start cancelled during preflight', {
          sessionId: s.meta.id,
          engine: s.meta.engine,
        });
        return;
      }
      const preflightMs = Date.now() - startTs;
      const permit = await this.startGate.acquire({
        engine: s.meta.engine,
        minHeavyGapMs: SessionRuntimeLifecycle.SPAWN_MIN_GAP_MS,
        getLastHeavySpawnAt: () => this.lastSpawnAt,
        setLastHeavySpawnAt: (ts) => {
          this.lastSpawnAt = ts;
        },
      });
      try {
        if (!this.startEnqueueCurrent(s, enqueueSnapshot)) {
          log.info('session', 'engine runtime start cancelled while queued', {
            sessionId: s.meta.id,
            engine: s.meta.engine,
            queueMs: permit.queueMs,
            gapMs: permit.gapMs,
          });
          return;
        }
        await this.startRuntimeInner(s, 1, 2, 2, startCtx, {
          outerStartTs: startTs,
          preflightMs,
          queueMs: permit.queueMs,
          gapMs: permit.gapMs,
        });
      } finally {
        permit.release();
      }
    } finally {
      if (this.activeStarts.get(s.meta.id) === startCtx) {
        this.activeStarts.delete(s.meta.id);
      }
    }
  }

  async startRuntimeInner(
    s: LiveSession,
    healBudget = 1,
    agySwitchBudget = 2,
    desiredSwitchBudget = 2,
    opts?: { unattendedAuto?: boolean },
    outerTiming?: StartRuntimeOuterTiming,
  ): Promise<void> {
    this.assertStartRuntimeAllowed(s);
    if (s.desiredModel && s.desiredModel !== s.meta.modelId && desiredSwitchBudget > 0) {
      s.meta.modelId = s.desiredModel;
      s.modelFailureCount?.delete(s.meta.modelId);
    }
    let activeModel = s.meta.modelId;
    s.closedByUser = false;
    const wasResume = !!s.meta.engineSessionId;
    const priorEngineSessionId = s.meta.engineSessionId;
    const wasCwdRehome = cwdBoundResumeBlocked(s.meta, priorEngineSessionId);
    const startTs = Date.now();
    const genAtStart = s.runtimeGen ?? 0;
    const epochAtStart = s.adapterEpoch ?? 0;

    if (this.host.supportsModelNotFoundHeal(s.meta.engine) && s.modelFailureCount && s.meta.modelId) {
      const failureCount = s.modelFailureCount.get(s.meta.modelId) ?? 0;
      if (failureCount >= 2) {
        log.warn('session', 'spawn skipped: model consecutive heal failures reached limit', {
          sessionId: s.meta.id,
          engine: s.meta.engine,
          model: s.meta.modelId,
          count: failureCount,
        });
        throw new Error(`Model ${s.meta.modelId} exceeded consecutive heal failure limit (${failureCount})`);
      }
    }
    let adapter: FacetedEngineAdapter | undefined;
    s.readOnlyAttested = false;
    s.readOnlyDrift = undefined;
    try {
      await this.awaitAdapterDisposal(s.meta.id);
      await this.reconcileAntigravitySlotBeforeStart(s, genAtStart, epochAtStart);
      if (!this.runtimeStartStillCurrent(s, genAtStart, epochAtStart)) return;
      if (s.desiredModel && s.desiredModel !== s.meta.modelId && desiredSwitchBudget > 0) {
        s.meta.modelId = s.desiredModel;
        s.modelFailureCount?.delete(s.meta.modelId);
      }
      activeModel = s.meta.modelId;
      if (
        s.meta.engineSessionId &&
        !s.meta.forkPendingFromId &&
        !s.meta.nativeHandoverPending &&
        this.host.isMissingResumeTarget(s.meta.engine, s.meta.engineSessionId, s.meta.cwd)
      ) {
        log.warn('session', 'resume target transcript missing — starting fresh with seeded history', {
          sessionId: s.meta.id,
          staleEngineSessionId: s.meta.engineSessionId,
        });
        s.meta.engineSessionId = undefined;
      }
      const tFacts = Date.now();
      const startupFacts = await this.host.messageStore.readStartupFactsAsync(
        s.meta.id,
        (candidate) => isUsageSeedScanCandidate(candidate, s.meta.contextWindow),
      );
      const startupFactsMs = Date.now() - tFacts;
      const prevAgySlot = s.meta.antigravityAccountSlot;
      const prevEffort = s.meta.effort;
      const buildMeta: SessionMeta = { ...s.meta };
      const tBuild = Date.now();
      adapter = await this.host.buildAdapter(buildMeta, buildMeta.engineSessionId, startupFacts, epochAtStart);
      const buildMs = Date.now() - tBuild;
      if (!this.runtimeStartStillCurrent(s, genAtStart, epochAtStart)) {
        log.info('session', 'engine runtime start raced reset, disposing', {
          sessionId: s.meta.id,
          engine: s.meta.engine,
        });
        await adapter.dispose().catch(() => undefined);
        return;
      }
      const resolvedAgyPatch = commitBuiltAdapterAntigravityMeta(
        s.meta,
        buildMeta,
        prevAgySlot,
        prevEffort,
        (slot, modelId, effort) => this.clampMetaEffortForSlot(slot, modelId, effort),
      );
      s.adapter = adapter;
      this.host.turnIdBase.set(s.meta.id, this.host.sessionMaxTurnId(s.meta.id, startupFacts));
      const knownWindow = this.host.lastUsageSnapshot.get(s.meta.id)?.size || s.meta.contextWindow;
      if (knownWindow && knownWindow > 0) asContextWindowAware(adapter)?.setContextWindow(knownWindow);
      s.meta.capabilities = projectSessionCapabilities(s.meta.engine, (member) =>
        Boolean(Reflect.get(adapter as object, member)),
      );
      auditAdapterCapabilities(s.meta.engine, adapter);
      s.meta.status = 'starting';
      this.host.persistMetas();
      this.host.forward(s.meta.id, { type: 'session.status', status: 'starting' });
      this.host.forward(s.meta.id, {
        type: 'session.meta',
        patch: {
          capabilities: s.meta.capabilities,
          ...resolvedAgyPatch,
        },
      });

      if (!s.modelFailureCount) {
        s.modelFailureCount = new Map<string, number>();
      }

      this.handshakes.beginStartup(s, genAtStart, epochAtStart);
      let engineSessionId: string | undefined;
      let pendingModelsUpdate: Extract<EngineEvent, { type: 'models.update' }> | undefined;
      let pendingThinkingUpdate: Extract<EngineEvent, { type: 'thinking.update' }> | undefined;
      const tAdapterStart = Date.now();
      let adapterStartMs = 0;
      try {
        ({ engineSessionId } = await adapter.start());
        adapterStartMs = Date.now() - tAdapterStart;
        await attestReadOnlyAndAnnounce(s, wasResume ? 'restore' : 'start', (id, ev) => this.host.forward(id, ev));
      } finally {
        const flushed = this.handshakes.takeStartupBuffers(s, epochAtStart);
        pendingModelsUpdate = flushed.modelsUpdate;
        pendingThinkingUpdate = flushed.thinkingUpdate;
      }
      if (!this.runtimeStartStillCurrent(s, genAtStart, epochAtStart, adapter)) {
        log.info('session', 'engine runtime start raced close, disposing', { sessionId: s.meta.id, engine: s.meta.engine });
        this.handshakes.markClosed(s.meta.id, s);
        if (s.adapter === adapter) this.detachAdapter(s);
        await adapter.dispose().catch(() => undefined);
        return;
      }
      if (pendingModelsUpdate) {
        this.host.onEngineEvent(s.meta.id, pendingModelsUpdate, epochAtStart);
      }
      if (pendingThinkingUpdate) {
        this.host.onEngineEvent(s.meta.id, pendingThinkingUpdate, epochAtStart);
      }
      s.meta.engineSessionId = engineSessionId || undefined;
      s.meta.towerRetainFromEngineSessionId = undefined;
      if (engineSessionId !== priorEngineSessionId) {
        this.host.forward(s.meta.id, {
          type: 'session.meta',
          patch: { engineSessionId: engineSessionId ?? '' },
        });
        void this.host.refreshSwarmSnapshot?.(s.meta.id);
      }
      const forkTakeover = Boolean(s.meta.forkPendingFromId || s.meta.nativeHandoverPending);
      if (s.meta.forkPendingFromId) {
        s.meta.forkPendingFromId = undefined;
        s.meta.forkPendingLastTurnId = undefined;
      }
      if (CWD_BOUND_SESSION_ENGINES.has(s.meta.engine)) s.meta.engineSessionCwd = s.meta.cwd;
      await this.host.injectPendingNativeHandover(s, adapter);
      if (forkTakeover) {
        await attestReadOnlyAndAnnounce(s, 'fork-takeover', (id, ev) => this.host.forward(id, ev));
      }
      const pendingSeed = s.meta.contextSeed;
      const isForkBranch = (!!s.meta.parentId && sessionPolicyFor(s.meta).familyLinked) || !!s.meta.chained;
      const continuedSession =
        !!priorEngineSessionId &&
        (priorEngineSessionId === engineSessionId ||
          this.host.matchesLiveSessionRef(s.meta.engine, s.meta.cwd, priorEngineSessionId, engineSessionId));
      if (
        wasResume &&
        priorEngineSessionId &&
        !continuedSession &&
        (!pendingSeed || (!isForkBranch && !s.meta.contextSeedIsHandover)) &&
        startupFacts.hasHistory &&
        hasConversationalHistory(this.host.getMessages(s.meta.id))
      ) {
        const seeded = await this.host.seedHistoryFor(s.meta.id);
        if (seeded.wrote) {
          log.warn('session', 'engine resume silently downgraded to a fresh session — history serialized into contextSeed', {
            sessionId: s.meta.id,
            engine: s.meta.engine,
            priorEngineSessionId,
            engineSessionId,
            contextSeedChars: s.meta.contextSeed?.length ?? 0,
            budget: seeded.budget,
          });
          if (wasCwdRehome && seeded.stats) {
            await emitRehomeOutcome(this.host.rehomeHost(), s.meta.id, s.meta.engine, { kind: 'text-seed', stats: seeded.stats });
          } else if (seeded.stats && seeded.stats.turns > 0) {
            await this.host.announceSeedDowngrade(s.meta.id, s.meta.engine, seeded.stats, seeded.budget ?? 0);
          }
        }
      }
      if (!this.runtimeStartStillCurrent(s, genAtStart, epochAtStart)) {
        log.info('session', 'engine runtime start raced reset, skipping status writeback', {
          sessionId: s.meta.id,
          engine: s.meta.engine,
        });
        this.handshakes.markClosed(s.meta.id, s);
        if (s.adapter === adapter) {
          this.detachAdapter(s);
          await adapter.dispose().catch(() => undefined);
        }
        return;
      }
      this.handshakes.markReady(s.meta.id, genAtStart, epochAtStart);
      s.meta.status = 'idle';
      this.host.persistMetas();
      const readyNow = Date.now();
      log.info(
        'session',
        'engine runtime ready',
        buildRuntimeReadyLogPayload({
          sessionId: s.meta.id,
          engine: s.meta.engine,
          engineSessionId,
          // continuedSession 已内含 !!priorEngineSessionId（即 wasResume），避免多计 branches。
          resumed: continuedSession,
          startTs,
          readyNow,
          outerTiming,
          startupFactsMs,
          buildMs,
          adapterStartMs,
        }),
      );

      if (s.modelFailureCount && s.meta.modelId) {
        s.modelFailureCount.delete(s.meta.modelId);
      }

      void this.host.seedUsageOnStart(s, startupFacts).catch((err) => {
        log.warn('session', 'usage seed on start failed', { sessionId: s.meta.id }, err);
      });
      this.host.forward(s.meta.id, { type: 'session.status', status: 'idle' });
      void this.host.refreshSwarmSnapshot?.(s.meta.id);
      this.host.sweepIdleAdapters();
    } catch (err) {
      const modelErrorCandidate = isStartupModelUnavailableError(
        this.host.supportsModelNotFoundHeal(s.meta.engine),
        s.meta.engine,
        err,
      );
      const stillCurrent = modelErrorCandidate
        ? this.runtimeStartAliveForHeal(s, genAtStart)
        : this.runtimeStartStillCurrent(s, genAtStart, epochAtStart);
      if (!stillCurrent) {
        log.info('session', 'engine runtime start raced close, late failure dropped', {
          sessionId: s.meta.id,
          engine: s.meta.engine,
          ms: Date.now() - startTs,
        });
        this.handshakes.markClosed(s.meta.id, s);
        if (s.adapter === adapter) this.detachAdapter(s);
        if (adapter) await adapter.dispose().catch(() => undefined);
        return;
      }
      const adoptDesiredRetry = (): 'retry' | 'abort' | 'none' => {
        if (!modelErrorCandidate || !s.desiredModel || s.desiredModel === activeModel || desiredSwitchBudget <= 0) {
          return 'none';
        }
        if (!this.runtimeStartAliveForHeal(s, genAtStart)) return 'abort';
        const nextModel = s.desiredModel;
        log.info('session', 'runtime start model error superseded by desiredModel; retrying', {
          sessionId: s.meta.id,
          engine: s.meta.engine,
          from: activeModel,
          to: nextModel,
        });
        s.meta.modelId = nextModel;
        s.modelFailureCount?.delete(nextModel);
        this.host.persistMetas();
        return 'retry';
      };

      let desiredAction = adoptDesiredRetry();
      let modelHealed = false;
      let agyHealed: 'none' | 'slot-switched' | 'model-healed' = 'none';
      if (
        desiredAction === 'none' &&
        (healBudget > 0 || (antigravityAccountPoolSupported(s.meta.engine) && (agySwitchBudget > 0 || healBudget > 0)))
      ) {
        modelHealed = healBudget > 0 ? await this.healUnavailableModel(s, err, genAtStart) : false;
        if (!modelHealed) {
          agyHealed = await this.healAntigravityUnavailableAccount(s, err, genAtStart, agySwitchBudget, healBudget, opts);
        }
        if (!modelHealed && agyHealed === 'none') {
          desiredAction = adoptDesiredRetry();
        }
      }
      const healed = modelHealed || agyHealed !== 'none' || desiredAction === 'retry';
      if (desiredAction === 'abort' || !this.runtimeStartAliveForHeal(s, genAtStart)) {
        log.info('session', 'model heal raced close, late failure dropped', {
          sessionId: s.meta.id,
          engine: s.meta.engine,
        });
        this.handshakes.markClosed(s.meta.id, s);
        if (s.adapter === adapter) this.detachAdapter(s);
        if (adapter) await adapter.dispose().catch(() => undefined);
        return;
      }
      if (healed) {
        this.host.flushBackgroundUsage(s.meta.id, adapter ?? s.adapter);
        this.detachAdapter(s);
        const epochAfterDetach = s.adapterEpoch ?? 0;
        if (!this.runtimeStartStillCurrent(s, genAtStart, epochAfterDetach)) {
          log.info('session', 'model heal retry raced reset after detach, dropped', {
            sessionId: s.meta.id,
            engine: s.meta.engine,
          });
          this.handshakes.markClosed(s.meta.id, s);
          if (adapter) await adapter.dispose().catch(() => undefined);
          return;
        }
        if (adapter) await adapter.dispose().catch(() => undefined);
        if (!this.runtimeStartAliveForHeal(s, genAtStart)) {
          log.info('session', 'model heal retry raced close, dropped', {
            sessionId: s.meta.id,
            engine: s.meta.engine,
          });
          this.handshakes.markClosed(s.meta.id, s);
          return;
        }
        return this.startRuntimeInner(
          s,
          modelHealed || agyHealed === 'model-healed' ? Math.max(0, healBudget - 1) : healBudget,
          agyHealed === 'slot-switched' ? Math.max(0, agySwitchBudget - 1) : agySwitchBudget,
          desiredAction === 'retry' ? desiredSwitchBudget - 1 : desiredSwitchBudget,
          opts,
          outerTiming,
        );
      }
      if (
        antigravityAccountPoolSupported(s.meta.engine) &&
        isAntigravityModelUnavailableError(err) &&
        s.meta.modelId &&
        !s.desiredModel
      ) {
        if (!s.modelFailureCount) s.modelFailureCount = new Map<string, number>();
        s.modelFailureCount.set(s.meta.modelId, (s.modelFailureCount.get(s.meta.modelId) ?? 0) + 1);
      }
      this.handshakes.markClosed(s.meta.id, s);
      this.host.flushBackgroundUsage(s.meta.id, adapter ?? s.adapter);
      this.detachAdapter(s);
      this.reportRuntimeStartFailure(s.meta, Date.now() - startTs, err, adapter ? 'start' : 'build');
      if (adapter) await adapter.dispose().catch(() => undefined);
      throw err;
    }
  }

  private runtimeStartStillCurrent(
    s: LiveSession,
    genAtStart: number,
    epochAtStart: number,
    adapter?: FacetedEngineAdapter,
  ): boolean {
    return this.handshakes.isStartupCurrent(this.currencyContext(s), genAtStart, epochAtStart, adapter);
  }

  private runtimeStartAliveForHeal(s: LiveSession, genAtStart: number): boolean {
    return this.handshakes.isAliveForHeal(this.currencyContext(s), genAtStart);
  }

  markRetiredEpoch(s: LiveSession, epoch: number = s.adapterEpoch ?? 0): void {
    if (!s.retiredEpochs) s.retiredEpochs = new Set();
    s.retiredEpochs.add(epoch);
  }

  retireAdapter(s: LiveSession): FacetedEngineAdapter | undefined {
    const adapter = s.adapter;
    if (!adapter) return undefined;
    this.markRetiredEpoch(s);
    s.adapter = undefined;
    return adapter;
  }

  bumpAdapterEpoch(s: LiveSession): number {
    this.host.bumpOrderingEpoch(s.meta.id);
    this.host.userStopPending.delete(s.meta.id);
    this.host.userStopPendingOpenTurn?.delete(s.meta.id);
    s.adapterEpoch = (s.adapterEpoch ?? 0) + 1;
    this.host.onAdapterEpochBumped(s.meta.id, s.adapterEpoch);
    pruneTurnSlotsBeforeEpoch(this.host.inFlightTurn, s.meta.id, s.adapterEpoch);
    if (s.closedByUser || this.host.closingSessions.has(s.meta.id)) {
      this.handshakes.markClosed(s.meta.id, s);
    }
    return s.adapterEpoch;
  }

  detachAdapter(s: LiveSession): FacetedEngineAdapter | undefined {
    const adapter = this.retireAdapter(s);
    if (!adapter) return undefined;
    this.bumpAdapterEpoch(s);
    return adapter;
  }

  private reportRuntimeStartFailure(
    meta: SessionMeta,
    ms: number,
    err: unknown,
    stage: 'preflight' | 'build' | 'start' | 'unknown',
  ): void {
    meta.status = 'error';
    this.host.persistMetas();
    this.host.forward(meta.id, { type: 'session.status', status: 'error' });
    const attribution = attributeStartupError(err, stage);
    const stack = err instanceof Error && err.stack ? redactErrorRaw(err.stack).slice(0, 4_000) : undefined;
    log.error('session', 'engine runtime start failed', {
      sessionId: meta.id,
      engine: meta.engine,
      ms,
      cause: attribution.detail.cause,
      impact: attribution.detail.impact,
      phase: attribution.detail.phase,
      code: attribution.detail.code,
      errorName: err instanceof Error ? err.name : typeof err,
      message: attribution.message,
      ...(stack ? { stack } : {}),
    });
    this.host.forward(meta.id, {
      type: 'error',
      source: attribution.detail.source ?? 'client',
      message: attribution.message,
      ...(attribution.fullMessage ? { fullMessage: attribution.fullMessage } : {}),
      detail: attribution.detail,
      transient: false,
    });
  }

  private async healUnavailableModel(s: LiveSession, err: unknown, genAtStart: number): Promise<boolean> {
    const engine = s.meta.engine;
    if (!this.host.supportsModelNotFoundHeal(engine)) return false;
    if (s.desiredModel) return false;
    const msg = err instanceof Error ? err.message : String(err);
    if (!isModelNotFoundError(msg)) return false;

    if (!s.modelFailureCount) {
      s.modelFailureCount = new Map<string, number>();
    }

    const currentModel = s.meta.modelId;
    const failureCount = s.modelFailureCount.get(currentModel) ?? 0;
    if (failureCount >= 2) {
      log.warn('session', 'model heal skipped: consecutive failure limit reached', {
        sessionId: s.meta.id,
        engine,
        model: currentModel,
        count: failureCount,
      });
      return false;
    }

    s.modelFailureCount.set(currentModel, failureCount + 1);

    try {
      const catalog = await this.host.refreshOmpCatalog();
      if ((s.runtimeGen ?? 0) !== genAtStart || this.host.sessions.get(s.meta.id) !== s) return false;
      const slugs = (catalog?.models ?? []).map((m) => m.slug);
      const preferred = this.host.settings.get().engineDefaults?.[engine]?.modelId;
      const next = pickReplacementModel(s.meta.modelId, preferred, slugs);
      if (!next) return false;

      log.warn('session', 'model unavailable → healed to fallback', {
        sessionId: s.meta.id,
        engine,
        from: s.meta.modelId,
        to: next,
        attempt: failureCount + 1,
      });
      this.host.onEngineEvent(
        s.meta.id,
        { type: 'models.update', current: next, available: slugs },
        this.host.adapterEpochFor(s),
      );
      this.host.persistMetas();
      return true;
    } catch (e) {
      log.warn('session', 'model heal skipped: catalog unavailable', { sessionId: s.meta.id, engine }, e);
      return false;
    }
  }

  pinEngineSessionCwd(s: LiveSession): void {
    if (CWD_BOUND_SESSION_ENGINES.has(s.meta.engine) && !s.meta.engineSessionCwd) {
      s.meta.engineSessionCwd = s.meta.cwd;
    }
  }

  scratchRoot(): string {
    return join(this.host.userDataDir, 'scratch');
  }

  scratchDirOf(id: string): string {
    return join(this.scratchRoot(), id);
  }

  makeScratchDir(id: string): string {
    const dir = this.scratchDirOf(id);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  isScratchChatDir(meta: SessionMeta): boolean {
    if (meta.chatMode === 'work' || !meta.cwd) return false;
    return workspacePathKey(meta.cwd).startsWith(`${workspacePathKey(this.scratchRoot())}/`);
  }

  private async ensureWorkspaceDirReady(meta: SessionMeta): Promise<void> {
    if (meta.chatMode !== 'work' && (!meta.cwd || this.isScratchChatDir(meta))) {
      const dir = meta.cwd || this.scratchDirOf(meta.id);
      try {
        await mkdirAsync(dir, { recursive: true });
        meta.cwd = dir;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new WorkspaceMissingError(dir, 'file');
        log.warn('session', 'scratch dir recreate failed', { sessionId: meta.id }, err instanceof Error ? err : undefined);
        throw err;
      }
      return;
    }
    if (meta.cwd) await assertSpawnCwd(meta.cwd);
  }

  canSuspendAdapter(s: LiveSession, ignoreDesktopFocus = false): boolean {
    // 非可恢复自定义 ACP 活会话豁免空闲驱逐，防止按 LRU 回收后用户正在使用的对话被永久锁成只读（P1-4）。
    if (isLiveNonResumableCustomAcp(s.meta)) return false;
    const id = s.meta.id;
    return canSuspendAdapterCore(this.host, s, {
      ignoreDesktopFocus,
      isDesktopActive: this.host.isDesktopActiveSession?.(id) === true,
      isHandovering: this.handshakes.isStartingOrHandovering(id),
      suspendablePolicy: sessionPolicyFor(s.meta).suspendable,
      bgAnyActive: projectBackgroundActivity({
        bgAlive: s.bgAlive,
        bgPending: s.bgPending,
        tasks: s.bgTasks?.snapshot().tasks,
      }).anyActive,
      hasUnsettledTools: hasUnsettledToolCards,
      keepsResident: (msgs) =>
        keepsAdapterResident(
          msgs.filter((m): m is Extract<typeof m, { kind: 'ask_user' | 'permission' }> =>
            m.kind === 'ask_user' || m.kind === 'permission',
          ),
        ),
    });
  }

  sweepIdleAdapters(): void {
    this.bgReconciler.reconcilePeriodicSweep(this.host.sessions.values(), {
      forward: (sessionId, event) => this.host.forward(sessionId, event),
      isHandovering: (sessionId) => this.host.agyRecovery.isHandovering?.(sessionId) === true,
      onBackgroundCleared: this.host.onBackgroundCleared,
    });
    const idle = [...this.host.sessions.values()].filter((s) => this.canSuspendAdapter(s));
    const selected = selectIdleAdaptersToSuspend(idle, Date.now(), {
      maxPerSession: this.MAX_RESIDENT_ADAPTERS,
      maxSharedHost: this.MAX_RESIDENT_SHARED_HOST_ADAPTERS,
    });
    for (const s of selected) {
      this.suspendAdapter(s, 'idle-sweep');
    }
  }

  suspendAdapter(s: LiveSession, reason: string, opts?: { evictMode?: 'sync' | 'defer-dirty' | 'none' }): void {
    const adapter = s.adapter;
    this.host.turnInvariants.evaluateSilentFinalize?.(s.meta.id, s.meta.engine);
    if (!adapter) return;
    if (shouldDetachStandbyOnPressure(reason)) asStandbyPoolDetachable(adapter)?.suppressStandbyRecycle();
    this.handshakes.markClosed(s.meta.id, s);
    this.markRetiredEpoch(s);
    this.bumpAdapterEpoch(s);
    this.host.flushBackgroundUsage(s.meta.id, adapter);
    this.host.resetEngineBgTasks(s);
    s.adapter = undefined;
    void this.host.refreshSwarmSnapshot?.(s.meta.id);
    log.info('session', 'suspending engine adapter', {
      sessionId: s.meta.id,
      engine: s.meta.engine,
      reason,
      idleMs: Math.max(0, Date.now() - s.adapterLastUsedAt),
      engineSessionId: s.meta.engineSessionId,
    });
    const id = s.meta.id;
    const done = adapter.dispose().catch((err) => {
      log.warn('session', 'engine adapter dispose failed', { sessionId: id, engine: s.meta.engine }, err);
    });
    const tracked = done.then(() => {
      if (this.host.adapterDisposals.get(id) === tracked) this.host.adapterDisposals.delete(id);
    });
    this.host.adapterDisposals.set(id, tracked);
    if (shouldEvictOnSuspend(reason, opts?.evictMode)) void this.host.messageStore.evict(id);
  }

  async awaitAdapterDisposal(sessionId: string): Promise<void> {
    const pending = this.host.adapterDisposals.get(sessionId);
    if (!pending) return;
    await Promise.race([pending, new Promise<void>((r) => setTimeout(r, ADAPTER_DISPOSE_WAIT_MS))]);
  }

  async rehomeRuntime(s: LiveSession, adapter: FacetedEngineAdapter | undefined): Promise<void> {
    await this.handshakes.serializeHandover(
      s.meta.id,
      'cwd',
      s.meta.engine,
      async () => {
        const genAtStart = s.runtimeGen ?? 0;
        s.meta.status = 'starting';
        this.host.persistMetas();
        this.host.forward(s.meta.id, { type: 'session.status', status: 'starting' });
        this.host.flushBackgroundUsage(s.meta.id, adapter);
        this.host.checkpointInFlightUsage(s.meta.id, adapter);
        this.host.resetEngineBgTasks(s);
        await adapter?.dispose().catch(() => undefined);
        if ((s.runtimeGen ?? 0) !== genAtStart) {
          log.info('session', 'engine rehome raced reset, skipping restart', {
            sessionId: s.meta.id,
            engine: s.meta.engine,
          });
          return;
        }
        resetTurnTransientState(this.host, s.meta.id);
        this.bumpAdapterEpoch(s);
        await this.host.startRuntime(s);
      },
      { gen: s.runtimeGen ?? 0, epoch: s.adapterEpoch ?? 0 },
    );
  }

  async disposeAll(): Promise<void> {
    this.host.setShuttingDown(true);
    this.activeStarts.clear();
    this.host.clearTurnOrdering?.();
    await this.host.agyRecovery.dispose();
    this.host.clearBackgroundTimers();
    for (const chain of this.host.retryChains.values()) chain.dispose();
    this.host.retryChains.clear();
    this.host.retryPromptMarkers.clear();
    this.host.turnError.clear();
    this.host.handoverReceipts.clear();
    this.host.checkpointAllInFlight();
    for (const s of this.host.sessions.values()) {
      s.bgTasks?.dispose();
      s.bgTasks = undefined;
    }
    this.host.turnClock.clearAll();
    this.host.flushBatch();
    const live = [...this.host.sessions.values()].filter((s) => s.adapter).length;
    log.info('session', 'disposeAll: killing engine processes', { live, total: this.host.sessions.size });
    for (const sessionId of this.host.sessions.keys()) this.host.flushBackgroundUsage(sessionId);
    const results = await Promise.allSettled([...this.host.sessions.values()].map((s) => s.adapter?.dispose()));
    const failed = results.filter((r) => r.status === 'rejected');
    if (failed.length) log.warn('session', 'disposeAll: some engines failed to dispose', { failed: failed.length });
    for (const [sessionId, s] of this.host.sessions) {
      s.adapterEpoch = (s.adapterEpoch ?? 0) + 1;
      this.host.onAdapterEpochBumped(sessionId, s.adapterEpoch);
      s.adapter = undefined;
      this.host.turnInvariants.evaluateSilentFinalize?.(sessionId, s.meta.engine);
      this.host.turnInvariants.forget(sessionId);
    }
    this.handshakes.clearAll();
    this.host.runtimeWireRecorders.clear();
    await this.host.messageStore.flushAll();
    await this.host.usageLedger.flush();
    await this.host.usageRollbackLedger.flush();
    await this.host.usageCheckpointLedger.flush();
    await this.host.persistUsageRowCacheNow();
    await this.host.persistMetasNow();
    await this.host.disposeStandbyPools?.().catch(() => undefined);
    await this.host.disposeAccountPool();
  }

  async handoverAntigravityAccount(
    sessionId: string,
    slot: AntigravityAccountSlotId,
    replayOriginal: boolean,
    activateSlot = true,
    opts?: {
      skipSeed?: boolean;
      resolveModelFallback?: boolean;
      onCommitted?: (fallback?: AntigravitySlotModelFallback) => void;
      seedOpts?: Omit<SeedHistoryForOptions, 'branchSeed' | 'replayOriginal'>;
    },
  ): Promise<void> {
    const initial = this.host.require(sessionId);
    await this.handshakes.serializeHandover(
      sessionId,
      'account',
      initial.meta.engine,
      async () => {
        if (!opts?.skipSeed) {
          this.host.messageStore.flush(sessionId);
          const seedRes = await this.host.seedHistoryFor(sessionId, {
            replayOriginal,
            ...opts?.seedOpts,
          });
          log.info('session', 'antigravity handover seed prepared', {
            sessionId,
            slot,
            replayOriginal,
            wrote: seedRes?.wrote,
            reason: seedRes?.reason,
            chars: this.host.sessions.get(sessionId)?.meta.contextSeed?.length ?? 0,
            budget: seedRes?.budget,
            suffixChars: seedRes?.suffixChars,
            truncated: seedRes?.stats?.truncated,
            droppedTurns: seedRes?.stats?.droppedTurns,
          });
          if (seedRes?.reason === 'suffix-overflow') {
            log.warn('session', 'antigravity handover aborted due to suffix overflow', {
              sessionId,
              slot,
              budget: seedRes.budget,
              suffixChars: seedRes.suffixChars,
            });
            throw new Error(
              `ANTIGRAVITY_HANDOVER_SUFFIX_OVERFLOW: suffixChars=${seedRes.suffixChars ?? 0} budget=${seedRes.budget ?? 0}`,
            );
          }
        }
        const s = this.host.require(sessionId);
        if (
          isAntigravitySessionMigrationAborted({
            sessions: this.host.sessions,
            sessionId,
            expected: s,
            isShuttingDown: this.host.isShuttingDown(),
            closingSessions: this.host.closingSessions,
            undoingSessions: this.host.undoingSessions,
          })
        ) {
          return;
        }
        if (!assertAntigravitySlotValidForHandover(this.host.agyRecovery, slot, Boolean(opts?.onCommitted))) {
          return;
        }
        const modelFallback = opts?.resolveModelFallback
          ? this.resolveAntigravityModelFallback(s, slot)
          : undefined;
        await this.commitAntigravitySlotMeta(s, slot, modelFallback?.toModelId ?? s.meta.modelId, modelFallback);
        await this.closeRuntimeForSlotHandover(s, sessionId);
        this.host.forward(sessionId, {
          type: 'session.meta',
          patch: {
            antigravityAccountSlot: slot,
            engineSessionId: '',
            engineSessionCwd: '',
            modelId: s.meta.modelId,
            ...(s.meta.effort !== undefined ? { effort: s.meta.effort } : {}),
          },
        });
        void this.host.refreshSwarmSnapshot?.(sessionId);
        opts?.onCommitted?.(modelFallback);
        if (activateSlot) {
          tryActivateAntigravitySlot((t) => this.host.setActiveAccountSlot(t), slot, sessionId);
        }
      },
      { gen: initial.runtimeGen ?? 0, epoch: initial.adapterEpoch ?? 0 },
    );
  }

  private antigravityAccountLabel(slot: AntigravityAccountSlotId): string {
    return formatAntigravityAccountLabel(slot, this.host.agyRecovery.slotEmail?.(slot));
  }

  private assertManualSwitchPreconditions(s: LiveSession, sessionId: string, targetSlot: AntigravityAccountSlotId): void {
    const busy =
      this.host.hasPendingWork?.(sessionId, true, true) === true ||
      this.host.compactingSessions?.has(sessionId) === true ||
      s.meta.status === 'running' ||
      s.meta.status === 'awaiting' ||
      s.meta.status === 'starting';
    if (busy) {
      throw new Error(
        L(
          '当前对话有回合或任务正在进行中，请等待结束或停止后再切换账号',
          'A turn or task is active in this conversation. Wait for it to finish or stop it before switching accounts',
        ),
      );
    }
    const recovery = this.host.agyRecovery;
    if (recovery.hasSlot && !recovery.hasSlot(targetSlot)) {
      throw new Error(L(`Antigravity #${targetSlot} 不存在`, `Antigravity #${targetSlot} does not exist`));
    }
    const targetLabel = this.antigravityAccountLabel(targetSlot);
    if (recovery.isSlotUsable && !recovery.isSlotUsable(targetSlot)) {
      throw new Error(
        L(
          `Antigravity ${targetLabel} 当前不可用（未登录、受限或凭据未隔离）`,
          `Antigravity ${targetLabel} is currently unavailable (signed out, restricted, or not isolated)`,
        ),
      );
    }
    if (s.meta.modelId && recovery.isSlotModelUnavailable?.(targetSlot, s.meta.modelId)) {
      throw new Error(
        L(
          `Antigravity ${targetLabel} 不支持当前模型 ${s.meta.modelId}（可能缺少 Pro 会员或对应模型通道），请先更换模型或选择其他账号`,
          `Antigravity ${targetLabel} does not support model ${s.meta.modelId} (Pro membership or required channel missing). Pick another model or account`,
        ),
      );
    }
  }

  /**
   * 手动将单条 Antigravity 会话切换到指定账号槽（不修改全局 activeSlot、不中断其余对话）。
   * 全程与 prompt/队列/自动迁移互斥；先校验忙碌与通道资格，再写盘并唤醒滞留队列。
   */
  async switchAntigravityAccountManual(sessionId: string, targetSlot: AntigravityAccountSlotId): Promise<SessionMeta> {
    const initial = this.host.require(sessionId);
    if (!antigravityAccountPoolSupported(initial.meta.engine)) {
      throw new Error(L('仅 Antigravity 对话支持按会话切换账号', 'Per-conversation account switching is only supported for Antigravity chats'));
    }
    if (!isAntigravityAccountSlot(targetSlot)) {
      throw new Error(L('无效的 Antigravity 账号槽位', 'Invalid Antigravity account slot'));
    }
    this.assertManualSwitchPreconditions(initial, sessionId, targetSlot);
    if (initial.meta.antigravityAccountSlot === targetSlot) return initial.meta;

    const executeSwitch = async (): Promise<void> => {
      const s = this.host.require(sessionId);
      if (this.host.sessions.get(sessionId) !== s || this.host.isShuttingDown() || this.host.closingSessions.has(sessionId)) {
        return;
      }
      this.assertManualSwitchPreconditions(s, sessionId, targetSlot);
      if (s.meta.antigravityAccountSlot === targetSlot) return;

      const fromSlot = s.meta.antigravityAccountSlot;
      const hadMessages = this.host.getMessages(sessionId).length > 0;
      this.host.messageStore.flush(sessionId);
      await this.host.seedHistoryFor(sessionId, { replayOriginal: false });
      if (this.host.sessions.get(sessionId) !== s || this.host.isShuttingDown()) return;
      this.assertManualSwitchPreconditions(s, sessionId, targetSlot);

      const { prevEffort } = await this.commitAntigravitySlotMeta(s, targetSlot, s.meta.modelId);
      await this.closeRuntimeForSlotHandover(s, sessionId);
      this.host.forward(sessionId, {
        type: 'session.meta',
        patch: {
          antigravityAccountSlot: targetSlot,
          engineSessionId: '',
          engineSessionCwd: '',
          status: s.meta.status,
          ...(s.meta.effort !== prevEffort ? { effort: s.meta.effort } : {}),
        },
      });
      void this.host.refreshSwarmSnapshot?.(sessionId);
      this.host.notifyMetasChanged?.();
      if (hadMessages) {
        const targetLabel = this.antigravityAccountLabel(targetSlot);
        try {
          await this.host.appendSystemText?.(
            sessionId,
            L(
              `⇄ 已将本对话账号切换为 Antigravity ${targetLabel}，后续提问将携带本地上下文继续。`,
              `⇄ Switched this conversation to Antigravity ${targetLabel}. Future turns will continue with local context.`,
            ),
          );
        } catch (err) {
          log.warn('session', 'antigravity switch system notice failed after commit', { sessionId, toSlot: targetSlot }, err instanceof Error ? err : undefined);
        }
      }
      log.info('session', 'antigravity manual account switch completed', {
        sessionId,
        fromSlot,
        toSlot: targetSlot,
        modelId: s.meta.modelId,
      });
    };

    try {
      await this.runManualAccountHandover(sessionId, initial, executeSwitch);
    } finally {
      if (this.host.sessions.has(sessionId) && !this.host.isShuttingDown()) {
        this.host.onRuntimeIdle?.(sessionId);
      }
    }
    return this.host.require(sessionId).meta;
  }

  private async runManualAccountHandover(
    sessionId: string,
    initial: LiveSession,
    task: () => Promise<void>,
  ): Promise<void> {
    const runSerialized = (): Promise<void> =>
      this.handshakes.serializeHandover(
        sessionId,
        'account',
        initial.meta.engine,
        task,
        { gen: initial.runtimeGen ?? 0, epoch: initial.adapterEpoch ?? 0 },
      );
    const manual = this.host.agyRecovery.runManualHandover;
    await (manual ? manual.call(this.host.agyRecovery, sessionId, runSerialized) : runSerialized());
  }

  private clampMetaEffortForSlot(
    slot: AntigravityAccountSlotId,
    modelId: string,
    effort: string | undefined,
  ): string | undefined {
    return this.host.agyRecovery.clampEffortForSlot?.(slot, modelId, effort) ?? effort;
  }

  private async commitAntigravitySlotMeta(
    s: LiveSession,
    slot: AntigravityAccountSlotId,
    effortModelId: string,
    modelFallback?: AntigravitySlotModelFallback,
  ): Promise<{ prevEffort: string | undefined }> {
    const prevSlot = s.meta.antigravityAccountSlot;
    const prevModelId = s.meta.modelId;
    const prevEffort = s.meta.effort;
    const prevEngineSessionId = s.meta.engineSessionId;
    const prevEngineSessionCwd = s.meta.engineSessionCwd;
    const prevTowerRetain = s.meta.towerRetainFromEngineSessionId;
    s.meta.antigravityAccountSlot = slot;
    if (modelFallback) {
      s.meta.modelId = modelFallback.toModelId;
      s.meta.effort =
        modelFallback.toEffort ?? this.clampMetaEffortForSlot(slot, modelFallback.toModelId, prevEffort);
    } else {
      s.meta.effort = this.clampMetaEffortForSlot(slot, effortModelId, prevEffort);
    }
    s.meta.engineSessionId = undefined;
    s.meta.engineSessionCwd = undefined;
    s.meta.towerRetainFromEngineSessionId = undefined;
    s.modelFailureCount?.clear();
    this.host.clearSessionRuntimeModels?.(s.meta.id);
    try {
      await this.host.persistMetasNow();
    } catch (err) {
      s.meta.antigravityAccountSlot = prevSlot;
      s.meta.modelId = prevModelId;
      s.meta.effort = prevEffort;
      s.meta.engineSessionId = prevEngineSessionId;
      s.meta.engineSessionCwd = prevEngineSessionCwd;
      s.meta.towerRetainFromEngineSessionId = prevTowerRetain;
      throw err;
    }
    return { prevEffort };
  }

  private async closeRuntimeForSlotHandover(s: LiveSession, sessionId: string): Promise<void> {
    const prevStarting = s.starting;
    try {
      await this.host.close(sessionId);
    } catch (closeErr) {
      this.detachAdapter(s);
      throw closeErr;
    } finally {
      if (s.starting === prevStarting) s.starting = undefined;
      if (!this.host.isShuttingDown() && !this.host.closingSessions.has(sessionId)) {
        s.closedByUser = false;
      }
    }
  }

  /** 将目标思考档夹紧到会话当前已绑定 Antigravity 账号槽支持的档位范围内（非 agy 或无目录声明时原样透传）。 */
  clampAntigravityEffortForSession(
    sessionId: string,
    effort: string | undefined,
    modelIdOverride?: string,
  ): string | undefined {
    const s = effort ? this.host.sessions.get(sessionId) : undefined;
    if (!s || !antigravityAccountPoolSupported(s.meta.engine) || s.meta.antigravityAccountSlot === undefined) {
      return effort;
    }
    return (
      this.host.agyRecovery.clampEffortForSlot?.(
        s.meta.antigravityAccountSlot,
        modelIdOverride ?? s.meta.modelId,
        effort,
      ) ?? effort
    );
  }

  /**
   * 为 XAgent 复用（`agent_retask`）或定时任务同引擎绑定切换模型前重选兼容的 Antigravity 账号槽：
   * - 若当前槽支持 `modelId`、尚未绑槽、或触发 403 受限全池熔断，则保持现状返回 `false`；
   * - 不受 `antigravityAutoSwitch` 开关限制；全程走 `serializeHandover` + `runManualHandover` 互斥与
   *   `handovering` 态关旧适配器（保留队列与后台任务账本、不广播 `closed/destroyed`、写盘失败原子回滚）。
   */
  async rehomeAntigravitySlotForModel(
    sessionId: string,
    modelId: string,
    effort?: string,
  ): Promise<boolean> {
    const trimmed = modelId.trim();
    const initial = trimmed ? this.host.sessions.get(sessionId) : undefined;
    if (
      !initial ||
      !antigravityAccountPoolSupported(initial.meta.engine) ||
      initial.meta.antigravityAccountSlot === undefined
    ) {
      return false;
    }
    const recovery = this.host.agyRecovery;
    const requestedEffort = effort?.trim() || undefined;
    let rehomed = false;
    const executeRehome = async (): Promise<void> => {
      const s = this.host.sessions.get(sessionId);
      if (!s || this.host.isShuttingDown() || this.host.closingSessions.has(sessionId)) return;
      const currentSlot = antigravityAccountPoolSupported(s.meta.engine) ? s.meta.antigravityAccountSlot : undefined;
      if (currentSlot === undefined) return;
      const candidate = recovery.pickRehomeSlotForModel?.(sessionId, currentSlot, trimmed, requestedEffort);
      if (candidate === undefined) return;

      this.host.messageStore.flush(sessionId);
      await this.host.seedHistoryFor(sessionId, { replayOriginal: false });
      if (
        isAntigravitySessionMigrationAborted({
          sessions: this.host.sessions,
          sessionId,
          expected: s,
          isShuttingDown: this.host.isShuttingDown(),
          closingSessions: this.host.closingSessions,
        }) ||
        !isAntigravitySlotValidForCommit(recovery, candidate, trimmed)
      ) {
        return;
      }

      const { prevEffort } = await this.commitAntigravitySlotMeta(s, candidate, trimmed);
      if (s.adapter || s.starting) {
        await this.closeRuntimeForSlotHandover(s, sessionId);
      }
      this.host.forward(sessionId, {
        type: 'session.meta',
        patch: {
          antigravityAccountSlot: candidate,
          engineSessionId: '',
          engineSessionCwd: '',
          status: s.meta.status,
          ...(s.meta.effort !== prevEffort ? { effort: s.meta.effort } : {}),
        },
      });
      this.host.notifyMetasChanged?.();
      log.info('session', 'antigravity slot rehomed for target model', {
        sessionId,
        fromSlot: currentSlot,
        toSlot: candidate,
        modelId: trimmed,
      });
      rehomed = true;
    };

    await this.runManualAccountHandover(sessionId, initial, executeRehome);
    return rehomed;
  }

  private resolveAntigravityModelFallback(
    s: LiveSession,
    targetSlot: AntigravityAccountSlotId,
  ): AntigravitySlotModelFallback | undefined {
    if (s.desiredModel && s.desiredModel !== s.meta.modelId) return undefined;
    return resolveAntigravitySlotModelFallback({
      cliPath: this.host.settings.get().antigravityCliPath,
      targetSlot,
      modelId: s.meta.modelId,
      effort: s.meta.effort,
      preferredModelId: this.host.settings.get().engineDefaults?.[s.meta.engine]?.modelId,
      isSlotModelUnavailable: this.host.agyRecovery.isSlotModelUnavailable
        ? (target, model) => this.host.agyRecovery.isSlotModelUnavailable!(target, model)
        : undefined,
    });
  }

  private maybeFallbackAntigravityModel(
    s: LiveSession,
    targetSlot: AntigravityAccountSlotId,
  ): AntigravitySlotModelFallback | undefined {
    const fallback = this.resolveAntigravityModelFallback(s, targetSlot);
    if (!fallback) return undefined;
    s.meta.modelId = fallback.toModelId;
    if (fallback.toEffort !== undefined) s.meta.effort = fallback.toEffort;
    s.modelFailureCount?.clear();
    return fallback;
  }

  private async commitAntigravitySlotMigration(
    s: LiveSession,
    fromSlot: AntigravityAccountSlotId,
    toSlot: AntigravityAccountSlotId,
    noticeText: string | undefined,
    modelFallback?: AntigravitySlotModelFallback,
  ): Promise<void> {
    const prevEffort = s.meta.effort;
    s.meta.antigravityAccountSlot = toSlot;
    if (!modelFallback) {
      s.meta.effort = this.clampMetaEffortForSlot(toSlot, s.meta.modelId, s.meta.effort);
    }
    s.meta.engineSessionId = undefined;
    s.meta.engineSessionCwd = undefined;
    s.meta.towerRetainFromEngineSessionId = undefined;
    s.modelFailureCount?.clear();
    this.host.clearSessionRuntimeModels?.(s.meta.id);
    await this.host.persistMetasNow();
    this.host.forward(s.meta.id, {
      type: 'session.meta',
      patch: {
        antigravityAccountSlot: toSlot,
        engineSessionId: '',
        engineSessionCwd: '',
        ...(modelFallback
          ? { modelId: modelFallback.toModelId, ...(modelFallback.toEffort !== undefined ? { effort: modelFallback.toEffort } : {}) }
          : s.meta.effort !== prevEffort
            ? { effort: s.meta.effort }
            : {}),
      },
    });
    if (modelFallback) {
      this.host.onEngineEvent(
        s.meta.id,
        { type: 'models.update', current: modelFallback.toModelId, available: modelFallback.available },
        this.host.adapterEpochFor(s),
      );
    }
    tryActivateAntigravitySlot((t) => this.host.setActiveAccountSlot(t), toSlot, s.meta.id);
    void this.host.refreshSwarmSnapshot?.(s.meta.id);
    if (noticeText && this.host.getMessages(s.meta.id).length > 0) {
      await this.host.appendSystemText?.(s.meta.id, noticeText);
    }
    log.info('session', 'antigravity session migrated across slots', {
      sessionId: s.meta.id,
      fromSlot,
      toSlot,
      modelId: s.meta.modelId,
      ...(modelFallback ? { fromModelId: modelFallback.fromModelId } : {}),
    });
  }

  private async reconcileAntigravitySlotBeforeStart(
    s: LiveSession,
    genAtStart: number,
    epochAtStart: number,
  ): Promise<void> {
    if (!antigravityAccountPoolSupported(s.meta.engine)) return;
    const slot = s.meta.antigravityAccountSlot;
    if (slot === undefined) return;
    const recovery = this.host.agyRecovery;
    if (!recovery?.isSlotUsable || recovery.isSlotUsable(slot)) return;
    // 403/ToS 全池熔断下禁止启动前跨槽迁移或改写全局 activeSlot
    if (recovery.hasRestrictedSlot?.()) return;
    const nextSlot = recovery.pickUsableSlot?.({ excludeSlot: slot, modelId: s.meta.modelId });
    const fromLabel = this.antigravityAccountLabel(slot);
    if (nextSlot === undefined) {
      throw new Error(
        L(
          `Antigravity ${fromLabel} 不可用或已被移除，且没有其他可用账号`,
          `Antigravity ${fromLabel} is unavailable or removed, and no other usable account is available`,
        ),
      );
    }
    this.host.messageStore.flush(s.meta.id);
    await this.host.seedHistoryFor(s.meta.id, { replayOriginal: false });
    if (!this.runtimeStartStillCurrent(s, genAtStart, epochAtStart)) return;
    if (!assertAntigravityPreStartSlotValid(recovery, nextSlot, fromLabel)) return;
    const fallback = this.maybeFallbackAntigravityModel(s, nextSlot);
    const toLabel = this.antigravityAccountLabel(nextSlot);
    const notice = formatAntigravityPreStartMigrationNotice(fromLabel, toLabel, fallback);
    await this.commitAntigravitySlotMigration(s, slot, nextSlot, notice, fallback);
  }

  private async healAntigravityUnavailableAccount(
    s: LiveSession,
    err: unknown,
    genAtStart: number,
    agySwitchBudget: number,
    healBudget: number,
    opts?: { unattendedAuto?: boolean },
  ): Promise<'none' | 'slot-switched' | 'model-healed'> {
    if (!antigravityAccountPoolSupported(s.meta.engine)) return 'none';
    if (!isAntigravityModelUnavailableError(err)) return 'none';
    const failoverFn = this.host.agyRecovery.failoverModelUnavailableSlot;
    if (!failoverFn) return 'none';
    const resolveUnattendedAuto = (): boolean | undefined => {
      const liveStart = this.activeStarts.get(s.meta.id)?.unattendedAuto;
      if (liveStart === true || opts?.unattendedAuto === true) return true;
      return liveStart ?? opts?.unattendedAuto;
    };
    const res =
      agySwitchBudget > 0
        ? await failoverFn.call(this.host.agyRecovery, s.meta.id, {
            deferNotice: true,
            unattendedAuto: resolveUnattendedAuto,
          })
        : ({ kind: 'failed', reason: 'model-unavailable' } as const);
    if (!this.runtimeStartAliveForHeal(s, genAtStart)) return 'none';
    if (s.desiredModel && s.desiredModel !== s.meta.modelId) return 'none';
    if (res.kind === 'switch') {
      this.host.messageStore.flush(s.meta.id);
      await this.host.seedHistoryFor(s.meta.id, { replayOriginal: false });
      if (!this.runtimeStartAliveForHeal(s, genAtStart)) return 'none';
      if (s.desiredModel && s.desiredModel !== s.meta.modelId) return 'none';
      if (resolveUnattendedAuto() === true) return 'none';
      if (!isAntigravitySlotValidForCommit(this.host.agyRecovery, res.toSlot, res.modelId)) return 'none';
      const fromLabel = this.antigravityAccountLabel(res.fromSlot);
      const toLabel = this.antigravityAccountLabel(res.toSlot);
      await this.commitAntigravitySlotMigration(
        s,
        res.fromSlot,
        res.toSlot,
        L(
          `⚠ Antigravity ${fromLabel} 的模型 ${res.modelId} 不可用（可能 Pro 会员已失效），已自动切换到 ${toLabel} 并交接上下文。`,
          `⚠ Model ${res.modelId} is unavailable on Antigravity ${fromLabel} (Pro membership may have expired). Automatically switched to ${toLabel} and handed over context.`,
        ),
      );
      return 'slot-switched';
    }
    if (res.reason === 'model-unavailable' && healBudget > 0 && !s.desiredModel) {
      const slot = s.meta.antigravityAccountSlot ?? 1;
      const cliPath = this.host.settings.get().antigravityCliPath;
      const expectedCliVersion = cachedAntigravityVersion(cliPath);
      const key = antigravityCatalogKeyForSlot(cliPath, slot);
      const preferred = this.host.settings.get().engineDefaults?.[s.meta.engine]?.modelId;
      const pick = pickAntigravityFallbackModel({
        cliIdentity: key,
        currentModelId: s.meta.modelId,
        currentEffort: s.meta.effort,
        preferredModelId: preferred,
        expectedCliVersion,
        isModelUnavailable: this.host.agyRecovery.isSlotModelUnavailable
          ? (slug) => this.host.agyRecovery.isSlotModelUnavailable!(slot, slug)
          : undefined,
      });
      if (pick) {
        const prevModel = s.meta.modelId;
        const prevEffort = s.meta.effort;
        const available = antigravityCatalogViews(key, expectedCliVersion).map((m) => m.slug);
        s.meta.modelId = pick.modelId;
        if (pick.effort !== undefined) s.meta.effort = pick.effort;
        this.host.onEngineEvent(
          s.meta.id,
          { type: 'models.update', current: pick.modelId, available },
          this.host.adapterEpochFor(s),
        );
        if (s.meta.effort !== prevEffort) {
          this.host.forward(s.meta.id, {
            type: 'session.meta',
            patch: { modelId: pick.modelId, effort: s.meta.effort },
          });
        }
        this.host.persistMetas();
        if (this.host.getMessages(s.meta.id).length > 0) {
          await this.host.appendSystemText?.(
            s.meta.id,
            L(
              `⚠ Antigravity 所有可用账号均不支持模型 ${prevModel}，已自动回退为 ${pick.modelId} 并继续。`,
              `⚠ No usable Antigravity account supports model ${prevModel}. Automatically fell back to ${pick.modelId} and continued.`,
            ),
          );
        }
        log.warn('session', 'antigravity model unavailable across slots -> fell back to catalog model', {
          sessionId: s.meta.id,
          slot,
          from: prevModel,
          to: pick.modelId,
        });
        return 'model-healed';
      }
    }
    if ('notice' in res && res.notice) {
      await this.host.appendSystemText?.(s.meta.id, res.notice);
    }
    return 'none';
  }

  suspendIdleAdaptersForAntigravitySlot(slot: AntigravityAccountSlotId): void {
    for (const s of selectIdleAdaptersForAntigravitySlot(
      this.host.sessions.values(),
      slot,
      antigravityAccountPoolSupported,
      (item) => this.canSuspendAdapter(item, true),
    )) {
      this.suspendAdapter(s, 'credentials-changed');
    }
  }

  async reconcileInvalidatedAntigravitySlot(
    slot: AntigravityAccountSlotId,
    reason: 'removed' | 'logged-out',
  ): Promise<void> {
    await this.migrateInvalidAntigravitySessions(
      (s) => antigravityAccountPoolSupported(s.meta.engine) && !s.meta.archived && s.meta.antigravityAccountSlot === slot,
      reason,
    );
  }

  async reconcileUnavailableAntigravitySlots(): Promise<void> {
    const recovery = this.host.agyRecovery;
    if (!recovery?.hasSlot) return;
    await this.migrateInvalidAntigravitySessions(
      (s) => {
        if (!antigravityAccountPoolSupported(s.meta.engine) || s.meta.archived) return false;
        const slot = s.meta.antigravityAccountSlot;
        if (slot === undefined) return false;
        const removed = recovery.hasSlot ? !recovery.hasSlot(slot) : false;
        const loggedOut = recovery.isLoggedOut ? recovery.isLoggedOut(slot) : false;
        const unusable = slot > 1 && recovery.isSlotUsable ? !recovery.isSlotUsable(slot) : false;
        return removed || loggedOut || unusable;
      },
      'unusable',
    );
  }

  private async migrateInvalidAntigravitySessions(
    predicate: (s: LiveSession) => boolean,
    reason: 'removed' | 'logged-out' | 'unusable',
  ): Promise<void> {
    const recovery = this.host.agyRecovery;
    if (!recovery?.pickUsableSlot || recovery.hasRestrictedSlot?.()) return;
    const targets = [...this.host.sessions.values()].filter(predicate);
    let batchDirty = false;
    for (const s of targets) {
      const pending = recovery.pending?.(s.meta.id);
      if (pending) await pending.catch(() => undefined);
      if (this.host.isShuttingDown() || this.host.closingSessions.has(s.meta.id)) continue;
      if (this.host.sessions.get(s.meta.id) !== s) continue;
      if (recovery.isHandovering?.(s.meta.id)) continue;
      if (!predicate(s)) continue;
      const runMigration = async (): Promise<void> => {
        if (this.host.isShuttingDown() || this.host.closingSessions.has(s.meta.id)) return;
        if (this.host.sessions.get(s.meta.id) !== s || !predicate(s)) return;
        const fromSlot = s.meta.antigravityAccountSlot;
        if (fromSlot === undefined) return;
        const nextSlot = recovery.pickUsableSlot?.({ excludeSlot: fromSlot, modelId: s.meta.modelId });
        if (nextSlot === undefined) return;
        const active =
          s.meta.status === 'running' ||
          s.meta.status === 'awaiting' ||
          this.host.turnOpen.has(s.meta.id) ||
          this.host.isDispatching(s.meta.id);
        if (active) {
          await this.host.cancel?.(s.meta.id).catch(() => undefined);
          if (this.host.sessions.get(s.meta.id) !== s || this.host.isShuttingDown()) return;
        }
        const coldClosed =
          !s.adapter &&
          !s.starting &&
          s.meta.status === 'closed' &&
          !this.host.hasPendingWork?.(s.meta.id, false, false);
        const wasResident = this.host.messageStore.isResident(s.meta.id);
        let fallback: AntigravitySlotModelFallback | undefined;
        let committed = false;
        if (coldClosed) {
          this.host.messageStore.flush(s.meta.id);
          await this.host.seedHistoryFor(s.meta.id, { replayOriginal: false });
          if (
            isAntigravitySessionMigrationAborted({
              sessions: this.host.sessions,
              sessionId: s.meta.id,
              expected: s,
              isShuttingDown: this.host.isShuttingDown(),
              closingSessions: this.host.closingSessions,
            }) ||
            !isAntigravitySlotValidForCommit(recovery, nextSlot)
          ) {
            return;
          }
          if (s.adapter || s.starting) {
            await this.handoverAntigravityAccount(s.meta.id, nextSlot, false, false, {
              skipSeed: true,
              resolveModelFallback: true,
              onCommitted: (fb) => {
                committed = true;
                fallback = fb;
              },
            });
          } else {
            fallback = this.maybeFallbackAntigravityModel(s, nextSlot);
            if (!fallback) {
              s.meta.effort = this.clampMetaEffortForSlot(nextSlot, s.meta.modelId, s.meta.effort);
            }
            s.meta.antigravityAccountSlot = nextSlot;
            s.meta.engineSessionId = undefined;
            s.meta.engineSessionCwd = undefined;
            s.meta.towerRetainFromEngineSessionId = undefined;
            s.modelFailureCount?.clear();
            this.host.clearSessionRuntimeModels?.(s.meta.id);
            s.runtimeGen = (s.runtimeGen ?? 0) + 1;
            this.bumpAdapterEpoch(s);
            batchDirty = true;
            committed = true;
            this.host.persistMetas();
            this.host.forward(s.meta.id, {
              type: 'session.meta',
              patch: {
                antigravityAccountSlot: nextSlot,
                engineSessionId: '',
                engineSessionCwd: '',
                modelId: s.meta.modelId,
                ...(s.meta.effort !== undefined ? { effort: s.meta.effort } : {}),
              },
            });
          }
        } else {
          await this.handoverAntigravityAccount(s.meta.id, nextSlot, false, false, {
            resolveModelFallback: true,
            onCommitted: (fb) => {
              committed = true;
              fallback = fb;
            },
          });
        }
        if (!committed) return;
        if (fallback) {
          this.host.onEngineEvent(
            s.meta.id,
            { type: 'models.update', current: fallback.toModelId, available: fallback.available },
            this.host.adapterEpochFor(s),
          );
        }
        if (this.host.getMessages(s.meta.id).length > 0) {
          const fromLabel = this.antigravityAccountLabel(fromSlot);
          const toLabel = this.antigravityAccountLabel(nextSlot);
          try {
            await this.host.appendSystemText?.(
              s.meta.id,
              formatAntigravityInvalidatedMigrationNotice(fromLabel, toLabel, reason, fallback),
            );
          } catch (err) {
            log.warn('session', 'antigravity migration notice failed', { sessionId: s.meta.id, toSlot: nextSlot }, err instanceof Error ? err : undefined);
          }
        }
        if (coldClosed && !wasResident) {
          void this.host.messageStore.evict(s.meta.id).catch(() => undefined);
        }
      };
      try {
        if (recovery.runManualHandover) {
          await recovery.runManualHandover(s.meta.id, runMigration);
        } else {
          await runMigration();
        }
      } catch (err) {
        log.warn('session', 'antigravity slot migration skipped after lock conflict', { sessionId: s.meta.id }, err instanceof Error ? err : undefined);
      } finally {
        if (this.host.sessions.has(s.meta.id) && !this.host.isShuttingDown()) {
          this.host.onRuntimeIdle?.(s.meta.id);
        }
      }
    }
    if (batchDirty && !this.host.isShuttingDown()) {
      await this.host.persistMetasNow();
    }
  }

  adapterEventSink(sessionId: string, adapterEpoch: number): (event: EngineEvent) => void {
    return (event: EngineEvent): void => this.host.onEngineEvent(sessionId, event, adapterEpoch);
  }
}
