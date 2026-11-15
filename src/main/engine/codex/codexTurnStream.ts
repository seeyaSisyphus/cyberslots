/**
 * Codex main-thread notification/item routing, turn usage accounting, compaction card
 * backfill/fallback, background turn lifecycle, and busy/tool-hold timing.
 */

import type { EngineEvent, GoalInfo, PlanEntry, UsageInfo } from '@shared/types';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { compatAudit } from '../compatAudit';
import { formatCompactionTitle } from '../compactionFormat';
import type { InFlightUsageSnapshot } from '../EngineAdapter';
import type { ToolCardController } from '../lifecycle/toolCardController';
import { buildToolContent } from '../toolCard';
import {
  addBreakdown,
  diffBreakdown,
  normalizeBreakdown,
  snapshotFromBreakdown,
  type UsageBreakdown,
} from '../turnUsage';
import type { CodexInteractions } from './codexInteractions';
import type { CodexSubagents } from './codexSubagents';
import {
  applyCompactContextGuard,
  buildPlanEntries,
  codexErrorCode,
  INCOMPLETE_RESPONSE_RE,
  KNOWN_IGNORED_ITEMS,
  KNOWN_IGNORED_NOTIFICATIONS,
  mapItemStatus,
  MODEL_NOT_FOUND_ERROR_INFO,
  settleUsageFromSnapshots,
  toBreakdown,
  type CodexJson,
} from './codexWire';

export interface CodexTurnStreamHost {
  emit(event: EngineEvent): void;
  emitPlanUpdate(turnId: number, entries: PlanEntry[]): void;
  emitPlanDocument(turnId: number, text: string): void;
  emitUsageUpdate(used: number, size: number): void;
  emitGoalUpdate(goal: GoalInfo | null): void;
  emitSteerConfirmed(turnId: number, messageId: string): void;
  emitModels(): void;
  getCwd(): string;
  getThreadId(): string;
  getTurnId(): number;
  incrementTurnId(): number;
  getModelId(): string;
  setModelId(model: string): void;
  getActiveCodexTurnId(): string;
  setActiveCodexTurnId(id: string): void;
  hasTurnDone(): boolean;
  completeTurn(): void;
  isBackgroundTurnActive(): boolean;
  onBackgroundTurnStart(): void;
  onBackgroundTurnEnd(): void;
  isDisposed(): boolean;
  setCancelRequested(v: boolean): void;
  flushPendingCancel(): void;
  feedWatchdog(): void;
  holdTool(id: string): void;
  releaseTool(id: string): void;
}

export class CodexTurnStream {
  lastTurnUsage: UsageInfo | undefined;
  latestTotalUsage: UsageBreakdown | undefined;
  turnUsageBaseline: UsageBreakdown | undefined;
  turnApiCalls = 0;
  turnStartedAt = 0;
  lastGoal: GoalInfo | null = null;
  replacingGoal = false;
  compactPending = false;
  compactPendingAt = 0;
  watchdogFiredTurnId: number | undefined;
  readonly pendingSteerIds = new Set<string>();

  private turnBusyMs = 0;
  private busySince = 0;
  private readonly busyKeys = new Set<string>();
  private backgroundCodexTurnId = '';
  private backgroundLocalTurnId = 0;
  private backgroundIsCompact = false;
  private bgUsageBaseline: UsageBreakdown | undefined;
  private bgApiCalls = 0;
  private lastContextUsed = 0;
  private compactBeforeUsed: number | undefined;
  private compactReportId: string | undefined;
  private compactCardId: string | undefined;
  private compactLocalTurnId: number | undefined;
  private compactCardSettled = false;

  constructor(
    private readonly host: CodexTurnStreamHost,
    private readonly toolCards: ToolCardController,
    private readonly subagents: CodexSubagents,
    private readonly interactions: CodexInteractions,
  ) {}

  resetTurnCounters(): void {
    this.lastTurnUsage = undefined;
    this.turnUsageBaseline = this.latestTotalUsage;
    this.turnApiCalls = 0;
    this.turnBusyMs = 0;
    this.busyKeys.clear();
    this.turnStartedAt = Date.now();
    this.compactBeforeUsed = undefined;
    this.compactReportId = undefined;
    this.compactCardId = undefined;
    this.compactLocalTurnId = undefined;
    this.compactCardSettled = false;
  }

  emitGoal(raw: CodexJson | null): void {
    if (!raw) {
      this.lastGoal = null;
      this.host.emitGoalUpdate(null);
      return;
    }
    const rawStatus = raw.status;
    const status: GoalInfo['status'] =
      rawStatus === 'paused' || rawStatus === 'complete' || rawStatus === 'active' ? rawStatus : 'active';
    const goal: GoalInfo = {
      objective: String(raw.objective ?? ''),
      status,
      tokensUsed: Number(raw.tokensUsed ?? 0),
      timeUsedSeconds: Number(raw.timeUsedSeconds ?? 0),
      tokenBudget: raw.tokenBudget == null ? undefined : Number(raw.tokenBudget),
    };
    this.lastGoal = goal.status === 'complete' ? null : goal;
    this.host.emitGoalUpdate(goal);
  }

  onNotification(method: string, params: CodexJson): void {
    this.host.feedWatchdog();
    const turnId = this.host.getTurnId();
    if (method === 'serverRequest/resolved') {
      this.interactions.settleResolvedServerRequest(params);
      return;
    }
    if (method === 'configWarning' || method === 'warning' || method === 'deprecationNotice') {
      this.interactions.surfaceEngineWarning(method, params);
      return;
    }
    const notifThread = String(params.threadId ?? '');
    const parentThread = this.host.getThreadId();
    if (notifThread && parentThread && notifThread !== parentThread) {
      if (this.subagents.hasGuardianThread(notifThread)) return;
      this.subagents.onSubagentNotification(notifThread, method, params);
      return;
    }
    switch (method) {
      case 'turn/started':
        this.onTurnStarted(params);
        return;
      case 'item/agentMessage/delta':
        this.host.emit({ type: 'text.delta', turnId, text: String(params.delta ?? '') });
        return;
      case 'item/plan/delta':
        return;
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        this.host.emit({ type: 'thinking.delta', turnId, text: String(params.delta ?? '') });
        return;
      case 'item/started':
      case 'item/completed': {
        const item = params.item as CodexJson | undefined;
        const started = method === 'item/started';
        this.trackBusy(item, started);
        this.trackToolHold(item, started);
        this.onItem(item, turnId, started ? 'started' : 'completed');
        return;
      }
      case 'turn/plan/updated':
        this.host.emitPlanUpdate(turnId, buildPlanEntries(params.plan));
        return;
      case 'thread/tokenUsage/updated':
        this.onTokenUsageUpdated(params);
        return;
      case 'thread/goal/updated':
        this.emitGoal((params.goal as CodexJson | undefined) ?? null);
        return;
      case 'thread/goal/cleared':
        if (this.replacingGoal) return;
        this.lastGoal = null;
        this.host.emitGoalUpdate(null);
        return;
      case 'turn/completed':
        this.onTurnCompleted(params, turnId);
        return;
      case 'error':
        this.onErrorNotification(params, turnId);
        return;
      case 'thread/settings/updated':
        this.onThreadSettingsUpdated(params);
        return;
      default:
        if (!KNOWN_IGNORED_NOTIFICATIONS.has(method) && !method.endsWith('Delta')) {
          compatAudit.record('codex', 'unknown-event', `notification:${method}`, params);
        }
        return;
    }
  }

  busyAdd(key: string): void {
    if (!this.host.hasTurnDone()) return;
    if (this.busyKeys.size === 0) this.busySince = Date.now();
    this.busyKeys.add(key);
  }

  busyRemove(key: string): void {
    if (!this.busyKeys.delete(key)) return;
    if (this.busyKeys.size === 0) this.turnBusyMs += Date.now() - this.busySince;
  }

  busyFlush(): void {
    if (this.busyKeys.size === 0) return;
    this.turnBusyMs += Date.now() - this.busySince;
    this.busyKeys.clear();
  }

  snapshotInFlightUsage(): InFlightUsageSnapshot | null {
    const bgActive = this.host.isBackgroundTurnActive();
    const baseline = bgActive ? this.bgUsageBaseline : this.turnUsageBaseline;
    if (!this.latestTotalUsage || !baseline) return null;
    const pool = this.subagents.pendingSubagentTotal();
    const total = addBreakdown(normalizeBreakdown(diffBreakdown(this.latestTotalUsage, baseline)), pool.b);
    const apiCalls = (bgActive ? this.bgApiCalls : this.turnApiCalls) + pool.calls;
    return snapshotFromBreakdown(total, apiCalls, this.lastTurnUsage?.contextUsed, this.subagents.pendingSubagentSegments());
  }

  private onTurnStarted(params: CodexJson): void {
    const startedTurn = params.turn as CodexJson | undefined;
    if (startedTurn?.id) this.host.setActiveCodexTurnId(String(startedTurn.id));
    this.host.flushPendingCancel();
    if (!this.host.hasTurnDone() && !this.host.isBackgroundTurnActive()) {
      this.host.onBackgroundTurnStart();
      this.backgroundCodexTurnId = String(startedTurn?.id ?? '');
      this.backgroundLocalTurnId = this.host.incrementTurnId();
      this.backgroundIsCompact = this.compactPending && Date.now() - this.compactPendingAt < 120_000;
      this.compactPending = false;
      if (this.backgroundIsCompact) {
        this.compactBeforeUsed = this.lastContextUsed || undefined;
        this.compactCardSettled = false;
        this.compactReportId = undefined;
        this.compactCardId = undefined;
        this.compactLocalTurnId = undefined;
      }
      this.bgUsageBaseline = this.latestTotalUsage;
      this.bgApiCalls = 0;
      this.host.emit({ type: 'turn.started', turnId: this.backgroundLocalTurnId });
      this.subagents.settleBackgroundLedgerOnTurnStart();
      this.host.emit({ type: 'session.status', status: 'running' });
    }
  }

  private onTokenUsageUpdated(params: CodexJson): void {
    const usage = params.tokenUsage as CodexJson | undefined;
    const last = usage?.last as CodexJson | undefined;
    const total = usage?.total as CodexJson | undefined;
    const used = Number(last?.totalTokens ?? total?.totalTokens ?? 0);
    const size = Number(usage?.modelContextWindow ?? 0);
    const frameTurnId = typeof params.turnId === 'string' ? params.turnId : undefined;
    const currentTurnFrame = frameTurnId === undefined || frameTurnId === this.host.getActiveCodexTurnId();
    const hasTurnDone = this.host.hasTurnDone();
    if (last) {
      if (hasTurnDone && currentTurnFrame) this.turnApiCalls += 1;
      else if (this.host.isBackgroundTurnActive()) this.bgApiCalls += 1;
      this.lastTurnUsage = {
        inputTokens: Number(last.inputTokens ?? 0),
        cachedInputTokens: Number(last.cachedInputTokens ?? 0),
        outputTokens: Number(last.outputTokens ?? 0),
        totalTokens: Number(last.totalTokens ?? 0),
        contextUsed: used,
        contextMax: size || undefined,
      };
    }
    const totalNow = toBreakdown(total);
    if (totalNow) {
      if (hasTurnDone && this.turnUsageBaseline === undefined && currentTurnFrame) {
        const lastBd = toBreakdown(last);
        this.turnUsageBaseline = lastBd ? diffBreakdown(totalNow, lastBd) : totalNow;
      }
      this.latestTotalUsage = totalNow;
    }
    this.lastContextUsed = used;
    this.host.emitUsageUpdate(used, size);
    if (
      this.compactReportId &&
      this.compactBeforeUsed != null &&
      used < this.compactBeforeUsed &&
      !this.backgroundIsCompact
    ) {
      const t = formatCompactionTitle(this.compactBeforeUsed, used, size, false);
      this.toolCards.emitSettle({
        turnId: this.compactLocalTurnId ?? this.host.getTurnId(),
        toolCallId: this.compactReportId,
        title: L(t.zh, t.en),
        toolKind: 'compact',
        status: 'completed',
      });
      this.compactReportId = undefined;
      this.compactBeforeUsed = undefined;
      this.compactCardId = undefined;
      this.compactLocalTurnId = undefined;
    }
  }

  private onTurnCompleted(params: CodexJson, turnId: number): void {
    const turn = params.turn as CodexJson | undefined;
    const status = String(turn?.status ?? 'completed');
    if (status === 'interrupted') {
      for (const messageId of this.pendingSteerIds) {
        this.host.emit({ type: 'steer.cancelled', messageId, reason: 'engine' });
      }
    }
    this.pendingSteerIds.clear();
    if (!this.host.hasTurnDone()) {
      if (this.host.isBackgroundTurnActive()) this.endBackgroundTurn(turn);
      else this.interactions.settleOpenQuestions('turn-end');
      return;
    }
    if (this.host.isBackgroundTurnActive() && this.backgroundCodexTurnId && String(turn?.id ?? '') === this.backgroundCodexTurnId) {
      this.endBackgroundTurn(turn);
      return;
    }
    const err = turn?.error as CodexJson | undefined;
    if (status === 'failed' && err) {
      const failMessage = String(err.message ?? 'turn failed');
      const code = codexErrorCode(err);
      this.host.emit({
        type: 'error',
        turnId,
        source: 'provider',
        message: failMessage,
        ...(code ? { code } : {}),
        ...(INCOMPLETE_RESPONSE_RE.test(failMessage) || code === MODEL_NOT_FOUND_ERROR_INFO
          ? { transient: false }
          : {}),
      });
    }
    const compactStatus = status === 'interrupted' && this.watchdogFiredTurnId === turnId ? 'failed' : status;
    this.settleCompactCardFallback(compactStatus, turnId);
    this.watchdogFiredTurnId = undefined;
    const usage = applyCompactContextGuard(
      settleUsageFromSnapshots(this.latestTotalUsage, this.lastTurnUsage, this.turnUsageBaseline, this.turnApiCalls),
      this.compactBeforeUsed,
    );
    this.busyFlush();
    const wallMs = this.turnStartedAt ? Date.now() - this.turnStartedAt : 0;
    const apiDurationMs = wallMs > 0 ? Math.max(0, wallMs - this.turnBusyMs) : undefined;
    this.interactions.settleOpenQuestions('turn-end', { turnId });
    this.host.emit({
      type: 'turn.ended',
      turnId,
      stopReason: status === 'completed' ? 'end_turn' : status,
      usage: this.subagents.mergeSubagentUsage(usage),
      durationMs: this.turnDurationMs(turn),
      apiDurationMs,
      backgroundPending: this.subagents.hasPendingBackground(),
    });
    this.host.completeTurn();
  }

  private onErrorNotification(params: CodexJson, turnId: number): void {
    const err = params.error as CodexJson | undefined;
    const message = String(err?.message ?? L('未知引擎错误', 'Unknown engine error'));
    if (params.willRetry === true) {
      this.interactions.surfaceEngineWarning('retrying', { summary: message });
      return;
    }
    const code = codexErrorCode(err);
    this.host.emit({
      type: 'error',
      turnId,
      source: 'provider',
      message,
      ...(code ? { code } : {}),
      ...(INCOMPLETE_RESPONSE_RE.test(message) || code === MODEL_NOT_FOUND_ERROR_INFO ? { transient: false } : {}),
    });
  }

  private onThreadSettingsUpdated(params: CodexJson): void {
    const settings = params.threadSettings as CodexJson | undefined;
    const model = settings?.model == null ? '' : String(settings.model);
    const cur = this.host.getModelId();
    if (model && model !== cur) {
      log.info('engine.codex', 'thread model reconciled from settings frame', { from: cur, to: model });
      this.host.setModelId(model);
      this.host.emitModels();
    }
  }

  private onItem(item: CodexJson | undefined, turnId: number, phase: 'started' | 'completed'): void {
    if (!item) return;
    const id = String(item.id ?? '');
    switch (item.type) {
      case 'userMessage': {
        const clientId = String(item.clientId ?? '');
        if (clientId && this.pendingSteerIds.delete(clientId)) {
          this.host.emitSteerConfirmed(turnId, clientId);
        }
        return;
      }
      case 'commandExecution': {
        const status = mapItemStatus(String(item.status ?? 'inProgress'));
        const command = item.command != null ? String(item.command) : '';
        this.toolCards.emitUpsert({
          turnId,
          toolCallId: id,
          title: command.trim() || 'command',
          toolKind: 'execute',
          status,
          content: buildToolContent({
            command: item.command != null ? command : undefined,
            text: item.aggregatedOutput ? String(item.aggregatedOutput) : undefined,
          }),
        });
        return;
      }
      case 'fileChange': {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const paths = changes
          .filter((c): c is CodexJson => !!c && typeof c === 'object' && !Array.isArray(c))
          .map((c) => String(c.path ?? ''))
          .filter(Boolean);
        const status = mapItemStatus(String(item.status ?? 'inProgress'));
        this.toolCards.emitUpsert({
          turnId,
          toolCallId: id,
          title: paths.length
            ? `${L('修改', 'Edit')} ${paths.map((p) => p.split(/[\\/]/).pop()).join(', ')}`
            : L('修改文件', 'Edit files'),
          toolKind: 'edit',
          status,
          locations: paths,
        });
        return;
      }
      case 'mcpToolCall': {
        const status = mapItemStatus(String(item.status ?? 'inProgress'));
        const qualifiedName = `${String(item.server ?? 'mcp')}.${String(item.tool ?? '')}`;
        this.toolCards.emitUpsert({
          turnId,
          toolCallId: id,
          title: qualifiedName,
          toolName: qualifiedName,
          toolKind: 'other',
          status,
        });
        return;
      }
      case 'webSearch':
        this.toolCards.emitSettle({
          turnId,
          toolCallId: id,
          title: `${L('搜索', 'Search')}: ${String(item.query ?? '')}`,
          toolKind: 'fetch',
          status: 'completed',
        });
        return;
      case 'collabToolCall':
      case 'collabAgentToolCall':
        this.subagents.handleCollabToolCall(item, id, turnId);
        return;
      case 'subAgentActivity':
        this.subagents.handleSubAgentActivity(item, turnId);
        return;
      case 'contextCompaction':
        this.onContextCompactionItem(item, id, turnId, phase);
        return;
      case 'plan': {
        const text = String(item.text ?? '');
        if (text.trim()) this.host.emitPlanDocument(turnId, text);
        return;
      }
      default:
        if (!KNOWN_IGNORED_ITEMS.has(String(item.type ?? ''))) {
          compatAudit.record('codex', 'unknown-event', `item:${String(item.type ?? '')}`, item);
        }
        return;
    }
  }

  private onContextCompactionItem(item: CodexJson, id: string, turnId: number, phase: 'started' | 'completed'): void {
    const completed = phase === 'completed' || item.status === 'completed';
    if (this.host.isBackgroundTurnActive() && !this.backgroundIsCompact) {
      this.backgroundIsCompact = true;
      this.compactCardSettled = false;
    }
    const compactTurnId =
      this.host.isBackgroundTurnActive() && this.backgroundLocalTurnId ? this.backgroundLocalTurnId : turnId;
    if (!completed) {
      if (this.compactBeforeUsed == null || this.compactCardId != null) {
        this.compactBeforeUsed = this.lastContextUsed || undefined;
      }
      this.compactReportId = undefined;
      this.compactCardId = id;
      this.compactLocalTurnId = compactTurnId;
      this.compactCardSettled = false;
      this.toolCards.emitOpen({
        turnId: compactTurnId,
        toolCallId: id,
        title: L('正在压缩上下文…', 'Compacting context…'),
        toolKind: 'compact',
        status: 'in_progress',
      });
      return;
    }
    this.toolCards.emitSettle({
      turnId: compactTurnId,
      toolCallId: id,
      title: L('已压缩上下文', 'Context compacted'),
      toolKind: 'compact',
      status: 'completed',
    });
    this.compactReportId = id;
    this.compactCardId = id;
    this.compactLocalTurnId = compactTurnId;
    this.compactCardSettled = true;
  }

  private endBackgroundTurn(turn: CodexJson | undefined): void {
    this.host.onBackgroundTurnEnd();
    const bgCodexId = this.backgroundCodexTurnId;
    this.backgroundCodexTurnId = '';
    if (this.host.getActiveCodexTurnId() && this.host.getActiveCodexTurnId() === bgCodexId) {
      this.host.setActiveCodexTurnId('');
    }
    this.host.setCancelRequested(false);
    const localTurn = this.backgroundLocalTurnId || this.host.getTurnId();
    this.backgroundLocalTurnId = 0;
    this.interactions.settleOpenQuestions('turn-end', { turnId: localTurn });
    const status = String(turn?.status ?? 'completed');
    const err = turn?.error as CodexJson | undefined;
    if (status === 'failed' && err) {
      const bgFailMessage = String(err.message ?? 'turn failed');
      this.host.emit({
        type: 'error',
        turnId: localTurn,
        source: 'provider',
        message: bgFailMessage,
        ...(INCOMPLETE_RESPONSE_RE.test(bgFailMessage) ? { transient: false } : {}),
      });
    }
    const isCompact = this.backgroundIsCompact;
    this.backgroundIsCompact = false;
    const usage = settleUsageFromSnapshots(
      this.latestTotalUsage,
      this.lastTurnUsage,
      this.bgUsageBaseline,
      this.bgApiCalls,
    );
    const settledUsage: UsageInfo | undefined = isCompact ? applyCompactContextGuard(usage, this.compactBeforeUsed) : usage;
    if (isCompact) {
      const compactStatus = status === 'interrupted' && this.watchdogFiredTurnId === localTurn ? 'failed' : status;
      this.settleCompactCardFallback(compactStatus, localTurn);
    }
    this.bgUsageBaseline = undefined;
    this.host.emit({
      type: 'turn.ended',
      turnId: localTurn,
      stopReason: 'background',
      backgroundKind: isCompact ? 'compact' : this.lastGoal?.status === 'active' ? undefined : 'goal-idle',
      showStats: isCompact ? undefined : true,
      usage: this.subagents.mergeSubagentUsage(settledUsage),
      durationMs: this.turnDurationMs(turn),
      backgroundPending: this.subagents.hasPendingBackground(),
    });
    if (!this.host.hasTurnDone() && !this.host.isDisposed()) {
      this.host.emit({ type: 'session.status', status: 'idle' });
    }
  }

  private settleCompactCardFallback(status: string, turnId: number): void {
    if (this.compactCardSettled) return;
    const cardId = this.compactReportId || this.compactCardId || undefined;
    if (!cardId) {
      this.compactBeforeUsed = undefined;
      return;
    }
    if (this.compactLocalTurnId != null && this.compactLocalTurnId !== turnId) return;
    const ok = status === 'completed';
    const failed = status === 'failed';
    if (ok) {
      log.warn('engine.codex', 'compaction card settled without completion frame', { turnId, cardId });
    }
    this.toolCards.emitSettle({
      turnId: this.compactLocalTurnId ?? turnId,
      toolCallId: cardId,
      title: ok
        ? L('已压缩上下文', 'Context compacted')
        : failed
          ? L('上下文压缩失败', 'Context compaction failed')
          : L('未发生压缩', 'No compaction happened'),
      toolKind: 'compact',
      status: ok ? 'completed' : failed ? 'failed' : 'canceled',
    });
    this.compactCardSettled = true;
    if (ok && this.compactReportId == null) this.compactReportId = cardId;
  }

  private trackToolHold(item: CodexJson | undefined, started: boolean): void {
    if (!item) return;
    if (item.type !== 'commandExecution' && item.type !== 'fileChange') return;
    const id = String(item.id ?? '');
    if (!id) return;
    if (started) this.host.holdTool(id);
    else this.host.releaseTool(id);
  }

  private trackBusy(item: CodexJson | undefined, started: boolean): void {
    if (!item) return;
    switch (item.type) {
      case 'commandExecution':
      case 'fileChange':
      case 'mcpToolCall':
      case 'collabToolCall':
      case 'collabAgentToolCall': {
        const key = `tool:${String(item.id ?? '')}`;
        if (started) this.busyAdd(key);
        else this.busyRemove(key);
        return;
      }
      default:
        return;
    }
  }

  private turnDurationMs(turn: CodexJson | undefined): number | undefined {
    const engineMs = Number(turn?.durationMs ?? 0);
    if (engineMs > 0) return engineMs;
    return this.turnStartedAt ? Date.now() - this.turnStartedAt : undefined;
  }
}
