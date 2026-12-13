/**
 * claudeResultRouter — Claude Code `result` 帧处理、多源 token/modelUsage 归一化、
 * 迟到内部命令与 `/clear` 旧帧吞帧，以及回合终态收口（`finishTurn`）。
 */

import type { UsageInfo } from '@shared/types';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { compatAudit } from '../compatAudit';
import { type TurnLifecycleKernel, type TurnSettlementController, type UsageKernelProfile } from '../ir';
import type { ToolCardController } from '../lifecycle/toolCardController';
import { approxUsage, breakdownOf, isZeroBreakdown, type CumulativeUsageSnapshot, type UsageBreakdown } from '../turnUsage';
import type { ClaudeControlPlane } from './claudeControlPlane';
import type { ClaudeGoalRuntime } from './claudeGoalRuntime';
import type { ClaudeMessageRouter } from './claudeMessageRouter';
import type { ClaudeSubagents } from './claudeSubagents';
import type { ClaudeSystemRouter } from './claudeSystemRouter';
import { classifyResultError } from './claudeWire';
import type { ClaudeDecodedResult } from './claudeWireDecoder';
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
  readModelCumulative,
} from './resultUsage';
export interface ClaudeResultRouterHost {
  readonly kernel: Pick<TurnLifecycleKernel, 'applyIntent' | 'setStatus' | 'emitTurnEnded'>;
  readonly turnSettlement?: TurnSettlementController;
  readonly usageProfile?: UsageKernelProfile;
  readonly toolCards: ToolCardController;
  readonly subagents: ClaudeSubagents;
  readonly workflows: ClaudeWorkflows;
  readonly controlPlane: ClaudeControlPlane;
  readonly goalRuntime: ClaudeGoalRuntime;
  readonly messageRouter: ClaudeMessageRouter;
  readonly systemRouter: ClaudeSystemRouter;
  captureSession: (rawId: unknown) => boolean | void;
  getResetPendingOldSessionId: () => string | undefined;
  getModelId: () => string;
  getResolvedModel: () => string | undefined;
  getTurnId: () => number;
  isDisposed: () => boolean;
  isPromptActive: () => boolean;
  hasTurnDone: () => boolean;
  completeTurnDone: () => void;
  clearTurnTimersOnFinish: () => void;
  wasTurnInterrupted?: () => boolean;
  clearTurnInterruptOrigin?: () => void;
  getActivePromptSlashCommand?: () => string | undefined;
  emitUsageUpdate: (used: number, size: number, costUsd?: number) => void;
}

export class ClaudeResultRouter {
  readonly lastModelUsage = new Map<string, CumulativeUsageSnapshot>();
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
  seedModelUsageBaseline(modelUsage: ModelUsageMap): void {
    let seeded = false;
    for (const [id, mu] of Object.entries(modelUsage)) {
      this.lastModelUsage.set(id, readModelCumulative(mu));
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

  handleResult(ev: ClaudeDecodedResult): void {
    if (this.host.captureSession(ev.sessionId) === false) return;
    const resultSessionId = ev.sessionId;
    const resetOld = this.host.getResetPendingOldSessionId();
    if (resultSessionId && resetOld && resultSessionId === resetOld) {
      absorbResultDelta(ev.hasUsageDelta ? ev.usageDelta : undefined, this.host.subagents.backgroundUsage);
      this.seedModelUsageBaseline(ev.modelUsage);
      log.info('engine.claude', 'ignoring late result from reset conversation', { sessionId: resultSessionId });
      return;
    }
    if (this.host.goalRuntime.internalCommandDone) {
      absorbResultDelta(ev.hasUsageDelta ? ev.usageDelta : undefined, this.host.subagents.backgroundUsage);
      this.seedModelUsageBaseline(ev.modelUsage);
      if (this.host.goalRuntime.matchesPendingInternalCommandResult(ev)) {
        this.host.goalRuntime.consumePendingInternalCommandResult(ev);
      } else {
        log.info('engine.claude', 'ignoring intervening result while internal command pending', {
          turnId: this.host.getTurnId(),
          localCommand: ev.localCommand ?? '',
          numTurns: ev.numTurns,
          hasUsage: ev.hasUsage,
        });
      }
      return;
    }
    if (this.host.goalRuntime.isStaleInternalCommandResult(ev, this.host.getActivePromptSlashCommand?.())) {
      this.host.goalRuntime.consumeStaleInternalResult(Date.now(), ev.localCommand);
      absorbResultDelta(ev.hasUsageDelta ? ev.usageDelta : undefined, this.host.subagents.backgroundUsage);
      this.seedModelUsageBaseline(ev.modelUsage);
      log.info('engine.claude', 'swallowed late internal-command result (not a real turn end)', {
        turnId: this.host.getTurnId(),
        localCommand: ev.localCommand ?? '',
        result: (ev.resultText ?? '').slice(0, 120),
      });
      return;
    }
    if (this.host.goalRuntime.goalCommandPending) this.host.goalRuntime.settleGoalCommand(true);
    const turnId = this.host.getTurnId();
    const blockedRetryAborted = this.host.systemRouter.consumeBlockedRetryAbort(turnId);
    const isError = ev.isError;
    const subtype = ev.subtype;
    const preempted = this.host.systemRouter.preemptedTurn;
    this.host.systemRouter.preemptedTurn = false;
    const terminalReason = ev.terminalReason;
    if (isError && !blockedRetryAborted) {
      const msg = ev.resultText ?? ev.errorText ?? (subtype || L('运行失败', 'Run failed'));
      if (subtype !== 'error_during_execution') {
        this.host.kernel.applyIntent({ kind: 'error', turnId, source: classifyResultError(msg), message: msg });
      }
    }
    const resultHasUsage = ev.hasUsage;
    const cacheRead = ev.cacheReadTokens;
    const totalInput = ev.totalInputTokens;
    const output = ev.outputTokens;
    const modelUsage = ev.modelUsage;
    const hasUsageDelta = ev.hasUsageDelta;
    const usageDelta = ev.usageDelta;
    const hasCumulativeModelUsage = Object.keys(modelUsage).length > 0;
    claudeModelWindows().record(modelUsage);
    if (hasUsageDelta) claudeModelWindows().record(usageDelta);

    const modelId = this.host.getModelId();
    const resolvedModel = this.host.getResolvedModel();
    if (modelId && resolvedModel) claudeModelWindows().recordAlias(modelId, resolvedModel);
    const mainBases = new Set(
      [
        modelId === 'custom' ? resolveClaudeCustomModelId() : resolveClaudeActualModelId(modelId),
        resolvedModel,
      ]
        .filter((v): v is string => !!v)
        .map(callMatchKey),
    );
    const numTurns = ev.numTurns;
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
      supportsNegativeResetDetection: this.host.usageProfile?.supportsNegativeResetDetection,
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
    if (hasMainContext && (ev.totalCostUsd !== undefined || this.host.goalRuntime.lastContextSize > 0)) {
      this.host.emitUsageUpdate(
        this.host.goalRuntime.lastApiInputTokens > 0 ? this.host.goalRuntime.lastApiInputTokens : totalInput,
        this.host.goalRuntime.lastContextSize,
        ev.totalCostUsd,
      );
    }
    this.host.subagents.lastUsage = usage;
    if (this.host.goalRuntime.goal?.status === 'active' && (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) > 0) {
      this.host.goalRuntime.accumulateGoalTokens((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0));
    }
    const durationMs = ev.durationMs;
    if (!isError && this.host.isPromptActive() && this.host.subagents.asyncTaskIds.size > 0) {
      this.host.subagents.turnHeld = true;
      this.host.subagents.accumulateHeldResult(usage, durationMs);
      return;
    }
    if (preempted) {
      log.info('engine.claude', 'turn ended after rapid-followup preemption', { turnId, terminalReason });
    }
    const aborted = terminalReason === 'aborted_streaming' || terminalReason === 'aborted_tools';
    const steerContinuation = this.host.controlPlane.hasConfirmedTurn(this.host.getTurnId());
    const stopReason = preempted
      ? 'end_turn'
      : blockedRetryAborted
        ? 'error'
        : aborted
          ? 'interrupted'
          : isError
            ? subtype === 'error_during_execution'
              ? 'interrupted'
              : 'error'
            : this.host.systemRouter.compactPromptActive || (this.host.goalRuntime.injectedTurnActive && !steerContinuation)
              ? 'background'
              : 'end_turn';
    const merged = this.host.subagents.mergeHeldUsage(usage, durationMs);
    this.finishTurn(stopReason, undefined, merged.usage, merged.durationMs);
  }

  finishTurn(stopReason: string, startedAt?: number, usage?: UsageInfo, durationMs?: number, emitIdle = true): void {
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
    // 回合终态：开放提问与普通权限统一在 turn.ended 前结清（正常回合末只收口提问前台卡，
    // 挂起权限卡发裸 resolved 避免 idle-with-blocking）；turnHeld 挂起路径在 result 到达时已提前 return。
    this.host.controlPlane.settleQuestionsForTurn(stopReason);
    this.host.controlPlane.settlePermissionsForTurn(stopReason);
    if (!this.host.isPromptActive() && !this.host.hasTurnDone() && !this.host.goalRuntime.injectedTurnActive) {
      const postSettle =
        (usage && (usage.inputTokens || usage.outputTokens || usage.cachedInputTokens) ? usage : undefined) ??
        inFlightAtFinish;
      if (postSettle) {
        if (postSettle.byModel?.length) {
          for (const seg of postSettle.byModel) {
            this.host.subagents.backgroundUsage.add(
              breakdownOf(seg.inputTokens, seg.cachedInputTokens ?? 0, seg.outputTokens),
              { calls: seg.calls ?? 0, model: seg.model, timing: { untimed: 'engine-no-signal' } },
            );
          }
        } else {
          this.host.subagents.backgroundUsage.add(
            breakdownOf(postSettle.inputTokens ?? 0, postSettle.cachedInputTokens ?? 0, postSettle.outputTokens ?? 0),
            { calls: postSettle.apiCalls ?? 0, timing: { untimed: 'engine-no-signal' } },
          );
        }
      }
      this.host.messageRouter.clearTurnOutputCountersOnFinish();
      return;
    }

    const injected = this.host.goalRuntime.injectedTurnActive;
    const compacting = this.host.systemRouter.compactPromptActive;
    this.host.goalRuntime.injectedTurnActive = false;

    if (compacting) {
      this.host.systemRouter.finishManualCompactTurn(stopReason, this.host.getTurnId());
    }
    // 冲刷去抖中的同步子代理收卡，并清扫本回合仍处于 in_progress 的前台工具卡（跳过后台任务/监控卡，防提前收敛）。
    this.host.subagents.flushPendingCloses();
    const turnId = this.host.getTurnId();
    const settleStatus: 'failed' | 'canceled' = stopReason === 'error' ? 'failed' : 'canceled';
    for (const card of this.host.toolCards.snapshot()) {
      if (card.terminal || card.turnId !== turnId) continue;
      if (
        card.content?.background === true ||
        this.host.subagents.bgTaskToolUses.has(card.toolCallId) ||
        this.host.subagents.bgSniffedToolUses.has(card.toolCallId) ||
        this.host.subagents.asyncTaskIds.has(card.toolCallId) ||
        this.host.workflows.monitorCards.has(card.toolCallId)
      ) {
        continue;
      }
      if (this.host.subagents.settleOpenForegroundSubagentCard(card.toolCallId, turnId, settleStatus)) {
        continue;
      }
      this.host.toolCards.emitSettle({
        turnId,
        toolCallId: card.toolCallId,
        mode: 'patch',
        status: settleStatus,
      });
    }
    const usageHasData = (x: UsageInfo | undefined): x is UsageInfo =>
      x != null && (x.inputTokens ?? 0) + (x.outputTokens ?? 0) + (x.cachedInputTokens ?? 0) > 0;
    if (stopReason === 'interrupted' || stopReason === 'error' || this.host.wasTurnInterrupted?.() === true) {
      this.host.controlPlane.cancelUnconsumedSteers();
    }
    this.host.clearTurnInterruptOrigin?.();
    const allowApprox = this.host.usageProfile?.allowApproxFallback !== false;
    const hasVisibleOutput = this.host.messageRouter.turnHasVisibleOutput;
    const turnOutputChars = this.host.messageRouter.turnOutputChars;
    this.host.messageRouter.clearTurnOutputCountersOnFinish();
    const finalUsage =
      (usageHasData(usage) ? usage : undefined) ??
      inFlightAtFinish ??
      (usageHasData(this.host.subagents.lastUsage) ? this.host.subagents.lastUsage : undefined) ??
      (allowApprox && turnOutputChars ? approxUsage(turnOutputChars) : undefined);
    const goal = this.host.goalRuntime.goal;
    const backgroundKind = compacting
      ? ('compact' as const)
      : injected && stopReason === 'background'
        ? goal?.status === 'active'
          ? undefined
          : goal != null
            ? ('goal-idle' as const)
            : ('task' as const)
        : undefined;
    // 契约 575：注入/错误回合仅在本回合确有用户可见产出时才发 showStats=true，
    // 杜绝多条 task-notification 合并排空或空错误注入回合冒出 0.01s 孤立幽灵统计行。
    const showStats = injected && !compacting && hasVisibleOutput;
    const resolvedDuration = durationMs ?? (startedAt ? Date.now() - startedAt : undefined);
    if (this.host.turnSettlement?.isTurnActive()) {
      this.host.turnSettlement.submit({
        kind: 'turn.settlement',
        op: 'turn-finished',
        turnId: this.host.getTurnId(),
        stopReason,
        ...(backgroundKind !== undefined ? { backgroundKind } : {}),
        ...(injected && !compacting && goal?.status === 'active' ? { activeGoal: true } : {}),
        showStats,
        backgroundPending: this.host.subagents.hasBackgroundPending(),
        ...(finalUsage !== undefined ? { usage: finalUsage } : {}),
        ...(resolvedDuration !== undefined ? { durationMs: resolvedDuration } : {}),
        resolvedModel: this.host.getResolvedModel(),
        emitIdle: emitIdle && !this.host.isDisposed(),
      });
    } else {
      this.host.kernel.emitTurnEnded({
        turnId: this.host.getTurnId(),
        stopReason,
        backgroundKind,
        showStats: showStats ? true : undefined,
        backgroundPending: this.host.subagents.hasBackgroundPending(),
        usage: finalUsage,
        durationMs: resolvedDuration,
        resolvedModel: this.host.getResolvedModel(),
      });
      if (emitIdle && injected && !this.host.isDisposed()) this.host.kernel.setStatus('idle');
    }
    this.host.completeTurnDone();
    this.host.goalRuntime.onTurnFinished(compacting, stopReason);
  }
}
