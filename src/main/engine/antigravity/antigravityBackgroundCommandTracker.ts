import type { BackgroundTaskStatus, BackgroundTaskView } from '@shared/backgroundTask';
import { shellCommandTitle } from '@shared/shellCommand';
import type { ToolCallStatus } from '@shared/types';

import type { CanonicalFrameSink } from '../ir';
import type { BackgroundLedger } from '../backgroundLedger';
import { isTerminal } from '../lifecycle/toolCardRegistry';
import type { buildToolContent } from '../toolCard';
import { log } from '../../log/logger';
import { acpToolOutputText } from './antigravityAcp';
import {
  antigravityBackgroundTaskId,
  buildBackgroundCommandToolSettlement,
  planTurnEndBackgroundTasks,
  recordBoundedTaskId,
  shouldExpectBackgroundContinuation,
  taskCompletionOutcome,
  type AntigravityTaskCompletion,
  type AntigravityTaskWaitInput,
  type OpenExecuteToolSummary,
} from './antigravityBackgroundTask';
import { str } from './antigravityProtocol';
import type { TurnEndTaskState } from './antigravityTranscriptWatch';

export interface BackgroundCommandMeta {
  /** 发起该命令的工具调用 id。**可能缺席**：后台回执只由转录/回执文本观察到时没有 callId，
   *  此时只有账本条目、没有可回填的工具卡（消费点均已按缺席处理）。 */
  callId?: string;
  ledgerKey: string;
  taskId?: string;
  title: string;
  command?: string;
}

const MAX_BG_TITLE_LEN = 60;

/** 契约 199：公告与后台任务条只取单行简洁标题，禁止原始多行命令体进入。 */
function compactBgCommandTitle(raw: string): string {
  const firstLine = shellCommandTitle(raw).split(/\r?\n/, 1)[0]?.trim() || raw.split(/\r?\n/, 1)[0]?.trim() || raw.trim();
  return firstLine.length > MAX_BG_TITLE_LEN ? `${firstLine.slice(0, MAX_BG_TITLE_LEN - 1)}…` : firstLine;
}

export interface AntigravityBackgroundCommandTrackerDeps {
  readonly background: BackgroundLedger;
  readonly emitFrame: CanonicalFrameSink;
  readonly upsertTool: (
    update: Record<string, unknown>,
    isUpdate: boolean,
    extraContent?: Parameters<typeof buildToolContent>[0],
    forcedStatus?: ToolCallStatus,
  ) => void;
  readonly getCommandArg: (callId: string) => string | undefined;
  readonly listOpenExecuteTools: () => OpenExecuteToolSummary<ToolCallStatus>[];
  readonly isTurnActive: () => boolean;
  readonly clearFailureLatch: () => void;
  readonly continueTurn: (reason: string) => void;
}

/** 维护 Antigravity 后台命令账本与命令卡的双向索引（`task-<n>` / `callId` / 回合末晋升）。 */
export class AntigravityBackgroundCommandTracker {
  readonly byTask = new Map<string, BackgroundCommandMeta>();
  private readonly byCall = new Map<string, BackgroundCommandMeta>();
  readonly unlinked: BackgroundCommandMeta[] = [];
  private readonly detailIds = new Set<string>();
  private readonly settledTaskIds = new Set<string>();

  constructor(private readonly deps: AntigravityBackgroundCommandTrackerDeps) {}

  hasCall(callId: string): boolean {
    return this.byCall.has(callId);
  }

  /** 判断 `task-<n>` 是否仍在追踪或可能属于尚未关联 taskId 的跨回合遗留命令。 */
  isTaskPotentiallyActive(taskId: string): boolean {
    return this.byTask.has(taskId) || (!this.settledTaskIds.has(taskId) && this.unlinked.length > 0);
  }

  /** 在 `upsertTool` 入账前检查已跟踪后台命令是否已走到终态，必要时收口账本并剥离 `background` 标记。 */
  resolveToolUpdateExtra(
    id: string,
    incomingStatus: ToolCallStatus | undefined,
    update: Record<string, unknown>,
    extraContent?: Parameters<typeof buildToolContent>[0],
  ): Parameters<typeof buildToolContent>[0] | undefined {
    const tracked = this.byCall.get(id);
    if (!tracked || !isTerminal(incomingStatus)) return extraContent;
    const receiptTaskId = antigravityBackgroundTaskId(acpToolOutputText(update) ?? '');
    if (incomingStatus === 'completed' && receiptTaskId) return extraContent;
    this.removeMeta(tracked);
    if (incomingStatus === 'canceled') {
      this.deps.background.revoke(tracked.ledgerKey);
      this.settleDetail(tracked.ledgerKey, 'canceled');
    } else {
      this.deps.background.settle({
        key: tracked.ledgerKey,
        title: compactBgCommandTitle(tracked.command ?? tracked.title),
        onUnderflow: 'ignore',
        expectContinuation: false,
      });
      this.settleDetail(tracked.ledgerKey, incomingStatus === 'failed' ? 'failed' : 'completed');
    }
    if (tracked.taskId) recordBoundedTaskId(this.settledTaskIds, tracked.taskId);
    return { background: false, ...extraContent };
  }

  /** 跟踪带 `task-<n>` 回执的 execute 工具调用；canceled/failed 时撤销对应后台账本项。 */
  track(update: Record<string, unknown>, status: string | undefined, title: string): void {
    const taskId = antigravityBackgroundTaskId(acpToolOutputText(update) ?? '');
    if (!taskId) return;
    const callId = str(update.toolCallId);
    if (status === 'failed' || status === 'canceled') {
      this.deps.background.revoke(taskId);
      this.settleDetail(taskId, 'canceled');
      const existing = this.byTask.get(taskId);
      if (existing) this.removeMeta(existing);
      return;
    }
    if (this.settledTaskIds.has(taskId)) return;
    const existingByTask = this.byTask.get(taskId);
    if (existingByTask && existingByTask.ledgerKey !== taskId) return;
    const command = callId ? this.deps.getCommandArg(callId) : undefined;
    const meta: BackgroundCommandMeta = existingByTask ?? {
      callId,
      ledgerKey: taskId,
      taskId,
      title,
      ...(command ? { command } : {}),
    };
    if (callId && !existingByTask) {
      const prior = this.byCall.get(callId);
      if (prior) {
        this.removeMeta(prior);
        this.deps.background.revoke(prior.ledgerKey);
        this.settleDetail(prior.ledgerKey, 'canceled');
      }
      this.byTask.set(taskId, meta);
      this.byCall.set(callId, meta);
    }
    this.deps.background.register(taskId, { title: compactBgCommandTitle(meta.command ?? meta.title) });
    this.upsertDetail(taskId, meta, 'running');
  }

  /** 将竞态晚到落盘的 `task-<n>` 回填绑定到已晋升的未关联后台命令卡，保持原 `call:<toolCallId>` 账本键唯一。 */
  linkUnlinked(taskId: string): void {
    if (this.byTask.has(taskId) || this.settledTaskIds.has(taskId)) return;
    const meta = this.unlinked.shift();
    if (!meta) return;
    meta.taskId = taskId;
    this.byTask.set(taskId, meta);
  }

  /** 收到后台命令等待通知时刷新宿主任务视图为 `waiting`。 */
  markWaiting(waiting: AntigravityTaskWaitInput): void {
    if (this.settledTaskIds.has(waiting.taskId)) return;
    const meta = this.byTask.get(waiting.taskId) ?? this.unlinked[0];
    if (!meta) this.deps.background.register(waiting.taskId, { title: waiting.taskId });
    this.upsertDetail(
      waiting.taskId,
      meta ?? { callId: waiting.taskId, ledgerKey: waiting.taskId, taskId: waiting.taskId, title: waiting.taskId },
      'waiting',
      waiting.text,
    );
  }

  /** 收到后台命令完成通知后结算账本、更新卡片并视需要延续回合。 */
  settle(
    task: AntigravityTaskCompletion,
    adoptOverAcp: boolean,
    opts?: { expectContinuation?: boolean },
  ): void {
    if (this.settledTaskIds.has(task.taskId)) return;
    const meta = this.byTask.get(task.taskId) ?? this.unlinked.shift();
    if (meta) {
      this.removeMeta(meta);
      this.closeToolCard(meta.callId, meta.title, meta.command, task);
    }
    const ledgerKey = meta ? meta.ledgerKey : task.taskId;
    if (task.canceled === true) {
      const revoked = this.deps.background.revoke(ledgerKey);
      recordBoundedTaskId(this.settledTaskIds, task.taskId);
      if (!revoked) return;
      this.deps.clearFailureLatch();
      this.settleDetail(ledgerKey, 'canceled', task.exitCode);
      log.info('engine.antigravity', 'background command canceled', {
        taskId: task.taskId,
        turnActive: this.deps.isTurnActive(),
        canceled: true,
        exitCode: task.exitCode,
        via: adoptOverAcp ? 'acp' : 'transcript',
      });
      return;
    }
    const displayTitle = meta ? compactBgCommandTitle(meta.command ?? meta.title) : undefined;
    const settled = this.deps.background.settle({
      key: ledgerKey,
      ...(displayTitle ? { title: displayTitle } : {}),
      onUnderflow: 'compensate',
      expectContinuation:
        opts?.expectContinuation ?? shouldExpectBackgroundContinuation(this.deps.isTurnActive(), adoptOverAcp, task),
    });
    recordBoundedTaskId(this.settledTaskIds, task.taskId);
    if (!settled) return;
    this.deps.clearFailureLatch();
    this.settleDetail(ledgerKey, taskCompletionOutcome(task), task.exitCode);
    log.info('engine.antigravity', 'background command completion received', {
      taskId: task.taskId,
      turnActive: this.deps.isTurnActive(),
      canceled: false,
      exitCode: task.exitCode,
      via: adoptOverAcp ? 'acp' : 'transcript',
    });
    if (adoptOverAcp) this.deps.continueTurn('background-task');
  }

  /** 回合末把仍停留在 `in_progress` 的 `execute` 工具卡晋升为后台任务或原地结清。 */
  promoteAtTurnEnd(runningTaskIds: readonly string[], turnEndTasks?: TurnEndTaskState): void {
    const plan = planTurnEndBackgroundTasks({
      runningTaskIds,
      startedTaskIds: turnEndTasks?.startedTaskIds ?? [],
      completions: turnEndTasks?.completions ?? [],
      openTools: this.deps.listOpenExecuteTools(),
      hasTrackedTask: (taskId) => this.byTask.has(taskId),
      hasSettledTask: (taskId) => this.settledTaskIds.has(taskId),
    });
    for (const completion of plan.settleCompletions) {
      this.settle(completion, false);
    }
    for (const { tool, completion } of plan.settleOpenTools) {
      this.closeToolCard(tool.id, tool.title, tool.command, completion);
      recordBoundedTaskId(this.settledTaskIds, completion.taskId);
    }
    for (const { tool, taskId, ledgerKey } of plan.promoteOpenTools) {
      const meta: BackgroundCommandMeta = {
        callId: tool.id,
        ledgerKey,
        ...(taskId ? { taskId } : {}),
        title: tool.title,
        ...(tool.command ? { command: tool.command } : {}),
      };
      this.byCall.set(tool.id, meta);
      if (taskId) this.byTask.set(taskId, meta);
      else this.unlinked.push(meta);
      this.deps.upsertTool({ toolCallId: tool.id, status: tool.status }, true, { background: true });
      this.deps.background.register(ledgerKey, { title: compactBgCommandTitle(tool.command ?? tool.title) });
      this.upsertDetail(ledgerKey, meta, 'running');
    }
  }

  /** 清空当前世代全部后台命令索引与宿主明细视图。 */
  clear(): void {
    if (this.detailIds.size > 0) this.deps.emitFrame({ kind: 'background.task.reset' });
    this.detailIds.clear();
    this.byTask.clear();
    this.byCall.clear();
    this.unlinked.length = 0;
    this.settledTaskIds.clear();
  }

  private closeToolCard(
    callId: string | undefined,
    title: string,
    command: string | undefined,
    task: AntigravityTaskCompletion,
  ): void {
    if (!callId) return;
    const { update, extraContent, status } = buildBackgroundCommandToolSettlement({
      callId,
      title,
      command,
      task,
    });
    // acpToolStatus 不识别 'canceled'，必须通过第 4 参 forcedStatus 直传。
    this.deps.upsertTool(update, true, extraContent, status);
  }

  private upsertDetail(
    taskId: string,
    meta: BackgroundCommandMeta,
    status: BackgroundTaskStatus,
    progressText?: string,
  ): void {
    const now = Date.now();
    const task: BackgroundTaskView = {
      id: taskId,
      engine: 'antigravity',
      kind: 'shell',
      status,
      title: compactBgCommandTitle(meta.command ?? meta.title),
      startedAt: now,
      updatedAt: now,
      ...(progressText ? { progressText } : {}),
      cancellable: false,
      tracking: 'live',
      link: { toolCallId: meta.callId },
      source: 'engine',
    };
    this.detailIds.add(taskId);
    this.deps.emitFrame({ kind: 'background.task.upsert', task });
  }

  private settleDetail(taskId: string, status: BackgroundTaskStatus, exitCode?: number): void {
    if (!this.detailIds.delete(taskId)) return;
    this.deps.emitFrame({
      kind: 'background.task.settled',
      taskId,
      status,
      ...(exitCode === undefined ? {} : { exitCode }),
      endedAt: Date.now(),
    });
  }

  private removeMeta(meta: BackgroundCommandMeta): void {
    if (meta.callId) this.byCall.delete(meta.callId);
    if (meta.taskId) this.byTask.delete(meta.taskId);
    const idx = this.unlinked.indexOf(meta);
    if (idx >= 0) this.unlinked.splice(idx, 1);
  }
}
