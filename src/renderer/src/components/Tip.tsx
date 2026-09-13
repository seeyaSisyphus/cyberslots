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
 * - pointer-events: none（不拦截点击）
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

type Side = 'top' | 'bottom' | 'left' | 'right';
type Align = 'start' | 'center' | 'end';

const DELAY = 400;       // hover → 显示
const ARROW = 5;          // 箭头尺寸
const GAP = 4;            // 箭头尖到触发元素的间距
const EDGE_PAD = 8;       // 距视口边缘最小距离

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
  children: ReactElement;
}

/** 计算 tooltip 位置，返回 { top, left, actualSide, arrowOffset } */
function calcPosition(
  triggerRect: DOMRect,
  tipW: number,
  tipH: number,
  side: Side,
  align: Align,
): { top: number; left: number; actualSide: Side; arrowLeft?: number; arrowTop?: number } {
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

  return { top: pos.top, left: pos.left, actualSide, arrowLeft, arrowTop };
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


export function Tip({ content, side = 'top', align = 'center', delay = DELAY, disabled, nowrap, maxWidth, onlyOverflow, children }: TipProps): ReactElement {
  const [visible, setVisible] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [pos, setPos] = useState<ReturnType<typeof calcPosition> | null>(null);

  const triggerRef = useRef<HTMLElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const enterTimer = useRef<ReturnType<typeof setTimeout>>();
  const leaveTimer = useRef<ReturnType<typeof setTimeout>>();
  /** 指针当前是否仍停留在触发元素上：滚动/窗口变化时若仍在触发元素上则只重定位，
   *  不立即关闭——否则任何滚动（触控板惯性、内容收缩导致的 scrollTop 钳制等）都会让
   *  正在悬停读内容的 tip「出现一下就消失」。真正离开触发元素由 pointerleave 交付。 */
  const hoveredRef = useRef(false);
  const rafRef = useRef<number>();

  const show = useCallback(() => {
    clearTimeout(leaveTimer.current);
    setLeaving(false);
    enterTimer.current = setTimeout(() => {
      setVisible(true);
    }, delay);
  }, [delay]);

  const hide = useCallback(() => {
    clearTimeout(enterTimer.current);
    if (!visible) { setVisible(false); return; }
    setLeaving(true);
    leaveTimer.current = setTimeout(() => {
      setVisible(false);
      setLeaving(false);
    }, 100); // 与 tip-out 动画时长同步
  }, [visible]);

  const hideImmediate = useCallback(() => {
    clearTimeout(enterTimer.current);
    clearTimeout(leaveTimer.current);
    setVisible(false);
    setLeaving(false);
  }, []);

  /** 按触发元素当前 rect 重算 tip 位置（滚动/窗口变化时保持锚定，避免旧坐标漂移）。 */
  const evaluatePosition = useCallback(() => {
    const el = triggerRef.current;
    const tip = tipRef.current;
    if (!el || !tip) return;
    const rect = el.getBoundingClientRect();
    const tipW = tip.offsetWidth;
    const tipH = tip.offsetHeight;
    setPos(calcPosition(rect, tipW, tipH, side, align));
  }, [side, align]);

  // 定位计算
  useEffect(() => {
    if (!visible || !triggerRef.current) return;
    evaluatePosition();
    const onDismiss = (): void => {
      if (hoveredRef.current) {
        // 指针仍停在触发元素上：只重定位，不关闭——微滚动/内容收缩钳制不打断悬停阅读。
        if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = undefined;
          evaluatePosition();
        });
      } else {
        hideImmediate();
      }
    };
    window.addEventListener('scroll', onDismiss, true);
    window.addEventListener('resize', onDismiss);
    return () => {
      window.removeEventListener('scroll', onDismiss, true);
      window.removeEventListener('resize', onDismiss);
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
      rafRef.current = undefined;
    };
  }, [visible, evaluatePosition, hideImmediate]);

  // 内容变化重定位：content 尺寸变化（如二段确认「删除 ⇄ 再点击一次…」文案切换）
  // 后 tip 不卸载直接换内容，旧坐标会让新尺寸的 tip 漂移悬空——绘制前按新宽高
  // 重算锚定；坐标未变时沿用旧对象阻断「新 pos 对象 → 重渲染 → 再触发」循环。
  useLayoutEffect(() => {
    if (!visible) return;
    const el = triggerRef.current;
    const tip = tipRef.current;
    if (!el || !tip) return;
    const rect = el.getBoundingClientRect();
    const next = calcPosition(rect, tip.offsetWidth, tip.offsetHeight, side, align);
    setPos((prev) =>
      prev &&
      prev.top === next.top &&
      prev.left === next.left &&
      prev.actualSide === next.actualSide &&
      prev.arrowLeft === next.arrowLeft &&
      prev.arrowTop === next.arrowTop
        ? prev
        : next,
    );
  }, [content, visible, side, align]);

  // 清理定时器
  useEffect(() => () => {
    clearTimeout(enterTimer.current);
    clearTimeout(leaveTimer.current);
  }, []);

  if (disabled || !content) {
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
      if (onlyOverflow) {
        const el = triggerRef.current;
        if (el && !isElementOverflowing(el)) return;
      }
      hoveredRef.current = true;
      show();
      if (typeof childProps.onPointerEnter === 'function') (childProps.onPointerEnter as (e: PointerEvent) => void)(e);
    },
    onPointerLeave: (e: PointerEvent) => {
      hoveredRef.current = false;
      hide();
      if (typeof childProps.onPointerLeave === 'function') (childProps.onPointerLeave as (e: PointerEvent) => void)(e);
    },
    onPointerDown: (e: PointerEvent) => {
      hideImmediate(); // 点击立即关闭
      if (typeof childProps.onPointerDown === 'function') (childProps.onPointerDown as (e: PointerEvent) => void)(e);
    },
  });

  const mounted = visible || leaving;

  return (
    <>
      {trigger}
      {mounted && createPortal(
        <div
          ref={tipRef}
          role="tooltip"
          className={leaving ? 'tip-out' : 'tip-in'}
          style={{
            position: 'fixed',
            zIndex: 9999,
            top: pos?.top ?? -9999,
            left: pos?.left ?? -9999,
            // 动画原点方向 = tooltip 朝向触发元素的方向
            ['--tip-dy' as string]:
              pos?.actualSide === 'bottom' ? '-2px' :
              pos?.actualSide === 'top' ? '2px' :
              '0px',
            ['--tip-dx' as string]:
              pos?.actualSide === 'right' ? '-2px' :
              pos?.actualSide === 'left' ? '2px' :
              '0px',
            pointerEvents: 'none',
            maxWidth: maxWidth ?? (nowrap ? 'none' : 280),
            whiteSpace: nowrap ? 'nowrap' : undefined,
            wordBreak: nowrap ? 'normal' : 'break-word',
            padding: '4px 8px',
            fontSize: 12,
            lineHeight: 1.4,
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
