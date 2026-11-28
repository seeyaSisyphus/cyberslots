/**
 * useMobileXAgentComposerPresence — 手机端 XAgent 输入框草稿心跳 + Wait-Ask 桥接 Hook。
 *
 * 将节流 4s / 心跳 8s 的 `xagent.composerPresence`、Wait-Ask 历史回传水合
 * 与 UI 操作收拢在单 hook 中，避免撑大 `SessionPage.tsx` 的 AST 体积预算。
 */

import { useCallback, useEffect, useRef } from 'react';
import type { XAgentReturnMode } from '@shared/xagent';
import {
  sendMobileComposerPresence,
  useMobileXAgentStore,
} from '../store/xagentRemoteActions';

const COMPOSER_PRESENCE_THROTTLE_MS = 4000;
const COMPOSER_PRESENCE_HEARTBEAT_MS = 8000;

interface PresenceState {
  sessionId: string;
  active: boolean;
  at: number;
}

export function useMobileXAgentComposerPresence(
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
      if (
        !prev ||
        prev.sessionId !== sessionId ||
        !prev.active ||
        now - prev.at >= COMPOSER_PRESENCE_THROTTLE_MS
      ) {
        sendMobileComposerPresence(sessionId, true);
        sentRef.current = { sessionId, active: true, at: now };
      }
      const timer = setInterval(() => {
        sendMobileComposerPresence(sessionId, true);
        sentRef.current = { sessionId, active: true, at: Date.now() };
      }, COMPOSER_PRESENCE_HEARTBEAT_MS);
      return () => clearInterval(timer);
    }

    const prev = sentRef.current;
    if (prev?.active && prev.sessionId === sessionId) {
      sendMobileComposerPresence(sessionId, false);
      sentRef.current = { sessionId, active: false, at: Date.now() };
    }
  }, [sessionId, text, hasDraft, archived]);

  useEffect(() => {
    return () => {
      const prev = sentRef.current;
      if (prev?.active && prev.sessionId === sessionId) {
        sendMobileComposerPresence(sessionId, false);
        sentRef.current = null;
      }
    };
  }, [sessionId]);
}

export function useMobileXAgentBridge({
  sessionId,
  text,
  hasDraft,
  paused,
  runtimeAskCount,
  defaultReturnMode,
}: {
  sessionId: string;
  text: string;
  hasDraft: boolean;
  paused: boolean;
  runtimeAskCount?: number;
  defaultReturnMode?: XAgentReturnMode;
}): {
  askReturnCount: number;
  askReturnKey: string | null;
  askReturnDispatching: boolean;
  dispatchAskReturn: () => Promise<boolean>;
} {
  useMobileXAgentComposerPresence(sessionId, text, hasDraft, paused);

  const storeAskList = useMobileXAgentStore((s) => (sessionId ? s.askReturn[sessionId] : undefined));
  const askCleared = useMobileXAgentStore((s) => (sessionId ? s.askCleared[sessionId] !== undefined : false));
  const askReturnDispatching = useMobileXAgentStore((s) =>
    sessionId ? Boolean(s.dispatching[sessionId]) : false,
  );

  const askModeActive = defaultReturnMode === 'ask' && !paused;
  const offMode = defaultReturnMode === 'off';
  const rawRuntimeCount = typeof runtimeAskCount === 'number' && runtimeAskCount > 0 ? runtimeAskCount : 0;
  const askContextRef = useRef<{
    sessionId: string;
    askModeActive: boolean;
    paused: boolean;
    offMode: boolean;
  } | null>(null);

  useEffect(() => {
    if (!sessionId) return;
    const prevCtx = askContextRef.current;
    const enteredAskContext =
      !prevCtx ||
      prevCtx.sessionId !== sessionId ||
      prevCtx.askModeActive !== askModeActive ||
      prevCtx.paused !== paused ||
      prevCtx.offMode !== offMode;
    askContextRef.current = { sessionId, askModeActive, paused, offMode };

    if (rawRuntimeCount === 0 && useMobileXAgentStore.getState().askCleared[sessionId] !== undefined) {
      useMobileXAgentStore.getState().clearAskCleared(sessionId);
    }
    const state = useMobileXAgentStore.getState();
    const cleared = state.askCleared[sessionId] !== undefined;
    const hasLocalAsk = Boolean(state.askReturn[sessionId]?.length);
    const shouldHydrate =
      !paused &&
      !offMode &&
      !cleared &&
      ((askModeActive && enteredAskContext) || rawRuntimeCount > 0 || hasLocalAsk);
    void state.hydrateAskReturn(sessionId, shouldHydrate);
  }, [sessionId, askModeActive, offMode, rawRuntimeCount, paused, askCleared]);

  const storeCount = storeAskList?.length ?? 0;
  const runtimeCount = askCleared ? 0 : rawRuntimeCount;
  // 若 store 已有精确列表以 store 为准；断线重连刚恢复时先由 runtime 计数值兜底显露按钮；
  // off 模式或刚收到权威空推送时禁止回退陈旧 runtime 计数。
  const askReturnCount = !paused && !offMode && (askModeActive || storeCount > 0 || runtimeCount > 0)
    ? (storeAskList !== undefined ? storeCount : runtimeCount)
    : 0;

  const askReturnKey = askReturnCount > 0
    ? storeAskList !== undefined && storeCount > 0
      ? storeAskList.map((task) => task.taskId).sort().join(',')
      : `count:${askReturnCount}`
    : null;

  const dispatchAskReturn = useCallback(
    () => (sessionId ? useMobileXAgentStore.getState().dispatchReturn(sessionId) : Promise.resolve(false)),
    [sessionId],
  );

  return {
    askReturnCount,
    askReturnKey,
    askReturnDispatching,
    dispatchAskReturn,
  };
}
