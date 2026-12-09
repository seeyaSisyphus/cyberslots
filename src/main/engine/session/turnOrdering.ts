import type { EngineEvent, UnifiedMessage } from '@shared/types';
import type { MessageOp } from '@shared/messageOps';
import type { SteerLifecycleCoordinator } from './steerLifecycleCoordinator';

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
  webDebugCard?: import('@shared/types').WebDebugCard;
  xagentDispatch?: import('@shared/xagentDispatch').XAgentDispatchSpec;
  sessionLinks?: import('@shared/sessionLink').SessionLinkDraftItem[];
  commandId?: string;
  activeTurnId?: number;
  boundaryReady?: boolean;
}

interface PendingCancelEntry {
  count: number;
  promise: Promise<void>;
  settle: () => void;
}

interface ActiveAdapterPromptEntry {
  sawTurnStart: boolean;
  turnId?: number;
  turnEnded: boolean;
  settled: boolean;
  promise: Promise<void>;
  settle: () => void;
  reopenWaiters: Set<() => void>;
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
  onCancelQuiescenceTimeout(sessionId: string, turnId: number, epoch: number): void;
  log(level: 'debug' | 'info' | 'warn', message: string, data: Record<string, unknown>): void;
}

export type TurnStartOwnership = {
  source: 'dispatch-owner' | 'self-resumed' | 'replay-unclaimed';
  matchedMessageId?: string;
  matchedMessageIds?: string[];
  commandId?: string;
};

export class TurnOrdering {
  private readonly retiredTurnIds = new Map<string, Set<number>>();
  private readonly pendingCancels = new Map<string, PendingCancelEntry>();
  private readonly cancelQuiescence = new Map<string, CancelQuiescenceEntry>();
  private readonly activeAdapterPrompts = new Map<string, Set<ActiveAdapterPromptEntry>>();
  private readonly retiredTurnDrops = new Map<string, number>();
  private readonly retiredTurnInPlaceUpdates = new Map<string, number>();

  constructor(
    private readonly host: TurnOrderingHost,
    private readonly steerLifecycle: SteerLifecycleCoordinator,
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
    this.steerLifecycle.setDispatchOwner(sessionId, owner);
  }

  clearDispatchOwner(sessionId: string, messageId?: string): void {
    this.steerLifecycle.clearDispatchOwner(sessionId, messageId);
  }

  dispatchOwnerFor(sessionId: string, epoch: number): DispatchOwner | undefined {
    return this.steerLifecycle.dispatchOwnerFor(sessionId, epoch);
  }

  dispatchOwnersFor(sessionId: string, epoch: number): DispatchOwner[] {
    return this.steerLifecycle.dispatchOwnersFor(sessionId, epoch);
  }

  completeTurnStart(sessionId: string, event: Extract<EngineEvent, { type: 'turn.started' }>, ops: MessageOp[] | undefined, starting: boolean): TurnStartOwnership {
    return this.steerLifecycle.completeTurnStart(sessionId, event, ops, starting);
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

  beginAdapterPrompt(sessionId: string): () => void {
    let set = this.activeAdapterPrompts.get(sessionId);
    if (!set) {
      set = new Set<ActiveAdapterPromptEntry>();
      this.activeAdapterPrompts.set(sessionId, set);
    }
    let settle!: () => void;
    const promise = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const entry: ActiveAdapterPromptEntry = {
      sawTurnStart: false,
      turnEnded: false,
      settled: false,
      promise,
      settle,
      reopenWaiters: new Set(),
    };
    set.add(entry);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.settled = true;
      const cur = this.activeAdapterPrompts.get(sessionId);
      if (cur) {
        cur.delete(entry);
        if (cur.size === 0) this.activeAdapterPrompts.delete(sessionId);
      }
      entry.reopenWaiters.clear();
      entry.settle();
    };
  }

  hasUnwindingAdapterPrompt(sessionId: string): boolean {
    if (this.host.turnOpen(sessionId)) return false;
    const entries = this.activeAdapterPrompts.get(sessionId);
    if (!entries?.size) return false;
    for (const e of entries) {
      if (e.turnEnded && !e.settled) return true;
    }
    return false;
  }

  private settleActiveAdapterPrompts(sessionId: string): void {
    const entries = this.activeAdapterPrompts.get(sessionId);
    if (!entries) return;
    this.activeAdapterPrompts.delete(sessionId);
    for (const entry of entries) {
      if (!entry.settled) {
        entry.settled = true;
        entry.reopenWaiters.clear();
        entry.settle();
      }
    }
  }

  private waitWithAbort(promise: Promise<void>, signal?: AbortSignal): Promise<boolean> {
    if (!signal) return promise.then(() => true);
    if (signal.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const onAbort = (): void => resolve(false);
      signal.addEventListener('abort', onAbort, { once: true });
      void promise.then(() => {
        signal.removeEventListener('abort', onAbort);
        resolve(true);
      });
    });
  }

  private async waitUnwindingAdapterPrompt(
    sessionId: string,
    entry: ActiveAdapterPromptEntry,
    signal?: AbortSignal,
  ): Promise<'settled' | 'reopened' | 'aborted' | 'timeout'> {
    if (signal?.aborted) return 'aborted';
    const startedAt = this.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let onReopen: (() => void) | undefined;
    const outcome = await new Promise<'settled' | 'reopened' | 'aborted' | 'timeout'>((resolve) => {
      let done = false;
      const finish = (res: 'settled' | 'reopened' | 'aborted' | 'timeout'): void => {
        if (done) return;
        done = true;
        resolve(res);
      };
      void entry.promise.then(() => finish('settled'));
      onReopen = () => finish('reopened');
      entry.reopenWaiters.add(onReopen);
      if (signal) {
        onAbort = () => finish('aborted');
        signal.addEventListener('abort', onAbort, { once: true });
      }
      timer = setTimeout(() => finish('timeout'), this.cancelQuiescenceTimeoutMs);
      timer.unref?.();
    });
    if (timer !== undefined) clearTimeout(timer);
    if (onReopen) entry.reopenWaiters.delete(onReopen);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    if (outcome === 'timeout') {
      this.host.log('warn', 'ended adapter prompt unwind wait timed out', {
        sessionId,
        waitMs: this.now() - startedAt,
        timeoutMs: this.cancelQuiescenceTimeoutMs,
      });
    }
    return outcome;
  }

  async waitCancelQuiescence(sessionId: string, signal?: AbortSignal): Promise<void> {
    for (;;) {
      if (signal?.aborted) return;
      const pending = this.pendingCancels.get(sessionId)?.promise;
      if (pending) {
        if (!(await this.waitWithAbort(pending, signal))) return;
        continue;
      }
      const barrier = this.cancelQuiescence.get(sessionId)?.promise;
      if (barrier) {
        if (!(await this.waitWithAbort(barrier, signal))) return;
        continue;
      }
      const entries = this.activeAdapterPrompts.get(sessionId);
      if (entries?.size && !this.host.turnOpen(sessionId)) {
        let unwinding: ActiveAdapterPromptEntry | undefined;
        for (const e of entries) {
          if (e.turnEnded && !e.settled) {
            unwinding = e;
            break;
          }
        }
        if (unwinding) {
          const outcome = await this.waitUnwindingAdapterPrompt(sessionId, unwinding, signal);
          if (outcome === 'settled') continue;
          return;
        }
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
    if (turnId <= 0) return;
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
    // 契约 504：中止回合后引擎刚消费的同代迟到 steer.confirmed 必须放行，不得被 retiredTurnIds 静默吞掉。
    if (event.type === 'steer.confirmed' && this.steerLifecycle.hasLateConfirmCandidate(sessionId, event.messageId)) {
      return undefined;
    }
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
    this.steerLifecycle.beforeEngineEvent(sessionId, event);
    const entries = this.activeAdapterPrompts.get(sessionId);
    if (!entries?.size) return;
    if (event.type === 'turn.started') {
      const list = [...entries].filter((e) => !e.settled);
      // Only bind an unstarted prompt, an entry already owning this turnId, or an already-ended
      // entry reopening a subsequent internal turn — never hijack a live (!turnEnded) foreground
      // turnId when an overlapping spontaneous/background turn opens (Contract 600).
      const target =
        [...list].reverse().find((e) => !e.sawTurnStart) ??
        [...list].reverse().find((e) => e.turnId === event.turnId) ??
        [...list].reverse().find((e) => e.turnEnded);
      if (target) {
        target.sawTurnStart = true;
        target.turnId = event.turnId;
        target.turnEnded = false;
      }
      for (const e of list) {
        if (e.reopenWaiters.size > 0) {
          for (const wake of [...e.reopenWaiters]) wake();
          e.reopenWaiters.clear();
        }
      }
    } else if (event.type === 'turn.ended') {
      const list = [...entries].filter((e) => !e.settled);
      const exactMatches = list.filter(
        (e) => e.sawTurnStart && e.turnId !== undefined && event.turnId !== undefined && e.turnId === event.turnId,
      );
      if (exactMatches.length > 0) {
        for (const e of exactMatches) e.turnEnded = true;
      } else {
        for (const e of list) {
          if (e.sawTurnStart) {
            if (e.turnId === undefined || event.turnId === undefined || e.turnId === event.turnId) {
              e.turnEnded = true;
            }
          } else if (event.stopReason !== 'background') {
            e.turnEnded = true;
          }
        }
      }
    }
  }

  afterEngineEvent(sessionId: string, event: EngineEvent): void {
    this.steerLifecycle.afterEngineEvent(sessionId, event);
  }

  flushAcceptedBoundaryAfterTurnClose(sessionId: string, item: PendingSteerBoundary): void {
    this.steerLifecycle.flushAcceptedBoundaryAfterTurnClose(sessionId, item);
  }

  queueBoundarySteer(sessionId: string, item: PendingSteerBoundary): void {
    this.steerLifecycle.queueBoundarySteer(sessionId, item);
  }

  noteSteerBoundary(sessionId: string): void {
    this.steerLifecycle.noteSteerBoundary(sessionId);
  }

  beginBoundaryDispatch(sessionId: string, messageId: string, commandId?: string): void {
    this.steerLifecycle.beginBoundaryDispatch(sessionId, messageId, commandId);
  }

  isBoundaryDispatchCancelled(sessionId: string, messageId: string): boolean {
    return this.steerLifecycle.isBoundaryDispatchCancelled(sessionId, messageId);
  }

  lastTurnEndWasAborting(sessionId: string): boolean {
    return this.steerLifecycle.lastTurnEndWasAborting(sessionId);
  }

  endBoundaryDispatch(sessionId: string, messageId: string): void {
    this.steerLifecycle.endBoundaryDispatch(sessionId, messageId);
  }

  hasPendingSteer(sessionId: string): boolean {
    return this.steerLifecycle.hasPendingSteer(sessionId);
  }

  bumpEpoch(sessionId: string): void {
    this.steerLifecycle.bumpEpoch(sessionId);
    this.retiredTurnIds.get(sessionId)?.clear();
  }

  closeSession(sessionId: string): void {
    this.steerLifecycle.closeSession(sessionId);
    const pendingCancel = this.pendingCancels.get(sessionId);
    if (pendingCancel) {
      this.pendingCancels.delete(sessionId);
      pendingCancel.settle();
    }
    this.settleCancelQuiescence(sessionId, 0, 'closed');
    this.settleActiveAdapterPrompts(sessionId);
    this.retiredTurnIds.delete(sessionId);
    this.retiredTurnDrops.delete(sessionId);
    this.retiredTurnInPlaceUpdates.delete(sessionId);
  }

  clearAll(): void {
    for (const pendingCancel of this.pendingCancels.values()) pendingCancel.settle();
    this.pendingCancels.clear();
    for (const entry of this.cancelQuiescence.values()) clearTimeout(entry.timer);
    this.cancelQuiescence.clear();
    for (const entries of this.activeAdapterPrompts.values()) {
      for (const entry of entries) {
        if (!entry.settled) {
          entry.settled = true;
          entry.reopenWaiters.clear();
          entry.settle();
        }
      }
    }
    this.activeAdapterPrompts.clear();
    this.steerLifecycle.clearAll();
    this.retiredTurnIds.clear();
    this.retiredTurnDrops.clear();
    this.retiredTurnInPlaceUpdates.clear();
  }
}
