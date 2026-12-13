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
import { isBackgroundTaskEvent } from '../backgroundTaskRegistry';
import type { RetryChain, RetryCancelReason, RetryRecord } from '../lifecycle/retryChain';
import { markEventProducerEpoch } from './commandCausality';
import { createDomainEventPort, type SessionDomainEventPort } from './domainEventPort';
import { canClaimDispatchOwnerOnTurnStart } from './steerLifecycleCoordinator';
import {
  handleEngineStreamEvent as dispatchEngineStreamEvent,
  resetTurnTextState,
  trackTurnTextEvent,
  type SessionEventHandlerDeps,
} from './sessionEventHandlers';
import { maybeNotify, notifyGoalComplete, notifyTaskComplete } from './sessionNotifier';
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
      this.maybeNotify(s.meta, event);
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
