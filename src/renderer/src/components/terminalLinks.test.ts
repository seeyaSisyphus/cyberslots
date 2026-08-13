import { describe, expect, it } from 'vitest';
import { findUrlSpans, groupLogicalLines, shouldJoinUrlContinuation } from './terminalLinks';

describe('groupLogicalLines', () => {
  it('把视觉折行的物理行拼成逻辑行', () => {
    expect(
      groupLogicalLines([
        { text: 'wrap: https://example.com/very/lo', isWrapped: false },
        { text: 'ng-path-end', isWrapped: true },
        { text: 'next line', isWrapped: false },
      ]),
    ).toEqual([
      { startRow: 0, endRow: 1, text: 'wrap: https://example.com/very/long-path-end' },
      { startRow: 2, endRow: 2, text: 'next line' },
    ]);
  });

  it('无折行时每行一个逻辑行', () => {
    expect(
      groupLogicalLines([
        { text: 'a', isWrapped: false },
        { text: 'b', isWrapped: false },
      ]),
    ).toEqual([
      { startRow: 0, endRow: 0, text: 'a' },
      { startRow: 1, endRow: 1, text: 'b' },
    ]);
  });
});

describe('shouldJoinUrlContinuation', () => {
  it('拒绝空 token / 行首空白 / 新的 http 链接', () => {
    expect(shouldJoinUrlContinuation('https://example.com/a', '')).toBe(false);
    expect(shouldJoinUrlContinuation('https://example.com/a', ' leading')).toBe(false);
    expect(shouldJoinUrlContinuation('https://example.com/a', 'https://other.com')).toBe(false);
  });

  it('续行以 URL 特征字符开头时续接', () => {
    expect(shouldJoinUrlContinuation('https://example.com/path', '?a=1&b=2')).toBe(true);
    expect(shouldJoinUrlContinuation('https://example.com/path', '/more')).toBe(true);
    expect(shouldJoinUrlContinuation('https://example.com/path', '#frag')).toBe(true);
  });

  it('拒绝孤立的列表短横线，但接受带内容的 - 开头续行', () => {
    expect(shouldJoinUrlContinuation('https://example.com/path', '-')).toBe(false);
    expect(shouldJoinUrlContinuation('https://example.com/path', '-abc')).toBe(true);
  });

  it('上一段以 URL 特征字符结尾且续行有 URL 味时续接', () => {
    expect(shouldJoinUrlContinuation('https://example.com/docs/', 'path/to')).toBe(true);
    expect(shouldJoinUrlContinuation('https://example.com/docs-', 'more-stuff')).toBe(true);
    // 短词不足以判断，保持不拼
    expect(shouldJoinUrlContinuation('https://example.com/docs/', 'for')).toBe(false);
  });

  it('中间断开（两侧字母数字）时要求续行足够长且含 URL 特征', () => {
    expect(shouldJoinUrlContinuation('https://example.com/first-half', 'second-half-end')).toBe(true);
    expect(shouldJoinUrlContinuation('https://example.com/doc', 'ument-2026')).toBe(true);
    // 普通英文单词不拼
    expect(shouldJoinUrlContinuation('https://example.com/docs', 'documentation')).toBe(false);
    expect(shouldJoinUrlContinuation('https://example.com/docs', 'for')).toBe(false);
  });
});

describe('findUrlSpans', () => {
  const line = (text: string): ReturnType<typeof groupLogicalLines>[number] => ({
    startRow: 0,
    endRow: 0,
    text,
  });

  it('单行 URL', () => {
    const spans = findUrlSpans([line('see https://example.com/x end')]);
    expect(spans).toHaveLength(1);
    expect(spans[0]!.text).toBe('https://example.com/x');
    expect(spans[0]!).toMatchObject({ lineIndex: 0, endLineIndex: 0 });
  });

  it('视觉折行（已拼成逻辑行）识别完整 URL', () => {
    const spans = findUrlSpans([
      {
        startRow: 0,
        endRow: 1,
        text: 'wrap: https://example.com/visual-wrap/path-part-one/path-part-two-end',
      },
    ]);
    expect(spans[0]!.text).toBe('https://example.com/visual-wrap/path-part-one/path-part-two-end');
  });

  it('硬换行的 URL 续接第二行', () => {
    const spans = findUrlSpans([line('hard: https://example.com/hard-newline/first-half'), line('second-half-end')]);
    expect(spans).toHaveLength(1);
    expect(spans[0]!.text).toBe('https://example.com/hard-newline/first-halfsecond-half-end');
    expect(spans[0]!.endLineIndex).toBe(1);
  });

  it('连续硬换行可跨多行续接', () => {
    const spans = findUrlSpans([
      line('https://example.com/a-'),
      line('b-cdef'),
      line('ghi-jklm'),
    ]);
    expect(spans[0]!.text).toBe('https://example.com/a-b-cdefghi-jklm');
    expect(spans[0]!.endLineIndex).toBe(2);
  });

  it('续行以 ? 开头时续接', () => {
    const spans = findUrlSpans([line('https://example.com/path'), line('?a=1&b=2')]);
    expect(spans[0]!.text).toBe('https://example.com/path?a=1&b=2');
  });

  it('URL 完整时不要把下一行普通文字拼进去', () => {
    expect(findUrlSpans([line('see https://example.com/docs'), line('for')])[0]!.text).toBe(
      'https://example.com/docs',
    );
    expect(findUrlSpans([line('see https://example.com/docs'), line('documentation')])[0]!.text).toBe(
      'https://example.com/docs',
    );
  });

  it('下一行是独立 URL 时不续接', () => {
    const spans = findUrlSpans([line('https://example.com/foo'), line('https://other.com/bar')]);
    expect(spans.map((s) => s.text)).toEqual([
      'https://example.com/foo',
      'https://other.com/bar',
    ]);
  });

  it('匹配未到行尾时不续接', () => {
    const spans = findUrlSpans([line('prefix https://example.com/foo tail'), line('second-half')]);
    expect(spans[0]!.text).toBe('https://example.com/foo');
    expect(spans[0]!.endLineIndex).toBe(0);
  });
});
