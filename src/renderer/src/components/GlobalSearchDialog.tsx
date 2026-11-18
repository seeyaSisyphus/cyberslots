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
  ChevronDown,
  ChevronRight,
  Clock,
  CornerDownLeft,
  FileText,
  FolderGit2,
  MessageSquare,
  Search,
  SlidersHorizontal,
  Sparkles,
  User,
  X,
} from 'lucide-react';

import type { SearchHit } from '@shared/ipc';
import type { SessionMeta } from '@shared/types';
import { computeFamilyTimestamps, withDerivedFamilyNodes } from '@shared/sessionFamily';
import { timeAgoLong } from '@shared/format';
import { isStaleSearch, searchEnterIntent } from '@shared/searchIntent';
import { useChatStore } from '../store/chatStore';
import { useXAgentStore } from '../store/xagentStore';
import { pathBaseName, worktreeDisplayRoot } from '../workspaceContext';
import { useT } from '../i18n';
import { EngineIcon } from './EngineIcon';
import { BrandSpinner } from './brand';
import DialogFrame, { COLUMN_DIALOG_WIDTH } from './DialogFrame';
import { Tip } from './Tip';
import { canRestoreSearchReturn, clearSearchReturn, retainSearchReturn } from './searchReturn';

let searchNonce = 0;

type FilterMode = 'all' | 'titles' | 'messages';

/** 会话聚合分组 */
interface AggregatedSessionGroup {
  sessionId: string;
  meta: SessionMeta;
  titleHit?: SearchHit;
  contentHits: SearchHit[];
  totalMatches: number;
}

/** 扁平化可导航项（供键盘方向键上下定位） */
interface SelectableHitItem {
  key: string;
  sessionId: string;
  messageId?: string;
  kind: 'title' | 'content' | 'group';
  snippet: string;
  msgKind?: string;
  meta: SessionMeta;
}

/**
 * 分组是否真的可折叠：只有能收起至少一条正文命中行时，头部才值得做折叠开关；
 * 仅标题命中（或「仅标题」过滤）的分组头部应保持「打开对话」语义。
 */
function isGroupFoldable(group: AggregatedSessionGroup, filterMode: FilterMode): boolean {
  return filterMode !== 'titles' && group.contentHits.length > 0;
}

/**
 * 构建搜索结果的可导航项序列（纯函数）：
 * 每个分组头部恒为该分组首个可导航项；折叠分组只贡献头部本身，
 * 标题/正文命中一律不进序列，保证键盘游标永不落到不可见条目上。
 */
function buildGroupedSelectableItems(
  groups: AggregatedSessionGroup[],
  filterMode: FilterMode,
  collapsed: ReadonlySet<string>,
): SelectableHitItem[] {
  const items: SelectableHitItem[] = [];
  for (const g of groups) {
    items.push({
      key: `group-${g.sessionId}`,
      sessionId: g.sessionId,
      kind: 'group',
      snippet: g.meta.title,
      meta: g.meta,
    });
    // 不可折叠的分组恒展开：陈旧折叠 id 不生效，保证渲染与导航序列一致
    if (collapsed.has(g.sessionId) && isGroupFoldable(g, filterMode)) continue;

    if (filterMode !== 'messages' && g.titleHit) {
      items.push({
        key: `title-${g.sessionId}`,
        sessionId: g.sessionId,
        kind: 'title',
        snippet: g.meta.title,
        meta: g.meta,
      });
    }
    if (filterMode !== 'titles') {
      for (let i = 0; i < g.contentHits.length; i++) {
        const hit = g.contentHits[i]!;
        items.push({
          key: `content-${g.sessionId}-${hit.messageId ?? i}`,
          sessionId: g.sessionId,
          messageId: hit.messageId,
          kind: 'content',
          snippet: hit.snippet,
          msgKind: hit.msgKind,
          meta: g.meta,
        });
      }
    }
  }
  return items;
}

export default function GlobalSearchDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}): JSX.Element | null {
  const t = useT();
  const sessions = useChatStore((s) => s.sessions);
  const xagentSignals = useXAgentStore((s) => s.parentSignals);
  const [query, setQuery] = useState('');
  // trim 后的搜索词：折叠态与游标归零都以此为变化边界，避免尾部空格误清状态
  const normalizedQuery = query.trim();
  const [filterMode, setFilterMode] = useState<FilterMode>('all');
  const [rawHits, setRawHits] = useState<SearchHit[]>([]);
  // 已提交搜索词：两段式检索（打字零请求，回车才提交）——与移动端 SearchSheet 同口径
  const [committedQuery, setCommittedQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [cursor, setCursor] = useState(0);
  const preserveOnCloseRef = useRef(false);
  const restoreScrollTopRef = useRef<number | null>(null);
  // 折叠态按 sessionId 记录：折叠的分组只保留头部，命中行整段隐藏
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => new Set<string>());
  const inputRef = useRef<HTMLInputElement>(null);
  const reqSeqRef = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  // 自动落点标记：搜索词/过滤变化后把游标交给首条真实命中（分组头部只保留为可导航项），
  // 用户一旦主动移动游标（↑/↓ / hover / 点击头部）即清除，绝不和用户抢游标
  const autoCursorRef = useRef(true);

  // 弹窗打开时重置并自动聚焦
  useEffect(() => {
    if (open) {
      if (!canRestoreSearchReturn(useChatStore.getState().activeSessionId)) {
        clearSearchReturn();
        restoreScrollTopRef.current = null;
        setQuery('');
        setCommittedQuery('');
        setRawHits([]);
        setSearching(false);
        setFilterMode('all');
        setCollapsedGroups(new Set());
        setCursor(0);
      }
      const timer = setTimeout(() => inputRef.current?.focus(), 50);
      return () => clearTimeout(timer);
    } else {
      reqSeqRef.current += 1; // 关闭时作废在途请求，防止迟到响应写回结果
      if (!preserveOnCloseRef.current) {
        clearSearchReturn();
        restoreScrollTopRef.current = null;
        setQuery('');
        setCommittedQuery('');
        setRawHits([]);
        setSearching(false);
        setCursor(0);
        setCollapsedGroups(new Set<string>());
      }
      preserveOnCloseRef.current = false;
    }
  }, [open]);

  // 回车提交后执行一次搜索（打字零请求、无防抖）：seq 作废在途请求，慢响应不覆盖新结果
  const runSearch = useCallback((text: string) => {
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
        const hits = await window.cyberslots.sessionSearch({ query: q, limit: 60 });
        if (seq !== reqSeqRef.current) return;
        setRawHits(hits);
      } catch {
        if (seq !== reqSeqRef.current) return;
        setRawHits([]);
      } finally {
        if (seq === reqSeqRef.current) setSearching(false);
      }
    })();
  }, []);

  const handleInputChange = (val: string): void => {
    setQuery(val);
    // 打字零请求：仅更新输入框视觉值；输入清空立即复位到最近活跃列表态，不等回车
    if (!val.trim()) {
      reqSeqRef.current += 1; // 作废在途请求，防止慢响应把结果写回
      setCommittedQuery('');
      setRawHits([]);
      setSearching(false);
      setCollapsedGroups(new Set());
    }
  };

  // 聚合逻辑：按会话聚合搜索结果
  const sessionMap = useMemo(() => {
    const map = new Map<string, SessionMeta>();
    for (const s of sessions) {
      map.set(s.id, s);
    }
    return map;
  }, [sessions]);

  const { groups, totalMatchedHits } = useMemo(() => {
    const groupMap = new Map<string, AggregatedSessionGroup>();
    let total = 0;

    for (const hit of rawHits) {
      const meta = sessionMap.get(hit.sessionId);
      if (!meta) continue;

      if (!groupMap.has(hit.sessionId)) {
        groupMap.set(hit.sessionId, {
          sessionId: hit.sessionId,
          meta,
          contentHits: [],
          totalMatches: 0,
        });
      }
      const g = groupMap.get(hit.sessionId)!;
      g.totalMatches += 1;
      total += 1;

      if (hit.kind === 'title') {
        g.titleHit = hit;
      } else {
        g.contentHits.push(hit);
      }
    }

    // 根据 filterMode 过滤
    const filteredGroups: AggregatedSessionGroup[] = [];
    for (const g of groupMap.values()) {
      if (filterMode === 'titles' && !g.titleHit) continue;
      if (filterMode === 'messages' && g.contentHits.length === 0) continue;
      filteredGroups.push(g);
    }

    return { groups: filteredGroups, totalMatchedHits: total };
  }, [rawHits, sessionMap, filterMode]);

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

  // 按 sessionId 查「可折叠」：渲染头部与键盘 Enter 共用同一判定（纯函数单一真源）
  const foldableBySession = useMemo(() => {
    const map = new Map<string, boolean>();
    for (const g of groups) map.set(g.sessionId, isGroupFoldable(g, filterMode));
    return map;
  }, [groups, filterMode]);

  // 构建当前可供键盘导航的项目列表
  const selectableItems = useMemo<SelectableHitItem[]>(() => {
    if (!normalizedQuery) {
      // 空搜索态：展示最近活跃会话
      return recentSessions.map((meta) => ({
        key: `recent-${meta.id}`,
        sessionId: meta.id,
        kind: 'title',
        snippet: meta.title,
        meta,
      }));
    }
    return buildGroupedSelectableItems(groups, filterMode, collapsedGroups);
  }, [normalizedQuery, recentSessions, groups, filterMode, collapsedGroups]);

  useLayoutEffect(() => {
    if (!open || restoreScrollTopRef.current === null || groups.length === 0) return;
    const top = restoreScrollTopRef.current;
    restoreScrollTopRef.current = null;
    if (listRef.current) listRef.current.scrollTop = top;
  }, [open, groups.length]);

  // 已提交搜索词变化时清空折叠态：结果集整体换血，旧分组的折叠不再有意义
  //（键在 committed 而非输入现值：打字不换血，回车提交才换血）
  useEffect(() => {
    setCollapsedGroups(new Set());
  }, [committedQuery]);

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
  const handleOpenHit = (item: SelectableHitItem): void => {
    preserveOnCloseRef.current = committedQuery.trim().length > 0;
    restoreScrollTopRef.current = preserveOnCloseRef.current ? listRef.current?.scrollTop ?? 0 : null;
    if (preserveOnCloseRef.current) retainSearchReturn(item.sessionId);
    else clearSearchReturn();
    // 搜索面板是全局入口（Ctrl+F 随处可开）：命中即「去看这条」，若设置页等
    // 覆盖层还盖着会切了看不见，先按导航口径清掉。
    useChatStore.getState().closeNavigationOverlays();
    useChatStore.getState().selectSession(item.sessionId);
    if (item.messageId) {
      useChatStore.setState({
        searchHighlight: {
          sessionId: item.sessionId,
          messageId: item.messageId,
          query: committedQuery,
          nonce: ++searchNonce,
        },
      });
    }
    onClose();
  };

  // 折叠/展开会话分组：游标锚定到该分组头部，列表收缩/展开时不跳顶
  const toggleGroupCollapsed = useCallback((sessionId: string): void => {
    // 用户主动操作：取消自动落点，折叠锚定的游标不被后续结果刷新覆盖
    autoCursorRef.current = false;
    const next = new Set(collapsedGroups);
    if (next.has(sessionId)) next.delete(sessionId);
    else next.add(sessionId);
    setCollapsedGroups(next);
    // 用「新折叠态」预演下一份导航序列，保证游标落在切换后分组头部的真实索引上
    const idx = buildGroupedSelectableItems(groups, filterMode, next).findIndex(
      (it) => it.kind === 'group' && it.sessionId === sessionId,
    );
    if (idx >= 0) setCursor(idx);
  }, [collapsedGroups, groups, filterMode]);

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
      if (searchEnterIntent(query, committedQuery) === 'run') {
        e.preventDefault();
        setCommittedQuery(query.trim());
        runSearch(query);
        return;
      }
      const active = selectableItems[cursor];
      if (active) {
        e.preventDefault();
        if (active.kind === 'group' && foldableBySession.get(active.sessionId)) {
          // 只有真能收起正文命中的分组头部是折叠开关；标题类分组头部即「打开对话」
          toggleGroupCollapsed(active.sessionId);
        } else {
          handleOpenHit(active);
        }
      }
    } else if (e.key === 'Tab') {
      e.preventDefault();
      // Tab 键循环切换过滤模式
      setFilterMode((curr) => {
        if (curr === 'all') return 'titles';
        if (curr === 'titles') return 'messages';
        return 'all';
      });
    }
  };

  // 统计每个模式的数量
  const counts = useMemo(() => {
    let titles = 0;
    let messages = 0;
    for (const h of rawHits) {
      if (h.kind === 'title') titles += 1;
      else messages += 1;
    }
    return { all: rawHits.length, titles, messages };
  }, [rawHits]);

  // 脏态：输入框现值与已提交词不一致 → 当前结果属于旧搜索词（变暗 + 回车提示）
  const stale = isStaleSearch(query, committedQuery);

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
      <div className="flex shrink-0 items-center justify-between border-b border-line/40 bg-bg-panel/40 px-4 py-1.5">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setFilterMode('all')}
            className={`flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition ${
              filterMode === 'all'
                ? 'bg-bg-active text-accent'
                : 'text-ink-soft hover:bg-bg-hover hover:text-ink'
            }`}
          >
            <span>{t('searchAll')}</span>
            {committedQuery && (
              <span className="rounded-full bg-bg-active px-1.5 text-[10px] tabular-nums text-ink-faint">
                {counts.all}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setFilterMode('titles')}
            className={`flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition ${
              filterMode === 'titles'
                ? 'bg-bg-active text-accent'
                : 'text-ink-soft hover:bg-bg-hover hover:text-ink'
            }`}
          >
            <FileText size={12} className="self-center" />
            <span>{t('searchTitlesOnly')}</span>
            {committedQuery && (
              <span className="rounded-full bg-bg-active px-1.5 text-[10px] tabular-nums text-ink-faint">
                {counts.titles}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setFilterMode('messages')}
            className={`flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition ${
              filterMode === 'messages'
                ? 'bg-bg-active text-accent'
                : 'text-ink-soft hover:bg-bg-hover hover:text-ink'
            }`}
          >
            <MessageSquare size={12} className="self-center" />
            <span>{t('searchMessagesOnly')}</span>
            {committedQuery && (
              <span className="rounded-full bg-bg-active px-1.5 text-[10px] tabular-nums text-ink-faint">
                {counts.messages}
              </span>
            )}
          </button>
        </div>

        <div className="hidden items-center gap-1 text-[11px] text-ink-faint md:flex">
          <SlidersHorizontal size={11} className="self-center" />
          <span>{t('searchFilterTabHint')}</span>
        </div>
      </div>

      {/* ── 核心内容列表区 ── */}
      <div ref={listRef} className="scroll-quiet min-h-0 flex-1 overflow-y-auto p-3">
        {/* 1. 空查询提示：展示最近活跃会话 */}
        {!query.trim() && (
          <div className="flex flex-col gap-3 py-1">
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
                    onClick={() => handleOpenHit(selectableItems[idx]!)}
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
                        {timeAgoLong(meta.updatedAt, useChatStore.getState().settings?.language ?? 'zh')}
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

        {/* 脏态提示：输入未提交的新词，当前展示的内容属于旧搜索词/未提交态 */}
        {stale && (
          <div className="flex items-center justify-center gap-1.5 py-1 text-[11.5px] text-ink-faint">
            <CornerDownLeft size={12} className="self-center" />
            <span>{t('searchPressEnter')}</span>
          </div>
        )}

        {/* 2. 搜索中状态 */}
        {searching && committedQuery && (
          <div className="flex flex-col items-center justify-center gap-2.5 py-16">
            <BrandSpinner size={20} color="var(--brand-star)" />
            <span className="text-xs text-ink-soft">{t('searchSearching')}</span>
          </div>
        )}

        {/* 3. 搜索无结果状态 */}
        {!searching && committedQuery && groups.length === 0 && (
          <div className="flex flex-col items-center justify-center gap-2.5 py-16 text-center">
            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-bg-panel text-ink-faint">
              <Search size={18} />
            </div>
            <p className="text-sm font-medium text-ink-soft">{t('searchNoResults')}</p>
            <p className="max-w-xs text-xs text-ink-faint">{t('searchNoResultsHint')}</p>
          </div>
        )}

        {/* 4. 搜索结果呈现：按会话聚合渲染（脏态微暗：结果属于旧搜索词） */}
        {!searching && committedQuery && groups.length > 0 && (
          <div className={`flex flex-col gap-3 transition-opacity ${stale ? 'opacity-55' : ''}`}>
            {groups.map((group) => {
              const meta = group.meta;
              const foldable = foldableBySession.get(group.sessionId) ?? false;
              // 不可折叠的分组恒按展开渲染：陈旧折叠 id 对它不生效
              const collapsed = foldable && collapsedGroups.has(group.sessionId);
              const groupItemIndex = selectableItems.findIndex(
                (it) => it.kind === 'group' && it.sessionId === group.sessionId,
              );
              const isGroupSelected = cursor === groupItemIndex;
              // 头部动作文案：可折叠 → 折叠/展开；不可折叠（如只有标题命中）→ 打开对话
              const groupAction = foldable
                ? (collapsed ? t('searchGroupExpand') : t('searchGroupCollapse'))
                : t('searchGroupOpen');

              return (
                <div
                  key={group.sessionId}
                  className="flex flex-col rounded-2xl border border-line/40 bg-bg-panel/30 p-2.5 transition"
                >
                  {/* 会话卡片头部：可折叠分组是折叠/展开开关；只有标题命中的分组即打开对话 */}
                  <Tip content={foldable ? groupAction : `${meta.title}${t('punctColon')}${groupAction}`}>
                    <button
                      type="button"
                      data-hit-index={groupItemIndex}
                      onClick={() => (foldable
                        ? toggleGroupCollapsed(group.sessionId)
                        : handleOpenHit(selectableItems[groupItemIndex]!))}
                      onMouseEnter={() => moveCursorByUser(groupItemIndex)}
                      aria-expanded={foldable ? !collapsed : undefined}
                      aria-label={`${meta.title}${t('punctColon')}${groupAction}`}
                      className={`mb-1.5 flex w-full items-center justify-between rounded-lg px-1.5 py-1 text-left transition ${
                        isGroupSelected ? 'bg-bg-hover' : 'hover:bg-bg-hover/60'
                      }`}
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        {foldable && (collapsed ? (
                          <ChevronRight size={14} className="shrink-0 self-center text-ink-faint transition-transform" />
                        ) : (
                          <ChevronDown size={14} className="shrink-0 self-center text-ink-faint transition-transform" />
                        ))}
                        <EngineIcon engine={meta.engine} size={14} className="shrink-0 self-center text-ink-faint" />
                        <span className="min-w-0 flex-1 truncate text-xs font-semibold text-ink">
                          <HighlightText text={meta.title} query={committedQuery} />
                        </span>
                        {meta.cwd && (
                          <span className="hidden shrink-0 items-center gap-1 rounded bg-bg px-1.5 py-0.5 text-[10.5px] text-ink-faint sm:flex">
                            <FolderGit2 size={10.5} className="self-center text-ink-softer" />
                            <span className="max-w-[130px] truncate">{pathBaseName(worktreeDisplayRoot(meta.worktree, meta.cwd))}</span>
                          </span>
                        )}
                      </div>
                      <div className="flex shrink-0 flex-nowrap items-center gap-2 pl-2">
                        <span className="whitespace-nowrap text-[10.5px] tabular-nums text-ink-faint">
                          {timeAgoLong(meta.updatedAt, useChatStore.getState().settings?.language ?? 'zh')}
                        </span>
                        <span className="whitespace-nowrap rounded-full bg-bg px-2 py-0.5 text-[10.5px] font-medium text-ink-soft">
                          {t('searchMatchesCount', { n: group.totalMatches })}
                        </span>
                        <span
                          className={`whitespace-nowrap text-[11px] text-accent transition ${
                            isGroupSelected ? 'opacity-100' : 'opacity-0'
                          }`}
                        >
                          ↵ {groupAction}
                        </span>
                      </div>
                    </button>
                  </Tip>

                  {/* 会话内部命中的条目列表：折叠态整段隐藏，只保留头部 */}
                  {!collapsed && (
                  <div className="flex flex-col gap-1">
                    {/* 标题匹配条目 */}
                    {filterMode !== 'messages' && group.titleHit && (() => {
                      const itemIndex = selectableItems.findIndex(
                        (it) => it.sessionId === group.sessionId && it.kind === 'title',
                      );
                      const isSelected = cursor === itemIndex;

                      return (
                        <button
                          key={`hit-title-${group.sessionId}`}
                          type="button"
                          data-hit-index={itemIndex}
                          onClick={() => handleOpenHit(selectableItems[itemIndex]!)}
                          onMouseEnter={() => moveCursorByUser(itemIndex)}
                          className={`group relative flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left transition ${
                            isSelected ? 'bg-bg-hover' : 'bg-bg/40 hover:bg-bg-hover/60'
                          }`}
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-2">
                            <span className="shrink-0 rounded bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent">
                              {t('searchTitleMatch')}
                            </span>
                            <span className="min-w-0 flex-1 truncate text-xs text-ink-soft">
                              <HighlightText text={meta.title} query={committedQuery} />
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center pl-2">
                            <span
                              className={`text-[11px] text-accent transition ${
                                isSelected ? 'opacity-100' : 'opacity-0'
                              }`}
                            >
                              ↵ {t('searchOpen')}
                            </span>
                          </div>
                        </button>
                      );
                    })()}

                    {/* 正文消息命中条目 */}
                    {filterMode !== 'titles' &&
                      group.contentHits.map((hit, hitIdx) => {
                        const itemIndex = selectableItems.findIndex(
                          (it) =>
                            it.sessionId === group.sessionId &&
                            it.kind === 'content' &&
                            it.messageId === hit.messageId,
                        );
                        const isSelected = cursor === itemIndex;
                        const isUser = hit.msgKind === 'user';

                        return (
                          <button
                            key={`hit-content-${group.sessionId}-${hit.messageId ?? hitIdx}`}
                            type="button"
                            data-hit-index={itemIndex}
                            onClick={() => handleOpenHit(selectableItems[itemIndex]!)}
                          onMouseEnter={() => moveCursorByUser(itemIndex)}
                          className={`group relative flex w-full flex-col gap-1 rounded-xl px-2.5 py-2 text-left transition ${
                            isSelected ? 'bg-bg-hover' : 'bg-bg/40 hover:bg-bg-hover/60'
                          }`}
                          >
                            <div className="flex items-center justify-between">
                              <span
                                className={`flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                  isUser
                                    ? 'bg-accent/15 text-accent'
                                    : 'bg-bg-active text-ink-soft'
                                }`}
                              >
                                {isUser ? (
                                  <User size={10} className="self-center" />
                                ) : (
                                  <Sparkles size={10} className="self-center" />
                                )}
                                <span>{isUser ? t('searchSenderUser') : t('searchSenderAssistant')}</span>
                              </span>

                              <span
                                className={`text-[11px] text-accent transition ${
                                  isSelected ? 'opacity-100' : 'opacity-0'
                                }`}
                              >
                                ↵ {t('searchEnterJump')}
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
            })}
          </div>
        )}
      </div>

      {/* ── 底部精致状态行 ── */}
      <div className="flex shrink-0 items-center justify-between border-t border-line/40 bg-bg-panel/40 px-4 py-2.5 text-xs text-ink-faint">
        <div>
          {committedQuery ? (
            <span>
              {t('searchResultCount', {
                sessions: groups.length,
                matches: totalMatchedHits,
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

/** 关键词高亮渲染组件：将命中字词柔和微光强调 */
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
