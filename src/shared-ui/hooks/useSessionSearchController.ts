/**
 * useSessionSearchController — 跨端会话两段式检索共享无头控制器。
 *
 * 统一桌面 `GlobalSearchDialog` / `ArchivedView` 与手机 `SearchSheet` 的：
 *  - 输入值（`query`）与已提交搜索词（`committedQuery`）分离、脏态（`stale`）判定
 *  - 打字零请求、回车按 `searchEnterIntent` 提交、`reqSeqRef` 作废在途陈旧响应
 *  - 清空输入立即复位状态并作废在途请求
 *  - `filterMode`（`all | titles | messages`）切换/Tab 循环与命中统计/按会话聚合
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { isStaleSearch, searchEnterIntent } from '@shared/searchIntent';

export type SessionSearchFilterMode = 'all' | 'titles' | 'messages';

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

/** 按会话聚合搜索命中并同步计算 `all / titles / messages` 计数。 */
export function aggregateSessionHits<THit extends SessionSearchHitLike>(
  rawHits: readonly THit[],
  filterMode: SessionSearchFilterMode,
  options: AggregateSessionHitsOptions = {},
): {
  readonly groups: AggregatedSessionHits<THit>[];
  readonly bySession: ReadonlyMap<string, AggregatedSessionHits<THit>>;
  readonly counts: SessionSearchCounts;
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

  return {
    groups,
    bySession,
    counts: { all: titles + messages, titles, messages },
  };
}

export interface RunSessionSearchOptions {
  readonly keepOnError?: boolean;
}

export interface UseSessionSearchControllerOptions<THit extends SessionSearchHitLike> {
  readonly executeSearch: (query: string) => Promise<readonly THit[]>;
  readonly initialQuery?: string;
  readonly initialCommittedQuery?: string;
  readonly initialFilterMode?: SessionSearchFilterMode;
  readonly initialRawHits?: readonly THit[];
  readonly scopeSessionIds?: ReadonlySet<string>;
  readonly filterHitsByMode?: boolean;
  readonly onQueryChange?: (query: string) => void;
  readonly onClearCommitted?: () => void;
  readonly onCommitSubmit?: () => void;
}

export function useSessionSearchController<THit extends SessionSearchHitLike>({
  executeSearch,
  initialQuery = '',
  initialCommittedQuery = '',
  initialFilterMode = 'all',
  initialRawHits = [],
  scopeSessionIds,
  filterHitsByMode = false,
  onQueryChange,
  onClearCommitted,
  onCommitSubmit,
}: UseSessionSearchControllerOptions<THit>) {
  const [query, setQuery] = useState(initialQuery);
  const [committedQuery, setCommittedQuery] = useState(initialCommittedQuery);
  const [filterMode, setFilterMode] = useState<SessionSearchFilterMode>(initialFilterMode);
  const [rawHits, setRawHits] = useState<readonly THit[]>(initialRawHits);
  const [searching, setSearching] = useState(false);

  const reqSeqRef = useRef(0);
  const aliveRef = useRef(true);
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

  const invalidate = useCallback((): void => {
    reqSeqRef.current += 1;
  }, []);

  const runSearch = useCallback(
    (text: string, options?: RunSessionSearchOptions): void => {
      const q = text.trim();
      if (!q) {
        reqSeqRef.current += 1;
        setRawHits([]);
        setSearching(false);
        return;
      }
      setSearching(true);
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
          if (aliveRef.current && seq === reqSeqRef.current) setSearching(false);
        });
    },
    [],
  );

  const handleInputChange = useCallback((val: string): void => {
    setQuery(val);
    onQueryChangeRef.current?.(val);
    if (!val.trim()) {
      reqSeqRef.current += 1;
      setCommittedQuery('');
      setRawHits([]);
      setSearching(false);
      onClearCommittedRef.current?.();
    }
  }, []);

  const submitSearch = useCallback((): boolean => {
    if (searchEnterIntent(query, committedQuery) !== 'run') return false;
    const trimmed = query.trim();
    setCommittedQuery(trimmed);
    onCommitSubmitRef.current?.();
    runSearch(trimmed);
    return true;
  }, [query, committedQuery, runSearch]);

  const clearSearch = useCallback((options?: { readonly resetFilterMode?: boolean }): void => {
    reqSeqRef.current += 1;
    setQuery('');
    setCommittedQuery('');
    setRawHits([]);
    setSearching(false);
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

  return {
    query,
    committedQuery,
    filterMode,
    setFilterMode,
    cycleFilterMode,
    rawHits,
    searching,
    stale,
    groups: aggregated.groups,
    bySession: aggregated.bySession,
    counts: aggregated.counts,
    invalidate,
    runSearch,
    handleInputChange,
    submitSearch,
    clearSearch,
  };
}
