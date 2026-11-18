/**
 * desktopEventProjector — 桌面渲染层 `EngineEventEnvelope` 归约器。
 *
 * 将事件顺序检查（`@shared/envelopeSequence`）、第一阶段公共运行时归约
 * （`envelope.runtimePatch ?? foldSessionRuntime`）、`ops` 消息视图收敛，以及
 * 桌面独占副作用（outbox 自动出队 / 活动摘要 / 计划预览 / 塔关闭记忆 /
 * 标题与未读镜像）拆离出 `chatStore.ts`，消除与主进程/手机端的双写漂移，
 * 并避免与 `chatStore.ts` 形成值级循环依赖。
 */

import {
  classifyEnvelopeSequence,
  envelopeCursorKey,
  type EnvelopeCursor,
} from '@shared/envelopeSequence';
import { applyOpsTolerant, messagesDigest } from '@shared/messageOps';
import {
  decodeRuntimeFoldWirePatch,
  foldSessionRuntime,
  type RuntimeFoldWirePatch,
  type SessionRuntimeFoldState,
} from '@shared/sessionRuntimeFold';
import {
  planModeSupported,
  type EngineEvent,
  type EngineEventEnvelope,
  type PermissionMode,
  type SessionMeta,
  type TurnRetryViewState,
} from '@shared/types';
import { mergeSessionListTitles, mergeSessionTitle } from '@shared/remote';

import { rlog } from '../log/logger';
import { bumpSwarmRefreshSeq, clearSessionSwarmDismiss } from './chatStoreHelpers';
import { isMainOwnedOutbox, isMainOwnedQueueEvent, scheduleOutboxPersist, scheduleQueueSync } from './outboxBridge';
import { applySessionDispatchAborted, scheduleMissingAnchorHydration, triggerFoldResyncIfNeeded } from './pendingMessages';
import { clearOverflowDismissIfResolved, syncUsageContextWindow } from './modelContextWindow';
import { useWebAcceptStore } from './webAcceptStore';
import type { ChatGetFn, ChatSetFn, SessionUiState } from './chatStoreTypes';

export type DesktopSetFn = ChatSetFn;
export type DesktopGetFn = ChatGetFn;

/**
 * 窄宿主接口：将 `chatStore.ts` 内部状态与模块级定时器/集合通过回调注入，
 * 保持单向依赖，杜绝 `check-deps` 环。
 */
export interface DesktopProjectorHost {
  mutateUi: (set: DesktopSetFn, sessionId: string, fn: (ui: SessionUiState) => SessionUiState) => void;
  removePendingMessage: (set: DesktopSetFn, sessionId: string, messageId: string) => void;
  clearCancelling: (set: DesktopSetFn, sessionId: string) => void;
  isBusyStatus: (status: SessionMeta['status'] | undefined) => boolean;
  sessionTurnBusy: (get: DesktopGetFn, sessionId: string) => boolean;
  stampTurnStart: (set: DesktopSetFn, get: DesktopGetFn, sessionId: string) => void;
  bumpSessionUpdatedAt: (sessions: SessionMeta[], sessionId: string) => SessionMeta[];
  dispatchNextQueued: (get: DesktopGetFn, set: DesktopSetFn, sessionId: string, opts?: { noRetry?: boolean }) => void;
  clearActivity: (set: DesktopSetFn, get: DesktopGetFn, sessionId: string) => void;
  noteActivity: (set: DesktopSetFn, get: DesktopGetFn, sessionId: string, event: EngineEvent) => void;
  touchHistory: (sessionId: string) => void;
  persistDismissMap: (key: string, map: Record<string, string | undefined>) => void;
  towerDismissKey: string;
  userStopLatch: Set<string>;
  stopRequested: Set<string>;
  activityTerminalSessions: Set<string>;
  activityLatestTurn: Map<string, number>;
  turnErrorRetryInFlight: (stopReason: string, retry: TurnRetryViewState | undefined) => boolean;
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

/** 仅供单测清理模块级信封排序游标与乱序缓冲，防止相邻用例串味。 */
export function resetDesktopEnvelopeCursorsForTest(): void {
  for (const key of [...gapBuffers.keys()]) clearGapBuffer(key);
  envelopeCursors.clear();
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
  get: DesktopGetFn,
  host: DesktopProjectorHost,
  sessionId: string,
  event: Extract<EngineEvent, { type: 'goal.update' }>,
): void {
  const prev = get().goals[sessionId];
  const folded = foldSessionRuntime({ goal: prev ?? null }, event);
  const g = folded.state.goal ?? null;
  if (g === null && event.goal && event.goal.status === 'complete') {
    const hadGoal = !!get().goals[sessionId];
    set((s) => ({ goals: { ...s.goals, [sessionId]: undefined } }));
    if (!hadGoal) return;
    const status = get().sessions.find((m) => m.id === sessionId)?.status;
    if (status !== 'running' && status !== 'awaiting') {
      host.dispatchNextQueued(get, set, sessionId);
    }
    return;
  }
  set((s) => ({ goals: { ...s.goals, [sessionId]: g ?? undefined } }));
  if (g?.status === 'blocked') {
    host.dispatchNextQueued(get, set, sessionId);
  }
}

function handleRetryEvent(
  set: DesktopSetFn,
  get: DesktopGetFn,
  host: DesktopProjectorHost,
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
          ? { ...s.turnRetry[sessionId]!, attempt: event.attempt, phase: 'running', nextAt: undefined }
          : undefined,
      },
    }));
    return;
  }
  if (event.type === 'turn.retry.recovered') {
    if (prev && prev.retryId !== event.retryId) return;
    set((s) => ({ turnRetry: { ...s.turnRetry, [sessionId]: undefined } }));
    if (get().queues[sessionId]?.length) host.dispatchNextQueued(get, set, sessionId);
    return;
  }
  if (event.type === 'turn.retry.cancelled') {
    set((s) => ({ turnRetry: { ...s.turnRetry, [sessionId]: undefined } }));
    if (get().queues[sessionId]?.length) host.dispatchNextQueued(get, set, sessionId);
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
  const active = get().activeSessionId === sessionId;
  if (active) void window.cyberslots.sessionMarkRead(sessionId);
  const retryInFlight = host.turnErrorRetryInFlight(event.stopReason, get().turnRetry[sessionId]);
  const unread = retryInFlight ? false : !active;
  const completedAt = Date.now();
  set((s) => ({
    sessions: host.bumpSessionUpdatedAt(
      s.sessions.map((m) =>
        m.id === sessionId
          ? { ...m, unread, interrupted: active ? undefined : m.interrupted, completedAt }
          : m,
      ),
      sessionId,
    ),
  }));
  host.mutateUi(set, sessionId, (ui) => (ui.turnStartedAt === undefined ? ui : { ...ui, turnStartedAt: undefined }));
  if (digest && get().ui[sessionId]?.hydrated && messagesDigest(get().ui[sessionId]!.messages) !== digest) {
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
  const userStopped =
    host.stopRequested.delete(sessionId) ||
    event.userStopped === true ||
    event.stopReason === 'cancelled' ||
    event.stopReason === 'interrupted';
  if (userStopped) host.userStopLatch.add(sessionId);
  if (event.stopReason === 'background') {
    if (!event.backgroundKind || userStopped) return;
    if (event.backgroundPending !== true) host.dispatchNextQueued(get, set, sessionId);
    return;
  }
  const queue = [...(get().queues[sessionId] ?? [])];
  if (userStopped || event.backgroundPending === true) return;
  const nextIdx = queue.findIndex((q) => !q.steering);
  if (nextIdx >= 0 && event.stopReason !== 'error') host.dispatchNextQueued(get, set, sessionId);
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
  if (!isMainOwnedOutbox() && event.type === 'steer.cancelled') {
    const queue = get().queues[sessionId];
    if (queue?.some((item) => item.id === event.messageId && item.steering)) {
      set((s) => ({
        queues: {
          ...s.queues,
          [sessionId]: (s.queues[sessionId] ?? []).map((item) =>
            item.id === event.messageId ? { ...item, steering: false, steerAcked: false } : item,
          ),
        },
      }));
      scheduleOutboxPersist(get);
      scheduleQueueSync(get);
      host.dispatchNextQueued(get, set, sessionId);
    }
  }
  if (!isMainOwnedOutbox() && event.type === 'user.echo' && event.messageId) {
    const queue = get().queues[sessionId];
    if (queue?.some((item) => item.id === event.messageId)) {
      set((s) => ({
        queues: {
          ...s.queues,
          [sessionId]: queue.filter((item) => item.id !== event.messageId),
        },
      }));
      scheduleOutboxPersist(get);
    }
  }
  host.noteActivity(set, get, sessionId, event);
}

function flushGapRecovery(cursorKey: string): void {
  const entry = gapBuffers.get(cursorKey);
  if (!entry) return;
  if (entry.timer !== undefined) clearTimeout(entry.timer);
  gapBuffers.delete(cursorKey);
  if (entry.queued.length === 0) return;

  const expectedFromSeq = (envelopeCursors.get(cursorKey)?.seq ?? 0) + 1;
  const firstBufferedSeq = entry.queued[0]!.envelope.seq;
  for (const item of entry.queued) {
    const envEpoch = item.envelope.producerEpoch;
    const envSeq = item.envelope.seq;
    if (envEpoch !== undefined && envSeq !== undefined) {
      envelopeCursors.set(cursorKey, { producerEpoch: envEpoch, seq: envSeq });
    }
    processDesktopEnvelope(item.set, item.get, item.host, item.envelope);
  }

  const last = entry.queued[entry.queued.length - 1]!;
  const sessionId = last.envelope.sessionId;
  const get = last.get;
  const set = last.set;
  const host = last.host;
  const drainedCursor = envelopeCursors.get(cursorKey);
  rlog.warn('chat', 'desktop envelope seq gap; resyncing session', {
    sessionId,
    cursorKey,
    expectedFromSeq,
    firstBufferedSeq,
    resumedAtSeq: drainedCursor?.seq,
  });
  if (!get().sessions.some((m) => m.id === sessionId)) return;
  if (get().ui[sessionId]?.hydrated && typeof get().hydrateSession === 'function') {
    get().hydrateSession(sessionId, { force: true });
  }
  if (typeof window !== 'undefined' && typeof window.cyberslots?.sessionList === 'function') {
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
        set((s) => ({ sessions: mergeSessionListTitles(s.sessions, list) }));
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
  let buffer = gapBuffers.get(cursorKey);
  if (buffer && buffer.producerEpoch < producerEpoch) {
    clearGapBuffer(cursorKey);
    buffer = undefined;
  }
  if (!buffer) {
    buffer = { producerEpoch, queued: [], timer: undefined };
    gapBuffers.set(cursorKey, buffer);
  }
  if (!buffer.queued.some((q) => q.envelope.seq === seq)) {
    buffer.queued.push(item);
    buffer.queued.sort((a, b) => (a.envelope.seq ?? 0) - (b.envelope.seq ?? 0));
  }
  if (buffer.queued.length >= DESKTOP_SEQ_GAP_MAX_BUFFERED) {
    flushGapRecovery(cursorKey);
    return;
  }
  if (buffer.timer === undefined) {
    buffer.timer = setTimeout(() => flushGapRecovery(cursorKey), DESKTOP_SEQ_GAP_GRACE_MS);
  }
}

function drainContiguousGapFrames(cursorKey: string): void {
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
    const headSeq = head.envelope.seq!;
    if (headSeq <= cur.seq) {
      buffer.queued.shift();
      continue;
    }
    if (headSeq !== cur.seq + 1) break;
    buffer.queued.shift();
    envelopeCursors.set(cursorKey, { producerEpoch: cur.producerEpoch, seq: headSeq });
    processDesktopEnvelope(head.set, head.get, head.host, head.envelope);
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

/** 桌面渲染层事件归约入口（由 `chatStore.applyEnvelope` 委托调用）。 */
export function applyDesktopEnvelope(
  set: DesktopSetFn,
  get: DesktopGetFn,
  host: DesktopProjectorHost,
  envelope: EngineEventEnvelope,
): void {
  const { sessionId, lane, producerEpoch, seq } = envelope;
  const cursorKey = envelopeCursorKey(sessionId, lane ?? 'session');
  const prevCursor = envelopeCursors.get(cursorKey);
  const kind = classifyEnvelopeSequence(prevCursor, producerEpoch, seq);
  if (kind === 'stale') return;
  if (kind === 'gap') {
    enqueueGapFrame(cursorKey, { set, get, host, envelope });
    return;
  }
  if (kind === 'contiguous') {
    if (prevCursor && producerEpoch! > prevCursor.producerEpoch) {
      clearGapBuffer(cursorKey);
    }
    envelopeCursors.set(cursorKey, { producerEpoch: producerEpoch!, seq: seq! });
  }
  processDesktopEnvelope(set, get, host, envelope);
  if (kind === 'contiguous') {
    drainContiguousGapFrames(cursorKey);
  }
}

function processDesktopEnvelope(
  set: DesktopSetFn,
  get: DesktopGetFn,
  host: DesktopProjectorHost,
  envelope: EngineEventEnvelope,
): void {
  const { sessionId, event, ops, digest, resync, runtimePatch } = envelope;

  host.mutateUi(set, sessionId, (ui) => ({ ...ui, lastActivityAt: Date.now() }));
  if (resync) {
    triggerFoldResyncIfNeeded(get, sessionId, event.type, resync);
    return;
  }
  if (event.type === 'user.echo' && event.messageId) host.removePendingMessage(set, sessionId, event.messageId);
  if (ops?.length) {
    host.mutateUi(set, sessionId, (ui) => ({
      ...ui,
      messages: applyOpsTolerant(ui.messages, ops, (op) => {
        scheduleMissingAnchorHydration(get, sessionId, op.afterId ?? '');
      }),
    }));
  }
  if (event.type === 'turn.started') host.userStopLatch.delete(sessionId);
  if (get().ui[sessionId]?.hydrated) host.touchHistory(sessionId);
  if (isMainOwnedQueueEvent(event)) return;

  const sessionMeta = get().sessions.find((m) => m.id === sessionId);
  const metaPatch = event.type === 'session.meta' ? event.patch : undefined;
  const effectiveEngine = metaPatch?.engine ?? sessionMeta?.engine;
  const effectivePreset = metaPatch?.agentPreset ?? sessionMeta?.agentPreset;
  const planModeAllowed = effectiveEngine ? planModeSupported(effectiveEngine, effectivePreset) : true;
  const fallbackPermissionMode: PermissionMode =
    metaPatch?.permissionMode ?? sessionMeta?.permissionMode ?? 'default';
  if (
    event.type === 'session.meta' ||
    event.type === 'models.update' ||
    event.type === 'thinking.update' ||
    event.type === 'modes.update' ||
    event.type === 'commands.update' ||
    event.type === 'swarm.update' ||
    event.type === 'swarm.snapshot' ||
    event.type === 'tower.update' ||
    event.type === 'tower.snapshot' ||
    event.type === 'tower.members' ||
    event.type === 'background.status' ||
    event.type === 'background.tasks' ||
    event.type === 'session.shadowRefusal' ||
    event.type === 'usage.update' ||
    event.type === 'subagents.update' ||
    event.type === 'subagents.conflict'
  ) {
    host.mutateUi(set, sessionId, (ui) => {
      const patch = resolveRuntimePatch(ui, event, runtimePatch, planModeAllowed);
      return patch ? applyRuntimePatchToUi(ui, patch, planModeAllowed, fallbackPermissionMode) : ui;
    });
  }

  switch (event.type) {
    case 'session.status': {
      const wasTurnBusy = host.sessionTurnBusy(get, sessionId);
      const prevStatus = get().sessions.find((m) => m.id === sessionId)?.status;
      set((s) => {
        const base = s.sessions.map((m) => (m.id === sessionId ? { ...m, status: event.status } : m));
        return { sessions: event.status === 'running' ? host.bumpSessionUpdatedAt(base, sessionId) : base };
      });
      if (!wasTurnBusy && host.isBusyStatus(event.status)) {
        host.mutateUi(set, sessionId, (ui) => ({ ...ui, turnStartedAt: Date.now() }));
      }
      if (event.status === 'idle' || event.status === 'error' || event.status === 'closed') {
        host.activityTerminalSessions.add(sessionId);
        host.clearActivity(set, get, sessionId);
        host.mutateUi(set, sessionId, (ui) => (ui.turnStartedAt === undefined ? ui : { ...ui, turnStartedAt: undefined }));
        host.clearCancelling(set, sessionId);
        void get().refreshWorktreePending();
      } else {
        host.activityTerminalSessions.delete(sessionId);
      }
      if (event.status === 'idle' && (prevStatus === 'starting' || prevStatus === undefined)) {
        host.dispatchNextQueued(get, set, sessionId);
      }
      return;
    }
    case 'session.meta':
      if ('engine' in event.patch || 'antigravityAccountSlot' in event.patch || event.patch.engineSessionId === '') {
        bumpSwarmRefreshSeq(sessionId);
        clearSessionSwarmDismiss(set, get, sessionId);
      }
      set((s) => {
        const sessions = s.sessions.map((m) => (m.id === sessionId ? mergeSessionTitle(m, { ...m, ...event.patch }) : m));
        let efforts = s.efforts;
        if ('effort' in event.patch) {
          efforts = { ...s.efforts };
          if (event.patch.effort) efforts[sessionId] = event.patch.effort;
          else delete efforts[sessionId];
        }
        return { sessions, efforts };
      });
      return;
    case 'swarm.snapshot':
      if (event.snapshot.status === 'not-initialized') {
        bumpSwarmRefreshSeq(sessionId);
        clearSessionSwarmDismiss(set, get, sessionId);
      }
      return;
    case 'system.notice':
    case 'session.shadowRefusal':
    case 'background.tasks':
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
      return;
    case 'session.dispatchAborted':
      applySessionDispatchAborted(set, get, {
        sessionId,
        ...(event.messageId ? { messageId: event.messageId } : {}),
        origin: event.origin,
      });
      return;
    case 'background.status':
      if (event.change === 'timeout' && event.alive === 0 && event.pending === 0) {
        host.dispatchNextQueued(get, set, sessionId, { noRetry: true });
      }
      return;
    case 'cron.enqueue':
      get().enqueueTo(sessionId, event.text, event.attachments, undefined, { source: 'cron', cronTaskName: event.taskName });
      return;
    case 'remote.enqueue': {
      const dup = event.clientId !== undefined && (get().queues[sessionId] ?? []).some((q) => q.id === event.clientId);
      if (!dup) {
        get().enqueueTo(sessionId, event.text, event.attachments, undefined, {
          ...(event.clientId ? { id: event.clientId } : {}),
          ...(event.goal ? { goal: true } : {}),
        });
      }
      return;
    }
    case 'remote.steer': {
      const id = event.id ?? (get().queues[sessionId] ?? [])[0]?.id;
      if (id) void get().steerQueued(sessionId, id);
      return;
    }
    case 'remote.remove': {
      const target = (get().queues[sessionId] ?? []).find((q) => q.id === event.id);
      if (target?.steering) return;
      get().removeQueued(sessionId, event.id);
      return;
    }
    case 'remote.move': {
      const list = get().queues[sessionId] ?? [];
      const from = list.findIndex((q) => q.id === event.id);
      if (from >= 0 && from !== event.to) get().moveQueued(sessionId, from, event.to);
      return;
    }
    case 'session.dispatching':
      if (event.active) host.stampTurnStart(set, get, sessionId);
      set((s) => {
        if (event.active === !!s.dispatching[sessionId]) return {};
        const next = { ...s.dispatching };
        if (event.active) next[sessionId] = true;
        else delete next[sessionId];
        return { dispatching: next };
      });
      if (!event.active) host.dispatchNextQueued(get, set, sessionId, { noRetry: true });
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
      clearOverflowDismissIfResolved(set, get, sessionId, { used: event.used, size: event.size });
      return;
    case 'goal.update':
      handleGoalEvent(set, get, host, sessionId, event);
      return;
    case 'turn.retry.scheduled':
    case 'turn.retry.started':
    case 'turn.retry.recovered':
    case 'turn.retry.exhausted':
    case 'turn.retry.cancelled':
      handleRetryEvent(set, get, host, sessionId, event);
      return;
    case 'turn.ended':
      handleTurnEnded(set, get, host, sessionId, event, digest);
      return;
    case 'error':
      host.noteActivity(set, get, sessionId, event);
      return;
    default:
      handleDefaultEventSideEffects(set, get, host, sessionId, event);
  }
}
