/**
 * sessionEventHandlers —— 运行时事件归属分派与回合文本/元数据/状态/错误副作用处理器。
 * 从 sessionEventRouter.ts 抽出，减少主路由器体积与分支复杂度。
 */
import { randomUUID } from 'node:crypto';

import { projectBackgroundActivity, shouldDeferTurnCompletion } from '@shared/backgroundTask';
import type { EngineStreamEvent } from '@shared/engineEventOwnership';
import { cleanGoalObjective } from '@shared/goal';
import { advanceGoalClock } from '@shared/goalDuration';
import { planModeSupported, type EngineEvent, type SessionMeta } from '@shared/types';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { canonicalWorkspaceRoot, isSameWorkspacePath, workspacePathKey } from '../../workspace/workspacePaths';
import { asContextWindowAware } from '../EngineAdapter';
import { serializeHandoverForEngine } from '../compactionHistory';
import { CONTEXT_OVERFLOW_CODE, parseContextOverflowError } from '../contextOverflowError';
import {
  commandMayWrite,
  mayMutateWorkspaceFiles,
  trackToolUpsertAttribution,
  withSubagentAttribution,
} from '../fileMutationRisk';
import { CWD_BOUND_SESSION_ENGINES } from '../sessionCwdBinding';
import { isUnfinishedSubagentCard } from '../subagentHandoverProgress';
import { reconcileEngineExited } from './backgroundLivenessReconciler';
import { formatLiveTextSnippet, formatToolUpsert, materializeTurnText } from './sessionPersistenceHelpers';
import type { EventRouterHost } from './sessionRouterTypes';
import type { LiveSession } from './sessionTypes';
import { canClaimDispatchOwnerOnTurnStart } from './steerLifecycleCoordinator';

type ToolUpsert = Extract<EngineEvent, { type: 'tool.upsert' }>;

function toolEventMayMutate(ev: ToolUpsert): boolean {
  const kind = (ev.toolKind ?? '').toLowerCase();
  if (['edit', 'write', 'delete', 'move'].includes(kind)) return true;
  if (['execute', 'shell', 'bash', 'command'].includes(kind)) {
    const command = ev.content?.command;
    return command ? commandMayWrite(command) : true;
  }
  const name = (ev.toolName ?? '').toLowerCase();
  if (['edit', 'write', 'delete', 'move', 'bash', 'shell', 'execute'].includes(name)) return true;
  // 显式只读工具即便带 locations 也不得误开后台归因段
  if (['read', 'search', 'fetch', 'think', 'grep', 'glob', 'view'].includes(kind)) return false;
  if (['read', 'search', 'fetch', 'think', 'grep', 'glob', 'view'].includes(name)) return false;
  if ((ev.locations?.length ?? 0) > 0 || ev.content?.diff !== undefined || ev.content?.patch !== undefined) return true;
  return kind !== 'task' && mayMutateWorkspaceFiles(ev);
}

function hasBackgroundNativeWriteSignal(event: ToolUpsert): boolean {
  if ((event.toolCallId ?? '').trim().startsWith('xagent:')) return false;
  const projected = withSubagentAttribution(event);
  if (projected.length > 1) {
    return projected.slice(1).some(
      (ev) => ev.status !== 'failed' && ev.status !== 'canceled' && toolEventMayMutate(ev),
    );
  }
  return event.toolKind !== 'task' && toolEventMayMutate(event);
}

/** 主回合结束后收到原生子代理写信号且仍有后台任务时，惰性开启受控后台归因段。 */
function maybeOpenBackgroundChangeSegment(
  host: EventRouterHost,
  sessionId: string,
  s: LiveSession,
  event: ToolUpsert,
): void {
  if (host.turnOpen.has(sessionId)) return;
  if (!host.deferredCompletion.has(sessionId) && s.bgAlive + s.bgPending <= 0) return;
  if (!hasBackgroundNativeWriteSignal(event)) return;
  host.changes.beginBackgroundAttribution?.(sessionId, s.meta.cwd);
}

/** 串行闭合后台归因段：noteTurnEnded + scanTurnEnd 走既有 scanSettle 链，异常退出/关闭全出口无悬空。 */
export function closeBackgroundChangeSegment(host: EventRouterHost, sessionId: string): void {
  const root = host.changes.takeBackgroundAttributionRoot?.(sessionId);
  if (!root) return;
  host.changes.noteTurnEnded(sessionId);
  host.scanSettle.set(
    sessionId,
    (host.scanSettle.get(sessionId) ?? Promise.resolve())
      .then(() => host.changes.scanTurnEnd(sessionId, root))
      .catch((err) => log.warn('session', 'background change segment scan failed', { sessionId }, err)),
  );
}

export interface SessionEventHandlerDeps {
  readonly host: EventRouterHost;
  handleTurnEndedRetry: (sessionId: string, event: Extract<EngineEvent, { type: 'turn.ended' }>) => void;
  hasActiveRetry: (sessionId: string) => boolean;
  notifyGoalComplete: (meta: SessionMeta, objective: string) => void;
  notifyTaskComplete: (meta: SessionMeta) => void;
  emitContextLostEnvelope: (sessionId: string, event: Extract<EngineStreamEvent, { type: 'session.contextLost' }>) => void;
}

export function handleEngineStreamEvent(
  deps: SessionEventHandlerDeps,
  sessionId: string,
  s: LiveSession,
  event: EngineStreamEvent,
  eventEpoch: number = s.adapterEpoch ?? 0,
): { stop: true } | { stop: false; event: EngineStreamEvent } {
  const { host } = deps;
  if (event.type === 'subagents.update') {
    if (event.applied) {
      const reverted = event.reverted === true;
      const evidence = reverted ? undefined : event.degraded === true ? 'assumed' : 'ack';
      if (host.recordSubagentApplyState) {
        host.recordSubagentApplyState(s.meta.engine, sessionId, true, evidence, event.key, reverted);
      } else if (evidence) {
        host.recordSubagentApplyEvidence(s.meta.engine, evidence);
      }
    } else {
      host.recordSubagentApplyState?.(s.meta.engine, sessionId, false, undefined, event.key);
    }
    return { stop: false, event };
  }
  if (event.type === 'session.status') {
    applySessionStatusEvent(host, sessionId, s, event);
    return { stop: false, event };
  }
  if (event.type === 'session.meta') {
    return { stop: false, event: applySessionMetaEvent(host, s, event) };
  }
  if (event.type === 'models.update') {
    return { stop: false, event: applyModelsUpdateEvent(host, sessionId, s, event) };
  }
  if (event.type === 'usage.update') {
    return applyUsageUpdateEvent(host, sessionId, s, event);
  }
  if (event.type === 'thinking.update') {
    host.noteRuntimeSnap(sessionId, {
      thinking: { current: event.current, available: event.available, model: event.model },
    });
    return { stop: false, event };
  }
  if (event.type === 'modes.update' && event.current) {
    applyModesUpdateEvent(host, sessionId, s, event);
    return { stop: false, event };
  }
  if (event.type === 'commands.update') {
    host.noteRuntimeSnap(sessionId, { commands: event.commands });
    return { stop: false, event };
  }
  if (event.type === 'turn.ended') {
    return { stop: false, event: applyTurnEndedEvent(deps, sessionId, s, event, eventEpoch) };
  }
  if (event.type === 'turn.started') {
    applyTurnStartedEvent(host, deps.hasActiveRetry(sessionId), sessionId, s, event, eventEpoch);
    return { stop: false, event };
  }
  if (event.type === 'background.status') {
    applyBackgroundStatusEvent(host, sessionId, s, event);
    return { stop: false, event };
  }
  if (event.type === 'goal.update') {
    if (!event.goal && host.goalDispatchInFlight.has(sessionId)) return { stop: true };
    applyGoalUpdateEvent(deps, sessionId, s, event);
    return { stop: false, event };
  }
  if (event.type === 'steer.confirmed') {
    host.queueCoordinator?.onSteerConfirmed(sessionId, event.messageId, event.turnId);
    host.flushPendingSteerEcho(sessionId, event.messageId, event.turnId);
    return { stop: true };
  }
  if (event.type === 'steer.cancelled') {
    host.cancelPendingSteerEcho(sessionId, event.messageId, event.reason === 'engine');
    host.queueCoordinator?.onSteerCancelled(sessionId, event.messageId, event.reason);
    return { stop: false, event };
  }
  if (event.type === 'tool.upsert') {
    maybeOpenBackgroundChangeSegment(host, sessionId, s, event);
    trackToolUpsertAttribution(host.changes, s.meta.id, s.meta.cwd, event);
    return { stop: false, event };
  }
  if (event.type === 'session.contextLost') {
    applyContextLostEvent(deps, sessionId, s, event);
    return { stop: true };
  }
  if (event.type === 'error') {
    applyErrorEvent(host, sessionId, s, event);
    return { stop: false, event };
  }
  return { stop: false, event };
}

function applySessionStatusEvent(
  host: EventRouterHost,
  sessionId: string,
  s: LiveSession,
  event: Extract<EngineStreamEvent, { type: 'session.status' }>,
): void {
  const prevStatus = s.meta.status;
  s.meta.status = event.status;
  if (event.status === 'running' || event.status === 'awaiting') host.stampTurnClock(sessionId);
  else if (event.status === 'idle' || event.status === 'error' || event.status === 'closed') {
    host.clearTurnClock(sessionId);
  }
  if (event.detail === 'engine-exited') {
    host.flushBackgroundUsage(s.meta.id, s.adapter);
    s.adapter = undefined;
    const epochAtExit = s.adapterEpoch ?? 0;
    queueMicrotask(() => {
      if (host.sessions.get(s.meta.id) === s && (s.adapterEpoch ?? 0) === epochAtExit) {
        host.markRetiredEpoch(s, epochAtExit);
        host.bumpAdapterEpoch(s);
      }
    });
    reconcileEngineExited(s, {
      forward: (sid, ev) => host.forward(sid, ev),
      onBackgroundCleared: (sid) => {
        closeBackgroundChangeSegment(host, sid);
        if (!host.turnOpen.has(sid) && host.deferredCompletion.has(sid)) {
          host.scheduleDeferredRealize(sid);
        }
        host.queueCoordinator?.onBackgroundIdleTimeout(sid);
      },
    });
  }
  if (event.status === 'error' && (event.detail === 'engine-exited' || event.detail === 'spawn-failed')) {
    host.onIncidentTrigger?.(sessionId, 'adapter-exit', event.detail);
  }
  // 仅非 running → running 跳变刷新 updatedAt；回合内重复广播 running 不得抢占排位（契约 24）。
  if (event.status === 'running' && prevStatus !== 'running') s.meta.updatedAt = Date.now();
  host.persistMetas();
  if (event.status === 'idle') {
    host.sweepIdleAdapters();
    host.queueCoordinator?.onSessionStatus?.(sessionId, event.status);
  }
  if (event.status === 'idle' || event.status === 'closed') host.flushEngineSubagentApply(s.meta.engine);
  else if (event.status === 'error') host.notifyEngineIdleListeners?.(s.meta.engine);
}

function applySessionMetaEvent(
  host: EventRouterHost,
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
    const tryCanonKey = (p: string): string => {
      try {
        return workspacePathKey(canonicalWorkspaceRoot(p));
      } catch {
        return workspacePathKey(p);
      }
    };
    const effectiveRoots = host.effectiveWorkspaceRoots
      ? host.effectiveWorkspaceRoots(s.meta)
      : (s.meta.workspaceRoots ?? []);
    const nextCwdKey = tryCanonKey(s.meta.cwd);
    const stayedInMultiRoot =
      effectiveRoots.length > 1 && effectiveRoots.some((r) => tryCanonKey(r) === nextCwdKey);
    void host.changes
      .rebindRoot(
        s.meta.id,
        s.meta.cwd,
        running,
        stayedInMultiRoot ? { preserveIsolateHistory: true } : undefined,
      )
      .catch((err) => log.warn('session', 'change ledger rebind failed after cwd move', { sessionId: s.meta.id }, err));
    if (CWD_BOUND_SESSION_ENGINES.has(s.meta.engine) && metaPatch.engineSessionCwd === undefined) {
      s.meta.engineSessionCwd = s.meta.cwd;
    }
    let detachedWorktree = false;
    if (s.meta.worktree) {
      const cwdKey = workspacePathKey(s.meta.cwd);
      const stillInside = host.uniqueWorktreeEntries(s.meta.worktree).some((entry) => {
        const rootKey = workspacePathKey(entry.path);
        return cwdKey === rootKey || cwdKey.startsWith(`${rootKey}/`);
      });
      if (!stillInside) {
        s.meta.worktree = undefined;
        detachedWorktree = true;
      }
    }
    host.deliverSessionSystemNote(s.meta.id, {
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
  if (resumeDowngraded && host.getMessages(s.meta.id).length > 0) {
    const inflight = host.seedHistoryFor(s.meta.id).catch(() => undefined);
    host.seedInflight.set(s.meta.id, inflight);
    void inflight.finally(() => {
      if (host.seedInflight.get(s.meta.id) === inflight) host.seedInflight.delete(s.meta.id);
    });
    log.warn('session', 'engine resume downgraded mid-flight — history serialized into contextSeed', {
      sessionId: s.meta.id,
      engine: s.meta.engine,
      engineSessionId: s.meta.engineSessionId,
    });
  }
  host.persistMetas();
  return nextEvent;
}

function applyModelsUpdateEvent(
  host: EventRouterHost,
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
  const knownModels = host.runtimeSnaps.get(sessionId)?.models;
  const prevModel = knownModels?.current;
  host.noteRuntimeSnap(sessionId, {
    models: {
      current: nextEvent.current,
      available: nextEvent.available.length ? nextEvent.available : (knownModels?.available ?? []),
    },
  });
  if (nextEvent.current && nextEvent.current !== prevModel) {
    host.syncContextWindowForModel(sessionId, nextEvent.current);
  }
  return nextEvent;
}

/** 压缩完成但无新实时用量上报时，清空宿主的陈旧占用快照、分支初始种子与缓存。 */
export function clearSessionUsageForCompaction(
  host: EventRouterHost,
  sessionId: string,
  s: LiveSession,
): void {
  host.lastUsageSnapshot.delete(sessionId);
  host.usageSeedCache.delete(sessionId);
  if (s.meta.branchSeedTokens !== undefined) {
    s.meta.branchSeedTokens = undefined;
    host.persistMetas();
  }
}

function applyUsageUpdateEvent(
  host: EventRouterHost,
  sessionId: string,
  s: LiveSession,
  event: Extract<EngineStreamEvent, { type: 'usage.update' }>,
): { stop: true } | { stop: false; event: Extract<EngineStreamEvent, { type: 'usage.update' }> } {
  if (event.origin === 'compaction-reset') {
    clearSessionUsageForCompaction(host, sessionId, s);
    return { stop: false, event };
  }
  let nextEvent = event;
  const knownUsage = host.lastUsageSnapshot.get(sessionId);
  if (nextEvent.size <= 0 && knownUsage && knownUsage.size > 0) {
    nextEvent = { ...nextEvent, size: knownUsage.size };
    asContextWindowAware(host.sessions.get(sessionId)?.adapter)?.setContextWindow(knownUsage.size);
  }
  if (nextEvent.size > 0) {
    host.lastUsageSnapshot.set(sessionId, { used: nextEvent.used, size: nextEvent.size });
    const retireBranchSeed =
      s.meta.branchSeedTokens !== undefined &&
      nextEvent.origin !== 'resume-seed' &&
      !(s.meta.contextSeed && !host.seedPreserve.has(sessionId));
    if (retireBranchSeed) {
      s.meta.branchSeedTokens = undefined;
      host.usageSeedCache.delete(sessionId);
    }
    const windowChanged = nextEvent.origin !== 'resume-seed' && s.meta.contextWindow !== nextEvent.size;
    if (windowChanged) s.meta.contextWindow = nextEvent.size;
    if (windowChanged || retireBranchSeed) host.persistMetas();
    return { stop: false, event: nextEvent };
  }
  host.lastUsageSnapshot.set(sessionId, { used: nextEvent.used, size: 0 });
  host.syncContextWindowForModel(sessionId, s.meta.modelId);
  return { stop: true };
}

function applyModesUpdateEvent(
  host: EventRouterHost,
  sessionId: string,
  s: LiveSession,
  event: Extract<EngineStreamEvent, { type: 'modes.update' }>,
): void {
  host.foldPrevPlanMode.set(sessionId, s.meta.planMode === true);
  s.meta.permissionMode = event.current;
  const nextPlanMode = event.planMode === true && planModeSupported(s.meta.engine, s.meta.agentPreset);
  if (nextPlanMode !== s.meta.planMode) host.persistMetas();
  s.meta.planMode = nextPlanMode;
  host.noteRuntimeSnap(sessionId, {
    modes: { current: event.current, available: event.available, planMode: event.planMode },
  });
}

function applyTurnEndedEvent(
  deps: SessionEventHandlerDeps,
  sessionId: string,
  s: LiveSession,
  event: Extract<EngineStreamEvent, { type: 'turn.ended' }>,
  eventEpoch: number = s.adapterEpoch ?? 0,
): Extract<EngineStreamEvent, { type: 'turn.ended' }> {
  const { host } = deps;
  let nextEvent = event;
  if (nextEvent.userStopped !== true && host.userStopPending.delete(sessionId)) {
    host.userStopPendingOpenTurn?.delete(sessionId);
    log.info('session', 'turn ended stamped userStopped', {
      sessionId,
      turnId: event.turnId,
      stopReason: event.stopReason,
    });
    nextEvent = { ...event, userStopped: true };
  }
  deps.handleTurnEndedRetry(sessionId, nextEvent);
  if (nextEvent.stopReason === 'error' && host.seedPreserve.has(sessionId)) {
    host.seedErroredTurns.add(sessionId);
    log.warn('session', 'turn ended with error while carrying contextSeed — seed preserved for the next send', {
      sessionId,
      turnId: nextEvent.turnId,
      seedChars: host.sessions.get(sessionId)?.meta.contextSeed?.length ?? 0,
    });
  } else {
    host.seedPreserve.delete(sessionId);
  }
  const tasks = s.bgTasks?.snapshot().tasks;
  const bgActivity = projectBackgroundActivity({ bgAlive: s.bgAlive, bgPending: s.bgPending, tasks });
  const hasActiveDerived = host.hasActiveDerived?.(sessionId) === true;
  const hasPendingContinuation = host.hasPendingDerivedContinuation?.(sessionId) === true;
  const deferCompletion = shouldDeferTurnCompletion({
    stopReason: nextEvent.stopReason,
    userStopped: nextEvent.userStopped,
    backgroundPending: nextEvent.backgroundPending,
    bgAlive: s.bgAlive,
    bgPending: s.bgPending,
    tasks,
    hasActiveDerived,
    hasPendingDerivedContinuation: hasPendingContinuation,
  });
  if (
    nextEvent.userStopped === true ||
    nextEvent.stopReason === 'cancelled' ||
    nextEvent.stopReason === 'interrupted' ||
    (nextEvent.stopReason === 'error' && !deferCompletion)
  ) {
    host.cancelBgNotice?.(sessionId);
  }
  if (nextEvent.stopReason === 'error' && deps.hasActiveRetry(sessionId)) {
    s.meta.unread = false;
  } else if (nextEvent.userStopped === true) {
    // 用户主动停止的任务不点亮「已完成未查看」金点（契约 637 仅约束显式停止不延后 completedAt）。
    s.meta.unread = false;
  } else if (deferCompletion && nextEvent.stopReason !== 'error') {
    // 主线程只是暂停等待后台任务时，状态仍在执行中/后台等待，不点亮「已完成未查看」金点。
    s.meta.unread = false;
  } else {
    s.meta.unread = true;
  }
  if (deferCompletion) {
    host.deferredCompletion.add(s.meta.id);
    log.info('session', 'turn ended with background pending; completion deferred', { sessionId: s.meta.id });
    if (
      nextEvent.backgroundPending !== true &&
      !bgActivity.blocksTurnCompletion &&
      bgActivity.hostActive === 0 &&
      !hasActiveDerived &&
      hasPendingContinuation
    ) {
      host.scheduleDeferredRealize(s.meta.id);
    }
  } else {
    if (host.clearDeferredCompletion ? host.clearDeferredCompletion(s.meta.id) : host.deferredCompletion.delete(s.meta.id)) {
      log.info('session', 'deferred completion realized on plain turn end', { sessionId: s.meta.id });
      const prefs = host.settings.get().notifications;
      if (
        nextEvent.stopReason === 'background' &&
        nextEvent.backgroundKind &&
        nextEvent.userStopped !== true &&
        prefs.taskComplete &&
        !s.meta.title.startsWith('⏰')
      ) {
        deps.notifyTaskComplete(s.meta);
      }
    }
    s.meta.completedAt = Date.now();
  }
  s.meta.updatedAt = Date.now();
  host.persistMetas();
  host.clearTurnClock(sessionId);
  host.changes.noteTurnEnded(s.meta.id);
  host.scanSettle.set(
    s.meta.id,
    (host.scanSettle.get(s.meta.id) ?? Promise.resolve())
      .then(() => host.changes.scanTurnEnd(s.meta.id, s.meta.cwd))
      .catch((err) => log.warn('session', 'turn-end change scan failed', { sessionId: s.meta.id }, err)),
  );
  host.observeAgyRecovery(sessionId, nextEvent);
  const retrying = deps.hasActiveRetry(sessionId);
  const accountRecovering =
    nextEvent.stopReason === 'error' &&
    nextEvent.userStopped !== true &&
    host.hasPendingAccountRecovery?.(sessionId) === true;
  // 自动重试、账号故障切换、或后台任务延后收口（deferCompletion）时，当前任务并未真正结束：
  // 不得提前触发 notifyBuiltinMcpTurnEnded 回收内置浏览器 agent 标签页；待终态或 onDeferredRealized 再收口。
  const keepMcpTurnAlive =
    nextEvent.userStopped !== true && (retrying || accountRecovering || deferCompletion);
  if (!keepMcpTurnAlive) {
    host.notifyBuiltinMcpTurnEnded(s.meta.id);
  }
  const epoch = eventEpoch;
  let settledPrimaryCommandId: string | undefined;
  if ((retrying || accountRecovering) && nextEvent.userStopped !== true) {
    const reopened =
      host.commandCausality?.reopenTurnForRetry(sessionId, epoch, nextEvent.turnId) ??
      host.commandCausality?.reopenDeferredForRetry?.(sessionId);
    if (accountRecovering && reopened) {
      host.bindAccountRecoveryCommandId?.(sessionId, reopened);
    }
  } else {
    const reason = nextEvent.userStopped
      ? 'cancelled'
      : nextEvent.stopReason === 'error'
        ? 'error'
        : nextEvent.stopReason === 'cancelled' || nextEvent.stopReason === 'interrupted'
          ? 'aborted'
          : 'completed';
    const errMsg = nextEvent.stopReason === 'error' ? host.turnError.get(sessionId)?.message : undefined;
    if (
      nextEvent.backgroundPending === true &&
      nextEvent.userStopped !== true &&
      nextEvent.stopReason !== 'error' &&
      nextEvent.stopReason !== 'cancelled' &&
      nextEvent.stopReason !== 'interrupted'
    ) {
      host.commandCausality?.deferTurnSettlement?.(sessionId, epoch, nextEvent.turnId, {
        ok: reason === 'completed',
        reason,
        error: errMsg,
      });
    } else {
      const deferredResults =
        host.commandCausality?.flushDeferredSettlement?.(
          sessionId,
          reason === 'completed' ? undefined : reason,
          errMsg,
        ) ?? [];
      const deferredPrimaryCommandId = deferredResults.find((r) => r.primaryCommandId)?.primaryCommandId;
      const settled = host.commandCausality?.settleByTurn(sessionId, epoch, nextEvent.turnId, {
        ok: reason === 'completed',
        reason,
        error: errMsg,
      });
      settledPrimaryCommandId = settled?.primaryCommandId ?? deferredPrimaryCommandId;
      host.onTurnSettledWithCommand?.(sessionId, nextEvent, settledPrimaryCommandId);
    }
  }
  host.queueCoordinator?.onTurnEnded(sessionId, {
    stopReason: nextEvent.stopReason,
    userStopped: nextEvent.userStopped,
    backgroundPending: nextEvent.backgroundPending,
    backgroundKind: nextEvent.backgroundKind,
    retrying,
  });
  return deferCompletion && !nextEvent.completionDeferred
    ? { ...nextEvent, completionDeferred: true }
    : nextEvent;
}

function applyTurnStartedEvent(
  host: EventRouterHost,
  hasRetry: boolean,
  sessionId: string,
  s: LiveSession,
  event: Extract<EngineStreamEvent, { type: 'turn.started' }>,
  eventEpoch: number = s.adapterEpoch ?? 0,
): void {
  if (canClaimDispatchOwnerOnTurnStart(event)) {
    const owners = host.turnOrdering.dispatchOwnersFor?.(sessionId, eventEpoch);
    const ownerCommandId =
      owners?.find((entry) => entry.commandId)?.commandId ??
      host.turnOrdering.dispatchOwnerFor?.(sessionId, eventEpoch)?.commandId;
    host.commandCausality?.bindTurnStarted(sessionId, eventEpoch, event.turnId, ownerCommandId);
  }
  host.turnError.delete(sessionId);
  if (s.meta.status !== 'running' && s.meta.status !== 'awaiting') {
    s.meta.status = 'running';
    host.stampTurnClock(sessionId);
    s.meta.updatedAt = Date.now();
    host.persistMetas();
  }
  if (!host.userStopPendingOpenTurn?.has(sessionId)) {
    host.userStopPending.delete(sessionId);
  }
  host.queueCoordinator?.onTurnStarted(sessionId);
  const retry = hasRetry ? host.retryChains.get(sessionId)?.get() : undefined;
  if (retry?.phase === 'running' && retry.activeTurnId === undefined) retry.activeTurnId = event.turnId;
  closeBackgroundChangeSegment(host, sessionId);
  void host.changes.onTurnStart(s.meta.id, s.meta.cwd);
}

function applyBackgroundStatusEvent(
  host: EventRouterHost,
  sessionId: string,
  s: LiveSession,
  event: Extract<EngineStreamEvent, { type: 'background.status' }>,
): void {
  s.bgAlive = event.alive;
  s.bgPending = event.pending;
  if (event.alive === 0 && event.pending === 0) {
    closeBackgroundChangeSegment(host, sessionId);
    host.flushBackgroundUsage(sessionId);
  }
  if (
    event.change !== 'reset' &&
    event.alive === 0 &&
    event.pending === 0 &&
    !host.turnOpen.has(sessionId) &&
    host.deferredCompletion.has(sessionId)
  ) {
    host.scheduleDeferredRealize(sessionId);
  }
  if (
    event.change === 'terminated' &&
    event.expectContinuation !== false &&
    (s.meta.status === 'running' || s.meta.status === 'starting')
  ) {
    host.queueBgNotice(sessionId, event.title?.trim() || undefined);
  }
  if (event.alive === 0 && event.pending === 0) host.flushEngineSubagentApply(s.meta.engine);
  if (event.alive === 0 && event.pending === 0 && s.meta.status === 'idle') host.sweepIdleAdapters();
  if (
    event.change !== 'reset' &&
    event.alive === 0 &&
    event.pending === 0 &&
    !host.turnOpen.has(sessionId) &&
    !host.deferredCompletion.has(sessionId)
  ) {
    host.queueCoordinator?.onBackgroundIdleTimeout(sessionId);
  }
}

function applyGoalUpdateEvent(
  deps: SessionEventHandlerDeps,
  sessionId: string,
  s: LiveSession,
  event: Extract<EngineStreamEvent, { type: 'goal.update' }>,
): void {
  const { host } = deps;
  const wasActive = host.goalStatus.get(sessionId) === 'active';
  if (event.goal?.status) host.goalStatus.set(sessionId, event.goal.status);
  else host.goalStatus.delete(sessionId);
  if (event.goal) {
    event.goal = {
      ...event.goal,
      objective: cleanGoalObjective(event.goal.objective),
    };
  }
  const tick = advanceGoalClock(host.goalClocks.get(sessionId), event.goal ?? { status: 'unknown' });
  if (event.goal) {
    if (tick.clock) host.goalClocks.set(sessionId, tick.clock);
    else host.goalClocks.delete(sessionId);
  } else {
    host.goalClocks.delete(sessionId);
  }
  if (event.goal?.status === 'complete' && wasActive) {
    deps.notifyGoalComplete(s.meta, event.goal.objective);
    const elapsed = tick.seconds ?? event.goal.timeUsedSeconds;
    host.announceGoalDone(sessionId, event.goal.objective, elapsed);
  }
  if (event.goal?.status === 'complete' || event.goal?.status === 'blocked') {
    host.queueCoordinator?.onGoalSettled?.(sessionId);
  }
  if (wasActive && event.goal?.status !== 'active') {
    host.notifyEngineIdleListeners?.(s.meta.engine);
  }
}

function applyContextLostEvent(
  deps: SessionEventHandlerDeps,
  sessionId: string,
  s: LiveSession,
  event: Extract<EngineStreamEvent, { type: 'session.contextLost' }>,
): void {
  const { host } = deps;
  if (!s.meta.contextSeed && host.getMessages(s.meta.id).length > 0) {
    const seedMessages =
      typeof host.messageStore?.getHydratedSync === 'function'
        ? host.messageStore.getHydratedSync(s.meta.id, (m) => isUnfinishedSubagentCard(m))
        : host.getMessages(s.meta.id);
    const seed = serializeHandoverForEngine(
      s.meta.engine,
      seedMessages,
      host.replaySeedBudgetForSync(s.meta.id),
    ).text;
    s.meta.contextSeed = seed;
    host.persistMetas();
    host.queueSeedDocumentUpgrade(s.meta.id, seed);
    log.warn('session', 'engine context lost — history serialized into contextSeed', {
      sessionId,
      engine: s.meta.engine,
      reason: event.reason,
      contextSeedChars: seed.length,
      transcript: event.transcript,
    });
  }
  deps.emitContextLostEnvelope(sessionId, event);
}

function applyErrorEvent(
  host: EventRouterHost,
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
    host.onEngineEvent(sessionId, { type: 'usage.update', used: overflow.used, size: 0 });
  }
  host.turnError.set(sessionId, {
    turnId: event.turnId ?? 0,
    source: event.source,
    message: event.message,
    ...(event.status !== undefined ? { status: event.status } : {}),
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
    host.onIncidentTrigger?.(sessionId, 'watchdog-kill', event.code);
  } else if (event.code === 'process exited unexpectedly') {
    host.onIncidentTrigger?.(sessionId, 'adapter-exit', event.code);
  }
}

const LIVE_TAIL_WINDOW_CHARS = 4_096;
const LIVE_SNIPPET_THROTTLE_MS = 150;

export type TurnTextTrackerHost = Pick<
  EventRouterHost,
  | 'turnOpen'
  | 'turnFresh'
  | 'turnText'
  | 'turnTextChunks'
  | 'turnTextTail'
  | 'turnFallback'
  | 'turnPlanDoc'
  | 'liveSnippets'
  | 'liveSnippetAt'
  | 'emitLiveSnippet'
>;

function hasTurnTextContent(host: TurnTextTrackerHost, sessionId: string): boolean {
  if (host.turnText.get(sessionId)?.trim()) return true;
  const chunks = host.turnTextChunks?.get(sessionId);
  if (!chunks || chunks.length === 0) return false;
  for (let i = chunks.length - 1; i >= 0; i--) {
    if (chunks[i]?.trim()) return true;
  }
  return false;
}

export function resetTurnTextState(
  host: TurnTextTrackerHost,
  sessionId: string,
  opts?: { keepPlanDoc?: boolean },
): void {
  host.turnText.set(sessionId, '');
  host.turnTextChunks?.delete(sessionId);
  host.turnTextTail?.delete(sessionId);
  host.liveSnippetAt?.delete(sessionId);
  host.turnFallback.delete(sessionId);
  if (!opts?.keepPlanDoc) host.turnPlanDoc.delete(sessionId);
}

export function trackTurnTextEvent(host: TurnTextTrackerHost, sessionId: string, event: EngineEvent): void {
  if (event.type === 'turn.started') {
    host.turnFresh.add(sessionId);
    host.turnOpen.add(sessionId);
    host.liveSnippets.delete(sessionId);
    host.liveSnippetAt?.delete(sessionId);
  } else if (event.type === 'text.delta') {
    if (host.turnFresh.delete(sessionId)) {
      resetTurnTextState(host, sessionId);
    }
    if (!host.turnOpen.has(sessionId)) {
      if (host.turnPlanDoc.has(sessionId)) {
        log.debug('session', 'text.delta without turn.started; keeping prior turn plan document', { sessionId });
      }
      resetTurnTextState(host, sessionId, { keepPlanDoc: true });
      host.turnOpen.add(sessionId);
    }
    let snippetInput: string;
    if (host.turnTextChunks) {
      let chunks = host.turnTextChunks.get(sessionId);
      const seedTail = !chunks ? (host.turnText.get(sessionId) ?? '') : '';
      if (!chunks) {
        chunks = [];
        host.turnTextChunks.set(sessionId, chunks);
      }
      if (event.text) chunks.push(event.text);
      const prevTail = host.turnTextTail?.get(sessionId) ?? seedTail;
      let tail = prevTail + event.text;
      if (tail.length > LIVE_TAIL_WINDOW_CHARS) {
        const sliceStart = tail.length - LIVE_TAIL_WINDOW_CHARS;
        const nl = tail.indexOf('\n', sliceStart);
        tail = nl >= 0 && nl + 1 < tail.length ? tail.slice(nl + 1) : tail.slice(sliceStart);
      }
      host.turnTextTail?.set(sessionId, tail);
      snippetInput = tail;
    } else {
      const full = (host.turnText.get(sessionId) ?? '') + event.text;
      host.turnText.set(sessionId, full);
      snippetInput = full;
    }
    const now = Date.now();
    const lastAt = host.liveSnippetAt?.get(sessionId) ?? 0;
    if (!host.liveSnippetAt || now - lastAt >= LIVE_SNIPPET_THROTTLE_MS || !host.liveSnippets.has(sessionId)) {
      const snip = formatLiveTextSnippet(snippetInput);
      if (snip) {
        host.liveSnippetAt?.set(sessionId, now);
        host.liveSnippets.set(sessionId, snip);
        host.emitLiveSnippet(sessionId, snip);
      }
    }
  } else if (event.type === 'tool.upsert') {
    if (
      host.turnOpen.has(sessionId) &&
      (event.status === 'pending' || event.status === 'in_progress') &&
      event.toolKind !== 'compact'
    ) {
      const toolSnip = formatToolUpsert(event);
      if (toolSnip) {
        host.liveSnippets.set(sessionId, toolSnip);
        host.emitLiveSnippet(sessionId, toolSnip);
      }
      if (host.turnFresh.delete(sessionId)) {
        resetTurnTextState(host, sessionId);
      } else {
        const prev = materializeTurnText(host, sessionId).trim();
        if (prev) host.turnFallback.set(sessionId, prev);
        host.turnText.set(sessionId, '');
        host.turnTextChunks?.delete(sessionId);
        host.turnTextTail?.delete(sessionId);
      }
    }
  } else if (event.type === 'plan.document') {
    if (host.turnFresh.delete(sessionId)) {
      resetTurnTextState(host, sessionId);
    }
    if (!host.turnOpen.has(sessionId)) host.turnOpen.add(sessionId);
    host.turnPlanDoc.set(sessionId, event.text);
    const snip = formatLiveTextSnippet(event.text);
    if (snip) {
      host.liveSnippets.set(sessionId, snip);
      host.emitLiveSnippet(sessionId, snip);
    }
  } else if (event.type === 'thinking.delta') {
    if (!hasTurnTextContent(host, sessionId)) {
      const thinkSnip = formatLiveTextSnippet(event.text);
      if (thinkSnip) {
        const snip = `${L('思考中: ', 'Thinking: ')}${thinkSnip}`;
        host.liveSnippets.set(sessionId, snip);
        host.emitLiveSnippet(sessionId, snip);
      }
    }
  } else if (event.type === 'turn.ended') {
    host.turnOpen.delete(sessionId);
    host.turnFresh.delete(sessionId);
    host.liveSnippets.delete(sessionId);
    host.liveSnippetAt?.delete(sessionId);
    const closedText = materializeTurnText(host, sessionId).trim();
    host.turnTextChunks?.delete(sessionId);
    host.turnTextTail?.delete(sessionId);
    const fallback = (host.turnFallback.get(sessionId) ?? '').trim();
    if (!closedText && fallback) {
      log.debug('session', 'turn ended without closing text; transcript falls back to pre-tool segment', {
        sessionId,
        fallbackChars: fallback.length,
      });
    }
  }
}
