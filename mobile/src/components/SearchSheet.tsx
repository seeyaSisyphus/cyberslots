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
  ChevronDown,
  ChevronRight,
  Clock,
  CornerDownLeft,
  FileText,
  FolderGit2,
  MessageSquare,
  Search,
  Sparkles,
  User,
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
import { isStaleSearch, searchEnterIntent } from '@shared/searchIntent';
import { canAdoptMobileSearch, pruneSearchHitsByScope } from '@shared/searchReturn';
import { useSearchReturnStore } from '../services/searchReturn';

/** 水合竞态兜底：数组字段缺失时返回稳定引用，避免 useSyncExternalStore 无限重渲染。 */
const EMPTY_ARR: never[] = [];

type FilterMode = 'all' | 'titles' | 'messages';

interface AggregatedGroup {
  sessionId: string;
  session?: SessionSummary;
  titleHit?: SearchHit;
  contentHits: SearchHit[];
  totalMatches: number;
}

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

  const [query, setQuery] = useState(initialReturn?.query ?? '');
  // 已提交搜索词（trim 后）：回车才更新。所有结果驱动（RPC 聚合、本地降级过滤、
  // filterMode 过滤、最近列表空态门、打开会话）一律以它为准，实时输入不驱动结果。
  const [committedQuery, setCommittedQuery] = useState(initialReturn?.committedQuery ?? '');
  const [filterMode, setFilterMode] = useState<FilterMode>(initialReturn?.filterMode ?? 'all');
  const [rawHits, setRawHits] = useState<SearchHit[]>(initialReturn?.rawHits ?? []);
  const [searching, setSearching] = useState(false);
  // 折叠的会话分组：一个会话命中太多条时点标题收起，命中数角标保持可见
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set(initialReturn?.collapsedGroups));

  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const scrollRestoreRef = useRef<number | null>(initialReturn?.scrollTop ?? null);
  const restorePendingRef = useRef(initialReturn);
  const prevOpenRef = useRef(open);
  const reqSeqRef = useRef(0);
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
      reqSeqRef.current += 1; // 收起时作废在途请求，防止迟到响应写回结果
      if (!preserveOnCloseRef.current) {
        useSearchReturnStore.getState().set(null);
        scrollRestoreRef.current = null;
        setQuery('');
        setCommittedQuery('');
        setRawHits([]);
        setSearching(false);
        setFilterMode('all');
        setCollapsedGroups(new Set());
        onQueryChange?.('');
      }
    }
  }, [open]);

  // 回车提交后执行一次搜索（不再防抖）：seq/nonce 作废在途请求，慢响应不覆盖新结果
  const runSearch = useCallback(
    (text: string) => {
      const q = text.trim();
      if (!q) {
        setRawHits([]);
        setSearching(false);
        return;
      }

      setSearching(true);
      const seq = ++reqSeqRef.current;
      void (async () => {
        try {
          if (connState === 'ready') {
            // 在线状态：RPC 请求桌面端全量跨会话全文检索
            const hits = await client.call<SearchHit[]>('session.search', archivedOnly ? { query: q, limit: 100, sessionIds: sessions.map((s) => s.id) } : { query: q, limit: 50 });
            if (seq !== reqSeqRef.current) return;
            setRawHits(hits || []);
          } else {
            // 离线/连接中降级：仅对本地已缓存的会话标题进行过滤
            const localHits: SearchHit[] = sessions
              .filter((s) => s.title.toLowerCase().includes(q.toLowerCase()))
              .map((s) => ({ sessionId: s.id, kind: 'title', snippet: s.title }));
            if (seq !== reqSeqRef.current) return;
            setRawHits(localHits);
          }
        } catch {
          if (seq !== reqSeqRef.current) return;
          // RPC 失败降级到本地匹配
          const fallbackHits: SearchHit[] = sessions
            .filter((s) => s.title.toLowerCase().includes(q.toLowerCase()))
            .map((s) => ({ sessionId: s.id, kind: 'title', snippet: s.title }));
          setRawHits(fallbackHits);
        } finally {
          if (seq === reqSeqRef.current) setSearching(false);
        }
      })();
    },
    [connState, sessions, archivedOnly],
  );

  const handleInputChange = (val: string): void => {
    setQuery(val);
    onQueryChange?.(val);
    // 打字零请求：仅更新输入框视觉值；输入清空立即复位到最近活跃列表态，不等回车
    if (!val.trim()) {
      reqSeqRef.current += 1; // 作废在途请求，防止慢响应把结果写回
      setCommittedQuery('');
      setRawHits([]);
      setSearching(false);
      setCollapsedGroups(new Set());
    }
  };

  // 回车提交：输入 trim 后与已提交词不同才发起搜索；相同则按现状处理（当前无选中项语义 → no-op）
  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
    if (searchEnterIntent(query, committedQuery) === 'run') {
      setCommittedQuery(query.trim());
      // 新搜索词不继承旧分组折叠，避免命中行被凭空隐藏
      setCollapsedGroups(new Set());
      runSearch(query);
    }
  };

  // 会话字典
  const sessionMap = useMemo(() => {
    const map = new Map<string, SessionSummary>();
    for (const s of sessions) {
      map.set(s.id, s);
    }
    return map;
  }, [sessions]);

  // 聚合逻辑
  const { groups, counts } = useMemo(() => {
    const groupMap = new Map<string, AggregatedGroup>();
    let titleCount = 0;
    let messageCount = 0;

    for (const hit of pruneSearchHitsByScope(rawHits, new Set(sessionMap.keys()))) {
      const sess = sessionMap.get(hit.sessionId);

      if (!groupMap.has(hit.sessionId)) {
        groupMap.set(hit.sessionId, {
          sessionId: hit.sessionId,
          session: sess,
          contentHits: [],
          totalMatches: 0,
        });
      }
      const g = groupMap.get(hit.sessionId)!;
      g.totalMatches += 1;

      if (hit.kind === 'title') {
        titleCount += 1;
        g.titleHit = hit;
      } else {
        messageCount += 1;
        g.contentHits.push(hit);
      }
    }

    const filtered: AggregatedGroup[] = [];
    for (const g of groupMap.values()) {
      if (filterMode === 'titles' && !g.titleHit) continue;
      if (filterMode === 'messages' && g.contentHits.length === 0) continue;
      filtered.push(g);
    }

    return {
      groups: filtered,
      counts: {
        all: titleCount + messageCount,
        titles: titleCount,
        messages: messageCount,
      },
    };
  }, [rawHits, sessionMap, filterMode]);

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

  // 分组头部专用：点击只折叠/展开，不再跳转会话（按用户「点击标题折叠」需求的取舍——
  // 折叠态下头部已无其它可点区域，保留跳转会产生「点标题到底跳还是折叠」的歧义）；
  // 展开后点任意命中行仍经 handlePick 直达对应消息，行为不变。
  const toggleGroupCollapsed = (sessionId: string): void => {
    haptics.impact('light');
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  };

  const stale = isStaleSearch(query, committedQuery);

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
                reqSeqRef.current += 1; // 作废在途请求，清空后慢响应不写回
                setQuery('');
                setCommittedQuery('');
                setRawHits([]);
                setSearching(false);
                setCollapsedGroups(new Set());
                onQueryChange?.('');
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
      <div className="flex shrink-0 items-center gap-1.5 px-4 pb-2.5 pt-0.5">
        <button
          type="button"
          onClick={() => {
            haptics.impact('light');
            setFilterMode('all');
          }}
          className={`flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-[12px] font-medium transition active:scale-[0.98] ${
            filterMode === 'all'
              ? 'bg-accent/15 text-accent shadow-sm'
              : 'bg-bg-panel/50 text-ink-soft'
          }`}
        >
          <span>{t('searchAll')}</span>
          {committedQuery && counts.all > 0 && (
            <span className="rounded-md bg-bg/80 px-2 py-0.2 text-[10px] tabular-nums text-ink-faint">
              {counts.all}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => {
            haptics.impact('light');
            setFilterMode('titles');
          }}
          className={`flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-[12px] font-medium transition active:scale-[0.98] ${
            filterMode === 'titles'
              ? 'bg-accent/15 text-accent shadow-sm'
              : 'bg-bg-panel/50 text-ink-soft'
          }`}
        >
          <FileText size={12} className="self-center" />
          <span>{t('searchTitlesOnly')}</span>
          {committedQuery && counts.titles > 0 && (
            <span className="rounded-md bg-bg/80 px-2 py-0.2 text-[10px] tabular-nums text-ink-faint">
              {counts.titles}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => {
            haptics.impact('light');
            setFilterMode('messages');
          }}
          className={`flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-[12px] font-medium transition active:scale-[0.98] ${
            filterMode === 'messages'
              ? 'bg-accent/15 text-accent shadow-sm'
              : 'bg-bg-panel/50 text-ink-soft'
          }`}
        >
          <MessageSquare size={12} className="self-center" />
          <span>{t('searchMessagesOnly')}</span>
          {committedQuery && counts.messages > 0 && (
            <span className="rounded-md bg-bg/80 px-2 py-0.2 text-[10px] tabular-nums text-ink-faint">
              {counts.messages}
            </span>
          )}
        </button>
      </div>

      {/* ── 内容列表区（去嵌套框，纯净呼吸） ── */}
      <div
        ref={listRef}
        className="scroll-quiet min-h-0 flex-1 space-y-2.5 overflow-y-auto px-4 pb-8 pt-1"
        onScroll={() => {
          if (archivedOnly) useRemoteStore.getState().setActiveSwipeId(null);
        }}
      >
        {/* 脏态提示：输入未提交的新词，当前展示的内容属于旧搜索词/未提交态 */}
        {stale && (
          <div className="flex items-center justify-center gap-1.5 py-1 text-[11.5px] text-ink-faint">
            <CornerDownLeft size={12} className="self-center" />
            <span>{t('searchPressEnter')}</span>
          </div>
        )}

        {/* 1. 空输入状态：最近活跃会话（以已提交词为准，输入未提交的新词不打断；脏态微暗） */}
        {!committedQuery && (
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
        {searching && committedQuery && (
          <div className="flex flex-col items-center justify-center gap-2.5 py-20">
            <BrandSpinner size={22} color="var(--brand-star)" />
            <span className="text-xs text-ink-soft">{t('searchSearching')}</span>
          </div>
        )}

        {/* 3. 搜索无结果（脏态同步微暗） */}
        {!searching && committedQuery && groups.length === 0 && (
          <div className={`flex flex-col items-center justify-center gap-2 py-20 text-center${stale ? ' opacity-55 transition-opacity' : ''}`}>
            <div className="flex h-12 w-12 items-center justify-center rounded-full bg-bg-panel text-ink-faint">
              <Search size={20} />
            </div>
            <p className="text-sm font-medium text-ink-soft">{t('noSessionsFound')}</p>
            <p className="text-xs text-ink-faint">{t('searchNoResultsHint')}</p>
          </div>
        )}

        {/* 4. 搜索结果呈现：按会话智能聚合的大圆角卡片（脏态微暗，滚动与点按保持可用） */}
        {!searching && committedQuery && groups.length > 0 && (
          <div className={stale ? 'space-y-2.5 opacity-55 transition-opacity' : 'space-y-2.5 transition-opacity'}>
            {groups.map((group) => {
              const sess = group.session;
              const title = sess?.title || group.titleHit?.snippet || 'Untitled';
              const engine = sess?.engine || 'codex';

              // 只有折叠真能收起正文命中行时才给头部折叠语义；否则（典型是仅标题命中）
              // 头部回归最自然的「点标题进对话」，与「标题匹配」行同语义。
              const foldable = filterMode !== 'titles' && group.contentHits.length > 0;
              const collapsed = foldable && collapsedGroups.has(group.sessionId);

              const content = (
                <div
                  key={group.sessionId}
                  className="rounded-2xl bg-bg-panel/70 p-3.5 space-y-2 transition"
                >
                  {/* 会话头：可折叠分组点击折叠/展开命中列表（折叠态仍展示「N 处匹配」角标）；
                      不可折叠分组（折叠收不起任何正文行）恢复「点标题进对话」的既有语义。
                      展开后点任意命中行依旧直达对应消息。 */}
                  <button
                    type="button"
                    onClick={() => (foldable ? toggleGroupCollapsed(group.sessionId) : handlePick(group.sessionId))}
                    aria-expanded={foldable ? !collapsed : undefined}
                    aria-label={
                      foldable
                        ? `${title}${t('punctColon')}${collapsed ? t('searchGroupExpand') : t('searchGroupCollapse')}`
                        : `${title}${t('punctColon')}${t('searchGroupOpen')}`
                    }
                    className="flex w-full items-center justify-between text-left active:opacity-70"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      {foldable &&
                        (collapsed ? (
                          <ChevronRight size={14} className="shrink-0 self-center text-ink-faint transition-transform" />
                        ) : (
                          <ChevronDown size={14} className="shrink-0 self-center text-ink-faint transition-transform" />
                        ))}
                      <EngineIcon engine={engine} size={14} className="shrink-0 self-center text-ink-faint" />
                      <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-ink">
                        <HighlightText text={title} query={committedQuery} />
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-2 pl-2">
                      {sess && (
                        <span className="text-[10.5px] tabular-nums text-ink-faint">
                          {timeAgo(sess.updatedAt, useI18nStore.getState().locale)}
                        </span>
                      )}
                      <span className="rounded-md bg-bg/80 px-2 py-0.5 text-[10px] font-medium text-ink-soft">
                        {group.totalMatches} {t('searchMatchesCount')}
                      </span>
                    </div>
                  </button>

                  {/* 命中详情条目：折叠时整块不渲染（标题命中行 + 正文命中行） */}
                  {!collapsed && (
                    <div className="space-y-1.5 pt-0.5">
                      {/* 标题匹配 */}
                      {filterMode !== 'messages' && group.titleHit && (
                        <button
                          type="button"
                          onClick={() => handlePick(group.sessionId)}
                          className="flex w-full items-center justify-between rounded-xl bg-bg/80 px-2.5 py-2 text-left transition active:scale-[0.99]"
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-2">
                            <span className="shrink-0 rounded-md bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent">
                              {t('searchTitleMatch')}
                            </span>
                            <span className="min-w-0 flex-1 truncate text-xs text-ink-soft">
                              <HighlightText text={title} query={committedQuery} />
                            </span>
                          </div>
                        </button>
                      )}

                      {/* 正文消息命中 */}
                      {filterMode !== 'titles' &&
                        group.contentHits.map((hit, idx) => {
                          const isUser = hit.msgKind === 'user';

                          return (
                            <button
                              key={`${group.sessionId}-${hit.messageId || idx}`}
                              type="button"
                              onClick={() => handlePick(group.sessionId, hit.messageId)}
                              className="flex w-full flex-col gap-1 rounded-xl bg-bg/80 px-2.5 py-2 text-left transition active:scale-[0.99]"
                            >
                              <div className="flex items-center justify-between">
                                <span
                                  className={`flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium ${
                                    isUser
                                      ? 'bg-accent/15 text-accent'
                                      : 'bg-bg-panel text-ink-soft'
                                  }`}
                                >
                                  {isUser ? (
                                    <User size={10} className="self-center" />
                                  ) : (
                                    <Sparkles size={10} className="self-center" />
                                  )}
                                  <span>{isUser ? t('searchSenderUser') : t('searchSenderAssistant')}</span>
                                </span>
                              </div>

                              <div className="line-clamp-2 text-xs leading-relaxed text-ink-soft">
                                <HighlightText text={hit.snippet} query={committedQuery} />
                              </div>
                            </button>
                          );
                        })}
                      </div>
                  )}
                </div>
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

/** 关键词高亮渲染组件：柔和微光高亮强调 */
function HighlightText({ text, query }: { text: string; query: string }): JSX.Element {
  const q = query.trim().toLowerCase();
  if (!q) return <>{text}</>;

  const parts: JSX.Element[] = [];
  const lower = text.toLowerCase();
  let pos = 0;

  while (pos < text.length) {
    const idx = lower.indexOf(q, pos);
    if (idx < 0) {
      parts.push(<span key={pos}>{text.slice(pos)}</span>);
      break;
    }
    if (idx > pos) {
      parts.push(<span key={pos}>{text.slice(pos, idx)}</span>);
    }
    parts.push(
      <mark
        key={`m-${idx}`}
        className="rounded-[3px] bg-accent/20 px-1 py-0.2 font-medium text-accent"
      >
        {text.slice(idx, idx + q.length)}
      </mark>,
    );
    pos = idx + q.length;
  }

  return <>{parts}</>;
}
