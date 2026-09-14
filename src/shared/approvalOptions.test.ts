import { describe, expect, it } from 'vitest';

import { KIND_MAIN, isRejectKind, isRejectOption } from './approvalOptions';

const opt = (o: Partial<{ optionId: string; kind: string; name: string }>): { optionId: string; kind: string; name: string } => ({
  optionId: 'x',
  kind: 'allow_once',
  name: 'Allow',
  ...o,
});

describe('approvalOptions 共享真源', () => {
  it('KIND_MAIN 只含允许档（与两端历史口径一致）', () => {
    expect(Object.keys(KIND_MAIN).sort()).toEqual(['allow_always', 'allow_once']);
    expect(KIND_MAIN.allow_once).toBe(true);
    expect(KIND_MAIN.allow_always).toBe(true);
    expect(KIND_MAIN.reject_once).toBeUndefined();
    expect(KIND_MAIN['']).toBeUndefined();
  });

  it('isRejectOption：kind 前缀 / 固定 optionId / 文案三路判定（20 组）', () => {
    const cases: Array<[ReturnType<typeof opt>, boolean]> = [
      [opt({ kind: 'reject_once' }), true],
      [opt({ kind: 'reject_always' }), true],
      [opt({ kind: 'reject' }), true],
      [opt({ kind: 'rejects' }), true],
      [opt({ kind: 'Reject_once' }), false],
      [opt({ kind: 'allow_once' }), false],
      [opt({ kind: 'allow_always' }), false],
      [opt({ kind: '' }), false],
      [opt({ kind: 'ask', optionId: 'skip' }), true],
      [opt({ kind: 'ask', optionId: '__cancel__' }), true],
      [opt({ kind: 'ask', optionId: '__reject__' }), true],
      [opt({ kind: 'ask', optionId: 'SKIP' }), false],
      [opt({ kind: 'ask', optionId: '__cancel' }), false],
      [opt({ kind: 'ask', name: '跳过' }), true],
      [opt({ kind: 'ask', name: 'Skip' }), true],
      [opt({ kind: 'ask', name: 'skip' }), false],
      [opt({ kind: 'ask', name: '跳过这一题' }), false],
      [opt({ kind: 'ask', name: 'Reject' }), false],
      [opt({ kind: 'ask', optionId: 'true', name: 'Yes' }), false],
      [opt({ kind: 'ask', optionId: 'approve' }), false],
    ];
    expect(cases.length).toBeGreaterThanOrEqual(20);
    for (const [o, expected] of cases) expect(isRejectOption(o)).toBe(expected);
  });

  it('isRejectKind：仅 kind 前缀（桌面过滤/着色口径，保持原语义）', () => {
    const cases: Array<[string, boolean]> = [
      ['reject', true],
      ['reject_once', true],
      ['reject_always', true],
      ['rejectX', true],
      ['Reject', false],
      ['allow_once', false],
      ['allow_always', false],
      ['ask', false],
      ['', false],
      [' skip', false],
    ];
    for (const [kind, expected] of cases) expect(isRejectKind(kind)).toBe(expected);
  });

  it('两个口径的差异是刻意的：optionId/文案命中时 isRejectOption 更宽', () => {
    const skip = opt({ kind: 'ask', optionId: 'skip', name: 'Skip' });
    expect(isRejectOption(skip)).toBe(true);
    expect(isRejectKind(skip.kind)).toBe(false);
  });
});
