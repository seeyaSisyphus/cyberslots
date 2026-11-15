/**
 * ChildRunner — 跨引擎子代理会话生命周期执行器。
 *
 * 负责：
 *   1. 创建隔离派生子会话（`derivedKind: 'xagent'`）；
 *   2. 订阅子会话事件：路由审批请求（ApprovalRelay）、更新父会话宿主机后台任务进度；
 *   3. 用共享 `settleEngineTurn` 判定回合真正交卷（含空转帧延长与 bg drain 兜底）；
 *   4. 单任务绝对超时守护（taskTimeoutMin）；
 *   5. 终态即时释放子会话运行时与派生记录（`child.released` 满足 I8 5 分钟 SLA）。
 */

import { cutText } from '@shared/text';
import type { EngineEvent } from '@shared/types';
import { XAGENT_RESULT_MAX_CHARS, type XAgentAccess, type XAgentTaskRecord } from '@shared/xagent';
import { isXAgentTerminalStatus, mapTurnStopReasonToXAgentStatus, transitionXAgentStatus } from '@shared/xagentStateMachine';
import { settleEngineTurn, type TurnSettleResult } from '../infra/turnSettle';
import type { ApprovalRelay } from './ApprovalRelay';
import type { XAgentSessionPort } from './ports';
import { buildHostBackgroundEvent } from './projections';
import type { XAgentTaskStore } from './XAgentTaskStore';
import { xlog } from './xlog';

export interface ChildRunnerSettleOverrides {
  settleMs?: number;
  verifyMs?: number;
  busyMaxWaitMs?: number;
  bgDrainMaxWaitMs?: number;
}

export interface ChildRunnerHooks {
  onTaskChanged: (taskId: string) => void;
  onTaskTerminal: (taskId: string) => void;
  settleOverrides?: ChildRunnerSettleOverrides;
}

interface ActiveChildRun {
  taskId: string;
  parentSessionId: string;
  childSessionId?: string;
  access: XAgentAccess;
  settled: boolean;
  cancelled: boolean;
  parentClosed: boolean;
  released: boolean;
  childDeleted: boolean;
  lastError?: string;
  lastProgressPushAt: number;
  lastActivityNotifyAt?: number;
  unsubEvents?: () => void;
  unsubSettle?: () => void;
  timeoutTimer?: NodeJS.Timeout;
  releasePromise?: Promise<void>;
}

const PROGRESS_THROTTLE_MS = 1_200;
const ACTIVITY_NOTIFY_THROTTLE_MS = 3_000;

export class ChildRunner {
  private readonly runs = new Map<string, ActiveChildRun>();

  constructor(
    private readonly sessions: XAgentSessionPort,
    private readonly store: XAgentTaskStore,
    private readonly approvals: ApprovalRelay,
    private readonly hooks: ChildRunnerHooks,
  ) {}

  hasActive(taskId: string): boolean {
    const run = this.runs.get(taskId);
    return !!run && !run.settled;
  }

  async start(
    task: XAgentTaskRecord,
    initialPrompt: string,
    attachments: string[] | undefined,
    timeoutMin: number,
  ): Promise<void> {
    const parentMeta = this.sessions.metaOf(task.parentSessionId);
    if (!parentMeta) {
      await this.failBeforeChildCreated(task.id, 'Parent session not found');
      return;
    }

    const run: ActiveChildRun = {
      taskId: task.id,
      parentSessionId: task.parentSessionId,
      access: task.access,
      settled: false,
      cancelled: false,
      parentClosed: false,
      released: false,
      childDeleted: false,
      lastProgressPushAt: 0,
    };
    this.runs.set(task.id, run);
    this.armTimeout(run, timeoutMin);

    let childMeta;
    try {
      const roleTag = task.role ? ` (${task.role})` : '';
      childMeta = await this.sessions.createDerivedSession({
        engine: task.engine,
        cwd: parentMeta.cwd,
        workspaceId: parentMeta.workspaceId,
        modelId: task.modelId,
        effort: task.effort,
        agentPreset: task.agentPreset,
        permissionMode: task.permissionMode,
        planMode: false,
        worktree: task.access === 'worktree',
        title: `Subagent${roleTag}`,
        parentSessionId: task.parentSessionId,
        derivedKind: 'xagent',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.failBeforeChildCreated(task.id, msg, run);
      return;
    }

    run.childSessionId = childMeta.id;
    xlog('info', 'child.created', {
      taskId: task.id,
      parentSessionId: task.parentSessionId,
      childSessionId: childMeta.id,
      engine: task.engine,
      worktree: task.access === 'worktree',
    });

    const worktreePath = childMeta.worktree?.entries?.[0]?.path;
    const cur = this.store.get(task.id);
    if (run.cancelled || run.settled || !cur || isXAgentTerminalStatus(cur.status) || !this.sessions.hasSession(task.parentSessionId)) {
      this.store.update(task.id, {
        childSessionId: childMeta.id,
        worktreePath,
      });
      await this.releaseRun(run, run.parentClosed ? 'parent_closed' : 'cancelled_during_spawn');
      return;
    }

    const runningTask = this.store.update(task.id, {
      childSessionId: childMeta.id,
      worktreePath,
      status: transitionXAgentStatus(cur.status, 'running'),
    });
    if (runningTask) {
      this.sessions.injectHostEvent(task.parentSessionId, buildHostBackgroundEvent(runningTask, { lastEvent: 'running' }));
    }
    this.hooks.onTaskChanged(task.id);

    this.attachChildSubscriptions(run, childMeta.id, timeoutMin);

    xlog('info', 'child.prompted', {
      taskId: task.id,
      parentSessionId: task.parentSessionId,
      childSessionId: childMeta.id,
      kind: 'initial',
    });

    try {
      const res = await this.sessions.prompt(childMeta.id, initialPrompt, attachments, task.effort, 'auto');
      if (!run.settled && res && typeof res === 'object' && res.delivered === false) {
        await this.finishTerminal(run, {
          status: 'failed',
          closeReason: 'failed',
          error: res.reason ?? 'Child session prompt was not delivered',
        });
      }
    } catch (err) {
      if (!run.settled) {
        await this.finishTerminal(run, {
          status: 'failed',
          closeReason: 'failed',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  async sendFollowUp(
    taskId: string,
    message: string,
    attachments?: string[],
  ): Promise<{ ok: boolean; steered?: boolean; error?: string }> {
    const run = this.runs.get(taskId);
    const task = this.store.get(taskId);
    if (!run || run.settled || !task || isXAgentTerminalStatus(task.status) || !task.childSessionId) {
      return { ok: false, error: 'Task is not running' };
    }
    xlog('info', 'child.prompted', {
      taskId,
      parentSessionId: task.parentSessionId,
      childSessionId: task.childSessionId,
      kind: 'followup',
    });
    try {
      const steered = await this.sessions.steer(task.childSessionId, message, attachments);
      if (steered) {
        this.store.touchActivity(taskId);
        this.hooks.onTaskChanged(taskId);
        return { ok: true, steered: true };
      }

      const st = this.sessions.statusOf(task.childSessionId);
      if (st === 'idle') {
        const res = await this.sessions.prompt(task.childSessionId, message, attachments, task.effort, 'auto');
        if (res && typeof res === 'object' && res.delivered === false) {
          return { ok: false, error: res.reason ?? 'Child session declined prompt' };
        }
        this.store.touchActivity(taskId);
        this.hooks.onTaskChanged(taskId);
        return { ok: true, steered: false };
      }
      return { ok: false, error: 'Child engine does not support mid-turn steer while busy' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async cancel(taskId: string, opts?: { parentClosed?: boolean; reason?: string }): Promise<void> {
    const run = this.runs.get(taskId);
    const task = this.store.get(taskId);
    if (!task) return;
    if (run) {
      run.cancelled = true;
      if (opts?.parentClosed) run.parentClosed = true;
    }
    if (isXAgentTerminalStatus(task.status)) {
      if (run) await this.releaseRun(run, opts?.reason ?? 'already_terminal');
      return;
    }

    const closeReason = opts?.parentClosed ? 'parent_closed' : 'cancelled';
    const targetRun: ActiveChildRun = run ?? {
      taskId,
      parentSessionId: task.parentSessionId,
      childSessionId: task.childSessionId,
      access: task.access,
      settled: false,
      cancelled: true,
      parentClosed: !!opts?.parentClosed,
      released: false,
      childDeleted: false,
      lastProgressPushAt: 0,
    };
    this.runs.set(taskId, targetRun);

    xlog('info', 'task.cancelled', {
      taskId,
      parentSessionId: task.parentSessionId,
      reason: opts?.reason ?? closeReason,
    });

    await this.finishTerminal(targetRun, {
      status: 'cancelled',
      closeReason,
      skipTerminalXlog: true,
    });

    if (task.childSessionId && this.sessions.hasSession(task.childSessionId)) {
      void this.sessions.cancel(task.childSessionId).catch(() => undefined);
    }
  }

  private attachChildSubscriptions(run: ActiveChildRun, childSessionId: string, timeoutMin: number): void {
    run.unsubEvents = this.sessions.subscribe(childSessionId, (event: EngineEvent) => {
      if (run.settled) return;
      if (event.type === 'turn.started') {
        // 切号重跑新回合时清掉上一槽位残留的错误，避免后续状态失败沿用过期配额文案。
        run.lastError = undefined;
      }
      if (event.type === 'permission.request') {
        this.approvals.relay(run.taskId, childSessionId, event);
        return;
      }
      if (event.type === 'permission.resolved') {
        this.approvals.onChildResolved(run.taskId, event.requestId);
        return;
      }
      if (event.type === 'error') {
        run.lastError = event.message;
        return;
      }
      if (event.type === 'session.status') {
        if (event.status === 'error' && event.detail) {
          if (!run.lastError) run.lastError = event.detail;
          return;
        }
        if (event.status === 'running') {
          const now = Date.now();
          this.store.touchActivity(run.taskId, now);
          run.lastActivityNotifyAt = now;
          const curTask = this.store.get(run.taskId);
          if (curTask && !isXAgentTerminalStatus(curTask.status)) {
            this.sessions.injectHostEvent(
              run.parentSessionId,
              buildHostBackgroundEvent(curTask, { lastEvent: 'running' }),
            );
          }
          this.hooks.onTaskChanged(run.taskId);
          return;
        }
        return;
      }
      if (event.type === 'tool.upsert') {
        this.pushProgress(run, event.toolName ? `tool:${event.toolName}` : 'tool');
        return;
      }
      if (event.type === 'text.delta' || event.type === 'thinking.delta') {
        this.pushProgress(run, event.type === 'thinking.delta' ? 'thinking' : 'writing');
      }
    });

    const settleMs = this.hooks.settleOverrides?.settleMs ?? this.sessions.settleWindowMs(this.store.get(run.taskId)!.engine);
    run.unsubSettle = settleEngineTurn({
      sessionId: childSessionId,
      subscribe: (sid, listener) => this.sessions.subscribe(sid, listener),
      automatedPromptBlockingStatus: (sid) => this.sessions.automatedPromptBlockingStatus(sid),
      pendingAccountRecovery: (sid) => this.sessions.pendingAccountRecovery(sid),
      settleMs,
      verifyMs: this.hooks.settleOverrides?.verifyMs,
      busyMaxWaitMs: this.hooks.settleOverrides?.busyMaxWaitMs,
      bgDrainMaxWaitMs: this.hooks.settleOverrides?.bgDrainMaxWaitMs,
      logScope: 'session',
      onSettled: (result) => {
        void this.handleSettled(run, result);
      },
    });

    this.armTimeout(run, timeoutMin);
  }

  private armTimeout(run: ActiveChildRun, timeoutMin: number): void {
    if (run.timeoutTimer) {
      clearTimeout(run.timeoutTimer);
      run.timeoutTimer = undefined;
    }
    const timeoutMs = Math.max(60_000, timeoutMin * 60_000);
    run.timeoutTimer = setTimeout(() => {
      void this.handleTimeout(run, timeoutMin);
    }, timeoutMs);
    run.timeoutTimer.unref?.();
  }

  private pushProgress(run: ActiveChildRun, label: string): void {
    const now = Date.now();
    if (now - run.lastProgressPushAt < PROGRESS_THROTTLE_MS) return;
    run.lastProgressPushAt = now;
    const cur = this.store.get(run.taskId);
    if (!cur || isXAgentTerminalStatus(cur.status)) return;
    this.store.touchActivity(run.taskId, now);
    const task = this.store.get(run.taskId) ?? cur;
    this.sessions.injectHostEvent(run.parentSessionId, buildHostBackgroundEvent(task, { lastEvent: label }));
    if (now - (run.lastActivityNotifyAt ?? 0) >= ACTIVITY_NOTIFY_THROTTLE_MS) {
      run.lastActivityNotifyAt = now;
      this.hooks.onTaskChanged(run.taskId);
    }
  }

  private async handleTimeout(run: ActiveChildRun, timeoutMin: number): Promise<void> {
    if (run.settled) return;
    xlog('warn', 'task.timed_out', {
      taskId: run.taskId,
      parentSessionId: run.parentSessionId,
      childSessionId: run.childSessionId,
      timeoutMin,
    });
    if (run.childSessionId && this.sessions.hasSession(run.childSessionId)) {
      void this.sessions.cancel(run.childSessionId).catch(() => undefined);
    }
    await this.finishTerminal(run, {
      status: 'timed_out',
      closeReason: 'timed_out',
      error: `Subagent timed out after ${timeoutMin} minute(s)`,
      skipTerminalXlog: true,
    });
  }

  private async handleSettled(run: ActiveChildRun, result: TurnSettleResult): Promise<void> {
    if (run.settled) return;
    const mapped = mapTurnStopReasonToXAgentStatus(result.stopReason, {
      parentClosed: run.parentClosed,
    });
    if (run.cancelled && mapped.status !== 'cancelled') {
      mapped.status = 'cancelled';
      mapped.closeReason = run.parentClosed ? 'parent_closed' : 'cancelled';
    }
    const transcript = run.childSessionId ? this.sessions.transcript(run.childSessionId).trim() : '';
    const summary = transcript ? cutText(transcript, XAGENT_RESULT_MAX_CHARS) : undefined;
    if (result.quotaExhausted && !transcript && mapped.status === 'completed') {
      mapped.status = 'failed';
      mapped.closeReason = 'failed';
    }
    const costUsd = run.childSessionId
      ? this.sessions.estimateCostUsd?.(run.childSessionId, result.usage, result.contextUsed, result.resolvedModel)
      : undefined;
    const error =
      mapped.status === 'failed'
        ? (run.lastError ?? (result.quotaExhausted ? 'Quota exhausted' : 'Subagent failed'))
        : undefined;

    await this.finishTerminal(run, {
      status: mapped.status,
      closeReason: mapped.closeReason,
      resultSummary: summary,
      error,
      usage: result.usage,
      costUsd,
      resolvedModel: result.resolvedModel,
      stopReason: result.stopReason,
    });
  }

  private async failBeforeChildCreated(taskId: string, error: string, existingRun?: ActiveChildRun): Promise<void> {
    const task = this.store.get(taskId);
    if (!task) return;
    const run: ActiveChildRun = existingRun ?? {
      taskId,
      parentSessionId: task.parentSessionId,
      access: task.access,
      settled: false,
      cancelled: false,
      parentClosed: false,
      released: false,
      childDeleted: false,
      lastProgressPushAt: 0,
    };
    this.runs.set(taskId, run);
    await this.finishTerminal(run, {
      status: 'failed',
      closeReason: 'failed',
      error,
    });
  }

  private async finishTerminal(
    run: ActiveChildRun,
    outcome: {
      status: 'completed' | 'failed' | 'cancelled' | 'timed_out';
      closeReason: 'normal' | 'failed' | 'cancelled' | 'timed_out' | 'parent_closed';
      resultSummary?: string;
      error?: string;
      usage?: XAgentTaskRecord['usage'];
      costUsd?: number;
      resolvedModel?: string;
      stopReason?: string;
      skipTerminalXlog?: boolean;
    },
  ): Promise<void> {
    if (run.settled) return;
    run.settled = true;
    this.cleanupTimersAndSubs(run);

    // I5：终态转换前强行关闭并注销所有仍挂起的转发审批，避免孤儿审批留在父会话 UI。
    this.approvals.cancelForTask(run.taskId, outcome.closeReason);

    const cur = this.store.get(run.taskId);
    if (!cur || isXAgentTerminalStatus(cur.status)) {
      await this.releaseRun(run, outcome.closeReason);
      return;
    }

    if (run.access === 'shared' && run.childSessionId) {
      try {
        if (this.sessions.absorbChanges) {
          this.sessions.absorbChanges(run.parentSessionId, run.childSessionId);
        } else {
          this.sessions.linkChanges(run.parentSessionId, run.childSessionId);
        }
      } catch {
        // 变更吸纳属尽力而为，不阻断主流程收口
      }
    }

    const endedAt = Date.now();
    const updated = this.store.update(run.taskId, {
      status: transitionXAgentStatus(cur.status, outcome.status),
      closeReason: outcome.closeReason,
      endedAt,
      pendingApproval: undefined,
      ...(outcome.resolvedModel ? { resolvedModel: outcome.resolvedModel } : {}),
      ...(outcome.resultSummary !== undefined ? { resultSummary: outcome.resultSummary } : {}),
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      ...(outcome.usage ? { usage: outcome.usage } : {}),
      ...(outcome.costUsd !== undefined ? { costUsd: outcome.costUsd } : {}),
    });

    if (!outcome.skipTerminalXlog) {
      if (outcome.status === 'cancelled') {
        xlog('info', 'task.cancelled', {
          taskId: run.taskId,
          parentSessionId: run.parentSessionId,
          childSessionId: run.childSessionId,
          reason: outcome.closeReason,
        });
      } else {
        xlog('info', 'child.settled', {
          taskId: run.taskId,
          parentSessionId: run.parentSessionId,
          childSessionId: run.childSessionId,
          status: outcome.status,
          closeReason: outcome.closeReason,
          stopReason: outcome.stopReason,
          costUsd: outcome.costUsd,
        });
      }
    }

    if (updated) {
      this.sessions.injectHostEvent(
        run.parentSessionId,
        buildHostBackgroundEvent(updated, { lastEvent: outcome.status }),
      );
    }

    this.hooks.onTaskChanged(run.taskId);
    this.hooks.onTaskTerminal(run.taskId);

    await this.releaseRun(run, outcome.closeReason);
  }

  private cleanupTimersAndSubs(run: ActiveChildRun): void {
    if (run.timeoutTimer) {
      clearTimeout(run.timeoutTimer);
      run.timeoutTimer = undefined;
    }
    try {
      run.unsubSettle?.();
    } catch {
      // ignore
    }
    run.unsubSettle = undefined;
    try {
      run.unsubEvents?.();
    } catch {
      // ignore
    }
    run.unsubEvents = undefined;
  }

  private releaseRun(run: ActiveChildRun, reason: string): Promise<void> {
    const prev = run.releasePromise ?? Promise.resolve();
    const next = prev.then(async () => {
      this.cleanupTimersAndSubs(run);
      if (run.childSessionId && !run.childDeleted && this.sessions.hasSession(run.childSessionId)) {
        run.childDeleted = true;
        try {
          await this.sessions.closeAndDeleteDerived(run.childSessionId);
        } catch {
          // ignore
        }
      }
      if (!run.released) {
        run.released = true;
        this.store.update(run.taskId, { releasedAt: Date.now() });
        xlog('info', 'child.released', {
          taskId: run.taskId,
          parentSessionId: run.parentSessionId,
          childSessionId: run.childSessionId,
          reason,
        });
      }
      if (this.runs.get(run.taskId) === run) {
        this.runs.delete(run.taskId);
      }
    });
    run.releasePromise = next;
    return next;
  }

  async dispose(): Promise<void> {
    const activeRuns = [...this.runs.values()];
    for (const run of activeRuns) {
      this.cleanupTimersAndSubs(run);
      this.approvals.cancelForTask(run.taskId, 'disposed');
    }
    await Promise.all(activeRuns.map((run) => this.releaseRun(run, 'disposed')));
  }
}
