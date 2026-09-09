/**
 * useLinger — 瞬逝信号的驻留可见性：active 期间立即可见；active 结束后继续保持
 * ms 毫秒再隐藏（防「一闪而过来不及点」）；驻留期内重新 active 则取消倒计时续期。
 */
import { useEffect, useRef, useState } from 'react';

export function useLinger(active: boolean, ms: number): boolean {
  const [visible, setVisible] = useState(active);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (active) {
      if (timer.current) {
        clearTimeout(timer.current);
        timer.current = null;
      }
      setVisible(true);
      return;
    }
    if (!visible) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      setVisible(false);
    }, ms);
    return () => {
      if (timer.current) {
        clearTimeout(timer.current);
        timer.current = null;
      }
    };
  }, [active, visible, ms]);

  return visible;
}
