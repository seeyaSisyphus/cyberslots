/**
 * useWebFreezeFrame — 主窗网页面板 airspace 隐藏时的瞬时冻帧截图协调工具。
 *
 * `startWebFreezeCapture` 是全渲染层调用 `IPC.webFreezeFrame` 的单一底层封装
 * （由 `DockedWebViewController` 独占驱动）；`useWebFreezeFrame` Hook 保留给
 * 契约 843 独立单测直接验证捕获/取消/超时语义。
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

/** 同步启动一次冻帧抓取（兼容同步 throw 与 reject），回调必定至多触发一次。 */
export function startWebFreezeCapture(
  sessionId: string,
  freezeFn: (sessionId: string) => Promise<string | null>,
  onSettled: (src: string | null) => void,
): void {
  let pending: Promise<string | null>;
  try {
    pending = Promise.resolve(freezeFn(sessionId));
  } catch {
    pending = Promise.resolve(null);
  }
  void pending
    .then((src) => onSettled(src ?? null))
    .catch(() => onSettled(null));
}

export interface UseWebFreezeFrameOptions {
  sessionId: string;
  hasView: boolean;
  popped: boolean;
  hidden: boolean;
  blocking: boolean;
  /** 会话 / 组代次 / 活动 tab 键：任一变更即作废旧冻帧。 */
  resetKey: string;
}

export function useWebFreezeFrame({
  sessionId,
  hasView,
  popped,
  hidden,
  blocking,
  resetKey,
}: UseWebFreezeFrameOptions): {
  freezeSrc: string | null;
  capturing: boolean;
  hideBounds: (isBlocking: boolean) => void;
} {
  const active = hasView && !popped && hidden && !blocking;
  const [freezeSrc, setFreezeSrc] = useState<string | null>(null);
  const [capturing, setCapturing] = useState(false);

  const genRef = useRef(0);
  const startedCycleRef = useRef(false);
  const activeRef = useRef(active);
  activeRef.current = active;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      genRef.current += 1;
    };
  }, []);

  useLayoutEffect(() => {
    if (!active) {
      genRef.current += 1;
      startedCycleRef.current = false;
      setFreezeSrc(null);
      setCapturing(false);
    }
  }, [active]);

  useLayoutEffect(() => {
    genRef.current += 1;
    startedCycleRef.current = false;
    setFreezeSrc(null);
    setCapturing(false);
  }, [resetKey]);

  const hideBounds = useCallback(
    (isBlocking: boolean) => {
      const freezeFn = window.cyberslots?.webFreezeFrame;
      if (isBlocking || !activeRef.current || typeof freezeFn !== 'function') {
        genRef.current += 1;
        startedCycleRef.current = false;
        setFreezeSrc(null);
        setCapturing(false);
        void window.cyberslots?.webSetBounds(sessionId, null).catch(() => undefined);
        return;
      }
      if (startedCycleRef.current) return;
      startedCycleRef.current = true;
      const gen = genRef.current;
      setCapturing(true);
      startWebFreezeCapture(sessionId, freezeFn, (src) => {
        if (!mountedRef.current || genRef.current !== gen || !activeRef.current) return;
        setCapturing(false);
        if (src) setFreezeSrc(src);
        void window.cyberslots?.webSetBounds(sessionId, null).catch(() => undefined);
      });
    },
    [sessionId],
  );

  return { freezeSrc, capturing, hideBounds };
}
