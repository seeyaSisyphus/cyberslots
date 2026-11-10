// @vitest-environment jsdom
/**
 * 侧栏定位滚动纯函数与 CSS 锚点。
 *
 * 2026-11-10 用户实测：总控台点击会话后，侧栏目标行贴底边 / 目标在折叠分组里
 * 时列表完全不滚。根因是 `scrollIntoView({ block: 'nearest' })` 的最小滚动语义，
 * 以及折叠组内层 `overflow: hidden` 被当成隐藏滚动容器。这里钉住新落点算法：
 * 目标行居中、首尾夹紧、已舒适则不动。
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  isRowInRevealComfort,
  measureRevealRow,
  readRevealMetrics,
  REVEAL_CONTEXT_PX,
  revealScrollTop,
  scrollRowIntoComfort,
  type RevealRowMetrics,
} from './revealScroll';

const metrics = (overrides: Partial<RevealRowMetrics> = {}): RevealRowMetrics => ({
  top: 1000,
  height: 32,
  viewportHeight: 400,
  scrollTop: 0,
  scrollHeight: 2000,
  ...overrides,
});

const rect = (top: number, height: number): DOMRect =>
  ({
    top,
    bottom: top + height,
    height,
    left: 0,
    right: 240,
    width: 240,
    x: 0,
    y: top,
    toJSON: () => ({}),
  }) as DOMRect;

const makeScroller = (opts: {
  scrollTop?: number;
  viewportHeight?: number;
  scrollHeight?: number;
  rectTop?: number;
} = {}): HTMLElement => {
  const el = document.createElement('div');
  el.scrollTop = opts.scrollTop ?? 0;
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => opts.viewportHeight ?? 400 });
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => opts.scrollHeight ?? 2000 });
  el.getBoundingClientRect = () => rect(opts.rectTop ?? 0, opts.viewportHeight ?? 400);
  return el;
};

describe('侧栏定位落点几何', () => {
  it('舒适区：上下都要留出上下文；贴顶/贴底都不算', () => {
    expect(isRowInRevealComfort(metrics({ top: 0, scrollTop: 0 }))).toBe(false);
    expect(isRowInRevealComfort(metrics({ top: REVEAL_CONTEXT_PX, scrollTop: 0 }))).toBe(true);
    expect(isRowInRevealComfort(metrics({ top: 400 - 32, scrollTop: 0 }))).toBe(false);
    expect(isRowInRevealComfort(metrics({ top: 400 - 32 - REVEAL_CONTEXT_PX, scrollTop: 0 }))).toBe(true);
    // 行比视口还高：不可能满足上下都留白。
    expect(isRowInRevealComfort(metrics({ top: 10, height: 500, viewportHeight: 400 }))).toBe(false);
    // 容器尚未布局（jsdom）：不做判断。
    expect(isRowInRevealComfort(metrics({ viewportHeight: 0 }))).toBe(true);
  });

  it('居中落点：行中线对齐视口中线', () => {
    // 1000 - (400 - 32) / 2 = 816
    expect(revealScrollTop(metrics())).toBe(816);
    // 夹到列表顶部
    expect(revealScrollTop(metrics({ top: 100 }))).toBe(0);
    // 夹到列表底部：max = 2000 - 400 = 1600
    expect(revealScrollTop(metrics({ top: 1900 }))).toBe(1600);
    // 无溢出
    expect(revealScrollTop(metrics({ scrollHeight: 400 }))).toBe(0);
  });

  it('目标行内容坐标不依赖 offsetParent 链（用 rect 差值 + scrollTop）', () => {
    const scroller = makeScroller({ scrollTop: 50, rectTop: 100 });
    const row = document.createElement('div');
    row.getBoundingClientRect = () => rect(300, 32);
    expect(measureRevealRow(scroller, row)).toEqual({ top: 250, height: 32 });
    expect(readRevealMetrics(scroller, row)).toMatchObject({
      top: 250,
      height: 32,
      viewportHeight: 400,
      scrollTop: 50,
      scrollHeight: 2000,
    });
  });

  it('已在舒适区不发滚动；不在舒适区只滚容器自身', () => {
    const scroller = makeScroller({ scrollTop: 700 });
    const row = document.createElement('div');
    const scrollTo = (scroller.scrollTo = vi.fn());
    row.getBoundingClientRect = () => rect(1000 - 700, 32);
    // 700 + 300 = 1000，行在 300..332，舒适区内。
    expect(scrollRowIntoComfort(scroller, row)).toBe(false);
    expect(scrollTo).not.toHaveBeenCalled();

    scroller.scrollTop = 0;
    row.getBoundingClientRect = () => rect(1000, 32);
    expect(scrollRowIntoComfort(scroller, row)).toBe(true);
    expect(scrollTo).toHaveBeenCalledWith({ top: 816, behavior: 'smooth' });
  });

  it('已到滚动极限时不重复写同一个位置（避免校正空转）', () => {
    const scroller = makeScroller({ scrollTop: 1600 });
    const row = document.createElement('div');
    const scrollTo = (scroller.scrollTo = vi.fn());
    // 行贴在视口底边（内容坐标 1968，居中会被夹到 max=1600，与当前 scrollTop 相同）。
    row.getBoundingClientRect = () => rect(368, 32);
    expect(scrollRowIntoComfort(scroller, row)).toBe(false);
    expect(scrollTo).not.toHaveBeenCalled();
  });
});

describe('折叠容器静态锚点', () => {
  it('group-collapse-inner 必须是 overflow: clip，不能是 hidden（否则成为隐藏滚动容器）', () => {
    const css = readFileSync(resolve(__dirname, '../../styles/index.css'), 'utf8');
    const block = css.match(/\.group-collapse > \.group-collapse-inner \{[\s\S]*?\}/)?.[0] ?? '';
    expect(block, '应存在 .group-collapse > .group-collapse-inner 规则').not.toBe('');
    expect(block).toMatch(/overflow:\s*clip/);
    expect(block).not.toMatch(/overflow:\s*hidden/);
  });
});
