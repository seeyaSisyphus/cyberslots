/**
 * claudeWorkflows — Claude Code 动态工作流（Workflow 工具）卡片聚合同步、
 * 成员 calls/时长兜底记账，以及长驻 Monitor 工具卡的状态与事件流管理。
 */

import type { MonitorTaskView, WorkflowRunView } from '@shared/types';
import { settleWorkflowView } from '@shared/workflowSettle';

import { compatAudit } from '../compatAudit';
import type { EngineEventSink } from '../EngineAdapter';
import type { ToolCardController } from '../lifecycle/toolCardController';
import { buildToolCard, buildToolContent } from '../toolCard';
import type { TurnUsageAccumulator } from '../turnUsage';
import {
  mapWorkflowAgentState,
  workflowViewClone,
  workflowViewRecount,
  workflowViewStart,
  workflowViewUpsertAgent,
} from '../workflowView';
import {
  type ClaudeMonitorCard,
  extractMessageText,
  extractMonitorEventLines,
  num,
  pickTranscriptDir,
  str,
} from './claudeWire';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

export interface ClaudeWorkflowsHost {
  readonly emit: EngineEventSink;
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
  addBackgroundDurationMs: (ms: number) => void;
}

export class ClaudeWorkflows {
  readonly monitorCards = new Map<string, ClaudeMonitorCard>();
  readonly monitorTaskIdToToolUse = new Map<string, string>();
  readonly workflowViews = new Map<string, WorkflowRunView>();
  readonly workflowTaskIdToToolUse = new Map<string, string>();
  readonly workflowToolUseToTaskId = new Map<string, string>();
  activeWorkflowToolUseId: string | undefined;

  constructor(private readonly host: ClaudeWorkflowsHost) {}

  // ------------------------------------------------------------------ Monitor

  /** Monitor 事件通道（2.1.296 排队 user 消息投递事件）。返回 true 表示已认领。 */
  handleMonitorUserEvent(ev: Record<string, unknown>): boolean {
    const message = ev.message && typeof ev.message === 'object' ? (ev.message as Record<string, unknown>) : undefined;
    const valueRaw = ev.value ?? message?.value;
    const value = valueRaw && typeof valueRaw === 'object' ? (valueRaw as Record<string, unknown>) : undefined;
    const structuredRaw = ev.monitorEvent ?? message?.monitorEvent ?? value?.monitorEvent;
    const structured =
      structuredRaw && typeof structuredRaw === 'object' ? (structuredRaw as Record<string, unknown>) : undefined;
    const contentText = extractMessageText(message?.content);
    const bodyText = str(value?.body) ?? '';
    const summaryText = str(value?.summary) ?? '';
    if (!structured && !/Monitor event:|<event\b/i.test(`${contentText}\n${bodyText}\n${summaryText}`)) {
      return false;
    }

    const watchId =
      str(structured?.watchId) ??
      str(structured?.watch_id) ??
      str(structured?.taskId) ??
      str(structured?.task_id) ??
      str(value?.taskId) ??
      str(value?.task_id);
    let toolUseId = watchId ? this.monitorTaskIdToToolUse.get(watchId) : undefined;
    if (!toolUseId && !watchId && this.monitorCards.size === 1) {
      toolUseId = this.monitorCards.keys().next().value;
    }
    const entry = toolUseId ? this.monitorCards.get(toolUseId) : undefined;
    if (!entry || !toolUseId) {
      compatAudit.record('claude', 'unknown-event', 'monitorEvent:unmapped', ev);
      return true;
    }

    let lines: string[] = [];
    for (const candidate of [bodyText, contentText, summaryText]) {
      lines = extractMonitorEventLines(candidate);
      if (lines.length) break;
    }
    if (lines.length) {
      entry.eventCount += lines.length;
      const events = [...(entry.monitor.events ?? []), ...lines].slice(-50);
      entry.monitor = {
        ...entry.monitor,
        eventCount: entry.eventCount,
        lastEvent: events.at(-1),
        events,
      };
      const card = buildToolCard(
        {
          turnId: this.host.getTurnId(),
          toolCallId: toolUseId,
          title: entry.title,
          toolKind: 'other',
          toolName: 'Monitor',
          content: buildToolContent({ monitor: entry.monitor, background: true }),
        },
        { cwd: this.host.getCwd(), cleanTitle: 'execute-only' },
      );
      if (card) this.host.emit(card);
    }
    return true;
  }

  /** Monitor 工具的 `tool_result`：派发回执保活并记录 taskId；终态或拒绝时收卡。 */
  handleMonitorToolResult(
    id: string,
    turnId: number,
    isError: boolean,
    content: string | undefined,
    structuredToolUseResult: unknown,
  ): boolean {
    const monitorEntry = this.monitorCards.get(id);
    if (!monitorEntry) return false;
    const structured = asRecord(structuredToolUseResult) ?? {};
    const taskId =
      str(structured.taskId) ??
      str(structured.task_id) ??
      /Monitor started \(task ([^,)]+)/.exec(content ?? '')?.[1];
    const isDispatchReceipt = taskId != null || /Monitor started \(task /.test(content ?? '');
    if (isDispatchReceipt && !isError) {
      if (taskId) {
        monitorEntry.taskId = taskId;
        this.monitorTaskIdToToolUse.set(taskId, id);
      }
      const timeoutMs = num(structured.timeoutMs) ?? num(structured.timeout_ms);
      if (timeoutMs != null) monitorEntry.monitor = { ...monitorEntry.monitor, timeoutMs };
      return true;
    }
    this.monitorCards.delete(id);
    this.host.onMonitorSettled(id);
    if (taskId) this.monitorTaskIdToToolUse.delete(taskId);
    else if (monitorEntry.taskId) this.monitorTaskIdToToolUse.delete(monitorEntry.taskId);
    const exitCode = num(structured.exitCode) ?? num(structured.exit_code);
    const timedOut =
      structured.timedOut === true ||
      structured.timed_out === true ||
      /timed?\s*out|timeout/i.test(content ?? '');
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
      turnId,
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
  tryHandleMonitorNotification(ev: Record<string, unknown>): boolean {
    const taskId = str(ev.task_id);
    const monitorToolUseId =
      str(ev.tool_use_id) ?? (taskId ? this.monitorTaskIdToToolUse.get(taskId) : undefined);
    const monitorEntry = monitorToolUseId ? this.monitorCards.get(monitorToolUseId) : undefined;
    if (!monitorEntry || !monitorToolUseId) return false;

    if (taskId) this.monitorTaskIdToToolUse.delete(taskId);
    else if (monitorEntry.taskId) this.monitorTaskIdToToolUse.delete(monitorEntry.taskId);
    this.monitorCards.delete(monitorToolUseId);
    this.host.onMonitorSettled(monitorToolUseId);
    this.host.markBgReceiptTombstone?.(monitorToolUseId);

    const statusRaw = str(ev.status);
    const stopped = statusRaw === 'stopped';
    const failed = statusRaw === 'failed';
    const summary = str(ev.summary) ?? '';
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
      turnId: this.host.getTurnId(),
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
        turnId: this.host.getTurnId(),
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
  isWorkflowTask(ev: Record<string, unknown>): boolean {
    const taskId = str(ev.task_id);
    const toolUseId = str(ev.tool_use_id);
    return (
      (!!taskId && this.workflowTaskIdToToolUse.has(taskId)) ||
      (!!toolUseId && this.workflowToolUseToTaskId.has(toolUseId))
    );
  }

  /** system/task_started（local_workflow）→ 关联后台工作流并开/刷 WorkflowCard。 */
  handleWorkflowTaskStarted(ev: Record<string, unknown>): void {
    const taskId = str(ev.task_id);
    const toolUseId = str(ev.tool_use_id);
    if (!taskId || !toolUseId) return;
    this.workflowTaskIdToToolUse.set(taskId, toolUseId);
    this.workflowToolUseToTaskId.set(toolUseId, taskId);
    this.activeWorkflowToolUseId = toolUseId;
    const workflowName = str(ev.workflow_name);
    const view = this.ensureWorkflowView(
      toolUseId,
      workflowName || 'workflow',
      str(ev.description),
      { authoritative: workflowName !== undefined },
    );
    view.taskId = taskId;
    view.status = 'in_progress';
    this.host.registerBackground(toolUseId, view.name);
    this.emitWorkflow(toolUseId);
  }

  /** system/task_progress → 聚合后台工作流 token/工具/耗时 + 内嵌 workflow_progress[]。 */
  handleWorkflowTaskProgress(ev: Record<string, unknown>): void {
    const taskId = str(ev.task_id);
    const toolUseId = taskId ? this.workflowTaskIdToToolUse.get(taskId) : undefined;
    if (!toolUseId) return;
    const view = this.workflowViews.get(toolUseId);
    if (!view) return;
    const usage = ev.usage && typeof ev.usage === 'object' ? (ev.usage as Record<string, unknown>) : {};
    const totalTokens = num(usage.total_tokens) ?? 0;
    const toolUses = num(usage.tool_uses) ?? 0;
    const durationMs = num(usage.duration_ms) ?? 0;
    if (totalTokens > 0 || toolUses > 0 || durationMs > 0) {
      view.usage = { totalTokens, toolUses, durationMs };
    }
    const progress = ev.workflow_progress;
    if (Array.isArray(progress)) {
      for (const raw of progress) {
        if (!raw || typeof raw !== 'object') continue;
        const entry = raw as Record<string, unknown>;
        const t = str(entry.type);
        if (t === 'workflow_phase') this.ensureWorkflowPhase(view, entry);
        else if (t === 'workflow_agent') this.applyWorkflowAgentEntry(view, entry);
      }
    }
    this.emitWorkflow(toolUseId);
  }

  /** 顶层 workflow_agent 事件 → upsert 一个子代理成员并刷新卡。 */
  handleWorkflowAgent(ev: Record<string, unknown>): void {
    const toolUseId =
      this.activeWorkflowToolUseId ??
      (this.workflowViews.size === 1 ? this.workflowViews.keys().next().value : undefined);
    if (!toolUseId) return;
    const view = this.workflowViews.get(toolUseId);
    if (!view) return;
    this.applyWorkflowAgentEntry(view, ev);
    this.emitWorkflow(toolUseId);
  }

  private ensureWorkflowPhase(view: WorkflowRunView, entry: Record<string, unknown>): void {
    const rawTitle = str(entry.title) || str(entry.phaseTitle);
    const phaseIndex = num(entry.index) ?? num(entry.phaseIndex);
    if (!rawTitle && phaseIndex == null) return;
    const title = rawTitle || `Phase ${phaseIndex}`;
    if (view.phases.some((p) => p.title === title)) return;
    view.phases.push({ title, agents: [] });
  }

  private applyWorkflowAgentEntry(view: WorkflowRunView, ev: Record<string, unknown>): void {
    const agentId = str(ev.agentId) ?? str(ev.agent_id);
    if (!agentId) return;
    const phaseIndex = num(ev.phaseIndex);
    const phaseTitle = str(ev.phaseTitle);
    const label = str(ev.label) || agentId;
    const title = phaseTitle || (phaseIndex != null ? `Phase ${phaseIndex}` : undefined);
    let phase = title ? view.phases.find((p) => p.title === title) : undefined;
    if (!phase) {
      phase = { title: title || `Phase ${view.phases.length + 1}`, agents: [] };
      view.phases.push(phase);
    }
    const rawIsolation = str(ev.isolation);
    const isolation =
      rawIsolation === 'worktree' || rawIsolation === 'remote' ? rawIsolation : undefined;
    const patch: WorkflowRunView['phases'][number]['agents'][number] = {
      id: agentId,
      label,
      phaseIndex,
      phaseTitle: phaseTitle || undefined,
      state: mapWorkflowAgentState(str(ev.state)),
      model: str(ev.model) || undefined,
      attempt: num(ev.attempt),
      lastToolName: str(ev.lastToolName) || undefined,
      lastToolSummary: str(ev.lastToolSummary) || undefined,
      promptPreview: str(ev.promptPreview) || undefined,
      resultPreview: str(ev.resultPreview) || undefined,
      tokens: num(ev.tokens),
      toolCalls: num(ev.toolCalls),
      durationMs: num(ev.durationMs),
      agentType: str(ev.agentType) || undefined,
      isolation,
      startedAt: num(ev.startedAt),
      lastProgressAt: num(ev.lastProgressAt),
      cached: ev.cached === true ? true : undefined,
      error: str(ev.error) || undefined,
      blocked: ev.blocked === true ? true : undefined,
    };
    workflowViewUpsertAgent(phase, patch);
    workflowViewRecount(view);
  }

  /** system/task_notification（workflow）→ WorkflowCard 终态收尾 + 成员调用估算入池。 */
  handleWorkflowTaskNotification(ev: Record<string, unknown>): void {
    const taskId = str(ev.task_id);
    const toolUseId =
      str(ev.tool_use_id) ||
      (taskId ? this.workflowTaskIdToToolUse.get(taskId) : undefined) ||
      this.activeWorkflowToolUseId;
    if (!toolUseId) return;
    const view = this.workflowViews.get(toolUseId);
    if (!view) return;
    const statusRaw = str(ev.status);
    const terminal = statusRaw === 'completed' ? 'completed' : statusRaw === 'failed' ? 'failed' : 'canceled';
    Object.assign(view, settleWorkflowView(view, terminal));
    view.summary = str(ev.summary) || view.summary;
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
    structuredToolUseResult: unknown,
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
        pickTranscriptDir(structuredToolUseResult) ??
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
    const card = buildToolCard(
      {
        turnId: this.host.getTurnId(),
        toolCallId: toolUseId,
        title: view.name,
        toolKind: 'workflow',
        toolName: 'Workflow',
        status: view.status,
        content: buildToolContent({ workflow: workflowViewClone(view) }),
      },
      { cwd: this.host.getCwd(), cleanTitle: 'execute-only' },
    );
    if (card) this.host.emit(card);
  }

  private cleanupWorkflow(toolUseId: string): void {
    const taskId = this.workflowToolUseToTaskId.get(toolUseId);
    if (taskId) this.workflowTaskIdToToolUse.delete(taskId);
    this.workflowToolUseToTaskId.delete(toolUseId);
    if (this.activeWorkflowToolUseId === toolUseId) this.activeWorkflowToolUseId = undefined;
    this.workflowViews.delete(toolUseId);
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
    this.activeWorkflowToolUseId = undefined;
  }

  /** workflow 终态入账（只喂 calls 与墙钟，成员 token 已含在进程级 modelUsage 中）。 */
  private feedWorkflowCalls(view: WorkflowRunView): void {
    const runMs = view.usage?.durationMs ?? 0;
    if (runMs > 0) this.host.addBackgroundDurationMs(runMs);
    let perAgent = 0;
    for (const phase of view.phases) {
      for (const a of phase.agents) {
        const toolCalls = a.toolCalls ?? 0;
        if (toolCalls <= 0 && !(a.tokens ?? 0)) continue;
        const calls = 1 + toolCalls;
        this.host.backgroundUsage.add(undefined, { calls, callsEstimated: true, model: a.model || undefined });
        perAgent += calls;
      }
    }
    if (perAgent > 0) return;
    const toolUses = view.usage?.toolUses ?? 0;
    if (toolUses > 0) this.host.backgroundUsage.add(undefined, { calls: toolUses, callsEstimated: true });
  }
}
