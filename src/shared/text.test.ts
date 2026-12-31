/**
 * text 截断代理对安全单测：truncate / truncateOneLine / cutText / cutTail 绝不劈开
 * UTF-16 代理对 —— 劈出的孤立代理项 JS 侧能忍，但会整行毒死 codex
 * （serde_json 拒收孤立代理转义）、落 UTF-8 即 U+FFFD 实损。
 */
import { describe, expect, it } from 'vitest';

import { appendBoundedTailWindow, appendDraftText, cutDetachedText, cutText, cutTail, detachDisplayText, truncate, truncateOneLine } from './text';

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

describe('detachDisplayText / cutDetachedText：剥离 SlicedString 引用与代理对安全', () => {
  it('长串与跨 chunk（>2048 码元）逐码元拷贝完全保真（含合法与孤立代理）', () => {
    const src = `${'x'.repeat(2050)}😀\ud800tail`;
    const sliced = src.slice(50);
    const detached = detachDisplayText(sliced);
    expect(detached).toBe(sliced);
  });

  it('cutDetachedText 既安全退让代理对，又不超出长度预算', () => {
    expect(cutDetachedText(EMOJI, 3)).toBe('ab');
    expect(cutDetachedText(EMOJI, 4)).toBe('ab😀');
    expect(cutDetachedText(EMOJI, 0)).toBe('');
  });
});

describe('appendDraftText：自动带入内容追加', () => {
  it('保留现有正文并以空行追加恢复内容', () => {
    expect(appendDraftText('未发送的草稿', '回退的提问')).toBe('未发送的草稿\n\n回退的提问');
    expect(appendDraftText('未发送的草稿\n', '回退的提问')).toBe('未发送的草稿\n\n回退的提问');
  });

  it('空草稿直接使用带入内容，空带入不改动草稿', () => {
    expect(appendDraftText('', '回退的提问')).toBe('回退的提问');
    expect(appendDraftText('  ', '回退的提问')).toBe('回退的提问');
    expect(appendDraftText('未发送的草稿', '')).toBe('未发送的草稿');
  });

  it('单行标题使用空格分隔', () => {
    expect(appendDraftText('fix: existing', 'chat title', ' ')).toBe('fix: existing chat title');
  });

  it('纯空白带入视为空；dedupe 时已包含的片段不重复追加', () => {
    expect(appendDraftText('未发送的草稿', '   ')).toBe('未发送的草稿');
    expect(appendDraftText('fix: existing chat title', 'chat title', ' ', { dedupe: true })).toBe(
      'fix: existing chat title',
    );
    expect(appendDraftText('fix: existing', 'chat title', ' ', { dedupe: true })).toBe(
      'fix: existing chat title',
    );
  });
});

describe('appendBoundedTailWindow：有界滚动尾窗', () => {
  it('按 maxUnits 维持滚动尾段，超长 incoming 不拼接旧前段', () => {
    let buf = '';
    buf = appendBoundedTailWindow(buf, 'hello ', 8);
    expect(buf).toBe('hello ');
    buf = appendBoundedTailWindow(buf, 'world!', 8);
    expect(buf).toBe('o world!');

    // 边界落在代理对中间时，cutTail 让掉低代理项，incoming.length >= maxUnits 不得把 prev 前缀混回来
    const withSurrogate = 'x'.repeat(3) + '😀' + 'y'.repeat(2); // 7 码元，倒数第 3 位落在低代理项
    expect(appendBoundedTailWindow('PREV', withSurrogate, 3)).toBe('yy');
  });
});
