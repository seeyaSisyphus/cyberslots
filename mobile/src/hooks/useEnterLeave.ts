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

  // 卸载必须清定时器（红线）：离场动画途中组件被卸载（关宿主 / 切页 / 测试收尾），
  // 残留的 setTimeout 会在**环境已销毁之后**再跑一次 setState —— React 取事件优先级
  // 要读 `window`，于是抛 `ReferenceError: window is not defined`。在 vitest 里这是
  // **unhandled error**：用例全绿也把退出码打成 1（2026-10-27 dist 打包实测）。
  useLayoutEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  return { mounted, leaving };
}
