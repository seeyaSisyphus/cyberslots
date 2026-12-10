/**
 * Tip — 自定义主题 tooltip，替代原生 title 属性。
 *
 * 包裹式用法：
 * ```tsx
 * <Tip content="复制代码" side="top">
 *   <button><Copy size={12} /></button>
 * </Tip>
 * ```
 *
 * 特性：
 * - portal 到 body（规避祖先 will-change/transform 造成的 fixed 偏移）
 * - getBoundingClientRect 定位 + 碰边翻转
 * - 400ms 进入延迟，100ms 淡出动画
 * - pointer-events: none（不拦截点击）；interactive 浮层（长列表/可滚动内容）改 auto，
 *   并允许指针从触发元素移入浮层后继续悬停/滚动（宽限 180ms，离开浮层才收起）
 * - 带指示箭头
 * - 支持 string | ReactNode content
 */

import {
  cloneElement,
  isValidElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';

import { isPointInRect, pickAnchorRectIndex, type AnchorPointLike, type AnchorRectLike } from '@shared/tooltipAnchor';

import { useAirspaceIntersection } from '../hooks/useAirspaceIntersection';
import { useDismissOnAncestorScroll } from '../hooks/useDismissOnAncestorScroll';
import { useSidebarPeekLock } from './sidebar/SidebarOverlayContext';

type Side = 'top' | 'bottom' | 'left' | 'right';
type Align = 'start' | 'center' | 'end';

const DELAY = 400;       // hover → 显示
const ARROW = 5;          // 箭头尺寸
const GAP = 4;            // 箭头尖到触发元素的间距
const EDGE_PAD = 8;       // 距视口边缘最小距离
const PANEL_GRACE = 180;  // interactive 浮层：指针离开触发元素后的宽限（够穿越间隙进浮层）
/** 可用空间下限：触发元素贴在视口边缘时理论剩余可能趋近 0，不能让内部滚动区被压成 0 高。 */
const MIN_AVAIL_H = 120;

/** pinOnClick 模式的全局单实例互斥槽：新开一个说明浮层时立即收起上一个，避免同屏叠多个气泡。 */
let activePinTipClose: (() => void) | null = null;

interface TipProps {
  content: ReactNode;
  /** 弹出方向，默认 top */
  side?: Side;
  /** 对齐，默认 center */
  align?: Align;
  /** 进入延迟 ms，默认 400 */
  delay?: number;
  /** 禁用 tooltip（条件性关闭） */
  disabled?: boolean;
  /** 强制单行（whitespace-nowrap），适合短文本 token 统计等不需要折行的场景 */
  nowrap?: boolean;
  /** 自定义最大宽度（默认 280；nowrap 时为 none） */
  maxWidth?: number | string;
  /** 仅在目标元素内容实际溢出截断（产生省略号或尺寸超出）时才显示 tooltip */
  onlyOverflow?: boolean;
  /**
   * 可交互浮层（默认 false）：浮层自身可滚动/可点击，指针可从触发元素移入浮层而不收起。
   * 用于长列表、目录结构等内容型浮层；普通文本提示保持 false（pointer-events: none 不拦截点击）。
   */
  interactive?: boolean;
  /**
   * 支持点击锁定常驻（默认 false）：
   * - hover 进入延迟后展开预览；点击触发器升级为锁定常驻（pinned，绝不反向闪退关闭，契约 136）；
   * - 锁定态下移出指针不关闭；再次点击触发器、点击外部、按 Esc（捕获阶段优先消费）或外层滚动容器滚动关闭；
   * - 自动启用 interactive 指针宽限接管（支持浮层内划选文本复制与滚动）与全局单实例互斥。
   */
  pinOnClick?: boolean;
  /** 内边距排版档位：默认 compact（4px 8px），card 用于多行说明卡（8px 12px） */
  variant?: 'compact' | 'card';
  /** 展开 / 锁定态变化通知（供 ⓘ 触发器同步高亮锚点样式） */
  onOpenChange?: (state: { open: boolean; pinned: boolean }) => void;
  children: ReactElement;
}

/**
 * interactive 浮层的 airspace 登记（契约 445）：只有内容型浮层（可滚动目录卡等）
 * 可能伸进右侧原生网页视图区域，此时需要登记 popover reason 让原生 view 让位。
 * 普通文本提示 `pointer-events:none` 且面积极小，**不订阅**（否则每个 tooltip 都挂
 * 一份 store 订阅，密集列表里成本不可接受）。单独成组件正是为了条件挂载。
 */
function InteractiveTipAirspace({
  tipRef,
  active,
}: {
  tipRef: React.RefObject<HTMLDivElement | null>;
  active: boolean;
}): null {
  useAirspaceIntersection(tipRef, active, 'popover', 'tip.interactive');
  return null;
}

interface TipPosition {
  top: number;
  left: number;
  actualSide: Side;
  arrowLeft?: number;
  arrowTop?: number;
  /**
   * 浮层在主轴方向上的可用空间（px）：从浮层理论锚点量到视口边缘，**不含自身尺寸**，
   * 因此不会与「内容高度 → tipH → pos → 可用高」形成自我引用的收缩循环。
   * interactive 浮层用它给内部滚动区设 max-height（见 --tip-avail-h）。
   */
  availH: number;
}

/** 计算 tooltip 位置，返回 { top, left, actualSide, arrowOffset } */
function calcPosition(
  triggerRect: AnchorRectLike,
  tipW: number,
  tipH: number,
  side: Side,
  align: Align,
): TipPosition {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const total = ARROW + GAP; // 箭头 + 间距

  // 主轴坐标（沿 side 方向）
  const positions: Record<Side, { top: number; left: number }> = {
    top:    { top: triggerRect.top - tipH - total,            left: 0 },
    bottom: { top: triggerRect.bottom + total,                left: 0 },
    left:   { top: 0,  left: triggerRect.left - tipW - total },
    right:  { top: 0,  left: triggerRect.right + total },
  };

  // 碰边翻转
  let actualSide = side;
  const p = positions[side];
  if (side === 'top' && p.top < EDGE_PAD) actualSide = 'bottom';
  else if (side === 'bottom' && triggerRect.bottom + total + tipH > vh - EDGE_PAD) actualSide = 'top';
  else if (side === 'left' && p.left < EDGE_PAD) actualSide = 'right';
  else if (side === 'right' && triggerRect.right + total + tipW > vw - EDGE_PAD) actualSide = 'left';

  const pos = positions[actualSide];

  // 交叉轴对齐
  const isHoriz = actualSide === 'top' || actualSide === 'bottom';
  if (isHoriz) {
    // 计算 left
    const cx = triggerRect.left + triggerRect.width / 2;
    if (align === 'center') pos.left = cx - tipW / 2;
    else if (align === 'start') pos.left = triggerRect.left;
    else pos.left = triggerRect.right - tipW;
    // 碰边修正
    if (pos.left < EDGE_PAD) pos.left = EDGE_PAD;
    else if (pos.left + tipW > vw - EDGE_PAD) pos.left = vw - EDGE_PAD - tipW;
  } else {
    // 计算 top
    const cy = triggerRect.top + triggerRect.height / 2;
    if (align === 'center') pos.top = cy - tipH / 2;
    else if (align === 'start') pos.top = triggerRect.top;
    else pos.top = triggerRect.bottom - tipH;
    // 碰边修正
    if (pos.top < EDGE_PAD) pos.top = EDGE_PAD;
    else if (pos.top + tipH > vh - EDGE_PAD) pos.top = vh - EDGE_PAD - tipH;
  }

  // 主轴二次夹紧：面板高于视口（长列表）时仅靠翻转仍会越界 —— 被裁掉的行既看不见也
  // 滚不到。夹进视口内，超高部分交给浮层内部滚动消化。
  if (isHoriz) {
    pos.top = Math.min(Math.max(pos.top, EDGE_PAD), Math.max(EDGE_PAD, vh - EDGE_PAD - tipH));
  } else {
    pos.left = Math.min(Math.max(pos.left, EDGE_PAD), Math.max(EDGE_PAD, vw - EDGE_PAD - tipW));
  }

  // 主轴可用空间：由**理论锚点**（触发元素边缘 + 间隙）量到视口边缘，与 tipH 无关，
  // 供浮层内部滚动区设上界（工作区目录列表等长内容按视口自适应）。
  const availH = Math.max(
    MIN_AVAIL_H,
    isHoriz
      ? actualSide === 'bottom'
        ? vh - EDGE_PAD - (triggerRect.bottom + total)
        : triggerRect.top - total - EDGE_PAD
      : vh - 2 * EDGE_PAD,
  );
  // 箭头位置：对准触发元素中心（clamp 在 tooltip 范围内）
  let arrowLeft: number | undefined;
  let arrowTop: number | undefined;
  if (isHoriz) {
    const cx = triggerRect.left + triggerRect.width / 2;
    arrowLeft = Math.max(8, Math.min(tipW - 8, cx - pos.left));
  } else {
    const cy = triggerRect.top + triggerRect.height / 2;
    arrowTop = Math.max(8, Math.min(tipH - 8, cy - pos.top));
  }

  return { top: pos.top, left: pos.left, actualSide, arrowLeft, arrowTop, availH };
}

/** 箭头 SVG — 5×5 三角，指向触发元素方向 */
function Arrow({ side, left, top }: { side: Side; left?: number; top?: number }): JSX.Element {
  // 箭头指向触发元素 = side 的反方向
  const size = ARROW;
  const style: React.CSSProperties = { position: 'absolute' };

  if (side === 'top') {
    // tooltip 在上方，箭头在底部朝下（+1px 内缩覆盖 tooltip 的 border）
    style.bottom = -(size - 1);
    style.left = left != null ? left - size : '50%';
    if (left == null) style.transform = 'translateX(-50%)';
  } else if (side === 'bottom') {
    style.top = -(size - 1);
    style.left = left != null ? left - size : '50%';
    if (left == null) style.transform = 'translateX(-50%)';
  } else if (side === 'left') {
    style.right = -(size - 1);
    style.top = top != null ? top - size : '50%';
    if (top == null) style.transform = 'translateY(-50%)';
  } else {
    style.left = -(size - 1);
    style.top = top != null ? top - size : '50%';
    if (top == null) style.transform = 'translateY(-50%)';
  }

  const d = size * 2; // 三角形宽度
  const isHoriz = side === 'top' || side === 'bottom';
  const w = isHoriz ? d : size;
  const h = isHoriz ? size : d;

  // 填充路径（完整三角）和描边路径（只画两腰，不画底边=tooltip接合边）
  const fillPaths: Record<Side, string> = {
    top:    `M0,0 L${size},${size} L${d},0 Z`,
    bottom: `M0,${size} L${size},0 L${d},${size} Z`,
    left:   `M0,0 L${size},${size} L0,${d} Z`,
    right:  `M${size},0 L0,${size} L${size},${d} Z`,
  };
  // 两腰描边路径（开放路径，无底边）
  const strokePaths: Record<Side, string> = {
    top:    `M0,0 L${size},${size} L${d},0`,
    bottom: `M0,${size} L${size},0 L${d},${size}`,
    left:   `M0,0 L${size},${size} L0,${d}`,
    right:  `M${size},0 L0,${size} L${size},${d}`,
  };

  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} style={style}>
      <path d={fillPaths[side]} fill="var(--bg-panel)" />
      <path d={strokePaths[side]} fill="none" stroke="var(--line)" strokeWidth="1" strokeLinejoin="round" />
    </svg>
  );
}
/** 检查元素（或其直属子容器）内容是否产生横向或纵向截断溢出（1px 容差防次像素抖动） */
function isElementOverflowing(el: HTMLElement): boolean {
  if (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1) {
    return true;
  }
  const child = el.firstElementChild as HTMLElement | null;
  if (child && (child.scrollWidth > child.clientWidth + 1 || child.scrollHeight > child.clientHeight + 1)) {
    return true;
  }
  return false;
}

/**
 * 取触发元素的锚定矩形。
 *
 * 关键：**可换行的内联元素**（聊天正文里折成两行的链接、行内路径 chip）用
 * getBoundingClientRect() 得到的是所有行片段的并集矩形（横跨整段文字），拿它居中会
 * 让 tooltip 飘到段落中部、悬在完全无关的文字上。这里改用 getClientRects() 的逐行
 * 片段，锚定「指针所在的那一片」（纯决策见 @shared/tooltipAnchor）：
 *   指针命中片段 → 该片段；否则上一帧选中的片段；再否则离指针最近的一片。
 * 环境无 getClientRects（jsdom 等）时回落 getBoundingClientRect，行为与旧版一致。
 */
function resolveAnchorRect(
  el: HTMLElement,
  pointer: AnchorPointLike | null,
  preferredIndex: number,
): { rect: AnchorRectLike; index: number } {
  const list = typeof el.getClientRects === 'function' ? Array.from(el.getClientRects()) : [];
  const index = pickAnchorRectIndex(list, pointer, preferredIndex);
  if (index < 0) return { rect: el.getBoundingClientRect(), index: -1 };
  return { rect: list[index]!, index };
}

interface ActiveTipHandlers {
  onDocPointerDown: (e: PointerEvent) => void;
  onDocPointerMove: (e: PointerEvent) => void;
  onWindowBlur: () => void;
  onPendingScroll: () => void;
}

// 共享的活跃/待触发 tooltip 注册表：
// - 只在至少有一个 Tip 处于 pending 或 visible 时才挂全局捕获监听（密集列表零空转）；
// - show()/onClick 同步注册，消除 passive useEffect 首帧之前点击外部漏关的时间窗，
//   且不触发额外的 React state 重渲染。
const activeTipEntries = new Set<ActiveTipHandlers>();
let globalListenersAttached = false;

function handleGlobalPointerDown(e: PointerEvent): void {
  for (const entry of Array.from(activeTipEntries)) entry.onDocPointerDown(e);
}

function handleGlobalPointerMove(e: PointerEvent): void {
  for (const entry of Array.from(activeTipEntries)) entry.onDocPointerMove(e);
}

function handleGlobalBlur(): void {
  for (const entry of Array.from(activeTipEntries)) entry.onWindowBlur();
}

function handleGlobalVisibilityChange(): void {
  if (typeof document === 'undefined' || !document.hidden) return;
  for (const entry of Array.from(activeTipEntries)) entry.onWindowBlur();
}

function handleGlobalPendingScroll(): void {
  for (const entry of Array.from(activeTipEntries)) entry.onPendingScroll();
}

function syncGlobalTipListeners(): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const need = activeTipEntries.size > 0;
  if (need === globalListenersAttached) return;
  globalListenersAttached = need;
  if (need) {
    document.addEventListener('pointerdown', handleGlobalPointerDown, true);
    document.addEventListener('pointermove', handleGlobalPointerMove, true);
    window.addEventListener('blur', handleGlobalBlur);
    document.addEventListener('visibilitychange', handleGlobalVisibilityChange);
    window.addEventListener('scroll', handleGlobalPendingScroll, true);
  } else {
    document.removeEventListener('pointerdown', handleGlobalPointerDown, true);
    document.removeEventListener('pointermove', handleGlobalPointerMove, true);
    window.removeEventListener('blur', handleGlobalBlur);
    document.removeEventListener('visibilitychange', handleGlobalVisibilityChange);
    window.removeEventListener('scroll', handleGlobalPendingScroll, true);
  }
}

function registerActiveTip(entry: ActiveTipHandlers): void {
  activeTipEntries.add(entry);
  syncGlobalTipListeners();
}

function unregisterActiveTip(entry: ActiveTipHandlers): void {
  if (!activeTipEntries.delete(entry)) return;
  syncGlobalTipListeners();
}

export function Tip({
  content,
  side = 'top',
  align = 'center',
  delay = DELAY,
  disabled,
  nowrap,
  maxWidth,
  onlyOverflow,
  interactive = false,
  pinOnClick = false,
  variant = 'compact',
  onOpenChange,
  children,
}: TipProps): ReactElement {
  const effectiveInteractive = interactive || pinOnClick;
  const [visible, setVisible] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [pos, setPos] = useState<TipPosition | null>(null);
  const triggerRef = useRef<HTMLElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const enterTimer = useRef<ReturnType<typeof setTimeout>>();
  const leaveTimer = useRef<ReturnType<typeof setTimeout>>();
  /** 指针当前是否仍停留在触发元素上：滚动/窗口变化时若仍在触发元素上则只重定位，
   *  不立即关闭——否则任何滚动（触控板惯性、内容收缩导致的 scrollTop 钳制等）都会让
   *  正在悬停读内容的 tip「出现一下就消失」。真正离开触发元素由 pointerleave 交付。 */
  const hoveredRef = useRef(false);
  const rafRef = useRef<number>();
  /** 指针视口坐标（pointerenter/move 刷新）：定位时用来挑「指针所在的那一行片段」。 */
  const pointerRef = useRef<AnchorPointLike | null>(null);
  /** 上一帧选中的片段下标：滚动/重排后指针可能落在片段缝隙里，用它保持锚定不跳。 */
  const anchorIndexRef = useRef(-1);
  /** interactive 浮层内是否正被悬停（含浮层内滚动）：与 hoveredRef 一起决定收起时机。 */
  const panelHoveredRef = useRef(false);
  /** 指针离开触发元素后的宽限定时器：留出「穿越间隙进入浮层」的窗口。 */
  const graceTimer = useRef<ReturnType<typeof setTimeout>>();
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const pinnedRef = useRef(false);
  const pinOnClickRef = useRef(pinOnClick);
  pinOnClickRef.current = pinOnClick;
  const effectiveInteractiveRef = useRef(effectiveInteractive);
  effectiveInteractiveRef.current = effectiveInteractive;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  const hideRef = useRef<() => void>(() => {});
  const hideImmediateRef = useRef<() => void>(() => {});
  const pointerStillInsideRef = useRef<() => boolean>(() => true);
  const activeEntryRef = useRef<ActiveTipHandlers | null>(null);
  const getActiveEntry = useCallback((): ActiveTipHandlers => {
    if (!activeEntryRef.current) {
      activeEntryRef.current = {
        onDocPointerDown: (e) => {
          const target = e.target as Node | null;
          if (target) {
            if (effectiveInteractiveRef.current && tipRef.current?.contains(target)) return;
            if ((pinnedRef.current || pinOnClickRef.current) && triggerRef.current?.contains(target)) return;
          }
          // 不阻止冒泡/默认行为，避免影响其它浮窗（DotMenu/PopoverSurface 等）与外部点击操作
          hideImmediateRef.current();
        },
        onDocPointerMove: (e) => {
          if (pinnedRef.current) return;
          const target = e.target as Node | null;
          if (!target) return;
          if (triggerRef.current?.contains(target)) return;
          if (effectiveInteractiveRef.current && tipRef.current?.contains(target)) return;

          // 指针已移至触发器（及 interactive 浮层）之外却漏派发 pointerleave：兜底校准收起。
          // interactive 已展开且正处于 180ms 跨越间隙宽限内时保留现有 graceTimer，避免闪烁或续命。
          if (effectiveInteractiveRef.current && visibleRef.current) {
            hoveredRef.current = false;
            panelHoveredRef.current = false;
            pointerRef.current = null;
            anchorIndexRef.current = -1;
            if (graceTimer.current == null) hideRef.current();
            return;
          }
          hideImmediateRef.current();
        },
        onWindowBlur: () => {
          if (pinnedRef.current) return;
          hideImmediateRef.current();
        },
        onPendingScroll: () => {
          if (visibleRef.current || pinnedRef.current) return;
          if (!pointerStillInsideRef.current()) hideImmediateRef.current();
        },
      };
    }
    return activeEntryRef.current;
  }, []);

  const resetHoverState = useCallback(() => {
    hoveredRef.current = false;
    panelHoveredRef.current = false;
    pointerRef.current = null;
    anchorIndexRef.current = -1;
  }, []);

  const show = useCallback(() => {
    clearTimeout(enterTimer.current);
    enterTimer.current = undefined;
    clearTimeout(graceTimer.current);
    graceTimer.current = undefined;
    clearTimeout(leaveTimer.current);
    leaveTimer.current = undefined;
    setLeaving(false);
    const entry = getActiveEntry();
    registerActiveTip(entry);
    enterTimer.current = setTimeout(() => {
      enterTimer.current = undefined;
      const el = triggerRef.current;
      if (!hoveredRef.current || !el?.isConnected) {
        resetHoverState();
        unregisterActiveTip(entry);
        return;
      }
      if (typeof getComputedStyle === 'function') {
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') {
          resetHoverState();
          unregisterActiveTip(entry);
          return;
        }
      }
      visibleRef.current = true;
      setVisible(true);
    }, delay);
  }, [delay, getActiveEntry, resetHoverState]);

  /**
   * 收起。interactive 浮层多一段宽限：指针离开触发元素后先等 PANEL_GRACE，若这期间已进入
   * 浮层（panelHoveredRef）就保持展开 —— 否则浮层与触发元素之间的 4px 间隙会让指针在
   * 半途被判定为「已离开」而闪收，长列表根本来不及滚动。
   */
  const collapse = useCallback((): void => {
    clearTimeout(enterTimer.current);
    enterTimer.current = undefined;
    clearTimeout(graceTimer.current);
    graceTimer.current = undefined;
    clearTimeout(leaveTimer.current);
    leaveTimer.current = undefined;
    pinnedRef.current = false;
    setPinned(false);
    setLeaving(true);
    const entry = getActiveEntry();
    leaveTimer.current = setTimeout(() => {
      leaveTimer.current = undefined;
      visibleRef.current = false;
      unregisterActiveTip(entry);
      setVisible(false);
      setLeaving(false);
    }, 100); // 与 tip-out 动画时长同步
  }, [getActiveEntry]);

  const hide = useCallback(() => {
    clearTimeout(enterTimer.current);
    enterTimer.current = undefined;
    clearTimeout(graceTimer.current);
    graceTimer.current = undefined;
    if (pinnedRef.current) return;
    if (!visibleRef.current) {
      unregisterActiveTip(getActiveEntry());
      setVisible(false);
      return;
    }
    if (effectiveInteractive) {
      graceTimer.current = setTimeout(() => {
        graceTimer.current = undefined;
        if (!hoveredRef.current && !panelHoveredRef.current && !pinnedRef.current) collapse();
      }, PANEL_GRACE);
      return;
    }
    collapse();
  }, [effectiveInteractive, collapse, getActiveEntry]);
  hideRef.current = hide;

  const hideImmediate = useCallback(() => {
    clearTimeout(enterTimer.current);
    enterTimer.current = undefined;
    clearTimeout(leaveTimer.current);
    leaveTimer.current = undefined;
    clearTimeout(graceTimer.current);
    graceTimer.current = undefined;
    resetHoverState();
    pinnedRef.current = false;
    visibleRef.current = false;
    unregisterActiveTip(getActiveEntry());
    setPinned(false);
    setVisible(false);
    setLeaving(false);
  }, [resetHoverState, getActiveEntry]);
  hideImmediateRef.current = hideImmediate;

  useEffect(() => {
    onOpenChangeRef.current?.({ open: visible && !leaving, pinned: visible && !leaving && pinned });
  }, [visible, leaving, pinned]);

  useEffect(() => {
    if (!pinOnClick || !visible) return;
    if (activePinTipClose && activePinTipClose !== hideImmediate) {
      activePinTipClose();
    }
    activePinTipClose = hideImmediate;
    return () => {
      if (activePinTipClose === hideImmediate) activePinTipClose = null;
    };
  }, [pinOnClick, visible, hideImmediate]);

  useEffect(() => {
    if (!pinOnClick || !visible || !pinned) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      hideImmediate();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [pinOnClick, visible, pinned, hideImmediate]);

  /** 按触发元素当前锚定矩形重算 tip 位置（滚动/重排/指针换行时保持锚定，避免旧坐标漂移）。 */
  const evaluatePosition = useCallback(() => {
    const el = triggerRef.current;
    const tip = tipRef.current;
    if (!el || !tip) return;
    const anchor = resolveAnchorRect(el, pointerRef.current, anchorIndexRef.current);
    anchorIndexRef.current = anchor.index;
    const next = calcPosition(anchor.rect, tip.offsetWidth, tip.offsetHeight, side, align);
    // 坐标未变化时沿用旧对象：scroll/pointermove 高频重定位不触发无谓重渲染。
    setPos((prev) =>
      prev &&
      prev.top === next.top &&
      prev.left === next.left &&
      prev.actualSide === next.actualSide &&
      prev.arrowLeft === next.arrowLeft &&
      prev.arrowTop === next.arrowTop &&
      prev.availH === next.availH
        ? prev
        : next,
    );
  }, [side, align]);

  /**
   * 指针是否仍在触发元素上。滚动/重排后触发元素可能已被 React 换走（列表重渲染、
   * 流式重解析），此时旧坐标会让 tip 悬在原地不消失 —— 判定为「不在」直接收起。
   * 没有指针信息（键盘路径 / 测试）时不拦，保持旧行为。
   */
  const pointerStillInside = useCallback((): boolean => {
    const pointer = pointerRef.current;
    if (!pointer) return true;
    const el = triggerRef.current;
    if (!el) return false;
    const list = typeof el.getClientRects === 'function' ? Array.from(el.getClientRects()) : [];
    if (list.length === 0) {
      const union = el.getBoundingClientRect();
      // 元素已卸载：rect 全零，指针不可能在它上面。
      if (union.width === 0 && union.height === 0) return false;
      return isPointInRect(pointer, union);
    }
    return list.some((rect) => isPointInRect(pointer, rect));
  }, []);
  pointerStillInsideRef.current = pointerStillInside;

  /**
   * 指针是否落在 interactive 浮层内部。浮层自身滚动时指针会停在浮层里（触发元素早已
   * pointerleave、pointerRef 也已被清空），此时若只看触发元素就会误判「已离开」，把
   * 正在阅读/滚动的浮层收掉。主判据用 panelHoveredRef（浮层 pointerenter/leave 维护），
   * 几何命中作补充（指针已在浮层上方但 enter 尚未派发的同一帧）。
   */
  const pointerInsidePanel = useCallback((): boolean => {
    if (panelHoveredRef.current) return true;
    const pointer = pointerRef.current;
    const tip = tipRef.current;
    if (!pointer || !tip) return false;
    return isPointInRect(pointer, tip.getBoundingClientRect());
  }, []);

  /** rAF 节流重定位（滚动 / 视口变化 / 指针在同一元素内跨行移动共用）。 */
  const scheduleReposition = useCallback(() => {
    if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = undefined;
      if (!pinnedRef.current && !pointerStillInside() && !(effectiveInteractive && pointerInsidePanel())) {
        // 既不在触发元素上、也不在 interactive 浮层内 → 触发元素已被换走/指针真的离开了。
        hideImmediate();
        return;
      }
      evaluatePosition();
    });
  }, [evaluatePosition, pointerStillInside, hideImmediate, effectiveInteractive, pointerInsidePanel]);
  useDismissOnAncestorScroll(pinOnClick && visible && pinned, triggerRef, tipRef, hideImmediate);

  // 定位计算
  useEffect(() => {
    if (!visible || !triggerRef.current) return;
    evaluatePosition();
    const onDismiss = (e: Event): void => {
      if (pinnedRef.current) {
        // 锁定态的滚动关闭统一由 useDismissOnAncestorScroll（契约 444）处理；视口缩放仅重锚。
        if (e.type === 'resize') scheduleReposition();
        return;
      }
      if (hoveredRef.current) {
        // 指针仍停在触发元素上：只重定位，不关闭——微滚动/内容收缩钳制不打断悬停阅读。
        scheduleReposition();
        return;
      }
      if (effectiveInteractive && pointerInsidePanel()) {
        // 指针在 interactive 浮层内：保持展开。
        const tip = tipRef.current;
        const inPanel = e.type === 'scroll' && tip != null && e.target instanceof Node && tip.contains(e.target);
        // 浮层自身滚动不影响锚点（重锚会让内容在指针下位移）；外层容器滚动则跟随重锚。
        if (!inPanel) scheduleReposition();
        return;
      }
      hideImmediate();
    };
    window.addEventListener('scroll', onDismiss, true);
    window.addEventListener('resize', onDismiss);
    return () => {
      window.removeEventListener('scroll', onDismiss, true);
      window.removeEventListener('resize', onDismiss);
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
      rafRef.current = undefined;
    };
  }, [visible, scheduleReposition, hideImmediate, effectiveInteractive, pointerInsidePanel]);

  // 触发元素几何变化（面板开合导致链接重排换行、内容撑开等）也重锚：这类重排不一定
  // 伴随 scroll/resize 事件，只靠上面两个事件会让 tip 悬空在旧行位置上。
  useEffect(() => {
    if (!visible) return;
    const el = triggerRef.current;
    if (!el || typeof ResizeObserver !== 'function') return;
    const ro = new ResizeObserver(() => scheduleReposition());
    ro.observe(el);
    return () => ro.disconnect();
  }, [visible, scheduleReposition]);

  // 内容变化重定位：content 尺寸变化（如二段确认「删除 ⇄ 再点击一次…」文案切换）
  // 后 tip 不卸载直接换内容，旧坐标会让新尺寸的 tip 漂移悬空——绘制前按新宽高
  // 重算锚定；坐标未变时沿用旧对象阻断「新 pos 对象 → 重渲染 → 再触发」循环。
  useLayoutEffect(() => {
    if (!visible) return;
    const el = triggerRef.current;
    const tip = tipRef.current;
    if (!el || !tip) return;
    const anchor = resolveAnchorRect(el, pointerRef.current, anchorIndexRef.current);
    anchorIndexRef.current = anchor.index;
    const next = calcPosition(anchor.rect, tip.offsetWidth, tip.offsetHeight, side, align);
    setPos((prev) =>
      prev &&
      prev.top === next.top &&
      prev.left === next.left &&
      prev.actualSide === next.actualSide &&
      prev.arrowLeft === next.arrowLeft &&
      prev.arrowTop === next.arrowTop &&
      prev.availH === next.availH
        ? prev
        : next,
    );
  }, [content, visible, side, align]);

  // disabled 或 content 变空时会提前 return children：同步清理已有可见态/悬停态/定时器，
  // 避免菜单关闭或 disabled 恢复 false 后幽灵复活。
  const suppressed = Boolean(disabled || !content);
  useEffect(() => {
    if (!suppressed) return;
    if (
      activeTipEntries.has(getActiveEntry()) ||
      visible ||
      leaving ||
      pinnedRef.current ||
      hoveredRef.current ||
      panelHoveredRef.current
    ) {
      hideImmediate();
    }
  }, [suppressed, visible, leaving, getActiveEntry, hideImmediate]);

  // 清理定时器与全局活跃登记
  useEffect(() => () => {
    clearTimeout(enterTimer.current);
    clearTimeout(leaveTimer.current);
    clearTimeout(graceTimer.current);
    unregisterActiveTip(getActiveEntry());
  }, [getActiveEntry]);

  const mounted = visible || leaving;
  // interactive 浮层（如工作区多目录面板）portal 到 body 且接管指针，
  // 处于折叠态浮出侧栏内时须保活 peek，避免指针移入浮层即误收起侧栏。
  useSidebarPeekLock(!suppressed && mounted && effectiveInteractive);

  if (suppressed) {
    return children;
  }

  // 给 children 注入事件 + 合并 ref
  const child = isValidElement(children) ? children : <span>{children}</span>;
  const childProps = child.props as Record<string, unknown>;
  const childRef = (child as unknown as { ref?: React.Ref<HTMLElement> }).ref;
  const mergedRef = (el: HTMLElement | null): void => {
    (triggerRef as React.MutableRefObject<HTMLElement | null>).current = el;
    if (typeof childRef === 'function') childRef(el);
    else if (childRef && typeof childRef === 'object') (childRef as React.MutableRefObject<HTMLElement | null>).current = el;
  };
  const trigger = cloneElement(child as ReactElement<Record<string, unknown>>, {
    ref: mergedRef,
    onPointerEnter: (e: PointerEvent) => {
      pointerRef.current = { x: e.clientX, y: e.clientY };
      anchorIndexRef.current = -1;
      if (onlyOverflow) {
        const el = triggerRef.current;
        if (el && !isElementOverflowing(el)) return;
      }
      hoveredRef.current = true;
      show();
      if (typeof childProps.onPointerEnter === 'function') (childProps.onPointerEnter as (e: PointerEvent) => void)(e);
    },
    onPointerMove: (e: PointerEvent) => {
      pointerRef.current = { x: e.clientX, y: e.clientY };
      // interactive 浮层：宽限期内回到触发元素要撤销待收起。
      if (effectiveInteractive) {
        clearTimeout(graceTimer.current);
        graceTimer.current = undefined;
      }
      // 同一元素内跨行移动（链接折行）：换片段即重锚，避免 tip 停在旧那一行。
      if (visible) scheduleReposition();
      if (typeof childProps.onPointerMove === 'function') (childProps.onPointerMove as (e: PointerEvent) => void)(e);
    },
    onPointerLeave: (e: PointerEvent) => {
      hoveredRef.current = false;
      pointerRef.current = null;
      anchorIndexRef.current = -1;
      // interactive 浮层：指针移向浮层时触发元素同样会 pointerleave，此时不能立刻收起
      // （hide 内部走宽限，进入浮层后由 panelHoveredRef 接管）；宽限期结束仍未进入才收。
      hide();
      if (typeof childProps.onPointerLeave === 'function') (childProps.onPointerLeave as (e: PointerEvent) => void)(e);
    },
    onPointerCancel: (e: PointerEvent) => {
      if (!pinnedRef.current) hideImmediate();
      if (typeof childProps.onPointerCancel === 'function') (childProps.onPointerCancel as (e: PointerEvent) => void)(e);
    },
    onPointerDown: (e: PointerEvent) => {
      if (pinOnClick) {
        e.stopPropagation();
      } else {
        hideImmediate(); // 普通提示点击立即关闭
      }
      if (typeof childProps.onPointerDown === 'function') (childProps.onPointerDown as (e: PointerEvent) => void)(e);
    },
    ...(pinOnClick
      ? {
          onClick: (e: MouseEvent) => {
            e.stopPropagation();
            e.preventDefault();
            clearTimeout(enterTimer.current);
            enterTimer.current = undefined;
            clearTimeout(leaveTimer.current);
            leaveTimer.current = undefined;
            clearTimeout(graceTimer.current);
            graceTimer.current = undefined;
            if (!visibleRef.current || leaving) {
              setLeaving(false);
              pinnedRef.current = true;
              visibleRef.current = true;
              registerActiveTip(getActiveEntry());
              setPinned(true);
              setVisible(true);
            } else if (!pinnedRef.current) {
              // 悬停预览态下点击：升级为锁定常驻，绝不反向闪退关闭（契约 136）
              pinnedRef.current = true;
              setPinned(true);
            } else {
              hoveredRef.current = false;
              collapse();
            }
            if (typeof childProps.onClick === 'function') (childProps.onClick as (e: MouseEvent) => void)(e);
          },
        }
      : null),
  });

  return (
    <>
      {trigger}
      {mounted && effectiveInteractive && <InteractiveTipAirspace tipRef={tipRef} active={visible} />}
      {mounted && createPortal(
        <div
          ref={tipRef}
          role="tooltip"
          data-airspace-safe="tip-primitive-tracked-via-InteractiveTipAirspace"
          className={leaving ? 'tip-out' : 'tip-in'}
          {...(effectiveInteractive
            ? {
                onPointerEnter: () => {
                  panelHoveredRef.current = true;
                  clearTimeout(graceTimer.current);
                  graceTimer.current = undefined;
                },
                onPointerMove: (e) => {
                  // 只刷新指针坐标（几何判据用），刻意不重锚：浮层在指针下移动会立刻
                  // 触发 pointerleave 把用户正在滚动的内容闪收。
                  pointerRef.current = { x: e.clientX, y: e.clientY };
                },
                onPointerLeave: () => {
                  panelHoveredRef.current = false;
                  hide();
                },
                onPointerCancel: () => {
                  panelHoveredRef.current = false;
                  if (!pinnedRef.current) hideImmediate();
                },
              }
            : null)}
          style={{
            position: 'fixed',
            zIndex: 9999,
            top: pos?.top ?? -9999,
            left: pos?.left ?? -9999,
            // 浮层主轴可用空间（interactive 浮层内部滚动区按它夹紧 max-height）
            ['--tip-avail-h' as string]: pos ? `${Math.round(pos.availH)}px` : undefined,
            // 动画原点方向 = tooltip 朝向触发元素的方向
            ['--tip-dy' as string]:
              pos?.actualSide === 'bottom' ? '-2px' :
              pos?.actualSide === 'top' ? '2px' :
              '0px',
            ['--tip-dx' as string]:
              pos?.actualSide === 'right' ? '-2px' :
              pos?.actualSide === 'left' ? '2px' :
              '0px',
            // 普通提示不拦截点击；interactive 浮层必须可滚动/可点选，改 auto 接管指针。
            // 离场动画期间一律放行（否则正在淡出的浮层会吞掉下方元素的点击）。
            pointerEvents: leaving ? 'none' : effectiveInteractive ? 'auto' : 'none',
            maxWidth: maxWidth ?? (nowrap ? 'none' : 280),
            whiteSpace: nowrap ? 'nowrap' : undefined,
            wordBreak: nowrap ? 'normal' : 'break-word',
            padding: variant === 'card' ? '8px 12px' : '4px 8px',
            fontSize: 12,
            lineHeight: variant === 'card' ? 1.55 : 1.4,
            borderRadius: 6,
            background: 'var(--bg-panel)',
            color: 'var(--ink)',
            border: '1px solid var(--line)',
            boxShadow: '0 2px 8px rgba(0,0,0,0.12)',
          }}
        >
          {content}
          {pos && (
            <Arrow
              side={pos.actualSide}
              left={pos.arrowLeft}
              top={pos.arrowTop}
            />
          )}
        </div>,
        document.body,
      )}
    </>
  );
}
