/**
 * text 截断代理对安全单测：truncate / truncateOneLine / cutText / cutTail 绝不劈开
 * UTF-16 代理对 —— 劈出的孤立代理项 JS 侧能忍，但会整行毒死 codex
 * （serde_json 拒收孤立代理转义）、落 UTF-8 即 U+FFFD 实损。
 */
import { describe, expect, it } from 'vitest';

import { cutText, cutTail, truncate, truncateOneLine } from './text';

// 😀 = U+1F600，代理对占 2 码元；整串 6 码元。
const EMOJI = 'ab😀cd';

describe('truncate：代理对边界回退', () => {
  it('截断点落在代理对中间 → 回退一位，不产出孤立代理项；字数按回退后终点计', () => {
    const out = truncate(EMOJI, 3);
    expect(out).toBe('ab…[已截断 4 字符]');
    expect(out.includes('\ud83d')).toBe(false);
    expect(out.includes('\ude00')).toBe(false);
  });

  it('截断点恰在代理对之后 → 完整保留 emoji', () => {
    expect(truncate(EMOJI, 4)).toBe('ab😀…[已截断 2 字符]');
  });

  it('lang="en" → English truncation marker', () => {
    expect(truncate(EMOJI, 3, 'en')).toBe('ab…[truncated 4 chars]');
  });

  it('未超限原样返回', () => {
    expect(truncate(EMOJI, 6)).toBe(EMOJI);
  });
});

describe('truncateOneLine：代理对边界回退', () => {
  it('回退一位不劈代理对', () => {
    const out = truncateOneLine(EMOJI, 3);
    expect(out).toBe('ab…');
    expect(out.includes('\ud83d')).toBe(false);
  });

  it('未超限先压空白再原样返回', () => {
    expect(truncateOneLine(' a  b ', 4)).toBe('a b');
  });
});

describe('cutText：无标记安全切片', () => {
  it('超限时回退到代理对边界', () => {
    expect(cutText(EMOJI, 3)).toBe('ab');
    expect(cutText(EMOJI, 4)).toBe('ab😀');
    expect(cutText(EMOJI, 5)).toBe('ab😀c');
  });

  it('未超限原样返回', () => {
    expect(cutText(EMOJI, 6)).toBe(EMOJI);
  });
});

describe('cutTail：尾侧安全切片', () => {
  it('起点落在代理对后半 → 让过孤立低代理项，绝不以半截代理对开头', () => {
    const out = cutTail(EMOJI, 3);
    expect(out).toBe('cd');
    expect(out.includes('\ude00')).toBe(false);
  });

  it('起点落在代理对前半 → 整对保留', () => {
    expect(cutTail(EMOJI, 4)).toBe('😀cd');
    expect(cutTail(EMOJI, 5)).toBe('b😀cd');
  });

  it('未超限原样返回', () => {
    expect(cutTail(EMOJI, 6)).toBe(EMOJI);
  });
});
