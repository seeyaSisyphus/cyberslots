/**
 * antigravityWorkflow — AGY `run_workflow` 聚合卡的运行时协调器。
 *
 * 只持有 workflow 自己的台账：ACP callId / transcript `tx_step_N` 别名、run 视图、
 * 官方 task log 轮询、有界 drain、成员子转录累计水位、后台用量池与 rail 生命周期。
 * 事件出口、共享 BackgroundLedger、看门狗与 IO 全部经窄 host 注入；本模块不碰 ACP
 * watcher，也不另造一套 Workflow UI。
 */
import type { BackgroundTaskStatus, BackgroundTaskView } from '@shared/backgroundTask';
import type { ToolCallStatus, WorkflowAgentView, WorkflowPhaseView, WorkflowRunView } from '@shared/types';
import {
  settleWorkflowView,
  workflowViewHasActiveMembers,
  type WorkflowTerminalStatus,
} from '@shared/workflowSettle';

import type { CanonicalFrame, CanonicalToolUpsertFrame } from '../ir';
import type { GenTiming } from '../turnUsage';
import { buildToolContent } from '../toolCard';
import {
  workflowViewAddUsage,
  workflowViewClone,
  workflowViewRecount,
  workflowViewStart,
} from '../workflowView';
import { acpToolOutputText, antigravityArg } from './antigravityAcp';
import {
  antigravityBackgroundTaskId,
  shouldExpectBackgroundContinuation,
  taskCompletionOutcome,
  type AntigravityTaskCompletion,
} from './antigravityBackgroundTask';
import type { AntigravityWorkflowTaskBinding } from './antigravityTranscriptWatch';
import {
  ANTIGRAVITY_WORKFLOW_TOOL_NAME,
  isAntigravityWorkflowPendingAgentId,
  isAntigravityWorkflowTool,
  parseAntigravityWorkflowChildTranscript,
  parseAntigravityWorkflowCompletionLogs,
  parseAntigravityWorkflowTaskLog,
  type AntigravityWorkflowChildSnapshot,
  type AntigravityWorkflowLogs,
} from './antigravityWorkflowLog';

export const DEFAULT_WORKFLOW_POLL_MS = 350;
export const DEFAULT_WORKFLOW_DRAIN_MS = 30_000;
export const DEFAULT_WORKFLOW_MAX_STALL_MS = 6 * 60 * 60 * 1000;
const RETIRED_RUN_LIMIT = 64;
const RETIRED_ALIAS_LIMIT = 256;

const WORKFLOW_FALLBACK_NAME = 'run_workflow';
const WORKFLOW_HEADER_RE = /Workflow "[^"]*" (completed|failed|canceled|cancelled)\./;
const TASK_DESCRIPTION_RE = /^Task Description:[ \t]*(.+)$/m;
const TASK_LOG_FOOTER_RE = /(?:\r?\n)?Log:[^\r\n]*\s*$/i;
const TASK_EXEC_ERR_PREFIX_RE = /^Encountered error in tool execution:[ \t]*/i;

export interface AntigravityWorkflowHost {
  emitFrame(frame: CanonicalFrame): void;
  holdTool(key: string): void;
  releaseTool(key: string): void;
  registerBg(key: string, opts: { title: string }): boolean;
  revokeBg?(key: string): boolean | void;
  settleBg(opts: {
    key: string;
    onUnderflow: 'ignore' | 'compensate';
    expectContinuation?: boolean;
  }): void;
  readTaskLog(taskId: string): { path: string; text: string; size?: number; mtimeMs?: number } | undefined;
  readChildTranscript(
    childId: string,
    knownRevision?: string,
  ): { path: string; text: string; size?: number; mtimeMs?: number } | undefined;
  /** 活跃回合内只读增量探测本轮 `run_workflow` 后台 `task-<n>` 绑定（不推进转录消费游标）。 */
  discoverWorkflowBindings?(): readonly AntigravityWorkflowTaskBinding[];
  addBackgroundUsage(
    delta: { input: number; cacheRead: number; output: number },
    opts: { calls?: number; toolCalls?: number; model?: string; timing: GenTiming },
  ): void;
  isTurnActive(): boolean;
  isDisposed(): boolean;
  continueTurn(reason: string): void;
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  log?(message: string, data?: Record<string, unknown>): void;
}

export interface AntigravityWorkflowCoordinatorOptions {
  pollMs?: number;
  drainMs?: number;
  maxStallMs?: number;
}

export interface AntigravityWorkflowToolUpdate {
  id: string;
  update: Record<string, unknown>;
  rawInput?: Record<string, unknown>;
  isUpdate: boolean;
  status?: ToolCallStatus;
  turnId: number;
}

interface MemberWatermark {
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  plannerCalls: number;
  toolCalls: number;
  generationMs: number;
}

interface WorkflowRun {
  cardId: string;
  turnId: number;
  fingerprint: string;
  view: WorkflowRunView;
  aliases: Set<string>;
  acpCallId: string | undefined;
  transcriptClaimed: boolean;
  transcriptStepIndex: number | undefined;
  taskId: string | undefined;
  ledgerKey: string;
  railId: string;
  railTitle: string | undefined;
  registered: boolean;
  final: boolean;
  acpCompleted: boolean;
  pollTimer: unknown;
  drainTimer: unknown;
  lastTaskLogText: string | undefined;
  lastProgressAt: number;
  startedAt: number;
  watermarks: Map<string, MemberWatermark>;
  memberRevisions: Map<string, string>;
  memberResults: Map<string, string>;
}

const ZERO_WATERMARK: MemberWatermark = {
  inputTokens: 0,
  cacheReadTokens: 0,
  outputTokens: 0,
  plannerCalls: 0,
  toolCalls: 0,
  generationMs: 0,
};

function fingerprintOf(rawInput: Record<string, unknown> | undefined): string {
  const description = antigravityArg(rawInput, 'Description', 'description') ?? '';
  const script =
    antigravityArg(rawInput, 'Script', 'script', 'ScriptPath', 'script_path') ?? '';
  return `${description}\u0000${script}`;
}

function workflowNameOf(rawInput: Record<string, unknown> | undefined): string {
  return (
    antigravityArg(rawInput, 'Description', 'description')?.trim() || WORKFLOW_FALLBACK_NAME
  );
}

function railStatusOf(status: WorkflowTerminalStatus): BackgroundTaskStatus {
  if (status === 'completed') return 'completed';
  if (status === 'canceled') return 'canceled';
  return 'failed';
}

function completionStatusOf(text: string | undefined): WorkflowTerminalStatus | undefined {
  if (!text) return undefined;
  const match = WORKFLOW_HEADER_RE.exec(text);
  if (!match) return undefined;
  if (match[1] === 'completed') return 'completed';
  if (match[1] === 'failed') return 'failed';
  return 'canceled';
}

function terminalStatusOf(task: AntigravityTaskCompletion): WorkflowTerminalStatus {
  if (task.canceled) return 'canceled';
  if (task.failed) return 'failed';
  const fromText = completionStatusOf(task.text);
  if (fromText) return fromText;
  return taskCompletionOutcome(task) === 'failed' ? 'failed' : 'completed';
}

function taskFailureErrorOf(task: AntigravityTaskCompletion): string | undefined {
  if (!task.failed) return undefined;
  const cleaned = task.output
    .replace(TASK_LOG_FOOTER_RE, '')
    .replace(TASK_EXEC_ERR_PREFIX_RE, '')
    .trim();
  return cleaned || undefined;
}

function allAgents(view: WorkflowRunView): WorkflowAgentView[] {
  return view.phases.flatMap((phase) => phase.agents);
}

function memberIds(view: WorkflowRunView): string[] {
  return [...new Set(
    allAgents(view)
      .map((agent) => agent.id)
      .filter((id) => !isAntigravityWorkflowPendingAgentId(id)),
  )];
}

function agentCount(phases: readonly WorkflowPhaseView[]): number {
  return phases.reduce((total, phase) => total + phase.agents.length, 0);
}

function rememberBounded(set: Set<string>, value: string, limit: number): void {
  set.add(value);
  while (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function findAgents(view: WorkflowRunView, childId: string): WorkflowAgentView[] {
  const matches: WorkflowAgentView[] = [];
  for (const phase of view.phases) {
    for (const agent of phase.agents) if (agent.id === childId) matches.push(agent);
  }
  return matches;
}

function memberResultKey(agent: WorkflowAgentView): string {
  return `${agent.phaseIndex ?? -1}\u0000${agent.id}`;
}

function transcriptStepIndexOf(id: string): number | undefined {
  const match = /^tx_step_(\d+)$/.exec(id);
  if (!match) return undefined;
  const stepIndex = Number(match[1]);
  return Number.isSafeInteger(stepIndex) ? stepIndex : undefined;
}

export class AntigravityWorkflowCoordinator {
  private readonly runs = new Map<string, WorkflowRun>();
  private readonly byAlias = new Map<string, WorkflowRun>();
  private readonly retiredAliases = new Set<string>();
  private readonly retiredTasks = new Set<string>();
  private readonly retiredFingerprints = new Set<string>();
  private readonly usageWatermarks = new Map<string, MemberWatermark>();
  private readonly railIds = new Set<string>();
  private readonly pollMs: number;
  private readonly drainMs: number;
  private readonly maxStallMs: number;
  private sequence = 0;
  private disposed = false;

  constructor(
    private readonly host: AntigravityWorkflowHost,
    options: AntigravityWorkflowCoordinatorOptions = {},
  ) {
    this.pollMs = options.pollMs ?? DEFAULT_WORKFLOW_POLL_MS;
    this.drainMs = options.drainMs ?? DEFAULT_WORKFLOW_DRAIN_MS;
    this.maxStallMs = options.maxStallMs ?? DEFAULT_WORKFLOW_MAX_STALL_MS;
  }

  hasActiveRuns(): boolean {
    for (const run of this.runs.values()) {
      if (!run.final) return true;
    }
    return false;
  }

  /**
   * 认领一个工具更新。返回 true = 已由 workflow 处理，适配器不得再走普通工具解码。
   * 未知工具返回 false，原样放行。
   */
  handleToolUpdate(input: AntigravityWorkflowToolUpdate): boolean {
    if (this.disposed) return false;
    if (this.retiredAliases.has(input.id)) return true;
    const known = this.byAlias.get(input.id);
    if (known) {
      this.applyUpdate(known, input, false);
      return true;
    }

    if (isAntigravityWorkflowTool(input.update, input.rawInput)) {
      const isAcp = typeof input.update.sessionUpdate === 'string';
      const fingerprint = fingerprintOf(input.rawInput);
      if (!isAcp && this.retiredFingerprints.has(fingerprint) &&
        !this.findRun((run) => run.fingerprint === fingerprint && !run.transcriptClaimed)) {
        rememberBounded(this.retiredAliases, input.id, RETIRED_ALIAS_LIMIT);
        return true;
      }
      const match = this.findRun(
        (run) =>
          run.fingerprint === fingerprint &&
          (isAcp ? run.acpCallId === undefined : !run.transcriptClaimed),
      );
      if (match) {
        this.bindAlias(match, input.id, isAcp);
        this.applyUpdate(match, input, true);
        return true;
      }
      const run = this.createRun(input, fingerprint, isAcp);
      this.applyUpdate(run, input, true);
      return true;
    }

    const text = acpToolOutputText(input.update);
    if (!text || !antigravityBackgroundTaskId(text)) return false;
    const run = this.findRunByTaskDescription(text, input.id);
    if (!run) return false;
    this.bindAlias(run, input.id, false);
    this.applyUpdate(run, input, true);
    return true;
  }

  /** 后台 task completion：先由 workflow 认领；未命中返回 false，交回旧 background command 通道。 */
  onTaskCompletion(task: AntigravityTaskCompletion, adoptOverAcp: boolean): boolean {
    if (this.disposed) return false;
    if (this.retiredTasks.has(task.taskId)) return true;
    const run = this.findRunForTask(task);
    if (!run) return false;
    if (run.final) return true;
    if (run.taskId === undefined) {
      run.taskId = task.taskId;
      run.view.taskId = task.taskId;
    }
    this.clearRunTimers(run);
    this.refreshTaskLog(run, { emit: false });
    const logs = parseAntigravityWorkflowCompletionLogs(task.text);
    if (logs) this.applyCompletionLogs(run, logs);
    const wasRegistered = run.registered;
    const expectContinuation = shouldExpectBackgroundContinuation(
      this.host.isTurnActive(),
      adoptOverAcp,
      task,
    );
    const status = terminalStatusOf(task);
    const error = !logs && status === 'failed' ? taskFailureErrorOf(task) : undefined;
    this.settleRun(run, status, {
      expectContinuation,
      broadcast: true,
      ...(error !== undefined ? { error } : {}),
    });
    if (adoptOverAcp && wasRegistered) this.host.continueTurn('workflow-task');
    return true;
  }

  /** manage_task(kill) 的工具完成帧可直接收口，无需等待活跃回合后的转录通知。 */
  onTaskCancelled(taskId: string): boolean {
    if (this.disposed) return false;
    if (this.retiredTasks.has(taskId)) return true;
    const run = this.findRun((candidate) => !candidate.final && candidate.taskId === taskId);
    if (!run) return false;
    this.clearRunTimers(run);
    this.refreshTaskLog(run, { emit: false });
    this.settleRun(run, 'canceled', { expectContinuation: false, broadcast: true });
    return true;
  }

  private retireRun(run: WorkflowRun): void {
    this.runs.delete(run.cardId);
    for (const alias of run.aliases) {
      this.byAlias.delete(alias);
      rememberBounded(this.retiredAliases, alias, RETIRED_ALIAS_LIMIT);
    }
    if (run.taskId) rememberBounded(this.retiredTasks, run.taskId, RETIRED_RUN_LIMIT);
    rememberBounded(this.retiredFingerprints, run.fingerprint, RETIRED_RUN_LIMIT);
  }

  /** 取消 / 进程退出 / respawn：结算全部在途 run，卡、账本与 rail 同批收口。 */
  cancelAll(
    status: 'canceled' | 'failed',
    opts: { broadcast?: boolean; error?: string } = {},
  ): void {
    for (const run of [...this.runs.values()]) {
      if (run.final) continue;
      if (run.view.status !== 'pending') {
        if (run.taskId === undefined && run.registered) {
          this.discoverTaskBinding(run, { registerBackground: false });
        }
        this.refreshTaskLog(run, { emit: false });
      }
      this.settleRun(run, status, {
        broadcast: opts.broadcast ?? true,
        ...(opts.error !== undefined ? { error: opts.error } : {}),
        expectContinuation: false,
      });
    }
  }

  /** 回合结束时仍等待审批的 run 已被宿主取消，不能留在后台空轮询。 */
  settlePendingOnTurnEnd(): void {
    for (const run of [...this.runs.values()]) {
      const unstarted = !run.registered && run.taskId === undefined && !run.acpCompleted;
      if (run.view.status !== 'pending' && !unstarted) continue;
      this.settleRun(run, 'canceled', { broadcast: true, expectContinuation: false });
    }
  }

  /** dispose：只清理，不广播。 */
  dispose(): void {
    this.disposed = true;
    for (const run of this.runs.values()) {
      run.final = true;
      this.clearRunTimers(run);
    }
    this.runs.clear();
    this.byAlias.clear();
    this.retiredAliases.clear();
    this.retiredTasks.clear();
    this.retiredFingerprints.clear();
    this.usageWatermarks.clear();
    this.railIds.clear();
  }

  private createRun(
    input: AntigravityWorkflowToolUpdate,
    fingerprint: string,
    isAcp: boolean,
  ): WorkflowRun {
    const description = antigravityArg(
      input.rawInput,
      'Description',
      'description',
    )?.trim();
    const name = description || WORKFLOW_FALLBACK_NAME;
    const view = workflowViewStart(name, description);
    this.sequence += 1;
    const sequence = this.sequence;
    const run: WorkflowRun = {
      cardId: input.id,
      turnId: input.turnId,
      fingerprint,
      view,
      aliases: new Set([input.id]),
      acpCallId: isAcp ? input.id : undefined,
      transcriptClaimed: !isAcp,
      transcriptStepIndex: isAcp ? undefined : transcriptStepIndexOf(input.id),
      taskId: undefined,
      ledgerKey: `workflow:${sequence}`,
      railId: `antigravity:workflow:${sequence}`,
      railTitle: undefined,
      registered: false,
      final: false,
      acpCompleted: false,
      pollTimer: undefined,
      drainTimer: undefined,
      lastTaskLogText: undefined,
      lastProgressAt: this.host.now(),
      startedAt: this.host.now(),
      watermarks: new Map(),
      memberRevisions: new Map(),
      memberResults: new Map(),
    };
    this.runs.set(run.cardId, run);
    this.byAlias.set(run.cardId, run);
    return run;
  }

  private bindAlias(run: WorkflowRun, id: string, isAcp: boolean): void {
    if (run.aliases.has(id)) return;
    run.aliases.add(id);
    this.byAlias.set(id, run);
    if (isAcp) {
      if (run.acpCallId === undefined) run.acpCallId = id;
    } else {
      run.transcriptClaimed = true;
      run.transcriptStepIndex = transcriptStepIndexOf(id);
    }
  }

  logicalToolCallId(id: string): string {
    return this.byAlias.get(id)?.acpCallId ?? id;
  }

  private findRun(predicate: (run: WorkflowRun) => boolean): WorkflowRun | undefined {
    for (const run of this.runs.values()) {
      if (run.final) continue;
      if (predicate(run)) return run;
    }
    return undefined;
  }

  private findRunByTaskDescription(text: string, id: string): WorkflowRun | undefined {
    const stepIndex = transcriptStepIndexOf(id);
    const description = TASK_DESCRIPTION_RE.exec(text)?.[1]?.trim();
    if (stepIndex === undefined || !description) return undefined;
    const matches = [...this.runs.values()].filter(
      (run) =>
        !run.final &&
        run.taskId === undefined &&
        (run.view.description === description || run.view.name === description),
    );
    let nearest: WorkflowRun | undefined;
    for (const run of matches) {
      if (run.transcriptStepIndex === undefined || run.transcriptStepIndex > stepIndex) continue;
      if (!nearest || (nearest.transcriptStepIndex ?? -1) < run.transcriptStepIndex) nearest = run;
    }
    return nearest ?? matches[0];
  }

  private findRunForTask(task: AntigravityTaskCompletion): WorkflowRun | undefined {
    for (const run of this.runs.values()) {
      if (run.taskId === task.taskId) return run;
    }
    const description = /Workflow "([^"]*)"/.exec(task.text)?.[1]?.trim();
    if (!description) return undefined;
    const matches = [...this.runs.values()].filter(
      (run) =>
        !run.final &&
        run.taskId === undefined &&
        (run.registered || run.transcriptClaimed) &&
        (run.view.description === description || run.view.name === description),
    );
    return matches[0];
  }

  private applyUpdate(
    run: WorkflowRun,
    input: AntigravityWorkflowToolUpdate,
    isNewAlias: boolean,
  ): void {
    if (run.final || this.disposed) return;
    const isAcp = typeof input.update.sessionUpdate === 'string';
    const text = acpToolOutputText(input.update);

    if (input.rawInput) {
      const description = antigravityArg(input.rawInput, 'Description', 'description')?.trim();
      if (description) {
        run.view.description = description;
        if (run.view.name === WORKFLOW_FALLBACK_NAME) run.view.name = description;
        this.syncRailTitle(run);
      }
      if (run.fingerprint === '\u0000') run.fingerprint = fingerprintOf(input.rawInput);
    }

    if (!isAcp && run.view.status === 'pending' && run.taskId === undefined) {
      if (text) this.onTaskText(run, text);
      return;
    }

    const status = input.status;
    if (status === 'pending') {
      if (run.registered) return;
      this.clearTimer(run, 'pollTimer');
      run.view.status = 'pending';
      this.emit(run, 'patch');
      return;
    }

    if (status === 'in_progress') {
      if (run.view.status !== 'in_progress') {
        run.view.status = 'in_progress';
        this.emit(run, 'patch');
      } else if (isNewAlias) {
        this.emit(run, 'patch');
      }
      if (run.view.name === WORKFLOW_FALLBACK_NAME && !run.view.description) {
        run.view.name = workflowNameOf(input.rawInput);
      }
      // ACP 首帧是声明（isUpdate=false）；批准后的 in_progress 或转录回放才是真正起跑。
      // ACP 已 completed 的短 run 即使转录稍后回放 planner，也不该再登记后台。
      const startedRunning = input.isUpdate || (!isAcp && !run.acpCompleted);
      if (startedRunning) this.ensureBackground(run);
      if (text) this.onTaskText(run, text);
      if (run.taskId === undefined && this.host.discoverWorkflowBindings) {
        if (startedRunning) this.discoverTaskBinding(run);
        if (run.taskId === undefined && !run.final) this.schedulePoll(run);
      }
      return;
    }

    if (status === 'completed') {
      if (text) {
        const logs = parseAntigravityWorkflowCompletionLogs(text);
        if (logs) {
          if (run.taskId === undefined) {
            this.discoverTaskBinding(run, { registerBackground: false });
          }
          this.refreshTaskLog(run, { emit: false });
          this.applyCompletionLogs(run, logs);
          this.settleRun(run, completionStatusOf(text) ?? 'completed', {
            expectContinuation: false,
            broadcast: true,
          });
          return;
        }
      }
      this.onAcpCompleted(run);
      return;
    }

    if (status === 'failed' || status === 'canceled') {
      if (run.view.status !== 'pending') {
        if (run.taskId === undefined) {
          this.discoverTaskBinding(run, { registerBackground: false });
        }
        this.refreshTaskLog(run, { emit: false });
      }
      this.settleRun(run, status === 'failed' ? 'failed' : 'canceled', {
        broadcast: true,
        ...(status === 'failed' && text?.trim() ? { error: text.trim() } : {}),
        expectContinuation: false,
      });
      return;
    }

    if (text) this.onTaskText(run, text);
  }

  private onTaskText(run: WorkflowRun, text: string): void {
    const taskId = antigravityBackgroundTaskId(text);
    if (taskId) {
      const description = TASK_DESCRIPTION_RE.exec(text)?.[1]?.trim();
      this.onTaskId(run, taskId, description);
    }
  }

  private onTaskId(run: WorkflowRun, taskId: string, description?: string): void {
    if (run.final || this.disposed || run.taskId === taskId) return;
    run.taskId = taskId;
    run.view.taskId = taskId;
    run.lastProgressAt = this.host.now();
    if (description) {
      run.view.description = description;
      if (run.view.name === WORKFLOW_FALLBACK_NAME) run.view.name = description;
      this.syncRailTitle(run);
    }
    if (run.view.status === 'pending') run.view.status = 'in_progress';
    this.ensureBackground(run);
    this.refreshTaskLog(run);
    this.schedulePoll(run);
    this.startDrain(run);
    this.emit(run, 'patch');
  }

  private ensureBackground(run: WorkflowRun): void {
    if (run.registered || run.final || this.disposed || this.host.isDisposed()) return;
    const registered = this.host.registerBg(run.ledgerKey, { title: run.view.name });
    if (!registered) {
      this.host.log?.('workflow background register ignored', { key: run.ledgerKey });
      return;
    }
    run.registered = true;
    run.startedAt = this.host.now();
    run.lastProgressAt = run.startedAt;
    this.host.holdTool(run.ledgerKey);
    this.railIds.add(run.railId);
    this.emitRail(run);
  }

  private emitRail(run: WorkflowRun): void {
    const now = this.host.now();
    const task: BackgroundTaskView = {
      id: run.railId,
      engine: 'antigravity',
      kind: 'workflow',
      status: 'running',
      title: run.view.name,
      startedAt: run.startedAt,
      updatedAt: now,
      cancellable: false,
      tracking: 'live',
      link: { toolCallId: run.cardId, toolName: ANTIGRAVITY_WORKFLOW_TOOL_NAME },
      source: 'engine',
    };
    run.railTitle = task.title;
    this.host.emitFrame({ kind: 'background.task.upsert', task });
  }

  private syncRailTitle(run: WorkflowRun): void {
    if (run.registered && run.railTitle !== run.view.name) this.emitRail(run);
  }

  private settleRail(run: WorkflowRun, status: WorkflowTerminalStatus, error?: string): void {
    if (!this.railIds.delete(run.railId)) return;
    this.host.emitFrame({
      kind: 'background.task.settled',
      taskId: run.railId,
      status: railStatusOf(status),
      endedAt: this.host.now(),
      ...(error !== undefined ? { error } : {}),
    });
  }

  private isTaskIdClaimed(taskId: string, exclude: WorkflowRun): boolean {
    for (const other of this.runs.values()) {
      if (other !== exclude && other.taskId === taskId) return true;
    }
    return false;
  }

  private discoverTaskBinding(
    run: WorkflowRun,
    opts: { registerBackground?: boolean } = {},
  ): boolean {
    if (
      run.final ||
      this.disposed ||
      run.taskId !== undefined ||
      run.view.status === 'pending' ||
      !this.host.discoverWorkflowBindings
    ) {
      return false;
    }
    const candidates = this.host.discoverWorkflowBindings().filter((binding) => {
      if (!binding.taskId) return false;
      if (this.retiredAliases.has(binding.stepId) || this.retiredTasks.has(binding.taskId)) {
        return false;
      }
      const bound = this.byAlias.get(binding.stepId);
      if (bound !== undefined && bound !== run) return false;
      if (this.isTaskIdClaimed(binding.taskId, run)) return false;
      return true;
    });
    if (candidates.length === 0) return false;

    const runDesc =
      run.view.description?.trim() ||
      (run.view.name !== WORKFLOW_FALLBACK_NAME ? run.view.name : undefined);
    const match =
      candidates.find((b) => run.aliases.has(b.stepId)) ??
      (run.fingerprint !== '\u0000'
        ? candidates.find(
            (b) => b.rawInput !== undefined && fingerprintOf(b.rawInput) === run.fingerprint,
          )
        : undefined) ??
      (runDesc
        ? candidates.find((b) => {
            const bDesc =
              b.description?.trim() || antigravityArg(b.rawInput, 'Description', 'description')?.trim();
            return bDesc === runDesc && (b.isWorkflowCall || b.rawInput === undefined);
          })
        : undefined) ??
      (!runDesc && candidates.length === 1 && candidates[0]!.isWorkflowCall
        ? candidates[0]
        : undefined);
    if (!match) return false;

    this.bindAlias(run, match.stepId, false);
    if (opts.registerBackground === false) {
      run.taskId = match.taskId;
      run.view.taskId = match.taskId;
      return true;
    }
    this.onTaskId(run, match.taskId, match.description);
    return true;
  }

  private onAcpCompleted(run: WorkflowRun): void {
    if (run.final || this.disposed) return;
    run.acpCompleted = true;
    if (run.taskId === undefined && run.registered && this.host.discoverWorkflowBindings) {
      this.discoverTaskBinding(run);
      if (run.taskId === undefined && !run.final) this.schedulePoll(run);
    }
    this.startDrain(run);
  }

  private startDrain(run: WorkflowRun): void {
    if (run.final || this.disposed || run.drainTimer !== undefined) return;
    run.drainTimer = this.host.setTimeout(() => {
      run.drainTimer = undefined;
      if (run.final || this.disposed) return;
      if (run.taskId === undefined) this.discoverTaskBinding(run);
      this.refreshTaskLog(run);
      if (run.final) return;
      const now = this.host.now();
      const silentMs = Math.max(0, now - run.lastProgressAt);
      const activeMembers = workflowViewHasActiveMembers(run.view);
      if (run.taskId === undefined && !activeMembers) {
        this.settleRun(run, 'completed', { expectContinuation: false, broadcast: true });
        return;
      }
      if (silentMs >= this.maxStallMs) {
        this.host.log?.('workflow completion missing at absolute stall ceiling', { taskId: run.taskId, silentMs });
        this.settleRun(run, activeMembers ? 'failed' : 'completed', { expectContinuation: false, broadcast: true });
        return;
      }
      if (silentMs >= this.drainMs) {
        this.host.log?.('workflow completion still pending after quiet window', { taskId: run.taskId, silentMs });
      }
      run.drainTimer = this.host.setTimeout(() => {
        run.drainTimer = undefined;
        if (!run.final && !this.disposed) this.startDrain(run);
      }, Math.min(this.drainMs, Math.max(1, this.maxStallMs - silentMs)));
    }, this.drainMs);
  }

  private schedulePoll(run: WorkflowRun): void {
    if (run.pollTimer !== undefined || run.final || this.disposed) return;
    run.pollTimer = this.host.setTimeout(() => {
      run.pollTimer = undefined;
      if (run.final || this.disposed) return;
      if (run.taskId === undefined) {
        if (run.view.status === 'pending') return;
        this.discoverTaskBinding(run);
      } else {
        this.refreshTaskLog(run);
      }
      if (
        !run.final &&
        (run.taskId !== undefined ||
          (this.host.discoverWorkflowBindings !== undefined && run.view.status === 'in_progress'))
      ) {
        this.schedulePoll(run);
      }
    }, this.pollMs);
  }

  private refreshTaskLog(run: WorkflowRun, opts?: { emit?: boolean }): boolean {
    if (run.taskId === undefined || run.final || this.disposed) return false;
    let changed = false;
    const read = this.host.readTaskLog(run.taskId);
    if (read && read.text !== run.lastTaskLogText) {
      run.lastTaskLogText = read.text;
      run.lastProgressAt = this.host.now();
      this.applyTaskLogPhases(run, read.text);
      changed = true;
    }
    for (const childId of memberIds(run.view)) {
      if (this.refreshMember(run, childId)) changed = true;
    }
    if (this.addAggregateUsage(run)) changed = true;
    if (changed && opts?.emit !== false) this.emit(run, 'patch');
    return changed;
  }

  private applyTaskLogPhases(run: WorkflowRun, text: string): void {
    const parsed = parseAntigravityWorkflowTaskLog(text, { previous: run.view.phases });
    const parsedCount = agentCount(parsed);
    if (parsedCount > 0 && parsedCount >= agentCount(run.view.phases)) {
      run.view.phases = parsed;
    } else {
      for (const phase of parsed) {
        if (!run.view.phases.some((existing) => existing.title === phase.title)) {
          run.view.phases.push({ title: phase.title, agents: [] });
        }
      }
    }
    this.applyStoredMemberData(run);
    workflowViewRecount(run.view);
  }

  private refreshAllMembers(run: WorkflowRun): void {
    for (const childId of memberIds(run.view)) this.refreshMember(run, childId);
    this.addAggregateUsage(run);
  }

  private refreshMember(run: WorkflowRun, childId: string): boolean {
    const read = this.host.readChildTranscript(childId, run.memberRevisions.get(childId));
    if (!read) return false;
    const revision = read.mtimeMs === undefined ? read.text : `${read.size}:${read.mtimeMs}`;
    if (run.memberRevisions.get(childId) === revision) return false;
    run.memberRevisions.set(childId, revision);
    run.lastProgressAt = this.host.now();
    const snapshot = parseAntigravityWorkflowChildTranscript(read.text);
    const previousUsage = this.usageWatermarks.get(childId) ?? ZERO_WATERMARK;
    const nextUsage: MemberWatermark = {
      inputTokens: Math.max(previousUsage.inputTokens, snapshot.inputTokens),
      cacheReadTokens: Math.max(previousUsage.cacheReadTokens, snapshot.cacheReadTokens),
      outputTokens: Math.max(previousUsage.outputTokens, snapshot.outputTokens),
      plannerCalls: Math.max(previousUsage.plannerCalls, snapshot.plannerCalls),
      toolCalls: Math.max(previousUsage.toolCalls, snapshot.toolCalls),
      generationMs: Math.max(previousUsage.generationMs, snapshot.generationMs ?? 0),
    };
    this.usageWatermarks.set(childId, nextUsage);
    const previousView = run.watermarks.get(childId) ?? ZERO_WATERMARK;
    run.watermarks.set(childId, {
      inputTokens: Math.max(previousView.inputTokens, snapshot.inputTokens),
      cacheReadTokens: Math.max(previousView.cacheReadTokens, snapshot.cacheReadTokens),
      outputTokens: Math.max(previousView.outputTokens, snapshot.outputTokens),
      plannerCalls: Math.max(previousView.plannerCalls, snapshot.plannerCalls),
      toolCalls: Math.max(previousView.toolCalls, snapshot.toolCalls),
      generationMs: Math.max(previousView.generationMs, snapshot.generationMs ?? 0),
    });
    const delta = {
      input: Math.max(0, snapshot.inputTokens - previousUsage.inputTokens),
      cacheRead: Math.max(0, snapshot.cacheReadTokens - previousUsage.cacheReadTokens),
      output: Math.max(0, snapshot.outputTokens - previousUsage.outputTokens),
    };
    const calls = Math.max(0, snapshot.plannerCalls - previousUsage.plannerCalls);
    const toolCalls = Math.max(0, snapshot.toolCalls - previousUsage.toolCalls);
    const generationMs = Math.max(0, (snapshot.generationMs ?? 0) - previousUsage.generationMs);
    if (delta.input + delta.cacheRead + delta.output > 0 || calls > 0 || toolCalls > 0 || generationMs > 0) {
      this.host.addBackgroundUsage(delta, {
        ...(calls > 0 ? { calls } : {}),
        ...(toolCalls > 0 ? { toolCalls } : {}),
        ...(snapshot.model !== undefined ? { model: snapshot.model } : {}),
        timing: generationMs > 0 ? { genMs: generationMs } : { untimed: 'engine-no-signal' },
      });
    }
    return this.applySnapshotToMember(run, childId, snapshot);
  }

  private applySnapshotToMember(
    run: WorkflowRun,
    childId: string,
    snapshot: AntigravityWorkflowChildSnapshot,
  ): boolean {
    const agents = findAgents(run.view, childId);
    if (agents.length === 0) return false;
    let changed = false;
    for (const agent of agents) {
      if (snapshot.model !== undefined && agent.model !== snapshot.model) {
        agent.model = snapshot.model;
        changed = true;
      }
      if (snapshot.totalTokens > (agent.tokens ?? 0)) {
        agent.tokens = snapshot.totalTokens;
        changed = true;
      }
      if (snapshot.toolCalls > (agent.toolCalls ?? 0)) {
        agent.toolCalls = snapshot.toolCalls;
        changed = true;
      }
      if ((snapshot.generationMs ?? 0) > (agent.durationMs ?? 0)) {
        agent.durationMs = snapshot.generationMs;
        changed = true;
      }
      if (snapshot.taskPrompt !== undefined && agent.promptPreview === undefined) {
        agent.promptPreview = snapshot.taskPrompt;
        changed = true;
      }
    }
    const resultTarget = [...agents].reverse().find((agent) => agent.state === 'running' || agent.state === 'queued') ?? agents.at(-1)!;
    if (snapshot.finishResult !== undefined) {
      run.memberResults.set(memberResultKey(resultTarget), snapshot.finishResult);
      if (resultTarget.resultPreview !== snapshot.finishResult) {
        resultTarget.resultPreview = snapshot.finishResult;
        changed = true;
      }
    }
    return changed;
  }

  private applyStoredMemberData(run: WorkflowRun): void {
    for (const agent of allAgents(run.view)) {
      if (isAntigravityWorkflowPendingAgentId(agent.id)) continue;
      const watermark = run.watermarks.get(agent.id);
      if (watermark) {
        if (watermark.inputTokens + watermark.cacheReadTokens + watermark.outputTokens > (agent.tokens ?? 0)) {
          agent.tokens = watermark.inputTokens + watermark.cacheReadTokens + watermark.outputTokens;
        }
        if (watermark.toolCalls > (agent.toolCalls ?? 0)) agent.toolCalls = watermark.toolCalls;
      }
      const result = run.memberResults.get(memberResultKey(agent));
      if (result !== undefined) agent.resultPreview = result;
    }
  }

  private addAggregateUsage(run: WorkflowRun): boolean {
    let total = 0;
    const memberTokens = new Map<string, number>();
    for (const agent of allAgents(run.view)) {
      if (isAntigravityWorkflowPendingAgentId(agent.id)) continue;
      const tokens = agent.tokens ?? 0;
      if (tokens <= 0) continue;
      memberTokens.set(agent.id, Math.max(memberTokens.get(agent.id) ?? 0, tokens));
    }
    for (const tokens of memberTokens.values()) total += tokens;
    if (total <= 0 || total <= (run.view.usage?.totalTokens ?? 0)) return false;
    return workflowViewAddUsage(run.view, { totalTokens: total, memberTokens });
  }

  private applyCompletionLogs(run: WorkflowRun, logs: AntigravityWorkflowLogs): void {
    this.applyTaskLogPhases(run, logs.logs);
    const labels = [...new Set(logs.sections.map((section) => `${section.title}\u0000${section.phaseTitle}`))];
    for (const key of labels) {
      const [title, phaseTitle] = key.split('\u0000');
      if (!title?.endsWith(' Result')) continue;
      const label = title.slice(0, -' Result'.length);
      const sections = logs.sections.filter((section) => section.title === title && section.phaseTitle === phaseTitle);
      const agents = allAgents(run.view).filter(
        (agent) => agent.label === label && (agent.phaseTitle ?? '') === phaseTitle,
      );
      for (const [index, agent] of agents.entries()) {
        const section = sections[index];
        if (!section || section.text.length <= (agent.resultPreview?.length ?? 0)) continue;
        agent.resultPreview = section.text;
        run.memberResults.set(memberResultKey(agent), section.text);
      }
    }
    if (logs.description && run.view.name === WORKFLOW_FALLBACK_NAME) run.view.name = logs.description;
  }

  private settleRun(
    run: WorkflowRun,
    status: WorkflowTerminalStatus,
    opts: { broadcast: boolean; error?: string; expectContinuation?: boolean },
  ): boolean {
    if (run.final || this.disposed) return false;
    this.refreshAllMembers(run);
    const wasRegistered = run.registered;
    Object.assign(run.view, settleWorkflowView(run.view, status));
    this.applyStoredMemberData(run);
    workflowViewRecount(run.view);
    if (opts.error !== undefined) run.view.error = opts.error;
    const wallMs = Math.max(0, this.host.now() - run.startedAt);
    if (wallMs > 0) workflowViewAddUsage(run.view, { durationMs: wallMs });
    run.final = true;
    this.clearRunTimers(run);
    if (opts.broadcast && !this.host.isDisposed()) {
      this.emit(run, 'snapshot');
      if (wasRegistered) {
        if (status === 'canceled' && this.host.revokeBg) {
          this.host.revokeBg(run.ledgerKey);
        } else {
          this.host.settleBg({
            key: run.ledgerKey,
            onUnderflow: 'ignore',
            ...(opts.expectContinuation !== undefined
              ? { expectContinuation: opts.expectContinuation }
              : {}),
          });
        }
        this.settleRail(run, status, opts.error);
      }
    }
    run.registered = false;
    this.host.releaseTool(run.ledgerKey);
    this.retireRun(run);
    return wasRegistered;
  }

  private emit(run: WorkflowRun, mode: 'patch' | 'snapshot'): void {
    if (this.disposed || this.host.isDisposed()) return;
    const frame: CanonicalToolUpsertFrame = {
      kind: 'tool.upsert',
      mode,
      turnId: run.turnId,
      toolCallId: run.cardId,
      toolName: ANTIGRAVITY_WORKFLOW_TOOL_NAME,
      toolKind: 'workflow',
      title: run.view.name,
      status: run.view.status,
      content: buildToolContent({
        workflow: workflowViewClone(run.view),
        background: !run.final && run.view.status === 'in_progress',
      }),
    };
    this.host.emitFrame(frame);
  }

  private clearTimer(run: WorkflowRun, key: 'pollTimer' | 'drainTimer'): void {
    const handle = run[key];
    if (handle === undefined) return;
    run[key] = undefined;
    this.host.clearTimeout(handle);
  }

  private clearRunTimers(run: WorkflowRun): void {
    this.clearTimer(run, 'pollTimer');
    this.clearTimer(run, 'drainTimer');
  }
}
