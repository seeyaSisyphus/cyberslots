/**
 * useResizableDrawerHeight — 网页面板底部可拖拉高度抽屉的统一高度状态与把手交互。
 *
 * 组合 `useDrawerMaxHeight` 的可用高物理上界夹紧 + UI 偏好中心记忆 +
 * 「所见即所拖」（以当前实际 `renderHeight` 为拖动起点）指针捕获。
 */

import { useCallback, useRef, useState, type PointerEvent, type RefObject } from 'react';

import { readUiPreference, writeUiPreference } from '../store/uiPreferenceStore';
import { useDrawerMaxHeight } from './useDrawerMaxHeight';

/** 仅抽屉高度偏好走本 hook；两个真实 key 由偏好中心统一映射。 */
export type DrawerHeightPreferenceId = 'webDebugDrawerHeight' | 'webDownloadDrawerHeight';

export interface UseResizableDrawerHeightOptions {
  rootRef: RefObject<HTMLElement | null>;
  preferenceId: DrawerHeightPreferenceId;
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

export function useResizableDrawerHeight({
  rootRef,
  preferenceId,
  defaultHeight,
  minHeight = 180,
  maxHeight = 600,
  maxViewportRatio,
}: UseResizableDrawerHeightOptions): ResizableDrawerHeightResult {
  const [height, setHeight] = useState<number>(() => {
    const saved = readUiPreference(preferenceId);
    return saved !== null && saved >= minHeight && saved <= maxHeight ? saved : defaultHeight;
  });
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
      writeUiPreference(preferenceId, next);
    },
    [clampDragHeight, preferenceId],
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
