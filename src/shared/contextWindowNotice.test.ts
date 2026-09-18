import { describe, expect, it } from 'vitest';

import { contextOverflowNotice, fmtTokensCompact } from './contextWindowNotice';

describe('fmtTokensCompact', () => {
  it('formats below-1k as-is and rounds k with one decimal', () => {
    expect(fmtTokensCompact(999)).toBe('999');
    expect(fmtTokensCompact(12_300)).toBe('12.3k');
    expect(fmtTokensCompact(200_000)).toBe('200k');
    expect(fmtTokensCompact(1_000_000)).toBe('1000k');
  });
});

describe('contextOverflowNotice', () => {
  it('warns in zh when used exceeds the new window', () => {
    expect(contextOverflowNotice(195_200, 128_000, 'zh')).toBe('⚠ 当前上下文占用 195k 已超过新模型窗口 128k，继续使用可能报错，建议先压缩。');
  });

  it('warns in en', () => {
    expect(contextOverflowNotice(300_000, 200_000, 'en')).toBe('⚠ Current context (300k) exceeds the new model window (200k) — compact before continuing.');
  });

  it('returns null when usage fits or window is unknown', () => {
    expect(contextOverflowNotice(100_000, 200_000, 'zh')).toBeNull();
    expect(contextOverflowNotice(100_000, 0, 'zh')).toBeNull();
    expect(contextOverflowNotice(200_000, 200_000, 'zh')).toBeNull(); // 恰好贴满不警告（未超出）
  });
});
