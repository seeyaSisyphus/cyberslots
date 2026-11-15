import type { OutboxMutationResult, QueueSteerOutcome } from '@shared/ipc';
import { serializeSelections } from '@shared/selectionChips';
import type { ChatSelection, PromptDeliveryResult, QueuedMessage } from '@shared/types';

import type { SteerCancelResult } from '../EngineAdapter';
import type { PromptOrigin } from '../automatedPromptGuard';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import type { OutboxStore } from '../../outbox/OutboxStore';
import type { OutboxEnqueueInput, OutboxMoveDirection } from '../../outbox/types';
import type { CommandCausalityTracker } from './commandCausality';
import type { LiveSession } from './sessionTypes';

export interface QueueCoordinatorHost {
  readonly sessions: Map<string, LiveSession>;
  readonly outbox: Pick<
    OutboxStore,
    | 'get'
    | 'enqueue'
    | 'remove'
    | 'move'
    | 'setSteering'
    | 'consumeHeadEligible'
    | 'consumeById'
    | 'requeueFront'
    | 'resetTransientFlags'
    | 'clearSession'
  >;
  readonly commandCausality: Pick<
    CommandCausalityTracker,
    | 'registerQueued'
    | 'attachSteeredCommand'
    | 'detachSteeredCommand'
    | 'onDispatchRequeued'
    | 'settleCommand'
    | 'cancelSessionCommands'
  >;
  isDispatching(sessionId: string): boolean;
  isUndoing(sessionId: string): boolean;
  isClosing(sessionId: string): boolean;
  isCancelling?(sessionId: string): boolean;
  worktreeOpBlocking(sessionId: string): boolean;
  hasActiveTurnRetry(sessionId: string): boolean;
  isShuttingDown(): boolean;
  prompt(
    sessionId: string,
    text: string,
    attachments?: string[],
    effort?: string,
    userMessageId?: string,
    origin?: PromptOrigin,
    userMsgExtras?: {
      selections?: ChatSelection[];
      displayText?: string;
    },
    ack?: 'dispatch',
    skipAccountRecoveryWait?: boolean,
    commandId?: string,
  ): Promise<PromptDeliveryResult>;
  steer(sessionId: string, text: string, attachments?: string[], messageId?: string, displayText?: string): Promise<boolean>;
  cancelSteer(sessionId: string, messageId: string): Promise<SteerCancelResult>;
  setGoal(sessionId: string, objective: string, attachments?: string[], userMessageId?: string, commandId?: string): Promise<void>;
  onQueueConsumed?(sessionId: string, item: QueuedMessage): void;
  newId(): string;
  dispatchDelayMs?: number;
}

const DEFAULT_DISPATCH_DELAY_MS = 500;

/**
 * SessionQueueCoordinator — 主进程唯一权威的排队出队 / 引导 / 撤回与用户中止闩锁协调器。
 *
 * 将原散落在渲染层 `chatStore.dispatchNextQueued`、`userStopLatch`、`steerQueued`、
 * `cancelSteer` 与 `cron.enqueue`/`remote.*` 转发层的状态机收敛到主进程单一入口：
 *  - 无论桌面窗是否打开或最小化，排队、自动出队、steer、撤回、远程队列 RPC 与
 *    Cron / 赛马因果关联均由主进程统一推进；
 *  - 与 `OutboxStore`（唯一排队真源）和 `CommandCausalityTracker`（`commandId` →
 *    `turnKey` 因果台账）协同，杜绝「渲染层失焦断连/无窗丢队列/串单提前收口」。
 */
export class SessionQueueCoordinator {
  private readonly userStopLatch = new Set<string>();
  private readonly queueDispatchTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly queueDispatchArmed = new Set<string>();
  private readonly dispatchDelayMs: number;

  constructor(private readonly host: QueueCoordinatorHost) {
    this.dispatchDelayMs = host.dispatchDelayMs ?? DEFAULT_DISPATCH_DELAY_MS;
  }

  getQueue(sessionId: string): QueuedMessage[] {
    return this.host.outbox.get(sessionId);
  }

  enqueue(input: OutboxEnqueueInput): OutboxMutationResult {
    const commandId = this.host.commandCausality.registerQueued(
      input.commandId,
      input.sessionId,
      input.source === 'cron' ? 'cron' : input.source === 'auto' ? 'auto' : 'queue',
    );
    const res = this.host.outbox.enqueue({ ...input, commandId });
    log.info('session', 'outbox queued item', {
      sessionId: input.sessionId,
      itemId: res.item.id,
      commandId: res.item.commandId,
      source: res.item.source ?? 'user',
      deduplicated: res.deduplicated,
      queueLength: res.items.length,
    });
    if (!res.deduplicated) {
      this.tryDispatchNext(input.sessionId, { noRetry: true });
    }
    return {
      sessionId: input.sessionId,
      items: res.items,
      enqueued: res.item,
      commandId: res.item.commandId,
    };
  }

  enqueueCron(sessionId: string, text: string, attachments: string[] | undefined, taskName: string): string {
    const id = this.host.newId();
    const commandId = this.host.newId();
    const res = this.enqueue({
      sessionId,
      id,
      text,
      attachments,
      source: 'cron',
      cronTaskName: taskName,
      commandId,
    });
    return res.commandId ?? commandId;
  }

  async enqueueRemote(
    sessionId: string,
    text: string,
    attachments?: string[],
    clientId?: string,
    goal?: boolean,
  ): Promise<boolean> {
    this.enqueue({
      sessionId,
      id: clientId,
      clientId,
      text,
      attachments,
      goal: goal || undefined,
    });
    return true;
  }

  remove(sessionId: string, itemId: string): OutboxMutationResult {
    const res = this.host.outbox.remove(sessionId, itemId);
    if (res.blocked) {
      return {
        sessionId,
        items: res.items,
        error: L('该消息正在引导中，无法删除', 'Cannot remove an item while steering is active'),
      };
    }
    if (res.removed?.commandId) {
      this.host.commandCausality.settleCommand(res.removed.commandId, 'cancelled');
    }
    return {
      sessionId,
      items: res.items,
      removed: res.removed,
    };
  }

  async removeRemoteQueued(sessionId: string, itemId: string): Promise<boolean> {
    const res = this.host.outbox.remove(sessionId, itemId);
    if (res.blocked) {
      throw new Error(L('该消息正在引导中，无法删除', 'Cannot remove an item while steering is active'));
    }
    if (res.removed?.commandId) {
      this.host.commandCausality.settleCommand(res.removed.commandId, 'cancelled');
    }
    return true;
  }

  move(sessionId: string, itemId: string, direction: OutboxMoveDirection): OutboxMutationResult {
    const res = this.host.outbox.move(sessionId, itemId, direction);
    return {
      sessionId,
      items: res.items,
    };
  }

  async moveRemoteQueued(sessionId: string, itemId: string, to: number): Promise<boolean> {
    const list = this.host.outbox.get(sessionId);
    const target = list.find((m) => m.id === itemId);
    if (!target || target.steering) {
      throw new Error('queued item not found or currently steering');
    }
    this.host.outbox.move(sessionId, itemId, to);
    return true;
  }

  async steerQueued(sessionId: string, itemId: string): Promise<OutboxMutationResult> {
    const s = this.host.sessions.get(sessionId);
    const list = this.host.outbox.get(sessionId);
    if (!s || s.meta.archived) {
      return {
        sessionId,
        items: list,
        outcome: 'rejected',
        error: L('已归档会话无法发送或引导排队消息', 'Archived session cannot send or steer queued items'),
      };
    }
    const item = list.find((m) => m.id === itemId);
    if (!item) {
      return { sessionId, items: list, outcome: 'not-found' };
    }
    if (item.steering) {
      return {
        sessionId,
        items: list,
        outcome: 'rejected',
        error: L('该消息已在引导中', 'Queued item is already steering'),
      };
    }

    const busy =
      s.meta.status === 'running' ||
      s.meta.status === 'awaiting' ||
      s.starting ||
      this.host.isDispatching(sessionId);

    // Idle fallback: send directly as a normal turn (or goal), removing from queue only after dispatch reaches engine.
    if (!busy) {
      this.userStopLatch.delete(sessionId);
      try {
        if (item.goal) {
          await this.host.setGoal(sessionId, item.text, item.attachments, item.id, item.commandId);
        } else {
          const engineText = (item.selections?.length ? serializeSelections(item.selections) : '') + item.text;
          const delivery = await this.host.prompt(
            sessionId,
            engineText,
            item.attachments,
            undefined,
            item.id,
            'user',
            {
              ...(item.selections?.length ? { selections: item.selections } : {}),
              displayText: item.text,
            },
            'dispatch',
            false,
            item.commandId,
          );
          if (!delivery.delivered && !delivery.persisted) {
            return {
              sessionId,
              items: this.host.outbox.get(sessionId),
              outcome: 'rejected',
              error: L('投递前被取消，消息保留在队列中', 'Dispatch aborted before reaching engine'),
            };
          }
        }
      } catch (err) {
        return {
          sessionId,
          items: this.host.outbox.get(sessionId),
          outcome: 'rejected',
          error: err instanceof Error ? err.message : String(err),
        };
      }
      const consumed = this.host.outbox.consumeById(sessionId, itemId);
      return {
        sessionId,
        items: consumed.items,
        removed: consumed.removed,
        outcome: 'dispatched' as QueueSteerOutcome,
        commandId: item.commandId,
      };
    }

    // Busy: optimistic steer marker before calling adapter (anti-double-dispatch on turn.ended race).
    this.host.outbox.setSteering(sessionId, itemId, true, false);
    if (item.commandId) {
      this.host.commandCausality.attachSteeredCommand(item.commandId, sessionId, s.adapterEpoch ?? 0);
    }

    let ok = false;
    try {
      const engineText = (item.selections?.length ? serializeSelections(item.selections) : '') + item.text;
      ok = await this.host.steer(sessionId, engineText, item.attachments, item.id, item.text);
    } catch (err) {
      log.warn('session', 'queued steer rpc failed', { sessionId, itemId }, err);
    }

    if (ok) {
      const current = this.host.outbox.get(sessionId).find((m) => m.id === itemId);
      let items: QueuedMessage[];
      if (current?.steering) {
        items = this.host.outbox.setSteering(sessionId, itemId, true, true).items;
      } else {
        items = this.host.outbox.get(sessionId);
      }
      return {
        sessionId,
        items,
        outcome: 'steered',
        commandId: item.commandId,
      };
    }

    // Steer rejected/unsupported: revert steer flag, detach steered causality, promote item to queue head.
    if (item.commandId) {
      this.host.commandCausality.detachSteeredCommand(item.commandId);
    }
    this.host.outbox.setSteering(sessionId, itemId, false);
    const moveRes = this.host.outbox.move(sessionId, itemId, 0);
    return {
      sessionId,
      items: moveRes.items,
      outcome: 'rejected',
      fallbackToQueue: moveRes.moved ? 'moved' : 'head',
      commandId: item.commandId,
    };
  }

  async steerRemoteQueued(sessionId: string, itemId: string, _text: string): Promise<boolean> {
    const res = await this.steerQueued(sessionId, itemId);
    if (res.outcome === 'not-found') {
      throw new Error('queued item not found');
    }
    if (res.outcome === 'rejected' && !res.fallbackToQueue) {
      throw new Error(res.error ?? 'steer rejected');
    }
    return true;
  }

  async cancelSteerQueued(sessionId: string, itemId: string): Promise<OutboxMutationResult> {
    const list = this.host.outbox.get(sessionId);
    const item = list.find((m) => m.id === itemId);
    if (!item) {
      return {
        sessionId,
        items: list,
        outcome: 'not-found',
        cancelResult: 'unknown',
      };
    }
    let cancelResult: SteerCancelResult;
    try {
      cancelResult = await this.host.cancelSteer(sessionId, itemId);
    } catch (err) {
      log.warn('session', 'cancelSteer ipc failed for queued item', { sessionId, itemId }, err);
      return {
        sessionId,
        items: this.host.outbox.get(sessionId),
        cancelResult: 'unknown',
        error: err instanceof Error ? err.message : String(err),
      };
    }
    if (cancelResult === 'cancelled') {
      const updated = this.host.outbox.setSteering(sessionId, itemId, false);
      if (item.commandId) this.host.commandCausality.detachSteeredCommand(item.commandId);
      this.tryDispatchNext(sessionId);
      return {
        sessionId,
        items: updated.items,
        cancelResult,
      };
    }
    return {
      sessionId,
      items: this.host.outbox.get(sessionId),
      cancelResult,
    };
  }

  onUserPromptDispatched(sessionId: string): void {
    this.userStopLatch.delete(sessionId);
  }

  onUserCancel(sessionId: string): void {
    this.userStopLatch.add(sessionId);
    this.clearDispatchTimer(sessionId);
  }

  onTurnStarted(sessionId: string): void {
    this.userStopLatch.delete(sessionId);
  }

  onTurnEnded(
    sessionId: string,
    opts: { stopReason: string; userStopped?: boolean; backgroundPending?: boolean; retrying?: boolean },
  ): void {
    if (opts.userStopped) {
      this.userStopLatch.add(sessionId);
      this.clearDispatchTimer(sessionId);
      return;
    }
    if (opts.backgroundPending || opts.stopReason === 'error' || opts.retrying) return;
    this.tryDispatchNext(sessionId);
  }

  onBackgroundIdleTimeout(sessionId: string): void {
    this.tryDispatchNext(sessionId);
  }

  onDispatchingEnded(sessionId: string): void {
    this.tryDispatchNext(sessionId, { noRetry: true });
  }

  onRetrySettledOrDismissed(sessionId: string): void {
    this.tryDispatchNext(sessionId);
  }

  onSessionUnarchived(sessionId: string): void {
    this.tryDispatchNext(sessionId, { noRetry: true });
  }

  onSteerConfirmed(sessionId: string, messageId: string): void {
    const item = this.host.outbox.get(sessionId).find((m) => m.id === messageId && m.steering);
    if (!item) return;
    this.host.outbox.consumeById(sessionId, messageId);
  }

  onUserEcho(sessionId: string, messageId: string | undefined): void {
    if (!messageId) return;
    this.onSteerConfirmed(sessionId, messageId);
  }

  onSteerCancelled(sessionId: string, messageId: string): void {
    const item = this.host.outbox.get(sessionId).find((m) => m.id === messageId && m.steering);
    if (!item) return;
    this.host.outbox.setSteering(sessionId, messageId, false);
    if (item.commandId) this.host.commandCausality.detachSteeredCommand(item.commandId);
    this.tryDispatchNext(sessionId);
  }

  onSessionClosed(sessionId: string): void {
    this.clearDispatchTimer(sessionId);
    this.queueDispatchArmed.delete(sessionId);
    this.userStopLatch.delete(sessionId);
    this.host.outbox.resetTransientFlags(sessionId);
    this.host.commandCausality.cancelSessionCommands(sessionId, 'closed');
  }

  onSessionDeleted(sessionId: string): void {
    this.clearDispatchTimer(sessionId);
    this.queueDispatchArmed.delete(sessionId);
    this.userStopLatch.delete(sessionId);
    this.host.outbox.clearSession(sessionId);
    this.host.commandCausality.cancelSessionCommands(sessionId, 'deleted');
  }

  clearAll(): void {
    for (const timer of this.queueDispatchTimers.values()) clearTimeout(timer);
    this.queueDispatchTimers.clear();
    this.queueDispatchArmed.clear();
    this.userStopLatch.clear();
  }

  isUserStopped(sessionId: string): boolean {
    return this.userStopLatch.has(sessionId);
  }

  tryDispatchNext(sessionId: string, opts?: { noRetry?: boolean }): void {
    this.clearDispatchTimer(sessionId);
    if (this.host.isShuttingDown()) return;

    const queue = this.host.outbox.get(sessionId);
    const nextItem = queue.find((m) => !m.steering);
    if (!nextItem) return;

    if (this.userStopLatch.has(sessionId)) {
      log.debug('session', 'outbox dispatch skipped: user-stopped latch', { sessionId, queueLength: queue.length });
      return;
    }

    const s = this.host.sessions.get(sessionId);
    if (!s) return;
    if (s.meta.archived && nextItem.source !== 'cron' && nextItem.source !== 'auto') return;

    const blockedBy = this.blockReason(sessionId, s);
    if (blockedBy) {
      log.debug('session', 'outbox dispatch blocked', { sessionId, blockedBy, noRetry: opts?.noRetry === true });
      if (opts?.noRetry) return;
      const timer = setTimeout(() => {
        this.queueDispatchTimers.delete(sessionId);
        this.tryDispatchNext(sessionId);
      }, 500);
      timer.unref?.();
      this.queueDispatchTimers.set(sessionId, timer);
      return;
    }

    const consumed = this.host.outbox.consumeHeadEligible(sessionId).consumed;
    if (!consumed) return;

    this.queueDispatchArmed.add(sessionId);
    try {
      this.host.onQueueConsumed?.(sessionId, consumed);
    } catch (err) {
      log.warn('session', 'onQueueConsumed callback failed', { sessionId }, err);
    }

    const fire = (): void => {
      this.queueDispatchTimers.delete(sessionId);
      this.queueDispatchArmed.delete(sessionId);
      const currentSession = this.host.sessions.get(sessionId);
      if (!currentSession || this.host.isShuttingDown() || this.host.isClosing(sessionId)) {
        this.host.outbox.requeueFront(sessionId, consumed);
        this.host.commandCausality.onDispatchRequeued(consumed.commandId);
        return;
      }
      if (this.userStopLatch.has(sessionId)) {
        this.host.outbox.requeueFront(sessionId, consumed);
        this.host.commandCausality.onDispatchRequeued(consumed.commandId);
        return;
      }
      void this.dispatchConsumedItem(sessionId, consumed);
    };

    if (this.dispatchDelayMs <= 0) {
      queueMicrotask(fire);
      return;
    }
    const timer = setTimeout(fire, this.dispatchDelayMs);
    timer.unref?.();
    this.queueDispatchTimers.set(sessionId, timer);
  }

  private async dispatchConsumedItem(sessionId: string, item: QueuedMessage): Promise<void> {
    try {
      if (item.goal) {
        await this.host.setGoal(sessionId, item.text, item.attachments, item.id, item.commandId);
        return;
      }
      const origin: PromptOrigin = item.source === 'cron' || item.source === 'auto' ? 'auto' : 'user';
      const engineText = (item.selections?.length ? serializeSelections(item.selections) : '') + item.text;
      const delivery = await this.host.prompt(
        sessionId,
        engineText,
        item.attachments,
        undefined,
        item.id,
        origin,
        {
          ...(item.selections?.length ? { selections: item.selections } : {}),
          displayText: item.text,
        },
        undefined,
        false,
        item.commandId,
      );
      if (!delivery.delivered && !delivery.persisted && delivery.reason === 'aborted') {
        this.host.outbox.requeueFront(sessionId, item);
        this.host.commandCausality.onDispatchRequeued(item.commandId);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('UNTRUSTED_WORKSPACE')) {
        log.warn('session', 'outbox dispatch paused by untrusted workspace; requeued item', { sessionId, itemId: item.id });
        this.host.outbox.requeueFront(sessionId, item);
        this.host.commandCausality.onDispatchRequeued(item.commandId);
        return;
      }
      log.error('session', 'outbox dispatch failed', { sessionId, itemId: item.id, commandId: item.commandId }, err);
      if (item.commandId) {
        this.host.commandCausality.settleCommand(item.commandId, 'error', msg);
      }
    }
  }

  private blockReason(sessionId: string, s: LiveSession): string | null {
    if (s.meta.status === 'running' || s.meta.status === 'awaiting' || s.starting) return 'status';
    if (this.host.isClosing(sessionId)) return 'closing';
    if (this.queueDispatchArmed.has(sessionId)) return 'armed';
    if (this.host.isDispatching(sessionId)) return 'dispatching';
    if (this.host.isCancelling?.(sessionId)) return 'cancelling';
    if (this.host.isUndoing(sessionId)) return 'undoing';
    if (this.host.worktreeOpBlocking(sessionId)) return 'worktree-busy';
    if (this.host.hasActiveTurnRetry(sessionId)) return 'turn-retry';
    if (s.bgAlive + s.bgPending > 0) return 'background';
    return null;
  }

  private clearDispatchTimer(sessionId: string): void {
    const existing = this.queueDispatchTimers.get(sessionId);
    if (existing) {
      clearTimeout(existing);
      this.queueDispatchTimers.delete(sessionId);
    }
  }
}
