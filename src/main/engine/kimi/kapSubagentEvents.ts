/**
 * Kimi KAP 子代理卡片生命周期/过程流、扁平 task/task.list 帧投影，
 * 以及 background.task.* 计数与明细台账管理。
 */

import type { ToolCallStatus } from '@shared/types';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { BackgroundLedger } from '../backgroundLedger';
import {
  SubagentCardKernelController,
  type BackgroundKernelProfile,
  type CanonicalFrameSink,
  type SubagentCardKernelProfile,
} from '../ir';
import { SubagentStream, type SubagentProgressFrame } from '../subagentStream';
import {
  decodeKapSubagentCancelFrame,
  decodeKapSubagentSpawnFrame,
  decodeKapSubagentTerminalFrame,
} from './kimiWireDecoder';
import {
  buildKapBackgroundTaskDetail,
  kapBackgroundTaskDetailId,
  kapBackgroundTaskTerminalStatus,
} from './kapBackgroundTaskDetail';
import {
  buildKapTask,
  buildKapTaskListEntries,
  dropKapPendingTaskFrames,
  kapTaskStateFromFrame,
  parkKapPendingTaskFrame,
  type KapAuditSummary,
  type KapPendingTaskFrame,
} from './kapCommon';
import { decideSubagentPlacement } from './kapSubagentPolicy';
import {
  KapSubagentHistory,
  pushSubagentNotice,
  pushSubagentProgress,
  pushSubagentText,
  pushSubagentUsage,
} from './kapSubagentHistory';
import { displaySummary, mapTodoEntries, type KapToolView } from './kapToolView';
import type { KapTranscriptIngress, TranscriptTask } from './kapTranscriptIngress';
import { TOWER_WORKER_PROFILE, TowerBackground } from './towerBackground';

type Json = Record<string, unknown>;

export const KAP_MAIN_AGENT_ID = 'main';

const BG_PENDING_TIMEOUT_MS = 30_000;
const BG_WAIT_TITLE_RE = /[Ww]aiting up to [\d.]+\s*s for task (\S+)/;

export interface SubagentView {
  toolCallId: string;
  title: string;
  turnId?: number;
  model?: string;
  agentType?: string;
  cancelled?: boolean;
  usageSteps?: number;
  usageTakenByTask?: boolean;
  stream: SubagentStream;
}

export interface KapSubagentEventsHost {
  emitFrame: CanonicalFrameSink;
  displayView(display: Json | undefined): KapToolView;
  getCwd(): string;
  getSessionId(): string;
  getTurnId(): number;
  getCurrentTurn(): number;
  getWireGen(): number;
  isDisposed(): boolean;
  isTerminated(): boolean;
  feedWatchdog(): void;
  audit(kind: string, summary: KapAuditSummary): void;
  api(method: string, path: string, body?: unknown): Promise<Json>;
  markSubagentHistoryReady(agentId: string): void;
  applyTaskFrame(task: TranscriptTask, meta: Parameters<KapTranscriptIngress['applyTaskFrame']>[1]): void;
  applyTaskList(ownerAgentId: string, entries: TranscriptTask[], rejected: string[]): void;
  addStepUsage(u: Json | undefined, opts?: { calls?: number; model?: string }, turnId?: number): void;
  backgroundProfile?: BackgroundKernelProfile;
  subagentCardProfile?: SubagentCardKernelProfile;
}

export class KapSubagentEvents {
  readonly bg: BackgroundLedger;
  readonly cardKernel: SubagentCardKernelController;
  readonly towerMembers = new Map<string, boolean>();
  readonly towerBackground: TowerBackground;
  readonly towerToolNames = new Map<string, string>();
  readonly subagents = new Map<string, SubagentView>();
  readonly agentToolCalls = new Set<string>();
  readonly agentCallNames = new Map<string, string>();
  readonly pendingTaskFrames = new Map<string, KapPendingTaskFrame>();
  readonly bgReceiptToolCalls = new Set<string>();
  readonly bgTaskNames = new Map<string, string>();
  readonly pendingToolTitles = new Map<string, string>();
  readonly bgTaskDetailIds = new Set<string>();
  readonly terminalTaskTombstones = new Set<string>();
  readonly turnBindings = new Map<string, number>();

  private readonly subagentHistory: KapSubagentHistory;

  constructor(private readonly host: KapSubagentEventsHost) {
    this.cardKernel = new SubagentCardKernelController(
      this.host.subagentCardProfile ?? {
        cardMode: 'patch',
        closeDebounceMs: 0,
        splitCardsSupported: false,
        emitCancelOnInterrupt: true,
      },
      (frame) => {
        if (frame.kind !== 'tool.upsert') return;
        const c = frame.content;
        const patchContent = c?.progress
          ? { progress: c.progress }
          : c?.subagent
            ? { subagent: c.subagent }
            : c;
        this.host.emitFrame({
          kind: 'tool.upsert',
          mode: 'patch',
          turnId: frame.turnId,
          toolCallId: frame.toolCallId,
          ...(patchContent === undefined ? {} : { content: patchContent }),
        });
      },
    );
    this.bg = new BackgroundLedger(
      {
        emit: (s) => this.host.emitFrame({ kind: 'background.status', ...s }),
        log: (message, fields) =>
          log.warn('engine.kimi', message, { sessionId: this.host.getSessionId(), ...fields }),
      },
      this.host.backgroundProfile ?? { pendingChannel: true, pendingTtlMs: BG_PENDING_TIMEOUT_MS },
    );
    this.towerBackground = new TowerBackground({
      bg: this.bg,
      members: this.towerMembers,
      emitMembers: (running, total) => this.host.emitFrame({ kind: 'tower.members', running, total }),
      cancel: (agentId) => this.onSubagentLifecycle('subagent.cancelled', { subagentId: agentId }),
    });
    this.subagentHistory = new KapSubagentHistory({
      getView: (agentId) => this.subagents.get(agentId),
      api: (method, path) => this.host.api(method, path),
      pushNotice: (view, text, level) => view.stream.pushNotice(text, level),
      markHistoryReady: (agentId) => this.host.markSubagentHistoryReady(agentId),
      audit: (kind, summary) => this.host.audit(kind, summary),
      sessionId: () => this.host.getSessionId(),
    });
  }

  onTaskFrame(msg: Json): void {
    if (this.host.isDisposed() || this.host.isTerminated()) return;
    if (String(msg.session_id ?? '') !== this.host.getSessionId()) {
      this.host.audit('protocol-mismatch', { kind: 'task', id: 'session' });
      return;
    }
    this.host.feedWatchdog();
    const taskId = String(msg.task_id ?? '');
    const kind = String(msg.kind ?? '');
    if (!taskId) {
      this.host.audit('protocol-mismatch', { kind: 'task', id: '' });
      return;
    }
    if (kind !== 'subagent') {
      this.applyTaskFrame(msg);
      return;
    }
    const childAgentId = String(msg.child_agent_id ?? '');
    if (!childAgentId) {
      this.host.audit('protocol-mismatch', { kind: 'task', id: taskId });
      return;
    }
    const ownerAgentId = String(msg.agent_id ?? '') || KAP_MAIN_AGENT_ID;
    const parentToolCallId = String(msg.parent_tool_call_id ?? '');
    if (ownerAgentId === KAP_MAIN_AGENT_ID && parentToolCallId !== '') {
      const known =
        this.agentToolCalls.has(parentToolCallId) ||
        [...this.subagents.values()].some((view) => view.toolCallId === parentToolCallId);
      if (!known) {
        for (const evicted of parkKapPendingTaskFrame(this.pendingTaskFrames, taskId, {
          agentId: ownerAgentId,
          parentToolCallId,
          frame: msg,
        })) {
          this.host.audit('protocol-mismatch', { kind: 'task-parked-evicted', id: evicted });
        }
        return;
      }
    }
    this.applyTaskFrame(msg);
  }

  flushPendingTaskFrames(toolCallId: string): void {
    if (!toolCallId || this.pendingTaskFrames.size === 0) return;
    for (const [taskId, pending] of [...this.pendingTaskFrames]) {
      if (pending.parentToolCallId !== toolCallId) continue;
      this.pendingTaskFrames.delete(taskId);
      this.applyTaskFrame(pending.frame);
    }
  }

  onTaskListFrame(msg: Json): void {
    if (this.host.isDisposed() || this.host.isTerminated()) return;
    if (String(msg.session_id ?? '') !== this.host.getSessionId()) {
      this.host.audit('protocol-mismatch', { kind: 'task.list', id: 'session' });
      return;
    }
    this.host.feedWatchdog();
    if (!Array.isArray(msg.tasks)) {
      this.host.audit('protocol-mismatch', { kind: 'task.list', id: 'tasks' });
      return;
    }
    const ownerAgentId = String(msg.agent_id ?? '') || KAP_MAIN_AGENT_ID;
    const { entries, rejected } = buildKapTaskListEntries(
      msg.tasks,
      this.host.getCwd(),
      (rec, taskId) => this.taskStateFromFrame(rec, taskId),
      (id) => this.host.audit('protocol-mismatch', { kind: 'task.list', id }),
    );
    dropKapPendingTaskFrames(this.pendingTaskFrames, ownerAgentId);
    log.debug('engine.kimi', 'kap task.list', {
      sessionId: this.host.getSessionId(),
      agentId: ownerAgentId,
      count: entries.length,
      rejected: rejected.length,
    });
    this.host.applyTaskList(ownerAgentId, entries, rejected);
  }

  private applyTaskFrame(msg: Json): void {
    const taskId = String(msg.task_id ?? '');
    if (!taskId) return;
    const state = this.taskStateFromFrame(msg, taskId);
    if (!state) return;
    const task = buildKapTask(msg, taskId, state, this.host.getCwd());
    if (!task) {
      this.host.audit('protocol-mismatch', { kind: 'task', id: taskId });
      return;
    }
    const parentToolCallId = String(msg.parent_tool_call_id ?? '');
    const swarmIndex =
      typeof msg.swarm_index === 'number' && Number.isFinite(msg.swarm_index) ? msg.swarm_index : undefined;
    const displayName = parentToolCallId === '' ? undefined : this.agentCallNames.get(parentToolCallId);
    this.host.applyTaskFrame(task, {
      ownerAgentId: String(msg.agent_id ?? '') || KAP_MAIN_AGENT_ID,
      ...(parentToolCallId === ''
        ? {}
        : {
            parent: {
              parentToolCallId,
              ...(swarmIndex === undefined ? { role: 'child' as const } : { role: 'member' as const, order: swarmIndex }),
              ...(displayName === undefined ? {} : { displayName }),
            },
          }),
    });
  }

  private taskStateFromFrame(msg: Json, taskId: string): TranscriptTask['state'] | undefined {
    const probe = kapTaskStateFromFrame(msg);
    if (probe.mismatch) this.host.audit('protocol-mismatch', { kind: 'task', id: taskId });
    return probe.state;
  }

  onSubagentLifecycle(type: string, p: Json): void {
    const id = String(p.subagentId ?? p.agentId ?? '');
    if (!id) return;
    const turnId = this.host.getCurrentTurn();
    if (type === 'subagent.spawned') {
      const idx = p.swarmIndex == null ? undefined : Number(p.swarmIndex);
      const rawName = p.subagentName == null ? undefined : String(p.subagentName);
      const desc = p.description == null ? '' : String(p.description);
      const parentTc = String(p.parentToolCallId ?? '');
      const policy = decideSubagentPlacement({
        agentId: id,
        subagentName: rawName,
        description: desc,
        taskDetached: p.runInBackground === true,
        parentToolCallId: parentTc,
        parentFrameAgentId: p.parentFrameAgentId == null ? undefined : String(p.parentFrameAgentId),
        swarmRole: p.swarmRole as 'child' | 'member' | undefined,
        swarmIndex: idx,
        parentCardTaken: [...this.subagents.values()].some((v) => v.toolCallId === parentTc),
        knownParentTool: p.v2 === true ? parentTc !== '' : this.agentToolCalls.has(parentTc),
      });
      const spawnResult = this.towerBackground.spawn({
        agentId: id,
        profile: rawName ?? '',
        parentToolCallId: parentTc,
        runInBackground: p.runInBackground === true,
        title: desc || policy.title,
      });
      if (spawnResult === 'duplicate') return;
      const spawnAccepted = spawnResult === 'accepted';
      if (spawnAccepted && p.runInBackground === true && parentTc !== '') this.bgReceiptToolCalls.add(parentTc);
      const adopt = policy.placement === 'merge-parent';
      const toolCallId = adopt ? parentTc : `subagent:${id}`;
      const view: SubagentView = {
        toolCallId,
        title: policy.title,
        turnId,
        ...(p.model == null ? {} : { model: String(p.model) }),
        ...(rawName === TOWER_WORKER_PROFILE ? { agentType: rawName } : {}),
        stream: new SubagentStream({
          emit: (frame) => this.emitSubagentProgress(toolCallId, frame),
        }),
      };
      if (spawnAccepted) {
        this.subagents.set(id, view);
        void this.subagentHistory.seed(id).catch(() => undefined);
      } else {
        this.subagents.get(id)?.stream.close();
        this.subagents.delete(id);
      }
      if (adopt) this.agentToolCalls.delete(parentTc);
      const spawnFrame = decodeKapSubagentSpawnFrame({
        turnId,
        toolCallId: view.toolCallId,
        title: policy.title,
        accepted: spawnAccepted,
        model: p.model,
        rawName,
        runInBackground: p.runInBackground === true,
        adopt,
        childAgentId: id,
      });
      this.cardKernel.submit({
        kind: 'subagent.signal',
        phase: spawnAccepted ? 'opened' : 'cancelled',
        toolCallId: view.toolCallId,
        turnId,
        subagentId: id,
        title: policy.title,
        toolName: 'subagent',
        ...(p.model == null ? {} : { model: String(p.model) }),
        ...(rawName === TOWER_WORKER_PROFILE ? { agentType: rawName } : {}),
        ...(spawnAccepted ? { ids: [id] } : {}),
        transcriptIds: [id],
        ...(spawnAccepted ? { isBackground: p.runInBackground === true || !adopt } : { isBackground: false }),
        emitFrame: false,
      });
      if (spawnFrame) this.host.emitFrame(spawnFrame);
      return;
    }
    const view = this.subagents.get(id);
    if (!view) return;
    if (type === 'subagent.started') return;
    if (type === 'subagent.model.updated') {
      const model = p.model == null ? '' : String(p.model);
      if (!model || view.model === model) return;
      view.model = model;
      this.cardKernel.submit({
        kind: 'subagent.signal',
        phase: 'meta',
        toolCallId: view.toolCallId,
        turnId: view.turnId ?? turnId,
        model,
        ...(view.agentType === undefined ? {} : { agentType: view.agentType }),
      });
      return;
    }
    if (type === 'subagent.suspended') {
      view.stream.setLine(`${L('已挂起：', 'Suspended: ')}${String(p.reason ?? '')}`, { force: true });
      return;
    }
    view.stream.close();
    this.subagents.delete(id);
    this.towerBackground.settleMember(id);
    const terminal: ToolCallStatus =
      type === 'subagent.completed' ? 'completed' : type === 'subagent.failed' ? 'failed' : 'canceled';
    const usage = p.usage as Json | undefined;
    if (!(view.usageSteps ?? 0) && !view.usageTakenByTask) {
      this.host.addStepUsage(usage, { model: view.model }, view.turnId ?? turnId);
      if (usage) view.usageTakenByTask = true;
    }
    const summaryText =
      type === 'subagent.completed'
        ? String(p.resultSummary ?? '')
        : type === 'subagent.failed'
          ? String(p.error ?? '')
          : '';
    const settledSubagent = {
      transcriptIds: [id],
      ...(view.model === undefined ? {} : { model: view.model }),
      ...(view.agentType === undefined ? {} : { agentType: view.agentType }),
    };
    this.cardKernel.submit({
      kind: 'subagent.signal',
      phase: 'settled',
      toolCallId: view.toolCallId,
      turnId: view.turnId ?? turnId,
      status: terminal === 'failed' ? 'failed' : terminal === 'canceled' ? 'canceled' : 'completed',
      ids: [],
      summary: summaryText || undefined,
      isBackground: false,
      receipt: false,
      immediate: true,
      emitFrame: false,
    });
    const terminalFrame = decodeKapSubagentTerminalFrame({
      turnId: view.turnId ?? turnId,
      toolCallId: view.toolCallId,
      status: terminal,
      summaryText,
      subagent: settledSubagent,
    });
    if (terminalFrame) this.host.emitFrame(terminalFrame);
  }

  onSubagentStream(type: string, p: Json, view: SubagentView): void {
    if (type === 'subagent.notice') {
      pushSubagentNotice(view, p);
      return;
    }
    if (type === 'tool.progress') {
      pushSubagentProgress(view, p);
      return;
    }
    if (type === 'assistant.delta' || type === 'thinking.delta') {
      pushSubagentText(view, type, p);
      return;
    }
    if (type === 'tool.call.started') {
      if (String(p.name ?? '') === 'TodoList') {
        const todos = (p.args as Json | undefined)?.todos;
        if (Array.isArray(todos)) {
          this.host.emitFrame({
            kind: 'plan.update',
            turnId: view.turnId ?? this.host.getCurrentTurn(),
            entries: mapTodoEntries(todos) ?? [],
          });
        }
        return;
      }
      const displayText = displaySummary(p.display);
      const rawName = p.name == null ? undefined : String(p.name);
      const summary = displayText || (rawName ?? '');
      if (summary) view.stream.setLine(`⚙ ${summary}`, { force: true });
      view.stream.clearLineSource();
      const toolCallId = p.toolCallId == null ? undefined : String(p.toolCallId);
      const input = p.args == null ? '' : JSON.stringify(p.args);
      const toolKind = this.host.displayView(p.display as Json | undefined).toolKind ?? 'other';
      const patch = {
        ...(displayText ? { text: displayText } : {}),
        ...(rawName ? { toolName: rawName } : {}),
        ...(input ? { input } : {}),
        ...(toolKind !== 'other' ? { toolKind } : {}),
      };
      // KAP 对同一 toolCallId 先发裸 started（仅工具名），入参/display 就绪后再发一次
      // enriched tool.call.started：二次到达原地 patch 同 seq 条目，绝不再 push 第二条
      // （否则前一条永久停在 in_progress 且步数翻倍）。
      if (!toolCallId || !view.stream.patchTool(toolCallId, patch)) {
        view.stream.pushToolCall({
          text: displayText || rawName || 'tool',
          ...(rawName ? { toolName: rawName } : {}),
          input,
          toolCallId,
          toolKind,
        });
      }
      return;
    }
    if (type === 'tool.result') {
      view.stream.pushToolResult({
        text: String(p.name ?? ''),
        output: String(p.output ?? ''),
        toolCallId: p.toolCallId == null ? undefined : String(p.toolCallId),
        ok: p.isError !== true,
      });
      return;
    }
    if (type === 'turn.step.completed') {
      pushSubagentUsage(view, p, (usage, calls) =>
        this.host.addStepUsage(usage, { calls, model: view.model }, view.turnId),
      );
    }
  }

  private emitSubagentProgress(toolCallId: string, frame: SubagentProgressFrame): void {
    const owner = [...this.subagents.values()].find((view) => view.toolCallId === toolCallId);
    const turnId = owner?.turnId ?? this.host.getCurrentTurn();
    this.cardKernel.submit({
      kind: 'subagent.signal',
      phase: 'progress',
      toolCallId,
      turnId,
      ...(frame.line !== undefined ? { line: frame.line } : {}),
      ...(frame.transcript ? { transcript: frame.transcript } : {}),
    });
  }

  cancelOpenSubagentCards(): void {
    const cancelText = L('结果未送达（事件流已断开，不再跟踪）', 'Result not delivered (event stream lost; tracking stopped)');
    this.cardKernel.submit({
      kind: 'subagent.control',
      op: 'cancel-all',
      turnId: this.host.getTurnId(),
      cancelText,
      forceEmit: false,
    });
    for (const [id, view] of this.subagents) {
      if (view.cancelled) continue;
      view.cancelled = true;
      view.stream.close();
      const cancelFrame = decodeKapSubagentCancelFrame({
        turnId: view.turnId ?? this.host.getTurnId(),
        toolCallId: view.toolCallId,
        cancelText,
        subagent: {
          transcriptIds: [id],
          ...(view.model === undefined ? {} : { model: view.model }),
          ...(view.agentType === undefined ? {} : { agentType: view.agentType }),
        },
      });
      if (cancelFrame) this.host.emitFrame(cancelFrame);
    }
  }

  cancelSubagentCoalescers(): void {
    for (const view of this.subagents.values()) view.stream.cancel();
  }

  rewriteBgWaitTitle(title: string): string {
    const m = BG_WAIT_TITLE_RE.exec(title);
    if (!m) return title;
    const name = this.bgTaskNames.get(m[1]!.replace(/[.,;:]$/, ''));
    if (!name) return title;
    return L(`等待后台任务：${name}`, `Waiting for background task: ${name}`);
  }

  onBackgroundTask(type: string, p: Json): void {
    const info = (p.info ?? {}) as Json;
    const title = info.description == null ? undefined : String(info.description);
    const taskId = info.taskId == null ? '' : String(info.taskId);
    const towerHandled = this.towerBackground.handleTask(type, info, title);
    const wireGen = this.host.getWireGen();
    if (type === 'background.task.started') {
      if (taskId && this.terminalTaskTombstones.has(`g${wireGen}:${taskId}`)) return;
      if (!towerHandled) {
        if (taskId) this.bg.register(`g${wireGen}:${taskId}`, title === undefined ? undefined : { title });
        else this.bg.register();
        this.upsertBackgroundTaskDetail(info);
      }
      if (taskId && title !== undefined) this.bgTaskNames.set(taskId, title);
      return;
    }
    if (!towerHandled) {
      if (taskId) this.settleKapTask(taskId, title);
      else this.bg.settle({ title, onUnderflow: 'compensate' });
      this.settleBackgroundTaskDetail(info);
    }
  }

  private upsertBackgroundTaskDetail(info: Json): void {
    const task = buildKapBackgroundTaskDetail(info);
    if (!task || this.bgTaskDetailIds.has(task.id)) return;
    this.bgTaskDetailIds.add(task.id);
    this.host.emitFrame({ kind: 'background.task.upsert', task });
  }

  private settleBackgroundTaskDetail(info: Json): void {
    const taskId = info.taskId == null ? '' : String(info.taskId);
    if (!taskId) return;
    const id = kapBackgroundTaskDetailId(taskId);
    if (!this.bgTaskDetailIds.delete(id)) return;
    this.host.emitFrame({
      kind: 'background.task.settled',
      taskId: id,
      status: kapBackgroundTaskTerminalStatus(info.status),
    });
  }

  private settleKapTask(taskId: string, title?: string): void {
    const key = `g${this.host.getWireGen()}:${taskId}`;
    if (this.terminalTaskTombstones.has(key)) return;
    this.terminalTaskTombstones.add(key);
    if (this.terminalTaskTombstones.size > 1024) {
      const oldest = this.terminalTaskTombstones.values().next().value;
      if (oldest !== undefined) this.terminalTaskTombstones.delete(oldest);
    }
    if (this.bg.settle({ key, title, onUnderflow: 'compensate' })) return;
    this.bg.settle({ title, onUnderflow: 'compensate' });
  }

  resetBackgroundTaskDetails(): void {
    if (this.bgTaskDetailIds.size === 0) return;
    this.bgTaskDetailIds.clear();
    this.host.emitFrame({ kind: 'background.task.reset' });
  }

  drainLedgerForGeneration(): void {
    this.bg.rollback();
    this.resetBackgroundTaskDetails();
    this.towerBackground.resetGeneration();
    this.terminalTaskTombstones.clear();
    this.turnBindings.clear();
  }

  terminateCleanup(): void {
    this.cancelOpenSubagentCards();
    this.subagents.clear();
    this.agentToolCalls.clear();
    this.agentCallNames.clear();
    this.pendingTaskFrames.clear();
    this.bgReceiptToolCalls.clear();
    this.bgTaskNames.clear();
    this.pendingToolTitles.clear();
    this.towerBackground.reset();
    this.bg.rollback();
    this.cardKernel.submit({ kind: 'subagent.control', op: 'reset' });
    this.resetBackgroundTaskDetails();
  }

  disposeCleanup(): void {
    this.bg.suspendPendingTtl();
    this.cardKernel.submit({ kind: 'subagent.control', op: 'reset' });
    this.cancelSubagentCoalescers();
    this.subagents.clear();
    this.agentToolCalls.clear();
    this.agentCallNames.clear();
    this.pendingTaskFrames.clear();
    this.bgReceiptToolCalls.clear();
    this.bgTaskNames.clear();
    this.pendingToolTitles.clear();
  }

  hasPendingBackground(): boolean {
    return this.bg.hasPending();
  }

  keyForTurn(agentId: string, wireTurnId: string): string {
    return `${agentId}:${wireTurnId}`;
  }
}

export { BG_WAIT_TITLE_RE };
