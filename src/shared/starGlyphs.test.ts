/**
 * starGlyphs 单测 —— 两种星芒的**字形契约**（双端唯一真源）。
 *
 * 不断言浮点格式化产物（易随实现细节抖动），只钉住真正要紧的三件事：
 *  ① 段数正确（品牌星芒 4 段三次贝塞尔；轨道星 4 段 Q）；
 *  ② 圆心/中心对齐（轨道星首点 = (cx, cy-r)；品牌星中心恒为原点）；
 *  ③ 闭合（Z 收尾）—— 少一段或未闭合会让星「缺瓣」或被填充成怪形。
 */

import { describe, expect, it } from 'vitest';

import { orbitStarPath, starPath } from './starGlyphs';

describe('starPath — 品牌四角星芒 ✦（凹弧四瓣）', () => {
  it('4 段三次贝塞尔、中心在原点、闭合', () => {
    const d = starPath(4);
    expect((d.match(/C/g) ?? []).length).toBe(4);
    expect((d.match(/Q/g) ?? []).length).toBe(0);
    expect(d.startsWith('M 0 -4')).toBe(true);
    expect(d.trimEnd().endsWith('Z')).toBe(true);
  });

  it('半径缩放为线性（同一字形放大不换形）', () => {
    // 段数与结构不随 r 变；仅数值缩放
    for (const r of [0.7, 2.4, 12]) {
      const d = starPath(r);
      expect((d.match(/C/g) ?? []).length).toBe(4);
      expect(d).toContain(`${-r} 0`);
    }
  });
});

describe('orbitStarPath — 轨道小星（四段 Q 曲线）', () => {
  it('4 段 Q、首点在圆心正上方 (cx, cy-r)、闭合', () => {
    const d = orbitStarPath(2, 3, 4);
    expect((d.match(/Q/g) ?? []).length).toBe(4);
    expect((d.match(/C/g) ?? []).length).toBe(0);
    expect(d.startsWith('M 2 -1')).toBe(true);
    expect(d.trimEnd().endsWith('Z')).toBe(true);
  });

  it('与品牌星芒不同形（不得互换）', () => {
    expect(orbitStarPath(0, 0, 4)).not.toBe(starPath(4));
    expect(orbitStarPath(0, 0, 4)).toContain('Q');
  });
});
