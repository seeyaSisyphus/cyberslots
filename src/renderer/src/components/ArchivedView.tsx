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
import {
  Archive,
  ArchiveRestore,
  ArrowUpRight,
  CalendarX2,
  CheckSquare,
  ChevronRight,
  ChevronsUpDown,
  CornerDownLeft,
  Eye,
  Folder,
  Layers,
  List,
  MessageCircle,
  Search,
  Trash2,
  X,
} from 'lucide-react';

import type { SearchHit } from '@shared/ipc';
import type { SessionMeta, WorkspaceInfo } from '@shared/types';
import { timeAgo } from '@shared/format';
import { isSearchGroupFoldable } from '@shared/searchModel';
import {
  clampArchiveCleanupDays,
  compareArchivedSessions,
  computeArchiveCleanupCutoff,
  DEFAULT_ARCHIVE_CLEANUP_DAYS,
  deriveTriSelectionState,
  filterExpiredArchivedSessions,
} from '@shared/archiveModel';
import { useArchiveController } from '@shared-ui/hooks/useArchiveController';
import {
  useSessionSearchController,
  type AggregatedSessionHits,
  type SessionSearchFilterMode,
} from '@shared-ui/hooks/useSessionSearchController';
import {
  archivedDisplayTimestamp,
  groupSessionsByPosition,
  matchesPositionGroup,
  type ArchiveTimestampBasis,
  type PositionGroupKind,
  type PositionSessionGroup,
} from '@shared/sessionTree';
import { useChatStore } from '../store/chatStore';
import { useRaceStore } from '../store/raceStore';
import { useT } from '../i18n';
import { summarizeDesktopSessionDeleteWarning } from './hostRaceDeleteWarn';
import { pathBaseName, sessionProjectKey } from '../workspaceContext';
import { ENGINE_LABELS, ENGINE_SHORT_LABELS, EngineIcon } from './EngineIcon';
import { BrandSpinner } from './brand';
import { CollapsibleGroup } from './CollapsibleGroup';
import { ConfirmTrashButton } from './ConfirmTrashButton';
import { COLUMN_DIALOG_WIDTH } from './DialogFrame';
import { SearchFilterTabs } from './SearchFilterTabs';
import { SearchHitList } from './SearchHitList';
import { SearchSessionCard } from './SearchSessionCard';
import { TriStateCheckbox } from './TriStateCheckbox';
import OverlaySurface from './OverlaySurface';
import { useLayerTransition } from '../layers/useLayerTransition';
import { useBatchSessionMutation, type BatchFlowState } from '../hooks/useBatchSessionMutation';
import { MOTION_MODAL } from '../lib/motionTokens';
import { Tip } from './Tip';
import { IconButton } from './IconButton';
import { Select } from './Select';

const EMPTY_WORKSPACES: WorkspaceInfo[] = [];
const SEARCH_LIMIT = 200;
const FLAT_PAGE_SIZE = 50;
const GROUP_PAGE_SIZE = 50;
let searchNonce = 0;

type ArchiveSearchMode = SessionSearchFilterMode;
type ArchiveSortMode = 'archived-desc' | 'archived-asc' | 'updated-desc' | 'updated-asc' | 'created-desc' | 'created-asc' | 'title-asc' | 'title-desc';

/** 单个归档会话在当前搜索词下的聚合命中（与 GlobalSearchDialog 同构）。 */
type SessionSearchResult = AggregatedSessionHits<SearchHit>;

/** 删除流程类别：父级三类批量流程（清空全部 / 按天清理 / 批量删除）与两个
 *  子级入口（单行删除 / 清空本组）。全部收口到同一个执行器，保证同一时刻
 *  只有一个删除在跑（全局互斥闸）。 */
type DeleteFlowKind = 'clearAll' | 'cleanup' | 'batch' | 'row' | 'group';

/** 删除流程运行态：kind 是流程类别，key 是作用对象（单行 = 会话 id，
 *  清空本组 = 组键），current/total 是实时进度（已处理 / 目标总数）。 */
type DeleteFlowState = BatchFlowState<DeleteFlowKind>;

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
  const open = useChatStore((s) => s.shellView?.kind === 'archived');
  const sessions = useChatStore((s) => s.sessions);
  // 删除流程中枢（单飞闸口 + 实时进度 + 可中止）：历史上的「清空全部 / 按天
  // 清理 / 批量删除」是黑盒长循环 —— 没有进度、无法中止，且删除期间还能点
  // 「还原」，快照里已被还原的会话照样被物理删除。现在全部删除入口（含单行
  // 删除 / 清空本组）统一走 runDeleteFlow：同一时刻只允许一个在跑，其余破坏性
  // 与还原入口、关窗动作全部锁定。
  const {
    busy: deletingAny,
    activeFlow,
    abortPending,
    run: runBatchMutation,
    requestAbort,
  } = useBatchSessionMutation<DeleteFlowKind>();
  const { busy: batchRestoring, run: runRestoreBatch } = useBatchSessionMutation<'restore'>();
  /** 批量流程结束后的结果条（成功 / 部分失败 / 已中止都如实收尾）。 */
  const [outcome, setOutcome] = useState<DeleteOutcome | null>(null);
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
  const {
    cleanupDays: days,
    setCleanupDays: setDays,
    preview,
    setPreview,
    cutoff,
    cleanupMatches,
    matchCount,
    batchMode,
    setBatchMode,
    selectedIds,
    setSelectedIds,
    toggleSelectOne,
    selectMultiple,
    toggleSelectAll: toggleScopeSelectAll,
    exitBatchMode,
    triStateOf,
  } = useArchiveController({ sessions: sortedArchived, preserveOutsideScope: true });
  const baseSessions = useMemo(
    () => (preview ? cleanupMatches : sortedArchived),
    [preview, cleanupMatches, sortedArchived],
  );
  const baseSessionIds = useMemo(() => new Set(baseSessions.map((s) => s.id)), [baseSessions]);
  const executeSearch = useCallback(
    (text: string) =>
      window.cyberslots.sessionSearch({
        query: text,
        limit: SEARCH_LIMIT,
        sessionIds: useChatStore.getState().sessions.filter((s) => s.archived).map((s) => s.id),
      }),
    [],
  );
  // 全文搜索：与 GlobalSearchDialog 相同，请求主进程 sessionSearch 后按
  // archived sessionIds 过滤。标题与内容均命中同一会话时按会话聚合展示。
  const {
    query,
    committedQuery,
    filterMode: searchMode,
    setFilterMode: setSearchMode,
    cycleFilterMode,
    searching,
    stale,
    phase: searchPhase,
    bySession: hitsBySession,
    counts: searchCounts,
    collapsedGroups: searchCollapsedGroups,
    toggleGroupCollapsed: toggleSearchGroupCollapsed,
    runSearch,
    handleInputChange,
    submitSearch,
  } = useSessionSearchController<SearchHit>({
    executeSearch,
    scopeSessionIds: baseSessionIds,
    filterHitsByMode: true,
  });
  const committedQueryRef = useRef(committedQuery);
  committedQueryRef.current = committedQuery;
  // 按天清理：手动触发（无自动删除——归档的承诺是「数据全保留」）。
  // days 默认 30；cutoff 以 updatedAt（最近活跃）为准。
  const [cleanupOpen, setCleanupOpen] = useState(false);
  // 二次确认弹窗（方案 A：物理删除，不可撤销，无 undo）。
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmCount, setConfirmCount] = useState(0);
  // 「清空全部」独立确认弹窗：数量 + 不可恢复 + 可中止声明。批量高危操作不该
  // 只靠按钮二段武装直接开跑，必须有独立确认面（并在执行期就地展示进度与「停止」）。
  const [clearAllConfirmOpen, setClearAllConfirmOpen] = useState(false);
  const [clearAllCount, setClearAllCount] = useState(0);
  const [cleanupResult, setCleanupResult] = useState<{ deleted: number; failed: number; kept: number; aborted: boolean } | null>(null);
  // Soft keep-alive：组件本身常驻在 App 树里，关闭弹窗只是 return null，
  // 所有 useState 都还在。这里额外保存列表滚动位置，重开时恢复。
  const listRef = useRef<HTMLDivElement | null>(null);
  const savedScrollTop = useRef(0);

  const archiveScopeKey = useMemo(() => archived.map((s) => s.id).join('|'), [archived]);
  const archiveScopeDirtyRef = useRef(false);

  // 过滤与高亮一律以已提交搜索词为准（输入框现值只是未提交的编辑态）。
  const q = committedQuery.trim().toLowerCase();
  const filtered = useMemo(
    () => (q ? baseSessions.filter((s) => hitsBySession.has(s.id)) : baseSessions),
    [q, baseSessions, hitsBySession],
  );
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
  const [batchDeleteConfirmOpen, setBatchDeleteConfirmOpen] = useState(false);
  const allFilteredIds = useMemo(() => filtered.map((s) => s.id), [filtered]);
  const selectAllState = triStateOf(allFilteredIds);
  const allSelected = selectAllState === 'checked';
  const someSelected = selectAllState === 'indeterminate';

  const toggleSelectAll = useCallback(() => {
    toggleScopeSelectAll(allFilteredIds);
  }, [toggleScopeSelectAll, allFilteredIds]);

  const races = useRaceStore((s) => s.races);
  const clearAllWarn = useMemo(
    () => summarizeDesktopSessionDeleteWarning(races, archived.map((s) => s.id), t),
    [races, archived, t],
  );
  const cleanupWarn = useMemo(
    () => summarizeDesktopSessionDeleteWarning(races, cleanupMatches.map((s) => s.id), t),
    [races, cleanupMatches, t],
  );
  const batchWarn = useMemo(
    () => summarizeDesktopSessionDeleteWarning(races, [...selectedIds], t),
    [races, selectedIds, t],
  );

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
    const stillTarget = opts?.isTarget ?? ((s: SessionMeta) => s.archived);
    const result = await runBatchMutation({
      kind,
      key: opts?.key,
      items: targets,
      executeItem: async (target) => {
        const fresh = useChatStore.getState().sessions.find((s) => s.id === target.id);
        if (!fresh || !stillTarget(fresh)) return 'skipped';
        await useChatStore.getState().deleteSession(target.id);
      },
    });
    if (!result) return null;
    return {
      kind: result.kind,
      deleted: result.succeeded,
      failed: result.failed,
      kept: result.kept,
      aborted: result.aborted,
    };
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
    const targets = [...selectedIds];
    await runRestoreBatch({
      kind: 'restore',
      items: targets,
      executeItem: async (id) => {
        await useChatStore.getState().archiveSession(id, false);
      },
    });
    setSelectedIds(new Set());
  };

  // 重开弹窗不查；只有归档范围变化才对账，失败时保留当前可见现场。
  useEffect(() => {
    if (open) {
      archiveScopeDirtyRef.current = false;
      runSearch(committedQueryRef.current, { keepOnError: true, quiet: true });
    } else archiveScopeDirtyRef.current = true;
  }, [archiveScopeKey, runSearch]);

  // 关闭时不重置浏览状态：搜索词、按天清理面板、天数、预览模式都保留，
  // 重开归档弹窗应回到离开前的样子。只清理「确认弹窗」这类瞬态，避免
  // 重开时突然弹出一个旧确认框。
  useEffect(() => {
    if (open) {
      if (archiveScopeDirtyRef.current) {
        archiveScopeDirtyRef.current = false;
        runSearch(committedQueryRef.current, { keepOnError: true, quiet: true });
      }
      // 列表 DOM 已重新挂载，恢复上次滚动位置（soft keep-alive）。
      const el = listRef.current;
      if (el) el.scrollTop = savedScrollTop.current;
    } else {
      if (listRef.current) savedScrollTop.current = listRef.current.scrollTop;
      setConfirmOpen(false);
      setClearAllConfirmOpen(false);
      setBatchDeleteConfirmOpen(false);
      exitBatchMode();
    }
  }, [open]);

  // 编辑/输入类弹窗策略：归档弹窗禁止 click-outside 关闭，只允许
  // 关闭按钮或 Esc。任一删除流程进行中连 Esc/关闭按钮也一并拦截。
  const closeModal = (): void => {
    if (deletingAny) return;
    exitBatchMode();
    setBatchDeleteConfirmOpen(false);
    setOutcome(null);
    useChatStore.getState().closeShellView('archived');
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
      exitBatchMode();
      return;
    }
    closeModal();
  };
  const { mounted, stage } = useLayerTransition(open, MOTION_MODAL);
  const confirmTransition = useLayerTransition(confirmOpen, MOTION_MODAL);
  const clearAllConfirmTransition = useLayerTransition(clearAllConfirmOpen, MOTION_MODAL);
  const batchConfirmTransition = useLayerTransition(batchDeleteConfirmOpen, MOTION_MODAL);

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
    const deadline = computeArchiveCleanupCutoff(days);
    const targets = filterExpiredArchivedSessions(
      useChatStore.getState().sessions.filter((s) => s.archived),
      deadline,
    );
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
    await runBatchMutation({
      kind: 'row',
      key: id,
      items: [id],
      executeItem: async (targetId) => {
        await useChatStore.getState().requestDeleteSession(targetId);
      },
    });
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
    <OverlaySurface
      mode="window"
      z="z-40"
      active={open}
      mounted={mounted}
      leaving={stage === 'leaving'}
      airspaceKind="view"
      source="view.archived"
      onEscape={close}
      className={`flex items-center justify-center modal-backdrop ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}
    >
      {/* 固定 80vh 高（不用 max-h）——搜索/过滤时结果数变化不再引起弹窗高度跳动；
          列表区 flex-1 吸收剩余空间自行滚动。
          编辑/输入类弹窗：遮罩不挂 click-outside，只有关闭按钮 / Esc 可关。 */}
      <div
        className={`flex h-[80vh] ${COLUMN_DIALOG_WIDTH} flex-col overflow-hidden rounded-modal border border-line bg-bg shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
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
                          if (batchMode) exitBatchMode();
                          else {
                            setBatchMode(true);
                            setSelectedIds(new Set());
                          }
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
                      // Tab 键循环切换过滤模式（输入法组合态不拦截）。
                      if (e.key === 'Tab' && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        cycleFilterMode();
                        return;
                      }
                      // 回车提交搜索（打字零请求）；与全局搜索同一意图判定真源。
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing && submitSearch()) {
                        e.preventDefault();
                        return;
                      }
                      // 有关键词时 Esc 先清空过滤（阻止冒泡，以免直接关掉整个弹窗）。
                      if (e.key === 'Escape' && query && !e.nativeEvent.isComposing) {
                        e.stopPropagation();
                        handleInputChange('');
                      }
                    }}
                    placeholder={preview ? t('archivedCleanupSearch') : t('searchPlaceholder')}
                    className="min-w-0 flex-1 bg-transparent text-ui text-ink outline-none placeholder:text-ink-faint"
                  />
                  {searching && searchPhase !== 'loading' && (
                    <span className="shrink-0 self-center">
                      <BrandSpinner size={13} color="var(--accent)" />
                    </span>
                  )}
                  {query && (
                    <button
                      type="button"
                      onClick={() => handleInputChange('')}
                      className="shrink-0 self-center rounded-md p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                    >
                      <X size={12} />
                    </button>
                  )}
                  <SearchFilterTabs
                    variant="desktop-inline"
                    activeMode={searchMode}
                    counts={searchCounts}
                    showCounts={Boolean(committedQuery) && searchPhase !== 'loading'}
                    onChange={setSearchMode}
                  />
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
                        <TriStateCheckbox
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
                        onClick={exitBatchMode}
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
                      setDays(clampArchiveCleanupDays(e.target.value, DEFAULT_ARCHIVE_CLEANUP_DAYS));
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
              className={`min-h-0 flex-1 overflow-y-auto px-3.5 pb-3 transition-opacity ${
                stale && searchPhase !== 'loading' && archived.length > 0 ? 'opacity-55' : ''
              }`}
            >
              {/* 脏态提示：输入未提交的新词，当前展示的结果属于旧搜索词 */}
              {stale && searchPhase !== 'loading' && archived.length > 0 && (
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
              ) : searchPhase === 'loading' ? (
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
                        searchCollapsedGroups={searchCollapsedGroups}
                        onToggleSearchCollapsed={toggleSearchGroupCollapsed}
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
                <div className={q ? 'flex flex-col gap-1.5 pt-1' : 'pt-1'}>
                  {displayedFlat.map((meta) => (
                    <ArchivedRow
                      key={meta.id}
                      meta={meta}
                      timestampBasis={timestampBasis}
                      positionBadge={resolveFlatPositionBadge(meta, wsById, chatLabel)}
                      result={hitsBySession.get(meta.id)}
                      searchMode={searchMode}
                      searchQuery={committedQuery}
                      searchCollapsed={searchCollapsedGroups.has(meta.id)}
                      onToggleSearchCollapsed={toggleSearchGroupCollapsed}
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
      {clearAllConfirmTransition.mounted && (
        <OverlaySurface
          mode="window"
          z="z-50"
          active={clearAllConfirmOpen}
          mounted={clearAllConfirmTransition.mounted}
          leaving={clearAllConfirmTransition.stage === 'leaving'}
          airspaceKind="view"
          source="view.archived.confirmClearAll"
          onEscape={() => {
            if (!deletingAny) setClearAllConfirmOpen(false);
          }}
          className={`flex items-center justify-center modal-backdrop ${clearAllConfirmTransition.stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}
        >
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
                  {clearAllWarn.warningText && (
                    <div className="mt-1.5 text-[11.5px] leading-5 text-warn">{clearAllWarn.warningText}</div>
                  )}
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
                      {clearAllWarn.confirmLabel ?? t('archivedCleanupConfirmRun')}
                    </button>
                  </>
                )}
              </div>
            </div>
        </OverlaySurface>
      )}
      {confirmTransition.mounted && (
        <OverlaySurface
          mode="window"
          z="z-50"
          active={confirmOpen}
          mounted={confirmTransition.mounted}
          leaving={confirmTransition.stage === 'leaving'}
          airspaceKind="view"
          source="view.archived.confirmCleanup"
          onEscape={() => {
            if (!deletingAny) setConfirmOpen(false);
          }}
          className={`flex items-center justify-center modal-backdrop ${confirmTransition.stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}
        >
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
                  {cleanupWarn.warningText && (
                    <div className="mt-1.5 text-[11.5px] leading-5 text-warn">{cleanupWarn.warningText}</div>
                  )}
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
                      {cleanupWarn.confirmLabel ?? t('archivedCleanupConfirmRun')}
                    </button>
                  </>
                )}
              </div>
            </div>
        </OverlaySurface>
      )}
      {batchConfirmTransition.mounted && (
        <OverlaySurface
          mode="window"
          z="z-50"
          active={batchDeleteConfirmOpen}
          mounted={batchConfirmTransition.mounted}
          leaving={batchConfirmTransition.stage === 'leaving'}
          airspaceKind="view"
          source="view.archived.confirmBatch"
          onEscape={() => {
            if (!deletingAny) setBatchDeleteConfirmOpen(false);
          }}
          className={`flex items-center justify-center modal-backdrop ${batchConfirmTransition.stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}
        >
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
                  {batchWarn.warningText && (
                    <div className="mt-1.5 text-[11.5px] leading-5 text-warn">{batchWarn.warningText}</div>
                  )}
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
                      {batchWarn.confirmLabel ?? t('archivedCleanupConfirmRun')}
                    </button>
                  </>
                )}
              </div>
            </div>
        </OverlaySurface>
      )}
    </OverlaySurface>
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
  const base = mode.startsWith('title') ? 'title' : mode.startsWith('created') ? 'createdAt' : mode.startsWith('archived') ? 'archivedAt' : 'updatedAt';
  const dir = mode.endsWith('-asc') ? 'asc' : 'desc';
  return [...list].sort((a, b) => compareArchivedSessions(a, b, { field: base, dir, numeric: true }));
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
  searchCollapsedGroups,
  onToggleSearchCollapsed,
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
  searchResults: ReadonlyMap<string, SessionSearchResult>;
  searchMode: ArchiveSearchMode;
  searchQuery: string;
  searchCollapsedGroups: ReadonlySet<string>;
  onToggleSearchCollapsed: (sessionId: string) => void;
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
  const isSearchActive = searchQuery.trim().length > 0;

  const groupSessionIds = useMemo(() => list.map((s) => s.id), [list]);
  const races = useRaceStore((s) => s.races);
  const groupWarn = useMemo(
    () => summarizeDesktopSessionDeleteWarning(races, groupSessionIds, t),
    [races, groupSessionIds, t],
  );
  const groupState = selectedIds ? deriveTriSelectionState(groupSessionIds, selectedIds) : 'unchecked';
  const groupAllSelected = groupState === 'checked';

  /** 本组正在被「清空本组」删除（组头就地显示进度与「停止」）。 */
  const groupProgress = activeFlow?.kind === 'group' && activeFlow.key === flowKey ? activeFlow : null;

  return (
    <div className="pb-1">
      <div className="group flex items-center gap-1.5 px-2.5 pb-1 pt-3">
        {batchMode && onSelectMultiple && (
          <TriStateCheckbox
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
              confirmTitle={groupWarn.warningText ? `${groupWarn.confirmLabel ?? t('confirmDelete')} — ${groupWarn.warningText}` : t('confirmDelete')}
              hoverReveal
              disabled={locked}
              onConfirm={() => onClearGroup(collect)}
            />
          ))}
      </div>
      <CollapsibleGroup expanded={!isCollapsed}>
        <div className={isSearchActive ? 'flex flex-col gap-1.5 pl-[18px]' : 'pl-[18px]'}>
          {visibleSessions.map((meta) => (
            <ArchivedRow
              key={meta.id}
              meta={meta}
              timestampBasis={timestampBasis}
              result={searchResults.get(meta.id)}
              searchMode={searchMode}
              searchQuery={searchQuery}
              searchCollapsed={searchCollapsedGroups.has(meta.id)}
              onToggleSearchCollapsed={onToggleSearchCollapsed}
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
  searchCollapsed,
  onToggleSearchCollapsed,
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
  searchCollapsed?: boolean;
  onToggleSearchCollapsed?: (sessionId: string) => void;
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
  const races = useRaceStore((s) => s.races);
  const rowWarn = useMemo(
    () => summarizeDesktopSessionDeleteWarning(races, meta.id, t),
    [races, meta.id, t],
  );

  const openSession = (): void => {
    // 查看不强制还原 —— 仍是归档态，只是临时打开阅读。
    selectSession(meta.id);
    onOpen();
  };

  const searching = searchQuery.trim().length > 0;
  const foldable = result ? isSearchGroupFoldable(result, searchMode) : false;
  const lang = useChatStore.getState().settings?.language ?? 'zh';

  const positionBadgeNode = positionBadge ? (
    <span
      data-position-badge={positionBadge.kind}
      className={`flex shrink-0 items-center gap-1 text-[10.5px] text-ink-faint ${
        searching ? 'max-w-[120px] rounded bg-bg px-1.5 py-0.5' : 'max-w-[140px]'
      }`}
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
  ) : null;

  const restoreAndDeleteActions = (
    <>
      <Tip content={t('unarchive')}>
        <button
          type="button"
          aria-label={t('unarchive')}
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
        confirmTitle={rowWarn.warningText ? `${rowWarn.confirmLabel ?? t('confirmDelete')} — ${rowWarn.warningText}` : t('confirmDelete')}
        hoverReveal
        disabled={locked}
        busy={busy}
        onConfirm={() => onDelete(meta.id)}
      />
    </>
  );

  if (searching && result) {
    return (
      <SearchSessionCard
        variant="compact"
        sessionId={meta.id}
        dataSessionId={meta.id}
        title={meta.title}
        engine={meta.engine}
        query={searchQuery}
        filterMode={searchMode}
        totalMatches={result.totalMatches}
        contentHitsCount={result.contentHits.length}
        hasTitleHit={Boolean(result.titleHit)}
        collapsed={searchCollapsed}
        onToggleCollapse={() => onToggleSearchCollapsed?.(meta.id)}
        onOpenSession={openSession}
        onHeaderClick={batchMode ? () => onToggleSelect?.(meta.id) : undefined}
        engineSlot={
          <Tip content={ENGINE_LABELS[meta.engine] ?? meta.engine}>
            <span className="inline-flex shrink-0 items-center justify-center self-center">
              <EngineIcon engine={meta.engine} size={14} className="text-ink-faint" />
            </span>
          </Tip>
        }
        inlineMetaSlot={positionBadgeNode}
        timeText={timeAgo(archivedDisplayTimestamp(meta, timestampBasis), lang)}
        leadingSlot={
          batchMode ? (
            <TriStateCheckbox
              state={selected ? 'checked' : 'unchecked'}
              onClick={(e) => {
                e.stopPropagation();
                onToggleSelect?.(meta.id);
              }}
            />
          ) : undefined
        }
        trailingActionsSlot={
          !batchMode ? (
            <div className="flex shrink-0 items-center gap-0.5">
              {foldable && (
                <Tip content={t('archivedOpenSession')}>
                  <button
                    type="button"
                    aria-label={t('archivedOpenSession')}
                    disabled={locked}
                    onClick={(e) => {
                      e.stopPropagation();
                      openSession();
                    }}
                    className={`rounded-lg p-1 text-ink-faint transition-opacity duration-150 hover:bg-bg-active hover:text-accent disabled:cursor-default ${locked ? 'opacity-0' : 'opacity-0 group-hover:opacity-100'}`}
                  >
                    <ArrowUpRight size={14} />
                  </button>
                </Tip>
              )}
              {restoreAndDeleteActions}
            </div>
          ) : undefined
        }
        wrapHeader={
          batchMode
            ? undefined
            : (btn, ctx) => (
                <Tip content={ctx.foldable ? ctx.actionLabel : t('archivedOpenSession')} side="bottom">
                  {btn}
                </Tip>
              )
        }
      >
        <SearchHitList
          variant="compact"
          sessionId={meta.id}
          titleText={result.titleHit?.snippet || meta.title}
          titleHit={result.titleHit}
          contentHits={result.contentHits}
          query={searchQuery}
          filterMode={searchMode}
          showTitleIcon
          onSelectTitle={() => onOpenHit(meta.id)}
          onSelectContent={(hit) => onOpenHit(meta.id, hit.messageId)}
        />
      </SearchSessionCard>
    );
  }

  return (
    <div>
      <Tip content={batchMode ? undefined : t('archivedOpenSession')} side="bottom">
        <div
          onClick={batchMode ? () => onToggleSelect?.(meta.id) : openSession}
          data-session-id={meta.id}
          className="group flex cursor-pointer items-center gap-2.5 rounded-xl border border-transparent px-3 py-2 transition hover:bg-bg-hover"
        >
          {batchMode && (
            <TriStateCheckbox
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
          <span className="min-w-0 flex-1 truncate text-ui text-ink">{meta.title}</span>
          {positionBadgeNode}
          {/* 非响应式读语言：本视图随 settings 变更重渲染，相对时间随当前排序基准刷新。 */}
          <span className="shrink-0 text-[10.5px] tabular-nums text-ink-faint">
            {timeAgo(archivedDisplayTimestamp(meta, timestampBasis), lang)}
          </span>
          {!batchMode && restoreAndDeleteActions}
        </div>
      </Tip>
    </div>
  );
}

/** 两步确认的危险按钮：首次点击进入确认态（图标换勾 + err 染色），3 秒内
 *  二次点击才执行；鼠标移出或超时复位。行删除 / 组清空 / 全部清空共用。 */
function formatCutoff(ts: number): string {
  const lang = useChatStore.getState().settings?.language ?? 'zh';
  return new Date(ts).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US');
}
