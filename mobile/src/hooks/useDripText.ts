/**
 * 正文流式平滑（drip buffer）—— session.stream 以 ~300ms 攒批到达（主进程
 * STREAM_FLUSH_MS），直接渲染是「一段一顿」；本 hook 把累计正文当目标值，按
 * 节拍匀速释放：积压越多每拍释放越多（持续到达时滞后稳定 ≈ DRAIN_MS，
 * 单次大爆发尾部几何收敛），末尾回归逐字，观感 = 连续打字机。纯客户端平滑，
 * 不增加任何传输流量。
 *
 * 对齐语义：目标是「累计正文」且只增不减；一旦目标不再以已显示值为前缀
 * （换回合 / refetch 收口替换），立即整体对齐，不做释放动画。
 */

import { useEffect, useRef, useState } from 'react';

/** 释放节拍（25fps）。 */
const TICK_MS = 40;
/** 排空时间常数：每拍释放 backlog 的 1/(DRAIN_MS/TICK_MS)。持续到达时滞后
 *  稳定在 ≈DRAIN_MS（任意速率）；单次大爆发的尾部几何收敛（数百字 ~1s 收齐）。 */
const DRAIN_MS = 320;

/** 切点不能落在 UTF-16 高代理项之后（半个 emoji 会渲染成 闪一下）。 */
function safeCut(s: string, n: number): number {
  if (n <= 0) return 0;
  if (n >= s.length) return s.length;
  const code = s.charCodeAt(n - 1);
  return code >= 0xd800 && code <= 0xdbff ? n + 1 : n;
}

export function useDripText(target: string, active: boolean): string {
  const [shown, setShown] = useState(target);
  const shownRef = useRef(target);
  const targetRef = useRef(target);
  targetRef.current = target;

  // 目标变化时同步对齐（render 期派生态，React 官方模式）：换段/非流式立即
  // 整体替换，绝不把旧段尾巴拼到新段上（mergeStreamEcho 按前缀对齐依赖这一点）。
  const [prevTarget, setPrevTarget] = useState(target);
  if (target !== prevTarget) {
    setPrevTarget(target);
    if (!active || !target.startsWith(shownRef.current)) {
      shownRef.current = target;
      setShown(target);
    }
  }

  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => {
      const t = targetRef.current;
      const cur = shownRef.current;
      if (!t.startsWith(cur)) return; // 换段由 render 期对齐处理
      const remaining = t.length - cur.length;
      if (remaining <= 0) return;
      const step = Math.max(1, Math.ceil(remaining / (DRAIN_MS / TICK_MS)));
      const next = t.slice(0, safeCut(t, cur.length + step));
      shownRef.current = next;
      setShown(next);
    }, TICK_MS);
    return () => clearInterval(timer);
  }, [active]);

  return shown;
}
