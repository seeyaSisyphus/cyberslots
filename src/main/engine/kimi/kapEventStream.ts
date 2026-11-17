/**
 * Kimi KAP 主线程事件路由、工具卡派发、压缩合成回合、goal 状态同步与用量账本。
 */

import type { GoalInfo, KimiCatalogModel, PermissionMode } from '@shared/types';
import type { InFlightUsageSnapshot } from '../EngineAdapter';
import { L } from '../../i18n';
import {
  CompactionKernelController,
  DialectCensusTracker,
  TurnSettlementController,
  type CompactionKernelProfile,
  type TurnLifecycleKernel,
  type TurnSettlementKernelProfile,
  type UsageKernelProfile,
} from '../ir';

const DEFAULT_KIMI_TURN_SETTLEMENT_PROFILE: TurnSettlementKernelProfile = {
  quietWindowMs: 2_000,
  selfResumedQuietMs: 0,
  noOpVerifyMs: 45_000,
  supportsSpontaneousTurns: true,
  spontaneousStopReason: 'background',
  continuationFlagMode: 'spontaneous',
  supportsNoOpReplayGuard: true,
  watchdogKillStopReason: 'cancelled',
  settleOpenQuestionsOnTurnEnd: true,
};

const DEFAULT_KIMI_COMPACTION_PROFILE: CompactionKernelProfile = {
  mode: 'rest-async',
  autoTriggersSpontaneousTurn: true,
  noopMeansCancel: true,
  requiresProjectionRefreshAfter: false,
  openCardMode: 'patch',
  settleCardMode: 'snapshot',
  allowStandaloneCompleted: false,
  ignoreStartedDuringActiveTurn: true,
};
import { syntheticCardId } from '../toolCard';
import {
  mapGoalInfo,
  resolveKapContextUpdate,
  type KapContextUpdateInput,
} from './kapCommon';
import { TurnUsageAccumulator } from '../turnUsage';
import { BG_WAIT_TITLE_RE, KAP_MAIN_AGENT_ID, type KapSubagentEvents } from './kapSubagentEvents';
import { type KapToolView } from './kapToolView';
import {
  decodeKapErrorFrame,
  decodeKapInboundEvent,
  decodeKapInternalFrame,
  decodeKapNotifyUserFrame,
  decodeKapPlanFrame,
  decodeKapStreamDeltaFrame,
  decodeKapToolProgressFrame,
  decodeKapToolResultFrame,
  decodeKapToolStartedFrame,
  type KapDecodedEvent,
} from './kimiWireDecoder';
type Json = Record<string, unknown>;

export interface ActivePrompt {
  promptId: string;
  localTurn: number;
  engineTurnId?: number;
  enginePromptId?: string;
  turnFloor?: number;
  submitDone?: boolean;
  startedAt?: number;
  resolve: (reason: string) => void;
}

export const SUBAGENT_LIFECYCLE_TYPES = new Set([
  'subagent.spawned',
  'subagent.started',
  'subagent.suspended',
  'subagent.completed',
  'subagent.failed',
  'subagent.cancelled',
  'subagent.model.updated',
]);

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
  notifySteerBoundary?: () => void;
}

export class KapEventStream {
  readonly turnUsage: TurnUsageAccumulator;
  readonly dialectCensus: DialectCensusTracker;
  mainAgentId: string | undefined;
  lastCtx: { used: number; size: number } | undefined;

  private readonly planToolCalls = new Set<string>();
  private readonly notifyToolCalls = new Set<string>();
  private readonly turnSettlement: TurnSettlementController;
  private readonly compaction: CompactionKernelController;

  constructor(
    private readonly host: KapEventStreamHost,
    private readonly subagentEvents: KapSubagentEvents,
    private readonly kernel: TurnLifecycleKernel,
    dialectCensus = new DialectCensusTracker('kimi'),
    turnSettlement?: TurnSettlementController,
    usageProfile?: UsageKernelProfile,
    compactionProfile?: CompactionKernelProfile,
  ) {
    this.dialectCensus = dialectCensus;
    this.turnUsage = new TurnUsageAccumulator({ profile: usageProfile });
    this.turnSettlement =
      turnSettlement ?? new TurnSettlementController(DEFAULT_KIMI_TURN_SETTLEMENT_PROFILE, kernel);
    this.compaction = new CompactionKernelController(
      compactionProfile ?? DEFAULT_KIMI_COMPACTION_PROFILE,
      kernel,
      { cardPrefix: 'kap-compact' },
    );
  }
  clearOnTerminate(): void {
    this.planToolCalls.clear();
    this.notifyToolCalls.clear();
    this.compaction.submit({ kind: 'compaction.control', op: 'reset' });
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
    if (d.emit) this.kernel.ingest({ kind: 'usage.update', used: d.emit.used, size: d.emit.size });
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
      this.kernel.ingest({ kind: 'goal.update', goal: null });
      return;
    }
    const goal: GoalInfo = mapGoalInfo(raw);
    this.host.setLastGoalStatus(goal.status);
    this.host.syncGoalPoll(goal.status);
    this.kernel.ingest({ kind: 'goal.update', goal });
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
    return (
      this.compaction.activeCard?.cardId ??
      this.compaction.currentState.resetCompletionTarget?.cardId ??
      syntheticCardId('kap-compact')
    );
  }

  onEvent(type: string, p: Json): void {
    if (this.host.isTerminated()) return;
    const decoded = decodeKapInboundEvent(type, p, { census: this.dialectCensus });
    this.kernel.applyDecodeResult(decoded.result);
    const e = decoded.event;
    if (e.kind === 'turn.retry' || e.kind === 'permission.resolved') {
      const frame = decodeKapInternalFrame(e.kind, e.raw);
      if (frame) this.kernel.ingest(frame);
      return;
    }
    if (e.kind === 'background.task.started' || e.kind === 'background.task.terminated') {
      this.subagentEvents.onBackgroundTask(e.kind, e.raw);
      return;
    }
    if (e.kind === 'subagent.lifecycle') {
      this.subagentEvents.onSubagentLifecycle(e.type, e.raw);
      return;
    }
    const agentId = decoded.agentId;
    if (this.mainAgentId === undefined && e.kind === 'turn.started' && agentId) this.mainAgentId = agentId;
    const sub = agentId ? this.subagentEvents.subagents.get(agentId) : undefined;
    if (sub) {
      this.subagentEvents.onSubagentStream(type, decoded.rawPayload, sub);
      return;
    }
    const fromMain = !this.mainAgentId || !agentId || agentId === this.mainAgentId;
    const turnId = this.currentTurn();
    if (agentId === KAP_MAIN_AGENT_ID && decoded.rawEngineTurnId !== undefined) {
      this.host.setLastMainEngineTurnId(decoded.rawEngineTurnId);
    }

    switch (e.kind) {
      case 'turn.started':
        this.handleTurnStarted(e, agentId, fromMain);
        return;
      case 'turn.ended':
        this.handleTurnEnded(e, fromMain);
        return;
      case 'assistant.delta':
      case 'thinking.delta': {
        if (!fromMain) return;
        const delta = decodeKapStreamDeltaFrame(e.kind, e.raw, turnId);
        if (delta) this.kernel.ingest(delta);
        return;
      }
      case 'tool.call.started':
        this.handleToolCallStarted(e, turnId, fromMain);
        return;
      case 'tool.progress':
        this.handleToolProgress(e.raw, turnId, fromMain);
        return;
      case 'tool.result':
        this.handleToolResult(e, turnId, fromMain);
        return;
      case 'turn.step.completed':
        if (!fromMain) return;
        this.addStepUsage(e.rawUsage, { calls: e.calls });
        this.syncUsageContext({ source: 'step', stepUsage: e.rawUsage, calls: e.rawCalls });
        this.host.notifySteerBoundary?.();
        return;
      case 'prompt.steered':
      case 'turn.steer':
        if (fromMain) this.host.notifySteerBoundary?.();
        return;
      case 'agent.status.updated':
        this.onAgentStatus(e, fromMain);
        return;
      case 'event.session.work_changed':
        if (e.hasPendingInteraction) this.host.requestPendingInteractions();
        return;
      case 'goal.updated':
        this.applyGoalSnapshot(e.goal);
        return;
      case 'prompt.completed':
      case 'prompt.aborted': {
        const active = this.host.getActive();
        if (active && this.matchesActivePrompt(e.promptId)) active.resolve(e.reason);
        return;
      }
      case 'compaction.started':
        this.handleCompactionStarted();
        return;
      case 'compaction.completed':
        this.handleCompactionCompleted(e.tokensBefore, e.tokensAfter);
        return;
      case 'compaction.blocked':
      case 'compaction.cancelled':
        this.handleCompactionAborted(e.kind, e.fromReset);
        return;
      case 'error':
        this.handleErrorEvent(e.raw, turnId);
        return;
      default:
        return;
    }
  }

  private applyGoalSnapshot(goal: GoalInfo | null): void {
    if (!goal) {
      this.host.setLastGoalStatus(undefined);
      this.host.stopGoalPoll();
      this.kernel.ingest({ kind: 'goal.update', goal: null });
      return;
    }
    this.host.setLastGoalStatus(goal.status);
    this.host.syncGoalPoll(goal.status);
    this.kernel.ingest({ kind: 'goal.update', goal });
  }

  private handleTurnStarted(
    e: Extract<KapDecodedEvent, { kind: 'turn.started' }>,
    agentId: string | undefined,
    fromMain: boolean,
  ): void {
    if (!fromMain) return;
    this.compaction.submit({ kind: 'compaction.control', op: 'clear-reset-target' });
    const active = this.host.getActive();
    if (active) {
      if (agentId === KAP_MAIN_AGENT_ID || agentId === undefined) {
        if (active.engineTurnId === undefined) active.engineTurnId = e.engineTurnId;
        if (active.enginePromptId === undefined && e.enginePromptId !== undefined) {
          active.enginePromptId = e.enginePromptId;
        }
      }
      return;
    }
    if (this.host.getBgTurn() || this.host.getCompactTurn() !== undefined) return;
    this.subagentEvents.bg.claimPending();
    this.turnSettlement.submit({
      kind: 'turn.settlement',
      op: 'spontaneous-started',
      origin: 'continuation',
      ...(e.localTurn !== undefined ? { turnId: e.localTurn } : {}),
    });
    const localTurn = this.turnSettlement.turnId;
    if (Number.isFinite(localTurn)) this.host.setTurnIdIfGreater(localTurn);
    const bgTurn = { engineTurnId: e.engineTurnId, localTurn };
    this.host.setBgTurn(bgTurn);
    this.turnUsage.reset();
  }

  private handleTurnEnded(e: Extract<KapDecodedEvent, { kind: 'turn.ended' }>, fromMain: boolean): void {
    if (!fromMain) return;
    const engineTid = e.engineTurnId;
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
        active.resolve(e.reason);
        return;
      }
    }
    const bgTurn = this.host.getBgTurn();
    if (bgTurn && engineTid === bgTurn.engineTurnId) {
      const local = bgTurn.localTurn;
      this.host.setBgTurn(undefined);
      this.subagentEvents.cancelSubagentCoalescers();
      this.syncUsageContext();
      this.turnSettlement.submit({
        kind: 'turn.settlement',
        op: 'turn-finished',
        turnId: local,
        stopReason: 'background',
        activeGoal: this.host.getLastGoalStatus() === 'active',
        showStats: true,
        usage: this.turnUsage.finish(),
        ...(e.durationMs !== undefined ? { durationMs: e.durationMs } : {}),
        backgroundPending: this.subagentEvents.hasPendingBackground(),
        emitIdle: !this.host.getActive() && !this.host.isTerminated(),
      });
    }
  }

  private handleToolCallStarted(
    e: Extract<KapDecodedEvent, { kind: 'tool.call.started' }>,
    turnId: number,
    fromMain: boolean,
  ): void {
    if (!fromMain) return;
    const startedToolId = e.toolCallId;
    if (startedToolId) this.host.holdTool(startedToolId);
    const planFrame = decodeKapPlanFrame({ name: e.toolName, args: e.args, display: e.display }, turnId);
    if (planFrame) {
      this.kernel.ingest(planFrame);
      this.planToolCalls.add(startedToolId);
      return;
    }
    const view = this.host.displayView(e.display);
    const toolCallId = startedToolId;
    if (e.displayKind === 'agent_call' && toolCallId) {
      this.subagentEvents.agentToolCalls.add(toolCallId);
      if (e.displayAgentName) this.subagentEvents.agentCallNames.set(toolCallId, e.displayAgentName);
    }
    const rawTitle = view.title ?? (e.description ?? (e.toolName ?? ''));
    if (toolCallId) this.subagentEvents.pendingToolTitles.set(toolCallId, rawTitle);
    const bgWait = view.title == null && BG_WAIT_TITLE_RE.test(rawTitle);
    const toolName = e.toolName;
    if (toolName !== undefined && /^Tower[A-Z]/.test(toolName)) {
      this.subagentEvents.towerToolNames.set(toolCallId, toolName);
    }
    if (toolName === 'NotifyUser') {
      const notifyFrame = decodeKapNotifyUserFrame({
        turnId,
        toolCallId,
        args: e.args,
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

  private handleToolResult(
    e: Extract<KapDecodedEvent, { kind: 'tool.result' }>,
    turnId: number,
    fromMain: boolean,
  ): void {
    if (!fromMain) return;
    const toolCallId = e.toolCallId;
    this.host.releaseTool(toolCallId);
    if (this.planToolCalls.delete(toolCallId)) return;
    if (this.notifyToolCalls.delete(toolCallId)) {
      const notifySettle = decodeKapToolResultFrame({
        turnId,
        toolCallId,
        isError: e.isError,
      });
      if (notifySettle) this.kernel.ingest(notifySettle, { cleanTitle: 'never' });
      return;
    }
    const towerToolName = this.subagentEvents.towerToolNames.get(toolCallId);
    this.subagentEvents.towerBackground.revoke(toolCallId, e.isError);
    const wasAgentCall = this.subagentEvents.agentToolCalls.has(toolCallId);
    const text = e.outputText;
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
      !e.isError &&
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
      isError: e.isError,
      output: e.output,
      toolName: towerToolName,
    });
    if (resultFrame) this.kernel.ingest(resultFrame);
  }
  private handleCompactionStarted(): void {
    if (this.host.getCompactTurn() === undefined && !this.host.getActive() && !this.host.getBgTurn()) {
      this.subagentEvents.bg.claimPending();
      this.turnSettlement.submit({
        kind: 'turn.settlement',
        op: 'spontaneous-started',
        origin: 'compaction',
        backgroundKind: 'compact',
      });
      const compactTurn = this.turnSettlement.turnId;
      this.host.setTurnIdIfGreater(compactTurn);
      this.host.setCompactTurn(compactTurn);
      this.compaction.submit({
        kind: 'compaction.signal',
        phase: 'started',
        isAuto: false,
        turnId: compactTurn,
        hasActivePrompt: false,
      });
      return;
    }
    this.compaction.submit({
      kind: 'compaction.signal',
      phase: 'started',
      hasActivePrompt: true,
    });
  }

  private handleCompactionCompleted(before: number, after: number): void {
    const size = this.lastCtx?.size;
    this.syncUsageContext({ source: 'compaction', rawUsed: after, rawSize: size });
    const compactTurn = this.host.getCompactTurn();
    const hasActivePrompt = Boolean(this.host.getActive());
    const hasBgTurn = Boolean(this.host.getBgTurn());
    if (compactTurn !== undefined) {
      this.compaction.submit({
        kind: 'compaction.signal',
        phase: 'completed',
        isAuto: false,
        turnId: compactTurn,
        tokensBefore: before,
        tokensAfter: after,
        ...(size !== undefined ? { contextMax: size } : {}),
      });
      this.finishCompactTurn(compactTurn);
    } else if (this.compaction.hasResetCompletionTarget && !hasActivePrompt && !hasBgTurn) {
      this.compaction.submit({
        kind: 'compaction.signal',
        phase: 'completed',
        isAuto: false,
        tokensBefore: before,
        tokensAfter: after,
        ...(size !== undefined ? { contextMax: size } : {}),
        hasActivePrompt: false,
      });
    } else if (hasActivePrompt) {
      this.compaction.submit({
        kind: 'compaction.signal',
        phase: 'completed',
        isAuto: true,
        turnId: this.host.getTurnId(),
        tokensBefore: before,
        tokensAfter: after,
        ...(size !== undefined ? { contextMax: size } : {}),
        hasActivePrompt: true,
      });
    } else {
      this.compaction.submit({ kind: 'compaction.control', op: 'clear-reset-target' });
    }
    this.host.refreshStatus();
  }

  private handleCompactionAborted(type: string, fromReset: boolean): void {
    const compactTurn = this.host.getCompactTurn();
    if (compactTurn !== undefined) {
      this.compaction.submit({
        kind: 'compaction.signal',
        phase: 'canceled',
        isAuto: false,
        turnId: compactTurn,
        fromReset,
        title: fromReset
          ? L('上下文压缩结果未知（会话投影已重置）', 'Context compaction outcome unknown (session projection reset)')
          : L('上下文压缩未执行（引擎端取消）', 'Context compaction was not performed (cancelled engine-side)'),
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

  private onAgentStatus(e: Extract<KapDecodedEvent, { kind: 'agent.status.updated' }>, fromMain: boolean): void {
    if (!fromMain) return;
    this.syncUsageContext({ source: 'agent-status', rawUsed: e.contextTokens, rawSize: e.maxContextTokens });
    if (e.model && e.model !== this.host.getCurModel()) {
      this.host.setCurModel(e.model);
      this.host.emitModels(e.model);
    }
    if (e.perm !== undefined || e.plan !== undefined) {
      this.host.syncModeFromEngine({
        perm: e.perm,
        plan: e.plan,
      });
    }
    if (e.swarmMode !== undefined && e.swarmMode !== this.host.getCurSwarm()) {
      this.host.setCurSwarm(e.swarmMode);
      this.kernel.ingest({ kind: 'swarm.update', active: e.swarmMode });
    }
    if (e.towerMode !== undefined && e.towerMode !== this.host.getCurTower()) {
      this.host.setCurTower(e.towerMode);
      this.kernel.ingest({ kind: 'tower.update', active: e.towerMode });
    }
    if (e.awaitingApproval) {
      this.host.requestPendingInteractions();
    }
  }

  private matchesActivePrompt(pid: string): boolean {
    const active = this.host.getActive();
    if (!pid) return false;
    if (pid === active?.promptId) return true;
    return active?.enginePromptId !== undefined && pid === active.enginePromptId;
  }
  private finishCompactTurn(turnId: number): void {
    this.host.setCompactTurn(undefined);
    this.subagentEvents.cancelSubagentCoalescers();
    this.turnSettlement.submit({
      kind: 'turn.settlement',
      op: 'turn-finished',
      turnId,
      stopReason: 'background',
      backgroundKind: 'compact',
      showStats: false,
      backgroundPending: this.subagentEvents.hasPendingBackground(),
      emitIdle: !this.host.getActive() && !this.host.getBgTurn() && !this.host.isTerminated(),
    });
  }
}
