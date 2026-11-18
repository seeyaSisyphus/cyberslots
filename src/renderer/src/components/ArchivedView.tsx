/**
 * ArchivedView —— 「已归档会话」viewer modal。归档会话从侧栏隐藏但数据
 * 全保留（消息 + 引擎会话），在这里可打开查看、还原到侧栏、或彻底删除
 * （两步确认，与侧栏同一套交互 idiom）。支持「分组 / 平铺」双视图：分组模式
 * 复用 `@shared/sessionTree` 的 `groupSessionsByPosition` 将 workspace /
 * project / chats 平级按所选排序混排（组头可折叠），平铺模式按全局排序一维展示；
 * 支持归档时间/更新时间/创建时间/标题排序；搜索走主进程 sessionSearch 做标题 +
 * 正文全文检索（与 GlobalSearchDialog 同一后端、命中结构与提交口径：打字零请求、
 * 回车提交，结果按会话聚合、可直达命中消息）；另有按天批量清理（默认 30 天前，
 * 手动触发，无自动删除）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Archive,
  ArchiveRestore,
  CalendarX2,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  ChevronsUpDown,
  CornerDownLeft,
  Eye,
  FileText,
  Folder,
  Layers,
  List,
  MessageCircle,
  Minus,
  Search,
  Sparkles,
  Trash2,
  User,
  X,
} from 'lucide-react';

import type { SearchHit } from '@shared/ipc';
import type { SessionMeta, WorkspaceInfo } from '@shared/types';
import { timeAgo } from '@shared/format';
import { isStaleSearch, searchEnterIntent } from '@shared/searchIntent';
import {
  archivedDisplayTimestamp,
  groupSessionsByPosition,
  matchesPositionGroup,
  type ArchiveTimestampBasis,
  type PositionGroupKind,
  type PositionSessionGroup,
} from '@shared/sessionTree';
import { useChatStore } from '../store/chatStore';
import { useAirspaceLayer } from '../store/airspaceStore';
import { useT } from '../i18n';
import { pathBaseName, sessionProjectKey } from '../workspaceContext';
import { ENGINE_SHORT_LABELS } from './EngineIcon';
import { BrandSpinner } from './brand';
import { CollapsibleGroup } from './CollapsibleGroup';
import { ConfirmTrashButton } from './ConfirmTrashButton';
import { useEscClose } from '../hooks/useEscClose';
import { useOverlayTransition } from '../hooks/useOverlayTransition';
import { MOTION_MODAL } from '../lib/motionTokens';
import { Tip } from './Tip';
import { IconButton } from './IconButton';
import { Select } from './Select';

/** 圆形复选指示器（未选为清爽细圈，全选为实心带勾，半选为实心带减号）。 */
function SelectionCircle({
  state,
  onClick,
  className = '',
}: {
  state: 'checked' | 'indeterminate' | 'unchecked';
  onClick?: (e: React.MouseEvent) => void;
  className?: string;
}): JSX.Element {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full transition-all duration-150 ${
        state === 'checked' || state === 'indeterminate'
          ? 'bg-accent text-white shadow-xs'
          : 'border border-line/80 bg-transparent hover:border-accent text-transparent'
      } ${className}`}
      aria-checked={state === 'checked' ? 'true' : state === 'indeterminate' ? 'mixed' : 'false'}
    >
      {state === 'checked' ? (
        <Check size={10} strokeWidth={3} className="text-white" />
      ) : state === 'indeterminate' ? (
        <Minus size={10} strokeWidth={3} className="text-white" />
      ) : null}
    </button>
  );
}

const EMPTY_WORKSPACES: WorkspaceInfo[] = [];
const SEARCH_LIMIT = 200;
const FLAT_PAGE_SIZE = 50;
const GROUP_PAGE_SIZE = 50;
let searchNonce = 0;

type ArchiveSearchMode = 'all' | 'titles' | 'messages';
type ArchiveSortMode = 'archived-desc' | 'archived-asc' | 'updated-desc' | 'updated-asc' | 'created-desc' | 'created-asc' | 'title-asc' | 'title-desc';

/** 单个归档会话在当前搜索词下的聚合命中（与 GlobalSearchDialog 同构）。 */
interface SessionSearchResult {
  titleHit?: SearchHit;
  contentHits: SearchHit[];
  totalMatches: number;
}

/** 删除流程类别：父级三类批量流程（清空全部 / 按天清理 / 批量删除）与两个
 *  子级入口（单行删除 / 清空本组）。全部收口到同一个执行器，保证同一时刻
 *  只有一个删除在跑（全局互斥闸）。 */
type DeleteFlowKind = 'clearAll' | 'cleanup' | 'batch' | 'row' | 'group';

/** 删除流程运行态：kind 是流程类别，key 是作用对象（单行 = 会话 id，
 *  清空本组 = 组键），current/total 是实时进度（已处理 / 目标总数）。 */
interface DeleteFlowState {
  kind: DeleteFlowKind;
  key?: string;
  current: number;
  total: number;
}

/** 删除流程收尾结果：deleted 成功删除数，failed 失败数，kept 保留数
 *  （未处理 + 已跳过 + 失败），aborted 是否被用户中止。 */
interface DeleteOutcome {
  kind: DeleteFlowKind;
  deleted: number;
  failed: number;
  kept: number;
  aborted: boolean;
}

export default function ArchivedView(): JSX.Element | null {
  const t = useT();
  const open = useChatStore((s) => s.archivedOpen);
  const sessions = useChatStore((s) => s.sessions);
  // 删除流程中枢（单飞闸口 + 实时进度 + 可中止）：历史上的「清空全部 / 按天
  // 清理 / 批量删除」是黑盒长循环 —— 没有进度、无法中止，且删除期间还能点
  // 「还原」，快照里已被还原的会话照样被物理删除。现在全部删除入口（含单行
  // 删除 / 清空本组）统一走 runDeleteFlow：同一时刻只允许一个在跑，其余破坏性
  // 与还原入口、关窗动作全部锁定。
  const flowRef = useRef<DeleteFlowState | null>(null);
  const [activeFlow, setActiveFlow] = useState<DeleteFlowState | null>(null);
  /** 中止令牌：循环在两条之间检查；点击「停止」后在途那一条自然收尾。 */
  const abortRef = useRef(false);
  const [abortPending, setAbortPending] = useState(false);
  /** 批量流程结束后的结果条（成功 / 部分失败 / 已中止都如实收尾）。 */
  const [outcome, setOutcome] = useState<DeleteOutcome | null>(null);
  const deletingAny = activeFlow !== null;
  const clearingAll = activeFlow?.kind === 'clearAll';
  const cleaning = activeFlow?.kind === 'cleanup';
  const batchDeleting = activeFlow?.kind === 'batch';
  // Stable fallback —— 与侧栏同理：内联 `?? []` 每次快照都是新数组，
  // 会把 useSyncExternalStore 送进无限重渲染。
  const workspaces = useChatStore((s) => s.settings?.workspaces) ?? EMPTY_WORKSPACES;
  const archived = useMemo(() => sessions.filter((s) => s.archived), [sessions]);
  // 排序：默认按归档时间（最近归档在前），支持更新时间/创建时间与标题正倒序。
  const [sortMode, setSortMode] = useState<ArchiveSortMode>('archived-desc');
  const sortedArchived = useMemo(() => sortArchived(archived, sortMode), [archived, sortMode]);
  // 全文搜索：与 GlobalSearchDialog 相同，请求主进程 sessionSearch 后按
  // archived sessionIds 过滤。标题与内容均命中同一会话时按会话聚合展示。
  const [query, setQuery] = useState('');
  const [committedQuery, setCommittedQuery] = useState('');
  const [searchMode, setSearchMode] = useState<ArchiveSearchMode>('all');
  const [rawHits, setRawHits] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const reqSeqRef = useRef(0);
  // 按天清理：手动触发（无自动删除——归档的承诺是「数据全保留」）。
  // days 默认 30；cutoff 以 updatedAt（最近活跃）为准。
  const [cleanupOpen, setCleanupOpen] = useState(false);
  // 预览模式：列表只看「将被删除的会话」，搜索在此子集内继续 AND 过滤；
  // 但实际删除范围始终是 matchCount 全集，搜索词不会缩小删除范围。
  const [preview, setPreview] = useState(false);
  // 二次确认弹窗（方案 A：物理删除，不可撤销，无 undo）。
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmCount, setConfirmCount] = useState(0);
  // 「清空全部」独立确认弹窗：数量 + 不可恢复 + 可中止声明。批量高危操作不该
  // 只靠按钮二段武装，必须有独立确认面（并在执行期就地展示进度与「停止」）。
  const [clearAllConfirmOpen, setClearAllConfirmOpen] = useState(false);
  const [clearAllCount, setClearAllCount] = useState(0);
  const [days, setDays] = useState(30);
  const [cleanupResult, setCleanupResult] = useState<{ deleted: number; failed: number; kept: number; aborted: boolean } | null>(null);
  // Soft keep-alive：组件本身常驻在 App 树里，关闭弹窗只是 return null，
  // 所有 useState 都还在。这里额外保存列表滚动位置，重开时恢复。
  const listRef = useRef<HTMLDivElement | null>(null);
  const savedScrollTop = useRef(0);

  const archiveScopeKey = useMemo(() => archived.map((s) => s.id).join('|'), [archived]);
  const archiveScopeDirtyRef = useRef(false);

  // 回车提交检索（与 GlobalSearchDialog 同口径：打字零请求、无防抖）；
  // scope 变化时也按已提交词重查，保证新归档/刚删除的会话与结果一致。
  const runSearch = useCallback((text: string, keepOnError = false) => {
    const q = text.trim();
    if (!q) {
      reqSeqRef.current += 1; // 作废在途请求，防止清空后旧结果回流。
      setRawHits([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    const seq = ++reqSeqRef.current;
    const sessionIds = useChatStore.getState().sessions.filter((s) => s.archived).map((s) => s.id);
    void (async () => {
      try {
        const hits = await window.cyberslots.sessionSearch({ query: q, limit: SEARCH_LIMIT, sessionIds });
        if (seq !== reqSeqRef.current) return;
        setRawHits(hits);
      } catch {
        if (seq !== reqSeqRef.current) return;
        if (!keepOnError) setRawHits([]);
      } finally {
        if (seq === reqSeqRef.current) setSearching(false);
      }
    })();
  }, []);

  const handleInputChange = (val: string): void => {
    setQuery(val);
    // 打字零请求：仅更新输入框视觉值；输入清空立即复位到全量归档列表，不等回车
    if (!val.trim()) {
      reqSeqRef.current += 1; // 作废在途请求，防止慢响应把结果写回
      setCommittedQuery('');
      setRawHits([]);
      setSearching(false);
    }
  };

  const cutoff = Date.now() - days * 86_400_000;
  const cleanupMatches = useMemo(
    () => sortedArchived.filter((s) => s.updatedAt < cutoff),
    [sortedArchived, cutoff],
  );
  const matchCount = cleanupMatches.length;
  // 过滤与高亮一律以已提交搜索词为准（输入框现值只是未提交的编辑态）。
  const q = committedQuery.trim().toLowerCase();
  // 输入框现值 ≠ 已提交词：结果已过时，列表变暗提示（与 GlobalSearchDialog 同口径）。
  const stale = isStaleSearch(query, committedQuery);
  const baseSessions = useMemo(
    () => (preview ? cleanupMatches : sortedArchived),
    [preview, cleanupMatches, sortedArchived],
  );
  const baseSessionIds = useMemo(() => new Set(baseSessions.map((s) => s.id)), [baseSessions]);
  const { filtered, hitsBySession } = useMemo(() => {
    if (!q) return { filtered: baseSessions, hitsBySession: new Map<string, SessionSearchResult>() };

    const map = new Map<string, SessionSearchResult>();
    for (const hit of rawHits) {
      if (!baseSessionIds.has(hit.sessionId)) continue;
      if (searchMode === 'titles' && hit.kind !== 'title') continue;
      if (searchMode === 'messages' && hit.kind !== 'content') continue;

      let result = map.get(hit.sessionId);
      if (!result) {
        result = { contentHits: [], totalMatches: 0 };
        map.set(hit.sessionId, result);
      }
      result.totalMatches += 1;
      if (hit.kind === 'title') result.titleHit = hit;
      else result.contentHits.push(hit);
    }
    return { filtered: baseSessions.filter((s) => map.has(s.id)), hitsBySession: map };
  }, [q, rawHits, searchMode, baseSessions, baseSessionIds]);
  const [groupByPosition, setGroupByPosition] = useState(true);
  const [flatLimit, setFlatLimit] = useState(FLAT_PAGE_SIZE);
  useEffect(() => {
    setFlatLimit(FLAT_PAGE_SIZE);
  }, [committedQuery, preview]);
  const chatLabel = t('chats');
  const wsById = useMemo(() => new Map(workspaces.map((w) => [w.id, w] as const)), [workspaces]);
  const groups = useMemo(
    () => buildArchivedGroups(filtered, workspaces, chatLabel, sortMode),
    [filtered, workspaces, chatLabel, sortMode],
  );
  const timestampBasis = archiveTimestampBasis(sortMode);
  const displayedFlat = useMemo(() => filtered.slice(0, flatLimit), [filtered, flatLimit]);
  const flatRemaining = filtered.length - displayedFlat.length;
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});

  const allGroupKeys = useMemo(() => groups.map(positionGroupFlowKey), [groups]);

  const allCollapsed = allGroupKeys.length > 0 && allGroupKeys.every((k) => !!collapsedGroups[k]);

  const toggleCollapseAll = (): void => {
    if (allCollapsed) {
      setCollapsedGroups({});
    } else {
      const next: Record<string, boolean> = {};
      for (const k of allGroupKeys) next[k] = true;
      setCollapsedGroups(next);
    }
  };

  const toggleGroup = (key: string): void => {
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };
  // 批量选择模式：开启后会话左侧出现选择框，支持按项目全选与批量删除/还原。
  const [batchMode, setBatchMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [batchRestoring, setBatchRestoring] = useState(false);
  const [batchDeleteConfirmOpen, setBatchDeleteConfirmOpen] = useState(false);

  const allFilteredIds = useMemo(() => filtered.map((s) => s.id), [filtered]);
  const allSelected = allFilteredIds.length > 0 && allFilteredIds.every((id) => selectedIds.has(id));
  const someSelected = allFilteredIds.some((id) => selectedIds.has(id));

  const toggleSelectOne = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const selectMultiple = useCallback((ids: string[], select: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (select) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }, []);

  const toggleSelectAll = useCallback(() => {
    if (allSelected) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of allFilteredIds) next.delete(id);
        return next;
      });
    } else {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of allFilteredIds) next.add(id);
        return next;
      });
    }
  }, [allSelected, allFilteredIds]);

  /** 删除流程执行器（唯一入口）——单飞闸口 + 逐条实时对账 + 进度 + 可中止。
   *  · 每条之前重查 live store：目标已不在归档态（被还原 / 被别处删掉）即跳过，
   *    杜绝「点了还原仍被删」的旧竞态；
   *  · 中止令牌只在两条之间检查，在途那一条自然收尾（IPC 无法半途取消）；
   *  · 单项失败不阻断其余，最后统一汇总（deleteSession 内部已落 rlog）。 */
  const runDeleteFlow = async (
    kind: DeleteFlowKind,
    targets: SessionMeta[],
    opts?: { key?: string; isTarget?: (fresh: SessionMeta) => boolean },
  ): Promise<DeleteOutcome | null> => {
    if (flowRef.current || targets.length === 0) return null;
    const key = opts?.key;
    const stillTarget = opts?.isTarget ?? ((s: SessionMeta) => s.archived);
    flowRef.current = { kind, key, current: 0, total: targets.length };
    abortRef.current = false;
    setAbortPending(false);
    setActiveFlow({ kind, key, current: 0, total: targets.length });
    let deleted = 0;
    let failed = 0;
    let processed = 0;
    for (const target of targets) {
      if (abortRef.current) break;
      const fresh = useChatStore.getState().sessions.find((s) => s.id === target.id);
      if (fresh && stillTarget(fresh)) {
        try {
          await useChatStore.getState().deleteSession(target.id);
          deleted += 1;
        } catch {
          failed += 1;
        }
      }
      processed += 1;
      setActiveFlow({ kind, key, current: processed, total: targets.length });
    }
    const aborted = abortRef.current;
    flowRef.current = null;
    abortRef.current = false;
    setAbortPending(false);
    setActiveFlow(null);
    return { kind, deleted, failed, kept: targets.length - deleted, aborted };
  };

  /** 「停止」：只置中止令牌，由执行器在两条之间收尾（在途那条不半途打断）。 */
  const requestAbort = (): void => {
    if (!flowRef.current) return;
    abortRef.current = true;
    setAbortPending(true);
  };

  const runBatchDelete = async (): Promise<void> => {
    if (deletingAny || selectedIds.size === 0) return;
    const targets = useChatStore.getState().sessions.filter((s) => selectedIds.has(s.id));
    const result = await runDeleteFlow('batch', targets);
    if (!result) return;
    setSelectedIds(new Set());
    setBatchDeleteConfirmOpen(false);
    setOutcome(result);
  };

  const runBatchRestore = async (): Promise<void> => {
    if (deletingAny || batchRestoring || selectedIds.size === 0) return;
    setBatchRestoring(true);
    try {
      const targets = [...selectedIds];
      for (const id of targets) {
        try {
          await useChatStore.getState().archiveSession(id, false);
        } catch {
          // 忽略单项异常
        }
      }
      setSelectedIds(new Set());
    } finally {
      setBatchRestoring(false);
    }
  };

  // 重开弹窗不查；只有归档范围变化才对账，失败时保留当前可见现场。
  useEffect(() => {
    if (open) {
      archiveScopeDirtyRef.current = false;
      runSearch(committedQuery, true);
    } else archiveScopeDirtyRef.current = true;
  }, [archiveScopeKey, runSearch]);
  useEffect(() => {
    if (open) runSearch(committedQuery);
  }, [committedQuery, runSearch]);

  // 关闭时不重置浏览状态：搜索词、按天清理面板、天数、预览模式都保留，
  // 重开归档弹窗应回到离开前的样子。只清理「确认弹窗」这类瞬态，避免
  // 重开时突然弹出一个旧确认框。
  useEffect(() => {
    if (open) {
      if (archiveScopeDirtyRef.current) {
        archiveScopeDirtyRef.current = false;
        runSearch(committedQuery, true);
      }
      // 列表 DOM 已重新挂载，恢复上次滚动位置（soft keep-alive）。
      const el = listRef.current;
      if (el) el.scrollTop = savedScrollTop.current;
    } else {
      if (listRef.current) savedScrollTop.current = listRef.current.scrollTop;
      setConfirmOpen(false);
      setClearAllConfirmOpen(false);
      setBatchDeleteConfirmOpen(false);
      setBatchMode(false);
      setSelectedIds(new Set());
    }
  }, [open]);

  // 编辑/输入类弹窗策略：归档弹窗禁止 click-outside 关闭，只允许
  // 关闭按钮或 Esc。任一删除流程进行中连 Esc/关闭按钮也一并拦截。
  const closeModal = (): void => {
    if (deletingAny) return;
    setBatchMode(false);
    setSelectedIds(new Set());
    setBatchDeleteConfirmOpen(false);
    setOutcome(null);
    useChatStore.setState({ archivedOpen: false });
  };
  const close = (): void => {
    if (deletingAny) return;
    if (clearAllConfirmOpen) {
      setClearAllConfirmOpen(false);
      return;
    }
    if (batchDeleteConfirmOpen) {
      setBatchDeleteConfirmOpen(false);
      return;
    }
    if (confirmOpen) {
      setConfirmOpen(false);
      return;
    }
    if (batchMode) {
      setBatchMode(false);
      setSelectedIds(new Set());
      return;
    }
    closeModal();
  };
  // 分类 tab 的命中计数：只看当前归档范围（普通/按天预览子集）内的命中。
  const searchCounts = useMemo(() => {
    let titles = 0;
    let messages = 0;
    for (const hit of rawHits) {
      if (!baseSessionIds.has(hit.sessionId)) continue;
      if (hit.kind === 'title') titles += 1;
      else messages += 1;
    }
    return { all: titles + messages, titles, messages };
  }, [rawHits, baseSessionIds]);
  useEscClose(open, close);
  const { mounted, stage } = useOverlayTransition(open, MOTION_MODAL);
  const confirmTransition = useOverlayTransition(confirmOpen, MOTION_MODAL);
  const clearAllConfirmTransition = useOverlayTransition(clearAllConfirmOpen, MOTION_MODAL);
  const batchConfirmTransition = useOverlayTransition(batchDeleteConfirmOpen, MOTION_MODAL);
  // airspace：归档管理整页弹窗（含其确认层）；view 类 reason 不渲染提示。
  useAirspaceLayer(mounted, 'view', 'view.archived');

  if (!mounted) return null;

  const openConfirm = (): void => {
    if (deletingAny || matchCount === 0) return;
    setCleanupResult(null);
    setConfirmCount(matchCount);
    setConfirmOpen(true);
  };

  /** 「清空全部」入口：先弹独立确认面（数量 + 不可恢复 + 可中止声明）。 */
  const openClearAllConfirm = (): void => {
    if (deletingAny || archived.length === 0) return;
    setOutcome(null);
    setClearAllCount(archived.length);
    setClearAllConfirmOpen(true);
  };

  /** 一键清空全部已归档 —— 取全量快照重过滤，走统一执行器（互斥 + 进度 + 可中止）。
   *  单项失败不阻断其余（脏 worktree 会话会由 deleteSession 兜底弹确认框）。 */
  const clearAll = async (): Promise<void> => {
    const targets = useChatStore.getState().sessions.filter((s) => s.archived);
    const result = await runDeleteFlow('clearAll', targets);
    setClearAllConfirmOpen(false);
    if (result) setOutcome(result);
  };

  /** 清理 N 天前的归档会话 —— 物理删除，逐条执行（互斥 + 进度 + 可中止）；
   *  失败项与被中止的剩余项都汇总后可重试。 */
  const runCleanup = async (): Promise<void> => {
    if (deletingAny) return;
    setCleanupResult(null);
    // 重试时确认弹窗标题同步到剩余数量；首次执行 matchCount 与 confirmCount 一致。
    setConfirmCount(matchCount);
    const deadline = Date.now() - days * 86_400_000;
    const targets = useChatStore.getState().sessions.filter((s) => s.archived && s.updatedAt < deadline);
    const result = await runDeleteFlow('cleanup', targets, {
      // 实时对账：期间被还原、或已被改到截止线之后的会话不再删除。
      isTarget: (fresh) => fresh.updatedAt < deadline,
    });
    if (!result) return;
    setCleanupResult({
      deleted: result.deleted,
      failed: result.failed,
      kept: result.kept,
      aborted: result.aborted,
    });
    if (!result.aborted && result.failed === 0) {
      setPreview(false);
      setConfirmOpen(false);
    }
  };

  /** 单行删除（worktree 感知的 requestDeleteSession）：同样纳入互斥闸，
   *  在途时其余入口全锁，避免与批量流程并发删除同一条。 */
  const runRowDelete = async (id: string): Promise<void> => {
    if (flowRef.current) return;
    flowRef.current = { kind: 'row', key: id, current: 0, total: 1 };
    setActiveFlow({ kind: 'row', key: id, current: 0, total: 1 });
    try {
      await useChatStore.getState().requestDeleteSession(id);
    } catch {
      // requestDeleteSession 内部已记 rlog（脏 worktree 会弹确认框交用户决策）。
    } finally {
      flowRef.current = null;
      setActiveFlow(null);
    }
  };

  /** 清空本组：收集谓词与分组同源（由 GroupBlock 传入），循环由统一执行器编排，
   *  组头就地显示进度与「停止」。 */
  const runGroupClear = async (key: string, collect: () => SessionMeta[]): Promise<void> => {
    const result = await runDeleteFlow('group', collect(), { key });
    if (result) setOutcome(result);
  };

  /** 打开命中项：与 GlobalSearchDialog 同构 —— 选中会话，若命中具体消息则
   *  发出一次性 searchHighlight 信号，由 ChatView 滚动定位并闪烁。 */
  const openHit = (sessionId: string, messageId?: string): void => {
    useChatStore.getState().selectSession(sessionId);
    if (messageId) {
      useChatStore.setState({
        searchHighlight: {
          sessionId,
          messageId,
          query: committedQuery.trim(),
          nonce: ++searchNonce,
        },
      });
    }
    closeModal();
  };

  return (
    <>
      {createPortal(
        <div data-airspace-safe="archived-view-overlay" className={`fixed inset-0 z-40 flex items-center justify-center modal-backdrop ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}>
          {/* 固定 80vh 高（不用 max-h）——搜索/过滤时结果数变化不再引起弹窗高度跳动；
              列表区 flex-1 吸收剩余空间自行滚动。
              编辑/输入类弹窗：遮罩不挂 click-outside，只有关闭按钮 / Esc 可关。 */}
          <div
            className={`flex h-[80vh] w-[600px] flex-col overflow-hidden rounded-modal border border-line bg-bg shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
          >
            <div className="flex items-center justify-between px-5 pb-1 pt-4">
              <span className="flex items-center gap-2 text-sm font-semibold">
                <Archive size={15} /> {t('archivedTitle')}
                {archived.length > 0 && <span className="text-[11px] font-normal text-ink-faint">{archived.length}</span>}
              </span>
              <span className="flex items-center gap-1">
                {archived.length > 0 && (
                  <>
                    {clearingAll && activeFlow ? (
                      <DeleteProgressInline progress={activeFlow} pending={abortPending} onAbort={requestAbort} />
                    ) : (
                      <Tip content={t('archivedClearAll')}>
                        <button
                          type="button"
                          onClick={openClearAllConfirm}
                          disabled={deletingAny}
                          className="flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-ink-faint transition hover:bg-bg-active hover:text-err disabled:cursor-default disabled:opacity-40"
                        >
                          <Trash2 size={14} />
                          <span>{t('archivedClearAll')}</span>
                        </button>
                      </Tip>
                    )}
                    <Tip content={batchMode ? t('archivedBatchExit') : t('archivedBatchSelect')}>
                      <button
                        type="button"
                        aria-label={batchMode ? t('archivedBatchExit') : t('archivedBatchSelect')}
                        disabled={deletingAny}
                        onClick={() => {
                          setBatchMode(!batchMode);
                          setSelectedIds(new Set());
                        }}
                        className={`rounded-md p-1 transition hover:bg-bg-hover disabled:cursor-default disabled:opacity-40 ${batchMode ? 'bg-accent/15 text-accent' : 'text-ink-faint hover:text-ink'}`}
                      >
                        <CheckSquare size={15} />
                      </button>
                    </Tip>
                    <Tip content={t('archivedCleanup')}>
                      <button
                        disabled={deletingAny}
                        onClick={() => {
                          setCleanupOpen(!cleanupOpen);
                          setCleanupResult(null);
                          if (cleanupOpen) setPreview(false);
                        }}
                        className={`rounded-md p-1 transition hover:bg-bg-hover disabled:cursor-default disabled:opacity-40 ${cleanupOpen ? 'text-accent' : 'text-ink-faint hover:text-ink'}`}
                      >
                        <CalendarX2 size={15} />
                      </button>
                    </Tip>
                  </>
                )}
                <Tip content={t('close')}>
                  <button
                    onClick={closeModal}
                    disabled={deletingAny}
                    aria-label={t('close')}
                    className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95 disabled:cursor-default disabled:opacity-40"
                  >
                    <X size={16} />
                  </button>
                </Tip>
              </span>
            </div>
            <div className="px-5 pb-2 text-[11.5px] leading-5 text-ink-faint">{t('archivedHint')}</div>

            {archived.length > 0 && (
              <div className="px-5 pb-2">
                <div className="flex items-center gap-2 rounded-xl border border-line/60 bg-bg-input px-3 py-1.5 shadow-sm">
                  <Search size={14} className="shrink-0 self-center text-ink-faint" />
                  <input
                    autoFocus
                    value={query}
                    onChange={(e) => handleInputChange(e.target.value)}
                    onKeyDown={(e) => {
                      // 回车提交搜索（打字零请求）；与全局搜索同一意图判定真源。
                      if (e.key === 'Enter' && searchEnterIntent(query, committedQuery) === 'run') {
                        e.preventDefault();
                        setCommittedQuery(query.trim());
                        return;
                      }
                      // 有关键词时 Esc 先清空过滤（阻止冒泡，以免直接关掉整个弹窗）。
                      if (e.key === 'Escape' && query) {
                        e.stopPropagation();
                        handleInputChange('');
                      }
                    }}
                    placeholder={preview ? t('archivedCleanupSearch') : t('searchPlaceholder')}
                    className="min-w-0 flex-1 bg-transparent text-ui text-ink outline-none placeholder:text-ink-faint"
                  />
                  {searching && (
                    <span className="shrink-0 self-center">
                      <BrandSpinner size={13} color="var(--accent)" />
                    </span>
                  )}
                  {query && (
                    <button
                      onClick={() => handleInputChange('')}
                      className="shrink-0 self-center rounded-md p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                    >
                      <X size={12} />
                    </button>
                  )}
                  <div className="ml-0.5 flex shrink-0 items-center gap-0.5 border-l border-line/60 pl-1.5">
                    <SearchModeButton
                      active={searchMode === 'all'}
                      label={t('searchAll')}
                      count={searchCounts.all}
                      showCount={!!q}
                      onClick={() => setSearchMode('all')}
                    />
                    <SearchModeButton
                      active={searchMode === 'titles'}
                      label={t('searchTitlesOnly')}
                      count={searchCounts.titles}
                      showCount={!!q}
                      onClick={() => setSearchMode('titles')}
                    />
                    <SearchModeButton
                      active={searchMode === 'messages'}
                      label={t('searchMessagesOnly')}
                      count={searchCounts.messages}
                      showCount={!!q}
                      onClick={() => setSearchMode('messages')}
                    />
                  </div>
                </div>

                <div className="mt-2 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <div className="flex items-center rounded-lg border border-line/60 bg-bg-input p-0.5">
                      <button
                        type="button"
                        aria-pressed={groupByPosition}
                        onClick={() => setGroupByPosition(true)}
                        className={`flex h-[22px] items-center gap-1 rounded-md px-2 text-[11px] font-medium transition ${
                          groupByPosition ? 'bg-bg-active text-ink shadow-xs' : 'text-ink-faint hover:text-ink-soft'
                        }`}
                      >
                        <Folder size={11} className="shrink-0" />
                        <span>{t('viewFolders')}</span>
                      </button>
                      <button
                        type="button"
                        aria-pressed={!groupByPosition}
                        onClick={() => setGroupByPosition(false)}
                        className={`flex h-[22px] items-center gap-1 rounded-md px-2 text-[11px] font-medium transition ${
                          !groupByPosition ? 'bg-bg-active text-ink shadow-xs' : 'text-ink-faint hover:text-ink-soft'
                        }`}
                      >
                        <List size={11} className="shrink-0" />
                        <span>{t('viewFlat')}</span>
                      </button>
                    </div>
                    {groupByPosition && allGroupKeys.length > 1 && (
                      <IconButton
                        onClick={toggleCollapseAll}
                        className="flex items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                        bare
                        label={allCollapsed ? t('expandAll') : t('collapseAll')}
                      >
                        <ChevronsUpDown size={13} className="shrink-0" />
                        <span>{allCollapsed ? t('expandAll') : t('collapseAll')}</span>
                      </IconButton>
                    )}
                  </div>
                  <Select
                    value={sortMode}
                    onChange={(v) => setSortMode(v as ArchiveSortMode)}
                    className="h-[26px] shrink-0 cursor-pointer rounded-lg border border-line bg-bg-input px-2.5 text-[11.5px] text-ink-soft outline-none transition hover:border-line/80 hover:text-ink focus:border-accent"
                    aria-label={t('archivedSort')}
                  >
                    <option value="archived-desc">{t('archivedSortRecent')}</option>
                    <option value="archived-asc">{t('archivedSortOldest')}</option>
                    <option value="updated-desc">{t('archivedSortUpdatedDesc')}</option>
                    <option value="updated-asc">{t('archivedSortUpdatedAsc')}</option>
                    <option value="created-desc">{t('archivedSortCreatedDesc')}</option>
                    <option value="created-asc">{t('archivedSortCreatedAsc')}</option>
                    <option value="title-asc">{t('archivedSortTitleAsc')}</option>
                    <option value="title-desc">{t('archivedSortTitleDesc')}</option>
                  </Select>
                </div>
                {batchMode && (
                  <div className="mt-2 flex items-center justify-between rounded-xl border border-accent/30 bg-accent/5 px-3 py-1.5 shadow-xs">
                    <div className="flex items-center gap-2">
                      <div
                        role="button"
                        tabIndex={0}
                        aria-disabled={deletingAny}
                        onClick={() => {
                          if (!deletingAny) toggleSelectAll();
                        }}
                        onKeyDown={(e) => {
                          if (deletingAny) return;
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            toggleSelectAll();
                          }
                        }}
                        className={`flex select-none items-center gap-1.5 text-[11.5px] font-medium text-ink transition hover:text-accent ${deletingAny ? 'cursor-default opacity-50' : 'cursor-pointer'}`}
                      >
                        <SelectionCircle
                          state={allSelected ? 'checked' : someSelected ? 'indeterminate' : 'unchecked'}
                        />
                        <span>{t('archivedBatchSelected', { n: selectedIds.size })}</span>
                      </div>
                      <button
                        type="button"
                        onClick={toggleSelectAll}
                        disabled={deletingAny}
                        className="rounded-md px-1.5 py-0.5 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:cursor-default disabled:opacity-40"
                      >
                        {allSelected ? t('deselectAll') : t('selectAll')}
                      </button>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {selectedIds.size > 0 && (
                        <>
                          <button
                            type="button"
                            onClick={() => void runBatchRestore()}
                            disabled={deletingAny || batchRestoring}
                            className="flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11.5px] font-medium text-accent transition hover:bg-accent/15 disabled:cursor-default disabled:opacity-50"
                          >
                            <ArchiveRestore size={13} />
                            <span>{t('archivedBatchRestore', { n: selectedIds.size })}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setBatchDeleteConfirmOpen(true)}
                            disabled={deletingAny}
                            className="flex items-center gap-1 rounded-lg bg-err/10 px-2.5 py-1 text-[11.5px] font-medium text-err transition hover:bg-err/20 disabled:cursor-default disabled:opacity-50"
                          >
                            <Trash2 size={13} />
                            <span>{t('archivedBatchDelete', { n: selectedIds.size })}</span>
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setBatchMode(false);
                          setSelectedIds(new Set());
                        }}
                        disabled={deletingAny}
                        className="rounded-lg px-2 py-1 text-[11.5px] text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:cursor-default disabled:opacity-40"
                      >
                        {t('archivedBatchExit')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {archived.length > 0 && (
              <CollapsibleGroup expanded={cleanupOpen}>
                {/* 行内混排对齐（规范配方）：行内容高定死 24px —— 输入框 h-[24px]、
                    删除按钮内在高 ≈24px（py-1 + 11px 文字）；文本 spans 一律
                    leading-[24px] 让文本盒填满行（最高项不是文字时必须显式行高，
                    否则 baseline 文本组顶格打包、self-center 控件居中，二者错位）。
                    非文本项（输入框 / 按钮wrapper）挂 self-center。 */}
                <div className="flex items-baseline gap-1.5 px-5 pb-1 text-[11.5px] text-ink-soft">
                  <span className="shrink-0 leading-[26px]">{t('archivedCleanupPrefix')}</span>
                  <input
                    type="number"
                    min={1}
                    value={days}
                    onChange={(e) => {
                      setDays(Math.max(1, Math.floor(Number(e.target.value)) || 30));
                      setCleanupResult(null);
                    }}
                    className="h-[26px] w-14 shrink-0 self-center rounded-lg border border-line bg-bg-input px-1.5 text-center text-[11.5px] tabular-nums leading-none text-ink outline-none focus:border-accent"
                  />
                  <span className="shrink-0 leading-[26px]">{t('archivedCleanupSuffix')}</span>
                  <span className="min-w-0 flex-1 truncate text-right leading-[26px] text-ink-faint">
                    {cleanupResult !== null
                      ? t('archivedCleanupDone', { n: cleanupResult.deleted })
                      : t('archivedCleanupMatch', { n: matchCount })}
                  </span>
                  {cleanupResult === null && matchCount > 0 && (
                    <button
                      onClick={openConfirm}
                      disabled={deletingAny}
                      className="flex h-[26px] shrink-0 items-center gap-1 self-center rounded-lg px-2 py-1 text-[11.5px] text-ink-faint transition hover:bg-bg-active hover:text-err disabled:cursor-default disabled:opacity-50"
                    >
                      <Trash2 size={14} />
                      <span>{t('archivedCleanupRun')}</span>
                    </button>
                  )}
                </div>
                {cleanupResult && (cleanupResult.failed > 0 || cleanupResult.aborted) ? (
                  <div className="flex items-center gap-2 px-5 pb-2">
                    <button
                      onClick={openConfirm}
                      disabled={deletingAny || matchCount === 0}
                      className="shrink-0 rounded-lg px-2 py-0.5 text-[11px] text-err transition hover:bg-bg-active disabled:cursor-default disabled:opacity-50"
                    >
                      {t('archivedCleanupRetry', { n: matchCount })}
                    </button>
                  </div>
                ) : cleanupResult === null && matchCount > 0 && !preview && !deletingAny ? (
                  <div className="px-5 pb-2">
                    <button
                      onClick={() => setPreview(true)}
                      disabled={deletingAny}
                      className="flex h-[26px] items-center gap-1.5 rounded-lg px-2 text-[11.5px] text-accent transition hover:bg-bg-hover disabled:cursor-default disabled:opacity-40"
                    >
                      <Eye size={13} />
                      {t('archivedCleanupPreview', { n: matchCount })}
                    </button>
                  </div>
                ) : null}
              </CollapsibleGroup>
            )}

            {archived.length > 0 && preview && (
              <div className="mx-5 mb-2 rounded-xl border border-warn/30 bg-warn/10 px-3.5 py-2.5 shadow-sm">
                <div className="flex items-center gap-1.5">
                  <CalendarX2 size={13} className="shrink-0 text-warn" />
                  <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-warn">
                    {matchCount > 0
                      ? t('archivedCleanupPreviewTitle', { n: matchCount })
                      : t('archivedCleanupPreviewEmpty', { n: days })}
                  </span>
                  <button
                    onClick={() => setPreview(false)}
                    disabled={deletingAny}
                    className="shrink-0 rounded-lg px-2 py-0.5 text-[11px] text-warn transition hover:bg-bg-hover hover:text-ink disabled:cursor-default disabled:opacity-40"
                  >
                    {t('archivedCleanupPreviewExit')}
                  </button>
                </div>
                {matchCount > 0 && (
                  <>
                    <div className="mt-1 text-[11px] leading-4 text-ink-soft">
                      {t('archivedCleanupCutoff', { cutoff: formatCutoff(cutoff) })}
                    </div>
                    {q && filtered.length !== matchCount && (
                      <div className="mt-0.5 text-[11px] leading-4 text-ink-soft">
                        {t('archivedCleanupPreviewFiltered', { shown: filtered.length, total: matchCount })}
                      </div>
                    )}
                    <div className="mt-1 text-[11px] leading-4 text-ink-faint">
                      {t('archivedCleanupScope', { n: matchCount })}
                    </div>
                  </>
                )}
              </div>
            )}

            {outcome && <DeleteOutcomeBanner outcome={outcome} onDismiss={() => setOutcome(null)} />}

            <div
              ref={listRef}
              onScroll={(e) => {
                if (!groupByPosition && flatLimit < filtered.length) {
                  const el = e.currentTarget;
                  if (el.scrollHeight - el.scrollTop - el.clientHeight < 300) {
                    setFlatLimit((prev) => Math.min(prev + FLAT_PAGE_SIZE, filtered.length));
                  }
                }
              }}
              className={`min-h-0 flex-1 overflow-y-auto px-3.5 pb-3 transition-opacity ${stale ? 'opacity-55' : ''}`}
            >
              {q && searching && (
                <div className="flex items-center justify-center gap-2 py-3 text-[11px] text-ink-faint">
                  <BrandSpinner size={13} color="var(--accent)" />
                  <span>{t('archivedSearchLoading')}</span>
                </div>
              )}
              {/* 脏态提示：输入未提交的新词，当前展示的结果属于旧搜索词 */}
              {stale && (
                <div className="flex items-center justify-center gap-1.5 py-1 text-[11.5px] text-ink-faint">
                  <CornerDownLeft size={12} className="self-center" />
                  <span>{t('searchPressEnter')}</span>
                </div>
              )}
              {archived.length === 0 ? (
                <div className="flex h-full items-center justify-center text-ui text-ink-faint">{t('archivedEmpty')}</div>
              ) : preview && cleanupMatches.length === 0 ? (
                <div className="flex h-full items-center justify-center text-ui text-ink-faint">
                  {t('archivedCleanupPreviewEmpty', { n: days })}
                </div>
              ) : q && searching && filtered.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 text-ui text-ink-faint">
                  <BrandSpinner size={16} color="var(--brand-star)" />
                  <span>{t('archivedSearchLoading')}</span>
                </div>
              ) : filtered.length === 0 ? (
                <div className="flex h-full items-center justify-center text-ui text-ink-faint">{t('searchNoResults')}</div>
              ) : groupByPosition ? (
                <>
                  {groups.map((group) => {
                    const flowKey = positionGroupFlowKey(group);
                    const ws = group.workspaceId ? wsById.get(group.workspaceId) : undefined;
                    const hint =
                      group.kind === 'workspace'
                        ? ws && ws.folders.length > 0
                          ? ws.folders.join('\n')
                          : t('workspaces')
                        : group.kind === 'project'
                          ? group.cwd
                          : undefined;
                    const icon =
                      group.kind === 'workspace' ? (
                        <Layers size={12} />
                      ) : group.kind === 'project' ? (
                        <Folder size={12} />
                      ) : (
                        <MessageCircle size={12} />
                      );
                    return (
                      <GroupBlock
                        key={flowKey}
                        icon={icon}
                        label={group.label}
                        hint={hint}
                        sessions={group.sessions}
                        timestampBasis={timestampBasis}
                        searchResults={hitsBySession}
                        searchMode={searchMode}
                        searchQuery={committedQuery}
                        onOpenHit={openHit}
                        collect={() => {
                          const validWsIds = new Set(
                            (useChatStore.getState().settings?.workspaces ?? []).map((w) => w.id),
                          );
                          return useChatStore
                            .getState()
                            .sessions.filter(
                              (s) => s.archived && matchesPositionGroup(s, group, validWsIds, sessionProjectKey),
                            );
                        }}
                        flowKey={flowKey}
                        locked={deletingAny}
                        activeFlow={activeFlow}
                        abortPending={abortPending}
                        onAbort={requestAbort}
                        onClearGroup={(collect) => void runGroupClear(flowKey, collect)}
                        onDeleteRow={(id) => void runRowDelete(id)}
                        collapsed={!!collapsedGroups[flowKey]}
                        onToggleCollapse={() => toggleGroup(flowKey)}
                        onOpen={closeModal}
                        batchMode={batchMode}
                        selectedIds={selectedIds}
                        onToggleSelect={toggleSelectOne}
                        onSelectMultiple={selectMultiple}
                      />
                    );
                  })}
                </>
              ) : (
                <div className="pt-1">
                  {displayedFlat.map((meta) => (
                    <ArchivedRow
                      key={meta.id}
                      meta={meta}
                      timestampBasis={timestampBasis}
                      positionBadge={resolveFlatPositionBadge(meta, wsById, chatLabel)}
                      result={hitsBySession.get(meta.id)}
                      searchMode={searchMode}
                      searchQuery={committedQuery}
                      onOpen={closeModal}
                      onOpenHit={openHit}
                      batchMode={batchMode}
                      selected={selectedIds.has(meta.id)}
                      onToggleSelect={toggleSelectOne}
                      locked={deletingAny}
                      busy={activeFlow?.kind === 'row' && activeFlow.key === meta.id}
                      onDelete={(id) => void runRowDelete(id)}
                    />
                  ))}
                  {flatRemaining > 0 && (
                    <button
                      type="button"
                      onClick={() => setFlatLimit((prev) => prev + FLAT_PAGE_SIZE)}
                      className="mt-1 flex w-full items-center justify-center rounded-xl py-2 text-[11.5px] text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                    >
                      {t('sidebarShowMoreRest', { n: flatRemaining })}
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>,
        document.body,
      )}
      {clearAllConfirmTransition.mounted &&
        createPortal(
          <div data-airspace-safe="archived-view-overlay" className={`fixed inset-0 z-50 flex items-center justify-center modal-backdrop ${clearAllConfirmTransition.stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}>
            <div
              className={`w-[420px] overflow-hidden rounded-modal border border-line bg-bg shadow-2xl ${clearAllConfirmTransition.stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
            >
              <div className="flex items-start gap-3 px-5 pt-4">
                <span className="mt-0.5 shrink-0 rounded-xl bg-err/15 p-2 text-err">
                  <Trash2 size={15} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold text-ink">
                    {t('archivedClearAllConfirmTitle', { n: clearAllCount })}
                  </div>
                  <div className="mt-1 text-[11.5px] leading-5 text-ink-soft">{t('archivedClearAllConfirmBody')}</div>
                  <div className="mt-1 text-[11px] leading-4 text-ink-faint">{t('archivedDeleteAbortHint')}</div>
                </div>
              </div>
              <div className="flex items-center justify-end gap-2 px-5 pb-4 pt-4">
                {clearingAll && activeFlow ? (
                  <DeleteProgressInline progress={activeFlow} pending={abortPending} onAbort={requestAbort} />
                ) : (
                  <>
                    <button
                      onClick={() => setClearAllConfirmOpen(false)}
                      className="rounded-xl px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                    >
                      {t('archivedCleanupCancel')}
                    </button>
                    <button
                      onClick={() => void clearAll()}
                      className="rounded-xl bg-err px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90"
                    >
                      {t('archivedCleanupConfirmRun')}
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>,
          document.body,
        )}
      {confirmTransition.mounted &&
        createPortal(
          <div data-airspace-safe="archived-view-overlay" className={`fixed inset-0 z-50 flex items-center justify-center modal-backdrop ${confirmTransition.stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}>
            <div
              className={`w-[420px] overflow-hidden rounded-modal border border-line bg-bg shadow-2xl ${confirmTransition.stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
            >
              <div className="flex items-start gap-3 px-5 pt-4">
                <span className="mt-0.5 shrink-0 rounded-xl bg-err/15 p-2 text-err">
                  <Trash2 size={15} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold text-ink">
                    {t('archivedCleanupConfirmTitle', { n: confirmCount })}
                  </div>
                  <div className="mt-1 text-[11.5px] leading-5 text-ink-soft">{t('archivedCleanupConfirmBody')}</div>
                  <div className="mt-1 text-[11px] leading-4 text-ink-faint">{t('archivedDeleteAbortHint')}</div>
                  {cleanupResult?.aborted ? (
                    <div className="mt-2 text-[11px] leading-4 text-warn">
                      {t('archivedAbortSummary', { deleted: cleanupResult.deleted, kept: cleanupResult.kept })}
                    </div>
                  ) : cleanupResult?.failed ? (
                    <div className="mt-2 text-[11px] leading-4 text-err">
                      {t('archivedCleanupFailedPartial', { deleted: cleanupResult.deleted, failed: cleanupResult.failed })}
                    </div>
                  ) : null}
                </div>
              </div>
              <div className="flex items-center justify-end gap-2 px-5 pb-4 pt-4">
                {cleaning && activeFlow ? (
                  <DeleteProgressInline progress={activeFlow} pending={abortPending} onAbort={requestAbort} />
                ) : cleanupResult && (cleanupResult.failed > 0 || cleanupResult.aborted) ? (
                  <>
                    <button
                      onClick={() => setConfirmOpen(false)}
                      className="rounded-xl px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                    >
                      {t('archivedCleanupCancel')}
                    </button>
                    <button
                      onClick={() => void runCleanup()}
                      className="rounded-xl bg-err px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90"
                    >
                      {t('archivedCleanupRetry', { n: matchCount })}
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      onClick={() => setConfirmOpen(false)}
                      className="rounded-xl px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                    >
                      {t('archivedCleanupCancel')}
                    </button>
                    <button
                      onClick={() => void runCleanup()}
                      className="rounded-xl bg-err px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90"
                    >
                      {t('archivedCleanupConfirmRun')}
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>,
          document.body,
        )}
      {batchConfirmTransition.mounted &&
        createPortal(
          <div data-airspace-safe="archived-view-overlay" className={`fixed inset-0 z-50 flex items-center justify-center modal-backdrop ${batchConfirmTransition.stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}>
            <div
              className={`w-[420px] overflow-hidden rounded-modal border border-line bg-bg shadow-2xl ${batchConfirmTransition.stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
            >
              <div className="flex items-start gap-3 px-5 pt-4">
                <span className="mt-0.5 shrink-0 rounded-xl bg-err/15 p-2 text-err">
                  <Trash2 size={15} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold text-ink">
                    {t('archivedBatchDeleteConfirmTitle', { n: selectedIds.size })}
                  </div>
                  <div className="mt-1 text-[11.5px] leading-5 text-ink-soft">{t('archivedBatchDeleteConfirmBody')}</div>
                  <div className="mt-1 text-[11px] leading-4 text-ink-faint">{t('archivedDeleteAbortHint')}</div>
                </div>
              </div>
              <div className="flex items-center justify-end gap-2 px-5 pb-4 pt-4">
                {batchDeleting && activeFlow ? (
                  <DeleteProgressInline progress={activeFlow} pending={abortPending} onAbort={requestAbort} />
                ) : (
                  <>
                    <button
                      onClick={() => setBatchDeleteConfirmOpen(false)}
                      className="rounded-xl px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                    >
                      {t('archivedCleanupCancel')}
                    </button>
                    <button
                      onClick={() => void runBatchDelete()}
                      className="rounded-xl bg-err px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90"
                    >
                      {t('archivedCleanupConfirmRun')}
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

// ------------------------------------------------------------- delete widgets

/** 删除进度指示（标题栏 / 组头 / 确认弹窗底部共用）：`正在删除 142/688` + 「停止」。
 *  中止只在两条之间生效（在途那一条自然收尾），点后按钮置灰防连点。 */
function DeleteProgressInline({
  progress,
  pending,
  onAbort,
}: {
  progress: { current: number; total: number };
  pending: boolean;
  onAbort: () => void;
}): JSX.Element {
  const t = useT();
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-ink-soft">
      <BrandSpinner size={13} color="var(--accent)" />
      <span className="tabular-nums">
        {t('archivedDeletingProgress', { current: progress.current, total: progress.total })}
      </span>
      <button
        type="button"
        onClick={onAbort}
        disabled={pending}
        className="rounded-md bg-err/10 px-1.5 py-0.5 text-[10.5px] font-medium text-err transition hover:bg-err/20 disabled:cursor-default disabled:opacity-50"
      >
        {t('archivedAbortDelete')}
      </button>
    </span>
  );
}

/** 批量删除收尾条：成功 / 部分失败 / 已中止都如实展示（绝不静默吞掉失败项），
 *  可手动关掉；新流程开始或关窗时自动清空。 */
function DeleteOutcomeBanner({
  outcome,
  onDismiss,
}: {
  outcome: DeleteOutcome;
  onDismiss: () => void;
}): JSX.Element {
  const t = useT();
  const warn = outcome.aborted || outcome.failed > 0;
  return (
    <div className="mx-5 mb-2 flex items-center gap-1.5 rounded-xl border border-line/60 bg-bg-panel/60 px-3 py-1.5 text-[11.5px] shadow-xs">
      <Trash2 size={13} className={`shrink-0 ${warn ? 'text-warn' : 'text-accent'}`} />
      <span className={`min-w-0 flex-1 truncate ${warn ? 'text-warn' : 'text-ink-soft'}`}>
        {outcome.aborted
          ? t('archivedAbortSummary', { deleted: outcome.deleted, kept: outcome.kept })
          : outcome.failed > 0
            ? t('archivedCleanupFailedPartial', { deleted: outcome.deleted, failed: outcome.failed })
            : t('archivedCleanupDone', { n: outcome.deleted })}
      </span>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={t('close')}
        className="shrink-0 rounded-md p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
      >
        <X size={12} />
      </button>
    </div>
  );
}

// ------------------------------------------------------------- sorting

function archiveTimestampBasis(mode: ArchiveSortMode): ArchiveTimestampBasis {
  if (mode.startsWith('title')) return 'title';
  if (mode.startsWith('created')) return 'created';
  if (mode.startsWith('archived')) return 'archived';
  return 'updated';
}

function sortArchived(list: SessionMeta[], mode: ArchiveSortMode): SessionMeta[] {
  const base = archiveTimestampBasis(mode);
  const ascending = mode.endsWith('-asc');
  return [...list].sort((a, b) => {
    let diff = 0;
    if (base === 'title') {
      diff = a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' });
    } else if (base === 'archived') {
      diff = (a.archivedAt ?? a.updatedAt) - (b.archivedAt ?? b.updatedAt);
    } else {
      diff = (base === 'created' ? a.createdAt : a.updatedAt) - (base === 'created' ? b.createdAt : b.updatedAt);
    }
    return ascending ? diff : -diff;
  });
}

// ------------------------------------------------------------- grouping

function positionGroupFlowKey(group: Pick<PositionSessionGroup<unknown>, 'key'>): string {
  return group.key || '__chats__';
}

/** 复用 `@shared/sessionTree` 的 `groupSessionsByPosition`：workspace / project /
 *  chat 平级按入参已排好的顺序自然生成组序（「最近归档」下谁最新谁排第一组，不再让
 *  静态工作区压过近期项目）；标题正/倒序时组间同步按组名排序（与手机端 ArchivePage 同构）。 */
function buildArchivedGroups(
  sorted: SessionMeta[],
  workspaces: WorkspaceInfo[],
  chatLabel: string,
  sortMode: ArchiveSortMode,
): PositionSessionGroup<SessionMeta>[] {
  const result = groupSessionsByPosition(sorted, workspaces, {
    chatLabel,
    projectKeyOf: sessionProjectKey,
  });
  if (sortMode === 'title-asc') {
    result.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' }));
  } else if (sortMode === 'title-desc') {
    result.sort((a, b) => b.label.localeCompare(a.label, undefined, { numeric: true, sensitivity: 'base' }));
  }
  return result;
}

interface FlatPositionBadge {
  kind: PositionGroupKind;
  label: string;
}

/** 平铺模式下单行的归属标识（与 `groupSessionsByPosition` 同口径，且遵循契约 47 严禁泄露 chat 临时目录）。 */
function resolveFlatPositionBadge(
  meta: SessionMeta,
  wsById: ReadonlyMap<string, WorkspaceInfo>,
  chatLabel: string,
): FlatPositionBadge {
  const ws = meta.workspaceId ? wsById.get(meta.workspaceId) : undefined;
  if (ws) return { kind: 'workspace', label: ws.name };
  const raw = meta.chatMode === 'work' ? sessionProjectKey(meta) : '';
  if (raw) return { kind: 'project', label: pathBaseName(raw) };
  return { kind: 'chat', label: chatLabel };
}

// ------------------------------------------------------------- blocks

/** 单个分组块：组头（点击整行折叠/展开 + 图标 + 名称 + 计数 + hover 显示的
 *  「清空本组」）+ 可折叠会话行（超 50 条支持渐进展开）。搜索命中详情直接挂在对应会话行下方。 */
function GroupBlock({
  icon,
  label,
  hint,
  flowKey,
  sessions: list,
  timestampBasis,
  searchResults,
  searchMode,
  searchQuery,
  collect,
  onOpen,
  onOpenHit,
  collapsed,
  onToggleCollapse,
  batchMode,
  selectedIds,
  onToggleSelect,
  onSelectMultiple,
  locked,
  activeFlow,
  abortPending,
  onAbort,
  onClearGroup,
  onDeleteRow,
}: {
  icon: React.ReactNode;
  label: string;
  /** 悬浮提示（project 组传完整 cwd，workspace 组传成员目录）。 */
  hint?: string;
  /** 删除流程归属键（ws:<id> / pathKey(cwd) / __chats__），与 activeFlow.key 对齐。 */
  flowKey: string;
  sessions: SessionMeta[];
  timestampBasis: ArchiveTimestampBasis;
  searchResults: Map<string, SessionSearchResult>;
  searchMode: ArchiveSearchMode;
  searchQuery: string;
  /** 清空时取全量快照重算本组成员（与侧栏批量操作同 idiom，防列表中途变化）。 */
  collect: () => SessionMeta[];
  onOpen: () => void;
  onOpenHit: (sessionId: string, messageId?: string) => void;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  batchMode?: boolean;
  selectedIds?: Set<string>;
  onToggleSelect?: (id: string) => void;
  onSelectMultiple?: (ids: string[], select: boolean) => void;
  /** 任一删除在途：本组破坏性与还原入口全部锁定。 */
  locked?: boolean;
  /** 当前删除流程（本组清空时组头就地显示进度与「停止」）。 */
  activeFlow: DeleteFlowState | null;
  abortPending: boolean;
  onAbort: () => void;
  /** 清空本组的循环由父级统一执行器编排（互斥 + 进度 + 可中止）。 */
  onClearGroup: (collect: () => SessionMeta[]) => void;
  /** 单行删除同走父级执行器（worktree 感知 + 互斥闸）。 */
  onDeleteRow: (id: string) => void;
}): JSX.Element {
  const t = useT();
  const [localCollapsed, setLocalCollapsed] = useState(false);
  const [visibleLimit, setVisibleLimit] = useState(GROUP_PAGE_SIZE);
  const isCollapsed = collapsed !== undefined ? collapsed : localCollapsed;
  const handleToggle = (): void => {
    if (onToggleCollapse) onToggleCollapse();
    else setLocalCollapsed((c) => !c);
  };

  const visibleSessions = list.slice(0, visibleLimit);
  const remaining = list.length - visibleSessions.length;

  const groupSessionIds = useMemo(() => list.map((s) => s.id), [list]);
  const groupAllSelected = groupSessionIds.length > 0 && groupSessionIds.every((id) => selectedIds?.has(id));
  const groupSomeSelected = groupSessionIds.some((id) => selectedIds?.has(id));
  const groupState = groupAllSelected ? 'checked' : groupSomeSelected ? 'indeterminate' : 'unchecked';

  /** 本组正在被「清空本组」删除（组头就地显示进度与「停止」）。 */
  const groupProgress = activeFlow?.kind === 'group' && activeFlow.key === flowKey ? activeFlow : null;

  return (
    <div className="pb-1">
      <div className="group flex items-center gap-1.5 px-2.5 pb-1 pt-3">
        {batchMode && onSelectMultiple && (
          <SelectionCircle
            state={groupState}
            onClick={(e) => {
              e.stopPropagation();
              onSelectMultiple(groupSessionIds, !groupAllSelected);
            }}
            className="mr-0.5"
          />
        )}
        <Tip content={hint} side="bottom">
          <button
            type="button"
            onClick={handleToggle}
            aria-expanded={!isCollapsed}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[11px] font-semibold text-ink-faint transition hover:text-ink"
          >
            <ChevronRight
              size={12}
              className={`shrink-0 transition-transform duration-200 ${isCollapsed ? '' : 'rotate-90'}`}
            />
            {icon}
            <span className="min-w-0 truncate">{label}</span>
            <span className="shrink-0 font-normal tabular-nums text-ink-faint/70">{list.length}</span>
          </button>
        </Tip>
        {!batchMode &&
          (groupProgress ? (
            <DeleteProgressInline progress={groupProgress} pending={abortPending} onAbort={onAbort} />
          ) : (
            <ConfirmTrashButton
              title={t('archivedClearGroup')}
              confirmTitle={t('confirmDelete')}
              hoverReveal
              disabled={locked}
              onConfirm={() => onClearGroup(collect)}
            />
          ))}
      </div>
      <CollapsibleGroup expanded={!isCollapsed}>
        <div className="pl-[18px]">
          {visibleSessions.map((meta) => (
            <ArchivedRow
              key={meta.id}
              meta={meta}
              timestampBasis={timestampBasis}
              result={searchResults.get(meta.id)}
              searchMode={searchMode}
              searchQuery={searchQuery}
              onOpen={onOpen}
              onOpenHit={onOpenHit}
              batchMode={batchMode}
              selected={selectedIds?.has(meta.id)}
              onToggleSelect={onToggleSelect}
              locked={locked}
              busy={activeFlow?.kind === 'row' && activeFlow.key === meta.id}
              onDelete={onDeleteRow}
            />
          ))}
          {remaining > 0 && (
            <button
              type="button"
              onClick={() => setVisibleLimit((prev) => prev + 100)}
              className="mt-0.5 flex w-full items-center justify-center rounded-xl py-1.5 text-[11.5px] text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            >
              {t('sidebarShowMoreRest', { n: remaining })}
            </button>
          )}
        </div>
      </CollapsibleGroup>
    </div>
  );
}

function ArchivedRow({
  meta,
  timestampBasis,
  positionBadge,
  result,
  searchMode,
  searchQuery,
  onOpen,
  onOpenHit,
  batchMode,
  selected,
  onToggleSelect,
  locked,
  busy,
  onDelete,
}: {
  meta: SessionMeta;
  timestampBasis: ArchiveTimestampBasis;
  positionBadge?: FlatPositionBadge;
  result?: SessionSearchResult;
  searchMode: ArchiveSearchMode;
  searchQuery: string;
  onOpen: () => void;
  onOpenHit: (sessionId: string, messageId?: string) => void;
  batchMode?: boolean;
  selected?: boolean;
  onToggleSelect?: (id: string) => void;
  /** 任一删除在途：本行还原/删除入口锁定（同一条不会被并发删两次）。 */
  locked?: boolean;
  /** 本行删除在途：删除按钮转 BrandSpinner「删除中」。 */
  busy?: boolean;
  /** 删除动作由父级执行器接管（worktree 预检 + 全局互斥闸）。 */
  onDelete: (id: string) => void;
}): JSX.Element {
  const t = useT();
  const selectSession = useChatStore((s) => s.selectSession);
  const archiveSession = useChatStore((s) => s.archiveSession);

  // 本会话命中列表折叠态：默认展开。换搜索词 = 换结果集，残留折叠会让新词
  // 命中静默隐藏 —— 搜索词一变即回默认展开。边界取 trim 后的词（与桌面
  // GlobalSearchDialog / 移动端 SearchSheet 同口径：只追加尾随空格不算换词）；
  // 状态随组件卸载自然清理，不引入跨行共享状态，避免一行折叠带走其他行。
  const trimmedQuery = searchQuery.trim();
  const [hitsCollapsed, setHitsCollapsed] = useState(false);
  useEffect(() => {
    setHitsCollapsed(false);
  }, [trimmedQuery]);

  const openSession = (): void => {
    // 查看不强制还原 —— 仍是归档态，只是临时打开阅读。
    selectSession(meta.id);
    onOpen();
  };

  const searching = searchQuery.trim().length > 0;

  // 折叠只在「真能收起至少一条正文命中行」时有意义：仅标题命中的会话（典型即
  // 「标题匹配」结果）点了没有任何收益，还多一层状态 —— 退化为静态角标；
  // 该行命中列表也恒按展开渲染，标题命中行点击直达会话的能力不受影响。
  const foldable = searchMode !== 'titles' && (result?.contentHits.length ?? 0) > 0;

  return (
    <div>
      <Tip content={batchMode ? undefined : t('archivedOpenSession')} side="bottom">
        <div
          onClick={batchMode ? () => onToggleSelect?.(meta.id) : openSession}
          data-session-id={meta.id}
          className="group flex cursor-pointer items-center gap-2.5 rounded-xl border border-transparent px-3 py-2 transition hover:bg-bg-hover"
        >
          {batchMode && (
            <SelectionCircle
              state={selected ? 'checked' : 'unchecked'}
              onClick={(e) => {
                e.stopPropagation();
                onToggleSelect?.(meta.id);
              }}
            />
          )}
          {/* 引擎标签定宽居中 —— 不同长度引擎名行间对齐。
              文字用 ink-soft 不用 ink-faint：10px 小字在 bg-panel 底上 faint 对比
              仅 ~3.5:1，整行行首一片灰（实测用户反馈「文字特别淡」）。 */}
          <span className="w-[74px] shrink-0 truncate rounded-lg border border-line/40 bg-bg-panel/90 px-1.5 py-0.5 text-center font-mono text-[10px] text-ink-soft">
            {ENGINE_SHORT_LABELS[meta.engine] ?? meta.engine}
          </span>
          <span className="min-w-0 flex-1 truncate text-ui text-ink">
            {searching && result ? <HighlightText text={meta.title} query={searchQuery} /> : meta.title}
          </span>
          {/* 折叠开关（仅 foldable 会话渲染）：整行点击面是「打开会话」，故这里必须
              stopPropagation 独立成钮；搜索态常显可点，不与还原/删除的 group-hover
              显隐联动。命中数（totalMatches）始终可见 —— 它就是「该会话 N 处匹配」
              的唯一指示；仅标题命中时退化为静态角标，不提供无收益的折叠。 */}
          {searching && result && (foldable ? (
            <Tip content={hitsCollapsed ? t('searchGroupExpand') : t('searchGroupCollapse')}>
              <button
                type="button"
                aria-expanded={!hitsCollapsed}
                aria-label={`${meta.title}${t('punctColon')}${hitsCollapsed ? t('searchGroupExpand') : t('searchGroupCollapse')}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setHitsCollapsed((c) => !c);
                }}
                className="flex h-6 shrink-0 items-center gap-0.5 rounded-full bg-bg-panel px-1.5 text-[9.5px] tabular-nums text-ink-faint transition hover:bg-bg-active hover:text-ink"
              >
                {hitsCollapsed ? (
                  <ChevronRight size={12} className="shrink-0 transition-transform" />
                ) : (
                  <ChevronDown size={12} className="shrink-0 transition-transform" />
                )}
                <span>{result.totalMatches}</span>
              </button>
            </Tip>
          ) : (
            <span className="shrink-0 rounded-full bg-bg-panel px-1.5 py-0.5 text-[9.5px] tabular-nums text-ink-faint">
              {result.totalMatches}
            </span>
          ))}
          {positionBadge && (
            <span
              data-position-badge={positionBadge.kind}
              className="flex max-w-[140px] shrink-0 items-center gap-1 truncate text-[10.5px] text-ink-faint"
            >
              {positionBadge.kind === 'workspace' ? (
                <Layers size={10} className="shrink-0" />
              ) : positionBadge.kind === 'project' ? (
                <Folder size={10} className="shrink-0" />
              ) : (
                <MessageCircle size={10} className="shrink-0" />
              )}
              <span className="truncate">{positionBadge.label}</span>
            </span>
          )}
          {/* 非响应式读语言：本视图随 settings 变更重渲染，相对时间随当前排序基准刷新。 */}
          <span className="shrink-0 text-[10.5px] tabular-nums text-ink-faint">
            {timeAgo(
              archivedDisplayTimestamp(meta, timestampBasis),
              useChatStore.getState().settings?.language ?? 'zh',
            )}
          </span>
          {!batchMode && (
            <>
              <Tip content={t('unarchive')}>
                <button
                  disabled={locked}
                  onClick={(e) => {
                    e.stopPropagation();
                    void archiveSession(meta.id, false);
                  }}
                  className={`rounded-lg p-1 text-ink-faint transition-opacity duration-150 hover:bg-bg-active hover:text-accent disabled:cursor-default ${locked ? 'opacity-0' : 'opacity-0 group-hover:opacity-100'}`}
                >
                  <ArchiveRestore size={14} />
                </button>
              </Tip>
              <ConfirmTrashButton
                title={t('remove')}
                confirmTitle={t('confirmDelete')}
                hoverReveal
                disabled={locked}
                busy={busy}
                onConfirm={() => onDelete(meta.id)}
              />
            </>
          )}
        </div>
      </Tip>

      {searching && result && (!foldable || !hitsCollapsed) && (
        <div className="ml-[94px] mr-2.5 mt-0.5 flex flex-col gap-0.5">
          {searchMode !== 'messages' && result.titleHit && (
            <button
              type="button"
              onClick={() => onOpenHit(meta.id)}
              className="flex min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-left transition hover:bg-bg-hover"
            >
              <span className="flex shrink-0 items-center gap-1 rounded-md bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent">
                <FileText size={10} className="self-center" />
                {t('searchTitleMatch')}
              </span>
              <span className="min-w-0 truncate text-[11.5px] text-ink-soft">
                <HighlightText text={result.titleHit.snippet} query={searchQuery} />
              </span>
            </button>
          )}
          {searchMode !== 'titles' &&
            result.contentHits.map((hit, idx) => {
              const isUser = hit.msgKind === 'user';
              return (
                <button
                  key={`${meta.id}-${hit.messageId ?? idx}`}
                  type="button"
                  onClick={() => onOpenHit(meta.id, hit.messageId)}
                  className="flex min-w-0 flex-col gap-0.5 rounded-lg px-2 py-1 text-left transition hover:bg-bg-hover"
                >
                  <span
                    className={`flex w-max max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium ${
                      isUser ? 'bg-accent/15 text-accent' : 'bg-bg-active text-ink-soft'
                    }`}
                  >
                    {isUser ? (
                      <User size={10} className="shrink-0 self-center" />
                    ) : (
                      <Sparkles size={10} className="shrink-0 self-center" />
                    )}
                    <span className="truncate">{isUser ? t('searchSenderUser') : t('searchSenderAssistant')}</span>
                  </span>
                  <span className="line-clamp-2 pb-0.5 text-[11.5px] leading-normal text-ink-soft">
                    <HighlightText text={hit.snippet} query={searchQuery} />
                  </span>
                </button>
              );
            })}
        </div>
      )}
    </div>
  );
}

function SearchModeButton({
  active,
  label,
  count,
  showCount,
  onClick,
}: {
  active: boolean;
  label: string;
  count: number;
  showCount: boolean;
  onClick: () => void;
}): JSX.Element {
  return (
    <button
      type="button"
      className={`flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium transition ${
        active ? 'bg-bg-active text-accent' : 'text-ink-soft hover:bg-bg-hover hover:text-ink'
      }`}
    >
      <span>{label}</span>
      {showCount && (
        <span className="rounded-full bg-bg-active px-1.5 text-[9.5px] tabular-nums text-ink-faint">{count}</span>
      )}
    </button>
  );
}

/** 两步确认的危险按钮：首次点击进入确认态（图标换勾 + err 染色），3 秒内
 *  二次点击才执行；鼠标移出或超时复位。行删除 / 组清空 / 全部清空共用。 */
function formatCutoff(ts: number): string {
  const lang = useChatStore.getState().settings?.language ?? 'zh';
  return new Date(ts).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US');
}

/** 关键词高亮渲染组件（与 GlobalSearchDialog 同款微光强调）。 */
function HighlightText({ text, query }: { text: string; query: string }): JSX.Element {
  const q = query.trim().toLowerCase();
  if (!q) return <>{text}</>;

  const parts: JSX.Element[] = [];
  const lower = text.toLowerCase();
  let pos = 0;
  let partIndex = 0;

  while (pos < text.length) {
    const idx = lower.indexOf(q, pos);
    if (idx < 0) {
      parts.push(<span key={partIndex++}>{text.slice(pos)}</span>);
      break;
    }
    if (idx > pos) {
      parts.push(<span key={partIndex++}>{text.slice(pos, idx)}</span>);
    }
    parts.push(
      <mark key={partIndex++} className="rounded-[3px] bg-accent/20 px-1 py-0.5 font-medium text-accent">
        {text.slice(idx, idx + q.length)}
      </mark>,
    );
    pos = idx + q.length;
  }

  return <>{parts}</>;
}
