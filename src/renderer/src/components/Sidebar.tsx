/**
 * Sidebar — session navigator, four top-level groups (Pinned / Workspaces /
 * Projects / Chats), a filter menu, and a bottom utility area
 * (scheduled-tasks entry + gear menu with language/theme quick switches).
 * Sessions nest under their workspace/project; fork branches indent under
 * their parent.
 *
 * 本文件是**主容器与公开符号门面**（契约 448）：分组/排序/树序纯函数、会话行、
 * 分组头与三套弹出菜单分别下沉到 `./sidebar/*` 叶子模块，这里按原名 100% 重导出，
 * `App.tsx` / `shortcuts.ts` / `mission/SessionCard.tsx` 与既有侧栏单测零破坏。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { Archive, CalendarClock, LayoutDashboard, Plus, Search, X } from 'lucide-react';

import { useChatStore } from '../store/chatStore';
import { useSidebarLayoutStore } from '../store/sidebarLayoutStore';
import { useXAgentStore } from '../store/xagentStore';
import { useBoardInboxCount } from '../hooks/useBoardInboxCount';
import type { EngineId, WorkspaceInfo } from '@shared/types';
import { useT } from '../i18n';
import { formatShortcutText } from '../shortcuts';
import { liveProjectKeys } from '../workspaceContext';
import WorkspaceDialog from './WorkspaceDialog';
import { FolderBrowserModal } from './FolderBrowserModal';
import { UsageQuickButton } from './UsageQuota';
import { BrandMark } from './brand';
import { useEdgeFade } from '../hooks/useEdgeFade';
import { useHostRaceSummaries, useSessionActivityMap } from '../hooks/useSessionActivity';
import { CollapsibleGroup } from './CollapsibleGroup';
import { Tip } from './Tip';
import { EdgeFade } from './FadeScroll';
import { ArrangedRows, SidebarLeadSlot } from './sidebar/SessionRow';
import { GroupHeader, EmptyHint, ProjectGroup, WorkspaceGroup } from './sidebar/SidebarGroups';
import { FilterMenu, GearMenu, type EnginePickOpts } from './sidebar/SidebarMenus';
import { useSidebarPeekLock } from './sidebar/SidebarOverlayContext';
import {
  applyFilter,
  arrange,
  filterEmptyGroups,
  groupSessions,
  isSidebarMember,
} from './sidebar/sidebarModel';
import { revealSidebarSession } from './sidebar/revealScroll';

const EMPTY_WORKSPACES: WorkspaceInfo[] = [];

export default function Sidebar({ overlay }: { overlay?: boolean }): JSX.Element {
  const t = useT();
  const sessions = useChatStore((s) => s.sessions);
  // Stable fallback — inline `?? []` creates a fresh array per snapshot and
  // sends React's useSyncExternalStore into an infinite loop (白屏根因).
  const workspaces = useChatStore((s) => s.settings?.workspaces) ?? EMPTY_WORKSPACES;
  const filter = useChatStore((s) => s.filter);
  const worktreePending = useChatStore((s) => s.worktreePending);
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const selectSession = useChatStore((s) => s.selectSession);
  const settings = useChatStore((s) => s.settings);
  const sidebarWidth = useSidebarLayoutStore((s) => s.sidebarWidth);
  const [wsDialog, setWsDialog] = useState<{ open: boolean; editing: WorkspaceInfo | null }>({ open: false, editing: null });
  // 刚创建的空工作区临时豁免「隐藏无对话分组」：否则弹窗一关它就从侧栏消失，
  // 用户会误以为创建失败。组内出现首个会话后自动收回豁免。
  const [freshWorkspaceId, setFreshWorkspaceId] = useState<string | null>(null);
  // 「Projects 组头 + → 选引擎 → 浏览目录 → 建会话」的中间态：浏览器第二步也要带上
  // 第一步选定的 dsh 模式（否则这一步把模式吞掉）。
  const [quickProjectEngine, setQuickProjectEngine] = useState<{ engine: EngineId; agentPreset?: string } | null>(null);
  // 浮出侧栏打开工作区/目录弹窗（含无 column host 时就地渲染的遮罩）期间保活 peek，
  // 否则外层容器切回 opacity-0 会把就地挂载的工作区弹窗一并隐形。
  useSidebarPeekLock(!!overlay && (wsDialog.open || quickProjectEngine !== null));
  const searchOpen = useChatStore((s) => s.sidebarSearchOpen);
  const setSearchOpen = (v: boolean): void => useChatStore.getState().setSearchPanelOpen(v, 'sidebar-button');

  // 赛马角色会话（raceId 标记）与 sidechat 临时分支（sidechat 标记）不入侧栏
  // —— 赛马寄生于宿主对话（🏇 入口查看）；sidechat 只活在右侧 SideChatPanel，关 tab 即删。
  // 活跃态单一真源：整表快照供筛选/排序/组头/行共用（不再订阅整张 races 建索引）。
  const activities = useSessionActivityMap();
  const xagentSignals = useXAgentStore((s) => s.parentSignals);
  const sortSignals = useMemo(
    () => ({ activities, derivedFamilySignals: xagentSignals }),
    [activities, xagentSignals],
  );
  const visible = useMemo(
    () => applyFilter(sessions.filter(isSidebarMember), filter, worktreePending, sessions, undefined, sortSignals),
    [sessions, filter, worktreePending, sortSignals],
  );
  // 分组排序跟随筛选菜单的「更新时间 / 进行中优先 / 创建时间」：工作区与项目同口径。
  const groups = useMemo(
    () => groupSessions(visible, workspaces, sessions, filter.sort, sortSignals),
    [visible, workspaces, sessions, filter.sort, sortSignals],
  );
  // 「隐藏无对话的工作区/项目」只影响渲染集合，不改变分组数据与成员判定。
  const displayGroups = useMemo(
    () => filterEmptyGroups(groups, filter.hideEmptyGroups, freshWorkspaceId ? new Set([freshWorkspaceId]) : undefined),
    [groups, filter.hideEmptyGroups, freshWorkspaceId],
  );
  useEffect(() => {
    if (!freshWorkspaceId) return;
    if (sessions.some((x) => !x.archived && x.workspaceId === freshWorkspaceId)) setFreshWorkspaceId(null);
  }, [freshWorkspaceId, sessions]);
  const archivedCount = useMemo(() => sessions.filter((s) => s.archived).length, [sessions]);
  // 总控制台入口角标：等你处理的会话数（awaiting/error）+ 等人工处理的赛马宿主。
  // 用低频赛马签名聚合表按宿主计数：interrupted 不进 awaiting，finalize 与共享 awaiting 一致。
  const hostRaces = useHostRaceSummaries();
  const inboxCount = useBoardInboxCount(hostRaces);

  // 分组头“+”快捷创建 — 先选引擎再建会话，避免进会话后切引擎产生分支
  const createSession = useChatStore((s) => s.createSession);
  const listFade = useEdgeFade();
  // 四大分组（Pinned / Workspaces / Projects / Chats）的顶层折叠状态。
  const wsCollapsed = useChatStore((s) => s.wsCollapsed);
  const setWsCollapsed = useChatStore((s) => s.setWsCollapsed);
  const projCollapsed = useChatStore((s) => s.projCollapsed);
  const setProjCollapsed = useChatStore((s) => s.setProjCollapsed);
  const collapsedWorkspaces = useChatStore((s) => s.collapsedWorkspaces);
  const collapsedProjects = useChatStore((s) => s.collapsedProjects);
  const toggleAllWorkspacesCollapse = useChatStore((s) => s.toggleAllWorkspacesCollapse);
  const toggleAllProjectsCollapse = useChatStore((s) => s.toggleAllProjectsCollapse);
  // 置顶对话 / Chats 一级折叠态：与 Alt 导航序列同源，上收到 sidebarLayoutStore
  // （原先为组件本地 state，折叠后仍能被快捷键导航命中）。
  const chatCollapsed = useSidebarLayoutStore((s) => s.chatsCollapsed);
  const setChatCollapsed = useSidebarLayoutStore((s) => s.setChatsCollapsed);
  // 置顶对话组 — 无置顶会话时整组不渲染（codex 同款：没 pin 就不占位）。
  const pinCollapsed = useSidebarLayoutStore((s) => s.pinnedCollapsed);
  const setPinCollapsed = useSidebarLayoutStore((s) => s.setPinnedCollapsed);
  // 临时筛选（状态 / 仅未读 / 仅待合流）显性化：Sessions 行出「已筛选 ×」胶囊。
  // 清除只复位这三项，「隐藏无对话分组」属长期视图偏好，不误清。
  const tempFilterActive = filter.status !== 'all' || filter.unreadOnly || filter.pendingMergeOnly;
  const clearTempFilters = (): void =>
    useChatStore.setState({ filter: { ...filter, status: 'all', unreadOnly: false, pendingMergeOnly: false } });
  // 一级分类「全部折叠 / 全部展开」判据必须与 store 动作**目标集合完全相同**：
  // store 的决策是「全部展开 → 全部折叠；否则 → 全部展开」，且目标集合分别是
  // ① 全部 settings.workspaces（含被 hideEmptyGroups 隐藏的空工作区）；
  // ② workspaceContext.liveProjectKeys（排除归档会话与工作区归属会话）。
  // 若这里改用 displayGroups，隐藏的折叠组/归档空项目组会让文案与动作反向。
  const projectTargets = useMemo(() => liveProjectKeys(sessions, workspaces), [sessions, workspaces]);
  const allWsExpanded = workspaces.length === 0 || workspaces.every((w) => !collapsedWorkspaces[w.id]);
  const allProjExpanded = projectTargets.size === 0 || [...projectTargets].every((k) => !collapsedProjects[k]);

  // 侧栏定位请求（通知跳转等导航场景）：退出搜索面板、展开目标所在顶层分组
  // （只动包含目标的那一组），然后等展开动画/重渲染完成后滚动到该行。
  const reveal = useChatStore((s) => s.sidebarReveal);
  const revealHandled = useRef(0);
  const revealCancel = useRef<(() => void) | null>(null);
  useEffect(() => () => revealCancel.current?.(), []);
  useEffect(() => {
    if (!reveal || reveal.nonce === revealHandled.current) return;
    revealHandled.current = reveal.nonce;
    const id = reveal.sessionId;
    // 搜索面板会顶掉会话列表 —— 定位意图优先，退出搜索。
    if (useChatStore.getState().sidebarSearchOpen) useChatStore.getState().setSearchPanelOpen(false, 'reveal');
    if (groups.pinned.some((m) => m.id === id)) setPinCollapsed(false);
    if (groups.workspaces.some((g) => g.sessions.some((m) => m.id === id))) setWsCollapsed(false);
    if (groups.projects.some((g) => g.sessions.some((m) => m.id === id))) setProjCollapsed(false);
    if (groups.chats.some((m) => m.id === id)) setChatCollapsed(false);
    // 只滚侧栏列表自身：`scrollIntoView` 的 `nearest` 语义会把目标贴在视口边
    // （上/下都没有上下文），且会连带滚动折叠组的隐藏滚动容器 —— 2026-11-10
    // 用户实测「定位到底边 / 上面的对话都不在视窗」的根因。展开动画、分页放大
    // 与排序重排都要等布局稳定；滚动后还要短窗校正布局漂移（见 revealScroll.ts）。
    revealCancel.current?.();
    revealCancel.current = revealSidebarSession({
      getScroller: () => listFade.ref.current,
      sessionId: id,
    });
  }, [reveal, groups, listFade.ref]);
  const quickNewChat = (engine: EngineId, opts?: EnginePickOpts): void =>
    // dsh 模式（会话级、创建时定）：菜单里选的是哪个模式就带哪个，缺省由主进程
    // 按 engineDefaults.dsh.agentPreset → dsh 侧默认 回退。
    void createSession({ engine, cwd: '', ...(opts?.agentPreset ? { agentPreset: opts.agentPreset } : {}) });
  const quickNewProject = async (engine: EngineId, opts?: EnginePickOpts): Promise<void> => {
    const mode = settings?.folderPickerMode ?? 'builtin';
    if (mode === 'native') {
      const dir = await window.cyberslots.dialogPickFolder();
      if (dir) {
        await createSession({ engine, cwd: dir, ...(opts?.agentPreset ? { agentPreset: opts.agentPreset } : {}) });
      }
    } else {
      // 目录浏览是第二步：模式随预选一起暂存，选完目录再一并带上（否则此处丢模式）。
      setQuickProjectEngine({ engine, agentPreset: opts?.agentPreset });
    }
  };
  return (
      <aside
        style={{ width: sidebarWidth }}
        className={`flex shrink-0 flex-col ${overlay ? 'h-full rounded-r-2xl bg-bg-canvas' : 'bg-transparent'
          }`}
      >
        {/* 新会话 + 总控制台 — Plus 图标左缘对齐下方 Folder 图标（均 16px from sidebar left）：
            8(px-2) + 1(border) + 7(pl) = 16；加号左右等距 = 1+7 = 8 = gap-2。
            pt-[5px] 使按钮中线落 y=64（40 标题条 + 5 + 38/2），与 h-12 头部（总控台/会话）中线对齐。
            契约 314：本行纵向高度与节奏严禁调整（全屏水平贯通线）。 */}
        <div className="flex items-center gap-[5px] pl-2 pr-[7px] pb-1 pt-[5px]">
          <Tip content={formatShortcutText(`${t('newSession')} (Ctrl+N)`)}>
            <button
              onClick={() => {
                // 新建对话落地页也是导航 —— 统一出口：退出赛马全屏视图（赛马后台继续）
                // 并关闭设置页等覆盖层。
                useChatStore.getState().openNewSession();
              }}
              className="flex min-w-0 flex-1 items-center gap-2 rounded-xl border border-line bg-bg pl-[7px] pr-3 py-2 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              <Plus size={14} /> {t('newSession')}
            </button>
          </Tip>
          {/* 总控制台入口 — p-1 小钮，图标 18px 与总控台头部同尺寸；图标右缘与 SESSIONS 行过滤按钮纵向对齐（同 pr-2）。
              -ml-[4px] 收窄与新会话按钮的间距，使新会话右缘对齐 SESSIONS 行搜索按钮右缘（8+22+4=34）。 */}
          <Tip content={formatShortcutText(`${t('mcTitle')} (Ctrl+D)`)}>
            <button
              onClick={() => useChatStore.getState().openDashboard()}
              className="relative flex shrink-0 items-center justify-center rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            >
              <LayoutDashboard size={18} />
              {inboxCount > 0 && (
                <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-warn px-1 text-[9.5px] font-semibold leading-none text-white">
                  {inboxCount > 9 ? '9+' : inboxCount}
                </span>
              )}
            </button>
          </Tip>
        </div>
        {/* SESSIONS 标题行 + 搜索/筛选 — pr-2 与上方新会话行同右边距，
            gap-1 使搜索按钮右缘与新会话按钮右缘纵向对齐（8+22+4=34px = 总控台偏移量）。 */}
        <div className="flex items-center justify-between pl-4 pr-[9px] pb-1 pt-2.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="text-[11.5px] font-semibold uppercase tracking-wider text-ink-soft">{t('sessionsTitle')}</span>
            {tempFilterActive && (
              <Tip content={t('clearTemporaryFilters')}>
                <button
                  onClick={clearTempFilters}
                  aria-label={t('clearTemporaryFilters')}
                  className="flex h-[15px] shrink-0 items-center gap-0.5 rounded-full bg-accent/12 px-1.5 text-[10px] leading-[15px] text-accent transition hover:bg-accent/20"
                >
                  {t('filteredBadge')}
                  <X size={9} />
                </button>
              </Tip>
            )}
          </span>
          <div className="flex items-center gap-1">
            <Tip content={formatShortcutText(`${t('search')} (Ctrl+F)`)}>
              <button
                onClick={() => setSearchOpen(!searchOpen)}
                className={`rounded-md p-1 transition hover:bg-bg-hover ${searchOpen ? 'text-accent' : 'text-ink-faint hover:text-ink'}`}
              >
                <Search size={14} />
              </button>
            </Tip>
            <FilterMenu />
          </div>
        </div>

        {/* 会话列表导航 */}
        <div className="relative min-h-0 flex-1">
          <nav
            ref={listFade.ref}
            className="absolute inset-0 scroll-quiet overflow-y-auto overflow-x-hidden px-2 pb-2"
          >
            {displayGroups.pinned.length > 0 && (
              <>
                <GroupHeader label={t('pinnedChats')} collapsed={pinCollapsed} onToggle={() => setPinCollapsed(!pinCollapsed)} />
                <CollapsibleGroup expanded={!pinCollapsed}>
                  <ArrangedRows rows={arrange(displayGroups.pinned, sessions)} activeSessionId={activeSessionId} onSelect={(id) => selectSession(id)} reveal={reveal} />
                </CollapsibleGroup>
              </>
            )}

            <GroupHeader
              label={t('workspaces')}
              addTitle={t('newWorkspace')}
              onAdd={() => setWsDialog({ open: true, editing: null })}
              collapsed={wsCollapsed}
              onToggle={() => setWsCollapsed(!wsCollapsed)}
              onToggleAll={workspaces.length > 0 ? () => toggleAllWorkspacesCollapse() : undefined}
              allExpanded={allWsExpanded}
            />
            <CollapsibleGroup expanded={!wsCollapsed}>
              {displayGroups.workspaces.length === 0
                ? <EmptyHint />
                : displayGroups.workspaces.map(({ workspace, sessions: list }) => (
                  <WorkspaceGroup
                    key={workspace.id}
                    workspace={workspace}
                    sessions={list}
                    allSessions={sessions}
                    allWorkspaces={workspaces}
                    activeSessionId={activeSessionId}
                    onSelect={selectSession}
                    onEdit={() => setWsDialog({ open: true, editing: workspace })}
                    reveal={reveal}
                  />
                ))
              }
            </CollapsibleGroup>

            <GroupHeader
              label={t('projects')}
              addTitle={t('newProject')}
              onAddEngine={(engine, opts) => void quickNewProject(engine, opts)}
              collapsed={projCollapsed}
              onToggle={() => setProjCollapsed(!projCollapsed)}
              onToggleAll={projectTargets.size > 0 ? () => toggleAllProjectsCollapse() : undefined}
              allExpanded={allProjExpanded}
            />
            <CollapsibleGroup expanded={!projCollapsed}>
              {displayGroups.projects.length === 0
                ? <EmptyHint />
                : displayGroups.projects.map(({ cwd, name, sessions: list }) => (
                  <ProjectGroup key={cwd} cwd={cwd} name={name} sessions={list} allSessions={sessions} activeSessionId={activeSessionId} onSelect={selectSession} reveal={reveal} />
                ))
              }
            </CollapsibleGroup>

            <GroupHeader label={t('chats')} addTitle={t('newChat')} onAddEngine={quickNewChat} collapsed={chatCollapsed} onToggle={() => setChatCollapsed(!chatCollapsed)} />
            <CollapsibleGroup expanded={!chatCollapsed}>
              {displayGroups.chats.length === 0
                ? <EmptyHint />
                : <ArrangedRows rows={arrange(displayGroups.chats, sessions)} activeSessionId={activeSessionId} onSelect={(id) => selectSession(id)} reveal={reveal} />
              }
            </CollapsibleGroup>
          </nav>
          {/* 边缘渐隐遮罩：覆盖式渐变，不用 mask（保 ClearType）；深浅主题自动跟随。 */}
          <EdgeFade from="canvas" start={listFade.start} end={listFade.end} />
        </div>

        {/* 左下角功能入口区 — 靠留白分隔，不用分隔线；三行首图标统一走 SidebarLeadSlot
            与上方会话树对齐 23.5px 图标轴 / 39px 文字轴（契约 291）。 */}
        <div className="px-2 pb-2 pt-2">
          <button
            onClick={() => useChatStore.getState().openShellView('cron')}
            className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
          >
            <SidebarLeadSlot>
              <CalendarClock size={15} className="shrink-0" />
            </SidebarLeadSlot>
            {t('scheduled')}
          </button>
          <button
            onClick={() => useChatStore.getState().openShellView('archived')}
            className="flex w-full items-center gap-2 rounded-lg py-2 pl-2 pr-1 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
          >
            <SidebarLeadSlot>
              <Archive size={15} className="shrink-0" />
            </SidebarLeadSlot>
            <span className="min-w-0 flex-1 truncate text-left">{t('archivedEntry')}</span>
            {archivedCount > 0 && (
              <span className="shrink-0 rounded-md bg-bg-active px-1.5 text-[10.5px] tabular-nums text-ink-faint">{archivedCount}</span>
            )}
          </button>
          <div className="mt-1 flex items-center justify-between pl-2 pr-0 pt-1">
            <span className="flex items-center gap-2 text-[11px] text-ink-faint">
              <SidebarLeadSlot>
                {/* ≥20px 完整形态 + accent 金色 —— 否则退化成认不出的灰色小方框。
                    24px 图标 shrink-0 居中落 15px 插槽内（SVG 留白越界不占流宽），
                    图标墨迹与上方 lucide 齐平（差 ≤0.4px），文字首字严格落 39px 纵轴。 */}
                <BrandMark size={24} className="shrink-0 text-accent" />
              </SidebarLeadSlot>
              {t('appName')}
            </span>
            <div className="flex items-center gap-0.5">
              {/* 用量入口在设置齿轮左侧 — 悬浮弹今日用量小窗，点击开大窗 */}
              <UsageQuickButton />
              <GearMenu />
            </div>
          </div>
        </div>

        <WorkspaceDialog
          open={wsDialog.open}
          editing={wsDialog.editing}
          fallbackScope="window"
          onClose={() => setWsDialog({ open: false, editing: null })}
          onCreated={(ws) => setFreshWorkspaceId(ws.id)}
        />

        <FolderBrowserModal
          open={quickProjectEngine !== null}
          multi={false}
          onClose={() => setQuickProjectEngine(null)}
          onPick={async (folders) => {
            const picked = quickProjectEngine;
            setQuickProjectEngine(null);
            if (!picked || !folders.length || !folders[0]) return;
            await createSession({
              engine: picked.engine,
              cwd: folders[0],
              ...(picked.agentPreset ? { agentPreset: picked.agentPreset } : {}),
            });
          }}
        />
      </aside>
  );
}

// --------------------------------------------------- public re-exports (门面)
// 契约 448：`Sidebar.tsx` 拆分后必须 100% 原名重导出既有公开符号，外部调用点
// （App.tsx / shortcuts.ts / mission/SessionCard.tsx）与既有侧栏单测零破坏。
export {
  applyFilter,
  arrange,
  computeTreeRailLines,
  filterEmptyGroups,
  flattenVisibleSidebarIds,
  formatSidebarSessionTitle,
  groupSessions,
  hostRaceState,
  indexRacesByHost,
  isLiveProjectMember,
  isLiveWorkspaceMember,
  isSidebarMember,
  projectWorkspaceName,
  RAIL_BASE_X,
  RAIL_LEAD_W,
  RAIL_LINE_COLOR,
  RAIL_STEP,
  sessionRankForSort,
} from './sidebar/sidebarModel';
export type { ArrangedRow, Groups, HostRaceState, RailLine, SidebarSort, SidebarSortSignals, SidebarTreeOrder, WorkspaceNameProjection } from './sidebar/sidebarModel';
export {
  ArrangedRows,
  LEAD_SLOT_CLS,
  RowIndicator,
  RowIndicatorPresenter,
  SessionBranchChevron,
  SessionBranchConnector,
  SessionBranchRail,
  SessionRow,
  SessionTreeRowShell,
  SidebarLeadSlot,
  SidebarRaceIndexContext,
  useHostRaces,
  useSidebarRaceIndex,
} from './sidebar/SessionRow';
export { archiveBlocked, EmptyHint, GroupHeader, ProjectGroup, WorkspaceFoldersTip, WorkspaceGroup } from './sidebar/SidebarGroups';
export { EnginePick, FilterMenu, GearMenu } from './sidebar/SidebarMenus';
export type { EnginePickOpts } from './sidebar/SidebarMenus';
