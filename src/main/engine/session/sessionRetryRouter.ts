/**
 * sessionRetryRouter —— 会话级自动重试状态机路由器（Scheduled / Fire / Cancel / Recover / Exhausted）。
 * 从 sessionEventRouter.ts 抽出。
 */
import { randomUUID } from 'node:crypto';

import type { HostSessionEvent } from '@shared/engineEventOwnership';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { AUTOMATED_PROMPT_BLOCKED, type AppSettings, type EngineEvent } from '@shared/types';
import { log } from '../../log/logger';
import { asCancelableEngineRetry } from '../EngineAdapter';
import { DEFAULT_RETRY_KERNEL_PROFILE, isStopReasonRetryable } from '../ir';
import { RetryChain, type RetryCancelReason, type RetryRecord } from '../lifecycle/retryChain';
import { RATE_LIMIT_INITIAL_DELAY_MS, evaluateTurnErrorRetry, turnRetryText } from '../turnRetry';
import { maybeNotify } from './sessionNotifier';
import type { EventRouterHost } from './sessionRouterTypes';
import type { LiveSession, TurnErrorEntry } from './sessionTypes';

export class SessionRetryRouter {
  constructor(private readonly host: EventRouterHost) {}

  private retryEnabledFor(s: LiveSession): boolean {
    if (!this.host.settings.get().errorRetry.enabled) return false;
    if (!sessionPolicyFor(s.meta).retryable) return false;
    if (s.meta.archived) return false;
    return true;
  }

  private emitRetryEvent(sessionId: string, event: HostSessionEvent): void {
    const meta = this.host.sessions.get(sessionId)?.meta;
    if (meta) maybeNotify(this.host, meta, event, (id) => this.turnRetryOf(id) !== undefined);
    this.host.emitLocal(sessionId, event);
    this.host.forward(sessionId, event);
  }

  /** 清掉定时器与登记态；emit=true 时同步一条 turn.retry.cancelled 给渲染层。 */
  cancelTurnRetry(sessionId: string, reason: RetryCancelReason, emit = true): void {
    const chain = this.retryChainFor(sessionId);
    if (!chain?.get()) return;
    chain.cancel(reason, { notify: emit });
    if (this.retryChainFor(sessionId) === chain) this.host.retryChains.delete(sessionId);
    if (reason !== 'closed') {
      this.host.queueCoordinator?.onRetrySettledOrDismissed(sessionId);
    }
  }

  /** 渲染层「取消自动重试」按钮：waiting 只清定时器；running 顺带中断当前重试回合。 */
  cancelAutoRetry(sessionId: string): void {
    const retry = this.turnRetryOf(sessionId);
    if (!retry) {
      const cancelableRetry = asCancelableEngineRetry(this.host.sessions.get(sessionId)?.adapter);
      if (cancelableRetry) {
        void cancelableRetry.cancelEngineRetry().catch((err) => {
          log.warn('session', 'cancel engine auto-retry failed', { sessionId }, err);
        });
      }
      return;
    }
    const interruptRunning = retry.phase === 'running';
    this.cancelTurnRetry(sessionId, 'user-cancel');
    if (interruptRunning) {
      const adapter = this.host.sessions.get(sessionId)?.adapter;
      if (adapter) {
        void adapter.cancel().catch((err) => {
          log.warn('session', 'cancel running auto-retry turn failed', { sessionId }, err);
        });
      }
    }
  }

  /** 渲染层「立即重试」按钮：waiting 期直接取消倒计时并立刻重发一次；其它相位无动作。 */
  retryAutoRetryNow(sessionId: string): boolean {
    const retry = this.turnRetryOf(sessionId);
    if (!retry || retry.phase !== 'waiting') return false;
    void this.fireTurnRetry(sessionId);
    return true;
  }

  private retrySettings(): AppSettings['errorRetry'] {
    return this.host.settings.get().errorRetry;
  }

  private takeTurnError(sessionId: string): TurnErrorEntry | undefined {
    const err = this.host.turnError.get(sessionId);
    if (err) this.host.turnError.delete(sessionId);
    return err;
  }

  retryChainFor(sessionId: string): RetryChain | undefined {
    return this.host.retryChains.get(sessionId);
  }

  turnRetryOf(sessionId: string): RetryRecord | undefined {
    return this.retryChainFor(sessionId)?.get();
  }

  ensureRetryChain(sessionId: string): RetryChain {
    const existing = this.retryChainFor(sessionId);
    if (existing) return existing;
    const chain = new RetryChain({
      now: () => Date.now(),
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      onScheduled: (record, delayMs, cause) => {
        if (cause === 'start') {
          log.info('session', 'turn retry scheduled', {
            sessionId,
            retryId: record.retryId,
            failedTurnId: record.failedTurnId,
            attempt: record.attempt,
            maxAttempts: record.maxAttempts,
            delayMs,
            message: record.message,
          });
        } else {
          log.info('session', 'turn retry scheduled after failed attempt', {
            sessionId,
            retryId: record.retryId,
            attempt: record.attempt,
            maxAttempts: record.maxAttempts,
            delayMs,
            message: record.message,
          });
        }
        this.emitRetryEvent(sessionId, {
          type: 'turn.retry.scheduled',
          turnId: record.failedTurnId,
          retryId: record.retryId,
          attempt: record.attempt,
          maxAttempts: record.maxAttempts,
          delayMs,
          nextAt: record.nextAt ?? Date.now() + delayMs,
          message: record.message,
          reason: record.reason ?? 'transient',
          canRetryNow: true,
        });
      },
      onFire: () => {
        void this.fireTurnRetry(sessionId);
      },
      onExhausted: (record, message) => {
        log.warn('session', 'turn retry exhausted', {
          sessionId,
          retryId: record.retryId,
          attempts: record.attempt,
          message,
        });
        this.emitRetryEvent(sessionId, {
          type: 'turn.retry.exhausted',
          turnId: record.failedTurnId,
          retryId: record.retryId,
          attempts: record.attempt,
          message,
        });
        this.host.commandCausality?.settleDispatched(sessionId, 'error', message);
      },
      onCancelled: (record, reason, notify) => {
        log.info('session', 'turn retry cancelled', {
          sessionId,
          retryId: record.retryId,
          reason,
          attempt: record.attempt,
        });
        if (notify) {
          this.emitRetryEvent(sessionId, {
            type: 'turn.retry.cancelled',
            turnId: record.failedTurnId,
            retryId: record.retryId,
          });
        }
        if (reason === 'user-cancel') {
          this.host.commandCausality?.settleDispatched(sessionId, 'cancelled');
        }
      },
      onRecovered: (record) => {
        log.info('session', 'turn retry recovered', {
          sessionId,
          retryId: record.retryId,
          attempts: record.attempt,
        });
        this.emitRetryEvent(sessionId, {
          type: 'turn.retry.recovered',
          turnId: record.failedTurnId,
          retryId: record.retryId,
          attempts: record.attempt,
        });
      },
    });
    this.host.retryChains.set(sessionId, chain);
    return chain;
  }

  private startTurnRetry(sessionId: string, failedTurnId: number, error: TurnErrorEntry): void {
    if (this.host.isShuttingDown()) return;
    const live = this.host.sessions.get(sessionId);
    if (!live || live.closedByUser) return;
    const cfg = this.retrySettings();
    const unattendedAuto = this.host.unattendedAutoForAccountRecovery(sessionId);
    this.ensureRetryChain(sessionId).start({
      retryId: randomUUID(),
      failedTurnId,
      maxAttempts: Math.max(1, Math.min(cfg.maxAttempts, error.retryMaxAttempts ?? cfg.maxAttempts)),
      message: error.message,
      ...(error.retryText ? { retryText: error.retryText } : {}),
      ...(error.retryDisplayText ? { retryDisplayText: error.retryDisplayText } : {}),
      ...(error.retryDelayMs !== undefined ? { baseDelayMs: error.retryDelayMs } : {}),
      ...(error.explicitRetryDelayMs !== undefined ? { explicitDelayMs: error.explicitRetryDelayMs } : {}),
      ...(error.retryReason !== undefined ? { reason: error.retryReason } : {}),
      ...(unattendedAuto ? { unattendedAuto: true } : {}),
      config: cfg,
    });
  }

  private retryAttemptFailed(
    sessionId: string,
    error: {
      source: 'client' | 'engine' | 'provider';
      message: string;
      quotaExhausted?: boolean;
      retryText?: string;
      retryDisplayText?: string;
      retryMaxAttempts?: number;
      retryDelayMs?: number;
      explicitRetryDelayMs?: number;
      retryReason?: 'rate-limit' | 'transient';
    },
    retryable: boolean,
  ): void {
    const chain = this.retryChainFor(sessionId);
    if (!chain?.get()) return;
    const outcome = chain.fail({
      message: error.message,
      retryable,
      ...(error.retryText !== undefined ? { retryText: error.retryText } : {}),
      ...(error.retryDisplayText !== undefined ? { retryDisplayText: error.retryDisplayText } : {}),
      ...(error.retryMaxAttempts !== undefined ? { retryMaxAttempts: error.retryMaxAttempts } : {}),
      ...(error.retryDelayMs !== undefined ? { retryDelayMs: error.retryDelayMs } : {}),
      ...(error.explicitRetryDelayMs !== undefined ? { explicitDelayMs: error.explicitRetryDelayMs } : {}),
      ...(error.retryReason !== undefined ? { reason: error.retryReason } : {}),
      config: this.retrySettings(),
    });
    if (outcome === 'exhausted' && this.retryChainFor(sessionId) === chain) {
      this.host.retryChains.delete(sessionId);
    }
  }

  async fireTurnRetry(sessionId: string): Promise<void> {
    if (this.host.isShuttingDown()) return;
    const chain = this.retryChainFor(sessionId);
    const retry = chain?.get();
    if (!chain || !retry || retry.phase !== 'waiting') return;
    const s = this.host.sessions.get(sessionId);
    if (!s || s.closedByUser) {
      this.cancelTurnRetry(sessionId, 'closed', false);
      return;
    }
    if (!sessionPolicyFor(s.meta).retryable || s.meta.archived) {
      this.cancelTurnRetry(sessionId, 'superseded');
      return;
    }
    if (s.meta.status === 'running' || s.meta.status === 'starting' || s.meta.status === 'awaiting') {
      this.cancelTurnRetry(sessionId, 'engine-resumed');
      return;
    }
    if (!chain.begin(retry.retryId)) return;
    this.emitRetryEvent(sessionId, {
      type: 'turn.retry.started',
      turnId: retry.failedTurnId,
      retryId: retry.retryId,
      attempt: retry.attempt,
      reason: retry.reason ?? 'transient',
      canRetryNow: true,
    });
    const marker = retry.retryId;
    this.host.retryPromptMarkers.set(sessionId, marker);
    try {
      const retryText = retry.retryText?.trim() || turnRetryText();
      await this.host.prompt(
        sessionId,
        retryText,
        undefined,
        s.meta.effort,
        undefined,
        retry.unattendedAuto ? 'cron' : 'auto',
        retry.retryDisplayText ? { displayText: retry.retryDisplayText } : undefined,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const current = this.turnRetryOf(sessionId);
      // 仅补结算仍在 running 中的本轮；waiting 表示回合终态已处理过本轮失败，防双结算。
      if (!current || current.retryId !== marker || current.phase !== 'running') return;
      if (msg.includes(AUTOMATED_PROMPT_BLOCKED) || msg.includes('superseded') || /cancel|interrupt/i.test(msg)) {
        this.cancelTurnRetry(sessionId, 'superseded');
        return;
      }
      const cfg = this.retrySettings();
      const evaluated = evaluateTurnErrorRetry(
        'client',
        msg,
        {
          quotaExhausted: false,
          rateLimitPolicy: cfg.rateLimitPolicy ?? 'delay',
        },
        cfg,
      );
      const nextErr: TurnErrorEntry = {
        turnId: current.activeTurnId ?? current.failedTurnId,
        source: 'client',
        message: msg,
        retryReason: evaluated.isRateLimit ? 'rate-limit' : 'transient',
        ...(evaluated.isRateLimit && evaluated.hasExplicitRetryAfter
          ? {
              explicitRetryDelayMs: evaluated.suggestedDelayMs,
              ...(current.baseDelayMs === undefined ? { retryDelayMs: RATE_LIMIT_INITIAL_DELAY_MS } : {}),
            }
          : evaluated.isRateLimit && evaluated.suggestedDelayMs !== undefined && current.baseDelayMs === undefined
            ? { retryDelayMs: evaluated.suggestedDelayMs }
            : {}),
        ...(evaluated.isRateLimit && evaluated.suggestedMaxAttempts !== undefined
          ? { retryMaxAttempts: evaluated.suggestedMaxAttempts }
          : {}),
      };
      this.retryAttemptFailed(sessionId, nextErr, evaluated.decision.retryable);
    } finally {
      if (this.host.retryPromptMarkers.get(sessionId) === marker) {
        this.host.retryPromptMarkers.delete(sessionId);
      }
    }
  }

  handleTurnEndedRetry(sessionId: string, event: Extract<EngineEvent, { type: 'turn.ended' }>): void {
    if (this.host.isShuttingDown()) return;
    const s = this.host.sessions.get(sessionId);
    if (!s || s.closedByUser) return;
    if (event.userStopped === true) {
      if (event.stopReason !== 'error') this.host.turnError.delete(sessionId);
      this.cancelTurnRetry(sessionId, 'user-cancel');
      return;
    }
    if (!this.retryEnabledFor(s)) {
      if (event.stopReason !== 'error') this.host.turnError.delete(sessionId);
      return;
    }
    const pending = this.turnRetryOf(sessionId);
    const retryableStop = isStopReasonRetryable(event.stopReason, DEFAULT_RETRY_KERNEL_PROFILE);
    if (!retryableStop) this.host.turnError.delete(sessionId);
    if (retryableStop) {
      const err = this.takeTurnError(sessionId) ?? {
        turnId: event.turnId,
        source: 'provider' as const,
        message: '',
      };
      const quota = event.quotaExhausted === true || err.quotaExhausted === true;
      if (quota) {
        this.cancelTurnRetry(sessionId, 'superseded', pending !== undefined);
        return;
      }
      const cfg = this.retrySettings();
      const evaluated = evaluateTurnErrorRetry(
        err.source,
        err.message,
        {
          code: err.code,
          status: err.status,
          transient: err.transient,
          quotaExhausted: quota,
          rateLimitPolicy: cfg.rateLimitPolicy ?? 'delay',
        },
        cfg,
      );
      if (pending) {
        if (pending.phase === 'waiting') return;
        if (pending.activeTurnId !== undefined && pending.activeTurnId !== event.turnId) return;
        const baseFallbackDelay =
          evaluated.isRateLimit && pending.baseDelayMs === undefined
            ? Math.max(err.retryDelayMs ?? 0, RATE_LIMIT_INITIAL_DELAY_MS)
            : err.retryDelayMs;
        const explicitDelay =
          evaluated.isRateLimit && evaluated.hasExplicitRetryAfter
            ? Math.max(err.explicitRetryDelayMs ?? 0, evaluated.suggestedDelayMs ?? 0)
            : err.explicitRetryDelayMs;
        const nextMaxAttempts = evaluated.isRateLimit
          ? err.retryMaxAttempts !== undefined
            ? Math.min(err.retryMaxAttempts, evaluated.suggestedMaxAttempts ?? cfg.maxAttempts)
            : evaluated.suggestedMaxAttempts
          : err.retryMaxAttempts;
        const nextErr: TurnErrorEntry = evaluated.isRateLimit
          ? {
              ...err,
              retryReason: 'rate-limit',
              ...(baseFallbackDelay !== undefined ? { retryDelayMs: baseFallbackDelay } : {}),
              ...(explicitDelay !== undefined ? { explicitRetryDelayMs: explicitDelay } : {}),
              ...(nextMaxAttempts !== undefined ? { retryMaxAttempts: nextMaxAttempts } : {}),
            }
          : {
              ...err,
              retryReason: 'transient',
            };
        this.retryAttemptFailed(sessionId, nextErr, evaluated.decision.retryable);
      } else if (evaluated.decision.retryable && event.backgroundPending !== true) {
        const nextErr: TurnErrorEntry = evaluated.isRateLimit
          ? {
              ...err,
              retryReason: 'rate-limit',
              ...(evaluated.suggestedMaxAttempts !== undefined
                ? {
                    retryMaxAttempts:
                      err.retryMaxAttempts !== undefined
                        ? Math.min(err.retryMaxAttempts, evaluated.suggestedMaxAttempts)
                        : evaluated.suggestedMaxAttempts,
                  }
                : {}),
              ...(evaluated.hasExplicitRetryAfter
                ? {
                    explicitRetryDelayMs: evaluated.suggestedDelayMs,
                    retryDelayMs:
                      err.retryDelayMs !== undefined
                        ? Math.max(err.retryDelayMs, RATE_LIMIT_INITIAL_DELAY_MS)
                        : RATE_LIMIT_INITIAL_DELAY_MS,
                  }
                : evaluated.suggestedDelayMs !== undefined
                  ? {
                      retryDelayMs:
                        err.retryDelayMs !== undefined
                          ? Math.max(err.retryDelayMs, evaluated.suggestedDelayMs)
                          : evaluated.suggestedDelayMs,
                    }
                  : {}),
            }
          : {
              ...err,
              retryReason: 'transient',
            };
        this.startTurnRetry(sessionId, event.turnId, nextErr);
      }
      return;
    }
    if (!pending) return;
    if (pending.phase === 'waiting') return;
    if (pending.activeTurnId !== undefined && pending.activeTurnId !== event.turnId) return;
    if (event.stopReason === 'end_turn' || event.stopReason === 'background') {
      const chain = this.retryChainFor(sessionId);
      chain?.recover();
      if (this.retryChainFor(sessionId) === chain) this.host.retryChains.delete(sessionId);
    } else if (event.stopReason === 'cancelled' || event.stopReason === 'interrupted') {
      this.cancelTurnRetry(sessionId, 'user-cancel');
    }
  }
}
