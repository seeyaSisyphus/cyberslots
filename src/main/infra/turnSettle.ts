/**
 * turnSettle — 引擎「回合真正交卷」的共享判定器。
 *
 * 将 RaceManager 原有 `onTurnEnded` 中的通用机制抽到 engine 层（无赛马业务概念），
 * 供 RaceManager 与 XAgent 等多个自动化编排方共同复用：
 *   1. 多内部回合静默防抖（settleMs）；
 *   2. `--resume` 重放空转帧识别（`isNoOpTurnEnd` + `verifyMs` 延长静默窗）；
 *   3. `turn.started` 到达即撤回待定交卷并推进 recoveryToken；
 *   4. `awaiting` / 运行中忙等轮询与绝对上限（`busyMaxWaitMs`）；
 *   5. 后台挂起 wait-for-drain（`backgroundPending` + `background.status` 超时 + `bgDrainMaxWaitMs` 兜底）；
 *   6. 账号切换恢复（`pendingAccountRecovery` Promise 监听，切号成功后取消旧异常交卷）；
 *   7. 会话销毁终态（`session.status = closed, detail = 'destroyed'`）立即按 `'cancelled'` 收束；
 *   8. 跨内部回合累计 `UsageInfo`、末回合 `contextUsed` 与末回合 `resolvedModel`。
 */

import type { EngineEvent, UsageInfo, UsageModelSegment } from '@shared/types';
import { readEventProducerEpoch } from '../engine/session/commandCausality';
import type { TurnSettlementKernelProfile } from '../engine/ir/protocolProfile';
import {
  computeSettleQuietDelayMs,
  isNoOpTurnEndSignal,
} from '../engine/ir/turnSettlementKernel';
import { log } from '../log/logger';
export const BG_DRAIN_MAX_WAIT_MS = 15 * 60_000;
export const SETTLE_VERIFY_MS = 45_000;
export const SETTLE_BUSY_MAX_WAIT_MS = 15 * 60_000;
export const SETTLE_RUNNING_MAX_WAIT_MS = 3 * 60 * 60_000;
export const DEFAULT_SETTLE_QUIET_MS = 2_000;

const DEFAULT_SETTLE_PROFILE: Pick<
  TurnSettlementKernelProfile,
  'quietWindowMs' | 'noOpVerifyMs' | 'supportsNoOpReplayGuard'
> = {
  quietWindowMs: DEFAULT_SETTLE_QUIET_MS,
  noOpVerifyMs: SETTLE_VERIFY_MS,
  supportsNoOpReplayGuard: true,
};

/**
 * 「空转终态」判据：委托共享 `isNoOpTurnEndSignal`（缺省启用 no-op replay guard）。
 */
export function isNoOpTurnEnd(usage: UsageInfo | undefined, durationMs: number | undefined): boolean {
  return isNoOpTurnEndSignal(usage, durationMs, DEFAULT_SETTLE_PROFILE);
}
export interface TurnSettleResult {
  stopReason: string;
  usage: UsageInfo;
  quotaExhausted?: boolean;
  contextUsed?: number;
  resolvedModel?: string;
  genMs?: number;
  rateMs?: number;
  rateOutput?: number;
}

export interface TurnSettleOptions {
  sessionId: string;
  subscribe: (sessionId: string, fn: (event: EngineEvent) => void) => () => void;
  automatedPromptBlockingStatus: (sessionId: string) => string | null | undefined;
  pendingAccountRecovery?: (sessionId: string) => Promise<'resumed' | 'cancelled' | 'failed'> | undefined;
  /** Normal quiet window after `turn.ended` (default `DEFAULT_SETTLE_QUIET_MS`). */
  settleMs?: number;
  /** Extended quiet window for no-op / replay `turn.ended` frames (default `SETTLE_VERIFY_MS`). */
  verifyMs?: number;
  /** Cap for retrying while non-running `automatedPromptBlockingStatus` (e.g. awaiting) remains active (default `SETTLE_BUSY_MAX_WAIT_MS`). */
  busyMaxWaitMs?: number;
  /** Hard safety cap if `automatedPromptBlockingStatus` stays `running`/`starting` forever after turn.ended (default `SETTLE_RUNNING_MAX_WAIT_MS`). */
  runningMaxWaitMs?: number;
  /** Cap for waiting on `backgroundPending: true` drain (default `BG_DRAIN_MAX_WAIT_MS`). */
  bgDrainMaxWaitMs?: number;
  /** Optional probe returning true while blocking engine background work or continuation remains active. */
  isBackgroundActive?: (sessionId: string) => boolean;
  /** Logger scope label (e.g. `'race'`, `'xagent'`, `'session'`). */
  logScope?: string;
  /** Optional external bg-drain ledger hooks (e.g. RaceManager tracks `RaceGroup.bgDrainSessions`). */
  onMarkBgDrain?: (sessionId: string, onTimeout: () => void, onCancel?: () => void) => void;
  onUnmarkBgDrain?: (sessionId: string) => boolean;
  /** Optional commandId filter to correlate turn.started/turn.ended with a specific dispatched prompt. */
  expectedCommandId?: string;
  /** Resolves commandId owning a given engine turnId (SessionManager.commandIdForTurn). */
  commandIdForTurn?: (turnId: number, producerEpoch?: number) => string | undefined;
  /** Optional K2 TurnSettlement profile supplying quietWindowMs / noOpVerifyMs / supportsNoOpReplayGuard. */
  profile?: Pick<TurnSettlementKernelProfile, 'quietWindowMs' | 'noOpVerifyMs' | 'supportsNoOpReplayGuard'>;
  /** Optional clock injection for deterministic testing. */
  now?: () => number;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
  clock?: {
    now(): number;
    setTimeout?: typeof setTimeout;
    clearTimeout?: typeof clearTimeout;
  };
  onSettled: (result: TurnSettleResult) => void;
}

/**
 * 订阅指定会话的事件流，在回合满足「真正交卷」条件时调用 `onSettled`，并返回退订清理函数。
 */
export function settleEngineTurn(opts: TurnSettleOptions): () => void {
  const { sessionId } = opts;
  const settleProfile = opts.profile ?? DEFAULT_SETTLE_PROFILE;
  const settleMs = opts.settleMs ?? settleProfile.quietWindowMs;
  const verifyMs = opts.verifyMs ?? settleProfile.noOpVerifyMs;
  const now = opts.now ?? (opts.clock ? () => opts.clock!.now() : () => Date.now());
  const scheduleTimeout = opts.setTimeout ?? opts.clock?.setTimeout ?? setTimeout;
  const cancelTimeout = opts.clearTimeout ?? opts.clock?.clearTimeout ?? clearTimeout;
  const busyMaxWaitMs = opts.busyMaxWaitMs ?? SETTLE_BUSY_MAX_WAIT_MS;
  const runningMaxWaitMs =
    opts.runningMaxWaitMs ?? (opts.busyMaxWaitMs !== undefined ? opts.busyMaxWaitMs * 8 : SETTLE_RUNNING_MAX_WAIT_MS);
  const bgDrainMaxWaitMs = opts.bgDrainMaxWaitMs ?? BG_DRAIN_MAX_WAIT_MS;
  const scope = opts.logScope ?? 'session';
  let settle: NodeJS.Timeout | undefined;
  let internalBgTimer: NodeJS.Timeout | undefined;
  let internalBgActive = false;

  const acc: UsageInfo = { inputTokens: 0, outputTokens: 0 };
  let lastContextUsed: number | undefined;
  let lastResolvedModel: string | undefined;
  let sawExplicitApiCalls = false;
  let explicitApiCalls = 0;
  let implicitCallTurns = 0;
  let totalRateMs = 0;
  let totalRateOutput = 0;
  let sawExplicitByModel = false;
  let invalidByModel = false;
  const byModelMap = new Map<string, UsageModelSegment>();
  const pendingPlainTurns: UsageModelSegment[] = [];

  const positive = (v: number | undefined): number =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;

  const addModelSegment = (seg: UsageModelSegment): void => {
    const model = seg.model.trim();
    if (!model) return;
    const key = model.toLowerCase();
    const prev = byModelMap.get(key);
    if (!prev) {
      byModelMap.set(key, {
        model,
        inputTokens: seg.inputTokens,
        outputTokens: seg.outputTokens,
        ...(seg.cachedInputTokens != null ? { cachedInputTokens: seg.cachedInputTokens } : {}),
        ...(seg.calls != null ? { calls: seg.calls } : {}),
      });
      return;
    }
    prev.inputTokens += seg.inputTokens;
    prev.outputTokens += seg.outputTokens;
    if (seg.cachedInputTokens != null) {
      prev.cachedInputTokens = (prev.cachedInputTokens ?? 0) + seg.cachedInputTokens;
    }
    if (seg.calls != null) {
      prev.calls = (prev.calls ?? 0) + seg.calls;
    }
  };

  const fold = (
    usage?: UsageInfo,
    turnModel?: string,
    turnMeta?: { apiDurationMs?: number; subagentDurationMs?: number },
  ): void => {
    const hasTurnMetaTiming =
      positive(turnMeta?.apiDurationMs) > 0 || positive(turnMeta?.subagentDurationMs) > 0;
    if (!usage && !hasTurnMetaTiming) return;
    const input = usage?.inputTokens ?? 0;
    const output = usage?.outputTokens ?? 0;
    const cached = usage?.cachedInputTokens ?? 0;
    const tokens = input + output + cached;
    acc.inputTokens = (acc.inputTokens ?? 0) + input;
    acc.outputTokens = (acc.outputTokens ?? 0) + output;
    acc.cachedInputTokens = (acc.cachedInputTokens ?? 0) + cached;
    if (usage?.contextUsed != null) lastContextUsed = usage.contextUsed;
    if (usage?.approx) acc.approx = true;

    const mainMs = positive(usage?.mainGenMs) || positive(turnMeta?.apiDurationMs);
    const subMs = positive(usage?.subagentGenMs) || positive(turnMeta?.subagentDurationMs);
    const turnGenMs = Math.max(positive(usage?.genMs), mainMs + subMs);
    if (mainMs > 0) acc.mainGenMs = (acc.mainGenMs ?? 0) + mainMs;
    if (subMs > 0) acc.subagentGenMs = (acc.subagentGenMs ?? 0) + subMs;
    if (turnGenMs > 0) acc.genMs = (acc.genMs ?? 0) + turnGenMs;

    const untimedSub = positive(usage?.untimedSubagentOutputTokens);
    const mainTimedByTurnEvent = usage?.mainGenMs === undefined && positive(turnMeta?.apiDurationMs) > 0;
    const explicitUntimed =
      turnGenMs <= 0 ? output : mainTimedByTurnEvent ? untimedSub : positive(usage?.untimedOutputTokens);
    if (explicitUntimed > 0) acc.untimedOutputTokens = (acc.untimedOutputTokens ?? 0) + explicitUntimed;
    if (untimedSub > 0) acc.untimedSubagentOutputTokens = (acc.untimedSubagentOutputTokens ?? 0) + untimedSub;
    if (turnGenMs > 0 && output > 0) {
      const timedOut = Math.max(0, output - explicitUntimed);
      if (timedOut > 0) {
        totalRateMs += turnGenMs;
        totalRateOutput += timedOut;
      }
    }

    if (!usage) return;

    if (typeof usage.apiCalls === 'number' && Number.isFinite(usage.apiCalls)) {
      sawExplicitApiCalls = true;
      explicitApiCalls += Math.max(0, usage.apiCalls);
    } else if (tokens > 0) {
      implicitCallTurns += 1;
    }
    if (sawExplicitApiCalls) {
      acc.apiCalls = explicitApiCalls + implicitCallTurns;
      if (implicitCallTurns > 0) acc.apiCallsEstimated = true;
    }
    if (usage.apiCallsEstimated || (usage.approx && usage.apiCalls != null)) {
      acc.apiCallsEstimated = true;
    }

    if (usage.byModel?.length) {
      if (!sawExplicitByModel) {
        sawExplicitByModel = true;
        for (const p of pendingPlainTurns) addModelSegment(p);
        pendingPlainTurns.length = 0;
      }
      let turnSegIn = 0;
      let turnSegOut = 0;
      let turnSegCached = 0;
      let turnSegCalls = 0;
      for (const seg of usage.byModel) {
        if (!seg.model.trim()) continue;
        addModelSegment(seg);
        turnSegIn += seg.inputTokens;
        turnSegOut += seg.outputTokens;
        turnSegCached += seg.cachedInputTokens ?? 0;
        turnSegCalls += seg.calls ?? 0;
      }
      if (turnSegIn > input || turnSegOut > output || turnSegCached > cached) {
        invalidByModel = true;
      } else if (turnModel) {
        // 本回合有明确模型归属且存在主代理残差（ΣbyModel < 回合总量，契约 216）：
        // 立刻落进该回合自己的 turnModel 桶，避免跨内部回合切模型时残差被归错到末回合模型。
        const ri = input - turnSegIn;
        const ro = output - turnSegOut;
        const rc = cached - turnSegCached;
        const restCalls =
          typeof usage.apiCalls === 'number' && Number.isFinite(usage.apiCalls)
            ? Math.max(0, Math.max(0, usage.apiCalls) - turnSegCalls)
            : 0;
        if (ri > 0 || ro > 0 || rc > 0 || restCalls > 0) {
          addModelSegment({
            model: turnModel,
            inputTokens: ri,
            outputTokens: ro,
            ...(rc > 0 ? { cachedInputTokens: rc } : {}),
            ...(restCalls > 0 ? { calls: restCalls } : {}),
          });
        }
      }
    } else if (tokens > 0 && turnModel) {
      const turnSeg = {
        model: turnModel,
        inputTokens: input,
        outputTokens: output,
        ...(cached > 0 ? { cachedInputTokens: cached } : {}),
        ...(typeof usage.apiCalls === 'number' ? { calls: usage.apiCalls } : { calls: 1 }),
      };
      if (sawExplicitByModel) addModelSegment(turnSeg);
      else pendingPlainTurns.push(turnSeg);
    }
  };

  let active = true;
  let recoveryToken = 0;
  let bgPending = false;
  let bgDrainTimedOut = false;
  let bgToken = 0;

  const clearSettle = (): void => {
    if (settle) cancelTimeout(settle);
    settle = undefined;
  };

  const finish = (stopReason: string, quotaExhausted?: boolean): void => {
    if (!active) return;
    active = false;
    clearSettle();
    unmarkBgDrain();
    let finalUsage: UsageInfo = acc;
    if (!invalidByModel && byModelMap.size > 0) {
      const segs = [...byModelMap.values()];
      let segIn = 0;
      let segOut = 0;
      let segCached = 0;
      for (const s of segs) {
        segIn += s.inputTokens;
        segOut += s.outputTokens;
        segCached += s.cachedInputTokens ?? 0;
      }
      // 允许合法残差（ΣbyModel <= 总量，契约 216：Kimi/Codex/OpenCode/DSH 主代理用量
      // 留在残差由下游 computeRowSegments 归回主模型）；只拦截溢出越界（ΣbyModel > 总量）。
      if (
        segIn <= (acc.inputTokens ?? 0) &&
        segOut <= (acc.outputTokens ?? 0) &&
        segCached <= (acc.cachedInputTokens ?? 0)
      ) {
        finalUsage = { ...acc, byModel: segs };
      }
    }
    const accGenMs = positive(acc.genMs);
    opts.onSettled({
      stopReason,
      usage: finalUsage,
      quotaExhausted,
      contextUsed: lastContextUsed,
      resolvedModel: lastResolvedModel,
      ...(accGenMs > 0 ? { genMs: accGenMs } : {}),
      ...(totalRateMs > 0 ? { rateMs: totalRateMs } : {}),
      ...(totalRateOutput > 0 ? { rateOutput: totalRateOutput } : {}),
    });
  };

  const unmarkBgDrain = (): boolean => {
    bgPending = false;
    bgDrainTimedOut = false;
    bgToken += 1;
    if (opts.onUnmarkBgDrain) return opts.onUnmarkBgDrain(sessionId);
    if (!internalBgActive) return false;
    internalBgActive = false;
    if (internalBgTimer) cancelTimeout(internalBgTimer);
    internalBgTimer = undefined;
    return true;
  };

  const markBgDrain = (onTimeout: () => void): void => {
    if (bgPending) return;
    bgPending = true;
    bgDrainTimedOut = false;
    const token = ++bgToken;
    const handleTimeout = () => {
      if (!active || token !== bgToken) return;
      bgPending = false;
      bgDrainTimedOut = true;
      onTimeout();
    };
    const handleCancel = () => {
      if (!active || token !== bgToken) return;
      finish('cancelled');
    };
    if (opts.onMarkBgDrain) {
      opts.onMarkBgDrain(sessionId, handleTimeout, handleCancel);
      return;
    }
    if (internalBgActive) return;
    internalBgActive = true;
    internalBgTimer = scheduleTimeout(() => {
      internalBgActive = false;
      internalBgTimer = undefined;
      handleTimeout();
    }, bgDrainMaxWaitMs);
    log.info(scope, 'turn withheld pending background drain', { sessionId });
  };

  const watchRecovery = (pending: Promise<'resumed' | 'cancelled' | 'failed'>, quotaExhausted?: boolean): void => {
    const token = ++recoveryToken;
    void pending.then((outcome) => {
      if (!active || token !== recoveryToken) return;
      if (outcome === 'resumed') {
        const next = opts.pendingAccountRecovery?.(sessionId);
        if (next && next !== pending) watchRecovery(next, quotaExhausted);
        return;
      }
      finish(outcome === 'cancelled' ? 'cancelled' : 'error', outcome === 'cancelled' ? undefined : quotaExhausted);
    });
  };

  const settleAfter = (ms: number): void => {
    clearSettle();
    let awaitingSince = 0;
    let runningSince = 0;
    const attempt = (delay: number): void => {
      settle = scheduleTimeout(() => {
        settle = undefined;
        if (!active) return;
        const blocking = opts.automatedPromptBlockingStatus(sessionId);
        if (!blocking) {
          if (bgDrainTimedOut && opts.isBackgroundActive?.(sessionId)) {
            log.warn(scope, 'background drain remained active after settle wait; settling as interrupted', {
              sessionId,
              waitMs: bgDrainMaxWaitMs,
            });
            finish('interrupted');
            return;
          }
          finish('end_turn');
          return;
        }
        // 前台回合正在运行/启动时（TurnWatchdog 护航），绝不在静默轮询里
        // 按 busyMaxWaitMs (15m) 误结算；仅设极长安全兜底防 TurnWatchdog 撤防后彻底死锁。
        if (blocking === 'running' || blocking === 'starting') {
          awaitingSince = 0;
          if (runningSince === 0) runningSince = now();
          const runningWaited = now() - runningSince;
          if (runningWaited >= runningMaxWaitMs) {
            log.warn(scope, 'session stayed running past hard settle cap; settling as interrupted', {
              sessionId,
              waitMs: runningWaited,
              blocking,
            });
            finish('interrupted');
            return;
          }
          attempt(settleMs);
          return;
        }
        runningSince = 0;
        if (awaitingSince === 0) awaitingSince = now();
        const waited = now() - awaitingSince;
        if (waited >= busyMaxWaitMs) {
          log.warn(scope, 'session stayed busy past the cap; settling as interrupted', {
            sessionId,
            waitMs: waited,
            blocking,
          });
          finish('interrupted');
          return;
        }
        attempt(settleMs);
      }, delay);
    };
    attempt(ms);
  };

  const isForeignTurn = (event: EngineEvent, turnId: number | undefined): boolean => {
    if (!opts.expectedCommandId || turnId === undefined || !opts.commandIdForTurn) return false;
    const envelopeEpoch =
      readEventProducerEpoch(event) ??
      (event as { producerEpoch?: number }).producerEpoch;
    const owner = opts.commandIdForTurn(turnId, envelopeEpoch);
    return owner !== undefined && owner !== opts.expectedCommandId;
  };

  const off = opts.subscribe(sessionId, (event: EngineEvent) => {
    if (!active) return;
    if (event.type === 'turn.started') {
      if (isForeignTurn(event, event.turnId)) return;
      recoveryToken += 1;
      clearSettle();
      unmarkBgDrain();
      return;
    }
    if (event.type === 'background.status') {
      if (event.change === 'timeout' && event.alive === 0 && event.pending === 0 && unmarkBgDrain()) {
        log.info(scope, 'background drain timed out; settling withheld role turn', { sessionId });
        settleAfter(settleMs);
      }
      return;
    }
    if (event.type === 'session.status' && event.status === 'closed' && event.detail === 'destroyed') {
      finish('cancelled');
      return;
    }
    if (event.type !== 'turn.ended') return;
    if (isForeignTurn(event, event.turnId)) return;
    if (event.resolvedModel?.trim()) lastResolvedModel = event.resolvedModel;
    fold(event.usage, event.resolvedModel?.trim() || lastResolvedModel, {
      apiDurationMs: event.apiDurationMs,
      subagentDurationMs: event.subagentDurationMs,
    });
    const reason = event.stopReason;
    if (reason === 'error' || reason === 'cancelled' || reason === 'interrupted') {
      clearSettle();
      unmarkBgDrain();
      const recovery = reason === 'error' ? opts.pendingAccountRecovery?.(sessionId) : undefined;
      if (recovery) {
        watchRecovery(recovery, event.quotaExhausted);
        return;
      }
      finish(reason, event.quotaExhausted);
      return;
    }
    if (event.backgroundPending === true) {
      clearSettle();
      markBgDrain(() => {
        if (!active) return;
        const blocking = opts.automatedPromptBlockingStatus(sessionId);
        if (!blocking && opts.isBackgroundActive?.(sessionId)) {
          log.warn(scope, 'background drain wait exceeded while background work still active; settling as interrupted', {
            sessionId,
            waitMs: bgDrainMaxWaitMs,
          });
          finish('interrupted');
          return;
        }
        log.warn(scope, 'background drain wait exceeded; settling withheld role turn with current transcript', {
          sessionId,
          waitMs: bgDrainMaxWaitMs,
        });
        clearSettle();
        settleAfter(settleMs);
      });
      return;
    }
    if (unmarkBgDrain()) {
      log.info(scope, 'background drained; settling withheld role turn', { sessionId, stopReason: reason });
    }
    const delay = computeSettleQuietDelayMs(event.usage, event.durationMs, settleProfile, {
      settleMs,
      verifyMs,
    });
    if (isNoOpTurnEndSignal(event.usage, event.durationMs, settleProfile)) {
      log.info(scope, 'no-op turn end (likely stale resume replay); extending settle window', {
        sessionId,
        stopReason: reason,
        durationMs: event.durationMs,
      });
    }
    settleAfter(delay);
  });

  return () => {
    active = false;
    clearSettle();
    unmarkBgDrain();
    off();
  };
}
