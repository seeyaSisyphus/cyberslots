/**
 * browserActivityNavigate — 顶栏控制卡与浏览器活动中心的会话跳转路由。
 *
 * 与纯视图模型 `browserActivityModel` 隔离，避免纯展示组件间接引入全局 store。
 */

import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import { SIDE_PREFIX } from '../RightDock';

export interface NavigateSessionResult {
  opened: boolean;
  mode: 'chat' | 'race' | 'sidechat';
  activeSessionId?: string;
}

async function ensureUnarchived(sessionId: string): Promise<boolean> {
  try {
    await useChatStore.getState().archiveSession(sessionId, false);
  } catch {
    return false;
  }
  const latest = useChatStore.getState().sessions.find((s) => s.id === sessionId);
  return Boolean(latest && !latest.archived);
}

/**
 * 从控制面板切回指定对话（所有校验与异步解档均先于 UI 清理，fail-closed 不破坏当前视图）：
 * - 未知或隐藏会话（如不进入渲染列表的 xagent 子代理）/ 缺失宿主或赛马快照 → 返回 `{ opened: false }` 且零 UI 副作用；
 * - 赛马角色子会话 → 若宿主已归档则先异步解档，随后切回宿主对话并打开赛马全屏视图；
 * - sidechat 分支 → 若父会话已归档则先异步解档，补齐 `sidechats[parentId]` 映射并水合分支，
 *   再切回父会话并在右侧面板打开 `side:<id>`；
 * - 普通对话 → 若已归档则先异步解档，随后切过去并高亮定位。
 */
export async function navigateToBrowserSession(targetId: string): Promise<NavigateSessionResult> {
  const initialStore = useChatStore.getState();
  const initialMeta = initialStore.sessions.find((s) => s.id === targetId);
  if (!initialMeta) return { opened: false, mode: 'chat' };

  if (initialMeta.raceId) {
    const race = useRaceStore.getState().races[initialMeta.raceId];
    const parentId = race?.parentSessionId;
    const parentMeta = parentId
      ? initialStore.sessions.find((s) => s.id === parentId)
      : undefined;
    if (!race || !parentId || !parentMeta) {
      return { opened: false, mode: 'race' };
    }
    if (parentMeta.archived) {
      if (!(await ensureUnarchived(parentMeta.id))) {
        return { opened: false, mode: 'race' };
      }
      if (!useRaceStore.getState().races[initialMeta.raceId]) {
        return { opened: false, mode: 'race' };
      }
    }
    const store = useChatStore.getState();
    store.closeNavigationOverlays();
    if (store.dashboardOpen) useChatStore.setState({ dashboardOpen: false });
    store.selectSession(parentMeta.id, { restoreRace: false });
    store.requestSidebarReveal(parentMeta.id);
    useRaceStore.getState().openRace(initialMeta.raceId);
    return { opened: true, mode: 'race', activeSessionId: parentMeta.id };
  }

  if (initialMeta.sidechat) {
    const parentId = initialMeta.parentId;
    const parentMeta = parentId
      ? initialStore.sessions.find((s) => s.id === parentId)
      : undefined;
    if (!parentId || !parentMeta) {
      return { opened: false, mode: 'sidechat' };
    }
    if (parentMeta.archived) {
      if (!(await ensureUnarchived(parentMeta.id))) {
        return { opened: false, mode: 'sidechat' };
      }
      if (!useChatStore.getState().sessions.some((s) => s.id === targetId)) {
        return { opened: false, mode: 'sidechat' };
      }
    }
    const store = useChatStore.getState();
    store.closeNavigationOverlays();
    if (store.dashboardOpen) useChatStore.setState({ dashboardOpen: false });
    if (useRaceStore.getState().activeRaceId) useRaceStore.getState().closeRace();
    store.selectSession(parentMeta.id, { restoreRace: false });
    store.requestSidebarReveal(parentMeta.id);
    useChatStore.setState((s) => {
      const existing = s.sidechats?.[parentMeta.id] ?? [];
      if (existing.includes(targetId)) return s;
      return {
        sidechats: {
          ...s.sidechats,
          [parentMeta.id]: [...existing, targetId],
        },
      };
    });
    if (
      typeof store.hydrateSession === 'function' &&
      !useChatStore.getState().ui?.[targetId]?.hydrated
    ) {
      store.hydrateSession(targetId);
    }
    store.setRightPanel(parentMeta.id, {
      activeTab: `${SIDE_PREFIX}${targetId}`,
      open: true,
    });
    return { opened: true, mode: 'sidechat', activeSessionId: parentMeta.id };
  }

  if (initialMeta.archived && !(await ensureUnarchived(targetId))) {
    return { opened: false, mode: 'chat' };
  }

  const store = useChatStore.getState();
  store.closeNavigationOverlays();
  if (store.dashboardOpen) useChatStore.setState({ dashboardOpen: false });
  if (useRaceStore.getState().activeRaceId) useRaceStore.getState().closeRace();
  store.selectSession(targetId, { restoreRace: false });
  store.requestSidebarReveal(targetId);
  return { opened: true, mode: 'chat', activeSessionId: targetId };
}
