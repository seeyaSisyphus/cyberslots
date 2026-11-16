import type { CanonicalFrameSink } from '../ir';
import { L } from '../../i18n';

const OPENCODE_RETRY_MAX_ATTEMPTS = 11;

export interface EngineRetryHost {
  turnId: () => number;
  ingest: CanonicalFrameSink;
  now: () => number;
}

export interface EngineRetryFrame {
  attempt?: unknown;
  at?: unknown;
  error?: unknown;
  assistantMessageID?: unknown;
}

interface ActiveRetry {
  retryId: string;
  turnId: number;
  attempt: number;
  message: string;
  assistantMessageId?: string;
}

function numberValue(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

function identityValue(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

export class EngineRetryTracker {
  private active: ActiveRetry | undefined;
  /** 已公告过的重试链（`retryId`）：同一条链只播报一次，避免逐次刷消息流。 */
  private readonly announced = new Set<string>();

  constructor(private readonly host: EngineRetryHost) {}

  scheduled(frame: EngineRetryFrame): void {
    const turnId = this.host.turnId();
    const attempt = Math.max(1, Math.trunc(numberValue(frame.attempt) ?? 1));
    const at = numberValue(frame.at);
    const nextAt = at !== undefined && at > 0 ? at : this.host.now();
    const error = frame.error && typeof frame.error === 'object' ? (frame.error as Record<string, unknown>) : undefined;
    const assistantMessageId = identityValue(frame.assistantMessageID);
    const continuing = this.active?.turnId === turnId;
    const active = continuing
      ? this.active!
      : { retryId: `opencode-retry-${turnId}`, turnId, attempt, message: '', assistantMessageId };
    if (!continuing) this.announced.clear();
    active.attempt = attempt;
    active.message = String(error?.message ?? '');
    if (assistantMessageId) active.assistantMessageId = assistantMessageId;
    this.active = active;
    const maxAttempts = Math.max(attempt, OPENCODE_RETRY_MAX_ATTEMPTS);
    this.host.ingest({
      kind: 'turn.retry.scheduled',
      turnId,
      retryId: active.retryId,
      attempt,
      maxAttempts,
      delayMs: Math.max(0, nextAt - this.host.now()),
      nextAt,
      message: active.message,
    });
    this.announce(active, maxAttempts);
  }

  /**
   * 用户可见信号（契约 425）：opencode 的引擎自动重试在等待期**没有任何其它 surface
   * 帧**，界面与真卡死同形（真机曾出现 300s 退避链上 20 分钟无提示）。回合内公告
   * 一次「失败原因 + 第 n/m 次」，按重试链去重；后续尝试只是同一故障的继续，逐次
   * 刷 system 消息只会淹掉消息流且不新增可行动信息。
   */
  private announce(active: ActiveRetry, maxAttempts: number): void {
    if (this.announced.has(active.retryId)) return;
    this.announced.add(active.retryId);
    const reason = active.message.replace(/\s+/g, ' ').trim().slice(0, 160);
    const budget = `${active.attempt}/${maxAttempts}`;
    this.host.ingest({
      kind: 'system.notice',
      turnId: active.turnId,
      text: reason
        ? L(
            `上游请求失败（${reason}），正在自动重试（第 ${budget} 次）…`,
            `Upstream request failed (${reason}); retrying automatically (${budget})…`,
          )
        : L(
            `上游请求失败，正在自动重试（第 ${budget} 次）…`,
            `Upstream request failed; retrying automatically (${budget})…`,
          ),
    });
  }

  stepStarted(frame: EngineRetryFrame): void {
    const active = this.active;
    if (!active || active.turnId !== this.host.turnId()) return;
    const assistantMessageId = identityValue(frame.assistantMessageID);
    if (active.assistantMessageId && assistantMessageId && active.assistantMessageId !== assistantMessageId) return;
    this.settle('recovered');
  }

  settle(kind: 'recovered' | 'exhausted' | 'cancelled'): void {
    const active = this.active;
    if (!active) return;
    this.active = undefined;
    if (kind === 'recovered') {
      this.host.ingest({
        kind: 'turn.retry.recovered',
        turnId: active.turnId,
        retryId: active.retryId,
        attempts: active.attempt,
        source: 'engine',
      });
      return;
    }
    if (kind === 'cancelled') {
      this.host.ingest({ kind: 'turn.retry.cancelled', turnId: active.turnId, retryId: active.retryId });
      return;
    }
    this.host.ingest({
      kind: 'turn.retry.exhausted',
      turnId: active.turnId,
      retryId: active.retryId,
      attempts: active.attempt,
      ...(active.message ? { message: active.message } : {}),
      source: 'engine',
    });
  }

  clear(): void {
    this.active = undefined;
    this.announced.clear();
  }
}
