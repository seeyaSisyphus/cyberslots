/**
 * GlobalSearchDialog — 全局沉浸式搜索模态视窗（Spotlight / Command Palette 风格）。
 *
 * 特性：
 * 1. 宽幅居中模态设计（768px，与主会话输入框同宽同轴），消除窄侧栏信息挤压与标题截断；
 * 2. 自动按会话（Session）智能聚合多条匹配，消除同一个会话重复刷屏；
 * 3. 区分提问（User）与回答（AI），配备关键词微光高亮与宽幅上下文预览；
 * 4. 支持分类分段快速过滤（全部 / 仅标题 / 仅正文）；
 * 5. 键盘优先：↑/↓ 游标在结果条目间平滑穿梭，Enter 秒级直达并高亮定位，Esc 关闭；
 * 6. 空状态下智能呈现最近活跃会话，支持一键直达。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Clock,
  CornerDownLeft,
  FolderGit2,
  Search,
  X,
} from 'lucide-react';

import type { SearchHit } from '@shared/ipc';
import type { SessionMeta } from '@shared/types';
import { computeFamilyTimestamps, withDerivedFamilyNodes } from '@shared/sessionFamily';
import { timeAgoLong } from '@shared/format';
import { buildSearchNavItems, isSearchGroupFoldable, type SearchNavItem } from '@shared/searchModel';
import { useSessionSearchController } from '@shared-ui/hooks/useSessionSearchController';
import { useChatStore } from '../store/chatStore';
import { useXAgentStore } from '../store/xagentStore';
import { pathBaseName, worktreeDisplayRoot } from '../workspaceContext';
import { useT } from '../i18n';
import { EngineIcon } from './EngineIcon';
import { BrandSpinner } from './brand';
import DialogFrame, { COLUMN_DIALOG_WIDTH } from './DialogFrame';
import { SearchFilterTabs } from './SearchFilterTabs';
import { SearchHitList } from './SearchHitList';
import { SearchSessionCard } from './SearchSessionCard';
import { Tip } from './Tip';
import { canRestoreSearchReturn, clearSearchReturn, retainSearchReturn } from './searchReturn';

let searchNonce = 0;

/** 会话聚合分组 */
interface AggregatedSessionGroup {
  sessionId: string;
  meta: SessionMeta;
  titleHit?: SearchHit;
  contentHits: SearchHit[];
  totalMatches: number;
}

/** 扁平化可导航项（供键盘方向键上下定位） */
type SelectableHitItem = SearchNavItem<AggregatedSessionGroup, SearchHit>;

export default function GlobalSearchDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}): JSX.Element | null {
  const t = useT();
  const sessions = useChatStore((s) => s.sessions);
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const xagentSignals = useXAgentStore((s) => s.parentSignals);
  const [cursor, setCursor] = useState(0);
  const preserveOnCloseRef = useRef(false);
  const restoreScrollTopRef = useRef<number | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // 自动落点标记：搜索词/过滤变化后把游标交给首条真实命中（分组头部只保留为可导航项），
  // 用户一旦主动移动游标（↑/↓ / hover / 点击头部）即清除，绝不和用户抢游标
  const autoCursorRef = useRef(true);

  const sessionMap = useMemo(() => {
    const map = new Map<string, SessionMeta>();
    for (const s of sessions) {
      map.set(s.id, s);
    }
    return map;
  }, [sessions]);

  const scopeSessionIds = useMemo(() => new Set(sessionMap.keys()), [sessionMap]);

  const {
    query,
    committedQuery,
    filterMode,
    setFilterMode,
    cycleFilterMode,
    searching,
    stale,
    phase,
    groups: hitGroups,
    counts,
    visibleMatchesCount,
    collapsedGroups,
    toggleGroupCollapsed: toggleControllerGroupCollapsed,
    clearCollapsedGroups,
    invalidate,
    handleInputChange,
    submitSearch,
    clearSearch,
  } = useSessionSearchController<SearchHit>({
    executeSearch: (q) => window.cyberslots.sessionSearch({ query: q, limit: 60 }),
    scopeSessionIds,
    filterHitsByMode: true,
  });

  // 弹窗打开时重置并自动聚焦
  useEffect(() => {
    if (open) {
      if (!canRestoreSearchReturn(useChatStore.getState().activeSessionId)) {
        clearSearchReturn();
        restoreScrollTopRef.current = null;
        clearSearch({ resetFilterMode: true });
        clearCollapsedGroups();
        setCursor(0);
      }
      const timer = setTimeout(() => inputRef.current?.focus(), 50);
      return () => clearTimeout(timer);
    } else {
      invalidate(); // 关闭时作废在途请求，防止迟到响应写回结果
      if (!preserveOnCloseRef.current) {
        clearSearchReturn();
        restoreScrollTopRef.current = null;
        clearSearch();
        clearCollapsedGroups();
        setCursor(0);
      }
      preserveOnCloseRef.current = false;
    }
  }, [open, clearSearch, clearCollapsedGroups, invalidate]);

  const groups = useMemo<AggregatedSessionGroup[]>(() => {
    const filteredGroups: AggregatedSessionGroup[] = [];
    for (const g of hitGroups) {
      const meta = sessionMap.get(g.sessionId);
      if (!meta) continue;
      filteredGroups.push({
        sessionId: g.sessionId,
        meta,
        titleHit: g.titleHit,
        contentHits: g.contentHits,
        totalMatches: g.totalMatches,
      });
    }
    return filteredGroups;
  }, [hitGroups, sessionMap]);

  // 最近活跃对话（供空输入状态直接快速直达）。家族时间戳基于全量会话计算
  //（候选里已滤掉 sidechat/赛马角色，但它们作为不可见子孙仍参与冒泡，
  // 与侧栏/总控台同口径）；展示只取前 5 条普通会话。
  const recentSessions = useMemo(() => {
    const candidates = sessions.filter((s) => !s.archived && !s.raceId && !s.sidechat && s.derivedKind !== 'xagent');
    const familyTimes = computeFamilyTimestamps(
      withDerivedFamilyNodes(sessions, xagentSignals, '__xagent__'),
    );
    return [...candidates]
      .sort((a, b) => (familyTimes.get(b.id) ?? b.updatedAt) - (familyTimes.get(a.id) ?? a.updatedAt))
      .slice(0, 5);
  }, [sessions, xagentSignals]);

  // 构建当前可供键盘导航的项目列表
  const selectableItems = useMemo<SelectableHitItem[]>(() => {
    if (phase === 'idle') {
      // 空搜索态：展示最近活跃会话
      return recentSessions.map((meta) => ({
        key: `recent-${meta.id}`,
        sessionId: meta.id,
        kind: 'title',
        snippet: meta.title,
        group: {
          sessionId: meta.id,
          meta,
          contentHits: [],
          totalMatches: 0,
        },
      }));
    }
    return buildSearchNavItems(groups, filterMode, collapsedGroups);
  }, [phase, recentSessions, groups, filterMode, collapsedGroups]);

  useLayoutEffect(() => {
    if (!open || restoreScrollTopRef.current === null || groups.length === 0) return;
    const top = restoreScrollTopRef.current;
    restoreScrollTopRef.current = null;
    if (listRef.current) listRef.current.scrollTop = top;
  }, [open, groups.length]);

  // 搜索词提交/过滤模式变化：先归零并标记「待自动落点」（折叠只改列表长度，不弹回顶部）
  useEffect(() => {
    autoCursorRef.current = true;
    setCursor(0);
  }, [committedQuery, filterMode]);

  // 结果稳定（searching 收敛）后自动落到首条真实命中，保证「输入 → 回车」直达；
  // 分组头部仅作为可导航项留给 ↑/↓；已落点或用户已移动过则不再纠正
  useEffect(() => {
    if (!autoCursorRef.current || searching) return;
    const firstHit = selectableItems.findIndex((it) => it.kind !== 'group');
    if (firstHit < 0) return;
    autoCursorRef.current = false;
    setCursor(firstHit);
  }, [searching, selectableItems]);

  // 列表收缩（折叠 / 结果刷新）导致游标越界时收敛，杜绝悬空指向不可见条目
  useEffect(() => {
    setCursor((c) => (c >= selectableItems.length ? Math.max(0, selectableItems.length - 1) : c));
  }, [selectableItems.length]);

  // 游标移动时平滑滚动到可见区域
  useEffect(() => {
    if (!listRef.current) return;
    const activeEl = listRef.current.querySelector<HTMLElement>(`[data-hit-index="${cursor}"]`);
    activeEl?.scrollIntoView?.({ block: 'nearest' });
  }, [cursor]);

  // 用户主动移动游标（hover / 点击）：取消自动落点，尊重用户当前选择
  const moveCursorByUser = (index: number): void => {
    autoCursorRef.current = false;
    setCursor(index);
  };

  // 执行直达跳转
  const handleOpenSession = (sessionId: string, messageId?: string): void => {
    preserveOnCloseRef.current = committedQuery.trim().length > 0;
    restoreScrollTopRef.current = preserveOnCloseRef.current ? listRef.current?.scrollTop ?? 0 : null;
    if (preserveOnCloseRef.current) retainSearchReturn(sessionId);
    else clearSearchReturn();
    // 搜索面板是全局入口（Ctrl+F 随处可开）：命中即「去看这条」，若设置页等
    // 覆盖层还盖着会切了看不见，先按导航口径清掉。
    useChatStore.getState().closeNavigationOverlays();
    useChatStore.getState().selectSession(sessionId);
    if (messageId) {
      useChatStore.setState({
        searchHighlight: {
          sessionId,
          messageId,
          query: committedQuery,
          nonce: ++searchNonce,
        },
      });
    }
    onClose();
  };

  // 折叠/展开会话分组：游标锚定到该分组头部，列表收缩/展开时不跳顶
  const handleToggleGroupCollapsed = useCallback((sessionId: string): void => {
    // 用户主动操作：取消自动落点，折叠锚定的游标不被后续结果刷新覆盖
    autoCursorRef.current = false;
    toggleControllerGroupCollapsed(sessionId);
    const next = new Set(collapsedGroups);
    if (next.has(sessionId)) next.delete(sessionId);
    else next.add(sessionId);
    // 用「新折叠态」预演下一份导航序列，保证游标落在切换后分组头部的真实索引上
    const idx = buildSearchNavItems(groups, filterMode, next).findIndex(
      (it) => it.kind === 'group' && it.sessionId === sessionId,
    );
    if (idx >= 0) setCursor(idx);
  }, [collapsedGroups, groups, filterMode, toggleControllerGroupCollapsed]);

  // 键盘导航
  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.nativeEvent.isComposing) return;

    // searching 期间结果区被 spinner 遮蔽：↑/↓ 移动的是即将被替换的旧列表，
    // 不构成对当前结果集的接管，保留自动落点标记（hover/点击只发生在可见列表上）
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (selectableItems.length > 0) {
        if (!searching) autoCursorRef.current = false;
        setCursor((c) => (c + 1) % selectableItems.length);
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (selectableItems.length > 0) {
        if (!searching) autoCursorRef.current = false;
        setCursor((c) => (c - 1 + selectableItems.length) % selectableItems.length);
      }
    } else if (e.key === 'Enter') {
      // 未提交的新词：回车先提交搜索，不消费当前游标（输入 → 回车直达的两段式）
      if (submitSearch()) {
        e.preventDefault();
        return;
      }
      const active = selectableItems[cursor];
      if (active) {
        e.preventDefault();
        if (active.kind === 'group' && isSearchGroupFoldable(active.group, filterMode)) {
          // 只有真能收起正文命中的分组头部是折叠开关；标题类分组头部即「打开对话」
          handleToggleGroupCollapsed(active.sessionId);
        } else {
          handleOpenSession(active.sessionId, active.messageId);
        }
      }
    } else if (e.key === 'Tab') {
      e.preventDefault();
      // Tab 键循环切换过滤模式
      cycleFilterMode();
    }
  };

  return (
    <DialogFrame
      open={open}
      onClose={onClose}
      className={`flex h-[560px] max-h-[85vh] ${COLUMN_DIALOG_WIDTH} flex-col overflow-hidden rounded-modal border border-line/60 bg-bg shadow-2xl backdrop-blur-2xl`}
      ariaLabel={t('search')}
    >
      {/* ── 顶部大号搜索区 ── */}
      <div className="flex shrink-0 items-center gap-3 border-b border-line/50 px-4 py-3.5">
        <Search size={18} className="shrink-0 self-center text-accent" />
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => handleInputChange(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t('searchPlaceholder')}
          className="min-w-0 flex-1 bg-transparent text-[15px] font-normal leading-normal text-ink outline-none placeholder:text-ink-faint"
        />

        {searching && (
          <div className="flex shrink-0 items-center self-center px-1">
            <BrandSpinner size={15} color="var(--accent)" />
          </div>
        )}

        <Tip content={`${t('searchClose')} (Esc)`}>
          <button
            type="button"
            onClick={onClose}
            className="flex h-7 w-7 shrink-0 items-center justify-center self-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
            aria-label={t('searchClose')}
          >
            <X size={16} />
          </button>
        </Tip>
      </div>

      {/* ── 次顶部分类切换 Tab ── */}
      <SearchFilterTabs
        variant="desktop-bar"
        activeMode={filterMode}
        counts={counts}
        showCounts={Boolean(committedQuery) && phase !== 'loading'}
        onChange={setFilterMode}
      />

      {/* ── 核心内容列表区 ── */}
      <div ref={listRef} className="scroll-quiet min-h-0 flex-1 overflow-y-auto p-3">
        {/* 脏态提示：输入未提交的新词，当前展示的内容属于旧搜索词/未提交态 */}
        {stale && phase !== 'loading' && (
          <div className="flex items-center justify-center gap-1.5 py-1 text-[11.5px] text-ink-faint">
            <CornerDownLeft size={12} className="self-center" />
            <span>{t('searchPressEnter')}</span>
          </div>
        )}

        {/* 1. 空查询提示：展示最近活跃会话 */}
        {phase === 'idle' && (
          <div className={`flex flex-col gap-3 py-1 transition-opacity ${stale ? 'opacity-55' : ''}`}>
            <div className="flex items-center px-3.5 text-xs font-medium text-ink-soft">
              <div className="flex items-center gap-2.5">
                <div className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                  <Clock size={13} className="text-ink-faint" />
                </div>
                <span>{t('searchRecent')}</span>
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              {recentSessions.map((meta, idx) => {
                const isSelected = cursor === idx;
                return (
                  <button
                    key={meta.id}
                    type="button"
                    data-hit-index={idx}
                    onClick={() => handleOpenSession(meta.id)}
                    onMouseEnter={() => moveCursorByUser(idx)}
                    className={`group relative flex w-full items-center justify-between rounded-xl px-3.5 py-2.5 text-left transition ${
                      isSelected ? 'bg-bg-hover' : 'hover:bg-bg-hover/60'
                    }`}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <EngineIcon engine={meta.engine} size={14} className="shrink-0 self-center text-ink-faint" />
                      <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-ink">
                        {meta.title}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-3 pl-3">
                      {meta.cwd && (
                        <span className="hidden shrink-0 items-center gap-1 rounded bg-bg-panel px-1.5 py-0.5 text-[11px] text-ink-faint sm:flex">
                          <FolderGit2 size={11} className="self-center text-ink-softer" />
                          <span className="max-w-[140px] truncate">{pathBaseName(worktreeDisplayRoot(meta.worktree, meta.cwd))}</span>
                        </span>
                      )}
                      <span className="w-[62px] shrink-0 text-right text-[11px] tabular-nums text-ink-faint">
                        {timeAgoLong(meta.updatedAt, lang)}
                      </span>
                      <div className="flex w-3.5 shrink-0 items-center justify-center">
                        <CornerDownLeft
                          size={12}
                          className={`transition ${isSelected ? 'text-accent opacity-100' : 'opacity-0'}`}
                        />
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* 2. 搜索中状态 */}
        {phase === 'loading' && (
          <div className="flex flex-col items-center justify-center gap-2.5 py-16">
            <BrandSpinner size={20} color="var(--brand-star)" />
            <span className="text-xs text-ink-soft">{t('searchSearching')}</span>
          </div>
        )}

        {/* 3. 搜索无结果状态 */}
        {phase === 'empty' && (
          <div className={`flex flex-col items-center justify-center gap-2.5 py-16 text-center transition-opacity ${stale ? 'opacity-55' : ''}`}>
            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-bg-panel text-ink-faint">
              <Search size={18} />
            </div>
            <p className="text-sm font-medium text-ink-soft">{t('searchNoResults')}</p>
            <p className="max-w-xs text-xs text-ink-faint">{t('searchNoResultsHint')}</p>
          </div>
        )}

        {/* 4. 搜索结果呈现：按会话聚合渲染（脏态微暗：结果属于旧搜索词） */}
        {phase === 'results' && (
          <div className={`flex flex-col gap-3 transition-opacity ${stale ? 'opacity-55' : ''}`}>
            {groups.map((group) => {
              const meta = group.meta;
              const foldable = isSearchGroupFoldable(group, filterMode);
              // 不可折叠的分组恒按展开渲染：陈旧折叠 id 对它不生效
              const collapsed = foldable && collapsedGroups.has(group.sessionId);
              const headerItemIndex = selectableItems.findIndex((it) =>
                filterMode === 'titles'
                  ? it.sessionId === group.sessionId && it.kind === 'title'
                  : it.sessionId === group.sessionId && it.kind === 'group',
              );
              const isGroupSelected = cursor === headerItemIndex;

              return (
                <SearchSessionCard
                  key={group.sessionId}
                  variant="desktop"
                  sessionId={group.sessionId}
                  title={meta.title}
                  engine={meta.engine}
                  query={committedQuery}
                  filterMode={filterMode}
                  totalMatches={group.totalMatches}
                  contentHitsCount={group.contentHits.length}
                  hasTitleHit={Boolean(group.titleHit)}
                  collapsed={collapsed}
                  selected={isGroupSelected}
                  onToggleCollapse={() => handleToggleGroupCollapsed(group.sessionId)}
                  onOpenSession={() => handleOpenSession(group.sessionId)}
                  inlineMetaSlot={
                    meta.cwd ? (
                      <span className="hidden shrink-0 items-center gap-1 rounded bg-bg px-1.5 py-0.5 text-[10.5px] text-ink-faint sm:flex">
                        <FolderGit2 size={10.5} className="self-center text-ink-softer" />
                        <span className="max-w-[130px] truncate">{pathBaseName(worktreeDisplayRoot(meta.worktree, meta.cwd))}</span>
                      </span>
                    ) : undefined
                  }
                  timeText={timeAgoLong(meta.updatedAt, lang)}
                  trailingSlot={
                    filterMode === 'titles' ? (
                      <div className="flex w-3.5 shrink-0 items-center justify-center">
                        <CornerDownLeft
                          size={12}
                          className={`transition ${isGroupSelected ? 'text-accent opacity-100' : 'opacity-0'}`}
                        />
                      </div>
                    ) : undefined
                  }
                  headerButtonProps={{
                    'data-hit-index': headerItemIndex,
                    onMouseEnter: () => moveCursorByUser(headerItemIndex),
                  }}
                  wrapHeader={(button, ctx) => (
                    <Tip content={ctx.foldable ? ctx.actionLabel : `${meta.title}${t('punctColon')}${ctx.actionLabel}`}>
                      {button}
                    </Tip>
                  )}
                >
                  <SearchHitList
                    variant="desktop"
                    sessionId={group.sessionId}
                    titleText={meta.title}
                    titleHit={group.titleHit}
                    contentHits={group.contentHits}
                    query={committedQuery}
                    filterMode={filterMode}
                    showTrailingHints
                    onSelectTitle={() => handleOpenSession(group.sessionId)}
                    onSelectContent={(hit) => handleOpenSession(group.sessionId, hit.messageId)}
                    getTitleButtonProps={() => {
                      const itemIndex = selectableItems.findIndex(
                        (it) => it.sessionId === group.sessionId && it.kind === 'title',
                      );
                      return {
                        'data-hit-index': itemIndex,
                        selected: cursor === itemIndex,
                        onMouseEnter: () => moveCursorByUser(itemIndex),
                      };
                    }}
                    getContentButtonProps={(hit, idx) => {
                      const itemIndex = selectableItems.findIndex(
                        (it) => it.key === `content-${group.sessionId}-${hit.messageId ?? idx}`,
                      );
                      return {
                        'data-hit-index': itemIndex,
                        selected: cursor === itemIndex,
                        onMouseEnter: () => moveCursorByUser(itemIndex),
                      };
                    }}
                  />
                </SearchSessionCard>
              );
            })}
          </div>
        )}
      </div>

      {/* ── 底部精致状态行 ── */}
      <div className="flex shrink-0 items-center justify-between border-t border-line/40 bg-bg-panel/40 px-4 py-2.5 text-xs text-ink-faint">
        <div>
          {committedQuery && phase !== 'loading' ? (
            <span>
              {filterMode === 'titles'
                ? t('searchTitlesResultCount', { sessions: groups.length })
                : t('searchResultCount', {
                    sessions: groups.length,
                    matches: visibleMatchesCount,
                  })}
            </span>
          ) : (
            <span>{t('searchFooterBrand')}</span>
          )}
        </div>

        <div className="flex items-center gap-3">
          <span className="flex items-center gap-1">
            <kbd className="rounded bg-bg-input px-1.5 py-0.5 font-mono text-[10.5px] text-ink shadow-sm">
              ↑↓
            </kbd>
            <span>{t('searchNavigate')}</span>
          </span>
          <span className="flex items-center gap-1">
            <kbd className="rounded bg-bg-input px-1.5 py-0.5 font-mono text-[10.5px] text-ink shadow-sm">
              ↵
            </kbd>
            <span>{t('searchOpen')}</span>
          </span>
          <span className="flex items-center gap-1">
            <kbd className="rounded bg-bg-input px-1.5 py-0.5 font-mono text-[10.5px] text-ink shadow-sm">
              Esc
            </kbd>
            <span>{t('searchClose')}</span>
          </span>
        </div>
      </div>
    </DialogFrame>
  );
}
