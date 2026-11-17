/**
 * claudeResultRouter — Claude Code `result` 帧处理、多源 token/modelUsage 归一化、
 * 迟到内部命令与 `/clear` 旧帧吞帧，以及回合终态收口（`finishTurn`）。
 */

import type { UsageInfo } from '@shared/types';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { compatAudit } from '../compatAudit';
import { classifyInboundFrame, reportProtocolIssues, type TurnLifecycleKernel } from '../ir';
import type { ToolCardController } from '../lifecycle/toolCardController';
import { approxUsage, isZeroBreakdown, type UsageBreakdown } from '../turnUsage';
import type { ClaudeControlPlane } from './claudeControlPlane';
import type { ClaudeGoalRuntime } from './claudeGoalRuntime';
import type { ClaudeMessageRouter } from './claudeMessageRouter';
import type { ClaudeSubagents } from './claudeSubagents';
import type { ClaudeSystemRouter } from './claudeSystemRouter';
import { classifyResultError, num, str } from './claudeWire';
import { CLAUDE_TERMINAL_REASON_CATALOG } from './dialect';
import type { ClaudeWorkflows } from './claudeWorkflows';
import { claudeModelWindows } from './modelWindows';
import { resolveClaudeActualModelId, resolveClaudeCustomModelId } from './resolveClaude';
import {
  absorbResultDelta,
  callMatchKey,
  collectUsageEntries,
  computeTurnUsage,
  mergeWindowUsage,
  type ModelUsageMap,
  readModelBreakdown,
} from './resultUsage';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

function asModelUsageMap(value: unknown): ModelUsageMap {
  return value && typeof value === 'object' ? (value as ModelUsageMap) : {};
}

export interface ClaudeResultRouterHost {
  readonly kernel: Pick<TurnLifecycleKernel, 'ingest' | 'setStatus' | 'emitTurnEnded'>;
  readonly toolCards: ToolCardController;
  readonly subagents: ClaudeSubagents;
  readonly workflows: ClaudeWorkflows;
  readonly controlPlane: ClaudeControlPlane;
  readonly goalRuntime: ClaudeGoalRuntime;
  readonly messageRouter: ClaudeMessageRouter;
  readonly systemRouter: ClaudeSystemRouter;
  captureSession: (rawId: unknown) => void;
  getResetPendingOldSessionId: () => string | undefined;
  getModelId: () => string;
  getResolvedModel: () => string | undefined;
  getTurnId: () => number;
  isDisposed: () => boolean;
  isPromptActive: () => boolean;
  hasTurnDone: () => boolean;
  completeTurnDone: () => void;
  clearTurnTimersOnFinish: () => void;
  emitUsageUpdate: (used: number, size: number, costUsd?: number) => void;
}

export class ClaudeResultRouter {
  readonly lastModelUsage = new Map<string, UsageBreakdown>();
  resumeBaselineConsumed: boolean;
  deltaEmptyUsageAudited = false;
  readonly apiCallsReportedByModel = new Map<string, number>();

  constructor(
    private readonly host: ClaudeResultRouterHost,
    initialResumeBaselineConsumed: boolean,
  ) {
    this.resumeBaselineConsumed = initialResumeBaselineConsumed;
  }

  /** 内部命令回执的 `modelUsage` 只种差分基线、不产生任何回合账。 */
  seedModelUsageBaseline(ev: Record<string, unknown>): void {
    const modelUsage = asModelUsageMap(ev.modelUsage);
    let seeded = false;
    for (const [id, mu] of Object.entries(modelUsage)) {
      this.lastModelUsage.set(id, readModelBreakdown(mu));
      seeded = true;
    }
    if (seeded) this.resumeBaselineConsumed = true;
  }

  dispose(): void {
    this.apiCallsReportedByModel.clear();
  }

  clearReportedCallsOnConversationReset(): void {
    this.apiCallsReportedByModel.clear();
  }

  handleResult(ev: Record<string, unknown>): void {
    this.host.captureSession(ev.session_id);
    const resultSessionId = str(ev.session_id);
    const resetOld = this.host.getResetPendingOldSessionId();
    if (resultSessionId && resetOld && resultSessionId === resetOld) {
      absorbResultDelta(ev, this.host.subagents.backgroundUsage);
      this.seedModelUsageBaseline(ev);
      log.info('engine.claude', 'ignoring late result from reset conversation', { sessionId: resultSessionId });
      return;
    }
    if (this.host.goalRuntime.internalCommandDone) {
      absorbResultDelta(ev, this.host.subagents.backgroundUsage);
      this.seedModelUsageBaseline(ev);
      this.host.goalRuntime.internalCommandDone(String(ev.result ?? ''));
      return;
    }
    if (this.host.goalRuntime.isStaleInternalCommandResult(ev)) {
      this.host.goalRuntime.consumeStaleInternalResult(Date.now());
      absorbResultDelta(ev, this.host.subagents.backgroundUsage);
      this.seedModelUsageBaseline(ev);
      log.info('engine.claude', 'swallowed late internal-command result (not a real turn end)', {
        turnId: this.host.getTurnId(),
        result: String(ev.result ?? '').slice(0, 120),
      });
      return;
    }
    if (this.host.goalRuntime.goalCommandPending) this.host.goalRuntime.settleGoalCommand(true);
    const turnId = this.host.getTurnId();
    const isError = ev.is_error === true;
    const subtype = String(ev.subtype ?? '');
    const preempted = this.host.systemRouter.preemptedTurn;
    this.host.systemRouter.preemptedTurn = false;
    const terminalReason = str(ev.terminal_reason);
    if (terminalReason) {
      const reasonClass = classifyInboundFrame(CLAUDE_TERMINAL_REASON_CATALOG, terminalReason, ev);
      if (reasonClass.result.issues.length > 0) reportProtocolIssues(reasonClass.result.issues);
    }
    if (isError) {
      const msg = String(ev.result ?? ev.error ?? subtype ?? L('运行失败', 'Run failed'));
      if (subtype !== 'error_during_execution') {
        this.host.kernel.ingest({ kind: 'error', turnId, source: classifyResultError(msg), message: msg });
      }
    }
    const u = asRecord(ev.usage) ?? {};
    const resultHasUsage =
      (num(u.input_tokens) ?? 0) +
        (num(u.cache_read_input_tokens) ?? 0) +
        (num(u.cache_creation_input_tokens) ?? 0) +
        (num(u.output_tokens) ?? 0) >
      0;
    const cacheRead = num(u.cache_read_input_tokens) ?? 0;
    const totalInput = (num(u.input_tokens) ?? 0) + cacheRead + (num(u.cache_creation_input_tokens) ?? 0);
    const output = num(u.output_tokens) ?? 0;
    const modelUsage = asModelUsageMap(ev.modelUsage);
    const hasUsageDelta = 'model_usage_since_last_result' in ev;
    const usageDelta = asModelUsageMap(hasUsageDelta ? ev.model_usage_since_last_result : undefined);
    const hasCumulativeModelUsage = Object.keys(modelUsage).length > 0;
    claudeModelWindows().record(modelUsage);
    if (hasUsageDelta) claudeModelWindows().record(usageDelta);

    const modelId = this.host.getModelId();
    const resolvedModel = this.host.getResolvedModel();
    const mainBases = new Set(
      [
        modelId === 'custom' ? resolveClaudeCustomModelId() : resolveClaudeActualModelId(modelId),
        resolvedModel,
      ]
        .filter((v): v is string => !!v)
        .map(callMatchKey),
    );
    const numTurns = num(ev.num_turns) || 0;
    const resumeBaselinePending = !hasUsageDelta && !this.resumeBaselineConsumed;
    const resumeInFlight = resumeBaselinePending ? this.host.subagents.turnUsage.peekInFlight() : undefined;
    const deltaInFlight = hasUsageDelta ? this.host.subagents.turnUsage.peekInFlight() : undefined;
    const { entries, emptyDeltaWithUsage } = collectUsageEntries({
      modelUsage,
      usageDelta,
      hasDelta: hasUsageDelta,
      baseline: this.lastModelUsage,
      resumeBaselinePending,
      resultHasUsage,
    });
    const deltaFramesFallback = hasUsageDelta && entries.length === 0 && !!deltaInFlight && !isZeroBreakdown(deltaInFlight.total);
    if (resultHasUsage || entries.length > 0 || deltaFramesFallback) {
      this.host.subagents.turnUsage.clearInFlight();
      this.host.messageRouter.inFlightFrameIds.clear();
    }
    const missingUsageEvidence = emptyDeltaWithUsage || (hasUsageDelta && entries.length === 0 && numTurns > 0);
    if (missingUsageEvidence && !this.deltaEmptyUsageAudited) {
      this.deltaEmptyUsageAudited = true;
      compatAudit.record('claude', 'protocol-mismatch', 'usage:delta-empty-with-result-usage', {
        turnId,
        numTurns,
        modelKeys: Object.keys(modelUsage).length,
        deltaKeys: Object.keys(usageDelta).length,
      });
    }
    if (hasUsageDelta && hasCumulativeModelUsage) this.resumeBaselineConsumed = true;
    entries.sort((a, b) => {
      const am = mainBases.has(callMatchKey(a.model)) ? 0 : 1;
      const bm = mainBases.has(callMatchKey(b.model)) ? 0 : 1;
      if (am !== bm) return am - bm;
      return a.model < b.model ? -1 : a.model > b.model ? 1 : 0;
    });
    const callsDelta = new Map<string, number>();
    let callsDeltaTotal = 0;
    for (const [base, ids] of this.host.messageRouter.apiCallIdsByModel) {
      const prev = this.apiCallsReportedByModel.get(base) ?? 0;
      const delta = ids.size - prev;
      if (delta <= 0) continue;
      callsDelta.set(base, delta);
      callsDeltaTotal += delta;
      this.apiCallsReportedByModel.set(base, ids.size);
    }
    const segs: Array<{ model: string; breakdown: UsageBreakdown; calls?: number }> = [];
    const claimedCallsBase = new Set<string>();
    for (const e of entries) {
      const base = callMatchKey(e.model);
      let calls: number | undefined;
      if (!claimedCallsBase.has(base)) {
        claimedCallsBase.add(base);
        calls = callsDelta.get(base);
      }
      segs.push(calls != null ? { ...e, calls } : e);
    }
    if (callsDeltaTotal === 0 && numTurns && segs.length && segs.every((s) => s.calls == null)) {
      (segs.find((s) => mainBases.has(callMatchKey(s.model))) ?? segs[0]!).calls = numTurns;
    }
    const apiCalls = Math.max(numTurns, callsDeltaTotal);
    const windowUsage = mergeWindowUsage(modelUsage, usageDelta, hasUsageDelta);
    const { usage, reportedCw } = computeTurnUsage({
      entries,
      segs,
      apiCalls,
      numTurns,
      totalInput,
      cacheRead,
      output,
      resumeBaselinePending,
      hasCumulativeUsage: hasCumulativeModelUsage,
      resumeInFlight,
      deltaInFlight,
      hasDelta: hasUsageDelta,
      windowUsage,
      mainBases,
      mainModelFallback: resolvedModel || entries[0]?.model || modelId,
    });
    if (resumeBaselinePending && hasCumulativeModelUsage) this.resumeBaselineConsumed = true;
    if (reportedCw > 0) this.host.goalRuntime.lastContextSize = reportedCw;

    const hasMainContext = totalInput + output > 0 || this.host.goalRuntime.lastApiInputTokens > 0;
    if (hasMainContext && (typeof ev.total_cost_usd === 'number' || this.host.goalRuntime.lastContextSize > 0)) {
      this.host.emitUsageUpdate(
        this.host.goalRuntime.lastApiInputTokens > 0 ? this.host.goalRuntime.lastApiInputTokens : totalInput,
        this.host.goalRuntime.lastContextSize,
        typeof ev.total_cost_usd === 'number' ? ev.total_cost_usd : undefined,
      );
    }
    this.host.subagents.lastUsage = usage;
    if (this.host.goalRuntime.goal?.status === 'active' && (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) > 0) {
      this.host.goalRuntime.accumulateGoalTokens((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0));
    }
    const durationMs = num(ev.duration_ms);
    if (!isError && this.host.isPromptActive() && this.host.subagents.asyncTaskIds.size > 0) {
      this.host.subagents.turnHeld = true;
      this.host.subagents.accumulateHeldResult(usage, durationMs);
      return;
    }
    if (preempted) {
      log.info('engine.claude', 'turn ended after rapid-followup preemption', { turnId, terminalReason });
    }
    const aborted = terminalReason === 'aborted_streaming' || terminalReason === 'aborted_tools';
    const stopReason = preempted
      ? 'end_turn'
      : aborted
        ? 'interrupted'
        : isError
          ? subtype === 'error_during_execution'
            ? 'interrupted'
            : 'error'
          : this.host.systemRouter.compactPromptActive || this.host.goalRuntime.injectedTurnActive
            ? 'background'
            : 'end_turn';
    const merged = this.host.subagents.mergeHeldUsage(usage, durationMs);
    this.finishTurn(stopReason, undefined, merged.usage, merged.durationMs);
  }

  finishTurn(stopReason: string, startedAt?: number, usage?: UsageInfo, durationMs?: number): void {
    if (stopReason === 'interrupted' && this.host.workflows.monitorCards.size > 0) {
      this.host.workflows.cancelOpenMonitorCards((id) => this.host.subagents.cleanMonitorIds(id));
    }
    if (stopReason === 'interrupted' && this.host.subagents.hasBackgroundPending()) {
      this.host.subagents.resetBackgroundLedger('interrupted');
    }
    this.host.clearTurnTimersOnFinish();
    this.host.subagents.clearAgentSettleTimer();

    const inFlightAtFinish = this.host.subagents.turnUsage.snapshot() ?? undefined;
    this.host.subagents.turnUsage.reset();
    this.host.messageRouter.resetOnTurnFinish();
    this.apiCallsReportedByModel.clear();
    this.host.subagents.heldDurationMs = 0;
    this.host.subagents.turnHeld = false;
    this.host.controlPlane.settleOpenQuestions('turn-end');
    if (!this.host.isPromptActive() && !this.host.hasTurnDone() && !this.host.goalRuntime.injectedTurnActive) return;

    const injected = this.host.goalRuntime.injectedTurnActive;
    const compacting = this.host.systemRouter.compactPromptActive;
    this.host.goalRuntime.injectedTurnActive = false;

    if (compacting && this.host.systemRouter.compactStatusSeen && !this.host.systemRouter.compactCardSettled) {
      this.host.systemRouter.compactCardSettled = true;
      const failed = stopReason === 'error';
      this.host.toolCards.emitSingle({
        turnId: this.host.getTurnId(),
        toolCallId: this.host.goalRuntime.compactCardIdFor(),
        mode: 'patch',
        title: failed ? L('上下文压缩失败', 'Context compaction failed') : L('未发生压缩', 'No compaction happened'),
        toolKind: 'compact',
        status: failed ? 'failed' : 'canceled',
      });
    }
    const usageHasData = (x: UsageInfo | undefined): x is UsageInfo =>
      x != null && (x.inputTokens ?? 0) + (x.outputTokens ?? 0) + (x.cachedInputTokens ?? 0) > 0;
    if (stopReason === 'interrupted') this.host.controlPlane.cancelUnconsumedSteers();
    const finalUsage =
      (usageHasData(usage) ? usage : undefined) ??
      inFlightAtFinish ??
      (usageHasData(this.host.subagents.lastUsage) ? this.host.subagents.lastUsage : undefined) ??
      (this.host.messageRouter.turnOutputChars ? approxUsage(this.host.messageRouter.turnOutputChars) : undefined);
    const goal = this.host.goalRuntime.goal;
    this.host.kernel.emitTurnEnded({
      turnId: this.host.getTurnId(),
      stopReason,
      backgroundKind: compacting
        ? 'compact'
        : injected
          ? goal?.status === 'active'
            ? undefined
            : goal != null
              ? 'goal-idle'
              : 'task'
          : undefined,
      showStats: injected ? true : undefined,
      backgroundPending: this.host.subagents.hasBackgroundPending(),
      usage: finalUsage,
      durationMs: durationMs ?? (startedAt ? Date.now() - startedAt : undefined),
      resolvedModel: this.host.getResolvedModel(),
    });
    this.host.systemRouter.compactPromptActive = false;
    if (injected && !this.host.isDisposed()) this.host.kernel.setStatus('idle');
    this.host.completeTurnDone();
    this.host.goalRuntime.onTurnFinished(compacting, stopReason);
  }
}
