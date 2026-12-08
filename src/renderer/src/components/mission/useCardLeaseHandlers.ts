import { useEffect, useRef, type FocusEvent, type RefObject } from 'react';

export type CardLeaseSource = 'pointer' | 'focus';

export interface UseCardLeaseHandlersOptions {
  sessionId: string;
  cardRef: RefObject<HTMLDivElement | null>;
  onLeaseAcquire?: (source: CardLeaseSource) => void;
  onLeaseRelease?: (source: CardLeaseSource) => void;
}

export interface CardLeaseHandlers {
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onFocusCapture: () => void;
  onBlurCapture: (e: FocusEvent<HTMLDivElement>) => void;
}

function isFocusedControlActive(card: HTMLDivElement | null): boolean {
  if (!card || typeof document === 'undefined') return false;
  const active = document.activeElement;
  if (!active || !card.contains(active)) return false;
  return !(active as { disabled?: boolean }).disabled;
}

/**
 * 看板卡片双态交互租约（pointer + focus）托管 Hook：
 * - acquire / release 严格成对，防重复进入或离开打穿引用计数；
 * - 组件卸载、sessionId 切换或父层收回租约回调时兜底归还仍持有的租约；
 * - 持有 focus 租约期间同步在提交后与子树 DOM 变更时复核 `activeElement`，
 *   修复聚焦按钮被 disabled 或卸载（Chromium / jsdom 不一定会派发 blur）导致的租约泄漏。
 */
export function useCardLeaseHandlers({
  sessionId,
  cardRef,
  onLeaseAcquire,
  onLeaseRelease,
}: UseCardLeaseHandlersOptions): CardLeaseHandlers {
  const pointerHeldRef = useRef(false);
  const focusHeldRef = useRef(false);
  const acquireRef = useRef(onLeaseAcquire);
  const releaseRef = useRef(onLeaseRelease);
  const lastReleaseRef = useRef(onLeaseRelease);
  const observerRef = useRef<MutationObserver | null>(null);

  acquireRef.current = onLeaseAcquire;
  releaseRef.current = onLeaseRelease;
  if (onLeaseRelease) lastReleaseRef.current = onLeaseRelease;

  const hasHandlers = Boolean(onLeaseAcquire || onLeaseRelease);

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
    return () => {
      disconnectObserver();
      const release = releaseRef.current ?? lastReleaseRef.current;
      if (pointerHeldRef.current) {
        pointerHeldRef.current = false;
        release?.('pointer');
      }
      if (focusHeldRef.current) {
        focusHeldRef.current = false;
        release?.('focus');
      }
    };
  }, [sessionId, hasHandlers]);

  useEffect(() => {
    if (!focusHeldRef.current) return;
    if (!isFocusedControlActive(cardRef.current)) {
      releaseFocus();
    } else {
      ensureFocusObserver();
    }
  });

  return {
    onMouseEnter: () => {
      if (!acquireRef.current || pointerHeldRef.current) return;
      pointerHeldRef.current = true;
      acquireRef.current('pointer');
    },
    onMouseLeave: () => {
      if (!pointerHeldRef.current) return;
      pointerHeldRef.current = false;
      (releaseRef.current ?? lastReleaseRef.current)?.('pointer');
    },
    onFocusCapture: () => {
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
