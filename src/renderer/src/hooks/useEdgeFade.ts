import { useEffect, useRef, useState } from 'react';

export type EdgeFadeAxis = 'x' | 'y';

export interface EdgeFadeState<T extends HTMLElement = HTMLElement> {
  ref: React.RefObject<T>;
  /** y 轴为顶部，x 轴为左侧。 */
  start: boolean;
  /** y 轴为底部，x 轴为右侧。 */
  end: boolean;
  /** 内容是否超出滚动视口。 */
  overflowing: boolean;
}

/**
 * useEdgeFade — 滚动容器边缘状态：某方向还有可滚内容时才淡出，滚到尽头
 * 恢复实边。只返回布尔状态，不提供 mask-image：mask 会把整棵文本子树提成
 * 独立合成层，小字号会丢失 ClearType（项目既有决策，见 index.css 注释）。
 * 渐隐由覆盖在滚动容器上的 bg 渐变遮罩绘制。
 */
export function useEdgeFade<T extends HTMLElement = HTMLElement>(
  axis: EdgeFadeAxis = 'y',
  tolerance = 4,
): EdgeFadeState<T> {
  const ref = useRef<T>(null);
  const [edges, setEdges] = useState({ start: false, end: false, overflowing: false });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = (): void => {
      const overflowing = axis === 'x' ? el.scrollWidth > el.clientWidth + 1 : el.scrollHeight > el.clientHeight + 1;
      const start = axis === 'x' ? el.scrollLeft > tolerance : el.scrollTop > tolerance;
      const end =
        axis === 'x'
          ? el.scrollLeft < el.scrollWidth - el.clientWidth - tolerance
          : el.scrollTop < el.scrollHeight - el.clientHeight - tolerance;
      setEdges((prev) =>
        prev.start === start && prev.end === end && prev.overflowing === overflowing
          ? prev
          : { start, end, overflowing },
      );
    };
    update();
    el.addEventListener('scroll', update, { passive: true });
    // ResizeObserver 缺失（jsdom 等）时只保留 scroll/内容变更两条刷新路径 —— 与
    // Tip / HtmlPreviewZoom 同一守卫口径：缺观察器只丢"容器尺寸变化"这一条触发，
    // 渐隐本身是纯装饰，不该因此把整个组件打崩。
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : null;
    ro?.observe(el);
    // 内容动态增减（tab 增删、列表行加载）不触发 scroll/resize 时也要刷新。
    const mo = new MutationObserver(update);
    mo.observe(el, { childList: true, subtree: true });
    return () => {
      el.removeEventListener('scroll', update);
      ro?.disconnect();
      mo.disconnect();
    };
  }, [axis, tolerance]);
  return {
    ref,
    start: edges.start,
    end: edges.end,
    overflowing: edges.overflowing,
  };
}
