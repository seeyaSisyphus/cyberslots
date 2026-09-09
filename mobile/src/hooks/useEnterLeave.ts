/**
 * useEnterLeave — 弹层/浮动元素的进离场状态机（桌面 useMenuAnimation 同思路）。
 *
 * 返回 { mounted, leaving }：open=true 挂载播进场动画；open=false 先置 leaving
 * 播离场动画，计时结束后才真正卸载。离场期调用方挂 pointer-events-none 防误触。
 *
 * 状态翻转必须用 useLayoutEffect（红线）：useEffect 在浏览器绘制后才跑，
 * open→false 时 mounted 派生值会先变 false 把浮层硬切卸载一帧、effect 再置
 * leaving 重挂载 —— 表现为「闪一下 + 离场动画没播」。
 */
import { useLayoutEffect, useRef, useState } from 'react';

export function useEnterLeave(open: boolean, ms = 200): { mounted: boolean; leaving: boolean } {
  const [mounted, setMounted] = useState(open);
  const [leaving, setLeaving] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useLayoutEffect(() => {
    if (open) {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      setMounted(true);
      setLeaving(false);
      return;
    }
    if (!mounted) {
      setLeaving(false);
      return;
    }
    setLeaving(true);
    if (timerRef.current !== null) return;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setMounted(false);
      setLeaving(false);
    }, ms);
  }, [open, mounted, ms]);

  return { mounted, leaving };
}
