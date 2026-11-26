/**
 * antigravityStopPolicy 单测 —— 回合停止原因判定（P3 减行第二刀的验收锚点）。
 *
 * 为什么值得单测：这段判定原来埋在 `awaitTurn` 的 switch 里，只能靠集成路径覆盖；
 * 而它有三条**顺序敏感**的语义：
 *   1. 配额通知伪装成 `end_turn` 时必须先判成 quota（否则用户拿到「成功」而实际被截断）；
 *   2. 终止通知次之（要带失败日志详情才能定性）；
 *   3. 非 `end_turn` 的停止原因**不看**这两个探针（避免把取消/上限误判成配额）。
 * 这里逐条钉死，改坏任意一条都会红。
 */
import { describe, expect, it } from 'vitest';

import { decidePromptStop } from './antigravityStopPolicy';

describe('decidePromptStop', () => {
  it('普通 end_turn → end', () => {
    expect(decidePromptStop({ stopReason: 'end_turn', tail: '好的' })).toEqual({ kind: 'end' });
  });

  it('★ 配额通知伪装成 end_turn → quota（优先于 terminate/end）', () => {
    const decision = decidePromptStop({
      stopReason: 'end_turn',
      tail: 'You have reached the quota',
      quotaNotice: 'You have reached the quota',
      // 同一份终态里两个探针可能同时命中：配额优先级更高（先切号再谈失败日志）。
      terminalFailure: 'agent terminated',
    });
    expect(decision).toEqual({ kind: 'quota', notice: 'You have reached the quota' });
  });

  it('终止通知（无配额）→ terminal', () => {
    expect(
      decidePromptStop({
        stopReason: 'end_turn',
        tail: 'agent terminated',
        terminalFailure: 'agent terminated',
      }),
    ).toEqual({ kind: 'terminal' });
  });

  it('★ 非 end_turn 不看配额/终止探针：取消 + 正文含配额字样仍是 cancelled', () => {
    expect(
      decidePromptStop({
        stopReason: 'cancelled',
        tail: 'quota reached',
        quotaNotice: 'quota reached',
        terminalFailure: 'agent terminated',
      }),
    ).toEqual({ kind: 'cancelled' });
  });

  it('max_tokens / max_turn_requests / refusal → 各自的错误码与文案', () => {
    const cases = [
      ['max_tokens', 'antigravity-max-tokens'],
      ['max_turn_requests', 'antigravity-max-turn-requests'],
      ['refusal', 'antigravity-refusal'],
    ] as const;
    for (const [stopReason, code] of cases) {
      const decision = decidePromptStop({ stopReason, tail: '' });
      expect(decision.kind).toBe('error');
      if (decision.kind !== 'error') continue;
      expect(decision.code).toBe(code);
      expect(decision.message.length).toBeGreaterThan(0);
    }
  });

  it('未知 stopReason → unknown（保留原文，便于上游升级后定位）', () => {
    expect(decidePromptStop({ stopReason: 'some_new_reason', tail: '' })).toEqual({
      kind: 'unknown',
      stopReason: 'some_new_reason',
    });
  });

  it('空字符串配额探针不算命中（避免把空值当通知）', () => {
    expect(decidePromptStop({ stopReason: 'end_turn', tail: '', quotaNotice: '' })).toEqual({ kind: 'end' });
  });

  it('★ 未识别的 Individual / Third-party quota 后缀在 end 时标记 unrecognizedQuota，已识别/cancelled 不标', () => {
    expect(
      decidePromptStop({
        stopReason: 'end_turn',
        tail: '⚠ Individual quota reached. Custom unknown suffix.',
      }),
    ).toEqual({ kind: 'end', unrecognizedQuota: true });
    expect(
      decidePromptStop({
        stopReason: 'end_turn',
        tail: '⚠ Third-party quota reached. Custom unknown suffix.',
      }),
    ).toEqual({ kind: 'end', unrecognizedQuota: true });
    expect(
      decidePromptStop({
        stopReason: 'end_turn',
        tail: '⚠ Individual quota reached. Resets in 54.3s.',
        quotaNotice: '⚠ Individual quota reached. Resets in 54.3s.',
      }),
    ).toEqual({ kind: 'quota', notice: '⚠ Individual quota reached. Resets in 54.3s.' });
    expect(
      decidePromptStop({
        stopReason: 'cancelled',
        tail: '⚠ Individual quota reached. Custom unknown suffix.',
      }),
    ).toEqual({ kind: 'cancelled' });
    expect(
      decidePromptStop({
        stopReason: 'cancelled',
        tail: '⚠ Third-party quota reached. Custom unknown suffix.',
      }),
    ).toEqual({ kind: 'cancelled' });
  });
});
