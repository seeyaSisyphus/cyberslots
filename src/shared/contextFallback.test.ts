import { describe, expect, it } from 'vitest';

import { CONTEXT_FALLBACK_MAX_RULES, sanitizeContextFallbackRules } from './contextFallback';

describe('sanitizeContextFallbackRules — 满窗降切规则消毒（桌面/手机共用）', () => {
  it('保留合法规则并 trim', () => {
    expect(sanitizeContextFallbackRules([{ match: ' k3 256k ', to: ' k3 ' }])).toEqual([{ match: 'k3 256k', to: 'k3' }]);
  });

  it('丢弃空字段 / match==to / 非对象条目', () => {
    expect(
      sanitizeContextFallbackRules([
        { match: '', to: 'k3' },
        { match: 'k3', to: '' },
        { match: 'k3', to: 'k3' },
        null,
        'nope',
        [],
        { match: 1, to: 2 },
      ]),
    ).toEqual([]);
  });

  it('去重 + 条数上限', () => {
    const dup = sanitizeContextFallbackRules([
      { match: 'a', to: 'b' },
      { match: ' a ', to: ' b ' },
    ]);
    expect(dup).toHaveLength(1);
    const many = Array.from({ length: CONTEXT_FALLBACK_MAX_RULES + 5 }, (_, i) => ({ match: 'm' + i, to: 't' + i }));
    expect(sanitizeContextFallbackRules(many)).toHaveLength(CONTEXT_FALLBACK_MAX_RULES);
  });

  it('非数组入参回空表（不清空已有配置的保护在调用方）', () => {
    expect(sanitizeContextFallbackRules(undefined)).toEqual([]);
    expect(sanitizeContextFallbackRules({ match: 'a', to: 'b' })).toEqual([]);
  });
});
