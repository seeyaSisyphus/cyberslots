/**
 * desktopEventProjector — 桌面渲染层 `EngineEventEnvelope` 归约器。
 *
 * 将事件顺序检查（`@shared/envelopeSequence`）、第一阶段公共运行时归约
 * （`envelope.runtimePatch ?? foldSessionRuntime`）、`ops` 消息视图收敛，以及
 * 桌面独占副作用（outbox 自动出队 / 活动摘要 / 计划预览 / 塔关闭记忆 /
 * 标题与未读镜像）拆离出 `chatStore.ts`，消除与主进程/手机端的双写漂移，
 * 并避免与 `chatStore.ts` 形成值级循环依赖。
 */

import { shouldDeferTurnCompletion } from '@shared/backgroundTask';
import { hasRuntimePatchEventType, isBatchableUiEventType } from '@shared/engineEventPerfPolicy';
import {
  classifyEnvelopeSequence,
  envelopeCursorKey,
  type EnvelopeCursor,
} from '@shared/envelopeSequence';
import { applyOpsTolerant, messagesDigest, type MessageOp } from '@shared/messageOps';
import {
  decodeRuntimeFoldWirePatch,
  foldSessionRuntime,
  mergeSessionMetaPatch,
  preserveCodexMetaModelCurrent,
  type RuntimeFoldWirePatch,
  type SessionRuntimeFoldState,
} from '@shared/sessionRuntimeFold';
import {
  planModeSupported,
  type EngineEvent,
  type EngineEventEnvelope,
  type KimiCatalogModel,
  type PermissionMode,
  type SessionMeta,
  type TurnRetryViewState,
} from '@shared/types';
import { mergeSessionListTitles, mergeSessionTitle } from '@shared/remote';

import { rlog } from '../log/logger';
import { projectorPerfTracker } from '../log/perfMonitor';
import {
  bumpSwarmRefreshSeq,
  clearDispatchAckRecord,
  clearPromptDispatchEpoch,
  clearSessionSwarmDismiss,
} from './chatStoreHelpers';
import {
  appendLiveTailNote,
  applyLiveTailOps,
  hasPendingOrInFlightTail,
  invalidateLiveTail,
  invalidateLiveTailIfActive,
} from './chatStoreLiveTail';
import { isMainOwnedQueueEvent } from './outboxBridge';
import {
  applySessionDispatchAborted,
  coalesceEngineEventEnvelopes,
  scheduleMissingAnchorHydration,
  triggerFoldResyncIfNeeded,
} from './pendingMessages';
import { clearOverflowDismissIfResolved, syncUsageContextWindow } from './modelContextWindow';
import { kimiCatalogFromRuntimeUpdate, mergeKimiCatalogFromRuntimePatch, syncKimiRuntimeCatalog } from './kimiCatalogSync';
import { captureInteractionRequestTime, reconcileInteractionSessions } from './interactionStateStore';
import { useWebAcceptStore } from './webAcceptStore';
import { extractSessionCardSummary, findPendingRequest, summarizePlanEntries, type SessionPlanProgress } from './sessionCardSummary';
import type { ChatGetFn, ChatSetFn, SessionUiState } from './chatStoreTypes';

export type DesktopSetFn = ChatSetFn;
export type DesktopGetFn = ChatGetFn;

/**
 * 窄宿主接口：将 `chatStore.ts` 内部状态与模块级定时器/集合通过回调注入，
 * 保持单向依赖，杜绝 `check-deps` 环。
 */
export interface DesktopProjectorHost {
  mutateUi: (set: DesktopSetFn, sessionId: string, fn: (ui: SessionUiState) => SessionUiState) => void;
  mutateUiBatch?: (
    set: DesktopSetFn,
    updates: ReadonlyMap<string, (ui: SessionUiState) => SessionUiState>,
  ) => void;
  removePendingMessage: (set: DesktopSetFn, sessionId: string, messageId: string) => void;
  clearCancelling: (set: DesktopSetFn, sessionId: string) => void;
  isBusyStatus: (status: SessionMeta['status'] | undefined) => boolean;
  sessionTurnBusy: (get: DesktopGetFn, sessionId: string) => boolean;
  stampTurnStart: (set: DesktopSetFn, get: DesktopGetFn, sessionId: string) => void;
  bumpSessionUpdatedAt: (sessions: SessionMeta[], sessionId: string) => SessionMeta[];
  clearActivity: (set: DesktopSetFn, get: DesktopGetFn, sessionId: string) => void;
  noteActivity: (set: DesktopSetFn, get: DesktopGetFn, sessionId: string, event: EngineEvent) => void;
  touchHistory: (sessionId: string) => void;
  persistDismissMap: (key: string, map: Record<string, string | undefined>) => void;
  towerDismissKey: string;
  activityTerminalSessions: Set<string>;
  activityLatestTurn: Map<string, number>;
  turnErrorRetryInFlight: (stopReason: string, retry: TurnRetryViewState | undefined) => boolean;
  isRaceViewOpen?: () => boolean;
  scheduleEvictHistories?: (set: DesktopSetFn, get: DesktopGetFn) => void;
  flushDeferredEvictHistories?: (set: DesktopSetFn, get: DesktopGetFn) => void;
}

type ActiveSessionViewMode = 'chat' | 'zoom';

function resolveActiveSessionViewMode(
  get: DesktopGetFn,
  host: DesktopProjectorHost,
  sessionId: string,
): ActiveSessionViewMode | null {
  if (host.isRaceViewOpen?.()) return null;
  const s = get();
  const meta = s.sessions.find((m) => m.id === sessionId);
  if (meta?.sidechat) {
    const parentId = meta.parentId;
    if (!parentId || s.activeSessionId !== parentId) return null;
    if (!s.sidechats?.[parentId]?.includes(sessionId)) return null;
    const rp = s.rightPanels?.[parentId];
    return rp?.open && rp.activeTab === `side:${sessionId}` ? 'chat' : null;
  }
  if (s.activeSessionId === sessionId) return 'chat';
  if (
    s.dashboardOpen &&
    !s.activeSessionId &&
    s.missionZoomSessionId === sessionId &&
    !s.settingsOpen &&
    !s.usageOpen &&
    !s.cronOpen &&
    !s.archivedOpen &&
    !s.sidebarSearchOpen
  ) {
    return 'zoom';
  }
  return null;
}

function markActiveSessionRead(sessionId: string, viewMode: ActiveSessionViewMode): void {
  if (viewMode === 'zoom') {
    void window.cyberslots?.sessionMarkRead?.(sessionId, { keepInterrupted: true });
    return;
  }
  void window.cyberslots?.sessionMarkRead?.(sessionId);
}

const envelopeCursors = new Map<string, EnvelopeCursor>();

interface PendingGapItem {
  set: DesktopSetFn;
  get: DesktopGetFn;
  host: DesktopProjectorHost;
  envelope: EngineEventEnvelope;
}

interface PendingGapBuffer {
  producerEpoch: number;
  queued: PendingGapItem[];
  timer: ReturnType<typeof setTimeout> | undefined;
}

const gapBuffers = new Map<string, PendingGapBuffer>();
const DESKTOP_SEQ_GAP_GRACE_MS = 50;
const DESKTOP_SEQ_GAP_MAX_BUFFERED = 64;

function clearGapBuffer(cursorKey: string): void {
  const existing = gapBuffers.get(cursorKey);
  if (!existing) return;
  if (existing.timer !== undefined) clearTimeout(existing.timer);
  gapBuffers.delete(cursorKey);
}

/** 清理指定会话在模块级持有的信封序号游标与乱序缓冲，防止删会话后残留/同 id 重建误判 stale。 */
export function forgetDesktopSessionEnvelopeState(sessionId: string): void {
  const prefix = `${sessionId}\0`;
  for (const key of [...gapBuffers.keys()]) {
    if (key.startsWith(prefix)) clearGapBuffer(key);
  }
  for (const key of [...envelopeCursors.keys()]) {
    if (key.startsWith(prefix)) envelopeCursors.delete(key);
  }
}

/** 仅供单测清理模块级信封排序游标与乱序缓冲，防止相邻用例串味。 */
export function resetDesktopEnvelopeCursorsForTest(): void {
  for (const key of [...gapBuffers.keys()]) clearGapBuffer(key);
  envelopeCursors.clear();
}

export function desktopEnvelopeStateStats(): { cursors: number; gapBuffers: number } {
  return { cursors: envelopeCursors.size, gapBuffers: gapBuffers.size };
}

function samePlanProgress(
  a: SessionPlanProgress | null | undefined,
  b: SessionPlanProgress | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.done === b.done && a.total === b.total;
}

function isBatchableUiEnvelope(envelope: EngineEventEnvelope): boolean {
  if (envelope.resync) return false;
  return isBatchableUiEventType(envelope.event.type);
}

function isActivitySideEffectEvent(event: EngineEvent): boolean {
  return event.type === 'tool.upsert' || event.type === 'thinking.delta' || event.type === 'text.delta';
}

function resolveSessionPlanContext(
  sessions: readonly SessionMeta[],
  sessionId: string,
  event: EngineEvent,
): { planModeAllowed: boolean; fallbackPermissionMode: PermissionMode } {
  const sessionMeta = sessions.find((m) => m.id === sessionId);
  const metaPatch = event.type === 'session.meta' ? event.patch : undefined;
  const effectiveEngine = metaPatch?.engine ?? sessionMeta?.engine;
  const effectivePreset = metaPatch?.agentPreset ?? sessionMeta?.agentPreset;
  return {
    planModeAllowed: effectiveEngine ? planModeSupported(effectiveEngine, effectivePreset) : true,
    fallbackPermissionMode: metaPatch?.permissionMode ?? sessionMeta?.permissionMode ?? 'default',
  };
}

function applyLightweightProjections(ui: SessionUiState, event: EngineEvent): SessionUiState {
  if (event.type === 'plan.update') {
    const nextPlan = summarizePlanEntries(event.entries);
    if (samePlanProgress(ui.planProgress, nextPlan)) return ui;
    return { ...ui, planProgress: nextPlan };
  }
  if (event.type === 'permission.request' || event.type === 'permission.resolved') {
    const nextPending = findPendingRequest(ui.messages);
    if (ui.pendingRequest === nextPending) return ui;
    return { ...ui, pendingRequest: nextPending };
  }
  return ui;
}

/** 将一批多会话交错的纯 UI 信封合为单次 Zustand `set()` 与每会话单次 `applyOpsTolerant`，
 *  消除 16+ 路并发流下每信封一次全树 selector 广播风暴；严格保持每会话事件与 ops 顺序。 */
function processBatchableEnvelopes(
  set: DesktopSetFn,
  get: DesktopGetFn,
  host: DesktopProjectorHost,
  envelopes: readonly EngineEventEnvelope[],
): void {
  interface SessionBatchPlan {
    ops: MessageOp[];
    runtimeSteps: Array<{ event: EngineEvent; runtimePatch: RuntimeFoldWirePatch | undefined }>;
    planEntries?: Extract<EngineEvent, { type: 'plan.update' }>['entries'];
    lastTextDeltaTurnId?: number;
    lastUsage?: { used: number; size: number };
    resetOverflowDismiss?: boolean;
    lastActivityEvent?: EngineEvent;
  }

  const perSession = new Map<string, SessionBatchPlan>();
  for (const envelope of envelopes) {
    const { sessionId, event, ops, runtimePatch } = envelope;
    let plan = perSession.get(sessionId);
    if (!plan) {
      plan = { ops: [], runtimeSteps: [] };
      perSession.set(sessionId, plan);
    }
    if (ops?.length) {
      for (const op of ops) plan.ops.push(op);
    }
    const isQueueOnly = isMainOwnedQueueEvent(event);
    if (!isQueueOnly) {
      if (hasRuntimePatchEventType(event.type)) {
        plan.runtimeSteps.push({ event, runtimePatch });
      }
      if (event.type === 'plan.update') {
        plan.planEntries = event.entries;
      } else if (event.type === 'text.delta') {
        plan.lastTextDeltaTurnId = event.turnId;
      } else if (event.type === 'usage.update') {
        if (event.origin === 'compaction-reset') {
          plan.lastUsage = undefined;
          plan.resetOverflowDismiss = true;
        } else {
          plan.lastUsage = { used: event.used, size: event.size };
        }
      }
      if (isActivitySideEffectEvent(event)) {
        plan.lastActivityEvent = event;
      }
    }
  }

  const now = Date.now();
  const sessionsSnapshot = get().sessions;
  const missingAnchors: Array<{ sessionId: string; afterId: string }> = [];
  const updaters = new Map<string, (ui: SessionUiState) => SessionUiState>();
  let latestKimiCatalog: readonly KimiCatalogModel[] | undefined;

  for (const [sessionId, plan] of perSession) {
    const sessionCtx =
      plan.runtimeSteps.length > 0
        ? resolveSessionPlanContext(sessionsSnapshot, sessionId, plan.runtimeSteps[0]!.event)
        : undefined;
    updaters.set(sessionId, (ui) => {
      let next: SessionUiState = { ...ui, lastActivityAt: now };
      if (plan.ops.length > 0) {
        next = {
          ...next,
          messages: applyOpsTolerant(next.messages, plan.ops, (op) => {
            if (next.hydrated) missingAnchors.push({ sessionId, afterId: op.afterId ?? '' });
          }),
        };
      }
      if (plan.runtimeSteps.length > 0 && sessionCtx) {
        for (const step of plan.runtimeSteps) {
          const patch = resolveRuntimePatch(next, step.event, step.runtimePatch, sessionCtx.planModeAllowed);
          latestKimiCatalog = mergeKimiCatalogFromRuntimePatch(
            latestKimiCatalog,
            kimiCatalogFromRuntimeUpdate(step.event),
          );
          if (patch) {
            next = applyRuntimePatchToUi(
              next,
              patch,
              sessionCtx.planModeAllowed,
              sessionCtx.fallbackPermissionMode,
            );
          }
        }
      }
      if (plan.planEntries !== undefined) {
        const nextPlan = summarizePlanEntries(plan.planEntries);
        if (!samePlanProgress(next.planProgress, nextPlan)) {
          next = { ...next, planProgress: nextPlan };
        }
      }
      return next;
    });
  }

  host.mutateUiBatch!(set, updaters);
  // KAP 目录是 server 级而非单会话私有：最新 models.update.catalog 同步全局缓存，
  // 防止设置页仍拿旧全局目录覆盖刚更新的会话目录。
  syncKimiRuntimeCatalog(set, latestKimiCatalog);

  for (const miss of missingAnchors) {
    projectorPerfTracker.noteRehydrate('missingAnchor');
    scheduleMissingAnchorHydration(get, miss.sessionId, miss.afterId);
  }
  const stateAfter = get();
  for (const [sessionId, plan] of perSession) {
    const curUi = stateAfter.ui[sessionId];
    if (plan.ops.length > 0) {
      applyLiveTailOps(sessionId, plan.ops, Boolean(curUi?.hydrated));
    }
    if (curUi?.hydrated || (curUi?.messages?.length ?? 0) > 0) host.touchHistory(sessionId);
    if (plan.lastTextDeltaTurnId !== undefined && get().planPreview[sessionId]) {
      const msgs = get().ui[sessionId]?.messages ?? [];
      const cur = msgs.find((m) => m.id === get().planPreview[sessionId]);
      if (cur && cur.kind === 'text' && !cur.planDoc) {
        for (let i = msgs.length - 1; i >= 0; i--) {
          const m = msgs[i]!;
          if (m.kind === 'text' && m.planDoc && m.turnId === plan.lastTextDeltaTurnId) {
            get().setPlanPreview(sessionId, m.id);
            break;
          }
        }
      }
    }
    if (plan.resetOverflowDismiss) {
      clearOverflowDismissIfResolved(set, get, sessionId, undefined, true);
    }
    if (plan.lastUsage) {
      clearOverflowDismissIfResolved(set, get, sessionId, plan.lastUsage);
    }
    if (plan.lastActivityEvent) {
      host.noteActivity(set, get, sessionId, plan.lastActivityEvent);
    }
  }
}

function uiFoldSlice(ui: SessionUiState): SessionRuntimeFoldState {
  return {
    models: ui.models,
    modes: ui.modes,
    commands: ui.commands,
    thinking: ui.thinking,
    swarm: ui.swarm,
    tower: ui.tower,
    towerSnapshot: ui.towerSnapshot,
    towerRunning: ui.towerRunning,
    swarmSnapshot: ui.swarmSnapshot,
    bg: ui.bgPending,
    backgroundTasks: ui.backgroundTasks,
    shadowRefusal: ui.shadowRefusal,
    usage: ui.usage,
    subagents: ui.subagents,
  };
}

function resolveRuntimePatch(
  ui: SessionUiState,
  event: EngineEvent,
  runtimePatch: RuntimeFoldWirePatch | undefined,
  planModeAllowed: boolean,
): Partial<SessionRuntimeFoldState> | undefined {
  if (runtimePatch) return decodeRuntimeFoldWirePatch(runtimePatch);
  const folded = foldSessionRuntime(uiFoldSlice(ui), event, { planModeAllowed });
  return folded.changed ? folded.patch : undefined;
}

function applyRuntimePatchToUi(
  ui: SessionUiState,
  patch: Partial<SessionRuntimeFoldState>,
  planModeAllowed: boolean,
  fallbackPermissionMode: PermissionMode = 'default',
): SessionUiState {
  const next: SessionUiState = { ...ui };
  if ('models' in patch) {
    next.models = patch.models
      ? {
          current: patch.models.current,
          available: patch.models.available.length ? patch.models.available : ui.models.available,
          catalog: patch.models.catalog?.length ? patch.models.catalog : ui.models.catalog,
        }
      : { current: '', available: [] };
  }
  if ('modes' in patch) {
    next.modes = patch.modes
      ? {
          current: patch.modes.current,
          available: patch.modes.available.length ? patch.modes.available : ui.modes.available,
          planMode: planModeAllowed ? patch.modes.planMode : false,
        }
      : { current: fallbackPermissionMode, available: [], planMode: false };
  }
  if ('thinking' in patch) next.thinking = patch.thinking;
  if ('commands' in patch) next.commands = patch.commands ?? [];
  if ('swarm' in patch) next.swarm = patch.swarm;
  if ('tower' in patch) next.tower = patch.tower;
  if ('towerSnapshot' in patch) next.towerSnapshot = patch.towerSnapshot;
  if ('towerRunning' in patch) next.towerRunning = patch.towerRunning;
  if ('swarmSnapshot' in patch) next.swarmSnapshot = patch.swarmSnapshot;
  if ('bg' in patch) next.bgPending = patch.bg;
  if ('backgroundTasks' in patch) {
    const incoming = patch.backgroundTasks;
    const prev = ui.backgroundTasks;
    if (
      incoming &&
      (!prev ||
        incoming.generation > prev.generation ||
        (incoming.generation === prev.generation && incoming.revision >= prev.revision))
    ) {
      next.backgroundTasks = incoming;
    } else if (incoming === undefined) {
      next.backgroundTasks = undefined;
    }
  }
  if ('shadowRefusal' in patch) next.shadowRefusal = patch.shadowRefusal;
  if ('usage' in patch) next.usage = patch.usage;
  if ('subagents' in patch) next.subagents = patch.subagents;
  return next;
}

function handleGoalEvent(
  set: DesktopSetFn,
  _get: DesktopGetFn,
  sessionId: string,
  event: Extract<EngineEvent, { type: 'goal.update' }>,
): void {
  const prev = _get().goals[sessionId];
  const folded = foldSessionRuntime({ goal: prev ?? null }, event);
  const g = folded.state.goal ?? null;
  if (g === null && event.goal && event.goal.status === 'complete') {
    set((s) => ({ goals: { ...s.goals, [sessionId]: undefined } }));
    return;
  }
  set((s) => ({ goals: { ...s.goals, [sessionId]: g ?? undefined } }));
}

function handleRetryEvent(
  set: DesktopSetFn,
  get: DesktopGetFn,
  sessionId: string,
  event: Extract<
    EngineEvent,
    {
      type:
        | 'turn.retry.scheduled'
        | 'turn.retry.started'
        | 'turn.retry.recovered'
        | 'turn.retry.exhausted'
        | 'turn.retry.cancelled';
    }
  >,
): void {
  const prev = get().turnRetry[sessionId];
  if (event.type === 'turn.retry.started') {
    if (!prev) return;
    set((s) => ({
      turnRetry: {
        ...s.turnRetry,
        [sessionId]: s.turnRetry[sessionId]
          ? {
              ...s.turnRetry[sessionId]!,
              attempt: event.attempt,
              phase: 'running',
              nextAt: undefined,
              ...(event.reason !== undefined ? { reason: event.reason } : {}),
              ...(event.canRetryNow !== undefined ? { canRetryNow: event.canRetryNow } : {}),
            }
          : undefined,
      },
    }));
    return;
  }
  if (event.type === 'turn.retry.recovered') {
    if (prev && prev.retryId !== event.retryId) return;
    set((s) => ({ turnRetry: { ...s.turnRetry, [sessionId]: undefined } }));
    return;
  }
  if (event.type === 'turn.retry.cancelled') {
    set((s) => ({ turnRetry: { ...s.turnRetry, [sessionId]: undefined } }));
    return;
  }
  const folded = foldSessionRuntime({ retry: prev }, event);
  const r = folded.state.retry;
  if (!r) return;
  const viewState: TurnRetryViewState = {
    retryId: r.retryId ?? event.retryId,
    turnId: r.turnId ?? event.turnId,
    attempt: r.attempt,
    maxAttempts: r.maxAttempts,
    phase: r.phase,
    ...(r.nextAt !== undefined ? { nextAt: r.nextAt } : {}),
    message: r.message ?? '',
    ...(r.reason !== undefined ? { reason: r.reason } : {}),
    ...(r.canRetryNow !== undefined ? { canRetryNow: r.canRetryNow } : {}),
  };
  if (event.type === 'turn.retry.scheduled') {
    set((s) => ({
      sessions: s.sessions.map((m) => (m.id === sessionId ? { ...m, unread: false } : m)),
      turnRetry: { ...s.turnRetry, [sessionId]: viewState },
    }));
    return;
  }
  set((s) => ({
    turnRetry: { ...s.turnRetry, [sessionId]: viewState },
  }));
}

function handleTurnEnded(
  set: DesktopSetFn,
  get: DesktopGetFn,
  host: DesktopProjectorHost,
  sessionId: string,
  event: Extract<EngineEvent, { type: 'turn.ended' }>,
  digest: string | undefined,
): void {
  const latestTurn = host.activityLatestTurn.get(sessionId);
  if (latestTurn === undefined || event.turnId >= latestTurn) {
    host.activityTerminalSessions.add(sessionId);
    host.clearActivity(set, get, sessionId);
  }
  useWebAcceptStore.getState().settleTurn(sessionId, event.turnId);
  host.clearCancelling(set, sessionId);
  const ui = get().ui[sessionId];
  const explicitStop =
    event.userStopped === true ||
    event.stopReason === 'error' ||
    event.stopReason === 'cancelled' ||
    event.stopReason === 'interrupted';
  const deferCompletion =
    !explicitStop &&
    (event.completionDeferred === true ||
      shouldDeferTurnCompletion({
        stopReason: event.stopReason,
        userStopped: event.userStopped,
        backgroundPending: event.backgroundPending,
        bgAlive: ui?.bgPending?.alive,
        bgPending: ui?.bgPending?.pending,
        tasks: ui?.backgroundTasks?.tasks,
      }));
  const activeView = resolveActiveSessionViewMode(get, host, sessionId);
  const active = activeView !== null;
  const clearInterrupted = activeView === 'chat';
  const prevMeta = get().sessions.find((m) => m.id === sessionId);
  if (activeView && (!deferCompletion || prevMeta?.unread || (clearInterrupted && prevMeta?.interrupted))) {
    markActiveSessionRead(sessionId, activeView);
  }
  const retryInFlight = host.turnErrorRetryInFlight(event.stopReason, get().turnRetry[sessionId]);
  const unread = retryInFlight
    ? false
    : event.userStopped === true
      ? false
      : deferCompletion && event.stopReason !== 'error'
        ? false
        : !active;
  const completedAt = deferCompletion ? undefined : Date.now();
  clearPromptDispatchEpoch(sessionId);
  set((s) => {
    const nextDispatchAcked = clearDispatchAckRecord(s.dispatchAcked, sessionId);
    return {
      sessions: host.bumpSessionUpdatedAt(
        s.sessions.map((m) =>
          m.id === sessionId
            ? {
                ...m,
                unread,
                interrupted: clearInterrupted ? undefined : m.interrupted,
                ...(completedAt !== undefined ? { completedAt } : {}),
              }
            : m,
        ),
        sessionId,
      ),
      ...(nextDispatchAcked !== s.dispatchAcked ? { dispatchAcked: nextDispatchAcked } : {}),
    };
  });
  host.mutateUi(set, sessionId, (ui) => {
    const nextPending = findPendingRequest(ui.messages);
    const nextSummary = ui.hydrated ? extractSessionCardSummary(ui.messages) : undefined;
    const nextPlan = nextSummary ? nextSummary.plan : ui.planProgress;
    if (
      ui.turnStartedAt === undefined &&
      ui.pendingRequest === nextPending &&
      nextSummary === undefined &&
      ui.cardSummary === undefined
    ) {
      return ui;
    }
    return {
      ...ui,
      turnStartedAt: undefined,
      pendingRequest: nextPending,
      ...(nextSummary
        ? { cardSummary: nextSummary, planProgress: nextPlan }
        : { cardSummary: undefined }),
    };
  });
  if (digest && get().ui[sessionId]?.hydrated && messagesDigest(get().ui[sessionId]!.messages) !== digest) {
    projectorPerfTracker.noteRehydrate('digestMismatch');
    rlog.warn('chat', 'message view digest mismatch; rehydrate', { sessionId });
    get().hydrateSession(sessionId, { force: true });
  }
  if (get().ui[sessionId]?.modes.planMode === true && event.stopReason !== 'error') {
    const msgs = get().ui[sessionId]?.messages ?? [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]!;
      if (m.kind === 'text' && m.turnId === event.turnId && m.planDoc) {
        get().setPlanPreview(sessionId, m.id);
        break;
      }
    }
  }
  host.scheduleEvictHistories?.(set, get);
}

function handleDefaultEventSideEffects(
  set: DesktopSetFn,
  get: DesktopGetFn,
  host: DesktopProjectorHost,
  sessionId: string,
  event: EngineEvent,
): void {
  if (event.type === 'turn.started') {
    const msgs = get().ui[sessionId]?.messages ?? [];
    const last = msgs[msgs.length - 1];
    useWebAcceptStore.getState().anchorTurn(sessionId, event.turnId, !!last && last.kind === 'user' && last.turnId === -1);
  }
  if (event.type === 'text.delta' && get().planPreview[sessionId]) {
    const msgs = get().ui[sessionId]?.messages ?? [];
    const cur = msgs.find((m) => m.id === get().planPreview[sessionId]);
    if (cur && cur.kind === 'text' && !cur.planDoc) {
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i]!;
        if (m.kind === 'text' && m.planDoc && m.turnId === event.turnId) {
          get().setPlanPreview(sessionId, m.id);
          break;
        }
      }
    }
  }
  if (event.type === 'permission.request' && event.planReview && event.body) {
    const msgs = get().ui[sessionId]?.messages ?? [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]!;
      if (m.kind === 'text' && m.planDoc && m.text === event.body) {
        get().setPlanPreview(sessionId, m.id);
        break;
      }
    }
  }
  if (event.type === 'plan.document') {
    const msgs = get().ui[sessionId]?.messages ?? [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]!;
      if (m.kind === 'text' && m.planDoc && m.text === event.text) {
        get().setPlanPreview(sessionId, m.id);
        break;
      }
    }
  }
  host.noteActivity(set, get, sessionId, event);
}

function envelopeSeqStart(envelope: EngineEventEnvelope): number | undefined {
  return envelope.seqStart ?? envelope.seq;
}

function flushReadyItems(items: PendingGapItem[]): void {
  if (items.length === 0) return;
  let i = 0;
  while (i < items.length) {
    const head = items[i]!;
    let j = i + 1;
    while (
      j < items.length &&
      items[j]!.set === head.set &&
      items[j]!.get === head.get &&
      items[j]!.host === head.host
    ) {
      j += 1;
    }
    const coalesced =
      j - i > 1
        ? coalesceEngineEventEnvelopes(items.slice(i, j).map((item) => item.envelope))
        : [head.envelope];
    if (head.host.mutateUiBatch && coalesced.length > 1) {
      let k = 0;
      while (k < coalesced.length) {
        if (!isBatchableUiEnvelope(coalesced[k]!)) {
          processDesktopEnvelope(head.set, head.get, head.host, coalesced[k]!);
          k += 1;
          continue;
        }
        let end = k + 1;
        while (end < coalesced.length && isBatchableUiEnvelope(coalesced[end]!)) end += 1;
        if (end - k > 1) {
          processBatchableEnvelopes(head.set, head.get, head.host, coalesced.slice(k, end));
        } else {
          processDesktopEnvelope(head.set, head.get, head.host, coalesced[k]!);
        }
        k = end;
      }
    } else {
      for (const envelope of coalesced) {
        processDesktopEnvelope(head.set, head.get, head.host, envelope);
      }
    }
    i = j;
  }
}

function flushGapRecovery(cursorKey: string): void {
  const entry = gapBuffers.get(cursorKey);
  if (!entry) return;
  if (entry.timer !== undefined) clearTimeout(entry.timer);
  gapBuffers.delete(cursorKey);
  if (entry.queued.length === 0) return;

  const last = entry.queued[entry.queued.length - 1]!;
  const sessionId = last.envelope.sessionId;
  const get = last.get;
  const set = last.set;
  const host = last.host;
  // 会话已删除时立即退出：避免 flushReadyItems 内 mutateUi 复活僵尸 ui[sessionId]。
  if (!get().sessions.some((m) => m.id === sessionId)) {
    forgetDesktopSessionEnvelopeState(sessionId);
    return;
  }

  const prevCursor = envelopeCursors.get(cursorKey);
  const expectedFromSeq = (prevCursor?.seq ?? 0) + 1;
  const firstBufferedSeq = envelopeSeqStart(entry.queued[0]!.envelope);
  let runningEpoch = prevCursor?.producerEpoch;
  let runningMaxSeq = prevCursor?.seq;
  const nonOverlapping: PendingGapItem[] = [];
  for (const item of entry.queued) {
    const envEpoch = item.envelope.producerEpoch;
    const envSeq = item.envelope.seq;
    const envStart = envelopeSeqStart(item.envelope);
    const overlapsRunning =
      runningEpoch !== undefined &&
      runningMaxSeq !== undefined &&
      envEpoch === runningEpoch &&
      envStart !== undefined &&
      envStart <= runningMaxSeq;
    if (!overlapsRunning) {
      nonOverlapping.push(item);
    }
    if (envEpoch !== undefined && envSeq !== undefined) {
      if (runningEpoch === undefined || envEpoch > runningEpoch) {
        runningEpoch = envEpoch;
        runningMaxSeq = envSeq;
      } else if (envEpoch === runningEpoch && (runningMaxSeq === undefined || envSeq > runningMaxSeq)) {
        runningMaxSeq = envSeq;
      }
      const cur = envelopeCursors.get(cursorKey);
      if (!cur || envEpoch > cur.producerEpoch || (envEpoch === cur.producerEpoch && envSeq > cur.seq)) {
        envelopeCursors.set(cursorKey, { producerEpoch: envEpoch, seq: envSeq });
      }
    }
  }
  if (nonOverlapping.length > 0) {
    flushReadyItems(nonOverlapping);
  }

  const drainedCursor = envelopeCursors.get(cursorKey);
  projectorPerfTracker.noteRehydrate('gap');
  rlog.warn('chat', 'desktop envelope seq gap; resyncing session', {
    sessionId,
    cursorKey,
    expectedFromSeq,
    firstBufferedSeq,
    resumedAtSeq: drainedCursor?.seq,
  });
  if (get().ui[sessionId]?.hydrated && typeof get().hydrateSession === 'function') {
    get().hydrateSession(sessionId, { force: true });
  } else if (!get().ui[sessionId]?.hydrated) {
    invalidateLiveTailIfActive(sessionId);
  }
  if (typeof window !== 'undefined' && typeof window.cyberslots?.sessionList === 'function') {
    const requestedAt = captureInteractionRequestTime();
    void window.cyberslots
      .sessionList()
      .then((list) => {
        const cur = envelopeCursors.get(cursorKey);
        if (
          drainedCursor &&
          cur &&
          (cur.producerEpoch !== drainedCursor.producerEpoch || cur.seq !== drainedCursor.seq)
        ) {
          return;
        }
        if (!get().sessions.some((m) => m.id === sessionId)) return;
        let reconciledIds: string[] | null = null;
        set((s) => {
          const next = mergeSessionListTitles(s.sessions, list);
          reconciledIds = next.map((m) => m.id);
          return { sessions: next };
        });
        if (reconciledIds) reconcileInteractionSessions(reconciledIds, requestedAt);
        const fresh = list.find((m) => m.id === sessionId);
        if (fresh) {
          host.mutateUi(set, sessionId, (ui) => ({
            ...ui,
            models: { ...ui.models, current: fresh.modelId },
            modes: {
              ...ui.modes,
              current: fresh.permissionMode,
              planMode: planModeSupported(fresh.engine, fresh.agentPreset) ? !!fresh.planMode : false,
            },
          }));
        }
      })
      .catch(() => undefined);
  }
}

function enqueueGapFrame(cursorKey: string, item: PendingGapItem): void {
  const producerEpoch = item.envelope.producerEpoch!;
  const seq = item.envelope.seq!;
  const seqStart = envelopeSeqStart(item.envelope)!;
  let buffer = gapBuffers.get(cursorKey);
  if (buffer && buffer.producerEpoch < producerEpoch) {
    clearGapBuffer(cursorKey);
    buffer = undefined;
  }
  if (!buffer) {
    buffer = { producerEpoch, queued: [], timer: undefined };
    gapBuffers.set(cursorKey, buffer);
  }
  // 区间覆盖去重：已有等大或更宽区间覆盖时跳过；新区间完全覆盖旧子区间时替换，
  // 防止 [3..3] 与 [3..5] 共存导致排空 3 后 [3..5] 卡死并误触发强制重水合。
  const alreadyCovered = buffer.queued.some((q) => {
    const qStart = envelopeSeqStart(q.envelope) ?? 0;
    const qEnd = q.envelope.seq ?? 0;
    return qStart <= seqStart && qEnd >= seq;
  });
  if (!alreadyCovered) {
    buffer.queued = buffer.queued.filter((q) => {
      const qStart = envelopeSeqStart(q.envelope) ?? 0;
      const qEnd = q.envelope.seq ?? 0;
      return !(seqStart <= qStart && seq >= qEnd);
    });
    buffer.queued.push(item);
    buffer.queued.sort(
      (a, b) =>
        (envelopeSeqStart(a.envelope) ?? 0) - (envelopeSeqStart(b.envelope) ?? 0) ||
        (a.envelope.seq ?? 0) - (b.envelope.seq ?? 0),
    );
  }
  if (buffer.queued.length >= DESKTOP_SEQ_GAP_MAX_BUFFERED) {
    flushGapRecovery(cursorKey);
    return;
  }
  if (buffer.timer === undefined) {
    buffer.timer = setTimeout(() => flushGapRecovery(cursorKey), DESKTOP_SEQ_GAP_GRACE_MS);
  }
}

function drainContiguousGapFrames(cursorKey: string, sink: PendingGapItem[]): void {
  const buffer = gapBuffers.get(cursorKey);
  if (!buffer) return;
  const initialCount = buffer.queued.length;
  while (buffer.queued.length > 0) {
    const cur = envelopeCursors.get(cursorKey);
    const head = buffer.queued[0]!;
    if (!cur || head.envelope.producerEpoch !== cur.producerEpoch) {
      clearGapBuffer(cursorKey);
      return;
    }
    const headEnd = head.envelope.seq!;
    const headStart = envelopeSeqStart(head.envelope)!;
    if (headEnd <= cur.seq) {
      buffer.queued.shift();
      continue;
    }
    if (headStart !== cur.seq + 1) break;
    buffer.queued.shift();
    envelopeCursors.set(cursorKey, { producerEpoch: cur.producerEpoch, seq: headEnd });
    sink.push(head);
  }
  if (buffer.queued.length === 0) {
    clearGapBuffer(cursorKey);
    return;
  }
  if (buffer.queued.length < initialCount && buffer.timer !== undefined) {
    clearTimeout(buffer.timer);
    buffer.timer = setTimeout(() => flushGapRecovery(cursorKey), DESKTOP_SEQ_GAP_GRACE_MS);
  }
}

/**
 * 桌面渲染层批量事件归约入口（由 `onEngineEvent` 调用）：
 * 先按原始信封完成 `(producerEpoch, seq)` 连续性校验与乱序排空，
 * 再对已确认有序的连续流式 delta 合批后交给 `processDesktopEnvelope`，
 * 避免合批吞掉中间序号触发虚假 gap 重水合。
 */
export function applyDesktopEnvelopeBatch(
  baseSet: DesktopSetFn,
  get: DesktopGetFn,
  host: DesktopProjectorHost,
  envelopes: readonly EngineEventEnvelope[],
): void {
  if (envelopes.length === 0) return;
  projectorPerfTracker.noteEnvelopes(envelopes.length);
  const set = ((partial: Parameters<DesktopSetFn>[0]) => {
    projectorPerfTracker.noteSet();
    return baseSet(partial);
  }) as DesktopSetFn;
  const ready: PendingGapItem[] = [];
  const flushReady = (): void => {
    if (ready.length === 0) return;
    flushReadyItems(ready.splice(0, ready.length));
  };

  for (const envelope of envelopes) {
    const { sessionId, lane, producerEpoch, seq } = envelope;
    const seqStart = envelopeSeqStart(envelope);
    const cursorKey = envelopeCursorKey(sessionId, lane ?? 'session');
    const prevCursor = envelopeCursors.get(cursorKey);
    const kind = classifyEnvelopeSequence(prevCursor, producerEpoch, seq, seqStart);
    if (kind === 'stale') continue;
    if (kind === 'gap') {
      // enqueueGapFrame 触顶时会同步 flushGapRecovery；先落盘已就绪前序帧以保严格顺序。
      flushReady();
      enqueueGapFrame(cursorKey, { set, get, host, envelope });
      continue;
    }
    if (kind === 'contiguous') {
      if (prevCursor && producerEpoch! > prevCursor.producerEpoch) {
        clearGapBuffer(cursorKey);
      }
      envelopeCursors.set(cursorKey, { producerEpoch: producerEpoch!, seq: seq! });
    }
    ready.push({ set, get, host, envelope });
    if (kind === 'contiguous') {
      drainContiguousGapFrames(cursorKey, ready);
    }
  }
  flushReady();
}

/** 桌面渲染层单条事件归约入口（由 `chatStore.applyEnvelope` 委托调用）。 */
export function applyDesktopEnvelope(
  set: DesktopSetFn,
  get: DesktopGetFn,
  host: DesktopProjectorHost,
  envelope: EngineEventEnvelope,
): void {
  applyDesktopEnvelopeBatch(set, get, host, [envelope]);
}

const STATUS_SETTLING_IDLE = new Set<string>(['idle', 'error', 'closed']);

function processDesktopEnvelope(
  set: DesktopSetFn,
  get: DesktopGetFn,
  host: DesktopProjectorHost,
  envelope: EngineEventEnvelope,
): void {
  const { sessionId, event, ops, digest, resync, runtimePatch } = envelope;

  if (resync) {
    host.mutateUi(set, sessionId, (ui) => ({ ...ui, lastActivityAt: Date.now() }));
    if (get().ui[sessionId]?.hydrated) {
      triggerFoldResyncIfNeeded(get, sessionId, event.type, resync);
    } else {
      invalidateLiveTailIfActive(sessionId);
    }
    return;
  }
  if (event.type === 'user.echo' && event.messageId) host.removePendingMessage(set, sessionId, event.messageId);

  const isQueueOnly = isMainOwnedQueueEvent(event);
  const needsRuntimePatch = !isQueueOnly && hasRuntimePatchEventType(event.type);
  const sessionMeta = needsRuntimePatch ? get().sessions.find((m) => m.id === sessionId) : undefined;
  const metaPatch = event.type === 'session.meta' ? event.patch : undefined;
  const effectiveEngine = metaPatch?.engine ?? sessionMeta?.engine;
  const effectivePreset = metaPatch?.agentPreset ?? sessionMeta?.agentPreset;
  const planModeAllowed = effectiveEngine ? planModeSupported(effectiveEngine, effectivePreset) : true;
  const fallbackPermissionMode: PermissionMode =
    metaPatch?.permissionMode ?? sessionMeta?.permissionMode ?? 'default';

  // 单次 mutateUi 原子合并 lastActivityAt + ops + runtimePatch + session.status 时间戳/待审批，消除每信封 2–4 次连续 set() 广播。
  let latestKimiCatalog: readonly KimiCatalogModel[] | undefined;
  const now = Date.now();
  const isStatusEvent = event.type === 'session.status';
  const wasTurnBusy = isStatusEvent ? host.sessionTurnBusy(get, sessionId) : false;
  const statusEnteringBusy = isStatusEvent && !wasTurnBusy && host.isBusyStatus(event.status);
  const statusSettlingIdle = isStatusEvent && STATUS_SETTLING_IDLE.has(event.status);
  host.mutateUi(set, sessionId, (ui) => {
    let next: SessionUiState = { ...ui, lastActivityAt: now };
    if (ops?.length) {
      next = {
        ...next,
        messages: applyOpsTolerant(next.messages, ops, (op) => {
          if (next.hydrated) {
            projectorPerfTracker.noteRehydrate('missingAnchor');
            scheduleMissingAnchorHydration(get, sessionId, op.afterId ?? '');
          }
        }),
      };
    }
    if (needsRuntimePatch) {
      const patch = resolveRuntimePatch(next, event, runtimePatch, planModeAllowed);
      latestKimiCatalog = mergeKimiCatalogFromRuntimePatch(latestKimiCatalog, kimiCatalogFromRuntimeUpdate(event));
      if (patch) {
        next = applyRuntimePatchToUi(next, patch, planModeAllowed, fallbackPermissionMode);
        next.models = preserveCodexMetaModelCurrent(next.models, event);
      }
    }
    if (!isQueueOnly) {
      next = applyLightweightProjections(next, event);
    }
    if (statusEnteringBusy) {
      next = { ...next, turnStartedAt: now };
    } else if (statusSettlingIdle) {
      const nextPending = findPendingRequest(next.messages);
      if (next.turnStartedAt !== undefined || next.pendingRequest !== nextPending) {
        next = { ...next, turnStartedAt: undefined, pendingRequest: nextPending };
      }
    }
    return next;
  });

  syncKimiRuntimeCatalog(set, latestKimiCatalog);
  const curUi = get().ui[sessionId];
  if (ops?.length) {
    applyLiveTailOps(sessionId, ops, Boolean(curUi?.hydrated));
  }
  if (curUi?.hydrated || (curUi?.messages?.length ?? 0) > 0) host.touchHistory(sessionId);
  if (isQueueOnly) return;

  switch (event.type) {
    case 'session.status': {
      // 仅真正进入回合或终态（running/awaiting/error/closed）才解除衔接闩；
      // starting / idle（含冷启动完成或 OMP 权限重启就绪）不提前废除本轮代次或闩锁，
      // 正常/异常未进入 running 的收尾由 turn.ended 或 session.dispatching(false) 负责解除。
      const settlesDispatchAck =
        event.status === 'running' ||
        event.status === 'awaiting' ||
        event.status === 'error' ||
        event.status === 'closed';
      if (settlesDispatchAck) clearPromptDispatchEpoch(sessionId);
      set((s) => {
        const prevStatus = s.sessions.find((m) => m.id === sessionId)?.status;
        const nextDispatchAcked = settlesDispatchAck
          ? clearDispatchAckRecord(s.dispatchAcked, sessionId)
          : s.dispatchAcked;
        if (prevStatus === event.status && nextDispatchAcked === s.dispatchAcked) return s;
        const base = prevStatus === event.status
          ? s.sessions
          : s.sessions.map((m) => (m.id === sessionId ? { ...m, status: event.status } : m));
        return {
          sessions:
            event.status === 'running' && prevStatus !== 'running'
              ? host.bumpSessionUpdatedAt(base, sessionId)
              : base,
          ...(nextDispatchAcked !== s.dispatchAcked ? { dispatchAcked: nextDispatchAcked } : {}),
        };
      });
      if (statusSettlingIdle) {
        const hadTurnEnded = host.activityTerminalSessions.has(sessionId);
        host.activityTerminalSessions.add(sessionId);
        host.clearActivity(set, get, sessionId);
        host.clearCancelling(set, sessionId);
        host.scheduleEvictHistories?.(set, get);
        void get().refreshWorktreePending();
        if (!curUi?.hydrated && (event.status === 'error' || !hadTurnEnded)) {
          invalidateLiveTailIfActive(sessionId);
        }
      } else {
        host.activityTerminalSessions.delete(sessionId);
        if (event.status === 'awaiting') {
          host.flushDeferredEvictHistories?.(set, get);
          if (!curUi?.hydrated && hasPendingOrInFlightTail(sessionId)) {
            invalidateLiveTail(sessionId);
          }
        }
      }
      return;
    }
    case 'session.meta': {
      let patch = event.patch;
      const activeView = patch.unread === true ? resolveActiveSessionViewMode(get, host, sessionId) : null;
      if (activeView) {
        markActiveSessionRead(sessionId, activeView);
        patch = { ...patch, unread: false };
      }
      if ('engine' in patch || 'antigravityAccountSlot' in patch || patch.engineSessionId === '') {
        bumpSwarmRefreshSeq(sessionId);
        clearSessionSwarmDismiss(set, get, sessionId);
      }
      set((s) => {
        const sessions = s.sessions.map((m) =>
          m.id === sessionId ? mergeSessionTitle(m, mergeSessionMetaPatch(m, patch)) : m,
        );
        let efforts = s.efforts;
        if ('effort' in patch) {
          efforts = { ...s.efforts };
          if (patch.effort) efforts[sessionId] = patch.effort;
          else delete efforts[sessionId];
        }
        return { sessions, efforts };
      });
      return;
    }
    case 'swarm.snapshot':
      if (event.snapshot.status === 'not-initialized') {
        bumpSwarmRefreshSeq(sessionId);
        clearSessionSwarmDismiss(set, get, sessionId);
      }
      return;
    case 'system.notice':
    case 'session.shadowRefusal':
    case 'background.tasks':
    case 'background.status':
    case 'subagents.update':
    case 'subagents.conflict':
    case 'thinking.update':
    case 'commands.update':
    case 'swarm.update':
    case 'tower.snapshot':
    case 'tower.members':
      return;
    case 'session.noteAppended':
      host.mutateUi(set, sessionId, (ui) =>
        ui.messages.some((m) => m.id === event.message.id) ? ui : { ...ui, messages: [...ui.messages, event.message] },
      );
      appendLiveTailNote(sessionId, event.message);
      return;
    case 'session.dispatchAborted':
      clearPromptDispatchEpoch(sessionId);
      set((s) => {
        const nextDispatchAcked = clearDispatchAckRecord(s.dispatchAcked, sessionId);
        return nextDispatchAcked === s.dispatchAcked ? {} : { dispatchAcked: nextDispatchAcked };
      });
      applySessionDispatchAborted(set, get, {
        sessionId,
        ...(event.messageId ? { messageId: event.messageId } : {}),
        origin: event.origin,
      });
      return;
    case 'session.dispatching':
      if (event.active) host.stampTurnStart(set, get, sessionId);
      else clearPromptDispatchEpoch(sessionId);
      set((s) => {
        const nextDispatchAcked = event.active
          ? s.dispatchAcked
          : clearDispatchAckRecord(s.dispatchAcked, sessionId);
        const dispatchingChanged = event.active !== !!s.dispatching[sessionId];
        const ackChanged = nextDispatchAcked !== s.dispatchAcked;
        if (!dispatchingChanged && !ackChanged) return {};
        const patch: { dispatching?: Record<string, boolean>; dispatchAcked?: Record<string, boolean> } = {};
        if (dispatchingChanged) {
          const next = { ...s.dispatching };
          if (event.active) next[sessionId] = true;
          else delete next[sessionId];
          patch.dispatching = next;
        }
        if (ackChanged) patch.dispatchAcked = nextDispatchAcked;
        return patch;
      });
      return;
    case 'models.update':
      set((s) => ({
        sessions: s.sessions.map((m) => (m.id === sessionId ? { ...m, modelId: event.current } : m)),
      }));
      syncUsageContextWindow(get, set, sessionId, event.current);
      return;
    case 'modes.update': {
      const planMode = planModeAllowed ? event.planMode : false;
      set((s) => ({
        sessions: s.sessions.map((m) =>
          m.id === sessionId ? { ...m, permissionMode: event.current, planMode } : m,
        ),
      }));
      return;
    }
    case 'tower.update':
      if (!event.active) {
        const next = { ...get().dismissedTower, [sessionId]: undefined };
        host.persistDismissMap(host.towerDismissKey, next);
        set(() => ({ dismissedTower: next }));
      }
      return;
    case 'usage.update':
      clearOverflowDismissIfResolved(
        set,
        get,
        sessionId,
        event.origin === 'compaction-reset' ? undefined : { used: event.used, size: event.size },
        event.origin === 'compaction-reset',
      );
      return;
    case 'goal.update':
      handleGoalEvent(set, get, sessionId, event);
      return;
    case 'turn.retry.scheduled':
    case 'turn.retry.started':
    case 'turn.retry.recovered':
    case 'turn.retry.exhausted':
    case 'turn.retry.cancelled':
      handleRetryEvent(set, get, sessionId, event);
      return;
    case 'turn.ended':
      handleTurnEnded(set, get, host, sessionId, event, digest);
      return;
    case 'error':
      host.noteActivity(set, get, sessionId, event);
      if (!ops?.length && !curUi?.hydrated) {
        invalidateLiveTailIfActive(sessionId);
      }
      return;
    default:
      if (event.type === 'turn.started' && !ops?.length && !curUi?.hydrated && hasPendingOrInFlightTail(sessionId)) {
        invalidateLiveTail(sessionId);
      }
      handleDefaultEventSideEffects(set, get, host, sessionId, event);
  }
}
