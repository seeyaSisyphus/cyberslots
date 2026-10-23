/**
 * Sidebar — session navigator, three top-level groups (Workspaces /
 * Projects / Chats), a filter menu, and a bottom utility area
 * (scheduled-tasks entry + gear menu with language/theme quick
 * switches). Sessions nest under their workspace/project; fork
 * branches indent under their parent.
 */

import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Archive,
  CalendarClock,
  Check,
  ChevronRight,
  CircleAlert,
  CircleHelp,
  Filter,
  Folder,
  FolderGit2,
  FolderOpen,
  GitBranch,
  Layers,
  Languages,
  LayoutDashboard,
  Lock,
  Moon,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  Trash2,
} from 'lucide-react';

import { DEFAULT_FILTER, HIDE_EMPTY_GROUPS_STORAGE_KEY, useChatStore, type SidebarFilter } from '../store/chatStore';
import { useRaceStore } from '../store/raceStore';
import { RaceHorse } from './RaceHorse';
import PlanetOrbit from './PlanetOrbit';
import { FolderBrowserModal } from './FolderBrowserModal';
import type { AppLanguage, AppSettings, EngineId, SessionMeta, WorkspaceInfo } from '@shared/types';
import type { WorktreeInspectResult, WorktreePendingSummary } from '@shared/ipc';
import { isRaceActive, raceAwaitingDecision, raceHostArchived, type RaceGroup } from '@shared/race';
import { computeFamilyTimestamps } from '@shared/sessionFamily';
import { dshPresetLabel } from '@shared/dshPresets';
import { timeAgo } from '@shared/format';
import { pathBaseName, pathKey, sessionProjectKey } from '../workspaceContext';
import { useLang, useT, type MsgKey } from '../i18n';
import WorkspaceDialog from './WorkspaceDialog';
import { OpenInList } from './OpenInRail';
import { EngineIcon, ENGINE_LABELS, PseudoWorkspaceBadge, useEngineOrder } from './EngineIcon';
import { UsageQuickButton } from './UsageQuota';
import { BrandMark, BrandSpinner } from './brand';
import DotMenu from './DotMenu';
import WorktreeToggle from './WorktreeToggle';
import { useEscClose } from '../hooks/useEscClose';
import { useMenuAnimation } from '../hooks/useMenuAnimation';
import { useEdgeFade } from '../hooks/useEdgeFade';
import { CollapsibleGroup } from './CollapsibleGroup';
import { rlog } from '../log/logger';
import { Tip } from './Tip';
import { EdgeFade } from './FadeScroll';

const EMPTY_WORKSPACES: WorkspaceInfo[] = [];
/** 分组内默认可见的会话上限，超出后折叠并显示"展开更多"按钮。 */
const GROUP_VISIBLE_LIMIT = 10;

/** 归档拦截：锁定对话、会话正在跑，或名下有进行中的赛马（被打断的不算）。
 *  非响应式取快照 — 批量归档与点击时兜底用；行内按钮的反应式
 *  禁用态在 SessionRow 里另行订阅。 */
function archiveBlocked(meta: SessionMeta): boolean {
  if (meta.locked) return true;
  if (meta.status === 'running' || meta.status === 'starting' || meta.status === 'awaiting') return true;
  // 用户刚发送、引擎尚未回 starting/running 时 meta.status 可能仍是 idle/closed；
  // sending/dispatching 瞬态同样拦截，避免动作层把「正在启动」的会话归档。
  const store = useChatStore.getState();
  if (store.sending[meta.id] || store.dispatching[meta.id]) return true;
  return Object.values(useRaceStore.getState().races).some((g) => g.parentSessionId === meta.id && isRaceActive(g));
}

/** 侧栏成员谓词（唯一来源）：赛马角色会话（raceId）与 sidechat 临时分支永远不进
 *  侧栏 —— 赛马寄生于宿主对话（🏇 入口查看），sidechat 只活在右侧 SideChatPanel。
 *  分组管理（成员判定 / 批量归档 / 移除守卫 / 空项目组常驻）必须与展示
 *  口径同源：这些会话用户既看不见也归档不了，若被算作组内成员，工作区/项目会被
 *  永久卡在「组内还有对话」而不能从侧栏移除。 */
export function isSidebarMember(meta: SessionMeta): boolean {
  return !meta.raceId && !meta.sidechat;
}

/** Workspace 组的「未归档侧栏成员」谓词：移除守卫与批量归档作用域同源。 */
export function isLiveWorkspaceMember(meta: SessionMeta, workspaceId: string): boolean {
  return isSidebarMember(meta) && !meta.archived && meta.workspaceId === workspaceId;
}

/** Project 组的「未归档侧栏成员」谓词：谓词与 groupSessions 项目分组同源
 *  （inProject：worktree 会话归源仓库组；无 workspaceId 或其 workspaceId 不在
 *  现有工作区集内（孤儿）才算本项目成员）。 */
export function isLiveProjectMember(meta: SessionMeta, cwd: string, wsIds: Set<string>): boolean {
  return isSidebarMember(meta) && !meta.archived && inProject(meta, cwd) && (!meta.workspaceId || !wsIds.has(meta.workspaceId));
}

interface ArchiveAllResult {
  archived: number;
  skipped: number;
  failed: number;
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
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ArchiveAllResult | null>(null);
  const running = useRef(false);

  const run = async (): Promise<void> => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setResult(null);
    try {
      // 执行前快照：先按作用域过滤，再剔除进行中/名下有进行中赛马的会话。
      // 归档过程中状态可能又变忙，chatStore.archiveSession 的动作层兜底会
      // 静默 return——这里以归档后 meta.archived 是否落定为准确计数依据。
      const candidates = collect();
      const eligible = candidates.filter((s) => !archiveBlocked(s));
      const blockedSkipped = candidates.length - eligible.length;
      let archived = 0;
      let lateSkipped = 0;
      let failed = 0;
      for (const s of eligible) {
        try {
          await useChatStore.getState().archiveSession(s.id, true);
          if (useChatStore.getState().sessions.some((m) => m.id === s.id && m.archived)) archived += 1;
          else lateSkipped += 1;
        } catch (err) {
          failed += 1;
          rlog.error('chat', 'batch archive session failed', { sessionId: s.id }, err);
        }
      }
      setResult({ archived, skipped: blockedSkipped + lateSkipped, failed });
    } finally {
      running.current = false;
      setBusy(false);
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
  const [wsDialog, setWsDialog] = useState<{ open: boolean; editing: WorkspaceInfo | null }>({ open: false, editing: null });
  // 刚创建的空工作区临时豁免「隐藏无对话分组」：否则弹窗一关它就从侧栏消失，
  // 用户会误以为创建失败。组内出现首个会话后自动收回豁免。
  const [freshWorkspaceId, setFreshWorkspaceId] = useState<string | null>(null);
  // 「Projects 组头 + → 选引擎 → 浏览目录 → 建会话」的中间态：浏览器第二步也要带上
  // 第一步选定的 dsh 模式（否则这一步把模式吞掉）。
  const [quickProjectEngine, setQuickProjectEngine] = useState<{ engine: EngineId; agentPreset?: string } | null>(null);
  const searchOpen = useChatStore((s) => s.sidebarSearchOpen);
  const setSearchOpen = (v: boolean): void => useChatStore.getState().setSearchPanelOpen(v, 'sidebar-button');

  // 赛马角色会话（raceId 标记）与 sidechat 临时分支（sidechat 标记）不入侧栏
  // —— 赛马寄生于宿主对话（🏇 入口查看）；sidechat 只活在右侧 SideChatPanel，关 tab 即删。
  const visible = useMemo(() => applyFilter(sessions.filter(isSidebarMember), filter, worktreePending, sessions), [sessions, filter, worktreePending]);
  const groups = useMemo(() => groupSessions(visible, workspaces, sessions), [visible, workspaces, sessions]);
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
  // 总控制台入口角标：等你处理的会话数（awaiting/error）+ 等决策的赛马。
  const races = useRaceStore((s) => s.races);
  const inboxCount = useMemo(() => {
    // 宿主已归档的赛马不计入角标（与总控台泳道/待办口径一致）。
    const archivedIds = new Set(sessions.filter((s) => s.archived).map((s) => s.id));
    return (
      sessions.filter((m) => !m.archived && !m.raceId && !m.sidechat && (m.status === 'awaiting' || m.status === 'error')).length +
      Object.values(races).filter((g) => raceAwaitingDecision(g) && !raceHostArchived(g, archivedIds)).length
    );
  }, [sessions, races]);

  // 分组头“+”快捷创建 — 先选引擎再建会话，避免进会话后切引擎产生分支
  const createSession = useChatStore((s) => s.createSession);
  const listFade = useEdgeFade();
  // 三大分组（Workspaces / Projects / Chats）的顶层折叠状态。
  const wsCollapsed = useChatStore((s) => s.wsCollapsed);
  const setWsCollapsed = useChatStore((s) => s.setWsCollapsed);
  const projCollapsed = useChatStore((s) => s.projCollapsed);
  const setProjCollapsed = useChatStore((s) => s.setProjCollapsed);
  const [chatCollapsed, setChatCollapsed] = useState(false);
  // 置顶对话组 — 无置顶会话时整组不渲染（codex 同款：没 pin 就不占位）。
  const [pinCollapsed, setPinCollapsed] = useState(false);
  // 侧栏定位请求（通知跳转等导航场景）：退出搜索面板、展开目标所在顶层分组
  // （只动包含目标的那一组），然后等展开动画/重渲染完成后滚动到该行。
  const reveal = useChatStore((s) => s.sidebarReveal);
  const revealHandled = useRef(0);
  const revealScrollTimer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(revealScrollTimer.current), []);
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
    // 滚动时机：CollapsibleGroup 展开动画 200ms + 分页放大/归档还原的重渲染。
    // 找不到（被筛选器滤掉 / 不入侧栏的会话）重试几轮后静默放弃。
    // 计时器挂 ref 而非 effect cleanup：groups 变化引发的重跑不应取消在途重试。
    clearTimeout(revealScrollTimer.current);
    let tries = 0;
    const attempt = (): void => {
      const el = listFade.ref.current?.querySelector(`[data-session-id="${CSS.escape(id)}"]`);
      if (el) {
        el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
        return;
      }
      if (++tries < 8) revealScrollTimer.current = setTimeout(attempt, 75);
    };
    revealScrollTimer.current = setTimeout(attempt, 240);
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
      className={`flex w-64 shrink-0 flex-col ${overlay ? 'h-full rounded-r-2xl bg-bg-canvas' : 'bg-transparent'
        }`}
    >
      {/* 新会话 + 总控制台 — Plus 图标左缘对齐下方 Folder 图标（均 16px from sidebar left）：
          8(px-2) + 1(border) + 7(pl) = 16；加号左右等距 = 1+7 = 8 = gap-2。
          pt-[5px] 使按钮中线落 y=64（40 标题条 + 5 + 38/2），与 h-12 头部（总控台/会话）中线对齐。 */}
      <div className="flex items-center gap-[5px] pl-2 pr-[5px] pb-1 pt-[5px]">
        <button
          onClick={() => {
            // 新建对话落地页也是导航 —— 统一出口：退出赛马全屏视图（赛马后台继续）
            // 并关闭设置页等覆盖层。
            useChatStore.getState().openNewSession();
          }}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-xl border border-line bg-bg-panel pl-[7px] pr-3 py-2 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
        >
          <Plus size={14} /> {t('newSession')}
        </button>
        {/* 总控制台入口 — p-1 小钮，图标 18px 与总控台头部同尺寸；图标右缘与 SESSIONS 行过滤按钮纵向对齐（同 pr-2）。
            -ml-[4px] 收窄与新会话按钮的间距，使新会话右缘对齐 SESSIONS 行搜索按钮右缘（8+22+4=34）。 */}
        <Tip content={t('mcTitle')}>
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
      <div className="flex items-center justify-between pl-4 pr-2 pb-1 pt-2.5">
        <span className="text-[11.5px] font-semibold uppercase tracking-wider text-ink-soft">Sessions</span>
        <div className="flex items-center gap-1">
          <Tip content={`${t('search')} (Ctrl+F)`}>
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
          className="absolute inset-0 scroll-quiet overflow-y-auto px-2 pb-2"
        >
          {displayGroups.pinned.length > 0 && (
            <>
              <GroupHeader label={t('pinnedChats')} collapsed={pinCollapsed} onToggle={() => setPinCollapsed(!pinCollapsed)} />
              <CollapsibleGroup expanded={!pinCollapsed}>
                <ArrangedRows rows={arrange(displayGroups.pinned, sessions)} activeSessionId={activeSessionId} onSelect={(id) => selectSession(id)} reveal={reveal} />
              </CollapsibleGroup>
            </>
          )}

          <GroupHeader label={t('workspaces')} addTitle={t('newWorkspace')} onAdd={() => setWsDialog({ open: true, editing: null })} collapsed={wsCollapsed} onToggle={() => setWsCollapsed(!wsCollapsed)} />
          <CollapsibleGroup expanded={!wsCollapsed}>
            {displayGroups.workspaces.length === 0
              ? <EmptyHint />
              : displayGroups.workspaces.map(({ workspace, sessions: list }) => (
                <WorkspaceGroup
                  key={workspace.id}
                  workspace={workspace}
                  sessions={list}
                  allSessions={sessions}
                  activeSessionId={activeSessionId}
                  onSelect={selectSession}
                  onEdit={() => setWsDialog({ open: true, editing: workspace })}
                  reveal={reveal}
                />
              ))
            }
          </CollapsibleGroup>

          <GroupHeader label={t('projects')} addTitle={t('newProject')} onAddEngine={(engine, opts) => void quickNewProject(engine, opts)} collapsed={projCollapsed} onToggle={() => setProjCollapsed(!projCollapsed)} />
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

      {/* 左下角功能入口区 — 靠留白分隔，不用分隔线 */}
      <div className="px-2 pb-2 pt-2">
        <button
          onClick={() => useChatStore.setState({ cronOpen: true })}
          className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
        >
          <CalendarClock size={15} />
          {t('scheduled')}
        </button>
        <button
          onClick={() => useChatStore.setState({ archivedOpen: true })}
          className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
        >
          <Archive size={15} />
          <span className="min-w-0 flex-1 truncate text-left">{t('archivedEntry')}</span>
          {archivedCount > 0 && (
            <span className="shrink-0 rounded-md bg-bg-active px-1.5 text-[10.5px] tabular-nums text-ink-faint">{archivedCount}</span>
          )}
        </button>
        <div className="mt-1 flex items-center justify-between px-2 pt-1">
          <span className="flex items-center gap-2 text-[11px] text-ink-faint">
            {/* ≥20px 完整形态 + accent 金色 —— 否则退化成认不出的灰色小方框。
                -ml 光学校正：24px 下墨迹偏右 4.8px，左移 4px 与上方 lucide 图标墨迹同线 */}
            <BrandMark size={24} className="-ml-1 text-accent" />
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

// ------------------------------------------------------------- grouping

export interface Groups {
  /** 置顶对话 — 置顶区，排在 Workspaces 之前；从原分组（workspace/project/chat）移出。 */
  pinned: SessionMeta[];
  workspaces: Array<{ workspace: WorkspaceInfo; sessions: SessionMeta[] }>;
  projects: Array<{ cwd: string; name: string; sessions: SessionMeta[] }>;
  chats: SessionMeta[];
}

export function groupSessions(sessions: SessionMeta[], workspaces: WorkspaceInfo[], allSessions: SessionMeta[]): Groups {
  const wsIds = new Set(workspaces.map((w) => w.id));
  const pinned: SessionMeta[] = [];
  const chats: SessionMeta[] = [];
  const byWs = new Map<string, SessionMeta[]>();
  // 项目组键 = pathKey(sessionProjectKey(s))：worktree 会话归进源仓库主工作区根
  // （不另立组）；pathKey 归一化吸收 cwd（realpath 反斜杠）与 repoRoot（git
  // 输出正斜杠/大小写）的表示差。rawByKey 记首个原始路径作显示/操作载体。
  const byCwd = new Map<string, SessionMeta[]>();
  const rawByKey = new Map<string, string>();
  const pushProject = (s: SessionMeta): void => {
    const raw = sessionProjectKey(s);
    const k = pathKey(raw);
    if (!byCwd.has(k)) {
      byCwd.set(k, []);
      rawByKey.set(k, raw);
    }
    byCwd.get(k)!.push(s);
  };

  for (const s of sessions) {
    // 置顶的会话收纳进置顶组，不再占原分组（归类而非复制）。
    if (s.pinned) {
      pinned.push(s);
      continue;
    }
    if (s.workspaceId && wsIds.has(s.workspaceId)) {
      byWs.set(s.workspaceId, [...(byWs.get(s.workspaceId) ?? []), s]);
    } else if (s.chatMode === 'work') {
      pushProject(s);
    } else {
      chats.push(s);
    }
  }

  // Project 组常驻：会话全部归档（或被筛选器滤空）后项目不消失，空置显示。
  // cwd 集合与排序时间戳都从全量列表推导，谓词与上面的分组规则一致。
  // 排序时间用家族时间戳（分支活动 = 项目最近使用）。
  const familyTimes = computeFamilyTimestamps(allSessions);
  const latestByCwd = new Map<string, number>();
  for (const s of allSessions) {
    // 隐藏成员（sidechat/赛马角色）不撑起空项目组：常驻只认侧栏成员的归档态。
    if (!isSidebarMember(s) || s.pinned || s.chatMode !== 'work' || (s.workspaceId && wsIds.has(s.workspaceId))) continue;
    const k = pathKey(sessionProjectKey(s));
    if (!byCwd.has(k)) {
      byCwd.set(k, []);
      rawByKey.set(k, sessionProjectKey(s));
    }
    latestByCwd.set(k, Math.max(latestByCwd.get(k) ?? 0, familyTimes.get(s.id) ?? s.updatedAt));
  }

  return {
    pinned,
    workspaces: workspaces.map((workspace) => ({ workspace, sessions: byWs.get(workspace.id) ?? [] })),
    projects: [...byCwd.entries()]
      .map(([k, list]) => {
        const cwd = rawByKey.get(k) ?? k;
        // 展示名走共享 pathBaseName：磁盘根 cwd（如 C:\）不能落成空标题。
        return { cwd, name: pathBaseName(cwd), sessions: list };
      })
      .sort((a, b) => (latestByCwd.get(pathKey(b.cwd)) ?? 0) - (latestByCwd.get(pathKey(a.cwd)) ?? 0)),
    chats,
  };
}

/** 侧栏渲染前的分组可见性过滤：开启时只保留当前展示集里仍有会话的
 *  工作区/项目组。pinned/chats 不受影响；空项目组常驻的数据口径仍保留在
 *  groupSessions 内，关闭开关即可恢复。 */
export function filterEmptyGroups(
  groups: Groups,
  hideEmptyGroups: boolean,
  keepWorkspaceIds?: ReadonlySet<string>,
): Groups {
  if (!hideEmptyGroups) return groups;
  return {
    ...groups,
    workspaces: groups.workspaces.filter((g) => g.sessions.length > 0 || keepWorkspaceIds?.has(g.workspace.id) === true),
    projects: groups.projects.filter((g) => g.sessions.length > 0),
  };
}

/** 项目组成员判定：分组键与 groupSessions 同源（worktree 会话归源仓库主
 *  工作区根），路径比较经 pathKey 归一化（Windows 不区分大小写/斜杠向）。 */
function inProject(x: SessionMeta, cwd: string): boolean {
  return x.chatMode === 'work' && pathKey(sessionProjectKey(x)) === pathKey(cwd);
}

// export：快捷键模块（shortcuts.ts）复用同一谓词算「Alt 系会话切换」的可见序列。
// allSessions = 家族宇宙（全量会话，含归档/赛马角色/sidechat 这些不进侧栏的成员）：
// 家族时间戳必须基于它计算，否则不可见子孙（如 sidechat 回合）的活动顶不起父行；
// 展示子集只负责呈现与筛选。缺省回落到展示集（单测/无隐藏子孙场景）。
export function applyFilter(
  sessions: SessionMeta[],
  f: SidebarFilter,
  pending: WorktreePendingSummary,
  allSessions: SessionMeta[] = sessions,
): SessionMeta[] {
  // 归档的会话不进侧栏 — 只在「已归档」入口里查看。
  let out = sessions.filter((s) => !s.archived);
  if (f.status !== 'all') {
    out = out.filter((s) => {
      switch (f.status) {
        case 'running':
          // 引擎启动中（starting）不是对话回合在途，不归入「进行中」筛选。
          return s.status === 'running';
        case 'awaiting':
          return s.status === 'awaiting';
        case 'error':
          return s.status === 'error';
        case 'done':
          return s.status === 'idle' || s.status === 'closed';
        default:
          return true;
      }
    });
  }
  if (f.unreadOnly) out = out.filter((s) => s.unread);
  // 仅看待合流：有待合流提交（ahead>0）/未提交改动（dirty）/冲突解决中
  // （merging）的隔离会话；不在汇总表里（探测失败/非隔离）一律视为无待合流。
  if (f.pendingMergeOnly) out = out.filter((s) => !!s.worktree && !!pending[s.id] && (pending[s.id]!.merging || pending[s.id]!.ahead > 0 || pending[s.id]!.dirty));
  const familyTimes = computeFamilyTimestamps(allSessions);
  return [...out].sort((a, b) =>
    f.sort === 'created' ? b.createdAt - a.createdAt : (familyTimes.get(b.id) ?? b.updatedAt) - (familyTimes.get(a.id) ?? a.updatedAt),
  );
}

/** Order sessions so fork branches (including engine-switch chained branches)
 *  nest under their nearest *visible* ancestor with depth+1 indentation.
 *  子会话沿 parentId 链挂到最近一个仍可见的祖先下（父归档/被筛选隐藏时不提升
 *  为一级）；整条祖先链都不可见才兜底 root。数据不动，父还原后自动缩回原位。
 *  allSessions 仅用于沿链向上找最近可见祖先；锚点只在当前展示集里挑，跨组不拼。 */
interface ArrangedRow {
  meta: SessionMeta;
  depth: number;
}

export function arrange(sessions: SessionMeta[], allSessions: SessionMeta[]): ArrangedRow[] {
  const ids = new Set(sessions.map((s) => s.id));
  const byId = new Map(allSessions.map((s) => [s.id, s]));
  const byParent = new Map<string, SessionMeta[]>();
  const roots: SessionMeta[] = [];

  /** Nearest visible ancestor still present in the display set; null = root. */
  const nearestAncestor = (s: SessionMeta): string | null => {
    let cur: string | undefined = s.parentId;
    const seen = new Set<string>();
    while (cur) {
      if (seen.has(cur)) return null; // cycle in ancestry -> treat as root
      seen.add(cur);
      if (ids.has(cur)) return cur;
      cur = byId.get(cur)?.parentId; // archived/filtered/absent -> keep walking up
    }
    return null;
  };

  for (const s of sessions) {
    const anchor = nearestAncestor(s);
    if (anchor) byParent.set(anchor, [...(byParent.get(anchor) ?? []), s]);
    else roots.push(s);
  }

  const out: ArrangedRow[] = [];
  const walk = (meta: SessionMeta, depth: number, stack: Set<string>): void => {
    if (stack.has(meta.id)) return; // defensive: break cycles in data
    stack.add(meta.id);
    out.push({ meta, depth });
    for (const child of byParent.get(meta.id) ?? []) walk(child, Math.min(depth + 1, 3), stack);
    stack.delete(meta.id);
  };
  for (const r of roots) walk(r, 0, new Set());
  return out;
}
export interface RailLine {
  /** 干线层级（1 表示 depth 0 延伸到 depth 1，2 表示 depth 1 延伸到 depth 2 ...） */
  level: number;
  /** 线的种类：'branch' 表示在当前行有拐弯引线接入；'pass' 表示祖先贯穿直垂线 */
  kind: 'branch' | 'pass';
  /** 对于 'branch'，若后续仍有同一父级的兄弟分支，则竖线继续向下延伸至行底 */
  continueDown?: boolean;
}

export const RAIL_BASE_X = 15;
export const RAIL_STEP = 24;
/** 拐弯横向引线宽度：精准衔接缩进卡片左边缘（RAIL_BASE_X + RAIL_LEAD_W === RAIL_STEP = 24px） */
export const RAIL_LEAD_W = 9;
export const RAIL_LINE_COLOR = 'color-mix(in srgb, var(--ink) 12%, transparent)';

/** 侧栏首列图标定宽插槽基类 —— 侧栏所有行首图标几何契约的单一真源：
 *  · w-[15px] 定宽：图标中心相对卡片恒为 px-2(8) + 7.5 = 15.5px，与导轨干线线体中心
 *    （RAIL_BASE_X=15 + 0.5px 线宽之半）严格同轴（残差 0.0px，几何契约见 arrange.test）；
 *    组头/底栏（外层 px-2 + 内层 px-2）与卡片（nav px-2 + 卡片 px-2）同为 16px 左基线
 *    → 全列图标中心 23.5px / 文字首字 39px 双轴绝对贯通。
 *  · h-[18px] 定高 + self-center：items-baseline 卡内垂直居中不漂移，且永不撑高行
 *    （text-ui 13/20 行高恒主导）。
 *  · relative：为 orbit 星芒公转（PlanetOrbit absolute inset-0）提供定位锚。
 *  折叠箭头是交互按钮（hover 双态 / stopPropagation / Tip），不合入组件 ——
 *  用本常量合并类名保持同一几何。 */
export const LEAD_SLOT_CLS = 'relative flex h-[18px] w-[15px] shrink-0 self-center items-center justify-center';

/** 侧栏首列图标插槽：children 放图标（自带 text-* 色调与尺寸）；
 *  orbit=true 挂载星芒公转（组头折叠在跑语义）；
 *  hoverFade=true 悬浮原位淡入（依赖会话卡片 group 类，仅卡内可用）。 */
export function SidebarLeadSlot({
  children,
  orbit = false,
  hoverFade = false,
  className = '',
}: {
  children?: React.ReactNode;
  orbit?: boolean;
  hoverFade?: boolean;
  className?: string;
}): JSX.Element {
  return (
    <span
      className={`${LEAD_SLOT_CLS} ${hoverFade ? 'opacity-0 transition-opacity duration-150 group-hover:opacity-100' : ''} ${className}`}
    >
      {children}
      {orbit && <PlanetOrbit targetSize={15} orbitRadius={11} starSizes={[2.2, 1.7, 1.4]} />}
    </span>
  );
}

/**
 * 为可见会话树计算每一行需要绘制的导轨线（祖先贯穿轴线 + 当前级接入拐弯线）。
 * 深度 D = 0 的根会话无导轨线；深度 D > 0 的分支会话按层级生成连接线与贯穿线。
 */
export function computeTreeRailLines(
  items: Array<{ row: { depth: number } }>,
  depthOffset = 0,
): RailLine[][] {
  const n = items.length;
  const result: RailLine[][] = [];

  for (let i = 0; i < n; i++) {
    const depth = items[i]!.row.depth + depthOffset;
    if (depth <= 0) {
      result.push([]);
      continue;
    }

    const lines: RailLine[] = [];

    // 1. 祖先贯穿线：深度 1 到 depth - 1
    for (let a = 1; a < depth; a++) {
      let hasLaterSibling = false;
      for (let j = i + 1; j < n; j++) {
        const d = items[j]!.row.depth + depthOffset;
        if (d < a) break; // 跳出了祖先 a 的分支范围
        if (d === a) {
          hasLaterSibling = true;
          break;
        }
      }
      if (hasLaterSibling) {
        lines.push({ level: a, kind: 'pass' });
      }
    }

    // 2. 当前级的接入线：深度 depth
    let continueDown = false;
    for (let j = i + 1; j < n; j++) {
      const d = items[j]!.row.depth + depthOffset;
      if (d < depth) break; // 跳出了当前层级的父树范围
      if (d === depth) {
        continueDown = true;
        break;
      }
    }
    lines.push({ level: depth, kind: 'branch', continueDown });

    result.push(lines);
  }

  return result;
}

/** 桌面端侧栏分支导轨组件：纯 CSS 极淡微墨色引线，柔和展现父子兄弟层级脉络 */
function SessionBranchRail({ lines }: { lines: RailLine[] }): JSX.Element | null {
  if (!lines || lines.length === 0) return null;

  return (
    <div
      className="pointer-events-none absolute inset-y-0 left-0 select-none overflow-visible"
      aria-hidden="true"
    >
      {lines.map((line) => {
        const x = RAIL_BASE_X + (line.level - 1) * RAIL_STEP;

        if (line.kind === 'pass') {
          // 祖先贯穿直垂线：自行顶至行底无缝纵穿
          return (
            <span
              key={`pass-${line.level}`}
              className="absolute inset-y-0 w-px"
              style={{
                left: x,
                background: RAIL_LINE_COLOR,
              }}
            />
          );
        }

        // 分支接入引线（带 9px 饱满流线大圆角与平直引线平齐对接缩进卡片左边缘）
        return (
          <Fragment key={`branch-${line.level}`}>
            {/* 上半段垂直线：自上一行/父行垂下至拐角上端 (y = 8px) */}
            <span
              className="absolute top-0 w-px"
              style={{
                left: x,
                height: 8,
                background: RAIL_LINE_COLOR,
              }}
            />
            {/* 拐弯圆角弧线与横向引线：自 y=7px 至 y=16px（行中心，精准平齐对接缩进卡片左边缘，9px 饱满流线弧角） */}
            <span
              className="absolute rounded-bl-[9px]"
              style={{
                left: x,
                top: 7,
                width: RAIL_LEAD_W,
                height: 9,
                borderLeft: `1px solid ${RAIL_LINE_COLOR}`,
                borderBottom: `1px solid ${RAIL_LINE_COLOR}`,
              }}
            />
            {/* 下半段垂直线：若后续仍有同级兄弟，自 y=15px 垂直延伸至行底以接力下一行 */}
            {line.continueDown && (
              <span
                className="absolute bottom-0 w-px"
                style={{
                  left: x,
                  top: 15,
                  background: RAIL_LINE_COLOR,
                }}
              />
            )}
          </Fragment>
        );
      })}
    </div>
  );
}

/** 渲染 arrange() 的扁平行，并支持折叠嵌套子分支。父行左侧出现小箭头，
 *  点击收起/展开其全部后代；折叠态仅存内存，不持久化。 */
function ArrangedRows({ rows, activeSessionId, onSelect, depthOffset = 0, reveal = null }: {
  rows: ArrangedRow[];
  activeSessionId: string | null | undefined;
  onSelect: (id: string) => void;
  depthOffset?: number;
  /** 侧栏定位请求：目标行被嵌套折叠遮住时展开其祖先链。 */
  reveal?: { sessionId: string; nonce: number } | null;
}): JSX.Element {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const revealHandled = useRef(0);
  // 定位请求：目标在本组件行序列里才展开其祖先（只移除祖先 id，不动用户其他
  // 折叠）。目标未渲染（分组分页切片外 / 被筛选）时不记 nonce，rows 变化后再试。
  useEffect(() => {
    if (!reveal || reveal.nonce === revealHandled.current) return;
    const idx = rows.findIndex((r) => r.meta.id === reveal.sessionId);
    if (idx < 0) return;
    revealHandled.current = reveal.nonce;
    const stack: { id: string; depth: number }[] = [];
    let ancestors: string[] = [];
    for (let i = 0; i <= idx; i++) {
      const r = rows[i]!;
      while (stack.length && stack[stack.length - 1]!.depth >= r.depth) stack.pop();
      if (i === idx) {
        ancestors = stack.map((s) => s.id);
        break;
      }
      stack.push({ id: r.meta.id, depth: r.depth });
    }
    if (!ancestors.length) return;
    setCollapsed((prev) => {
      if (!ancestors.some((a) => prev.has(a))) return prev;
      const next = new Set(prev);
      for (const a of ancestors) next.delete(a);
      return next;
    });
  }, [reveal, rows]);
  const toggleChildren = (id: string): void =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  // 深度栈判定隐藏：任一祖先被收起则本行不渲染（隐藏行仍入栈，后代保持隐藏）。
  const stack: { depth: number; collapsed: boolean }[] = [];
  const items: { row: ArrangedRow; hasChildren: boolean; childrenCollapsed: boolean }[] = [];
  rows.forEach((row, i) => {
    while (stack.length && stack[stack.length - 1]!.depth >= row.depth) stack.pop();
    const hidden = stack.some((e) => e.collapsed);
    const childrenCollapsed = collapsed.has(row.meta.id);
    const hasChildren = i + 1 < rows.length && rows[i + 1]!.depth > row.depth;
    if (!hidden) items.push({ row, hasChildren, childrenCollapsed });
    stack.push({ depth: row.depth, collapsed: childrenCollapsed });
  });
  const railLinesList = computeTreeRailLines(items, depthOffset);
  return (
    <>
      {items.map(({ row, hasChildren, childrenCollapsed }, i) => {
        const hasChildRowBelow =
          i + 1 < items.length &&
          items[i + 1]!.row.depth + depthOffset > row.depth + depthOffset;
        return (
          <SessionRow
            key={row.meta.id}
            meta={row.meta}
            depth={row.depth + depthOffset}
            // 分支判定用 arrange 的实时嵌套深度而非 meta.parentId：父归档或被筛选
            // 器隐藏后挂到最近可见祖先下（仍 depth>0、当分支看待）；整链不可见才兜底
            // root。字段不变、层级在变。
            isBranch={row.depth > 0}
            active={row.meta.id === activeSessionId}
            onClick={() => onSelect(row.meta.id)}
            hasChildren={hasChildren}
            childrenCollapsed={childrenCollapsed}
            onToggleChildren={() => toggleChildren(row.meta.id)}
            railLines={railLinesList[i]}
            hasChildRowBelow={hasChildRowBelow}
          />
        );
      })}
    </>
  );
}

// ---------------------------------------------------------------- pieces

function GroupHeader({
  label,
  addTitle,
  onAdd,
  onAddEngine,
  collapsed,
  onToggle,
}: {
  label: string;
  addTitle?: string;
  onAdd?: () => void;
  onAddEngine?: (engine: EngineId, opts?: EnginePickOpts) => void;
  collapsed?: boolean;
  onToggle?: () => void;
}): JSX.Element {
  return (
    <div className="group/head flex min-h-[34px] items-center justify-between px-2 pb-1 pt-3">
      <div className="flex items-center gap-0.5">
        <span className="text-[11.5px] font-semibold text-ink-soft">{label}</span>
        {onToggle && (
          <button
            onClick={onToggle}
            className={`rounded-md p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink ${
              collapsed ? 'opacity-100' : 'opacity-0 group-hover/head:opacity-100'
            }`}
          >
            <ChevronRight size={11} className={`transition-transform ${collapsed ? '' : 'rotate-90'}`} />
          </button>
        )}
      </div>
      {onAddEngine ? (
        <EnginePick
          title={addTitle}
          onPick={onAddEngine}
          btnClass="rounded-md p-1.5 text-ink-faint opacity-0 transition hover:bg-bg-hover hover:text-ink group-hover/head:opacity-100"
          iconSize={13}
        />
      ) : (
        onAdd && (
          <Tip content={addTitle}>
            <button
              onClick={onAdd}
              className="rounded-md p-1.5 text-ink-faint opacity-0 transition hover:bg-bg-hover hover:text-ink group-hover/head:opacity-100"
            >
              <Plus size={13} />
            </button>
          </Tip>
        )
      )}
    </div>
  );
}

/** 快捷创建的附加选项。**模式必须能在此选出来**：dsh 的 agent preset 是会话身份
 *  （引擎在会话跑过首回合后即锁死 `agent-preset/locked`），漏传即把该入口建出的
 *  dsh 会话静默钉死在设置默认模式上（用户反馈：「project 里新建 dsh 对话没有选择
 *  模式的地方」）。非 dsh 引擎恒缺省 —— 主进程按 engineDefaults 回退。 */
interface EnginePickOpts {
  worktree?: boolean;
  agentPreset?: string;
}

/** dsh 模式子菜单的悬浮宽限：进入 120ms 才弹出（防划过误触），离开 200ms 才收起
 *  （够指针跨过行与浮层之间那 4px 间隙）。 */
const DSH_SUBMENU_OPEN_DELAY = 120;
const DSH_SUBMENU_CLOSE_DELAY = 200;
/** 模式子菜单宽度（px）：定位时的右侧夹紧与浮层本体共用同一常量（w-48 = 192px）。 */
const DSH_SUBMENU_WIDTH = 192;

/** 快捷创建的引擎选择 — 建会话时定引擎，避免进会话后切引擎走 forkToEngine 产生分支。
 *  列表顺序跟随设置 engineOrder。multiRootBadge = 目标是多目录工作区，
 *  无原生多根的引擎（opencode/kimi/antigravity）行尾挂「非原生工作区」徽标。
 *  worktreeTarget（项目 cwd / 工作区 workspaceId）存在时弹层底部带「隔离
 *  worktree」开关行：打开菜单即重置为关并预查 git 可用性；勾选后点引擎
 *  创建请求带 worktree:{mode:'new'}。
 *  无目录目标（Chats 组 / 先选引擎后选目录的 Projects 组头）不传 target，
 *  开关行不显示。
 *  dsh 行展开为**模式子项**（每个子项 = 一次「以该模式建 dsh 会话」，与会话内
 *  切引擎下拉 Composer 同构）：模式是会话身份、事后改不了，故必须是可选入口而
 *  不是设置里的隐藏默认值。清单未就绪时回退为普通引擎行（不阻塞建会话）。 */
function EnginePick({
  title,
  onPick,
  btnClass,
  iconSize,
  multiRootBadge,
  worktreeTarget,
}: {
  title?: string;
  onPick: (engine: EngineId, opts?: EnginePickOpts) => void;
  btnClass: string;
  iconSize: number;
  multiRootBadge?: boolean;
  worktreeTarget?: { cwd?: string; workspaceId?: string };
}): JSX.Element {
  const t = useT();
  const lang = useLang();
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const availability = useChatStore((s) => s.engineAvailability);
  const engineOrder = useEngineOrder();
  // dsh 模式清单：悬浮子菜单的数据源（其余引擎不读）。
  const dshCatalog = useChatStore((s) => s.dshCatalog);
  const loadDshCatalog = useChatStore((s) => s.loadDshCatalog);
  // 「默认模式」真源 = settings.engineDefaults.dsh.agentPreset（空 = 由 dsh 侧 roster
  // 默认兜底）。它与主进程的回退链同源，故子菜单徽标就标在它上面。
  const dshConfiguredDefault = useChatStore((s) => s.settings?.engineDefaults?.dsh?.agentPreset ?? '');
  // 只有 dsh 真在可选引擎表里时才起子菜单（否则每次渲染都白算一遍）。
  const dshPresets = engineOrder.includes('dsh') ? (dshCatalog?.presets ?? []) : [];
  const dshDefaultPresetId = dshPresets.some((p) => p.id === dshConfiguredDefault)
    ? dshConfiguredDefault
    // 配置值已失效/不在清单：主进程按 agent-preset/not-found 降级重建（= 引擎默认），
    // 故此刻真正生效的是 roster 默认项 —— 徽标跟实际一致，不跟着配置撒谎。
    : (dshPresets.find((p) => p.isDefault)?.id ?? '');
  // 模式子菜单：一级行只负责「用默认模式建会话」，悬浮 120ms 才浮出模式清单
  // （离开留 200ms 宽限，够指针跨过行与浮层之间那 4px 间隙）。
  const [dshSubmenu, setDshSubmenu] = useState<{ top: number; left: number } | null>(null);
  const [dshHover, setDshHover] = useState(false);
  const dshRowRef = useRef<HTMLButtonElement>(null);
  // 清单此前只有落地页/设置页会拉（本菜单原先不展示模式）——首次打开且清单未就绪
  // 时补拉一次，否则侧栏这条新建入口永远选不了模式。
  useEffect(() => {
    if (open && !dshCatalog && availability?.dsh) void loadDshCatalog();
  }, [open, dshCatalog, availability?.dsh, loadDshCatalog]);
  // 悬浮 → 延时弹出。`dshPresets.length` 在依赖里是有意的：补拉在途时清单迟到
  // （悬浮期间到达）也要能弹出，靠指针再动一次才出浮层会显得「第一次悬浮没反应」。
  useEffect(() => {
    if (!open || !dshHover || dshSubmenu || dshPresets.length === 0) return;
    const timer = setTimeout(() => {
      const r = dshRowRef.current?.getBoundingClientRect();
      if (!r) return;
      // 浮层右开：本菜单浮在侧栏之上，右侧即正文区。底部空间不足时上移夹紧，
      // 超高交给 max-h-[60vh] 内部滚动。
      const est = Math.min(34 + dshPresets.length * 30, Math.round(window.innerHeight * 0.6));
      setDshSubmenu({
        top: Math.max(8, Math.min(r.top, window.innerHeight - 8 - est)),
        left: Math.min(r.right + 4, Math.max(8, window.innerWidth - 8 - DSH_SUBMENU_WIDTH)),
      });
    }, DSH_SUBMENU_OPEN_DELAY);
    return () => clearTimeout(timer);
  }, [open, dshHover, dshSubmenu, dshPresets.length]);
  // 指针既不在行上也不在浮层上 → 宽限后收起（宽限内回到任一侧，上面的 cleanup 撤销它）。
  useEffect(() => {
    if (dshHover || !dshSubmenu) return;
    const timer = setTimeout(() => setDshSubmenu(null), DSH_SUBMENU_CLOSE_DELAY);
    return () => clearTimeout(timer);
  }, [dshHover, dshSubmenu]);
  // 菜单一关，子菜单同帧消失（否则浮层留在屏上，还能点着建会话）。
  useEffect(() => {
    if (open) return;
    setDshHover(false);
    setDshSubmenu(null);
  }, [open]);
  useEscClose(open, () => setOpen(false));
  // worktree 开关无状态：每次打开菜单重置为关；inspect 结果按 nonce 防陈旧回包。
  const [worktreeOn, setWorktreeOn] = useState(false);
  const [wtInspect, setWtInspect] = useState<WorktreeInspectResult | null>(null);
  const wtNonce = useRef(0);
  // 混合模式文案要算 git 目录数：项目 = 1；工作区 = 实体目录数。
  const wtFolderCount = useChatStore((s) =>
    worktreeTarget?.workspaceId
      ? (s.settings?.workspaces.find((w) => w.id === worktreeTarget.workspaceId)?.folders.length ?? 1)
      : 1,
  );
  // 下拉锚点：fixed 定位取按钮视口坐标；菜单本体 portal 到 body —— 侧栏
  // 滚动容器的 mask-image 边缘渐隐会裁剪 fixed 后代的绘制与命中（absolute
  // 被 overflow 切、fixed 被 mask 切，portal 才彻底脱离）。下方剩余空间不足
  // 且上方更宽裕时向上弹出，避免菜单越出窗口下缘。带 worktree 行的菜单更高，
  // 上弹阈值同步调大。
  const dropStyle = (): React.CSSProperties => {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return {};
    const below = window.innerHeight - r.bottom;
    const up = below < (worktreeTarget ? 250 : 180) && r.top > below;
    return {
      position: 'fixed',
      ...(up ? { bottom: window.innerHeight - r.top + 2 } : { top: r.bottom + 2 }),
      right: Math.max(8, window.innerWidth - r.right),
    };
  };
  return (
    <div className="relative">
      <Tip content={title}>
        <button
          ref={btnRef}
          onClick={(e) => {
            e.stopPropagation();
            if (!open) {
              setWorktreeOn(false);
              setWtInspect(null);
              if (worktreeTarget) {
                const nonce = ++wtNonce.current;
                window.cyberslots
                  .worktreeInspect(worktreeTarget)
                  .then((r) => {
                    if (wtNonce.current === nonce) setWtInspect(r);
                  })
                  .catch((err) => {
                    rlog.error('chat', 'worktreeInspect ipc failed', { ...worktreeTarget }, err);
                    if (wtNonce.current === nonce) setWtInspect({ available: false, nonGitFolders: [] });
                  });
              }
            }
            setOpen(!open);
          }}
          className={btnClass}
        >
          <Plus size={iconSize} />
        </button>
      </Tip>
      {open &&
        createPortal(
          <>
            <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
            <div
              style={dropStyle()}
              className={`z-20 max-h-[70vh] overflow-y-auto ${worktreeTarget ? 'w-52' : multiRootBadge ? 'w-44' : 'w-36'} rounded-xl border border-line bg-bg-input py-1 shadow-lg`}
            >
            <MenuSection label={t('pickEngine')} />
            {engineOrder.map((id) => {
              // 未安装置灰展示（可见不可选）；尚未探测（null）时不置灰。
              const unavailable = availability ? !availability[id] : false;
              // dsh 是唯一有「模式」的引擎：一级行与其它引擎同形（点它 = 用**默认模式**
              // 一步直达），悬浮才浮出模式子菜单 —— 常驻展开会把菜单撑长、把别家引擎挤下去。
              const hasDshSubmenu = id === 'dsh' && dshPresets.length > 0 && !unavailable;
              return (
                <Tip key={id} content={unavailable ? t('engineNotDetectedTitle') : undefined}>
                  <button
                    ref={id === 'dsh' ? dshRowRef : undefined}
                    disabled={unavailable}
                    onMouseEnter={hasDshSubmenu ? () => setDshHover(true) : undefined}
                    onMouseLeave={hasDshSubmenu ? () => setDshHover(false) : undefined}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      setDshHover(false);
                      setDshSubmenu(null);
                      setOpen(false);
                      // dsh 不带 agentPreset：主进程按 settings.engineDefaults.dsh.agentPreset
                      // → dsh 侧 roster 默认 回退（即子菜单里带「默认」徽标的那一项）。
                      onPick(id, {
                        worktree: worktreeOn && wtInspect?.available === true,
                      });
                    }}
                    className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui transition ${unavailable ? 'cursor-not-allowed text-ink-faint opacity-40' : 'text-ink hover:bg-bg-hover'
                      }`}
                  >
                    <EngineIcon engine={id} size={13} />
                    <span className="min-w-0 flex-1 truncate">{ENGINE_LABELS[id]}</span>
                    {/* 有模式可选的行挂 Chevron：否则「悬浮还有下一级」纯靠碰运气。 */}
                    {hasDshSubmenu && <ChevronRight size={12} className="shrink-0 text-ink-faint" />}
                    {multiRootBadge && <PseudoWorkspaceBadge engine={id} />}
                  </button>
                </Tip>
              );
            })}
            {worktreeTarget && (
              <>
                <div className="mx-3 my-1 border-t border-line" />
                <div className="px-3 py-1">
                  <WorktreeToggle
                    checked={worktreeOn}
                    onChange={setWorktreeOn}
                    available={wtInspect?.available ?? false}
                    checking={wtInspect === null}
                    nonGitFolders={wtInspect?.nonGitFolders}
                    totalFolders={wtFolderCount}
                  />
                </div>
              </>
            )}
            </div>
            {/* dsh 模式子菜单（悬浮浮层）：与菜单同 portal、z-30 高于菜单本体与
                全屏关闭遮罩（z-10）；指针进浮层 = 仍在悬浮，离开走同一套 200ms 宽限。
                点模式 = 以该模式建 dsh 会话（模式是会话身份，只能在这里/其它入口创建时定）。 */}
            {dshSubmenu && (
              <div
                style={{ position: 'fixed', top: dshSubmenu.top, left: dshSubmenu.left, width: DSH_SUBMENU_WIDTH }}
                onMouseEnter={() => setDshHover(true)}
                onMouseLeave={() => setDshHover(false)}
                className="z-30 max-h-[60vh] overflow-y-auto rounded-xl border border-line bg-bg-input py-1 shadow-lg"
              >
                <MenuSection label={t('agentPreset')} />
                {dshPresets.map((p) => (
                  <button
                    key={p.id}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      setDshHover(false);
                      setDshSubmenu(null);
                      setOpen(false);
                      onPick('dsh', {
                        worktree: worktreeOn && wtInspect?.available === true,
                        agentPreset: p.id,
                      });
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink transition hover:bg-bg-hover"
                  >
                    <span className="min-w-0 flex-1 truncate">{dshPresetLabel(p, lang)}</span>
                    {/* 徽标 = 一级行那一步会走的模式（与主进程回退链同源）。 */}
                    {p.id === dshDefaultPresetId && (
                      <span className="shrink-0 rounded bg-accent/15 px-1.5 text-[10px] text-accent">
                        {t('defaultBadge')}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            )}
          </>,
          document.body,
        )}
    </div>
  );
}

function EmptyHint(): JSX.Element {
  const t = useT();
  return <div className="px-2 py-1 text-[11px] text-ink-faint/70">{t('noSessions')}</div>;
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

function WorkspaceGroup({
  workspace,
  sessions,
  allSessions,
  activeSessionId,
  onSelect,
  onEdit,
  reveal = null,
}: {
  workspace: WorkspaceInfo;
  sessions: SessionMeta[];
  allSessions: SessionMeta[];
  activeSessionId: string | null;
  onSelect: (id: string) => void;
  onEdit: () => void;
  reveal?: { sessionId: string; nonce: number } | null;
}): JSX.Element {
  const t = useT();
  const removeWorkspace = useChatStore((s) => s.removeWorkspace);
  const createSession = useChatStore((s) => s.createSession);
  // 组内还有对话时禁止移除（查全量列表，不受侧栏筛选器影响；已归档的不算）。
  // 口径与展示集同源（isLiveWorkspaceMember）：不入侧栏的 sidechat 分支/赛马角色
  // 会话不算成员 —— 用户看不见它们，也就无从归档，计入会永久卡住移除。
  const hasSessions = useChatStore((s) => s.sessions.some((x) => isLiveWorkspaceMember(x, workspace.id)));
  const sending = useChatStore((s) => s.sending);
  const dispatching = useChatStore((s) => s.dispatching);
  const races = useRaceStore((s) => s.races);
  const collapsed = useChatStore((s) => Boolean(s.collapsedWorkspaces[workspace.id]));
  const toggleWorkspaceCollapse = useChatStore((s) => s.toggleWorkspaceCollapse);
  const expanded = !collapsed;
  const [visibleCount, setVisibleCount] = useState(GROUP_VISIBLE_LIMIT);

  // 折叠态且组内存在在跑会话（running / sending / 投递在途 dispatching / 赛马在跑）时激活星轨
  const hasRunningSession = useMemo(() => {
    return sessions.some((m) => {
      if (m.status === 'running' || Boolean(sending[m.id]) || Boolean(dispatching[m.id])) return true;
      if (Object.values(races).some((g) => g.parentSessionId === m.id && isRaceActive(g))) return true;
      return false;
    });
  }, [sessions, sending, dispatching, races]);
  const orbitActive = !expanded && hasRunningSession;
  const [menuOpen, setMenuOpen] = useState(false);
  const revealHandled = useRef(0);
  const archiveAll = useArchiveAll(() =>
    useChatStore.getState().sessions.filter((x) => isLiveWorkspaceMember(x, workspace.id)),
  );
  // 定位请求：目标在本组则展开分组；落在「显示更多」分页切片外的把切片放大到包含它。
  useEffect(() => {
    if (!reveal || reveal.nonce === revealHandled.current) return;
    const idx = arrange(sessions, allSessions).findIndex((r) => r.meta.id === reveal.sessionId);
    if (idx < 0) return;
    revealHandled.current = reveal.nonce;
    if (collapsed) toggleWorkspaceCollapse(workspace.id);
    setVisibleCount((c) => Math.max(c, idx + 1));
  }, [reveal, sessions, allSessions]);

  return (
    <div>
      <div className={`group flex items-center gap-1 rounded-md px-2 py-1 ${menuOpen ? 'bg-bg-hover' : 'hover:bg-bg-hover'}`}>
        <Tip
          content={<WorkspaceFoldersTip workspace={workspace} />}
          side="bottom"
          align="start"
          maxWidth={380}
          delay={400}
          interactive
        >
          <button onClick={() => toggleWorkspaceCollapse(workspace.id)} className="flex min-w-0 flex-1 items-center gap-2 text-ui text-ink">
            {/* 工作区专属 Layers 图标（跨端同构）；折叠在跑时挂载星芒公转并点亮金色 */}
            <SidebarLeadSlot orbit={orbitActive}>
              <Layers size={15} className={`shrink-0 ${orbitActive ? 'text-accent' : 'text-ink-soft'}`} />
            </SidebarLeadSlot>
            <span className="min-w-0 truncate font-medium">{workspace.name}</span>
            <span className="shrink-0 text-[10px] text-ink-faint">×{workspace.folders.length}</span>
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
          onPick={(engine, opts) =>
            void createSession({
              engine,
              cwd: '',
              workspaceId: workspace.id,
              // dsh 模式（会话级、创建时定死）随菜单选择一并落库。
              ...(opts?.agentPreset ? { agentPreset: opts.agentPreset } : {}),
              ...(opts?.worktree ? { worktree: { mode: 'new' as const } } : {}),
            })
          }
          btnClass="rounded-md p-0.5 text-ink-faint opacity-0 transition hover:bg-bg-active hover:text-ink group-hover:opacity-100"
          iconSize={13}
          multiRootBadge={workspace.folders.length > 1}
          worktreeTarget={{ workspaceId: workspace.id }}
        />
      </div>
      <CollapsibleGroup expanded={expanded}>
        {(() => {
          const rows = arrange(sessions, allSessions);
          const hasMore = rows.length > visibleCount;
          const visibleRows = hasMore ? rows.slice(0, visibleCount) : rows;
          const hiddenCount = rows.length - visibleCount;
          return (
            <>
              <ArrangedRows rows={visibleRows} activeSessionId={activeSessionId} onSelect={onSelect} depthOffset={0} reveal={reveal} />
              {hasMore ? (
                <button
                  onClick={() => setVisibleCount((c) => c + GROUP_VISIBLE_LIMIT)}
                  className="flex w-full items-center rounded-md py-0.5 pr-2 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft"
                  style={{ paddingLeft: 32 }}
                >
                  {t('sidebarShowMore', { n: hiddenCount })}
                </button>
              ) : rows.length > GROUP_VISIBLE_LIMIT && (
                <button
                  onClick={() => setVisibleCount(GROUP_VISIBLE_LIMIT)}
                  className="flex w-full items-center rounded-md py-0.5 pr-2 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft"
                  style={{ paddingLeft: 32 }}
                >
                  {t('sidebarShowLess')}
                </button>
              )}
            </>
          );
        })()}
      </CollapsibleGroup>
    </div>
  );
}

function ProjectGroup({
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
  // 组内是否还有未归档会话（取全量列表，不受侧栏筛选器影响）。谓词与
  // groupSessions 的项目分组规则一致（inProject：worktree 会话归源仓库组）：
  // 无 workspaceId 或其 workspaceId 不在现有工作区集内（孤儿）才算本项目成员
  // ——与下方 archiveAll 同源。
  const hasLiveSessions = useChatStore((s) => {
    const wsIds = new Set((s.settings?.workspaces ?? []).map((w) => w.id));
    return s.sessions.some((x) => isLiveProjectMember(x, cwd, wsIds));
  });
  const sending = useChatStore((s) => s.sending);
  const dispatching = useChatStore((s) => s.dispatching);
  const races = useRaceStore((s) => s.races);
  const projectKey = pathKey(cwd);
  const collapsed = useChatStore((s) => Boolean(s.collapsedProjects[projectKey]));
  const toggleProjectCollapse = useChatStore((s) => s.toggleProjectCollapse);
  const expanded = !collapsed;
  const [visibleCount, setVisibleCount] = useState(GROUP_VISIBLE_LIMIT);

  // 折叠态且组内存在在跑会话（running / sending / 投递在途 dispatching / 赛马在跑）时激活星轨
  const hasRunningSession = useMemo(() => {
    return sessions.some((m) => {
      if (m.status === 'running' || Boolean(sending[m.id]) || Boolean(dispatching[m.id])) return true;
      if (Object.values(races).some((g) => g.parentSessionId === m.id && isRaceActive(g))) return true;
      return false;
    });
  }, [sessions, sending, dispatching, races]);
  const orbitActive = !expanded && hasRunningSession;
  const [menuOpen, setMenuOpen] = useState(false);
  const revealHandled = useRef(0);
  const archiveAll = useArchiveAll(() => {
    const { sessions, settings } = useChatStore.getState();
    const wsIds = new Set((settings?.workspaces ?? []).map((w) => w.id));
    return sessions.filter((x) => isLiveProjectMember(x, cwd, wsIds));
  });
  // 定位请求：目标在本组则展开分组；落在「显示更多」分页切片外的把切片放大到包含它。
  useEffect(() => {
    if (!reveal || reveal.nonce === revealHandled.current) return;
    const idx = arrange(sessions, allSessions).findIndex((r) => r.meta.id === reveal.sessionId);
    if (idx < 0) return;
    revealHandled.current = reveal.nonce;
    if (collapsed) toggleProjectCollapse(projectKey);
    setVisibleCount((c) => Math.max(c, idx + 1));
  }, [reveal, sessions, allSessions]);

  /** 从侧栏移除空项目：删除该 cwd 下全部已归档会话（项目按 cwd 派生，
   *  归档会话清空后项目自然消失）。组内还有未归档对话时禁用——先归档。
   *  谓词与 archiveAll 同源（inProject），只取 archived 分支。 */
  const removeFromSidebar = async (): Promise<void> => {
    const { sessions, settings } = useChatStore.getState();
    const wsIds = new Set((settings?.workspaces ?? []).map((w) => w.id));
    const list = sessions.filter(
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

  return (
    <div>
      <div className={`group flex items-center gap-1 rounded-md px-2 py-1 ${menuOpen ? 'bg-bg-hover' : 'hover:bg-bg-hover'}`}>
      <Tip content={cwd} side="bottom">
        <button onClick={() => toggleProjectCollapse(projectKey)} className="flex min-w-0 flex-1 items-center gap-2 text-ui text-ink">
          <SidebarLeadSlot orbit={orbitActive}>
            {expanded ? (
              <FolderOpen size={15} className="shrink-0 text-ink-soft" />
            ) : (
              <Folder size={15} className={`shrink-0 ${orbitActive ? 'text-accent' : 'text-ink-soft'}`} />
            )}
          </SidebarLeadSlot>
          <span className="min-w-0 truncate font-medium">{name}</span>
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
              confirmLabel: t('confirmDelete'),
              disabled: hasLiveSessions,
              title: hasLiveSessions ? t('removeWorkspaceBlocked') : undefined,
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
          onPick={(engine, opts) =>
            void createSession({
              engine,
              cwd,
              // dsh 模式（会话级、创建时定死）随菜单选择一并落库。
              ...(opts?.agentPreset ? { agentPreset: opts.agentPreset } : {}),
              ...(opts?.worktree ? { worktree: { mode: 'new' as const } } : {}),
            })
          }
          btnClass="rounded-md p-0.5 text-ink-faint opacity-0 transition hover:bg-bg-active hover:text-ink group-hover:opacity-100"
          iconSize={13}
          worktreeTarget={{ cwd }}
        />
      </div>
      <CollapsibleGroup expanded={expanded}>
        {(() => {
          const rows = arrange(sessions, allSessions);
          const hasMore = rows.length > visibleCount;
          const visibleRows = hasMore ? rows.slice(0, visibleCount) : rows;
          const hiddenCount = rows.length - visibleCount;
          return (
            <>
              <ArrangedRows rows={visibleRows} activeSessionId={activeSessionId} onSelect={onSelect} depthOffset={0} reveal={reveal} />
              {hasMore ? (
                <button
                  onClick={() => setVisibleCount((c) => c + GROUP_VISIBLE_LIMIT)}
                  className="flex w-full items-center rounded-md py-0.5 pr-2 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft"
                  style={{ paddingLeft: 32 }}
                >
                  {t('sidebarShowMore', { n: hiddenCount })}
                </button>
              ) : rows.length > GROUP_VISIBLE_LIMIT && (
                <button
                  onClick={() => setVisibleCount(GROUP_VISIBLE_LIMIT)}
                  className="flex w-full items-center rounded-md py-0.5 pr-2 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft"
                  style={{ paddingLeft: 32 }}
                >
                  {t('sidebarShowLess')}
                </button>
              )}
            </>
          );
        })()}
      </CollapsibleGroup>
    </div>
  );
}

/** 导出供单测（同 RowIndicator）：层叠/缩进契约（卡片缩进、导轨外置、连接线在卡片层内）
 *  只能在真实 DOM 结构上钉住 —— 纯函数几何测试覆盖不到绘制顺序。 */
export function SessionRow({
  meta,
  depth,
  isBranch,
  active,
  onClick,
  hasChildren,
  childrenCollapsed,
  onToggleChildren,
  railLines,
  hasChildRowBelow,
}: {
  meta: SessionMeta;
  depth: number;
  /** 是否作为分支行渲染（arrange 实时嵌套深度 > 0）。 */
  isBranch: boolean;
  active: boolean;
  onClick: () => void;
  hasChildren?: boolean;
  childrenCollapsed?: boolean;
  onToggleChildren?: () => void;
  railLines?: RailLine[];
  hasChildRowBelow?: boolean;
}): JSX.Element {
  const t = useT();
  const archiveSession = useChatStore((s) => s.archiveSession);
  // 反应式拦截态：会话在跑 / 名下有进行中赛马（选择器返回布尔，不产生新引用）。
  const raceBusy = useRaceStore((s) => Object.values(s.races).some((g) => g.parentSessionId === meta.id && isRaceActive(g)));
  // 发送/主进程投递在途（消息已发出）属于真实对话在途；引擎未回 running/awaiting
  // 时 meta.status 可能是 idle/closed/starting。starting 单独出现只是引擎预热，
  // 不按对话进行中展示 —— 这里把它纳入 dispatching 的条件，保证「引擎启动中 +
  // 已发出消息」仍显示进行中。s.dispatching 覆盖 cron/赛马等主进程来源（无 sending）。
  const dispatching = useChatStore(
    (s) =>
      !!(s.sending[meta.id] || s.dispatching[meta.id]) &&
      (meta.status === 'idle' || meta.status === 'closed' || meta.status === 'starting'),
  );
  const blocked =
    meta.locked || meta.status === 'running' || meta.status === 'starting' || meta.status === 'awaiting' || dispatching || raceBusy;
  const archiveTitle = meta.locked
    ? t('archiveBlockedLocked')
    : raceBusy
      ? t('archiveBlockedRace')
      : meta.status === 'awaiting'
        ? t('archiveBlockedAwaiting')
        : meta.status === 'starting' || dispatching
          ? t('archiveBlockedStarting')
          : meta.status === 'running'
            ? t('archiveBlockedRunning')
            : undefined;
  // 名下赛马状态提示（会话自身空闲时兜底显示）：等用户处理
  // （裁判阶段等决策/定稿、被打断待恢复）优先于在跑；config/done 不提示。
  const raceHint = useRaceStore((s) => {
    let running = false;
    for (const g of Object.values(s.races)) {
      if (g.parentSessionId !== meta.id) continue;
      if (g.interrupted && g.stage !== 'done') return 'awaiting' as const;
      if (raceAwaitingDecision(g) || (g.stage === 'judging' && !!g.finalPlan)) return 'awaiting' as const;
      if (isRaceActive(g)) running = true;
    }
    return running ? ('running' as const) : null;
  });
  // 名下最近一场赛马（用于标题右侧赛马徽标：活跃金色、已完赛浅灰）
  const sessionRace = useRaceStore((s) => {
    let latest: RaceGroup | undefined;
    for (const g of Object.values(s.races)) {
      if (g.parentSessionId === meta.id) {
        if (!latest || g.updatedAt > latest.updatedAt) latest = g;
      }
    }
    return latest;
  });
  const hasRace = sessionRace != null;
  const raceActive = hasRace && sessionRace.stage !== 'done' && sessionRace.stage !== 'config';
  // 隔离 worktree 待合流状态（分支徽标高亮数据源）：冲突中（merging）琥珀、
  // 有待合流提交或未提交改动（ahead/dirty）金色、干净/无数据中性灰。表更新时
  // 只有本会话条目引用变化才触发本行重渲染（zustand selector 引用比较）。
  const wtPending = useChatStore((s) => (meta.worktree ? s.worktreePending[meta.id] : undefined));
  const wtConflict = !!wtPending?.merging;
  const wtHasWork = !wtConflict && !!wtPending && (wtPending.ahead > 0 || !!wtPending.dirty);
  // 待合流色调（分支徽标底衬/取色数据源）：冲突中（merging）琥珀、
  // 有待合流提交或未提交改动（ahead/dirty）金色、干净或其他一律无色调。
  const wtTone: 'conflict' | 'pending' | null = wtConflict ? 'conflict' : wtHasWork ? 'pending' : null;
  const wtTip = (() => {
    const base = t('worktreeBranchTip', { branch: meta.worktree?.branch ?? '' });
    if (!wtPending) return base;
    const bits: string[] = [];
    if (wtPending.ahead > 0) bits.push(t('worktreeTipAhead', { n: wtPending.ahead }));
    if (wtPending.dirty) bits.push(t('worktreeTipDirty'));
    const suffix = wtConflict ? t('worktreeTipConflict') : bits.join(t('worktreeTipJoin'));
    return suffix ? `${base}${suffix}` : base;
  })();
  const [confirming, setConfirming] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();

  // 侧栏不提供删除 — 只能归档；彻底删除去「已归档」页操作。
  const onArchive = (e: React.MouseEvent): void => {
    e.stopPropagation();
    if (blocked) return;
    if (!confirming) {
      // 二段确认：第一次点击进入确认态（3 秒内再点才真正归档）。
      setConfirming(true);
      timer.current = setTimeout(() => setConfirming(false), 3000);
      return;
    }
    clearTimeout(timer.current);
    void archiveSession(meta.id, true);
  };

  return (
    <div
      data-session-id={meta.id}
      className="relative flex w-full"
    >
      {/* 树形分支导轨引线（祖先贯穿轴线 + 拐弯接入引线，始终在暗底独立绘制，绝不被卡片高亮覆盖） */}
      {railLines && railLines.length > 0 && <SessionBranchRail lines={railLines} />}

      {/* 会话交互卡片：随 depth 真正向右缩进，hover/active 高亮严格局限在卡片自身范围内 */}
      <div
        onClick={onClick}
        style={{ marginLeft: depth > 0 ? `${depth * RAIL_STEP}px` : undefined }}
        className={`group relative flex min-w-0 flex-1 cursor-pointer items-baseline gap-2 rounded-md py-1.5 px-2 text-ui text-ink transition-colors ${
          active ? 'bg-bg-active font-medium shadow-sm' : 'hover:bg-bg-hover'
        }`}
      >

        {/* 父分支展开且下方紧邻子分支时，从小箭头向下引出微导轨，无缝衔接子节点。
            **必须画在卡片层内**（本元素的子节点）：卡片是 positioned（relative），同一层叠
            上下文内的 positioned 元素按**树序**绘制 —— 把它留在卡片之前作兄弟，卡片
            active/hover 的背景会按树序把整段盖掉（旧版高亮铺满整行时它在行子层、反而是可见的，
            这次把高亮收进卡片后就轮到了它）。左缘取 RAIL_BASE_X（卡片左边缘 +15px = 折叠槽中心），
            与下一层干线 X = RAIL_BASE_X + depth * RAIL_STEP 同轴 —— 几何契约见 arrange.test。 */}
        {hasChildren && !childrenCollapsed && hasChildRowBelow && (
          <span
            data-rail-connector=""
            className="pointer-events-none absolute w-px"
            style={{
              left: RAIL_BASE_X,
              top: 22,
              bottom: 0,
              background: RAIL_LINE_COLOR,
            }}
            aria-hidden="true"
          />
        )}
        {/* 嵌套子分支折叠箭头：收起/展开全部后代行（fork 父子嵌套）。
            有子分支的行展示折叠按钮；无子分支的根会话保留 15px 占位槽使标题与有分支的根行对齐；
            而无子分支的分支会话（isBranch=true）直接省略该空白占位槽，使 EngineIcon 紧贴
            卡片前部（左侧仅留 8px 内边距），实现导轨引线与引擎图标紧密咬合，彻底消除 31px 虚空。 */}
        {hasChildren ? (
          <Tip content={childrenCollapsed ? t('branchExpand') : t('branchCollapse')}>
            <button
              onClick={(e) => {
                e.stopPropagation();
                onToggleChildren?.();
              }}
              className={`${LEAD_SLOT_CLS} rounded transition ${
                childrenCollapsed
                  ? 'text-accent hover:bg-accent-soft/40'
                  : 'text-ink-faint hover:bg-bg-active hover:text-ink'
              }`}
            >
              <ChevronRight size={11} className={`transition-transform ${childrenCollapsed ? '' : 'rotate-90'}`} />
            </button>
          </Tip>
        ) : isBranch ? null : (
          <SidebarLeadSlot hoverFade>
            <EngineIcon engine={meta.engine} size={12} className="shrink-0 text-ink-soft" />
          </SidebarLeadSlot>
        )}
        {/* 发生过分叉的会话家族（子分支或有分支的父会话）：默认常态常驻展示引擎图标，
            一眼看清整棵分支树（父与子）多引擎接力脉络；普通无分支会话平时纯净无图标，
            鼠标悬浮时在左侧 15px 占位槽原位平滑淡入（文字 0 抖动）。 */}
        {(isBranch || hasChildren) && (
          <EngineIcon engine={meta.engine} size={12} className="shrink-0 self-center text-ink-soft" />
        )}
        <Tip
          content={<span className="break-words text-[11.5px] leading-relaxed text-ink">{meta.title}</span>}
          delay={500}
          onlyOverflow
          side="top"
          align="start"
        >
          <span className="min-w-0 flex-1 leading-[20px] truncate">{meta.title}</span>
        </Tip>
        {/* 赛马标识：名下发起过赛马时显示，活跃态金色高亮、已完赛浅灰，Tip 显示任务名 */}
        {hasRace && (
          <Tip content={t('raceSessionBadgeTip', { prompt: sessionRace.prompt })}>
            <span className="flex shrink-0 self-center items-center justify-center">
              <RaceHorse
                size={13}
                strokeWidth={1.7}
                className={`shrink-0 ${raceActive ? 'text-accent' : 'text-ink-faint'}`}
              />
            </span>
          </Tip>
        )}
        {/* 隔离 worktree 会话徽标：归进源项目组（分组键 = repoRoot）。有待合流代码时
            不止换色 —— 冲突中（merging）琥珀、待合流提交/未提交改动（ahead/dirty）
            金色，均在 17px 槽位加圆形无界底衬（.wt-branch-badge，无边框），让 13px 小图标
            在密集列表里一眼可辨；干净态不加底衬保持中性灰。色调由 CSS 类统一给
            （含浅色肤 --warn 兜底），故有色调时图标不再自带 text-* 色。Tip 详述状态，
            点击直达合流面板。 */}
        {meta.worktree && (
          <Tip content={wtTip}>
            <button
              onClick={(e) => {
                e.stopPropagation();
                useChatStore.getState().openWorktreeMerge(meta.id);
              }}
              aria-label={wtTip}
              className={`flex h-[17px] w-[17px] shrink-0 self-center items-center justify-center transition ${
                wtTone
                  ? `wt-branch-badge ${wtTone === 'conflict' ? 'wt-branch-badge--conflict' : 'wt-branch-badge--pending'}`
                  : 'rounded-md p-0.5 hover:bg-bg-active'
              }`}
            >
              <GitBranch size={13} className={`shrink-0 ${wtTone ? '' : 'text-ink-faint'}`} />
            </button>
          </Tip>
        )}
        {meta.locked && <Lock size={11} className="shrink-0 self-center text-ink-faint" />}
        {/* 右侧状态位（codex 风）：运行中灰色菜单 / 待回答黄色问号 /
            报错红色叹号 / 名下赛马待处理或进行中（会话自身空闲时）/
            未读（已完成未查看）金色实心点；否则显相对时间。定宽 w-6 靠右对齐，
            使左侧分支徽标（GitBranch）不随时间长短（1m vs 13m）忽左忽右、垂直贯通对齐。 */}
        <span className={`flex w-6 shrink-0 self-center items-center justify-end ${confirming ? 'hidden' : 'group-hover:hidden'}`}>
          <RowIndicator meta={meta} raceHint={raceHint} dispatching={dispatching} />
        </span>
        {meta.pinned && (
          <Tip content={t('unpinChat')}>
            <button
              onClick={(e) => {
                e.stopPropagation();
                void useChatStore.getState().pinSession(meta.id, false);
              }}
              className="hidden h-[17px] w-[17px] self-center items-center justify-center rounded-md p-0.5 text-ink-faint transition group-hover:flex hover:bg-bg-active hover:text-ink"
            >
              <PinOff size={13} />
            </button>
          </Tip>
        )}
        <span className={`${confirming ? 'flex' : 'hidden group-hover:flex'} w-6 shrink-0 self-center items-center justify-end`}>
          <Tip content={blocked ? (archiveTitle ?? t('archiveBlockedBusy')) : confirming ? t('confirmArchive') : t('archive')}>
            <button
              onClick={onArchive}
              disabled={blocked}
              onMouseLeave={() => {
                clearTimeout(timer.current);
                setConfirming(false);
              }}
              className={`flex h-[17px] w-[17px] items-center justify-center rounded-md p-0.5 transition ${blocked
                  ? 'cursor-not-allowed text-ink-faint opacity-40'
                  : confirming
                    ? 'bg-warn/15 text-warn'
                    : 'text-ink-faint hover:text-ink'
                }`}
            >
              {confirming ? <Check size={13} /> : <Archive size={13} />}
            </button>
          </Tip>
        </span>
      </div>
    </div>
  );
}

/** 行尾状态指示（取代左侧小图标）：spinner=运行 / 金点=未读 /
 *  黄问号=等回答 / 红叹号=报错；空闲与引擎启动中显示相对时间（启动中不显示图标防误判未读）。会话自身空闲且名下
 *  有赛马时兜底提示赛马状态：黄问号=赛马等处理（待决策/定稿/恢复），
 *  spinner=赛马进行中。
 *
 *  空闲/启动中行的相对时间非响应式读语言（settings 变更重渲染侧栏即刷新）。 */
export function RowIndicator({ meta, raceHint, dispatching }: {
  meta: SessionMeta;
  raceHint: 'awaiting' | 'running' | null;
  dispatching?: boolean;
}): JSX.Element {
  const t = useT();
  // 引擎后台任务计数快照（回合收尾后仍存活/待接续的后台任务）。
  const bgPending = useChatStore((s) => s.ui[meta.id]?.bgPending);
  // 定宽 17px 居中插槽：与右侧悬浮归档按钮（13px 图标 + p-0.5 = 17px）中线绝对重合（x=8.5px），
  // 确保未读金点/被打断琥珀点与上下行的 loading 三星/报错叹号/归档按钮中线绝对贯通对齐。
  const slot = (node: JSX.Element): JSX.Element => (
    <span className="flex h-[17px] w-[17px] shrink-0 items-center justify-center">{node}</span>
  );

  // 发送/投递在途是真实对话进行中，用品牌三星动效；starting 单独出现只是
  // 引擎启动，与对话状态无关，在左侧对话列表中不显示任何图标（仅显示相对时间），防误判未读小黄点。
  if (dispatching) return slot(<BrandSpinner size={15} className="text-[var(--brand-star)]" />);
  switch (meta.status) {
    case 'running':
      return slot(<BrandSpinner size={15} className="text-[var(--brand-star)]" />);
    case 'starting':
      return <span className="text-right text-[10px] tabular-nums text-ink-faint whitespace-nowrap">{timeAgo(meta.updatedAt, useChatStore.getState().settings?.language ?? 'zh')}</span>;
    case 'awaiting':
      // 黄色醒目 — 需要用户行动（授权/回答），不能淹没在灰色里。
      return slot(<CircleHelp size={14} className="animate-pulse text-warn" />);
    case 'error':
      return slot(<CircleAlert size={13} className="text-err" />);
    default:
      if (raceHint === 'awaiting')
        return (
          <Tip content={t('raceAwaitingTitle')}>
            {slot(<CircleHelp size={14} className="animate-pulse text-warn" />)}
          </Tip>
        );
      if (raceHint === 'running')
        return (
          <Tip content={t('raceRunningTitle')}>
            {slot(<BrandSpinner size={15} className="text-[var(--brand-star)]" />)}
          </Tip>
        );
      // 后台任务运行中（回合已收尾）：进行中语义用品牌三星，
      // 与总控台 SessionCard 徽章同表达。
      if (bgPending && bgPending.alive + bgPending.pending > 0)
        return (
          <Tip content={t('statusBgRunning')}>
            {slot(<BrandSpinner size={15} className="text-[var(--brand-star)]" />)}
          </Tip>
        );
      // 被打断：琥珀点（比「已完成未看」的蓝点语义更准）
      if (meta.interrupted)
        return (
          <Tip content={t('interrupted')}>
            {slot(<span className="h-2 w-2 rounded-full bg-warn" />)}
          </Tip>
        );
      if (meta.unread)
        return (
          <Tip content={t('unreadDoneTitle')}>
            {slot(<span className="h-2 w-2 rounded-full bg-accent" />)}
          </Tip>
        );
      return <span className="text-right text-[10px] tabular-nums text-ink-faint whitespace-nowrap font-normal">{timeAgo(meta.updatedAt, useChatStore.getState().settings?.language ?? 'zh')}</span>;
  }
}

// ------------------------------------------------------------ filter menu

export function FilterMenu(): JSX.Element {
  const t = useT();
  const filter = useChatStore((s) => s.filter);
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  useEscClose(open, () => setOpen(false));
  const { menuOpen, leaving } = useMenuAnimation(open);
  const dirty = JSON.stringify(filter) !== JSON.stringify(DEFAULT_FILTER);
  const patch = (p: Partial<SidebarFilter>): void => useChatStore.setState({ filter: { ...filter, ...p } });
  // 「隐藏无对话分组」是长期视图偏好：跨启动记住（其余筛选仍按会话级临时条件）。
  useEffect(() => {
    try {
      localStorage.setItem(HIDE_EMPTY_GROUPS_STORAGE_KEY, filter.hideEmptyGroups ? '1' : '0');
    } catch {
      /* 存储不可用时静默降级 */
    }
  }, [filter.hideEmptyGroups]);

  const statusItems: Array<{ id: SidebarFilter['status']; label: string }> = [
    { id: 'all', label: t('all') },
    { id: 'running', label: t('statusRunning') },
    { id: 'awaiting', label: t('statusAwaiting') },
    { id: 'error', label: t('statusError') },
    { id: 'done', label: t('statusDone') },
  ];

  /** 「仅看待合流」开关：开启即拉汇总表（action 自 gate 防重复无所谓——
   *  这里只在开启沿触发）；数据刷新其余靠菜单打开 + 回合收尾挂钩。 */
  const togglePendingMerge = (): void => {
    const next = !filter.pendingMergeOnly;
    patch({ pendingMergeOnly: next });
    if (next) void useChatStore.getState().refreshWorktreePending();
  };

  /** 下拉浮层定位：portal 到 body 规避侧栏图层重叠与合成穿透；
   *  右对齐 Filter 按钮（right 锚定），使菜单完全收纳在侧栏 256px 内部，不横跨主区域。 */
  const dropStyle = (): React.CSSProperties => {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return {};
    const vh = window.innerHeight;
    const below = vh - r.bottom;
    const up = below < 300 && r.top > below;
    return {
      position: 'fixed',
      zIndex: 50,
      ...(up ? { bottom: vh - r.top + 4 } : { top: r.bottom + 4 }),
      right: Math.max(8, window.innerWidth - r.right),
    };
  };

  return (
    <div className="relative flex">
      <Tip content={t('filter')}>
        <button
          ref={btnRef}
          onClick={() => {
            const opening = !open;
            setOpen(opening);
            // 菜单打开且筛选生效中 → 重拉一次保新鲜（覆盖外部 git 提交场景）。
            if (opening && filter.pendingMergeOnly) void useChatStore.getState().refreshWorktreePending();
          }}
          className={`rounded-md p-1 transition hover:bg-bg-hover ${dirty ? 'text-accent' : 'text-ink-faint hover:text-ink'}`}
        >
          <Filter size={14} />
        </button>
      </Tip>
      {menuOpen &&
        createPortal(
          <>
            <div className={`fixed inset-0 z-40 ${leaving ? 'overlay-out' : 'overlay-in'}`} onClick={() => setOpen(false)} />
            <div
              style={dropStyle()}
              className={`w-52 max-h-[calc(100vh-80px)] overflow-y-auto scroll-quiet rounded-xl border border-line bg-bg-input py-1.5 shadow-lg ${
                leaving ? 'pop-out pointer-events-none' : 'pop-in'
              }`}
            >
              <MenuSection label={t('sortBy')} />
              <MenuCheck label={t('sortUpdated')} checked={filter.sort === 'updated'} onClick={() => patch({ sort: 'updated' })} />
              <MenuCheck label={t('sortCreated')} checked={filter.sort === 'created'} onClick={() => patch({ sort: 'created' })} />
              <MenuSection label={t('filterStatus')} />
              {statusItems.map((s) => (
                <MenuCheck key={s.id} label={s.label} checked={filter.status === s.id} onClick={() => patch({ status: s.id })} />
              ))}
              <MenuSection label={t('filterUnread')} />
              <MenuCheck label={t('unreadOnly')} checked={filter.unreadOnly} onClick={() => patch({ unreadOnly: !filter.unreadOnly })} />
              <MenuSection label={t('filterMerge')} />
              <MenuCheck label={t('pendingMergeOnly')} checked={filter.pendingMergeOnly} onClick={togglePendingMerge} />
              <MenuSection label={t('filterView')} />
              <MenuCheck label={t('hideEmptyGroups')} checked={filter.hideEmptyGroups} onClick={() => patch({ hideEmptyGroups: !filter.hideEmptyGroups })} />
              <div className="mx-3 my-1 border-t border-line" />
              <button
                onClick={() => {
                  useChatStore.setState({ filter: DEFAULT_FILTER });
                  setOpen(false);
                }}
                className="block w-full px-3 py-1.5 text-left text-ui text-ink-soft transition hover:bg-bg-hover"
              >
                {t('reset')}
              </button>
            </div>
          </>,
          document.body,
        )}
    </div>
  );
}

function MenuSection({ label }: { label: string }): JSX.Element {
  return <div className="px-3 pb-0.5 pt-2 text-[10.5px] font-semibold uppercase tracking-wider text-ink-faint">{label}</div>;
}

function MenuCheck({ label, checked, onClick }: { label: string; checked: boolean; onClick: () => void }): JSX.Element {
  return (
    <button onClick={onClick} className="flex w-full items-center justify-between px-3 py-1.5 text-left text-ui transition hover:bg-bg-hover">
      <span className={checked ? 'font-medium text-ink' : 'text-ink-soft'}>{label}</span>
      {checked && <Check size={13} className="text-accent" />}
    </button>
  );
}

// -------------------------------------------------------------- gear menu

const MODE_ITEMS: Array<{ id: AppSettings['themeMode']; key: MsgKey }> = [
  { id: 'light', key: 'modeLight' },
  { id: 'white', key: 'modeWhite' },
  { id: 'dark', key: 'modeDark' },
  { id: 'system', key: 'modeSystem' },
];

const LANG_ITEMS: Array<{ id: AppLanguage; key: MsgKey }> = [
  { id: 'zh', key: 'langZh' },
  { id: 'en', key: 'langEn' },
];

function GearMenu(): JSX.Element {
  const t = useT();
  const settings = useChatStore((s) => s.settings);
  const saveSettings = useChatStore((s) => s.saveSettings);
  // 兼容性审计有条目 → 齿轮上小黄点（不打断的诊断入口，详情在设置→引擎对应子页）。
  const hasCompatIssues = useChatStore((s) =>
    Object.values(s.compatAudit?.engines ?? {}).some((list) => (list?.length ?? 0) > 0),
  );
  const [open, setOpen] = useState(false);
  useEscClose(open, () => setOpen(false));
  const { menuOpen, leaving } = useMenuAnimation(open);

  return (
    <div className="relative">
      <Tip content={hasCompatIssues ? `${t('settings')}${t('compatNewEntries')}` : t('settings')} side="bottom">
        <button
          onClick={() => setOpen(!open)}
          className="relative rounded-md p-1.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
        >
          <Settings size={15} />
          {hasCompatIssues && <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-warn" />}
        </button>
      </Tip>
      {menuOpen && (
        <>
          <div className={`fixed inset-0 z-10 ${leaving ? 'overlay-out' : 'overlay-in'}`} onClick={() => setOpen(false)} />
          <div className={`absolute bottom-8 right-0 z-20 w-44 rounded-xl border border-line bg-bg-input py-1.5 shadow-lg ${leaving ? 'pop-out pointer-events-none' : 'pop-in'}`}>
            <SubMenu icon={<Languages size={13} />} label={t('language')}>
              {LANG_ITEMS.map((l) => (
                <MenuCheck
                  key={l.id}
                  label={t(l.key)}
                  checked={settings?.language === l.id}
                  onClick={() => void saveSettings({ language: l.id })}
                />
              ))}
            </SubMenu>
            <SubMenu icon={<Moon size={13} />} label={t('theme')} align="bottom">
              {MODE_ITEMS.map((m) => (
                <MenuCheck
                  key={m.id}
                  label={t(m.key)}
                  checked={settings?.themeMode === m.id}
                  onClick={() => void saveSettings({ themeMode: m.id })}
                />
              ))}
            </SubMenu>
            <div className="mx-3 my-1 border-t border-line" />
            <button
              onClick={() => {
                setOpen(false);
                useChatStore.getState().openSettings();
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink transition hover:bg-bg-hover"
            >
              <Settings size={13} /> {t('settings')}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** 悬停展开、向右飞出的下级子菜单；带短暂关闭延迟，斜向移动不闪关。 */
function SubMenu({ icon, label, align = 'top', children }: {
  icon: React.ReactNode;
  label: string;
  align?: 'top' | 'bottom';
  children: React.ReactNode;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const show = (): void => {
    window.clearTimeout(timer.current);
    setOpen(true);
  };
  const hide = (): void => {
    timer.current = window.setTimeout(() => setOpen(false), 150);
  };

  return (
    <div className="relative" onMouseEnter={show} onMouseLeave={hide}>
      <button
        onClick={() => setOpen(!open)}
        className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink transition hover:bg-bg-hover ${open ? 'bg-bg-hover' : ''}`}
      >
        {icon}
        <span className="flex-1">{label}</span>
        <ChevronRight size={13} className="text-ink-faint" />
      </button>
      {open && (
        <div className={`absolute left-full pl-1 ${align === 'top' ? '-top-1.5' : '-bottom-1.5'}`}>
          <div className="w-36 rounded-xl border border-line bg-bg-input py-1.5 shadow-lg">{children}</div>
        </div>
      )}
    </div>
  );
}
