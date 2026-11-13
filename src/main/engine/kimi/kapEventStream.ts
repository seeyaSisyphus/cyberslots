/**
 * Kimi KAP 主线程事件路由、工具卡派发、压缩合成回合、goal 状态同步与用量账本。
 */

import type { EngineEvent, GoalInfo, KimiCatalogModel, PermissionMode } from '@shared/types';
import type { InFlightUsageSnapshot } from '../EngineAdapter';
import { L } from '../../i18n';
import { compatAudit } from '../compatAudit';
import { formatCompactionTitle } from '../compactionFormat';
import type { ToolCardController } from '../lifecycle/toolCardController';
import { buildToolCard, buildToolContent, syntheticCardId } from '../toolCard';
import { TurnUsageAccumulator } from '../turnUsage';
import {
  mapGoalInfo,
  mapKapNotice,
  mapKapPerm,
  resolveKapContextUpdate,
  stringifyOutputFull,
  type KapAuditSummary,
  type KapContextUpdateInput,
} from './kapCommon';
import { BG_WAIT_TITLE_RE, KAP_MAIN_AGENT_ID, type KapSubagentEvents } from './kapSubagentEvents';
import { mapTodoEntries, type KapToolView } from './kapToolView';
import { buildKapInternalEvent } from './kapTranscriptIngress';

type Json = Record<string, unknown>;

export interface ActivePrompt {
  promptId: string;
  localTurn: number;
  engineTurnId?: number;
  enginePromptId?: string;
  turnFloor?: number;
  submitDone?: boolean;
  resolve: (reason: string) => void;
}

const TURN_ACTIVITY_TYPES = new Set([
  'turn.step.started',
  'turn.step.completed',
  'tool.call.started',
  'tool.result',
  'tool.progress',
  'assistant.delta',
  'thinking.delta',
]);

export const SUBAGENT_LIFECYCLE_TYPES = new Set([
  'subagent.spawned',
  'subagent.started',
  'subagent.suspended',
  'subagent.completed',
  'subagent.failed',
  'subagent.cancelled',
  'subagent.model.updated',
]);

const KNOWN_IGNORED_EVENTS = new Set([
  'prompt.submitted',
  'prompt.steered',
  'turn.step.started',
  'turn.step.retrying',
  'turn.step.interrupted',
  'tool.call.delta',
  'tool.list.updated',
  'shell.started',
  'shell.output',
  'shell.completed',
  'session.meta.updated',
  'event.session.created',
  'event.session.status_changed',
  'event.workspace.created',
  'event.workspace.updated',
  'event.workspace.deleted',
  'mcp.server.status',
  'skill.activated',
  'plugin_command.activated',
  'hook.result',
  'cron.fired',
  'task.started',
  'task.terminated',
  'warning',
  'context.spliced',
  'prompt.started',
  'prompt.queued',
  'turn.steer',
  'task.notified',
  'agent.created',
  'agent.disposed',
  'permission.approval.requested',
  'permission.approval.resolved',
  'event.approval.resolved',
  'event.question.answered',
  'plan.revision',
]);

export interface KapEventStreamHost {
  emit(event: EngineEvent): void;
  emitGoalUpdate(goal: GoalInfo | null): void;
  emitUsageUpdate(used: number, size: number): void;
  emitSwarmUpdate(active: boolean): void;
  emitTowerUpdate(active: boolean): void;
  emitBgTurnEnded(input: {
    turnId: number;
    goalActive: boolean;
    usage?: ReturnType<TurnUsageAccumulator['finish']>;
    durationMs?: number;
    backgroundPending: boolean;
  }): void;
  emitModels(current: string): void;
  syncModeFromEngine(reported: { perm?: PermissionMode; plan?: boolean }): boolean;
  requestPendingInteractions(): void;
  displayView(display: Json | undefined): KapToolView;
  getCatalogEntries(): KimiCatalogModel[];
  getConfiguredModelId(): string | undefined;
  getCurModel(): string;
  setCurModel(model: string): void;
  getCurSwarm(): boolean;
  setCurSwarm(active: boolean): void;
  getCurTower(): boolean;
  setCurTower(active: boolean): void;
  getTurnId(): number;
  incrementTurnId(): number;
  setTurnIdIfGreater(n: number): void;
  getActive(): ActivePrompt | undefined;
  getBgTurn(): { engineTurnId: number; localTurn: number } | undefined;
  setBgTurn(turn: { engineTurnId: number; localTurn: number } | undefined): void;
  getCompactTurn(): number | undefined;
  setCompactTurn(turn: number | undefined): void;
  getLastMainEngineTurnId(): number | undefined;
  setLastMainEngineTurnId(id: number | undefined): void;
  getLastGoalStatus(): string | undefined;
  setLastGoalStatus(status: string | undefined): void;
  syncGoalPoll(status: string): void;
  stopGoalPoll(): void;
  isTerminated(): boolean;
  holdTool(id: string): void;
  releaseTool(id: string): void;
  refreshStatus(): void;
}

export class KapEventStream {
  readonly turnUsage = new TurnUsageAccumulator();
  mainAgentId: string | undefined;
  lastCtx: { used: number; size: number } | undefined;

  private readonly planToolCalls = new Set<string>();
  private readonly notifyToolCalls = new Set<string>();
  private resetCompactCompletion: { turnId: number; cardId: string } | undefined;
  private compactCardId: { turnId: number; id: string } | undefined;

  constructor(
    private readonly host: KapEventStreamHost,
    private readonly toolCards: ToolCardController,
    private readonly subagentEvents: KapSubagentEvents,
  ) {}

  clearOnTerminate(): void {
    this.planToolCalls.clear();
    this.notifyToolCalls.clear();
  }

  snapshotInFlightUsage(): InFlightUsageSnapshot | null {
    this.syncUsageContext();
    return this.turnUsage.snapshot();
  }

  syncUsageContext(input?: KapContextUpdateInput): void {
    const d = resolveKapContextUpdate(
      input,
      this.mainAgentId,
      this.lastCtx,
      this.host.getCatalogEntries(),
      this.host.getCurModel() || this.host.getConfiguredModelId(),
    );
    if (d.nextCtx) this.lastCtx = d.nextCtx;
    if (d.emit) this.host.emitUsageUpdate(d.emit.used, d.emit.size);
    this.turnUsage.setContext({ used: this.lastCtx?.used ? this.lastCtx.used : undefined, max: this.lastCtx?.size });
  }

  addStepUsage(u: Json | undefined, opts?: { calls?: number; model?: string }): void {
    if (!u) return;
    this.turnUsage.addRaw(
      {
        input: Number(u.inputOther ?? 0),
        cacheRead: Number(u.inputCacheRead ?? 0),
        cacheWrite: Number(u.inputCacheCreation ?? 0),
        output: Number(u.output ?? 0),
      },
      opts,
    );
  }

  emitGoal(raw: Json | null | undefined): void {
    if (!raw) {
      this.host.setLastGoalStatus(undefined);
      this.host.stopGoalPoll();
      this.host.emitGoalUpdate(null);
      return;
    }
    const goal: GoalInfo = mapGoalInfo(raw);
    this.host.setLastGoalStatus(goal.status);
    this.host.syncGoalPoll(goal.status);
    this.host.emitGoalUpdate(goal);
  }

  currentTurn(): number {
    return (
      this.host.getActive()?.localTurn ??
      this.host.getBgTurn()?.localTurn ??
      this.host.getCompactTurn() ??
      this.host.getTurnId()
    );
  }

  compactCardIdFor(): string {
    const turnId = this.host.getCompactTurn() ?? this.host.getTurnId();
    if (this.compactCardId?.turnId !== turnId) {
      this.compactCardId = { turnId, id: syntheticCardId('kap-compact') };
    }
    return this.compactCardId.id;
  }

  onEvent(type: string, p: Json): void {
    if (this.host.isTerminated()) return;
    if (type === 'turn.retry' || type === 'permission.resolved') {
      const event = buildKapInternalEvent(type, p);
      if (event) this.host.emit(event);
      return;
    }
    if (type === 'background.task.started' || type === 'background.task.terminated') {
      this.subagentEvents.onBackgroundTask(type, p);
      return;
    }
    if (SUBAGENT_LIFECYCLE_TYPES.has(type)) {
      this.subagentEvents.onSubagentLifecycle(type, p);
      return;
    }
    const agentId = p.agentId == null ? undefined : String(p.agentId);
    if (this.mainAgentId === undefined && type === 'turn.started' && agentId) this.mainAgentId = agentId;
    const sub = agentId ? this.subagentEvents.subagents.get(agentId) : undefined;
    if (sub) {
      this.subagentEvents.onSubagentStream(type, p, sub);
      return;
    }
    const fromMain = !this.mainAgentId || !agentId || agentId === this.mainAgentId;
    const turnId = this.currentTurn();
    if (agentId === KAP_MAIN_AGENT_ID && TURN_ACTIVITY_TYPES.has(type) && p.turnId != null) {
      this.host.setLastMainEngineTurnId(Number(p.turnId));
    }

    switch (type) {
      case 'turn.started':
        this.handleTurnStarted(p, agentId, fromMain);
        return;
      case 'turn.ended':
        this.handleTurnEnded(p, fromMain);
        return;
      case 'assistant.delta':
        if (fromMain && p.delta) this.host.emit({ type: 'text.delta', turnId, text: String(p.delta) });
        return;
      case 'thinking.delta':
        if (fromMain && p.delta) this.host.emit({ type: 'thinking.delta', turnId, text: String(p.delta) });
        return;
      case 'tool.call.started':
        this.handleToolCallStarted(p, turnId, fromMain);
        return;
      case 'tool.progress':
        this.handleToolProgress(p, turnId, fromMain);
        return;
      case 'tool.result':
        this.handleToolResult(p, turnId, fromMain);
        return;
      case 'turn.step.completed':
        if (!fromMain) return;
        this.addStepUsage(p.usage as Json | undefined, { calls: Number(p.calls ?? 1) });
        this.syncUsageContext({ source: 'step', stepUsage: p.usage as Json | undefined, calls: p.calls });
        return;
      case 'agent.status.updated':
        this.onAgentStatus(p, fromMain);
        return;
      case 'event.session.work_changed':
        if (String(p.pending_interaction ?? 'none') !== 'none') this.host.requestPendingInteractions();
        return;
      case 'goal.updated':
        this.emitGoal((p.snapshot ?? null) as Json | null);
        return;
      case 'prompt.completed': {
        const active = this.host.getActive();
        if (active && this.matchesActivePrompt(p.promptId)) active.resolve(String(p.reason ?? 'completed'));
        return;
      }
      case 'prompt.aborted': {
        const active = this.host.getActive();
        if (active && this.matchesActivePrompt(p.promptId)) active.resolve('aborted');
        return;
      }
      case 'compaction.started':
        this.handleCompactionStarted();
        return;
      case 'compaction.completed':
        this.handleCompactionCompleted(p);
        return;
      case 'compaction.blocked':
      case 'compaction.cancelled':
        this.handleCompactionAborted(type, p);
        return;
      case 'error':
        this.handleErrorEvent(p, turnId);
        return;
      default:
        if (!KNOWN_IGNORED_EVENTS.has(type)) {
          compatAudit.record('kimi', 'unknown-event', `kap:${type}`, { kind: type } satisfies KapAuditSummary);
        }
    }
  }

  private handleTurnStarted(p: Json, agentId: string | undefined, fromMain: boolean): void {
    if (!fromMain) return;
    this.resetCompactCompletion = undefined;
    const active = this.host.getActive();
    if (active) {
      if (agentId === KAP_MAIN_AGENT_ID || agentId === undefined) {
        if (active.engineTurnId === undefined) active.engineTurnId = Number(p.turnId ?? -1);
        if (active.enginePromptId === undefined && p.promptId != null) {
          active.enginePromptId = String(p.promptId);
        }
      }
      return;
    }
    if (this.host.getBgTurn() || this.host.getCompactTurn() !== undefined) return;
    this.subagentEvents.bg.claimPending();
    const localTurn = p.localTurn == null ? this.host.incrementTurnId() : Number(p.localTurn);
    if (Number.isFinite(localTurn)) this.host.setTurnIdIfGreater(localTurn);
    const bgTurn = { engineTurnId: Number(p.turnId ?? -1), localTurn };
    this.host.setBgTurn(bgTurn);
    this.turnUsage.reset();
    this.host.emit({ type: 'turn.started', turnId: bgTurn.localTurn });
    this.host.emit({ type: 'session.status', status: 'running' });
  }

  private handleTurnEnded(p: Json, fromMain: boolean): void {
    if (!fromMain) return;
    const engineTid = Number(p.turnId ?? -2);
    const active = this.host.getActive();
    if (active?.promptId.startsWith('skill:')) {
      const matched = active.engineTurnId !== undefined && active.engineTurnId === engineTid;
      const lastMainEngineTurnId = this.host.getLastMainEngineTurnId();
      const orphaned =
        active.engineTurnId === undefined &&
        lastMainEngineTurnId !== undefined &&
        lastMainEngineTurnId === engineTid &&
        lastMainEngineTurnId !== active.turnFloor &&
        !this.host.getBgTurn() &&
        this.host.getCompactTurn() === undefined;
      if (matched || orphaned) {
        active.resolve(String(p.reason ?? 'completed'));
        return;
      }
    }
    const bgTurn = this.host.getBgTurn();
    if (bgTurn && engineTid === bgTurn.engineTurnId) {
      const local = bgTurn.localTurn;
      this.host.setBgTurn(undefined);
      this.subagentEvents.cancelSubagentCoalescers();
      this.syncUsageContext();
      this.host.emitBgTurnEnded({
        turnId: local,
        goalActive: this.host.getLastGoalStatus() === 'active',
        usage: this.turnUsage.finish(),
        durationMs: p.durationMs == null ? undefined : Number(p.durationMs),
        backgroundPending: this.subagentEvents.hasPendingBackground(),
      });
      if (!this.host.getActive() && !this.host.isTerminated()) {
        this.host.emit({ type: 'session.status', status: 'idle' });
      }
    }
  }

  private handleToolCallStarted(p: Json, turnId: number, fromMain: boolean): void {
    if (!fromMain) return;
    const startedToolId = String(p.toolCallId ?? '');
    if (startedToolId) this.host.holdTool(startedToolId);
    const display = p.display as Json | undefined;
    if (String(p.name ?? '') === 'TodoList') {
      const todos = (p.args as Json | undefined)?.todos;
      if (Array.isArray(todos)) {
        this.host.emit({ type: 'plan.update', turnId, entries: mapTodoEntries(todos) ?? [] });
        this.planToolCalls.add(String(p.toolCallId ?? ''));
        return;
      }
    }
    if (display?.kind === 'todo_list') {
      const entries = mapTodoEntries(display.items);
      if (entries) this.host.emit({ type: 'plan.update', turnId, entries });
      this.planToolCalls.add(String(p.toolCallId ?? ''));
      return;
    }
    const view = this.host.displayView(display);
    const toolCallId = String(p.toolCallId ?? '');
    if (display?.kind === 'agent_call' && toolCallId) {
      this.subagentEvents.agentToolCalls.add(toolCallId);
      const agentName = String(display.agent_name ?? '').trim();
      if (agentName) this.subagentEvents.agentCallNames.set(toolCallId, agentName);
    }
    const rawTitle = view.title ?? (p.description == null ? String(p.name ?? '') : String(p.description));
    if (toolCallId) this.subagentEvents.pendingToolTitles.set(toolCallId, rawTitle);
    const bgWait = view.title == null && BG_WAIT_TITLE_RE.test(rawTitle);
    const content = bgWait ? { ...view.content, bgWait: true } : view.content;
    const toolName = p.name == null ? undefined : String(p.name);
    if (toolName !== undefined && /^Tower[A-Z]/.test(toolName)) {
      this.subagentEvents.towerToolNames.set(toolCallId, toolName);
    }
    if (toolName === 'NotifyUser') {
      const rawArgs = p.args;
      const notifyArgs =
        rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : undefined;
      const notifyTitle = typeof notifyArgs?.title === 'string' ? notifyArgs.title.trim() : '';
      const notifyMessage = typeof notifyArgs?.message === 'string' ? notifyArgs.message.trim() : '';
      const notifyCard = this.toolCards.open(
        {
          turnId,
          toolCallId,
          title: notifyTitle || L('进度更新', 'Progress update'),
          toolName,
          status: 'in_progress',
          content: notifyMessage ? { text: notifyMessage } : undefined,
        },
        { cleanTitle: 'never' },
      );
      if (notifyCard) {
        this.notifyToolCalls.add(toolCallId);
        this.host.emit(notifyCard);
      }
      return;
    }
    this.toolCards.emitOpen({
      turnId,
      toolCallId,
      title: bgWait ? this.subagentEvents.rewriteBgWaitTitle(rawTitle) : rawTitle,
      toolName,
      toolKind: view.toolKind,
      status: 'in_progress',
      content: content ? buildToolContent(content) : undefined,
      locations: view.locations,
    });
    this.subagentEvents.flushPendingTaskFrames(toolCallId);
  }

  private handleToolProgress(p: Json, turnId: number, fromMain: boolean): void {
    if (!fromMain) return;
    const update = (p.update ?? {}) as Json;
    const line = update.text == null ? '' : String(update.text);
    if (!line) return;
    const card = buildToolCard({
      turnId,
      toolCallId: String(p.toolCallId ?? ''),
      content: buildToolContent({ progress: { line: line.split(/\r?\n/).pop() ?? line } }),
    });
    if (card) this.host.emit(card);
  }

  private handleToolResult(p: Json, turnId: number, fromMain: boolean): void {
    if (!fromMain) return;
    const toolCallId = String(p.toolCallId ?? '');
    this.host.releaseTool(toolCallId);
    if (this.planToolCalls.delete(toolCallId)) return;
    if (this.notifyToolCalls.delete(toolCallId)) {
      this.toolCards.emitSettle(
        { turnId, toolCallId, status: p.isError === true ? 'failed' : 'completed' },
        { cleanTitle: 'never' },
      );
      return;
    }
    const towerToolName = this.subagentEvents.towerToolNames.get(toolCallId);
    this.subagentEvents.towerBackground.revoke(toolCallId, p.isError === true);
    const wasAgentCall = this.subagentEvents.agentToolCalls.has(toolCallId);
    const text = stringifyOutputFull(p.output);
    if (text) {
      const fallbackName = this.subagentEvents.pendingToolTitles.get(toolCallId);
      const desc = /^description:\s*(.+)$/m.exec(text)?.[1]?.trim();
      for (const m of text.matchAll(/task_id:\s*(\S+)/g)) {
        const name = desc || fallbackName;
        if (name) this.subagentEvents.bgTaskNames.set(m[1]!, name);
      }
    }
    this.subagentEvents.pendingToolTitles.delete(toolCallId);
    const registeredReceipt = this.subagentEvents.bgReceiptToolCalls.delete(toolCallId);
    const isReceipt =
      p.isError !== true &&
      (registeredReceipt ||
        (wasAgentCall && text != null && /^\s*task_id\s*:/m.test(text) && /\bstatus:\s*running\b/.test(text)));
    if (towerToolName !== undefined) this.subagentEvents.towerToolNames.delete(toolCallId);
    if (isReceipt) {
      this.subagentEvents.flushPendingTaskFrames(toolCallId);
      const taskId = text == null ? undefined : /task_id:\s*(\S+)/.exec(text)?.[1];
      const brief = taskId
        ? L(
            `已派发后台子代理，完成后自动汇报（task_id: ${taskId}）`,
            `Dispatched a background subagent — it will report back on completion (task_id: ${taskId})`,
          )
        : L('已派发后台子代理，完成后自动汇报', 'Dispatched a background subagent — it will report back on completion');
      const merged = [...this.subagentEvents.subagents.values()].some((v) => v.toolCallId === toolCallId);
      const receiptContent = buildToolContent({
        receipt: true,
        text: brief,
        ...(merged ? { background: true } : {}),
      });
      const settledState = this.toolCards.patch(toolCallId, turnId, receiptContent);
      if (merged) {
        const card = buildToolCard({
          turnId,
          toolCallId,
          status: settledState?.status ?? 'in_progress',
          toolName: towerToolName,
          content: settledState?.content,
          locations: settledState?.locations,
        });
        if (card) this.host.emit(card);
      } else {
        this.toolCards.emitSettle({
          turnId,
          toolCallId,
          status: 'completed',
          ...(towerToolName === undefined ? {} : { toolName: towerToolName }),
          content: receiptContent,
        });
      }
      return;
    }
    this.subagentEvents.agentToolCalls.delete(toolCallId);
    this.subagentEvents.agentCallNames.delete(toolCallId);
    this.toolCards.emitSettle({
      turnId,
      toolCallId,
      status: p.isError === true ? 'failed' : 'completed',
      ...(towerToolName === undefined ? {} : { toolName: towerToolName }),
      content: buildToolContent({ text }),
    });
  }

  private handleCompactionStarted(): void {
    this.resetCompactCompletion = undefined;
    if (this.host.getCompactTurn() === undefined && !this.host.getActive() && !this.host.getBgTurn()) {
      this.subagentEvents.bg.claimPending();
      const compactTurn = this.host.incrementTurnId();
      this.host.setCompactTurn(compactTurn);
      this.host.emit({ type: 'turn.started', turnId: compactTurn });
      this.host.emit({ type: 'session.status', status: 'running' });
      this.emitCompactCard({
        turnId: compactTurn,
        toolCallId: this.compactCardIdFor(),
        title: L('正在压缩上下文…', 'Compacting context…'),
        toolKind: 'compact',
        status: 'in_progress',
      });
    }
  }

  private handleCompactionCompleted(p: Json): void {
    const r = (p.result ?? {}) as Json;
    const before = Number(r.tokensBefore ?? 0);
    const after = Number(r.tokensAfter ?? 0);
    const size = this.lastCtx?.size;
    this.syncUsageContext({ source: 'compaction', rawUsed: after, rawSize: size });
    const resetCompletion = this.resetCompactCompletion;
    this.resetCompactCompletion = undefined;
    const compactTurn = this.host.getCompactTurn();
    if (compactTurn !== undefined) {
      const t = formatCompactionTitle(before, after, size, false);
      this.emitCompactCard({
        turnId: compactTurn,
        toolCallId: this.compactCardIdFor(),
        title: L(t.zh, t.en),
        toolKind: 'compact',
        status: 'completed',
      });
      this.finishCompactTurn(compactTurn);
    } else if (resetCompletion && !this.host.getActive() && !this.host.getBgTurn()) {
      const t = formatCompactionTitle(before, after, size, false);
      this.emitCompactCard({
        turnId: resetCompletion.turnId,
        toolCallId: resetCompletion.cardId,
        title: L(t.zh, t.en),
        toolKind: 'compact',
        status: 'completed',
      });
    } else if (this.host.getActive()) {
      const t = formatCompactionTitle(before, after, size, true);
      this.emitCompactCard({
        turnId: this.host.getTurnId(),
        toolCallId: syntheticCardId('kap-compact'),
        title: L(t.zh, t.en),
        toolKind: 'compact',
        status: 'completed',
      });
    }
    this.host.refreshStatus();
  }

  private handleCompactionAborted(type: string, p: Json): void {
    const fromReset = p.cause === 'transcript-reset';
    this.resetCompactCompletion = undefined;
    const compactTurn = this.host.getCompactTurn();
    if (compactTurn !== undefined) {
      const cardId = this.compactCardIdFor();
      if (fromReset) this.resetCompactCompletion = { turnId: compactTurn, cardId };
      this.emitCompactCard({
        turnId: compactTurn,
        toolCallId: cardId,
        title: fromReset
          ? L('上下文压缩结果未知（会话投影已重置）', 'Context compaction outcome unknown (session projection reset)')
          : L('上下文压缩未执行（引擎端取消）', 'Context compaction was not performed (cancelled engine-side)'),
        toolKind: 'compact',
        status: 'canceled',
      });
      this.finishCompactTurn(compactTurn);
    } else if (type === 'compaction.blocked') {
      this.host.emit({
        type: 'error',
        source: 'engine',
        message: L('压缩未执行：引擎正忙或上下文不足', 'Compaction not performed: engine busy or insufficient context'),
      });
    }
  }

  private handleErrorEvent(p: Json, turnId: number): void {
    const code = String(p.code ?? '');
    const meta = mapKapNotice({
      code,
      source: p.source == null ? undefined : String(p.source),
      retryable: typeof p.retryable === 'boolean' ? p.retryable : undefined,
      quotaExhausted: typeof p.quotaExhausted === 'boolean' ? p.quotaExhausted : undefined,
    });
    this.host.emit({
      type: 'error',
      turnId,
      source: meta.source,
      message: String(p.message ?? (code || L('未知错误', 'Unknown error'))),
      code,
      transient: meta.transient,
      quotaExhausted: meta.quotaExhausted,
    });
  }

  private onAgentStatus(p: Json, fromMain: boolean): void {
    if (!fromMain) return;
    this.syncUsageContext({ source: 'agent-status', rawUsed: p.contextTokens, rawSize: p.maxContextTokens });
    const model = p.model == null ? '' : String(p.model);
    if (model && model !== this.host.getCurModel()) {
      this.host.setCurModel(model);
      this.host.emitModels(model);
    }
    if (p.permission != null || p.planMode != null) {
      this.host.syncModeFromEngine({
        perm: p.permission != null ? mapKapPerm(String(p.permission)) : undefined,
        plan: p.planMode != null ? p.planMode === true : undefined,
      });
    }
    if (p.swarmMode != null && (p.swarmMode === true) !== this.host.getCurSwarm()) {
      const next = p.swarmMode === true;
      this.host.setCurSwarm(next);
      this.host.emitSwarmUpdate(next);
    }
    if (p.towerMode != null && (p.towerMode === true) !== this.host.getCurTower()) {
      const next = p.towerMode === true;
      this.host.setCurTower(next);
      this.host.emitTowerUpdate(next);
    }
    const phase = p.phase as Json | undefined;
    if (phase?.kind === 'awaiting_approval') {
      this.host.requestPendingInteractions();
    }
  }

  private matchesActivePrompt(rawPromptId: unknown): boolean {
    const active = this.host.getActive();
    const pid = rawPromptId == null ? '' : String(rawPromptId);
    if (!pid) return false;
    if (pid === active?.promptId) return true;
    return active?.enginePromptId !== undefined && pid === active.enginePromptId;
  }

  private emitCompactCard(input: {
    turnId: number;
    toolCallId: string;
    title: string;
    toolKind: 'compact' | 'other';
    status: 'in_progress' | 'completed' | 'canceled';
  }): void {
    this.toolCards.emitUpsert(input);
  }

  private finishCompactTurn(turnId: number): void {
    this.host.emit({
      type: 'turn.ended',
      turnId,
      stopReason: 'background',
      backgroundKind: 'compact',
      backgroundPending: this.subagentEvents.hasPendingBackground(),
    });
    this.host.setCompactTurn(undefined);
    this.subagentEvents.cancelSubagentCoalescers();
    if (!this.host.getActive() && !this.host.getBgTurn() && !this.host.isTerminated()) {
      this.host.emit({ type: 'session.status', status: 'idle' });
    }
  }
}
