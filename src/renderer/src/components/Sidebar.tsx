/**
 * Sidebar — session navigator, three top-level groups (Workspaces /
 * Projects / Chats), a filter menu, and a bottom utility area
 * (scheduled-tasks entry + gear menu with language/theme quick
 * switches). Sessions nest under their workspace/project; fork
 * branches indent under their parent.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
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
  FolderPlus,
  GitBranch,
  Languages,
  LayoutDashboard,
  Moon,
  Pencil,
  Plus,
  Search,
  Settings,
  Trash2,
} from 'lucide-react';

import { DEFAULT_FILTER, useChatStore, type SidebarFilter } from '../store/chatStore';
import { useRaceStore } from '../store/raceStore';
import type { AppLanguage, AppSettings, EngineId, SessionMeta, WorkspaceInfo } from '@shared/types';
import { isRaceActive, raceHostArchived } from '@shared/race';
import { useT, type MsgKey } from '../i18n';
import WorkspaceDialog from './WorkspaceDialog';
import { OpenInList } from './OpenInRail';
import { EngineIcon, ENGINE_LABELS, PseudoWorkspaceBadge, useEngineOrder } from './EngineIcon';
import { UsageQuickButton } from './UsageQuota';
import { BrandMark, BrandSpinner } from './brand';
import DotMenu from './DotMenu';
import SearchPanel from './SearchPanel';
import { useEscClose } from '../hooks/useEscClose';

const EMPTY_WORKSPACES: WorkspaceInfo[] = [];
/** 分组内默认可见的会话上限，超出后折叠并显示"展开更多"按钮。 */
const GROUP_VISIBLE_LIMIT = 10;

/** 归档拦截：会话正在跑，或名下有进行中的赛马（被打断的不算）。
 *  非响应式取快照 — 批量归档与点击时兜底用；行内按钮的反应式
 *  禁用态在 SessionRow 里另行订阅。 */
function archiveBlocked(meta: SessionMeta): boolean {
  if (meta.status === 'running' || meta.status === 'starting') return true;
  return Object.values(useRaceStore.getState().races).some((g) => g.parentSessionId === meta.id && isRaceActive(g));
}

/** 滚动区边缘渐隐 — 按滚动位置返回 mask 类名：某方向还有内容才淡出，
 *  滚到尽头恢复实边（不虚化首/末行）。同时监听滚动、容器尺寸与
 *  子节点增删（展开/收起分组也会改变可滚高度）。 */
function useEdgeFade(): { ref: React.RefObject<HTMLElement>; cls: string } {
  const ref = useRef<HTMLElement>(null);
  const [edges, setEdges] = useState({ top: false, bottom: false });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = (): void => {
      // 4px 容差 — 避免亚像素滚动/缩放下在临界点反复闪烁。
      const top = el.scrollTop > 4;
      const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 4;
      setEdges((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }));
    };
    update();
    el.addEventListener('scroll', update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    const mo = new MutationObserver(update);
    mo.observe(el, { childList: true, subtree: true });
    return () => {
      el.removeEventListener('scroll', update);
      ro.disconnect();
      mo.disconnect();
    };
  }, []);
  const cls =
    edges.top && edges.bottom ? 'scroll-fade-tb' : edges.top ? 'scroll-fade-t' : edges.bottom ? 'scroll-fade-b' : '';
  return { ref, cls };
}

export default function Sidebar({ overlay }: { overlay?: boolean }): JSX.Element {
  const t = useT();
  const sessions = useChatStore((s) => s.sessions);
  // Stable fallback — inline `?? []` creates a fresh array per snapshot and
  // sends React's useSyncExternalStore into an infinite loop (白屏根因).
  const workspaces = useChatStore((s) => s.settings?.workspaces) ?? EMPTY_WORKSPACES;
  const filter = useChatStore((s) => s.filter);
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const selectSession = useChatStore((s) => s.selectSession);
  const [wsDialog, setWsDialog] = useState<{ open: boolean; editing: WorkspaceInfo | null }>({ open: false, editing: null });
  const searchOpen = useChatStore((s) => s.sidebarSearchOpen);
  const setSearchOpen = (v: boolean): void => useChatStore.setState({ sidebarSearchOpen: v });

  // 赛马角色会话（raceId 标记）与 sidechat 临时分支（sidechat 标记）不入侧栏
  // —— 赛马寄生于宿主对话（🏇 入口查看）；sidechat 只活在右侧 SideChatPanel，关 tab 即删。
  const visible = useMemo(() => applyFilter(sessions.filter((m) => !m.raceId && !m.sidechat), filter), [sessions, filter]);
  const groups = useMemo(() => groupSessions(visible, workspaces, sessions), [visible, workspaces, sessions]);
  const archivedCount = useMemo(() => sessions.filter((s) => s.archived).length, [sessions]);
  // 总控制台入口角标：等你处理的会话数（awaiting/error）+ 等决策的赛马。
  const races = useRaceStore((s) => s.races);
  const inboxCount = useMemo(() => {
    // 宿主已归档的赛马不计入角标（与总控台泳道/待办口径一致）。
    const archivedIds = new Set(sessions.filter((s) => s.archived).map((s) => s.id));
    return (
      sessions.filter((m) => !m.archived && !m.raceId && !m.sidechat && (m.status === 'awaiting' || m.status === 'error')).length +
      Object.values(races).filter((g) => g.stage === 'judging' && !g.adopt && !raceHostArchived(g, archivedIds)).length
    );
  }, [sessions, races]);

  // 分组头“+”快捷创建 — 先选引擎再建会话，避免进会话后切引擎产生分支
  const createSession = useChatStore((s) => s.createSession);
  const listFade = useEdgeFade();
  // 三大分组（Workspaces / Projects / Chats）的顶层折叠状态。
  const [wsCollapsed, setWsCollapsed] = useState(false);
  const [projCollapsed, setProjCollapsed] = useState(false);
  const [chatCollapsed, setChatCollapsed] = useState(false);
  const quickNewChat = (engine: EngineId): void => void createSession({ engine, cwd: '' });
  const quickNewProject = async (engine: EngineId): Promise<void> => {
    const dir = await window.cyberslots.dialogPickFolder();
    if (dir) await createSession({ engine, cwd: dir });
  };

  return (
    <aside
      className={`flex w-64 shrink-0 flex-col ${overlay ? 'h-full rounded-r-2xl bg-bg-canvas' : 'bg-transparent'
        }`}
    >
      {/* 新会话 + 总控制台 + 小节工具条 — pt-1.5 让按钮中心与右侧 h-12 对话标题行同高（y=64）；
          px-4 与 SESSIONS 行对齐：右缘同落 240px，卡片左缘落 16px 竖线 */}
      <div className="flex items-center gap-1.5 px-4 pb-1 pt-1.5">
        <button
          onClick={() => {
            // 新建对话落地页也是导航 —— 退出赛马全屏视图（赛马后台继续）。
            const raceStore = useRaceStore.getState();
            const prevSessionId = useChatStore.getState().activeSessionId;
            if (raceStore.activeRaceId && prevSessionId) raceStore.setRaceView(prevSessionId, raceStore.activeRaceId);
            raceStore.closeRace();
            useChatStore.setState({ activeSessionId: null, dashboardOpen: false });
          }}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-xl border border-line bg-bg-panel px-3 py-2 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
        >
          <Plus size={14} /> {t('newSession')}
        </button>
        {/* 总控制台入口 — 幽灵图标钮（与搜索/筛选同款的 p-1 小钮，图标右缘
            与 SESSIONS 行按钮对齐）；待办数角标常驻可见 */}
        <button
          title={t('mcTitle')}
          onClick={() => useChatStore.getState().openDashboard()}
          className="relative flex shrink-0 items-center justify-center rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
        >
          <LayoutDashboard size={15} />
          {inboxCount > 0 && (
            <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-warn px-1 text-[9.5px] font-semibold leading-none text-white">
              {inboxCount > 9 ? '9+' : inboxCount}
            </span>
          )}
        </button>
      </div>
      {/* SESSIONS 标题行 + 搜索/筛选 */}
      <div className="flex items-center justify-between px-4 pb-1 pt-2.5">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-ink-faint">Sessions</span>
        <div className="flex items-center gap-0.5">
          <button
            title={`${t('search')} (Ctrl+F)`}
            onClick={() => setSearchOpen(!searchOpen)}
            className={`rounded-md p-1 transition hover:bg-bg-hover ${searchOpen ? 'text-accent' : 'text-ink-faint hover:text-ink'}`}
          >
            <Search size={14} />
          </button>
          <FilterMenu />
        </div>
      </div>

      {/* 分组滚动区 — 上下边缘按滚动位置渐隐，与底部功能区淡出衔接而非硬切 */}
      {searchOpen ? (
        <SearchPanel onClose={() => setSearchOpen(false)} />
      ) : (
        <>
          {/* 分组滚动区 — 上下边缘按滚动位置渐隐，与底部功能区淡出衔接而非硬切 */}
          <nav ref={listFade.ref} className={`scroll-quiet flex-1 overflow-y-auto px-2 pb-2 ${listFade.cls}`}>
            <GroupHeader label={t('workspaces')} addTitle={t('newWorkspace')} onAdd={() => setWsDialog({ open: true, editing: null })} collapsed={wsCollapsed} onToggle={() => setWsCollapsed(!wsCollapsed)} />
            {!wsCollapsed && (groups.workspaces.length === 0
              ? <EmptyHint />
              : groups.workspaces.map(({ workspace, sessions: list }) => (
                <WorkspaceGroup
                  key={workspace.id}
                  workspace={workspace}
                  sessions={list}
                  activeSessionId={activeSessionId}
                  onSelect={selectSession}
                  onEdit={() => setWsDialog({ open: true, editing: workspace })}
                />
              ))
            )}

            <GroupHeader label={t('projects')} addTitle={t('newProject')} onAddEngine={(engine) => void quickNewProject(engine)} collapsed={projCollapsed} onToggle={() => setProjCollapsed(!projCollapsed)} />
            {!projCollapsed && (groups.projects.length === 0
              ? <EmptyHint />
              : groups.projects.map(({ cwd, name, sessions: list }) => (
                <ProjectGroup key={cwd} cwd={cwd} name={name} sessions={list} activeSessionId={activeSessionId} onSelect={selectSession} />
              ))
            )}

            <GroupHeader label={t('chats')} addTitle={t('newChat')} onAddEngine={quickNewChat} collapsed={chatCollapsed} onToggle={() => setChatCollapsed(!chatCollapsed)} />
            {!chatCollapsed && (groups.chats.length === 0
              ? <EmptyHint />
              : <ArrangedRows rows={arrange(groups.chats)} activeSessionId={activeSessionId} onSelect={(id) => selectSession(id)} />
            )}
          </nav>
        </>
      )}

      {/* 左下角功能入口区 — 靠留白分隔，不用分隔线 */}
      <div className="px-2 pb-2 pt-2">
        <button
          onClick={() => useChatStore.setState({ cronOpen: true })}
          className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
        >
          <CalendarClock size={15} />
          {t('scheduled')}
        </button>
        {archivedCount > 0 && (
          <button
            onClick={() => useChatStore.setState({ archivedOpen: true })}
            className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
          >
            <Archive size={15} />
            <span className="min-w-0 flex-1 truncate text-left">{t('archivedEntry')}</span>
            <span className="shrink-0 rounded-md bg-bg-active px-1.5 text-[10.5px] tabular-nums text-ink-faint">{archivedCount}</span>
          </button>
        )}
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

      <WorkspaceDialog open={wsDialog.open} editing={wsDialog.editing} onClose={() => setWsDialog({ open: false, editing: null })} />
    </aside>
  );
}

// ------------------------------------------------------------- grouping

interface Groups {
  workspaces: Array<{ workspace: WorkspaceInfo; sessions: SessionMeta[] }>;
  projects: Array<{ cwd: string; name: string; sessions: SessionMeta[] }>;
  chats: SessionMeta[];
}

function groupSessions(sessions: SessionMeta[], workspaces: WorkspaceInfo[], allSessions: SessionMeta[]): Groups {
  const wsIds = new Set(workspaces.map((w) => w.id));
  const chats: SessionMeta[] = [];
  const byWs = new Map<string, SessionMeta[]>();
  const byCwd = new Map<string, SessionMeta[]>();

  for (const s of sessions) {
    if (s.workspaceId && wsIds.has(s.workspaceId)) {
      byWs.set(s.workspaceId, [...(byWs.get(s.workspaceId) ?? []), s]);
    } else if (s.chatMode === 'work') {
      byCwd.set(s.cwd, [...(byCwd.get(s.cwd) ?? []), s]);
    } else {
      chats.push(s);
    }
  }

  // Project 组常驻：会话全部归档（或被筛选器滤空）后项目不消失，空置显示。
  // cwd 集合与排序时间戳都从全量列表推导，谓词与上面的分组规则一致。
  const latestByCwd = new Map<string, number>();
  for (const s of allSessions) {
    if (s.raceId || s.chatMode !== 'work' || (s.workspaceId && wsIds.has(s.workspaceId))) continue;
    if (!byCwd.has(s.cwd)) byCwd.set(s.cwd, []);
    latestByCwd.set(s.cwd, Math.max(latestByCwd.get(s.cwd) ?? 0, s.updatedAt));
  }

  return {
    workspaces: workspaces.map((workspace) => ({ workspace, sessions: byWs.get(workspace.id) ?? [] })),
    projects: [...byCwd.entries()]
      .map(([cwd, list]) => ({ cwd, name: cwd.split(/[\\/]/).pop() ?? cwd, sessions: list }))
      .sort((a, b) => (latestByCwd.get(b.cwd) ?? 0) - (latestByCwd.get(a.cwd) ?? 0)),
    chats,
  };
}

export // export：快捷键模块（shortcuts.ts）复用同一谓词算「Alt 系会话切换」的可见序列。
function applyFilter(sessions: SessionMeta[], f: SidebarFilter): SessionMeta[] {
  // 归档的会话不进侧栏 — 只在「已归档」入口里查看。
  let out = sessions.filter((s) => !s.archived);
  if (f.status !== 'all') {
    out = out.filter((s) => {
      switch (f.status) {
        case 'running':
          return s.status === 'running' || s.status === 'starting';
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
  return [...out].sort((a, b) => (f.sort === 'created' ? b.createdAt - a.createdAt : b.updatedAt - a.updatedAt));
}

/** Order sessions so fork branches nest right under their parent.
 *  引擎切换链（chained）先折叠：父会话隐进最新叶子的「历史引擎分支」
 *  展开区，同一条对话在侧栏永远只占一行（视觉连续）。 */
interface ArrangedRow {
  meta: SessionMeta;
  depth: number;
  /** 被折叠进本行的引擎切换祖先（近 → 远），展开后可点回无损续聊。 */
  chain?: SessionMeta[];
}

function arrange(sessions: SessionMeta[]): ArrangedRow[] {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  // 有 chained 子分支的会话被其叶子接管，不再单独占行。
  const hidden = new Set<string>();
  for (const s of sessions) {
    if (s.chained && s.parentId && byId.has(s.parentId)) hidden.add(s.parentId);
  }
  const chains = new Map<string, SessionMeta[]>();
  const visible: SessionMeta[] = [];
  for (const s of sessions) {
    if (hidden.has(s.id)) continue;
    // 沿 chained 链向上收集被折叠的祖先（近 → 远）。
    const chain: SessionMeta[] = [];
    let cursor: SessionMeta | undefined = s;
    while (cursor?.chained && cursor.parentId) {
      const parent = byId.get(cursor.parentId);
      if (!parent) break;
      chain.push(parent);
      cursor = parent;
    }
    if (chain.length) chains.set(s.id, chain);
    // 叶子在缩进树中顶替链根的位置：parentId 越过被折叠的祖先。
    const effectiveParent = chain.length ? chain[chain.length - 1]!.parentId : s.parentId;
    visible.push(effectiveParent === s.parentId ? s : { ...s, parentId: effectiveParent });
  }

  const byParent = new Map<string, SessionMeta[]>();
  const ids = new Set(visible.map((s) => s.id));
  const roots: SessionMeta[] = [];
  for (const s of visible) {
    if (s.parentId && ids.has(s.parentId)) {
      byParent.set(s.parentId, [...(byParent.get(s.parentId) ?? []), s]);
    } else {
      roots.push(s);
    }
  }
  const out: ArrangedRow[] = [];
  const walk = (meta: SessionMeta, depth: number): void => {
    out.push({ meta, depth, chain: chains.get(meta.id) });
    for (const child of byParent.get(meta.id) ?? []) walk(child, Math.min(depth + 1, 3));
  };
  for (const r of roots) walk(r, 0);
  return out;
}

/** 渲染 arrange() 的扁平行，并支持折叠嵌套子分支（普通 fork 父子嵌套，
 *  区别于引擎切换链自带的折叠入口）。父行左侧出现小箭头，
 *  点击收起/展开其全部后代；折叠态仅存内存，不持久化。 */
function ArrangedRows({ rows, activeSessionId, onSelect, depthOffset = 0 }: {
  rows: ArrangedRow[];
  activeSessionId: string | null | undefined;
  onSelect: (id: string) => void;
  depthOffset?: number;
}): JSX.Element {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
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
  return (
    <>
      {items.map(({ row, hasChildren, childrenCollapsed }) => (
        <SessionRow
          key={row.meta.id}
          meta={row.meta}
          depth={row.depth + depthOffset}
          chain={row.chain}
          active={row.meta.id === activeSessionId}
          onClick={() => onSelect(row.meta.id)}
          hasChildren={hasChildren}
          childrenCollapsed={childrenCollapsed}
          onToggleChildren={() => toggleChildren(row.meta.id)}
        />
      ))}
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
  onAddEngine?: (engine: EngineId) => void;
  collapsed?: boolean;
  onToggle?: () => void;
}): JSX.Element {
  return (
    <div className="group/head flex min-h-[34px] items-center justify-between px-2 pb-1 pt-3">
      <div className="flex items-center gap-0.5">
        <span className="text-[11px] font-semibold text-ink-faint">{label}</span>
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
          <button
            title={addTitle}
            onClick={onAdd}
            className="rounded-md p-1.5 text-ink-faint opacity-0 transition hover:bg-bg-hover hover:text-ink group-hover/head:opacity-100"
          >
            <Plus size={13} />
          </button>
        )
      )}
    </div>
  );
}

/** 快捷创建的引擎选择 — 建会话时定引擎，避免进会话后切引擎走 forkToEngine 产生分支。
 *  列表顺序跟随设置 engineOrder。multiRootBadge = 目标是多目录工作区，
 *  无原生多根的引擎（opencode/kimi/antigravity）行尾挂「非原生工作区」徽标。 */
function EnginePick({
  title,
  onPick,
  btnClass,
  iconSize,
  multiRootBadge,
}: {
  title?: string;
  onPick: (engine: EngineId) => void;
  btnClass: string;
  iconSize: number;
  multiRootBadge?: boolean;
}): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const availability = useChatStore((s) => s.engineAvailability);
  const engineOrder = useEngineOrder();
  useEscClose(open, () => setOpen(false));
  // 下拉锚点：fixed 定位取按钮视口坐标；菜单本体 portal 到 body —— 侧栏
  // 滚动容器的 mask-image 边缘渐隐会裁剪 fixed 后代的绘制与命中（absolute
  // 被 overflow 切、fixed 被 mask 切，portal 才彻底脱离）。下方剩余空间不足
  // 且上方更宽裕时向上弹出，避免菜单越出窗口下缘。
  const dropStyle = (): React.CSSProperties => {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return {};
    const below = window.innerHeight - r.bottom;
    const up = below < 180 && r.top > below;
    return {
      position: 'fixed',
      ...(up ? { bottom: window.innerHeight - r.top + 2 } : { top: r.bottom + 2 }),
      right: Math.max(8, window.innerWidth - r.right),
    };
  };
  return (
    <div className="relative">
      <button
        ref={btnRef}
        title={title}
        onClick={(e) => {
          e.stopPropagation();
          setOpen(!open);
        }}
        className={btnClass}
      >
        <Plus size={iconSize} />
      </button>
      {open &&
        createPortal(
          <>
            <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
            <div
              style={dropStyle()}
              className={`z-20 max-h-[70vh] overflow-y-auto ${multiRootBadge ? 'w-44' : 'w-36'} rounded-xl border border-line bg-bg-input py-1 shadow-lg`}
            >
            <MenuSection label={t('pickEngine')} />
            {engineOrder.map((id) => {
              // 未安装置灰展示（可见不可选）；尚未探测（null）时不置灰。
              const unavailable = availability ? !availability[id] : false;
              return (
                <button
                  key={id}
                  disabled={unavailable}
                  title={unavailable ? t('engineNotDetectedTitle') : undefined}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    setOpen(false);
                    onPick(id);
                  }}
                  className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui transition ${unavailable ? 'cursor-not-allowed text-ink-faint opacity-40' : 'text-ink hover:bg-bg-hover'
                    }`}
                >
                  <EngineIcon engine={id} size={13} />
                  <span className="min-w-0 flex-1 truncate">{ENGINE_LABELS[id]}</span>
                  {multiRootBadge && <PseudoWorkspaceBadge engine={id} />}
                </button>
              );
            })}
            </div>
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

function WorkspaceGroup({
  workspace,
  sessions,
  activeSessionId,
  onSelect,
  onEdit,
}: {
  workspace: WorkspaceInfo;
  sessions: SessionMeta[];
  activeSessionId: string | null;
  onSelect: (id: string) => void;
  onEdit: () => void;
}): JSX.Element {
  const t = useT();
  const removeWorkspace = useChatStore((s) => s.removeWorkspace);
  const createSession = useChatStore((s) => s.createSession);
  const archiveSession = useChatStore((s) => s.archiveSession);
  // 组内还有对话时禁止移除（查全量列表，不受侧栏筛选器影响；已归档的不算）。
  const hasSessions = useChatStore((s) => s.sessions.some((x) => x.workspaceId === workspace.id && !x.archived));
  const [expanded, setExpanded] = useState(true);
  const [visibleCount, setVisibleCount] = useState(GROUP_VISIBLE_LIMIT);

  /** 归档本工作区全部未归档会话（取全量列表，不受侧栏筛选影响；
   *  进行中的跳过）。 */
  const archiveAll = async (): Promise<void> => {
    const list = useChatStore
      .getState()
      .sessions.filter((x) => x.workspaceId === workspace.id && !x.archived && !archiveBlocked(x));
    for (const s of list) await archiveSession(s.id, true);
  };

  return (
    <div>
      <div className="group flex items-center gap-1 rounded-md px-2 py-1 hover:bg-bg-hover">
        <button onClick={() => setExpanded(!expanded)} className="flex min-w-0 flex-1 items-center gap-2 text-ui text-ink">
          {/* 文件夹开合即展开态（取代旋转箭头）；workspace 叠加 git 徽标区分 */}
          {expanded ? (
            <FolderOpen size={15} className="shrink-0 text-ink-soft" />
          ) : (
            <FolderGit2 size={15} className="shrink-0 text-ink-soft" />
          )}
          <span className="min-w-0 truncate font-medium">{workspace.name}</span>
          <span className="shrink-0 text-[10px] text-ink-faint">×{workspace.folders.length}</span>
        </button>
        <DotMenu
          items={[
            { icon: <Pencil size={13} />, label: t('manageWorkspace'), onClick: onEdit },
            {
              icon: <Archive size={13} />,
              label: t('archiveAllChats'),
              confirmLabel: t('confirmArchive'),
              disabled: !hasSessions,
              onClick: () => void archiveAll(),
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
          footer={(close) => (
            <>
              <div className="px-3 pb-0.5 pt-1 text-[10.5px] tracking-wide text-ink-faint">{t('railOpenIn')}</div>
              <OpenInList folders={workspace.folders} onPick={close} />
            </>
          )}
        />
        <EnginePick
          title={t('newSession')}
          onPick={(engine) => void createSession({ engine, cwd: '', workspaceId: workspace.id })}
          btnClass="rounded-md p-1 text-ink-faint opacity-0 transition hover:bg-bg-active hover:text-ink group-hover:opacity-100"
          iconSize={14}
          multiRootBadge={workspace.folders.length > 1}
        />
      </div>
      {expanded && (() => {
        const rows = arrange(sessions);
        const hasMore = rows.length > visibleCount;
        const visibleRows = hasMore ? rows.slice(0, visibleCount) : rows;
        const hiddenCount = rows.length - visibleCount;
        return (
          <>
            <ArrangedRows rows={visibleRows} activeSessionId={activeSessionId} onSelect={onSelect} depthOffset={1} />
            {hasMore ? (
              <button
                onClick={() => setVisibleCount((c) => c + GROUP_VISIBLE_LIMIT)}
                className="flex w-full items-center rounded-md py-0.5 pr-2 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft"
                style={{ paddingLeft: 40 }}
              >
                {t('sidebarShowMore', { n: hiddenCount })}
              </button>
            ) : rows.length > GROUP_VISIBLE_LIMIT && (
              <button
                onClick={() => setVisibleCount(GROUP_VISIBLE_LIMIT)}
                className="flex w-full items-center rounded-md py-0.5 pr-2 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft"
                style={{ paddingLeft: 40 }}
              >
                {t('sidebarShowLess')}
              </button>
            )}
          </>
        );
      })()}
    </div>
  );
}

function ProjectGroup({
  cwd,
  name,
  sessions,
  activeSessionId,
  onSelect,
}: {
  cwd: string;
  name: string;
  sessions: SessionMeta[];
  activeSessionId: string | null;
  onSelect: (id: string) => void;
}): JSX.Element {
  const t = useT();
  const convertProjectToWorkspace = useChatStore((s) => s.convertProjectToWorkspace);
  const createSession = useChatStore((s) => s.createSession);
  const archiveSession = useChatStore((s) => s.archiveSession);
  const deleteSession = useChatStore((s) => s.deleteSession);
  // 组内是否还有未归档会话（取全量列表，不受侧栏筛选器影响）。谓词与
  // groupSessions 的项目分组规则一致：无 workspaceId 或其 workspaceId
  // 不在现有工作区集内（孤儿）才算本项目成员——与下方 archiveAll 同源。
  const hasLiveSessions = useChatStore((s) => {
    const wsIds = new Set((s.settings?.workspaces ?? []).map((w) => w.id));
    return s.sessions.some(
      (x) => !x.archived && x.cwd === cwd && x.chatMode === 'work' && (!x.workspaceId || !wsIds.has(x.workspaceId)),
    );
  });
  const [expanded, setExpanded] = useState(true);
  const [visibleCount, setVisibleCount] = useState(GROUP_VISIBLE_LIMIT);

  /** 归档本项目全部未归档会话 — 谓词与 groupSessions 的分组规则一致，
   *  取全量列表避免遭侧栏筛选器遮蔽；进行中的跳过。 */
  const archiveAll = async (): Promise<void> => {
    const { sessions, settings } = useChatStore.getState();
    const wsIds = new Set((settings?.workspaces ?? []).map((w) => w.id));
    const list = sessions.filter(
      (x) =>
        !x.archived &&
        x.cwd === cwd &&
        x.chatMode === 'work' &&
        (!x.workspaceId || !wsIds.has(x.workspaceId)) &&
        !archiveBlocked(x),
    );
    for (const s of list) await archiveSession(s.id, true);
  };

  /** 从侧栏移除空项目：删除该 cwd 下全部已归档会话（项目按 cwd 派生，
   *  归档会话清空后项目自然消失）。组内还有未归档对话时禁用——先归档。
   *  谓词与 archiveAll 同源，只取 archived 分支。 */
  const removeFromSidebar = async (): Promise<void> => {
    const { sessions, settings } = useChatStore.getState();
    const wsIds = new Set((settings?.workspaces ?? []).map((w) => w.id));
    const list = sessions.filter(
      (x) => x.archived && x.cwd === cwd && x.chatMode === 'work' && (!x.workspaceId || !wsIds.has(x.workspaceId)),
    );
    for (const s of list) await deleteSession(s.id);
  };

  /** Project → Workspace：选一个新目录，和现有 cwd 合并成多目录工作区，
   *  本组会话整体迁入新工作区（引擎下一条消息前获知新目录）。 */
  const convert = async (): Promise<void> => {
    const dir = await window.cyberslots.dialogPickFolder();
    if (!dir) return;
    const folders = dir === cwd ? [cwd] : [cwd, dir];
    await convertProjectToWorkspace(cwd, name, folders);
  };

  return (
    <div>
      <div className="group flex items-center gap-1 rounded-md px-2 py-1 hover:bg-bg-hover">
        <button onClick={() => setExpanded(!expanded)} title={cwd} className="flex min-w-0 flex-1 items-center gap-2 text-ui text-ink">
          {expanded ? (
            <FolderOpen size={15} className="shrink-0 text-ink-soft" />
          ) : (
            <Folder size={15} className="shrink-0 text-ink-soft" />
          )}
          <span className="min-w-0 truncate font-medium">{name}</span>
        </button>
        <DotMenu
          items={[
            { icon: <FolderPlus size={13} />, label: t('convertToWorkspace'), onClick: () => void convert() },
            {
              icon: <Archive size={13} />,
              label: t('archiveAllChats'),
              confirmLabel: t('confirmArchive'),
              disabled: !hasLiveSessions,
              onClick: () => void archiveAll(),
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
              <div className="px-3 pb-0.5 pt-1 text-[10.5px] tracking-wide text-ink-faint">{t('railOpenIn')}</div>
              <OpenInList folders={[cwd]} onPick={close} />
            </>
          )}
        />
        <EnginePick
          title={t('newSession')}
          onPick={(engine) => void createSession({ engine, cwd })}
          btnClass="rounded-md p-1 text-ink-faint opacity-0 transition hover:bg-bg-active hover:text-ink group-hover:opacity-100"
          iconSize={14}
        />
      </div>
      {expanded && (() => {
        const rows = arrange(sessions);
        const hasMore = rows.length > visibleCount;
        const visibleRows = hasMore ? rows.slice(0, visibleCount) : rows;
        const hiddenCount = rows.length - visibleCount;
        return (
          <>
            <ArrangedRows rows={visibleRows} activeSessionId={activeSessionId} onSelect={onSelect} depthOffset={1} />
            {hasMore ? (
              <button
                onClick={() => setVisibleCount((c) => c + GROUP_VISIBLE_LIMIT)}
                className="flex w-full items-center rounded-md py-0.5 pr-2 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft"
                style={{ paddingLeft: 40 }}
              >
                {t('sidebarShowMore', { n: hiddenCount })}
              </button>
            ) : rows.length > GROUP_VISIBLE_LIMIT && (
              <button
                onClick={() => setVisibleCount(GROUP_VISIBLE_LIMIT)}
                className="flex w-full items-center rounded-md py-0.5 pr-2 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft"
                style={{ paddingLeft: 40 }}
              >
                {t('sidebarShowLess')}
              </button>
            )}
          </>
        );
      })()}
    </div>
  );
}

function SessionRow({ meta, depth, active, onClick, chain, hasChildren, childrenCollapsed, onToggleChildren }: { meta: SessionMeta; depth: number; active: boolean; onClick: () => void; chain?: SessionMeta[]; hasChildren?: boolean; childrenCollapsed?: boolean; onToggleChildren?: () => void }): JSX.Element {
  const t = useT();
  const archiveSession = useChatStore((s) => s.archiveSession);
  const selectSession = useChatStore((s) => s.selectSession);
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  // 引擎切换链展开态：折叠的祖先分支（切换前的原生上下文，可点回无损续聊）。
  const [chainOpen, setChainOpen] = useState(false);
  // 另：当前活动会话是本行的隐藏祖先时默认自动展开，否则高亮无处落脚；
  // 但用户可手动折叠（链徽标保持高亮作锚点），离开链内会话后折叠态复位。
  const ancestorActive = !!chain?.some((a) => a.id === activeSessionId);
  const [chainClosed, setChainClosed] = useState(false);
  const chainShown = ancestorActive ? !chainClosed : chainOpen;
  useEffect(() => {
    if (!ancestorActive && chainClosed) setChainClosed(false);
  }, [ancestorActive, chainClosed]);
  // 反应式拦截态：会话在跑 / 名下有进行中赛马（选择器返回布尔，不产生新引用）。
  const raceBusy = useRaceStore((s) => Object.values(s.races).some((g) => g.parentSessionId === meta.id && isRaceActive(g)));
  const blocked = meta.status === 'running' || meta.status === 'starting' || raceBusy;
  // 名下赛马状态提示（会话自身空闲时兜底显示）：等用户处理
  // （裁判阶段等决策/定稿、被打断待恢复）优先于在跑；config/done 不提示。
  const raceHint = useRaceStore((s) => {
    let running = false;
    for (const g of Object.values(s.races)) {
      if (g.parentSessionId !== meta.id) continue;
      if (g.interrupted && g.stage !== 'done') return 'awaiting' as const;
      if (g.stage === 'judging' && (!g.adopt || g.finalPlan)) return 'awaiting' as const;
      if (isRaceActive(g)) running = true;
    }
    return running ? ('running' as const) : null;
  });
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
    <>
      <div
        onClick={onClick}
        style={{ paddingLeft: `${8 + depth * 8}px` }}
        className={`group flex cursor-pointer items-center gap-2 rounded-md py-1.5 pr-2 text-ui text-ink ${active ? 'bg-bg-active' : 'hover:bg-bg-hover'
          }`}
      >
        {/* 嵌套子分支折叠箭头：收起/展开全部后代行（fork 父子嵌套）。
            无子分支的行留同宽占位槽，保证各 depth 标题对齐、缩进层级可见。 */}
        {hasChildren ? (
          <button
            title={childrenCollapsed ? t('branchExpand') : t('branchCollapse')}
            onClick={(e) => {
              e.stopPropagation();
              onToggleChildren?.();
            }}
            className="flex w-4 shrink-0 items-center justify-center rounded text-ink-faint transition hover:bg-bg-active hover:text-ink"
          >
            <ChevronRight size={11} className={`transition-transform ${childrenCollapsed ? '' : 'rotate-90'}`} />
          </button>
        ) : (
          <span className="w-4 shrink-0" />
        )}
        <span className="min-w-0 flex-1 truncate">{meta.title}</span>
        {/* 引擎切换链入口：常驻小徽标（分支数），点开展示被折叠的历史引擎分支。 */}
        {chain && chain.length > 0 && (
          <button
            title={chainShown ? t('chainCollapse') : t('chainExpand')}
            onClick={(e) => {
              e.stopPropagation();
              if (ancestorActive) setChainClosed((v) => !v);
              else setChainOpen((v) => !v);
            }}
            className={`flex shrink-0 items-center gap-0.5 rounded-md px-1 py-0.5 text-[10px] tabular-nums transition ${chainShown || ancestorActive ? 'bg-bg-active text-ink' : 'text-ink-faint hover:bg-bg-active hover:text-ink'
              }`}
          >
            <GitBranch size={11} />
            {chain.length}
          </button>
        )}
        {/* 右侧状态位（codex 风）：运行中灰色菜单 / 待回答黄色问号 /
            报错红色叹号 / 名下赛马待处理或进行中（会话自身空闲时）/
            未读（已完成未查看）金色实心点；否则显相对时间。 */}
        <span className="flex shrink-0 items-center group-hover:hidden">
          <RowIndicator meta={meta} raceHint={raceHint} />
        </span>
        <button
          title={blocked ? t('archiveBlockedBusy') : confirming ? t('confirmArchive') : t('archive')}
          onClick={onArchive}
          disabled={blocked}
          onMouseLeave={() => {
            clearTimeout(timer.current);
            setConfirming(false);
          }}
          className={`hidden rounded-md p-0.5 transition group-hover:block ${blocked
              ? 'cursor-not-allowed text-ink-faint opacity-40'
              : confirming
                ? 'block bg-warn/15 text-warn'
                : 'text-ink-faint hover:text-ink'
            }`}
        >
          {confirming ? <Check size={13} /> : <Archive size={13} />}
        </button>
      </div>
      {/* 展开的历史引擎分支（近 → 远）：每行 = 切换前的原生会话，点击回到
          该引擎的完整原生上下文无损续聊。 */}
      {chain && chainShown && (
        <div className="relative">
          {/* 缩进引导线：点击折叠整条链（徽标之外的第二个折叠入口）。
              线位贴在链行图标列左缘（+13：1px 线经 w-2.5 居中后落在 +18，
              图标列起于 +24，见 ChainBranchRow 的行距公式）。 */}
          <button
            title={t('chainCollapse')}
            onClick={() => {
              if (ancestorActive) setChainClosed(true);
              else setChainOpen(false);
            }}
            style={{ left: `${8 + depth * 8 + 13}px` }}
            className="group/guide absolute bottom-0.5 top-0.5 z-10 w-2.5"
          >
            <span className="mx-auto block h-full w-px bg-line transition group-hover/guide:bg-ink-faint" />
          </button>
          {chain.map((a) => (
            <ChainBranchRow
              key={a.id}
              meta={a}
              depth={depth}
              active={a.id === activeSessionId}
              onSelect={() => selectSession(a.id)}
            />
          ))}
        </div>
      )}
    </>
  );
}

/** 引擎切换链里的祖先分支行：点击可回到该引擎的原生上下文，也支持归档。
 *  归档走与主行相同的二段确认；祖先归档后从链中消失，叶子自动顶上。
 *  depth 传叶子行的深度：行距 = 父行标题列（8 基础 + 16 折叠槽 + 8 gap，
 *  与 SessionRow 的 w-4/gap-2 槽位联动，改 SessionRow 槽宽时同步此处）。 */
function ChainBranchRow({ meta, depth, active, onSelect }: { meta: SessionMeta; depth: number; active: boolean; onSelect: () => void }): JSX.Element {
  const t = useT();
  const archiveSession = useChatStore((s) => s.archiveSession);
  const raceBusy = useRaceStore((s) =>
    Object.values(s.races).some((g) => g.parentSessionId === meta.id && isRaceActive(g))
  );
  const blocked = meta.status === 'running' || meta.status === 'starting' || raceBusy;
  const [confirming, setConfirming] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();

  const onArchive = (e: React.MouseEvent): void => {
    e.stopPropagation();
    if (blocked) return;
    if (!confirming) {
      setConfirming(true);
      timer.current = setTimeout(() => setConfirming(false), 3000);
      return;
    }
    clearTimeout(timer.current);
    void archiveSession(meta.id, true);
  };

  return (
    <div
      onClick={onSelect}
      style={{ paddingLeft: `${8 + depth * 8 + 24}px` }}
      title={t('chainBranchHint')}
      onMouseLeave={() => {
        clearTimeout(timer.current);
        setConfirming(false);
      }}
      className={`group flex cursor-pointer items-center gap-2 rounded-md py-1 pr-2 text-[11.5px] ${active ? 'bg-bg-active text-ink' : 'text-ink-faint hover:bg-bg-hover hover:text-ink'
        }`}
    >
      <EngineIcon engine={meta.engine} size={12} />
      <span className="min-w-0 flex-1 truncate">{ENGINE_LABELS[meta.engine]}</span>
      <span className="shrink-0 text-[10px] tabular-nums group-hover:hidden">{timeAgo(meta.updatedAt)}</span>
      <button
        title={blocked ? t('archiveBlockedBusy') : confirming ? t('confirmArchive') : t('archive')}
        onClick={onArchive}
        disabled={blocked}
        className={`hidden shrink-0 rounded-md p-0.5 transition group-hover:block ${blocked
            ? 'cursor-not-allowed text-ink-faint opacity-40'
            : confirming
              ? 'block bg-warn/15 text-warn'
              : 'text-ink-faint hover:text-ink'
          }`}
      >
        {confirming ? <Check size={12} /> : <Archive size={12} />}
      </button>
    </div>
  );
}

/** 行尾状态指示（取代左侧小图标）：spinner=运行 / 黄问号=等回答 /
 *  红叹号=报错 / 金点=未读；空闲已读显示相对时间。会话自身空闲且名下
 *  有赛马时兜底提示赛马状态：黄问号=赛马等处理（待决策/定稿/恢复），
 *  spinner=赛马进行中。 */
function RowIndicator({ meta, raceHint }: { meta: SessionMeta; raceHint: 'awaiting' | 'running' | null }): JSX.Element {
  const t = useT();
  switch (meta.status) {
    case 'running':
    case 'starting':
      return <BrandSpinner size={13} className="shrink-0 text-ink-soft" />;
    case 'awaiting':
      // 黄色醒目 — 需要用户行动（授权/回答），不能淹没在灰色里。
      return <CircleHelp size={14} className="shrink-0 animate-pulse text-warn" />;
    case 'error':
      return <CircleAlert size={13} className="shrink-0 text-err" />;
    default:
      if (raceHint === 'awaiting')
        return (
          <span title={t('raceAwaitingTitle')} className="flex shrink-0 items-center">
            <CircleHelp size={14} className="animate-pulse text-warn" />
          </span>
        );
      if (raceHint === 'running')
        return (
          <span title={t('raceRunningTitle')} className="flex shrink-0 items-center">
            <BrandSpinner size={13} className="text-ink-soft" />
          </span>
        );
      if (meta.unread) return <span title={t('unreadDoneTitle')} className="h-2 w-2 shrink-0 rounded-full bg-accent" />;
      return <span className="text-[10px] tabular-nums text-ink-faint">{timeAgo(meta.updatedAt)}</span>;
  }
}

// ------------------------------------------------------------ filter menu

function FilterMenu(): JSX.Element {
  const t = useT();
  const filter = useChatStore((s) => s.filter);
  const [open, setOpen] = useState(false);
  useEscClose(open, () => setOpen(false));
  const dirty = JSON.stringify(filter) !== JSON.stringify(DEFAULT_FILTER);
  const patch = (p: Partial<SidebarFilter>): void => useChatStore.setState({ filter: { ...filter, ...p } });

  const statusItems: Array<{ id: SidebarFilter['status']; label: string }> = [
    { id: 'all', label: t('all') },
    { id: 'running', label: t('statusRunning') },
    { id: 'awaiting', label: t('statusAwaiting') },
    { id: 'error', label: t('statusError') },
    { id: 'done', label: t('statusDone') },
  ];

  return (
    <div className="relative flex">
      <button
        title={t('filter')}
        onClick={() => setOpen(!open)}
        className={`rounded-md p-1 transition hover:bg-bg-hover ${dirty ? 'text-accent' : 'text-ink-faint hover:text-ink'}`}
      >
        <Filter size={14} />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div className="absolute left-0 top-7 z-20 w-52 rounded-xl border border-line bg-bg-input py-1.5 shadow-lg">
            <MenuSection label={t('sortBy')} />
            <MenuCheck label={t('sortUpdated')} checked={filter.sort === 'updated'} onClick={() => patch({ sort: 'updated' })} />
            <MenuCheck label={t('sortCreated')} checked={filter.sort === 'created'} onClick={() => patch({ sort: 'created' })} />
            <MenuSection label={t('filterStatus')} />
            {statusItems.map((s) => (
              <MenuCheck key={s.id} label={s.label} checked={filter.status === s.id} onClick={() => patch({ status: s.id })} />
            ))}
            <MenuSection label={t('filterUnread')} />
            <MenuCheck label={t('unreadOnly')} checked={filter.unreadOnly} onClick={() => patch({ unreadOnly: !filter.unreadOnly })} />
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
        </>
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

  return (
    <div className="relative">
      <button
        title={hasCompatIssues ? `${t('settings')}${t('compatNewEntries')}` : t('settings')}
        onClick={() => setOpen(!open)}
        className="relative rounded-md p-1.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
      >
        <Settings size={15} />
        {hasCompatIssues && <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-warn" />}
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div className="absolute bottom-8 right-0 z-20 w-44 rounded-xl border border-line bg-bg-input py-1.5 shadow-lg">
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
                useChatStore.setState({ settingsOpen: true });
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

function timeAgo(ts: number): string {
  const diff = Date.now() - ts;
  // 非响应式读语言：语言切换会重渲染侧栏（settings 订阅），相对时间随之刷新。
  const lang = useChatStore.getState().settings?.language ?? 'zh';
  if (diff < 60_000) return lang === 'zh' ? '刚刚' : 'now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  return `${Math.floor(diff / 86_400_000)}d`;
}
