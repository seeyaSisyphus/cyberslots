import type { EngineEvent } from '@shared/types';
import type { MessageOp } from '@shared/messageOps';
import {
  claimBoundarySteerOwners,
  DEFAULT_STEER_HANDOFF_TIMEOUT_MS,
  decideSteerEchoPlacement,
  decideSteerOnTurnEnd,
  isAbortingTurnStopReason,
  type SteerPolicy,
} from '@shared/steerPolicy';

import { log } from '../../log/logger';
import { SteerEchoTracker, type SteerEchoHost } from './steerEchoTracker';
import type {
  DispatchOwner,
  PendingSteerBoundary,
  TurnOrderingHost,
  TurnStartOwnership,
} from './turnOrdering';

export function canClaimDispatchOwnerOnTurnStart(
  event: Extract<EngineEvent, { type: 'turn.started' }>,
): boolean {
  return event.origin !== 'background' &&
    event.origin !== 'compaction' &&
    event.origin !== 'goal' &&
    event.origin !== 'subagent' &&
    event.origin !== 'continuation' &&
    event.origin !== 'resume-replay';
}

export interface SteerLifecycleHost extends SteerEchoHost {
  readonly policyOf: (sessionId: string) => SteerPolicy;
  readonly adapterEpoch: (sessionId: string) => number;
  readonly observeHostEvent: (sessionId: string, event: EngineEvent) => void;
  readonly onHandoffChanged?: (sessionId: string, active: boolean) => void;
  readonly onSteerCancelled?: (sessionId: string, messageId: string, reason: 'user' | 'engine') => void;
  readonly onAdapterEpochBumped?: (sessionId: string, cancelledSteerCount: number) => void;
  readonly log?: TurnOrderingHost['log'];
  readonly toolCallExists: TurnOrderingHost['toolCallExists'];
  readonly hasOpenToolCards: TurnOrderingHost['hasOpenToolCards'];
  readonly hasStreamingTail?: TurnOrderingHost['hasStreamingTail'];
}

export class SteerLifecycleCoordinator {
  readonly echo: SteerEchoTracker;

  private readonly handoffs = new Map<string, Map<string, ReturnType<typeof setTimeout>>>();
  private readonly boundaries = new Map<string, PendingSteerBoundary[]>();
  private readonly inFlightBoundaryDispatches = new Map<string, Array<{ messageId: string; commandId?: string; cancelled?: boolean }>>();
  private readonly owners = new Map<string, DispatchOwner[]>();
  private readonly echoed = new Map<string, { epoch: number; ids: Set<string> }>();
  private readonly cancelled = new Map<string, { epoch: number; ids: Set<string> }>();
  private readonly lastTurnEnds = new Map<string, { stopReason?: string; userStopped?: boolean }>();

  constructor(private readonly host: SteerLifecycleHost) {
    this.echo = new SteerEchoTracker({
      hasSession: host.hasSession,
      engineOf: host.engineOf,
      forward: (sessionId, event) => this.forwardHostEvent(sessionId, event),
      recordAudit: host.recordAudit,
      ...(host.timeoutMs === undefined ? {} : { timeoutMs: host.timeoutMs }),
    });
  }

  track(...args: Parameters<SteerEchoTracker['track']>): void {
    const [sessionId, messageId] = args;
    this.clearMessageDedupe(sessionId, messageId);
    this.echo.track(...args);
  }

  cancel(sessionId: string, messageId: string, preserveLateConfirmation = false): void {
    const changed = this.clearHandoff(sessionId, messageId, false);
    this.echo.cancel(sessionId, messageId, preserveLateConfirmation);
    if (changed) this.host.onHandoffChanged?.(sessionId, this.isAwaitingSplitTurnHandoff(sessionId));
  }

  flush(sessionId: string, messageId: string, turnId = 0): void {
    const commandId = this.echo.commandIdOf(sessionId, messageId);
    const changed = this.clearHandoff(sessionId, messageId, false);
    const flushed = this.echo.flush(sessionId, messageId, turnId);
    if (flushed && turnId <= 0 && messageId) {
      this.setDispatchOwner(sessionId, {
        messageId,
        origin: 'steer',
        epoch: this.host.adapterEpoch(sessionId),
        ...(commandId ? { commandId } : {}),
      });
    }
    if (changed) this.host.onHandoffChanged?.(sessionId, this.isAwaitingSplitTurnHandoff(sessionId));
  }

  hasLateConfirmCandidate(sessionId: string, messageId?: string): boolean {
    return this.echo.hasLateConfirmCandidate(sessionId, messageId);
  }

  emitFallbackSteerCancelled(sessionId: string, messageId: string, reason: 'user' | 'engine' = 'user'): void {
    this.cancel(sessionId, messageId, reason === 'engine');
    this.forwardHostEvent(sessionId, { type: 'steer.cancelled', messageId, reason });
  }

  pendingIds(sessionId: string): string[] {
    return this.echo.pendingIds(sessionId);
  }

  policyOf(sessionId: string): SteerPolicy {
    return this.host.policyOf(sessionId);
  }

  hasPending(sessionId: string): boolean {
    return this.echo.hasPending(sessionId) || this.boundaries.has(sessionId) || this.handoffs.has(sessionId);
  }

  hasPendingSteer(sessionId: string): boolean {
    return this.hasPending(sessionId);
  }

  isAwaitingSplitTurnHandoff(sessionId: string): boolean {
    return (this.handoffs.get(sessionId)?.size ?? 0) > 0;
  }

  clear(sessionId: string): void {
    this.clearAllHandoffs(sessionId, false);
    this.echo.clear(sessionId);
    this.host.onHandoffChanged?.(sessionId, false);
  }

  clearAll(): void {
    for (const sessionId of new Set([...this.handoffs.keys(), ...this.boundaries.keys(), ...this.owners.keys()])) {
      this.clearAllHandoffs(sessionId, false);
    }
    this.handoffs.clear();
    this.boundaries.clear();
    this.inFlightBoundaryDispatches.clear();
    this.owners.clear();
    this.echoed.clear();
    this.cancelled.clear();
    this.lastTurnEnds.clear();
  }

  beforeEngineEvent(sessionId: string, event: EngineEvent): void {
    if (event.type === 'turn.started') {
      const pending = this.boundaries.get(sessionId);
      if (pending) {
        const { claimed, remaining } = claimBoundarySteerOwners(pending, event.turnId);
        this.boundaries.set(sessionId, [
          ...claimed.map((item) => ({ ...item, boundaryReady: true })),
          ...remaining,
        ]);
      }
      return;
    }
    if (event.type === 'turn.ended') {
      this.onTurnEndedBefore(sessionId, event);
      return;
    }
    this.flushBoundarySteersBeforeOutput(sessionId, event);
  }

  afterEngineEvent(sessionId: string, event: EngineEvent): void {
    if (event.type !== 'turn.ended') return;
    this.lastTurnEnds.set(sessionId, {
      ...(event.stopReason === undefined ? {} : { stopReason: event.stopReason }),
      ...(event.userStopped === undefined ? {} : { userStopped: event.userStopped }),
    });
    let bindNextTurnOwner = !isAbortingTurnStopReason(event.stopReason, event.userStopped);
    if (this.host.policyOf(sessionId).ackMode === 'boundary-emulated') {
      const placement = decideSteerEchoPlacement({
        messageId: '',
        ackMode: 'boundary-emulated',
        turnEnded: true,
        stopReason: event.stopReason,
        userStopped: event.userStopped,
        hasNewOutput: false,
      });
      if (placement.action !== 'echo-after-turn-end') return;
      bindNextTurnOwner = placement.bindNextTurnOwner;
    }
    this.flushBoundarySteers(sessionId, event.turnId, 'turn-end', false, {
      afterTurnEnd: true,
      bindNextTurnOwner,
    });
  }

  flushAcceptedBoundaryAfterTurnClose(sessionId: string, item: PendingSteerBoundary): void {
    const end = this.lastTurnEnds.get(sessionId);
    const placement = decideSteerEchoPlacement({
      messageId: item.messageId ?? '',
      ackMode: 'boundary-emulated',
      turnEnded: true,
      stopReason: end?.stopReason,
      userStopped: end?.userStopped,
      hasNewOutput: false,
    });
    if (placement.action === 'cancel') {
      if (item.messageId) {
        this.forwardHostEvent(sessionId, {
          type: 'steer.cancelled',
          messageId: item.messageId,
          reason: placement.reason,
        });
      }
      this.host.log?.('info', 'steer accepted after aborting turn close; cancelled without echo', {
        sessionId,
        messageId: item.messageId,
        stopReason: end?.stopReason,
        userStopped: end?.userStopped,
      });
      return;
    }
    if (placement.action !== 'echo-after-turn-end') return;
    if (item.messageId && placement.bindNextTurnOwner) {
      this.setDispatchOwner(sessionId, {
        messageId: item.messageId,
        origin: 'steer',
        epoch: this.host.adapterEpoch(sessionId),
        ...(item.commandId ? { commandId: item.commandId } : {}),
      });
    }
    this.forwardHostEvent(sessionId, {
      type: 'user.echo',
      turnId: 0,
      text: item.text,
      attachments: item.attachments,
      ...(item.selections?.length ? { selections: item.selections } : {}),
      ...(item.webDebugCard ? { webDebugCard: item.webDebugCard } : {}),
      ...(item.xagentDispatch ? { xagentDispatch: item.xagentDispatch } : {}),
      ...(item.sessionLinks?.length ? { sessionLinks: item.sessionLinks } : {}),
      messageId: item.messageId,
    });
  }

  lastTurnEndWasAborting(sessionId: string): boolean {
    const end = this.lastTurnEnds.get(sessionId);
    if (!end) return false;
    return isAbortingTurnStopReason(end.stopReason, end.userStopped);
  }

  queueBoundarySteer(sessionId: string, item: PendingSteerBoundary): void {
    if (item.messageId) this.clearMessageDedupe(sessionId, item.messageId);
    const pending = this.boundaries.get(sessionId) ?? [];
    pending.push({ ...item, boundaryReady: item.boundaryReady ?? false });
    this.boundaries.set(sessionId, pending);
    this.host.log?.('info', 'steer accepted and held for clean output boundary', {
      sessionId,
      messageId: item.messageId,
      turnId: item.activeTurnId,
      count: pending.length,
    });
  }

  noteSteerBoundary(sessionId: string): void {
    const pending = this.boundaries.get(sessionId);
    if (!pending) return;
    for (const item of pending) item.boundaryReady = true;
  }

  beginBoundaryDispatch(sessionId: string, messageId: string, commandId?: string): void {
    if (!messageId) return;
    const list = (this.inFlightBoundaryDispatches.get(sessionId) ?? []).filter((entry) => entry.messageId !== messageId);
    list.push({ messageId, ...(commandId ? { commandId } : {}) });
    this.inFlightBoundaryDispatches.set(sessionId, list);
  }

  isBoundaryDispatchCancelled(sessionId: string, messageId: string): boolean {
    return this.inFlightBoundaryDispatches.get(sessionId)?.some(
      (entry) => entry.messageId === messageId && entry.cancelled === true,
    ) === true;
  }

  endBoundaryDispatch(sessionId: string, messageId: string): void {
    const list = this.inFlightBoundaryDispatches.get(sessionId);
    if (!list) return;
    const next = list.filter((entry) => entry.messageId !== messageId);
    if (next.length > 0) this.inFlightBoundaryDispatches.set(sessionId, next);
    else this.inFlightBoundaryDispatches.delete(sessionId);
  }

  /**
   * 判定指定 unbound `steered` commandId 在当前 `turn.ended(turnId)` 时刻是否已属于下一回合
   * （已晋升为 `steer` `DispatchOwner`、正持有非中止的边界待回显、或边界投递在途），防止被并发后台回合提前结算。
   */
  hasPendingNextTurnClaim(
    sessionId: string,
    turnId: number,
    commandId?: string,
    stopReason?: string,
    userStopped?: boolean,
  ): boolean {
    const owners = this.owners.get(sessionId);
    if (owners?.some((owner) => owner.origin === 'steer' && (!commandId || owner.commandId === commandId))) {
      return true;
    }
    const aborting = stopReason !== undefined && isAbortingTurnStopReason(stopReason, userStopped);
    const boundaries = this.boundaries.get(sessionId);
    if (
      boundaries?.some((item) => {
        if (commandId && item.commandId !== commandId) return false;
        const belongsToDifferentOpenTurn =
          item.activeTurnId !== undefined && item.activeTurnId > 0 && item.activeTurnId !== turnId;
        return belongsToDifferentOpenTurn || !aborting;
      })
    ) {
      return true;
    }
    if (
      !aborting &&
      this.inFlightBoundaryDispatches.get(sessionId)?.some(
        (entry) => entry.cancelled !== true && (!commandId || entry.commandId === commandId),
      )
    ) {
      return true;
    }
    return false;
  }

  setDispatchOwner(sessionId: string, owner: DispatchOwner): void {
    const queue = this.owners.get(sessionId) ?? [];
    const existing = queue.findIndex((entry) => entry.messageId === owner.messageId && entry.epoch === owner.epoch);
    if (existing >= 0) queue.splice(existing, 1);
    queue.push({ ...owner });
    while (queue.length > 64) queue.shift();
    this.owners.set(sessionId, queue);
  }

  clearDispatchOwner(sessionId: string, messageId?: string): void {
    const queue = this.owners.get(sessionId);
    if (!queue) return;
    if (messageId === undefined) {
      this.owners.delete(sessionId);
      return;
    }
    const index = queue.findIndex((entry) => entry.messageId === messageId);
    if (index >= 0) queue.splice(index, 1);
    if (queue.length === 0) this.owners.delete(sessionId);
  }

  dispatchOwnerFor(sessionId: string, epoch: number): DispatchOwner | undefined {
    return this.owners.get(sessionId)?.find((entry) => entry.epoch === epoch);
  }

  dispatchOwnersFor(sessionId: string, epoch: number): DispatchOwner[] {
    return (this.owners.get(sessionId) ?? []).filter((entry) => entry.epoch === epoch).map((entry) => ({ ...entry }));
  }

  completeTurnStart(
    sessionId: string,
    event: Extract<EngineEvent, { type: 'turn.started' }>,
    ops: MessageOp[] | undefined,
    starting: boolean,
  ): TurnStartOwnership {
    if (!canClaimDispatchOwnerOnTurnStart(event)) {
      return { source: event.origin === 'resume-replay' ? 'replay-unclaimed' : 'self-resumed' };
    }
    const owners = this.dispatchOwnersFor(sessionId, this.host.adapterEpoch(sessionId));
    const claimed = owners.filter((owner) =>
      ops?.some((op) => op.op === 'put' && op.id === owner.messageId && op.msg.turnId === event.turnId),
    );
    if (claimed.length > 0) {
      const claimedIds = new Set(claimed.map((owner) => owner.messageId));
      const remaining = (this.owners.get(sessionId) ?? []).filter((owner) => !claimedIds.has(owner.messageId));
      if (remaining.length > 0) this.owners.set(sessionId, remaining);
      else this.owners.delete(sessionId);
    }
    const owner = owners[0];
    const ownerCommandId =
      claimed.find((entry) => entry.commandId)?.commandId ??
      owners.find((entry) => entry.commandId)?.commandId;
    let source: TurnStartOwnership['source'];
    if (owner) source = 'dispatch-owner';
    else if (event.origin === 'resume-replay') source = 'replay-unclaimed';
    else if (
      event.origin === 'continuation' ||
      event.origin === 'background' ||
      event.origin === 'compaction' ||
      event.origin === 'goal' ||
      event.origin === 'subagent'
    ) source = 'self-resumed';
    else source = starting ? 'replay-unclaimed' : 'self-resumed';
    return {
      source,
      ...(claimed[0] ? { matchedMessageId: claimed[0].messageId } : {}),
      ...(claimed.length > 0 ? { matchedMessageIds: claimed.map((entry) => entry.messageId) } : {}),
      ...(ownerCommandId ? { commandId: ownerCommandId } : {}),
    };
  }

  bumpEpoch(sessionId: string): void {
    const cancelledIds = this.cancelAllUnsettledSteers(sessionId, 'adapter-epoch');
    this.owners.delete(sessionId);
    this.boundaries.delete(sessionId);
    this.inFlightBoundaryDispatches.delete(sessionId);
    this.clear(sessionId);
    this.echoed.delete(sessionId);
    this.cancelled.delete(sessionId);
    this.lastTurnEnds.delete(sessionId);
    this.host.onAdapterEpochBumped?.(sessionId, cancelledIds.length);
  }

  closeSession(sessionId: string): void {
    this.cancelAllUnsettledSteers(sessionId, 'close');
    this.owners.delete(sessionId);
    this.boundaries.delete(sessionId);
    this.inFlightBoundaryDispatches.delete(sessionId);
    this.clear(sessionId);
    this.echoed.delete(sessionId);
    this.cancelled.delete(sessionId);
    this.lastTurnEnds.delete(sessionId);
  }

  private onTurnEndedBefore(
    sessionId: string,
    event: Extract<EngineEvent, { type: 'turn.ended' }>,
  ): void {
    const policy = this.host.policyOf(sessionId);
    const aborting = isAbortingTurnStopReason(event.stopReason, event.userStopped);
    if (aborting) {
      this.clearAllHandoffs(sessionId, true);
      this.cancelBoundarySteers(sessionId, event.turnId, 'turn-abort');
    }
    const messageIds = this.pendingIds(sessionId);
    for (const messageId of messageIds) {
      const decision = decideSteerOnTurnEnd(policy, { messageId }, event.stopReason, event.userStopped);
      if (decision.action === 'cancel') {
        this.forwardHostEvent(sessionId, { type: 'steer.cancelled', messageId, reason: 'engine' });
        this.cancel(sessionId, messageId, true);
      } else if (decision.action === 'split-handoff') {
        this.beginHandoff(sessionId, messageId, policy);
      }
    }
    if (messageIds.length > 0 && policy.turnTopology === 'in-turn') {
      this.host.log?.('info', 'unconfirmed steers cancelled before turn end', {
        sessionId,
        reason: 'engine',
        count: messageIds.length,
        messageIds,
      });
    }
  }

  private cancelBoundarySteers(
    sessionId: string,
    turnId: number | undefined,
    reason: string,
  ): string[] {
    const cancelledIds: string[] = [];
    const seen = new Set<string>();
    const pending = this.boundaries.get(sessionId);
    if (pending?.length) {
      const matches = (item: PendingSteerBoundary): boolean =>
        turnId === undefined || item.activeTurnId === undefined || item.activeTurnId === 0 || item.activeTurnId === turnId;
      const selected = pending.filter(matches);
      const remaining = pending.filter((item) => !matches(item));
      if (remaining.length > 0) this.boundaries.set(sessionId, remaining);
      else this.boundaries.delete(sessionId);
      for (const item of selected) {
        if (item.messageId && !seen.has(item.messageId)) {
          seen.add(item.messageId);
          cancelledIds.push(item.messageId);
        }
      }
    }
    const inflight = this.inFlightBoundaryDispatches.get(sessionId);
    if (inflight?.length) {
      for (const entry of inflight) {
        entry.cancelled = true;
        if (entry.messageId && !seen.has(entry.messageId)) {
          seen.add(entry.messageId);
          cancelledIds.push(entry.messageId);
        }
      }
    }
    for (const messageId of cancelledIds) {
      this.forwardHostEvent(sessionId, { type: 'steer.cancelled', messageId, reason: 'engine' });
    }
    if (cancelledIds.length > 0) {
      this.host.log?.('info', 'pending boundary steers cancelled without echo', {
        sessionId,
        turnId,
        reason,
        count: cancelledIds.length,
        messageIds: cancelledIds,
      });
    }
    return cancelledIds;
  }

  private cancelAllUnsettledSteers(sessionId: string, reason: string): string[] {
    const collected: string[] = [];
    const seen = new Set<string>();
    const add = (messageId: string | undefined): void => {
      if (!messageId || seen.has(messageId)) return;
      seen.add(messageId);
      collected.push(messageId);
    };
    for (const item of this.boundaries.get(sessionId) ?? []) add(item.messageId);
    for (const entry of this.inFlightBoundaryDispatches.get(sessionId) ?? []) {
      entry.cancelled = true;
      add(entry.messageId);
    }
    for (const messageId of this.echo.pendingIds(sessionId)) add(messageId);
    for (const messageId of this.handoffs.get(sessionId)?.keys() ?? []) add(messageId);
    this.boundaries.delete(sessionId);
    this.clearAllHandoffs(sessionId, false);
    this.echo.clear(sessionId);
    this.host.onHandoffChanged?.(sessionId, false);
    for (const messageId of collected) {
      this.forwardHostEvent(sessionId, { type: 'steer.cancelled', messageId, reason: 'engine' });
    }
    if (collected.length > 0) {
      this.host.log?.('info', 'unsettled steers cancelled on lifecycle boundary', {
        sessionId,
        reason,
        count: collected.length,
        messageIds: collected,
      });
    }
    return collected;
  }

  private beginHandoff(sessionId: string, messageId: string, policy: SteerPolicy): void {
    if (this.handoffs.get(sessionId)?.has(messageId)) return;
    const entries = this.handoffs.get(sessionId) ?? new Map<string, ReturnType<typeof setTimeout>>();
    const timeoutMs = policy.handoffTimeoutMs ?? DEFAULT_STEER_HANDOFF_TIMEOUT_MS;
    const timer = setTimeout(() => {
      const current = entries.get(messageId);
      if (current !== timer) return;
      entries.delete(messageId);
      if (entries.size === 0) this.handoffs.delete(sessionId);
      log.warn('session', 'steer split handoff timed out; releasing dispatch gate without synthetic echo', {
        sessionId,
        messageId,
        timeoutMs,
      });
      const engine = this.host.engineOf(sessionId);
      if (engine) {
        this.host.recordAudit(
          engine,
          'steer-unconfirmed',
          'split-handoff-timeout',
          `交接窗口 ${timeoutMs}ms 到期，仅释放队列并结算，不合成用户回显`,
        );
      }
      this.forwardHostEvent(sessionId, { type: 'steer.cancelled', messageId, reason: 'engine' });
      this.cancel(sessionId, messageId, true);
      this.host.onHandoffChanged?.(sessionId, this.isAwaitingSplitTurnHandoff(sessionId));
    }, timeoutMs);
    timer.unref?.();
    entries.set(messageId, timer);
    this.handoffs.set(sessionId, entries);
    this.host.onHandoffChanged?.(sessionId, true);
  }

  private clearHandoff(sessionId: string, messageId: string, settle: boolean): boolean {
    const entries = this.handoffs.get(sessionId);
    const timer = entries?.get(messageId);
    if (!entries || !timer) return false;
    clearTimeout(timer);
    entries.delete(messageId);
    if (entries.size === 0) this.handoffs.delete(sessionId);
    if (settle) {
      this.forwardHostEvent(sessionId, { type: 'steer.cancelled', messageId, reason: 'engine' });
      this.echo.cancel(sessionId, messageId, true);
    }
    return true;
  }

  private clearAllHandoffs(sessionId: string, settle: boolean): void {
    for (const messageId of [...(this.handoffs.get(sessionId)?.keys() ?? [])]) {
      this.clearHandoff(sessionId, messageId, settle);
    }
    if (settle) this.host.onHandoffChanged?.(sessionId, false);
  }

  private clearMessageDedupe(sessionId: string, messageId: string): void {
    if (!messageId) return;
    this.cancelled.get(sessionId)?.ids.delete(messageId);
    this.echoed.get(sessionId)?.ids.delete(messageId);
  }

  private forwardHostEvent(sessionId: string, event: EngineEvent): void {
    if (event.type === 'steer.cancelled') {
      const epoch = this.host.adapterEpoch(sessionId);
      const current = this.cancelled.get(sessionId);
      if (current?.epoch === epoch && current.ids.has(event.messageId)) return;
      const ids = current?.epoch === epoch ? current.ids : new Set<string>();
      ids.add(event.messageId);
      while (ids.size > 256) {
        const oldest = ids.values().next().value as string | undefined;
        if (oldest === undefined) break;
        ids.delete(oldest);
      }
      this.cancelled.set(sessionId, { epoch, ids });
      this.host.onSteerCancelled?.(sessionId, event.messageId, event.reason);
    }
    if (event.type === 'user.echo' && event.messageId) {
      const epoch = this.host.adapterEpoch(sessionId);
      const current = this.echoed.get(sessionId);
      if (current?.epoch === epoch && current.ids.has(event.messageId)) return;
      const ids = current?.epoch === epoch ? current.ids : new Set<string>();
      ids.add(event.messageId);
      while (ids.size > 256) {
        const oldest = ids.values().next().value as string | undefined;
        if (oldest === undefined) break;
        ids.delete(oldest);
      }
      this.echoed.set(sessionId, { epoch, ids });
    }
    this.host.observeHostEvent(sessionId, event);
    this.host.forward(sessionId, event);
  }

  private flushBoundarySteers(
    sessionId: string,
    turnId: number | undefined,
    reason: string,
    onlyReady = false,
    opts?: { afterTurnEnd?: boolean; bindNextTurnOwner?: boolean },
  ): void {
    const pending = this.boundaries.get(sessionId);
    if (!pending?.length) return;
    const matches = (item: PendingSteerBoundary): boolean =>
      (turnId === undefined || item.activeTurnId === undefined || item.activeTurnId === 0 || item.activeTurnId === turnId) &&
      (!onlyReady || item.boundaryReady === true);
    const selected = pending.filter(matches);
    if (selected.length === 0) return;
    const remaining = pending.filter((item) => !matches(item));
    if (remaining.length > 0) this.boundaries.set(sessionId, remaining);
    else this.boundaries.delete(sessionId);
    if (opts?.afterTurnEnd && opts.bindNextTurnOwner) {
      const epoch = this.host.adapterEpoch(sessionId);
      for (const item of selected) {
        if (item.messageId) {
          this.setDispatchOwner(sessionId, {
            messageId: item.messageId,
            origin: 'steer',
            epoch,
            ...(item.commandId ? { commandId: item.commandId } : {}),
          });
        }
      }
    }
    for (const item of selected) {
      this.forwardHostEvent(sessionId, {
        type: 'user.echo',
        turnId: opts?.afterTurnEnd ? 0 : (item.activeTurnId ?? turnId ?? 0),
        text: item.text,
        attachments: item.attachments,
        ...(item.selections?.length ? { selections: item.selections } : {}),
        ...(item.webDebugCard ? { webDebugCard: item.webDebugCard } : {}),
        ...(item.xagentDispatch ? { xagentDispatch: item.xagentDispatch } : {}),
        ...(item.sessionLinks?.length ? { sessionLinks: item.sessionLinks } : {}),
        messageId: item.messageId,
      });
    }
    this.host.log?.('info', 'pending steer echoed at clean boundary', {
      sessionId,
      turnId,
      reason,
      source: 'steer-boundary',
      count: selected.length,
      messageIds: selected.map((item) => item.messageId),
    });
  }

  private flushBoundarySteersBeforeOutput(sessionId: string, event: EngineEvent): void {
    if (!this.boundaries.has(sessionId)) return;
    if (event.type !== 'text.delta' && event.type !== 'thinking.delta' && event.type !== 'permission.request' && event.type !== 'tool.upsert') return;
    const turnId = event.turnId;
    if (this.host.hasOpenToolCards(sessionId, turnId)) return;
    const newOutput = event.type !== 'tool.upsert' || !this.host.toolCallExists(sessionId, event.toolCallId);
    if (!newOutput) return;
    const incomingMessageId = event.type === 'text.delta' || event.type === 'thinking.delta' ? event.messageId : undefined;
    const streamingTail = this.host.hasStreamingTail?.(sessionId, turnId, event.type, incomingMessageId) ?? false;
    const pending = this.boundaries.get(sessionId) ?? [];
    const placement = decideSteerEchoPlacement({
      messageId: '',
      ackMode: 'boundary-emulated',
      activeTurnId: turnId,
      boundaryReady: !streamingTail || pending.every((item) => item.boundaryReady === true),
      hasOpenForegroundTools: this.host.hasOpenToolCards(sessionId, turnId),
    });
    if (placement.action !== 'echo-in-turn') return;
    this.flushBoundarySteers(sessionId, turnId, 'before-output', streamingTail);
  }
}
