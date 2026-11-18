/**
 * useResizableDrawerHeight — 网页面板底部可拖拉高度抽屉的统一高度状态与把手交互。
 *
 * 组合 `useDrawerMaxHeight` 的可用高物理上界夹紧 + `localStorage` 记忆 +
 * 「所见即所拖」（以当前实际 `renderHeight` 为拖动起点）指针捕获。
 */

import { useCallback, useRef, useState, type PointerEvent, type RefObject } from 'react';

import { useDrawerMaxHeight } from './useDrawerMaxHeight';

export interface UseResizableDrawerHeightOptions {
  rootRef: RefObject<HTMLElement | null>;
  storageKey: string;
  defaultHeight: number;
  minHeight?: number;
  maxHeight?: number;
  /** 可选：拖拽上限同时按视口高度比例收紧（如 WebDebugDrawer 的 `0.7`）。 */
  maxViewportRatio?: number;
}

export interface ResizableDrawerHeightResult {
  height: number;
  renderHeight: number;
  maxAvailH: number | null;
  dragHandleProps: {
    onPointerDown: (e: PointerEvent<HTMLElement>) => void;
    onPointerMove: (e: PointerEvent<HTMLElement>) => void;
    onPointerUp: () => void;
    onPointerCancel: () => void;
  };
}

function readStoredDrawerHeight(
  storageKey: string,
  defaultHeight: number,
  minHeight: number,
  maxHeight: number,
): number {
  try {
    const saved = Number(localStorage.getItem(storageKey));
    return Number.isFinite(saved) && saved >= minHeight && saved <= maxHeight ? saved : defaultHeight;
  } catch {
    return defaultHeight;
  }
}

export function useResizableDrawerHeight({
  rootRef,
  storageKey,
  defaultHeight,
  minHeight = 180,
  maxHeight = 600,
  maxViewportRatio,
}: UseResizableDrawerHeightOptions): ResizableDrawerHeightResult {
  const [height, setHeight] = useState<number>(() =>
    readStoredDrawerHeight(storageKey, defaultHeight, minHeight, maxHeight),
  );
  const dragRef = useRef<{ startY: number; startH: number } | null>(null);
  const maxAvailH = useDrawerMaxHeight(rootRef);
  const renderHeight = maxAvailH === null ? height : Math.max(0, Math.min(height, maxAvailH));

  const clampDragHeight = useCallback(
    (h: number): number => {
      const upper =
        maxViewportRatio !== undefined && typeof window !== 'undefined'
          ? Math.min(maxHeight, Math.round(window.innerHeight * maxViewportRatio))
          : maxHeight;
      return Math.max(minHeight, Math.min(upper, Math.round(h)));
    },
    [maxHeight, maxViewportRatio, minHeight],
  );

  const onPointerDown = useCallback(
    (e: PointerEvent<HTMLElement>): void => {
      e.preventDefault();
      (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
      dragRef.current = { startY: e.clientY, startH: renderHeight };
    },
    [renderHeight],
  );

  const onPointerMove = useCallback(
    (e: PointerEvent<HTMLElement>): void => {
      const d = dragRef.current;
      if (!d) return;
      const next = clampDragHeight(d.startH + (d.startY - e.clientY));
      setHeight(next);
      try {
        localStorage.setItem(storageKey, String(next));
      } catch {
        /* 忽略存储受限异常 */
      }
    },
    [clampDragHeight, storageKey],
  );

  const endDrag = useCallback((): void => {
    dragRef.current = null;
  }, []);

  return {
    height,
    renderHeight,
    maxAvailH,
    dragHandleProps: {
      onPointerDown,
      onPointerMove,
      onPointerUp: endDrag,
      onPointerCancel: endDrag,
    },
  };
}
