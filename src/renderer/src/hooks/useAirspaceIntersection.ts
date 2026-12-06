/**
 * useAirspaceIntersection — 「浮层矩形与 dock 网页占位真实相交」时才登记
 * airspace reason 的共享测量原语（airspace 统一契约）。
 *
 * 为什么不能见开就藏：小菜单（地址栏短历史、dock「+」）根本够不到原生
 * WebContentsView，无脑隐藏网页只会让用户眼前一黑。只有菜单矩形真的伸进
 * `[data-web-dock-placeholder]` 区域时才需要让位。
 *
 * 为什么必须带轮询与布局唤起源：侧栏收展 / dock focus 是 300ms 纯位移动画，
 * 窗口 resize 与 ResizeObserver 都接不住「锚点平移」——菜单会停在旧屏幕位置，
 * 隐藏状态也随之陈旧（要么白白藏网页，要么菜单被原生 view 盖住却仍可点）。
 * 故 watchLayout 默认开启：250ms 轮询兜底，sidebarCollapsed / rightPanels /
 * dockFocus 的 store 变化作为即时唤起源。
 *
 * 4px 左缘内缩与 WebBrowserPanel 上报原生 view 的几何口径一致（dock 左缘的
 * col-resize 把手恒在原生 view 之下）。
 */

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

import { useAirspaceStore, type AirspaceKind } from '../store/airspaceStore';
import { useChatStore } from '../store/chatStore';
import { useSidebarLayoutStore } from '../store/sidebarLayoutStore';

export interface AirspaceIntersectionOptions {
  /** 默认 true：active 期间每 250ms 重测（覆盖 300ms 纯位移动画）。 */
  watchLayout?: boolean;
}

const POLL_MS = 250;
/** 与 WebBrowserPanel 上报原生 view 的左缘内缩保持一致。 */
const DOCK_LEFT_INSET = 4;

/**
 * dock 网页占位的当前矩形（左缘含 4px 内缩，与原生 view 几何同口径）；无 dock / 不可见为 null。
 * 导出供「不想隐藏网页、只想避开 dock」的浮层（如应用更新公告卡）自行让位。
 */
export function dockRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number } | null {
  const dock = document.querySelector<HTMLElement>('[data-web-dock-placeholder]');
  if (!dock) return null;
  const r = dock.getBoundingClientRect();
  const left = r.left + DOCK_LEFT_INSET;
  const width = r.width - DOCK_LEFT_INSET;
  if (width <= 0 || r.height <= 0) return null;
  return { left, top: r.top, right: left + width, bottom: r.bottom, width, height: r.height };
}

/**
 * 布局唤起源：window.resize + 会话布局里会移动 dock 的 store 字段
 * （sidebarCollapsed / sidebarWidth / dockFocus / rightPanels 引用）。
 *
 * 返回单调递增的 tick；消费方只把它放进 effect 依赖即可。选择器只返回
 * 原始值或 store 自身对象引用，不做派生对象（避免每次快照都换引用导致死循环）。
 */
export function useLayoutWake(): number {
  const sidebarCollapsed = useChatStore((s) => s.sidebarCollapsed);
  // 侧栏拖拽调宽：每一帧都会平移 dock 左缘，浮层锚点与相交判据需要同帧重算。
  const sidebarWidth = useSidebarLayoutStore((s) => s.sidebarWidth);
  const dockFocus = useChatStore((s) => s.dockFocus);
  const rightPanels = useChatStore((s) => s.rightPanels);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    setTick((t) => t + 1);
  }, [sidebarCollapsed, sidebarWidth, dockFocus, rightPanels]);

  useEffect(() => {
    const bump = (): void => setTick((t) => t + 1);
    window.addEventListener('resize', bump);
    return () => window.removeEventListener('resize', bump);
  }, []);

  return tick;
}

/**
 * `active` 期间测量 `ref` 元素与 dock 占位的相交状态，相交时登记一条
 * `kind`/`source` reason；不相交或失活即注销。重复测量不会重复登记。
 */
export function useAirspaceIntersection(
  ref: RefObject<HTMLElement | null>,
  active: boolean,
  kind: AirspaceKind,
  source: string,
  options?: AirspaceIntersectionOptions,
): void {
  const watchLayout = options?.watchLayout ?? true;
  const wake = useLayoutWake();
  const unregisterRef = useRef<(() => void) | null>(null);
  const intersectingRef = useRef(false);

  const apply = useCallback(
    (next: boolean): void => {
      if (next === intersectingRef.current) return;
      intersectingRef.current = next;
      if (next) {
        unregisterRef.current = useAirspaceStore.getState().register({ kind, source });
      } else {
        unregisterRef.current?.();
        unregisterRef.current = null;
      }
    },
    [kind, source],
  );

  const measure = useCallback((): void => {
    const el = ref.current;
    if (!el) {
      apply(false);
      return;
    }
    const dock = dockRect();
    if (!dock) {
      apply(false);
      return;
    }
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) {
      apply(false);
      return;
    }
    apply(r.left < dock.right && r.right > dock.left && r.top < dock.bottom && r.bottom > dock.top);
  }, [apply, ref]);

  useEffect(() => {
    if (!active) {
      apply(false);
      return;
    }
    measure();

    const el = ref.current;
    const dockEl = document.querySelector<HTMLElement>('[data-web-dock-placeholder]');
    let roEl: ResizeObserver | undefined;
    let roDock: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      if (el) {
        roEl = new ResizeObserver(() => measure());
        roEl.observe(el);
      }
      if (dockEl) {
        roDock = new ResizeObserver(() => measure());
        roDock.observe(dockEl);
      }
    }
    const onResize = (): void => measure();
    window.addEventListener('resize', onResize);
    const timer = watchLayout ? window.setInterval(measure, POLL_MS) : undefined;

    return () => {
      window.removeEventListener('resize', onResize);
      roEl?.disconnect();
      roDock?.disconnect();
      if (timer !== undefined) window.clearInterval(timer);
      // 不在重跑时注销：wake/active 变化会立刻重新测量，先注销再登记会让
      // 隐藏状态闪断一帧。真正失活由 !active 分支与下面的卸载清理负责。
    };
    // wake 变化 = 侧栏收展 / 面板开合 / dock focus / 窗口 resize，立即重测。
  }, [active, apply, measure, ref, watchLayout, wake]);

  // 卸载兜底：组件消失时必须释放 reason（重跑不经过这里）。
  useEffect(() => () => apply(false), [apply]);
}
