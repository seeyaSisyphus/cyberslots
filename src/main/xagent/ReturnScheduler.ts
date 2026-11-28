/**
 * ReturnScheduler — 异步子任务终态的 Auto-Return 防抖、让行与合并回传调度器。
 *
 * 规则：
 *   - 3 秒防抖窗口，同一父会话并发完成的多个子任务合并成单次回传 turn；
 *   - 用户正在输入（composer:presence 活跃 <15s）或父会话忙碌（running/awaiting/starting/isDispatching）时让行延迟；
 *   - 支持 `'always' | 'ask' | 'off'` 三档模式；每轮用户交互最多自动唤醒父会话 `maxAutoReturnsPerRound` 次（默认 10 次）防死循环，触顶后降级为 `ask` 通知由用户接管；
 *   - 派发父会话时使用 `ack: 'dispatch'`，送达即标 `returnedToParent` 并释放 `inAutoDispatch`，若回合启动前 post-ack 抛错则自动回滚并走退避重试 / `ask` 兜底。
 */

import {
  XAGENT_MAX_AUTO_RETURNS_PER_ROUND,
  XAGENT_RETURN_DEBOUNCE_MS,
  type XAgentTaskPublicView,
  type XAgentTaskRecord,
} from '@shared/xagent';
import {
  evaluateReturnPolicy,
  formatMergedReturnPrompt,
  type ComposerPresenceSnapshot,
} from '@shared/xagentReturnPolicy';
import { isXAgentTerminalStatus } from '@shared/xagentStateMachine';
import type { XAgentNotifyPort, XAgentSessionPort, XAgentSettingsPort } from './ports';
import { toPublicTaskView } from './projections';
import type { XAgentTaskStore } from './XAgentTaskStore';
import { xlog } from './xlog';

const MAX_AUTO_RETURN_RETRIES = 3;

export class ReturnScheduler {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly presence = new Map<string, ComposerPresenceSnapshot>();
  private readonly autoReturnCounts = new Map<string, number>();
  private readonly roundGen = new Map<string, number>();
  private nextRoundGen = 0;
  private readonly inAutoDispatch = new Set<string>();
  private readonly autoRetryCounts = new Map<string, number>();
  private readonly askPromptActive = new Set<string>();
  /** ask 模式下已被用户新回合消隐的终态任务 ID 集合（新终态任务到达或重启后自动失效）。 */
  private readonly askDismissedTaskIds = new Map<string, Set<string>>();
  private readonly parentBusyDeferCounts = new Map<string, number>();
  private readonly maxAutoReturnsPerRound: number;
  private disposed = false;

  constructor(
    private readonly sessions: XAgentSessionPort,
    private readonly store: XAgentTaskStore,
    private readonly settings: XAgentSettingsPort,
    private readonly notify?: XAgentNotifyPort,
    private readonly debounceMs = XAGENT_RETURN_DEBOUNCE_MS,
    maxAutoReturnsPerRound = XAGENT_MAX_AUTO_RETURNS_PER_ROUND,
    private readonly projectTask: (task: XAgentTaskRecord) => XAgentTaskPublicView = (task) => toPublicTaskView(task),
  ) {
    this.maxAutoReturnsPerRound = Math.max(1, maxAutoReturnsPerRound);
  }

  private isAutoReturnLimitReached(parentSessionId: string): boolean {
    return (this.autoReturnCounts.get(parentSessionId) ?? 0) >= this.maxAutoReturnsPerRound;
  }

  private isAutoRetryExhausted(parentSessionId: string): boolean {
    return (this.autoRetryCounts.get(parentSessionId) ?? 0) > MAX_AUTO_RETURN_RETRIES;
  }

  private isParentArchived(parentSessionId: string): boolean {
    return this.sessions.metaOf(parentSessionId)?.archived === true;
  }

  private isAutoSchedulingSuppressed(parentSessionId: string): boolean {
    const mode = this.settings.getSettings().xagent.defaultReturnMode;
    if (mode === 'off') return true;
    if (mode === 'always') {
      if (this.isAutoRetryExhausted(parentSessionId)) return true;
      if (this.isAutoReturnLimitReached(parentSessionId)) return true;
    }
    return false;
  }

  private isParentAlive(parentSessionId: string): boolean {
    if (this.disposed || !this.sessions.hasSession(parentSessionId)) return false;
    if (this.isParentArchived(parentSessionId)) return false;
    return this.sessions.statusOf(parentSessionId) !== 'closed' || this.isParentHandovering(parentSessionId);
  }

  private isParentBusy(parentSessionId: string): boolean {
    return (
      this.inAutoDispatch.has(parentSessionId) ||
      this.sessions.isDispatching?.(parentSessionId) === true ||
      this.sessions.automatedPromptBlockingStatus(parentSessionId) !== null
    );
  }

  private hasUndismissedPending(parentSessionId: string, pending = this.listPendingTasks(parentSessionId)): boolean {
    if (pending.length === 0) return false;
    if (this.settings.getSettings().xagent.defaultReturnMode !== 'ask') return true;
    const dismissed = this.askDismissedTaskIds.get(parentSessionId);
    return !dismissed || pending.some((t) => !dismissed.has(t.id));
  }

  setComposerPresence(parentSessionId: string, active: boolean, now = Date.now()): void {
    this.presence.set(parentSessionId, { sessionId: parentSessionId, active, updatedAt: now });
    if (
      !active &&
      !this.timers.has(parentSessionId) &&
      !this.inAutoDispatch.has(parentSessionId) &&
      !this.isAutoSchedulingSuppressed(parentSessionId) &&
      this.hasUndismissedPending(parentSessionId)
    ) {
      this.schedule(parentSessionId);
    }
  }

  /** 是否仍有待触发或正在派发的自动回传（供 SessionManager 延后完成通知与未读）。 */
  hasPendingAutoReturn(parentSessionId: string): boolean {
    if (this.disposed) return false;
    if (this.inAutoDispatch.has(parentSessionId)) return true;
    if (this.settings.getSettings().xagent.defaultReturnMode !== 'always') return false;
    if (this.isAutoReturnLimitReached(parentSessionId)) return false;
    if (!this.isParentAlive(parentSessionId)) return false;
    if (this.isAutoRetryExhausted(parentSessionId)) return false;
    if (this.timers.has(parentSessionId)) return true;
    return this.listPendingTasks(parentSessionId).length > 0;
  }

  /** 当前需用户手动确认回传的终态任务数（含 ask 模式与 always 触顶/重试耗尽降级态，供双端水合与重连恢复）。 */
  countPendingManualReturns(parentSessionId: string): number {
    if (this.disposed || !this.isParentAlive(parentSessionId)) return 0;
    const mode = this.settings.getSettings().xagent.defaultReturnMode;
    if (mode === 'off') return 0;
    const pending = this.listPendingTasks(parentSessionId);
    if (pending.length === 0) {
      this.askPromptActive.delete(parentSessionId);
      this.askDismissedTaskIds.delete(parentSessionId);
      return 0;
    }
    if (this.askPromptActive.has(parentSessionId)) return pending.length;
    if (mode !== 'ask') return 0;
    const dismissed = this.askDismissedTaskIds.get(parentSessionId);
    if (dismissed && pending.every((t) => dismissed.has(t.id))) return 0;
    return pending.length;
  }

  /** 用户向父会话发起新一轮交互时复位单轮自动回传次数锁，并权威清空残留 ask 横幅。 */
  notifyParentUserTurn(parentSessionId: string): void {
    this.roundGen.set(parentSessionId, ++this.nextRoundGen);
    this.autoReturnCounts.delete(parentSessionId);
    this.autoRetryCounts.delete(parentSessionId);
    const pending = this.listPendingTasks(parentSessionId);
    const isAskMode = this.settings.getSettings().xagent.defaultReturnMode === 'ask';
    if (isAskMode && pending.length > 0) {
      this.askDismissedTaskIds.set(parentSessionId, new Set(pending.map((t) => t.id)));
      if (this.clearTimerOnly(parentSessionId)) {
        xlog('info', 'return.skipped', { parentSessionId, reason: 'no_pending', pendingCount: 0 });
      }
    } else {
      this.askDismissedTaskIds.delete(parentSessionId);
    }
    this.emitAskReturnReady(parentSessionId, [], { force: isAskMode && pending.length > 0 });
  }

  /** 父会话回合退出忙碌态时补探是否还有待合并回传的结果；若先前因父忙退避至长定时，立即改回常规防抖以免空闲干等。 */
  onParentTurnIdle(parentSessionId: string): void {
    const wasBusyBackedOff = this.parentBusyDeferCounts.delete(parentSessionId);
    const hasOpenTimer = this.timers.has(parentSessionId);
    if (this.disposed || this.inAutoDispatch.has(parentSessionId)) return;
    if (hasOpenTimer && !wasBusyBackedOff) return;
    if (this.settings.getSettings().xagent.defaultReturnMode === 'off') return;
    if (!hasOpenTimer && this.isAutoSchedulingSuppressed(parentSessionId)) return;
    if (this.hasUndismissedPending(parentSessionId)) {
      this.schedule(parentSessionId);
    }
  }

  schedule(parentSessionId: string): void {
    if (this.disposed || !this.isParentAlive(parentSessionId)) return;
    const pending = this.listPendingTasks(parentSessionId);
    if (pending.length === 0) return;

    this.parentBusyDeferCounts.delete(parentSessionId);
    this.clearTimerOnly(parentSessionId);
    xlog('info', 'return.scheduled', { parentSessionId, pendingCount: pending.length });
    this.armTimer(parentSessionId, this.debounceMs);
  }

  /** 当同步 tool receipt（如 agent_wait / agent_cancel）确认已无未消隐待回传任务时收口残留定时器与 ask 横幅。 */
  clearPendingIfEmpty(parentSessionId: string): void {
    if (this.hasUndismissedPending(parentSessionId)) return;
    this.parentBusyDeferCounts.delete(parentSessionId);
    const hadTimer = this.clearTimerOnly(parentSessionId);
    if (hadTimer) {
      xlog('info', 'return.skipped', { parentSessionId, reason: 'no_pending', pendingCount: 0 });
    }
    this.emitAskReturnReady(parentSessionId, [], {
      force:
        this.settings.getSettings().xagent.defaultReturnMode === 'ask' &&
        this.listPendingTasks(parentSessionId).length === 0,
    });
  }

  async dispatchPending(parentSessionId: string): Promise<{ dispatched: boolean; count: number; reason?: string }> {
    const pending = this.listPendingTasks(parentSessionId);
    if (this.inAutoDispatch.has(parentSessionId)) {
      return { dispatched: false, count: pending.length, reason: 'already_dispatching' };
    }
    const hadTimer = this.clearTimerOnly(parentSessionId);
    if (pending.length === 0) {
      if (hadTimer) {
        xlog('info', 'return.skipped', { parentSessionId, reason: 'no_pending', pendingCount: 0 });
      }
      this.emitAskReturnReady(parentSessionId, [], {
        force: this.settings.getSettings().xagent.defaultReturnMode === 'ask',
      });
      return { dispatched: false, count: 0, reason: 'no_pending' };
    }
    const result = await this.executeDispatch(parentSessionId, pending, 'manual');
    if (!result.dispatched && hadTimer) {
      xlog('info', 'return.skipped', {
        parentSessionId,
        reason: result.reason ?? 'manual_dispatch_failed',
        pendingCount: pending.length,
      });
      if (
        !this.disposed &&
        this.settings.getSettings().xagent.defaultReturnMode === 'always' &&
        !this.isAutoSchedulingSuppressed(parentSessionId) &&
        !this.timers.has(parentSessionId) &&
        this.listPendingTasks(parentSessionId).length > 0
      ) {
        this.schedule(parentSessionId);
      }
    }
    return result;
  }

  clearParent(parentSessionId: string, reason = 'parent_closed'): void {
    const hadTimer = this.clearTimerOnly(parentSessionId);
    if (hadTimer) {
      xlog('info', 'return.skipped', { parentSessionId, reason });
    }
    const forceAsk =
      this.settings.getSettings().xagent.defaultReturnMode === 'ask' &&
      this.listPendingTasks(parentSessionId).length > 0;
    this.presence.delete(parentSessionId);
    this.autoReturnCounts.delete(parentSessionId);
    this.roundGen.delete(parentSessionId);
    this.autoRetryCounts.delete(parentSessionId);
    this.askDismissedTaskIds.delete(parentSessionId);
    this.parentBusyDeferCounts.delete(parentSessionId);
    this.emitAskReturnReady(parentSessionId, [], { force: forceAsk });
  }

  dispose(): void {
    this.disposed = true;
    for (const [parentSessionId, timer] of this.timers.entries()) {
      clearTimeout(timer);
      xlog('info', 'return.skipped', { parentSessionId, reason: 'disposed' });
    }
    this.timers.clear();
    this.presence.clear();
    this.autoReturnCounts.clear();
    this.roundGen.clear();
    this.autoRetryCounts.clear();
    this.askPromptActive.clear();
    this.askDismissedTaskIds.clear();
    this.parentBusyDeferCounts.clear();
  }

  private armTimer(parentSessionId: string, delayMs: number): void {
    this.clearTimerOnly(parentSessionId);
    const timer = setTimeout(() => {
      if (this.timers.get(parentSessionId) === timer) {
        this.timers.delete(parentSessionId);
      }
      void this.evaluateAndDispatch(parentSessionId);
    }, delayMs);
    timer.unref?.();
    this.timers.set(parentSessionId, timer);
  }

  private clearTimerOnly(parentSessionId: string): boolean {
    const existing = this.timers.get(parentSessionId);
    if (!existing) return false;
    clearTimeout(existing);
    this.timers.delete(parentSessionId);
    return true;
  }

  private listPendingTasks(parentSessionId: string): XAgentTaskRecord[] {
    return this.store
      .listByParent(parentSessionId)
      .filter((t) => isXAgentTerminalStatus(t.status) && !t.returnedToParent && t.closeReason !== 'parent_closed');
  }

  private async evaluateAndDispatch(parentSessionId: string): Promise<void> {
    if (this.disposed) {
      xlog('info', 'return.skipped', { parentSessionId, reason: 'disposed' });
      return;
    }

    const pending = this.listPendingTasks(parentSessionId);
    const hasParent = this.sessions.hasSession(parentSessionId);
    if (hasParent && this.isParentArchived(parentSessionId)) {
      xlog('info', 'return.skipped', { parentSessionId, reason: 'parent_archived', pendingCount: pending.length });
      this.clearParent(parentSessionId, 'parent_archived');
      return;
    }
    const handovering = hasParent && this.isParentHandovering(parentSessionId);
    const rawParentStatus = hasParent ? (this.sessions.statusOf(parentSessionId) ?? 'idle') : 'closed';
    const rawStatus = rawParentStatus === 'closed' && handovering ? 'running' : rawParentStatus;
    if (handovering) this.watchParentRecovery(parentSessionId);
    const xagentSettings = this.settings.getSettings().xagent;

    let decision = evaluateReturnPolicy({
      returnMode: xagentSettings.defaultReturnMode,
      parentStatus: rawStatus,
      composerPresence: this.presence.get(parentSessionId),
      pendingCount: pending.length,
      autoReturnCountThisRound: this.autoReturnCounts.get(parentSessionId) ?? 0,
      maxAutoReturnsPerRound: this.maxAutoReturnsPerRound,
      now: Date.now(),
    });

    if (
      ((decision.action === 'dispatch' && decision.mode === 'auto') ||
        (decision.action === 'skip' && decision.reason === 'already_returned_this_round')) &&
      this.isParentBusy(parentSessionId)
    ) {
      decision = { action: 'defer', reason: 'parent_busy', delayMs: this.debounceMs };
    }

    if (decision.action === 'dispatch' && decision.mode === 'auto' && this.isAutoRetryExhausted(parentSessionId)) {
      xlog('info', 'return.skipped', {
        parentSessionId,
        reason: 'retry_exhausted',
        pendingCount: pending.length,
      });
      if (pending.length > 0 && this.isParentAlive(parentSessionId)) {
        this.emitAskReturnReady(parentSessionId, pending);
      }
      return;
    }

    if (decision.action === 'skip') {
      const hitLimit = decision.reason === 'already_returned_this_round';
      xlog('info', 'return.skipped', {
        parentSessionId,
        reason: decision.reason,
        pendingCount: pending.length,
        ...(hitLimit
          ? {
              autoReturnCount: this.autoReturnCounts.get(parentSessionId) ?? 0,
              maxAutoReturnsPerRound: this.maxAutoReturnsPerRound,
            }
          : {}),
      });
      if (hitLimit && pending.length > 0 && this.isParentAlive(parentSessionId)) {
        this.emitAskReturnReady(parentSessionId, pending);
      }
      return;
    }

    if (decision.action === 'defer') {
      this.deferSchedule(parentSessionId, decision.reason, decision.delayMs, pending.length);
      return;
    }

    if (decision.mode === 'prompt_user') {
      this.parentBusyDeferCounts.delete(parentSessionId);
      if (!this.hasUndismissedPending(parentSessionId, pending)) {
        xlog('info', 'return.skipped', { parentSessionId, reason: 'no_pending', pendingCount: 0 });
        return;
      }
      xlog('info', 'return.dispatched', {
        parentSessionId,
        mode: 'ask',
        taskCount: pending.length,
      });
      this.emitAskReturnReady(parentSessionId, pending);
      return;
    }

    await this.executeDispatch(parentSessionId, pending, 'auto');
  }

  /** 父忙让行采用 3s→6s→12s→24s→30s 上限退避（严守 <60s I10 闭合窗），消除长回合期每 3s 刷屏。 */
  private deferSchedule(
    parentSessionId: string,
    reason: 'parent_busy' | 'user_typing',
    baseDelayMs: number,
    pendingCount: number,
  ): void {
    let delay: number;
    if (reason === 'parent_busy') {
      const attempt = this.parentBusyDeferCounts.get(parentSessionId) ?? 0;
      this.parentBusyDeferCounts.set(parentSessionId, attempt + 1);
      const maxBusyDelay = Math.max(this.debounceMs, Math.min(30_000, this.debounceMs * 10));
      delay = Math.min(maxBusyDelay, this.debounceMs * (1 << Math.min(attempt, 4)));
    } else {
      this.parentBusyDeferCounts.delete(parentSessionId);
      delay = Math.min(baseDelayMs, this.debounceMs);
    }
    xlog('debug', 'return.deferred', {
      parentSessionId,
      reason,
      delayMs: delay,
      pendingCount,
    });
    xlog('info', 'return.scheduled', { parentSessionId, pendingCount });
    this.armTimer(parentSessionId, delay);
  }

  private async executeDispatch(
    parentSessionId: string,
    pending: readonly XAgentTaskRecord[],
    trigger: 'auto' | 'manual',
  ): Promise<{ dispatched: boolean; count: number; reason?: string }> {
    const promptText = formatMergedReturnPrompt(
      pending.map((t) => ({
        taskId: t.id,
        engine: t.engine,
        modelId: t.resolvedModel ?? t.modelId,
        role: t.role,
        status: t.status,
        elapsedMs: Math.max(0, (t.endedAt ?? Date.now()) - t.startedAt),
        resultSummary: t.resultSummary,
        error: t.error,
      })),
    );
    if (!promptText) {
      if (trigger === 'auto') {
        xlog('info', 'return.skipped', { parentSessionId, reason: 'empty_prompt', pendingCount: 0 });
      }
      return { dispatched: false, count: 0, reason: 'empty_prompt' };
    }

    if (!this.isParentAlive(parentSessionId)) {
      const reason = this.disposed
        ? 'disposed'
        : this.isParentArchived(parentSessionId)
          ? 'parent_archived'
          : 'parent_closed';
      if (trigger === 'auto') {
        xlog('info', 'return.skipped', { parentSessionId, reason, pendingCount: pending.length });
      }
      return { dispatched: false, count: pending.length, reason };
    }

    if (this.inAutoDispatch.has(parentSessionId)) {
      if (trigger === 'auto') {
        this.deferSchedule(parentSessionId, 'parent_busy', this.debounceMs, pending.length);
      }
      return { dispatched: false, count: pending.length, reason: 'already_dispatching' };
    }

    const parentBusyNow =
      this.sessions.isDispatching?.(parentSessionId) === true ||
      this.sessions.automatedPromptBlockingStatus(parentSessionId) !== null;
    if (parentBusyNow) {
      if (trigger === 'auto') {
        this.deferSchedule(parentSessionId, 'parent_busy', this.debounceMs, pending.length);
      }
      return { dispatched: false, count: pending.length, reason: 'parent_busy' };
    }

    this.parentBusyDeferCounts.delete(parentSessionId);

    let dispatchGen = this.roundGen.get(parentSessionId);
    if (dispatchGen === undefined) {
      dispatchGen = ++this.nextRoundGen;
      this.roundGen.set(parentSessionId, dispatchGen);
    }
    const dispatchedIds = pending.map((t) => t.id);
    const prevRetryCount = this.autoRetryCounts.get(parentSessionId) ?? 0;
    const prevAutoReturnCount = this.autoReturnCounts.get(parentSessionId) ?? 0;

    if (trigger === 'auto') {
      this.autoReturnCounts.set(parentSessionId, prevAutoReturnCount + 1);
    }

    this.inAutoDispatch.add(parentSessionId);
    let failureReason: string | undefined;
    let ackSettled = false;
    let preAckFailed = false;
    let earlyPostAckFailure: string | undefined;
    let postAckHandled = false;
    try {
      const res = await this.sessions.prompt(
        parentSessionId,
        promptText,
        undefined,
        undefined,
        'auto',
        'dispatch',
        ({ reason, turnStarted }) => {
          if (turnStarted || preAckFailed || postAckHandled) return;
          postAckHandled = true;
          if (!ackSettled) {
            // adapter.prompt 同步抛错或立拒时，onPostAckError 往往早于 await 恢复执行；
            // 暂存原因交由下方失败分支统一处理，避免恢复后把任务覆写成 returnedToParent=true。
            earlyPostAckFailure = reason;
            return;
          }
          this.handlePostAckDispatchFailure(
            parentSessionId,
            dispatchedIds,
            trigger,
            dispatchGen,
            reason,
            prevRetryCount,
            prevAutoReturnCount,
          );
        },
      );
      ackSettled = true;
      if (earlyPostAckFailure !== undefined) {
        failureReason = earlyPostAckFailure;
      } else if (res && typeof res === 'object' && res.delivered === false) {
        failureReason = res.reason ?? 'not_delivered';
      } else {
        if (trigger === 'manual') {
          this.autoReturnCounts.delete(parentSessionId);
        }
        this.autoRetryCounts.delete(parentSessionId);
        for (const task of pending) {
          this.store.update(task.id, { returnedToParent: true });
        }
        xlog('info', 'return.dispatched', {
          parentSessionId,
          mode: trigger,
          taskCount: pending.length,
        });
        const remaining = this.listPendingTasks(parentSessionId);
        const isAskMode = this.settings.getSettings().xagent.defaultReturnMode === 'ask';
        if (remaining.length === 0 || !isAskMode) {
          this.emitAskReturnReady(parentSessionId, [], {
            force: trigger === 'manual' || isAskMode,
          });
        } else {
          this.emitAskReturnReady(parentSessionId, remaining);
        }
        this.notifyParentTasks(parentSessionId);
        return { dispatched: true, count: pending.length };
      }
    } catch (err) {
      preAckFailed = true;
      failureReason = err instanceof Error ? err.message : String(err);
    } finally {
      this.inAutoDispatch.delete(parentSessionId);
    }

    this.handleDispatchFailure(parentSessionId, pending, trigger, dispatchGen, failureReason);
    return { dispatched: false, count: pending.length, reason: failureReason };
  }

  private handlePostAckDispatchFailure(
    parentSessionId: string,
    taskIds: readonly string[],
    trigger: 'auto' | 'manual',
    dispatchGen: number,
    reason: string,
    prevRetryCount: number,
    prevAutoReturnCount: number,
  ): void {
    if (this.disposed || !this.isParentAlive(parentSessionId)) return;
    const sameRound = this.roundGen.get(parentSessionId) === dispatchGen;
    if (sameRound) {
      // ack 阶段已提前清零重试/触顶计数；若异步 pre-turn 失败回滚，必须对称恢复派发前快照，
      // 防止 auto 永远以 attempt=1 陷入 3s 无限重试，或 manual 失败意外解开触顶锁 / 重试耗尽态。
      if (prevRetryCount > (this.autoRetryCounts.get(parentSessionId) ?? 0)) {
        this.autoRetryCounts.set(parentSessionId, prevRetryCount);
      }
      if (trigger === 'manual' && prevAutoReturnCount > (this.autoReturnCounts.get(parentSessionId) ?? 0)) {
        this.autoReturnCounts.set(parentSessionId, prevAutoReturnCount);
      }
    }
    const rolledBack: XAgentTaskRecord[] = [];
    for (const id of taskIds) {
      const cur = this.store.get(id);
      if (!cur || !isXAgentTerminalStatus(cur.status) || cur.closeReason === 'parent_closed') continue;
      const updated = this.store.update(id, { returnedToParent: undefined });
      if (updated) rolledBack.push(updated);
    }
    if (rolledBack.length === 0) return;
    this.notifyParentTasks(parentSessionId);
    this.handleDispatchFailure(parentSessionId, rolledBack, trigger, dispatchGen, reason);
  }

  private handleDispatchFailure(
    parentSessionId: string,
    pending: readonly XAgentTaskRecord[],
    trigger: 'auto' | 'manual',
    dispatchGen: number,
    failureReason: string | undefined,
  ): void {
    if (trigger !== 'auto') {
      const mode = this.settings.getSettings().xagent.defaultReturnMode;
      const allPending = this.listPendingTasks(parentSessionId);
      if (this.isAutoSchedulingSuppressed(parentSessionId) && this.clearTimerOnly(parentSessionId)) {
        const skipReason =
          mode === 'off'
            ? 'mode_off'
            : this.isAutoReturnLimitReached(parentSessionId)
              ? 'already_returned_this_round'
              : 'retry_exhausted';
        xlog('info', 'return.skipped', {
          parentSessionId,
          reason: skipReason,
          pendingCount: allPending.length,
        });
      }
      if (mode !== 'off' && this.isParentAlive(parentSessionId) && allPending.length > 0) {
        this.emitAskReturnReady(parentSessionId, allPending);
      } else if (mode === 'off') {
        this.emitAskReturnReady(parentSessionId, []);
      }
      return;
    }

    const sameRound = this.roundGen.get(parentSessionId) === dispatchGen;
    if (sameRound) {
      const cur = this.autoReturnCounts.get(parentSessionId) ?? 0;
      if (cur <= 1) this.autoReturnCounts.delete(parentSessionId);
      else this.autoReturnCounts.set(parentSessionId, cur - 1);
    }

    if (!this.isParentAlive(parentSessionId)) {
      this.clearTimerOnly(parentSessionId);
      const reason = this.disposed
        ? 'disposed'
        : this.isParentArchived(parentSessionId)
          ? 'parent_archived'
          : 'parent_closed';
      xlog('info', 'return.skipped', { parentSessionId, reason, pendingCount: pending.length });
      return;
    }

    if (!sameRound) {
      // 派发期间用户已开启新一轮：不污染新轮次重试计数，交由新轮次自然排期。
      if (
        !this.timers.has(parentSessionId) &&
        !this.isAutoSchedulingSuppressed(parentSessionId) &&
        this.listPendingTasks(parentSessionId).length > 0
      ) {
        this.schedule(parentSessionId);
      } else if (!this.timers.has(parentSessionId)) {
        xlog('info', 'return.skipped', { parentSessionId, reason: 'round_reset', pendingCount: pending.length });
      }
      return;
    }

    const attempt = (this.autoRetryCounts.get(parentSessionId) ?? 0) + 1;
    this.autoRetryCounts.set(parentSessionId, attempt);
    if (attempt <= MAX_AUTO_RETURN_RETRIES) {
      const delay = Math.max(1, this.debounceMs * 2 ** (attempt - 1));
      xlog('info', 'return.scheduled', { parentSessionId, pendingCount: pending.length, retry: attempt, delayMs: delay });
      this.armTimer(parentSessionId, delay);
    } else {
      this.clearTimerOnly(parentSessionId);
      const allPending = this.listPendingTasks(parentSessionId);
      xlog('warn', 'return.dispatch_exhausted', { parentSessionId, attempts: attempt, reason: failureReason });
      if (this.settings.getSettings().xagent.defaultReturnMode !== 'off' && allPending.length > 0) {
        this.emitAskReturnReady(parentSessionId, allPending);
      }
    }
  }

  private readonly watchedRecoveries = new WeakSet<Promise<unknown>>();

  private isParentHandovering(parentSessionId: string): boolean {
    return this.sessions.pendingAccountRecovery(parentSessionId) !== undefined;
  }

  private watchParentRecovery(parentSessionId: string): void {
    const recovery = this.sessions.pendingAccountRecovery(parentSessionId);
    if (!recovery || this.watchedRecoveries.has(recovery)) return;
    this.watchedRecoveries.add(recovery);
    void recovery
      .catch(() => {})
      .finally(() => {
        if (!this.disposed) this.onParentTurnIdle(parentSessionId);
      });
  }

  private emitAskReturnReady(
    parentSessionId: string,
    tasks: readonly XAgentTaskRecord[],
    opts?: { force?: boolean },
  ): void {
    if (tasks.length === 0) {
      const wasActive = this.askPromptActive.delete(parentSessionId);
      if (!wasActive && !opts?.force) return;
      try {
        this.notify?.onAskReturnReady?.(parentSessionId, []);
      } catch {
        // 投影通知异常不得阻断调度状态机（契约 643）
      }
      return;
    }
    this.askDismissedTaskIds.delete(parentSessionId);
    this.askPromptActive.add(parentSessionId);
    try {
      this.notify?.onAskReturnReady?.(
        parentSessionId,
        tasks.map((t) => this.projectTask(t)),
      );
    } catch {
      // 投影通知异常不得阻断调度状态机（契约 643）
    }
  }

  private notifyParentTasks(parentSessionId: string): void {
    if (!this.notify?.onTasksChanged) return;
    try {
      const views = this.store.listByParent(parentSessionId).map((t) => this.projectTask(t));
      this.notify.onTasksChanged(parentSessionId, views);
    } catch {
      // 投影通知异常不得伪装成回传投递失败或触发重复重试（契约 643）
    }
  }
}
