/**
 * SwipeRail — 输入框上方 rails 行条的轻量向左滑动抽屉容器。
 *
 * 移动端交互心智：
 * 1. 默认态无生硬 X 按钮，右侧为统一的微小箭头，界面纯净优雅；
 * 2. 向左轻滑（dx <= -24px）吸附露出右侧「隐藏」小胶囊按钮（带 EyeOff 图标）；
 * 3. 贯穿长滑（dx <= -110px）松手直接触发隐藏；
 * 4. 处于露出态时，点按内容区任意位置自动收回原位，防误触展开；
 * 5. 点击「隐藏」或贯穿长滑隐藏后，播放 rail-row-out 平滑离场动画，同时弹出带 [撤销] 的 Toast。
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';

import { useRemoteStore } from '../store/remoteStore';
import { useT } from '../i18n';
import { haptics } from '../services/haptics';
import { RailHideIcon } from './RailDismissButton';
import { RAIL_TOP_LINE } from './RailRow';

export interface SwipeRailProps {
  children: ReactNode;
  /**
   * 触发隐藏。返回 `false` / `Promise<false>` 表示本次**没有真正落库**（例如
   * 离场动画窗口内态势签名已变），此时不弹「已隐藏」Toast，避免谎报。
   * 返回 `void` / `true`（或同步调用方）保持原有「立即弹 Toast」语义。
   */
  onDismiss: () => void | boolean | Promise<boolean>;
  onUndoDismiss?: () => void;
  dismissToastText: string;
  dismissing: boolean;
  /**
   * 禁用隐藏手势（如工作流进行中：行条承载实时态势，必须常驻）。
   * 禁用时手势不吸附、不触发隐藏，已露出的胶囊也会立即收回。
   */
  disabled?: boolean;
  separator?: boolean;
  separatorBottom?: boolean;
  /** 外框附加类（调用方接管外观：如首页赛马卡的圆角卡片）。缺省 = 原 rails 行条外观。 */
  className?: string;
  /** 外框附加内联样式（背景/描边等）；separator 边框仍由本组件按需叠加。 */
  style?: CSSProperties;
}

const REVEAL_W = 68; // 右侧露出按钮的目标宽度
const REVEAL_THRESHOLD = 24; // 触发吸附露出的位移阈值
const DEEP_DISMISS_THRESHOLD = 110; // 贯穿长滑直接隐藏的位移阈值

export function SwipeRail({
  children,
  onDismiss,
  onUndoDismiss,
  dismissToastText,
  dismissing,
  disabled = false,
  separator = false,
  separatorBottom = false,
  className,
  style,
}: SwipeRailProps): JSX.Element {
  const t = useT();
  const showToast = useRemoteStore((s) => s.showToast);

  const rootRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const hintRef = useRef<HTMLDivElement>(null);

  const [revealed, setRevealed] = useState(false);
  const revealedRef = useRef(false);
  revealedRef.current = revealed;

  const startXRef = useRef(0);
  const startYRef = useRef(0);
  const rawDxRef = useRef(0);
  const currentXRef = useRef(0);
  const swipingRef = useRef(false);
  const lockedDirectionRef = useRef(false);
  const timersRef = useRef<number[]>([]);

  const clearTimers = (): void => {
    timersRef.current.forEach((id) => window.clearTimeout(id));
    timersRef.current = [];
  };

  useEffect(() => () => clearTimers(), []);

  // 离场中自动重置状态
  useEffect(() => {
    if (dismissing) {
      setRevealed(false);
      revealedRef.current = false;
    }
  }, [dismissing]);

  /** 样式渲染：x <= 0 为向左移动 */
  const paint = (x: number): void => {
    currentXRef.current = x;
    const track = trackRef.current;
    const hint = hintRef.current;
    if (track) {
      track.style.transform = `translateX(${x}px)`;
    }
    if (hint) {
      const p = Math.min(1, Math.max(0, -x / REVEAL_W));
      hint.style.opacity = String(p);
      hint.style.transform = `translateX(${(1 - p) * 12}px)`;
    }
  };

  const closeReveal = useCallback((): void => {
    const root = rootRef.current;
    if (!root) return;
    clearTimers();
    root.classList.add('swipe-settle');
    paint(0);
    setRevealed(false);
    revealedRef.current = false;
    timersRef.current.push(
      window.setTimeout(() => {
        root.classList.remove('swipe-settle');
      }, 300),
    );
  }, []);

  const executeDismiss = useCallback((): void => {
    if (disabled) return;
    haptics.impact('light');
    closeReveal();
    const notify = (): void => {
      showToast(dismissToastText, {
        actionLabel: onUndoDismiss ? t('railUndo') : undefined,
        onAction: onUndoDismiss,
      });
    };
    const result = onDismiss();
    if (result instanceof Promise) {
      // 异步落库型调用方（如 workflow rail 的 210ms 离场复核）：只在真正落库后弹
      // Toast；签名已变 / 撤销 / 卸载时 resolve(false)，不谎报「已隐藏」。
      void result
        .then((committed) => {
          if (committed) notify();
        })
        .catch(() => undefined);
      return;
    }
    if (result !== false) notify();
  }, [closeReveal, disabled, onDismiss, onUndoDismiss, dismissToastText, showToast, t]);

  // 禁用（如工作流进行中）时立刻收回已露出的隐藏胶囊：不允许停留在可点态。
  useEffect(() => {
    if (disabled && (revealedRef.current || currentXRef.current !== 0)) closeReveal();
  }, [disabled, closeReveal]);

  const onTouchStart = (e: React.TouchEvent): void => {
    if (dismissing || disabled) return;
    clearTimers();
    const root = rootRef.current;
    if (root) root.classList.remove('swipe-settle');

    const touch = e.touches[0];
    startXRef.current = touch.clientX;
    startYRef.current = touch.clientY;
    rawDxRef.current = 0;
    swipingRef.current = false;
    lockedDirectionRef.current = false;
  };

  const onTouchMove = (e: React.TouchEvent): void => {
    if (dismissing || disabled) return;
    const touch = e.touches[0];
    const dx = touch.clientX - startXRef.current;
    const dy = touch.clientY - startYRef.current;
    rawDxRef.current = dx;
    if (!lockedDirectionRef.current) {
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
        lockedDirectionRef.current = true;
        if (Math.abs(dx) > Math.abs(dy)) {
          swipingRef.current = true;
        }
      }
    }

    if (!swipingRef.current) return;

    if (e.cancelable) {
      e.preventDefault();
    }

    const baseX = revealedRef.current ? -REVEAL_W : 0;
    let targetX = baseX + dx;

    // 边界与阻尼计算
    if (targetX > 0) {
      targetX *= 0.25; // 向右滑给强阻尼
    } else if (targetX < -REVEAL_W) {
      // 超过露出宽度，弹性阻尼
      targetX = -REVEAL_W - (-REVEAL_W - targetX) * 0.35;
    }

    paint(targetX);
  };

  const onTouchEnd = (): void => {
    if (dismissing || disabled || !swipingRef.current) return;
    swipingRef.current = false;
    lockedDirectionRef.current = false;

    const root = rootRef.current;
    if (root) root.classList.add('swipe-settle');
    const curX = currentXRef.current;
    const rawDx = rawDxRef.current;

    // 贯穿长滑直接隐藏（原始物理位移超过 110px，或阻尼后达到 80px）
    if (rawDx <= -DEEP_DISMISS_THRESHOLD || curX <= -80) {
      executeDismiss();
      return;
    }

    // 达到阈值吸附停留
    if (curX <= -REVEAL_THRESHOLD) {
      paint(-REVEAL_W);
      setRevealed(true);
      revealedRef.current = true;
      timersRef.current.push(
        window.setTimeout(() => {
          if (root) root.classList.remove('swipe-settle');
        }, 300),
      );
    } else {
      // 弹回原位
      paint(0);
      setRevealed(false);
      revealedRef.current = false;
      timersRef.current.push(
        window.setTimeout(() => {
          if (root) root.classList.remove('swipe-settle');
        }, 300),
      );
    }
  };

  return (
    <div
      ref={rootRef}
      data-swipe-disabled={disabled ? '' : undefined}
      className={`relative overflow-hidden bg-bg-panel ${dismissing ? 'rail-row-out' : 'rail-row-in'}${className ? ` ${className}` : ''}`}
      style={{
        ...style,
        // 分隔线只在需要时**追加**：写成 `borderTop: undefined` 会被 React 当作
        // 「清空该长属性」，把调用方 style 里传入的整体 border 一并抹掉
        //（首页赛马金卡就是这样丢描边的）。
        ...(separator ? { borderTop: RAIL_TOP_LINE } : null),
        ...(separatorBottom && !dismissing ? { borderBottom: RAIL_TOP_LINE } : null),
      }}
    >
      {/* 底层动作区：右侧吸附展示的「隐藏」按钮 */}
      <div
        ref={hintRef}
        className={`swipe-hint absolute inset-y-0 right-0 flex items-center justify-end pr-3 ${
          revealed ? 'pointer-events-auto' : 'pointer-events-none'
        }`}
        style={{
          opacity: 0,
          background: 'linear-gradient(90deg, transparent 0%, color-mix(in srgb, var(--ink) 6%, transparent) 100%)',
        }}
      >
        <button
          type="button"
          disabled={disabled}
          onClick={(e) => {
            e.stopPropagation();
            executeDismiss();
          }}
          className="flex h-6 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium transition active:scale-95"
          style={{
            background: 'var(--bg)',
            color: 'var(--ink-soft)',
            border: '1px solid var(--line)',
            boxShadow: '0 1px 3px rgba(0,0,0,0.06)',
          }}
          aria-label={t('railHide')}
        >
          <RailHideIcon size={11} className="shrink-0 text-ink-faint" />
          <span>{t('railHide')}</span>
        </button>
      </div>

      {/* 表层滑动内容：绑定 touch 手势 */}
      <div
        ref={trackRef}
        className="swipe-track relative w-full"
        style={{ transform: 'translateX(0px)' }}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchEnd}
        onClickCapture={(e) => {
          // 若正处于展开露出态，拦截主内容点击，优先收回原位
          if (revealedRef.current) {
            e.preventDefault();
            e.stopPropagation();
            closeReveal();
          }
        }}
      >
        {children}
      </div>
    </div>
  );
}

export default SwipeRail;
