import type { EngineId, SessionMeta } from '@shared/types';
import type { OutboxStore } from '../../outbox';
import type { ChangeTracker } from '../changeTracker';
import type { FlightRecorder } from '../runtimeWire/flightRecorder';
import type { TurnInvariantMonitor } from '../turnInvariantMonitor';
import type { CommandCausalityTracker } from './commandCausality';
import type { InFlightTurnStore } from './inFlightTurnTracker';
import type { SessionEventRouter } from './sessionEventRouter';
import type { BgNoticeEntry, SessionStateBags } from './sessionManagerState';
import type { SessionPersistenceCoordinator } from './sessionPersistenceHelpers';
import type { SessionQueueCoordinator } from './sessionQueueCoordinator';
import type { SessionUsageLedgerCoordinator } from './sessionUsageLedgerCoordinator';
import type { SteerEchoTracker } from './steerEchoTracker';
import type { TurnClock } from './turnClock';

export type { BgNoticeEntry } from './sessionManagerState';

/** Level 1（Turn 级）瞬态状态宿主的最小交集 —— close / rehome / delete 共用。 */
export interface TurnTransientResetHost {
  readonly turnInvariants: Pick<TurnInvariantMonitor, 'reset'> & {
    evaluateSilentFinalize?: TurnInvariantMonitor['evaluateSilentFinalize'];
  };
  readonly inFlightTurn: InFlightTurnStore;
  readonly turnOpen: SessionStateBags['turnOpen'];
  readonly turnFresh: SessionStateBags['turnFresh'];
  readonly liveSnippets: SessionStateBags['liveSnippets'];
  readonly turnClock: Pick<TurnClock, 'forgetSession' | 'clearAll'>;
  readonly turnError: SessionStateBags['turnError'];
  readonly userStopPending: SessionStateBags['userStopPending'];
  readonly userStopPendingOpenTurn?: SessionStateBags['userStopPendingOpenTurn'];
}

/** Level 2（Close 级）运行时态清理宿主。 */
export interface SessionCloseResetHost extends TurnTransientResetHost {
  readonly turnInvariants: Pick<TurnInvariantMonitor, 'reset' | 'evaluateSilentFinalize'>;
  readonly turnText: SessionStateBags['turnText'];
  readonly turnTextChunks?: SessionStateBags['turnTextChunks'];
  readonly turnTextTail?: SessionStateBags['turnTextTail'];
  readonly liveSnippetAt?: SessionStateBags['liveSnippetAt'];
  readonly foldPrevPlanMode: SessionStateBags['foldPrevPlanMode'];
  readonly deferredCompletion: SessionStateBags['deferredCompletion'];
  readonly deferredRealizeTimers: SessionStateBags['deferredRealizeTimers'];
  readonly pendingGoalDoneMsg: SessionStateBags['pendingGoalDoneMsg'];
  readonly bgNoticeBuf: SessionStateBags['bgNoticeBuf'];
  readonly eventRouter: Pick<SessionEventRouter, 'forgetRuntimeFold' | 'forgetSession' | 'clearAll'>;
  readonly sessions: SessionStateBags['sessions'];
  readonly discardOpenPendingTurn?: (sessionId: string) => void;
}

/** Level 3（Delete 级）全会话资产清理宿主。 */
export interface SessionDeleteResetHost
  extends SessionCloseResetHost,
    Omit<
      SessionStateBags,
      | 'inFlightTurn'
      | 'turnTextChunks'
      | 'turnTextTail'
      | 'liveSnippetAt'
      | 'userStopPendingOpenTurn'
      | 'adapterSubagentApplyPending'
      | 'adapterSubagentApplyKeys'
    > {
  readonly adapterSubagentApplyPending?: SessionStateBags['adapterSubagentApplyPending'];
  readonly adapterSubagentApplyKeys?: SessionStateBags['adapterSubagentApplyKeys'];
  readonly flightRecorder: Pick<FlightRecorder, 'forgetSession'>;
  readonly turnInvariants: TurnTransientResetHost['turnInvariants'] & Pick<TurnInvariantMonitor, 'forget' | 'evaluateSilentFinalize'>;
  readonly changes: Pick<ChangeTracker, 'clear'>;
  removeSessionArtifacts: (meta: SessionMeta) => void;
  dropTowerSnapshot: (sessionId: string) => void;
  dropSwarmSnapshot?: (sessionId: string) => void;
}

/** 全管理器收尾清理（disposeAll）宿主。 */
export interface ManagerDisposeStateHost extends SessionDeleteResetHost {
  clearSwarm?: () => void;
  readonly persistenceCoordinator: Pick<SessionPersistenceCoordinator, 'clearAll'>;
  readonly usageLedgerCoordinator: Pick<SessionUsageLedgerCoordinator, 'clearAll' | 'disposeTimers'>;
  readonly steerEcho: Pick<SteerEchoTracker, 'clearAll'>;
  readonly queueCoordinator: Pick<SessionQueueCoordinator, 'clearAll'>;
  readonly outbox: Pick<OutboxStore, 'dispose'>;
  readonly commandCausality: Pick<CommandCausalityTracker, 'clearAll'>;
  getIdleAdapterSweep: () => ReturnType<typeof setInterval> | null;
  setIdleAdapterSweep: (timer: ReturnType<typeof setInterval> | null) => void;
  getUsageCheckpointSweep: () => ReturnType<typeof setInterval> | null;
  setUsageCheckpointSweep: (timer: ReturnType<typeof setInterval> | null) => void;
  getPersistMetasTimer: () => ReturnType<typeof setTimeout> | null;
  setPersistMetasTimer: (timer: ReturnType<typeof setTimeout> | null) => void;
}

export function clearBgNoticeTimers(buf: Map<string, BgNoticeEntry>, sessionId?: string): void {
  if (sessionId !== undefined) {
    const entry = buf.get(sessionId);
    if (entry) {
      clearTimeout(entry.timer);
      buf.delete(sessionId);
    }
    return;
  }
  for (const entry of buf.values()) clearTimeout(entry.timer);
  buf.clear();
}

export function clearDeferredRealizeTimers(
  timers: Map<string, ReturnType<typeof setTimeout>>,
  sessionId?: string,
): void {
  if (sessionId !== undefined) {
    const timer = timers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      timers.delete(sessionId);
    }
    return;
  }
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
}

/** 清理全部进程级后台扫描 / 延迟兑现 / 元数据防抖定时器。 */
export function clearManagerBackgroundTimers(host: Pick<
  ManagerDisposeStateHost,
  | 'usageLedgerCoordinator'
  | 'deferredRealizeTimers'
  | 'bgNoticeBuf'
  | 'getIdleAdapterSweep'
  | 'setIdleAdapterSweep'
  | 'getUsageCheckpointSweep'
  | 'setUsageCheckpointSweep'
  | 'getPersistMetasTimer'
  | 'setPersistMetasTimer'
>): void {
  const idle = host.getIdleAdapterSweep();
  if (idle) {
    clearInterval(idle);
    host.setIdleAdapterSweep(null);
  }
  const usageSweep = host.getUsageCheckpointSweep();
  if (usageSweep) {
    clearInterval(usageSweep);
    host.setUsageCheckpointSweep(null);
  }
  host.usageLedgerCoordinator.disposeTimers();
  clearDeferredRealizeTimers(host.deferredRealizeTimers);
  clearBgNoticeTimers(host.bgNoticeBuf);
  const persistTimer = host.getPersistMetasTimer();
  if (persistTimer) {
    clearTimeout(persistTimer);
    host.setPersistMetasTimer(null);
  }
}

/** L1（Turn 级）瞬态状态复位：供 rehomeRuntime 与 L2/L3 复用，避免多处手写同步漂移。 */
export function resetTurnTransientState(host: TurnTransientResetHost, sessionId: string): void {
  host.turnInvariants.reset(sessionId);
  host.inFlightTurn.delete(sessionId);
  host.turnOpen.delete(sessionId);
  host.turnFresh.delete(sessionId);
  host.liveSnippets.delete(sessionId);
  host.turnClock.forgetSession(sessionId);
  host.turnError.delete(sessionId);
  host.userStopPending.delete(sessionId);
  host.userStopPendingOpenTurn?.delete(sessionId);
}

/** L2（Close 级）会话挂起/关闭状态收敛：先结算静默不变量，再叠加 L1 复位与折叠/公告态清理。 */
export function resetSessionCloseState(
  host: SessionCloseResetHost,
  sessionId: string,
  engineOverride?: EngineId,
): void {
  const engine = engineOverride ?? host.sessions.get(sessionId)?.meta.engine;
  host.turnInvariants.evaluateSilentFinalize(sessionId, engine);
  resetTurnTransientState(host, sessionId);
  host.turnText.delete(sessionId);
  host.turnTextChunks?.delete(sessionId);
  host.turnTextTail?.delete(sessionId);
  host.liveSnippetAt?.delete(sessionId);
  host.foldPrevPlanMode.delete(sessionId);
  host.deferredCompletion.delete(sessionId);
  clearDeferredRealizeTimers(host.deferredRealizeTimers, sessionId);
  host.pendingGoalDoneMsg.delete(sessionId);
  host.eventRouter.forgetRuntimeFold(sessionId);
  clearBgNoticeTimers(host.bgNoticeBuf, sessionId);
  host.discardOpenPendingTurn?.(sessionId);
}

/** L3（Delete 级）会话销毁状态彻底收口：在 L2 关闭态之上释放全部会话台账、重试链、artifacts 与缓存。 */
export function resetSessionDeleteState(
  host: SessionDeleteResetHost,
  sessionId: string,
  deletedMeta: SessionMeta,
): void {
  resetSessionCloseState(host, sessionId, deletedMeta.engine);
  host.flightRecorder.forgetSession(sessionId);
  host.runtimeWireRecorders.delete(sessionId);
  host.turnInvariants.forget(sessionId);
  host.goalStatus.delete(sessionId);
  host.goalClocks.delete(sessionId);
  host.goalDispatchInFlight.delete(sessionId);
  host.handoverReceipts.delete(sessionId);
  host.changes.clear(sessionId);
  host.removeSessionArtifacts(deletedMeta);
  host.eventRouter.forgetSession(sessionId);
  host.turnFallback.delete(sessionId);
  host.turnPlanDoc.delete(sessionId);
  host.lastUsageSnapshot.delete(sessionId);
  host.usageSeedCache.delete(sessionId);
  host.rehomeTrimCache.delete(sessionId);
  host.turnOutputDuration.delete(sessionId);
  host.turnIdBase.delete(sessionId);
  host.maxSessionTurnId.delete(sessionId);
  host.bgFlushTs.delete(sessionId);
  clearDeferredRealizeTimers(host.deferredRealizeTimers, sessionId);
  host.retiredPromptMarks.delete(sessionId);
  host.pendingDispatchAborts.delete(sessionId);
  host.recoveredChangeSessions.delete(sessionId);
  host.scanSettle.delete(sessionId);
  const retryChain = host.retryChains.get(sessionId);
  if (retryChain) {
    retryChain.dispose();
    host.retryChains.delete(sessionId);
  }
  host.retryPromptMarkers.delete(sessionId);
  const steerPrefix = `${sessionId}\u0000`;
  for (const k of [...host.steerCancelInFlight.keys()]) {
    if (k.startsWith(steerPrefix)) host.steerCancelInFlight.delete(k);
  }
  host.seedPreserve.delete(sessionId);
  host.seedErroredTurns.delete(sessionId);
  host.seedInflight.delete(sessionId);
  host.dropTowerSnapshot(sessionId);
  host.dropSwarmSnapshot?.(sessionId);
  host.runtimeSnaps.delete(sessionId);
  if (host.adapterSubagentApplyPending) {
    for (const [eng, set] of host.adapterSubagentApplyPending) {
      if (set.delete(sessionId) && set.size === 0) host.adapterSubagentApplyPending.delete(eng);
    }
  }
  if (host.adapterSubagentApplyKeys) {
    for (const k of host.adapterSubagentApplyKeys.keys()) {
      if (k.endsWith(`\0${sessionId}`)) host.adapterSubagentApplyKeys.delete(k);
    }
  }
}

/** L3（App Quit 级）全管理器状态与协调器清零。 */
export function disposeAllManagerState(host: ManagerDisposeStateHost): void {
  host.persistenceCoordinator.clearAll();
  host.usageLedgerCoordinator.clearAll();
  host.eventRouter.clearAll();
  host.steerEcho.clearAll();
  host.queueCoordinator.clearAll();
  host.outbox.dispose();
  host.commandCausality.clearAll();
  host.clearSwarm?.();
  clearBgNoticeTimers(host.bgNoticeBuf);
  clearDeferredRealizeTimers(host.deferredRealizeTimers);
  host.pendingGoalDoneMsg.clear();
  host.goalDispatchInFlight.clear();
  host.goalStatus.clear();
  host.goalClocks.clear();
  host.deferredCompletion.clear();
  host.retiredPromptMarks.clear();
  host.pendingDispatchAborts.clear();
  host.pendingDispatchMeta.clear();
  host.userStopPending.clear();
  host.userStopPendingOpenTurn?.clear();
  host.steerCancelInFlight.clear();
  host.recoveredChangeSessions.clear();
  host.compactingSessions.clear();
  host.forkEngineInflight.clear();
  host.worktreeOpsBusy.clear();
  host.dispatchingCount.clear();
  host.turnText.clear();
  host.turnTextChunks?.clear();
  host.turnTextTail?.clear();
  host.liveSnippetAt?.clear();
  host.turnOpen.clear();
  host.turnFresh.clear();
  host.turnFallback.clear();
  host.turnPlanDoc.clear();
  host.turnOutputDuration.clear();
  host.turnIdBase.clear();
  host.maxSessionTurnId.clear();
  host.bgFlushTs.clear();
  host.liveSnippets.clear();
  host.scanSettle.clear();
  host.lastUsageSnapshot.clear();
  host.usageSeedCache.clear();
  host.rehomeTrimCache.clear();
  host.seedPreserve.clear();
  host.seedErroredTurns.clear();
  host.seedInflight.clear();
  host.foldPrevPlanMode.clear();
  host.runtimeSnaps.clear();
  host.subagentApplyPending.clear();
  host.adapterSubagentApplyPending?.clear();
  host.adapterSubagentApplyKeys?.clear();
  host.sharedSubagentApplyPending.clear();
  host.subagentEvidence.clear();
  host.closingSessions.clear();
  host.closingInFlight.clear();
  host.adapterDisposals.clear();
  host.undoingSessions.clear();
  host.runtimeWireRecorders.clear();
}
