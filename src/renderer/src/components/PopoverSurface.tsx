/**
 * PopoverSurface — 桌面锚定弹出层统一底座（airspace 统一契约）。
 *
 * 负责四件事：
 * 1. 定位：fixed portal 到 document.body，按 anchor 的实时 rect 计算位置；
 *    侧栏收展 / 面板开合 / dock focus / 窗口 resize 会移动锚点，位置随
 *    useLayoutWake 的 tick、transitionend/animationend 与 250ms 轮询同步，
 *    不会停在旧屏幕位置。
 * 2. airspace：只在自身矩形与 `[data-web-dock-placeholder]` 真实相交时登记
 *    popover reason（useAirspaceIntersection）。够不到 dock 的小菜单不隐藏网页。
 * 3. 动效：overlay-in/out（遮罩）+ pop-in/out（面板）由原语统一施加；
 *    调用方把自己的 leaving 传进来，离场期间 reason 与动画同寿。
 * 4. 遮罩点击关闭（onDismiss）与祖先滚动关闭（useDismissOnAncestorScroll）。
 *
 * **Esc 由调用方负责**：原语不抢键盘（既有各菜单的 Esc handler 保持原样）。
 * **z / backdropZ 由调用点显式透传**：迁移不得改变层叠。
 */

import { useLayoutEffect, useRef, useState, type CSSProperties, type RefObject, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { useAirspaceIntersection, useLayoutWake } from '../hooks/useAirspaceIntersection';
import { useDismissOnAncestorScroll } from '../hooks/useDismissOnAncestorScroll';

export type PopoverAlign = 'bottom-start' | 'bottom-end' | 'top-start' | 'top-end' | 'left-end';

const POSITION_POLL_MS = 250;
const EDGE_GAP = 8;

function computePosition(anchor: DOMRect, align: PopoverAlign, gap: number): CSSProperties {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  switch (align) {
    case 'bottom-start':
      return { top: anchor.bottom + gap, left: anchor.left };
    case 'bottom-end':
      return { top: anchor.bottom + gap, right: Math.max(EDGE_GAP, vw - anchor.right) };
    case 'top-start':
      return { bottom: vh - anchor.top + gap, left: anchor.left };
    case 'top-end':
      return { bottom: vh - anchor.top + gap, right: Math.max(EDGE_GAP, vw - anchor.right) };
    case 'left-end':
      // 向左展开：菜单右缘贴在锚点左缘再留 gap。
      return { top: anchor.top, right: Math.max(EDGE_GAP, vw - anchor.left + gap) };
  }
}

function samePosition(a: CSSProperties, b: CSSProperties): boolean {
  return a.top === b.top && a.left === b.left && a.right === b.right && a.bottom === b.bottom;
}

const noop = (): void => {};

export default function PopoverSurface({
  open,
  anchorRef,
  align = 'bottom-end',
  gap = 4,
  z = 'z-50',
  backdropZ = 'z-10',
  className = '',
  backdropClassName = '',
  leaving = false,
  animated = true,
  onDismiss,
  source = 'popover',
  children,
}: {
  /** 传动画值（open || leaving），让 reason 与离场动画都活到面板卸载。 */
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  align?: PopoverAlign;
  gap?: number;
  /** 面板层叠。迁移时显式传调用点既有 z。 */
  z?: string;
  /** 遮罩层叠（默认 z-10；WebBrowserPanel 传 z-40 保持原层叠）。 */
  backdropZ?: string;
  className?: string;
  /** 额外遮罩类（如底色）；动效类由 animated 统一施加。 */
  backdropClassName?: string;
  /** 传 useMenuAnimation().leaving；配合 animated 驱动 overlay-out / pop-out。 */
  leaving?: boolean;
  /** 默认 true；无动效调用点传 false（或自带动效类）。 */
  animated?: boolean;
  /** 提供时渲染透明遮罩并点击关闭。 */
  onDismiss?: () => void;
  source?: string;
  children: ReactNode;
}): JSX.Element | null {
  const popRef = useRef<HTMLDivElement>(null);
  const wake = useLayoutWake();
  const [position, setPosition] = useState<CSSProperties>({ top: EDGE_GAP, right: EDGE_GAP });

  useLayoutEffect(() => {
    if (!open) return;
    const measure = (): void => {
      const anchor = anchorRef.current;
      // 锚点缺失只发生在瞬时挂载：放右上角，绝不落在 (0,0)。
      const next = anchor
        ? computePosition(anchor.getBoundingClientRect(), align, gap)
        : { top: EDGE_GAP, right: EDGE_GAP };
      setPosition((prev) => (samePosition(prev, next) ? prev : next));
    };
    measure();
    // 侧栏/dock 的 300ms 纯位移动画没有 resize 事件，靠 transition/animation
    // 结束事件 + 轮询把位置追上；wake 变化（effect 重跑）即时对齐。
    const onMotionEnd = (): void => measure();
    document.addEventListener('transitionend', onMotionEnd, true);
    document.addEventListener('animationend', onMotionEnd, true);
    const timer = window.setInterval(measure, POSITION_POLL_MS);
    return () => {
      document.removeEventListener('transitionend', onMotionEnd, true);
      document.removeEventListener('animationend', onMotionEnd, true);
      window.clearInterval(timer);
    };
  }, [open, align, gap, anchorRef, wake]);

  // 只在自身矩形真的伸进 dock 原生 view 区域时隐藏网页。
  useAirspaceIntersection(popRef, open, 'popover', source);
  // 有遮罩时才监听祖先滚动；hook 本身无条件调用（React Hook 规则）。
  useDismissOnAncestorScroll(open && !!onDismiss, anchorRef, popRef, onDismiss ?? noop);

  if (!open) return null;

  const backdropMotion = animated ? (leaving ? 'overlay-out' : 'overlay-in') : '';
  const panelMotion = animated ? (leaving ? 'pop-out pointer-events-none' : 'pop-in') : '';

  // 原语自身就是合规路径：遮罩/面板的 airspace 由 useAirspaceIntersection 按真实
  // 相交自动登记；声明 safe 让 DEV 现场审计只盯运行期拼出来的裸 fixed 层。
  return createPortal(
    <>
      {onDismiss ? (
        <div
          data-airspace-safe="popover-surface"
          className={`fixed inset-0 ${backdropZ} ${backdropMotion} ${backdropClassName}`}
          onClick={onDismiss}
        />
      ) : null}
      <div
        ref={popRef}
        data-airspace-popover
        data-airspace-safe="popover-surface"
        style={position}
        className={`fixed ${z} ${panelMotion} ${className}`}
      >
        {children}
      </div>
    </>,
    document.body,
  );
}
