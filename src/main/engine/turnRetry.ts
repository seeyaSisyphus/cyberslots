/**
 * turnRetry — client-side safety net for turn-level LLM/provider failures.
 *
 * Engines already retry inside their own process (claude-code, codex, kimi,
 * opencode, pi, dsh all do), but once an error becomes `turn.ended(error)`
 * the client currently treats the task as terminal and the renderer outbox
 * stops. This module owns the error classification and backoff policy used
 * by SessionManager to retry the *turn boundary* with `继续`.
 */

import type { EngineEvent } from '@shared/types';

export interface RetryDecision {
  retryable: boolean;
  reason: 'provider-transient' | 'network-transient' | 'engine-transient' | 'not-retryable';
}

/** Errors that should never be retried blindly. These generally require a
 *  user/config change and retrying only spends tokens or duplicates work. */
const NEVER_RETRY_RE =
  /auth|login|api[ _-]?key|invalid[ _-]?(request|api|model)|model not found|not found|spawn|enoent|eacces|permission denied|forbidden|policy|sandbox|\b40[0-4]\b|\b422\b|quota|usage limit|usage_limit|free tier|credit|billing|context (window|overflow|length)|input length|max_tokens|too long|cancel|abort|interrupted|superseded|额度|用量|上下文|权限|拒绝|未找到|认证|登录|密钥|取消|中止|中断/i;

/** Transient signatures copied from the retry policies found in the engine
 *  sources under D:\ai-agent (opencode session/retry.ts, kimi retry.ts,
 *  claude-code withRetry.ts, pi provider-retry.ts). The malformed/unexpected
 *  tool-call entries are model-generation failures (Gemini finish reasons,
 *  surfaced by omp as "Generation failed with finish reason: …") — a fresh
 *  generation with 继续 normally succeeds, same transient class. */
const RETRYABLE_RE =
  /429|rate[ _-]?limit|too many requests|\b5\d\d\b|529|overloaded|service[ _-]?unavailable|endpoint is unavailable|upstream request failed|upstream connect|internal (server )?error|server error|try (your request )?again|at capacity|resource[ _-]?exhausted|timeout|timed? out|econnreset|econnrefused|etimedout|socket hang up|fetch failed|failed to fetch|network[ _-]?(error|request)|connection (lost|reset|refused|closed|error)|getaddrinfo|eai_again|engine exited|process exited|rpc closed|disconnected|malformed[ _-]?function[ _-]?call|unexpected[ _-]?tool[ _-]?call|超时|上游|不可用|服务不可用|请求失败|网络错误|进程退出|已断开|连接断开/i;

export function classifyTurnError(
  source: EngineEvent extends unknown ? 'client' | 'engine' | 'provider' : never,
  message: string,
  quotaExhausted?: boolean,
): RetryDecision {
  const text = String(message ?? '').toLowerCase();
  if (quotaExhausted) return { retryable: false, reason: 'not-retryable' };
  if (NEVER_RETRY_RE.test(text)) return { retryable: false, reason: 'not-retryable' };
  if (RETRYABLE_RE.test(text)) {
    return {
      retryable: true,
      reason: source === 'provider'
        ? 'provider-transient'
        : source === 'client'
          ? 'network-transient'
          : 'engine-transient',
    };
  }
  // Provider errors are normally transport/upstream failures. If the adapter
  // already classified the event as provider-side and the text does not hit
  // the explicit blacklist, err on the side of retrying once the turn has
  // truly ended.
  if (source === 'provider') return { retryable: true, reason: 'provider-transient' };
  return { retryable: false, reason: 'not-retryable' };
}

/** Symmetric jitter, matching the engine implementations:
 *  base = min(initial * 2^(attempt-1), max); actual = base ± jitterRatio%.
 *  attempt is 1-based (first retry = 1). */
export function retryDelayMs(
  attempt: number,
  initialDelayMs: number,
  maxDelayMs: number,
  jitterRatio: number,
): number {
  const n = Math.max(1, Math.round(attempt));
  const initial = Math.max(1_000, Math.round(initialDelayMs));
  const max = Math.max(initial, Math.round(maxDelayMs));
  const ratio = Math.min(0.5, Math.max(0, Number.isFinite(jitterRatio) ? jitterRatio : 0.25));
  const base = Math.min(initial * 2 ** (n - 1), max);
  const jittered = base * (1 + (Math.random() * 2 - 1) * ratio);
  return Math.max(1_000, Math.round(jittered));
}

/** The retry prompt is intentionally fixed to `继续`: engine-side session
 *  history is durable, so this resumes from the failed step without re-running
 *  completed tool work. */
export const TURN_RETRY_TEXT = '继续';
