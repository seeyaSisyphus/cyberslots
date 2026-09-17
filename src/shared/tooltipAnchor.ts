/**
 * tooltipAnchor — tooltip 锚定矩形选择的纯逻辑（零平台依赖）。
 *
 * 背景（真实缺陷）：可换行的**内联元素**（聊天正文里折成两行的 `<a>`、行内路径 chip）
 * 调用 getBoundingClientRect() 拿到的是**所有行片段的并集矩形** —— 横跨整段文字宽度。
 * 用它居中/对齐会让 tooltip 飘到段落中部、悬在完全无关的文字上方（实测：链接
 * "03-architecture.md" 折行后，tip 落在整段中间而不是指针所在那一行）。
 *
 * 正解：改用 getClientRects() 的**逐行片段**，锚定「指针所在的那一片」；指针不在任何
 * 片段内（亚像素缝隙 / 滚动后指针略微出界 / 无指针）时，依次退回上一帧选中的片段、
 * 离指针最近的一片、首片。DOM 读取留在组件侧，这里只做纯几何决策，便于单测。
 */

/** 矩形最小结构（DOMRect / DOMRectReadOnly 满足，测试可传普通对象）。 */
export interface AnchorRectLike {
  top: number;
  left: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

/** 指针视口坐标。 */
export interface AnchorPointLike {
  x: number;
  y: number;
}

/** 点是否落在矩形内（含边界；内联片段之间存在亚像素缝隙，命中判定不做额外容差）。 */
export function isPointInRect(point: AnchorPointLike, rect: AnchorRectLike): boolean {
  return point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom;
}

/** 到矩形的最短距离平方（点在矩形内为 0，用于挑选最近片段）。 */
function rectDistanceSq(point: AnchorPointLike, rect: AnchorRectLike): number {
  const dx = point.x < rect.left ? rect.left - point.x : point.x > rect.right ? point.x - rect.right : 0;
  const dy = point.y < rect.top ? rect.top - point.y : point.y > rect.bottom ? point.y - rect.bottom : 0;
  return dx * dx + dy * dy;
}

/** 离指针最近的片段下标（rects 为空返回 -1）。 */
export function nearestRectIndex(rects: AnchorRectLike[], point: AnchorPointLike): number {
  let best = -1;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < rects.length; i += 1) {
    const rect = rects[i];
    if (!rect) continue;
    const dist = rectDistanceSq(point, rect);
    if (dist < bestDist) {
      bestDist = dist;
      best = i;
    }
  }
  return best;
}

/**
 * 选出锚定用的片段下标。优先级：
 *   1. 指针命中的片段（跨行内联元素只有这一片是用户真正悬停的那一行）；
 *   2. `preferredIndex`（上一帧选中的片段）—— 滚动/重排后指针可能落在片段缝隙里，
 *      此时保持原锚点，避免 tip 在缝隙处来回跳；
 *   3. 离指针最近的片段；
 *   4. 首片。
 * rects 为空返回 -1（调用方回落 getBoundingClientRect）。
 */
export function pickAnchorRectIndex(
  rects: AnchorRectLike[],
  pointer?: AnchorPointLike | null,
  preferredIndex?: number,
): number {
  if (rects.length === 0) return -1;
  if (pointer) {
    for (let i = 0; i < rects.length; i += 1) {
      const rect = rects[i];
      if (rect && isPointInRect(pointer, rect)) return i;
    }
  }
  if (preferredIndex != null && preferredIndex >= 0 && preferredIndex < rects.length) return preferredIndex;
  if (pointer) {
    const nearest = nearestRectIndex(rects, pointer);
    if (nearest >= 0) return nearest;
  }
  return 0;
}
