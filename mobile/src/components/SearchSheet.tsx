/**
 * SearchSheet — 移动端沉浸式全局搜索抽屉。
 *
 * 遵循移动端设计规范：
 * 1. 无硬线、无生硬嵌套框一体化设计：以自然留白、通透底衬（bg-bg-panel/90 + backdrop-blur）过渡；
 * 2. 跨会话全文检索：直连桌面端 RPC session.search，未连接或离线时自动降级到本地会话标题过滤；
 * 3. 智能会话聚合：按 Session 归集多条匹配，消除同一个会话重复刷屏；
 * 4. 身份角色与关键词微光高亮：区分提问（User）与回复（AI），宽幅两行舒展预览；
 * 5. 回车提交制：打字零请求，仅 Enter 提交一次检索（searchIntent 单一真源判定）；
 *    输入框视觉值与已提交搜索词分离，结果一律由已提交词驱动，输入未提交的新词时结果区微暗并提示；
 * 6. 全流程无缝键盘与手势支持：软键盘自动避让，返回键（useBackIntercept）安全收起，轻量触觉反馈。
 */

import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Clock,
  CornerDownLeft,
  FolderGit2,
  MessageSquare,
  Search,
  X,
} from 'lucide-react';

import type { SearchHit, SessionSummary } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { mergeMobileXAgentSignals, useMobileXAgentStore } from '../store/xagentRemoteActions';
import { timeAgo } from '@shared/format';
import { useT, useI18nStore } from '../i18n';
import { haptics } from '../services/haptics';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { Sheet } from './Sheet';
import { EngineIcon } from './EngineIcon';
import { BrandSpinner } from './BrandSpinner';
import { computeFamilyTimestamps, withDerivedFamilyNodes } from '@shared/sessionFamily';
import { mergeSessionUniverse, raceFamilyUniverse } from './sessionTree';
import { raceHostSignals } from './RaceStatusPill';
import { baseName as pathBaseName } from '@shared/format';
import { useSessionSearchController } from '@shared-ui/hooks/useSessionSearchController';
import { canAdoptMobileSearch } from '@shared/searchReturn';
import { useSearchReturnStore } from '../services/searchReturn';
import { SearchFilterTabs } from './SearchFilterTabs';
import { SearchHitList } from './SearchHitList';
import { SearchSessionCard } from './SearchSessionCard';

/** 水合竞态兜底：数组字段缺失时返回稳定引用，避免 useSyncExternalStore 无限重渲染。 */
const EMPTY_ARR: never[] = [];

export function SearchSheet({
  open,
  onClose,
  onSelectSession,
  archivedOnly = false,
  renderSession,
  onQueryChange,
}: {
  open: boolean;
  onClose: () => void;
  onSelectSession: (sessionId: string, messageId?: string) => void;
  /** 归档页专用：搜索范围与本地降级/最近列表都使用已归档会话投影。 */
  archivedOnly?: boolean;
  renderSession?: (session: SessionSummary, content: ReactNode) => ReactNode;
  /** 搜索输入变化回调（用于宿主页面同步搜索高亮/小圆点指示）。 */
  onQueryChange?: (query: string) => void;
}) {
  const t = useT();
  const surface = archivedOnly ? 'mobile-archive' : 'mobile-home';
  const store = useSearchReturnStore.getState();
  const pendingReturn = canAdoptMobileSearch(store.snapshot, surface, history.state) ? store.snapshot : null;
  const [initialReturn] = useState(() => pendingReturn);
  const preserveOnCloseRef = useRef(false);
  const [entryKey] = useState(() => initialReturn?.entryKey ?? `mobile-search:${Date.now()}:${Math.random().toString(36).slice(2)}`);
  const historyState = { modal: 'mobile-search', entryKey };
  const visibleSessions = useRemoteStore((s) => (Array.isArray(s.sessions) ? s.sessions : (EMPTY_ARR as never)));
  const archivedSessions = useRemoteStore((s) => (Array.isArray(s.archivedSessions) ? s.archivedSessions : (EMPTY_ARR as never)));
  const sessions = archivedOnly ? archivedSessions : visibleSessions;
  const connState = useRemoteStore((s) => s.connState);
  const raceViewModels = useRemoteStore((s) => s.raceViewModels);
  const races = useMemo(() => Object.values(raceViewModels ?? {}), [raceViewModels]);
  const digests = useRemoteStore((s) => s.digests);
  const xagentLiveSignals = useMobileXAgentStore((s) => s.parentSignals);

  // 会话字典与搜索作用域（随可见/归档范围变化自动裁剪已消失会话）
  const { sessionMap, scopeSessionIds } = useMemo(() => {
    const map = new Map<string, SessionSummary>();
    const ids = new Set<string>();
    for (const s of sessions) {
      map.set(s.id, s);
      ids.add(s.id);
    }
    return { sessionMap: map, scopeSessionIds: ids };
  }, [sessions]);

  const executeSearch = useCallback(
    async (q: string): Promise<SearchHit[]> => {
      try {
        if (connState === 'ready') {
          // 在线状态：RPC 请求桌面端全量跨会话全文检索
          const hits = await client.call<SearchHit[]>(
            'session.search',
            archivedOnly ? { query: q, limit: 100, sessionIds: sessions.map((s) => s.id) } : { query: q, limit: 50 },
          );
          return hits || [];
        }
        // 离线/连接中降级：仅对本地已缓存的会话标题进行过滤
        return sessions
          .filter((s) => s.title.toLowerCase().includes(q.toLowerCase()))
          .map((s) => ({ sessionId: s.id, kind: 'title', snippet: s.title }));
      } catch {
        // RPC 失败降级到本地匹配
        return sessions
          .filter((s) => s.title.toLowerCase().includes(q.toLowerCase()))
          .map((s) => ({ sessionId: s.id, kind: 'title', snippet: s.title }));
      }
    },
    [connState, sessions, archivedOnly],
  );

  const {
    query,
    committedQuery,
    filterMode,
    setFilterMode,
    rawHits,
    searching,
    stale,
    phase,
    groups,
    counts,
    collapsedGroups,
    toggleGroupCollapsed,
    clearCollapsedGroups,
    invalidate,
    handleInputChange,
    submitSearch,
    clearSearch,
  } = useSessionSearchController<SearchHit>({
    executeSearch,
    initialQuery: initialReturn?.query,
    initialCommittedQuery: initialReturn?.committedQuery,
    initialFilterMode: initialReturn?.filterMode,
    initialRawHits: initialReturn?.rawHits,
    initialCollapsedGroups: initialReturn?.collapsedGroups,
    scopeSessionIds,
    filterHitsByMode: true,
    onQueryChange,
  });

  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const scrollRestoreRef = useRef<number | null>(initialReturn?.scrollTop ?? null);
  const restorePendingRef = useRef(initialReturn);
  const prevOpenRef = useRef(open);
  // 系统返回键拦截：搜索抽屉打开时返回只关搜索；返场接管原帧，不再新增历史。
  useBackIntercept(open, onClose, historyState, restorePendingRef.current !== null);

  useEffect(() => () => {
    if (!preserveOnCloseRef.current) useSearchReturnStore.getState().set(null);
  }, []);
  // 初始返场有词时同步给宿主页
  useEffect(() => {
    if (initialReturn?.query) onQueryChange?.(initialReturn.query);
  }, [initialReturn, onQueryChange]);

  // 展开时清空并自动聚焦
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (open) {
      const restoring = restorePendingRef.current !== null;
      restorePendingRef.current = null;
      if (restoring) useRemoteStore.getState().setActiveSwipeId(null);
      else useSearchReturnStore.getState().set(null);
      if (restoring) return;
      const timer = window.setTimeout(() => inputRef.current?.focus(), 150);
      return () => window.clearTimeout(timer);
    } else if (wasOpen) {
      invalidate(); // 收起时作废在途请求，防止迟到响应写回结果
      if (!preserveOnCloseRef.current) {
        useSearchReturnStore.getState().set(null);
        scrollRestoreRef.current = null;
        clearSearch({ resetFilterMode: true });
        clearCollapsedGroups();
      }
    }
  }, [open, invalidate, clearSearch, clearCollapsedGroups]);

  // 回车提交：输入 trim 后与已提交词不同才发起搜索；相同则按现状处理（当前无选中项语义 → no-op）
  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
    submitSearch();
  };

  useLayoutEffect(() => {
    if (!open || scrollRestoreRef.current === null || groups.length === 0) return;
    const top = scrollRestoreRef.current;
    scrollRestoreRef.current = null;
    if (listRef.current) listRef.current.scrollTop = top;
  }, [open, groups.length]);

  // 最近活跃对话（空搜索态展示）。家族时间戳：分支活动把整棵树浮上来
  //（与 HomePage 默认排序同口径），父级自身时间保持真实。排序期由客户端
  // 基于全量宇宙（展示集 ∪ 归档集）实时推导（内存计算、不落盘）——只传
  // 展示集会在归档中间层处断链，子孙最新活动顶不起根行。
  const familyUniverse = useMemo(
    () => mergeSessionUniverse(visibleSessions, archivedSessions),
    [visibleSessions, archivedSessions],
  );
  const xagentSignals = useMemo(
    () => mergeMobileXAgentSignals(digests, xagentLiveSignals),
    [digests, xagentLiveSignals],
  );
  const recentSessions = useMemo(() => {
    const arr = [...sessions];
    const familyTimes = computeFamilyTimestamps(
      withDerivedFamilyNodes(raceFamilyUniverse(familyUniverse, raceHostSignals(races)), xagentSignals, '__xagent__'),
    );
    const recencyOf = (s: SessionSummary) => familyTimes.get(s.id) ?? s.updatedAt;
    return arr.sort((a, b) => recencyOf(b) - recencyOf(a)).slice(0, 5);
  }, [sessions, familyUniverse, races, xagentSignals]);

  const handlePick = (sessionId: string, messageId?: string): void => {
    haptics.impact('light');
    preserveOnCloseRef.current = committedQuery.trim().length > 0;
    if (preserveOnCloseRef.current) {
      useSearchReturnStore.getState().set({
        surface,
        originSessionId: sessionId,
        entryKey,
        query,
        committedQuery,
        rawHits: [...rawHits],
        filterMode,
        collapsedGroups: [...collapsedGroups],
        scrollTop: listRef.current?.scrollTop ?? 0,
      });
    } else {
      useSearchReturnStore.getState().set(null);
    }
    onSelectSession(sessionId, messageId);
    onClose();
  };

  const handleToggleGroupCollapsed = (sessionId: string): void => {
    haptics.impact('light');
    toggleGroupCollapsed(sessionId);
  };

  return (
    <Sheet
      open={open}
      onClose={onClose}
      dock
      dismissable={false}
      cardClassName="h-[88vh] flex flex-col rounded-t-sheet bg-bg/95 backdrop-blur-2xl overflow-hidden"
    >
      {/* ── 顶栏搜索框（去硬线，通透同心圆角） ── */}
      <div className="flex shrink-0 items-center gap-2.5 px-4 pb-2 pt-3">
        <div className="flex min-w-0 flex-1 items-center gap-2.5 rounded-[14px] bg-bg-panel px-3.5 py-2.5 transition focus-within:ring-1 focus-within:ring-accent/40">
          <Search size={16} className="shrink-0 self-center text-accent" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => handleInputChange(e.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder={t('searchPlaceholder')}
            className="min-w-0 flex-1 bg-transparent text-[14px] text-ink outline-none placeholder:text-ink-faint"
          />

          {searching && (
            <div className="flex shrink-0 items-center self-center px-0.5">
              <BrandSpinner size={15} color="var(--accent)" />
            </div>
          )}

          {query && !searching && (
            <button
              type="button"
              onClick={() => {
                clearSearch();
                clearCollapsedGroups();
                inputRef.current?.focus();
              }}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-ink/10 text-ink-soft active:scale-90"
              aria-label={t('clear')}
            >
              <X size={11} />
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={() => {
            haptics.impact('light');
            onClose();
          }}
          className="shrink-0 px-1 py-1 text-[14px] font-medium text-ink-soft active:scale-[0.98] active:opacity-70"
        >
          {t('cancel')}
        </button>
      </div>

      {/* ── 次顶部分类胶囊栏 ── */}
      <SearchFilterTabs
        activeMode={filterMode}
        counts={counts}
        showCounts={Boolean(committedQuery) && phase !== 'loading'}
        onChange={setFilterMode}
      />

      {/* ── 内容列表区（去嵌套框，纯净呼吸） ── */}
      <div
        ref={listRef}
        className="scroll-quiet min-h-0 flex-1 space-y-2.5 overflow-y-auto px-4 pb-8 pt-1"
        onScroll={() => {
          if (archivedOnly) useRemoteStore.getState().setActiveSwipeId(null);
        }}
      >
        {/* 脏态提示：输入未提交的新词，当前展示的内容属于旧搜索词/未提交态 */}
        {stale && phase !== 'loading' && (
          <div className="flex items-center justify-center gap-1.5 py-1 text-[11.5px] text-ink-faint">
            <CornerDownLeft size={12} className="self-center" />
            <span>{t('searchPressEnter')}</span>
          </div>
        )}

        {/* 1. 空输入状态：最近活跃会话（以已提交词为准，输入未提交的新词不打断；脏态微暗） */}
        {phase === 'idle' && (
          <div className={stale ? 'space-y-2 pt-1 opacity-55 transition-opacity' : 'space-y-2 pt-1'}>
            <div className="flex items-center px-3 text-xs font-medium text-ink-soft">
              <div className="flex items-center gap-2.5">
                <div className="flex h-[15px] w-[15px] shrink-0 items-center justify-center">
                  <Clock size={13.5} className="text-ink-faint" />
                </div>
                <span>{t('searchRecent')}</span>
              </div>
            </div>

            <div className="space-y-1.5">
              {recentSessions.map((sess) => (
                <button
                  key={sess.id}
                  type="button"
                  onClick={() => handlePick(sess.id)}
                  className="flex w-full items-center justify-between rounded-2xl bg-bg-panel/70 p-3 text-left transition active:scale-[0.98] active:bg-bg-panel"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <EngineIcon engine={sess.engine} size={15} className="shrink-0 self-center text-ink-faint" />
                    <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-ink">
                      {sess.title}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-2.5 pl-2.5">
                    {sess.chatMode === 'work' && (sess.worktreeSource ?? sess.cwd) ? (
                      <span className="flex shrink-0 items-center gap-1 rounded bg-bg/80 px-1.5 py-0.5 text-[10px] text-ink-faint">
                        <FolderGit2 size={10} className="self-center text-ink-softer" />
                        <span className="max-w-[84px] truncate">{pathBaseName(sess.worktreeSource ?? sess.cwd!)}</span>
                      </span>
                    ) : (
                      <span className="flex shrink-0 items-center gap-1 rounded bg-bg/80 px-1.5 py-0.5 text-[10px] text-ink-faint">
                        <MessageSquare size={10} className="self-center text-ink-softer" />
                        <span className="truncate">chat</span>
                      </span>
                    )}
                    <span className="w-[58px] shrink-0 text-right text-[11px] tabular-nums text-ink-faint">
                      {timeAgo(sess.updatedAt, useI18nStore.getState().locale)}
                    </span>
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* 2. 搜索中占位 */}
        {phase === 'loading' && (
          <div className="flex flex-col items-center justify-center gap-2.5 py-20">
            <BrandSpinner size={22} color="var(--brand-star)" />
            <span className="text-xs text-ink-soft">{t('searchSearching')}</span>
          </div>
        )}

        {/* 3. 搜索无结果（脏态同步微暗） */}
        {phase === 'empty' && (
          <div className={`flex flex-col items-center justify-center gap-2 py-20 text-center${stale ? ' opacity-55 transition-opacity' : ''}`}>
            <div className="flex h-12 w-12 items-center justify-center rounded-full bg-bg-panel text-ink-faint">
              <Search size={20} />
            </div>
            <p className="text-sm font-medium text-ink-soft">{t('noSessionsFound')}</p>
            <p className="text-xs text-ink-faint">{t('searchNoResultsHint')}</p>
          </div>
        )}

        {/* 4. 搜索结果呈现：按会话智能聚合的大圆角卡片（脏态微暗，滚动与点按保持可用） */}
        {phase === 'results' && (
          <div className={stale ? 'space-y-2.5 opacity-55 transition-opacity' : 'space-y-2.5 transition-opacity'}>
            {groups.map((group) => {
              const sess = sessionMap.get(group.sessionId);
              const title = sess?.title || group.titleHit?.snippet || 'Untitled';
              const engine = sess?.engine || 'codex';

              const content = (
                <SearchSessionCard
                  sessionId={group.sessionId}
                  title={title}
                  engine={engine}
                  query={committedQuery}
                  filterMode={filterMode}
                  totalMatches={group.totalMatches}
                  contentHitsCount={group.contentHits.length}
                  hasTitleHit={Boolean(group.titleHit)}
                  collapsed={collapsedGroups.has(group.sessionId)}
                  onToggleCollapse={() => handleToggleGroupCollapsed(group.sessionId)}
                  onOpenSession={() => handlePick(group.sessionId)}
                  timeText={sess ? timeAgo(sess.updatedAt, useI18nStore.getState().locale) : undefined}
                >
                  <SearchHitList
                    sessionId={group.sessionId}
                    titleText={title}
                    titleHit={group.titleHit}
                    contentHits={group.contentHits}
                    query={committedQuery}
                    filterMode={filterMode}
                    onSelectTitle={() => handlePick(group.sessionId)}
                    onSelectContent={(hit) => handlePick(group.sessionId, hit.messageId)}
                  />
                </SearchSessionCard>
              );
              return (
                <Fragment key={group.sessionId}>
                  {archivedOnly && sess && renderSession ? renderSession(sess, content) : content}
                </Fragment>
              );
            })}
          </div>
        )}
      </div>
    </Sheet>
  );
}
