/**
 * useScrollPositionRestore — 桌面 RightDock 通用单事务像素滚动恢复 Hook（契约 220）。
 *
 * 严格遵守 React Hooks 规则（所有 Hook 位于组件顶层无条件调用，未就绪通过 `enabled: false` 控制）。
 * 按优先级执行裁决（P1 用户交互/同挂载主动动作 > P2 未消费深链 > P3 内存历史恢复 > P4 首次默认位置）：
 *  - P3 在 `useLayoutEffect` 首帧前同步贴位并由 MO+RO 双观察器维持有界重贴窗口；
 *  - P2 活跃期间抑制 P3/P4 抢位；
 *  - 用户输入或非程序化 `scroll` 立即中止待定窗口，并经 `onSave` 写入内存。
 */

import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

import {
  attachContentObservers,
  attachUserScrollAbortListeners,
  createPixelScrollRestoreController,
  type PixelScrollRestoreController,
  type ScrollRestoreTarget,
} from './scrollRestoreCore';

export interface UseScrollPositionRestoreOptions {
  /** 仅身份/DOM 均就绪时启用；始终在组件顶层调用本 hook，禁放条件分支内。 */
  enabled?: boolean;
  /** 恢复身份键（如 `${sessionId}:${canonicalPath}:${mode}`）；变化时开启新一轮事务。 */
  restoreKey: string;
  scrollRef: RefObject<HTMLElement | null>;
  contentRef?: RefObject<HTMLElement | null>;
  /** P1: 同挂载期用户已抢占交互（wheel/点击） → 跳过自动恢复。 */
  userPreempted?: boolean;
  /** P2: 存在未消费的深链跳转 → 抑制 P3 内存恢复与 P4 首次定位。 */
  hasActiveDeepLink?: boolean;
  /** P3: 内存记录的上次像素位置（优先于 P4）。 */
  savedPosition?: ScrollRestoreTarget | null;
  /** P4: 无记忆且首次打开时的默认回落位置（通常仅在需要显式置顶/定位时传）。 */
  defaultPosition?: ScrollRestoreTarget | null;
  windowMs?: number;
  tolerancePx?: number;
  /** 仅当确认是用户真实滚动（非本控制器程序回贴）时回调写入内存。 */
  onSave?: (pos: { top: number; left: number }) => void;
}

export interface UseScrollPositionRestoreApi {
  onScroll: (el?: HTMLElement | null) => void;
  preempt: () => void;
  controller: PixelScrollRestoreController;
}

export function useScrollPositionRestore({
  enabled = true,
  restoreKey,
  scrollRef,
  contentRef,
  userPreempted = false,
  hasActiveDeepLink = false,
  savedPosition,
  defaultPosition,
  windowMs,
  tolerancePx,
  onSave,
}: UseScrollPositionRestoreOptions): UseScrollPositionRestoreApi {
  const controllerRef = useRef<PixelScrollRestoreController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createPixelScrollRestoreController();
  }
  const controller = controllerRef.current;

  const savedRef = useRef(savedPosition);
  savedRef.current = savedPosition;
  const defaultRef = useRef(defaultPosition);
  defaultRef.current = defaultPosition;
  const preemptedRef = useRef(userPreempted);
  preemptedRef.current = userPreempted;
  const deepLinkRef = useRef(hasActiveDeepLink);
  deepLinkRef.current = hasActiveDeepLink;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const windowMsRef = useRef(windowMs);
  windowMsRef.current = windowMs;
  const toleranceRef = useRef(tolerancePx);
  toleranceRef.current = tolerancePx;

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!enabled || !el) {
      controller.dispose();
      return;
    }
    if (preemptedRef.current || deepLinkRef.current) {
      controller.preempt();
      return;
    }
    const target = savedRef.current ?? defaultRef.current;
    if (!target || (target.top == null && target.left == null)) {
      controller.clearLastWritten();
      return;
    }
    controller.start(el, target, {
      windowMs: windowMsRef.current,
      tolerancePx: toleranceRef.current,
    });
    return () => {
      controller.dispose();
    };
  }, [enabled, restoreKey, scrollRef, controller]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!enabled || !el) return;
    const stopObservers = attachContentObservers(
      el,
      () => {
        if (controller.isActive()) controller.reapply(el);
      },
      contentRef?.current,
    );
    const stopAbort = attachUserScrollAbortListeners(el, () => {
      controller.abort('aborted');
    });
    return () => {
      stopObservers();
      stopAbort();
    };
  }, [enabled, restoreKey, scrollRef, contentRef, controller]);

  useEffect(() => {
    return () => {
      controller.dispose();
    };
  }, [controller]);

  const onScroll = useCallback(
    (explicitEl?: HTMLElement | null) => {
      const el = explicitEl ?? scrollRef.current;
      if (!el || !enabled) return;
      if (controller.handleScroll(el, toleranceRef.current) === 'programmatic') return;
      onSaveRef.current?.({ top: el.scrollTop, left: el.scrollLeft });
    },
    [enabled, scrollRef, controller],
  );

  const preempt = useCallback(() => {
    controller.preempt();
  }, [controller]);

  return { onScroll, preempt, controller };
}
