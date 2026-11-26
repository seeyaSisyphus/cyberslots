/**
 * scrollReveal — 纯几何计算：把目标行居中滚动进列表容器可视区（零 DOM 依赖）。
 *
 * 只用于驱动容器自身的 `scrollTop`（绝不调用 `scrollIntoView()`，防止在带进场
 * 动画或外层嵌套滚动容器的 Sheet / Dropdown 里连带滚偏祖先视口）。
 */

export interface CenteredScrollMetrics {
  scrollTop: number;
  containerTop: number;
  containerHeight: number;
  scrollHeight: number;
  targetTop: number;
  targetHeight: number;
}

/** 计算将目标节点垂直居中于滚动容器时的目标 `scrollTop`（钳位在 `[0, maxTop]`）。 */
export function computeCenteredScrollTop(m: CenteredScrollMetrics): number {
  if (
    !Number.isFinite(m.scrollTop) ||
    !Number.isFinite(m.containerTop) ||
    !Number.isFinite(m.containerHeight) ||
    !Number.isFinite(m.scrollHeight) ||
    !Number.isFinite(m.targetTop) ||
    !Number.isFinite(m.targetHeight)
  ) {
    return 0;
  }
  if (m.containerHeight <= 0) return Math.max(0, m.scrollTop);
  if (m.scrollHeight <= m.containerHeight) return 0;
  const delta = m.targetTop - m.containerTop - (m.containerHeight - m.targetHeight) / 2;
  const maxTop = Math.max(0, m.scrollHeight - m.containerHeight);
  return Math.max(0, Math.min(maxTop, m.scrollTop + delta));
}
