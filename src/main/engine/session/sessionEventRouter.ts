import { randomUUID } from 'node:crypto';

import { MainEnvelopeSequencer, type EngineEventLane } from '@shared/envelopeSequence';
import {
  isEngineStreamEvent,
  isHostSessionEvent,
  isProductFeatureEvent,
  type EngineStreamEvent,
  type HostSessionEvent,
  type ProductFeatureEvent,
} from '@shared/engineEventOwnership';
import {
  encodeRuntimeFoldWirePatch,
  foldSessionRuntime,
  type RuntimeFoldWirePatch,
  type SessionRuntimeFoldState,
} from '@shared/sessionRuntimeFold';
import type {
  AppSettings,
  EngineEvent,
  EngineEventEnvelope,
  EngineId,
  GoalInfo,
  PermissionMode,
  PromptDeliveryResult,
  SessionMeta,
  SessionWorktree,
  SlashCommandInfo,
  SwarmSnapshot,
  TowerSnapshot,
  UnifiedMessage,
} from '@shared/types';
import { AUTOMATED_PROMPT_BLOCKED, planModeSupported } from '@shared/types';
import { cleanGoalObjective } from '@shared/goal';
import { advanceGoalClock, type GoalClock } from '@shared/goalDuration';
import { IPC } from '@shared/ipc';
import { buildFoldCtx } from '@shared/foldContext';
import type { FoldCtx } from '@shared/messageFold';
import type { MessageOp } from '@shared/messageOps';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { L } from '../../i18n';
import { reconcileEngineExited } from './backgroundLivenessReconciler';
import { log } from '../../log/logger';
import type { NotifyOptions } from '../../notify';
import { asCancelableEngineRetry, asContextWindowAware } from '../EngineAdapter';
import { isSameWorkspacePath, workspacePathKey } from '../../workspace/workspacePaths';
import type { PromptOrigin } from '../automatedPromptGuard';
import { isBackgroundTaskEvent, type BackgroundTaskRegistry } from '../backgroundTaskRegistry';
import type { ChangeTracker } from '../changeTracker';
import { serializeHandoverHistory } from '../compactionHistory';
import { CONTEXT_OVERFLOW_CODE, parseContextOverflowError } from '../contextOverflowError';
import { trackToolUpsertAttribution } from '../fileMutationRisk';
import { DEFAULT_RETRY_KERNEL_PROFILE, isStopReasonRetryable } from '../ir';
import { RetryChain, type RetryCancelReason, type RetryRecord } from '../lifecycle/retryChain';
import type { MessageStore } from '../messageStore';
import { createDomainEventPort, type SessionDomainEventPort } from './domainEventPort';
import { CWD_BOUND_SESSION_ENGINES } from '../sessionCwdBinding';
import type { TurnInvariantMonitor } from '../turnInvariantMonitor';
import { classifyTurnError, TURN_RETRY_TEXT } from '../turnRetry';
import { formatLiveTextSnippet, formatToolUpsert, isTowerToolEvent } from './sessionPersistenceHelpers';
import { isSwarmSnapshotTriggerEvent } from './sessionSwarmCoordinator';
import { markEventProducerEpoch, type CommandCausalityTracker } from './commandCausality';
import type { SessionQueueCoordinator } from './sessionQueueCoordinator';
import type { TurnOrdering } from './turnOrdering';
import { captureDeferredStartEvent, type LiveSession, type RenderTarget, type TurnErrorEntry } from './sessionTypes';

export interface RuntimeSnap {
  models?: { current: string; available: string[] };
  thinking?: { current: string; available: string[]; model?: string };
  modes?: { current: PermissionMode; available: PermissionMode[]; planMode: boolean };
  commands?: SlashCommandInfo[];
}

export interface EventRouterHost {
  readonly sessions: Map<string, LiveSession>;
  readonly settings: { get: () => Pick<AppSettings, 'errorRetry' | 'notifications' | 'language'> };
  readonly messageStore: Pick<MessageStore, 'fold' | 'append' | 'flush' | 'snapshot' | 'digestOf'>;
  readonly changes: Pick<
    ChangeTracker,
    | 'noteTurnEnded'
    | 'scanTurnEnd'
    | 'onTurnStart'
    | 'rebindRoot'
    | 'noteFileCapable'
    | 'noteShellPaths'
    | 'noteOpaqueWrite'
    | 'noteEdit'
    | 'noteToolTerminal'
  >;
  readonly turnInvariants: Pick<TurnInvariantMonitor, 'observe'>;
  readonly turnOrdering: Pick<
    TurnOrdering,
    'dropRetiredEvent' | 'beforeEngineEvent' | 'retireTurn' | 'dispatchOwnerFor' | 'completeTurnStart'
  >;
  readonly turnError: Map<string, TurnErrorEntry>;
  readonly retryChains: Map<string, RetryChain>;
  readonly userStopPending: Set<string>;
  readonly retryPromptMarkers: Map<string, string>;
  readonly foldPrevPlanMode: Map<string, boolean>;
  readonly runtimeSnaps: Map<string, RuntimeSnap>;
  readonly lastUsageSnapshot: Map<string, { used: number; size: number }>;
  readonly usageSeedCache: Map<string, { stamp: string; used: number | undefined }>;
  readonly seedPreserve: Set<string>;
  readonly seedErroredTurns: Set<string>;
  readonly seedInflight: Map<string, Promise<unknown>>;
  readonly deferredCompletion: Set<string>;
  readonly scanSettle: Map<string, Promise<void>>;
  readonly goalDispatchInFlight: Set<string>;
  readonly goalStatus: Map<string, GoalInfo['status']>;
  readonly goalClocks: Map<string, GoalClock>;
  readonly pendingGoalDoneMsg: Map<string, UnifiedMessage>;
  readonly steerCancelInFlight: Map<string, { forwarded: boolean; refs: number }>;
  readonly turnText: Map<string, string>;
  readonly turnOpen: Set<string>;
  readonly turnFresh: Set<string>;
  readonly turnFallback: Map<string, string>;
  readonly turnPlanDoc: Map<string, string>;
  readonly liveSnippets: Map<string, string>;
  readonly batchWindowMs: number;
  isShuttingDown: () => boolean;
  getTarget: () => RenderTarget | undefined;
  notify: (opts: NotifyOptions) => void;
  uniqueWorktreeEntries: (wt: SessionWorktree) => ReadonlyArray<{ path: string; repoRoot: string }>;
  getBatchQueue: () => EngineEventEnvelope[];
  setBatchQueue: (queue: EngineEventEnvelope[]) => void;
  getBatchTimer: () => ReturnType<typeof setTimeout> | null;
  setBatchTimer: (timer: ReturnType<typeof setTimeout> | null) => void;
  getEngineEventTap: () => ((batch: EngineEventEnvelope[]) => void) | undefined;
  bgTasksFor: (sessionId: string) => BackgroundTaskRegistry | undefined;
  withSessionTurnId: (sessionId: string, event: EngineEvent) => EngineEvent;
  observeAgyRecovery: (sessionId: string, event: EngineEvent) => void;
  trackTurnOutputDuration: (sessionId: string, event: EngineEvent) => EngineEvent;
  trackUsageCheckpoint: (sessionId: string, event: EngineEvent) => void;
  noteAdapterUse: (s: LiveSession) => void;
  recordSubagentApplyEvidence: (engine: EngineId, evidence: 'ack' | 'assumed') => void;
  stampTurnClock: (sessionId: string) => void;
  clearTurnClock: (sessionId: string) => void;
  flushBackgroundUsage: (sessionId: string, adapter?: LiveSession['adapter']) => void;
  markRetiredEpoch: (s: LiveSession, epoch?: number) => void;
  bumpAdapterEpoch: (s: LiveSession) => number;
  persistMetas: () => void;
  sweepIdleAdapters: () => void;
  flushEngineSubagentApply: (engine: EngineId) => void;
  deliverSessionSystemNote: (sessionId: string, note: UnifiedMessage) => void;
  getMessages: (sessionId: string) => UnifiedMessage[];
  seedHistoryFor: (sessionId: string) => Promise<unknown>;
  noteRuntimeSnap: (sessionId: string, patch: Partial<RuntimeSnap>) => void;
  syncContextWindowForModel: (sessionId: string, modelId?: string) => void;
  scheduleDeferredRealize: (sessionId: string) => void;
  queueBgNotice: (sessionId: string, name?: string) => void;
  announceGoalDone: (sessionId: string, objective: string, timeUsedSeconds: number) => void;
  flushPendingSteerEcho: (sessionId: string, messageId: string, turnId?: number) => void;
  cancelPendingSteerEcho: (sessionId: string, messageId: string) => void;
  notifyBuiltinMcpTurnEnded: (sessionId: string) => void;
  replaySeedBudgetForSync: (sessionId: string) => number;
  queueSeedDocumentUpgrade: (sessionId: string, seed: string) => void;
  notifySubagentApply?: (engine: EngineId) => void;
  refreshTowerSnapshot: (sessionId: string) => Promise<TowerSnapshot>;
  dropTowerSnapshot: (sessionId: string) => void;
  refreshSwarmSnapshot?: (sessionId: string) => Promise<SwarmSnapshot | null>;
  onIncidentTrigger?: (sessionId: string, trigger: 'watchdog-kill' | 'adapter-exit', detail: string) => void;
  emitLiveSnippet: (sessionId: string, snippet: string) => void;
  emitLocal: (sessionId: string, event: EngineEvent) => void;
  forward: (sessionId: string, event: EngineEvent) => void;
  onEngineEvent: (sessionId: string, event: EngineEvent, adapterEpoch?: number) => void;
  prompt: (
    sessionId: string,
    text: string,
    attachments?: string[],
    effort?: string,
    systemPrompt?: string,
    origin?: PromptOrigin,
    opts?: { displayText?: string },
  ) => Promise<PromptDeliveryResult>;
  readonly commandCausality?: Pick<
    CommandCausalityTracker,
    'bindTurnStarted' | 'settleByTurn' | 'reopenTurnForRetry' | 'settleDispatched'
  > &
    Partial<Pick<CommandCausalityTracker, 'deferTurnSettlement' | 'flushDeferredSettlement'>>;
  readonly queueCoordinator?: Pick<
    SessionQueueCoordinator,
    | 'onTurnStarted'
    | 'onTurnEnded'
    | 'onSteerConfirmed'
    | 'onSteerCancelled'
    | 'onUserEcho'
    | 'onRetrySettledOrDismissed'
    | 'onBackgroundIdleTimeout'
  > &
    Partial<Pick<SessionQueueCoordinator, 'onSessionStatus' | 'onGoalSettled'>>;
  onTurnSettledWithCommand?: (
    sessionId: string,
    event: Extract<EngineStreamEvent, { type: 'turn.ended' }>,
    commandId?: string,
  ) => void;
}

/** 运行时事件路由器：世代过滤、三层归属分发、重试状态机、合批转发与回合文本跟踪。 */
export class SessionEventRouter {
  readonly domainEvents: SessionDomainEventPort = createDomainEventPort();
  private readonly sequencer = new MainEnvelopeSequencer();
  private readonly runtimeFolds = new Map<string, SessionRuntimeFoldState>();
  private adapterEpochDrops = 0;
  private readonly adapterEpochWarnAt = new Map<string, number>();
  private readonly adapterEpochDropsSinceWarn = new Map<string, number>();
  private readonly localListeners = new Map<string, Set<(event: EngineEvent) => void>>();
  private readonly metaListeners = new Set<() => void>();

  constructor(private readonly host: EventRouterHost) {}

  getAdapterEpochDrops(): number {
    return this.adapterEpochDrops;
  }

  forgetSessionEpochWarn(sessionId: string): void {
    this.adapterEpochWarnAt.delete(sessionId);
    this.adapterEpochDropsSinceWarn.delete(sessionId);
  }

  /** 会话回收时清除纯运行时折叠投影（保留 monotonic sequence 游标防关闭前帧倒序）。 */
  forgetRuntimeFold(sessionId: string): void {
    this.runtimeFolds.delete(sessionId);
  }

  /** 会话删除/清理入口（契约 448）：统一释放该会话的全部监听与世代告警节流状态。 */
  forgetSession(sessionId: string): void {
    this.clearSessionListeners(sessionId);
    this.forgetSessionEpochWarn(sessionId);
    this.sequencer.forgetSession(sessionId);
    this.runtimeFolds.delete(sessionId);
  }

  /** 应用退出（disposeAll，契约 448）：清定时器、退还剩余在途批处理远程队列并清空监听映射。 */
  clearAll(): void {
    const batchTimer = this.host.getBatchTimer();
    if (batchTimer) {
      clearTimeout(batchTimer);
      this.host.setBatchTimer(null);
    }
    const pendingBatch = this.host.getBatchQueue();
    if (pendingBatch.length > 0) {
      this.host.setBatchQueue([]);
    }
    this.adapterEpochWarnAt.clear();
    this.adapterEpochDropsSinceWarn.clear();
    this.localListeners.clear();
    this.metaListeners.clear();
    this.runtimeFolds.clear();
    this.sequencer.bumpEpoch();
    this.domainEvents.clear();
  }

  // ---------------------------------------------------------- turn retry

  private retryEnabledFor(s: LiveSession): boolean {
    if (!this.host.settings.get().errorRetry.enabled) return false;
    if (!sessionPolicyFor(s.meta).retryable) return false;
    if (s.meta.archived) return false;
    return true;
  }

  private emitRetryEvent(sessionId: string, event: HostSessionEvent): void {
    const meta = this.host.sessions.get(sessionId)?.meta;
    if (meta) this.maybeNotify(meta, event);
    this.host.emitLocal(sessionId, event);
    this.host.forward(sessionId, event);
  }

  /** 清掉定时器与登记态；emit=true 时同步一条 turn.retry.cancelled 给渲染层。 */
  cancelTurnRetry(sessionId: string, reason: RetryCancelReason, emit = true): void {
    const chain = this.retryChainFor(sessionId);
    if (!chain?.get()) return;
    chain.cancel(reason, { notify: emit });
    if (this.retryChainFor(sessionId) === chain) this.host.retryChains.delete(sessionId);
    if (reason !== 'closed') {
      this.host.queueCoordinator?.onRetrySettledOrDismissed(sessionId);
    }
  }

  /** 渲染层「取消自动重试」按钮：waiting 只清定时器；running 顺带中断当前重试回合。 */
  cancelAutoRetry(sessionId: string): void {
    const retry = this.turnRetryOf(sessionId);
    if (!retry) {
      const cancelableRetry = asCancelableEngineRetry(this.host.sessions.get(sessionId)?.adapter);
      if (cancelableRetry) {
        void cancelableRetry.cancelEngineRetry().catch((err) => {
          log.warn('session', 'cancel engine auto-retry failed', { sessionId }, err);
        });
      }
      return;
    }
    const interruptRunning = retry.phase === 'running';
    this.cancelTurnRetry(sessionId, 'user-cancel');
    if (interruptRunning) {
      const adapter = this.host.sessions.get(sessionId)?.adapter;
      if (adapter) {
        void adapter.cancel().catch((err) => {
          log.warn('session', 'cancel running auto-retry turn failed', { sessionId }, err);
        });
      }
    }
  }

  private retrySettings(): AppSettings['errorRetry'] {
    return this.host.settings.get().errorRetry;
  }

  private takeTurnError(sessionId: string): TurnErrorEntry | undefined {
    const err = this.host.turnError.get(sessionId);
    if (err) this.host.turnError.delete(sessionId);
    return err;
  }

  retryChainFor(sessionId: string): RetryChain | undefined {
    return this.host.retryChains.get(sessionId);
  }

  turnRetryOf(sessionId: string): RetryRecord | undefined {
    return this.retryChainFor(sessionId)?.get();
  }

  ensureRetryChain(sessionId: string): RetryChain {
    const existing = this.retryChainFor(sessionId);
    if (existing) return existing;
    const chain = new RetryChain({
      now: () => Date.now(),
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      onScheduled: (record, delayMs, cause) => {
        if (cause === 'start') {
          log.info('session', 'turn retry scheduled', {
            sessionId,
            retryId: record.retryId,
            failedTurnId: record.failedTurnId,
            attempt: record.attempt,
            maxAttempts: record.maxAttempts,
            delayMs,
            message: record.message,
          });
        } else {
          log.info('session', 'turn retry scheduled after failed attempt', {
            sessionId,
            retryId: record.retryId,
            attempt: record.attempt,
            maxAttempts: record.maxAttempts,
            delayMs,
            message: record.message,
          });
        }
        this.emitRetryEvent(sessionId, {
          type: 'turn.retry.scheduled',
          turnId: record.failedTurnId,
          retryId: record.retryId,
          attempt: record.attempt,
          maxAttempts: record.maxAttempts,
          delayMs,
          nextAt: record.nextAt ?? Date.now() + delayMs,
          message: record.message,
        });
      },
      onFire: () => {
        void this.fireTurnRetry(sessionId);
      },
      onExhausted: (record, message) => {
        log.warn('session', 'turn retry exhausted', {
          sessionId,
          retryId: record.retryId,
          attempts: record.attempt,
          message,
        });
        this.emitRetryEvent(sessionId, {
          type: 'turn.retry.exhausted',
          turnId: record.failedTurnId,
          retryId: record.retryId,
          attempts: record.attempt,
          message,
        });
        this.host.commandCausality?.settleDispatched(sessionId, 'error', message);
      },
      onCancelled: (record, reason, notify) => {
        log.info('session', 'turn retry cancelled', {
          sessionId,
          retryId: record.retryId,
          reason,
          attempt: record.attempt,
        });
        if (notify) {
          this.emitRetryEvent(sessionId, {
            type: 'turn.retry.cancelled',
            turnId: record.failedTurnId,
            retryId: record.retryId,
          });
        }
        if (reason === 'user-cancel') {
          this.host.commandCausality?.settleDispatched(sessionId, 'cancelled');
        }
      },
      onRecovered: (record) => {
        log.info('session', 'turn retry recovered', {
          sessionId,
          retryId: record.retryId,
          attempts: record.attempt,
        });
        this.emitRetryEvent(sessionId, {
          type: 'turn.retry.recovered',
          turnId: record.failedTurnId,
          retryId: record.retryId,
          attempts: record.attempt,
        });
      },
    });
    this.host.retryChains.set(sessionId, chain);
    return chain;
  }

  private startTurnRetry(sessionId: string, failedTurnId: number, error: TurnErrorEntry): void {
    if (this.host.isShuttingDown()) return;
    const live = this.host.sessions.get(sessionId);
    if (!live || live.closedByUser) return;
    const cfg = this.retrySettings();
    this.ensureRetryChain(sessionId).start({
      retryId: randomUUID(),
      failedTurnId,
      maxAttempts: Math.max(1, Math.min(cfg.maxAttempts, error.retryMaxAttempts ?? cfg.maxAttempts)),
      message: error.message,
      ...(error.retryText ? { retryText: error.retryText } : {}),
      ...(error.retryDisplayText ? { retryDisplayText: error.retryDisplayText } : {}),
      ...(error.retryDelayMs !== undefined ? { baseDelayMs: error.retryDelayMs } : {}),
      config: cfg,
    });
  }

  private retryAttemptFailed(
    sessionId: string,
    error: {
      source: 'client' | 'engine' | 'provider';
      message: string;
      quotaExhausted?: boolean;
      retryText?: string;
      retryDisplayText?: string;
      retryMaxAttempts?: number;
      retryDelayMs?: number;
    },
    retryable: boolean,
  ): void {
    const chain = this.retryChainFor(sessionId);
    if (!chain?.get()) return;
    const outcome = chain.fail({
      message: error.message,
      retryable,
      ...(error.retryText !== undefined ? { retryText: error.retryText } : {}),
      ...(error.retryDisplayText !== undefined ? { retryDisplayText: error.retryDisplayText } : {}),
      ...(error.retryMaxAttempts !== undefined ? { retryMaxAttempts: error.retryMaxAttempts } : {}),
      ...(error.retryDelayMs !== undefined ? { retryDelayMs: error.retryDelayMs } : {}),
      config: this.retrySettings(),
    });
    if (outcome === 'exhausted' && this.retryChainFor(sessionId) === chain) {
      this.host.retryChains.delete(sessionId);
    }
  }

  async fireTurnRetry(sessionId: string): Promise<void> {
    if (this.host.isShuttingDown()) return;
    const chain = this.retryChainFor(sessionId);
    const retry = chain?.get();
    if (!chain || !retry || retry.phase !== 'waiting') return;
    const s = this.host.sessions.get(sessionId);
    if (!s || s.closedByUser) {
      this.cancelTurnRetry(sessionId, 'closed', false);
      return;
    }
    if (!sessionPolicyFor(s.meta).retryable || s.meta.archived) {
      this.cancelTurnRetry(sessionId, 'superseded');
      return;
    }
    if (s.meta.status === 'running' || s.meta.status === 'starting' || s.meta.status === 'awaiting') {
      this.cancelTurnRetry(sessionId, 'engine-resumed');
      return;
    }
    if (!chain.begin(retry.retryId)) return;
    this.emitRetryEvent(sessionId, {
      type: 'turn.retry.started',
      turnId: retry.failedTurnId,
      retryId: retry.retryId,
      attempt: retry.attempt,
    });
    const marker = retry.retryId;
    this.host.retryPromptMarkers.set(sessionId, marker);
    try {
      const retryText = retry.retryText?.trim() || TURN_RETRY_TEXT;
      await this.host.prompt(
        sessionId,
        retryText,
        undefined,
        undefined,
        undefined,
        'auto',
        retry.retryDisplayText ? { displayText: retry.retryDisplayText } : undefined,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.turnRetryOf(sessionId)?.retryId !== marker) return;
      if (msg.includes(AUTOMATED_PROMPT_BLOCKED) || msg.includes('superseded') || /cancel|interrupt/i.test(msg)) {
        this.cancelTurnRetry(sessionId, 'superseded');
        return;
      }
      const decision = classifyTurnError('client', msg, { quotaExhausted: false });
      this.retryAttemptFailed(sessionId, { source: 'client', message: msg }, decision.retryable);
    } finally {
      if (this.host.retryPromptMarkers.get(sessionId) === marker) {
        this.host.retryPromptMarkers.delete(sessionId);
      }
    }
  }

  handleTurnEndedRetry(sessionId: string, event: Extract<EngineEvent, { type: 'turn.ended' }>): void {
    if (this.host.isShuttingDown()) return;
    const s = this.host.sessions.get(sessionId);
    if (!s || s.closedByUser) return;
    if (event.userStopped === true) {
      if (event.stopReason !== 'error') this.host.turnError.delete(sessionId);
      this.cancelTurnRetry(sessionId, 'user-cancel');
      return;
    }
    if (!this.retryEnabledFor(s)) {
      if (event.stopReason !== 'error') this.host.turnError.delete(sessionId);
      return;
    }
    const pending = this.turnRetryOf(sessionId);
    const retryableStop = isStopReasonRetryable(event.stopReason, DEFAULT_RETRY_KERNEL_PROFILE);
    if (!retryableStop) this.host.turnError.delete(sessionId);
    if (retryableStop) {
      const err = this.takeTurnError(sessionId) ?? {
        turnId: event.turnId,
        source: 'provider' as const,
        message: '',
      };
      const quota = event.quotaExhausted === true || err.quotaExhausted === true;
      if (quota) {
        this.cancelTurnRetry(sessionId, 'superseded', pending !== undefined);
        return;
      }
      const decision = classifyTurnError(err.source, err.message, {
        code: err.code,
        transient: err.transient,
        quotaExhausted: quota,
      });
      if (pending) {
        if (pending.phase === 'waiting') return;
        if (pending.activeTurnId !== undefined && pending.activeTurnId !== event.turnId) return;
        this.retryAttemptFailed(sessionId, err, decision.retryable);
      } else if (decision.retryable && event.backgroundPending !== true) {
        this.startTurnRetry(sessionId, event.turnId, err);
      }
      return;
    }
    if (!pending) return;
    if (pending.phase === 'waiting') return;
    if (pending.activeTurnId !== undefined && pending.activeTurnId !== event.turnId) return;
    if (event.stopReason === 'end_turn' || event.stopReason === 'background') {
      const chain = this.retryChainFor(sessionId);
      chain?.recover();
      if (this.retryChainFor(sessionId) === chain) this.host.retryChains.delete(sessionId);
    } else if (event.stopReason === 'cancelled' || event.stopReason === 'interrupted') {
      this.cancelTurnRetry(sessionId, 'user-cancel');
    }
  }

  // ---------------------------------------------------------- onEngineEvent

  private shouldDropStaleEvent(sessionId: string, event: EngineEvent, adapterEpoch?: number): boolean {
    const shuttingDown = this.host.isShuttingDown();
    if (!shuttingDown && adapterEpoch === undefined) return false;
    const current = this.host.sessions.get(sessionId);
    const stale = adapterEpoch !== undefined && (!current || adapterEpoch !== (current.adapterEpoch ?? 0));
    if (!shuttingDown && !stale) return false;

    this.adapterEpochDrops += 1;
    const dropCount = (this.adapterEpochDropsSinceWarn.get(sessionId) ?? 0) + 1;
    this.adapterEpochDropsSinceWarn.set(sessionId, dropCount);
    const expectedStale =
      shuttingDown ||
      (adapterEpoch !== undefined && current?.retiredEpochs?.has(adapterEpoch) === true);
    const now = Date.now();
    const lastWarn = this.adapterEpochWarnAt.get(sessionId) ?? 0;
    if (!expectedStale && now - lastWarn >= 60_000) {
      this.adapterEpochWarnAt.set(sessionId, now);
      this.adapterEpochDropsSinceWarn.set(sessionId, 0);
      log.warn('session', 'stale engine events dropped', {
        sessionId,
        count: dropCount,
        total: this.adapterEpochDrops,
        type: event.type,
        epoch: adapterEpoch,
        current: current?.adapterEpoch,
        reason: 'stale-epoch',
      });
    }
    log.debug('session', 'stale engine event dropped', {
      sessionId,
      type: event.type,
      epoch: adapterEpoch,
      current: current?.adapterEpoch,
      reason: shuttingDown ? 'shutting-down' : expectedStale ? 'retired-epoch' : 'stale-epoch',
    });
    return true;
  }

  private handleBackgroundTaskLedgerFrame(sessionId: string, event: EngineEvent): boolean {
    if (!isBackgroundTaskEvent(event)) return false;
    this.host.turnInvariants.observe(sessionId, this.host.sessions.get(sessionId)?.meta.engine, event);
    this.host.bgTasksFor(sessionId)?.applyEvent(event);
    return true;
  }

  onEngineEvent(sessionId: string, event: EngineEvent, adapterEpoch?: number): void {
    if (this.shouldDropStaleEvent(sessionId, event, adapterEpoch)) return;
    if (captureDeferredStartEvent(this.host.sessions.get(sessionId), event, adapterEpoch)) return;
    if (this.handleBackgroundTaskLedgerFrame(sessionId, event)) return;

    event = this.host.withSessionTurnId(sessionId, event);
    if (this.host.turnOrdering.dropRetiredEvent(sessionId, event)?.action === 'drop') return;
    this.host.turnOrdering.beforeEngineEvent(sessionId, event);
    this.host.turnInvariants.observe(sessionId, this.host.sessions.get(sessionId)?.meta.engine, event);
    this.host.observeAgyRecovery(sessionId, event);
    event = this.host.trackTurnOutputDuration(sessionId, event);
    this.host.trackUsageCheckpoint(sessionId, event);

    const s = this.host.sessions.get(sessionId);
    const eventEpoch = adapterEpoch ?? s?.adapterEpoch ?? 0;
    if (s) {
      if (s.adapter) this.host.noteAdapterUse(s);
      if (isEngineStreamEvent(event)) {
        const res = this.handleEngineStreamEvent(sessionId, s, event, eventEpoch);
        if (res.stop) return;
        event = res.event;
      } else if (isProductFeatureEvent(event)) {
        const res = this.handleProductFeatureEvent(sessionId, s, event);
        if (res.stop) return;
        event = res.event;
      } else if (isHostSessionEvent(event)) {
        const res = this.handleHostSessionEvent(sessionId, s, event);
        if (res.stop) return;
        event = res.event;
      } else {
        const _exhaustive: never = event;
        void _exhaustive;
      }
      this.maybeNotify(s.meta, event);
    }
    this.trackTurnText(sessionId, event);
    markEventProducerEpoch(event, eventEpoch);
    this.host.emitLocal(sessionId, event);
    this.host.forward(sessionId, event);
    if (event.type === 'turn.ended') this.host.turnOrdering.retireTurn(sessionId, event.turnId);
  }

  private handleEngineStreamEvent(
    sessionId: string,
    s: LiveSession,
    event: EngineStreamEvent,
    eventEpoch: number = s.adapterEpoch ?? 0,
  ): { stop: true } | { stop: false; event: EngineStreamEvent } {
    if (event.type === 'subagents.update' && event.applied) {
      const evidence = event.degraded === true ? 'assumed' : 'ack';
      this.host.recordSubagentApplyEvidence(s.meta.engine, evidence);
      return { stop: false, event };
    }
    if (event.type === 'session.status') {
      this.applySessionStatusEvent(sessionId, s, event);
      return { stop: false, event };
    }
    if (event.type === 'session.meta') {
      return { stop: false, event: this.applySessionMetaEvent(s, event) };
    }
    if (event.type === 'models.update') {
      return { stop: false, event: this.applyModelsUpdateEvent(sessionId, s, event) };
    }
    if (event.type === 'usage.update') {
      return this.applyUsageUpdateEvent(sessionId, s, event);
    }
    if (event.type === 'thinking.update') {
      this.host.noteRuntimeSnap(sessionId, {
        thinking: { current: event.current, available: event.available, model: event.model },
      });
      return { stop: false, event };
    }
    if (event.type === 'modes.update' && event.current) {
      this.applyModesUpdateEvent(sessionId, s, event);
      return { stop: false, event };
    }
    if (event.type === 'commands.update') {
      this.host.noteRuntimeSnap(sessionId, { commands: event.commands });
      return { stop: false, event };
    }
    if (event.type === 'turn.ended') {
      return { stop: false, event: this.applyTurnEndedEvent(sessionId, s, event) };
    }
    if (event.type === 'turn.started') {
      this.applyTurnStartedEvent(sessionId, s, event, eventEpoch);
      return { stop: false, event };
    }
    if (event.type === 'background.status') {
      this.applyBackgroundStatusEvent(sessionId, s, event);
      return { stop: false, event };
    }
    if (event.type === 'goal.update') {
      if (!event.goal && this.host.goalDispatchInFlight.has(sessionId)) return { stop: true };
      this.applyGoalUpdateEvent(sessionId, s, event);
      return { stop: false, event };
    }
    if (event.type === 'steer.confirmed') {
      this.host.flushPendingSteerEcho(sessionId, event.messageId, event.turnId);
      this.host.queueCoordinator?.onSteerConfirmed(sessionId, event.messageId);
      return { stop: true };
    }
    if (event.type === 'steer.cancelled') {
      this.host.cancelPendingSteerEcho(sessionId, event.messageId);
      this.host.queueCoordinator?.onSteerCancelled(sessionId, event.messageId);
      return { stop: false, event };
    }
    if (event.type === 'tool.upsert') {
      trackToolUpsertAttribution(this.host.changes, s.meta.id, s.meta.cwd, event);
      return { stop: false, event };
    }
    if (event.type === 'session.contextLost') {
      this.applyContextLostEvent(sessionId, s, event);
      return { stop: true };
    }
    if (event.type === 'error') {
      this.applyErrorEvent(sessionId, s, event);
      return { stop: false, event };
    }
    return { stop: false, event };
  }

  private handleProductFeatureEvent(
    sessionId: string,
    _s: LiveSession,
    event: ProductFeatureEvent,
  ): { stop: true } | { stop: false; event: ProductFeatureEvent } {
    // 产品特性事件按变体穷举分流：塔状态由宿主按开关补拉/撤掉快照，其余特性事件经统一消息流下发。
    switch (event.type) {
      case 'tower.update':
        if (event.active) void this.host.refreshTowerSnapshot(sessionId).catch(() => undefined);
        else this.host.dropTowerSnapshot(sessionId);
        return { stop: false, event };
      case 'thinking.promote':
      case 'subagents.conflict':
      case 'usage.subagent-duration':
      case 'swarm.update':
      case 'tower.members':
        return { stop: false, event };
      default: {
        const _exhaustive: never = event;
        return { stop: false, event: _exhaustive };
      }
    }
  }

  private handleHostSessionEvent(
    _sessionId: string,
    _s: LiveSession,
    event: HostSessionEvent,
  ): { stop: true } | { stop: false; event: HostSessionEvent } {
    // 主机会话事件按变体穷举校验：正常主进程指令经 emitRetryEvent / forward 下发，此处作为三层归属显式边界。
    switch (event.type) {
      case 'session.noteAppended':
      case 'session.dispatchAborted':
      case 'session.dispatching':
      case 'session.shadowRefusal':
      case 'swarm.snapshot':
      case 'tower.snapshot':
      case 'cron.enqueue':
      case 'remote.enqueue':
      case 'remote.steer':
      case 'remote.remove':
      case 'remote.move':
      case 'turn.retry.scheduled':
      case 'turn.retry.started':
      case 'turn.retry.recovered':
      case 'turn.retry.exhausted':
      case 'turn.retry.cancelled':
        return { stop: false, event };
      default: {
        const _exhaustive: never = event;
        return { stop: false, event: _exhaustive };
      }
    }
  }

  private applySessionStatusEvent(
    sessionId: string,
    s: LiveSession,
    event: Extract<EngineStreamEvent, { type: 'session.status' }>,
  ): void {
    s.meta.status = event.status;
    if (event.status === 'running' || event.status === 'awaiting') this.host.stampTurnClock(sessionId);
    else if (event.status === 'idle' || event.status === 'error' || event.status === 'closed') {
      this.host.clearTurnClock(sessionId);
    }
    if (event.detail === 'engine-exited') {
      this.host.flushBackgroundUsage(s.meta.id, s.adapter);
      s.adapter = undefined;
      const epochAtExit = s.adapterEpoch ?? 0;
      queueMicrotask(() => {
        if (this.host.sessions.get(s.meta.id) === s && (s.adapterEpoch ?? 0) === epochAtExit) {
          this.host.markRetiredEpoch(s, epochAtExit);
          this.host.bumpAdapterEpoch(s);
        }
      });
      reconcileEngineExited(s, {
        forward: (sid, ev) => this.host.forward(sid, ev),
        onBackgroundCleared: (sid) => {
          if (!this.host.turnOpen.has(sid) && this.host.deferredCompletion.has(sid)) {
            this.host.scheduleDeferredRealize(sid);
          }
          this.host.queueCoordinator?.onBackgroundIdleTimeout(sid);
        },
      });
    }
    if (event.status === 'error' && (event.detail === 'engine-exited' || event.detail === 'spawn-failed')) {
      this.host.onIncidentTrigger?.(sessionId, 'adapter-exit', event.detail);
    }
    if (event.status === 'running') s.meta.updatedAt = Date.now();
    this.host.persistMetas();
    if (event.status === 'idle') {
      this.host.sweepIdleAdapters();
      this.host.queueCoordinator?.onSessionStatus?.(sessionId, event.status);
    }
    if (event.status === 'idle' || event.status === 'closed') this.host.flushEngineSubagentApply(s.meta.engine);
  }

  private applySessionMetaEvent(
    s: LiveSession,
    event: Extract<EngineStreamEvent, { type: 'session.meta' }>,
  ): Extract<EngineStreamEvent, { type: 'session.meta' }> {
    const { resumeDowngraded, ...metaPatch } = event.patch;
    if (metaPatch.title !== undefined) {
      if (s.meta.titleUpdatedAt !== undefined) delete metaPatch.title;
      else metaPatch.titleUpdatedAt = Math.max(Date.now(), 1);
    }
    const nextEvent: Extract<EngineStreamEvent, { type: 'session.meta' }> = { ...event, patch: metaPatch };
    const prevCwd = s.meta.cwd;
    Object.assign(s.meta, metaPatch);
    if (metaPatch.cwd && !isSameWorkspacePath(prevCwd, s.meta.cwd)) {
      const running = s.meta.status === 'running' || s.meta.status === 'awaiting';
      void this.host.changes
        .rebindRoot(s.meta.id, s.meta.cwd, running)
        .catch((err) => log.warn('session', 'change ledger rebind failed after cwd move', { sessionId: s.meta.id }, err));
      if (CWD_BOUND_SESSION_ENGINES.has(s.meta.engine) && metaPatch.engineSessionCwd === undefined) {
        s.meta.engineSessionCwd = s.meta.cwd;
      }
      let detachedWorktree = false;
      if (s.meta.worktree) {
        const cwdKey = workspacePathKey(s.meta.cwd);
        const stillInside = this.host.uniqueWorktreeEntries(s.meta.worktree).some((entry) => {
          const rootKey = workspacePathKey(entry.path);
          return cwdKey === rootKey || cwdKey.startsWith(`${rootKey}/`);
        });
        if (!stillInside) {
          s.meta.worktree = undefined;
          detachedWorktree = true;
        }
      }
      this.host.deliverSessionSystemNote(s.meta.id, {
        kind: 'system',
        id: randomUUID(),
        turnId: -1,
        text: detachedWorktree
          ? L(
              `引擎已将本会话的工作目录切换到：${s.meta.cwd}（已脱离原 worktree，未自动合流；变更记录已切换到新目录）`,
              `The engine moved this session's working directory to: ${s.meta.cwd} (detached from the previous worktree without merging; change history now tracks the new directory)`,
            )
          : L(
              `引擎已将本会话的工作目录切换到：${s.meta.cwd}（变更记录已切换到新目录）`,
              `The engine moved this session's working directory to: ${s.meta.cwd} (change history now tracks the new directory)`,
            ),
        createdAt: Date.now(),
      });
      log.info('session', 'engine moved session working directory', {
        sessionId: s.meta.id,
        engine: s.meta.engine,
        prevCwd,
        cwd: s.meta.cwd,
      });
    }
    if (s.meta.forkPendingFromId && metaPatch.engineSessionId) {
      s.meta.forkPendingFromId = undefined;
      s.meta.forkPendingLastTurnId = undefined;
    }
    if (resumeDowngraded && this.host.getMessages(s.meta.id).length > 0) {
      const inflight = this.host.seedHistoryFor(s.meta.id).catch(() => undefined);
      this.host.seedInflight.set(s.meta.id, inflight);
      void inflight.finally(() => {
        if (this.host.seedInflight.get(s.meta.id) === inflight) this.host.seedInflight.delete(s.meta.id);
      });
      log.warn('session', 'engine resume downgraded mid-flight — history serialized into contextSeed', {
        sessionId: s.meta.id,
        engine: s.meta.engine,
        engineSessionId: s.meta.engineSessionId,
      });
    }
    this.host.persistMetas();
    return nextEvent;
  }

  private applyModelsUpdateEvent(
    sessionId: string,
    s: LiveSession,
    event: Extract<EngineStreamEvent, { type: 'models.update' }>,
  ): Extract<EngineStreamEvent, { type: 'models.update' }> {
    let nextEvent = event;
    if (s.desiredModel) {
      s.meta.modelId = s.desiredModel;
      nextEvent = { ...event, current: s.desiredModel };
    } else {
      s.meta.modelId = event.current;
    }
    const knownModels = this.host.runtimeSnaps.get(sessionId)?.models;
    const prevModel = knownModels?.current;
    this.host.noteRuntimeSnap(sessionId, {
      models: {
        current: nextEvent.current,
        available: nextEvent.available.length ? nextEvent.available : (knownModels?.available ?? []),
      },
    });
    if (nextEvent.current && nextEvent.current !== prevModel) {
      this.host.syncContextWindowForModel(sessionId, nextEvent.current);
    }
    return nextEvent;
  }

  private applyUsageUpdateEvent(
    sessionId: string,
    s: LiveSession,
    event: Extract<EngineStreamEvent, { type: 'usage.update' }>,
  ): { stop: true } | { stop: false; event: Extract<EngineStreamEvent, { type: 'usage.update' }> } {
    let nextEvent = event;
    const knownUsage = this.host.lastUsageSnapshot.get(sessionId);
    if (nextEvent.size <= 0 && knownUsage && knownUsage.size > 0) {
      nextEvent = { ...nextEvent, size: knownUsage.size };
      asContextWindowAware(this.host.sessions.get(sessionId)?.adapter)?.setContextWindow(knownUsage.size);
    }
    if (nextEvent.size > 0) {
      this.host.lastUsageSnapshot.set(sessionId, { used: nextEvent.used, size: nextEvent.size });
      const retireBranchSeed =
        s.meta.branchSeedTokens !== undefined &&
        nextEvent.origin !== 'resume-seed' &&
        !(s.meta.contextSeed && !this.host.seedPreserve.has(sessionId));
      if (retireBranchSeed) {
        s.meta.branchSeedTokens = undefined;
        this.host.usageSeedCache.delete(sessionId);
      }
      const windowChanged = nextEvent.origin !== 'resume-seed' && s.meta.contextWindow !== nextEvent.size;
      if (windowChanged) s.meta.contextWindow = nextEvent.size;
      if (windowChanged || retireBranchSeed) this.host.persistMetas();
      return { stop: false, event: nextEvent };
    }
    this.host.lastUsageSnapshot.set(sessionId, { used: nextEvent.used, size: 0 });
    this.host.syncContextWindowForModel(sessionId, s.meta.modelId);
    return { stop: true };
  }

  private applyModesUpdateEvent(
    sessionId: string,
    s: LiveSession,
    event: Extract<EngineStreamEvent, { type: 'modes.update' }>,
  ): void {
    this.host.foldPrevPlanMode.set(sessionId, s.meta.planMode === true);
    s.meta.permissionMode = event.current;
    const nextPlanMode = event.planMode === true && planModeSupported(s.meta.engine, s.meta.agentPreset);
    if (nextPlanMode !== s.meta.planMode) this.host.persistMetas();
    s.meta.planMode = nextPlanMode;
    this.host.noteRuntimeSnap(sessionId, {
      modes: { current: event.current, available: event.available, planMode: event.planMode },
    });
  }

  private applyTurnEndedEvent(
    sessionId: string,
    s: LiveSession,
    event: Extract<EngineStreamEvent, { type: 'turn.ended' }>,
  ): Extract<EngineStreamEvent, { type: 'turn.ended' }> {
    let nextEvent = event;
    if (this.host.userStopPending.delete(sessionId)) {
      log.info('session', 'turn ended stamped userStopped', {
        sessionId,
        turnId: event.turnId,
        stopReason: event.stopReason,
      });
      nextEvent = { ...event, userStopped: true };
    }
    this.handleTurnEndedRetry(sessionId, nextEvent);
    if (nextEvent.stopReason === 'error' && this.host.seedPreserve.has(sessionId)) {
      this.host.seedErroredTurns.add(sessionId);
      log.warn('session', 'turn ended with error while carrying contextSeed — seed preserved for the next send', {
        sessionId,
        turnId: nextEvent.turnId,
        seedChars: this.host.sessions.get(sessionId)?.meta.contextSeed?.length ?? 0,
      });
    } else {
      this.host.seedPreserve.delete(sessionId);
    }
    if (nextEvent.stopReason === 'error' && this.turnRetryOf(sessionId) !== undefined) s.meta.unread = false;
    else s.meta.unread = true;
    if (nextEvent.backgroundPending === true) {
      this.host.deferredCompletion.add(s.meta.id);
      log.info('session', 'turn ended with background pending; completion deferred', { sessionId: s.meta.id });
    } else {
      if (this.host.deferredCompletion.delete(s.meta.id)) {
        log.info('session', 'deferred completion realized on plain turn end', { sessionId: s.meta.id });
        const prefs = this.host.settings.get().notifications;
        if (
          nextEvent.stopReason === 'background' &&
          nextEvent.backgroundKind &&
          nextEvent.userStopped !== true &&
          prefs.taskComplete &&
          !s.meta.title.startsWith('⏰')
        ) {
          this.notifyTaskComplete(s.meta);
        }
      }
      s.meta.completedAt = Date.now();
    }
    s.meta.updatedAt = Date.now();
    this.host.persistMetas();
    this.host.clearTurnClock(sessionId);
    this.host.changes.noteTurnEnded(s.meta.id);
    this.host.scanSettle.set(
      s.meta.id,
      (this.host.scanSettle.get(s.meta.id) ?? Promise.resolve())
        .then(() => this.host.changes.scanTurnEnd(s.meta.id, s.meta.cwd))
        .catch((err) => log.warn('session', 'turn-end change scan failed', { sessionId: s.meta.id }, err)),
    );
    this.host.notifyBuiltinMcpTurnEnded(s.meta.id);
    const retrying = this.turnRetryOf(sessionId) !== undefined;
    const epoch = s.adapterEpoch ?? 0;
    let settledPrimaryCommandId: string | undefined;
    if (retrying && nextEvent.userStopped !== true) {
      this.host.commandCausality?.reopenTurnForRetry(sessionId, epoch, nextEvent.turnId);
    } else {
      const reason = nextEvent.userStopped
        ? 'cancelled'
        : nextEvent.stopReason === 'error'
          ? 'error'
          : nextEvent.stopReason === 'cancelled' || nextEvent.stopReason === 'interrupted'
            ? 'aborted'
            : 'completed';
      const errMsg = nextEvent.stopReason === 'error' ? this.host.turnError.get(sessionId)?.message : undefined;
      if (nextEvent.backgroundPending === true && nextEvent.userStopped !== true && nextEvent.stopReason !== 'error') {
        this.host.commandCausality?.deferTurnSettlement?.(sessionId, epoch, nextEvent.turnId, {
          ok: reason === 'completed',
          reason,
          error: errMsg,
        });
      } else {
        const deferredResults =
          this.host.commandCausality?.flushDeferredSettlement?.(
            sessionId,
            reason === 'completed' ? undefined : reason,
            errMsg,
          ) ?? [];
        const deferredPrimaryCommandId = deferredResults.find((r) => r.primaryCommandId)?.primaryCommandId;
        const settled = this.host.commandCausality?.settleByTurn(sessionId, epoch, nextEvent.turnId, {
          ok: reason === 'completed',
          reason,
          error: errMsg,
        });
        settledPrimaryCommandId = settled?.primaryCommandId ?? deferredPrimaryCommandId;
        this.host.onTurnSettledWithCommand?.(sessionId, nextEvent, settledPrimaryCommandId);
      }
    }
    this.host.queueCoordinator?.onTurnEnded(sessionId, {
      stopReason: nextEvent.stopReason,
      userStopped: nextEvent.userStopped,
      backgroundPending: nextEvent.backgroundPending,
      backgroundKind: nextEvent.backgroundKind,
      retrying,
    });
    return nextEvent;
  }

  private applyTurnStartedEvent(
    sessionId: string,
    s: LiveSession,
    event: Extract<EngineStreamEvent, { type: 'turn.started' }>,
    eventEpoch: number = s.adapterEpoch ?? 0,
  ): void {
    // 必须在 emitLocal 之前先把 (sessionId, eventEpoch, turnId) 与 commandId 绑定：
    // 否则 settleEngineTurn 等本地订阅者在 turn.started 回调内查 commandIdForTurn 会扑空。
    const owner = this.host.turnOrdering.dispatchOwnerFor?.(sessionId, eventEpoch);
    this.host.commandCausality?.bindTurnStarted(sessionId, eventEpoch, event.turnId, owner?.commandId);
    this.host.turnError.delete(sessionId);
    if (s.meta.status !== 'running' && s.meta.status !== 'awaiting') {
      s.meta.status = 'running';
      this.host.stampTurnClock(sessionId);
      s.meta.updatedAt = Date.now();
      this.host.persistMetas();
    }
    this.host.userStopPending.delete(sessionId);
    this.host.queueCoordinator?.onTurnStarted(sessionId);
    const retry = this.turnRetryOf(sessionId);
    if (retry?.phase === 'running' && retry.activeTurnId === undefined) retry.activeTurnId = event.turnId;
    void this.host.changes.onTurnStart(s.meta.id, s.meta.cwd);
  }

  private applyBackgroundStatusEvent(
    sessionId: string,
    s: LiveSession,
    event: Extract<EngineStreamEvent, { type: 'background.status' }>,
  ): void {
    s.bgAlive = event.alive;
    s.bgPending = event.pending;
    if (event.alive === 0 && event.pending === 0) this.host.flushBackgroundUsage(sessionId);
    if (
      event.change !== 'reset' &&
      event.alive === 0 &&
      event.pending === 0 &&
      !this.host.turnOpen.has(sessionId) &&
      this.host.deferredCompletion.has(sessionId)
    ) {
      this.host.scheduleDeferredRealize(sessionId);
    }
    if (event.change === 'terminated' && (s.meta.status === 'running' || s.meta.status === 'starting')) {
      this.host.queueBgNotice(sessionId, event.title?.trim() || undefined);
    }
    if (event.alive === 0 && event.pending === 0) this.host.flushEngineSubagentApply(s.meta.engine);
    if (event.alive === 0 && event.pending === 0 && s.meta.status === 'idle') this.host.sweepIdleAdapters();
    if (
      event.change !== 'reset' &&
      event.alive === 0 &&
      event.pending === 0 &&
      !this.host.turnOpen.has(sessionId) &&
      !this.host.deferredCompletion.has(sessionId)
    ) {
      this.host.queueCoordinator?.onBackgroundIdleTimeout(sessionId);
    }
  }

  private applyGoalUpdateEvent(
    sessionId: string,
    s: LiveSession,
    event: Extract<EngineStreamEvent, { type: 'goal.update' }>,
  ): void {
    const wasActive = this.host.goalStatus.get(sessionId) === 'active';
    if (event.goal?.status) this.host.goalStatus.set(sessionId, event.goal.status);
    else this.host.goalStatus.delete(sessionId);
    if (event.goal) {
      event.goal = {
        ...event.goal,
        objective: cleanGoalObjective(event.goal.objective),
      };
    }
    const tick = advanceGoalClock(this.host.goalClocks.get(sessionId), event.goal ?? { status: 'unknown' });
    if (event.goal) {
      if (tick.clock) this.host.goalClocks.set(sessionId, tick.clock);
      else this.host.goalClocks.delete(sessionId);
    } else {
      this.host.goalClocks.delete(sessionId);
    }
    if (event.goal?.status === 'complete' && wasActive) {
      this.notifyGoalComplete(s.meta, event.goal.objective);
      const elapsed = tick.seconds ?? event.goal.timeUsedSeconds;
      this.host.announceGoalDone(sessionId, event.goal.objective, elapsed);
    }
    if (event.goal?.status === 'complete' || event.goal?.status === 'blocked') {
      this.host.queueCoordinator?.onGoalSettled?.(sessionId);
    }
  }

  private applyContextLostEvent(
    sessionId: string,
    s: LiveSession,
    event: Extract<EngineStreamEvent, { type: 'session.contextLost' }>,
  ): void {
    if (!s.meta.contextSeed && this.host.getMessages(s.meta.id).length > 0) {
      const seed = serializeHandoverHistory(
        this.host.getMessages(s.meta.id),
        this.host.replaySeedBudgetForSync(s.meta.id),
      ).text;
      s.meta.contextSeed = seed;
      this.host.persistMetas();
      this.host.queueSeedDocumentUpgrade(s.meta.id, seed);
      log.warn('session', 'engine context lost — history serialized into contextSeed', {
        sessionId,
        engine: s.meta.engine,
        reason: event.reason,
        contextSeedChars: seed.length,
        transcript: event.transcript,
      });
    }
    this.host.getEngineEventTap()?.([{ sessionId, event, ts: Date.now() }]);
  }

  private applyErrorEvent(
    sessionId: string,
    s: LiveSession,
    event: Extract<EngineStreamEvent, { type: 'error' }>,
  ): void {
    const overflow = parseContextOverflowError(event.message);
    if (overflow?.used !== undefined) {
      log.warn('session', 'provider rejected request over context window — true size fed back to usage ring', {
        sessionId,
        engine: s.meta.engine,
        used: overflow.used,
        max: overflow.max,
        requested: overflow.requested,
      });
      this.host.onEngineEvent(sessionId, { type: 'usage.update', used: overflow.used, size: 0 });
    }
    this.host.turnError.set(sessionId, {
      turnId: event.turnId ?? 0,
      source: event.source,
      message: event.message,
      quotaExhausted: event.quotaExhausted,
      code: overflow ? CONTEXT_OVERFLOW_CODE : event.code,
      transient: event.transient,
      retryText: event.retryText,
      retryDisplayText: event.retryDisplayText,
      retryMaxAttempts: event.retryMaxAttempts,
      retryDelayMs: event.retryDelayMs,
    });
    log.warn('session', 'engine error event', {
      sessionId,
      engine: s.meta.engine,
      source: event.source,
      quotaExhausted: event.quotaExhausted,
      message: event.message,
    });
    if (event.code === 'watchdog-kill-escalated' || event.code === 'watchdog-idle-timeout') {
      this.host.onIncidentTrigger?.(sessionId, 'watchdog-kill', event.code);
    } else if (event.code === 'process exited unexpectedly') {
      this.host.onIncidentTrigger?.(sessionId, 'adapter-exit', event.code);
    }
  }

  // ---------------------------------------------------------- notifications

  notifyGoalComplete(meta: SessionMeta, objective: string): void {
    if (meta.sidechat) return;
    const prefs = this.host.settings.get().notifications;
    if (!prefs.taskComplete) return;
    this.host.notify({
      title: L(`Goal 执行完成：${meta.title}`, `Goal completed: ${meta.title}`),
      body: cleanGoalObjective(objective).slice(0, 100),
      sessionId: meta.id,
      kind: 'goal',
    });
  }

  notifyTaskComplete(meta: SessionMeta): void {
    if (meta.sidechat) return;
    this.host.notify({
      title: L(`任务完成：${meta.title}`, `Task done: ${meta.title}`),
      body: L('点击查看结果', 'Click to view the result'),
      sessionId: meta.id,
      kind: 'taskComplete',
    });
  }

  maybeNotify(meta: SessionMeta, event: EngineEvent): void {
    if (meta.sidechat) return;
    const prefs = this.host.settings.get().notifications;
    if (event.type === 'turn.ended' && prefs.taskComplete && !meta.title.startsWith('⏰')) {
      if (
        event.stopReason === 'error' ||
        event.stopReason === 'cancelled' ||
        event.stopReason === 'interrupted' ||
        event.stopReason === 'background' ||
        event.userStopped === true
      ) {
        return;
      }
      if (event.backgroundPending === true) return;
      this.notifyTaskComplete(meta);
    } else if (event.type === 'permission.request' && prefs.question) {
      this.host.notify({
        title: L(`需要你的确认：${meta.title}`, `Needs your confirmation: ${meta.title}`),
        body: event.title,
        sessionId: meta.id,
        kind: 'question',
        requestId: event.requestId,
      });
    } else if (event.type === 'error' && prefs.error) {
      if (this.turnRetryOf(meta.id) === undefined) {
        this.host.notify({
          title: L(`出错了：${meta.title}`, `Error: ${meta.title}`),
          body: event.message.slice(0, 120),
          sessionId: meta.id,
          kind: 'error',
        });
      }
    } else if (event.type === 'turn.retry.exhausted' && prefs.error) {
      this.host.notify({
        title: L(`自动重试失败：${meta.title}`, `Auto-retry failed: ${meta.title}`),
        body: `${event.attempts} 次自动重试后仍失败：${event.message}`.slice(0, 180),
        sessionId: meta.id,
        kind: 'error',
      });
    }
  }

  // ---------------------------------------------------------- fold & batch forward

  private foldCtxFor(sessionId: string, event: EngineEvent): FoldCtx {
    const live = this.host.sessions.get(sessionId);
    const meta = live?.meta;
    const planModeBefore = event.type === 'modes.update' ? this.host.foldPrevPlanMode.get(sessionId) : undefined;
    if (event.type === 'modes.update') this.host.foldPrevPlanMode.delete(sessionId);
    const owner = event.type === 'turn.started' ? this.host.turnOrdering.dispatchOwnerFor(sessionId, live?.adapterEpoch ?? 0) : undefined;
    return {
      ...buildFoldCtx({
        event,
        engine: meta?.engine,
        modelId: meta?.modelId,
        agentPreset: meta?.agentPreset,
        planMode: meta?.planMode,
        planModeBefore,
        lang: this.host.settings.get().language === 'en' ? 'en' : 'zh',
      }),
      ...(owner ? { dispatchOwner: owner } : {}),
    };
  }

  steerCancelKey(sessionId: string, messageId: string): string {
    return `${sessionId}\u0000${messageId}`;
  }

  forward(sessionId: string, event: EngineEvent): void {
    if (event.type === 'steer.cancelled') {
      const marker = this.host.steerCancelInFlight.get(this.steerCancelKey(sessionId, event.messageId));
      if (marker) marker.forwarded = true;
    }
    if (isTowerToolEvent(event)) {
      void this.host.refreshTowerSnapshot(sessionId).catch(() => undefined);
    }
    if (isSwarmSnapshotTriggerEvent(event)) {
      void this.host.refreshSwarmSnapshot?.(sessionId).catch(() => undefined);
    }
    let ops: MessageOp[] | undefined;
    let foldFailed = false;
    if (this.host.sessions.has(sessionId)) {
      try {
        ops = this.host.messageStore.fold(sessionId, event, this.foldCtxFor(sessionId, event));
      } catch (err) {
        foldFailed = true;
        log.error('session', 'message fold failed', { sessionId, type: event.type }, err);
      }
    }
    if (event.type === 'turn.started') {
      const ownership = this.host.turnOrdering.completeTurnStart(sessionId, event, ops, !!this.host.sessions.get(sessionId)?.starting);
      const epoch = this.host.sessions.get(sessionId)?.adapterEpoch ?? 0;
      const commandId = this.host.commandCausality?.bindTurnStarted(sessionId, epoch, event.turnId, ownership.commandId);
      log.info('session', 'turn started ownership resolved', {
        sessionId,
        turnId: event.turnId,
        ...(commandId ? { commandId } : {}),
        ...ownership,
      });
    }
    if (event.type === 'user.echo' && event.messageId) {
      this.host.queueCoordinator?.onUserEcho(sessionId, event.messageId);
    }
    const stamp = this.sequencer.next(sessionId, 'session');
    let runtimePatch: RuntimeFoldWirePatch | undefined;
    if (!foldFailed) {
      try {
        runtimePatch = this.nextRuntimePatch(sessionId, event);
      } catch (err) {
        foldFailed = true;
        this.runtimeFolds.delete(sessionId);
        log.error('session', 'runtime fold failed', { sessionId, type: event.type }, err);
      }
    }
    const envelope: EngineEventEnvelope = {
      sessionId,
      event,
      ts: Date.now(),
      ...stamp,
      ...(!foldFailed && ops?.length ? { ops } : {}),
      ...(foldFailed ? { resync: true } : {}),
      ...(!foldFailed && runtimePatch ? { runtimePatch } : {}),
    };
    const queue = this.host.getBatchQueue();
    queue.push(envelope);
    if (event.type === 'turn.ended') {
      const goalDone = this.host.pendingGoalDoneMsg.get(sessionId);
      if (goalDone) {
        this.host.pendingGoalDoneMsg.delete(sessionId);
        this.host.messageStore.append(sessionId, goalDone);
        const goalNoteEvent: EngineEvent = { type: 'session.noteAppended', message: goalDone };
        queue.push({
          sessionId,
          event: goalNoteEvent,
          ts: Date.now(),
          ...this.sequencer.next(sessionId, 'session'),
        });
      }
      this.host.messageStore.flush(sessionId);
      void this.host.messageStore.snapshot(sessionId);
      if (!foldFailed) envelope.digest = this.host.messageStore.digestOf(sessionId);
    }
    if (!this.host.getBatchTimer()) {
      this.host.setBatchTimer(setTimeout(() => this.flushBatch(), this.host.batchWindowMs));
    }
  }

  forwardPatchedMessage(sessionId: string, message: UnifiedMessage, afterId: string | null): void {
    const noteEvent: EngineEvent = { type: 'session.noteAppended', message };
    this.host.getBatchQueue().push({
      sessionId,
      event: noteEvent,
      ts: Date.now(),
      ...this.sequencer.next(sessionId, 'session'),
      ops: [{ op: 'put', id: message.id, afterId, msg: message }],
    });
    if (!this.host.getBatchTimer()) {
      this.host.setBatchTimer(setTimeout(() => this.flushBatch(), this.host.batchWindowMs));
    }
  }

  /** 外发旁路入口（BrowserService / ComputerService 工具审批等）：统一盖 monotonic 序并走旁路 tap。 */
  emitExternalEnvelope(raw: EngineEventEnvelope): EngineEventEnvelope {
    const lane: EngineEventLane = raw.lane ?? 'tool-approval';
    const stamp = this.sequencer.next(raw.sessionId, lane);
    let runtimePatch = raw.runtimePatch;
    let resync = raw.resync;
    if (!runtimePatch) {
      try {
        runtimePatch = this.nextRuntimePatch(raw.sessionId, raw.event);
      } catch (err) {
        resync = true;
        this.runtimeFolds.delete(raw.sessionId);
        log.error('session', 'external runtime fold failed', { sessionId: raw.sessionId, type: raw.event.type }, err);
      }
    }
    const envelope: EngineEventEnvelope = {
      ...raw,
      ...stamp,
      ...(resync ? { resync: true } : {}),
      ...(runtimePatch ? { runtimePatch } : {}),
    };
    try {
      this.host.getEngineEventTap()?.([envelope]);
    } catch (err) {
      log.error('session', 'external engine event tap failed', { type: envelope.event.type }, err);
    }
    this.domainEvents.emitEnvelopeBatch([envelope]);
    const target = this.host.getTarget();
    if (target && !target.isDestroyed()) {
      try {
        target.send(IPC.engineEvent, envelope);
      } catch (err) {
        log.warn('session', 'external envelope IPC send failed', { sessionId: envelope.sessionId }, err);
      }
    }
    return envelope;
  }

  private nextRuntimePatch(sessionId: string, event: EngineEvent): RuntimeFoldWirePatch | undefined {
    const meta = this.host.sessions.get(sessionId)?.meta;
    const planModeAllowed = meta ? planModeSupported(meta.engine, meta.agentPreset) : true;
    const prev = this.runtimeFolds.get(sessionId) ?? {};
    const folded = foldSessionRuntime(prev, event, { planModeAllowed });
    if (!folded.changed) return undefined;
    this.runtimeFolds.set(sessionId, folded.state);
    return folded.patch ? encodeRuntimeFoldWirePatch(folded.patch) : undefined;
  }

  flushBatchNow(): void {
    const timer = this.host.getBatchTimer();
    if (timer) {
      clearTimeout(timer);
      this.host.setBatchTimer(null);
    }
    this.flushBatch();
  }

  flushBatch(): void {
    this.host.setBatchTimer(null);
    const batch = this.host.getBatchQueue();
    this.host.setBatchQueue([]);
    if (batch.length > 0) {
      try {
        this.host.getEngineEventTap()?.(batch);
      } catch (err) {
        log.error('session', 'engine event tap failed', { count: batch.length }, err);
      }
      this.domainEvents.emitEnvelopeBatch(batch);
    }
    const target = this.host.getTarget();
    if (!target || target.isDestroyed()) {
      return;
    }
    if (batch.length === 0) return;
    try {
      target.send(IPC.engineEvent, batch);
    } catch {
      /* 渲染帧不可用时忽略发送错误，状态由主进程 Outbox / MessageStore 兜底 */
    }
  }

  // ---------------------------------------------------------- listeners & turnText

  onMetasChanged(listener: () => void): () => void {
    this.metaListeners.add(listener);
    return () => this.metaListeners.delete(listener);
  }

  notifyMetasChanged(): void {
    this.emitMetasChanged();
  }

  emitMetasChanged(): void {
    for (const listener of [...this.metaListeners]) {
      try {
        listener();
      } catch {
        /* 单个监听器异常隔离 */
      }
    }
    this.domainEvents.emitMetasChanged();
  }

  subscribe(sessionId: string, cb: (event: EngineEvent) => void): () => void {
    let set = this.localListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.localListeners.set(sessionId, set);
    }
    set.add(cb);
    return () => {
      const cur = this.localListeners.get(sessionId);
      if (!cur) return;
      cur.delete(cb);
      if (cur.size === 0) this.localListeners.delete(sessionId);
    };
  }

  emitLocal(sessionId: string, event: EngineEvent): void {
    const set = this.localListeners.get(sessionId);
    if (!set) return;
    for (const cb of [...set]) {
      try {
        cb(event);
      } catch {
        /* 单个监听器异常隔离，不影响其它订阅与 renderer 转发 */
      }
    }
  }

  clearSessionListeners(sessionId: string): void {
    this.localListeners.delete(sessionId);
  }

  resetTurnText(sessionId: string, opts?: { keepPlanDoc?: boolean }): void {
    this.host.turnText.set(sessionId, '');
    this.host.turnFallback.delete(sessionId);
    if (!opts?.keepPlanDoc) this.host.turnPlanDoc.delete(sessionId);
  }

  trackTurnText(sessionId: string, event: EngineEvent): void {
    if (event.type === 'turn.started') {
      this.host.turnFresh.add(sessionId);
      this.host.turnOpen.add(sessionId);
      this.host.liveSnippets.delete(sessionId);
    } else if (event.type === 'text.delta') {
      if (this.host.turnFresh.delete(sessionId)) {
        this.resetTurnText(sessionId);
      }
      if (!this.host.turnOpen.has(sessionId)) {
        if (this.host.turnPlanDoc.has(sessionId)) {
          log.debug('session', 'text.delta without turn.started; keeping prior turn plan document', { sessionId });
        }
        this.resetTurnText(sessionId, { keepPlanDoc: true });
        this.host.turnOpen.add(sessionId);
      }
      const full = (this.host.turnText.get(sessionId) ?? '') + event.text;
      this.host.turnText.set(sessionId, full);
      const snip = formatLiveTextSnippet(full);
      if (snip) {
        this.host.liveSnippets.set(sessionId, snip);
        this.host.emitLiveSnippet(sessionId, snip);
      }
    } else if (event.type === 'tool.upsert') {
      if (
        this.host.turnOpen.has(sessionId) &&
        (event.status === 'pending' || event.status === 'in_progress') &&
        event.toolKind !== 'compact'
      ) {
        const toolSnip = formatToolUpsert(event);
        if (toolSnip) {
          this.host.liveSnippets.set(sessionId, toolSnip);
          this.host.emitLiveSnippet(sessionId, toolSnip);
        }
        if (this.host.turnFresh.delete(sessionId)) {
          this.resetTurnText(sessionId);
        } else {
          const prev = (this.host.turnText.get(sessionId) ?? '').trim();
          if (prev) this.host.turnFallback.set(sessionId, prev);
          this.host.turnText.set(sessionId, '');
        }
      }
    } else if (event.type === 'plan.document') {
      if (this.host.turnFresh.delete(sessionId)) {
        this.resetTurnText(sessionId);
      }
      if (!this.host.turnOpen.has(sessionId)) this.host.turnOpen.add(sessionId);
      this.host.turnPlanDoc.set(sessionId, event.text);
      const snip = formatLiveTextSnippet(event.text);
      if (snip) {
        this.host.liveSnippets.set(sessionId, snip);
        this.host.emitLiveSnippet(sessionId, snip);
      }
    } else if (event.type === 'thinking.delta') {
      if (!this.host.turnText.get(sessionId)?.trim()) {
        const thinkSnip = formatLiveTextSnippet(event.text);
        if (thinkSnip) {
          const snip = `思考中: ${thinkSnip}`;
          this.host.liveSnippets.set(sessionId, snip);
          this.host.emitLiveSnippet(sessionId, snip);
        }
      }
    } else if (event.type === 'turn.ended') {
      this.host.turnOpen.delete(sessionId);
      this.host.turnFresh.delete(sessionId);
      this.host.liveSnippets.delete(sessionId);
      const fallback = (this.host.turnFallback.get(sessionId) ?? '').trim();
      if (!(this.host.turnText.get(sessionId) ?? '').trim() && fallback) {
        log.debug('session', 'turn ended without closing text; transcript falls back to pre-tool segment', {
          sessionId,
          fallbackChars: fallback.length,
        });
      }
    }
  }
}
