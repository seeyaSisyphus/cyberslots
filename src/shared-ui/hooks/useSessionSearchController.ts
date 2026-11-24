/**
 * useSessionSearchController — 跨端会话两段式检索共享无头控制器。
 *
 * 统一桌面 `GlobalSearchDialog` / `ArchivedView` 与手机 `SearchSheet` 的：
 *  - 输入值（`query`）与已提交搜索词（`committedQuery`）分离、脏态（`stale`）判定
 *  - 打字零请求、回车按 `searchEnterIntent` 提交、`reqSeqRef` 作废在途陈旧响应
 *  - 清空输入立即复位状态并作废在途请求
 *  - `filterMode`（`all | titles | messages`）切换/Tab 循环与命中统计/按会话聚合
 *  - `phase`（`idle | loading | empty | results`）、静默对账（`quietRefreshing`）与分组折叠态
 */

import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';

import { isStaleSearch, searchEnterIntent } from '@shared/searchIntent';
import {
  resolveSearchPanelPhase,
  resolveVisibleMatchesCount,
  type SearchFilterMode,
  type SearchPanelPhase,
} from '@shared/searchModel';

export type SessionSearchFilterMode = SearchFilterMode;
export type { SearchPanelPhase };

export interface SessionSearchHitLike {
  readonly sessionId: string;
  readonly kind: 'title' | 'content';
}

export interface AggregatedSessionHits<THit extends SessionSearchHitLike> {
  readonly sessionId: string;
  readonly titleHit?: THit;
  readonly contentHits: THit[];
  readonly totalMatches: number;
}

export interface SessionSearchCounts {
  readonly all: number;
  readonly titles: number;
  readonly messages: number;
}

export interface AggregateSessionHitsOptions {
  readonly scopeSessionIds?: ReadonlySet<string>;
  readonly filterHitsByMode?: boolean;
}

/** 按会话聚合搜索命中并同步计算 `all / titles / messages` 计数与可见命中数。 */
export function aggregateSessionHits<THit extends SessionSearchHitLike>(
  rawHits: readonly THit[],
  filterMode: SessionSearchFilterMode,
  options: AggregateSessionHitsOptions = {},
): {
  readonly groups: AggregatedSessionHits<THit>[];
  readonly bySession: ReadonlyMap<string, AggregatedSessionHits<THit>>;
  readonly counts: SessionSearchCounts;
  readonly visibleMatchesCount: number;
} {
  const { scopeSessionIds, filterHitsByMode = false } = options;
  const allGroups = new Map<
    string,
    {
      sessionId: string;
      titleHit?: THit;
      contentHits: THit[];
      totalMatches: number;
    }
  >();
  let titles = 0;
  let messages = 0;

  for (const hit of rawHits) {
    if (scopeSessionIds && !scopeSessionIds.has(hit.sessionId)) continue;
    if (hit.kind === 'title') titles += 1;
    else messages += 1;

    if (filterHitsByMode) {
      if (filterMode === 'titles' && hit.kind !== 'title') continue;
      if (filterMode === 'messages' && hit.kind !== 'content') continue;
    }

    let g = allGroups.get(hit.sessionId);
    if (!g) {
      g = { sessionId: hit.sessionId, contentHits: [], totalMatches: 0 };
      allGroups.set(hit.sessionId, g);
    }
    g.totalMatches += 1;
    if (hit.kind === 'title') g.titleHit = hit;
    else g.contentHits.push(hit);
  }

  const groups: AggregatedSessionHits<THit>[] = [];
  const bySession = new Map<string, AggregatedSessionHits<THit>>();
  for (const g of allGroups.values()) {
    if (!filterHitsByMode) {
      if (filterMode === 'titles' && !g.titleHit) continue;
      if (filterMode === 'messages' && g.contentHits.length === 0) continue;
    }
    groups.push(g);
    bySession.set(g.sessionId, g);
  }

  const counts: SessionSearchCounts = { all: titles + messages, titles, messages };
  return {
    groups,
    bySession,
    counts,
    visibleMatchesCount: resolveVisibleMatchesCount(counts, filterMode),
  };
}

export interface RunSessionSearchOptions {
  readonly keepOnError?: boolean;
  /** 后台静默对账：不触发 `phase === 'loading'` 遮罩，保留当前已展示结果。 */
  readonly quiet?: boolean;
}

export interface UseSessionSearchControllerOptions<THit extends SessionSearchHitLike> {
  readonly executeSearch: (query: string) => Promise<readonly THit[]>;
  readonly initialQuery?: string;
  readonly initialCommittedQuery?: string;
  readonly initialFilterMode?: SessionSearchFilterMode;
  readonly initialRawHits?: readonly THit[];
  readonly initialCollapsedGroups?: Iterable<string>;
  readonly scopeSessionIds?: ReadonlySet<string>;
  readonly filterHitsByMode?: boolean;
  readonly onQueryChange?: (query: string) => void;
  readonly onClearCommitted?: () => void;
  readonly onCommitSubmit?: () => void;
}

export interface UseSessionSearchControllerResult<THit extends SessionSearchHitLike> {
  readonly query: string;
  readonly committedQuery: string;
  readonly filterMode: SessionSearchFilterMode;
  readonly setFilterMode: Dispatch<SetStateAction<SessionSearchFilterMode>>;
  readonly cycleFilterMode: () => void;
  readonly rawHits: readonly THit[];
  readonly searching: boolean;
  readonly quietRefreshing: boolean;
  readonly stale: boolean;
  readonly phase: SearchPanelPhase;
  readonly groups: AggregatedSessionHits<THit>[];
  readonly bySession: ReadonlyMap<string, AggregatedSessionHits<THit>>;
  readonly counts: SessionSearchCounts;
  readonly visibleMatchesCount: number;
  readonly collapsedGroups: ReadonlySet<string>;
  readonly toggleGroupCollapsed: (sessionId: string) => void;
  readonly setCollapsedGroups: Dispatch<SetStateAction<ReadonlySet<string>>>;
  readonly clearCollapsedGroups: () => void;
  readonly invalidate: () => void;
  readonly runSearch: (text: string, options?: RunSessionSearchOptions) => void;
  readonly handleInputChange: (val: string) => void;
  readonly submitSearch: () => boolean;
  readonly clearSearch: (options?: { readonly resetFilterMode?: boolean }) => void;
}

export function useSessionSearchController<THit extends SessionSearchHitLike>({
  executeSearch,
  initialQuery = '',
  initialCommittedQuery = '',
  initialFilterMode = 'all',
  initialRawHits = [],
  initialCollapsedGroups,
  scopeSessionIds,
  filterHitsByMode = false,
  onQueryChange,
  onClearCommitted,
  onCommitSubmit,
}: UseSessionSearchControllerOptions<THit>): UseSessionSearchControllerResult<THit> {
  const [query, setQuery] = useState(initialQuery);
  const [committedQuery, setCommittedQuery] = useState(initialCommittedQuery);
  const [filterMode, setFilterMode] = useState<SessionSearchFilterMode>(initialFilterMode);
  const [rawHits, setRawHits] = useState<readonly THit[]>(initialRawHits);
  const [searching, setSearching] = useState(false);
  const [quietRefreshing, setQuietRefreshing] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(
    () => new Set(initialCollapsedGroups),
  );

  const reqSeqRef = useRef(0);
  const aliveRef = useRef(true);
  const prevCommittedTrimmedRef = useRef(initialCommittedQuery.trim());
  const executeSearchRef = useRef(executeSearch);
  executeSearchRef.current = executeSearch;
  const onQueryChangeRef = useRef(onQueryChange);
  onQueryChangeRef.current = onQueryChange;
  const onClearCommittedRef = useRef(onClearCommitted);
  onClearCommittedRef.current = onClearCommitted;
  const onCommitSubmitRef = useRef(onCommitSubmit);
  onCommitSubmitRef.current = onCommitSubmit;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      reqSeqRef.current += 1;
    };
  }, []);

  // 已提交搜索词变化时清空折叠态（仅对比 trim 后词，保留挂载期 initialCollapsedGroups）
  useEffect(() => {
    const trimmed = committedQuery.trim();
    if (trimmed !== prevCommittedTrimmedRef.current) {
      prevCommittedTrimmedRef.current = trimmed;
      setCollapsedGroups(new Set());
    }
  }, [committedQuery]);

  const invalidate = useCallback((): void => {
    reqSeqRef.current += 1;
  }, []);

  const clearCollapsedGroups = useCallback((): void => {
    setCollapsedGroups(new Set());
  }, []);

  const toggleGroupCollapsed = useCallback((sessionId: string): void => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  }, []);

  const runSearch = useCallback(
    (text: string, options?: RunSessionSearchOptions): void => {
      const q = text.trim();
      if (!q) {
        reqSeqRef.current += 1;
        setRawHits([]);
        setSearching(false);
        setQuietRefreshing(false);
        return;
      }
      setSearching(true);
      setQuietRefreshing(Boolean(options?.quiet));
      const seq = ++reqSeqRef.current;
      void executeSearchRef
        .current(q)
        .then((hits) => {
          if (!aliveRef.current || seq !== reqSeqRef.current) return;
          setRawHits(hits);
        })
        .catch(() => {
          if (!aliveRef.current || seq !== reqSeqRef.current) return;
          if (!options?.keepOnError) setRawHits([]);
        })
        .finally(() => {
          if (aliveRef.current && seq === reqSeqRef.current) {
            setSearching(false);
            setQuietRefreshing(false);
          }
        });
    },
    [],
  );

  const handleInputChange = useCallback((val: string): void => {
    setQuery(val);
    onQueryChangeRef.current?.(val);
    if (!val.trim()) {
      reqSeqRef.current += 1;
      prevCommittedTrimmedRef.current = '';
      setCommittedQuery('');
      setRawHits([]);
      setSearching(false);
      setQuietRefreshing(false);
      setCollapsedGroups(new Set());
      onClearCommittedRef.current?.();
    }
  }, []);

  const submitSearch = useCallback((): boolean => {
    if (searchEnterIntent(query, committedQuery) !== 'run') return false;
    const trimmed = query.trim();
    prevCommittedTrimmedRef.current = trimmed;
    setCommittedQuery(trimmed);
    setCollapsedGroups(new Set());
    onCommitSubmitRef.current?.();
    runSearch(trimmed, { quiet: false });
    return true;
  }, [query, committedQuery, runSearch]);

  const clearSearch = useCallback((options?: { readonly resetFilterMode?: boolean }): void => {
    reqSeqRef.current += 1;
    prevCommittedTrimmedRef.current = '';
    setQuery('');
    setCommittedQuery('');
    setRawHits([]);
    setSearching(false);
    setQuietRefreshing(false);
    setCollapsedGroups(new Set());
    if (options?.resetFilterMode) setFilterMode('all');
    onQueryChangeRef.current?.('');
    onClearCommittedRef.current?.();
  }, []);

  const cycleFilterMode = useCallback((): void => {
    setFilterMode((curr) => (curr === 'all' ? 'titles' : curr === 'titles' ? 'messages' : 'all'));
  }, []);

  const stale = isStaleSearch(query, committedQuery);

  const aggregated = useMemo(
    () =>
      aggregateSessionHits(rawHits, filterMode, {
        scopeSessionIds,
        filterHitsByMode,
      }),
    [rawHits, filterMode, scopeSessionIds, filterHitsByMode],
  );

  const phase = resolveSearchPanelPhase({
    committedQuery,
    searching,
    hasResults: aggregated.groups.length > 0,
    quietRefresh: quietRefreshing,
  });

  return {
    query,
    committedQuery,
    filterMode,
    setFilterMode,
    cycleFilterMode,
    rawHits,
    searching,
    quietRefreshing,
    stale,
    phase,
    groups: aggregated.groups,
    bySession: aggregated.bySession,
    counts: aggregated.counts,
    visibleMatchesCount: aggregated.visibleMatchesCount,
    collapsedGroups,
    toggleGroupCollapsed,
    setCollapsedGroups,
    clearCollapsedGroups,
    invalidate,
    runSearch,
    handleInputChange,
    submitSearch,
    clearSearch,
  };
}
