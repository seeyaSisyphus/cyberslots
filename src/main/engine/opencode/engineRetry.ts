import { RetryKernelController, type CanonicalFrameSink, type RetryKernelProfile } from '../ir';
import { isHardQuotaMessage } from '../turnRetry';
import { L } from '../../i18n';

const OPENCODE_RETRY_MAX_ATTEMPTS = 11;

const DEFAULT_OPENCODE_RETRY_PROFILE: RetryKernelProfile = {
  ownership: 'engine-frames',
  maxEngineAttempts: 5,
  supportsCancelRetry: false,
  retryableStopReasons: ['error'],
  emitsRetryFrames: true,
  noticeMode: 'first-per-chain',
  settleOpenOnTurnEnd: true,
  defaultMaxAttempts: OPENCODE_RETRY_MAX_ATTEMPTS,
  requireActiveOnEnd: true,
  emitsCancelOnAbort: true,
};

export interface EngineRetryHost {
  turnId: () => number;
  ingest: CanonicalFrameSink;
  now: () => number;
  retryProfile?: RetryKernelProfile;
}

export interface EngineRetryFrame {
  attempt: number;
  nextAt?: number;
  message: string;
  assistantMessageId?: string;
}

/**
 * opencode 引擎自动重试适配器桥（契约 425）：
 * 状态机与首次链公告去重统一委托给 `RetryKernelController`。
 */
export class EngineRetryTracker {
  private readonly profile: RetryKernelProfile;
  private readonly retry: RetryKernelController;

  constructor(private readonly host: EngineRetryHost) {
    this.profile = host.retryProfile ?? DEFAULT_OPENCODE_RETRY_PROFILE;
    this.retry = new RetryKernelController(this.profile, host.ingest, {
      clock: { now: () => host.now() },
    });
  }

  scheduled(frame: EngineRetryFrame): void {
    const hardQuota = isHardQuotaMessage(frame.message);
    const turnId = this.host.turnId();
    const attempt = Math.max(1, Math.trunc(frame.attempt));
    const now = this.host.now();
    const nextAt = frame.nextAt !== undefined && frame.nextAt > 0 ? frame.nextAt : now;
    const delayMs = Math.max(0, nextAt - now);
    const maxAttempts = Math.max(attempt, this.profile.defaultMaxAttempts ?? OPENCODE_RETRY_MAX_ATTEMPTS);

    const active = this.retry.activeChain;
    if (active && active.turnId !== turnId) {
      this.retry.submit({ kind: 'retry.control', op: 'turn-started', clearActive: true, atMs: now });
    }

    const reason = frame.message.replace(/\s+/g, ' ').trim().slice(0, 160);
    const budget = `${attempt}/${maxAttempts}`;
    const noticeText = reason
      ? L(
          `上游请求失败（${reason}），正在自动重试（第 ${budget} 次）…`,
          `Upstream request failed (${reason}); retrying automatically (${budget})…`,
        )
      : L(
          `上游请求失败，正在自动重试（第 ${budget} 次）…`,
          `Upstream request failed; retrying automatically (${budget})…`,
        );

    this.retry.submit({
      kind: 'retry.signal',
      phase: 'scheduled',
      turnId,
      retryId: `opencode-retry-${turnId}`,
      attempt,
      maxAttempts,
      delayMs,
      nextAt,
      message: frame.message,
      ...(frame.assistantMessageId ? { correlationId: frame.assistantMessageId } : {}),
      preserveSameTurnChain: true,
      ...(hardQuota ? { skipNotice: true } : { noticeText }),
      source: 'engine',
      atMs: now,
    });
  }

  stepStarted(assistantMessageId?: string): void {
    const active = this.retry.activeChain;
    if (!active || active.turnId !== this.host.turnId()) return;
    if (active.correlationId && assistantMessageId && active.correlationId !== assistantMessageId) return;
    this.settle('recovered');
  }

  settle(kind: 'recovered' | 'exhausted' | 'cancelled'): void {
    if (!this.retry.activeChain) return;
    this.retry.submit({
      kind: 'retry.signal',
      phase: kind,
      source: 'engine',
    });
  }

  clear(): void {
    this.retry.submit({ kind: 'retry.control', op: 'reset' });
  }
}
