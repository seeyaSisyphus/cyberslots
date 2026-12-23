import { randomUUID } from 'node:crypto';
import { projectBackgroundActivity } from '@shared/backgroundTask';
import type { OutboxMutationResult, QueueSteerOutcome } from '@shared/ipc';
import { hasDispatchSessionLinkItems } from '@shared/sessionLink';
import { serializeSelections } from '@shared/selectionChips';
import { promptOriginForQueuedMessage, type ChatSelection, type EngineId, type PromptDeliveryResult, type QueuedMessage, type SessionStatus, type WebDebugCard } from '@shared/types';
import { shouldHoldAutoDispatchOnTurnEnd, type SteerPolicy } from '@shared/steerPolicy';
import { isXAgentDispatchUnavailableError, XAGENT_DISPATCH_UNAVAILABLE, XAgentDispatchUnavailableError, type XAgentDispatchSpec } from '@shared/xagentDispatch';
import type { SessionLinkDraftItem, SessionLinkPromptMeta } from '@shared/sessionLink';

import type { SteerCancelResult } from '../EngineAdapter';
import type { PromptOrigin } from '../automatedPromptGuard';
import { L, mainLang } from '../../i18n';
import { log } from '../../log/logger';
import type { OutboxStore } from '../../outbox/OutboxStore';
import type { OutboxEnqueueInput, OutboxMoveDirection } from '../../outbox/types';
import { evaluateHostControlCommand, type HostControlState } from '../ir';
import type { CommandCausalityTracker } from './commandCausality';
import type { LiveSession } from './sessionTypes';

export interface QueueCoordinatorHost {
  readonly sessions: Map<string, LiveSession>;
  readonly outbox: Pick<
    OutboxStore,
    | 'get'
    | 'snapshot'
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
  isAccountHandovering?(sessionId: string): boolean;
  isCancelling?(sessionId: string): boolean;
  isCompacting?(sessionId: string): boolean;
  worktreeOpBlocking(sessionId: string): boolean;
  hasActiveTurnRetry(sessionId: string): boolean;
  isShuttingDown(): boolean;
  isAwaitingSplitTurnHandoff?(sessionId: string): boolean;
  steerPolicyOf?(sessionId: string): SteerPolicy;
  prompt(
    sessionId: string,
    text: string,
    attachments?: string[],
    effort?: string,
    userMessageId?: string,
    origin?: PromptOrigin,
    userMsgExtras?: {
      selections?: ChatSelection[];
      webDebugCard?: WebDebugCard;
      displayText?: string;
      xagentDispatch?: XAgentDispatchSpec;
      sessionLinks?: SessionLinkDraftItem[];
      sessionLink?: SessionLinkPromptMeta;
      dispatchContext?: string;
    },
    ack?: 'dispatch',
    skipAccountRecoveryWait?: boolean,
    commandId?: string,
    onAccepted?: () => void,
  ): Promise<PromptDeliveryResult>;
  setModel?(sessionId: string, modelId: string): Promise<unknown>;
  rehomeAntigravitySlotForModel?(sessionId: string, modelId: string, effort?: string): Promise<boolean>;
  clampAntigravityEffortForSession?(sessionId: string, effort: string | undefined, modelIdOverride?: string): string | undefined;
  steer(
    sessionId: string,
    text: string,
    attachments?: string[],
    messageId?: string,
    displayText?: string,
    selections?: ChatSelection[],
    xagentDispatch?: XAgentDispatchSpec,
    commandId?: string,
    webDebugCard?: WebDebugCard,
    sessionLinks?: SessionLinkDraftItem[],
  ): Promise<boolean>;
  cancelSteer(sessionId: string, messageId: string): Promise<SteerCancelResult>;
  setGoal(
    sessionId: string,
    objective: string,
    attachments?: string[],
    userMessageId?: string,
    commandId?: string,
    onAccepted?: () => void,
    extras?: { selections?: ChatSelection[]; displayText?: string },
  ): Promise<void>;
  onQueueConsumed?(sessionId: string, item: QueuedMessage): void;
  onUserSteerAccepted?(sessionId: string): void;
  onQueueDispatchError?(sessionId: string, item: QueuedMessage, error: unknown): void;
  canDispatchXAgent?(sessionId: string): boolean;
  isEngineMaintenancePending?(engine: EngineId): boolean;
  newId(): string;
  dispatchDelayMs?: number;
}

const DEFAULT_DISPATCH_DELAY_MS = 500;
const ENGINE_CANCEL_HOLD_MS = 4_000;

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
  private readonly errorHoldLatch = new Set<string>();
  /** 一次性用户恢复意图：忙态（starting/dispatching/undoing/cancelling 等）到达的 resumeHeldQueue
   *  不丢弃，留待会话真正空闲并按 FIFO 派发旧队首前消费并同步解除停止/错误闩锁。 */
  private readonly pendingResumeHeldQueue = new Set<string>();
  private readonly queueDispatchTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly queueDispatchArmed = new Set<string>();
  private readonly inFlightPreAccept = new Map<string, { itemId: string; commandId?: string }>();
  private readonly blockedHeadBySession = new Map<string, string>();
  private readonly engineCancelledSteers = new Map<string, Map<string, number>>();
  private readonly engineCancelledHoldTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly dispatchDelayMs: number;

  constructor(private readonly host: QueueCoordinatorHost) {
    this.dispatchDelayMs = host.dispatchDelayMs ?? DEFAULT_DISPATCH_DELAY_MS;
    this.reconcilePersistedOutboxCausality();
  }

  /** 启动/替换持久化队列后为已存在的非空 commandId 补登因果台账，保证重启后删除/取消仍触发 settled 通知。 */
  reconcilePersistedOutboxCausality(): void {
    if (
      typeof this.host.outbox.snapshot !== 'function' ||
      typeof this.host.commandCausality.registerQueued !== 'function'
    ) {
      return;
    }
    const snap = this.host.outbox.snapshot();
    for (const [sessionId, items] of Object.entries(snap)) {
      for (const item of items) {
        if (!item.commandId) continue;
        const origin = promptOriginForQueuedMessage(item);
        this.host.commandCausality.registerQueued(item.commandId, sessionId, origin === 'user' ? 'queue' : origin);
      }
    }
  }

  getQueue(sessionId: string): QueuedMessage[] {
    return this.host.outbox.get(sessionId);
  }

  enqueue(input: OutboxEnqueueInput): OutboxMutationResult {
    if (
      input.sessionLinks !== undefined &&
      (!Array.isArray(input.sessionLinks) || hasDispatchSessionLinkItems(input.sessionLinks))
    ) {
      throw new Error('Dispatch SessionLink items must be executed via sessionLink.submit');
    }
    if (input.xagentDispatch !== undefined && !input.goal && this.host.canDispatchXAgent?.(input.sessionId) === false) {
      throw new XAgentDispatchUnavailableError('session_capability');
    }
    const candidateCommandId = input.commandId?.trim() || randomUUID();
    const res = this.host.outbox.enqueue({ ...input, commandId: candidateCommandId });
    const queuedOrigin = promptOriginForQueuedMessage(res.item);
    const commandId = res.deduplicated
      ? res.item.commandId ?? candidateCommandId
      : this.host.commandCausality.registerQueued(
          res.item.commandId ?? candidateCommandId,
          input.sessionId,
          queuedOrigin === 'user' ? 'queue' : queuedOrigin,
        );
    log.info('session', 'outbox queued item', {
      sessionId: input.sessionId,
      itemId: res.item.id,
      commandId,
      source: res.item.source ?? 'user',
      deduplicated: res.deduplicated,
      queueLength: res.items.length,
    });
    if (!res.deduplicated) {
      const wantsResume = input.resumeHeldQueue === true && queuedOrigin === 'user';
      if (wantsResume) {
        this.pendingResumeHeldQueue.add(input.sessionId);
      }
      this.tryDispatchNext(input.sessionId, { noRetry: !wantsResume });
    }
    return {
      sessionId: input.sessionId,
      items: res.items,
      enqueued: res.item,
      commandId,
    };
  }

  enqueueCron(
    sessionId: string,
    text: string,
    attachments: string[] | undefined,
    taskName: string,
    opts?: { modelId?: string; effort?: string; manual?: boolean },
  ): string {
    const id = this.host.newId();
    const commandId = this.host.newId();
    const res = this.enqueue({
      sessionId,
      id,
      text,
      attachments,
      source: 'cron',
      unattendedAuto: opts?.manual !== true,
      cronTaskName: taskName,
      ...(opts?.modelId ? { modelId: opts.modelId } : {}),
      ...(opts?.effort ? { effort: opts.effort } : {}),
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
    extras: { selections?: ChatSelection[]; xagentDispatch?: XAgentDispatchSpec; sessionLinks?: SessionLinkDraftItem[] } = {},
  ): Promise<boolean> {
    this.enqueue({
      sessionId,
      id: clientId,
      clientId,
      text,
      attachments,
      selections: extras.selections?.length ? extras.selections : undefined,
      xagentDispatch: extras.xagentDispatch,
      sessionLinks: extras.sessionLinks?.length ? extras.sessionLinks : undefined,
      goal: goal || undefined,
    });
    return true;
  }

  private finalizeRemovedItem(sessionId: string, removed: QueuedMessage | undefined): void {
    if (!removed) return;
    if (removed.commandId) {
      const origin = promptOriginForQueuedMessage(removed);
      this.host.commandCausality.registerQueued(
        removed.commandId,
        sessionId,
        origin === 'user' ? 'queue' : origin,
      );
      this.host.commandCausality.settleCommand(removed.commandId, 'cancelled');
    }
    this.clearBlockedHead(sessionId, removed.id);
    this.tryDispatchNext(sessionId, { noRetry: true });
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
    this.finalizeRemovedItem(sessionId, res.removed);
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
    this.finalizeRemovedItem(sessionId, res.removed);
    return true;
  }

  move(sessionId: string, itemId: string, direction: OutboxMoveDirection): OutboxMutationResult {
    const res = this.host.outbox.move(sessionId, itemId, direction);
    if (res.moved) {
      this.blockedHeadBySession.delete(sessionId);
      this.tryDispatchNext(sessionId, { noRetry: true });
    }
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
    const res = this.host.outbox.move(sessionId, itemId, to);
    if (res.moved) {
      this.blockedHeadBySession.delete(sessionId);
      this.tryDispatchNext(sessionId, { noRetry: true });
    }
    return true;
  }

  async steerQueued(sessionId: string, itemId: string): Promise<OutboxMutationResult> {
    this.clearBlockedHead(sessionId, itemId);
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
      const idleControlState: HostControlState = {
        status: s.meta.status,
        closing: this.host.isClosing(sessionId),
        undoing: this.host.isUndoing(sessionId),
        compacting: this.host.isCompacting?.(sessionId) === true,
        dispatching: this.host.isDispatching(sessionId),
        worktreeBusy: this.host.worktreeOpBlocking(sessionId),
        archived: Boolean(s.meta.archived),
        locked: Boolean(s.meta.locked),
        cancelling: this.host.isCancelling?.(sessionId) === true,
      };
      const idleDecision = evaluateHostControlCommand(idleControlState, 'prompt');
      if (!idleDecision.allowed) {
        return {
          sessionId,
          items: list,
          outcome: 'rejected',
          error: L('会话正在处理压缩或回退，请稍候', 'Session is busy with compaction or rollback — please wait'),
        };
      }
      this.userStopLatch.delete(sessionId);
      try {
        if (item.goal) {
          const engineGoal = (item.selections?.length ? serializeSelections(item.selections, mainLang()) : '') + item.text;
          const display = item.displayText ?? item.text;
          const goalExtras = item.selections?.length
            ? { selections: item.selections, displayText: display }
            : display !== item.text
              ? { displayText: display }
              : undefined;
          await this.host.setGoal(sessionId, engineGoal, item.attachments, item.id, item.commandId, undefined, goalExtras);
        } else {
          const origin: PromptOrigin = promptOriginForQueuedMessage(item);
          const engineText = (item.selections?.length ? serializeSelections(item.selections, mainLang()) : '') + item.text;
          if (item.modelId) {
            await this.host.rehomeAntigravitySlotForModel?.(sessionId, item.modelId, item.effort);
            if (this.host.setModel && s.meta.modelId !== item.modelId) {
              await this.host.setModel(sessionId, item.modelId);
            }
          }
          const rawEffort = item.effort ?? s.meta.effort;
          const clampedEffort = this.host.clampAntigravityEffortForSession
            ? this.host.clampAntigravityEffortForSession(sessionId, rawEffort, item.modelId)
            : rawEffort;
          const delivery = await this.host.prompt(
            sessionId,
            engineText,
            item.attachments,
            clampedEffort,
            item.id,
            origin,
            {
              ...(item.selections?.length ? { selections: item.selections } : {}),
              ...(item.webDebugCard ? { webDebugCard: item.webDebugCard } : {}),
              ...(item.xagentDispatch ? { xagentDispatch: item.xagentDispatch } : {}),
              ...(item.sessionLinks?.length ? { sessionLinks: item.sessionLinks } : {}),
              ...(item.sessionLink ? { sessionLink: item.sessionLink } : {}),
              ...(item.dispatchContext ? { dispatchContext: item.dispatchContext } : {}),
              displayText: item.displayText ?? item.text,
            },
            'dispatch',
            false,
            item.commandId,
          );
          const keptInStore = delivery.persisted === true && delivery.rolledBack === false;
          if (!delivery.delivered && !keptInStore) {
            this.host.commandCausality.onDispatchRequeued(item.commandId);
            return {
              sessionId,
              items: this.host.outbox.get(sessionId),
              outcome: 'rejected',
              error: L('投递前被取消，消息保留在队列中', 'Dispatch aborted before reaching engine'),
            };
          }
          if (!delivery.delivered && item.commandId) {
            this.host.commandCausality.settleCommand(item.commandId, 'aborted');
          }
        }
      } catch (err) {
        this.host.commandCausality.onDispatchRequeued(item.commandId);
        return {
          sessionId,
          items: this.host.outbox.get(sessionId),
          outcome: 'rejected',
          error: isXAgentDispatchUnavailableError(err) ? XAGENT_DISPATCH_UNAVAILABLE : err instanceof Error ? err.message : String(err),
        };
      }
      this.clearBlockedHead(sessionId, itemId);
      const consumed = this.host.outbox.consumeById(sessionId, itemId);
      return {
        sessionId,
        items: consumed.items,
        removed: consumed.removed,
        outcome: 'dispatched' as QueueSteerOutcome,
        commandId: item.commandId,
      };
    }

    if (item.sessionLink) {
      return {
        sessionId,
        items: list,
        outcome: 'rejected',
        error: L(
          '跨对话委派任务在目标忙碌排队期间不支持插话引导，请等待当前回合结束后自动按序执行',
          'Dispatched SessionLink items queued behind an active turn cannot be steered; wait for turn end',
        ),
      };
    }

    // Busy: optimistic steer marker before calling adapter (anti-double-dispatch on turn.ended race).
    this.host.outbox.setSteering(sessionId, itemId, true, false);
    if (item.commandId) {
      this.host.commandCausality.attachSteeredCommand(item.commandId, sessionId, s.adapterEpoch ?? 0);
    }

    let ok = false;
    try {
      // Busy steer injects into the active turn and cannot rewrite turn model/effort; those apply only on idle/dequeue dispatch.
      const engineText = (item.selections?.length ? serializeSelections(item.selections, mainLang()) : '') + item.text;
      ok = await this.host.steer(
        sessionId,
        engineText,
        item.attachments,
        item.id,
        item.displayText ?? item.text,
        item.selections,
        item.xagentDispatch,
        item.commandId,
        item.webDebugCard,
        item.sessionLinks,
      );
    } catch (err) {
      if (isXAgentDispatchUnavailableError(err)) {
        if (item.commandId) this.host.commandCausality.detachSteeredCommand(item.commandId);
        this.host.outbox.setSteering(sessionId, itemId, false);
        return {
          sessionId,
          items: this.host.outbox.get(sessionId),
          outcome: 'rejected',
          error: XAGENT_DISPATCH_UNAVAILABLE,
          commandId: item.commandId,
        };
      }
      log.warn('session', 'queued steer rpc failed', { sessionId, itemId }, err);
    }

    if (ok) {
      const current = this.host.outbox.get(sessionId).find((m) => m.id === itemId);
      let items: QueuedMessage[];
      if (current?.steering) {
        if (item.source !== 'cron' && item.source !== 'auto') {
          this.host.onUserSteerAccepted?.(sessionId);
        }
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

    // Steer rejected/unsupported: revert steer flag, detach steered causality.
    // If rejected while stopped/cancelling, keep original position instead of jumping to head.
    if (item.commandId) {
      this.host.commandCausality.detachSteeredCommand(item.commandId);
    }
    const updated = this.host.outbox.setSteering(sessionId, itemId, false);
    if (this.userStopLatch.has(sessionId) || this.host.isCancelling?.(sessionId) === true) {
      return {
        sessionId,
        items: updated.items,
        outcome: 'rejected',
        commandId: item.commandId,
      };
    }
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
      if (res.error === XAGENT_DISPATCH_UNAVAILABLE) throw new XAgentDispatchUnavailableError('session_capability');
      if (!res.error && (this.userStopLatch.has(sessionId) || this.host.isCancelling?.(sessionId) === true)) {
        return false;
      }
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

  onDispatchCapabilityRestored(): void {
    const sessionIds = [...this.blockedHeadBySession.keys()];
    this.blockedHeadBySession.clear();
    for (const sessionId of sessionIds) this.tryDispatchNext(sessionId, { noRetry: true });
  }

  onUserPromptDispatched(sessionId: string): void {
    this.userStopLatch.delete(sessionId);
    this.errorHoldLatch.delete(sessionId);
    this.pendingResumeHeldQueue.delete(sessionId);
  }

  onUserCancel(sessionId: string): void {
    this.userStopLatch.add(sessionId);
    this.errorHoldLatch.delete(sessionId);
    this.pendingResumeHeldQueue.delete(sessionId);
    this.clearDispatchTimer(sessionId);
  }

  /**
   * 引擎侧 `turn.started` 默认不得解除 `userStopLatch`（否则撤回失败并自起新回合的
   * 引擎会偷偷解开停止闩锁并放跑其余排队项）；仅宿主明确受理用户新输入意图
   * （`userInitiated: true` 或 `onUserPromptDispatched`）才允许解锁。
   */
  onTurnStarted(sessionId: string, opts?: { userInitiated?: boolean }): void {
    if (opts?.userInitiated === true) {
      this.userStopLatch.delete(sessionId);
      this.errorHoldLatch.delete(sessionId);
      this.pendingResumeHeldQueue.delete(sessionId);
    }
  }

  onAdapterEpochBumped(sessionId: string, cancelledSteerCount = 0): void {
    this.clearEngineCancelledHoldTimer(sessionId);
    this.engineCancelledSteers.delete(sessionId);
    if (cancelledSteerCount > 0) {
      this.userStopLatch.add(sessionId);
      this.pendingResumeHeldQueue.delete(sessionId);
      this.clearDispatchTimer(sessionId);
    }
  }

  private readonly dispatchEpoch = new Map<string, number>();

  onTurnEnded(
    sessionId: string,
    opts: { stopReason: string; userStopped?: boolean; backgroundPending?: boolean; backgroundKind?: string; retrying?: boolean },
  ): void {
    const userStopped =
      opts.userStopped === true ||
      opts.stopReason === 'cancelled' ||
      opts.stopReason === 'interrupted';
    if (userStopped) {
      // 若本次取消由更早的 onUserCancel 触发，且用户在取消收尾期间又主动提交了 resumeHeldQueue，
      // 保留该恢复意图并在本次取消落定后按 FIFO 推进；若是新发生的停止，则清除一切待恢复意图并扣留队列。
      const keepPendingResume = this.userStopLatch.has(sessionId) && this.pendingResumeHeldQueue.has(sessionId);
      this.userStopLatch.add(sessionId);
      this.errorHoldLatch.delete(sessionId);
      if (!keepPendingResume) {
        this.pendingResumeHeldQueue.delete(sessionId);
        this.clearDispatchTimer(sessionId);
        return;
      }
      this.tryDispatchNext(sessionId);
      return;
    }
    if (opts.stopReason === 'error' || opts.retrying) {
      this.errorHoldLatch.add(sessionId);
      this.pendingResumeHeldQueue.delete(sessionId);
      this.clearDispatchTimer(sessionId);
      return;
    }
    this.errorHoldLatch.delete(sessionId);
    if (this.hasEngineCancelledHold(sessionId)) return;
    if (opts.stopReason === 'background') {
      if (!opts.backgroundKind || opts.backgroundPending === true) return;
      this.tryDispatchNext(sessionId);
      return;
    }
    if (opts.backgroundPending) return;
    if (this.isAwaitingSplitTurnHandoff(sessionId)) return;
    this.tryDispatchNext(sessionId);
  }

  onSplitHandoffChanged(sessionId: string, active: boolean): void {
    if (!active) this.tryDispatchNext(sessionId, { noRetry: true });
  }

  onSessionStatus(sessionId: string, status: SessionStatus): void {
    if (status === 'idle') this.tryDispatchNext(sessionId);
  }

  onGoalSettled(sessionId: string): void {
    this.tryDispatchNext(sessionId);
  }

  /** Probe persisted queued items when host attaches desktop or finishes boot recovery. */
  onHostAttached(): void {
    for (const sessionId of Object.keys(this.host.outbox.snapshot())) {
      const s = this.host.sessions.get(sessionId);
      if (s && s.meta.status === 'idle') {
        this.tryDispatchNext(sessionId, { noRetry: true });
      }
    }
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

  onSessionArchived(sessionId: string): void {
    this.clearDispatchTimer(sessionId);
  }

  onSessionUnarchived(sessionId: string): void {
    this.tryDispatchNext(sessionId, { noRetry: true });
  }

  onUndoSettled(sessionId: string): void {
    this.tryDispatchNext(sessionId, { noRetry: true });
  }

  onEngineMaintenanceCleared(engine: EngineId): void {
    for (const [sessionId, s] of this.host.sessions) {
      if (s.meta.engine === engine) this.tryDispatchNext(sessionId);
    }
  }

  private isAwaitingSplitTurnHandoff(sessionId: string): boolean {
    const awaiting = this.host.isAwaitingSplitTurnHandoff?.(sessionId) === true;
    if (!awaiting) return false;
    const policy = this.host.steerPolicyOf?.(sessionId);
    return policy ? shouldHoldAutoDispatchOnTurnEnd(policy, { active: true }) : true;
  }

  private pruneEngineCancelledHolds(sessionId: string, now = Date.now()): Map<string, number> | undefined {
    const ids = this.engineCancelledSteers.get(sessionId);
    if (!ids) return undefined;
    for (const [id, expiresAt] of ids) {
      if (expiresAt <= now) ids.delete(id);
    }
    if (ids.size === 0) {
      this.engineCancelledSteers.delete(sessionId);
      return undefined;
    }
    return ids;
  }

  private hasEngineCancelledHold(sessionId: string): boolean {
    return (this.pruneEngineCancelledHolds(sessionId)?.size ?? 0) > 0;
  }

  private clearEngineCancelledHoldTimer(sessionId: string): void {
    const existing = this.engineCancelledHoldTimers.get(sessionId);
    if (!existing) return;
    clearTimeout(existing);
    this.engineCancelledHoldTimers.delete(sessionId);
  }

  private scheduleEngineCancelledHoldTimer(sessionId: string): void {
    this.clearEngineCancelledHoldTimer(sessionId);
    const now = Date.now();
    const ids = this.pruneEngineCancelledHolds(sessionId, now);
    if (!ids) return;
    let maxExpiresAt = now;
    for (const expiresAt of ids.values()) {
      if (expiresAt > maxExpiresAt) maxExpiresAt = expiresAt;
    }
    const timer = setTimeout(() => {
      if (this.engineCancelledHoldTimers.get(sessionId) !== timer) return;
      this.engineCancelledHoldTimers.delete(sessionId);
      if (this.hasEngineCancelledHold(sessionId)) {
        this.scheduleEngineCancelledHoldTimer(sessionId);
        return;
      }
      if (!this.pendingResumeHeldQueue.has(sessionId) && (this.errorHoldLatch.has(sessionId) || this.userStopLatch.has(sessionId))) return;
      this.tryDispatchNext(sessionId);
    }, Math.max(0, maxExpiresAt - now));
    timer.unref?.();
    this.engineCancelledHoldTimers.set(sessionId, timer);
  }

  onSteerConfirmed(sessionId: string, messageId: string, turnId?: number): void {
    const lateAfterEngineCancel = this.engineCancelledSteers.get(sessionId)?.has(messageId) === true;
    const item = this.host.outbox.get(sessionId).find((m) => m.id === messageId && (m.steering || lateAfterEngineCancel));
    if (!item) return;
    this.engineCancelledSteers.get(sessionId)?.delete(messageId);
    this.scheduleEngineCancelledHoldTimer(sessionId);
    if (item.commandId && turnId !== undefined && turnId > 0) {
      this.host.commandCausality.attachSteeredCommand(
        item.commandId,
        sessionId,
        this.host.sessions.get(sessionId)?.adapterEpoch ?? 0,
        turnId,
      );
    }
    this.clearBlockedHead(sessionId, messageId);
    this.host.outbox.consumeById(sessionId, messageId);
  }

  onUserEcho(sessionId: string, messageId: string | undefined, turnId?: number): void {
    if (!messageId) return;
    this.onSteerConfirmed(sessionId, messageId, turnId);
  }

  onSteerCancelled(sessionId: string, messageId: string, reason: 'user' | 'engine' = 'user'): void {
    const item = this.host.outbox.get(sessionId).find((m) => m.id === messageId && m.steering);
    if (!item) return;
    this.host.outbox.setSteering(sessionId, messageId, false);
    // 无论 user 还是 engine 取消，一律解除 steered 因果绑定（防止自动重试或后续回合
    // 经 bindTurnStarted 误绑已退回的排队项）；若 confirmable 引擎稍后送达同代真实
    // 迟到确认，onSteerConfirmed 会精确按 turnId 重新绑定。
    if (item.commandId) this.host.commandCausality.detachSteeredCommand(item.commandId);
    if (reason === 'engine') {
      const ids = this.engineCancelledSteers.get(sessionId) ?? new Map<string, number>();
      ids.set(messageId, Date.now() + ENGINE_CANCEL_HOLD_MS);
      this.engineCancelledSteers.set(sessionId, ids);
      this.scheduleEngineCancelledHoldTimer(sessionId);
      return;
    }
    this.engineCancelledSteers.get(sessionId)?.delete(messageId);
    this.scheduleEngineCancelledHoldTimer(sessionId);
    this.tryDispatchNext(sessionId);
  }

  onSessionClosed(sessionId: string): void {
    this.clearEngineCancelledHoldTimer(sessionId);
    this.engineCancelledSteers.delete(sessionId);
    this.clearDispatchTimer(sessionId);
    const inflight = this.inFlightPreAccept.get(sessionId);
    this.inFlightPreAccept.delete(sessionId);
    this.queueDispatchArmed.delete(sessionId);
    this.userStopLatch.delete(sessionId);
    this.errorHoldLatch.delete(sessionId);
    this.pendingResumeHeldQueue.delete(sessionId);
    this.host.outbox.resetTransientFlags(sessionId);
    if (inflight?.commandId) {
      this.host.commandCausality.onDispatchRequeued(inflight.commandId);
    }
    this.host.commandCausality.cancelSessionCommands(sessionId, 'closed', { onlyInflight: true });
  }

  onSessionDeleted(sessionId: string): void {
    this.clearEngineCancelledHoldTimer(sessionId);
    this.engineCancelledSteers.delete(sessionId);
    this.clearDispatchTimer(sessionId);
    this.inFlightPreAccept.delete(sessionId);
    this.queueDispatchArmed.delete(sessionId);
    this.userStopLatch.delete(sessionId);
    this.errorHoldLatch.delete(sessionId);
    this.pendingResumeHeldQueue.delete(sessionId);
    this.host.outbox.clearSession(sessionId);
    this.host.commandCausality.cancelSessionCommands(sessionId, 'deleted');
  }

  clearAll(): void {
    for (const sessionId of [...this.queueDispatchTimers.keys()]) this.clearDispatchTimer(sessionId);
    for (const timer of this.queueDispatchTimers.values()) clearTimeout(timer);
    this.queueDispatchTimers.clear();
    for (const timer of this.engineCancelledHoldTimers.values()) clearTimeout(timer);
    this.engineCancelledHoldTimers.clear();
    for (const sessionId of this.queueDispatchArmed) {
      this.dispatchEpoch.set(sessionId, (this.dispatchEpoch.get(sessionId) ?? 0) + 1);
    }
    this.queueDispatchArmed.clear();
    this.engineCancelledSteers.clear();
    for (const inflight of this.inFlightPreAccept.values()) {
      if (inflight.commandId) this.host.commandCausality.onDispatchRequeued(inflight.commandId);
    }
    this.inFlightPreAccept.clear();
    this.userStopLatch.clear();
    this.errorHoldLatch.clear();
    this.pendingResumeHeldQueue.clear();
    this.blockedHeadBySession.clear();
  }

  isUserStopped(sessionId: string): boolean {
    return this.userStopLatch.has(sessionId);
  }

  isErrorHeld(sessionId: string): boolean {
    return this.errorHoldLatch.has(sessionId);
  }

  tryDispatchNext(sessionId: string, opts?: { noRetry?: boolean }): void {
    this.clearDispatchTimer(sessionId);
    if (this.host.isShuttingDown()) return;
    if (this.hasEngineCancelledHold(sessionId)) return;

    const queue = this.host.outbox.get(sessionId);
    const nextItem = queue.find((m) => !m.steering);
    if (!nextItem) {
      this.pendingResumeHeldQueue.delete(sessionId);
      return;
    }
    const blockedHead = this.blockedHeadBySession.get(sessionId);
    if (blockedHead) {
      if (blockedHead === nextItem.id) return;
      this.blockedHeadBySession.delete(sessionId);
    }

    const wantsResume = this.pendingResumeHeldQueue.has(sessionId);
    if (!wantsResume && this.userStopLatch.has(sessionId)) {
      log.debug('session', 'outbox dispatch skipped: user-stopped latch', { sessionId, queueLength: queue.length });
      return;
    }
    if (!wantsResume && this.errorHoldLatch.has(sessionId)) {
      log.debug('session', 'outbox dispatch skipped: error-hold latch', { sessionId, queueLength: queue.length });
      return;
    }

    const s = this.host.sessions.get(sessionId);
    if (!s) return;
    if (s.meta.archived) return;

    const blockedBy = this.blockReason(sessionId, s);
    if (blockedBy) {
      log.debug('session', 'outbox dispatch blocked', { sessionId, blockedBy, noRetry: opts?.noRetry === true });
      if (opts?.noRetry && !wantsResume) return;
      const timer = setTimeout(() => {
        this.queueDispatchTimers.delete(sessionId);
        this.tryDispatchNext(sessionId);
      }, 500);
      timer.unref?.();
      this.queueDispatchTimers.set(sessionId, timer);
      return;
    }

    // Keep item in OutboxStore across the dispatch delay and pre-acceptance window so quit/crash/start failures never drop it.
    this.queueDispatchArmed.add(sessionId);
    const armedEpoch = this.dispatchEpoch.get(sessionId) ?? 0;

    const fire = (): void => {
      this.queueDispatchTimers.delete(sessionId);
      this.queueDispatchArmed.delete(sessionId);
      if ((this.dispatchEpoch.get(sessionId) ?? 0) !== armedEpoch) return;
      const currentSession = this.host.sessions.get(sessionId);
      if (!currentSession || this.host.isShuttingDown()) return;
      if (this.host.isAccountHandovering?.(sessionId)) {
        if (!opts?.noRetry || this.pendingResumeHeldQueue.has(sessionId)) this.tryDispatchNext(sessionId);
        return;
      }
      if (this.host.isClosing(sessionId)) return;
      if (this.hasEngineCancelledHold(sessionId)) return;
      const fireWantsResume = this.pendingResumeHeldQueue.has(sessionId);
      if (!fireWantsResume && this.userStopLatch.has(sessionId)) return;
      if (!fireWantsResume && this.errorHoldLatch.has(sessionId)) return;
      const head = this.host.outbox.get(sessionId).find((m) => !m.steering);
      if (!head) {
        this.pendingResumeHeldQueue.delete(sessionId);
        return;
      }
      if (this.blockedHeadBySession.get(sessionId) === head.id) return;
      if (currentSession.meta.archived) return;
      if (this.blockReason(sessionId, currentSession)) {
        if (!opts?.noRetry || fireWantsResume) this.tryDispatchNext(sessionId);
        return;
      }
      if (fireWantsResume) {
        this.pendingResumeHeldQueue.delete(sessionId);
        this.userStopLatch.delete(sessionId);
        this.errorHoldLatch.delete(sessionId);
      }
      void this.dispatchQueuedItem(sessionId, head);
    };

    if (this.dispatchDelayMs <= 0) {
      queueMicrotask(fire);
      return;
    }
    const timer = setTimeout(fire, this.dispatchDelayMs);
    timer.unref?.();
    this.queueDispatchTimers.set(sessionId, timer);
  }

  private async dispatchQueuedItem(sessionId: string, item: QueuedMessage): Promise<void> {
    let accepted = false;
    const confirmAccepted = (): void => {
      if (accepted) return;
      accepted = true;
      this.inFlightPreAccept.delete(sessionId);
      this.clearBlockedHead(sessionId, item.id);
      const res = this.host.outbox.consumeById(sessionId, item.id);
      const consumedItem = res.removed ?? item;
      try {
        this.host.onQueueConsumed?.(sessionId, consumedItem);
      } catch (err) {
        log.warn('session', 'onQueueConsumed callback failed', { sessionId }, err);
      }
    };

    this.queueDispatchArmed.add(sessionId);
    this.inFlightPreAccept.set(sessionId, { itemId: item.id, commandId: item.commandId });
    let advanceQueueAfterDrop = false;
    try {
      if (item.goal) {
        const engineGoal = (item.selections?.length ? serializeSelections(item.selections, mainLang()) : '') + item.text;
        const goalExtras = item.selections?.length ? { selections: item.selections, displayText: item.text } : undefined;
        await this.host.setGoal(sessionId, engineGoal, item.attachments, item.id, item.commandId, confirmAccepted, goalExtras);
        confirmAccepted();
        return;
      }
      const origin: PromptOrigin = promptOriginForQueuedMessage(item);
      const engineText = (item.selections?.length ? serializeSelections(item.selections, mainLang()) : '') + item.text;
      if (item.modelId) {
        // 换绑槽位放在 fail-closed drop 块外：遇短暂交接锁冲突或应用关闭时保留在 OutboxStore 重试，不永久丢项。
        await this.host.rehomeAntigravitySlotForModel?.(sessionId, item.modelId, item.effort);
        if (this.host.setModel && this.host.sessions.get(sessionId)?.meta.modelId !== item.modelId) {
          try {
            await this.host.setModel(sessionId, item.modelId);
          } catch (modelErr) {
            const modelMsg = modelErr instanceof Error ? modelErr.message : String(modelErr);
            const errorText = L(
              `切换定时任务指定模型失败（${item.modelId}）：${modelMsg}`,
              `Failed to switch session model to "${item.modelId}": ${modelMsg}`,
            );
            log.warn('session', 'queued item setModel failed; dropping item fail-closed', {
              sessionId,
              itemId: item.id,
              modelId: item.modelId,
              commandId: item.commandId,
              error: modelMsg,
            });
            confirmAccepted();
            if (item.commandId) {
              this.host.commandCausality.settleCommand(item.commandId, 'error', errorText);
            }
            this.host.onQueueDispatchError?.(sessionId, item, new Error(errorText));
            advanceQueueAfterDrop = true;
            return;
          }
        }
      }
      const rawQueuedEffort = item.effort ?? this.host.sessions.get(sessionId)?.meta.effort;
      const clampedQueuedEffort = this.host.clampAntigravityEffortForSession
        ? this.host.clampAntigravityEffortForSession(sessionId, rawQueuedEffort, item.modelId)
        : rawQueuedEffort;
      const delivery = await this.host.prompt(
        sessionId,
        engineText,
        item.attachments,
        clampedQueuedEffort,
        item.id,
        origin,
        {
          ...(item.selections?.length ? { selections: item.selections } : {}),
          ...(item.webDebugCard ? { webDebugCard: item.webDebugCard } : {}),
          ...(item.xagentDispatch ? { xagentDispatch: item.xagentDispatch } : {}),
          ...(item.sessionLinks?.length ? { sessionLinks: item.sessionLinks } : {}),
          ...(item.sessionLink ? { sessionLink: item.sessionLink } : {}),
          ...(item.dispatchContext ? { dispatchContext: item.dispatchContext } : {}),
          displayText: item.displayText ?? item.text,
        },
        undefined,
        false,
        item.commandId,
        confirmAccepted,
      );
      const keptInStore = delivery.persisted === true && delivery.rolledBack === false;
      if (delivery.delivered || keptInStore) {
        confirmAccepted();
        if (!delivery.delivered && item.commandId) {
          this.host.commandCausality.settleCommand(item.commandId, 'aborted');
        }
        return;
      }
      log.warn('session', 'outbox dispatch aborted before engine acceptance; item kept queued', {
        sessionId,
        itemId: item.id,
        reason: delivery.reason,
      });
      this.host.commandCausality.onDispatchRequeued(item.commandId);
    } catch (err) {
      if (isXAgentDispatchUnavailableError(err)) {
        if (accepted) this.host.outbox.requeueFront(sessionId, item);
        this.clearDispatchTimer(sessionId);
        this.host.commandCausality.onDispatchRequeued(item.commandId);
        const firstBlockedNotice = this.blockedHeadBySession.get(sessionId) !== item.id;
        this.blockedHeadBySession.set(sessionId, item.id);
        if (firstBlockedNotice) this.host.onQueueDispatchError?.(sessionId, item, err);
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (!accepted) {
        log.warn('session', 'outbox dispatch failed before engine acceptance; item kept queued', {
          sessionId,
          itemId: item.id,
          commandId: item.commandId,
          error: msg,
        });
        this.host.commandCausality.onDispatchRequeued(item.commandId);
        return;
      }
      log.error('session', 'outbox dispatch failed after acceptance', { sessionId, itemId: item.id, commandId: item.commandId }, err);
    } finally {
      this.inFlightPreAccept.delete(sessionId);
      this.queueDispatchArmed.delete(sessionId);
      if (advanceQueueAfterDrop) {
        this.tryDispatchNext(sessionId, { noRetry: true });
      }
    }
  }

  private blockReason(sessionId: string, s: LiveSession): string | null {
    if (s.meta.status === 'running' || s.meta.status === 'awaiting' || s.starting) return 'status';
    if (this.host.isAccountHandovering?.(sessionId)) return 'handovering';
    if (this.queueDispatchArmed.has(sessionId)) return 'armed';
    if (this.host.isDispatching(sessionId)) return 'dispatching';
    const decision = evaluateHostControlCommand(
      {
        status: s.meta.status,
        closing: this.host.isClosing(sessionId),
        undoing: this.host.isUndoing(sessionId),
        compacting: this.host.isCompacting?.(sessionId) === true,
        dispatching: this.host.isDispatching(sessionId),
        worktreeBusy: this.host.worktreeOpBlocking(sessionId),
        archived: Boolean(s.meta.archived),
        locked: Boolean(s.meta.locked),
        cancelling: this.host.isCancelling?.(sessionId) === true,
      },
      'prompt',
    );
    if (!decision.allowed) return decision.reason;
    if (this.host.hasActiveTurnRetry(sessionId)) return 'turn-retry';
    if (this.isAwaitingSplitTurnHandoff(sessionId)) return 'split-handoff';
    if (
      projectBackgroundActivity({
        bgAlive: s.bgAlive,
        bgPending: s.bgPending,
        tasks: s.bgTasks?.snapshot().tasks,
      }).blocksTurnCompletion
    ) return 'background';
    if (this.host.isEngineMaintenancePending?.(s.meta.engine)) return 'engine-maintenance';
    return null;
  }

  private clearBlockedHead(sessionId: string, itemId: string): void {
    if (this.blockedHeadBySession.get(sessionId) === itemId) this.blockedHeadBySession.delete(sessionId);
  }

  private clearDispatchTimer(sessionId: string): void {
    this.dispatchEpoch.set(sessionId, (this.dispatchEpoch.get(sessionId) ?? 0) + 1);
    this.queueDispatchArmed.delete(sessionId);
    const existing = this.queueDispatchTimers.get(sessionId);
    if (existing) {
      clearTimeout(existing);
      this.queueDispatchTimers.delete(sessionId);
    }
  }
}
