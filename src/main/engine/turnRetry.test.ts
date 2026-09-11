import { describe, expect, it } from 'vitest';
import { classifyTurnError, retryDelayMs } from './turnRetry';

describe('classifyTurnError', () => {
  it('retries the opencode console endpoint outage signature', () => {
    expect(
      classifyTurnError('provider', 'Error from provider (Console): Upstream request failed: Endpoint is unavailable.'),
    ).toMatchObject({ retryable: true, reason: 'provider-transient' });
  });

  it('retries common transient provider/network signatures', () => {
    for (const message of [
      '429 Too Many Requests',
      '503 Service Unavailable',
      'request timeout',
      'ECONNRESET',
      'socket hang up',
      'fetch failed',
      'Provider is overloaded',
      'Internal server error',
      '上游请求失败：端点不可用',
    ]) {
      expect(classifyTurnError('provider', message).retryable).toBe(true);
    }
  });

  it('retries malformed/unexpected tool-call generation failures', () => {
    expect(
      classifyTurnError('engine', 'Generation failed with finish reason: MALFORMED_FUNCTION_CALL'),
    ).toMatchObject({ retryable: true, reason: 'engine-transient' });
    expect(
      classifyTurnError('provider', 'Generation failed with finish reason: UNEXPECTED_TOOL_CALL').retryable,
    ).toBe(true);
  });

  it('does not retry auth/quota/context/policy failures', () => {
    for (const message of [
      '401 Unauthorized',
      'Invalid API key',
      'Usage limit exceeded',
      'context window exceeded',
      'Permission denied',
      'Model not found',
      'Request was aborted',
    ]) {
      expect(classifyTurnError('provider', message).retryable).toBe(false);
    }
  });

  it('treats quotaExhausted flag as terminal even with a retryable message', () => {
    expect(classifyTurnError('provider', '503 Service Unavailable', true).retryable).toBe(false);
  });
});

describe('retryDelayMs', () => {
  it('honors initial, exponential cap, and jitter bounds', () => {
    for (let i = 0; i < 50; i++) {
      const first = retryDelayMs(1, 5000, 300_000, 0.25);
      expect(first).toBeGreaterThanOrEqual(3750);
      expect(first).toBeLessThanOrEqual(6250);
      const capped = retryDelayMs(20, 5000, 300_000, 0.25);
      expect(capped).toBeGreaterThanOrEqual(225_000);
      expect(capped).toBeLessThanOrEqual(375_000);
    }
  });
});
