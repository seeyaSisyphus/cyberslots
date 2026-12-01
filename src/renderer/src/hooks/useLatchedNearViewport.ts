/**
 * useLatchedNearViewport — 「接近可视区才挂载、挂上就不再卸」的锁存判定。
 *
 * 用途：详细过程（CLI 风格）档把历史所有 `Worked for` 默认展开，长会话一次性挂载
 * 全部过程明细（工具卡 / 思考 / diff）会让打开会话与 Ctrl+O 切换卡顿。展开区先渲染
 * 一个定高占位，占位进入滚动容器可视区 ± `rootMargin` 时才挂载真实内容。
 *
 * - **锁存**：一旦判定为接近就恒为 true，滚走也不卸载 —— 反复挂卸会让上方高度来回
 *   变化、滚动跳动；只付「看过的部分」的成本，与标准档用户手动展开等价。
 * - **root 取最近的纵向滚动祖先**：隐式 root（视口）的 rootMargin 不会扩展中间滚动
 *   容器的裁剪，预加载边距会失效。
 * - 无 IntersectionObserver 的环境（jsdom 单测 / 极老内核）直接视为接近（全量挂载，
 *   行为回落到未优化前），绝不因探测失败把内容藏起来。
 */
import { useCallback, useEffect, useState } from 'react';

/** 预挂载边距：可视区上下各 1200px 内即挂载，滚动到达前已就绪。 */
export const NEAR_VIEWPORT_MARGIN = '1200px 0px';

function scrollParentOf(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY;
    if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') return p;
  }
  return null;
}

export function useLatchedNearViewport(
  enabled: boolean,
  rootMargin: string = NEAR_VIEWPORT_MARGIN,
): [ref: (el: HTMLElement | null) => void, near: boolean] {
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined');
  const [el, setEl] = useState<HTMLElement | null>(null);
  const ref = useCallback((node: HTMLElement | null) => setEl(node), []);
  useEffect(() => {
    if (!enabled || near || !el) return;
    if (typeof IntersectionObserver === 'undefined') {
      setNear(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          io.disconnect();
          setNear(true);
        }
      },
      { root: scrollParentOf(el), rootMargin },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [enabled, near, el, rootMargin]);
  return [ref, near];
}
