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

import type { EngineEvent, UsageInfo } from '@shared/types';
import { log } from '../log/logger';

export const BG_DRAIN_MAX_WAIT_MS = 15 * 60_000;
export const SETTLE_VERIFY_MS = 45_000;
export const SETTLE_BUSY_MAX_WAIT_MS = 15 * 60_000;
export const DEFAULT_SETTLE_QUIET_MS = 2_000;

/**
 * 「空转终态」判据：引擎报出的回合终态没有任何产出（例如 `--resume` 重放帧）。
 * 必须三条同时成立：
 *   1. usage 全零；
 *   2. `durationMs` 存在（缺席如 omp 后台回合不算空转）；
 *   3. `durationMs < 1_000`。
 */
export function isNoOpTurnEnd(usage: UsageInfo | undefined, durationMs: number | undefined): boolean {
  if (durationMs === undefined) return false;
  const tokens = (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0) + (usage?.cachedInputTokens ?? 0);
  return tokens === 0 && durationMs < 1_000;
}

export interface TurnSettleResult {
  stopReason: string;
  usage: UsageInfo;
  quotaExhausted?: boolean;
  contextUsed?: number;
  resolvedModel?: string;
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
  /** Cap for retrying while `automatedPromptBlockingStatus` remains non-null (default `SETTLE_BUSY_MAX_WAIT_MS`). */
  busyMaxWaitMs?: number;
  /** Cap for waiting on `backgroundPending: true` drain (default `BG_DRAIN_MAX_WAIT_MS`). */
  bgDrainMaxWaitMs?: number;
  /** Logger scope label (e.g. `'race'`, `'xagent'`, `'session'`). */
  logScope?: string;
  /** Optional external bg-drain ledger hooks (e.g. RaceManager tracks `RaceGroup.bgDrainSessions`). */
  onMarkBgDrain?: (sessionId: string, onTimeout: () => void) => void;
  onUnmarkBgDrain?: (sessionId: string) => boolean;
  /** Optional commandId filter to correlate turn.started/turn.ended with a specific dispatched prompt. */
  expectedCommandId?: string;
  /** Resolves commandId owning a given engine turnId (SessionManager.commandIdForTurn). */
  commandIdForTurn?: (turnId: number) => string | undefined;
  onSettled: (result: TurnSettleResult) => void;
}

/**
 * 订阅指定会话的事件流，在回合满足「真正交卷」条件时调用 `onSettled`，并返回退订清理函数。
 */
export function settleEngineTurn(opts: TurnSettleOptions): () => void {
  const { sessionId } = opts;
  const settleMs = opts.settleMs ?? DEFAULT_SETTLE_QUIET_MS;
  const verifyMs = opts.verifyMs ?? SETTLE_VERIFY_MS;
  const busyMaxWaitMs = opts.busyMaxWaitMs ?? SETTLE_BUSY_MAX_WAIT_MS;
  const bgDrainMaxWaitMs = opts.bgDrainMaxWaitMs ?? BG_DRAIN_MAX_WAIT_MS;
  const scope = opts.logScope ?? 'session';

  let settle: NodeJS.Timeout | undefined;
  let internalBgTimer: NodeJS.Timeout | undefined;
  let internalBgActive = false;

  const acc: UsageInfo = { inputTokens: 0, outputTokens: 0 };
  let lastContextUsed: number | undefined;
  let lastResolvedModel: string | undefined;

  const fold = (usage?: UsageInfo): void => {
    if (!usage) return;
    acc.inputTokens = (acc.inputTokens ?? 0) + (usage.inputTokens ?? 0);
    acc.outputTokens = (acc.outputTokens ?? 0) + (usage.outputTokens ?? 0);
    acc.cachedInputTokens = (acc.cachedInputTokens ?? 0) + (usage.cachedInputTokens ?? 0);
    if (usage.contextUsed != null) lastContextUsed = usage.contextUsed;
    if (usage.approx) acc.approx = true;
  };

  const markBgDrain = opts.onMarkBgDrain
    ? (onTimeout: () => void) => opts.onMarkBgDrain!(sessionId, onTimeout)
    : (onTimeout: () => void) => {
        if (internalBgActive) return;
        internalBgActive = true;
        internalBgTimer = setTimeout(() => {
          internalBgActive = false;
          internalBgTimer = undefined;
          onTimeout();
        }, bgDrainMaxWaitMs);
        log.info(scope, 'turn withheld pending background drain', { sessionId });
      };

  const unmarkBgDrain = opts.onUnmarkBgDrain
    ? () => opts.onUnmarkBgDrain!(sessionId)
    : () => {
        if (!internalBgActive) return false;
        internalBgActive = false;
        if (internalBgTimer) clearTimeout(internalBgTimer);
        internalBgTimer = undefined;
        return true;
      };

  let active = true;
  let recoveryToken = 0;

  const clearSettle = (): void => {
    if (settle) clearTimeout(settle);
    settle = undefined;
  };

  const finish = (stopReason: string, quotaExhausted?: boolean): void => {
    if (!active) return;
    active = false;
    clearSettle();
    unmarkBgDrain();
    opts.onSettled({
      stopReason,
      usage: acc,
      quotaExhausted,
      contextUsed: lastContextUsed,
      resolvedModel: lastResolvedModel,
    });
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
    let busySince = 0;
    const attempt = (delay: number): void => {
      settle = setTimeout(() => {
        settle = undefined;
        if (!active) return;
        if (!opts.automatedPromptBlockingStatus(sessionId)) {
          finish('end_turn');
          return;
        }
        if (busySince === 0) busySince = Date.now();
        const waited = Date.now() - busySince;
        if (waited >= busyMaxWaitMs) {
          log.warn(scope, 'session stayed busy past the cap; settling with current transcript', {
            sessionId,
            waitMs: waited,
          });
          finish('end_turn');
          return;
        }
        attempt(settleMs);
      }, delay);
    };
    attempt(ms);
  };

  const isForeignTurn = (turnId: number | undefined): boolean => {
    if (!opts.expectedCommandId || turnId === undefined || !opts.commandIdForTurn) return false;
    const owner = opts.commandIdForTurn(turnId);
    return owner !== undefined && owner !== opts.expectedCommandId;
  };

  const off = opts.subscribe(sessionId, (event: EngineEvent) => {
    if (!active) return;
    if (event.type === 'turn.started') {
      if (isForeignTurn(event.turnId)) return;
      recoveryToken += 1;
      clearSettle();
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
    if (isForeignTurn(event.turnId)) return;
    fold(event.usage);
    if (event.resolvedModel?.trim()) lastResolvedModel = event.resolvedModel;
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
    const noOp = isNoOpTurnEnd(event.usage, event.durationMs);
    if (noOp) {
      log.info(scope, 'no-op turn end (likely stale resume replay); extending settle window', {
        sessionId,
        stopReason: reason,
        durationMs: event.durationMs,
      });
    }
    settleAfter(noOp ? verifyMs : settleMs);
  });

  return () => {
    active = false;
    clearSettle();
    unmarkBgDrain();
    off();
  };
}
