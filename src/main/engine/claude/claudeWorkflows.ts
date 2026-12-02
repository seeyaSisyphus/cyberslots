/**
 * claudeWorkflows — Claude Code 动态工作流（Workflow 工具）卡片聚合同步、
 * 成员 calls/时长兜底记账，以及长驻 Monitor 工具卡的状态与事件流管理。
 */

import type { MonitorTaskView, WorkflowRunView } from '@shared/types';
import { settleWorkflowView } from '@shared/workflowSettle';

import { reportProtocolIssue } from '../ir';
import type { ToolCardController } from '../lifecycle/toolCardController';
import { buildToolContent } from '../toolCard';
import type { TurnUsageAccumulator } from '../turnUsage';
import {
  mapWorkflowAgentState,
  workflowViewClone,
  workflowViewRecount,
  workflowViewStart,
  workflowViewUpsertAgent,
} from '../workflowView';
import { type ClaudeMonitorCard } from './claudeWire';
import type {
  ClaudeDecodedMonitorNotification,
  ClaudeDecodedMonitorUserEvent,
  ClaudeDecodedSystemEvent,
  ClaudeDecodedWorkflowAgentEntry,
} from './claudeWireDecoder';

export interface ClaudeWorkflowsHost {
  readonly toolCards: ToolCardController;
  readonly backgroundUsage: TurnUsageAccumulator;
  getCwd: () => string;
  getTurnId: () => number;
  registerBackground: (id: string, title: string) => boolean;
  settleBackground: (opts: { key?: string; title?: string; onUnderflow: 'ignore' | 'compensate'; expectContinuation?: boolean }) => void;
  revokeBackground: (id: string) => void;
  isBackgroundAlive: (id: string) => boolean;
  onMonitorSettled: (toolUseId: string) => void;
  markBgReceiptTombstone?: (toolUseId: string) => void;
}

export class ClaudeWorkflows {
  readonly monitorCards = new Map<string, ClaudeMonitorCard>();
  readonly monitorTaskIdToToolUse = new Map<string, string>();
  readonly workflowViews = new Map<string, WorkflowRunView>();
  readonly workflowTaskIdToToolUse = new Map<string, string>();
  readonly workflowToolUseToTaskId = new Map<string, string>();
  readonly workflowTurnIds = new Map<string, number>();
  activeWorkflowToolUseId: string | undefined;

  constructor(private readonly host: ClaudeWorkflowsHost) {}

  // ------------------------------------------------------------------ Monitor

  /** Monitor 事件通道（2.1.296 排队 user 消息投递事件）。返回 true 表示已认领。 */
  handleMonitorUserEvent(ev: ClaudeDecodedMonitorUserEvent): boolean {
    if (!ev.matched) return false;
    const watchId = ev.watchId;
    let toolUseId = watchId ? this.monitorTaskIdToToolUse.get(watchId) : undefined;
    if (!toolUseId && !watchId && this.monitorCards.size === 1) {
      toolUseId = this.monitorCards.keys().next().value;
    }
    const entry = toolUseId ? this.monitorCards.get(toolUseId) : undefined;
    if (!entry || !toolUseId) {
      reportProtocolIssue({ kind: 'unknown', engine: 'claude', detail: 'monitorEvent:unmapped', raw: ev.auditRaw ?? ev });
      return true;
    }

    const lines = ev.lines;
    if (lines.length) {
      entry.eventCount += lines.length;
      const events = [...(entry.monitor.events ?? []), ...lines].slice(-50);
      entry.monitor = {
        ...entry.monitor,
        eventCount: entry.eventCount,
        lastEvent: events.at(-1),
        events,
      };
      this.host.toolCards.emitOpen(
        {
          turnId: entry.turnId ?? this.host.getTurnId(),
          toolCallId: toolUseId,
          mode: 'patch',
          title: entry.title,
          toolKind: 'other',
          toolName: 'Monitor',
          content: buildToolContent({ monitor: entry.monitor, background: true }),
        },
        { cwd: this.host.getCwd(), cleanTitle: 'execute-only' },
      );
    }
    return true;
  }

  /** Monitor 工具的 `tool_result`：派发回执保活并记录 taskId；终态或拒绝时收卡。 */
  handleMonitorToolResult(
    id: string,
    turnId: number,
    isError: boolean,
    content: string | undefined,
    monitorResult?: { readonly taskId?: string; readonly timeoutMs?: number; readonly exitCode?: number; readonly timedOut: boolean },
  ): boolean {
    const monitorEntry = this.monitorCards.get(id);
    if (!monitorEntry) return false;
    const taskId = monitorResult?.taskId ?? /Monitor started \(task ([^,)]+)/.exec(content ?? '')?.[1];
    const isDispatchReceipt = taskId != null || /Monitor started \(task /.test(content ?? '');
    if (isDispatchReceipt && !isError) {
      if (taskId) {
        monitorEntry.taskId = taskId;
        this.monitorTaskIdToToolUse.set(taskId, id);
      }
      const timeoutMs = monitorResult?.timeoutMs;
      if (timeoutMs != null) monitorEntry.monitor = { ...monitorEntry.monitor, timeoutMs };
      return true;
    }
    this.monitorCards.delete(id);
    this.host.onMonitorSettled(id);
    if (taskId) this.monitorTaskIdToToolUse.delete(taskId);
    else if (monitorEntry.taskId) this.monitorTaskIdToToolUse.delete(monitorEntry.taskId);
    const exitCode = monitorResult?.exitCode;
    const timedOut = monitorResult?.timedOut === true || /timed?\s*out|timeout/i.test(content ?? '');
    const lines = (content ?? '').split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
    if (lines.length) monitorEntry.eventCount += lines.length;
    const updated: MonitorTaskView = {
      ...monitorEntry.monitor,
      ...(lines.length
        ? { eventCount: monitorEntry.eventCount, lastEvent: lines.at(-1), events: lines.slice(-50) }
        : { eventCount: monitorEntry.eventCount }),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(timedOut ? { timedOut: true } : {}),
    };
    if (isError) {
      this.host.revokeBackground(id);
    } else {
      this.host.settleBackground({
        key: id,
        title: monitorEntry.title,
        onUnderflow: 'ignore',
        expectContinuation: false,
      });
    }
    this.host.toolCards.emitSingle({
      turnId: monitorEntry.turnId ?? turnId,
      toolCallId: id,
      mode: 'patch',
      title: monitorEntry.title,
      toolKind: 'other',
      toolName: 'Monitor',
      status: isError ? 'failed' : 'completed',
      content: buildToolContent({ monitor: updated, background: false, text: content }),
    });
    return true;
  }

  /** system/task_notification 的 Monitor 终态支路：先于子代理逻辑认领，返回 true 表示已处理。 */
  tryHandleMonitorNotification(ev: ClaudeDecodedMonitorNotification): boolean {
    const taskId = ev.taskId;
    const monitorToolUseId =
      ev.toolUseId ?? (taskId ? this.monitorTaskIdToToolUse.get(taskId) : undefined);
    const monitorEntry = monitorToolUseId ? this.monitorCards.get(monitorToolUseId) : undefined;
    if (!monitorEntry || !monitorToolUseId) return false;

    if (taskId) this.monitorTaskIdToToolUse.delete(taskId);
    else if (monitorEntry.taskId) this.monitorTaskIdToToolUse.delete(monitorEntry.taskId);
    this.monitorCards.delete(monitorToolUseId);
    this.host.onMonitorSettled(monitorToolUseId);
    this.host.markBgReceiptTombstone?.(monitorToolUseId);

    const statusRaw = ev.status;
    const stopped = statusRaw === 'stopped';
    const failed = statusRaw === 'failed';
    const summary = ev.summary ?? '';
    const lines = summary.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
    if (lines.length) monitorEntry.eventCount += lines.length;
    const events = [...(monitorEntry.monitor.events ?? []), ...lines].slice(-50);
    const elapsedMs =
      monitorEntry.monitor.elapsedMs ??
      (monitorEntry.monitor.startedAt !== undefined
        ? Math.max(0, Date.now() - monitorEntry.monitor.startedAt)
        : undefined);
    const updated: MonitorTaskView = {
      ...monitorEntry.monitor,
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
      ...(lines.length
        ? { eventCount: monitorEntry.eventCount, lastEvent: events.at(-1), events }
        : { eventCount: monitorEntry.eventCount }),
    };
    this.host.settleBackground({
      key: monitorToolUseId,
      title: monitorEntry.title,
      onUnderflow: 'ignore',
      expectContinuation: false,
    });
    this.host.toolCards.emitSingle({
      turnId: monitorEntry.turnId ?? this.host.getTurnId(),
      toolCallId: monitorToolUseId,
      mode: 'patch',
      title: monitorEntry.title,
      toolKind: 'other',
      toolName: 'Monitor',
      status: stopped ? 'canceled' : failed ? 'failed' : 'completed',
      content: buildToolContent({
        monitor: updated,
        background: false,
        ...(summary ? { text: summary } : {}),
      }),
    });
    return true;
  }

  /** reset/dispose/进程退出：收掉仍开着的 Monitor 卡并从账本 revoke 存活数。 */
  cancelOpenMonitorCards(onCleanIds: (id: string) => void): void {
    for (const [id, entry] of this.monitorCards) {
      onCleanIds(id);
      this.host.revokeBackground(id);
      const elapsedMs =
        entry.monitor.elapsedMs ??
        (entry.monitor.startedAt !== undefined ? Math.max(0, Date.now() - entry.monitor.startedAt) : undefined);
      const monitor = elapsedMs !== undefined ? { ...entry.monitor, elapsedMs } : entry.monitor;
      this.host.toolCards.emitSingle({
        turnId: entry.turnId ?? this.host.getTurnId(),
        toolCallId: id,
        mode: 'patch',
        title: entry.title,
        toolKind: 'other',
        toolName: 'Monitor',
        status: 'canceled',
        content: buildToolContent({ monitor, background: false }),
      });
    }
    this.monitorCards.clear();
    this.monitorTaskIdToToolUse.clear();
  }

  /** 会话结束/销毁：静默清零在途 Monitor 状态，不广播 canceled。 */
  clearMonitorsOnSessionEnd(): void {
    this.monitorCards.clear();
    this.monitorTaskIdToToolUse.clear();
  }

  /** 统计仍在账本中占 alive 的 Monitor 数量（Monitor 不算回合未消停）。 */
  countAliveMonitors(): number {
    let alive = 0;
    for (const id of this.monitorCards.keys()) {
      if (this.host.isBackgroundAlive(id)) alive += 1;
    }
    return alive;
  }

  // ----------------------------------------------------------------- Workflow

  /** task_started / task_progress / task_notification 是否属于动态工作流。 */
  isWorkflowTask(ev: Pick<ClaudeDecodedMonitorNotification, 'taskId' | 'toolUseId'>): boolean {
    const taskId = ev.taskId;
    const toolUseId = ev.toolUseId;
    return (
      (!!taskId && this.workflowTaskIdToToolUse.has(taskId)) ||
      (!!toolUseId && this.workflowToolUseToTaskId.has(toolUseId))
    );
  }

  /** system/task_started（local_workflow）→ 关联后台工作流并开/刷 WorkflowCard。 */
  handleWorkflowTaskStarted(ev: Extract<ClaudeDecodedSystemEvent, { subtype: 'task_started' }>): void {
    const taskId = ev.taskId;
    const toolUseId = ev.toolUseId;
    if (!taskId || !toolUseId) return;
    this.workflowTaskIdToToolUse.set(taskId, toolUseId);
    this.workflowToolUseToTaskId.set(toolUseId, taskId);
    this.activeWorkflowToolUseId = toolUseId;
    const workflowName = ev.workflowName;
    const view = this.ensureWorkflowView(
      toolUseId,
      workflowName || 'workflow',
      ev.description,
      { authoritative: workflowName !== undefined },
    );
    view.taskId = taskId;
    view.status = 'in_progress';
    this.host.registerBackground(toolUseId, view.name);
    this.emitWorkflow(toolUseId);
  }

  /** system/task_progress → 聚合后台工作流 token/工具/耗时 + 内嵌 workflow_progress[]。 */
  handleWorkflowTaskProgress(ev: Extract<ClaudeDecodedSystemEvent, { subtype: 'task_progress' }>): void {
    const taskId = ev.taskId;
    const toolUseId = taskId ? this.workflowTaskIdToToolUse.get(taskId) : undefined;
    if (!toolUseId) return;
    const view = this.workflowViews.get(toolUseId);
    if (!view) return;
    if (ev.totalTokens > 0 || ev.toolUses > 0 || ev.durationMs > 0) {
      view.usage = { totalTokens: ev.totalTokens, toolUses: ev.toolUses, durationMs: ev.durationMs };
    }
    for (const item of ev.workflowProgress) {
      if (item.kind === 'phase') this.ensureWorkflowPhase(view, item.title, item.index);
      else this.applyWorkflowAgentEntry(view, item.agent);
    }
    this.emitWorkflow(toolUseId);
  }

  /** 顶层 workflow_agent 事件 → upsert 一个子代理成员并刷新卡。 */
  handleWorkflowAgent(ev: ClaudeDecodedWorkflowAgentEntry): void {
    const toolUseId =
      this.activeWorkflowToolUseId ??
      (this.workflowViews.size === 1 ? this.workflowViews.keys().next().value : undefined);
    if (!toolUseId) return;
    const view = this.workflowViews.get(toolUseId);
    if (!view) return;
    this.applyWorkflowAgentEntry(view, ev);
    this.emitWorkflow(toolUseId);
  }

  private ensureWorkflowPhase(view: WorkflowRunView, rawTitle?: string, phaseIndex?: number): void {
    if (!rawTitle && phaseIndex == null) return;
    const title = rawTitle || `Phase ${phaseIndex}`;
    if (view.phases.some((p) => p.title === title)) return;
    view.phases.push({ title, agents: [] });
  }

  private applyWorkflowAgentEntry(view: WorkflowRunView, ev: ClaudeDecodedWorkflowAgentEntry): void {
    const agentId = ev.agentId;
    if (!agentId) return;
    const phaseIndex = ev.phaseIndex;
    const phaseTitle = ev.phaseTitle;
    const label = ev.label || agentId;
    const title = phaseTitle || (phaseIndex != null ? `Phase ${phaseIndex}` : undefined);
    let phase = title ? view.phases.find((p) => p.title === title) : undefined;
    if (!phase) {
      phase = { title: title || `Phase ${view.phases.length + 1}`, agents: [] };
      view.phases.push(phase);
    }
    const isolation =
      ev.isolation === 'worktree' || ev.isolation === 'remote' ? ev.isolation : undefined;
    const patch: WorkflowRunView['phases'][number]['agents'][number] = {
      id: agentId,
      label,
      phaseIndex,
      phaseTitle: phaseTitle || undefined,
      state: mapWorkflowAgentState(ev.state),
      model: ev.model || undefined,
      attempt: ev.attempt,
      lastToolName: ev.lastToolName || undefined,
      lastToolSummary: ev.lastToolSummary || undefined,
      promptPreview: ev.promptPreview || undefined,
      resultPreview: ev.resultPreview || undefined,
      tokens: ev.tokens,
      toolCalls: ev.toolCalls,
      durationMs: ev.durationMs,
      agentType: ev.agentType || undefined,
      isolation,
      startedAt: ev.startedAt,
      lastProgressAt: ev.lastProgressAt,
      cached: ev.cached === true ? true : undefined,
      error: ev.error || undefined,
      blocked: ev.blocked === true ? true : undefined,
    };
    workflowViewUpsertAgent(phase, patch);
    workflowViewRecount(view);
  }

  /** system/task_notification（workflow）→ WorkflowCard 终态收尾 + 成员调用估算入池。 */
  handleWorkflowTaskNotification(ev: ClaudeDecodedMonitorNotification): void {
    const taskId = ev.taskId;
    const toolUseId =
      ev.toolUseId ||
      (taskId ? this.workflowTaskIdToToolUse.get(taskId) : undefined) ||
      this.activeWorkflowToolUseId;
    if (!toolUseId) return;
    const view = this.workflowViews.get(toolUseId);
    if (!view) return;
    const statusRaw = ev.status;
    const terminal = statusRaw === 'completed' ? 'completed' : statusRaw === 'failed' ? 'failed' : 'canceled';
    Object.assign(view, settleWorkflowView(view, terminal));
    view.summary = ev.summary || view.summary;
    if (view.status === 'failed') view.error = view.summary || view.error || 'workflow failed';
    this.emitWorkflow(toolUseId);
    this.host.settleBackground({ key: toolUseId, title: view.name, onUnderflow: 'ignore' });
    this.feedWorkflowCalls(view);
    this.cleanupWorkflow(toolUseId);
  }

  /** 取/建 workflow 视图并写入名字与描述（`opts.authoritative` 为真时覆盖占位名）。 */
  ensureWorkflowView(
    toolUseId: string,
    name: string,
    description?: string,
    opts?: { authoritative?: boolean },
  ): WorkflowRunView {
    let view = this.workflowViews.get(toolUseId);
    if (!view) {
      view = workflowViewStart(name, description);
      this.workflowViews.set(toolUseId, view);
      this.workflowTurnIds.set(toolUseId, this.host.getTurnId());
    } else if (name && (opts?.authoritative || !view.name)) {
      view.name = name;
    }
    if (description && !view.description) view.description = description;
    return view;
  }

  /** Workflow 工具的 `tool_result`：拒绝/失败收 failed 并回滚账本，成功则写入 `transcriptDir`。 */
  handleWorkflowToolResult(
    id: string,
    isError: boolean,
    content: string | undefined,
    decodedTranscriptDir?: string,
  ): boolean {
    const view = this.workflowViews.get(id);
    if (!view) return false;
    if (isError) {
      Object.assign(view, settleWorkflowView(view, 'failed'));
      view.error = content || view.error || 'workflow rejected';
      this.emitWorkflow(id);
      this.cleanupWorkflow(id);
      this.host.revokeBackground(id);
      return true;
    }
    if (!view.transcriptDir) {
      const dir =
        decodedTranscriptDir ??
        (content ?? '').match(/Transcript dir:\s*(\S+)/)?.[1];
      if (dir) {
        view.transcriptDir = dir;
        this.emitWorkflow(id);
      }
    }
    return true;
  }

  emitWorkflow(toolUseId: string): void {
    const view = this.workflowViews.get(toolUseId);
    if (!view) return;
    this.host.toolCards.emitUpsert(
      {
        turnId: this.workflowTurnIds.get(toolUseId) ?? this.host.getTurnId(),
        toolCallId: toolUseId,
        mode: 'patch',
        title: view.name,
        toolKind: 'workflow',
        toolName: 'Workflow',
        status: view.status,
        content: buildToolContent({ workflow: workflowViewClone(view) }),
      },
      { cwd: this.host.getCwd(), cleanTitle: 'execute-only' },
    );
  }

  private cleanupWorkflow(toolUseId: string): void {
    const taskId = this.workflowToolUseToTaskId.get(toolUseId);
    if (taskId) this.workflowTaskIdToToolUse.delete(taskId);
    this.workflowToolUseToTaskId.delete(toolUseId);
    if (this.activeWorkflowToolUseId === toolUseId) this.activeWorkflowToolUseId = undefined;
    this.workflowViews.delete(toolUseId);
    this.workflowTurnIds.delete(toolUseId);
  }

  /** 进程退出/会话关闭时把未收尾的 WorkflowCard 收为 canceled。 */
  cancelOpenWorkflowCards(): void {
    for (const [id, view] of this.workflowViews) {
      Object.assign(view, settleWorkflowView(view, 'canceled'));
      this.emitWorkflow(id);
    }
    this.workflowViews.clear();
    this.workflowTaskIdToToolUse.clear();
    this.workflowToolUseToTaskId.clear();
    this.workflowTurnIds.clear();
    this.activeWorkflowToolUseId = undefined;
  }

  /** workflow 终态入账（只喂 calls，不把 run 墙钟冒充生成时长；成员 token 已含在进程级 modelUsage 中）。 */
  private feedWorkflowCalls(view: WorkflowRunView): void {
    let perAgent = 0;
    for (const phase of view.phases) {
      for (const a of phase.agents) {
        const toolCalls = a.toolCalls ?? 0;
        if (toolCalls <= 0 && !(a.tokens ?? 0)) continue;
        const calls = 1 + toolCalls;
        this.host.backgroundUsage.add(undefined, {
          calls,
          callsEstimated: true,
          model: a.model || undefined,
          timing: { untimed: 'engine-no-signal' },
        });
        perAgent += calls;
      }
    }
    if (perAgent > 0) return;
    const toolUses = view.usage?.toolUses ?? 0;
    if (toolUses > 0) {
      this.host.backgroundUsage.add(undefined, {
        calls: toolUses,
        callsEstimated: true,
        timing: { untimed: 'engine-no-signal' },
      });
    }
  }
}
