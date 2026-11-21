/**
 * ReturnScheduler — 异步子任务终态的 Auto-Return 防抖、让行与合并回传调度器。
 *
 * 规则：
 *   - 3 秒防抖窗口，同一父会话并发完成的多个子任务合并成单次回传 turn；
 *   - 用户正在输入（composer:presence 活跃 <15s）或父会话忙碌（running/awaiting/starting）时让行延迟；
 *   - 支持 `'always' | 'ask' | 'off'` 三档模式；每轮用户交互至多自动唤醒父会话 1 次防死循环。
 */

import { XAGENT_RETURN_DEBOUNCE_MS, type XAgentTaskRecord } from '@shared/xagent';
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
  private readonly autoReturnedThisRound = new Set<string>();
  private readonly inAutoDispatch = new Set<string>();
  private readonly autoRetryCounts = new Map<string, number>();
  private disposed = false;

  constructor(
    private readonly sessions: XAgentSessionPort,
    private readonly store: XAgentTaskStore,
    private readonly settings: XAgentSettingsPort,
    private readonly notify?: XAgentNotifyPort,
    private readonly debounceMs = XAGENT_RETURN_DEBOUNCE_MS,
  ) {}

  setComposerPresence(parentSessionId: string, active: boolean, now = Date.now()): void {
    this.presence.set(parentSessionId, { sessionId: parentSessionId, active, updatedAt: now });
    if (!active && !this.timers.has(parentSessionId) && this.listPendingTasks(parentSessionId).length > 0) {
      this.schedule(parentSessionId);
    }
  }

  /** 是否仍有待触发或正在派发的自动回传（供 SessionManager 延后完成通知与未读）。 */
  hasPendingAutoReturn(parentSessionId: string): boolean {
    if (this.disposed) return false;
    if (this.inAutoDispatch.has(parentSessionId)) return true;
    if (this.settings.getSettings().xagent.defaultReturnMode !== 'always') return false;
    if (this.autoReturnedThisRound.has(parentSessionId)) return false;
    if (!this.sessions.hasSession(parentSessionId)) return false;
    const status = this.sessions.statusOf(parentSessionId);
    if (status === 'closed' && !this.isParentHandovering(parentSessionId)) return false;
    if (this.timers.has(parentSessionId)) return true;
    if ((this.autoRetryCounts.get(parentSessionId) ?? 0) >= MAX_AUTO_RETURN_RETRIES) return false;
    return this.listPendingTasks(parentSessionId).length > 0;
  }

  /** 用户向父会话发起新一轮交互时复位单轮自动回传次数锁。 */
  notifyParentUserTurn(parentSessionId: string): void {
    if (this.inAutoDispatch.has(parentSessionId)) return;
    this.autoReturnedThisRound.delete(parentSessionId);
    this.autoRetryCounts.delete(parentSessionId);
  }

  /** 父会话回合退出忙碌态时补探是否还有待合并回传的结果。 */
  onParentTurnIdle(parentSessionId: string): void {
    if (this.disposed || this.timers.has(parentSessionId)) return;
    if ((this.autoRetryCounts.get(parentSessionId) ?? 0) >= MAX_AUTO_RETURN_RETRIES) return;
    if (this.listPendingTasks(parentSessionId).length > 0) {
      this.schedule(parentSessionId);
    }
  }

  schedule(parentSessionId: string): void {
    if (this.disposed) return;
    const pending = this.listPendingTasks(parentSessionId);
    if (pending.length === 0) return;

    this.clearTimerOnly(parentSessionId);
    xlog('info', 'return.scheduled', { parentSessionId, pendingCount: pending.length });
    this.armTimer(parentSessionId, this.debounceMs);
  }

  async dispatchPending(parentSessionId: string): Promise<{ dispatched: boolean; count: number; reason?: string }> {
    this.clearTimerOnly(parentSessionId);
    const pending = this.listPendingTasks(parentSessionId);
    if (pending.length === 0) {
      return { dispatched: false, count: 0, reason: 'no_pending' };
    }
    return this.executeDispatch(parentSessionId, pending, 'manual');
  }

  clearParent(parentSessionId: string, reason = 'parent_closed'): void {
    const hadTimer = this.clearTimerOnly(parentSessionId);
    if (hadTimer) {
      xlog('info', 'return.skipped', { parentSessionId, reason });
    }
    this.presence.delete(parentSessionId);
    this.autoReturnedThisRound.delete(parentSessionId);
    this.autoRetryCounts.delete(parentSessionId);
  }

  dispose(): void {
    this.disposed = true;
    for (const [parentSessionId, timer] of this.timers.entries()) {
      clearTimeout(timer);
      xlog('info', 'return.skipped', { parentSessionId, reason: 'disposed' });
    }
    this.timers.clear();
    this.presence.clear();
    this.autoReturnedThisRound.clear();
    this.autoRetryCounts.clear();
  }

  private armTimer(parentSessionId: string, delayMs: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(parentSessionId);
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
      alreadyAutoReturnedThisRound: this.autoReturnedThisRound.has(parentSessionId),
      now: Date.now(),
    });

    if (
      decision.action === 'dispatch' &&
      decision.mode === 'auto' &&
      this.sessions.automatedPromptBlockingStatus(parentSessionId) !== null
    ) {
      decision = { action: 'defer', reason: 'parent_busy', delayMs: this.debounceMs };
    }

    if (decision.action === 'skip') {
      xlog('info', 'return.skipped', {
        parentSessionId,
        reason: decision.reason,
        pendingCount: pending.length,
      });
      return;
    }

    if (decision.action === 'defer') {
      xlog('debug', 'return.deferred', {
        parentSessionId,
        reason: decision.reason,
        delayMs: decision.delayMs,
        pendingCount: pending.length,
      });
      const delay = Math.min(decision.delayMs, this.debounceMs);
      xlog('info', 'return.scheduled', { parentSessionId, pendingCount: pending.length });
      this.armTimer(parentSessionId, delay);
      return;
    }

    if (decision.mode === 'prompt_user') {
      xlog('info', 'return.dispatched', {
        parentSessionId,
        mode: 'ask',
        taskCount: pending.length,
      });
      this.notify?.onAskReturnReady?.(
        parentSessionId,
        pending.map((t) => toPublicTaskView(t)),
      );
      return;
    }

    await this.executeDispatch(parentSessionId, pending, 'auto');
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
      return { dispatched: false, count: 0, reason: 'empty_prompt' };
    }

    if (trigger === 'auto') {
      this.autoReturnedThisRound.add(parentSessionId);
    }

    this.inAutoDispatch.add(parentSessionId);
    let failureReason: string | undefined;
    try {
      const res = await this.sessions.prompt(parentSessionId, promptText, undefined, undefined, 'auto');
      if (res && typeof res === 'object' && res.delivered === false) {
        failureReason = res.reason ?? 'not_delivered';
      } else {
        this.autoRetryCounts.delete(parentSessionId);
        for (const task of pending) {
          this.store.update(task.id, { returnedToParent: true });
        }
        xlog('info', 'return.dispatched', {
          parentSessionId,
          mode: trigger,
          taskCount: pending.length,
        });
        this.notifyParentTasks(parentSessionId);
        return { dispatched: true, count: pending.length };
      }
    } catch (err) {
      failureReason = err instanceof Error ? err.message : String(err);
    } finally {
      this.inAutoDispatch.delete(parentSessionId);
    }

    if (trigger === 'auto') {
      this.autoReturnedThisRound.delete(parentSessionId);
      const attempt = (this.autoRetryCounts.get(parentSessionId) ?? 0) + 1;
      this.autoRetryCounts.set(parentSessionId, attempt);
      if (
        attempt <= MAX_AUTO_RETURN_RETRIES &&
        !this.disposed &&
        this.sessions.hasSession(parentSessionId) &&
        (this.sessions.statusOf(parentSessionId) !== 'closed' || this.isParentHandovering(parentSessionId))
      ) {
        const delay = Math.max(1, this.debounceMs * 2 ** (attempt - 1));
        xlog('info', 'return.scheduled', { parentSessionId, pendingCount: pending.length, retry: attempt, delayMs: delay });
        this.armTimer(parentSessionId, delay);
      } else {
        xlog('warn', 'return.dispatch_exhausted', { parentSessionId, attempts: attempt, reason: failureReason });
        this.notify?.onAskReturnReady?.(
          parentSessionId,
          pending.map((t) => toPublicTaskView(t)),
        );
      }
    }
    return { dispatched: false, count: pending.length, reason: failureReason };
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

  private notifyParentTasks(parentSessionId: string): void {
    if (!this.notify?.onTasksChanged) return;
    const views = this.store.listByParent(parentSessionId).map((t) => toPublicTaskView(t));
    this.notify.onTasksChanged(parentSessionId, views);
  }
}
