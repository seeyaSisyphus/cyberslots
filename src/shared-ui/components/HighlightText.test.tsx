// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { HighlightText } from './HighlightText';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('HighlightText', () => {
  it('query 为空或纯空白时原样返回文本且不渲染 mark', () => {
    act(() => root.render(<HighlightText text="Hello World" query="   " />));
    expect(container.textContent).toBe('Hello World');
    expect(container.querySelectorAll('mark').length).toBe(0);
  });

  it('不区分大小写高亮多处命中并保留前后原文', () => {
    act(() => root.render(<HighlightText text="Foo bar FOO baz" query=" foo " />));
    const marks = Array.from(container.querySelectorAll('mark')).map((m) => m.textContent);
    expect(marks).toEqual(['Foo', 'FOO']);
    expect(container.textContent).toBe('Foo bar FOO baz');
    expect(container.querySelector('mark')?.className).toContain('py-0.5');
  });

  it('无前缀直接命中与自定义 markClassName 正常工作', () => {
    act(() => root.render(<HighlightText text="abc123" query="abc" markClassName="custom-mark" />));
    const mark = container.querySelector('mark');
    expect(mark?.textContent).toBe('abc');
    expect(mark?.className).toBe('custom-mark');
    expect(container.textContent).toBe('abc123');
  });
});
