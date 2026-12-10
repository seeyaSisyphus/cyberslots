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

import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { useAirspaceIntersection, useLayoutWake } from '../hooks/useAirspaceIntersection';
import { useDismissOnAncestorScroll } from '../hooks/useDismissOnAncestorScroll';
import { useLayerParentScope, useLayerRoots } from '../layers/LayerScope';
import { nextLayerSeq, zPriorityOf } from '../layers/layerStore';
import { useSidebarOverlay, useSidebarPeekLock } from './sidebar/SidebarOverlayContext';

const activePopoverKeys = new Set<object>();

/** 是否有任一非离场态的 PopoverSurface 正在显示（供快捷键隔离守卫复用）。 */
export function anyPopoverSurfaceOpen(): boolean {
  return activePopoverKeys.size > 0;
}

export type PopoverAlign =
  | 'bottom-start'
  | 'bottom-end'
  | 'top-start'
  | 'top-end'
  | 'left-end'
  | 'right-start'
  | 'right-end';

const POSITION_POLL_MS = 250;
const EDGE_GAP = 8;
/**
 * LayerRoot(scope="window") 占据 document.body zIndex=60（WINDOW_ROOT_Z）。
 * 当 PopoverSurface 在 window scope（如 Quick Zoom / window DialogFrame）内打开时，
 * 仍 portal 到 document.body，必须把遮罩与面板层叠抬升到 60 之上，避免被父弹窗盖住。
 */
const WINDOW_POPOVER_BACKDROP_Z = 65;
const WINDOW_POPOVER_Z = 70;
const WINDOW_ROOT_Z = 60;

/**
 * 折叠态悬停浮出侧栏宿主处于 hostZ（如 30）；其内门户菜单仍挂载在 document.body，
 * 必须把遮罩与面板等比抬升到 (hostZ, WINDOW_ROOT_Z) 区间：既压过侧栏本体，
 * 又保持遮罩 < 主菜单 < 二级子菜单顺序，且永不越过 window 级 layer root (60)。
 */
function elevateAboveOverlayHost(priority: number, hostZ: number): number {
  if (priority >= WINDOW_ROOT_Z) return priority;
  return Math.min(WINDOW_ROOT_Z - 1, Math.max(priority, hostZ + Math.max(1, Math.ceil(priority / 2))));
}

type AnchorRect = { left: number; top: number; right: number; bottom: number };
type PopoverStyle = CSSProperties & { '--popover-avail-h'?: string };

function computePosition(anchor: AnchorRect, align: PopoverAlign, gap: number): PopoverStyle {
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
    case 'right-start':
      // 向右展开（dsh 模式子菜单 / 齿轮二级菜单）：菜单左缘贴锚点右缘，顶边对齐。
      return { top: anchor.top, left: anchor.right + gap };
    case 'right-end':
      // 向右展开且底边对齐（齿轮「主题」这类向下压的二级菜单）。
      return { bottom: vh - anchor.bottom + gap, left: anchor.right + gap };
  }
}

function samePosition(a: PopoverStyle, b: PopoverStyle): boolean {
  return (
    a.top === b.top &&
    a.left === b.left &&
    a.right === b.right &&
    a.bottom === b.bottom &&
    a['--popover-avail-h'] === b['--popover-avail-h']
  );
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
  fitViewport = false,
  flipMinBelow = 0,
  onDismiss,
  source = 'popover',
  children,
}: {
  /** 传动画值（open || leaving），让 reason 与离场动画都活到面板卸载。 */
  open: boolean;
  /** 元素锚点（按钮 / 行 / 行卡片）。 */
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
  /**
   * 视口自适应：面板测量后若向下越出视口、且上方空间更宽裕则翻转到锚点上方；
   * 水平方向同样按面板实测宽度夹进视口。默认关闭（迁移既有调用点不改行为）。
   */
  fitViewport?: boolean;
  /**
   * 与 fitViewport 配合的「翻转阈值」：锚点下方可用高度低于该值、且上方更宽裕时
   * 强制向上翻转（契约「上下文浮层防遮挡」要求右键菜单下方不足 430px 即 Flip-Up，
   * 而不是等菜单真的放不下才翻）。
   */
  flipMinBelow?: number;
  /** 提供时渲染透明遮罩并点击关闭。 */
  onDismiss?: () => void;
  source?: string;
  children: ReactNode;
}): JSX.Element | null {
  const popRef = useRef<HTMLDivElement>(null);
  const parentScope = useLayerParentScope();
  const wake = useLayoutWake();
  const [position, setPosition] = useState<PopoverStyle>({ top: EDGE_GAP, right: EDGE_GAP });

  const measure = useCallback((): void => {
    const anchorEl = anchorRef.current?.isConnected ? anchorRef.current : null;
    const anchor: AnchorRect | null = anchorEl ? anchorEl.getBoundingClientRect() : null;
    if (!anchor) {
      // 锚点缺失只发生在瞬时挂载：放右上角，绝不落在 (0,0)。
      setPosition((prev) => (samePosition(prev, { top: EDGE_GAP, right: EDGE_GAP }) ? prev : { top: EDGE_GAP, right: EDGE_GAP }));
      return;
    }
    let next = computePosition(anchor, align, gap);
    const panel = popRef.current;
    if (fitViewport && panel) {
      const vh = window.innerHeight;
      const vw = window.innerWidth;
      const h = panel.offsetHeight;
      const w = panel.offsetWidth;
      if (next.top !== undefined) {
        const below = vh - EDGE_GAP - (anchor.bottom + gap);
        const needsFlip = h > below || (flipMinBelow > 0 && below < flipMinBelow);
        if (needsFlip) {
          const above = anchor.top - gap - EDGE_GAP;
          if (above > below) {
            next = { ...next, top: undefined, bottom: vh - anchor.top + gap };
          }
        }
      }
      if (next.left !== undefined && w > 0) {
        const left = Number(next.left);
        next = { ...next, left: Math.max(EDGE_GAP, Math.min(left, vw - EDGE_GAP - w)) };
      } else if (next.right !== undefined && w > 0) {
        const right = Number(next.right);
        next = { ...next, right: Math.max(EDGE_GAP, Math.min(right, vw - EDGE_GAP - w)) };
      }
      const availH = next.bottom !== undefined
        ? Math.max(0, vh - EDGE_GAP - Number(next.bottom))
        : next.top !== undefined
          ? Math.max(0, vh - EDGE_GAP - Number(next.top))
          : undefined;
      if (availH !== undefined) {
        next = { ...next, '--popover-avail-h': `${availH}px` };
      }
    }
    setPosition((prev) => (samePosition(prev, next) ? prev : next));
  }, [anchorRef, align, gap, fitViewport, flipMinBelow]);

  useLayoutEffect(() => {
    if (!open) return;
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
  }, [open, measure, wake]);

  // fitViewport 需要面板实测尺寸才能决定翻转：每次提交后再量一次（samePosition
  // 守卫使其收敛，不会自激）。未开启时零额外成本。
  useLayoutEffect(() => {
    if (!open || !fitViewport) return;
    measure();
  });

  // 只在自身矩形真的伸进 dock 原生 view 区域时隐藏网页。
  useAirspaceIntersection(popRef, open, 'popover', source);
  // 有遮罩时才监听祖先滚动；hook 本身无条件调用（React Hook 规则）。
  useDismissOnAncestorScroll(open && !!onDismiss, anchorRef, popRef, onDismiss ?? noop);

  const roots = useLayerRoots();
  const inWindowScope = parentScope === 'window';
  const windowRoot = inWindowScope ? roots.window : null;
  const sidebarOverlay = useSidebarOverlay();
  const inSidebarOverlay = !!sidebarOverlay && !inWindowScope;
  useSidebarPeekLock(open && !!sidebarOverlay);

  const activeKeyRef = useRef({});
  useLayoutEffect(() => {
    const key = activeKeyRef.current;
    if (!open || leaving) {
      activePopoverKeys.delete(key);
      return;
    }
    activePopoverKeys.add(key);
    return () => {
      activePopoverKeys.delete(key);
    };
  }, [open, leaving]);

  const windowSeqRef = useRef<{ backdrop: number; panel: number }>({ backdrop: 0, panel: 0 });
  if (inWindowScope && windowRoot && open && windowSeqRef.current.panel === 0) {
    windowSeqRef.current = {
      backdrop: nextLayerSeq('window'),
      panel: nextLayerSeq('window'),
    };
  }
  useLayoutEffect(() => {
    if (!open || !inWindowScope || !windowRoot) {
      windowSeqRef.current = { backdrop: 0, panel: 0 };
    }
  }, [open, inWindowScope, windowRoot]);

  if (!open) return null;

  const backdropMotion = animated ? (leaving ? 'overlay-out' : 'overlay-in') : '';
  const panelMotion = animated ? (leaving ? 'pop-out pointer-events-none' : 'pop-in') : '';
  const priority = zPriorityOf(z);
  const backdropPriority = zPriorityOf(backdropZ);
  const windowSeqs = windowRoot
    ? windowSeqRef.current.panel
      ? windowSeqRef.current
      : { backdrop: nextLayerSeq('window'), panel: nextLayerSeq('window') }
    : null;
  const panelZ = windowRoot
    ? priority * 100000 + windowSeqs!.panel
    : inWindowScope
      ? Math.max(WINDOW_POPOVER_Z, priority)
      : inSidebarOverlay
        ? elevateAboveOverlayHost(priority, sidebarOverlay.hostZ)
        : undefined;
  const backdropZIndex = windowRoot
    ? priority * 100000 + windowSeqs!.backdrop
    : inWindowScope
      ? Math.min(panelZ! - 1, Math.max(WINDOW_POPOVER_BACKDROP_Z, backdropPriority))
      : inSidebarOverlay
        ? Math.min(panelZ! - 1, elevateAboveOverlayHost(backdropPriority, sidebarOverlay.hostZ))
        : undefined;
  const pointerRule: CSSProperties | undefined = windowRoot
    ? { pointerEvents: leaving ? 'none' : 'auto' }
    : undefined;
  const panelStyle: PopoverStyle =
    panelZ !== undefined ? { ...position, zIndex: panelZ, ...pointerRule } : position;
  const backdropStyle: CSSProperties | undefined =
    backdropZIndex !== undefined ? { zIndex: backdropZIndex, ...pointerRule } : undefined;
  const portalTarget = windowRoot ?? (typeof document !== 'undefined' ? document.body : null);
  if (!portalTarget) return null;

  // 原语自身就是合规路径：遮罩/面板的 airspace 由 useAirspaceIntersection 按真实
  // 相交自动登记；声明 safe 让 DEV 现场审计只盯运行期拼出来的裸 fixed 层。
  return createPortal(
    <>
      {onDismiss ? (
        <div
          data-airspace-safe="popover-surface"
          style={backdropStyle}
          className={`fixed inset-0 ${backdropZ} ${backdropMotion} ${backdropClassName}`}
          onClick={
            inWindowScope
              ? (e) => {
                  e.stopPropagation();
                  onDismiss();
                }
              : onDismiss
          }
        />
      ) : null}
      <div
        ref={popRef}
        data-airspace-popover
        data-airspace-safe="popover-surface"
        style={panelStyle}
        onClick={inWindowScope ? (e) => e.stopPropagation() : undefined}
        className={`fixed ${z} ${panelMotion} ${className}`}
      >
        {children}
      </div>
    </>,
    portalTarget,
  );
}
