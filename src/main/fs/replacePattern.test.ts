/**
 * replacePattern 回归：字面量/正则语义、保留大小写、$N 分组、\n 转义、
 * CRLF 保真、行级 ^/$ 锚点与零宽匹配。纯函数直测（不依赖 electron）。
 */

import { describe, expect, it } from 'vitest';

import {
  buildReplaceStringWithCasePreserved,
  compileReplacePattern,
  REPLACE_MAX_MATCHES_PER_FILE,
  ReplaceMatchLimitError,
} from './replacePattern';

const run = (text: string, query: string, replaceText: string, opts: { caseSensitive?: boolean; regex?: boolean; preserveCase?: boolean } = {}) =>
  compileReplacePattern({ query, replaceText, ...opts }).replace(text);

describe('replacePattern — 字面量', () => {
  it('默认不区分大小写，替换同一行内全部命中', () => {
    expect(run('Hello hello HELLO', 'hello', 'bye')).toEqual({ text: 'bye bye bye', count: 3 });
  });

  it('caseSensitive 只替换大小写完全一致的命中', () => {
    expect(run('Hello hello', 'hello', 'bye', { caseSensitive: true })).toEqual({ text: 'Hello bye', count: 1 });
  });

  it('字面量模式不解析 $1（按原文写入）', () => {
    expect(run('foo foo', 'foo', '$1')).toEqual({ text: '$1 $1', count: 2 });
  });

  it('跨行逐个替换，空查询不动文本', () => {
    expect(run('a\nb\na', 'a', 'x')).toEqual({ text: 'x\nb\nx', count: 2 });
    expect(run('a', '', 'x')).toEqual({ text: 'a', count: 0 });
  });

  it('CRLF 行尾原样保留', () => {
    expect(run('a\r\nb\r\n', 'a', 'x')).toEqual({ text: 'x\r\nb\r\n', count: 1 });
  });
});

describe('replacePattern — 正则替换串', () => {
  it('$1 分组引用 + 多个匹配', () => {
    expect(run('const a = 1; const b = 2;', 'const (\\w+) = (\\d+)', 'let $1: number = $2', { regex: true })).toEqual({
      text: 'let a: number = 1; let b: number = 2;',
      count: 2,
    });
  });

  it('$& / $$ / $0 语义', () => {
    expect(run('a1 b2', '(\\d+)', '[$&]$$', { regex: true })).toEqual({ text: 'a[1]$ b[2]$', count: 2 });
    expect(run('a1', '(\\d+)', '$0$0', { regex: true })).toEqual({ text: 'a11', count: 1 });
    // $$ 转义的字面量 $ 不得把后面的 0 再当成 $0。
    expect(run('a1', '(\\d+)', '$$0', { regex: true })).toEqual({ text: 'a$0', count: 1 });
  });

  it('命名分组 $<name>', () => {
    expect(run('key=1', '(?<key>\\w+)=(\\d+)', '$<key>: $2', { regex: true })).toEqual({ text: 'key: 1', count: 1 });
  });

  it('不存在的分组按 JS 语义：数字分组保留字面量、两位分组回退一位、命名分组为空串', () => {
    expect(run('x', 'x', '[$2]', { regex: true })).toEqual({ text: '[$2]', count: 1 });
    expect(run('x', '(x)', '[$10]', { regex: true })).toEqual({ text: '[x0]', count: 1 });
    expect(run('x', '(?<a>x)', '[$<missing>]', { regex: true })).toEqual({ text: '[]', count: 1 });
  });

  it('\\n / \\t 转义在正则模式下生效', () => {
    expect(run('a', 'a', 'x\\ny', { regex: true })).toEqual({ text: 'x\ny', count: 1 });
    expect(run('a', 'a', 'x\\ty', { regex: true })).toEqual({ text: 'x\ty', count: 1 });
  });

  it('行级 ^ / $ 锚点（不是整篇首尾）', () => {
    expect(run('foo\nbar\nfoo', '^foo$', 'baz', { regex: true })).toEqual({ text: 'baz\nbar\nbaz', count: 2 });
  });

  it('零宽匹配也能推进（不死循环）', () => {
    expect(run('aa', '(?=a)', 'X', { regex: true })).toEqual({ text: 'XaXa', count: 2 });
  });

  it('\\u / \\U 大小写操作符只作用于紧随的 $N', () => {
    expect(run('hello world', '(\\w+)', '\\u$1', { regex: true })).toEqual({ text: 'Hello World', count: 2 });
    expect(run('hello world', '(\\w+)', '\\U$1', { regex: true })).toEqual({ text: 'HELLO WORLD', count: 2 });
  });

  it('匹配数超上限时抛错（调用方跳过整文件，绝不写半截）', () => {
    const text = 'a'.repeat(REPLACE_MAX_MATCHES_PER_FILE + 1);
    expect(() => run(text, 'a', 'b')).toThrow(ReplaceMatchLimitError);
  });
});

describe('replacePattern — 保留大小写', () => {
  it('全大写 / 全小写 / 首字母大写三种形态', () => {
    expect(run('hello Hello HELLO', 'hello', 'goodbye', { preserveCase: true })).toEqual({
      text: 'goodbye Goodbye GOODBYE',
      count: 3,
    });
  });

  it('连字符分段按段保留形态', () => {
    expect(buildReplaceStringWithCasePreserved('Foo-Bar', 'baz-qux')).toBe('Baz-Qux');
    expect(buildReplaceStringWithCasePreserved('FOO-BAR', 'baz-qux')).toBe('BAZ-QUX');
  });

  it('下划线分段按段保留形态', () => {
    expect(buildReplaceStringWithCasePreserved('foo_bar', 'baz_qux')).toBe('baz_qux');
    expect(buildReplaceStringWithCasePreserved('FOO_BAR', 'baz_qux')).toBe('BAZ_QUX');
  });

  it('保留大小写与 $1 分组同时生效', () => {
    expect(run('Hello', 'hello', 'bye $&', { regex: true, preserveCase: true })).toEqual({
      text: 'Bye Hello',
      count: 1,
    });
  });
});
