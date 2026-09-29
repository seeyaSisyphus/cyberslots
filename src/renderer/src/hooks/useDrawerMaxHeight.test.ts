// @vitest-environment jsdom
/**
 * useDrawerMaxHeight / computeDrawerMaxHeight 契约：
 * 底部抽屉可用高上界的纯数学 —— 决定「列表滚动区是否整个落在可视范围内」。
 *
 * 真实症状（2026-09-23 用户实测）：抽屉高度取 localStorage 偏好（上限 600），
 * 面板放不下时多出的部分被 DockReveal 的 overflow-clip 裁掉，内部 overflow-y-auto
 * 仍按自身高度滚动 → 列表底部永远滚不到。修法 = 按「面板高 − 固定兄弟 − 网页区保底」
 * 夹紧渲染高。本文件锁这条数学的边界，防回归（丢 hasGrower 保底 = 网页被挤没；
 * 把 grower 计成固定高 = 夹紧失效、症状复现）。
 */
import { describe, expect, it } from 'vitest';

import { computeDrawerMaxHeight, DRAWER_MIN_PAGE_H } from './useDrawerMaxHeight';

/** 兄弟行：网页面板占位（flex-1，grow=true）与固定行（页签栏等）。 */
const grower = { height: 0, grow: true };
const fixed = (height: number) => ({ height, grow: false });

describe('computeDrawerMaxHeight', () => {
  it('固定兄弟行从面板高里扣除，并给 flex-1 网页区留保底', () => {
    // 面板 728、页签栏 132、有网页区 → 728 − 132 − 120
    expect(computeDrawerMaxHeight(728, [fixed(132), grower])).toBe(728 - 132 - DRAWER_MIN_PAGE_H);
  });

  it('无 flex-1 兄弟时不扣网页保底（面板里只有固定行）', () => {
    expect(computeDrawerMaxHeight(500, [fixed(100)])).toBe(400);
  });

  it('grower 的实测高度不计入固定占用（否则会与 flex-1 网页形成收缩死循环）', () => {
    // grower 自身高度 300 必须被忽略：它的高度是抽屉高度的函数，不能作为输入
    const a = computeDrawerMaxHeight(700, [fixed(100), { height: 300, grow: true }]);
    const b = computeDrawerMaxHeight(700, [fixed(100), { height: 55, grow: true }]);
    expect(a).toBe(b);
    expect(a).toBe(700 - 100 - DRAWER_MIN_PAGE_H);
  });

  it('多个固定兄弟行累加（调试抽屉 + 下载抽屉 + 待验收条并存）', () => {
    expect(computeDrawerMaxHeight(800, [fixed(60), fixed(40), grower])).toBe(800 - 100 - DRAWER_MIN_PAGE_H);
  });

  it('空间不足时钳到 0，不返回负数', () => {
    expect(computeDrawerMaxHeight(200, [fixed(180), grower])).toBe(0);
    expect(computeDrawerMaxHeight(0, [grower])).toBe(0);
  });
});
