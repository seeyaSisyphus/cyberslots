import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

interface CardSnapshot {
  pane: 'left' | 'right';
  left: number;
  top: number;
}

const FLIP_DURATION_MS = 280;
const COLUMN_FLIP_DURATION_MS = 220;
const FLIP_EASING = 'cubic-bezier(0.32, 0.72, 0, 1)';

function isReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches)
  );
}

function measureCardInScroll(
  el: HTMLElement,
  scrollRect: DOMRect,
  scrollLeft: number,
  scrollTop: number,
): { left: number; top: number } | null {
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;
  return {
    left: rect.left - scrollRect.left + scrollLeft,
    top: rect.top - scrollRect.top + scrollTop,
  };
}

function measurePaneCards(
  pane: 'left' | 'right',
  scrollEl: HTMLElement | null,
): Map<string, { el: HTMLElement; snapshot: CardSnapshot }> {
  const out = new Map<string, { el: HTMLElement; snapshot: CardSnapshot }>();
  if (!scrollEl) return out;
  const scrollRect = scrollEl.getBoundingClientRect();
  const scrollLeft = scrollEl.scrollLeft;
  const scrollTop = scrollEl.scrollTop;
  const cards = scrollEl.querySelectorAll<HTMLElement>('[data-mc-card]');
  for (const el of cards) {
    const id = el.getAttribute('data-mc-card');
    if (!id) continue;
    const pos = measureCardInScroll(el, scrollRect, scrollLeft, scrollTop);
    if (!pos) continue;
    out.set(id, {
      el,
      snapshot: { pane, left: pos.left, top: pos.top },
    });
  }
  return out;
}

/**
 * useCardGridFlip — 总控台双区卡片 FLIP 平滑重排 Hook。
 *
 * 职责：
 * 1. 当卡片在执行中 ↔ 已完成间迁移、增删或按未读筛选时，同侧其余留存卡片通过 WAAPI
 *    compositor `transform` 平滑补位（不制造跨泳道双卡幽灵，跳过正处于 `.mc-arrive-*` 入场动效的卡片）；
 * 2. 当 2:1 / 1:1 / 1:2 比例切换导致 `@container` 网格列数跳变时，按网格列数变化瞬时触发轻量 FLIP，
 *    与 `.mc-pane-container` 的 `flex-grow` 宽渡协同衔接。
 */
export function useCardGridFlip(opts: {
  enabled: boolean;
  leftScrollRef: RefObject<HTMLDivElement>;
  rightScrollRef: RefObject<HTMLDivElement>;
  viewMode: 'overview' | 'live';
  ratioPreset: '2:1' | '1:1' | '1:2';
  inbox: readonly unknown[];
  interrupted: readonly unknown[];
  running: readonly unknown[];
  done: readonly unknown[];
}): void {
  const { enabled, leftScrollRef, rightScrollRef, viewMode, ratioPreset, inbox, interrupted, running, done } = opts;

  const prevSnapshotsRef = useRef<Map<string, CardSnapshot>>(new Map());
  const prevViewModeRef = useRef(viewMode);
  const prevRatioRef = useRef(ratioPreset);
  const activeAnimsRef = useRef<Map<HTMLElement, Animation>>(new Map());
  const gridColCountsRef = useRef<WeakMap<Element, number>>(new WeakMap());
  const gridCardRectsRef = useRef<WeakMap<Element, Map<string, { left: number; top: number }>>>(new WeakMap());

  const playFlip = (el: HTMLElement, dx: number, dy: number, duration: number): void => {
    if (Math.abs(dx) <= 1 && Math.abs(dy) <= 1) return;
    if (typeof el.animate !== 'function') return;
    const prevAnim = activeAnimsRef.current.get(el);
    if (prevAnim) prevAnim.cancel();
    const anim = el.animate(
      [
        { transform: `translate3d(${dx}px, ${dy}px, 0)` },
        { transform: 'translate3d(0, 0, 0)' },
      ],
      { duration, easing: FLIP_EASING },
    );
    activeAnimsRef.current.set(el, anim);
    const cleanup = (): void => {
      if (activeAnimsRef.current.get(el) === anim) {
        activeAnimsRef.current.delete(el);
      }
    };
    anim.onfinish = cleanup;
    anim.oncancel = cleanup;
  };

  useLayoutEffect(() => {
    for (const anim of activeAnimsRef.current.values()) {
      anim.cancel();
    }
    activeAnimsRef.current.clear();

    if (!enabled) {
      prevSnapshotsRef.current = new Map();
      prevViewModeRef.current = viewMode;
      prevRatioRef.current = ratioPreset;
      return;
    }

    const nextMap = new Map<string, { el: HTMLElement; snapshot: CardSnapshot }>();
    for (const [id, entry] of measurePaneCards('left', leftScrollRef.current)) {
      nextMap.set(id, entry);
    }
    for (const [id, entry] of measurePaneCards('right', rightScrollRef.current)) {
      nextMap.set(id, entry);
    }

    const viewChanged = prevViewModeRef.current !== viewMode;
    const ratioChanged = prevRatioRef.current !== ratioPreset;
    prevViewModeRef.current = viewMode;
    prevRatioRef.current = ratioPreset;

    if (!viewChanged && !ratioChanged && !isReducedMotion()) {
      for (const [id, { el, snapshot }] of nextMap) {
        const prev = prevSnapshotsRef.current.get(id);
        if (!prev || prev.pane !== snapshot.pane) continue;
        if (el.classList.contains('mc-arrive-right') || el.classList.contains('mc-arrive-left')) {
          continue;
        }
        playFlip(el, prev.left - snapshot.left, prev.top - snapshot.top, FLIP_DURATION_MS);
      }
    }

    const nextSnapshots = new Map<string, CardSnapshot>();
    for (const [id, { snapshot }] of nextMap) {
      nextSnapshots.set(id, snapshot);
    }
    prevSnapshotsRef.current = nextSnapshots;
  }, [enabled, leftScrollRef, rightScrollRef, viewMode, ratioPreset, inbox, interrupted, running, done]);

  useEffect(() => {
    if (!enabled || typeof ResizeObserver === 'undefined') return;
    const leftEl = leftScrollRef.current;
    const rightEl = rightScrollRef.current;
    if (!leftEl && !rightEl) return;

    const handlePaneResize = (pane: 'left' | 'right', scrollEl: HTMLElement): void => {
      const reduced = isReducedMotion();
      const scrollRect = scrollEl.getBoundingClientRect();
      const scrollLeft = scrollEl.scrollLeft;
      const scrollTop = scrollEl.scrollTop;
      const grids = scrollEl.querySelectorAll<HTMLElement>('.mc-grid');

      for (const grid of grids) {
        const colsRaw = getComputedStyle(grid).gridTemplateColumns.trim();
        if (!colsRaw || colsRaw === 'none') continue;
        const colCount = colsRaw.split(/\s+/).length;
        const prevCount = gridColCountsRef.current.get(grid);
        gridColCountsRef.current.set(grid, colCount);

        const colChanged = prevCount !== undefined && prevCount !== colCount;
        if (colChanged) {
          for (const card of grid.querySelectorAll<HTMLElement>('[data-mc-card]')) {
            const anim = activeAnimsRef.current.get(card);
            if (anim) {
              anim.cancel();
              activeAnimsRef.current.delete(card);
            }
          }
        }

        const prevGridRects = gridCardRectsRef.current.get(grid);
        const nextGridRects = new Map<string, { left: number; top: number }>();

        for (const card of grid.querySelectorAll<HTMLElement>('[data-mc-card]')) {
          const id = card.getAttribute('data-mc-card');
          if (!id) continue;
          if (!colChanged && activeAnimsRef.current.has(card)) {
            const existing = prevGridRects?.get(id);
            if (existing) nextGridRects.set(id, existing);
            continue;
          }
          const pos = measureCardInScroll(card, scrollRect, scrollLeft, scrollTop);
          if (!pos) continue;
          nextGridRects.set(id, pos);
          prevSnapshotsRef.current.set(id, { pane, left: pos.left, top: pos.top });
          if (colChanged && !reduced && prevGridRects) {
            const prevPos = prevGridRects.get(id);
            if (
              prevPos &&
              !card.classList.contains('mc-arrive-right') &&
              !card.classList.contains('mc-arrive-left')
            ) {
              playFlip(card, prevPos.left - pos.left, prevPos.top - pos.top, COLUMN_FLIP_DURATION_MS);
            }
          }
        }

        gridCardRectsRef.current.set(grid, nextGridRects);
      }
    };

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const target = entry.target as HTMLElement;
        if (target === leftEl) handlePaneResize('left', target);
        else if (target === rightEl) handlePaneResize('right', target);
      }
    });

    if (leftEl) ro.observe(leftEl);
    if (rightEl) ro.observe(rightEl);

    return () => {
      ro.disconnect();
    };
  }, [enabled, leftScrollRef, rightScrollRef]);

  useEffect(() => {
    const anims = activeAnimsRef.current;
    return () => {
      for (const anim of anims.values()) {
        anim.cancel();
      }
      anims.clear();
    };
  }, []);
}
