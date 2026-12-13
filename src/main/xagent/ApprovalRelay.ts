/**
 * ApprovalRelay — 将子会话的 `permission.request` 映射转发至父会话 UI 并回写子会话（K4）。
 *
 * 复合 requestId 格式：`xagent:<taskId>:<childReqId>`，由 SessionManager 的 PermissionRouter
 * 前缀 `'xagent:'` 路由至此。绝不把子代理自动放权；子任务终态或取消时自动注销并回收父会话卡片（I5）。
 */

import { cutText } from '@shared/text';
import { engineDisplayLabel, type EngineEvent } from '@shared/types';
import { isXAgentTerminalStatus } from '@shared/xagentStateMachine';
import type { XAgentSessionPort } from './ports';
import type { XAgentTaskStore } from './XAgentTaskStore';
import { buildHostBackgroundEvent } from './projections';
import { xlog } from './xlog';

type PermissionRequestEvent = Extract<EngineEvent, { type: 'permission.request' }>;

interface RelayedApprovalEntry {
  compositeRequestId: string;
  taskId: string;
  parentSessionId: string;
  childSessionId: string;
  childReqId: string;
  title: string;
  summary?: string;
  timer?: NodeJS.Timeout;
}

const APPROVAL_RELAY_TIMEOUT_MS = 15 * 60_000;

export class ApprovalRelay {
  private readonly pending = new Map<string, RelayedApprovalEntry>();

  constructor(
    private readonly sessions: XAgentSessionPort,
    private readonly store: XAgentTaskStore,
    private readonly onTaskUpdated: (taskId: string) => void,
    private readonly approvalTimeoutMs = APPROVAL_RELAY_TIMEOUT_MS,
  ) {}

  makeCompositeId(taskId: string, childReqId: string): string {
    return `xagent:${taskId}:${childReqId}`;
  }

  relay(taskId: string, childSessionId: string, event: PermissionRequestEvent): void {
    const task = this.store.get(taskId);
    if (!task || isXAgentTerminalStatus(task.status)) return;

    const compositeId = this.makeCompositeId(taskId, event.requestId);
    if (this.pending.has(compositeId)) return;

    const engineTitle = engineDisplayLabel(task.engine, { short: true });
    const title = `[${engineTitle}${task.role ? ` · ${task.role}` : ''}] ${event.title}`;

    const summary = event.body ? cutText(event.body, 120) : undefined;
    const entry: RelayedApprovalEntry = {
      compositeRequestId: compositeId,
      taskId,
      parentSessionId: task.parentSessionId,
      childSessionId,
      childReqId: event.requestId,
      title,
      ...(summary ? { summary } : {}),
    };
    entry.timer = setTimeout(() => {
      this.resolveInternal(compositeId, 'cancel', undefined, 'timeout');
    }, this.approvalTimeoutMs);
    entry.timer.unref?.();

    this.pending.set(compositeId, entry);

    const updated = this.store.update(taskId, {
      status: 'awaiting_approval',
      pendingApproval: {
        requestId: compositeId,
        childReqId: event.requestId,
        title,
        ...(summary ? { summary } : {}),
      },
    });
    if (updated) {
      this.sessions.injectHostEvent(task.parentSessionId, buildHostBackgroundEvent(updated));
    }
    this.onTaskUpdated(taskId);

    const injected = this.sessions.injectHostEvent(task.parentSessionId, {
      ...event,
      requestId: compositeId,
      title,
      persistence: 'session',
    });
    if (!injected && this.sessions.hasSession(task.parentSessionId)) {
      xlog('warn', 'approval.relay_inject_failed', {
        taskId,
        parentSessionId: task.parentSessionId,
        requestId: compositeId,
      });
    }

    xlog('info', 'approval.relayed', {
      taskId,
      parentSessionId: task.parentSessionId,
      childSessionId,
      requestId: compositeId,
    });
  }

  answer(compositeRequestId: string, optionId?: string | string[], note?: string): boolean {
    if (!this.pending.has(compositeRequestId)) return false;
    this.resolveInternal(compositeRequestId, optionId, note, 'user');
    return true;
  }

  /** 子会话自行发出 permission.resolved 时同步关闭父侧待审批条目。 */
  onChildResolved(taskId: string, childReqId: string): void {
    const compositeId = this.makeCompositeId(taskId, childReqId);
    const entry = this.pending.get(compositeId);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    this.pending.delete(compositeId);
    this.sessions.injectHostEvent(entry.parentSessionId, {
      type: 'permission.resolved',
      requestId: compositeId,
    });
    this.syncTaskApprovalState(taskId, entry.parentSessionId);
    xlog('info', 'approval.resolved', {
      taskId,
      parentSessionId: entry.parentSessionId,
      requestId: compositeId,
      source: 'child',
    });
  }

  cancelForTask(taskId: string, reason = 'task_terminated'): void {
    for (const [key, entry] of [...this.pending.entries()]) {
      if (entry.taskId === taskId) {
        this.resolveInternal(key, 'cancel', undefined, reason);
      }
    }
  }

  private resolveInternal(
    compositeId: string,
    optionId: string | string[] | undefined,
    note: string | undefined,
    source: string,
  ): void {
    const entry = this.pending.get(compositeId);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    this.pending.delete(compositeId);

    try {
      if (this.sessions.hasSession(entry.childSessionId)) {
        this.sessions.answerPermission(entry.childSessionId, entry.childReqId, optionId, note);
      }
    } catch {
      // Child session already exiting
    }

    this.sessions.injectHostEvent(entry.parentSessionId, {
      type: 'permission.resolved',
      requestId: compositeId,
      ...(optionId !== undefined ? { optionId } : {}),
      ...(note !== undefined ? { note } : {}),
    });

    this.syncTaskApprovalState(entry.taskId, entry.parentSessionId);

    xlog('info', 'approval.resolved', {
      taskId: entry.taskId,
      parentSessionId: entry.parentSessionId,
      requestId: compositeId,
      optionId: Array.isArray(optionId) ? optionId.join(',') : optionId ?? 'default',
      source,
    });
  }

  private syncTaskApprovalState(taskId: string, parentSessionId: string): void {
    const cur = this.store.get(taskId);
    if (!cur || isXAgentTerminalStatus(cur.status)) return;
    const nextPending = this.findPendingForTask(taskId);
    if (nextPending) {
      const updated = this.store.update(taskId, {
        status: 'awaiting_approval',
        pendingApproval: {
          requestId: nextPending.compositeRequestId,
          childReqId: nextPending.childReqId,
          title: nextPending.title,
          ...(nextPending.summary ? { summary: nextPending.summary } : {}),
        },
      });
      if (updated) {
        this.sessions.injectHostEvent(parentSessionId, buildHostBackgroundEvent(updated));
      }
      this.onTaskUpdated(taskId);
      return;
    }
    if (cur.status === 'awaiting_approval') {
      const updated = this.store.update(taskId, {
        status: 'running',
        pendingApproval: undefined,
      });
      if (updated) {
        this.sessions.injectHostEvent(parentSessionId, buildHostBackgroundEvent(updated));
      }
      this.onTaskUpdated(taskId);
    }
  }

  private findPendingForTask(taskId: string): RelayedApprovalEntry | undefined {
    for (const entry of this.pending.values()) {
      if (entry.taskId === taskId) return entry;
    }
    return undefined;
  }

  dispose(): void {
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.pending.clear();
  }
}
