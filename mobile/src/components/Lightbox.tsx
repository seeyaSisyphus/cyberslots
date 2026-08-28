import { useEffect, useRef } from 'react';

import { useEnterLeave } from '../hooks/useEnterLeave';
import { useBackIntercept } from '../hooks/useBackIntercept';

/**
 * Lightbox — 手机端图片放大查看（全屏）：
 *  - 黑色半透明遮罩 + 居中原图（object-contain，不裁切不糊缩）；
 *  - 点遮罩/图片/× 任意处关闭（整屏即关闭热区）；
 *  - 手势支持：手指按住图片/遮罩下拉（pull-down to dismiss），支持位移跟手、阻尼缩放与背景渐隐，
 *    下拉超过阈值（80px 或瞬时速度 > 0.4px/ms）松手自动关闭，未达阈值平滑弹性回弹；
 *  - 进离场 overlay-in/out + pop-in/out 动画（useEnterLeave 防硬切，
 *    离场期用 lastSrc 快照续显防闪空）；
 *  - 系统返回键（Android 物理返回/手势/浏览器后退）拦截：打开时 pushState，
 *    按 back 时仅关闭图片预览而不退回首页。
 */
export function Lightbox({ src, onClose }: { src: string | null; onClose: () => void }): JSX.Element | null {
  const { mounted, leaving } = useEnterLeave(!!src, 180);
  const lastSrcRef = useRef<string | null>(null);
  if (src) lastSrcRef.current = src;

  useBackIntercept(!!src, onClose, { modal: 'lightbox' });

  const containerRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  // 手势状态记录
  const gestureRef = useRef<{
    x0: number;
    y0: number;
    samples: Array<{ x: number; y: number; t: number }>;
    locked: 'down' | 'other' | null;
    isDragging: boolean;
  }>({ x0: 0, y0: 0, samples: [], locked: null, isDragging: false });

  const lastDragEndRef = useRef<number>(0);
  const reboundTimerRef = useRef<number | null>(null);

  // 换图或重开时复位可能残留的内联样式
  useEffect(() => {
    if (reboundTimerRef.current) {
      clearTimeout(reboundTimerRef.current);
      reboundTimerRef.current = null;
    }
    if (containerRef.current) {
      containerRef.current.style.backgroundColor = '';
      containerRef.current.style.transition = '';
    }
    if (imgRef.current) {
      imgRef.current.style.transform = '';
      imgRef.current.style.opacity = '';
      imgRef.current.style.transition = '';
    }
    if (btnRef.current) {
      btnRef.current.style.opacity = '';
      btnRef.current.style.transition = '';
    }
  }, [src, mounted]);

  const onTouchStart = (e: React.TouchEvent): void => {
    if (leaving || e.touches.length !== 1) return;
    if (reboundTimerRef.current) {
      clearTimeout(reboundTimerRef.current);
      reboundTimerRef.current = null;
    }
    const t = e.touches[0]!;
    const now = performance.now();
    gestureRef.current = {
      x0: t.clientX,
      y0: t.clientY,
      samples: [{ x: t.clientX, y: t.clientY, t: now }],
      locked: null,
      isDragging: false,
    };
    if (imgRef.current) imgRef.current.style.transition = 'none';
    if (containerRef.current) containerRef.current.style.transition = 'none';
    if (btnRef.current) btnRef.current.style.transition = 'none';
  };

  const onTouchMove = (e: React.TouchEvent): void => {
    if (leaving || e.touches.length !== 1) return;
    const g = gestureRef.current;
    if (!g.samples.length) return;
    const t = e.touches[0]!;
    const now = performance.now();
    const dx = t.clientX - g.x0;
    const dy = t.clientY - g.y0;

    g.samples.push({ x: t.clientX, y: t.clientY, t: now });
    if (g.samples.length > 5) g.samples.shift();

    if (g.locked === null) {
      const dist = Math.hypot(dx, dy);
      if (dist >= 6) {
        if (dy > 0 && dy >= Math.abs(dx) * 0.5) {
          g.locked = 'down';
          g.isDragging = true;
        } else {
          g.locked = 'other';
        }
      }
    }

    if (g.locked === 'down') {
      let scale: number;
      let alpha: number;
      let transX: number;
      let transY: number;

      if (dy > 0) {
        scale = Math.max(0.55, 1 - dy / 1000);
        alpha = Math.max(0, 0.88 * (1 - dy / 300));
        transX = dx * 0.35;
        transY = dy;
      } else {
        // 向上轻微阻尼
        scale = 1;
        alpha = 0.88;
        transX = dx * 0.2;
        transY = dy * 0.2;
      }

      if (containerRef.current) {
        containerRef.current.style.backgroundColor = `rgba(0, 0, 0, ${alpha.toFixed(3)})`;
      }
      if (imgRef.current) {
        imgRef.current.style.transform = `translate3d(${transX.toFixed(1)}px, ${transY.toFixed(1)}px, 0) scale(${scale.toFixed(3)})`;
      }
      if (btnRef.current) {
        btnRef.current.style.opacity = `${Math.max(0, 1 - dy / 100).toFixed(2)}`;
      }
    }
  };

  const onTouchEnd = (): void => {
    const g = gestureRef.current;
    if (!g.isDragging || g.locked !== 'down' || leaving) {
      gestureRef.current = { x0: 0, y0: 0, samples: [], locked: null, isDragging: false };
      return;
    }

    lastDragEndRef.current = Date.now();
    const samples = g.samples;
    const first = samples[0]!;
    const last = samples[samples.length - 1]!;
    const dt = Math.max(1, last.t - first.t);
    const vy = (last.y - first.y) / dt;
    const dy = last.y - g.y0;
    const dx = last.x - g.x0;

    const shouldClose = dy > 80 || (dy > 30 && vy > 0.4);

    if (shouldClose) {
      if (containerRef.current) {
        containerRef.current.style.transition = 'background-color 160ms ease-out';
        containerRef.current.style.backgroundColor = 'rgba(0, 0, 0, 0)';
      }
      if (imgRef.current) {
        imgRef.current.style.transition = 'transform 160ms ease-out, opacity 160ms ease-out';
        imgRef.current.style.transform = `translate3d(${(dx * 0.35).toFixed(1)}px, ${(dy + 180).toFixed(1)}px, 0) scale(0.6)`;
        imgRef.current.style.opacity = '0';
      }
      if (btnRef.current) {
        btnRef.current.style.transition = 'opacity 160ms ease-out';
        btnRef.current.style.opacity = '0';
      }
      onClose();
    } else {
      // 弹性回弹
      if (containerRef.current) {
        containerRef.current.style.transition = 'background-color 220ms cubic-bezier(0.32, 0.72, 0, 1)';
        containerRef.current.style.backgroundColor = 'rgba(0, 0, 0, 0.88)';
      }
      if (imgRef.current) {
        imgRef.current.style.transition = 'transform 220ms cubic-bezier(0.32, 0.72, 0, 1)';
        imgRef.current.style.transform = 'translate3d(0, 0, 0) scale(1)';
      }
      if (btnRef.current) {
        btnRef.current.style.transition = 'opacity 220ms ease-out';
        btnRef.current.style.opacity = '1';
      }
      reboundTimerRef.current = window.setTimeout(() => {
        if (imgRef.current) imgRef.current.style.transition = '';
        if (containerRef.current) containerRef.current.style.transition = '';
        if (btnRef.current) btnRef.current.style.transition = '';
      }, 230);
    }
    gestureRef.current = { x0: 0, y0: 0, samples: [], locked: null, isDragging: false };
  };

  const onContainerClick = (): void => {
    // 拖拽刚结束 300ms 内抑制浏览器合成的 click 事件，防误触重复调用
    if (Date.now() - lastDragEndRef.current < 300) return;
    onClose();
  };

  if (!mounted) return null;
  const shown = lastSrcRef.current;
  return (
    <div
      ref={containerRef}
      className={`fixed inset-0 z-50 flex items-center justify-center ${leaving ? 'overlay-out' : 'overlay-in'}`}
      style={{
        background: 'rgba(0,0,0,0.88)',
        pointerEvents: leaving ? 'none' : undefined,
        touchAction: 'none',
        userSelect: 'none',
        WebkitUserSelect: 'none',
      }}
      onClick={onContainerClick}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchEnd}
      role="dialog"
      aria-label="图片预览"
    >
      {shown && (
        <img
          ref={imgRef}
          src={shown}
          alt=""
          draggable={false}
          className={`max-h-full max-w-full select-none object-contain ${leaving ? 'pop-out' : 'pop-in'}`}
        />
      )}
      <button
        ref={btnRef}
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        aria-label="关闭"
        className="absolute right-3 top-3 flex h-9 w-9 items-center justify-center rounded-full text-[15px] text-white transition-opacity"
        style={{ background: 'rgba(255,255,255,0.14)' }}
      >
        ✕
      </button>
    </div>
  );
}
