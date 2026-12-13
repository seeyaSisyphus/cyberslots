/**
 * webAgentGroupScope — 内置浏览器 Agent 桥的宿主组映射与创建者页签隔离纯叶子模块。
 *
 * 将跨会话（如 XAgent 子代理）共享父会话 `WebGroup` 时的组定位、按创建者隔离的
 * `agent` 页签过滤及关闭授权抽离出 `webAgentBridgeHost.ts`，保证热文件体量与零耦合。
 */
import type { WebTabOwner } from '../../shared/webBrowser';
import type { WebGroup, WebTab } from './webBrowserTypes';

export type AgentSessionGroupResolver = (
  sessionId: string,
) => { groupSessionId: string; root?: string } | undefined;

export function resolveAgentGroupSessionId(
  resolver: AgentSessionGroupResolver | null,
  sessionId: string,
): string {
  const mapped = resolver?.(sessionId)?.groupSessionId?.trim();
  return mapped || sessionId;
}

export function resolveAgentGroupTarget(
  resolver: AgentSessionGroupResolver | null,
  sessionId: string,
  fallbackRoot = '',
): { groupSessionId: string; root: string } {
  const resolved = resolver?.(sessionId);
  const groupSessionId = resolved?.groupSessionId?.trim() || sessionId;
  const root =
    groupSessionId !== sessionId && resolved?.root !== undefined
      ? resolved.root
      : fallbackRoot;
  return { groupSessionId, root };
}

export function tabOwnerSessionId(
  g: Pick<WebGroup, 'sessionId'>,
  tab: Pick<WebTab, 'sessionId'>,
): string {
  return tab.sessionId || g.sessionId;
}

export function canCallerAccessTab(
  g: Pick<WebGroup, 'sessionId'>,
  tab: Pick<WebTab, 'owner' | 'sessionId'>,
  callerSessionId: string,
): boolean {
  return tab.owner === 'user' || tabOwnerSessionId(g, tab) === callerSessionId;
}

export function filterAgentLiveTabs<
  T extends { sessionId: string; owner: WebTabOwner; ownerSessionId?: string },
>(targets: readonly T[], groupSessionId: string, callerSessionId: string): T[] {
  return targets.filter(
    (t) =>
      t.sessionId === groupSessionId &&
      (t.owner === 'user' || (t.ownerSessionId ?? t.sessionId) === callerSessionId),
  );
}

export function buildFrozenAgentTabTargets(
  g: WebGroup | undefined,
  seenTabs: ReadonlySet<string>,
  callerSessionId: string,
): Array<{
  targetId: string;
  sessionId: string;
  webContentsId: number;
  url: string;
  lastValidUrl?: string;
  title: string;
  tabId: string;
  epoch: number;
  owner: WebTabOwner;
  active: boolean;
  visible: boolean;
  frozen: true;
  ready: false;
}> {
  if (!g) return [];
  return g.tabs
    .filter(
      (tab) =>
        tab.frozen &&
        !seenTabs.has(tab.id) &&
        canCallerAccessTab(g, tab, callerSessionId),
    )
    .map((tab) => ({
      targetId: tab.mainFrameId || `frozen:${tab.id}`,
      sessionId: g.sessionId,
      webContentsId: 0,
      url: tab.url,
      lastValidUrl: tab.lastValidUrl,
      title: tab.title,
      tabId: tab.id,
      epoch: g.epoch,
      owner: tab.owner,
      active: tab.id === g.activeTabId,
      visible: false,
      frozen: true as const,
      ready: false as const,
    }));
}

export function canCallerCloseAgentTab(
  g: WebGroup | undefined,
  tab: WebTab | undefined,
  callerSessionId: string,
): boolean {
  return Boolean(
    g && tab && tab.owner === 'agent' && tabOwnerSessionId(g, tab) === callerSessionId,
  );
}

export function selectClosableAgentTabs(
  g: WebGroup,
  callerSessionId: string,
  preserveTabIds?: ReadonlySet<string>,
): WebTab[] {
  return g.tabs.filter(
    (t) =>
      t.owner === 'agent' &&
      tabOwnerSessionId(g, t) === callerSessionId &&
      !preserveTabIds?.has(t.id),
  );
}

export function buildAgentTabLogFields(
  groupSessionId: string,
  callerSessionId: string,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    sessionId: groupSessionId,
    ...(groupSessionId !== callerSessionId ? { ownerSessionId: callerSessionId } : {}),
    ...extra,
  };
}
