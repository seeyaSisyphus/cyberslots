import { useCallback, useEffect, useRef, useState } from 'react';

export interface EffortSliderTrackRect {
  readonly left: number;
  readonly width: number;
}

export interface EffortSliderPointerMeta {
  readonly pointerId?: number;
  readonly button?: number;
}

export interface UseEffortSliderControllerOptions {
  readonly index: number;
  readonly count: number;
  readonly followDefault?: boolean;
  readonly disabled?: boolean;
  readonly onCommit: (index: number) => void;
  readonly onStepChange?: (index: number, count: number) => void;
  readonly onPreviewChange?: (previewIndex: number | null) => void;
}

export interface EffortSliderControllerState {
  readonly isDragging: boolean;
  readonly steps: number;
  readonly displayIndex: number;
  readonly ratio: number;
  readonly isMaxed: boolean;
  readonly handlePointerDown: (
    clientX: number,
    rect: EffortSliderTrackRect | null | undefined,
    meta?: EffortSliderPointerMeta,
  ) => void;
  readonly handlePointerMove: (
    clientX: number,
    rect: EffortSliderTrackRect | null | undefined,
    pointerId?: number,
  ) => void;
  readonly handlePointerUp: (pointerId?: number) => void;
  readonly handlePointerCancel: (pointerId?: number) => void;
  /** Returns true when the key was handled so the caller can call preventDefault(). */
  readonly handleKeyDown: (key: string) => boolean;
}

function resolveTargetStep(clientX: number, rect: EffortSliderTrackRect, steps: number): number {
  const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  return Math.max(0, Math.min(steps, Math.round(ratio * steps)));
}

/**
 * Shared interaction state machine for EffortSlider across desktop & mobile:
 *  - Primary pointer button & active pointerId isolation (ignores secondary clicks/touches).
 *  - Pointer drag updates local preview only; commits once on pointerup (re-clamped to live count).
 *  - Dragging A -> B -> A yields zero net change (no write, no toast).
 *  - pointercancel / lost capture / blur / disabling clears preview without committing.
 *  - Click-to-select (pointerdown + pointerup) and keyboard navigation commit cleanly.
 */
export function useEffortSliderController(
  opts: UseEffortSliderControllerOptions,
): EffortSliderControllerState {
  const { index, count, followDefault = false, disabled = false, onCommit, onStepChange, onPreviewChange } = opts;
  const [isDragging, setIsDragging] = useState(false);
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const draggingRef = useRef(false);
  const activePointerIdRef = useRef<number | null>(null);
  const dragStartIndexRef = useRef(0);
  const dragFollowDefaultRef = useRef(false);
  const lastPreviewRef = useRef<number | null>(null);

  const steps = Math.max(1, count - 1);
  const safePropIndex = count < 2 ? 0 : Math.max(0, Math.min(steps, index));
  const displayIndex = previewIndex !== null ? Math.max(0, Math.min(steps, previewIndex)) : safePropIndex;
  const ratio = count < 2 ? 0 : displayIndex / steps;
  const isMaxed = count >= 2 && (previewIndex !== null ? displayIndex >= steps : !followDefault && safePropIndex >= steps);

  const handlePointerCancel = useCallback(
    (pointerId?: number) => {
      if (!draggingRef.current) return;
      if (activePointerIdRef.current !== null && pointerId !== undefined && pointerId !== activePointerIdRef.current) {
        return;
      }
      draggingRef.current = false;
      activePointerIdRef.current = null;
      lastPreviewRef.current = null;
      setIsDragging(false);
      setPreviewIndex(null);
      onPreviewChange?.(null);
    },
    [onPreviewChange],
  );

  // 拖拽途中若变为 disabled 或可选档位骤缩到 < 2（如切模型后单档），立即中止预览而不误提交。
  useEffect(() => {
    if ((disabled || count < 2) && draggingRef.current) {
      handlePointerCancel();
    }
  }, [disabled, count, handlePointerCancel]);

  const handlePointerDown = useCallback(
    (clientX: number, rect: EffortSliderTrackRect | null | undefined, meta?: EffortSliderPointerMeta) => {
      if (disabled || count < 2 || draggingRef.current) return;
      if (meta?.button !== undefined && meta.button !== 0) return;
      if (!rect || rect.width <= 0 || !Number.isFinite(clientX)) return;
      const target = resolveTargetStep(clientX, rect, steps);
      draggingRef.current = true;
      activePointerIdRef.current = typeof meta?.pointerId === 'number' ? meta.pointerId : null;
      dragStartIndexRef.current = safePropIndex;
      dragFollowDefaultRef.current = followDefault;
      lastPreviewRef.current = target;
      setIsDragging(true);
      setPreviewIndex(target);
      onPreviewChange?.(target);
      if (followDefault || target !== safePropIndex) {
        onStepChange?.(target, count);
      }
    },
    [count, disabled, followDefault, onPreviewChange, onStepChange, safePropIndex, steps],
  );

  const handlePointerMove = useCallback(
    (clientX: number, rect: EffortSliderTrackRect | null | undefined, pointerId?: number) => {
      if (!draggingRef.current || disabled || count < 2 || !rect || rect.width <= 0 || !Number.isFinite(clientX)) {
        return;
      }
      if (activePointerIdRef.current !== null && pointerId !== undefined && pointerId !== activePointerIdRef.current) {
        return;
      }
      const target = resolveTargetStep(clientX, rect, steps);
      if (target === lastPreviewRef.current) return;
      lastPreviewRef.current = target;
      setPreviewIndex(target);
      onPreviewChange?.(target);
      onStepChange?.(target, count);
    },
    [count, disabled, onPreviewChange, onStepChange, steps],
  );

  const handlePointerUp = useCallback(
    (pointerId?: number) => {
      if (!draggingRef.current) return;
      if (activePointerIdRef.current !== null && pointerId !== undefined && pointerId !== activePointerIdRef.current) {
        return;
      }
      draggingRef.current = false;
      activePointerIdRef.current = null;
      const finalIdx = lastPreviewRef.current;
      const startIdx = dragStartIndexRef.current;
      const wasFollowDefault = dragFollowDefaultRef.current;
      lastPreviewRef.current = null;
      setIsDragging(false);
      setPreviewIndex(null);
      onPreviewChange?.(null);
      if (disabled || count < 2 || finalIdx === null) return;
      const clampedIdx = Math.max(0, Math.min(steps, finalIdx));
      if (wasFollowDefault || clampedIdx !== startIdx) {
        onCommit(clampedIdx);
      }
    },
    [count, disabled, onCommit, onPreviewChange, steps],
  );

  const handleKeyDown = useCallback(
    (key: string): boolean => {
      if (disabled || count < 2) return false;
      let target: number | null = null;
      if (key === 'ArrowLeft' || key === 'ArrowDown') {
        target = Math.max(0, safePropIndex - 1);
      } else if (key === 'ArrowRight' || key === 'ArrowUp') {
        target = Math.min(steps, safePropIndex + 1);
      } else if (key === 'Home') {
        target = 0;
      } else if (key === 'End') {
        target = steps;
      }
      if (target === null) return false;
      if (followDefault || target !== safePropIndex) {
        onStepChange?.(target, count);
        onCommit(target);
      }
      return true;
    },
    [count, disabled, followDefault, onCommit, onStepChange, safePropIndex, steps],
  );

  return {
    isDragging,
    steps,
    displayIndex,
    ratio,
    isMaxed,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
    handleKeyDown,
  };
}
