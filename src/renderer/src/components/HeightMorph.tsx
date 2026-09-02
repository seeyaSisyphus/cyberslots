import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';

import { MOTION_HEIGHT, MOTION_HEIGHT_MAX, resolveMotionMs, type MotionDuration } from '../lib/motionTokens';

const HEIGHT_FALLBACK_MS = 240;
const HEIGHT_MAX_FALLBACK_MS = 480;

/** 高度过渡时长随高度差线性加长（delta/6），并封顶于 --motion-height-max。 */
function heightDurationMs(duration: MotionDuration, delta: number): number {
  const base = resolveMotionMs(duration, HEIGHT_FALLBACK_MS);
  const max = resolveMotionMs(MOTION_HEIGHT_MAX, HEIGHT_MAX_FALLBACK_MS);
  return Math.max(0, Math.min(max, Math.round(base + Math.max(0, delta) / 6)));
}

/** prefers-reduced-motion 实时跟踪；命中时所有高度过渡直接切态，不播动画。 */
function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = (e: MediaQueryListEvent): void => setReduced(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return reduced;
}

/**
 * useCollapseLifecycle — 展开/收起时让子树保持挂载至离场动画结束。
 * 语义与 useMenuAnimation 一致：open=false 后 `mounted` 仍为 true，
 * 等 HeightMorph 高度过渡播完（或 motion token 计时到）才置 false。
 */
export function useCollapseLifecycle(
  open: boolean,
  duration: MotionDuration = MOTION_HEIGHT,
): { mounted: boolean; leaving: boolean } {
  const [leaving, setLeaving] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const prevOpen = useRef(open);
  const reduced = usePrefersReducedMotion();
  const ms = reduced ? 0 : resolveMotionMs(duration, HEIGHT_FALLBACK_MS);

  // useLayoutEffect：leaving 必须与 open 同帧翻转，否则 open=false 的一帧
  // mounted(=open||leaving) 先塌成 false，子树被卸载导致离场动画根本没播。
  useLayoutEffect(() => {
    if (timer.current) clearTimeout(timer.current);
    if (open) {
      setLeaving(false);
    } else if (prevOpen.current) {
      if (ms > 0) {
        setLeaving(true);
        timer.current = setTimeout(() => setLeaving(false), ms);
      } else {
        setLeaving(false);
      }
    }
    prevOpen.current = open;
  }, [open, ms]);

  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);
  return { mounted: open || leaving, leaving };
}

type HeightFinish = 'auto' | '0px';

/**
 * useAnimatedHeight — 测量式高度过渡。外层 div 直接承载显式 px 高度，
 * transition 与时长均内联写入，确保 JS 的 delta 自适应时长和 CSS 实际
 * 动画同拍；结束时回收为 auto（展开）或 0px（收起）。
 *
 * 内容高度任意变化都可过渡，不需要 max-height 魔法数；离场时子树仍挂载，
 * 由调用方（HeightMorph / Reveal）决定卸载或 inert。
 */
export function useAnimatedHeight<T extends HTMLElement = HTMLDivElement>(
  open: boolean,
  mounted: boolean,
  duration: MotionDuration = MOTION_HEIGHT,
): { outerRef: React.RefObject<T>; innerRef: React.RefObject<HTMLDivElement> } {
  const outerRef = useRef<T>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const reduced = usePrefersReducedMotion();
  const prevOpen = useRef(open);

  useLayoutEffect(() => {
    const outer = outerRef.current;
    if (!outer) {
      prevOpen.current = open;
      return;
    }

    let rafA: number | undefined;
    let rafB: number | undefined;
    let finishTimer: ReturnType<typeof setTimeout> | undefined;
    let finishHeight: HeightFinish = open ? 'auto' : '0px';

    const clearPending = (): void => {
      if (rafA !== undefined) cancelAnimationFrame(rafA);
      if (rafB !== undefined) cancelAnimationFrame(rafB);
      if (finishTimer) clearTimeout(finishTimer);
    };

    const onTransitionEnd = (e: TransitionEvent): void => {
      if (e.target !== outer || e.propertyName !== 'height') return;
      finish();
    };

    const finish = (): void => {
      clearPending();
      outer.removeEventListener('transitionend', onTransitionEnd);
      outer.style.transition = 'none';
      outer.style.height = finishHeight;
    };

    const start = (targetPx: number, delta: number, next: HeightFinish): void => {
      finishHeight = next;
      if (reduced) {
        outer.style.transition = 'none';
        outer.style.height = next === 'auto' ? 'auto' : '0px';
        return;
      }
      const ms = heightDurationMs(duration, delta);
      if (ms <= 0) {
        outer.style.transition = 'none';
        outer.style.height = next === 'auto' ? 'auto' : '0px';
        return;
      }
      outer.style.transition = `height ${ms}ms var(--ease-spring)`;
      outer.addEventListener('transitionend', onTransitionEnd);
      rafA = requestAnimationFrame(() => {
        rafB = requestAnimationFrame(() => {
          outer.style.height = `${targetPx}px`;
          // transitionend 兜底：合成层异常/系统减动效边缘场景下也保证状态回收。
          finishTimer = setTimeout(finish, ms + 80);
        });
      });
    };

    if (!mounted) {
      // 子树已卸载：直接压回 0，等待下次 open 重新测量。
      clearPending();
      outer.style.transition = 'none';
      outer.style.height = '0px';
    } else if (open && !prevOpen.current) {
      // 首次展开 / 重新展开：从当前显式高度（通常 0）过渡到内容真实高度。
      const inner = innerRef.current;
      const target = inner ? inner.scrollHeight : 0;
      outer.style.transition = 'none';
      outer.style.height = '0px';
      void outer.offsetHeight; // 强制提交 0px 起始帧，再挂 transition。
      const current = outer.getBoundingClientRect().height;
      start(target, Math.abs(target - current), 'auto');
    } else if (open) {
      // 首次渲染即展开 / 已处于展开态：高度回 auto，让内容变化自然撑开。
      clearPending();
      outer.style.transition = 'none';
      outer.style.height = 'auto';
    } else if (!open && prevOpen.current) {
      // 收起：从当前高度过渡到 0；子树仍挂载，可测到准确高度。
      const current = outer.getBoundingClientRect().height;
      outer.style.transition = 'none';
      outer.style.height = `${current}px`;
      void outer.offsetHeight;
      start(0, current, '0px');
    } else {
      clearPending();
      outer.style.transition = 'none';
      outer.style.height = '0px';
    }

    prevOpen.current = open;
    return () => {
      clearPending();
      outer.removeEventListener('transitionend', onTransitionEnd);
    };
  }, [open, mounted, duration, reduced]);

  return { outerRef, innerRef };
}

export interface HeightMorphProps {
  open: boolean;
  children: ReactNode;
  duration?: MotionDuration;
  className?: string;
  innerClassName?: string;
  style?: CSSProperties;
}

/**
 * HeightMorph — 条件内容的高度过渡容器。
 * `open=false` 时保留 children 播放离场动画，动画结束后卸载（长列表
 * 不会积压隐藏 DOM）；展开时测量 scrollHeight 做 px 级过渡。
 */
export function HeightMorph({
  open,
  children,
  duration = MOTION_HEIGHT,
  className = '',
  innerClassName = '',
  style,
}: HeightMorphProps): JSX.Element {
  const { mounted } = useCollapseLifecycle(open, MOTION_HEIGHT_MAX);
  const { outerRef, innerRef } = useAnimatedHeight<HTMLDivElement>(open, mounted, duration);
  return (
    <div ref={outerRef} className={`height-morph${className ? ` ${className}` : ''}`} style={style}>
      <div ref={innerRef} className={`height-morph-inner${innerClassName ? ` ${innerClassName}` : ''}`}>
        {mounted ? children : null}
      </div>
    </div>
  );
}

export interface RevealProps extends Omit<HeightMorphProps, 'open'> {
  open: boolean;
}

/**
 * Reveal — 内容保持挂载的高度过渡容器（MusePi Reveal 同款语义）。
 * 收起后子树不卸载，仅 inert + aria-hidden，适合需要保留内部状态
 * （如输入草稿、滚动位置）的条件块；交互被浏览器原生 inert 屏蔽。
 */
export function Reveal({ open, children, ...rest }: RevealProps): JSX.Element {
  const { outerRef, innerRef } = useAnimatedHeight<HTMLDivElement>(open, true, rest.duration ?? MOTION_HEIGHT);
  useLayoutEffect(() => {
    const outer = outerRef.current;
    if (outer) outer.inert = !open;
  }, [open, outerRef]);
  const className = rest.className ?? '';
  const innerClassName = rest.innerClassName ?? '';
  return (
    <div
      ref={outerRef}
      aria-hidden={!open}
      className={`height-morph${className ? ` ${className}` : ''}`}
      style={rest.style}
    >
      <div ref={innerRef} className={`height-morph-inner${innerClassName ? ` ${innerClassName}` : ''}`}>
        {children}
      </div>
    </div>
  );
}
