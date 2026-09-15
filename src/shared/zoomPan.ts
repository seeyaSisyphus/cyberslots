/**
 * zoomPan — HTML 预览放大弹窗的「缩放 / 平移手势数学」唯一真源（纯函数）。
 *
 * 背景：提示里的 html 代码块渲染成预览卡后，桌面端点开成大弹窗看（滚轮缩放 +
 * 拖拽平移 + 双击复位/放大），手机端是单指拖拽 + 双指捏合。两端 UI 壳完全不同，
 * 但「手势 → 变换」的数学只要各写一份就必然漂移：默认适配倍率、边界吸附位置、
 * 捏合锚点手感会 PC 一套手机一套。故把全部变换数学下沉到本文件，两端只保留
 * 事件绑定与 CSS 渲染；本文件零平台依赖、零 import（无 react / DOM / node 内置），
 * 手机端经 @shared 别名与桌面端共用同一份源码。
 *
 * 坐标语义（冻结，两端渲染必须按此实现）：
 *   - 舞台（view）= 可视区；内容（content）= 被变换元素，其尺寸是「未缩放」尺寸
 *     （HTML 预览里 = iframe 宽度 × 文档真实高度）。
 *   - ZoomPoint 恒相对「舞台中心」度量：舞台中心为原点，x 向右为正、y 向下为正。
 *   - 变换 ZoomTransform = { scale, x, y }：内容中心与舞台中心重合时为
 *     { scale: 1, x: 0, y: 0 }；x / y 是内容中心相对舞台中心的像素平移。
 *     渲染侧等价 CSS：内容绝对定位到舞台中心，再
 *     transform: translate(x px, y px) scale(scale)，transform-origin: center。
 *     于是内容局部点 u（相对内容中心）的舞台坐标 = (x + scale * u.x, y + scale * u.y)。
 *
 * 边界与退化约定：
 *   - 缩放恒夹在 [min, max]（缺省 ZOOM_LIMITS）；缩放值非有限（NaN / Infinity）
 *     一律取 min 兜底 —— 宁可退到最小可见，也绝不把 NaN 变换传给渲染层。
 *   - 平移只在「缩放后内容大于舞台」的轴上放开：|offset| ≤ (scaled - view) / 2；
 *     内容不大于舞台的轴锁 0（居中，不允许拖出空隙）。
 *   - zoomAround / pinchUpdate / applyPan 刻意不做平移夹紧：捏合与滚轮过程中允许
 *     短暂越界，由调用方随后 clampTransform 吸附，避免每帧被边界拽住产生粘滞感。
 *   - 除 applyPan 忠实透传 t 自身的平移分量外，其余导出函数在退化输入
 *     （NaN / Infinity / 零尺寸）下仍返回有限值兜底（0 / min / 1）。
 */

export interface ZoomTransform {
  /** 缩放倍率（1 = 原始尺寸），恒定夹在 [min, max]。 */
  scale: number;
  /** 内容中心相对舞台中心的水平平移（像素），向右为正。 */
  x: number;
  /** 内容中心相对舞台中心的垂直平移（像素），向下为正。 */
  y: number;
}

/** 相对「舞台中心」的坐标点（锚点一律用这个坐标系）。 */
export interface ZoomPoint {
  x: number;
  y: number;
}

/** 二维尺寸：舞台可视区 / 内容未缩放尺寸。 */
export interface ZoomSize {
  width: number;
  height: number;
}

/** 缩放边界覆盖（缺省取 ZOOM_LIMITS.min / max）。 */
export interface ZoomLimits {
  min?: number;
  max?: number;
}

/** 两端共用的缺省参数：夹紧区间、按钮步进、双击倍率、滚轮灵敏度。 */
export const ZOOM_LIMITS: { min: number; max: number; step: number; doubleTap: number; wheelSensitivity: number } = {
  min: 0.25,
  max: 6,
  step: 1.25,
  doubleTap: 2.5,
  wheelSensitivity: 0.0015,
};

/** 有限值兜底：非有限一律取 fallback。 */
function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

/** 归一化边界：非有限成员回落缺省；min > max 时交换，保证夹紧方向可控。 */
function resolveLimits(limits?: ZoomLimits): { min: number; max: number } {
  const min = finiteOr(limits?.min ?? ZOOM_LIMITS.min, ZOOM_LIMITS.min);
  const max = finiteOr(limits?.max ?? ZOOM_LIMITS.max, ZOOM_LIMITS.max);
  return min <= max ? { min, max } : { min: max, max: min };
}

/** 夹紧缩放倍率；非有限值取 min（见文件头退化约定）。 */
export function clampScale(value: number, limits?: ZoomLimits): number {
  const { min, max } = resolveLimits(limits);
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/** 单轴平移夹紧：内容不大于舞台 → 锁 0（居中）；否则以半空隙为界；尺寸非有限 → 锁 0。 */
function clampAxisOffset(offset: number, scaledSize: number, viewSize: number): number {
  if (!Number.isFinite(offset) || !Number.isFinite(scaledSize) || !Number.isFinite(viewSize)) return 0;
  if (scaledSize <= viewSize) return 0;
  const limit = (scaledSize - viewSize) / 2;
  if (offset > limit) return limit;
  if (offset < -limit) return -limit;
  return offset;
}

/**
 * 把变换夹回「舞台 + 内容」允许的范围：先夹缩放，再按缩放后尺寸逐轴夹平移。
 * 内容比舞台小的轴回中（x / y = 0）；大的轴最多露出 (scaled - view) / 2。
 */
export function clampTransform(
  t: ZoomTransform,
  view: ZoomSize,
  content: ZoomSize,
  limits?: ZoomLimits,
): ZoomTransform {
  const scale = clampScale(t.scale, limits);
  return {
    scale,
    x: clampAxisOffset(t.x, content.width * scale, view.width),
    y: clampAxisOffset(t.y, content.height * scale, view.height),
  };
}

/**
 * 以 anchor（相对舞台中心）为不动点缩放：缩放前后，anchor 下的内容点都停在 anchor。
 * 不做平移夹紧（调用方随后 clampTransform）。
 */
export function zoomAround(t: ZoomTransform, nextScale: number, anchor: ZoomPoint, limits?: ZoomLimits): ZoomTransform {
  const s = clampScale(nextScale, limits);
  const ax = finiteOr(anchor.x, 0);
  const ay = finiteOr(anchor.y, 0);
  if (!Number.isFinite(t.scale) || t.scale <= 0) {
    // 退化基态：无从反解内容点，退化为「把内容中心移到 anchor」，仍返回有限值。
    return { scale: s, x: ax, y: ay };
  }
  const ux = (ax - finiteOr(t.x, 0)) / t.scale;
  const uy = (ay - finiteOr(t.y, 0)) / t.scale;
  return { scale: s, x: ax - s * ux, y: ay - s * uy };
}

/**
 * 双指手势（捏合 + 中点跟手）的每帧变换：距离比映射缩放；
 * 用 start.anchor 反解内容点、落到 current.anchor（既缩放又跟随双指中点，天然支持边捏边拖）。
 */
export function pinchUpdate(
  base: ZoomTransform,
  start: { distance: number; anchor: ZoomPoint },
  current: { distance: number; anchor: ZoomPoint },
  limits?: ZoomLimits,
): ZoomTransform {
  if (!Number.isFinite(start.distance) || start.distance <= 0) return { ...base };
  const s = clampScale(base.scale * (current.distance / start.distance), limits);
  const currentX = finiteOr(current.anchor.x, 0);
  const currentY = finiteOr(current.anchor.y, 0);
  if (!Number.isFinite(base.scale) || base.scale <= 0) {
    return { scale: s, x: currentX, y: currentY };
  }
  const ux = (finiteOr(start.anchor.x, 0) - finiteOr(base.x, 0)) / base.scale;
  const uy = (finiteOr(start.anchor.y, 0) - finiteOr(base.y, 0)) / base.scale;
  return { scale: s, x: currentX - s * ux, y: currentY - s * uy };
}

/** 滚轮 / 触控板：向上滚（deltaY < 0）放大、向下滚缩小，指数映射后夹紧。 */
export function wheelScale(current: number, deltaY: number, limits?: ZoomLimits): number {
  if (!Number.isFinite(deltaY)) return clampScale(current, limits);
  const scaled = current * Math.exp(-deltaY * ZOOM_LIMITS.wheelSensitivity);
  if (Number.isFinite(scaled)) return clampScale(scaled, limits);
  // 指数溢出（极端 deltaY）：按方向直接钳到对应边界，不被 clampScale 的非有限兜底反向钳到 min。
  const { min, max } = resolveLimits(limits);
  return scaled > 0 ? max : min;
}

/** 尺寸是否可参与比例计算（两轴都为正且有限）。 */
function isUsableSize(size: ZoomSize): boolean {
  return Number.isFinite(size.width) && size.width > 0 && Number.isFinite(size.height) && size.height > 0;
}

/** 比例值统一收口：上限 maxScale（缺省 max），下限 ZOOM_LIMITS.min。 */
function clampRatio(value: number, maxScale?: number): number {
  const cap = maxScale === undefined ? ZOOM_LIMITS.max : finiteOr(maxScale, ZOOM_LIMITS.max);
  const capped = Number.isFinite(value) ? Math.min(value, cap) : ZOOM_LIMITS.min;
  return Math.max(capped, ZOOM_LIMITS.min);
}

/** 整体适配（contain）：两轴都装进舞台；尺寸退化返回 1。 */
export function fitScale(view: ZoomSize, content: ZoomSize, maxScale?: number): number {
  if (!isUsableSize(view) || !isUsableSize(content)) return 1;
  return clampRatio(Math.min(view.width / content.width, view.height / content.height), maxScale);
}

/** 仅按宽度适配（fit width）：高度无视；尺寸退化返回 1。 */
export function fitWidthScale(view: ZoomSize, content: ZoomSize, maxScale?: number): number {
  if (!isUsableSize(view) || !isUsableSize(content)) return 1;
  return clampRatio(view.width / content.width, maxScale);
}

/** 平移：只加位移，不夹紧、不改缩放；dx / dy 非有限则保持原值。 */
export function applyPan(t: ZoomTransform, dx: number, dy: number): ZoomTransform {
  return {
    scale: t.scale,
    x: t.x + (Number.isFinite(dx) ? dx : 0),
    y: t.y + (Number.isFinite(dy) ? dy : 0),
  };
}

/** 两点是否都是有限坐标。 */
function isFinitePoint(p: ZoomPoint): boolean {
  return Number.isFinite(p.x) && Number.isFinite(p.y);
}

/** 欧氏距离；任一输入含非有限分量 → 0（手势层直接用，避免把 NaN 送进 pinchUpdate）。 */
export function distance(a: ZoomPoint, b: ZoomPoint): number {
  if (!isFinitePoint(a) || !isFinitePoint(b)) return 0;
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** 两点中点；任一输入含非有限分量 → 原点。 */
export function midpoint(a: ZoomPoint, b: ZoomPoint): ZoomPoint {
  if (!isFinitePoint(a) || !isFinitePoint(b)) return { x: 0, y: 0 };
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/**
 * 顶部对齐（打开弹窗 / 适应宽度 / 重置时的初始位姿）：横向居中，纵向把内容
 * **顶边贴住舞台顶边**（长文档一打开就看到开头，而不是被垂直居中到中段）。
 * 内容比舞台矮时纵向本就无处可滚，等价居中（y = 0）。
 */
export function topAlignedTransform(
  view: ZoomSize,
  content: ZoomSize,
  scale?: number,
  limits?: ZoomLimits,
): ZoomTransform {
  const resolved = clampScale(scale === undefined ? fitWidthScale(view, content) : scale, limits);
  const overflowY = Math.max(0, (content.height * resolved - view.height) / 2);
  // 注意符号：本画布的 y 是**内容中心相对舞台中心的向下平移量**（不是 scrollTop）。
  // 长文档要看到开头，必须把内容整体**下移** → y = +溢出/2（顶边正好贴舞台顶边）；
  // 取负值会把内容再往上推 溢出/2，看到的是文档末尾。
  return clampTransform({ scale: resolved, x: 0, y: overflowY }, view, content, limits);
}
