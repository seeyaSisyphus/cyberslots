import { describe, expect, it } from 'vitest';

import { DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER } from '../../providers/antigravity/antigravityQuota';
import { classifyAntigravityTurnError, isAntigravityModelUnavailableError } from './antigravityTurnError';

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

  it('通用 RESOURCE_EXHAUSTED 429 不冒充套餐额度耗尽，官方硬额度通知仍归 quota', () => {
    const generic = classifyAntigravityTurnError(
      'RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).',
      DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
    );
    expect(generic).toMatchObject({ code: 'antigravity-transient', transient: true });
    expect(generic.quotaExhausted).toBeUndefined();

    const official = classifyAntigravityTurnError(
      'RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h7m24s.',
      DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
    );
    expect(official).toMatchObject({ code: 'antigravity-quota-exhausted', quotaExhausted: true });

    const thirdParty = classifyAntigravityTurnError(
      'RESOURCE_EXHAUSTED (code 429): Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h56m47s.',
      DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
    );
    expect(thirdParty).toMatchObject({ code: 'antigravity-quota-exhausted', quotaExhausted: true });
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

  it('Pro 掉级 / 模型不在当前账号可用列表 / 思考深度失配回落均归入 antigravity-model-unavailable', () => {
    const samples = [
      'selected model "gemini-4-hydrogen" is not among the models available to this account',
      'Thinking level "xhigh" is not offered for model "Gemini 3.8 Flash"',
      'model "gemini-4-hydrogen" is not in the user\'s model dropdown: missing tier',
      'failed to resolve model "gemini-4-hydrogen": model not found',
    ];
    for (const detail of samples) {
      const result = classifyAntigravityTurnError(detail, DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER);
      expect(result.code).toBe('antigravity-model-unavailable');
      expect(result.transient).toBe(false);
      expect(result.modelUnavailable).toBe(true);
      expect(isAntigravityModelUnavailableError(new Error(detail))).toBe(true);
    }
    // auth / restricted / quota 优先级仍高于 model-unavailable
    expect(classifyAntigravityTurnError('RESOURCE_EXHAUSTED: selected model is not among the models available', DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER).code).toBe('antigravity-quota-exhausted');
  });

  it('agy 1.5.17 预付费余额不足归 quota，MODEL_CAPACITY_EXHAUSTED 归 transient', () => {
    const prepaid = classifyAntigravityTurnError(
      "Your organization's prepaid balance is insufficient. Contact your administrator to add funds.",
      DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
    );
    expect(prepaid).toMatchObject({ code: 'antigravity-quota-exhausted', quotaExhausted: true });

    const cap = classifyAntigravityTurnError(
      'UNAVAILABLE: MODEL_CAPACITY_EXHAUSTED',
      DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
    );
    expect(cap).toMatchObject({ code: 'antigravity-transient', transient: true });
  });
});
