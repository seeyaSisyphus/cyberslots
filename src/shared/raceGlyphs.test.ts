/**
 * raceGlyphs 单测 —— 骑手 path 的**字形契约**（双端唯一真源）。
 *
 * PRANCE_PATH 是手工精修过的视觉资产，此前桌面与手机各持一份逐字相同的副本 ——
 * 有人精修轮廓只改一端，两端骑手形态就会不一致。本文件不断言渲染（那由两端
 * 各自的 glyphs.render 用例负责），只钉住「被改坏了看得出来」所需的结构事实：
 *  ① 单条闭合子路径（1 个 M / 1 个 Z）—— 多一段或未闭合会让马缺腿或被填充成怪形；
 *  ② 全为二次贝塞尔（无 C 段）—— 精修用的是 Q 链，混入三次段会改变曲率手感；
 *  ③ 末段收在起点（首尾坐标一致），闭合无缺口；
 *  ④ 段数与字节长度 —— 精修必然改动它们，改动即应两端一起确认（本断言就是那次确认）。
 */

import { describe, expect, it } from 'vitest';

import { PRANCE_PATH } from './raceGlyphs';

const count = (re: RegExp): number => (PRANCE_PATH.match(re) ?? []).length;

describe('PRANCE_PATH — 骑手马匹剪影', () => {
  it('单条闭合子路径：1 个 M、1 个 Z', () => {
    expect(count(/M/g)).toBe(1);
    expect(count(/Z/g)).toBe(1);
    expect(PRANCE_PATH.startsWith('M11.73 1.42 ')).toBe(true);
    expect(PRANCE_PATH.trimEnd().endsWith('Z')).toBe(true);
  });

  it('全为二次贝塞尔（无 C 段）且段数固定为 212', () => {
    expect(count(/C/g)).toBe(0);
    expect(count(/Q/g)).toBe(212);
  });

  it('末段收在起点，闭合无缺口', () => {
    // 首点 (11.73 1.42) 即末段的终点 —— 少了这一步填充会出现缺口。
    expect(PRANCE_PATH.trimEnd().endsWith('Q11.71 1.45 11.73 1.42 Z')).toBe(true);
  });

  it('字节长度固定（精修轮廓必然改动它，改动须两端一起确认）', () => {
    expect(PRANCE_PATH.length).toBe(4894);
  });
});
