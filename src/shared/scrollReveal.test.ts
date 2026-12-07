import { describe, expect, it } from 'vitest';

import { computeCenteredScrollTop } from './scrollReveal';

describe('computeCenteredScrollTop', () => {
  it('将位于列表深处的目标行垂直居中并钳位在可滚动区间内', () => {
    // 容器高 200，总内容高 800，当前 scrollTop=0；第 13 个条目落在 y=560..608（高 48）
    expect(
      computeCenteredScrollTop({
        scrollTop: 0,
        containerTop: 100,
        containerHeight: 200,
        scrollHeight: 800,
        targetTop: 100 + 560,
        targetHeight: 48,
      }),
    ).toBe(484);

    // 接近末尾时钳位到 maxTop (800 - 200 = 600)，不出现底部留白
    expect(
      computeCenteredScrollTop({
        scrollTop: 0,
        containerTop: 100,
        containerHeight: 200,
        scrollHeight: 800,
        targetTop: 100 + 750,
        targetHeight: 48,
      }),
    ).toBe(600);

    // 接近顶部时钳位到 0
    expect(
      computeCenteredScrollTop({
        scrollTop: 120,
        containerTop: 100,
        containerHeight: 200,
        scrollHeight: 800,
        targetTop: 100 - 100,
        targetHeight: 48,
      }),
    ).toBe(0);
  });

  it('无溢出或非法输入时安全返回 0 或保留原位置', () => {
    expect(
      computeCenteredScrollTop({
        scrollTop: 0,
        containerTop: 100,
        containerHeight: 300,
        scrollHeight: 200,
        targetTop: 150,
        targetHeight: 40,
      }),
    ).toBe(0);

    expect(
      computeCenteredScrollTop({
        scrollTop: Number.NaN,
        containerTop: 0,
        containerHeight: 200,
        scrollHeight: 800,
        targetTop: 300,
        targetHeight: 40,
      }),
    ).toBe(0);
  });
});

describe('computeCenteredScrollTop 边界', () => {
  it('容器高度为 0（未布局 / 隐藏）时保留当前 scrollTop，不强行居中', () => {
    expect(
      computeCenteredScrollTop({
        scrollTop: 320,
        containerTop: 0,
        containerHeight: 0,
        scrollHeight: 2000,
        targetTop: 900,
        targetHeight: 40,
      }),
    ).toBe(320);
    // 负的 scrollTop 仍钳到 0
    expect(
      computeCenteredScrollTop({
        scrollTop: -20,
        containerTop: 0,
        containerHeight: 0,
        scrollHeight: 2000,
        targetTop: 900,
        targetHeight: 40,
      }),
    ).toBe(0);
  });
});
