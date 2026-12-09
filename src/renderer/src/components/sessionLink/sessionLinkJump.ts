import type { SessionMeta } from '@shared/types';
import { isSessionHiddenFromLinkCatalog } from '@shared/sessionLink';

import { rlog } from '../../log/logger';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';

export type LinkedSessionJumpState = 'jumpable' | 'unavailable' | 'deleted';

export function canJumpToLinkedSession(
  meta: Pick<SessionMeta, 'id' | 'sidechat' | 'raceId' | 'derivedKind'> | undefined,
): boolean {
  if (!meta) return false;
  if (meta.raceId) return true;
  return !isSessionHiddenFromLinkCatalog(meta);
}

export function getLinkedSessionJumpState(
  meta: Pick<SessionMeta, 'id' | 'sidechat' | 'raceId' | 'derivedKind'> | undefined,
): LinkedSessionJumpState {
  if (!meta) return 'deleted';
  return canJumpToLinkedSession(meta) ? 'jumpable' : 'unavailable';
}

/** 跨对话跳转至目标/来源会话：兼容赛马角色会话与已归档会话，并关闭遮挡浮层。 */
export function openLinkedSessionTarget(targetSessionId: string): boolean {
  const store = useChatStore.getState();
  const meta = store.sessions.find((m) => m.id === targetSessionId);
  if (!canJumpToLinkedSession(meta)) return false;

  store.closeNavigationOverlays?.();
  if (store.dashboardOpen) {
    useChatStore.setState({ dashboardOpen: false });
  }

  if (meta!.raceId) {
    const race = useRaceStore.getState().races[meta!.raceId];
    if (race) {
      if (race.parentSessionId) {
        store.selectSession(race.parentSessionId, { restoreRace: false });
        if (!store.sessions.find((m) => m.id === race.parentSessionId)?.archived) {
          store.requestSidebarReveal?.(race.parentSessionId);
        }
      }
      useRaceStore.getState().openRace(meta!.raceId);
      return true;
    }
    // 赛马快照缺失时兜底进角色会话本体但不 reveal 侧栏，并与通知跳转保持一致记 warn。
    rlog.warn('chat', 'sessionLink: race snapshot missing, fallback to session', {
      targetSessionId,
      raceId: meta!.raceId,
    });
    store.selectSession(targetSessionId, { restoreRace: false });
    return true;
  }

  store.selectSession(targetSessionId, { restoreRace: false });
  if (!meta!.archived) {
    store.requestSidebarReveal?.(targetSessionId);
  }
  return true;
}
