/**
 * 搜索返场（结果 → 对话 → 原结果）的纯内存快照与范围对账。
 * 快照只由对应端 store 持有；不进 URL、不持久化，也不保留悬挂的搜索弹层。
 */
export type SearchSurface = 'mobile-home' | 'mobile-archive' | 'desktop-global';
export type SearchFilterMode = 'all' | 'titles' | 'messages';

export interface SearchReturnSnapshot<Hit extends { sessionId: string } = { sessionId: string }> {
  surface: SearchSurface;
  originSessionId: string;
  /** 移动端搜索抽屉压入的历史帧标识；桌面不使用。 */
  entryKey?: string;
  query: string;
  committedQuery: string;
  rawHits: Hit[];
  filterMode: SearchFilterMode;
  collapsedGroups: string[];
  scrollTop: number;
}

export function canRestoreSearch(
  snapshot: SearchReturnSnapshot | null,
  surface: SearchSurface,
  originSessionId?: string,
): snapshot is SearchReturnSnapshot {
  return !!snapshot && snapshot.surface === surface && snapshot.committedQuery.trim().length > 0
    && (originSessionId === undefined || snapshot.originSessionId === originSessionId);
}

export function canRestoreMobileSearch(
  snapshot: SearchReturnSnapshot | null,
  originSessionId: string,
): boolean {
  return !!snapshot && (snapshot.surface === 'mobile-home' || snapshot.surface === 'mobile-archive')
    && snapshot.committedQuery.trim().length > 0 && snapshot.originSessionId === originSessionId;
}

export function canAdoptMobileSearch(
  snapshot: SearchReturnSnapshot | null,
  surface: 'mobile-home' | 'mobile-archive',
  state: unknown,
): boolean {
  return canRestoreSearch(snapshot, surface) && !!snapshot.entryKey && !!state && typeof state === 'object'
    && (state as Record<string, unknown>).modal === 'mobile-search'
    && (state as Record<string, unknown>).entryKey === snapshot.entryKey;
}

export function rebaseSearchReturn<T extends { sessionId: string }>(
  snapshot: SearchReturnSnapshot<T> | null,
  previousSessionId: string,
  nextSessionId: string,
): SearchReturnSnapshot<T> | null {
  return snapshot?.originSessionId === previousSessionId ? { ...snapshot, originSessionId: nextSessionId } : snapshot;
}

export function pruneSearchHitsByScope<T extends { sessionId: string }>(
  hits: readonly T[],
  sessionIds: ReadonlySet<string>,
): T[] {
  return hits.filter((hit) => sessionIds.has(hit.sessionId));
}
