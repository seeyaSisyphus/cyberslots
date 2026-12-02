/**
 * useLinger — 瞬逝信号的驻留可见性：active 期间立即可见；active 结束后继续保持
 * ms 毫秒再隐藏（防「一闪而过来不及点」）；驻留期内重新 active 则取消倒计时续期。
 * 支持 `resetKey`（切会话归零）与 `recentAt`（同帧闪烁或进页前刚结束的剩余驻留窗）。
 */
import { useEffect, useRef, useState } from 'react';

export interface UseLingerOptions {
  resetKey?: unknown;
  recentAt?: number;
}

function remainingLingerMs(ms: number, recentAt: number | undefined): number {
  return recentAt !== undefined ? Math.max(0, ms - Math.max(0, Date.now() - recentAt)) : 0;
}

export function useLinger(active: boolean, ms: number, opts?: UseLingerOptions): boolean {
  const resetKey = opts?.resetKey;
  const recentAt = opts?.recentAt;
  const [visible, setVisible] = useState(() => active || remainingLingerMs(ms, recentAt) > 0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevState = useRef<{ resetKey: unknown; recentAt: number | undefined }>({ resetKey, recentAt });
  const prevEffectRef = useRef<{ active: boolean; resetKey: unknown }>({ active, resetKey });

  if (prevState.current.resetKey !== resetKey) {
    prevState.current = { resetKey, recentAt };
    const nextVisible = active || remainingLingerMs(ms, recentAt) > 0;
    if (visible !== nextVisible) setVisible(nextVisible);
  } else if (prevState.current.recentAt !== recentAt) {
    prevState.current.recentAt = recentAt;
    if (!visible && (active || remainingLingerMs(ms, recentAt) > 0)) {
      setVisible(true);
    }
  } else if (active && !visible) {
    setVisible(true);
  }

  useEffect(() => {
    const keyChanged = prevEffectRef.current.resetKey !== resetKey;
    const wasActive = !keyChanged && prevEffectRef.current.active;
    prevEffectRef.current = { active, resetKey };

    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    if (active) {
      if (!visible) setVisible(true);
      return;
    }
    if (!visible) return;
    // 在途见证过 active → false 迁移时给足完整驻留 ms；仅靠 recentAt 唤醒（切入前刚结束或同帧合并）按剩余时长收尾。
    const delay = wasActive ? ms : recentAt !== undefined ? remainingLingerMs(ms, recentAt) : ms;
    if (delay <= 0) {
      setVisible(false);
      return;
    }
    timer.current = setTimeout(() => {
      timer.current = null;
      setVisible(false);
    }, delay);
    return () => {
      if (timer.current) {
        clearTimeout(timer.current);
        timer.current = null;
      }
    };
  }, [active, visible, ms, resetKey, recentAt]);

  return active || visible;
}
