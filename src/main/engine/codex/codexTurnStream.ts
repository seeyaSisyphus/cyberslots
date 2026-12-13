/**
 * Codex main-thread notification/item routing, turn usage accounting, compaction card
 * backfill/fallback, background turn lifecycle, and busy/tool-hold timing.
 */

import type { ErrorRetryRateLimitPolicy, GoalInfo, PlanEntry, UsageInfo } from '@shared/types';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import type { InFlightUsageSnapshot } from '../EngineAdapter';
import { BlockedRetryTurnGuard, evaluateBlockedEngineRetry } from '../turnRetry';
import {
  CompactionKernelController,
  DialectCensusTracker,
  RetryKernelController,
  type CompactionKernelProfile,
  type RetryKernelProfile,
  type SteerKernelController,
  type TurnLifecycleKernel,
  type TurnSettlementController,
  type UsageKernelProfile,
  type WireDecodeResult,
} from '../ir';

const DEFAULT_CODEX_COMPACTION_PROFILE: CompactionKernelProfile = {
  mode: 'control-rpc',
  autoTriggersSpontaneousTurn: false,
  noopMeansCancel: false,
  requiresProjectionRefreshAfter: false,
  openCardMode: 'snapshot',
  settleCardMode: 'patch',
  requestPendingWindowMs: 120_000,
  enrichTitleOnTokenDrop: true,
};

const DEFAULT_CODEX_RETRY_PROFILE: RetryKernelProfile = {
  ownership: 'hybrid',
  maxEngineAttempts: 3,
  supportsCancelRetry: false,
  retryableStopReasons: ['error'],
  emitsRetryFrames: false,
  noticeMode: 'first-per-chain',
  settleOpenOnTurnEnd: false,
};
import type { ToolCardController } from '../lifecycle/toolCardController';
import {
  addBreakdown,
  addCumulativeDelta,
  cumulativeOf,
  diffCumulative,
  seedCumulativeBeforeDelta,
  snapshotFromBreakdown,
  type CumulativeUsageSnapshot,
} from '../turnUsage';
import type { CodexInteractions } from './codexInteractions';
import type { CodexSubagents } from './codexSubagents';
import {
  applyCompactContextGuard,
  INCOMPLETE_RESPONSE_RE,
  MODEL_NOT_FOUND_ERROR_INFO,
  settleUsageFromSnapshots,
  type CodexJson,
} from './codexWire';
import {
  decodeCodexGoalPayload,
  decodeCodexInboundNotification,
  type CodexDecodedItem,
  type CodexDecodedNotification,
} from './codexWireDecoder';
export interface CodexTurnStreamHost {
  readonly kernel: Pick<TurnLifecycleKernel, 'applyIntent' | 'setStatus'>;
  /** 统一解码入口（= `pipeline.applyDecodeResult`）。 */
  applyDecodeResult(result: WireDecodeResult): void;
  readonly turnSettlement: TurnSettlementController;
  readonly usageProfile?: UsageKernelProfile;
  readonly compactionProfile?: CompactionKernelProfile;
  readonly retryProfile?: RetryKernelProfile;
  emitPlanUpdate(turnId: number, entries: PlanEntry[]): void;
  emitPlanDocument(turnId: number, text: string): void;
  emitUsageUpdate(used: number, size: number): void;
  emitGoalUpdate(goal: GoalInfo | null): void;
  /** K8 唯一权威账（`pipeline.steer`）：确认/取消归口，宿主不再维护 pending Set。 */
  readonly steerKernel: SteerKernelController;
  emitModels(): void;
  getCwd(): string;
  getThreadId(): string;
  getTurnId(): number;
  getModelId(): string;
  setModelId(model: string): void;
  getActiveCodexTurnId(): string;
  setActiveCodexTurnId(id: string): void;
  isDisposed(): boolean;
  flushPendingCancel(): void;
  feedWatchdog(): void;
  holdTool(id: string): void;
  releaseTool(id: string): void;
  getRateLimitPolicy?(): ErrorRetryRateLimitPolicy;
  abortBlockedRetry?(turnId: number, opts?: { escalate?: boolean }): Promise<void> | void;
}

export class CodexTurnStream {
  lastTurnUsage: UsageInfo | undefined;
  latestTotalUsage: CumulativeUsageSnapshot | undefined;
  private readonly blockedRetries = new BlockedRetryTurnGuard();
  turnUsageBaseline: CumulativeUsageSnapshot | undefined;
  turnApiCalls = 0;
  turnStartedAt = 0;
  lastGoal: GoalInfo | null = null;
  replacingGoal = false;
  watchdogFiredTurnId: number | undefined;
  readonly census = new DialectCensusTracker('codex');
  readonly compaction: CompactionKernelController;
  readonly retry: RetryKernelController;

  private turnBusyMs = 0;
  private busySince = 0;
  private readonly busyKeys = new Set<string>();
  private readonly codexTurnToLocal = new Map<string, number>();
  private readonly bgTurns = new Map<
    string,
    {
      localTurn: number;
      isCompact: boolean;
      baseline: CumulativeUsageSnapshot | undefined;
      calls: number;
      startedAt: number;
      busyMs: number;
      busySince: number;
      busyKeys: Set<string>;
    }
  >();
  private backgroundCodexTurnId = '';
  private backgroundLocalTurnId = 0;
  private backgroundIsCompact = false;
  private bgUsageBaseline: CumulativeUsageSnapshot | undefined;
  private bgApiCalls = 0;
  private lastContextUsed = 0;
  private compactBeforeUsed: number | undefined;

  constructor(
    private readonly host: CodexTurnStreamHost,
    private readonly toolCards: ToolCardController,
    private readonly subagents: CodexSubagents,
    private readonly interactions: CodexInteractions,
  ) {
    this.compaction = new CompactionKernelController(
      host.compactionProfile ?? DEFAULT_CODEX_COMPACTION_PROFILE,
      (frame) => host.kernel.applyIntent(frame),
      { cardPrefix: 'compact' },
    );
    this.retry = new RetryKernelController(
      host.retryProfile ?? DEFAULT_CODEX_RETRY_PROFILE,
      (frame) => host.kernel.applyIntent(frame),
    );
  }

  markCompactRequested(): void {
    this.compaction.submit({
      kind: 'compaction.signal',
      phase: 'requested',
      silentOpen: true,
      tokensBefore: this.lastContextUsed || undefined,
    });
  }

  resetTurnCounters(): void {
    this.lastTurnUsage = undefined;
    this.turnUsageBaseline = this.latestTotalUsage;
    this.turnApiCalls = 0;
    this.turnBusyMs = 0;
    this.busyKeys.clear();
    this.turnStartedAt = Date.now();
    this.compactBeforeUsed = undefined;
    this.compaction.submit({ kind: 'compaction.control', op: 'reset', preservePendingRequest: true });
  }

  resetOnExit(): void {
    this.bgTurns.clear();
    this.blockedRetries.clear();
    this.backgroundCodexTurnId = '';
    this.backgroundLocalTurnId = 0;
    this.backgroundIsCompact = false;
    this.bgUsageBaseline = undefined;
    this.bgApiCalls = 0;
    this.busyKeys.clear();
  }

  hasActiveLocalTurn(localTurn: number): boolean {
    if (this.host.turnSettlement.activeTurn?.turnId === localTurn) return true;
    for (const entry of this.bgTurns.values()) {
      if (entry.localTurn === localTurn) return true;
    }
    return false;
  }

  emitGoal(raw: CodexJson | null): void {
    this.applyGoal(decodeCodexGoalPayload(raw));
  }

  private applyGoal(goal: GoalInfo | null): void {
    if (!goal) {
      this.lastGoal = null;
      this.host.emitGoalUpdate(null);
      return;
    }
    this.lastGoal = goal.status === 'complete' ? null : goal;
    this.host.emitGoalUpdate(goal);
  }

  bindPromptCodexTurn(codexTurnId: string, localTurn: number): void {
    if (!codexTurnId) return;
    this.codexTurnToLocal.delete(codexTurnId);
    this.codexTurnToLocal.set(codexTurnId, localTurn);
    while (this.codexTurnToLocal.size > 64) {
      const oldest = this.codexTurnToLocal.keys().next().value;
      if (oldest === undefined) break;
      this.codexTurnToLocal.delete(oldest);
    }
  }

  private resolveInboundTurnId(params: CodexJson): number {
    const rawTurn = params.turn as CodexJson | undefined;
    const rawItem = params.item as CodexJson | undefined;
    const rawCodexTurnId =
      typeof params.turnId === 'string'
        ? params.turnId
        : typeof rawTurn?.id === 'string'
          ? rawTurn.id
          : typeof rawItem?.turnId === 'string'
            ? rawItem.turnId
            : '';
    return (rawCodexTurnId && this.codexTurnToLocal.get(rawCodexTurnId)) || this.host.getTurnId();
  }

  onNotification(method: string, params: CodexJson): void {
    this.host.feedWatchdog();
    const turnId = this.resolveInboundTurnId(params);
    const notifThread = String(params.threadId ?? '');
    const parentThread = this.host.getThreadId();
    if (
      notifThread &&
      parentThread &&
      notifThread !== parentThread &&
      this.subagents.hasGuardianThread(notifThread)
    ) {
      return;
    }
    const outcome = decodeCodexInboundNotification(method, params, {
      turnId,
      parentThreadId: parentThread,
      census: this.census,
    });
    this.host.applyDecodeResult(outcome.result);

    const n = outcome.notification;
    switch (n.kind) {
      case 'serverRequest.resolved':
        this.interactions.settleResolvedServerRequest(n.requestId);
        return;
      case 'warning':
        if (n.summary) {
          this.interactions.surfaceEngineWarning({
            method: n.method,
            summary: n.summary,
            details: n.details,
            path: n.path,
          });
        }
        return;
      case 'subagent':
        this.subagents.onSubagentEvent(n.threadId, n.event);
        return;
      case 'turn.started':
        this.onTurnStarted(n.codexTurnId);
        return;
      case 'text.delta':
      case 'thinking.delta':
        return;
      case 'item':
        this.onDecodedItem(n.item, n.turnId, n.phase);
        return;
      case 'turn.plan.updated':
        this.host.emitPlanUpdate(n.turnId, n.entries);
        return;
      case 'thread.tokenUsage.updated':
        this.onTokenUsageUpdated(n);
        return;
      case 'thread.goal.updated':
        this.applyGoal(n.goal);
        return;
      case 'thread.goal.cleared':
        if (this.replacingGoal) return;
        this.applyGoal(null);
        return;
      case 'turn.completed':
        this.onTurnCompleted(n);
        return;
      case 'error':
        this.onErrorNotification(n);
        return;
      case 'thread.settings.updated':
        this.reconcileModel(n.model);
        return;
      case 'ignored':
      case 'unknown':
        return;
    }
  }

  busyAdd(key: string, turnId?: number): void {
    const now = Date.now();
    let targetBg = turnId !== undefined ? [...this.bgTurns.values()].find((bg) => bg.localTurn === turnId) : undefined;
    if (!targetBg && turnId === undefined && !this.host.turnSettlement.isPromptPending() && this.bgTurns.size === 1) {
      targetBg = [...this.bgTurns.values()][0];
    }
    if (targetBg) {
      if (targetBg.busyKeys.size === 0) targetBg.busySince = now;
      targetBg.busyKeys.add(key);
      return;
    }
    if (!this.host.turnSettlement.isTurnActive()) return;
    if (this.busyKeys.size === 0) this.busySince = now;
    this.busyKeys.add(key);
  }

  busyRemove(key: string): void {
    const now = Date.now();
    if (this.busyKeys.delete(key) && this.busyKeys.size === 0) {
      this.turnBusyMs += now - this.busySince;
    }
    for (const bg of this.bgTurns.values()) {
      if (bg.busyKeys.delete(key) && bg.busyKeys.size === 0) {
        bg.busyMs += now - bg.busySince;
      }
    }
  }

  busyFlush(): void {
    if (this.busyKeys.size === 0) return;
    this.turnBusyMs += Date.now() - this.busySince;
    this.busyKeys.clear();
  }

  snapshotInFlightUsage(turnId?: number): InFlightUsageSnapshot | null {
    if (!this.latestTotalUsage) return null;
    const promptPending = this.host.turnSettlement.isPromptPending();
    const promptTurnId = this.host.turnSettlement.activeTurn?.turnId;

    let bgEntry:
      | {
          localTurn: number;
          isCompact: boolean;
          baseline: CumulativeUsageSnapshot | undefined;
          calls: number;
          startedAt: number;
          busyMs: number;
          busySince: number;
          busyKeys: Set<string>;
        }
      | undefined;
    let useBg = false;

    if (turnId !== undefined) {
      if (promptPending && promptTurnId === turnId) {
        useBg = false;
      } else {
        for (const bg of this.bgTurns.values()) {
          if (bg.localTurn === turnId) {
            bgEntry = bg;
            useBg = true;
            break;
          }
        }
        if (!useBg) return null;
      }
    } else {
      const firstBg = [...this.bgTurns.values()][0];
      useBg = !promptPending && firstBg !== undefined;
      bgEntry = firstBg;
    }

    const baseline = useBg ? (bgEntry?.baseline ?? this.bgUsageBaseline) : this.turnUsageBaseline;
    if (!baseline) return null;
    const targetTurnId = useBg ? bgEntry?.localTurn : promptTurnId;
    const pool = this.subagents.pendingSubagentTotal(targetTurnId);
    const total = addBreakdown(diffCumulative(baseline, this.latestTotalUsage, false), pool.b);
    const apiCalls = (useBg ? (bgEntry?.calls ?? 0) : this.turnApiCalls) + pool.calls;
    const now = Date.now();
    const startedAt = useBg ? bgEntry?.startedAt : this.turnStartedAt;
    const liveBusyMs = useBg
      ? (bgEntry?.busyMs ?? 0) + (bgEntry && bgEntry.busyKeys.size > 0 ? Math.max(0, now - bgEntry.busySince) : 0)
      : this.turnBusyMs + (this.busyKeys.size > 0 ? Math.max(0, now - this.busySince) : 0);
    const liveWallMs = startedAt ? Math.max(0, now - startedAt) : 0;
    const liveMainGenMs = liveWallMs > 0 ? Math.max(0, liveWallMs - liveBusyMs) : 0;
    const untimedSubOut = Math.max(0, pool.b?.outputTokens ?? 0);
    const mainOut = Math.max(0, (total?.outputTokens ?? 0) - untimedSubOut);
    const untimedTotalOut = untimedSubOut + (liveMainGenMs <= 0 ? mainOut : 0);
    return snapshotFromBreakdown(
      total,
      apiCalls,
      this.lastTurnUsage?.contextUsed,
      this.subagents.pendingSubagentSegments(targetTurnId),
      0,
      {
        ...(liveMainGenMs > 0 ? { mainGenMs: liveMainGenMs } : {}),
        ...(untimedTotalOut > 0 ? { untimedOutputTokens: untimedTotalOut } : {}),
        ...(untimedSubOut > 0 ? { untimedSubagentOutputTokens: untimedSubOut } : {}),
      },
    );
  }

  private onTurnStarted(codexTurnId?: string): void {
    if (this.host.turnSettlement.activeTurn?.origin === 'user') {
      if (codexTurnId && this.bgTurns.has(codexTurnId)) {
        this.host.flushPendingCancel();
        return;
      }
      if (codexTurnId && !this.codexTurnToLocal.has(codexTurnId)) {
        this.blockedRetries.delete(this.host.turnSettlement.activeTurn.turnId);
        this.host.setActiveCodexTurnId(codexTurnId);
        this.bindPromptCodexTurn(codexTurnId, this.host.turnSettlement.activeTurn.turnId);
      }
      this.host.flushPendingCancel();
      return;
    }
    if (codexTurnId && this.bgTurns.has(codexTurnId)) {
      this.host.flushPendingCancel();
      return;
    }
    const claim = this.compaction.submit({
      kind: 'compaction.control',
      op: 'claim-pending-request',
      tokensBefore: this.lastContextUsed || undefined,
    });
    const isCompact = claim.claimedPendingRequest;
    this.backgroundIsCompact = isCompact;
    this.host.turnSettlement.submit({
      kind: 'turn.settlement',
      op: 'spontaneous-started',
      allowOverlap: true,
      origin: isCompact ? 'compaction' : 'continuation',
      backgroundKind: isCompact ? 'compact' : 'task',
    });
    const localTurn = this.host.getTurnId();
    const bgKey = codexTurnId || '__anon__';
    this.bgTurns.set(bgKey, {
      localTurn,
      isCompact,
      baseline: this.latestTotalUsage,
      calls: 0,
      startedAt: Date.now(),
      busyMs: 0,
      busySince: 0,
      busyKeys: new Set(),
    });
    this.backgroundCodexTurnId = codexTurnId ?? '';
    this.backgroundLocalTurnId = localTurn;
    this.bgUsageBaseline = this.latestTotalUsage;
    this.bgApiCalls = 0;
    if (codexTurnId) {
      this.bindPromptCodexTurn(codexTurnId, localTurn);
      if (!this.host.getActiveCodexTurnId()) {
        this.host.setActiveCodexTurnId(codexTurnId);
      }
    }
    if (isCompact) {
      this.compactBeforeUsed = this.lastContextUsed || undefined;
    }
    this.subagents.settleBackgroundLedgerOnTurnStart();
    this.host.flushPendingCancel();
  }

  private onTokenUsageUpdated(
    n: Extract<CodexDecodedNotification, { kind: 'thread.tokenUsage.updated' }>,
  ): void {
    const { used, size, frameTurnId, last, lastBreakdown, totalBreakdown } = n;
    const promptPending = this.host.turnSettlement.isPromptPending();
    const bgEntry = frameTurnId
      ? this.bgTurns.get(frameTurnId)
      : !promptPending && this.bgTurns.size === 1
        ? [...this.bgTurns.values()][0]
        : undefined;
    const isPromptFrame =
      promptPending &&
      !bgEntry &&
      (frameTurnId === undefined || frameTurnId === this.host.getActiveCodexTurnId());
    if (last) {
      if (bgEntry) {
        bgEntry.calls += 1;
        this.bgApiCalls += 1;
        if (lastBreakdown && promptPending && this.turnUsageBaseline) {
          this.turnUsageBaseline = addCumulativeDelta(this.turnUsageBaseline, lastBreakdown);
        }
      } else if (isPromptFrame) {
        this.turnApiCalls += 1;
        if (lastBreakdown) {
          for (const [k, other] of this.bgTurns) {
            if (other.baseline) other.baseline = addCumulativeDelta(other.baseline, lastBreakdown);
            if (k === this.backgroundCodexTurnId && this.bgUsageBaseline) {
              this.bgUsageBaseline = addCumulativeDelta(this.bgUsageBaseline, lastBreakdown);
            }
          }
        }
      }
      this.lastTurnUsage = last;
    }
    if (totalBreakdown) {
      const cumTotal = cumulativeOf(totalBreakdown.inputTokens, totalBreakdown.cachedInputTokens, totalBreakdown.outputTokens);
      const seed = lastBreakdown ? seedCumulativeBeforeDelta(cumTotal, lastBreakdown) : cumTotal;
      if (isPromptFrame && this.turnUsageBaseline === undefined) {
        this.turnUsageBaseline = seed;
      } else if (bgEntry && bgEntry.baseline === undefined) {
        bgEntry.baseline = seed;
        this.bgUsageBaseline = seed;
      }
      this.latestTotalUsage = cumTotal;
    }
    this.lastContextUsed = used;
    this.host.emitUsageUpdate(used, size);
    if (!this.backgroundIsCompact) {
      const enriched = this.compaction.submit({
        kind: 'compaction.control',
        op: 'enrich-metrics',
        tokensAfter: used,
        contextMax: size,
      });
      if (enriched.contextResetUsed !== undefined) {
        this.compactBeforeUsed = undefined;
      }
    }
  }

  private onTurnCompleted(n: Extract<CodexDecodedNotification, { kind: 'turn.completed' }>): void {
    const { turnId, codexTurnId, status, durationMs, error } = n;
    // 未消费 steer 的取消由 K8 在 turn.ended 出口统一处理（in-turn：先逐条
    // steer.cancelled，再 turn.ended）。这里只负责协议侧的迟到确认闸门：
    // turn.completed 后 activeCodexTurnId 被清空，迟到的 item/started 不再确认。
    const promptPending = this.host.turnSettlement.isPromptPending();
    const matchedBgKey =
      codexTurnId && this.bgTurns.has(codexTurnId)
        ? codexTurnId
        : !promptPending && this.bgTurns.has('__anon__')
          ? '__anon__'
          : !promptPending && this.bgTurns.size === 1
            ? this.bgTurns.keys().next().value
            : undefined;
    if (!promptPending && !matchedBgKey) {
      this.interactions.settleOpenQuestions('turn-end');
      return;
    }
    if (matchedBgKey !== undefined) {
      const entry = this.bgTurns.get(matchedBgKey)!;
      this.bgTurns.delete(matchedBgKey);
      if (this.backgroundCodexTurnId === matchedBgKey) this.backgroundCodexTurnId = '';
      if (codexTurnId && this.host.getActiveCodexTurnId() === codexTurnId) {
        this.host.setActiveCodexTurnId('');
      }
      const localTurn = entry.localTurn;
      const blockedAbort = this.blockedRetries.consume(localTurn);
      if (this.backgroundLocalTurnId === localTurn) this.backgroundLocalTurnId = 0;
      this.interactions.settleOpenQuestions('turn-end', { turnId: localTurn });
      if (status === 'failed' && error && !blockedAbort) {
        this.host.kernel.applyIntent({
          kind: 'error',
          turnId: localTurn,
          source: 'provider',
          message: error.message,
          ...(error.code ? { code: error.code } : {}),
          ...(INCOMPLETE_RESPONSE_RE.test(error.message) ? { transient: false } : {}),
        });
      }
      const isCompact = entry.isCompact || this.compaction.activeCard?.turnId === localTurn;
      if (this.bgTurns.size === 0) this.backgroundIsCompact = false;
      const usage = settleUsageFromSnapshots(
        this.latestTotalUsage,
        this.lastTurnUsage,
        entry.baseline,
        entry.calls,
        this.host.usageProfile,
      );
      const settledUsage: UsageInfo | undefined = isCompact
        ? applyCompactContextGuard(usage, this.compactBeforeUsed, this.host.usageProfile)
        : usage;
      const compactStatus = status === 'interrupted' && this.watchdogFiredTurnId === localTurn ? 'failed' : status;
      this.settleCompactCardFallback(compactStatus, localTurn);
      this.bgUsageBaseline = undefined;
      if (entry.busyKeys.size > 0) {
        entry.busyMs += Date.now() - entry.busySince;
        entry.busyKeys.clear();
      }
      const bgWallMs = entry.startedAt ? Math.max(0, Date.now() - entry.startedAt) : 0;
      const bgApiDurationMs = bgWallMs > 0 ? Math.max(0, bgWallMs - entry.busyMs) : undefined;
      const bgDurationMs = durationMs && durationMs > 0 ? durationMs : bgWallMs || undefined;
      this.host.turnSettlement.submit({
        kind: 'turn.settlement',
        op: 'turn-finished',
        turnId: localTurn,
        stopReason: blockedAbort ? 'error' : 'background',
        ...(blockedAbort
          ? {}
          : {
              backgroundKind: isCompact ? 'compact' : this.lastGoal?.status === 'active' ? undefined : 'goal-idle',
            }),
        showStats: !isCompact && !blockedAbort,
        usage: this.subagents.mergeSubagentUsage(settledUsage, localTurn),
        durationMs: bgDurationMs,
        ...(bgApiDurationMs !== undefined && bgApiDurationMs > 0 ? { apiDurationMs: bgApiDurationMs } : {}),
        backgroundPending: this.subagents.hasPendingBackground(),
        emitIdle: !promptPending && this.bgTurns.size === 0 && !this.host.isDisposed(),
      });
      return;
    }
    const promptTurnId = this.host.turnSettlement.activeTurn?.turnId ?? turnId;
    const blockedAbort = this.blockedRetries.consume(promptTurnId);
    if (status === 'failed' && error && !blockedAbort) {
      this.host.kernel.applyIntent({
        kind: 'error',
        turnId: promptTurnId,
        source: 'provider',
        message: error.message,
        ...(error.code ? { code: error.code } : {}),
        ...(INCOMPLETE_RESPONSE_RE.test(error.message) || error.code === MODEL_NOT_FOUND_ERROR_INFO
          ? { transient: false }
          : {}),
      });
    }
    const compactStatus = status === 'interrupted' && this.watchdogFiredTurnId === promptTurnId ? 'failed' : status;
    this.settleCompactCardFallback(compactStatus, promptTurnId);
    this.watchdogFiredTurnId = undefined;
    const usage = applyCompactContextGuard(
      settleUsageFromSnapshots(
        this.latestTotalUsage,
        this.lastTurnUsage,
        this.turnUsageBaseline,
        this.turnApiCalls,
        this.host.usageProfile,
      ),
      this.compactBeforeUsed,
      this.host.usageProfile,
    );
    this.busyFlush();
    const wallMs = this.turnStartedAt ? Date.now() - this.turnStartedAt : 0;
    const apiDurationMs = wallMs > 0 ? Math.max(0, wallMs - this.turnBusyMs) : undefined;
    this.interactions.settleOpenQuestions('turn-end', { turnId: promptTurnId });
    this.host.turnSettlement.submit({
      kind: 'turn.settlement',
      op: 'turn-finished',
      turnId: promptTurnId,
      stopReason: blockedAbort ? 'error' : status === 'completed' ? 'end_turn' : status,
      usage: this.subagents.mergeSubagentUsage(usage, promptTurnId),
      durationMs: this.turnDurationMs(durationMs),
      ...(apiDurationMs !== undefined && apiDurationMs > 0 ? { apiDurationMs } : {}),
      backgroundPending: this.subagents.hasPendingBackground(),
      emitIdle: false,
    });
  }

  private onErrorNotification(n: Extract<CodexDecodedNotification, { kind: 'error' }>): void {
    const summary = n.message.trim();
    const decision = evaluateBlockedEngineRetry({
      message: summary,
      code: n.code,
      rateLimitPolicy: this.host.getRateLimitPolicy?.(),
    });
    if (n.willRetry && !decision.blocked) {
      const noticeText = `${L('Codex 自动重试中：', 'Codex is retrying: ')}${summary}`;
      log.info('engine.codex', 'engine warning surfaced', { method: 'retrying', chars: summary.length });
      this.retry.submit({
        kind: 'retry.signal',
        phase: 'scheduled',
        turnId: n.turnId,
        retryId: `codex-retrying:${n.turnId}:${summary}`,
        noticeKey: `retrying:${summary}`,
        noticeTurnId: -1,
        noticeText,
        message: summary,
        source: 'provider',
      });
      return;
    }
    if (n.willRetry && decision.blocked) {
      this.blockedRetries.intercept(n.turnId, {
        escalateAfterAsyncConfirm: true,
        emitError: () => {
          this.host.kernel.applyIntent({
            kind: 'error',
            turnId: n.turnId,
            source: 'provider',
            message: n.message,
            ...(n.code ? { code: n.code } : {}),
            ...(decision.status !== undefined ? { status: decision.status } : {}),
            transient: false,
          });
        },
        runCancel: this.host.abortBlockedRetry
          ? (_attempt, meta) => this.host.abortBlockedRetry?.(n.turnId, meta)
          : undefined,
        onCancelError: (err, attempt) => {
          log.warn('engine.codex', 'abortBlockedRetry failed', {
            turnId: n.turnId,
            attempt,
            error: err instanceof Error ? err.message : String(err),
          });
        },
      });
      return;
    }
    this.host.kernel.applyIntent({
      kind: 'error',
      turnId: n.turnId,
      source: 'provider',
      message: n.message,
      ...(n.code ? { code: n.code } : {}),
      ...(decision.blocked || INCOMPLETE_RESPONSE_RE.test(n.message) || n.code === MODEL_NOT_FOUND_ERROR_INFO
        ? { transient: false }
        : {}),
    });
  }

  private reconcileModel(model: string): void {
    const cur = this.host.getModelId();
    if (model && model !== cur) {
      log.info('engine.codex', 'thread model reconciled from settings frame', { from: cur, to: model });
      this.host.setModelId(model);
      this.host.emitModels();
    }
  }

  private onDecodedItem(
    item: CodexDecodedItem | undefined,
    turnId: number,
    phase: 'started' | 'completed',
  ): void {
    if (!item) return;
    const started = phase === 'started';
    switch (item.kind) {
      case 'tool': {
        if (item.trackBusy) {
          const busyKey = `tool:${item.id}`;
          if (started) this.busyAdd(busyKey, turnId);
          else this.busyRemove(busyKey);
        }
        if (item.holdTool) {
          if (started) this.host.holdTool(item.id);
          else this.host.releaseTool(item.id);
        }
        const { kind: _kind, ...upsertFrame } = item.frame;
        this.toolCards.emitUpsert(upsertFrame);
        return;
      }
      case 'userMessage': {
        // 只认当前活跃 codex turn 内的 userMessage 回显；turn.completed 之后
        // 迟到的 pending input 不是本回合 steer 的确认（旧 Set 清账的等价闸门）。
        if (!item.clientId || !this.host.getActiveCodexTurnId()) return;
        this.host.steerKernel.confirm(item.clientId);
        return;
      }
      case 'collabToolCall': {
        const busyKey = `tool:${item.id}`;
        if (started) this.busyAdd(busyKey, turnId);
        else this.busyRemove(busyKey);
        this.subagents.handleCollabToolCall(item);
        return;
      }
      case 'subAgentActivity':
        this.subagents.handleSubAgentActivity(item, turnId);
        return;
      case 'contextCompaction':
        this.onContextCompactionItem(item.id, item.completed, turnId);
        return;
      case 'plan':
        if (item.text.trim()) this.host.emitPlanDocument(turnId, item.text);
        return;
      case 'ignored':
      case 'unknown':
        return;
    }
  }

  private onContextCompactionItem(id: string, completed: boolean, turnId: number): void {
    const compactTurnId =
      this.host.turnSettlement.isSpontaneous() && this.backgroundLocalTurnId ? this.backgroundLocalTurnId : turnId;
    for (const bgEntry of this.bgTurns.values()) {
      if (bgEntry.localTurn === compactTurnId) bgEntry.isCompact = true;
    }
    if (this.host.turnSettlement.isSpontaneous() && !this.backgroundIsCompact) {
      this.backgroundIsCompact = true;
    }
    if (!completed) {
      if (!this.backgroundIsCompact || this.compactBeforeUsed == null || this.compaction.activeCard != null) {
        this.compactBeforeUsed = this.lastContextUsed || undefined;
      }
      this.compaction.submit({
        kind: 'compaction.signal',
        phase: 'started',
        cardId: id,
        compactionId: id,
        turnId: compactTurnId,
        isAuto: false,
        ...(this.compactBeforeUsed !== undefined ? { tokensBefore: this.compactBeforeUsed } : {}),
      });
      return;
    }
    this.compaction.submit({
      kind: 'compaction.signal',
      phase: 'completed',
      cardId: id,
      compactionId: id,
      turnId: compactTurnId,
      isAuto: false,
      ...(this.compactBeforeUsed !== undefined ? { tokensBefore: this.compactBeforeUsed } : {}),
    });
  }

  private settleCompactCardFallback(status: string, turnId: number): void {
    const activeCard = this.compaction.activeCard;
    if (!activeCard) {
      if (!this.compaction.currentState.pendingMetricEnrich) {
        this.compactBeforeUsed = undefined;
      }
      return;
    }
    if (activeCard.turnId !== turnId) return;
    const turnStatus: 'completed' | 'failed' | 'interrupted' =
      status === 'failed' ? 'failed' : status === 'completed' ? 'completed' : 'interrupted';
    if (turnStatus === 'completed') {
      log.warn('engine.codex', 'compaction card settled without completion frame', {
        turnId,
        cardId: activeCard.cardId,
      });
    }
    this.compaction.submit({
      kind: 'compaction.control',
      op: 'turn-ended',
      turnId,
      turnStatus,
    });
    if (turnStatus !== 'completed') {
      this.compactBeforeUsed = undefined;
    }
  }

  private turnDurationMs(engineMs?: number): number | undefined {
    if (engineMs && engineMs > 0) return engineMs;
    return this.turnStartedAt ? Date.now() - this.turnStartedAt : undefined;
  }
}
