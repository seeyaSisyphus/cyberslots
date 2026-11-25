import type { EngineEvent, UnifiedMessage } from '@shared/types';
import type { MessageOp } from '@shared/messageOps';

export function hasOpenToolCards(messages: UnifiedMessage[], turnId: number): boolean {
  return messages.some(
    (message) =>
      message.kind === 'tool_call' &&
      message.turnId === turnId &&
      (message.status === 'in_progress' || message.status === 'pending') &&
      !message.content?.background &&
      !message.content?.bgFallbackSettled,
  );
}

export interface DispatchOwner {
  messageId: string;
  origin: string;
  epoch: number;
  commandId?: string;
}

export interface PendingSteerBoundary {
  messageId?: string;
  text: string;
  attachments?: string[];
  selections?: import('@shared/types').ChatSelection[];
  xagentDispatch?: import('@shared/xagentDispatch').XAgentDispatchSpec;
  activeTurnId?: number;
  boundaryReady?: boolean;
}

interface PendingCancelEntry {
  count: number;
  promise: Promise<void>;
  settle: () => void;
}

interface CancelQuiescenceEntry {
  turnId: number;
  epoch: number;
  startedAt: number;
  promise: Promise<void>;
  settle: (reason: 'ended' | 'timeout' | 'closed') => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface TurnOrderingHost {
  turnOpen(sessionId: string): boolean;
  activeTurnId(sessionId: string): number;
  adapterEpoch(sessionId: string): number;
  toolCallExists(sessionId: string, toolCallId: string): boolean;
  hasOpenToolCards(sessionId: string, turnId: number): boolean;
  hasStreamingTail?: (
    sessionId: string,
    turnId: number,
    incomingType?: EngineEvent['type'],
    incomingMessageId?: string,
  ) => boolean;
  forward(sessionId: string, event: EngineEvent): void;
  pendingConfirmableSteerIds(sessionId: string): string[];
  cancelConfirmableSteer(sessionId: string, messageId: string): void;
  onCancelQuiescenceTimeout(sessionId: string, turnId: number, epoch: number): void;
  log(level: 'debug' | 'info' | 'warn', message: string, data: Record<string, unknown>): void;
}

export type TurnStartOwnership = {
  source: 'dispatch-owner' | 'self-resumed' | 'replay-unclaimed';
  matchedMessageId?: string;
  commandId?: string;
};

export class TurnOrdering {
  private readonly dispatchOwners = new Map<string, DispatchOwner>();
  private readonly retiredTurnIds = new Map<string, Set<number>>();
  private readonly pendingCancels = new Map<string, PendingCancelEntry>();
  private readonly cancelQuiescence = new Map<string, CancelQuiescenceEntry>();
  private readonly pendingSteerBoundaries = new Map<string, PendingSteerBoundary[]>();
  private readonly retiredTurnDrops = new Map<string, number>();
  private readonly retiredTurnInPlaceUpdates = new Map<string, number>();

  constructor(
    private readonly host: TurnOrderingHost,
    private cancelQuiescenceTimeoutMs = 4_000,
    private readonly now: () => number = () => Date.now(),
  ) {}
  setCancelQuiescenceTimeoutMs(timeoutMs: number): void {
    this.cancelQuiescenceTimeoutMs = timeoutMs;
  }

  activeTurnId(sessionId: string): number {
    return this.host.activeTurnId(sessionId);
  }

  setDispatchOwner(sessionId: string, owner: DispatchOwner): void {
    this.dispatchOwners.set(sessionId, owner);
  }

  clearDispatchOwner(sessionId: string, messageId?: string): void {
    if (messageId !== undefined && this.dispatchOwners.get(sessionId)?.messageId !== messageId) return;
    this.dispatchOwners.delete(sessionId);
  }

  dispatchOwnerFor(sessionId: string, epoch: number): DispatchOwner | undefined {
    const owner = this.dispatchOwners.get(sessionId);
    return owner?.epoch === epoch ? owner : undefined;
  }

  completeTurnStart(sessionId: string, event: Extract<EngineEvent, { type: 'turn.started' }>, ops: MessageOp[] | undefined, starting: boolean): TurnStartOwnership {
    const owner = this.dispatchOwnerFor(sessionId, this.host.adapterEpoch(sessionId));
    const claimed = !!owner && !!ops?.some((op) => op.op === 'put' && op.id === owner.messageId && op.msg.turnId === event.turnId);
    if (claimed) this.dispatchOwners.delete(sessionId);
    let source: TurnStartOwnership['source'];
    if (owner) {
      source = 'dispatch-owner';
    } else if (event.origin === 'resume-replay') {
      source = 'replay-unclaimed';
    } else if (
      event.origin === 'continuation' ||
      event.origin === 'background' ||
      event.origin === 'compaction' ||
      event.origin === 'goal' ||
      event.origin === 'subagent'
    ) {
      source = 'self-resumed';
    } else {
      source = starting ? 'replay-unclaimed' : 'self-resumed';
    }
    return {
      source,
      ...(claimed && owner ? { matchedMessageId: owner.messageId } : {}),
      ...(owner?.commandId ? { commandId: owner.commandId } : {}),
    };
  }

  armCancelQuiescence(sessionId: string, turnId: number): void {
    if (turnId <= 0 || this.cancelQuiescence.has(sessionId) || !this.host.turnOpen(sessionId)) return;
    const epoch = this.host.adapterEpoch(sessionId);
    const startedAt = this.now();
    let resolveBarrier!: () => void;
    const promise = new Promise<void>((resolve) => {
      resolveBarrier = resolve;
    });
    const entry: CancelQuiescenceEntry = {
      turnId,
      epoch,
      startedAt,
      promise,
      settle: (reason) => {
        if (this.cancelQuiescence.get(sessionId) !== entry) return;
        clearTimeout(entry.timer);
        this.cancelQuiescence.delete(sessionId);
        this.host.log('info', 'cancel quiescence barrier settled', {
          sessionId,
          turnId,
          reason,
          waitMs: this.now() - startedAt,
        });
        resolveBarrier();
      },
      timer: undefined as unknown as ReturnType<typeof setTimeout>,
    };
    entry.timer = setTimeout(() => {
      if (this.cancelQuiescence.get(sessionId) !== entry) return;
      this.host.log('warn', 'cancel quiescence barrier timed out; retiring adapter epoch', {
        sessionId,
        turnId,
        timeoutMs: this.cancelQuiescenceTimeoutMs,
      });
      this.host.onCancelQuiescenceTimeout(sessionId, turnId, epoch);
      entry.settle('timeout');
    }, this.cancelQuiescenceTimeoutMs);
    entry.timer.unref?.();
    this.cancelQuiescence.set(sessionId, entry);
  }

  beginCancel(sessionId: string): () => void {
    let entry = this.pendingCancels.get(sessionId);
    if (!entry) {
      let settle!: () => void;
      const promise = new Promise<void>((resolve) => {
        settle = resolve;
      });
      entry = { count: 0, promise, settle };
      this.pendingCancels.set(sessionId, entry);
    }
    entry.count += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.pendingCancels.get(sessionId);
      if (!current || current !== entry) return;
      current.count -= 1;
      if (current.count <= 0) {
        this.pendingCancels.delete(sessionId);
        current.settle();
      }
    };
  }

  async waitCancelQuiescence(sessionId: string): Promise<void> {
    for (;;) {
      const pending = this.pendingCancels.get(sessionId)?.promise;
      if (pending) {
        await pending;
        continue;
      }
      const barrier = this.cancelQuiescence.get(sessionId)?.promise;
      if (barrier) {
        await barrier;
        continue;
      }
      return;
    }
  }

  settleCancelQuiescence(sessionId: string, turnId: number, reason: 'ended' | 'timeout' | 'closed'): void {
    const entry = this.cancelQuiescence.get(sessionId);
    if (!entry || (reason === 'ended' && entry.turnId !== turnId)) return;
    entry.settle(reason);
  }

  retireTurn(sessionId: string, turnId: number): void {
    let retired = this.retiredTurnIds.get(sessionId);
    if (!retired) {
      retired = new Set<number>();
      this.retiredTurnIds.set(sessionId, retired);
    }
    retired.add(turnId);
    this.settleCancelQuiescence(sessionId, turnId, 'ended');
  }

  dropRetiredEvent(sessionId: string, event: EngineEvent): { action: 'drop' | 'in-place'; count: number } | undefined {
    const turnId = (event as { turnId?: number }).turnId;
    if (typeof turnId !== 'number' || !this.retiredTurnIds.get(sessionId)?.has(turnId)) return undefined;
    const toolCallId = event.type === 'tool.upsert' ? event.toolCallId : undefined;
    if (toolCallId !== undefined && this.host.toolCallExists(sessionId, toolCallId)) {
      const count = (this.retiredTurnInPlaceUpdates.get(sessionId) ?? 0) + 1;
      this.retiredTurnInPlaceUpdates.set(sessionId, count);
      this.host.log('debug', 'retired turn in-place tool update allowed', { sessionId, turnId, toolCallId, count });
      return { action: 'in-place', count };
    }
    const count = (this.retiredTurnDrops.get(sessionId) ?? 0) + 1;
    this.retiredTurnDrops.set(sessionId, count);
    this.host.log('warn', 'retired turn event dropped', { sessionId, turnId, type: event.type, reason: 'retired-turn', count });
    return { action: 'drop', count };
  }

  beforeEngineEvent(sessionId: string, event: EngineEvent): void {
    if (event.type === 'turn.started') {
      const pending = this.pendingSteerBoundaries.get(sessionId);
      if (pending?.length) {
        for (const item of pending) {
          if (item.activeTurnId === undefined) {
            item.activeTurnId = event.turnId;
            item.boundaryReady = true;
          }
        }
      }
      return;
    }
    if (event.type === 'turn.ended') {
      const messageIds = this.host.pendingConfirmableSteerIds(sessionId);
      for (const messageId of messageIds) this.host.cancelConfirmableSteer(sessionId, messageId);
      if (messageIds.length > 0) {
        this.host.log('info', 'unconfirmed steers cancelled before turn end', {
          sessionId,
          reason: 'engine',
          count: messageIds.length,
          messageIds,
        });
      }
      return;
    }
    this.flushBoundarySteersBeforeOutput(sessionId, event);
  }

  /** turn.ended 落盘后兑现未在旧回合内产出新回复的边界 steer：落在 turn_end 之后，
   *  避免上一回合的耗时/token 统计行挂在用户 steer 气泡下方；正常收尾时登记
   *  dispatchOwner，让 Kimi 等「steer 切新回合」引擎的下一轮 turn.started 自动认领。 */
  afterEngineEvent(sessionId: string, event: EngineEvent): void {
    if (event.type !== 'turn.ended') return;
    const bindNextTurnOwner =
      event.userStopped !== true &&
      event.stopReason !== 'cancelled' &&
      event.stopReason !== 'interrupted' &&
      event.stopReason !== 'error';
    this.flushBoundarySteers(sessionId, event.turnId, 'turn-end', false, {
      afterTurnEnd: true,
      bindNextTurnOwner,
    });
  }

  queueBoundarySteer(sessionId: string, item: PendingSteerBoundary): void {
    const pending = this.pendingSteerBoundaries.get(sessionId) ?? [];
    pending.push({ ...item, boundaryReady: item.boundaryReady ?? false });
    this.pendingSteerBoundaries.set(sessionId, pending);
    this.host.log('info', 'steer accepted and held for clean output boundary', {
      sessionId,
      messageId: item.messageId,
      turnId: item.activeTurnId,
      count: pending.length,
    });
  }

  noteSteerBoundary(sessionId: string): void {
    const pending = this.pendingSteerBoundaries.get(sessionId);
    if (!pending?.length) return;
    for (const item of pending) item.boundaryReady = true;
  }

  hasPendingSteer(sessionId: string): boolean {
    return this.pendingSteerBoundaries.has(sessionId);
  }

  private flushBoundarySteers(
    sessionId: string,
    turnId: number | undefined,
    reason: string,
    onlyReady = false,
    opts?: { afterTurnEnd?: boolean; bindNextTurnOwner?: boolean },
  ): void {
    const pending = this.pendingSteerBoundaries.get(sessionId);
    if (!pending?.length) return;
    const matches = (item: PendingSteerBoundary): boolean =>
      (turnId === undefined || item.activeTurnId === undefined || item.activeTurnId === turnId) &&
      (!onlyReady || item.boundaryReady === true);
    const selected = pending.filter(matches);
    if (selected.length === 0) return;
    const remaining = pending.filter((item) => !matches(item));
    if (remaining.length > 0) this.pendingSteerBoundaries.set(sessionId, remaining);
    else this.pendingSteerBoundaries.delete(sessionId);
    for (const item of selected) {
      this.host.forward(sessionId, {
        type: 'user.echo',
        turnId: opts?.afterTurnEnd ? 0 : (item.activeTurnId ?? turnId ?? 0),
        text: item.text,
        attachments: item.attachments,
        ...(item.selections?.length ? { selections: item.selections } : {}),
        ...(item.xagentDispatch ? { xagentDispatch: item.xagentDispatch } : {}),
        messageId: item.messageId,
      });
    }
    if (opts?.afterTurnEnd && opts.bindNextTurnOwner) {
      const epoch = this.host.adapterEpoch(sessionId);
      const lastWithId = [...selected].reverse().find((item) => item.messageId);
      if (lastWithId?.messageId && !this.dispatchOwnerFor(sessionId, epoch)) {
        this.setDispatchOwner(sessionId, {
          messageId: lastWithId.messageId,
          origin: 'steer',
          epoch,
        });
      }
    }
    this.host.log('info', 'pending steer echoed at clean boundary', {
      sessionId,
      turnId,
      reason,
      source: 'steer-boundary',
      count: selected.length,
      messageIds: selected.map((item) => item.messageId),
    });
  }

  private flushBoundarySteersBeforeOutput(sessionId: string, event: EngineEvent): void {
    if (!this.pendingSteerBoundaries.has(sessionId)) return;
    if (event.type !== 'text.delta' && event.type !== 'thinking.delta' && event.type !== 'permission.request' && event.type !== 'tool.upsert') return;
    const turnId = event.turnId;
    if (this.host.hasOpenToolCards(sessionId, turnId)) return;
    const newOutput = event.type !== 'tool.upsert' || !this.host.toolCallExists(sessionId, event.toolCallId);
    if (!newOutput) return;
    const incomingMessageId = event.type === 'text.delta' || event.type === 'thinking.delta' ? event.messageId : undefined;
    const streamingTail = this.host.hasStreamingTail?.(sessionId, turnId, event.type, incomingMessageId) ?? false;
    this.flushBoundarySteers(sessionId, turnId, 'before-output', streamingTail);
  }

  bumpEpoch(sessionId: string): void {
    this.flushBoundarySteers(sessionId, undefined, 'adapter-epoch');
    this.dispatchOwners.delete(sessionId);
    this.retiredTurnIds.get(sessionId)?.clear();
  }

  closeSession(sessionId: string): void {
    this.flushBoundarySteers(sessionId, undefined, 'close');
    const pendingCancel = this.pendingCancels.get(sessionId);
    if (pendingCancel) {
      this.pendingCancels.delete(sessionId);
      pendingCancel.settle();
    }
    this.settleCancelQuiescence(sessionId, 0, 'closed');
    this.dispatchOwners.delete(sessionId);
    this.retiredTurnIds.delete(sessionId);
    this.pendingSteerBoundaries.delete(sessionId);
    this.retiredTurnDrops.delete(sessionId);
    this.retiredTurnInPlaceUpdates.delete(sessionId);
  }

  clearAll(): void {
    for (const pendingCancel of this.pendingCancels.values()) pendingCancel.settle();
    this.pendingCancels.clear();
    for (const entry of this.cancelQuiescence.values()) clearTimeout(entry.timer);
    this.cancelQuiescence.clear();
    this.dispatchOwners.clear();
    this.retiredTurnIds.clear();
    this.pendingSteerBoundaries.clear();
    this.retiredTurnDrops.clear();
    this.retiredTurnInPlaceUpdates.clear();
  }
}
