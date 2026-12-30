/**
 * SidebarGroups — 侧栏一级分类头与二级工作区 / 项目分组。
 * 从 `Sidebar.tsx` 拆出的叶子模块（契约 448 / 452）。
 *
 * 关键约定：
 *   · 一级分类头（Pinned / Workspaces / Projects / Chats）**整行可点**收展（契约 356），
 *     吸顶 `sticky top-0 z-10` + 画布同色毛玻璃底衬，长列表滚屏不迷失；
 *     Workspaces / Projects 右侧 hover 区带「全部折叠 / 全部展开」微按钮（直连 store）。
 *   · 二级组折叠态补齐态势摘要（待处理警示点 / 未读金点 + 可见会话数微胶囊），
 *     并移除易与「多目录数」混淆的常驻 `×N`（目录明细由组头悬浮卡承载，契约 249）。
 *   · 折叠组内含当前激活会话时组头挂 `bg-bg-active/55` 承接底色，防「视觉失踪」。
 *   · 组头提示一律向右外弹（`side="right"`），脱离侧栏纵向会话流通道，
 *     鼠标从组头下移点首条会话零遮挡、零拦截。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { Archive, Check, ChevronRight, ChevronsDownUp, ChevronsUpDown, CircleAlert, Folder, FolderOpen, Layers, Pencil, Plus, Trash2 } from 'lucide-react';

import type { EngineId, SessionMeta, WorkspaceInfo } from '@shared/types';

import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import { useSidebarLayoutStore } from '../../store/sidebarLayoutStore';
import { summarizeDesktopSessionDeleteWarning } from '../hostRaceDeleteWarn';
import { rlog } from '../../log/logger';
import { useT } from '../../i18n';
import { GROUP_VISIBLE_DEFAULT, resolveNextGroupExpandJump } from '@shared/groupExpand';
import { pathKey } from '../../workspaceContext';
import {
  getSessionActivitySnapshot,
  useSessionActivityMap,
} from '../../hooks/useSessionActivity';
import {
  isSessionUnreadVisible,
  type SessionActivitySnapshot,
} from '@shared/sessionActivity';
import { useBatchSessionMutation } from '../../hooks/useBatchSessionMutation';
import { CollapsibleGroup } from '../CollapsibleGroup';
import DotMenu from '../DotMenu';
import { OpenInList } from '../OpenInRail';
import { BrandSpinner } from '../brand';
import { Tip } from '../Tip';
import { EnginePick, type EnginePickOpts } from './SidebarMenus';
import { ArrangedRows, SidebarLeadSlot } from './SessionRow';
import { REVEAL_PAGE_CONTEXT_ROWS } from './revealScroll';
import {
  GROUP_VISIBLE_LIMIT,
  arrange,
  groupLimitKey,
  inProject,
  isArrangedRowPinnedOpen,
  isLiveProjectMember,
  isLiveWorkspaceMember,
  liveProjectKeySet,
  liveWorkspaceIdSet,
  projectWorkspaceName,
  shouldBumpRevealLimit,
  sliceArrangedRows,
  type ArrangedRow,
} from './sidebarModel';

interface ArchiveAllResult {
  archived: number;
  skipped: number;
  failed: number;
}

/** 归档拦截：唯一真源 = 共享活跃快照的 `archiveBlocked`（renderer 侧实际覆盖
 *  locked / 回合状态 / sending·dispatching / undoing / 宿主赛马 active；compacting
 *  事实只在主进程 RPC 注入，renderer 快照没有该来源）。非响应式取快照 — 批量归档与
 *  点击时兜底用；行内按钮的禁用态在 SessionRow 里由同一快照响应式渲染。 */
export function archiveBlocked(meta: SessionMeta): boolean {
  return getSessionActivitySnapshot(meta.id).archiveBlocked;
}

/** 批量归档的共享执行状态（Workspace / Project 组共用）：
 *  执行期 busy=true（菜单项 BrandSpinner +「归档中」并禁用）；
 *  完成后返回 {archived, skipped, failed} 供菜单 footer 展示汇总。 */
function useArchiveAll(collect: () => SessionMeta[]): {
  busy: boolean;
  result: ArchiveAllResult | null;
  run: () => Promise<void>;
  reset: () => void;
} {
  const [result, setResult] = useState<ArchiveAllResult | null>(null);
  const { busy, run: runBatch } = useBatchSessionMutation<'archive'>();

  const run = async (): Promise<void> => {
    if (busy) return;
    setResult(null);
    // 执行前快照：先按作用域过滤，再剔除进行中/名下有进行中赛马的会话。
    // 归档过程中状态可能又变忙，chatStore.archiveSession 的动作层兜底会
    // 静默 return——这里以归档后 meta.archived 是否落定为准确计数依据。
    const candidates = collect();
    const eligible = candidates.filter((s) => !archiveBlocked(s));
    const outcome = await runBatch({
      kind: 'archive',
      items: eligible,
      preSkipped: candidates.length - eligible.length,
      allowEmpty: true,
      executeItem: async (s) => {
        await useChatStore.getState().archiveSession(s.id, true);
        return useChatStore.getState().sessions.some((m) => m.id === s.id && m.archived) ? 'succeeded' : 'skipped';
      },
      onError: (s, err) => {
        rlog.error('chat', 'batch archive session failed', { sessionId: s.id }, err);
      },
    });
    if (outcome) {
      setResult({ archived: outcome.succeeded, skipped: outcome.skipped, failed: outcome.failed });
    }
  };

  const reset = (): void => setResult(null);

  return { busy, result, run, reset };
}

/** 批量归档结果汇总行（DotMenu footer）：成功/跳过/失败三种计数一目了然。 */
function ArchiveAllSummary({ result }: { result: ArchiveAllResult }): JSX.Element {
  const t = useT();
  const failed = result.failed > 0;
  const text =
    result.failed > 0 && result.skipped > 0
      ? t('archiveAllDoneFull', { n: result.archived, m: result.skipped, f: result.failed })
      : result.failed > 0
        ? t('archiveAllDoneFailed', { n: result.archived, f: result.failed })
        : result.skipped > 0
          ? t('archiveAllDoneSkipped', { n: result.archived, m: result.skipped })
          : t('archiveAllDone', { n: result.archived });
  return (
    <div
      role="status"
      className={`flex items-center gap-2 px-3 py-1.5 text-ui ${failed ? 'text-err' : 'text-ink-soft'}`}
    >
      {failed ? <CircleAlert size={13} className="shrink-0 text-err" /> : <Check size={13} className="shrink-0 text-ok" />}
      <Tip content={text} side="bottom"><span className="min-w-0 truncate">{text}</span></Tip>
    </div>
  );
}

/** 一级分类头（Pinned / Workspaces / Projects / Chats）。
 *  整行标题区可点收展（修复「仅 11px 箭头可点」）；吸顶 + 画布同色毛玻璃底衬。 */
export function GroupHeader({
  label,
  addTitle,
  onAdd,
  onAddEngine,
  allowChatPreset,
  collapsed,
  onToggle,
  onToggleAll,
  allExpanded = false,
}: {
  label: string;
  addTitle?: string;
  onAdd?: () => void;
  onAddEngine?: (engine: EngineId, opts?: EnginePickOpts) => void;
  allowChatPreset?: boolean;
  collapsed?: boolean;
  onToggle?: () => void;
  /** 「全部折叠 / 全部展开」微按钮（仅 Workspaces / Projects 提供）。 */
  onToggleAll?: () => void;
  /** 二级组是否**全部展开**（与 store 的 toggleAll 决策同源，决定文案/图标）。 */
  allExpanded?: boolean;
}): JSX.Element {
  const t = useT();
  // 一级头 + 菜单打开期锁定高亮（点「+」选引擎时按钮常驻可见、整行保持 bg-bg-hover）。
  const [addOpen, setAddOpen] = useState(false);
  // store 的 toggleAll 决策：全展开 → 全部折叠；否则（含部分折叠的混合态）→ 全部展开。
  // 文案与图标必须跟这条决策走，否则混合态下「显示全部折叠、点了却全部展开」。
  const collapseAllNext = allExpanded;
  const toggleAllLabel = collapseAllNext ? t('collapseAllGroups') : t('expandAllGroups');
  return (
    <div className="group/head sticky top-0 z-10 flex min-h-[34px] items-center justify-between pb-1 pl-2 pr-1 pt-3">
      {/* 吸顶底衬：绝对定位铺满整行（含左右 8px 内边距），与画布同色 + 轻毛玻璃，
          滚动时行内容从底衬下穿过而不串字；「+」菜单打开期换成 hover 底色锁定高亮。 */}
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute inset-y-0 -left-2 -right-2 transition-colors ${
          addOpen ? 'bg-bg-hover' : 'bg-bg-canvas/95 backdrop-blur-sm'
        }`}
      />
      <button
        type="button"
        onClick={onToggle}
        disabled={!onToggle}
        aria-expanded={onToggle ? !collapsed : undefined}
        className="relative flex min-w-0 items-center gap-0.5 rounded-md py-0.5 text-left transition hover:text-ink disabled:cursor-default"
      >
        <span className="text-[11.5px] font-semibold text-ink-soft">{label}</span>
        {onToggle && (
          <ChevronRight
            size={11}
            className={`shrink-0 text-ink-faint transition-transform ${collapsed ? '' : 'rotate-90'}`}
          />
        )}
      </button>
      <div className="relative flex items-center gap-1">
        {onToggleAll && (
          <Tip content={toggleAllLabel}>
            <button
              onClick={onToggleAll}
              aria-label={toggleAllLabel}
              className="flex h-[22px] w-[22px] items-center justify-center rounded-md p-1 text-ink-faint opacity-0 transition hover:bg-bg-hover hover:text-ink group-hover/head:opacity-100"
            >
              {collapseAllNext ? <ChevronsDownUp size={12} /> : <ChevronsUpDown size={12} />}
            </button>
          </Tip>
        )}
        {onAddEngine ? (
          <EnginePick
            title={addTitle}
            onPick={onAddEngine}
            allowChatPreset={allowChatPreset}
            onOpenChange={setAddOpen}
            btnClass="flex h-[17px] w-[17px] items-center justify-center rounded-md p-0.5 text-ink-faint opacity-0 transition hover:bg-bg-hover hover:text-ink group-hover/head:opacity-100"
            iconSize={13}
          />
        ) : (
          onAdd && (
            <Tip content={addTitle}>
              <button
                onClick={onAdd}
                className="flex h-[17px] w-[17px] items-center justify-center rounded-md p-0.5 text-ink-faint opacity-0 transition hover:bg-bg-hover hover:text-ink group-hover/head:opacity-100"
              >
                <Plus size={13} />
              </button>
            </Tip>
          )
        )}
      </div>
    </div>
  );
}

export function EmptyHint(): JSX.Element {
  const t = useT();
  return <div className="px-2 py-1 text-[11px] text-ink-faint/70">{t('noSessions')}</div>;
}

/** 折叠态态势摘要：待处理警示点 / 未读金点 + 组内可见会话数微胶囊（>0 才渲染）。
 *  展开态不渲染任何摘要 —— 会话行自身已承载全部状态，摘要只服务于「收起后仍看得见」。 */
function CollapsedSummary({
  sessions,
  activities,
}: {
  sessions: SessionMeta[];
  activities: ReadonlyMap<string, SessionActivitySnapshot>;
}): JSX.Element | null {
  if (sessions.length === 0) return null;
  const attention = sessions.some((m) => {
    const activity = activities.get(m.id);
    return activity
      ? Boolean(activity.isAwaiting || activity.isError || activity.isInterrupted)
      : m.status === 'awaiting' || m.status === 'error' || Boolean(m.interrupted);
  });
  const unread = sessions.some((m) => isSessionUnreadVisible(m, activities.get(m.id)));
  return (
    <span className="flex shrink-0 items-center gap-1 self-center">
      {attention && <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-warn" />}
      {unread && <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-accent" />}
      <span className="rounded-md bg-bg-active px-1.5 text-[10.5px] leading-[15px] tabular-nums text-ink-faint">
        {sessions.length}
      </span>
    </span>
  );
}

/** Workspace 悬浮目录结构 Tip：展示该工作区包含的各个物理目录路径与主目录 */
export function WorkspaceFoldersTip({ workspace }: { workspace: WorkspaceInfo }): JSX.Element {
  const t = useT();
  const folders = workspace.folders;
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const isZh = lang === 'zh';

  if (folders.length === 0) {
    return (
      <div className="min-w-[120px] select-none px-2 py-1.5 text-center text-[11px] italic text-ink-faint">
        {isZh ? '暂无包含目录' : 'No folders'}
      </div>
    );
  }

  return (
    <div className="w-max min-w-[140px] max-w-[360px] select-none text-left py-0.5">
      {/* 高度双上界：① 设计上限 240px；② 浮层锚点到视口边缘的可用高（Tip 以
          --tip-avail-h 下发，扣掉浮层自身 padding）——窗口矮时同步收窄，超高部分
          交给内部滚动。绝不让行落到视口外（裁掉的行滚不到）。 */}
      <div
        className="divide-y divide-line/25 overflow-y-auto overscroll-contain pr-0.5 scroll-quiet"
        style={{ maxHeight: 'min(15rem, calc(var(--tip-avail-h, 15rem) - 16px))' }}
      >
        {folders.map((folder, idx) => {
          const folderName = folder.split(/[\\/]/).filter(Boolean).pop() ?? folder;
          const isDefault = idx === 0 && folders.length > 1;
          return (
            <div
              key={folder || idx}
              className="flex items-start gap-2.5 py-1.5 first:pt-0.5 last:pb-0.5"
            >
              <div className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
                <Folder
                  size={13.5}
                  className={isDefault ? 'text-accent' : 'text-ink-soft/75'}
                />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span
                    className={`min-w-0 truncate text-[12px] leading-snug ${
                      isDefault ? 'font-medium text-ink' : 'text-ink/90'
                    }`}
                    title={folderName}
                  >
                    {folderName}
                  </span>
                  {isDefault && (
                    <span className="shrink-0 rounded-[4px] border border-accent/25 bg-accent/12 px-1.5 py-[1.5px] text-[9.5px] font-medium leading-none text-accent">
                      {t('defaultFolder')}
                    </span>
                  )}
                </div>
                <div
                  className="mt-0.5 truncate font-mono text-[10px] leading-tight text-ink-faint"
                  title={folder}
                >
                  {folder}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** 组内是否有在跑会话 —— 直接读共享活跃快照的 `isRunning`（回合/投递/后台/赛马同源），
 *  折叠态星轨与行图标（RowIndicator 品牌三星）同口径。 */
function useGroupRunning(
  sessions: SessionMeta[],
  activities: ReadonlyMap<string, SessionActivitySnapshot>,
): boolean {
  return useMemo(
    () => sessions.some((m) => activities.get(m.id)?.isRunning === true),
    [sessions, activities],
  );
}

/** 组内会话的「展开更多 / 收起」分页尾部按钮（Workspace / Project 共用）。 */
function ShowMoreToggle({
  canCollapse,
  hiddenCount,
  plannedInc,
  nextHiddenCount,
  hasUnread = false,
  onMore,
  onLess,
}: {
  canCollapse: boolean;
  hiddenCount: number;
  plannedInc: number;
  nextHiddenCount: number;
  hasUnread?: boolean;
  onMore: () => void;
  onLess: () => void;
}): JSX.Element | null {
  const t = useT();
  // 展开按钮只以 hiddenCount > 0 为准：折叠子行占原始分页预算时 expandableTotal 可能 <= 7，
  // 若先按 total <= 7 早退会吞掉「展开剩余」按钮并让靠后的可展开会话永久不可达。
  if (hiddenCount > 0) {
    // 增量口径与手机端同源（resolveNextGroupExpandJump）：中间档报本次实际增量，最后一跳报剩余。
    const isLastJump = nextHiddenCount === 0 || plannedInc <= 0;
    return (
      <button
        onClick={onMore}
        className="flex w-full items-center rounded-md py-0.5 pr-2 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft"
        style={{ paddingLeft: 32 }}
      >
        {hasUnread && <span aria-hidden="true" className="mr-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />}
        {isLastJump
          ? t('sidebarShowMoreRest', { n: hiddenCount })
          : t('sidebarShowMoreSteps', { n: plannedInc, m: hiddenCount })}
      </button>
    );
  }
  if (!canCollapse) return null;
  return (
    <button
      onClick={onLess}
      className="flex w-full items-center rounded-md py-0.5 pr-2 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft"
      style={{ paddingLeft: 32 }}
    >
      {t('sidebarShowLess')}
    </button>
  );
}

/** 组内可见行与分页尾部按钮（Workspace / Project 共用）。 */
function GroupRowsWithMore({
  sessions,
  allSessions,
  visibleCount,
  limitKey,
  activeSessionId,
  activities,
  onSelect,
  setGroupVisibleLimit,
  reveal,
}: {
  sessions: SessionMeta[];
  allSessions: SessionMeta[];
  visibleCount: number;
  limitKey: string;
  activeSessionId: string | null;
  activities: ReadonlyMap<string, SessionActivitySnapshot>;
  onSelect: (id: string) => void;
  setGroupVisibleLimit: (key: string, limit: number) => void;
  reveal: { sessionId: string; nonce: number } | null;
}): JSX.Element {
  const collapsedBranches = useSidebarLayoutStore((s) => s.collapsedBranches);
  const { visibleRows, hiddenExpandableRows, canCollapse, jump, hiddenHasUnread } = useMemo(() => {
    const rows = arrange(sessions, allSessions);
    const isKeep = (r: ArrangedRow): boolean =>
      isArrangedRowPinnedOpen(r, activities, activeSessionId);
    const sliced = sliceArrangedRows(rows, visibleCount, collapsedBranches, isKeep);
    const hiddenCount = sliced.hiddenExpandableRows.length;
    const resolvedJump = resolveNextGroupExpandJump(
      visibleCount,
      hiddenCount,
      (candLimit) =>
        sliceArrangedRows(rows, candLimit, collapsedBranches, isKeep).hiddenExpandableRows.length,
    );
    // 只有收起回默认档后确实会隐藏可展开行时才显示「收起」，避免无作用按钮；
    // 同时覆盖「折叠子行占原始预算导致 expandableTotal<=7 但点展开确实露出了靠后 root」的对称收起场景。
    const showLess =
      hiddenCount === 0 &&
      visibleCount > GROUP_VISIBLE_DEFAULT &&
      sliceArrangedRows(rows, GROUP_VISIBLE_DEFAULT, collapsedBranches, isKeep)
        .hiddenExpandableRows.length > 0;
    const hasUnread = sliced.hiddenRows.some((r) =>
      isSessionUnreadVisible(r.meta, activities.get(r.meta.id)),
    );
    return { ...sliced, canCollapse: showLess, jump: resolvedJump, hiddenHasUnread: hasUnread };
  }, [sessions, allSessions, visibleCount, collapsedBranches, activities, activeSessionId]);
  return (
    <>
      <ArrangedRows rows={visibleRows} activeSessionId={activeSessionId} onSelect={onSelect} depthOffset={0} reveal={reveal} />
      <ShowMoreToggle
        canCollapse={canCollapse}
        hiddenCount={hiddenExpandableRows.length}
        plannedInc={jump.plannedInc}
        nextHiddenCount={jump.nextHiddenCount}
        hasUnread={hiddenHasUnread}
        onMore={() => setGroupVisibleLimit(limitKey, jump.nextLimit)}
        onLess={() => setGroupVisibleLimit(limitKey, GROUP_VISIBLE_DEFAULT)}
      />
    </>
  );
}

export function WorkspaceGroup({
  workspace,
  sessions,
  allSessions,
  allWorkspaces,
  activeSessionId,
  onSelect,
  onEdit,
  reveal = null,
}: {
  workspace: WorkspaceInfo;
  sessions: SessionMeta[];
  allSessions: SessionMeta[];
  /** 同列表内全部工作区（多根同名消歧投影需要，纯展示用）。 */
  allWorkspaces: readonly WorkspaceInfo[];
  activeSessionId: string | null;
  onSelect: (id: string) => void;
  onEdit: () => void;
  reveal?: { sessionId: string; nonce: number } | null;
}): JSX.Element {
  const t = useT();
  const removeWorkspace = useChatStore((s) => s.removeWorkspace);
  const createSession = useChatStore((s) => s.createSession);
  // 组内还有对话时禁止移除（查全量列表，不受侧栏筛选器影响；已归档的不算）。
  // 口径与展示集同源（isLiveWorkspaceMember / liveWorkspaceIdSet）：不入侧栏的
  // sidechat 分支/赛马角色会话不算成员 —— 用户看不见它们，也就无从归档，计入会永久卡住移除。
  const hasSessions = useChatStore((s) => liveWorkspaceIdSet(s.sessions).has(workspace.id));
  const activities = useSessionActivityMap();
  const collapsed = useChatStore((s) => Boolean(s.collapsedWorkspaces[workspace.id]));
  const toggleWorkspaceCollapse = useChatStore((s) => s.toggleWorkspaceCollapse);
  const expanded = !collapsed;
  // 「展开更多」分页上限与导航序列同源（sidebarLayoutStore 单一真值）。
  const limitKey = groupLimitKey('ws', workspace.id);
  const visibleCount = useSidebarLayoutStore((s) => s.groupVisibleLimits[limitKey] ?? GROUP_VISIBLE_LIMIT);
  const setGroupVisibleLimit = useSidebarLayoutStore((s) => s.setGroupVisibleLimit);

  const hasRunningSession = useGroupRunning(sessions, activities);
  const orbitActive = !expanded && hasRunningSession;
  const [menuOpen, setMenuOpen] = useState(false);
  const [pickOpen, setPickOpen] = useState(false);
  const revealHandled = useRef(0);
  const archiveAll = useArchiveAll(() =>
    useChatStore.getState().sessions.filter((x) => isLiveWorkspaceMember(x, workspace.id)),
  );
  // 定位请求：目标在本组则展开分组；落在「显示更多」分页切片外的把切片放大到包含它。
  useEffect(() => {
    if (!reveal || reveal.nonce === revealHandled.current) return;
    const arranged = arrange(sessions, allSessions);
    const idx = arranged.findIndex((r) => r.meta.id === reveal.sessionId);
    if (idx < 0) return;
    revealHandled.current = reveal.nonce;
    if (collapsed) toggleWorkspaceCollapse(workspace.id);
    const { groupVisibleLimits, collapsedBranches } = useSidebarLayoutStore.getState();
    const cur = groupVisibleLimits[limitKey] ?? GROUP_VISIBLE_LIMIT;
    if (shouldBumpRevealLimit(arranged, reveal.sessionId, cur, collapsedBranches, activities, activeSessionId)) {
      setGroupVisibleLimit(limitKey, Math.max(cur, idx + 1 + REVEAL_PAGE_CONTEXT_ROWS));
    }
  }, [reveal, sessions, allSessions, collapsed, toggleWorkspaceCollapse, workspace.id, limitKey, setGroupVisibleLimit, activities, activeSessionId]);

  // 工作区主名称投影（首目录基名，去除尾部 +xx 项目挤占；契约 318 只读投影）。
  const { main } = projectWorkspaceName(workspace, allWorkspaces);
  const holdsActive = !!activeSessionId && sessions.some((m) => m.id === activeSessionId);
  const headerBg = menuOpen || pickOpen
    ? 'bg-bg-hover'
    : collapsed && holdsActive
      ? 'bg-bg-active/55'
      : 'hover:bg-bg-hover';

  return (
    <div className="min-w-0">
      <div className={`group flex min-w-0 items-center gap-1 rounded-md py-1 pl-2 pr-1 transition-colors ${headerBg}`}>
        <Tip
          content={<WorkspaceFoldersTip workspace={workspace} />}
          side="right"
          align="start"
          maxWidth={380}
          delay={500}
          interactive
        >
          <button
            onClick={() => toggleWorkspaceCollapse(workspace.id)}
            className="flex min-w-0 flex-1 items-center gap-2 text-ui text-ink"
          >
            {/* 工作区专属 Layers 图标（跨端同构）；折叠在跑时挂载星芒公转并点亮金色 */}
            <SidebarLeadSlot orbit={orbitActive}>
              <Layers size={15} className={`shrink-0 ${orbitActive ? 'text-accent' : 'text-ink-soft'}`} />
            </SidebarLeadSlot>
            <span className={`min-w-0 truncate ${expanded ? 'font-medium' : 'text-ink-soft'}`}>{main}</span>
            {/* 移除常驻 ×目录数与尾部 +xx 项目挤占（完整目录明细由右侧悬浮卡承载）；折叠态仅展示会话状态摘要 */}
            {collapsed && <CollapsedSummary sessions={sessions} activities={activities} />}
          </button>
        </Tip>
        <DotMenu
          onOpenChange={(open) => {
            setMenuOpen(open);
            if (open) archiveAll.reset();
          }}
          items={[
            { icon: <Pencil size={13} />, label: t('renameWorkspace'), onClick: onEdit },
            {
              icon: archiveAll.busy ? <BrandSpinner size={13} color="var(--accent)" /> : <Archive size={13} />,
              label: archiveAll.busy ? t('archiveAllBusy') : t('archiveAllChats'),
              confirmLabel: t('confirmArchive'),
              disabled: archiveAll.busy || !hasSessions,
              title: archiveAll.busy ? t('archiveAllBusy') : undefined,
              onClick: () => void archiveAll.run(),
            },
            {
              icon: <Trash2 size={13} />,
              label: t('removeWorkspace'),
              danger: true,
              disabled: hasSessions,
              title: hasSessions ? t('removeWorkspaceBlocked') : undefined,
              onClick: () => void removeWorkspace(workspace.id),
            },
          ]}
          footer={archiveAll.result ? () => <ArchiveAllSummary result={archiveAll.result!} /> : undefined}
        />
        <EnginePick
          title={t('newSession')}
          onOpenChange={setPickOpen}
          onPick={(engine, opts) =>
            void createSession({
              engine,
              cwd: '',
              workspaceId: workspace.id,
              ...(opts?.customAcpEngineId ? { customAcpEngineId: opts.customAcpEngineId } : {}),
              // dsh 模式（会话级、创建时定死）随菜单选择一并落库。
              ...(opts?.agentPreset ? { agentPreset: opts.agentPreset } : {}),
              ...(opts?.worktree ? { worktree: { mode: 'new' as const } } : {}),
            })
          }
          btnClass="flex h-[17px] w-[17px] items-center justify-center rounded-md p-0.5 text-ink-faint opacity-0 transition hover:bg-bg-active hover:text-ink group-hover:opacity-100"
          iconSize={13}
          multiRootBadge={workspace.folders.length > 1}
          worktreeTarget={{ workspaceId: workspace.id }}
        />
      </div>
      <CollapsibleGroup expanded={expanded}>
        <GroupRowsWithMore
          sessions={sessions}
          allSessions={allSessions}
          visibleCount={visibleCount}
          limitKey={limitKey}
          activeSessionId={activeSessionId}
          activities={activities}
          onSelect={onSelect}
          setGroupVisibleLimit={setGroupVisibleLimit}
          reveal={reveal}
        />
      </CollapsibleGroup>
    </div>
  );
}

export function ProjectGroup({
  cwd,
  name,
  sessions,
  allSessions,
  activeSessionId,
  onSelect,
  reveal = null,
}: {
  cwd: string;
  name: string;
  sessions: SessionMeta[];
  allSessions: SessionMeta[];
  activeSessionId: string | null;
  onSelect: (id: string) => void;
  reveal?: { sessionId: string; nonce: number } | null;
}): JSX.Element {
  const t = useT();
  const createSession = useChatStore((s) => s.createSession);
  const deleteSession = useChatStore((s) => s.deleteSession);
  const races = useRaceStore((s) => s.races);
  const workspacesSetting = useChatStore((s) => s.settings?.workspaces);
  const removeFromSidebarWarn = useMemo(() => {
    const wsIds = new Set((workspacesSetting ?? []).map((w) => w.id));
    const ids = allSessions
      .filter((x) => x.archived && inProject(x, cwd) && (!x.workspaceId || !wsIds.has(x.workspaceId)))
      .map((x) => x.id);
    return summarizeDesktopSessionDeleteWarning(races, ids, t);
  }, [races, allSessions, workspacesSetting, cwd, t]);
  // 组内是否还有未归档会话（取全量列表，不受侧栏筛选器影响）。谓词与
  // groupSessions 的项目分组规则一致（inProject / liveProjectKeySet：worktree 会话
  // 归源仓库组）：无 workspaceId 或其 workspaceId 不在现有工作区集内（孤儿）才算本项目成员
  // ——与下方 archiveAll 同源。
  const projectKey = pathKey(cwd);
  const hasLiveSessions = useChatStore((s) => liveProjectKeySet(s.sessions, s.settings?.workspaces).has(projectKey));
  const activities = useSessionActivityMap();
  const collapsed = useChatStore((s) => Boolean(s.collapsedProjects[projectKey]));
  const toggleProjectCollapse = useChatStore((s) => s.toggleProjectCollapse);
  const expanded = !collapsed;
  // 「展开更多」分页上限与导航序列同源（sidebarLayoutStore 单一真值）。
  const limitKey = groupLimitKey('proj', projectKey);
  const visibleCount = useSidebarLayoutStore((s) => s.groupVisibleLimits[limitKey] ?? GROUP_VISIBLE_LIMIT);
  const setGroupVisibleLimit = useSidebarLayoutStore((s) => s.setGroupVisibleLimit);

  const hasRunningSession = useGroupRunning(sessions, activities);
  const orbitActive = !expanded && hasRunningSession;
  const [menuOpen, setMenuOpen] = useState(false);
  const [pickOpen, setPickOpen] = useState(false);
  const revealHandled = useRef(0);
  const archiveAll = useArchiveAll(() => {
    const { sessions: all, settings } = useChatStore.getState();
    const wsIds = new Set((settings?.workspaces ?? []).map((w) => w.id));
    return all.filter((x) => isLiveProjectMember(x, cwd, wsIds));
  });
  // 定位请求：目标在本组则展开分组；落在「显示更多」分页切片外的把切片放大到包含它。
  useEffect(() => {
    if (!reveal || reveal.nonce === revealHandled.current) return;
    const arranged = arrange(sessions, allSessions);
    const idx = arranged.findIndex((r) => r.meta.id === reveal.sessionId);
    if (idx < 0) return;
    revealHandled.current = reveal.nonce;
    if (collapsed) toggleProjectCollapse(projectKey);
    const { groupVisibleLimits, collapsedBranches } = useSidebarLayoutStore.getState();
    const cur = groupVisibleLimits[limitKey] ?? GROUP_VISIBLE_LIMIT;
    if (shouldBumpRevealLimit(arranged, reveal.sessionId, cur, collapsedBranches, activities, activeSessionId)) {
      setGroupVisibleLimit(limitKey, Math.max(cur, idx + 1 + REVEAL_PAGE_CONTEXT_ROWS));
    }
  }, [reveal, sessions, allSessions, collapsed, toggleProjectCollapse, projectKey, limitKey, setGroupVisibleLimit, activities, activeSessionId]);

  /** 从侧栏移除空项目：删除该 cwd 下全部已归档会话（项目按 cwd 派生，
   *  归档会话清空后项目自然消失）。组内还有未归档对话时禁用——先归档。
   *  谓词与 archiveAll 同源（inProject），只取 archived 分支。 */
  const removeFromSidebar = async (): Promise<void> => {
    const { sessions: all, settings } = useChatStore.getState();
    const wsIds = new Set((settings?.workspaces ?? []).map((w) => w.id));
    const list = all.filter(
      (x) => x.archived && inProject(x, cwd) && (!x.workspaceId || !wsIds.has(x.workspaceId)),
    );
    for (const s of list) {
      try {
        await deleteSession(s.id);
      } catch {
        // 单项失败不阻断其余（脏 worktree 会话会由 deleteSession 兜底弹确认框，
        // 错误已在 deleteSession 内落 rlog）。
      }
    }
  };

  const holdsActive = !!activeSessionId && sessions.some((m) => m.id === activeSessionId);
  const headerBg = menuOpen || pickOpen
    ? 'bg-bg-hover'
    : collapsed && holdsActive
      ? 'bg-bg-active/55'
      : 'hover:bg-bg-hover';

  return (
    <div className="min-w-0">
      <div className={`group flex min-w-0 items-center gap-1 rounded-md py-1 pl-2 pr-1 transition-colors ${headerBg}`}>
        <Tip content={cwd} side="right" align="start" delay={500}>
          <button onClick={() => toggleProjectCollapse(projectKey)} className="flex min-w-0 flex-1 items-center gap-2 text-ui text-ink">
            <SidebarLeadSlot orbit={orbitActive}>
              {expanded ? (
                <FolderOpen size={15} className="shrink-0 text-ink-soft" />
              ) : (
                <Folder size={15} className={`shrink-0 ${orbitActive ? 'text-accent' : 'text-ink-soft'}`} />
              )}
            </SidebarLeadSlot>
            <span className={`min-w-0 truncate ${expanded ? 'font-medium' : 'text-ink-soft'}`}>{name}</span>
            {collapsed && <CollapsedSummary sessions={sessions} activities={activities} />}
          </button>
        </Tip>
        <DotMenu
          onOpenChange={(open) => {
            setMenuOpen(open);
            if (open) archiveAll.reset();
          }}
          items={[
            {
              icon: archiveAll.busy ? <BrandSpinner size={13} color="var(--accent)" /> : <Archive size={13} />,
              label: archiveAll.busy ? t('archiveAllBusy') : t('archiveAllChats'),
              confirmLabel: t('confirmArchive'),
              disabled: archiveAll.busy || !hasLiveSessions,
              title: archiveAll.busy ? t('archiveAllBusy') : undefined,
              onClick: () => void archiveAll.run(),
            },
            {
              icon: <Trash2 size={13} />,
              label: t('removeWorkspace'),
              danger: true,
              confirmLabel: removeFromSidebarWarn.confirmLabel ?? t('confirmDelete'),
              disabled: hasLiveSessions,
              title: hasLiveSessions ? t('removeWorkspaceBlocked') : (removeFromSidebarWarn.warningText ?? undefined),
              onClick: () => void removeFromSidebar(),
            },
          ]}
          footer={(close) => (
            <>
              {archiveAll.result && <ArchiveAllSummary result={archiveAll.result} />}
              <div className="px-2 pb-0.5 pt-1 text-[10.5px] tracking-wide text-ink-faint">{t('railOpenIn')}</div>
              <OpenInList folders={[cwd]} onPick={close} />
            </>
          )}
        />
        <EnginePick
          title={t('newSession')}
          onOpenChange={setPickOpen}
          onPick={(engine, opts) =>
            void createSession({
              engine,
              cwd,
              ...(opts?.customAcpEngineId ? { customAcpEngineId: opts.customAcpEngineId } : {}),
              // dsh 模式（会话级、创建时定死）随菜单选择一并落库。
              ...(opts?.agentPreset ? { agentPreset: opts.agentPreset } : {}),
              ...(opts?.worktree ? { worktree: { mode: 'new' as const } } : {}),
            })
          }
          btnClass="flex h-[17px] w-[17px] items-center justify-center rounded-md p-0.5 text-ink-faint opacity-0 transition hover:bg-bg-active hover:text-ink group-hover:opacity-100"
          iconSize={13}
          worktreeTarget={{ cwd }}
        />
      </div>
      <CollapsibleGroup expanded={expanded}>
        <GroupRowsWithMore
          sessions={sessions}
          allSessions={allSessions}
          visibleCount={visibleCount}
          limitKey={limitKey}
          activeSessionId={activeSessionId}
          activities={activities}
          onSelect={onSelect}
          setGroupVisibleLimit={setGroupVisibleLimit}
          reveal={reveal}
        />
      </CollapsibleGroup>
    </div>
  );
}
