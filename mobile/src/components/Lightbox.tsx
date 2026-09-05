import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useEnterLeave } from '../hooks/useEnterLeave';
import { useBackIntercept } from '../hooks/useBackIntercept';
/**
 * Lightbox — 手机端图片放大查看（全屏 + 触屏手势缩放与平移）：
 *  - 黑色半透明遮罩 + 居中原图（带安全区预留，不裁切不糊缩）；
 *  - 触屏手势完整支持：
 *    1. 双指捏合/张开自由缩放（Pinch-to-zoom，1x ~ 4x），松手边界弹性吸附回弹；
 *    2. 双击快速缩放（Double-tap to zoom）：1x 时以点击位置为锚点迅速放大至 2.5x，放大时双击平滑还原 1x；
 *    3. 放大态下（scale > 1）单指拖拽平移（Pan）：自如上下左右推移查看长截图任意部位（包括最底部）；
 *    4. 原始大小下（scale <= 1）单指下拉关闭（Pull-down to dismiss）：保留位移跟手、阻尼缩放与背景渐隐，
 *       下拉超过阈值（80px 或瞬时速度 > 0.4px/ms）松手自动关闭，未达阈值平滑弹性回弹；
 *    5. 点遮罩/图片/× 任意处轻点关闭（整屏即关闭热区，拖拽平移及双击不误关）；
 *  - 进离场 overlay-in/out + pop-in/out 动画（useEnterLeave 防硬切，离场期用 lastSrc 快照续显防闪空）；
 *  - 系统返回键（Android 物理返回/手势/浏览器后退）拦截：打开时 pushState，按 back 仅关闭图片预览。
 */
interface Transform {
  scale: number;
  x: number;
  y: number;
}

const INITIAL_TRANSFORM: Transform = { scale: 1, x: 0, y: 0 };
const MIN_SCALE = 1;
const MAX_SCALE = 4;
const DOUBLE_TAP_SCALE = 2.5;

export function Lightbox({
  src,
  onClose,
  portal = true,
}: {
  src: string | null;
  onClose: () => void;
  portal?: boolean;
}): JSX.Element | null {
  const { mounted, leaving } = useEnterLeave(!!src, 180);
  const lastSrcRef = useRef<string | null>(null);
  if (src) lastSrcRef.current = src;
  useBackIntercept(!!src, onClose, { modal: 'lightbox' });
  const containerRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  // 当前图片的变换状态（scale, x, y）
  const transformRef = useRef<Transform>({ ...INITIAL_TRANSFORM });

  // 区分手势类型：'none' | 'pull' | 'pan' | 'pinch'
  const modeRef = useRef<'none' | 'pull' | 'pan' | 'pinch'>('none');

  // 下拉退出（pull-down to dismiss）手势记录
  const pullGestureRef = useRef<{
    x0: number;
    y0: number;
    samples: Array<{ x: number; y: number; t: number }>;
    locked: 'down' | 'other' | null;
    isDragging: boolean;
  }>({ x0: 0, y0: 0, samples: [], locked: null, isDragging: false });

  // 双指捏合缩放（pinch）手势记录
  const pinchGestureRef = useRef<{
    d0: number;
    c0: { x: number; y: number };
    startTransform: Transform;
  }>({ d0: 0, c0: { x: 0, y: 0 }, startTransform: { ...INITIAL_TRANSFORM } });

  // 放大态单指平移（pan）手势记录
  const panGestureRef = useRef<{
    startX: number;
    startY: number;
    initialTransform: Transform;
    moved: boolean;
  }>({ startX: 0, startY: 0, initialTransform: { ...INITIAL_TRANSFORM }, moved: false });

  // 双击检测记录
  const lastTapRef = useRef<{ time: number; x: number; y: number }>({ time: 0, x: 0, y: 0 });

  const lastDragEndRef = useRef<number>(0);
  const reboundTimerRef = useRef<number | null>(null);

  // 计算当前 scale 下的平移边界限制
  const getBounds = (scale: number): { maxX: number; maxY: number } => {
    const W = containerRef.current?.clientWidth || window.innerWidth || 375;
    const H = containerRef.current?.clientHeight || window.innerHeight || 667;
    const baseW = imgRef.current?.clientWidth || W;
    const baseH = imgRef.current?.clientHeight || H;
    const renderedW = baseW * scale;
    const renderedH = baseH * scale;
    // 允许 20px 的安全区富余，保证能够彻底推过视口边缘完整看清底部与顶部
    const maxX = Math.max(0, (renderedW - W) / 2 + 10);
    const maxY = Math.max(0, (renderedH - H) / 2 + 20);
    return { maxX, maxY };
  };

  const clampBounds = (scale: number, x: number, y: number): { x: number; y: number } => {
    const { maxX, maxY } = getBounds(scale);
    return {
      x: Math.max(-maxX, Math.min(maxX, x)),
      y: Math.max(-maxY, Math.min(maxY, y)),
    };
  };

  const applyTransform = (t: Transform): void => {
    transformRef.current = t;
    if (imgRef.current) {
      imgRef.current.style.transform = `translate3d(${t.x.toFixed(1)}px, ${t.y.toFixed(1)}px, 0) scale(${t.scale.toFixed(3)})`;
    }
  };

  // 换图或重开时复位可能残留的内联样式
  useEffect(() => {
    if (reboundTimerRef.current) {
      clearTimeout(reboundTimerRef.current);
      reboundTimerRef.current = null;
    }
    transformRef.current = { ...INITIAL_TRANSFORM };
    modeRef.current = 'none';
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

  // 打开图片时主动收起可能顶出的系统软键盘，防输入法遮挡视口
  useEffect(() => {
    if (src && typeof document !== 'undefined') {
      (document.activeElement as HTMLElement)?.blur?.();
    }
  }, [src]);

  const onTouchStart = (e: React.TouchEvent): void => {
    if (leaving) return;
    if (reboundTimerRef.current) {
      clearTimeout(reboundTimerRef.current);
      reboundTimerRef.current = null;
    }

    // 双指触摸 -> 开启 Pinch-to-zoom
    if (e.touches.length === 2) {
      const t1 = e.touches[0]!;
      const t2 = e.touches[1]!;
      const d0 = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
      const c0 = { x: (t1.clientX + t2.clientX) / 2, y: (t1.clientY + t2.clientY) / 2 };
      modeRef.current = 'pinch';
      pinchGestureRef.current = {
        d0,
        c0,
        startTransform: { ...transformRef.current },
      };
      if (imgRef.current) imgRef.current.style.transition = 'none';
      if (containerRef.current) containerRef.current.style.transition = 'none';
      return;
    }

    // 单指触摸
    if (e.touches.length === 1) {
      const t = e.touches[0]!;
      const now = performance.now();

      // 检测双击（间隔 < 280ms 且位移 < 24px）
      const dt = now - lastTapRef.current.time;
      const dist = Math.hypot(t.clientX - lastTapRef.current.x, t.clientY - lastTapRef.current.y);
      if (dt < 280 && dist < 24) {
        // 双击响应
        lastTapRef.current = { time: 0, x: 0, y: 0 };
        lastDragEndRef.current = Date.now();
        if (imgRef.current) {
          imgRef.current.style.transition = 'transform 220ms cubic-bezier(0.32, 0.72, 0, 1)';
        }
        if (transformRef.current.scale > 1.1) {
          // 当前已放大 -> 双击还原至 1x
          applyTransform({ ...INITIAL_TRANSFORM });
        } else {
          // 当前 1x -> 双击以点击处为中心放大至 2.5x
          const W = containerRef.current?.clientWidth || window.innerWidth || 375;
          const H = containerRef.current?.clientHeight || window.innerHeight || 667;
          const targetScale = DOUBLE_TAP_SCALE;
          const rawX = -(t.clientX - W / 2) * (targetScale - 1);
          const rawY = -(t.clientY - H / 2) * (targetScale - 1);
          const clamped = clampBounds(targetScale, rawX, rawY);
          applyTransform({ scale: targetScale, ...clamped });
        }
        modeRef.current = 'none';
        return;
      }
      lastTapRef.current = { time: now, x: t.clientX, y: t.clientY };

      // 如果当前正处于放大态 -> 进入单指平移（Pan）
      if (transformRef.current.scale > 1.05) {
        modeRef.current = 'pan';
        panGestureRef.current = {
          startX: t.clientX,
          startY: t.clientY,
          initialTransform: { ...transformRef.current },
          moved: false,
        };
        if (imgRef.current) imgRef.current.style.transition = 'none';
        return;
      }

      // 当前处于 1x 态 -> 进入单指下拉（Pull）检测
      modeRef.current = 'pull';
      pullGestureRef.current = {
        x0: t.clientX,
        y0: t.clientY,
        samples: [{ x: t.clientX, y: t.clientY, t: now }],
        locked: null,
        isDragging: false,
      };
      if (imgRef.current) imgRef.current.style.transition = 'none';
      if (containerRef.current) containerRef.current.style.transition = 'none';
      if (btnRef.current) btnRef.current.style.transition = 'none';
    }
  };

  const onTouchMove = (e: React.TouchEvent): void => {
    if (leaving) return;

    // 1. 双指 Pinch 缩放
    if (modeRef.current === 'pinch' && e.touches.length === 2) {
      const t1 = e.touches[0]!;
      const t2 = e.touches[1]!;
      const d1 = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
      const c1 = { x: (t1.clientX + t2.clientX) / 2, y: (t1.clientY + t2.clientY) / 2 };
      const { d0, c0, startTransform } = pinchGestureRef.current;
      const ratio = d1 / Math.max(10, d0);
      // 允许过程中短暂超出 [1, 4] 弹性区间 (0.75 ~ 5)
      const newScale = Math.max(0.75, Math.min(5, startTransform.scale * ratio));

      const W = containerRef.current?.clientWidth || window.innerWidth || 375;
      const H = containerRef.current?.clientHeight || window.innerHeight || 667;
      const vcX = W / 2;
      const vcY = H / 2;
      const k = newScale / Math.max(0.01, startTransform.scale);
      const targetX = c1.x - vcX - (c0.x - vcX - startTransform.x) * k;
      const targetY = c1.y - vcY - (c0.y - vcY - startTransform.y) * k;

      applyTransform({ scale: newScale, x: targetX, y: targetY });
      return;
    }

    // 2. 放大态单指平移（Pan）
    if (modeRef.current === 'pan' && e.touches.length === 1) {
      const t = e.touches[0]!;
      const { startX, startY, initialTransform } = panGestureRef.current;
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;
      if (Math.hypot(dx, dy) > 3) {
        panGestureRef.current.moved = true;
      }

      const rawX = initialTransform.x + dx;
      const rawY = initialTransform.y + dy;
      const { maxX, maxY } = getBounds(initialTransform.scale);

      // 边缘施加 0.35 阻尼
      let dampedX = rawX;
      if (rawX > maxX) dampedX = maxX + (rawX - maxX) * 0.35;
      else if (rawX < -maxX) dampedX = -maxX + (rawX + maxX) * 0.35;

      let dampedY = rawY;
      if (rawY > maxY) dampedY = maxY + (rawY - maxY) * 0.35;
      else if (rawY < -maxY) dampedY = -maxY + (rawY + maxY) * 0.35;

      applyTransform({ scale: initialTransform.scale, x: dampedX, y: dampedY });
      return;
    }

    // 3. 1x 态单指下拉退出（Pull）
    if (modeRef.current === 'pull' && e.touches.length === 1) {
      const g = pullGestureRef.current;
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
    }
  };

  const onTouchEnd = (): void => {
    // 1. 双指 Pinch 结束
    if (modeRef.current === 'pinch') {
      lastDragEndRef.current = Date.now();
      const cur = transformRef.current;
      if (imgRef.current) {
        imgRef.current.style.transition = 'transform 220ms cubic-bezier(0.32, 0.72, 0, 1)';
      }
      if (cur.scale < 1.05) {
        // 缩小至接近 1 -> 弹性复位回 1x
        applyTransform({ ...INITIAL_TRANSFORM });
      } else {
        const clampedScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, cur.scale));
        const clampedPos = clampBounds(clampedScale, cur.x, cur.y);
        applyTransform({ scale: clampedScale, ...clampedPos });
      }
      reboundTimerRef.current = window.setTimeout(() => {
        if (imgRef.current) imgRef.current.style.transition = '';
      }, 230);
      modeRef.current = 'none';
      return;
    }

    // 2. 放大态单指平移（Pan）结束
    if (modeRef.current === 'pan') {
      if (panGestureRef.current.moved) {
        lastDragEndRef.current = Date.now();
      }
      const cur = transformRef.current;
      const clamped = clampBounds(cur.scale, cur.x, cur.y);
      if (cur.x !== clamped.x || cur.y !== clamped.y) {
        if (imgRef.current) {
          imgRef.current.style.transition = 'transform 220ms cubic-bezier(0.32, 0.72, 0, 1)';
        }
        applyTransform({ scale: cur.scale, ...clamped });
        reboundTimerRef.current = window.setTimeout(() => {
          if (imgRef.current) imgRef.current.style.transition = '';
        }, 230);
      }
      modeRef.current = 'none';
      return;
    }

    // 3. 1x 态下拉退出（Pull）结束
    const g = pullGestureRef.current;
    if (!g.isDragging || g.locked !== 'down' || leaving) {
      pullGestureRef.current = { x0: 0, y0: 0, samples: [], locked: null, isDragging: false };
      modeRef.current = 'none';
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
    pullGestureRef.current = { x0: 0, y0: 0, samples: [], locked: null, isDragging: false };
    modeRef.current = 'none';
  };

  const onContainerClick = (): void => {
    // 拖拽平移/双击刚结束 300ms 内抑制浏览器合成的 click 事件，防误触关闭
    if (Date.now() - lastDragEndRef.current < 300) return;
    onClose();
  };

  if (!mounted) return null;
  const shown = lastSrcRef.current;
  const node = (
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
          style={{
            maxHeight: 'calc(100% - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 24px)',
            maxWidth: 'calc(100% - 16px)',
          }}
        />
      )}
      <button
        ref={btnRef}
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        aria-label="关闭"
        className="absolute flex h-9 w-9 items-center justify-center rounded-full text-[15px] text-white transition-opacity"
        style={{
          top: 'max(14px, env(safe-area-inset-top, 14px))',
          right: 'max(14px, env(safe-area-inset-right, 14px))',
          background: 'rgba(255,255,255,0.14)',
        }}
      >
        ✕
      </button>
    </div>
  );

  return portal && typeof document !== 'undefined' ? createPortal(node, document.body) : node;
}
