/**
 * @vitest-environment node
 *
 * liveScreenGeometry 单测（契约 44）：
 * - 竖屏与纯 CSS 90° 横屏下的触控坐标 R(-90°) 逆变换与 contain 映射；
 * - 缩放平移钳位边界；
 * - 滚轮增量自然滚动方向（wheelDom=true 含横向 deltaX vs 老桌面兼容）。
 */
import { describe, expect, it } from 'vitest';

import { clampZoomOffset, computeWheelPayload, mapStagePoint, rotateScreenDelta } from './liveScreenGeometry';

describe('liveScreenGeometry（契约 44）', () => {
  it('竖屏 contain 映射：中心点与角点精确还原帧像素，黑边越界返回 null', () => {
    // 舞台 400×800，帧 1600×800（2:1），contain 后实际画幅 400×200，居中 top=300..500
    const rect = { left: 0, top: 0, width: 400, height: 800 };
    const nat = { w: 1600, h: 800 };
    const z = { scale: 1, x: 0, y: 0 };

    const center = mapStagePoint(200, 400, rect, nat, z, false);
    expect(center).toEqual({ x: 800, y: 400, lx: 200, ly: 400 });

    const topLeft = mapStagePoint(0, 300, rect, nat, z, false);
    expect(topLeft).toEqual({ x: 0, y: 0, lx: 0, ly: 300 });

    // 落在上方黑边（y=100）→ null
    expect(mapStagePoint(200, 100, rect, nat, z, false)).toBeNull();
  });

  it('CSS 顺时针 90° 横屏：触控落点执行 R(-90°) 逆变换，屏幕右上角对应画面左上角', () => {
    // 竖屏舞台 400×800；顺时针旋 90° 后包装层尺寸 800×400，恰好 1:1 铺满 1600×800（scale=0.5）
    // 顺时针 90° 后：画面的左上角 (0,0) 在屏幕右上角 (clientX=400, clientY=0)；
    // 画面的左下角 (0,800) 在屏幕左上角 (clientX=0, clientY=0)。
    const rect = { left: 0, top: 0, width: 400, height: 800 };
    const nat = { w: 1600, h: 800 };
    const z = { scale: 1, x: 0, y: 0 };

    const center = mapStagePoint(200, 400, rect, nat, z, true);
    expect(center).toEqual({ x: 800, y: 400, lx: 400, ly: 200 });

    const frameTopLeft = mapStagePoint(400, 0, rect, nat, z, true);
    expect(frameTopLeft).toEqual({ x: 0, y: 0, lx: 0, ly: 0 });

    const frameBottomRight = mapStagePoint(0, 800, rect, nat, z, true);
    expect(frameBottomRight).toEqual({ x: 1600, y: 800, lx: 800, ly: 400 });
  });

  it('rotateScreenDelta 与 clampZoomOffset 在横竖屏下严格对称', () => {
    expect(rotateScreenDelta(10, -25, false)).toEqual({ localDx: 10, localDy: -25 });
    expect(rotateScreenDelta(10, -25, true)).toEqual({ localDx: -25, localDy: -10 });

    const rect = { left: 0, top: 0, width: 400, height: 800 };
    const nat = { w: 1600, h: 800 };
    // scale=1 未放大时最多允许偏移 margin=60
    expect(clampZoomOffset({ scale: 1, x: 500, y: -500 }, rect, nat, true)).toEqual({ x: 60, y: -60 });
  });

  it('computeWheelPayload：wheelDom=true 手指上滑/左滑转为正 DOM 增量，老桌面保持原口径', () => {
    // 手指上滑（localDy = -20）+ 左滑（localDx = -15）→ DOM 正值（页面下滚、右滚）
    expect(computeWheelPayload(-15, -20, true)).toEqual({
      deltaX: 30,
      deltaY: 40,
      wheelMode: 'dom',
    });
    // 小横向抖动（|localDx| < 8）忽略 deltaX
    expect(computeWheelPayload(3, -20, true)).toEqual({
      deltaY: 40,
      wheelMode: 'dom',
    });
    // 老桌面兼容：不带 wheelMode、保持旧符号
    expect(computeWheelPayload(-15, -20, false)).toEqual({ deltaY: -40 });
  });
});
