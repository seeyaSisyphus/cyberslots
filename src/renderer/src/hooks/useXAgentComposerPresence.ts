import { useEffect, useRef } from 'react';

const COMPOSER_PRESENCE_THROTTLE_MS = 4000;
const COMPOSER_PRESENCE_HEARTBEAT_MS = 8000;

interface PresenceState {
  sessionId: string;
  active: boolean;
  at: number;
}

function sendComposerPresence(sessionId: string, active: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.cyberslots?.xagentComposerPresence?.(sessionId, active);
  } catch {
    // 窗口卸载或测试桩未提供该通道时静默降级
  }
}

/**
 * 同步当前会话输入框的撰写活跃态到主进程 ReturnScheduler（ask/always 退让窗口用），
 * active 心跳按 4s 节流，清空草稿/归档/切走或卸载时补发一次 false。
 */
export function useXAgentComposerPresence(
  sessionId: string,
  text: string,
  hasDraft: boolean,
  archived: boolean,
): void {
  const sentRef = useRef<PresenceState | null>(null);

  useEffect(() => {
    if (!sessionId) return;
    if (!archived && hasDraft) {
      const now = Date.now();
      const prev = sentRef.current;
      if (!prev || prev.sessionId !== sessionId || !prev.active || now - prev.at >= COMPOSER_PRESENCE_THROTTLE_MS) {
        sendComposerPresence(sessionId, true);
        sentRef.current = { sessionId, active: true, at: now };
      }
      const timer = setInterval(() => {
        sendComposerPresence(sessionId, true);
        sentRef.current = { sessionId, active: true, at: Date.now() };
      }, COMPOSER_PRESENCE_HEARTBEAT_MS);
      return () => clearInterval(timer);
    }

    const prev = sentRef.current;
    if (prev?.active && prev.sessionId === sessionId) {
      sendComposerPresence(sessionId, false);
      sentRef.current = { sessionId, active: false, at: Date.now() };
    }
  }, [sessionId, text, hasDraft, archived]);

  useEffect(() => {
    return () => {
      const prev = sentRef.current;
      if (prev?.active && prev.sessionId === sessionId) {
        sendComposerPresence(sessionId, false);
        sentRef.current = null;
      }
    };
  }, [sessionId]);
}
