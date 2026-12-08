import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';

import { useChatStore } from '../../store/chatStore';
import { getResidentHistoryStats } from '../../store/chatStoreRuntime';

export const LIVE_MAX_PINNED_CARDS = 6;
export const LIVE_PIN_BUDGET_BYTES = 16 * 1024 * 1024;
export const OFFSCREEN_UNPIN_GRACE_MS = 1200;

export type HydrationPane = 'left' | 'right';

export interface LiveHydrationCandidate {
  id: string;
  updatedAt: number;
  pane: HydrationPane;
  priority: number;
}

/**
 * useViewportHydration — 实况视图下的视口门控水合与驻留引用计数管理器。
 *
 * 设计要点：
 * - 按各自真实滚动容器（左区活跃台 / 右区成果流）建立 IntersectionObserver；
 * - 可见 + 优先级排位进入 pin 池，严格受 `LIVE_MAX_PINNED_CARDS` 与
 *   `LIVE_PIN_BUDGET_BYTES`（经 `getResidentHistoryStats`）双重预算约束；
 * - 离屏经 1200ms 宽限 + 代次令牌防抖动后释放 `unpinHistoryRef`；
 * - 每代 `(id, updatedAt)` 只做一次兜底 `hydrateSession`，并在 unmount 全量清 pin。
 */
export function useViewportHydration(opts: {
  enabled: boolean;
  leftRootRef: RefObject<HTMLElement | null>;
  rightRootRef: RefObject<HTMLElement | null>;
  candidates: readonly LiveHydrationCandidate[];
  composerOwnerSessionId: string | null;
}): {
  registerCardElement: (sessionId: string, pane: HydrationPane, el: HTMLElement | null) => void;
  visibleIds: ReadonlySet<string>;
} {
  const { enabled, leftRootRef, rightRootRef, candidates, composerOwnerSessionId } = opts;
  const elementsRef = useRef<Map<string, { pane: HydrationPane; el: HTMLElement }>>(new Map());
  const visibleSetRef = useRef<Set<string>>(new Set());
  const [visibleVersion, setVisibleVersion] = useState(0);

  const pinnedSetRef = useRef<Set<string>>(new Set());
  const offscreenTimersRef = useRef<Map<string, { timer: ReturnType<typeof setTimeout>; gen: number }>>(new Map());
  const genRef = useRef<Map<string, number>>(new Map());
  const hydratedGenRef = useRef<Map<string, string>>(new Map());
  const observersRef = useRef<{
    left?: IntersectionObserver;
    right?: IntersectionObserver;
    leftRoot?: HTMLElement | null;
    rightRoot?: HTMLElement | null;
  }>({});

  const bumpGen = useCallback((id: string): number => {
    const next = (genRef.current.get(id) ?? 0) + 1;
    genRef.current.set(id, next);
    return next;
  }, []);

  const clearOffscreenTimer = useCallback((id: string): void => {
    const entry = offscreenTimersRef.current.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    offscreenTimersRef.current.delete(id);
  }, []);

  const setPinned = useCallback((id: string, pin: boolean): void => {
    const store = useChatStore.getState();
    const currentlyPinned = pinnedSetRef.current.has(id);
    if (pin && !currentlyPinned) {
      pinnedSetRef.current.add(id);
      store.pinHistory(id);
    } else if (!pin && currentlyPinned) {
      pinnedSetRef.current.delete(id);
      hydratedGenRef.current.delete(id);
      store.unpinHistory(id);
    }
  }, []);

  // 初始化与重建 IntersectionObserver（当启用开关或两个滚动容器就绪/重挂时）。
  useEffect(() => {
    if (!enabled) {
      observersRef.current.left?.disconnect();
      observersRef.current.right?.disconnect();
      observersRef.current = {};
      if (visibleSetRef.current.size > 0) {
        visibleSetRef.current.clear();
        setVisibleVersion((v) => v + 1);
      }
      return;
    }

    if (typeof IntersectionObserver === 'undefined') {
      // jsdom / 无 IO 环境兜底：将全部候选项视作可见，仍受预算帽控制。
      const next = new Set(candidates.map((c) => c.id));
      const same =
        next.size === visibleSetRef.current.size &&
        [...next].every((id) => visibleSetRef.current.has(id));
      if (!same) {
        visibleSetRef.current = next;
        setVisibleVersion((v) => v + 1);
      }
      return;
    }

    const leftRoot = leftRootRef.current;
    const rightRoot = rightRootRef.current;
    const prev = observersRef.current;
    if (prev.left && prev.right && prev.leftRoot === leftRoot && prev.rightRoot === rightRoot) {
      return;
    }
    prev.left?.disconnect();
    prev.right?.disconnect();

    const handleEntries: IntersectionObserverCallback = (entries) => {
      let changed = false;
      for (const entry of entries) {
        const sid = (entry.target as HTMLElement).dataset.mcCard;
        if (!sid) continue;
        if (entry.isIntersecting) {
          clearOffscreenTimer(sid);
          bumpGen(sid);
          if (!visibleSetRef.current.has(sid)) {
            visibleSetRef.current.add(sid);
            changed = true;
          }
        } else if (visibleSetRef.current.has(sid)) {
          const token = bumpGen(sid);
          clearOffscreenTimer(sid);
          const timer = setTimeout(() => {
            offscreenTimersRef.current.delete(sid);
            if ((genRef.current.get(sid) ?? 0) !== token) return;
            if (visibleSetRef.current.delete(sid)) {
              setVisibleVersion((v) => v + 1);
            }
          }, OFFSCREEN_UNPIN_GRACE_MS);
          offscreenTimersRef.current.set(sid, { timer, gen: token });
        }
      }
      if (changed) setVisibleVersion((v) => v + 1);
    };

    const makeObserver = (root: HTMLElement | null): IntersectionObserver =>
      new IntersectionObserver(handleEntries, {
        root,
        rootMargin: '180px 0px',
        threshold: 0.01,
      });

    const leftObs = makeObserver(leftRoot);
    const rightObs = makeObserver(rightRoot);
    observersRef.current = { left: leftObs, right: rightObs, leftRoot, rightRoot };

    for (const rec of elementsRef.current.values()) {
      const targetObs = rec.pane === 'left' ? leftObs : rightObs;
      targetObs.observe(rec.el);
    }
  }, [enabled, candidates, leftRootRef, rightRootRef, clearOffscreenTimer, bumpGen]);

  // 协调 pin 集合、预算帽与懒水合。
  useEffect(() => {
    if (!enabled) {
      for (const id of [...pinnedSetRef.current]) {
        setPinned(id, false);
      }
      for (const id of [...offscreenTimersRef.current.keys()]) {
        clearOffscreenTimer(id);
      }
      return;
    }

    const ioUnavailable = typeof IntersectionObserver === 'undefined';
    const candidateMap = new Map(candidates.map((c) => [c.id, c]));
    // 将仍在列表中的活跃/可见候选按优先级排序。
    const sortedCandidates = [...candidates]
      .filter((c) => ioUnavailable || c.id === composerOwnerSessionId || visibleSetRef.current.has(c.id))
      .sort((a, b) => {
        if (a.id === composerOwnerSessionId && b.id !== composerOwnerSessionId) return -1;
        if (b.id === composerOwnerSessionId && a.id !== composerOwnerSessionId) return 1;
        return a.priority - b.priority;
      });

    const targetPins = new Set<string>();
    const stats = getResidentHistoryStats(useChatStore.getState);
    let projectedBytes = stats.totalBytes;

    for (const cand of sortedCandidates) {
      if (targetPins.size >= LIVE_MAX_PINNED_CARDS) break;
      const alreadyResident = pinnedSetRef.current.has(cand.id) || useChatStore.getState().ui[cand.id]?.hydrated;
      if (!alreadyResident && projectedBytes > LIVE_PIN_BUDGET_BYTES && targetPins.size > 0) {
        continue;
      }
      targetPins.add(cand.id);
      if (!pinnedSetRef.current.has(cand.id)) {
        // 新加入水合的卡保守计 0.5MB 增量预留，防止单帧同时放行太多未评估大历史。
        projectedBytes += 512 * 1024;
      }
    }

    // 1. 先取消离开名单或被淘汰的 pin。
    for (const id of [...pinnedSetRef.current]) {
      if (!candidateMap.has(id) || !targetPins.has(id)) {
        setPinned(id, false);
      }
    }

    // 2. 再钉住目标集合并按需触发每代一次的 hydrateSession。
    const state = useChatStore.getState();
    for (const id of targetPins) {
      setPinned(id, true);
      const cand = candidateMap.get(id);
      if (!cand) continue;
      const genKey = `${cand.id}:${cand.updatedAt}`;
      const isHydrated = state.ui[id]?.hydrated === true;
      if (!isHydrated && hydratedGenRef.current.get(id) !== genKey) {
        hydratedGenRef.current.set(id, genKey);
        state.hydrateSession(id);
      }
    }
  }, [enabled, candidates, composerOwnerSessionId, visibleVersion, setPinned, clearOffscreenTimer]);

  // 组件卸载时彻底归零引用计数、Observer 与定时器。
  useEffect(() => {
    return () => {
      observersRef.current.left?.disconnect();
      observersRef.current.right?.disconnect();
      observersRef.current = {};
      for (const entry of offscreenTimersRef.current.values()) {
        clearTimeout(entry.timer);
      }
      offscreenTimersRef.current.clear();
      const store = useChatStore.getState();
      for (const id of [...pinnedSetRef.current]) {
        store.unpinHistory(id);
      }
      pinnedSetRef.current.clear();
      hydratedGenRef.current.clear();
    };
  }, []);

  const registerCardElement = useCallback(
    (sessionId: string, pane: HydrationPane, el: HTMLElement | null): void => {
      const prev = elementsRef.current.get(sessionId);
      const obs = pane === 'left' ? observersRef.current.left : observersRef.current.right;
      if (prev && prev.el !== el) {
        const prevObs = prev.pane === 'left' ? observersRef.current.left : observersRef.current.right;
        prevObs?.unobserve(prev.el);
      }
      if (!el) {
        elementsRef.current.delete(sessionId);
        return;
      }
      elementsRef.current.set(sessionId, { pane, el });
      if (obs) {
        obs.observe(el);
      } else if (enabled && typeof IntersectionObserver === 'undefined') {
        visibleSetRef.current.add(sessionId);
      }
    },
    [enabled],
  );

  const visibleIds = useMemo(() => new Set(visibleSetRef.current), [visibleVersion]);
  return { registerCardElement, visibleIds };
}
