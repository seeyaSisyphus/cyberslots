import { mkdirSync } from 'node:fs';
import { mkdir as mkdirAsync } from 'node:fs/promises';
import { join } from 'node:path';

import { projectSessionCapabilities } from '@shared/engineCapabilities';
import { redactErrorRaw } from '@shared/errorDetail';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import type { AntigravityAccountSlotId } from '@shared/antigravity';
import type { AppSettings, EngineEvent, EngineId, GoalInfo, SessionMeta, SessionWorktree, UnifiedMessage } from '@shared/types';
import { usageSeedFromMessages } from '@shared/usageSeed';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import type { UsageLedger, UsageRow } from '../../usage/usageLedger';
import { workspacePathKey } from '../../workspace/workspacePaths';
import type { AntigravityRecovery } from '../antigravity/antigravityRecovery';
import { asContextWindowAware, asTelemetryReadable, type FacetedEngineAdapter } from '../EngineAdapter';
import { auditAdapterCapabilities } from '../engineCapabilityAudit';
import { attributeStartupError } from '../engineError';
import { hasUnsettledToolCards } from '../historyRecovery';
import type { RetryChain } from '../lifecycle/retryChain';
import type { MessageStartupFacts, MessageStore } from '../messageStore';
import { isModelNotFoundError, pickReplacementModel } from '../modelHeal';
import { CWD_BOUND_SESSION_ENGINES, cwdBoundResumeBlocked } from '../sessionCwdBinding';
import { emitRehomeOutcome, type CwdRehomeHost } from '../sessionRehome';
import type { TurnInvariantMonitor } from '../turnInvariantMonitor';
import type { SeedStats } from '../historySeed';
import type { TurnErrorEntry } from './sessionTypes';
import type { TurnClock } from './turnClock';
import type { SteerEchoTracker } from './steerEchoTracker';
import {
  ADAPTER_DISPOSE_WAIT_MS,
  assertSpawnCwd,
  type EngineHandoverReceipt,
  type LiveSession,
  WorkspaceMissingError,
} from './sessionTypes';

export interface RuntimeLifecycleHost {
  readonly sessions: Map<string, LiveSession>;
  readonly settings: { get: () => Pick<AppSettings, 'workspaceAutoTrust' | 'engineDefaults'> };
  readonly userDataDir: string;
  readonly messageStore: Pick<MessageStore, 'readStartupFactsAsync' | 'isResident' | 'evict' | 'flushAll' | 'flush'>;
  readonly turnInvariants: Pick<TurnInvariantMonitor, 'reset' | 'forget'>;
  readonly agyRecovery: Pick<AntigravityRecovery, 'pending' | 'dispose'>;
  readonly turnClock: Pick<TurnClock, 'forgetSession' | 'clearAll'>;
  readonly steerEcho: Pick<SteerEchoTracker, 'hasPending'>;
  readonly usageLedger: Pick<UsageLedger, 'flush'>;
  readonly usageRollbackLedger: Pick<UsageLedger, 'flush'>;
  readonly usageCheckpointLedger: Pick<UsageLedger, 'append' | 'flush'>;
  readonly closingSessions: Set<string>;
  readonly undoingSessions: Set<string>;
  readonly adapterDisposals: Map<string, Promise<void>>;
  readonly turnIdBase: Map<string, number>;
  readonly lastUsageSnapshot: Map<string, { used: number; size: number }>;
  readonly inFlightTurn: Map<
    string,
    { turnId: number; engine: EngineId; model: string; lastWritten?: { calls: number; input: number; output: number; cached: number } }
  >;
  readonly turnOpen: Set<string>;
  readonly turnFresh: Set<string>;
  readonly liveSnippets: Map<string, string>;
  readonly turnError: Map<string, TurnErrorEntry>;
  readonly userStopPending: Set<string>;
  readonly retryChains: Map<string, RetryChain>;
  readonly retryPromptMarkers: Map<string, string>;
  readonly handoverReceipts: Map<string, EngineHandoverReceipt>;
  readonly goalStatus: Map<string, GoalInfo['status']>;
  readonly runtimeWireRecorders: Map<string, unknown>;
  isShuttingDown: () => boolean;
  setShuttingDown: (value: boolean) => void;
  isDispatching: (sessionId: string) => boolean;
  hasPendingDispatchAbort: (sessionId: string) => boolean;
  require: (sessionId: string) => LiveSession;
  ensureRuntime: (s: LiveSession) => Promise<void>;
  startRuntime: (s: LiveSession) => Promise<void>;
  buildAdapter: (
    meta: SessionMeta,
    resumeSessionId: string | undefined,
    startupFacts: MessageStartupFacts | undefined,
    adapterEpoch: number,
  ) => Promise<FacetedEngineAdapter>;
  injectPendingNativeHandover: (s: LiveSession, adapter: FacetedEngineAdapter) => Promise<void>;
  seedHistoryFor: (
    sessionId: string,
    opts?: { replayOriginal?: boolean },
  ) => Promise<{ wrote: boolean; budget?: number; stats?: SeedStats }>;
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
  checkpointRow: (
    turnId: UsageRow['turnId'],
    model: string,
    apiCalls: number,
    input: number,
    output: number,
    cached: number,
    contextUsed: UsageRow['contextUsed'],
    ts: number,
    engine?: UsageRow['engine'],
    byModel?: UsageRow['byModel'],
    durationMs?: number,
    toolCalls?: number,
  ) => UsageRow;
  flushBatch: () => void;
  persistMetas: () => void;
  persistMetasNow: () => Promise<void>;
  persistUsageRowCacheNow: () => Promise<void>;
  clearBackgroundTimers: () => void;
  disposeAccountPool: () => Promise<void>;
  setActiveAccountSlot: (slot: AntigravityAccountSlotId) => void;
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
  onRuntimeIdle?: (sessionId: string) => void;
  readonly worktree: {
    ensureAlive: (wt: SessionWorktree) => Promise<void>;
    markOwnership: (wt: SessionWorktree, owner: { sessionId: string; engine: EngineId }) => Promise<void>;
  };
  readonly trust: {
    isTrusted: (engine: EngineId, cwd: string) => Promise<{ trusted: boolean }>;
    confirm: (engine: EngineId, cwd: string) => Promise<unknown>;
  };
  createUntrustedWorkspaceError: (engine: EngineId, cwd: string) => Error;
  isMissingResumeTarget: (engine: EngineId, engineSessionId: string) => boolean;
  matchesLiveSessionRef: (engine: EngineId, cwd: string, priorId: string, newId: string) => boolean;
  supportsModelNotFoundHeal: (engine: EngineId) => boolean;
  refreshOmpCatalog: () => Promise<{ models?: Array<{ slug: string }> } | null | undefined>;
}

/** 引擎运行时生命周期：懒唤醒、并发/节流启动、模型自愈、空闲挂起与优雅退出。 */
export class SessionRuntimeLifecycle {
  private static readonly SPAWN_MIN_GAP_MS = 800;
  private readonly MAX_CONCURRENT_SPAWNS = 2;
  private readonly MAX_RESIDENT_ADAPTERS = 6;
  private readonly ADAPTER_IDLE_TTL_MS = 10 * 60 * 1000;
  private activeSpawns = 0;
  private spawnQueue: Array<() => void> = [];
  private lastSpawnAt = 0;

  constructor(private readonly host: RuntimeLifecycleHost) {}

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
      }
    });
    s.starting = tracked;
    return tracked;
  }

  async ensureRuntime(s: LiveSession): Promise<void> {
    this.noteAdapterUse(s);
    if (this.host.isShuttingDown()) {
      throw new Error(L('应用正在退出，引擎已停止', 'The app is shutting down — the engine has stopped'));
    }
    if (this.host.closingSessions.has(s.meta.id)) {
      throw new Error(L('会话正在关闭，请稍后重试', 'Session is closing — try again shortly'));
    }
    const genAtAwait = s.runtimeGen ?? 0;
    let awaitedStarting = false;
    if (s.starting) {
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
    await this.trackStarting(s, this.host.startRuntime(s));
  }

  async warmUp(sessionId: string): Promise<void> {
    await this.host.agyRecovery.pending(sessionId);
    const s = this.host.sessions.get(sessionId);
    if (!s || s.adapter) return;
    await this.host.ensureRuntime(s).catch(() => undefined);
  }

  async startRuntime(s: LiveSession): Promise<void> {
    if (this.host.isShuttingDown()) {
      throw new Error(L('应用正在退出，引擎已停止', 'The app is shutting down — the engine has stopped'));
    }
    if (this.host.closingSessions.has(s.meta.id)) {
      throw new Error(L('会话正在关闭，请稍后重试', 'Session is closing — try again shortly'));
    }
    const startTs = Date.now();
    this.noteAdapterUse(s);
    if (s.meta.worktree) {
      await this.host.worktree.ensureAlive(s.meta.worktree);
      await this.host.worktree.markOwnership(s.meta.worktree, { sessionId: s.meta.id, engine: s.meta.engine }).catch((err) => {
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
    if (s.meta.cwd && !this.isScratchChatDir(s.meta) && !(await this.host.trust.isTrusted(s.meta.engine, s.meta.cwd)).trusted) {
      if (this.host.settings.get().workspaceAutoTrust) await this.host.trust.confirm(s.meta.engine, s.meta.cwd);
      else throw this.host.createUntrustedWorkspaceError(s.meta.engine, s.meta.cwd);
    }
    if (this.activeSpawns >= this.MAX_CONCURRENT_SPAWNS) {
      await new Promise<void>((resolve) => this.spawnQueue.push(resolve));
    }
    const gapMs = this.lastSpawnAt + SessionRuntimeLifecycle.SPAWN_MIN_GAP_MS - Date.now();
    if (gapMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, gapMs));
    this.lastSpawnAt = Date.now();
    this.activeSpawns += 1;
    try {
      await this.startRuntimeInner(s);
    } finally {
      this.activeSpawns -= 1;
      this.spawnQueue.shift()?.();
    }
  }

  async startRuntimeInner(s: LiveSession, healBudget = 1): Promise<void> {
    if (this.host.isShuttingDown()) {
      throw new Error(L('应用正在退出，引擎已停止', 'The app is shutting down — the engine has stopped'));
    }
    if (this.host.closingSessions.has(s.meta.id)) {
      throw new Error(L('会话正在关闭，请稍后重试', 'Session is closing — try again shortly'));
    }
    s.closedByUser = false;
    const wasResume = !!s.meta.engineSessionId;
    const priorEngineSessionId = s.meta.engineSessionId;
    const wasCwdRehome = cwdBoundResumeBlocked(s.meta, priorEngineSessionId);
    const startTs = Date.now();
    const genAtStart = s.runtimeGen ?? 0;
    const epochAtStart = s.adapterEpoch ?? 0;

    if (s.modelFailureCount && s.meta.modelId) {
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
    try {
      await this.awaitAdapterDisposal(s.meta.id);
      if (
        s.meta.engineSessionId &&
        !s.meta.forkPendingFromId &&
        !s.meta.nativeHandoverPending &&
        this.host.isMissingResumeTarget(s.meta.engine, s.meta.engineSessionId)
      ) {
        log.warn('session', 'resume target transcript missing — starting fresh with seeded history', {
          sessionId: s.meta.id,
          staleEngineSessionId: s.meta.engineSessionId,
        });
        s.meta.engineSessionId = undefined;
      }
      const startupFacts = await this.host.messageStore.readStartupFactsAsync(
        s.meta.id,
        (candidate) => usageSeedFromMessages([candidate], s.meta.contextWindow) !== null,
      );
      adapter = await this.host.buildAdapter(s.meta, s.meta.engineSessionId, startupFacts, epochAtStart);
      if (!this.runtimeStartStillCurrent(s, genAtStart, epochAtStart)) {
        log.info('session', 'engine runtime start raced reset, disposing', {
          sessionId: s.meta.id,
          engine: s.meta.engine,
        });
        await adapter.dispose().catch(() => undefined);
        return;
      }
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
        patch: { capabilities: s.meta.capabilities },
      });

      if (!s.modelFailureCount) {
        s.modelFailureCount = new Map<string, number>();
      }

      const { engineSessionId } = await adapter.start();
      if (s.adapter !== adapter || !this.runtimeStartStillCurrent(s, genAtStart, epochAtStart)) {
        log.info('session', 'engine runtime start raced close, disposing', { sessionId: s.meta.id, engine: s.meta.engine });
        if (s.adapter === adapter) this.detachAdapter(s);
        await adapter.dispose().catch(() => undefined);
        return;
      }
      s.meta.engineSessionId = engineSessionId;
      s.meta.towerRetainFromEngineSessionId = undefined;
      if (engineSessionId && s.meta.forkPendingFromId) {
        s.meta.forkPendingFromId = undefined;
        s.meta.forkPendingLastTurnId = undefined;
      }
      if (CWD_BOUND_SESSION_ENGINES.has(s.meta.engine)) s.meta.engineSessionCwd = s.meta.cwd;
      await this.host.injectPendingNativeHandover(s, adapter);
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
        (!pendingSeed || !isForkBranch) &&
        startupFacts.hasHistory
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
          } else {
            await this.host.announceSeedDowngrade(s.meta.id, s.meta.engine, seeded.stats, seeded.budget ?? 0);
          }
        }
      }
      if (!this.runtimeStartStillCurrent(s, genAtStart, epochAtStart)) {
        log.info('session', 'engine runtime start raced reset, skipping status writeback', {
          sessionId: s.meta.id,
          engine: s.meta.engine,
        });
        if (s.adapter === adapter) {
          this.detachAdapter(s);
          await adapter.dispose().catch(() => undefined);
        }
        return;
      }
      s.meta.status = 'idle';
      this.host.persistMetas();
      log.info('session', 'engine runtime ready', {
        sessionId: s.meta.id,
        engine: s.meta.engine,
        engineSessionId,
        resumed: wasResume,
        ms: Date.now() - startTs,
      });

      if (s.modelFailureCount && s.meta.modelId) {
        s.modelFailureCount.delete(s.meta.modelId);
      }

      void this.host.seedUsageOnStart(s, startupFacts).catch((err) => {
        log.warn('session', 'usage seed on start failed', { sessionId: s.meta.id }, err);
      });
      this.host.forward(s.meta.id, { type: 'session.status', status: 'idle' });
      this.host.sweepIdleAdapters();
    } catch (err) {
      const modelErrorCandidate =
        this.host.supportsModelNotFoundHeal(s.meta.engine) &&
        isModelNotFoundError(err instanceof Error ? err.message : String(err));
      const stillCurrent = modelErrorCandidate
        ? this.runtimeStartAliveForHeal(s, genAtStart)
        : this.runtimeStartStillCurrent(s, genAtStart, epochAtStart);
      if (!stillCurrent) {
        log.info('session', 'engine runtime start raced close, late failure dropped', {
          sessionId: s.meta.id,
          engine: s.meta.engine,
          ms: Date.now() - startTs,
        });
        if (s.adapter === adapter) this.detachAdapter(s);
        if (adapter) await adapter.dispose().catch(() => undefined);
        return;
      }
      if (healBudget > 0) {
        const healed = await this.healUnavailableModel(s, err, genAtStart);
        if (!this.runtimeStartAliveForHeal(s, genAtStart)) {
          log.info('session', 'model heal raced close, late failure dropped', {
            sessionId: s.meta.id,
            engine: s.meta.engine,
          });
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
            if (adapter) await adapter.dispose().catch(() => undefined);
            return;
          }
          if (adapter) await adapter.dispose().catch(() => undefined);
          if (!this.runtimeStartAliveForHeal(s, genAtStart)) {
            log.info('session', 'model heal retry raced close, dropped', {
              sessionId: s.meta.id,
              engine: s.meta.engine,
            });
            return;
          }
          return this.startRuntimeInner(s, healBudget - 1);
        }
      }
      this.host.flushBackgroundUsage(s.meta.id, adapter ?? s.adapter);
      this.detachAdapter(s);
      this.reportRuntimeStartFailure(s.meta, Date.now() - startTs, err, adapter ? 'start' : 'build');
      if (adapter) await adapter.dispose().catch(() => undefined);
      throw err;
    }
  }

  private runtimeStartStillCurrent(s: LiveSession, genAtStart: number, epochAtStart: number): boolean {
    return (
      this.host.sessions.get(s.meta.id) === s &&
      (s.runtimeGen ?? 0) === genAtStart &&
      (s.adapterEpoch ?? 0) === epochAtStart
    );
  }

  private runtimeStartAliveForHeal(s: LiveSession, genAtStart: number): boolean {
    return (
      this.host.sessions.get(s.meta.id) === s &&
      (s.runtimeGen ?? 0) === genAtStart &&
      !s.closedByUser &&
      !this.host.isShuttingDown()
    );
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
    s.adapterEpoch = (s.adapterEpoch ?? 0) + 1;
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

  canSuspendAdapter(s: LiveSession): boolean {
    if (!s.adapter || s.starting) return false;
    if (s.meta.status !== 'idle') return false;
    const id = s.meta.id;
    if (!sessionPolicyFor(s.meta).suspendable) return false;
    if (this.host.isDispatching(id)) return false;
    if (this.host.hasPendingDispatchAbort(id)) return false;
    if (this.host.hasPendingSteer(id)) return false;
    if (this.host.steerEcho.hasPending(id)) return false;
    if (this.host.undoingSessions.has(id)) return false;
    if (this.host.turnOpen.has(id)) return false;
    if (this.host.goalStatus.get(id) && this.host.goalStatus.get(id) !== 'complete') return false;
    if (s.bgAlive > 0 || s.bgPending > 0) return false;
    if (this.host.messageStore.isResident(id) && hasUnsettledToolCards(this.host.getMessages(id))) return false;
    return true;
  }

  sweepIdleAdapters(): void {
    const now = Date.now();
    const idle = [...this.host.sessions.values()]
      .filter((s) => this.canSuspendAdapter(s))
      .sort((a, b) => a.adapterLastUsedAt - b.adapterLastUsedAt);
    if (idle.length === 0) return;

    const expired = idle.filter((s) => now - s.adapterLastUsedAt >= this.ADAPTER_IDLE_TTL_MS);
    const totalToSuspend = Math.max(0, idle.length - this.MAX_RESIDENT_ADAPTERS);
    const overCap = idle.slice(0, totalToSuspend);
    const selected = new Set([...expired, ...overCap]);
    for (const s of selected) {
      this.suspendAdapter(s, 'idle-sweep');
    }
  }

  suspendAdapter(s: LiveSession, reason: string): void {
    const adapter = s.adapter;
    if (!adapter) return;
    this.markRetiredEpoch(s);
    this.bumpAdapterEpoch(s);
    this.host.flushBackgroundUsage(s.meta.id, adapter);
    this.host.resetEngineBgTasks(s);
    s.adapter = undefined;
    log.info('session', 'suspending engine adapter', {
      sessionId: s.meta.id,
      engine: s.meta.engine,
      reason,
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
    void this.host.messageStore.evict(id);
  }

  async awaitAdapterDisposal(sessionId: string): Promise<void> {
    const pending = this.host.adapterDisposals.get(sessionId);
    if (!pending) return;
    await Promise.race([pending, new Promise<void>((r) => setTimeout(r, ADAPTER_DISPOSE_WAIT_MS))]);
  }

  async rehomeRuntime(s: LiveSession, adapter: FacetedEngineAdapter | undefined): Promise<void> {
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
    this.host.turnInvariants.reset(s.meta.id);
    this.host.inFlightTurn.delete(s.meta.id);
    this.host.turnOpen.delete(s.meta.id);
    this.host.turnFresh.delete(s.meta.id);
    this.host.liveSnippets.delete(s.meta.id);
    this.host.turnClock.forgetSession(s.meta.id);
    this.host.turnError.delete(s.meta.id);
    this.host.userStopPending.delete(s.meta.id);
    this.bumpAdapterEpoch(s);
    await this.host.startRuntime(s);
  }

  async disposeAll(): Promise<void> {
    this.host.setShuttingDown(true);
    this.host.clearTurnOrdering?.();
    await this.host.agyRecovery.dispose();
    this.host.clearBackgroundTimers();
    for (const chain of this.host.retryChains.values()) chain.dispose();
    this.host.retryChains.clear();
    this.host.retryPromptMarkers.clear();
    this.host.turnError.clear();
    this.host.handoverReceipts.clear();
    for (const [sessionId, inflight] of this.host.inFlightTurn) {
      const snap = asTelemetryReadable(this.host.sessions.get(sessionId)?.adapter)?.snapshotInFlightUsage?.();
      if (!snap || snap.inputTokens + snap.outputTokens + snap.cachedInputTokens === 0) continue;
      const row = this.host.checkpointRow(
        inflight.turnId,
        inflight.model,
        snap.apiCalls || 1,
        snap.inputTokens,
        snap.outputTokens,
        snap.cachedInputTokens,
        snap.contextUsed,
        Date.now(),
        inflight.engine,
        snap.byModel,
        snap.durationMs,
        snap.toolCalls,
      );
      void this.host.usageCheckpointLedger.append(sessionId, inflight.engine, [row], { merge: true });
    }
    this.host.inFlightTurn.clear();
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
      s.adapter = undefined;
      this.host.turnInvariants.forget(sessionId);
    }
    this.host.runtimeWireRecorders.clear();
    await this.host.messageStore.flushAll();
    await this.host.usageLedger.flush();
    await this.host.usageRollbackLedger.flush();
    await this.host.usageCheckpointLedger.flush();
    await this.host.persistUsageRowCacheNow();
    await this.host.persistMetasNow();
    await this.host.disposeAccountPool();
  }

  async handoverAntigravityAccount(sessionId: string, slot: AntigravityAccountSlotId, replayOriginal: boolean): Promise<void> {
    this.host.messageStore.flush(sessionId);
    await this.host.seedHistoryFor(sessionId, { replayOriginal });
    const s = this.host.require(sessionId);
    s.meta.antigravityAccountSlot = slot;
    s.meta.engineSessionId = undefined;
    s.meta.engineSessionCwd = undefined;
    s.meta.towerRetainFromEngineSessionId = undefined;
    await this.host.persistMetasNow();
    await this.host.close(sessionId);
    this.host.setActiveAccountSlot(slot);
    this.host.forward(sessionId, { type: 'session.meta', patch: { antigravityAccountSlot: slot, engineSessionId: '', engineSessionCwd: '' } });
  }

  adapterEventSink(sessionId: string, adapterEpoch: number): (event: EngineEvent) => void {
    return (event: EngineEvent): void => this.host.onEngineEvent(sessionId, event, adapterEpoch);
  }
}
