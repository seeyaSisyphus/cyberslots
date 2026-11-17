/**
 * Kimi KAP 主线程事件路由、工具卡派发、压缩合成回合、goal 状态同步与用量账本。
 */

import type { GoalInfo, KimiCatalogModel, PermissionMode } from '@shared/types';
import type { InFlightUsageSnapshot } from '../EngineAdapter';
import { L } from '../../i18n';
import { compatAudit } from '../compatAudit';
import { formatCompactionTitle } from '../compactionFormat';
import type { TurnLifecycleKernel } from '../ir';
import { syntheticCardId } from '../toolCard';
import { TurnUsageAccumulator } from '../turnUsage';
import {
  mapGoalInfo,
  mapKapPerm,
  resolveKapContextUpdate,
  stringifyOutputFull,
  type KapAuditSummary,
  type KapContextUpdateInput,
} from './kapCommon';
import { BG_WAIT_TITLE_RE, KAP_MAIN_AGENT_ID, type KapSubagentEvents } from './kapSubagentEvents';
import { type KapToolView } from './kapToolView';
import {
  decodeKapCompactFrame,
  decodeKapErrorFrame,
  decodeKapInternalFrame,
  decodeKapNotifyUserFrame,
  decodeKapPlanFrame,
  decodeKapStreamDeltaFrame,
  decodeKapToolProgressFrame,
  decodeKapToolResultFrame,
  decodeKapToolStartedFrame,
} from './kimiWireDecoder';

type Json = Record<string, unknown>;

export interface ActivePrompt {
  promptId: string;
  localTurn: number;
  engineTurnId?: number;
  enginePromptId?: string;
  turnFloor?: number;
  submitDone?: boolean;
  settled?: boolean;
  startedAt?: number;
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
  'task.notified',
  'agent.created',
  'agent.disposed',
  'permission.approval.requested',
  'permission.approval.resolved',
  'event.approval.resolved',
  'event.question.answered',
  'plan.revision',
]);

export interface KapBackgroundTurn {
  engineTurnId?: number;
  localTurn: number;
}

export interface KapEventStreamHost {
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
  getBgTurns(): readonly KapBackgroundTurn[];
  setBgTurn(turn: KapBackgroundTurn): void;
  clearBgTurn(localTurn: number): void;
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
  notifySteerBoundary?: () => void;
}

export class KapEventStream {
  mainAgentId: string | undefined;
  lastCtx: { used: number; size: number } | undefined;

  private readonly turnUsages = new Map<number, TurnUsageAccumulator>();
  private readonly knownEngineTurns = new Map<number, number>();
  private readonly planToolCalls = new Set<string>();
  private readonly notifyToolCalls = new Set<string>();
  private resetCompactCompletion: { turnId: number; cardId: string } | undefined;
  private compactCardId: { turnId: number; id: string } | undefined;

  constructor(
    private readonly host: KapEventStreamHost,
    private readonly subagentEvents: KapSubagentEvents,
    private readonly kernel: TurnLifecycleKernel,
  ) {}

  clearOnTerminate(): void {
    this.planToolCalls.clear();
    this.notifyToolCalls.clear();
    this.turnUsages.clear();
    this.knownEngineTurns.clear();
  }

  get turnUsage(): TurnUsageAccumulator {
    return this.usageForTurn(this.currentTurn());
  }

  resetTurnUsage(turnId: number): void {
    const usage = new TurnUsageAccumulator();
    this.turnUsages.set(turnId, usage);
    this.setUsageContext(usage);
  }

  finishTurnUsage(turnId: number) {
    this.syncUsageContext(undefined, turnId);
    const usage = this.usageForTurn(turnId).finish();
    this.turnUsages.delete(turnId);
    return usage;
  }

  snapshotInFlightUsage(): InFlightUsageSnapshot | null {
    const turnId = this.latestOpenTurn() ?? this.host.getTurnId();
    this.syncUsageContext(undefined, turnId);
    return this.usageForTurn(turnId).snapshot();
  }

  syncUsageContext(input?: KapContextUpdateInput, turnId = this.currentTurn()): void {
    const d = resolveKapContextUpdate(
      input,
      this.mainAgentId,
      this.lastCtx,
      this.host.getCatalogEntries(),
      this.host.getCurModel() || this.host.getConfiguredModelId(),
    );
    if (d.nextCtx) this.lastCtx = d.nextCtx;
    if (d.emit) this.kernel.ingest({ kind: 'usage.update', used: d.emit.used, size: d.emit.size });
    this.setUsageContext(this.usageForTurn(turnId));
  }

  addStepUsage(u: Json | undefined, opts?: { calls?: number; model?: string }, turnId = this.currentTurn()): void {
    if (!u) return;
    this.usageForTurn(turnId).addRaw(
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
      this.kernel.ingest({ kind: 'goal.update', goal: null });
      return;
    }
    const goal: GoalInfo = mapGoalInfo(raw);
    this.host.setLastGoalStatus(goal.status);
    this.host.syncGoalPoll(goal.status);
    this.kernel.ingest({ kind: 'goal.update', goal });
  }

  private usageForTurn(turnId: number): TurnUsageAccumulator {
    let usage = this.turnUsages.get(turnId);
    if (!usage) {
      usage = new TurnUsageAccumulator();
      this.turnUsages.set(turnId, usage);
      this.setUsageContext(usage);
    }
    return usage;
  }

  private setUsageContext(usage: TurnUsageAccumulator): void {
    usage.setContext({ used: this.lastCtx?.used ? this.lastCtx.used : undefined, max: this.lastCtx?.size });
  }

  private engineTurnId(p?: Json): number | undefined {
    const raw = p?.turnId;
    if (raw === undefined || raw === null || raw === '') return undefined;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  }

  private hasOpenActive(): boolean {
    const active = this.host.getActive();
    return active !== undefined && active.settled !== true;
  }

  private latestOpenTurn(): number | undefined {
    const turns = this.host.getBgTurns().map((turn) => turn.localTurn);
    const active = this.host.getActive();
    if (active && active.settled !== true) turns.push(active.localTurn);
    const compact = this.host.getCompactTurn();
    if (compact !== undefined) turns.push(compact);
    return turns.length === 0 ? undefined : Math.max(...turns);
  }

  private rememberEngineTurn(engineTurnId: number | undefined, localTurn: number): void {
    if (engineTurnId === undefined) return;
    this.knownEngineTurns.delete(engineTurnId);
    this.knownEngineTurns.set(engineTurnId, localTurn);
    if (this.knownEngineTurns.size > 128) {
      const oldest = this.knownEngineTurns.keys().next().value;
      if (oldest !== undefined) this.knownEngineTurns.delete(oldest);
    }
  }

  currentTurn(p?: Json): number {
    const engineTurnId = this.engineTurnId(p);
    const active = this.host.getActive();
    if (active && active.settled !== true && active.engineTurnId === engineTurnId && engineTurnId !== undefined) {
      return active.localTurn;
    }
    const bg = this.host.getBgTurns().find((turn) => turn.engineTurnId === engineTurnId && engineTurnId !== undefined);
    if (bg) return bg.localTurn;
    const known = engineTurnId === undefined ? undefined : this.knownEngineTurns.get(engineTurnId);
    if (known !== undefined) return known;
    const localTurn = Number(p?.localTurn);
    if (p?.localTurn !== undefined && p.localTurn !== null && Number.isFinite(localTurn)) return localTurn;
    return this.latestOpenTurn() ?? this.host.getTurnId();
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
      const frame = decodeKapInternalFrame(type, p);
      if (frame) this.kernel.ingest(frame);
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
    const turnId = this.currentTurn(p);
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
      case 'thinking.delta': {
        if (!fromMain) return;
        const delta = decodeKapStreamDeltaFrame(type, p, turnId);
        if (delta) this.kernel.ingest(delta);
        return;
      }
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
        this.addStepUsage(p.usage as Json | undefined, { calls: Number(p.calls ?? 1) }, turnId);
        this.syncUsageContext({ source: 'step', stepUsage: p.usage as Json | undefined, calls: p.calls });
        this.host.notifySteerBoundary?.();
        return;
      case 'prompt.steered':
      case 'turn.steer':
        if (fromMain) this.host.notifySteerBoundary?.();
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
    const engineTurnId = this.engineTurnId(p);
    const rawLocalTurn = Number(p.localTurn);
    const localTurn = p.localTurn != null && Number.isFinite(rawLocalTurn) ? rawLocalTurn : undefined;
    const active = this.host.getActive();
    if (active && active.settled !== true) {
      const promptId = p.promptId == null ? '' : String(p.promptId);
      const promptMatches = promptId !== '' && (promptId === active.promptId || promptId === active.enginePromptId);
      const turnMatches = engineTurnId !== undefined && active.engineTurnId === engineTurnId;
      const unboundCurrent =
        localTurn === undefined &&
        active.engineTurnId === undefined &&
        (active.turnFloor === undefined || engineTurnId === undefined || engineTurnId > active.turnFloor);
      if (localTurn === active.localTurn || promptMatches || turnMatches || unboundCurrent) {
        if (agentId === KAP_MAIN_AGENT_ID || agentId === undefined) {
          if (active.engineTurnId === undefined) active.engineTurnId = engineTurnId;
          if (active.enginePromptId === undefined && promptId) active.enginePromptId = promptId;
          this.rememberEngineTurn(engineTurnId, active.localTurn);
        }
        return;
      }
    }
    if (this.host.getBgTurns().some((turn) =>
      (engineTurnId !== undefined && turn.engineTurnId === engineTurnId) ||
      (localTurn !== undefined && turn.localTurn === localTurn))) return;
    this.subagentEvents.bg.claimPending();
    const nextLocalTurn = localTurn ?? this.host.incrementTurnId();
    if (Number.isFinite(nextLocalTurn)) this.host.setTurnIdIfGreater(nextLocalTurn);
    const bgTurn: KapBackgroundTurn = { localTurn: nextLocalTurn };
    if (engineTurnId !== undefined) bgTurn.engineTurnId = engineTurnId;
    this.host.setBgTurn(bgTurn);
    this.rememberEngineTurn(engineTurnId, nextLocalTurn);
    this.resetTurnUsage(nextLocalTurn);
    this.kernel.emitTurnStarted(nextLocalTurn);
    this.kernel.setStatus('running');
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
        this.host.getBgTurns().length === 0 &&
        this.host.getCompactTurn() === undefined;
      if (matched || orphaned) {
        active.resolve(String(p.reason ?? 'completed'));
        return;
      }
    }
    const bgTurns = this.host.getBgTurns();
    const rawLocalTurn = Number(p.localTurn);
    const localTurn = p.localTurn != null && Number.isFinite(rawLocalTurn) ? rawLocalTurn : undefined;
    const bgTurn = bgTurns.find((turn) => turn.engineTurnId === engineTid) ??
      (localTurn === undefined ? undefined : bgTurns.find((turn) => turn.localTurn === localTurn)) ??
      (engineTid < 0 && localTurn === undefined && bgTurns.length === 1 ? bgTurns[0] : undefined);
    if (bgTurn) {
      const local = bgTurn.localTurn;
      this.host.clearBgTurn(local);
      this.subagentEvents.cancelSubagentCoalescers();
      this.kernel.emitTurnEnded({
        turnId: local,
        stopReason: 'background',
        ...(this.host.getLastGoalStatus() === 'active' ? {} : { backgroundKind: 'goal-idle' }),
        showStats: true,
        usage: this.finishTurnUsage(local),
        durationMs: p.durationMs == null ? undefined : Number(p.durationMs),
        backgroundPending: this.subagentEvents.hasPendingBackground(),
      });
      const active = this.host.getActive();
      if ((!active || active.settled === true) && this.host.getBgTurns().length === 0 &&
        this.host.getCompactTurn() === undefined && !this.host.isTerminated()) {
        this.kernel.setStatus('idle');
      }
    }
  }

  private handleToolCallStarted(p: Json, turnId: number, fromMain: boolean): void {
    if (!fromMain) return;
    const startedToolId = String(p.toolCallId ?? '');
    if (startedToolId) this.host.holdTool(startedToolId);
    const display = p.display as Json | undefined;
    const planFrame = decodeKapPlanFrame({ name: p.name, args: p.args, display }, turnId);
    if (planFrame) {
      this.kernel.ingest(planFrame);
      this.planToolCalls.add(startedToolId);
      return;
    }
    const view = this.host.displayView(display);
    const toolCallId = startedToolId;
    if (display?.kind === 'agent_call' && toolCallId) {
      this.subagentEvents.agentToolCalls.add(toolCallId);
      const agentName = String(display.agent_name ?? '').trim();
      if (agentName) this.subagentEvents.agentCallNames.set(toolCallId, agentName);
    }
    const rawTitle = view.title ?? (p.description == null ? String(p.name ?? '') : String(p.description));
    if (toolCallId) this.subagentEvents.pendingToolTitles.set(toolCallId, rawTitle);
    const bgWait = view.title == null && BG_WAIT_TITLE_RE.test(rawTitle);
    const toolName = p.name == null ? undefined : String(p.name);
    if (toolName !== undefined && /^Tower[A-Z]/.test(toolName)) {
      this.subagentEvents.towerToolNames.set(toolCallId, toolName);
    }
    if (toolName === 'NotifyUser') {
      const notifyFrame = decodeKapNotifyUserFrame({
        turnId,
        toolCallId,
        args: p.args,
        fallbackTitle: L('进度更新', 'Progress update'),
      });
      if (notifyFrame) {
        this.notifyToolCalls.add(toolCallId);
        this.kernel.ingest(notifyFrame, { cleanTitle: 'never' });
      }
      return;
    }
    const startedFrame = decodeKapToolStartedFrame({
      turnId,
      toolCallId,
      title: bgWait ? this.subagentEvents.rewriteBgWaitTitle(rawTitle) : rawTitle,
      toolName,
      toolKind: view.toolKind,
      content: view.content,
      locations: view.locations,
      bgWait,
    });
    if (startedFrame) this.kernel.ingest(startedFrame);
    this.subagentEvents.flushPendingTaskFrames(toolCallId);
  }

  private handleToolProgress(p: Json, turnId: number, fromMain: boolean): void {
    if (!fromMain) return;
    const progressFrame = decodeKapToolProgressFrame(p, turnId);
    if (progressFrame) this.kernel.ingest(progressFrame);
  }

  private handleToolResult(p: Json, turnId: number, fromMain: boolean): void {
    if (!fromMain) return;
    const toolCallId = String(p.toolCallId ?? '');
    this.host.releaseTool(toolCallId);
    if (this.planToolCalls.delete(toolCallId)) return;
    if (this.notifyToolCalls.delete(toolCallId)) {
      const notifySettle = decodeKapToolResultFrame({
        turnId,
        toolCallId,
        isError: p.isError === true,
      });
      if (notifySettle) this.kernel.ingest(notifySettle, { cleanTitle: 'never' });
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
      const existingStatus = this.kernel.toolCards.get(toolCallId)?.status;
      const receiptFrame = decodeKapToolResultFrame({
        turnId,
        toolCallId,
        isError: false,
        toolName: towerToolName,
        receipt: { brief, merged, existingStatus },
      });
      if (receiptFrame) this.kernel.ingest(receiptFrame);
      return;
    }
    this.subagentEvents.agentToolCalls.delete(toolCallId);
    this.subagentEvents.agentCallNames.delete(toolCallId);
    const resultFrame = decodeKapToolResultFrame({
      turnId,
      toolCallId,
      isError: p.isError === true,
      output: p.output,
      toolName: towerToolName,
    });
    if (resultFrame) this.kernel.ingest(resultFrame);
  }

  private handleCompactionStarted(): void {
    this.resetCompactCompletion = undefined;
    if (this.host.getCompactTurn() === undefined && !this.host.getActive() && this.host.getBgTurns().length === 0) {
      this.subagentEvents.bg.claimPending();
      const compactTurn = this.host.incrementTurnId();
      this.host.setCompactTurn(compactTurn);
      this.kernel.emitTurnStarted(compactTurn);
      this.kernel.setStatus('running');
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
    } else if (resetCompletion && !this.host.getActive() && this.host.getBgTurns().length === 0) {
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
        turnId: this.host.getActive()?.localTurn ?? this.currentTurn(),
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
      this.kernel.ingest({
        kind: 'error',
        source: 'engine',
        message: L('压缩未执行：引擎正忙或上下文不足', 'Compaction not performed: engine busy or insufficient context'),
      });
    }
  }

  private handleErrorEvent(p: Json, turnId: number): void {
    this.kernel.ingest(decodeKapErrorFrame(p, turnId, L('未知错误', 'Unknown error')));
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
      this.kernel.ingest({ kind: 'swarm.update', active: next });
    }
    if (p.towerMode != null && (p.towerMode === true) !== this.host.getCurTower()) {
      const next = p.towerMode === true;
      this.host.setCurTower(next);
      this.kernel.ingest({ kind: 'tower.update', active: next });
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
    const frame = decodeKapCompactFrame(input);
    if (frame) this.kernel.ingest(frame);
  }

  private finishCompactTurn(turnId: number): void {
    this.kernel.emitTurnEnded({
      turnId,
      stopReason: 'background',
      backgroundKind: 'compact',
      backgroundPending: this.subagentEvents.hasPendingBackground(),
    });
    this.host.setCompactTurn(undefined);
    this.subagentEvents.cancelSubagentCoalescers();
    if (!this.hasOpenActive() && this.host.getBgTurns().length === 0 && !this.host.isTerminated()) {
      this.kernel.setStatus('idle');
    }
  }
}
