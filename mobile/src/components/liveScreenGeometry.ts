/**
 * liveScreenGeometry — 移动端实时画面观测层的纯几何与手势变换（契约 44 叶子）。
 *
 * - 纯 CSS 顺时针 90° 横屏：舞台包装层宽高互换 + `rotate(90deg)`；
 *   触控坐标、捏合平移与滚轮增量统一执行 R(-90°) 逆变换。
 * - 滚轮方向：与桌面协商 `wheelDom=true` 时采用标准 DOM WheelEvent 自然触控方向
 *   （手指上滑/左滑 = 正值，内容随手移动）；老桌面保持向后兼容口径。
 */

export interface StageRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface FrameSize {
  w: number;
  h: number;
}

export interface ZoomState {
  scale: number;
  x: number;
  y: number;
}

export interface MappedStagePoint {
  /** 帧像素坐标（发往桌面端反算 CSS 视口 / 桌面坐标）。 */
  x: number;
  y: number;
  /** 旋转包装层本地 CSS 像素坐标（绘制 0ms 点击涟漪用）。 */
  lx: number;
  ly: number;
}

/** 屏幕触控增量 → 画面本地坐标系增量（手动横屏执行 R(-90°) 逆变换）。 */
export function rotateScreenDelta(
  dx: number,
  dy: number,
  rotated: boolean,
): { localDx: number; localDy: number } {
  return rotated ? { localDx: dy, localDy: -dx } : { localDx: dx, localDy: dy };
}

/** 屏幕视口坐标 → 帧像素坐标（contain 适配 + 缩放/平移逆变换；越界返回 null）。 */
export function mapStagePoint(
  clientX: number,
  clientY: number,
  rect: StageRect,
  natural: FrameSize,
  zoom: ZoomState,
  rotated: boolean,
): MappedStagePoint | null {
  if (natural.w <= 0 || natural.h <= 0 || rect.width <= 0 || rect.height <= 0) return null;
  let px = clientX - rect.left;
  let py = clientY - rect.top;
  let boxW = rect.width;
  let boxH = rect.height;
  if (rotated) {
    // 包装层顺时针 90°：本地坐标 q = C2 + (dy, -dx)（C2 = 交换后的半宽半高）。
    const dx = px - rect.width / 2;
    const dy = py - rect.height / 2;
    px = rect.height / 2 + dy;
    py = rect.width / 2 - dx;
    boxW = rect.height;
    boxH = rect.width;
  }
  const base = Math.min(boxW / natural.w, boxH / natural.h);
  const scale = base * zoom.scale;
  const rw = natural.w * scale;
  const rh = natural.h * scale;
  const left = (boxW - rw) / 2 + zoom.x;
  const top = (boxH - rh) / 2 + zoom.y;
  const nx = (px - left) / rw;
  const ny = (py - top) / rh;
  if (nx < 0 || ny < 0 || nx > 1 || ny > 1) return null;
  return { x: nx * natural.w, y: ny * natural.h, lx: px, ly: py };
}

/** 缩放平移钳位：画面边缘不拖出视口过远（60px 余量）；手动横屏按宽高互换几何。 */
export function clampZoomOffset(
  zoom: ZoomState,
  rect: StageRect,
  natural: FrameSize,
  rotated: boolean,
  marginPx = 60,
): { x: number; y: number } {
  if (natural.w <= 0 || natural.h <= 0 || rect.width <= 0 || rect.height <= 0) {
    return { x: zoom.x, y: zoom.y };
  }
  const boxW = rotated ? rect.height : rect.width;
  const boxH = rotated ? rect.width : rect.height;
  const base = Math.min(boxW / natural.w, boxH / natural.h);
  const maxX = Math.max(0, (natural.w * base * zoom.scale - boxW) / 2) + marginPx;
  const maxY = Math.max(0, (natural.h * base * zoom.scale - boxH) / 2) + marginPx;
  return {
    x: Math.max(-maxX, Math.min(maxX, zoom.x)),
    y: Math.max(-maxY, Math.min(maxY, zoom.y)),
  };
}

/** 本地滑动增量 → 远程滚轮载荷（支持新桌面 DOM 自然方向 + 横向滚动，兼容老桌面）。 */
export function computeWheelPayload(
  localDx: number,
  localDy: number,
  wheelDom: boolean,
): { deltaX?: number; deltaY: number; wheelMode?: 'dom' } {
  if (wheelDom) {
    // 自然触控滚动：手指上滑（localDy < 0）→ 页面下滚（DOM deltaY > 0）。
    const deltaY = Math.round(-localDy * 2);
    const deltaX = Math.abs(localDx) >= 8 ? Math.round(-localDx * 2) : 0;
    return {
      deltaY,
      ...(deltaX !== 0 ? { deltaX } : {}),
      wheelMode: 'dom',
    };
  }
  return { deltaY: Math.round(localDy * 2) };
}
