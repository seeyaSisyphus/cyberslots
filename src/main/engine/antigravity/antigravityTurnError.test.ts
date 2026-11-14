import { describe, expect, it } from 'vitest';

import { DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER } from '../../providers/antigravity/antigravityQuota';
import { classifyAntigravityTurnError } from './antigravityTurnError';

/**
 * 归类顺序即优先级：认证 → 账号受限 → 配额 → 限流 → 进程退出 → 网络/兜底。
 * 同一条文本可能同时命中多条正则，所以每例都断言 `code`（而不是只断言 message）。
 */
describe('classifyAntigravityTurnError', () => {
  it('认证失效优先：message 精确等于 authentication required', () => {
    const result = classifyAntigravityTurnError('Authentication required', DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER);
    expect(result.code).toBe('antigravity-auth-required');
    expect(result.transient).toBeUndefined();
    expect(result.quotaExhausted).toBeUndefined();
  });

  it('账号受限：不可瞬时重试（transient=false）', () => {
    const detail = 'account suspended: ToS violation';
    const result = classifyAntigravityTurnError(detail, DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER);
    expect(result.code).toBe('antigravity-account-restricted');
    expect(result.transient).toBe(false);
    expect(result.message).toContain(detail);
  });

  it('配额耗尽：quotaExhausted=true（供切号/熔断链路识别）', () => {
    const result = classifyAntigravityTurnError('RESOURCE_EXHAUSTED: quota exceeded for model', DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER);
    expect(result.code).toBe('antigravity-quota-exhausted');
    expect(result.quotaExhausted).toBe(true);
    expect(result.transient).toBeUndefined();
  });

  it('限流 429 归 transient', () => {
    const result = classifyAntigravityTurnError('rate limit hit (429)', DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER);
    expect(result.code).toBe('antigravity-transient');
    expect(result.transient).toBe(true);
  });

  it('ACP 进程退出单独归类（进程退出 → 可重开续接）', () => {
    const result = classifyAntigravityTurnError('ACP connection closed unexpectedly', DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER);
    expect(result.code).toBe('antigravity-process-exited');
    expect(result.transient).toBe(true);
  });

  it('网络/过载归 transient', () => {
    const result = classifyAntigravityTurnError('503 service unavailable: ECONNRESET', DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER);
    expect(result.code).toBe('antigravity-transient');
    expect(result.transient).toBe(true);
  });

  it('未知错误兜底：带原文、不给 transient（不误触发重试）', () => {
    const detail = 'some brand new failure';
    const result = classifyAntigravityTurnError(detail, DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER);
    expect(result.code).toBe('antigravity-turn-failed');
    expect(result.transient).toBeUndefined();
    expect(result.quotaExhausted).toBeUndefined();
    expect(result.message).toContain(detail);
  });
});
