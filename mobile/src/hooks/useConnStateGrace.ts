import { useEffect, useState } from 'react';
import type { ClientState } from '../rpc/client';
import { useRemoteStore } from '../store/remoteStore';

/** 从 ready 跌落至重连/认证的 UI 宽限期：短抖动期间保持展示已连接，满窗口后才显式切态。 */
export const RECONNECT_UI_GRACE_MS = 1_500;

/**
 * 带 1.5s 瞬时宽限的连接态：
 *  - 冷启动（本次尚未就绪过）：立即透传 `connecting` / `authenticating`，绝不延误首屏反馈；
 *  - 已就绪过后的短时断续（`<1.5s` 内经过 `reconnecting`/`authenticating`/`connecting` 回到 `ready`）：
 *    保持返回 `'ready'`，消除头部连接灯与拉霸动效闪烁；
 *  - `disconnected` 或超过 `1.5s` 仍未恢复：立即透传真实状态。
 */
export function useDisplayConnState(): ClientState {
  const connState = useRemoteStore((s) => s.connState);
  const connReadyAt = useRemoteStore((s) => s.connReadyAt);
  const [hadReady, setHadReady] = useState(() => connState === 'ready' || connReadyAt !== null);
  const [graceExpired, setGraceExpired] = useState(false);

  useEffect(() => {
    if (connState === 'ready' || connReadyAt !== null) {
      setHadReady(true);
    } else if (connState === 'disconnected') {
      setHadReady(false);
    }
  }, [connState, connReadyAt]);

  const hasPriorReady = hadReady || connState === 'ready' || connReadyAt !== null;
  const inTransientState = hasPriorReady && connState !== 'ready' && connState !== 'disconnected';

  useEffect(() => {
    if (!inTransientState) {
      setGraceExpired(false);
      return;
    }
    setGraceExpired(false);
    const timer = setTimeout(() => setGraceExpired(true), RECONNECT_UI_GRACE_MS);
    return () => clearTimeout(timer);
  }, [inTransientState]);

  if (!inTransientState || graceExpired) return connState;
  return 'ready';
}
