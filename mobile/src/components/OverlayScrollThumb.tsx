/**
 * OverlayScrollThumb — 手机端对话流 2px 纯浮层自动淡出滚动位置指示线。
 *
 * 设计约束（契约 96 / 315 / 357）：
 *  - `.session-scroll` 自身挂载 `.no-scrollbar`，滚动条槽位恒为 0px，保证提问气泡与正文
 *    宽度绝不因内容增减或滚动条显隐而发生 4px 跳变与重排换行；
 *  - 本组件挂在外层 `relative` 容器右缘（脱离 `.session-scroll` 盒模型，`pointer-events-none`），
 *    仅在用户真实滚动（或流式推进滚动）且可滚溢出一截时淡显，停手 600ms 自动淡出；
 *  - 几何（`height` + `translate3d`）与 `opacity` 全部经 `requestAnimationFrame` 直接写
 *    DOM ref，滚动期间**零 React 状态更新、零重渲染**。
 */

import { useEffect, useRef, type RefObject } from 'react';

/** 距顶/底安全内缩（避开圆角与顶底羽化边缘）。 */
const TRACK_PAD_PX = 6;
/** 最小可滚溢出量：微溢出（≤24px）不出指示线，防临界轻抖。 */
const MIN_OVERFLOW_PX = 24;
/** 滑块最短像素高，保证超长会话里依然清晰可辨。 */
const MIN_THUMB_PX = 24;
/** 停滚多久后自动淡出（对齐原生移动端 UIScrollView 观感）。 */
const IDLE_HIDE_MS = 600;

export interface OverlayScrollThumbProps {
  scrollRef: RefObject<HTMLElement | null>;
  /** 会话切换键：变更时立即隐去滑块并重置位置基线，防切会话首屏恢复滚动时误闪。 */
  sessionId: string;
}

/** 纯几何计算（导出供单测验证边界与比例）。 */
export function computeOverlayThumbMetrics(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
): { height: number; y: number } | null {
  if (clientHeight <= TRACK_PAD_PX * 2) return null;
  const maxScroll = scrollHeight - clientHeight;
  if (maxScroll <= MIN_OVERFLOW_PX) return null;

  const trackLen = Math.max(MIN_THUMB_PX, clientHeight - TRACK_PAD_PX * 2);
  const rawHeight = Math.round((clientHeight / scrollHeight) * trackLen);
  const height = Math.min(trackLen, Math.max(MIN_THUMB_PX, rawHeight));
  const ratio = Math.max(0, Math.min(1, scrollTop / maxScroll));
  const y = TRACK_PAD_PX + Math.round(ratio * (trackLen - height));
  return { height, y };
}

export function OverlayScrollThumb({ scrollRef, sessionId }: OverlayScrollThumbProps): JSX.Element {
  const thumbRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const scroller = scrollRef.current;
    const thumb = thumbRef.current;
    if (!scroller || !thumb) return;

    let raf = 0;
    let hideTimer: number | undefined;
    let visible = false;
    let lastTop = scroller.scrollTop;

    const setOpacity = (show: boolean): void => {
      if (visible === show) return;
      visible = show;
      thumb.style.opacity = show ? '1' : '0';
    };

    const syncGeometry = (): boolean => {
      const m = computeOverlayThumbMetrics(
        scroller.scrollTop,
        scroller.scrollHeight,
        scroller.clientHeight,
      );
      if (!m) {
        setOpacity(false);
        return false;
      }
      thumb.style.height = `${m.height}px`;
      thumb.style.transform = `translate3d(0, ${m.y}px, 0)`;
      return true;
    };

    // 切会话或挂载初始态：静默对齐基线，不显形。
    thumb.style.opacity = '0';
    lastTop = scroller.scrollTop;

    const armHide = (): void => {
      window.clearTimeout(hideTimer);
      hideTimer = window.setTimeout(() => {
        hideTimer = undefined;
        setOpacity(false);
      }, IDLE_HIDE_MS);
    };

    const flushScroll = (): void => {
      raf = 0;
      const topNow = scroller.scrollTop;
      const moved = Math.abs(topNow - lastTop) > 0.5;
      lastTop = topNow;
      if (!syncGeometry()) return;
      if (moved) {
        setOpacity(true);
        armHide();
      }
    };

    const onScroll = (): void => {
      if (!raf) raf = requestAnimationFrame(flushScroll);
    };

    const onResize = (): void => {
      lastTop = scroller.scrollTop;
      if (!visible) return;
      syncGeometry();
    };

    scroller.addEventListener('scroll', onScroll, { passive: true });
    const content = scroller.firstElementChild;
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(onResize);
      ro.observe(scroller);
      if (content) ro.observe(content);
    }

    return () => {
      scroller.removeEventListener('scroll', onScroll);
      ro?.disconnect();
      cancelAnimationFrame(raf);
      window.clearTimeout(hideTimer);
    };
  }, [scrollRef, sessionId]);

  return (
    <div
      ref={thumbRef}
      aria-hidden="true"
      data-overlay-scroll-thumb=""
      className="pointer-events-none absolute right-[2px] top-0 z-10 w-[2px] rounded-full"
      style={{
        opacity: 0,
        height: `${MIN_THUMB_PX}px`,
        transform: `translate3d(0, ${TRACK_PAD_PX}px, 0)`,
        background: 'color-mix(in srgb, var(--ink) 26%, transparent)',
        transition: 'opacity 220ms ease',
        willChange: 'transform, opacity',
      }}
    />
  );
}
