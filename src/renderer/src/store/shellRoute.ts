import type { CronTask, EngineId } from '@shared/types';

/** 定时任务壳层视图的打开作用域。 */
export type CronShellScope =
  | { mode: 'all' }
  | { mode: 'list'; sessionId: string }
  | { mode: 'attach'; sessionId: string }
  | { mode: 'edit'; task: CronTask };

/** 覆盖在 <main> 之上的互斥全窗壳层视图（关闭时无损显露底层 MainSurface）。 */
export type ShellView =
  | {
      kind: 'settings';
      focusEngine?: EngineId | null;
      focusCategory?: string | null;
    }
  | { kind: 'usage' }
  | { kind: 'archived' }
  | {
      kind: 'cron';
      scope: CronShellScope;
    };

export type ShellViewKind = ShellView['kind'];

/** 无活动会话且不在赛马页时，<main> 的兜底落地视图。 */
export type HomeView = 'dashboard' | 'new-session';

/** <main> 内部当前生效的主视图（与 App.tsx 渲染优先级唯一同源）。 */
export type MainSurface =
  | { kind: 'race'; raceId: string; hostSessionId: string | null }
  | { kind: 'chat'; sessionId: string }
  | { kind: 'dashboard' }
  | { kind: 'new-session' };

/** 顶层派生路由（DockedWebViewController、快捷键与投影器的白名单真源）。 */
export type EffectiveRoute =
  | { kind: 'shell'; view: ShellView; under: MainSurface }
  | MainSurface;

export interface ShellRouteSlice {
  activeSessionId: string | null;
  homeView: HomeView;
  shellView: ShellView | null;
  sidebarSearchOpen: boolean;
}

/** 构造默认壳层视图对象。 */
export function makeShellView(kind: ShellViewKind): ShellView {
  if (kind === 'settings') return { kind: 'settings', focusEngine: null, focusCategory: null };
  if (kind === 'cron') return { kind: 'cron', scope: { mode: 'all' } };
  return { kind };
}

/** 计算 <main> 当前主视图优先级：race > chat > homeView。 */
export function resolveMainSurface(
  chat: Pick<ShellRouteSlice, 'activeSessionId' | 'homeView'>,
  activeRaceId: string | null,
): MainSurface {
  if (activeRaceId) return { kind: 'race', raceId: activeRaceId, hostSessionId: chat.activeSessionId };
  if (chat.activeSessionId) return { kind: 'chat', sessionId: chat.activeSessionId };
  return chat.homeView === 'dashboard' ? { kind: 'dashboard' } : { kind: 'new-session' };
}

/** 计算完整顶层路由：若存在 shellView 则压在 MainSurface 之上。 */
export function resolveEffectiveRoute(
  chat: Pick<ShellRouteSlice, 'activeSessionId' | 'homeView' | 'shellView'>,
  activeRaceId: string | null,
): EffectiveRoute {
  const under = resolveMainSurface(chat, activeRaceId);
  return chat.shellView ? { kind: 'shell', view: chat.shellView, under } : under;
}

/** 白名单判据：停靠原生 WebContentsView 仅在顶层路由恰好为 chat(sessionId) 时允许显示。 */
export function resolveActiveChatSessionId(
  chat: Pick<ShellRouteSlice, 'activeSessionId' | 'homeView' | 'shellView'>,
  activeRaceId: string | null,
): string | null {
  const route = resolveEffectiveRoute(chat, activeRaceId);
  return route.kind === 'chat' ? route.sessionId : null;
}

/** 纯选择器：任意壳层视图（settings / usage / archived / cron）是否打开。 */
export const selectIsShellViewOpen = (s: Pick<ShellRouteSlice, 'shellView'>): boolean =>
  s.shellView !== null;

/** 纯选择器：任意壳层视图或全局搜索框是否打开。 */
export const selectWindowOverlayOpen = (s: Pick<ShellRouteSlice, 'shellView' | 'sidebarSearchOpen'>): boolean =>
  s.shellView !== null || s.sidebarSearchOpen;

/** 纯选择器：当前 <main> 是否处于总控台（Mission Control）。 */
export const selectIsDashboardActive = (s: Pick<ShellRouteSlice, 'activeSessionId' | 'homeView'>): boolean =>
  s.activeSessionId === null && s.homeView === 'dashboard';

/** 纯选择器：当前打开的壳层视图类别。 */
export const selectShellViewKind = (s: Pick<ShellRouteSlice, 'shellView'>): ShellViewKind | null =>
  s.shellView?.kind ?? null;
