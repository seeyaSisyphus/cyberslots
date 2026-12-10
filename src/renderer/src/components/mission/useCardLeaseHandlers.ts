import { useEffect, useRef, type FocusEvent, type RefObject } from 'react';

export type CardLeaseSource = 'pointer' | 'focus';

export interface UseCardLeaseHandlersOptions {
  sessionId: string;
  cardRef: RefObject<HTMLDivElement | null>;
  onLeaseAcquire?: (source: CardLeaseSource) => void;
  onLeaseRelease?: (source: CardLeaseSource) => void;
  focusLeaseSuppressed?: boolean;
}

export interface CardLeaseHandlers {
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onFocusCapture: () => void;
  onBlurCapture: (e: FocusEvent<HTMLDivElement>) => void;
  onDragEnter: () => void;
  onDragLeave: () => void;
  onDrop: () => void;
  onDragEnd: () => void;
}

function isFocusedControlActive(card: HTMLDivElement | null): boolean {
  if (!card || typeof document === 'undefined') return false;
  const active = document.activeElement;
  if (!active || !card.contains(active)) return false;
  return !(active as { disabled?: boolean }).disabled;
}

/**
 * 看板卡片双态交互租约（pointer + focus，含拖拽感知）托管 Hook：
 * - acquire / release 严格成对，防重复进入或离开打穿引用计数；
 * - dragenter/dragleave/drop/dragend 与 mouseenter/mouseleave 共用 `'pointer'` 租约位，
 *   拖拽经过卡片时保活卡片不洗牌重排，拖走或放下后成对释放；
 * - 组件卸载、sessionId 切换或父层收回租约回调时兜底归还仍持有的租约；
 * - 持有 focus 租约期间同步在提交后与子树 DOM 变更时复核 `activeElement`，
 *   修复聚焦按钮被 disabled 或卸载（Chromium / jsdom 不一定会派发 blur）导致的租约泄漏；
 * - 外部租约已覆盖同一焦点交互时可抑制重复 focus 租约，避免双重持卡。
 */
export function useCardLeaseHandlers({
  sessionId,
  cardRef,
  onLeaseAcquire,
  onLeaseRelease,
  focusLeaseSuppressed = false,
}: UseCardLeaseHandlersOptions): CardLeaseHandlers {
  const pointerInsideRef = useRef(false);
  const dragDepthRef = useRef(0);
  const pointerLeaseHeldRef = useRef(false);
  const focusHeldRef = useRef(false);
  const acquireRef = useRef(onLeaseAcquire);
  const releaseRef = useRef(onLeaseRelease);
  const lastReleaseRef = useRef(onLeaseRelease);
  const observerRef = useRef<MutationObserver | null>(null);

  acquireRef.current = onLeaseAcquire;
  releaseRef.current = onLeaseRelease;
  if (onLeaseRelease) lastReleaseRef.current = onLeaseRelease;

  const hasHandlers = Boolean(onLeaseAcquire || onLeaseRelease);

  const syncPointerDragLease = (): void => {
    const want = pointerInsideRef.current || dragDepthRef.current > 0;
    if (want && !pointerLeaseHeldRef.current) {
      if (!acquireRef.current) return;
      pointerLeaseHeldRef.current = true;
      acquireRef.current('pointer');
    } else if (!want && pointerLeaseHeldRef.current) {
      pointerLeaseHeldRef.current = false;
      (releaseRef.current ?? lastReleaseRef.current)?.('pointer');
    }
  };

  const disconnectObserver = (): void => {
    if (observerRef.current) {
      observerRef.current.disconnect();
      observerRef.current = null;
    }
  };

  const releaseFocus = (): void => {
    disconnectObserver();
    if (!focusHeldRef.current) return;
    focusHeldRef.current = false;
    (releaseRef.current ?? lastReleaseRef.current)?.('focus');
  };

  const ensureFocusObserver = (): void => {
    if (observerRef.current || typeof MutationObserver === 'undefined') return;
    const card = cardRef.current;
    if (!card) return;
    const observer = new MutationObserver(() => {
      if (!focusHeldRef.current) {
        disconnectObserver();
        return;
      }
      if (!isFocusedControlActive(cardRef.current)) {
        releaseFocus();
      }
    });
    observer.observe(card, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['disabled'],
    });
    observerRef.current = observer;
  };

  useEffect(() => {
    const clearDrag = (): void => {
      if (dragDepthRef.current > 0) {
        dragDepthRef.current = 0;
        syncPointerDragLease();
      }
    };
    window.addEventListener('dragend', clearDrag);
    return () => {
      window.removeEventListener('dragend', clearDrag);
      disconnectObserver();
      const release = releaseRef.current ?? lastReleaseRef.current;
      pointerInsideRef.current = false;
      dragDepthRef.current = 0;
      if (pointerLeaseHeldRef.current) {
        pointerLeaseHeldRef.current = false;
        release?.('pointer');
      }
      if (focusHeldRef.current) {
        focusHeldRef.current = false;
        release?.('focus');
      }
    };
  }, [sessionId, hasHandlers]);

  useEffect(() => {
    if (focusLeaseSuppressed) {
      releaseFocus();
      return;
    }
    if (!focusHeldRef.current) return;
    if (!isFocusedControlActive(cardRef.current)) {
      releaseFocus();
    } else {
      ensureFocusObserver();
    }
  });

  return {
    onMouseEnter: () => {
      pointerInsideRef.current = true;
      syncPointerDragLease();
    },
    onMouseLeave: () => {
      pointerInsideRef.current = false;
      syncPointerDragLease();
    },
    onDragEnter: () => {
      dragDepthRef.current += 1;
      syncPointerDragLease();
    },
    onDragLeave: () => {
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      syncPointerDragLease();
    },
    onDrop: () => {
      dragDepthRef.current = 0;
      syncPointerDragLease();
    },
    onDragEnd: () => {
      dragDepthRef.current = 0;
      syncPointerDragLease();
    },
    onFocusCapture: () => {
      if (focusLeaseSuppressed) {
        releaseFocus();
        return;
      }
      if (!acquireRef.current || focusHeldRef.current) return;
      focusHeldRef.current = true;
      acquireRef.current('focus');
      ensureFocusObserver();
    },
    onBlurCapture: (e) => {
      if (!focusHeldRef.current) return;
      const next = e.relatedTarget as Node | null;
      if (!next || !e.currentTarget.contains(next)) {
        releaseFocus();
      }
    },
  };
}
