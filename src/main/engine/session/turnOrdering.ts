import type { EngineEvent, UnifiedMessage } from '@shared/types';
import type { MessageOp } from '@shared/messageOps';

export function hasOpenToolCards(messages: UnifiedMessage[], turnId: number): boolean {
  return messages.some(
    (message) => message.kind === 'tool_call' && message.turnId === turnId && (message.status === 'in_progress' || message.status === 'pending'),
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
  activeTurnId: number;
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
  private readonly cancelQuiescence = new Map<string, CancelQuiescenceEntry>();
  private readonly pendingSteerBoundaries = new Map<string, PendingSteerBoundary[]>();
  private readonly retiredTurnDrops = new Map<string, number>();
  private readonly retiredTurnInPlaceUpdates = new Map<string, number>();

  constructor(private readonly host: TurnOrderingHost, private cancelQuiescenceTimeoutMs = 4_000) {}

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
    return {
      source: owner ? 'dispatch-owner' : starting ? 'replay-unclaimed' : 'self-resumed',
      ...(claimed && owner ? { matchedMessageId: owner.messageId } : {}),
      ...(owner?.commandId ? { commandId: owner.commandId } : {}),
    };
  }

  armCancelQuiescence(sessionId: string, turnId: number): void {
    if (turnId <= 0 || this.cancelQuiescence.has(sessionId) || !this.host.turnOpen(sessionId)) return;
    const epoch = this.host.adapterEpoch(sessionId);
    const startedAt = Date.now();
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
          waitMs: Date.now() - startedAt,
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

  waitCancelQuiescence(sessionId: string): Promise<void> {
    return this.cancelQuiescence.get(sessionId)?.promise ?? Promise.resolve();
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
    if (event.type === 'turn.ended') {
      this.flushBoundarySteers(sessionId, event.turnId, 'turn-end');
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

  queueBoundarySteer(sessionId: string, item: PendingSteerBoundary): void {
    const pending = this.pendingSteerBoundaries.get(sessionId) ?? [];
    pending.push(item);
    this.pendingSteerBoundaries.set(sessionId, pending);
    this.host.log('info', 'steer accepted and held for clean output boundary', {
      sessionId,
      messageId: item.messageId,
      turnId: item.activeTurnId,
      count: pending.length,
    });
  }

  hasPendingSteer(sessionId: string): boolean {
    return this.pendingSteerBoundaries.has(sessionId);
  }

  private flushBoundarySteers(sessionId: string, turnId: number | undefined, reason: string): void {
    const pending = this.pendingSteerBoundaries.get(sessionId);
    if (!pending?.length) return;
    const selected = turnId === undefined ? pending : pending.filter((item) => item.activeTurnId === turnId);
    if (selected.length === 0) return;
    const remaining = turnId === undefined ? [] : pending.filter((item) => item.activeTurnId !== turnId);
    if (remaining.length > 0) this.pendingSteerBoundaries.set(sessionId, remaining);
    else this.pendingSteerBoundaries.delete(sessionId);
    for (const item of selected) {
      this.host.forward(sessionId, {
        type: 'user.echo',
        turnId: item.activeTurnId,
        text: item.text,
        attachments: item.attachments,
        messageId: item.messageId,
      });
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
    if (newOutput) this.flushBoundarySteers(sessionId, turnId, 'before-output');
  }

  bumpEpoch(sessionId: string): void {
    this.flushBoundarySteers(sessionId, undefined, 'adapter-epoch');
    this.dispatchOwners.delete(sessionId);
    this.retiredTurnIds.get(sessionId)?.clear();
  }

  closeSession(sessionId: string): void {
    this.flushBoundarySteers(sessionId, undefined, 'close');
    this.settleCancelQuiescence(sessionId, 0, 'closed');
    this.dispatchOwners.delete(sessionId);
    this.retiredTurnIds.delete(sessionId);
    this.pendingSteerBoundaries.delete(sessionId);
    this.retiredTurnDrops.delete(sessionId);
    this.retiredTurnInPlaceUpdates.delete(sessionId);
  }

  clearAll(): void {
    for (const entry of this.cancelQuiescence.values()) clearTimeout(entry.timer);
    this.cancelQuiescence.clear();
    this.dispatchOwners.clear();
    this.retiredTurnIds.clear();
    this.pendingSteerBoundaries.clear();
    this.retiredTurnDrops.clear();
    this.retiredTurnInPlaceUpdates.clear();
  }
}
