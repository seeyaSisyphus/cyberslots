/**
 * Kimi KAP 主线程事件路由、工具卡派发、压缩合成回合、goal 状态同步与用量账本。
 */

import type { GoalInfo, KimiCatalogModel, PermissionMode, UsageInfo } from '@shared/types';
import type { InFlightUsageSnapshot } from '../EngineAdapter';
import { L } from '../../i18n';
import {
  CompactionKernelController,
  DialectCensusTracker,
  TurnSettlementController,
  type CompactionKernelProfile,
  type TurnLifecycleKernel,
  type SettleQuestionsOnTurnEndOptions,
  type TurnSettlementKernelProfile,
  type UsageKernelProfile,
  type WireDecodeResult,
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
  mapStopReason,
  resolveKapContextUpdate,
  type KapContextUpdateInput,
} from './kapCommon';
import { TurnUsageAccumulator, bucketsToBreakdown } from '../turnUsage';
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
  settled?: boolean;
  endedEmitted?: boolean;
  quotaExhausted?: boolean;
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

export interface KapBackgroundTurn {
  engineTurnId?: number;
  localTurn: number;
  steerContinuation?: boolean;
}
export interface KapEventStreamHost {
  /** 由会话管线消费解码结果（turn.ended 时统一收口开放提问）；生产必须注入。 */
  applyDecodeResult(result: WireDecodeResult): void;
  /** 自发/后台回合的显式 K6 收口（handled 帧 result 为空时不能只靠 applyDecodeResult）。 */
  settleQuestionsOnTurnEnd(opts: SettleQuestionsOnTurnEndOptions): void;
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
  clearActive(active: ActivePrompt): void;
  cancelPendingSteersOnTurnEnd(localTurn: number, stopReason: string): void;
  getBgTurns(): readonly KapBackgroundTurn[];
  setBgTurn(turn: KapBackgroundTurn): void;
  clearBgTurn(localTurn: number): void;
  getCompactTurn(): number | undefined;
  setCompactTurn(turn: number | undefined): void;
  getLastMainEngineTurnId(): number | undefined;
  setLastMainEngineTurnId(id: number | undefined): void;
  getLastGoalStatus(): string | undefined;
  setLastGoalStatus(status: string | undefined): void;
  setLastGoal?(goal: GoalInfo | null): void;
  isTerminated(): boolean;
  emitIdleIfSessionQuiescent(): void;
  holdTool(id: string): void;
  releaseTool(id: string): void;
  refreshStatus(): void;
  notifySteerBoundary?: () => void;
}

export class KapEventStream {
  readonly dialectCensus: DialectCensusTracker;
  private readonly usageProfile?: UsageKernelProfile;
  mainAgentId: string | undefined;
  lastCtx: { used: number; size: number } | undefined;

  private readonly turnUsages = new Map<number, TurnUsageAccumulator>();
  private readonly settledUsageTurns = new Set<number>();
  private readonly backgroundUsage: TurnUsageAccumulator;
  private readonly knownEngineTurns = new Map<number, number>();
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
    this.usageProfile = usageProfile;
    this.backgroundUsage = new TurnUsageAccumulator({ profile: this.usageProfile });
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
    this.turnUsages.clear();
    this.settledUsageTurns.clear();
    this.knownEngineTurns.clear();
    this.compaction.submit({ kind: 'compaction.control', op: 'reset' });
  }

  get turnUsage(): TurnUsageAccumulator {
    return this.usageForTurn(this.currentTurn());
  }

  resetTurnUsage(turnId: number): void {
    this.settledUsageTurns.delete(turnId);
    const usage = new TurnUsageAccumulator({ profile: this.usageProfile });
    this.turnUsages.set(turnId, usage);
    this.setUsageContext(usage);
  }

  finishTurnUsage(turnId: number) {
    this.syncUsageContext(undefined, turnId);
    const usage = this.usageForTurn(turnId).finish();
    this.turnUsages.delete(turnId);
    this.settledUsageTurns.add(turnId);
    while (this.settledUsageTurns.size > 128) {
      const oldest = this.settledUsageTurns.values().next().value;
      if (oldest === undefined) break;
      this.settledUsageTurns.delete(oldest);
    }
    return usage;
  }

  takeBackgroundUsage(): UsageInfo | undefined {
    return this.backgroundUsage.takeBackground();
  }

  snapshotInFlightUsage(turnId?: number): InFlightUsageSnapshot | null {
    if (turnId !== undefined && turnId > 0) {
      const acc = this.turnUsages.get(turnId);
      if (!acc) return null;
      this.syncUsageContext(undefined, turnId);
      return acc.snapshot();
    }
    const targetTurnId = this.latestOpenTurn() ?? this.host.getTurnId();
    this.syncUsageContext(undefined, targetTurnId);
    return this.usageForTurn(targetTurnId).snapshot();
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
    if (d.emit) this.kernel.applyIntent({ kind: 'usage.update', used: d.emit.used, size: d.emit.size });
    this.setUsageContext(this.usageForTurn(turnId));
  }

  private recordStepUsage(
    u: Json | undefined,
    lane: 'main-step' | 'subagent',
    opts?: { calls?: number; model?: string },
    turnId = this.currentTurn(),
  ): void {
    if (!u) return;
    const raw = {
      input: Number(u.inputOther ?? 0),
      cacheRead: Number(u.inputCacheRead ?? 0),
      cacheWrite: Number(u.inputCacheCreation ?? 0),
      output: Number(u.output ?? 0),
    };
    const timing = { untimed: 'engine-no-signal' as const };
    if (!this.turnUsages.has(turnId) && this.settledUsageTurns.has(turnId)) {
      const b = bucketsToBreakdown(raw, this.backgroundUsage.controller.currentProfile.rawInputIncludesCache);
      this.backgroundUsage.addBackground(b, { ...opts, timing });
      return;
    }
    const target = this.usageForTurn(turnId);
    if (lane === 'subagent') target.addSubagentRaw(raw, { ...opts, timing });
    else target.addRaw(raw, { ...opts, timing });
  }

  addStepUsage(u: Json | undefined, opts?: { calls?: number; model?: string }, turnId = this.currentTurn()): void {
    this.recordStepUsage(u, 'main-step', opts, turnId);
  }

  addSubagentStepUsage(
    u: Json | undefined,
    opts?: { calls?: number; model?: string },
    turnId = this.currentTurn(),
  ): void {
    this.recordStepUsage(u, 'subagent', opts, turnId);
  }

  emitGoal(raw: Json | null | undefined): void {
    if (!raw) {
      this.host.setLastGoalStatus(undefined);
      this.host.setLastGoal?.(null);
      this.kernel.applyIntent({ kind: 'goal.update', goal: null });
      return;
    }
    const goal: GoalInfo = mapGoalInfo(raw);
    this.host.setLastGoalStatus(goal.status);
    this.host.setLastGoal?.(goal);
    this.kernel.applyIntent({ kind: 'goal.update', goal });
  }

  private usageForTurn(turnId: number): TurnUsageAccumulator {
    let usage = this.turnUsages.get(turnId);
    if (!usage) {
      usage = new TurnUsageAccumulator({ profile: this.usageProfile });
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

  /** error 仅在显式指向回合或仍有在途回合时挂回合号；回合外 notice 不得借用已退休的 getTurnId() 导致被 retired-turn 丢弃。 */
  private errorTurnId(p: Json): number | undefined {
    const hasLocalTurn =
      p.localTurn !== undefined &&
      p.localTurn !== null &&
      p.localTurn !== '' &&
      Number.isFinite(Number(p.localTurn));
    if (this.engineTurnId(p) !== undefined || hasLocalTurn) {
      return this.currentTurn(p);
    }
    return this.latestOpenTurn();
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
    this.host.applyDecodeResult(decoded.result);
    const e = decoded.event;
    if (e.kind === 'turn.retry' || e.kind === 'permission.resolved') {
      const frame = decodeKapInternalFrame(e.kind, e.raw);
      if (frame) this.kernel.applyIntent(frame);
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
    const fromMain =
      this.mainAgentId === undefined
        ? !agentId || agentId === KAP_MAIN_AGENT_ID
        : !agentId || agentId === this.mainAgentId;
    const turnId = this.currentTurn(decoded.rawPayload);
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
        if (delta) this.kernel.applyIntent(delta);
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
        this.addStepUsage(e.rawUsage, { calls: e.calls }, turnId);
        this.syncUsageContext({ source: 'step', stepUsage: e.rawUsage, calls: e.rawCalls }, turnId);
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
        this.handleErrorEvent(e.raw, this.errorTurnId(decoded.rawPayload));
        return;
      default:
        return;
    }
  }

  private applyGoalSnapshot(goal: GoalInfo | null): void {
    if (!goal) {
      this.host.setLastGoalStatus(undefined);
      this.host.setLastGoal?.(null);
      this.kernel.applyIntent({ kind: 'goal.update', goal: null });
      return;
    }
    this.host.setLastGoalStatus(goal.status);
    this.host.setLastGoal?.(goal);
    this.kernel.applyIntent({ kind: 'goal.update', goal });
  }

  private handleTurnStarted(
    e: Extract<KapDecodedEvent, { kind: 'turn.started' }>,
    agentId: string | undefined,
    fromMain: boolean,
  ): void {
    if (!fromMain) return;
    this.compaction.submit({ kind: 'compaction.control', op: 'clear-reset-target' });
    const engineTurnId = e.optionalEngineTurnId;
    const localTurn = e.localTurn;
    const active = this.host.getActive();
    if (active && active.settled !== true) {
      const promptId = e.enginePromptId ?? '';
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
        this.host.getBgTurns().length === 0 &&
        this.host.getCompactTurn() === undefined;
      if (matched || orphaned) {
        if (e.quotaExhausted) active.quotaExhausted = true;
        active.resolve(e.reason);
        return;
      }
    }
    if (active && !active.promptId.startsWith('skill:') && active.endedEmitted !== true) {
      const matched =
        e.localTurn === active.localTurn ||
        (active.engineTurnId !== undefined && active.engineTurnId === engineTid);
      if (matched) {
        const local = active.localTurn;
        const stopReason = mapStopReason(e.reason);
        active.endedEmitted = true;
        this.host.clearActive(active);
        this.host.cancelPendingSteersOnTurnEnd(local, stopReason);
        this.subagentEvents.cancelSubagentCoalescers();
        this.turnSettlement.submit({
          kind: 'turn.settlement',
          op: 'turn-finished',
          turnId: local,
          stopReason,
          showStats: true,
          usage: this.finishTurnUsage(local),
          ...(e.durationMs === undefined ? {} : { durationMs: e.durationMs }),
          ...(e.quotaExhausted ? { quotaExhausted: true } : {}),
          backgroundPending: this.subagentEvents.hasPendingBackground(),
          emitIdle: false,
        });
        this.host.settleQuestionsOnTurnEnd({ stopReason, turnId: local });
        active.resolve(e.reason);
        return;
      }
    }
    const bgTurns = this.host.getBgTurns();
    const localTurn = e.localTurn;
    const bgTurn = bgTurns.find((turn) => turn.engineTurnId === engineTid) ??
      (localTurn === undefined ? undefined : bgTurns.find((turn) => turn.localTurn === localTurn)) ??
      (engineTid < 0 && localTurn === undefined && bgTurns.length === 1 ? bgTurns[0] : undefined);
    if (bgTurn) {
      const local = bgTurn.localTurn;
      this.host.clearBgTurn(local);
      const stopReason = bgTurn.steerContinuation === true ? mapStopReason(e.reason) : 'background';
      this.host.cancelPendingSteersOnTurnEnd(local, stopReason);
      this.subagentEvents.cancelSubagentCoalescers();
      this.kernel.emitTurnEnded({
        turnId: local,
        stopReason,
        ...(bgTurn.steerContinuation === true || this.host.getLastGoalStatus() === 'active'
          ? {}
          : { backgroundKind: 'goal-idle' }),
        showStats: true,
        usage: this.finishTurnUsage(local),
        ...(e.durationMs === undefined ? {} : { durationMs: e.durationMs }),
        ...(e.quotaExhausted ? { quotaExhausted: true } : {}),
        backgroundPending: this.subagentEvents.hasPendingBackground(),
      });
      // handled 的 turn.ended 不一定在 decoded.result 里：自发回合必须显式走 pipeline 收口，
      // 否则后台会话级提问永远等不到 turn-end 结算。
      this.host.settleQuestionsOnTurnEnd({ stopReason, turnId: local });
      this.host.emitIdleIfSessionQuiescent();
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
      this.kernel.applyIntent(planFrame);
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
        this.kernel.applyIntent(notifyFrame, { cleanTitle: 'never' });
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
    if (startedFrame) this.kernel.applyIntent(startedFrame);
    this.subagentEvents.flushPendingTaskFrames(toolCallId);
  }

  private handleToolProgress(p: Json, turnId: number, fromMain: boolean): void {
    if (!fromMain) return;
    const progressFrame = decodeKapToolProgressFrame(p, turnId);
    if (progressFrame) this.kernel.applyIntent(progressFrame);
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
      if (notifySettle) this.kernel.applyIntent(notifySettle, { cleanTitle: 'never' });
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
      if (receiptFrame) this.kernel.applyIntent(receiptFrame);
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
    if (resultFrame) this.kernel.applyIntent(resultFrame);
  }
  private handleCompactionStarted(): void {
    this.compaction.submit({ kind: 'compaction.control', op: 'clear-reset-target' });
    if (this.host.getCompactTurn() === undefined && !this.host.getActive() && this.host.getBgTurns().length === 0) {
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
    const hasBgTurn = this.host.getBgTurns().length > 0;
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
        turnId: this.host.getActive()?.localTurn ?? this.currentTurn(),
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
      this.kernel.applyIntent({
        kind: 'error',
        source: 'engine',
        message: L('压缩未执行：引擎正忙或上下文不足', 'Compaction not performed: engine busy or insufficient context'),
      });
    }
  }

  private handleErrorEvent(p: Json, turnId: number | undefined): void {
    this.kernel.applyIntent(decodeKapErrorFrame(p, turnId, L('未知错误', 'Unknown error')));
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
      this.kernel.applyIntent({ kind: 'swarm.update', active: e.swarmMode });
    }
    if (e.towerMode !== undefined && e.towerMode !== this.host.getCurTower()) {
      this.host.setCurTower(e.towerMode);
      this.kernel.applyIntent({ kind: 'tower.update', active: e.towerMode });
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
      emitIdle: false,
    });
    this.host.emitIdleIfSessionQuiescent();
  }
}
