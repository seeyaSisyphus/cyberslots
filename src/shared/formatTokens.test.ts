import { describe, expect, it } from 'vitest';
import { fmtTokens } from './formatTokens';

describe('fmtTokens', () => {
  it('非法值与零返回 0', () => {
    expect(fmtTokens(undefined)).toBe('0');
    expect(fmtTokens(null)).toBe('0');
    expect(fmtTokens(NaN)).toBe('0');
    expect(fmtTokens(-10)).toBe('0');
    expect(fmtTokens(0)).toBe('0');
  });

  it('小于 1000 展示原始整数', () => {
    expect(fmtTokens(1)).toBe('1');
    expect(fmtTokens(500)).toBe('500');
    expect(fmtTokens(999)).toBe('999');
  });

  it('1,000 ~ 999,999 展示为 k，无冗余 .0', () => {
    expect(fmtTokens(1000)).toBe('1k');
    expect(fmtTokens(9040)).toBe('9k');
    expect(fmtTokens(44509)).toBe('44.5k');
    expect(fmtTokens(100000)).toBe('100k');
    expect(fmtTokens(527706)).toBe('527.7k');
    expect(fmtTokens(619307)).toBe('619.3k');
  });

  it('大于等于 1,000,000 展示为 M，无冗余 0', () => {
    expect(fmtTokens(1000000)).toBe('1M');
    expect(fmtTokens(1200000)).toBe('1.2M');
    expect(fmtTokens(5391052)).toBe('5.39M');
    expect(fmtTokens(6010000)).toBe('6.01M');
  });

  it('严格杜绝任何千分位逗号', () => {
    const samples = [1000, 9040, 44509, 619307, 5391052, 10000000];
    for (const s of samples) {
      expect(fmtTokens(s)).not.toContain(',');
    }
  });
});
