import { useMemo } from 'react';

import { useSignatureIdSet } from '@shared-ui/hooks/useSignatureIdSet';
import { countBoardInbox, isBackgroundRunning, isBoardCandidateSession } from '@shared/boardSessions';
import { useChatStore } from '../store/chatStore';
import { useBackgroundRunningIds } from './useBackgroundRunningIds';

let cachedSendingRef: Readonly<Record<string, boolean>> | undefined;
let cachedDispatchingRef: Readonly<Record<string, boolean>> | undefined;
let cachedInFlightSig = '';

function selectInFlightSignature(
  sending: Readonly<Record<string, boolean>>,
  dispatching: Readonly<Record<string, boolean>>,
): string {
  if (sending === cachedSendingRef && dispatching === cachedDispatchingRef) {
    return cachedInFlightSig;
  }
  const ids: string[] = [];
  for (const [id, active] of Object.entries(sending)) if (active) ids.push(id);
  for (const [id, active] of Object.entries(dispatching)) {
    if (active && !sending[id]) ids.push(id);
  }
  ids.sort();
  cachedSendingRef = sending;
  cachedDispatchingRef = dispatching;
  cachedInFlightSig = ids.join(',');
  return cachedInFlightSig;
}

/**
 * 看板入口角标（侧栏 / 任务栏）共用的待处理计数 hook：
 * 与 MissionControl 同口径传入活跃态集合（sending / dispatching / bgRunning），
 * 且内部通过签名串与输入引用缓存避免流式期无谓分配与重渲染。
 */
export function useBoardInboxCount(
  hostRaces?: ReadonlyMap<string, { hasAwaiting: boolean }>,
): number {
  const sessions = useChatStore((s) => s.sessions);
  const bgRunning = useBackgroundRunningIds();
  const inFlightSignature = useChatStore((s) => selectInFlightSignature(s.sending, s.dispatching));
  const inFlightIds = useSignatureIdSet(inFlightSignature);

  const activeIds = useMemo(() => {
    if (inFlightIds.size === 0 && bgRunning.size === 0) return undefined;
    let ids: Set<string> | undefined;
    for (const s of sessions) {
      if (!isBoardCandidateSession(s)) continue;
      const inFlight = inFlightIds.has(s.id);
      const bgActive = isBackgroundRunning(s.status, undefined, inFlight, bgRunning.has(s.id));
      if (inFlight || bgActive) {
        if (!ids) ids = new Set<string>();
        ids.add(s.id);
      }
    }
    return ids;
  }, [sessions, inFlightIds, bgRunning]);

  return useMemo(
    () => countBoardInbox(sessions, hostRaces, activeIds ? { activeIds } : undefined),
    [sessions, hostRaces, activeIds],
  );
}
