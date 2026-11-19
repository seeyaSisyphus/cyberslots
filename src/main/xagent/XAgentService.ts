/**
 * XAgentService — `cyberslots-agents` 跨引擎子代理协调核心服务。
 *
 * 职责：
 *   1. 对 MCP loopback 暴露 5 个工具：`agent_spawn` / `agent_wait` / `agent_send` / `agent_cancel` / `agent_status`；
 *   2. 严格执行派单深度限制（depth = 1）、父权限不提权继承、父子所有权校验；
 *   3. 并发不设硬上限（无 queued 态），实时记录 `peak.concurrency`；
 *   4. 协调 ApprovalRelay（审批转发）与 ReturnScheduler（Auto-Return 防抖合并回传）；
 *   5. 暴露渲染层/IPC 控制接口：列表查询、手动取消、Composer 输入感知、Ask 手动下发。
 */

import { randomUUID } from 'node:crypto';
import { cutText } from '@shared/text';
import { extractXAgentToolName } from '@shared/mcpToolName';
import { XAGENT_MAX_DEPTH, type XAgentParentSignal, type XAgentTaskPublicView, type XAgentTaskRecord } from '@shared/xagent';
import type { EngineId, UsageModelSegment } from '@shared/types';
import type { SessionFamilyNode } from '@shared/sessionFamily';
import {
  checkCanSendToXAgentTask,
  isXAgentActiveStatus,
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
import { ChildRunner, type ChildRunnerSettleOverrides } from './ChildRunner';
import type { XAgentCatalogPort, XAgentNotifyPort, XAgentSessionPort, XAgentSettingsPort } from './ports';
import { buildHostBackgroundEvent, toPublicTaskView } from './projections';
import { ReturnScheduler } from './ReturnScheduler';
import type { XAgentTaskStore } from './XAgentTaskStore';
import { xlog } from './xlog';

export interface McpToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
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
  settleOverrides?: ChildRunnerSettleOverrides;
}

interface PendingWaiter {
  callId: string;
  parentSessionId: string;
  targetIds: Set<string>;
  mode: 'all' | 'any';
  resolve: (result: { settled: boolean; timedOut: boolean; reason: string }) => void;
  timer: NodeJS.Timeout;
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
  private peakConcurrency = 0;
  private cachedEnginesHint = '';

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
    );
    this.runner = new ChildRunner(deps.sessions, deps.store, this.approvals, {
      onTaskChanged: (taskId) => this.emitTaskChanged(taskId),
      onTaskTerminal: (taskId) => this.onTaskTerminal(taskId),
      settleOverrides: deps.settleOverrides,
    });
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
      this.cachedEnginesHint = avail
        .map((e) => {
          if (!e.defaultModelId) return e.id;
          return e.defaultEffort
            ? `${e.id}(default:${e.defaultModelId},effort:${e.defaultEffort})`
            : `${e.id}(default:${e.defaultModelId})`;
        })
        .join(', ');
    } catch {
      // ignore
    }
  }

  manifestJson(): string {
    const enginesSuffix = this.cachedEnginesHint
      ? ` Available engines right now: ${this.cachedEnginesHint}.`
      : '';
    const tools = [
      {
        name: 'agent_spawn',
        description:
          'Spawn an asynchronous cross-engine subagent task and return immediately with taskId.' +
          ' ONLY use this when the user explicitly requests "xagent", cross-engine delegation, or another specific AI engine; for ordinary "subagent" requests, ALWAYS prefer the current engine\'s own native subagent mechanism instead of this MCP tool.' +
          enginesSuffix +
          ' IMPORTANT: omit "model" and "effort" to use the user\'s configured defaultModelId/defaultEffort unless the user explicitly specifies another model or effort (do NOT switch to -highspeed, flash, or other variants on your own during retries or parallel splits).' +
          ' Use agent_wait to wait for results, agent_status to poll, agent_send to steer/follow-up, or agent_cancel to abort.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            engine: { type: 'string', description: 'Target engine ID (optional; defaults to parent engine).' },
            model: {
              type: 'string',
              description:
                'Optional model ID, alias, or suffix within target engine. OMIT by default so the engine uses the user\'s configured defaultModelId; set this ONLY when the user explicitly requests a specific non-default model.',
            },
            effort: {
              type: 'string',
              description:
                'Optional reasoning effort (e.g. low/medium/high/max). OMIT by default so the engine uses the user\'s configured defaultEffort; ONLY set when the user explicitly requests an effort, and pick only from the target model\'s supported efforts in agent_status.',
            },
            agent: { type: 'string', description: 'Optional target engine agent preset.' },
            role: { type: 'string', description: 'Short display role label for UI/task card (e.g. "auditor", "researcher").' },
            access: {
              type: 'string',
              enum: ['shared', 'worktree'],
              description: 'Workspace mode: "shared" (default, operates on current workspace) or "worktree" (isolated git worktree).',
            },
            prompt: { type: 'string', description: 'Task instruction for the subagent.' },
            attachments: { type: 'array', items: { type: 'string' }, description: 'Optional local file paths to attach.' },
          },
          required: ['prompt'],
        },
      },
      {
        name: 'agent_wait',
        description:
          'Wait until one or all spawned subagent tasks reach terminal state (or timeout). Marks waited terminal tasks as delivered.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            task_ids: {
              type: 'array',
              items: { type: 'string' },
              description: 'Specific taskIds to wait for (optional; omits = wait for all currently active tasks of this session).',
            },
            task_id: { type: 'string', description: 'Convenience alias for a single taskId.' },
            mode: { type: 'string', enum: ['all', 'any'], description: 'Wait for "all" (default) or "any" task to finish.' },
            timeout_sec: {
              type: 'number',
              description:
                'Max seconds to wait for this call (prefer <= 120s per call when caller host limits MCP call duration; longer tasks still notify automatically on completion).',
            },
          },
        },
      },
      {
        name: 'agent_send',
        description: 'Send a follow-up / steering instruction to an active running subagent task.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            task_id: { type: 'string', description: 'Target subagent taskId.' },
            message: { type: 'string', description: 'Follow-up message or steering instruction.' },
            attachments: { type: 'array', items: { type: 'string' } },
          },
          required: ['task_id', 'message'],
        },
      },
      {
        name: 'agent_cancel',
        description: 'Cancel a running/spawning subagent task and release its runtime.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            task_id: { type: 'string', description: 'Target subagent taskId.' },
            reason: { type: 'string', description: 'Optional cancellation reason.' },
          },
          required: ['task_id'],
        },
      },
      {
        name: 'agent_status',
        description:
          'Check live status/results of one subagent task, or omit task_id to list all tasks in this session and currently available engines (including defaultModelId, defaultEffort, and per-model supported efforts).',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            task_id: { type: 'string', description: 'Optional taskId; omit to list all session tasks and available engines.' },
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
    meta?: { callId?: string },
  ): Promise<McpToolResult> {
    const toolName = extractXAgentToolName(rawName);
    if (!toolName) {
      return jsonResult({ ok: false, error: `Unknown cyberslots-agents tool: ${rawName}` }, true);
    }
    switch (toolName) {
      case 'agent_spawn':
        return this.handleSpawn(parentSessionId, args);
      case 'agent_wait':
        return this.handleWait(parentSessionId, args, meta?.callId);
      case 'agent_send':
        return this.handleSend(parentSessionId, args);
      case 'agent_cancel':
        return this.handleCancel(parentSessionId, args);
      case 'agent_status':
        return this.handleStatus(parentSessionId, args);
    }
  }

  listTasksForParent(parentSessionId: string): XAgentTaskPublicView[] {
    return this.deps.store.listByParent(parentSessionId).map((t) => toPublicTaskView(t));
  }

  getDerivedSessionIds(parentSessionId: string): string[] {
    const ids: string[] = [];
    for (const t of this.deps.store.listByParent(parentSessionId)) {
      if (t.childSessionId) ids.push(t.childSessionId);
    }
    return ids;
  }

  hasActiveTasksForParent(parentSessionId: string): boolean {
    return this.deps.store.listByParent(parentSessionId).some((t) => isXAgentActiveStatus(t.status));
  }

  /** 按宿主聚合 XAgent 任务的排序冒泡信号（活跃时间戳 + 是否仍有在途任务）。 */
  listParentSignals(): Record<string, XAgentParentSignal> {
    return summarizeXAgentParentSignals(this.deps.store.listAll());
  }

  /** 单个宿主的 XAgent 排序冒泡信号。 */
  getParentSignal(parentSessionId: string): XAgentParentSignal | undefined {
    return summarizeXAgentParentSignal(this.deps.store.listByParent(parentSessionId));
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
    for (const t of this.deps.store.listByParent(parentSessionId)) {
      const input = t.usage?.inputTokens ?? 0;
      const output = t.usage?.outputTokens ?? 0;
      const cached = t.usage?.cachedInputTokens ?? 0;
      const hasCost = typeof t.costUsd === 'number' && Number.isFinite(t.costUsd) && t.costUsd > 0;
      if (input + output + cached <= 0 && !hasCost) continue;
      out.push({
        ...(t.childSessionId ? { derivedSessionId: t.childSessionId } : {}),
        model: t.resolvedModel ?? t.modelId,
        engine: t.engine,
        input,
        output,
        cached,
        ...(t.usage?.apiCalls !== undefined ? { calls: t.usage.apiCalls } : {}),
        ...(t.usage?.byModel?.length ? { byModel: t.usage.byModel } : {}),
        ...(t.costUsd !== undefined ? { costUsd: t.costUsd } : {}),
        ...(t.genMs !== undefined ? { genMs: t.genMs } : {}),
        ...(t.rateMs !== undefined ? { rateMs: t.rateMs } : {}),
        ...(t.rateOutput !== undefined ? { rateOutput: t.rateOutput } : {}),
        ts: t.endedAt ?? t.updatedAt ?? t.startedAt,
      });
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
    this.abortWaitersForParent(parentSessionId, 'parent_closed');
    this.returns.clearParent(parentSessionId, 'parent_closed');
    const active = this.deps.store
      .listByParent(parentSessionId)
      .filter((t) => isXAgentActiveStatus(t.status));
    await Promise.all(active.map((t) => this.runner.cancel(t.id, { parentClosed: true, reason: 'parent_closed' })));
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
      access: resolved.access,
      status: 'spawning',
      startedAt: now,
      updatedAt: now,
    };

    this.deps.store.upsert(record);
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
    rawCallId?: string,
  ): Promise<McpToolResult> {
    const callId = rawCallId?.trim() || `w_${randomUUID().slice(0, 8)}`;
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
        this.markReturned(recentTerminal);
        return jsonResult({
          ok: true,
          settled: true,
          timedOut: false,
          tasks: recentTerminal.map((t) => toPublicTaskView(t)),
        });
      }
    }

    const targetIdSet = new Set(targets.map((t) => t.id));
    if (this.isWaitConditionSatisfied(targetIdSet, mode)) {
      xlog('info', 'wait.started', { parentSessionId, callId, targetCount: targetIdSet.size, mode });
      xlog('info', 'wait.settled', { parentSessionId, callId, reason: 'already_settled', timedOut: false });
      const latestTargets = this.collectTargets(targetIdSet);
      this.markReturned(latestTargets.filter((t) => isXAgentTerminalStatus(t.status)));
      return jsonResult({
        ok: true,
        settled: true,
        timedOut: false,
        tasks: latestTargets.map((t) => toPublicTaskView(t)),
        ...(missing.length > 0 ? { missing } : {}),
      });
    }

    if (pollOnly) {
      const latestTargets = this.collectTargets(targetIdSet);
      this.markReturned(latestTargets.filter((t) => isXAgentTerminalStatus(t.status)));
      return jsonResult({
        ok: true,
        settled: false,
        timedOut: false,
        reason: 'poll',
        tasks: latestTargets.map((t) => toPublicTaskView(t)),
        ...(missing.length > 0 ? { missing } : {}),
      });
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
    this.markReturned(latestTargets.filter((t) => isXAgentTerminalStatus(t.status)));
    return jsonResult({
      ok: true,
      settled: outcome.settled,
      timedOut: outcome.timedOut,
      reason: outcome.reason,
      tasks: latestTargets.map((t) => toPublicTaskView(t)),
      ...(missing.length > 0 ? { missing } : {}),
    });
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

  private async handleCancel(parentSessionId: string, args: Record<string, unknown>): Promise<McpToolResult> {
    const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : '';
    if (!taskId) {
      return jsonResult({ ok: false, code: 'invalid_args', error: '"task_id" is required.' }, true);
    }
    const task = this.deps.store.get(taskId);
    if (!task || task.parentSessionId !== parentSessionId) {
      return jsonResult({ ok: false, code: 'task_not_found', error: `Subagent task "${taskId}" not found in this session.` }, true);
    }
    if (isXAgentTerminalStatus(task.status)) {
      return jsonResult({ ok: true, alreadyTerminal: true, task: toPublicTaskView(task) });
    }
    const reason = typeof args.reason === 'string' && args.reason.trim() ? cutText(args.reason.trim(), 80) : 'agent_cancel';
    await this.runner.cancel(taskId, { reason });
    this.settleMatchingWaiters(parentSessionId, taskId);
    const updated = this.deps.store.get(taskId) ?? task;
    return jsonResult({ ok: true, task: toPublicTaskView(updated) });
  }

  private async handleStatus(parentSessionId: string, args: Record<string, unknown>): Promise<McpToolResult> {
    const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : '';
    if (taskId) {
      const task = this.deps.store.get(taskId);
      if (!task || task.parentSessionId !== parentSessionId) {
        return jsonResult({ ok: false, code: 'task_not_found', error: `Subagent task "${taskId}" not found in this session.` }, true);
      }
      return jsonResult({ ok: true, task: toPublicTaskView(task) });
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
    if (!waited && !task.returnedToParent && task.closeReason !== 'parent_closed') {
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

  private markReturned(tasks: readonly XAgentTaskRecord[]): void {
    const touchedParents = new Set<string>();
    for (const t of tasks) {
      if (!t.returnedToParent) {
        this.deps.store.update(t.id, { returnedToParent: true });
        touchedParents.add(t.parentSessionId);
      }
    }
    for (const pid of touchedParents) {
      this.notifyParent(pid);
    }
  }

  private notifyParent(parentSessionId: string): void {
    this.deps.notify?.onTasksChanged?.(parentSessionId, this.listTasksForParent(parentSessionId));
  }
}
