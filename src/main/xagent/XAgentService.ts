/**
 * XAgentService — `cyberslots-agents` 跨引擎子代理协调核心服务。
 *
 * 职责：
 *   1. 对 MCP loopback 暴露 7 个工具：`agent_spawn` / `agent_wait` / `agent_send` / `agent_resume` / `agent_retask` / `agent_cancel` / `agent_status`；
 *   2. 严格执行派单深度限制（depth = 1）、父权限不提权继承、父子所有权校验；
 *   3. 并发不设硬上限（无 queued 态），实时记录 `peak.concurrency`；
 *   4. 协调 ApprovalRelay（审批转发）与 ReturnScheduler（Auto-Return 防抖合并回传）；
 *   5. 暴露渲染层/IPC 控制接口：列表查询、手动取消、Composer 输入感知、Ask 手动下发。
 */

import { randomUUID } from 'node:crypto';
import { cutText } from '@shared/text';
import { extractXAgentToolName } from '@shared/mcpToolName';
import { XAGENT_MAX_DEPTH, type XAgentParentSignal, type XAgentResumeMode, type XAgentRetaskMode, type XAgentTaskPublicView, type XAgentTaskRecord, type XAgentTimingTotals } from '@shared/xagent';
import type { EngineId, UsageInfo, UsageModelSegment } from '@shared/types';
import type { SessionFamilyNode } from '@shared/sessionFamily';
import {
  checkCanSendToXAgentTask,
  findActiveXAgentChildUser,
  isXAgentActiveStatus,
  isXAgentRestartInterrupted,
  isXAgentTerminalStatus,
  summarizeXAgentParentSignal,
  summarizeXAgentParentSignals,
} from '@shared/xagentStateMachine';
import {
  isCallerEngineSupportedForXAgent,
  resolveXAgentTarget,
  type XAgentCatalogModelEntry,
  type XAgentEngineSnapshot,
} from '@shared/xagentResolve';
import { ApprovalRelay } from './ApprovalRelay';
import {
  ChildRunner,
  mergeResumedTiming,
  mergeResumedUsage,
  subtractRetaskCost,
  subtractRetaskTiming,
  subtractRetaskUsage,
  timingOfRecord,
  type ChildRunnerSettleOverrides,
} from './ChildRunner';
import type { XAgentCatalogPort, XAgentNotifyPort, XAgentSessionPort, XAgentSessionUsageSnapshot, XAgentSettingsPort } from './ports';
import { buildHostBackgroundEvent, toPublicTaskView } from './projections';
import { asDeduplicatedSpawnResult, dispatchTaskResult, findReusableDispatchTask, inFlightDispatchKey } from './dispatchSpawn';
import { buildXAgentHandoverPrompt, buildXAgentRetaskHandoverPrompt, buildXAgentRetaskPrompt, XAGENT_RESUME_PROMPT } from './resumePrompt';
import { ReturnScheduler } from './ReturnScheduler';
import type { XAgentTaskStore } from './XAgentTaskStore';
import { xlog } from './xlog';

export interface McpToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export interface XAgentToolCallMeta {
  callId?: string;
  onDeliverySettled?: (cb: (ok: boolean) => void) => void;
}

function selectCatalogModelsForStatus(
  models: readonly XAgentCatalogModelEntry[] | undefined,
  defaultModelId: string | undefined,
  limit = 20,
): readonly XAgentCatalogModelEntry[] {
  if (!models || models.length <= limit) return models ?? [];
  const head = models.slice(0, limit);
  if (!defaultModelId) return head;
  const defLower = defaultModelId.trim().toLowerCase();
  const hasDefault = head.some((m) => m.id.toLowerCase() === defLower || m.alias?.toLowerCase() === defLower);
  if (hasDefault) return head;
  const match = models.find((m) => m.id.toLowerCase() === defLower || m.alias?.toLowerCase() === defLower);
  return match ? [match, ...head.slice(0, limit - 1)] : head;
}

export interface XAgentServiceDeps {
  sessions: XAgentSessionPort;
  catalog: XAgentCatalogPort;
  settings: XAgentSettingsPort;
  store: XAgentTaskStore;
  notify?: XAgentNotifyPort;
  approvalTimeoutMs?: number;
  returnDebounceMs?: number;
  maxAutoReturnsPerRound?: number;
  settleOverrides?: ChildRunnerSettleOverrides;
}

const TERMINAL_USAGE_SNAPSHOT_CACHE_MS = 5_000;

interface PendingWaiter {
  callId: string;
  parentSessionId: string;
  targetIds: Set<string>;
  mode: 'all' | 'any';
  resolve: (result: { settled: boolean; timedOut: boolean; reason: string }) => void;
  timer: NodeJS.Timeout;
}

function sumTaskCost(a?: number, b?: number): number | undefined {
  return a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
}

function taskUsageTokens(usage: UsageInfo | undefined): number {
  return (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0) + (usage?.cachedInputTokens ?? 0);
}

function maxTaskCost(previous: number | undefined, candidate: number | undefined): number | undefined {
  if (previous === undefined) return candidate;
  if (candidate === undefined) return previous;
  return Math.max(previous, candidate);
}

function jsonResult(data: unknown, isError = false): McpToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

export class XAgentService {
  readonly approvals: ApprovalRelay;
  private readonly runner: ChildRunner;
  private readonly returns: ReturnScheduler;
  private readonly waiters = new Set<PendingWaiter>();
  private readonly inFlightDispatchSpawns = new Map<string, Promise<McpToolResult>>();
  private readonly cancelReturnOwners = new Map<string, number>();
  private peakConcurrency = 0;
  private cachedEnginesHint = '';
  private readonly terminalUsageSnapshots = new Map<string, { capturedAt: number; taskUpdatedAt: number; snapshot?: XAgentSessionUsageSnapshot }>();

  constructor(private readonly deps: XAgentServiceDeps) {
    this.approvals = new ApprovalRelay(
      deps.sessions,
      deps.store,
      (taskId) => this.emitTaskChanged(taskId),
      deps.approvalTimeoutMs,
    );
    this.returns = new ReturnScheduler(
      deps.sessions,
      deps.store,
      deps.settings,
      deps.notify,
      deps.returnDebounceMs,
      deps.maxAutoReturnsPerRound,
      (task) => this.projectTask(task),
    );
    this.runner = new ChildRunner(deps.sessions, deps.store, this.approvals, {
      onTaskChanged: (taskId) => this.emitTaskChanged(taskId),
      onTaskTerminal: (taskId) => this.onTaskTerminal(taskId),
      settleOverrides: deps.settleOverrides,
    });
    deps.store.setPruneHandler((tasks) => {
      this.compactPrunedTasks(tasks);
      void Promise.all(tasks.map((task) => this.runner.purgeDerivedSession(task, 'retention_pruned'))).catch(() => undefined);
    });
  }

  private compactPrunedTasks(removed: readonly XAgentTaskRecord[]): void {
    const removedIds = new Set(removed.map((task) => task.id));
    for (const taskId of removedIds) this.terminalUsageSnapshots.delete(taskId);
    const pending = new Map(removed.map((task) => [task.id, { ...task }]));
    while (pending.size > 0) {
      const source = [...pending.values()].find(
        (task) => !task.retaskedFromTaskId || !pending.has(task.retaskedFromTaskId),
      ) ?? [...pending.values()].sort((a, b) => a.id.localeCompare(b.id))[0]!;
      pending.delete(source.id);
      const usage = mergeResumedUsage(source.usageCarriedForward, source.usage, source.resolvedModel ?? source.modelId);
      const costUsd = sumTaskCost(source.costCarriedForward, source.costUsd);
      const timing = timingOfRecord(mergeResumedTiming(source.timingCarriedForward, timingOfRecord(source)));
      const descendant = [...pending.values(), ...this.deps.store.listByParent(source.parentSessionId)].find(
        (candidate) => candidate.retaskedFromTaskId === source.id,
      );
      if (!descendant) continue;
      const carriedUsage = mergeResumedUsage(descendant.usageCarriedForward, usage, source.resolvedModel ?? source.modelId);
      const carriedCost = sumTaskCost(descendant.costCarriedForward, costUsd);
      const carriedTiming = timingOfRecord(mergeResumedTiming(descendant.timingCarriedForward, timing));
      if (pending.has(descendant.id)) {
        descendant.usageCarriedForward = carriedUsage;
        descendant.costCarriedForward = carriedCost;
        descendant.timingCarriedForward = carriedTiming;
        descendant.retaskedFromTaskId = source.retaskedFromTaskId;
      } else {
        this.deps.store.update(descendant.id, {
          usageCarriedForward: carriedUsage,
          costCarriedForward: carriedCost,
          ...(carriedTiming ? { timingCarriedForward: carriedTiming } : {}),
          retaskedFromTaskId: source.retaskedFromTaskId,
        });
      }
    }
    for (const task of this.deps.store.listAll()) {
      if (task.supersededByTaskId && removedIds.has(task.supersededByTaskId)) {
        this.deps.store.update(task.id, { supersededByTaskId: undefined });
      }
    }
  }

  /** 动态刷新可用引擎摘要，供 MCP `tools/list` 描述嵌入，降低模型幻觉。 */
  async refreshCatalogSummary(): Promise<void> {
    try {
      const snap = await this.deps.catalog.getCatalog();
      const avail = snap.filter((e) => e.available);
      if (avail.length === 0) {
        this.cachedEnginesHint = '';
        return;
      }
      const fullEntries = avail.map((e) => {
        if (!e.defaultModelId) return e.id;
        return e.defaultEffort
          ? `${e.id}(default:${e.defaultModelId},effort:${e.defaultEffort})`
          : `${e.id}(default:${e.defaultModelId})`;
      });
      const fullJoined = fullEntries.join(', ');
      if (fullJoined.length <= 260) {
        this.cachedEnginesHint = fullJoined;
        return;
      }
      // 超出预算时优先保留全部可用引擎 ID，并在预算内从头升级完整默认模型摘要；绝不在词中/括号内截断。
      const parts: string[] = avail.map((e) => e.id);
      for (let i = 0; i < avail.length; i++) {
        const candidate = [...parts];
        candidate[i] = fullEntries[i]!;
        if (candidate.join(', ').length <= 260) parts[i] = fullEntries[i]!;
      }
      const compactJoined = parts.join(', ');
      if (compactJoined.length <= 260) {
        this.cachedEnginesHint = compactJoined;
        return;
      }
      const kept: string[] = [];
      for (let i = 0; i < avail.length; i++) {
        const remaining = avail.length - (i + 1);
        const suffix = remaining > 0 ? `, ... (+${remaining} more)` : '';
        const next = [...kept, avail[i]!.id].join(', ') + suffix;
        if (next.length > 260 && kept.length > 0) break;
        kept.push(avail[i]!.id);
      }
      const dropped = avail.length - kept.length;
      this.cachedEnginesHint =
        dropped > 0 ? `${kept.join(', ')}, ... (+${dropped} more)` : kept.join(', ');
    } catch {
      // ignore
    }
  }

  manifestJson(): string {
    const enginesSuffix = this.cachedEnginesHint
      ? ` Engines: ${this.cachedEnginesHint}.`
      : '';
    const tools = [
      {
        name: 'agent_spawn',
        description:
          'Async spawn (returns taskId).' +
          ' ONLY when user explicitly requests "xagent", cross-engine delegation, or another engine; else prefer the current engine\'s own native subagent.' +
          enginesSuffix +
          ' Always omit "model" and "effort" unless requested; never switch variants on retry.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            engine: { type: 'string', description: 'Target engine (default: parent).' },
            model: {
              type: 'string',
              description: 'OMIT by default.',
            },
            effort: {
              type: 'string',
              description: 'OMIT by default.',
            },
            agent: { type: 'string' },
            role: { type: 'string' },
            access: { type: 'string', enum: ['shared', 'worktree'] },
            dispatch_id: { type: 'string', description: 'Optional UI delegation idempotency key (≤64 chars).' },
            target_index: { type: 'integer', minimum: 0, description: 'Optional zero-based target index used with dispatch_id.' },
            prompt: { type: 'string' },
            attachments: { type: 'array', items: { type: 'string' } },
          },
          required: ['prompt'],
        },
      },
      {
        name: 'agent_wait',
        description: 'Wait; timedOut=wait only, check liveProgress.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            task_ids: { type: 'array', items: { type: 'string' } },
            task_id: { type: 'string' },
            mode: { type: 'string', enum: ['all', 'any'] },
            timeout_sec: { type: 'number' },
          },
        },
      },
      {
        name: 'agent_send',
        description: 'Message/steer; skip while thinking/writing.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            task_id: { type: 'string' },
            message: { type: 'string' },
            attachments: { type: 'array', items: { type: 'string' } },
          },
          required: ['task_id', 'message'],
        },
      },
      {
        name: 'agent_resume',
        description:
          'Resume an interrupted task (resumable=true).',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            task_id: { type: 'string' },
          },
          required: ['task_id'],
        },
      },
      {
        name: 'agent_retask',
        description: 'Retask a terminal XAgent; returns a new taskId.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            task_id: { type: 'string' },
            prompt: { type: 'string' },
            attachments: { type: 'array', items: { type: 'string' } },
          },
          required: ['task_id', 'prompt'],
        },
      },
      {
        name: 'agent_cancel',
        description: 'Cancel task (avoid if active).',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            task_id: { type: 'string' },
            reason: { type: 'string' },
          },
          required: ['task_id'],
        },
      },
      {
        name: 'agent_status',
        description: 'Get tasks and available engines/models.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            task_id: { type: 'string' },
          },
        },
      },
    ];
    return JSON.stringify(tools);
  }

  async handleToolCall(
    parentSessionId: string,
    rawName: string,
    args: Record<string, unknown>,
    meta?: XAgentToolCallMeta,
  ): Promise<McpToolResult> {
    const toolName = extractXAgentToolName(rawName);
    if (!toolName) {
      return jsonResult({ ok: false, error: `Unknown cyberslots-agents tool: ${rawName}` }, true);
    }
    switch (toolName) {
      case 'agent_spawn':
        return this.handleSpawn(parentSessionId, args);
      case 'agent_wait':
        return this.handleWait(parentSessionId, args, meta);
      case 'agent_send':
        return this.handleSend(parentSessionId, args);
      case 'agent_resume':
        return this.handleResume(parentSessionId, args);
      case 'agent_retask':
        return this.handleRetask(parentSessionId, args);
      case 'agent_cancel':
        return this.handleCancel(parentSessionId, args, meta);
      case 'agent_status':
        return this.handleStatus(parentSessionId, args);
    }
  }

  private projectTask(task: XAgentTaskRecord, now = Date.now()): XAgentTaskPublicView {
    const liveProgress = this.runner?.getLiveProgress(task.id, task.status, now);
    return toPublicTaskView(task, now, liveProgress);
  }

  listTasksForParent(parentSessionId: string): XAgentTaskPublicView[] {
    const now = Date.now();
    return this.deps.store.listByParent(parentSessionId).map((t) => this.projectTask(t, now));
  }

  /** 仅供 SessionManager 用量归并注册：XAgent 以任务快照为准，禁止会话级累计覆盖多代任务。 */
  getDerivedSessionIds(_parentSessionId: string): string[] {
    return [];
  }

  private activeChildUser(parentSessionId: string, childSessionId: string, excludeTaskId?: string): XAgentTaskRecord | undefined {
    return findActiveXAgentChildUser(this.deps.store.listByParent(parentSessionId), childSessionId, excludeTaskId);
  }

  private usageSnapshotFor(task: XAgentTaskRecord): XAgentSessionUsageSnapshot | undefined {
    if (!task.childSessionId) return undefined;
    if (isXAgentActiveStatus(task.status)) return this.deps.sessions.captureUsageSnapshot?.(task.childSessionId);
    const now = Date.now();
    const cached = this.terminalUsageSnapshots.get(task.id);
    if (cached && cached.taskUpdatedAt === task.updatedAt && now - cached.capturedAt < TERMINAL_USAGE_SNAPSHOT_CACHE_MS) {
      return cached.snapshot;
    }
    const snapshot = this.deps.sessions.captureUsageSnapshot?.(task.childSessionId);
    this.terminalUsageSnapshots.set(task.id, { capturedAt: now, taskUpdatedAt: task.updatedAt, snapshot });
    return snapshot;
  }

  hasActiveTasksForParent(parentSessionId: string): boolean {
    return this.deps.store.listByParent(parentSessionId).some((t) => isXAgentActiveStatus(t.status));
  }

  hasPendingAutoReturn(parentSessionId: string): boolean {
    return this.returns.hasPendingAutoReturn(parentSessionId);
  }

  countPendingAskReturns(parentSessionId: string): number {
    return this.returns.countPendingManualReturns(parentSessionId);
  }

  /** 按宿主聚合 XAgent 任务的排序冒泡信号（活跃时间戳 + 是否仍有在途任务 + 需手动确认回传标记）。 */
  listParentSignals(): Record<string, XAgentParentSignal> {
    const base = summarizeXAgentParentSignals(this.deps.store.listAll());
    for (const [parentId, sig] of Object.entries(base)) {
      if (this.returns.countPendingManualReturns(parentId) > 0) {
        base[parentId] = { ...sig, askReturnPending: true };
      }
    }
    return base;
  }

  /** 单个宿主的 XAgent 排序冒泡信号。 */
  getParentSignal(parentSessionId: string): XAgentParentSignal | undefined {
    const sig = summarizeXAgentParentSignal(this.deps.store.listByParent(parentSessionId));
    if (!sig) return undefined;
    return this.returns.countPendingManualReturns(parentSessionId) > 0
      ? { ...sig, askReturnPending: true }
      : sig;
  }

  /** 为主进程家族时间戳排序提供虚拟后代节点（保留至终态 14 天账本，释子后仍不丢冒泡）。 */
  getDerivedFamilyNodes(): SessionFamilyNode[] {
    const out: SessionFamilyNode[] = [];
    for (const [parentId, sig] of Object.entries(this.listParentSignals())) {
      if (sig.activeAt > 0) {
        out.push({ id: `__xagent__${parentId}`, parentId, updatedAt: sig.activeAt });
      }
    }
    return out;
  }

  getDerivedUsageSnapshots(parentSessionId: string): Array<{
    derivedSessionId?: string;
    snapshotKey?: string;
    model?: string;
    engine?: EngineId;
    input: number;
    output: number;
    cached: number;
    calls?: number;
    byModel?: UsageModelSegment[];
    costUsd?: number;
    genMs?: number;
    rateMs?: number;
    rateOutput?: number;
    ts: number;
  }> {
    const out: Array<{
      derivedSessionId?: string;
      snapshotKey?: string;
      model?: string;
      engine?: EngineId;
      input: number;
      output: number;
      cached: number;
      calls?: number;
      byModel?: UsageModelSegment[];
      costUsd?: number;
      genMs?: number;
      rateMs?: number;
      rateOutput?: number;
      ts: number;
    }> = [];
    const tasks = this.deps.store.listByParent(parentSessionId);
    const latestByChild = new Map<string, XAgentTaskRecord>();
    for (const task of tasks) {
      if (!task.childSessionId) continue;
      const previous = latestByChild.get(task.childSessionId);
      const active = isXAgentActiveStatus(task.status);
      if (
        !previous ||
        (active && !isXAgentActiveStatus(previous.status)) ||
        (active === isXAgentActiveStatus(previous.status) && task.startedAt >= previous.startedAt)
      ) {
        latestByChild.set(task.childSessionId, task);
      }
    }
    for (const t of tasks) {
      let effectiveUsage = t.usage;
      let effectiveCost = t.costUsd;
      let effectiveModel = t.resolvedModel ?? t.modelId;
      let effectiveTiming: XAgentTimingTotals = timingOfRecord(t) ?? {};
      if (t.childSessionId && latestByChild.get(t.childSessionId) === t) {
        const snapshot = this.usageSnapshotFor(t);
        if (snapshot) {
          const currentUsage = subtractRetaskUsage(snapshot.usage, t.usageBaselineForRetask, snapshot.resolvedModel ?? effectiveModel);
          const candidateUsage = mergeResumedUsage(t.usageBeforeHandover, currentUsage, snapshot.resolvedModel ?? effectiveModel);
          if (!t.usage || taskUsageTokens(candidateUsage) >= taskUsageTokens(t.usage)) {
            const snapshotCost = snapshot.costUsd ?? this.deps.sessions.estimateCostUsd?.(
              t.childSessionId,
              snapshot.usage,
              snapshot.usage.contextUsed,
              snapshot.resolvedModel ?? effectiveModel,
            );
            effectiveUsage = candidateUsage;
            effectiveCost = maxTaskCost(t.costUsd, sumTaskCost(t.costBeforeHandover, subtractRetaskCost(snapshotCost, t.costBaselineForRetask)));
            effectiveModel = snapshot.resolvedModel ?? effectiveModel;
            const currentTiming = subtractRetaskTiming(snapshot, t.timingBaselineForRetask);
            effectiveTiming = mergeResumedTiming(t.timingBeforeHandover, currentTiming);
          }
        }
      }
      const segments: Array<{
        usage: UsageInfo | undefined;
        costUsd: number | undefined;
        childSessionId?: string;
        snapshotKey: string;
        timing?: XAgentTimingTotals;
      }> = [];
      const carriedTiming = timingOfRecord(t.timingCarriedForward);
      if (t.usageCarriedForward) {
        segments.push({
          usage: t.usageCarriedForward,
          costUsd: t.costCarriedForward,
          snapshotKey: `xagent:${t.id}:carried`,
          ...(carriedTiming ? { timing: carriedTiming } : {}),
        });
      }
      const beforeHandoverTiming = timingOfRecord(t.timingBeforeHandover);
      if (t.usageBeforeHandover) {
        segments.push({
          usage: t.usageBeforeHandover,
          costUsd: t.costBeforeHandover,
          snapshotKey: `xagent:${t.id}:before-handover`,
          ...(beforeHandoverTiming ? { timing: beforeHandoverTiming } : {}),
        });
      }
      segments.push({
        usage: t.usageBeforeHandover
          ? subtractRetaskUsage(effectiveUsage, t.usageBeforeHandover, effectiveModel)
          : effectiveUsage,
        costUsd: t.usageBeforeHandover ? subtractRetaskCost(effectiveCost, t.costBeforeHandover) : effectiveCost,
        ...(t.childSessionId ? { childSessionId: t.childSessionId } : {}),
        snapshotKey: `xagent:${t.id}`,
        timing: t.usageBeforeHandover
          ? subtractRetaskTiming(effectiveTiming, beforeHandoverTiming)
          : effectiveTiming,
      });
      for (const segment of segments) {
        const input = segment.usage?.inputTokens ?? 0;
        const output = segment.usage?.outputTokens ?? 0;
        const cached = segment.usage?.cachedInputTokens ?? 0;
        const hasCost = typeof segment.costUsd === 'number' && Number.isFinite(segment.costUsd) && segment.costUsd > 0;
        if (input + output + cached <= 0 && !hasCost) continue;
        out.push({
          ...(segment.childSessionId ? { derivedSessionId: segment.childSessionId } : {}),
          snapshotKey: segment.snapshotKey,
          model: effectiveModel,
          engine: t.engine,
          input,
          output,
          cached,
          ...(segment.usage?.apiCalls !== undefined ? { calls: segment.usage.apiCalls } : {}),
          ...(segment.usage?.byModel?.length ? { byModel: segment.usage.byModel } : {}),
          ...(segment.costUsd !== undefined ? { costUsd: segment.costUsd } : {}),
          ...(segment.timing?.genMs !== undefined ? { genMs: segment.timing.genMs } : {}),
          ...(segment.timing?.rateMs !== undefined ? { rateMs: segment.timing.rateMs } : {}),
          ...(segment.timing?.rateOutput !== undefined ? { rateOutput: segment.timing.rateOutput } : {}),
          ts: t.endedAt ?? t.updatedAt ?? t.startedAt,
        });
      }
    }
    return out;
  }

  answerPermission(compositeRequestId: string, optionId?: string | string[], note?: string): boolean {
    return this.approvals.answer(compositeRequestId, optionId, note);
  }

  setComposerPresence(parentSessionId: string, active: boolean): void {
    this.returns.setComposerPresence(parentSessionId, active);
  }

  onParentUserTurn(parentSessionId: string): void {
    this.returns.notifyParentUserTurn(parentSessionId);
  }

  onParentTurnEnded(parentSessionId: string): void {
    this.returns.onParentTurnIdle(parentSessionId);
  }

  onParentSessionArchived(parentSessionId: string): void {
    this.returns.clearParent(parentSessionId, 'parent_archived');
  }

  async dispatchPendingReturn(parentSessionId: string): Promise<{ dispatched: boolean; count: number; reason?: string }> {
    return this.returns.dispatchPending(parentSessionId);
  }

  async cancelTaskFromUi(taskId: string, parentSessionId?: string): Promise<boolean> {
    const task = this.deps.store.get(taskId);
    if (!task) return false;
    if (parentSessionId && task.parentSessionId !== parentSessionId) return false;
    await this.runner.cancel(taskId, { reason: 'user_cancelled' });
    this.settleMatchingWaiters(task.parentSessionId, taskId);
    return true;
  }

  async onParentSessionClosed(parentSessionId: string): Promise<void> {
    const parentClosedAt = Date.now();
    for (const task of this.deps.store.listByParent(parentSessionId)) {
      this.deps.store.update(task.id, { parentClosedAt });
    }
    this.abortWaitersForParent(parentSessionId, 'parent_closed');
    this.returns.clearParent(parentSessionId, 'parent_closed');
    const active = this.deps.store
      .listByParent(parentSessionId)
      .filter((t) => isXAgentActiveStatus(t.status));
    await Promise.all(active.map((t) => this.runner.cancel(t.id, { parentClosed: true, reason: 'parent_closed' })));
    await Promise.all(
      this.deps.store.listByParent(parentSessionId).map((task) => this.runner.purgeDerivedSession(task.id, 'parent_closed')),
    );
  }

  async dispose(): Promise<void> {
    for (const w of [...this.waiters]) {
      clearTimeout(w.timer);
      this.waiters.delete(w);
      xlog('info', 'wait.settled', {
        parentSessionId: w.parentSessionId,
        callId: w.callId,
        reason: 'disposed',
        timedOut: false,
      });
      w.resolve({ settled: false, timedOut: false, reason: 'disposed' });
    }
    this.returns.dispose();
    this.approvals.dispose();
    await this.runner.dispose();
    this.deps.store.dispose();
  }

  private async handleSpawn(parentSessionId: string, args: Record<string, unknown>): Promise<McpToolResult> {
    const flightKey = inFlightDispatchKey(parentSessionId, args);
    if (!flightKey) return this.handleSpawnInner(parentSessionId, args);
    const pending = this.inFlightDispatchSpawns.get(flightKey);
    if (pending) {
      const previous = asDeduplicatedSpawnResult(await pending);
      return previous ?? this.handleSpawn(parentSessionId, args);
    }
    const flight = Promise.resolve().then(() => this.handleSpawnInner(parentSessionId, args));
    this.inFlightDispatchSpawns.set(flightKey, flight);
    try {
      return await flight;
    } finally {
      if (this.inFlightDispatchSpawns.get(flightKey) === flight) this.inFlightDispatchSpawns.delete(flightKey);
    }
  }

  private async handleSpawnInner(parentSessionId: string, args: Record<string, unknown>): Promise<McpToolResult> {
    const parentMeta = this.deps.sessions.metaOf(parentSessionId);
    if (!parentMeta) {
      xlog('warn', 'task.rejected', { parentSessionId, reason: 'parent_not_found' });
      return jsonResult({ ok: false, code: 'parent_not_found', error: 'Parent session does not exist' }, true);
    }

    const depth = parentMeta.derivedKind ? XAGENT_MAX_DEPTH : 0;
    if (!isCallerEngineSupportedForXAgent(parentMeta.engine, depth)) {
      const reason = depth >= XAGENT_MAX_DEPTH ? 'nested_spawn_forbidden' : 'caller_unsupported';
      xlog('warn', 'task.rejected', { parentSessionId, reason, depth, engine: parentMeta.engine });
      return jsonResult(
        {
          ok: false,
          code: reason,
          error:
            depth >= XAGENT_MAX_DEPTH
              ? `Nested subagent spawning is disabled at depth >= ${XAGENT_MAX_DEPTH}.`
              : `Engine "${parentMeta.engine}" cannot host cyberslots-agents MCP calls.`,
        },
        true,
      );
    }

    const settings = this.deps.settings.getSettings();
    if (!settings.xagent.enabled) {
      xlog('warn', 'task.rejected', { parentSessionId, reason: 'disabled' });
      return jsonResult({ ok: false, code: 'disabled', error: 'Cross-engine subagent delegation is disabled in Settings.' }, true);
    }

    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    if (!prompt) {
      xlog('warn', 'task.rejected', { parentSessionId, reason: 'empty_prompt' });
      return jsonResult({ ok: false, code: 'invalid_args', error: 'Missing required non-empty "prompt" string.' }, true);
    }

    const rawDispatchId = args.dispatch_id;
    const dispatchId = typeof rawDispatchId === 'string' ? rawDispatchId.trim() : undefined;
    if (rawDispatchId !== undefined && (!dispatchId || dispatchId.length > 64 || !/^[A-Za-z0-9_-]+$/.test(dispatchId))) {
      return jsonResult({ ok: false, code: 'invalid_args', error: 'Invalid "dispatch_id" (expected ≤64 chars matching [A-Za-z0-9_-]).' }, true);
    }
    const targetIndex = args.target_index === undefined ? 0 : args.target_index;
    if (typeof targetIndex !== 'number' || !Number.isInteger(targetIndex) || targetIndex < 0) {
      return jsonResult({ ok: false, code: 'invalid_args', error: 'Invalid "target_index" (expected a non-negative integer).' }, true);
    }
    const dispatchKey = dispatchId ? `${dispatchId}:${targetIndex}` : undefined;
    if (dispatchKey) {
      const existing = findReusableDispatchTask(this.deps.store.listByParent(parentSessionId), dispatchKey);
      if (existing) return jsonResult(dispatchTaskResult(existing));
    }

    let catalog: readonly XAgentEngineSnapshot[];
    try {
      catalog = await this.deps.catalog.getCatalog();
    } catch (err) {
      xlog('warn', 'task.rejected', { parentSessionId, reason: 'catalog_unavailable' }, err);
      return jsonResult(
        {
          ok: false,
          code: 'catalog_unavailable',
          error: err instanceof Error ? err.message : 'Engine catalog unavailable',
        },
        true,
      );
    }
    if (dispatchKey) {
      const existing = findReusableDispatchTask(this.deps.store.listByParent(parentSessionId), dispatchKey);
      if (existing) return jsonResult(dispatchTaskResult(existing));
    }
    const resolved = resolveXAgentTarget({
      parentEngine: parentMeta.engine,
      parentPermissionMode: parentMeta.permissionMode ?? 'default',
      requestedEngine: typeof args.engine === 'string' ? args.engine : undefined,
      requestedModel: typeof args.model === 'string' ? args.model : undefined,
      requestedEffort: typeof args.effort === 'string' ? args.effort : undefined,
      requestedAgentPreset: typeof args.agent === 'string' ? args.agent : undefined,
      requestedAccess: typeof args.access === 'string' ? args.access : undefined,
      catalog,
      engineDefaults: settings.engineDefaults,
    });
    if (!resolved.ok) {
      xlog('warn', 'task.rejected', { parentSessionId, reason: resolved.code });
      return jsonResult({ ok: false, code: resolved.code, error: resolved.message }, true);
    }

    const now = Date.now();
    const taskId = `xa_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const role = typeof args.role === 'string' && args.role.trim() ? cutText(args.role.trim(), 60) : undefined;
    const attachments = Array.isArray(args.attachments)
      ? args.attachments.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : undefined;

    const record: XAgentTaskRecord = {
      id: taskId,
      parentSessionId,
      parentEngine: parentMeta.engine,
      parentPermissionMode: parentMeta.permissionMode ?? 'default',
      permissionMode: resolved.permissionMode,
      engine: resolved.engine,
      ...(resolved.modelId ? { modelId: resolved.modelId } : {}),
      ...(resolved.effort ? { effort: resolved.effort } : {}),
      ...(resolved.agentPreset ? { agentPreset: resolved.agentPreset } : {}),
      ...(role ? { role } : {}),
      ...(dispatchKey ? { dispatchKey } : {}),
      access: resolved.access,
      initialPrompt: prompt,
      ...(attachments?.length ? { attachments } : {}),
      status: 'spawning',
      startedAt: now,
      updatedAt: now,
    };

    this.deps.store.upsert(record);
    this.deps.store.flushNow();
    xlog('info', 'task.spawned', {
      taskId,
      parentSessionId,
      engine: resolved.engine,
      access: resolved.access,
      depth: 0,
    });

    const activeNow = this.deps.store.listAll().filter((t) => isXAgentActiveStatus(t.status)).length;
    if (activeNow > this.peakConcurrency) {
      this.peakConcurrency = activeNow;
      xlog('info', 'peak.concurrency', { peak: activeNow, parentSessionId });
    }

    this.deps.sessions.injectHostEvent(parentSessionId, buildHostBackgroundEvent(record, { lastEvent: 'spawning' }));
    this.notifyParent(parentSessionId);

    void this.runner.start(record, prompt, attachments, settings.xagent.taskTimeoutMin);

    return jsonResult({
      ok: true,
      taskId,
      engine: record.engine,
      ...(record.modelId ? { modelId: record.modelId } : {}),
      ...(record.role ? { role: record.role } : {}),
      access: record.access,
      permissionMode: resolved.permissionMode,
      status: record.status,
    });
  }

  private async handleWait(
    parentSessionId: string,
    args: Record<string, unknown>,
    meta?: XAgentToolCallMeta,
  ): Promise<McpToolResult> {
    const callId = meta?.callId?.trim() || `w_${randomUUID().slice(0, 8)}`;
    const mode: 'all' | 'any' = args.mode === 'any' ? 'any' : 'all';
    const settingsTimeout = this.deps.settings.getSettings().xagent.waitTimeoutSec;
    let timeoutSec = settingsTimeout;
    let pollOnly = false;
    if (args.timeout_sec !== undefined) {
      const reqSec = Number(args.timeout_sec);
      if (!Number.isFinite(reqSec) || reqSec < 0) {
        return jsonResult({ ok: false, code: 'invalid_args', error: 'timeout_sec must be a non-negative number.' }, true);
      }
      if (reqSec === 0) {
        pollOnly = true;
      } else {
        timeoutSec = Math.min(settingsTimeout, Math.max(1, Math.round(reqSec)));
      }
    }

    const requestedIds: string[] = [];
    if (Array.isArray(args.task_ids)) {
      for (const id of args.task_ids) {
        if (typeof id === 'string' && id.trim()) requestedIds.push(id.trim());
      }
    }
    if (typeof args.task_id === 'string' && args.task_id.trim() && !requestedIds.includes(args.task_id.trim())) {
      requestedIds.push(args.task_id.trim());
    }

    const parentTasks = this.deps.store.listByParent(parentSessionId);
    const missing: string[] = [];
    let targets: XAgentTaskRecord[] = [];
    if (requestedIds.length > 0) {
      for (const id of requestedIds) {
        const found = this.deps.store.get(id);
        if (!found || found.parentSessionId !== parentSessionId) {
          missing.push(id);
        } else {
          targets.push(found);
        }
      }
      if (targets.length === 0) {
        return jsonResult({ ok: false, code: 'task_not_found', error: `No matching subagent tasks found (${missing.join(', ')})`, missing }, true);
      }
    } else {
      targets = parentTasks.filter((t) => isXAgentActiveStatus(t.status));
      if (targets.length === 0) {
        const recentTerminal = parentTasks.filter((t) => isXAgentTerminalStatus(t.status) && !t.returnedToParent);
        return this.deliverTerminalResult(parentSessionId, recentTerminal, {
          ok: true,
          settled: true,
          timedOut: false,
          tasks: recentTerminal.map((t) => this.projectTask(t)),
        }, meta, 'agent_wait');
      }
    }

    const targetIdSet = new Set(targets.map((t) => t.id));
    if (this.isWaitConditionSatisfied(targetIdSet, mode)) {
      xlog('info', 'wait.started', { parentSessionId, callId, targetCount: targetIdSet.size, mode });
      xlog('info', 'wait.settled', { parentSessionId, callId, reason: 'already_settled', timedOut: false });
      const latestTargets = this.collectTargets(targetIdSet);
      return this.deliverTerminalResult(
        parentSessionId,
        latestTargets.filter((t) => isXAgentTerminalStatus(t.status)),
        {
          ok: true,
          settled: true,
          timedOut: false,
          tasks: latestTargets.map((t) => this.projectTask(t)),
          ...(missing.length > 0 ? { missing } : {}),
        },
        meta,
        'agent_wait',
      );
    }

    if (pollOnly) {
      const latestTargets = this.collectTargets(targetIdSet);
      return this.deliverTerminalResult(
        parentSessionId,
        latestTargets.filter((t) => isXAgentTerminalStatus(t.status)),
        {
          ok: true,
          settled: false,
          timedOut: false,
          reason: 'poll',
          tasks: latestTargets.map((t) => this.projectTask(t)),
          ...(missing.length > 0 ? { missing } : {}),
        },
        meta,
        'agent_wait',
      );
    }

    xlog('info', 'wait.started', { parentSessionId, callId, targetCount: targetIdSet.size, mode });

    const outcome = await new Promise<{ settled: boolean; timedOut: boolean; reason: string }>((resolve) => {
      const waiter: PendingWaiter = {
        callId,
        parentSessionId,
        targetIds: targetIdSet,
        mode,
        resolve,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          xlog('info', 'wait.settled', { parentSessionId, callId, reason: 'timeout', timedOut: true });
          resolve({ settled: false, timedOut: true, reason: 'timeout' });
        }, timeoutSec * 1_000),
      };
      this.waiters.add(waiter);
    });

    const latestTargets = this.collectTargets(targetIdSet);
    return this.deliverTerminalResult(
      parentSessionId,
      latestTargets.filter((t) => isXAgentTerminalStatus(t.status)),
      {
        ok: true,
        settled: outcome.settled,
        timedOut: outcome.timedOut,
        reason: outcome.reason,
        tasks: latestTargets.map((t) => this.projectTask(t)),
        ...(missing.length > 0 ? { missing } : {}),
      },
      meta,
      'agent_wait',
    );
  }

  private async handleSend(parentSessionId: string, args: Record<string, unknown>): Promise<McpToolResult> {
    const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : '';
    const message = typeof args.message === 'string' ? args.message.trim() : '';
    if (!taskId || !message) {
      return jsonResult({ ok: false, code: 'invalid_args', error: 'Both "task_id" and non-empty "message" are required.' }, true);
    }
    const task = this.deps.store.get(taskId);
    if (!task || task.parentSessionId !== parentSessionId) {
      return jsonResult({ ok: false, code: 'task_not_found', error: `Subagent task "${taskId}" not found in this session.` }, true);
    }

    const pre = checkCanSendToXAgentTask(task.status);
    if (!pre.ok) {
      return jsonResult({ ok: false, code: pre.code, error: pre.reason }, true);
    }

    xlog('info', 'send.forwarded', { taskId, parentSessionId, childSessionId: task.childSessionId });
    const attachments = Array.isArray(args.attachments)
      ? args.attachments.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : undefined;
    const res = await this.runner.sendFollowUp(taskId, message, attachments);
    if (!res.ok) {
      return jsonResult({ ok: false, code: 'send_failed', error: res.error ?? 'Failed to deliver follow-up' }, true);
    }
    return jsonResult({ ok: true, taskId, delivered: true, steered: res.steered === true });
  }

  private async handleResume(parentSessionId: string, args: Record<string, unknown>): Promise<McpToolResult> {
    const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : '';
    if (!taskId) {
      return jsonResult({ ok: false, code: 'invalid_args', error: '"task_id" is required.' }, true);
    }
    const task = this.deps.store.get(taskId);
    if (!task || task.parentSessionId !== parentSessionId) {
      return jsonResult({ ok: false, code: 'task_not_found', error: `Subagent task "${taskId}" not found in this session.` }, true);
    }
    if (task.parentClosedAt !== undefined) {
      return jsonResult({ ok: false, code: 'source_unavailable', error: 'The parent session was closed; its derived agents cannot be resumed.' }, true);
    }
    if (task.supersededByTaskId) {
      return jsonResult({
        ok: false,
        code: 'task_superseded',
        error: `Task "${taskId}" was superseded by a retask and cannot be resumed.`,
        supersededByTaskId: task.supersededByTaskId,
      }, true);
    }
    if (isXAgentActiveStatus(task.status)) {
      return jsonResult({ ok: true, alreadyActive: true, taskId, task: this.projectTask(task) });
    }
    if (!isXAgentRestartInterrupted(task)) {
      return jsonResult(
        { ok: false, code: 'task_not_resumable', error: `Task "${taskId}" is not interrupted by an application restart.`, task: this.projectTask(task) },
        true,
      );
    }
    const activeUser = task.childSessionId ? this.activeChildUser(parentSessionId, task.childSessionId, task.id) : undefined;
    if (activeUser) {
      return jsonResult({ ok: false, code: 'agent_busy', error: 'The original agent is running another task; use agent_send for that active task.', activeTaskId: activeUser.id }, true);
    }
    const parentMeta = this.deps.sessions.metaOf(parentSessionId);
    if (!parentMeta) {
      return jsonResult({ ok: false, code: 'parent_not_found', error: 'Parent session does not exist' }, true);
    }
    const depth = parentMeta.derivedKind ? XAGENT_MAX_DEPTH : 0;
    if (!isCallerEngineSupportedForXAgent(parentMeta.engine, depth)) {
      return jsonResult({ ok: false, code: depth >= XAGENT_MAX_DEPTH ? 'nested_spawn_forbidden' : 'caller_unsupported' }, true);
    }
    const settings = this.deps.settings.getSettings();
    if (!settings.xagent.enabled) {
      return jsonResult({ ok: false, code: 'disabled', error: 'Cross-engine subagent delegation is disabled in Settings.' }, true);
    }

    const reuseChildSessionId = task.childSessionId && this.deps.sessions.hasSession(task.childSessionId)
      ? task.childSessionId
      : undefined;
    let record = task;
    let mode: XAgentResumeMode = 'resumed';
    let executionPrompt = XAGENT_RESUME_PROMPT;
    if (!reuseChildSessionId) {
      if (!task.initialPrompt?.trim()) {
        return jsonResult(
          { ok: false, code: 'checkpoint_unavailable', error: 'The original child session and its persisted task prompt are both unavailable; spawn a new task instead.' },
          true,
        );
      }
      let catalog: readonly XAgentEngineSnapshot[];
      try {
        catalog = await this.deps.catalog.getCatalog();
      } catch (err) {
        return jsonResult(
          { ok: false, code: 'catalog_unavailable', error: err instanceof Error ? err.message : 'Engine catalog unavailable' },
          true,
        );
      }
      const resolved = resolveXAgentTarget({
        parentEngine: parentMeta.engine,
        parentPermissionMode: parentMeta.permissionMode ?? 'default',
        requestedEngine: task.engine,
        requestedModel: task.modelId,
        requestedEffort: task.effort,
        requestedAgentPreset: task.agentPreset,
        requestedAccess: task.access,
        catalog,
        engineDefaults: settings.engineDefaults,
      });
      if (!resolved.ok) {
        return jsonResult({ ok: false, code: resolved.code, error: resolved.message }, true);
      }
      const latest = this.deps.store.get(taskId);
      if (latest && isXAgentActiveStatus(latest.status)) {
        return jsonResult({ ok: true, alreadyActive: true, taskId, task: this.projectTask(latest) });
      }
      if (!latest || !isXAgentRestartInterrupted(latest)) {
        return jsonResult({ ok: false, code: 'task_not_resumable', error: `Task "${taskId}" is no longer resumable.` }, true);
      }
      if (latest.parentClosedAt !== undefined) {
        return jsonResult({ ok: false, code: 'source_unavailable', error: 'The parent session was closed; its derived agents cannot be resumed.' }, true);
      }
      if (latest.supersededByTaskId) {
        return jsonResult({ ok: false, code: 'task_superseded', error: `Task "${taskId}" was superseded by a retask and cannot be resumed.`, supersededByTaskId: latest.supersededByTaskId }, true);
      }
      const latestActiveUser = latest.childSessionId
        ? this.activeChildUser(parentSessionId, latest.childSessionId, latest.id)
        : undefined;
      if (latestActiveUser) {
        return jsonResult({ ok: false, code: 'agent_busy', error: 'The original agent is running another task; use agent_send for that active task.', activeTaskId: latestActiveUser.id }, true);
      }
      mode = 'restarted_with_handover';
      executionPrompt = buildXAgentHandoverPrompt(latest);
      record = this.deps.store.update(latest.id, {
        parentPermissionMode: parentMeta.permissionMode ?? 'default',
        permissionMode: resolved.permissionMode,
        engine: resolved.engine,
        modelId: resolved.modelId,
        effort: resolved.effort,
        agentPreset: resolved.agentPreset,
        access: resolved.access,
        childSessionId: undefined,
        worktreePath: undefined,
      }) ?? latest;
    }

    void this.runner.start(record, record.initialPrompt ?? 'Interrupted subagent task', mode === 'resumed' ? undefined : record.attachments, settings.xagent.taskTimeoutMin, {
      resume: { mode, executionPrompt, ...(reuseChildSessionId ? { reuseChildSessionId } : {}) },
    });
    const current = this.deps.store.get(taskId) ?? record;
    return jsonResult({
      ok: true,
      taskId,
      resumeMode: mode,
      ...(mode === 'restarted_with_handover' ? { degraded: true } : {}),
      task: this.projectTask(current),
    });
  }

  private async handleRetask(parentSessionId: string, args: Record<string, unknown>): Promise<McpToolResult> {
    const sourceTaskId = typeof args.task_id === 'string' ? args.task_id.trim() : '';
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    if (!sourceTaskId || !prompt) {
      return jsonResult({ ok: false, code: 'invalid_args', error: 'Both "task_id" and non-empty "prompt" are required.' }, true);
    }
    const source = this.deps.store.get(sourceTaskId);
    if (!source || source.parentSessionId !== parentSessionId) {
      return jsonResult({ ok: false, code: 'task_not_found', error: `Subagent task "${sourceTaskId}" not found in this session.` }, true);
    }
    if (source.closeReason === 'parent_closed' || source.parentClosedAt !== undefined) {
      return jsonResult({ ok: false, code: 'source_unavailable', error: 'The parent session was closed; its derived agents cannot be retasked.' }, true);
    }
    const parentMeta = this.deps.sessions.metaOf(parentSessionId);
    if (!parentMeta) {
      return jsonResult({ ok: false, code: 'parent_not_found', error: 'Parent session does not exist' }, true);
    }
    const depth = parentMeta.derivedKind ? XAGENT_MAX_DEPTH : 0;
    if (!isCallerEngineSupportedForXAgent(parentMeta.engine, depth)) {
      return jsonResult({ ok: false, code: depth >= XAGENT_MAX_DEPTH ? 'nested_spawn_forbidden' : 'caller_unsupported' }, true);
    }
    const settings = this.deps.settings.getSettings();
    if (!settings.xagent.enabled) {
      return jsonResult({ ok: false, code: 'disabled', error: 'Cross-engine subagent delegation is disabled in Settings.' }, true);
    }
    if (isXAgentActiveStatus(source.status)) {
      return jsonResult({ ok: false, code: 'agent_busy', error: 'The source task is still active; use agent_send instead.', activeTaskId: source.id }, true);
    }
    const sibling = source.childSessionId ? this.activeChildUser(parentSessionId, source.childSessionId, source.id) : undefined;
    if (sibling) {
      return jsonResult({ ok: false, code: 'agent_busy', error: 'The original agent is running another task; use agent_send for that active task.', activeTaskId: sibling.id }, true);
    }
    if (source.supersededByTaskId) {
      return jsonResult({ ok: false, code: 'task_superseded', error: 'This task was already retasked; retask the newest task in the chain instead.', supersededByTaskId: source.supersededByTaskId }, true);
    }

    let catalog: readonly XAgentEngineSnapshot[];
    try {
      catalog = await this.deps.catalog.getCatalog();
    } catch (err) {
      return jsonResult({ ok: false, code: 'catalog_unavailable', error: err instanceof Error ? err.message : 'Engine catalog unavailable' }, true);
    }
    const resolved = resolveXAgentTarget({
      parentEngine: parentMeta.engine,
      parentPermissionMode: parentMeta.permissionMode ?? 'default',
      requestedEngine: source.engine,
      requestedModel: source.modelId,
      requestedEffort: source.effort,
      requestedAgentPreset: source.agentPreset,
      requestedAccess: source.access,
      catalog,
      engineDefaults: settings.engineDefaults,
    });
    if (!resolved.ok) return jsonResult({ ok: false, code: resolved.code, error: resolved.message }, true);

    await this.runner.waitForRelease(sourceTaskId);
    const latestSource = this.deps.store.get(sourceTaskId);
    if (latestSource?.closeReason === 'parent_closed' || latestSource?.parentClosedAt !== undefined) {
      return jsonResult({ ok: false, code: 'source_unavailable', error: 'The parent session was closed; its derived agents cannot be retasked.' }, true);
    }
    if (!latestSource || isXAgentActiveStatus(latestSource.status)) {
      return jsonResult({ ok: false, code: 'agent_busy', error: 'The source task became active; use agent_send instead.', activeTaskId: sourceTaskId }, true);
    }
    const latestSibling = latestSource.childSessionId
      ? this.activeChildUser(parentSessionId, latestSource.childSessionId, latestSource.id)
      : undefined;
    if (latestSibling) {
      return jsonResult({ ok: false, code: 'agent_busy', error: 'The original agent accepted another task; use agent_send for that active task.', activeTaskId: latestSibling.id }, true);
    }
    if (latestSource.supersededByTaskId) {
      return jsonResult({ ok: false, code: 'task_superseded', error: 'This task was already retasked; retask the newest task in the chain instead.', supersededByTaskId: latestSource.supersededByTaskId }, true);
    }

    const reuseChildSessionId = latestSource.childSessionId && this.deps.sessions.hasSession(latestSource.childSessionId)
      ? latestSource.childSessionId
      : undefined;
    const mode: XAgentRetaskMode = reuseChildSessionId ? 'retasked' : 'retasked_with_handover';
    let usageBaseline: XAgentTaskRecord['usage'];
    let costBaseline: number | undefined;
    let timingBaseline: XAgentTimingTotals | undefined;
    if (reuseChildSessionId) {
      const snapshot = this.deps.sessions.captureUsageSnapshot?.(reuseChildSessionId);
      usageBaseline = snapshot?.usage ?? (latestSource.usageBeforeHandover
        ? subtractRetaskUsage(latestSource.usage, latestSource.usageBeforeHandover, latestSource.resolvedModel ?? latestSource.modelId)
        : latestSource.usageBaselineForRetask
          ? mergeResumedUsage(latestSource.usageBaselineForRetask, latestSource.usage, latestSource.resolvedModel ?? latestSource.modelId)
          : latestSource.usage);
      timingBaseline = timingOfRecord(snapshot) ?? timingOfRecord(
        latestSource.usageBeforeHandover
          ? subtractRetaskTiming(timingOfRecord(latestSource), latestSource.timingBeforeHandover)
          : latestSource.timingBaselineForRetask
            ? mergeResumedTiming(latestSource.timingBaselineForRetask, timingOfRecord(latestSource))
            : timingOfRecord(latestSource),
      );
      costBaseline = snapshot?.costUsd;
      if (costBaseline === undefined && snapshot && usageBaseline) {
        costBaseline = this.deps.sessions.estimateCostUsd?.(
          reuseChildSessionId,
          usageBaseline,
          usageBaseline.contextUsed,
          snapshot.resolvedModel ?? latestSource.resolvedModel ?? latestSource.modelId,
        );
      }
      if (costBaseline === undefined) {
        costBaseline = latestSource.usageBeforeHandover
          ? subtractRetaskCost(latestSource.costUsd, latestSource.costBeforeHandover)
          : latestSource.costBaselineForRetask !== undefined
            ? sumTaskCost(latestSource.costBaselineForRetask, latestSource.costUsd)
            : latestSource.costUsd;
      }
    }

    const now = Date.now();
    const taskId = `xa_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const attachments = Array.isArray(args.attachments)
      ? args.attachments.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : undefined;
    const record: XAgentTaskRecord = {
      id: taskId,
      parentSessionId,
      parentEngine: parentMeta.engine,
      parentPermissionMode: parentMeta.permissionMode ?? 'default',
      permissionMode: resolved.permissionMode,
      engine: resolved.engine,
      ...(resolved.modelId ? { modelId: resolved.modelId } : {}),
      ...(resolved.effort ? { effort: resolved.effort } : {}),
      ...(resolved.agentPreset ? { agentPreset: resolved.agentPreset } : {}),
      ...(latestSource.role ? { role: latestSource.role } : {}),
      access: resolved.access,
      initialPrompt: prompt,
      ...(attachments?.length ? { attachments } : {}),
      ...(reuseChildSessionId ? { childSessionId: reuseChildSessionId } : {}),
      retaskedFromTaskId: sourceTaskId,
      retaskMode: mode,
      ...(usageBaseline ? { usageBaselineForRetask: usageBaseline } : {}),
      ...(costBaseline !== undefined ? { costBaselineForRetask: costBaseline } : {}),
      ...(timingBaseline ? { timingBaselineForRetask: timingBaseline } : {}),
      status: 'spawning',
      startedAt: now,
      updatedAt: now,
    };
    this.deps.store.update(sourceTaskId, { supersededByTaskId: taskId });
    this.deps.store.upsert(record);
    this.deps.store.flushNow();
    xlog('info', 'task.spawned', { taskId, parentSessionId, engine: record.engine, access: record.access, depth: 0 });
    xlog('info', 'task.retasked', { taskId, parentSessionId, sourceTaskId, childSessionId: reuseChildSessionId, mode });

    const activeNow = this.deps.store.listAll().filter((t) => isXAgentActiveStatus(t.status)).length;
    if (activeNow > this.peakConcurrency) {
      this.peakConcurrency = activeNow;
      xlog('info', 'peak.concurrency', { peak: activeNow, parentSessionId });
    }
    this.deps.sessions.injectHostEvent(parentSessionId, buildHostBackgroundEvent(record, { lastEvent: 'spawning' }));
    this.notifyParent(parentSessionId);
    const executionPrompt = reuseChildSessionId
      ? buildXAgentRetaskPrompt(prompt)
      : buildXAgentRetaskHandoverPrompt(latestSource, prompt);
    void this.runner.start(record, prompt, attachments, settings.xagent.taskTimeoutMin, {
      retask: { mode, executionPrompt, ...(reuseChildSessionId ? { reuseChildSessionId } : {}) },
    });
    return jsonResult({
      ok: true,
      taskId,
      sourceTaskId,
      retaskMode: mode,
      ...(mode === 'retasked_with_handover' ? { degraded: true } : {}),
      task: this.projectTask(this.deps.store.get(taskId) ?? record),
    });
  }

  private acquireCancelReturnOwner(taskId: string): void {
    this.cancelReturnOwners.set(taskId, (this.cancelReturnOwners.get(taskId) ?? 0) + 1);
  }

  private releaseCancelReturnOwner(taskId: string): void {
    const next = (this.cancelReturnOwners.get(taskId) ?? 0) - 1;
    if (next <= 0) this.cancelReturnOwners.delete(taskId);
    else this.cancelReturnOwners.set(taskId, next);
  }

  private async handleCancel(
    parentSessionId: string,
    args: Record<string, unknown>,
    meta?: XAgentToolCallMeta,
  ): Promise<McpToolResult> {
    const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : '';
    if (!taskId) {
      return jsonResult({ ok: false, code: 'invalid_args', error: '"task_id" is required.' }, true);
    }
    const task = this.deps.store.get(taskId);
    if (!task || task.parentSessionId !== parentSessionId) {
      return jsonResult({ ok: false, code: 'task_not_found', error: `Subagent task "${taskId}" not found in this session.` }, true);
    }
    if (isXAgentTerminalStatus(task.status)) {
      const unreturned = !task.returnedToParent && task.closeReason !== 'parent_closed' ? [task] : [];
      return this.deliverTerminalResult(
        parentSessionId,
        unreturned,
        { ok: true, alreadyTerminal: true, task: this.projectTask(task) },
        meta,
        'agent_cancel',
      );
    }
    const reason = typeof args.reason === 'string' && args.reason.trim() ? cutText(args.reason.trim(), 80) : 'agent_cancel';
    this.acquireCancelReturnOwner(taskId);
    try {
      await this.runner.cancel(taskId, { reason });
    } catch (err) {
      const latest = this.deps.store.get(taskId);
      if (latest && isXAgentTerminalStatus(latest.status) && !latest.returnedToParent && latest.closeReason !== 'parent_closed') {
        this.returns.schedule(parentSessionId);
      }
      throw err;
    } finally {
      this.releaseCancelReturnOwner(taskId);
    }
    this.settleMatchingWaiters(parentSessionId, taskId);
    const updated = this.deps.store.get(taskId) ?? task;
    const terminalTasks =
      isXAgentTerminalStatus(updated.status) && !updated.returnedToParent && updated.closeReason !== 'parent_closed'
        ? [updated]
        : [];
    return this.deliverTerminalResult(
      parentSessionId,
      terminalTasks,
      { ok: true, task: this.projectTask(updated) },
      meta,
      'agent_cancel',
    );
  }

  private async handleStatus(parentSessionId: string, args: Record<string, unknown>): Promise<McpToolResult> {
    const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : '';
    if (taskId) {
      const task = this.deps.store.get(taskId);
      if (!task || task.parentSessionId !== parentSessionId) {
        return jsonResult({ ok: false, code: 'task_not_found', error: `Subagent task "${taskId}" not found in this session.` }, true);
      }
      return jsonResult({ ok: true, task: this.projectTask(task) });
    }
    const catalog = await Promise.resolve(this.deps.catalog.getCatalog()).catch(
      (): readonly XAgentEngineSnapshot[] => [],
    );
    return jsonResult({
      ok: true,
      tasks: this.listTasksForParent(parentSessionId),
      defaultModelPolicy:
        'Omit "model" and "effort" in agent_spawn to use each engine\'s user-configured defaultModelId/defaultEffort unless the user explicitly requested a different model or effort.',
      availableEngines: catalog
        .filter((e) => e.available)
        .map((e) => ({
          id: e.id,
          defaultModelId: e.defaultModelId,
          ...(e.defaultEffort ? { defaultEffort: e.defaultEffort } : {}),
          models: selectCatalogModelsForStatus(e.models, e.defaultModelId, 20).map((m) => ({
            id: m.id,
            label: m.label,
            alias: m.alias,
            ...(m.efforts?.length ? { efforts: [...m.efforts] } : {}),
          })),
        })),
    });
  }

  private emitTaskChanged(taskId: string): void {
    const task = this.deps.store.get(taskId);
    if (!task) return;
    this.runner.syncCardApprovalState(task);
    this.notifyParent(task.parentSessionId);
  }

  private onTaskTerminal(taskId: string): void {
    const task = this.deps.store.get(taskId);
    if (!task) return;
    const waited = this.settleMatchingWaiters(task.parentSessionId, taskId);
    const ownedByAgentCancel = (this.cancelReturnOwners.get(taskId) ?? 0) > 0;
    if (!waited && !ownedByAgentCancel && !task.returnedToParent && task.closeReason !== 'parent_closed') {
      this.returns.schedule(task.parentSessionId);
    }
  }

  private isWaitConditionSatisfied(targetIds: ReadonlySet<string>, mode: 'all' | 'any'): boolean {
    if (targetIds.size === 0) return true;
    let terminalCount = 0;
    for (const id of targetIds) {
      const t = this.deps.store.get(id);
      if (!t || isXAgentTerminalStatus(t.status)) {
        terminalCount += 1;
        if (mode === 'any') return true;
      }
    }
    return terminalCount >= targetIds.size;
  }

  private settleMatchingWaiters(parentSessionId: string, _changedTaskId: string): boolean {
    let anySatisfied = false;
    for (const waiter of [...this.waiters]) {
      if (waiter.parentSessionId !== parentSessionId) continue;
      if (!this.isWaitConditionSatisfied(waiter.targetIds, waiter.mode)) continue;
      clearTimeout(waiter.timer);
      this.waiters.delete(waiter);
      anySatisfied = true;
      xlog('info', 'wait.settled', {
        parentSessionId,
        callId: waiter.callId,
        reason: 'completed',
        timedOut: false,
      });
      waiter.resolve({ settled: true, timedOut: false, reason: 'completed' });
    }
    return anySatisfied;
  }

  private abortWaitersForParent(parentSessionId: string, reason: string): void {
    for (const waiter of [...this.waiters]) {
      if (waiter.parentSessionId !== parentSessionId) continue;
      clearTimeout(waiter.timer);
      this.waiters.delete(waiter);
      xlog('info', 'wait.settled', {
        parentSessionId,
        callId: waiter.callId,
        reason,
        timedOut: false,
      });
      waiter.resolve({ settled: false, timedOut: false, reason });
    }
  }

  private collectTargets(targetIds: ReadonlySet<string>): XAgentTaskRecord[] {
    const out: XAgentTaskRecord[] = [];
    for (const id of targetIds) {
      const t = this.deps.store.get(id);
      if (t) out.push(t);
    }
    return out;
  }

  private deliverTerminalResult(
    parentSessionId: string,
    terminalTasks: readonly XAgentTaskRecord[],
    payload: Record<string, unknown>,
    meta: XAgentToolCallMeta | undefined,
    source: 'agent_wait' | 'agent_cancel',
  ): McpToolResult {
    const unreturnedSnapshots = terminalTasks
      .filter((t) => !t.returnedToParent && t.closeReason !== 'parent_closed')
      .map((t) => ({ id: t.id, status: t.status, endedAt: t.endedAt, resumeCount: t.resumeCount ?? 0 }));
    if (!meta?.onDeliverySettled) {
      this.markReturned(terminalTasks);
      return jsonResult(payload);
    }
    meta.onDeliverySettled((ok) => {
      if (ok) {
        this.markReturnedBySnapshots(parentSessionId, unreturnedSnapshots);
        return;
      }
      const stillUnreturned = unreturnedSnapshots.filter((snap) => {
        const cur = this.deps.store.get(snap.id);
        return (
          !!cur &&
          cur.parentSessionId === parentSessionId &&
          isXAgentTerminalStatus(cur.status) &&
          cur.status === snap.status &&
          cur.endedAt === snap.endedAt &&
          (cur.resumeCount ?? 0) === snap.resumeCount &&
          !cur.returnedToParent &&
          cur.closeReason !== 'parent_closed'
        );
      });
      if (stillUnreturned.length > 0) {
        xlog('warn', 'wait.delivery_failed', {
          parentSessionId,
          reason: 'transport_aborted',
          ...(source !== 'agent_wait' ? { tool: source } : {}),
          count: stillUnreturned.length,
        });
        this.returns.schedule(parentSessionId);
      }
    });
    return jsonResult(payload);
  }

  private markReturnedBySnapshots(
    parentSessionId: string,
    snapshots: ReadonlyArray<{ id: string; status: XAgentTaskRecord['status']; endedAt: number | undefined; resumeCount: number }>,
  ): void {
    if (snapshots.length === 0) return;
    const records: XAgentTaskRecord[] = [];
    for (const snap of snapshots) {
      const task = this.deps.store.get(snap.id);
      if (
        task &&
        task.parentSessionId === parentSessionId &&
        isXAgentTerminalStatus(task.status) &&
        task.status === snap.status &&
        task.endedAt === snap.endedAt &&
        (task.resumeCount ?? 0) === snap.resumeCount
      ) {
        records.push(task);
      }
    }
    this.markReturned(records);
  }

  private markReturned(tasks: readonly XAgentTaskRecord[]): void {
    const touchedParents = new Set<string>();
    for (const t of tasks) {
      if (!t.returnedToParent) {
        this.deps.store.update(t.id, { returnedToParent: true });
        touchedParents.add(t.parentSessionId);
      }
    }
    for (const pid of touchedParents) {
      this.returns.clearPendingIfEmpty(pid);
      this.notifyParent(pid);
    }
  }

  private notifyParent(parentSessionId: string): void {
    try {
      this.deps.notify?.onTasksChanged?.(parentSessionId, this.listTasksForParent(parentSessionId));
    } catch (err) {
      xlog('warn', 'child.projection_failed', {
        parentSessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
