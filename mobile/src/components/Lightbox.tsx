import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useEnterLeave } from '../hooks/useEnterLeave';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useT } from '../i18n';
/**
 * Lightbox — 手机端图片放大查看（全屏 + 触屏手势缩放/平移/换图）：
 *  - 黑色半透明遮罩 + 居中原图（带安全区预留，不裁切不糊缩）；
 *  - 受控索引：父级持有 index（null = 关闭），同组图片 srcs 内滑动或点箭头只回调
 *    onIndexChange，组件不自持索引；index 越界（图片被移除后数组变短）或落在未就绪
 *    槽位（null）时按关闭降级处理，绝不崩；
 *  - 触屏手势完整支持：
 *    1. 双指捏合/张开自由缩放（Pinch-to-zoom，1x ~ 4x），松手边界弹性吸附回弹；
 *    2. 双击快速缩放（Double-tap to zoom）：1x 时以点击位置为锚点迅速放大至 2.5x，放大时双击平滑还原 1x；
 *    3. 放大态下（scale > 1）单指拖拽平移（Pan）：自如上下左右推移查看长截图任意部位（包括最底部）；
 *    4. 原始大小下（scale <= 1）单指水平拖动 = 换图（位移 > 60px 或速度 > 0.4px/ms 松手切换，
 *       到数组边界按 0.35 阻尼跟手且绝不换出去）；单指垂直下拉 = 关闭（阈值 80px 或速度 > 0.4px/ms）；
 *    5. 点遮罩/图片/× 任意处轻点关闭（整屏即关闭热区，拖拽平移及双击不误关）；
 *  - srcs.length > 1 时屏幕左右两侧显圆形箭头、底部显 n / m 计数胶囊（边界档位置灰）；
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
/** 方向锁阈值（px）：位移到这个量级才判横竖主导，避免轻点抖动被当成拖拽。 */
const DIRECTION_LOCK_PX = 6;
/** 换图松手判定：位移 > 60px 或水平速度 > 0.4px/ms（与下拉关闭阈值同一量级）。 */
const SWAP_COMMIT_PX = 60;
const SWAP_COMMIT_V = 0.4;
/** 目标图不存在时跟手位移的阻尼系数（给手感反馈但换不出去）。 */
const EDGE_DAMPING = 0.35;

export function Lightbox({
  srcs,
  index,
  onIndexChange,
  onClose,
  portal = true,
}: {
  /** 同组图片（含未就绪槽位 null，长度即总数） */
  srcs: ReadonlyArray<string | null>;
  /** 当前索引；null = 关闭（受控） */
  index: number | null;
  /** 切换回调（滑动/箭头触发，父级写回 index） */
  onIndexChange: (next: number) => void;
  onClose: () => void;
  portal?: boolean;
}): JSX.Element | null {
  const t = useT();
  const open = index !== null && index >= 0 && index < srcs.length && !!srcs[index];
  const cur = open && index !== null ? srcs[index] ?? null : null;
  const canPrev = open && index !== null && index > 0 && !!srcs[index - 1];
  const canNext = open && index !== null && index < srcs.length - 1 && !!srcs[index + 1];

  const { mounted, leaving } = useEnterLeave(open, 180);
  // 离场期 srcs/index 已变空，用最后一张有效图的快照与序号续显，避免闪空与计数跳回 1
  const lastSrcRef = useRef<string | null>(null);
  const lastIndexRef = useRef(0);
  const lastCountRef = useRef(0);
  if (cur) lastSrcRef.current = cur;
  if (open && index !== null) lastIndexRef.current = index;
  if (open) lastCountRef.current = srcs.length;
  useBackIntercept(open, onClose, { modal: 'lightbox' });

  // 受控索引失效（打开期父级清空/移除图片）→ 回写关闭：否则残留 index 会在图片重新变有效时
  // 让灯箱「自己弹开」；同一失效索引只通知一次，父级不理会也不会重复触发。
  const staleIdxRef = useRef<number | null>(null);
  useEffect(() => {
    if (index === null) {
      staleIdxRef.current = null;
      return;
    }
    const bad = index < 0 || index >= srcs.length || !srcs[index];
    if (!bad) {
      staleIdxRef.current = null;
      return;
    }
    if (staleIdxRef.current !== index) {
      staleIdxRef.current = index;
      onClose();
    }
  }, [index, srcs, onClose]);
  const containerRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  // 左右箭头 + 计数胶囊的容器：随下拉/离场与关闭键一起淡出
  const navRef = useRef<HTMLDivElement>(null);

  // 当前图片的变换状态（scale, x, y）
  const transformRef = useRef<Transform>({ ...INITIAL_TRANSFORM });

  // 区分手势类型：'none' | 'drag' | 'pan' | 'pinch'
  const modeRef = useRef<'none' | 'drag' | 'pan' | 'pinch'>('none');

  // 1x 态单指手势记录：横向 = 换图（next/prev），纵向 = 下拉关闭（down），other = 忽略
  const dragGestureRef = useRef<{
    x0: number;
    y0: number;
    samples: Array<{ x: number; y: number; t: number }>;
    locked: 'down' | 'next' | 'prev' | 'other' | null;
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

  // 换图进场动画：nonce 递增让 img 重挂载重播对应方向的滑入动画，重挂载同时天然丢弃
  // 跟手期间写入的内联 transform（不会残留），dir 记录是左滑（next）还是右滑（prev）
  const [swap, setSwap] = useState<{ nonce: number; dir: 'prev' | 'next' }>({ nonce: 0, dir: 'next' });

  // 重新打开（open 上升沿）复位换图标记：本次打开的首帧走 pop-in，而不是沿用上次滑入方向。
  // 渲染期同步收敛的 setState（React 官方「props 变化时调整 state」模式），不会闪一帧。
  const wasOpenRef = useRef(false);
  if (wasOpenRef.current !== open) {
    wasOpenRef.current = open;
    if (open && swap.nonce !== 0) setSwap({ nonce: 0, dir: 'next' });
  }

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

  // 换图或重开时复位缩放/平移（cur 变化即换图），并清掉手势残留的内联样式
  useEffect(() => {
    if (reboundTimerRef.current) {
      clearTimeout(reboundTimerRef.current);
      reboundTimerRef.current = null;
    }
    transformRef.current = { ...INITIAL_TRANSFORM };
    modeRef.current = 'none';
    dragGestureRef.current = { x0: 0, y0: 0, samples: [], locked: null, isDragging: false };
    if (containerRef.current) {
      containerRef.current.style.backgroundColor = '';
      containerRef.current.style.transition = '';
    }
    if (imgRef.current) {
      imgRef.current.style.transform = '';
      imgRef.current.style.opacity = '';
      imgRef.current.style.transition = '';
      imgRef.current.style.animation = '';
    }
    if (btnRef.current) {
      btnRef.current.style.opacity = '';
      btnRef.current.style.transition = '';
    }
    if (navRef.current) {
      navRef.current.style.opacity = '';
      navRef.current.style.transition = '';
    }
  }, [cur, mounted]);

  // 打开图片时主动收起可能顶出的系统软键盘，防输入法遮挡视口
  useEffect(() => {
    if (open && typeof document !== 'undefined') {
      (document.activeElement as HTMLElement)?.blur?.();
    }
  }, [open]);

  /**
   * 触发换图：只在目标槽位已就绪时切换（空槽位/越界一律不动，避免切到空图即关闭）；
   * 只回调父级写回 index，跟手位移由 img 重挂载丢弃，新图以滑入动画进场。
   */
  const swapTo = (dir: 'prev' | 'next'): void => {
    if (index === null) return;
    const target = dir === 'next' ? index + 1 : index - 1;
    if (target < 0 || target >= srcs.length || !srcs[target]) return;
    // 抑制拖拽/连点后浏览器合成的 click，防被当成轻点关闭灯箱
    lastDragEndRef.current = Date.now();
    setSwap((s) => ({ nonce: s.nonce + 1, dir }));
    onIndexChange(target);
  };

  /** 换图手势未达阈值或到边界时的弹性回弹归位（清掉跟手写入的内联位移）。 */
  const reboundSwap = (): void => {
    if (imgRef.current) {
      imgRef.current.style.transition = 'transform 220ms cubic-bezier(0.32, 0.72, 0, 1), opacity 220ms ease-out';
      imgRef.current.style.transform = 'translate3d(0, 0, 0) scale(1)';
      imgRef.current.style.opacity = '1';
    }
    reboundTimerRef.current = window.setTimeout(() => {
      if (imgRef.current) imgRef.current.style.transition = '';
    }, 230);
  };

  const onTouchStart = (e: React.TouchEvent): void => {
    if (leaving) return;
    if (reboundTimerRef.current) {
      clearTimeout(reboundTimerRef.current);
      reboundTimerRef.current = null;
    }
    // 换图滑入动画期间开始新手势：先停掉动画，否则动画的 transform 会盖住跟手位移
    if (imgRef.current) imgRef.current.style.animation = 'none';

    // 双指触摸 -> 开启 Pinch-to-zoom
    if (e.touches.length === 2) {
      const t1 = e.touches[0]!;
      const t2 = e.touches[1]!;
      const d0 = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
      const c0 = { x: (t1.clientX + t2.clientX) / 2, y: (t1.clientY + t2.clientY) / 2 };
      modeRef.current = 'pinch';
      // 丢弃单指拖动锁：否则 pinch 收尾的第二次 touchend 会拿旧 samples 误判成换图/关闭
      dragGestureRef.current = { x0: 0, y0: 0, samples: [], locked: null, isDragging: false };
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
      const t1 = e.touches[0]!;
      const now = performance.now();

      // 检测双击（间隔 < 280ms 且位移 < 24px）
      const dt = now - lastTapRef.current.time;
      const dist = Math.hypot(t1.clientX - lastTapRef.current.x, t1.clientY - lastTapRef.current.y);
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
          const rawX = -(t1.clientX - W / 2) * (targetScale - 1);
          const rawY = -(t1.clientY - H / 2) * (targetScale - 1);
          const clamped = clampBounds(targetScale, rawX, rawY);
          applyTransform({ scale: targetScale, ...clamped });
        }
        modeRef.current = 'none';
        return;
      }
      lastTapRef.current = { time: now, x: t1.clientX, y: t1.clientY };

      // 如果当前正处于放大态 -> 进入单指平移（Pan），放大态横向拖动也只平移不换图
      if (transformRef.current.scale > 1.05) {
        modeRef.current = 'pan';
        panGestureRef.current = {
          startX: t1.clientX,
          startY: t1.clientY,
          initialTransform: { ...transformRef.current },
          moved: false,
        };
        if (imgRef.current) imgRef.current.style.transition = 'none';
        return;
      }

      // 当前处于 1x 态 -> 进入单指拖拽检测（横向换图 / 纵向下拉关闭）
      modeRef.current = 'drag';
      dragGestureRef.current = {
        x0: t1.clientX,
        y0: t1.clientY,
        samples: [{ x: t1.clientX, y: t1.clientY, t: now }],
        locked: null,
        isDragging: false,
      };
      if (imgRef.current) imgRef.current.style.transition = 'none';
      if (containerRef.current) containerRef.current.style.transition = 'none';
      if (btnRef.current) btnRef.current.style.transition = 'none';
      if (navRef.current) navRef.current.style.transition = 'none';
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
      const t1 = e.touches[0]!;
      const { startX, startY, initialTransform } = panGestureRef.current;
      const dx = t1.clientX - startX;
      const dy = t1.clientY - startY;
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

    // 3. 1x 态单指拖拽：先做方向锁，横向主导 = 换图跟手，纵向主导 = 下拉关闭跟手
    if (modeRef.current === 'drag' && e.touches.length === 1) {
      const g = dragGestureRef.current;
      if (!g.samples.length) return;
      const t1 = e.touches[0]!;
      const now = performance.now();
      const dx = t1.clientX - g.x0;
      const dy = t1.clientY - g.y0;

      g.samples.push({ x: t1.clientX, y: t1.clientY, t: now });
      if (g.samples.length > 5) g.samples.shift();

      if (g.locked === null) {
        const dist = Math.hypot(dx, dy);
        if (dist >= DIRECTION_LOCK_PX) {
          if (Math.abs(dx) > Math.abs(dy) * 1.2) {
            // 水平主导 -> 换图（左滑 = 下一张，右滑 = 上一张）
            g.locked = dx < 0 ? 'next' : 'prev';
          } else if (dy > 0 && dy >= Math.abs(dx) * 0.5) {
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
        const fade = `${Math.max(0, 1 - dy / 100).toFixed(2)}`;
        if (btnRef.current) btnRef.current.style.opacity = fade;
        if (navRef.current) navRef.current.style.opacity = fade;
      } else if (g.locked === 'next' || g.locked === 'prev') {
        // 跟手位移：目标图不存在（数组边界/空槽位）时施加 0.35 阻尼，换不出去
        const reachable = g.locked === 'next' ? canNext : canPrev;
        const follow = reachable ? dx : dx * EDGE_DAMPING;
        const W = containerRef.current?.clientWidth || window.innerWidth || 375;
        const progress = Math.min(1, Math.abs(dx) / Math.max(1, W));
        if (imgRef.current) {
          imgRef.current.style.transform = `translate3d(${follow.toFixed(1)}px, 0, 0) scale(${(1 - progress * 0.06).toFixed(3)})`;
          imgRef.current.style.opacity = `${(1 - progress * 0.25).toFixed(2)}`;
        }
      }
    }
  };

  const onTouchEnd = (e: React.TouchEvent): void => {
    // 1. 双指 Pinch 结束
    if (modeRef.current === 'pinch') {
      lastDragEndRef.current = Date.now();
      const current = transformRef.current;
      if (imgRef.current) {
        imgRef.current.style.transition = 'transform 220ms cubic-bezier(0.32, 0.72, 0, 1)';
      }
      if (current.scale < 1.05) {
        // 缩小至接近 1 -> 弹性复位回 1x
        applyTransform({ ...INITIAL_TRANSFORM });
      } else {
        const clampedScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, current.scale));
        const clampedPos = clampBounds(clampedScale, current.x, current.y);
        applyTransform({ scale: clampedScale, ...clampedPos });
      }
      reboundTimerRef.current = window.setTimeout(() => {
        if (imgRef.current) imgRef.current.style.transition = '';
      }, 230);
      dragGestureRef.current = { x0: 0, y0: 0, samples: [], locked: null, isDragging: false };
      // 还留着一根手指（另一根先抬起）时按当前缩放态无缝续接：放大→平移、1x→拖动/换图，
      // 不必全部抬起重按（原生相册的手感）。
      if (e.touches.length === 1) {
        const t1 = e.touches[0]!;
        if (transformRef.current.scale > 1.05) {
          modeRef.current = 'pan';
          panGestureRef.current = {
            startX: t1.clientX,
            startY: t1.clientY,
            initialTransform: { ...transformRef.current },
            moved: false,
          };
        } else {
          modeRef.current = 'drag';
          dragGestureRef.current = {
            x0: t1.clientX,
            y0: t1.clientY,
            samples: [{ x: t1.clientX, y: t1.clientY, t: performance.now() }],
            locked: null,
            isDragging: false,
          };
        }
        return;
      }
      modeRef.current = 'none';
      return;
    }

    // 2. 放大态单指平移（Pan）结束
    if (modeRef.current === 'pan') {
      if (panGestureRef.current.moved) {
        lastDragEndRef.current = Date.now();
      }
      const current = transformRef.current;
      const clamped = clampBounds(current.scale, current.x, current.y);
      if (current.x !== clamped.x || current.y !== clamped.y) {
        if (imgRef.current) {
          imgRef.current.style.transition = 'transform 220ms cubic-bezier(0.32, 0.72, 0, 1)';
        }
        applyTransform({ scale: current.scale, ...clamped });
        reboundTimerRef.current = window.setTimeout(() => {
          if (imgRef.current) imgRef.current.style.transition = '';
        }, 230);
      }
      modeRef.current = 'none';
      return;
    }

    // 3. 1x 态横向换图松手判定
    const g = dragGestureRef.current;
    if (g.locked === 'next' || g.locked === 'prev') {
      const samples = g.samples;
      const first = samples[0]!;
      const last = samples[samples.length - 1]!;
      const dt = Math.max(1, last.t - first.t);
      const vx = (last.x - first.x) / dt;
      const dx = last.x - g.x0;
      const dir = g.locked;
      // 先把手势标记清干净，避免切换后残留状态影响下一轮
      dragGestureRef.current = { x0: 0, y0: 0, samples: [], locked: null, isDragging: false };
      modeRef.current = 'none';
      // 换图/回弹都算手势结束：抑制浏览器合成的 click，防「滑一下没切成却把灯箱关了」
      lastDragEndRef.current = Date.now();

      const towardTarget = dir === 'next' ? dx < 0 : dx > 0;
      const reachable = dir === 'next' ? canNext : canPrev;
      const passed = Math.abs(dx) > SWAP_COMMIT_PX || Math.abs(vx) > SWAP_COMMIT_V;
      if (!leaving && towardTarget && reachable && passed) {
        swapTo(dir);
      } else {
        // 未达阈值 / 掉头 / 到边界：弹性回弹归位，不换图
        reboundSwap();
      }
      return;
    }

    // 4. 1x 态下拉退出（Pull）结束
    if (!g.isDragging || g.locked !== 'down' || leaving) {
      dragGestureRef.current = { x0: 0, y0: 0, samples: [], locked: null, isDragging: false };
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
        containerRef.current.style.transition = 'background-color 200ms cubic-bezier(0.32, 0.72, 0, 1)';
        containerRef.current.style.backgroundColor = 'rgba(0, 0, 0, 0)';
      }
      if (imgRef.current) {
        imgRef.current.style.transition = 'transform 200ms cubic-bezier(0.32, 0.72, 0, 1), opacity 180ms ease-out';
        imgRef.current.style.transform = `translate3d(${(dx * 0.35).toFixed(1)}px, ${(dy + 180).toFixed(1)}px, 0) scale(0.6)`;
        imgRef.current.style.opacity = '0';
      }
      if (btnRef.current) {
        btnRef.current.style.transition = 'opacity 180ms ease-out';
        btnRef.current.style.opacity = '0';
      }
      if (navRef.current) {
        navRef.current.style.transition = 'opacity 180ms ease-out';
        navRef.current.style.opacity = '0';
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
      if (navRef.current) {
        navRef.current.style.transition = 'opacity 220ms ease-out';
        navRef.current.style.opacity = '1';
      }
      reboundTimerRef.current = window.setTimeout(() => {
        if (imgRef.current) imgRef.current.style.transition = '';
        if (containerRef.current) containerRef.current.style.transition = '';
        if (btnRef.current) btnRef.current.style.transition = '';
        if (navRef.current) navRef.current.style.transition = '';
      }, 230);
    }
    dragGestureRef.current = { x0: 0, y0: 0, samples: [], locked: null, isDragging: false };
    modeRef.current = 'none';
  };

  const onContainerClick = (): void => {
    // 拖拽平移/双击/换图刚结束 300ms 内抑制浏览器合成的 click 事件，防误触关闭
    if (Date.now() - lastDragEndRef.current < 300) return;
    onClose();
  };

  if (!mounted) return null;
  const shown = lastSrcRef.current;
  const multi = srcs.length > 1;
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
      aria-label={t('imagePreview')}
    >
      {shown && (
        <img
          key={swap.nonce}
          ref={imgRef}
          src={shown}
          alt=""
          draggable={false}
          className={`max-h-full max-w-full select-none object-contain ${
            leaving ? 'pop-out' : swap.nonce > 0 ? (swap.dir === 'next' ? 'img-swap-in-left' : 'img-swap-in-right') : 'pop-in'
          }`}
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
        aria-label={t('close')}
        className="absolute flex h-9 w-9 items-center justify-center rounded-full text-[15px] text-white transition-opacity"
        style={{
          top: 'max(14px, env(safe-area-inset-top, 14px))',
          right: 'max(14px, env(safe-area-inset-right, 14px))',
          background: 'rgba(255,255,255,0.14)',
        }}
      >
        ✕
      </button>
      {/* 多图才显换图控件——容器 pointer-events-none 让空白处仍可轻点关闭，按钮自身恢复事件；
          容器再兜一层 stopPropagation —— 禁用态箭头的合成 click 不会触发按钮 onClick，
          若不拦会在遮罩层冒泡成轻点关闭 */}
      {multi && (
        <div ref={navRef} className="pointer-events-none absolute inset-0" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              swapTo('prev');
            }}
            aria-disabled={!canPrev}
            aria-label={t('imagePrev')}
            className={`pointer-events-auto absolute top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full text-white transition-opacity ${canPrev ? '' : 'opacity-30'}`}
            style={{
              left: 'max(12px, env(safe-area-inset-left, 12px))',
              background: 'rgba(255,255,255,0.14)',
            }}
          >
            <ChevronLeft size={22} strokeWidth={2} />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              swapTo('next');
            }}
            aria-disabled={!canNext}
            aria-label={t('imageNext')}
            className={`pointer-events-auto absolute top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full text-white transition-opacity ${canNext ? '' : 'opacity-30'}`}
            style={{
              right: 'max(12px, env(safe-area-inset-right, 12px))',
              background: 'rgba(255,255,255,0.14)',
            }}
          >
            <ChevronRight size={22} strokeWidth={2} />
          </button>
          <div
            className="absolute left-1/2 -translate-x-1/2 rounded-full px-2.5 py-1 text-[11.5px] leading-none text-white"
            style={{
              bottom: 'max(16px, env(safe-area-inset-bottom, 16px))',
              background: 'rgba(255,255,255,0.14)',
            }}
          >
            {t('imageCounter', { n: lastIndexRef.current + 1, m: Math.max(lastCountRef.current, srcs.length) })}
          </div>
        </div>
      )}
    </div>
  );

  return portal && typeof document !== 'undefined' ? createPortal(node, document.body) : node;
}
