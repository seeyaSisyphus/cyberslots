import { MainEnvelopeSequencer, type EngineEventLane } from '@shared/envelopeSequence';
import { SessionScopedRegistry } from '@shared/sessionScopedRegistry';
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
  EngineEvent,
  EngineEventEnvelope,
  SessionMeta,
  UnifiedMessage,
} from '@shared/types';
import { planModeSupported } from '@shared/types';
import { IPC } from '@shared/ipc';
import { buildFoldCtx } from '@shared/foldContext';
import type { FoldCtx } from '@shared/messageFold';
import type { MessageOp } from '@shared/messageOps';
import { log } from '../../log/logger';
import { asBlockedRetryAbortable, asCancelableEngineRetry } from '../EngineAdapter';
import { isBackgroundTaskEvent } from '../backgroundTaskRegistry';
import type { RetryChain, RetryCancelReason, RetryRecord } from '../lifecycle/retryChain';
import { evaluateBlockedEngineRetry, MAX_BLOCKED_RETRY_CANCEL_ATTEMPTS } from '../turnRetry';
import { markEventProducerEpoch } from './commandCausality';
import { createDomainEventPort, type SessionDomainEventPort } from './domainEventPort';
import { canClaimDispatchOwnerOnTurnStart } from './steerLifecycleCoordinator';
import {
  handleEngineStreamEvent as dispatchEngineStreamEvent,
  resetTurnTextState,
  trackTurnTextEvent,
  type SessionEventHandlerDeps,
} from './sessionEventHandlers';
import { maybeNotify, notifyGoalComplete, notifySessionError, notifyTaskComplete } from './sessionNotifier';
import { isTowerToolEvent } from './sessionPersistenceHelpers';
import { SessionRetryRouter } from './sessionRetryRouter';
import type { EventRouterHost, RuntimeSnap } from './sessionRouterTypes';
import { isSwarmSnapshotTriggerEvent } from './sessionSwarmCoordinator';
import { captureDeferredStartEvent, type LiveSession } from './sessionTypes';

export type { EventRouterHost, RuntimeSnap };

/** 运行时事件路由器：世代过滤、三层归属分发、重试状态机、合批转发与回合文本跟踪。 */
export class SessionEventRouter {
  readonly domainEvents: SessionDomainEventPort = createDomainEventPort();
  private readonly sequencer = new MainEnvelopeSequencer();
  private readonly sessionResources = new SessionScopedRegistry({ evictionPolicy: { kind: 'session-bound' } });
  private readonly runtimeFolds = this.sessionResources.createMap<string, SessionRuntimeFoldState>();
  private adapterEpochDrops = 0;
  private readonly adapterEpochWarnAt = this.sessionResources.createMap<string, number>();
  private readonly adapterEpochDropsSinceWarn = this.sessionResources.createMap<string, number>();
  private readonly suppressedEngineRetries = this.sessionResources.createMap<
    string,
    {
      turnId: number;
      retryIds: Set<string>;
      suppressNotice: boolean;
      errorEmitted: boolean;
      cancelState: 'in-flight' | 'confirmed' | 'failed';
      cancelAttempts: number;
      escalated?: boolean;
      escalationFailures?: number;
      confirmedAttempt?: number;
      confirmedRetryId?: string;
    }
  >();
  private readonly deferredTurnErrorNotify = this.sessionResources.createSet<string>();
  private readonly engineRetryExhaustedThisTurn = this.sessionResources.createSet<string>();
  private readonly notifiedTerminalErrorTurn = this.sessionResources.createMap<string, number>();
  private readonly lastSeenTurnId = this.sessionResources.createMap<string, number>();
  private readonly localListeners = new Map<string, Set<(event: EngineEvent) => void>>();
  private readonly metaListeners = new Set<() => void>();
  private readonly retryRouter: SessionRetryRouter;
  private readonly handlerDeps: SessionEventHandlerDeps;

  constructor(private readonly host: EventRouterHost) {
    this.retryRouter = new SessionRetryRouter(host);
    this.handlerDeps = {
      host,
      handleTurnEndedRetry: (sessionId, event) => this.handleTurnEndedRetry(sessionId, event),
      hasActiveRetry: (sessionId) => this.turnRetryOf(sessionId) !== undefined,
      notifyGoalComplete: (meta, objective) => this.notifyGoalComplete(meta, objective),
      notifyTaskComplete: (meta) => this.notifyTaskComplete(meta),
      emitContextLostEnvelope: (sessionId, event) =>
        this.domainEvents.emitEnvelopeBatch([{ sessionId, event, ts: Date.now() }]),
    };
  }

  getAdapterEpochDrops(): number {
    return this.adapterEpochDrops;
  }

  disposeSessionResources(sessionId: string): void {
    this.sessionResources.disposeSession(sessionId);
  }

  disposeAllSessionResources(): void {
    this.sessionResources.disposeAll();
  }

  private markTurnErrorNotified(sessionId: string, turnId: number): void {
    this.notifiedTerminalErrorTurn.set(sessionId, turnId);
  }

  private wasTurnErrorNotified(sessionId: string, turnId: number): boolean {
    return this.notifiedTerminalErrorTurn.get(sessionId) === turnId;
  }

  forgetSessionEpochWarn(sessionId: string): void {
    this.adapterEpochWarnAt.delete(sessionId);
    this.adapterEpochDropsSinceWarn.delete(sessionId);
  }

  /** 会话回收时清除纯运行时折叠投影（保留 monotonic sequence 游标防关闭前帧倒序）。 */
  forgetRuntimeFold(sessionId: string): void {
    this.runtimeFolds.delete(sessionId);
  }

  /** 清理会话折叠态中的模型列表与思考档（保留 bg / goal / modes 等字段），避免同槽降级/重登/CLI 变更后下次 session.meta(modelId) 将旧列表复活广播。 */
  clearRuntimeModelsAndThinking(sessionId: string): void {
    const prev = this.runtimeFolds.get(sessionId);
    if (!prev || (prev.models === undefined && prev.thinking === undefined)) return;
    const next = { ...prev };
    delete next.models;
    delete next.thinking;
    this.runtimeFolds.set(sessionId, next);
  }

  /** 会话删除/清理入口（契约 448）：统一释放该会话的全部监听与世代告警节流状态。 */
  forgetSession(sessionId: string): void {
    this.clearSessionListeners(sessionId);
    this.forgetSessionEpochWarn(sessionId);
    this.sequencer.forgetSession(sessionId);
    this.sessionResources.disposeSession(sessionId);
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
    this.sessionResources.disposeAll();
    this.localListeners.clear();
    this.metaListeners.clear();
    this.sequencer.bumpEpoch();
    this.domainEvents.clear();
  }

  // ---------------------------------------------------------- turn retry

  cancelTurnRetry(sessionId: string, reason: RetryCancelReason, emit = true): void {
    this.retryRouter.cancelTurnRetry(sessionId, reason, emit);
  }

  cancelAutoRetry(sessionId: string): void {
    this.retryRouter.cancelAutoRetry(sessionId);
  }

  retryAutoRetryNow(sessionId: string): boolean {
    return this.retryRouter.retryAutoRetryNow(sessionId);
  }

  retryChainFor(sessionId: string): RetryChain | undefined {
    return this.retryRouter.retryChainFor(sessionId);
  }

  turnRetryOf(sessionId: string): RetryRecord | undefined {
    return this.retryRouter.turnRetryOf(sessionId);
  }

  ensureRetryChain(sessionId: string): RetryChain {
    return this.retryRouter.ensureRetryChain(sessionId);
  }

  async fireTurnRetry(sessionId: string): Promise<void> {
    return this.retryRouter.fireTurnRetry(sessionId);
  }

  handleTurnEndedRetry(sessionId: string, event: Extract<EngineEvent, { type: 'turn.ended' }>): void {
    this.retryRouter.handleTurnEndedRetry(sessionId, event);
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

  onEngineEvent(
    sessionId: string,
    event: EngineEvent,
    adapterEpoch?: number,
    options?: { skipTurnInvariants?: boolean },
  ): void {
    if (this.shouldDropStaleEvent(sessionId, event, adapterEpoch)) return;
    if (captureDeferredStartEvent(this.host.sessions.get(sessionId), event, adapterEpoch)) return;
    if (this.handleBackgroundTaskLedgerFrame(sessionId, event)) return;

    event = this.host.withSessionTurnId(sessionId, event);
    if (this.host.turnOrdering.dropRetiredEvent(sessionId, event)?.action === 'drop') return;
    if (
      event.type === 'turn.ended' &&
      this.host.sessions.has(sessionId) &&
      this.host.userStopPending.delete(sessionId)
    ) {
      this.host.userStopPendingOpenTurn?.delete(sessionId);
      log.info('session', 'turn ended stamped userStopped', {
        sessionId,
        turnId: event.turnId,
        stopReason: event.stopReason,
      });
      event = { ...event, userStopped: true };
    }
    this.host.turnOrdering.beforeEngineEvent(sessionId, event);
    if (!options?.skipTurnInvariants) {
      this.host.turnInvariants.observe(sessionId, this.host.sessions.get(sessionId)?.meta.engine, event);
    }
    event = this.host.trackTurnOutputDuration(sessionId, event);
    this.host.trackUsageCheckpoint(sessionId, event);

    const s = this.host.sessions.get(sessionId);
    const eventEpoch = adapterEpoch ?? s?.adapterEpoch ?? 0;
    const agyObservedInHandler = Boolean(s && event.type === 'turn.ended');
    if (event.type === 'turn.started') {
      this.suppressedEngineRetries.delete(sessionId);
      this.deferredTurnErrorNotify.delete(sessionId);
      this.engineRetryExhaustedThisTurn.delete(sessionId);
    }
    const hadActiveRetryBeforeEnd = event.type === 'turn.ended' && this.turnRetryOf(sessionId) !== undefined;
    const eventTurnId = 'turnId' in event && typeof event.turnId === 'number' && event.turnId > 0 ? event.turnId : undefined;
    if (eventTurnId !== undefined) {
      this.lastSeenTurnId.set(sessionId, eventTurnId);
    }
    if (event.type === 'turn.started') {
      this.deferredTurnErrorNotify.delete(sessionId);
      this.engineRetryExhaustedThisTurn.delete(sessionId);
      if (this.notifiedTerminalErrorTurn.get(sessionId) !== event.turnId) {
        this.notifiedTerminalErrorTurn.delete(sessionId);
      }
      if (this.suppressedEngineRetries.get(sessionId)?.turnId !== event.turnId) {
        this.suppressedEngineRetries.delete(sessionId);
      }
    }
    const turnErrBeforeEnd =
      event.type === 'turn.ended' &&
      event.userStopped !== true &&
      (event.stopReason === 'error' ||
        (event.stopReason === 'cancelled' && this.suppressedEngineRetries.has(sessionId)))
        ? this.host.turnError.get(sessionId)
        : undefined;
    const deferredCrashErr =
      event.type === 'session.status' && (event.status === 'error' || event.status === 'closed')
        ? this.host.turnError.get(sessionId)
        : undefined;
    if (s) {
      if (s.adapter) this.host.noteAdapterUse(s);
      if (isEngineStreamEvent(event)) {
        const res = this.handleEngineStreamEvent(sessionId, s, event, eventEpoch);
        if (res.stop) {
          if (event.type === 'steer.confirmed') this.host.notifyEngineIdleListeners?.(s.meta.engine);
          return;
        }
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
      if (event.type === 'turn.retry.exhausted') {
        this.engineRetryExhaustedThisTurn.add(sessionId);
      }
      if (event.type === 'error' && this.host.turnOpen.has(sessionId)) {
        // 回合尚在进行时先把报错通知延后到 turn.ended，等自动重试分类结果落地，避免「先弹出错再进 60s 冷却」。
        this.deferredTurnErrorNotify.add(sessionId);
      } else if (event.type === 'error') {
        if (event.turnId && event.turnId > 0) {
          if (!this.wasTurnErrorNotified(sessionId, event.turnId)) {
            this.maybeNotify(s.meta, event);
            this.markTurnErrorNotified(sessionId, event.turnId);
          }
        } else {
          this.maybeNotify(s.meta, event);
        }
      } else if (event.type === 'turn.retry.exhausted') {
        const exhaustedTurnId = event.turnId > 0 ? event.turnId : (this.lastSeenTurnId.get(sessionId) ?? 0);
        if (!this.wasTurnErrorNotified(sessionId, exhaustedTurnId)) {
          this.maybeNotify(s.meta, event);
          this.markTurnErrorNotified(sessionId, exhaustedTurnId);
        }
      } else if (event.type === 'turn.ended') {
        this.maybeNotify(s.meta, event);
        const hadDeferredErr = this.deferredTurnErrorNotify.delete(sessionId);
        const engineExhausted = this.engineRetryExhaustedThisTurn.delete(sessionId);
        const suppressedEnd = this.suppressedEngineRetries.get(sessionId);
        this.suppressedEngineRetries.delete(sessionId);
        const crashAfterSuppressed =
          suppressedEnd !== undefined && event.stopReason === 'cancelled' && event.userStopped !== true
            ? this.host.turnError.get(sessionId)
            : undefined;
        const notifyErr = turnErrBeforeEnd ?? crashAfterSuppressed;
        const endedTurnId = event.turnId > 0 ? event.turnId : (this.lastSeenTurnId.get(sessionId) ?? 0);
        if (
          (hadDeferredErr || suppressedEnd !== undefined) &&
          event.userStopped !== true &&
          (event.stopReason === 'error' || (suppressedEnd !== undefined && event.stopReason === 'cancelled')) &&
          !hadActiveRetryBeforeEnd &&
          this.turnRetryOf(sessionId) === undefined &&
          !engineExhausted &&
          !this.wasTurnErrorNotified(sessionId, endedTurnId) &&
          notifyErr
        ) {
          notifySessionError(this.host, s.meta, notifyErr.message);
          this.markTurnErrorNotified(sessionId, endedTurnId);
        }
      } else if (event.type === 'session.status' && (event.status === 'error' || event.status === 'closed')) {
        this.maybeNotify(s.meta, event);
        const hadDeferredErr = this.deferredTurnErrorNotify.delete(sessionId);
        const engineExhausted = this.engineRetryExhaustedThisTurn.delete(sessionId);
        this.suppressedEngineRetries.delete(sessionId);
        const crashTurnId = this.lastSeenTurnId.get(sessionId) ?? 0;
        if (
          hadDeferredErr &&
          deferredCrashErr &&
          event.detail !== 'normal' &&
          this.turnRetryOf(sessionId) === undefined &&
          !engineExhausted &&
          !this.wasTurnErrorNotified(sessionId, crashTurnId)
        ) {
          notifySessionError(this.host, s.meta, deferredCrashErr.message);
          this.markTurnErrorNotified(sessionId, crashTurnId);
        }
      } else {
        this.maybeNotify(s.meta, event);
      }
    }
    if (!agyObservedInHandler) this.host.observeAgyRecovery(sessionId, event);
    this.trackTurnText(sessionId, event);
    markEventProducerEpoch(event, eventEpoch);
    this.host.emitLocal(sessionId, event);
    const envelope = this.host.forward(sessionId, event);
    if (event.type === 'turn.ended') {
      this.host.turnOrdering.afterEngineEvent?.(sessionId, event);
      this.host.messageStore.flush(sessionId);
      void this.host.messageStore.snapshot(sessionId);
      if (envelope && envelope.resync !== true) {
        const digest = this.host.messageStore.digestOf(sessionId);
        const last = this.host.getBatchQueue().at(-1);
        if (last && last !== envelope && last.event.type === 'user.echo') {
          envelope.digest = undefined;
          last.digest = digest;
        } else {
          envelope.digest = digest;
        }
      }
      this.host.turnOrdering.retireTurn(sessionId, event.turnId);
    }
    // turn.ended 在本函数末段才经 trackTurnText 清空 turnOpen；steer.cancelled 与
    // 非运行态 session.status 亦在此统一复检忙闸，防止因早于清理前触发而漏唤醒空闲监听。
    if (
      s &&
      (event.type === 'turn.ended' ||
        event.type === 'steer.cancelled' ||
        (event.type === 'session.status' &&
          (event.status === 'idle' || event.status === 'closed' || event.status === 'error')))
    ) {
      this.host.notifyEngineIdleListeners?.(s.meta.engine);
    }
  }

  private handleEngineStreamEvent(
    sessionId: string,
    s: LiveSession,
    event: EngineStreamEvent,
    eventEpoch: number = s.adapterEpoch ?? 0,
  ): { stop: true } | { stop: false; event: EngineStreamEvent } {
    if (event.type === 'system.notice') {
      const sup = this.suppressedEngineRetries.get(sessionId);
      if (sup?.suppressNotice && (event.turnId === sup.turnId || event.turnId === -1)) {
        sup.suppressNotice = false;
        return { stop: true };
      }
    }
    if (event.type === 'error') {
      const sup = this.suppressedEngineRetries.get(sessionId);
      if (sup?.errorEmitted && (event.turnId === sup.turnId || event.turnId === undefined)) {
        return { stop: true };
      }
    }
    return dispatchEngineStreamEvent(this.handlerDeps, sessionId, s, event, eventEpoch);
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
      case 'text.continued':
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
    sessionId: string,
    s: LiveSession,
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
        return { stop: false, event };
      case 'turn.retry.scheduled': {
        const policy = this.host.settings.get().errorRetry.rateLimitPolicy ?? 'delay';
        const blocked = evaluateBlockedEngineRetry({ message: event.message, rateLimitPolicy: policy });
        if (blocked.blocked) {
          const prev = this.suppressedEngineRetries.get(sessionId);
          const sameTurn = prev?.turnId === event.turnId;
          const entry = sameTurn
            ? prev
            : {
                turnId: event.turnId,
                retryIds: new Set<string>(),
                suppressNotice: true,
                errorEmitted: false,
                cancelState: 'failed' as 'in-flight' | 'confirmed' | 'failed',
                cancelAttempts: 0,
              };
          entry.retryIds.add(event.retryId);
          entry.suppressNotice = true;
          this.suppressedEngineRetries.set(sessionId, entry);

          // 无论引擎是否实现 CancelableEngineRetry，被总闸拦截的重试都必须在总闸形成唯一终态错误事实，
          // 避免 OMP/Pi 在 rateLimitPolicy=never 取消后仅发无正文的 aborted 收口导致零错误卡/零通知。
          if (!entry.errorEmitted && event.message) {
            const existingErr = this.host.turnError.get(sessionId);
            if (existingErr && existingErr.turnId === event.turnId) {
              this.host.turnError.set(sessionId, { ...existingErr, transient: false });
            } else {
              this.onEngineEvent(
                sessionId,
                {
                  type: 'error',
                  turnId: event.turnId,
                  source: 'provider',
                  message: event.message,
                  ...(blocked.status !== undefined ? { status: blocked.status } : {}),
                  transient: false,
                },
                s.adapterEpoch,
                { skipTurnInvariants: true },
              );
            }
            entry.errorEmitted = true;
          }

          const progressedAfterConfirm =
            entry.cancelState === 'confirmed' &&
            ((event.attempt !== undefined &&
              entry.confirmedAttempt !== undefined &&
              event.attempt > entry.confirmedAttempt) ||
              (entry.confirmedRetryId !== undefined && event.retryId !== entry.confirmedRetryId));
          if (progressedAfterConfirm) {
            entry.cancelState = 'failed';
            entry.escalated = true;
          }

          if (entry.cancelState === 'in-flight' || entry.cancelState === 'confirmed') {
            return { stop: true };
          }
          const isEscalation = progressedAfterConfirm || entry.escalated === true;
          if (isEscalation) {
            // 确认失效后的更高级重试进展与普通失败重试分开计数：绝不被普通次数上限吞掉，始终放行触发 escalate=true 强停。
            if (!progressedAfterConfirm && (entry.escalationFailures ?? 0) >= MAX_BLOCKED_RETRY_CANCEL_ATTEMPTS) {
              return { stop: true };
            }
          } else if (entry.cancelAttempts >= MAX_BLOCKED_RETRY_CANCEL_ATTEMPTS) {
            return { stop: true };
          }

          entry.cancelState = 'in-flight';
          if (!isEscalation) {
            entry.cancelAttempts += 1;
          }
          const attemptNo = isEscalation ? Math.max(1, entry.cancelAttempts) : entry.cancelAttempts;
          const targetEpoch = s.adapterEpoch ?? 0;
          log.info('session', 'blocked engine auto-retry by quota/rateLimit policy', {
            sessionId,
            turnId: event.turnId,
            retryId: event.retryId,
            hardQuota: blocked.hardQuota,
            rateLimitPolicy: policy,
            cancelAttempt: attemptNo,
            escalate: isEscalation,
          });
          void this.abortBlockedEngineRetry(sessionId, s, targetEpoch, event.turnId, entry, attemptNo, {
            escalate: isEscalation,
            engineAttempt: event.attempt,
            retryId: event.retryId,
          });
          return { stop: true };
        }
        return { stop: false, event };
      }
      case 'turn.retry.started':
      case 'turn.retry.recovered':
      case 'turn.retry.exhausted':
      case 'turn.retry.cancelled':
        if (this.suppressedEngineRetries.get(sessionId)?.retryIds.has(event.retryId)) {
          return { stop: true };
        }
        return { stop: false, event };
      default: {
        const _exhaustive: never = event;
        return { stop: false, event: _exhaustive };
      }
    }
  }


  private async abortBlockedEngineRetry(
    sessionId: string,
    s: LiveSession,
    adapterEpoch: number,
    turnId: number,
    entry: {
      turnId: number;
      cancelState: 'in-flight' | 'confirmed' | 'failed';
      cancelAttempts: number;
      escalated?: boolean;
      escalationFailures?: number;
      confirmedAttempt?: number;
      confirmedRetryId?: string;
    },
    attemptNo: number,
    meta: { escalate: boolean; engineAttempt?: number; retryId: string },
  ): Promise<void> {
    const stillCurrent = (): boolean =>
      this.suppressedEngineRetries.get(sessionId) === entry &&
      entry.turnId === turnId &&
      this.host.sessions.get(sessionId) === s &&
      (s.adapterEpoch ?? 0) === adapterEpoch;

    const markConfirmed = (): void => {
      if (!stillCurrent()) return;
      entry.cancelState = 'confirmed';
      if (meta.escalate) entry.escalationFailures = 0;
      entry.confirmedAttempt = meta.engineAttempt;
      entry.confirmedRetryId = meta.retryId;
    };

    const markFailed = (): void => {
      if (!stillCurrent()) return;
      entry.cancelState = 'failed';
      if (meta.escalate) entry.escalationFailures = (entry.escalationFailures ?? 0) + 1;
    };

    const adapter = s.adapter;
    if (!adapter) {
      markConfirmed();
      return;
    }

    // 优先走适配器专门的严格强停 facet（不吞错 resolve、含回合代际复核、失败直达静默强停并结清 turn）。
    const strictAbortable = asBlockedRetryAbortable(adapter);
    if (strictAbortable) {
      try {
        await strictAbortable.abortBlockedRetry(turnId, { escalate: meta.escalate || attemptNo > 1 });
        markConfirmed();
      } catch (err) {
        log.warn('session', 'strict abortBlockedRetry failed', {
          sessionId,
          turnId,
          attemptNo,
          escalate: meta.escalate || attemptNo > 1,
        }, err);
        markFailed();
      }
      return;
    }

    const cancelable = asCancelableEngineRetry(adapter);
    if (cancelable && attemptNo === 1 && !meta.escalate) {
      try {
        await cancelable.cancelEngineRetry();
        markConfirmed();
        return;
      } catch (err) {
        log.warn('session', 'cancel blocked engine auto-retry failed; escalating to adapter.cancel()', {
          sessionId,
          turnId,
          attemptNo,
        }, err);
      }
    }

    if (!stillCurrent()) return;

    if (!meta.escalate) {
      try {
        await adapter.cancel();
        markConfirmed();
        return;
      } catch (err) {
        log.warn('session', 'cancel turn for blocked engine retry failed; escalating to adapter.dispose()', {
          sessionId,
          turnId,
          attemptNo,
        }, err);
      }
    }

    if (!stillCurrent()) return;
    markFailed();
    try {
      await adapter.dispose();
      markConfirmed();
    } catch (disposeErr) {
      log.warn('session', 'dispose adapter fallback for blocked engine retry failed', {
        sessionId,
        turnId,
        attemptNo,
      }, disposeErr);
    }
  }

  notifyGoalComplete(meta: SessionMeta, objective: string): void {
    notifyGoalComplete(this.host, meta, objective);
  }

  notifyTaskComplete(meta: SessionMeta): void {
    notifyTaskComplete(this.host, meta);
  }

  maybeNotify(meta: SessionMeta, event: EngineEvent): void {
    maybeNotify(this.host, meta, event, (id) => this.turnRetryOf(id) !== undefined);
  }

  // ---------------------------------------------------------- fold & batch forward

  private foldCtxFor(sessionId: string, event: EngineEvent): FoldCtx {
    const live = this.host.sessions.get(sessionId);
    const meta = live?.meta;
    const planModeBefore = event.type === 'modes.update' ? this.host.foldPrevPlanMode.get(sessionId) : undefined;
    if (event.type === 'modes.update') this.host.foldPrevPlanMode.delete(sessionId);
    const canClaimOwner = event.type === 'turn.started' && canClaimDispatchOwnerOnTurnStart(event);
    const owner = canClaimOwner ? this.host.turnOrdering.dispatchOwnerFor(sessionId, live?.adapterEpoch ?? 0) : undefined;
    const ownerIds = canClaimOwner
      ? (this.host.turnOrdering.dispatchOwnersFor?.(sessionId, live?.adapterEpoch ?? 0) ?? []).map((entry) => entry.messageId)
      : [];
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
      ...(ownerIds.length > 0 ? { dispatchOwnerIds: ownerIds } : {}),
    };
  }

  steerCancelKey(sessionId: string, messageId: string): string {
    return `${sessionId}\u0000${messageId}`;
  }

  private foldMessageSafely(
    sessionId: string,
    event: EngineEvent,
    errorMsg: string,
  ): { ops?: MessageOp[]; failed: boolean } {
    if (!this.host.sessions.has(sessionId)) return { failed: false };
    try {
      return {
        ops: this.host.messageStore.fold(sessionId, event, this.foldCtxFor(sessionId, event)),
        failed: false,
      };
    } catch (err) {
      this.runtimeFolds.delete(sessionId);
      log.error('session', errorMsg, { sessionId, type: event.type }, err);
      return { failed: true };
    }
  }

  private foldRuntimeSafely(
    sessionId: string,
    event: EngineEvent,
    errorMsg: string,
  ): { runtimePatch?: RuntimeFoldWirePatch; failed: boolean } {
    try {
      return { runtimePatch: this.nextRuntimePatch(sessionId, event), failed: false };
    } catch (err) {
      this.runtimeFolds.delete(sessionId);
      log.error('session', errorMsg, { sessionId, type: event.type }, err);
      return { failed: true };
    }
  }

  forward(sessionId: string, event: EngineEvent): EngineEventEnvelope {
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
    const msgFold = this.foldMessageSafely(sessionId, event, 'message fold failed');
    const ops = msgFold.ops;
    let foldFailed = msgFold.failed;
    if (event.type === 'turn.started') {
      const ownership = this.host.turnOrdering.completeTurnStart(sessionId, event, ops, !!this.host.sessions.get(sessionId)?.starting);
      const epoch = this.host.sessions.get(sessionId)?.adapterEpoch ?? 0;
      const commandId = canClaimDispatchOwnerOnTurnStart(event)
        ? this.host.commandCausality?.bindTurnStarted(sessionId, epoch, event.turnId, ownership.commandId)
        : undefined;
      log.info('session', 'turn started ownership resolved', {
        sessionId,
        turnId: event.turnId,
        ...(commandId ? { commandId } : {}),
        ...ownership,
      });
    }
    if (event.type === 'user.echo' && event.messageId) {
      this.host.queueCoordinator?.onUserEcho(sessionId, event.messageId, event.turnId);
    }
    const stamp = this.sequencer.next(sessionId, 'session');
    let runtimePatch: RuntimeFoldWirePatch | undefined;
    if (!foldFailed) {
      const rtFold = this.foldRuntimeSafely(sessionId, event, 'runtime fold failed');
      foldFailed = rtFold.failed;
      runtimePatch = rtFold.runtimePatch;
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
    }
    if (!this.host.getBatchTimer()) {
      this.host.setBatchTimer(setTimeout(() => this.flushBatch(), this.host.batchWindowMs));
    }
    return envelope;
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

  /** 外发旁路入口（BrowserService / ComputerService 工具审批等）：补通知/消息折叠与序戳并走旁路 tap。 */
  emitExternalEnvelope(raw: EngineEventEnvelope): EngineEventEnvelope {
    // Flush buffered session-lane events first so Desktop receives prior anchors (e.g. tool_call)
    // before this tool-approval envelope's message ops depend on their afterId.
    this.flushBatchNow();
    const lane: EngineEventLane = raw.lane ?? 'tool-approval';
    const live = this.host.sessions.get(raw.sessionId);
    const { ops: rawOps, runtimePatch: rawRuntimePatch, digest: rawDigest, resync: rawResync, ...rest } = raw;
    let resync = Boolean(rawResync);
    if (resync) this.runtimeFolds.delete(raw.sessionId);
    let ops = rawOps;
    if (!resync && live) {
      // Notify before folding so requestId dedupe compares only against prior messages.
      this.maybeNotify(live.meta, raw.event);
      if (ops === undefined) {
        const msgFold = this.foldMessageSafely(raw.sessionId, raw.event, 'external message fold failed');
        if (msgFold.failed) resync = true;
        else ops = msgFold.ops;
      }
      if (!resync && ops?.length && !this.host.turnOpen.has(raw.sessionId)) {
        this.host.messageStore.flush(raw.sessionId);
      }
    }
    const stamp = this.sequencer.next(raw.sessionId, lane);
    let runtimePatch = rawRuntimePatch;
    if (!resync && live && !runtimePatch) {
      const rtFold = this.foldRuntimeSafely(raw.sessionId, raw.event, 'external runtime fold failed');
      if (rtFold.failed) resync = true;
      else runtimePatch = rtFold.runtimePatch;
    }
    const envelope: EngineEventEnvelope = {
      ...rest,
      ...stamp,
      ...(resync ? { resync: true } : {}),
      ...(!resync && ops?.length ? { ops } : {}),
      ...(!resync && runtimePatch ? { runtimePatch } : {}),
      ...(!resync && rawDigest ? { digest: rawDigest } : {}),
    };
    this.domainEvents.emitEnvelopeBatch([envelope]);
    const target = this.host.getTarget();
    if (target && !target.isDestroyed()) {
      try {
        target.send(IPC.engineEvent, envelope);
      } catch (err) {
        log.warn('session', 'external envelope IPC send failed', { sessionId: envelope.sessionId }, err);
      }
    }
    // Notify local subscribers (e.g. XAgent ApprovalRelay) after folding and IPC dispatch
    // so synchronous listeners cannot resolve before the permission card has folded.
    this.emitLocal(raw.sessionId, raw.event);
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
    resetTurnTextState(this.host, sessionId, opts);
  }

  trackTurnText(sessionId: string, event: EngineEvent): void {
    trackTurnTextEvent(this.host, sessionId, event);
  }
}
