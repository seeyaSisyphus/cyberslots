import { useCallback, useRef } from 'react';
import { haptics } from '../services/haptics';

interface Options {
  threshold?: number;
  moveThreshold?: number;
  onLongPress: (target: HTMLElement, rect: DOMRect) => void;
}

export interface LongPressBindings {
  onTouchStart: (e: React.TouchEvent<HTMLElement>) => void;
  onTouchMove: (e: React.TouchEvent<HTMLElement>) => void;
  onTouchEnd: () => void;
  onTouchCancel: () => void;
  onMouseDown: (e: React.MouseEvent<HTMLElement>) => void;
  onMouseMove: (e: React.MouseEvent<HTMLElement>) => void;
  onMouseUp: () => void;
}

export function useLongPress({ threshold = 350, moveThreshold = 8, onLongPress }: Options): LongPressBindings {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startPosRef = useRef<{ x: number; y: number } | null>(null);
  const targetRef = useRef<HTMLElement | null>(null);

  const clear = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    startPosRef.current = null;
    targetRef.current = null;
  }, []);

  const onTouchStart = useCallback(
    (e: React.TouchEvent<HTMLElement>) => {
      const touch = e.touches[0];
      if (!touch) return;
      const el = e.currentTarget;
      targetRef.current = el;
      startPosRef.current = { x: touch.clientX, y: touch.clientY };

      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        haptics.impact('medium');
        if (targetRef.current) {
          const rect = targetRef.current.getBoundingClientRect();
          onLongPress(targetRef.current, rect);
        }
        clear();
      }, threshold);
    },
    [threshold, onLongPress, clear],
  );

  const onTouchMove = useCallback(
    (e: React.TouchEvent<HTMLElement>) => {
      if (!startPosRef.current || !timerRef.current) return;
      const touch = e.touches[0];
      if (!touch) return;
      const dx = Math.abs(touch.clientX - startPosRef.current.x);
      const dy = Math.abs(touch.clientY - startPosRef.current.y);
      if (dx > moveThreshold || dy > moveThreshold) {
        // 用户发生滑动，取消长按
        clear();
      }
    },
    [moveThreshold, clear],
  );

  const onTouchEnd = useCallback(() => {
    clear();
  }, [clear]);

  const onTouchCancel = useCallback(() => {
    clear();
  }, [clear]);

  // 桌面端长按支持（开发与调试辅助）
  const onMouseDown = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (e.button !== 0) return; // 仅左键长按
      const el = e.currentTarget;
      targetRef.current = el;
      startPosRef.current = { x: e.clientX, y: e.clientY };

      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        if (targetRef.current) {
          const rect = targetRef.current.getBoundingClientRect();
          onLongPress(targetRef.current, rect);
        }
        clear();
      }, threshold);
    },
    [threshold, onLongPress, clear],
  );

  const onMouseMove = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (!startPosRef.current || !timerRef.current) return;
      const dx = Math.abs(e.clientX - startPosRef.current.x);
      const dy = Math.abs(e.clientY - startPosRef.current.y);
      if (dx > moveThreshold || dy > moveThreshold) {
        clear();
      }
    },
    [moveThreshold, clear],
  );

  const onMouseUp = useCallback(() => {
    clear();
  }, [clear]);

  return {
    onTouchStart,
    onTouchMove,
    onTouchEnd,
    onTouchCancel,
    onMouseDown,
    onMouseMove,
    onMouseUp,
  };
}
