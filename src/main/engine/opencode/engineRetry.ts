import type { EngineEvent } from '@shared/types';

const OPENCODE_RETRY_MAX_ATTEMPTS = 11;

export interface EngineRetryHost {
  turnId: () => number;
  emit: (event: EngineEvent) => void;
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

  constructor(private readonly host: EngineRetryHost) {}

  scheduled(frame: EngineRetryFrame): void {
    const turnId = this.host.turnId();
    const attempt = Math.max(1, Math.trunc(numberValue(frame.attempt) ?? 1));
    const at = numberValue(frame.at);
    const nextAt = at !== undefined && at > 0 ? at : this.host.now();
    const error = frame.error && typeof frame.error === 'object' ? (frame.error as Record<string, unknown>) : undefined;
    const assistantMessageId = identityValue(frame.assistantMessageID);
    const active = this.active?.turnId === turnId
      ? this.active
      : { retryId: `opencode-retry-${turnId}`, turnId, attempt, message: '', assistantMessageId };
    active.attempt = attempt;
    active.message = String(error?.message ?? '');
    if (assistantMessageId) active.assistantMessageId = assistantMessageId;
    this.active = active;
    this.host.emit({
      type: 'turn.retry.scheduled',
      turnId,
      retryId: active.retryId,
      attempt,
      maxAttempts: Math.max(attempt, OPENCODE_RETRY_MAX_ATTEMPTS),
      delayMs: Math.max(0, nextAt - this.host.now()),
      nextAt,
      message: active.message,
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
      this.host.emit({
        type: 'turn.retry.recovered',
        turnId: active.turnId,
        retryId: active.retryId,
        attempts: active.attempt,
        source: 'engine',
      });
      return;
    }
    if (kind === 'cancelled') {
      this.host.emit({ type: 'turn.retry.cancelled', turnId: active.turnId, retryId: active.retryId });
      return;
    }
    this.host.emit({
      type: 'turn.retry.exhausted',
      turnId: active.turnId,
      retryId: active.retryId,
      attempts: active.attempt,
      ...(active.message ? { message: active.message } : {}),
      source: 'engine',
    });
  }

  clear(): void {
    this.active = undefined;
  }
}
