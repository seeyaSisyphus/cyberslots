/** HomePage — 四个 tab：会话 / 审批 / 定时 / 用量（规格 §5.4）。
 *  头部：大标题（常驻显示品牌 logo + CyberSlots 名字，与文字齐高；连接建立中播拉霸动效）
 *  + 会话搜索（collapsible 展开）；连接态移至底部导航右下角（App.tsx）。
 *  新建对话入口 = 右下角金色 ✦ FAB（fab-in/out 进离场）；create 弹层走 Sheet 贴底抽屉动画，
 *  样式对齐桌面 NewSessionView（分段引擎选择器滑动胶囊 + Chat/Project/Workspace 卡 + Projects/Workspaces
 *  + 选定目标后的隔离 worktree 创建条），引擎/项目列表挂载即预取，弹层打开不再空壳等列表突现。 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowUpRight, CircleHelp, GitBranch, MessageSquare, Pin, RefreshCw, X } from 'lucide-react';
import type { EngineInfo, RemoteProjectEntry, RemoteWorkspaceEntry, SessionCreateResult, SessionSummary, WorktreeInspectResult, WorktreePendingSummary } from '../rpc/protocol';
import { RpcError } from '../rpc/client';
import { client } from '../store/remoteStore';
import { useRemoteStore } from '../store/remoteStore';
import { SessionCard } from '../components/SessionCard';
import { arrangeSessions, filterCollapsedBranches, BranchRailWrapper } from '../components/sessionTree';
import { computeFamilyTimestamps } from '@shared/sessionFamily';
import { groupSessionsByProject, type ProjectGroup } from './projectGroups';
import { BrandSpinner } from '../components/BrandSpinner';
import { EngineIcon } from '../components/EngineIcon';
import { SearchSheet } from '../components/SearchSheet';
import { FolderBrowser } from '../components/FolderBrowser';
import { WorkspaceCreateSheet } from '../components/WorkspaceCreateSheet';
import { WorktreeToggle } from '../components/WorktreeToggle';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Sheet } from '../components/Sheet';
import { Segmented } from '../components/Segmented';
import { starPath, BrandHero } from '../components/BrandHero';
import { BrandMark } from '../components/BrandMark';
import { Ic } from '../components/TurnParts';
import { useEnterLeave } from '../hooks/useEnterLeave';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useI18nStore, useT, type MobileMsgKey } from '../i18n';
import { haptics } from '../services/haptics';

/** 会话列表排序键。updatedAt 为默认（与桌面侧栏一致）；标题/状态/未读为移动端常用快速整理。 */
type SessionSortKey = 'updatedAt' | 'updatedAtAsc' | 'title' | 'status' | 'unread';

const SORT_OPTION_KEYS: Array<{ key: SessionSortKey; msgKey: MobileMsgKey }> = [
  { key: 'updatedAt', msgKey: 'sortRecent' },
  { key: 'updatedAtAsc', msgKey: 'sortOldest' },
  { key: 'title', msgKey: 'sortTitle' },
  { key: 'status', msgKey: 'sortStatus' },
  { key: 'unread', msgKey: 'sortUnread' },
];
const STAGE_KEYS: Record<string, MobileMsgKey> = {
  planning: 'raceStagePlanning',
  rebuttal: 'raceStageRebuttal',
  judging: 'raceStageJudging',
  building: 'raceStageBuilding',
  auditing: 'raceStageAuditing',
  repairing: 'raceStageRepairing',
  done: 'raceStageDone',
};

/** 四角星芒路径：中心点 + 四个尖角（凹菱形，供星轨行星绕转）。 */
function orbitStarPath(cx: number, cy: number, r: number): string {
  const q = r * 0.22;
  return `M ${cx} ${cy - r} Q ${cx + q} ${cy - q} ${cx + r} ${cy} Q ${cx + q} ${cy + q} ${cx} ${cy + r} Q ${cx - q} ${cy + q} ${cx - r} ${cy} Q ${cx - q} ${cy - q} ${cx} ${cy - r} Z`;
}

const SORT_STORAGE_KEY = 'cs.mobile.home.sort';
const GROUP_STORAGE_KEY = 'cs.mobile.home.groupByProject';
const COLLAPSED_STORAGE_KEY = 'cs.mobile.home.collapsedProjects';

const PINNED_GROUP_KEY = '__pinned__';
function readStoredSort(): SessionSortKey {
  try {
    const v = localStorage.getItem(SORT_STORAGE_KEY);
    return SORT_OPTION_KEYS.some((o) => o.key === v) ? (v as SessionSortKey) : 'updatedAt';
  } catch {
    return 'updatedAt';
  }
}

function readStoredGroup(): boolean {
  try {
    return localStorage.getItem(GROUP_STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

function writeStoredSort(key: SessionSortKey): void {
  try {
    localStorage.setItem(SORT_STORAGE_KEY, key);
  } catch {
    /* 隐私模式等不可写场景静默忽略 */
  }
}

function writeStoredGroup(value: boolean): void {
  try {
    localStorage.setItem(GROUP_STORAGE_KEY, value ? '1' : '0');
  } catch {
    /* 隐私模式等不可写场景静默忽略 */
  }
}

function readStoredCollapsed(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(COLLAPSED_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

function writeStoredCollapsed(value: Record<string, boolean>): void {
  try {
    localStorage.setItem(COLLAPSED_STORAGE_KEY, JSON.stringify(value));
  } catch {
    /* 隐私模式等不可写场景静默忽略 */
  }
}


// ── 首页位置记忆（进入会话/设置等深页再返回时恢复）─────────────────
// HomePage 在 App 的 key=route.page 下会随路由切换卸载/重挂，模块级缓存
// 让「离开首页前的 tab 与滚动位置」在返回时恢复。手动切 tab 仍保持原有
// 「滚动位置随分区重置」：restore 只在首页本次挂载的初始 tab 上执行一次。
let homeSavedScroll = 0;

function sortSessions(list: SessionSummary[], key: SessionSortKey, dispatching: Record<string, boolean> = {}): SessionSummary[] {
  const arr = [...list];
  switch (key) {
    case 'updatedAtAsc':
      arr.sort((a, b) => a.updatedAt - b.updatedAt);
      break;
    case 'title':
      arr.sort((a, b) => a.title.localeCompare(b.title, 'zh') || b.updatedAt - a.updatedAt);
      break;
    case 'status':
      arr.sort((a, b) => statusRank(a, dispatching[a.id]) - statusRank(b, dispatching[b.id]) || b.updatedAt - a.updatedAt);
      break;
    case 'unread':
      arr.sort((a, b) => Number(!!b.unread) - Number(!!a.unread) || b.updatedAt - a.updatedAt);
      break;
    default: {
      const familyTimes = computeFamilyTimestamps(arr);
      arr.sort(
        (a, b) =>
          (familyTimes.get(b.id) ?? b.updatedAt) - (familyTimes.get(a.id) ?? a.updatedAt) ||
          b.updatedAt - a.updatedAt,
      );
    }
  }
  return arr;
}

export function statusRank(s: SessionSummary, dispatching = false): number {
  // starting 只是引擎启动，与对话是否进行中无关：不进入「进行中优先」的第一梯队。
  if (dispatching || s.status === 'running') return 0;
  switch (s.status) {
    case 'awaiting':
      return 1;
    case 'error':
      return 2;
    default:
      return 3;
  }
}

/** 路径基名（与 SessionCard 同口径；Windows 反斜杠 / POSIX 斜杠通吃）。 */
function baseName(p: string): string {
  const norm = p.replace(/[\\/]+$/, '');
  const i = Math.max(norm.lastIndexOf('/'), norm.lastIndexOf('\\'));
  return i >= 0 ? norm.slice(i + 1) : norm;
}

/** 按项目分组；worktree 会话归源项目组（worktreeSource），纯聊天归入「聊天」组。
 *  组序由传入的已排序列表自然决定；标题排序时额外按项目名 A-Z 排组。 */
function groupSessions(sorted: SessionSummary[], sortKey: SessionSortKey, chatLabel = '聊天'): ProjectGroup<SessionSummary>[] {
  const result = groupSessionsByProject(sorted, chatLabel);
  if (sortKey === 'title') {
    result.sort((a, b) => a.label.localeCompare(b.label, 'zh') || b.sessions[0].updatedAt - a.sessions[0].updatedAt);
  }
  return result;
}

/**
 * 移动端会话列表树形渲染组件：
 * 编排父子树形层级、沿深度栈支持折叠/展开、透传分支导轨与接续血统元数据。
 */
function SessionListRows({
  sessions,
  allSessions,
  collapsedBranches,
  onToggleBranch,
}: {
  sessions: SessionSummary[];
  allSessions: SessionSummary[];
  collapsedBranches: ReadonlySet<string>;
  onToggleBranch: (id: string) => void;
}): JSX.Element {
  const arranged = useMemo(() => arrangeSessions(sessions, allSessions), [sessions, allSessions]);
  const visibleRows = useMemo(
    () => filterCollapsedBranches(arranged, collapsedBranches),
    [arranged, collapsedBranches],
  );

  return (
    <>
      {visibleRows.map((r) => (
        <div
          key={r.session.id}
          className={`relative ${
            r.depth > 0 || r.isBranch ? 'transition-[padding-left] duration-240 ease-[cubic-bezier(0.32,0.72,0,1)]' : ''
          } ${r.depth === 1 ? 'pl-[18px]' : r.depth >= 2 ? 'pl-[34px]' : 'pl-0'}`}
        >
          <BranchRailWrapper depth={r.depth} isLastChild={r.isLastChild} />
          <SessionCard
            session={r.session}
            depth={r.depth}
            isBranch={r.isBranch}
            isLastChild={r.isLastChild}
            parentEngine={r.parentEngine}
            hasChildren={r.hasChildren}
            childrenCount={r.childrenCount}
            childrenCollapsed={r.childrenCollapsed}
            onToggleChildren={() => onToggleBranch(r.session.id)}
            onOpen={() => (location.hash = `#session/${r.session.id}`)}
          />
        </div>
      ))}
    </>
  );
}

/** 首页置顶对话区块：置顶会话从项目/聊天分组中提出，始终显示在列表最上方。 */
function PinnedGroup({
  sessions,
  allSessions,
  collapsed,
  onToggle,
  collapsedBranches,
  onToggleBranch,
  label,
}: {
  sessions: SessionSummary[];
  allSessions: SessionSummary[];
  collapsed: boolean;
  onToggle: () => void;
  collapsedBranches: ReadonlySet<string>;
  onToggleBranch: (id: string) => void;
  label: string;
}): JSX.Element {
  return (
    <div className="overflow-hidden rounded-[20px]">
      <button
        onClick={onToggle}
        title={label}
        className="flex w-full items-center gap-2 rounded-[20px] px-2.5 py-2 text-left"
        style={{ background: 'var(--bg-hover)', color: 'var(--ink-soft)' }}
      >
        <Pin size={14} className="shrink-0 self-center" style={{ color: 'var(--accent)' }} />
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium" style={{ color: 'var(--ink)' }}>
          {label}
        </span>
        <span className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px]" style={{ background: 'var(--bg-active)', color: 'var(--ink-faint)' }}>
          {sessions.length}
        </span>
        <span
          className="shrink-0 transition-transform duration-200"
          style={{ transform: collapsed ? 'rotate(0deg)' : 'rotate(90deg)' }}
        >
          <Ic name="chevR" size={13} />
        </span>
      </button>
      <CollapsibleGroup open={!collapsed}>
        <div className="mt-1.5 space-y-2 pl-1">
          <SessionListRows
            sessions={sessions}
            allSessions={allSessions}
            collapsedBranches={collapsedBranches}
            onToggleBranch={onToggleBranch}
          />
        </div>
      </CollapsibleGroup>
    </div>
  );
}

// ── 新建对话弹层数据缓存（模块级：HomePage 重挂载不丢）──
// 引擎可用性在桌面侧是 spawn CLI 的秒级重探测，不能每次开弹层/重挂首页都
// 现拉。TTL 内直接同步采用缓存（零 RPC）；过期由下次打开时静默刷新兜底
//（桌面侧另有 SWR 快照缓存双保险，过期请求也即时返回旧值）。
const CREATE_DATA_TTL_MS = 60_000;
const createCache: {
  engines?: EngineInfo[];
  projects?: RemoteProjectEntry[];
  workspaces?: RemoteWorkspaceEntry[];
  at: number;
} = { at: 0 };

function createCacheFresh(): boolean {
  return createCache.at > 0 && Date.now() - createCache.at < CREATE_DATA_TTL_MS;
}

export function clearCreateCacheForTest(): void {
  createCache.at = 0;
  createCache.engines = undefined;
  createCache.projects = undefined;
  createCache.workspaces = undefined;
}

export default function HomePage(): JSX.Element {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const isZh = locale === 'zh';
  const listRef = useRef<HTMLDivElement>(null);
  const restoredRef = useRef(false);
  const [hasScrolledTop, setHasScrolledTop] = useState(() => homeSavedScroll > 2);
  const sessions = useRemoteStore((s) => s.sessions);
  const dispatching = useRemoteStore((s) => s.dispatching);
  const approvals = useRemoteStore((s) => s.approvals);
  const crons = useRemoteStore((s) => s.crons);
  // 连接建立中（首连/重连）→ 品牌 logo 播拉霸动效；已连接/掉线 → 静态 mark
  const connState = useRemoteStore((s) => s.connState);
  const connWorking = connState === 'connecting' || connState === 'reconnecting';
  const sessionsLoaded = useRemoteStore((s) => s.sessionsLoaded);
  const refreshAll = useRemoteStore((s) => s.refreshAll);
  const refreshSessions = useRemoteStore((s) => s.refreshSessions);
  const refreshRaces = useRemoteStore((s) => s.refreshRaces);
  const races = useRemoteStore((s) => s.races);
  const activeHomeRace = useMemo(() => {
    return (races ?? [])
      .filter((r) => {
        // 已归档 / 已删除对话的赛马无需展示到首页
        if (r.parentSessionId) {
          const parent = sessions.find((s) => s.id === r.parentSessionId);
          if (!parent || parent.archivedAt) return false;
        }
        if (r.stage === 'config') return false;
        if (r.stage !== 'done') return true;
        return r.delivered === false || !!r.error || !!r.interrupted;
      })
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
  }, [races, sessions]);
  // 新建对话（同桌面 NewSessionView）：选引擎 → Chat 直建 / Project / Workspace；
  // 已有项目/工作区点选为创建目标（出现 worktree 创建条），或经 fs.browse 浏览桌面任意文件夹选定。
  const [showCreate, setShowCreate] = useState(false);
  // 初值直接吃模块缓存：进页即有列表，不等 RPC。
  const [engines, setEngines] = useState<EngineInfo[]>(() => createCache.engines ?? []);
  const [enginesLoading, setEnginesLoading] = useState(false);
  const [projects, setProjects] = useState<RemoteProjectEntry[]>(() => createCache.projects ?? []);
  const [workspaces, setWorkspaces] = useState<RemoteWorkspaceEntry[]>(() => createCache.workspaces ?? []);
  const [engineId, setEngineId] = useState<string>('');
  const [creatingTarget, setCreatingTarget] = useState<{
    kind: 'chat' | 'project' | 'workspace';
    id?: string;
    name?: string;
  } | null>(null);
  const creating = creatingTarget !== null;
  const [showBrowser, setShowBrowser] = useState(false);
  const [showWsCreate, setShowWsCreate] = useState(false);
  /** workspace.list 请求代际：创建成功后 +1，使创建前发出的旧列表响应作废。 */
  const workspaceListSeqRef = useRef(0);
  /** 4030 未信任目录：记录 engine/cwd 与原参数，确认后 trust.confirm 再重试。 */
  const [trustAsk, setTrustAsk] = useState<{
    engine: string;
    cwd: string;
    opts: { cwd?: string; workspaceId?: string; worktree?: boolean };
    targetLabel?: string;
  } | null>(null);
  // 常驻隔离 worktree 开关：偏好记录在 localStorage，创建时一步直达。
  const WORKTREE_STORAGE_KEY = 'cyberslots:mobile-worktree';
  const [worktreeOn, setWorktreeOn] = useState<boolean>(() => {
    try {
      return localStorage.getItem(WORKTREE_STORAGE_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const handleWorktreeToggle = (val: boolean): void => {
    setWorktreeOn(val);
    try {
      localStorage.setItem(WORKTREE_STORAGE_KEY, String(val));
    } catch {}
  };
  const [nonGitConfirm, setNonGitConfirm] = useState<{ cwd?: string; workspaceId?: string; label: string } | null>(null);
  const showToast = useRemoteStore((s) => s.showToast);
  // 会话全局搜索抽屉开关
  const [searchOpen, setSearchOpen] = useState(false);
  // 首页会话整理：按项目分组 + 排序（默认与桌面侧栏一致：项目分组、最近更新）
  // 初始值从 localStorage 恢复，用户选择后写回，下次进入首页保持同一视图偏好。
  const [groupByProject, setGroupByProject] = useState<boolean>(readStoredGroup);
  const [sortKey, setSortKey] = useState<SessionSortKey>(readStoredSort);
  const [sortOpen, setSortOpen] = useState(false);
  // 「仅看待合流」开关：内存级 remoteStore 持有 —— 进会话页再回来（组件卸载重挂）
  // 开关与快照都不丢；应用退出即消失（用户决策：不持久化）。
  // pendingMerge = 桌面 worktree.pendingSummary 快照；null = 尚未拉取/旧桌面不可用，
  // 开关开启时按「无待合流」过滤。
  const pendingOnly = useRemoteStore((s) => s.pendingMergeOnly);
  const pendingMerge = useRemoteStore((s) => s.pendingMerge);
  const setPendingOnly = (v: boolean): void => {
    useRemoteStore.setState({ pendingMergeOnly: v });
  };
  /** pendingSummary 在途去重（开关翻转/抽屉重开连发时防重入）。 */
  const pendingInflightRef = useRef(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>(readStoredCollapsed);
  useEffect(() => {
    writeStoredSort(sortKey);
  }, [sortKey]);
  useEffect(() => {
    writeStoredGroup(groupByProject);
  }, [groupByProject]);
  useEffect(() => {
    writeStoredCollapsed(collapsedGroups);
  }, [collapsedGroups]);

  /** 拉取待合流摘要：失败/旧桌面无此方法（-32601）一律静默，保留旧数据不打扰用户。 */
  const fetchPendingMerge = useCallback((): void => {
    if (pendingInflightRef.current) return;
    pendingInflightRef.current = true;
    void client
      .call<WorktreePendingSummary>('worktree.pendingSummary', {})
      .then((r) => useRemoteStore.setState({ pendingMerge: r ?? {} }))
      .catch(() => undefined)
      .finally(() => {
        pendingInflightRef.current = false;
      });
  }, []);
  // 拉取时机：①开关由关转开立即拉（开关在抽屉内，此刻抽屉必开）；
  // ②开关开启状态下重开筛选抽屉时重拉保新鲜（覆盖桌面侧外部提交场景）。
  useEffect(() => {
    if (pendingOnly && sortOpen) fetchPendingMerge();
  }, [pendingOnly, sortOpen, fetchPendingMerge]);
  // ③组件重挂（进会话页再回来）无条件拉一次 —— 分支图标默认高亮依赖最新
  //   快照，不再 gate 在「仅看待合流」开关上（开关只是筛选视图）。
  useEffect(() => {
    fetchPendingMerge();
  }, [fetchPendingMerge]);

  const toggleGroup = (key: string): void => setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  const [collapsedBranches, setCollapsedBranches] = useState<ReadonlySet<string>>(new Set());
  const toggleBranch = useCallback((id: string) => {
    setCollapsedBranches((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  /** 关闭新建对话抽屉：内部可能还叠着 Workspace 创建抽屉，必须一起收起。 */
  const closeCreate = (): void => {
    setShowWsCreate(false);
    setShowBrowser(false);
    setTrustAsk(null);
    setNonGitConfirm(null);
    setShowCreate(false);
  };
  // 搜索抽屉与目录浏览器的返回键拦截分别由 SearchSheet 与 FolderBrowser 内部自行注册，避免同一弹层重复压入
  // 两条 history 记录：点击搜索结果会先写 #session/:id 再关抽屉，残留的第二条
  // 记录会在 cleanup 时 history.back()，把刚完成的跳转退回首页/归档页。
  useBackIntercept(sortOpen, () => setSortOpen(false), { modal: 'home-sort' });
  useBackIntercept(showCreate, closeCreate, { modal: 'home-create' });
  useBackIntercept(!!trustAsk, () => setTrustAsk(null), { modal: 'home-trust' });

  const fab = useEnterLeave(true, 200);
  // Tab 切换拉霸动效：每次切 tab 触发一次拉霸动效（拉杆下压→三星点亮），
  // 播完一轮完整仪式后自动恢复静态 Mark（连接中则恒常 Hero 循环）。
  const [pullingNonce, setPullingNonce] = useState(0);
  const pullTimerRef = useRef<number | undefined>(undefined);
  const lastPullAtRef = useRef(0);

  const triggerSlotPull = useCallback(() => {
    setPullingNonce((n) => n + 1);
    clearTimeout(pullTimerRef.current);
    pullTimerRef.current = window.setTimeout(() => {
      setPullingNonce(0);
    }, 3200);
  }, []);

  const handleLogoClick = (): void => {
    const now = Date.now();
    // 一轮完整拉霸动画（3.2s）之内严格防抖，防重复触发打断
    if (now - lastPullAtRef.current < 3200 || connWorking) return;
    lastPullAtRef.current = now;
    haptics.impact('medium');
    triggerSlotPull();
  };

  useEffect(() => {
    return () => {
      clearTimeout(pullTimerRef.current);
    };
  }, []);

  const handleHomeScroll = (e: React.UIEvent<HTMLDivElement>): void => {
    const el = e.currentTarget;
    homeSavedScroll = el.scrollTop;
    const scrolled = el.scrollTop > 2;
    if (scrolled !== hasScrolledTop) {
      setHasScrolledTop(scrolled);
    }
    if (useRemoteStore.getState().activeSwipeId) {
      useRemoteStore.getState().setActiveSwipeId(null);
    }
  };

  useLayoutEffect(() => {
    if (restoredRef.current || !sessionsLoaded) return;
    const el = listRef.current;
    if (!el) return;
    restoredRef.current = true;
    if (homeSavedScroll) {
      el.scrollTop = homeSavedScroll;
      setHasScrolledTop(homeSavedScroll > 2);
    }
  }, [sessionsLoaded]);
  /** 默认选中排序首位可用引擎（同桌面 engineOrder 首个 available）。 */
  const adoptEngines = (list: EngineInfo[]): void => {
    setEngines(list);
    setEngineId((cur) => (cur && list.some((e) => e.id === cur && e.available) ? cur : (list.find((e) => e.available)?.id ?? '')));
  };

  /** 拉引擎/项目/工作区列表。缓存新鲜 → 同步采用、零 RPC 直接返回；
   *  过期/缺失才发请求 —— 已有旧数据时静默刷新（不白转圈），弹层先显旧值、
   *  新值到了无缝替换。挂载预取与 FAB 打开共用本入口。 */
  const loadCreateData = useCallback((): void => {
    if (createCacheFresh() && createCache.engines) {
      adoptEngines(createCache.engines);
      setProjects(createCache.projects ?? []);
      setWorkspaces(createCache.workspaces ?? []);
      return;
    }
    // 有任何旧数据可显示 → 静默刷新；完全空白才出 loading 占位。
    const silent = !!(createCache.engines?.length || createCache.projects?.length);
    if (!silent) setEnginesLoading(true);
    void client
      .call<EngineInfo[]>('engine.listAvailable', {})
      .then((list) => {
        if (!Array.isArray(list)) return;
        createCache.engines = list;
        createCache.at = Date.now();
        adoptEngines(list);
      })
      .catch(() => undefined)
      .finally(() => setEnginesLoading(false));
    void client
      .call<RemoteProjectEntry[]>('project.list', {})
      .then((list) => {
        if (!Array.isArray(list)) return;
        createCache.projects = list;
        setProjects(list);
      })
      .catch(() => undefined);
    const wsSeq = ++workspaceListSeqRef.current;
    void client
      .call<RemoteWorkspaceEntry[]>('workspace.list', {})
      .then((list) => {
        // 创建工作区或更新的请求已发出 → 本响应是旧快照，不能覆盖新列表。
        if (wsSeq !== workspaceListSeqRef.current || !Array.isArray(list)) return;
        createCache.workspaces = list;
        setWorkspaces(list);
      })
      .catch(() => undefined);
  }, [workspaceListSeqRef]);

  useEffect(() => {
    loadCreateData();
  }, [loadCreateData]);

  const openCreate = (): void => {
    haptics.impact('light');
    loadCreateData(); // 缓存新鲜零开销；过期静默刷新（旧值先显示）
    setTrustAsk(null);
    setShowWsCreate(false);
    setShowBrowser(false);
    setShowCreate(true);
  };
  const openWsCreate = (): void => {
    if (!engineId || creating) return;
    haptics.impact('light');
    setShowWsCreate(true);
  };
  const toggleSearch = (): void => {
    haptics.impact('light');
    setSearchOpen((prev) => !prev);
    if (!searchOpen) setSortOpen(false);
  };
  const toggleSort = (): void => {
    haptics.impact('light');
    const opening = !sortOpen;
    setSortOpen(opening);
    if (opening) setSearchOpen(false);
  };
  const createSession = async (
    opts: { cwd?: string; workspaceId?: string; worktree?: boolean },
    targetLabel?: string,
  ): Promise<boolean> => {
    if (!engineId || creating) return false;
    const kind: 'chat' | 'project' | 'workspace' = opts.workspaceId ? 'workspace' : opts.cwd ? 'project' : 'chat';
    const id = opts.workspaceId || opts.cwd;
    const name = targetLabel || (opts.cwd ? opts.cwd.split(/[\\/]/).filter(Boolean).pop() : undefined);
    setCreatingTarget({ kind, id, name });
    try {
      const r = await client.call<SessionCreateResult>('session.create', { engineId, ...opts }, 60_000);
      // 新桌面直接回传 SessionSummary：先插入本地列表再跳转，SessionPage 首帧即可
      // 渲染并发送消息，不等 session.list 的第二个往返。旧桌面缺 session 字段时，
      // 后台 refreshSessions 仍会尽快补齐（短暂显示「正在同步会话」属兼容降级）。
      if (r.session) useRemoteStore.getState().upsertSession(r.session);
      void refreshSessions(); // 后台对账：拉全量列表/摘要，不阻塞跳转
      setShowCreate(false);
      setShowWsCreate(false);
      setShowBrowser(false);
      setTrustAsk(null);
      setNonGitConfirm(null);
      haptics.notification('success');
      location.hash = `#session/${r.sessionId}`;
      return true;
    } catch (err) {
      if (err instanceof RpcError) {
        // 未信任目录：桌面在 error.data 里带回 engine/cwd → 就地确认后重试。
        const data = err.data;
        if (err.code === 4030 && data && typeof data === 'object' && 'cwd' in data && typeof data.cwd === 'string') {
          const engine = 'engine' in data && typeof data.engine === 'string' ? data.engine : engineId;
          setTrustAsk({ engine, cwd: data.cwd, opts, targetLabel: name });
        } else if (err.code === -32602) showToast('参数无效（工作区可能已被删除）');
        else if (opts.worktree && (err.message.includes('NOT_GIT') || err.message.includes('not a git repository'))) {
          setNonGitConfirm({
            cwd: opts.cwd,
            workspaceId: opts.workspaceId,
            label: targetLabel || opts.cwd?.split(/[\\/]/).filter(Boolean).pop() || '当前目录',
          });
        }
        // worktree 类型化错误（WORKTREE_* 前缀）；旧桌面内部错误码被掩码为
        // -32603 internal_error，此时仅凭本次请求带 worktree 归因到隔离创建失败。
        else if (err.message.startsWith('WORKTREE_') || (opts.worktree && err.code === -32603)) showToast(t('worktreeCreateFailed'));
        else showToast('新建失败（引擎可能未安装）');
      } else {
        showToast('新建失败（连接可能已断开）');
      }
      return false;
    } finally {
      setCreatingTarget(null);
    }
  };

  /** Workspace 卡创建成功：同步本地缓存与新建抽屉列表，直接发起会话创建。 */
  const handleWorkspaceCreated = async (workspace: RemoteWorkspaceEntry, reused: boolean): Promise<void> => {
    workspaceListSeqRef.current += 1; // 使创建前发出的 workspace.list 旧响应作废
    setWorkspaces((prev) => {
      const next = [workspace, ...prev.filter((w) => w.id !== workspace.id)];
      createCache.workspaces = next;
      return next;
    });
    const ok = await createSession({ cwd: '', workspaceId: workspace.id, worktree: worktreeOn }, workspace.name);
    if (!ok) {
      setShowWsCreate(false);
    }
  };

  /** trustAsk 确认：写信任记录（trust.confirm）→ 原参数重试创建。 */
  const confirmTrustCreate = async (): Promise<void> => {
    if (!trustAsk) return;
    setCreatingTarget({ kind: 'project', id: trustAsk.cwd, name: trustAsk.targetLabel });
    try {
      await client.call('trust.confirm', { engine: trustAsk.engine, cwd: trustAsk.cwd }, 30_000);
      const { opts, targetLabel } = trustAsk;
      setTrustAsk(null);
      await createSession(opts, targetLabel);
    } catch {
      showToast('信任确认失败，请重试');
      setCreatingTarget(null);
    }
  };

  // 聚焦时重拉（定时任务编辑等不做实时推送，聚焦刷新兜底）。回前台一并重拉
  // 待合流快照 —— 会话可能刚在桌面侧跑完回合产出新提交/改动，分支图标高亮
  // 需要最新状态。仅挂载期 fetch 不在此处（effect ③ 已覆盖，且本 effect 随
  // refreshAll 身份变化重跑，直接 fetch 会跟着 state 抖动连发）。
  useEffect(() => {
    void refreshAll();
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') {
        void refreshAll();
        fetchPendingMerge();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [refreshAll, fetchPendingMerge]);

  // 赛马状态轮询：race.updated 推送之外的首页兜底（角色回合期间无逐条事件推送，
  // 宿主会话卡片要靠 races 投影表达「赛马进行中/待决策」）。
  useEffect(() => {
    void refreshRaces();
    const timer = window.setInterval(() => void refreshRaces(), 5000);
    return () => window.clearInterval(timer);
  }, [refreshRaces]);

  const visible = useMemo(() => sortSessions(sessions, sortKey, dispatching), [sessions, sortKey, dispatching]);
  // 「仅看待合流」：只留有待合流（merging / ahead>0 / dirty 未提交改动）的
  // worktree 会话；快照缺失（null）/会话无条目一律滤掉（视为无待合流）。
  const filtered = useMemo(
    () =>
      pendingOnly
        ? visible.filter((s) => {
            const p = s.worktreeBranch ? pendingMerge?.[s.id] : undefined;
            return !!p && (p.merging || p.ahead > 0 || p.dirty === true);
          })
        : visible,
    [visible, pendingOnly, pendingMerge],
  );
  // 置顶对话独立成首页顶部区块，不参与项目/聊天分组。
  const pinnedSessions = useMemo(() => filtered.filter((s) => s.pinned), [filtered]);
  const regularSessions = useMemo(() => filtered.filter((s) => !s.pinned), [filtered]);
  const groups = useMemo(() => (groupByProject ? groupSessions(regularSessions, sortKey, isZh ? '聊天' : 'Chats') : []), [regularSessions, groupByProject, sortKey, isZh]);
    // 非默认排序、切到平铺或开启「仅看待合流」视为“筛选已生效”，筛选图标高亮。
    const filterActive = sortKey !== 'updatedAt' || !groupByProject || pendingOnly;


  const [manualRefreshing, setManualRefreshing] = useState(false);
  /** 手动刷新：loading 持续到对账真实成功/失败才结束 —— 断线时先强制重连并
   *  等连接就绪（上限 15s）再拉数据，杜绝「只转一下就停」的假刷新。 */
  const handleManualRefresh = async (): Promise<void> => {
    if (manualRefreshing) return;
    haptics.impact('light');
    setManualRefreshing(true);
    triggerSlotPull();
    try {
      if (connState !== 'ready') {
        client.forceReconnect();
        const ready = await client.waitReady(15_000);
        if (!ready) throw new Error('connect timeout');
      }
      // mobile lib 止步 ES2022、无 Promise.withResolvers —— 经典 new Promise 写法，勿升级回去。
      const minSpin = new Promise<void>((resolve) => setTimeout(resolve, 600));
      const [listRes] = await Promise.allSettled([
        refreshAll(),
        client.pingOnce().catch(() => undefined),
      ]);
      fetchPendingMerge(); // 手动刷新联动待合流快照（分支图标高亮保新鲜）
      void loadCreateData();
      await minSpin;
      const ok = listRes.status === 'fulfilled' && listRes.value === true;
      if (ok) {
        haptics.notification('success');
      } else {
        haptics.notification('error');
        showToast(t('failed'));
      }
    } catch {
      haptics.notification('error');
      showToast(t('failed'));
    } finally {
      setManualRefreshing(false);
    }
  };

  return (
    <div className="flex h-full flex-col">
      {/* 顶部 Header：大标题行 + Tab 条（20px 高通透毛玻璃 + 不画底部分隔线） */}
      <div
        className="shrink-0 select-none"
        style={{
          background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
          backdropFilter: 'blur(20px)',
          WebkitBackdropFilter: 'blur(20px)',
        }}
      >
        <div className="flex items-center justify-between px-4 py-2.5">
          <button
            type="button"
            onClick={handleLogoClick}
            className="flex items-center gap-2 select-none text-left transition active:scale-95 cursor-pointer"
            style={{ color: 'var(--ink)' }}
            aria-label="CyberSlots"
          >
            {connWorking || pullingNonce > 0 ? (
              <BrandHero key={`hero-${pullingNonce}`} size={36} className="shrink-0 self-center" />
            ) : (
              <BrandMark key="mark" size={36} className="shrink-0 self-center" style={{ color: 'var(--accent)' }} />
            )}
            <span className="text-[21px] font-semibold leading-[30px]">CyberSlots</span>
          </button>

          {/* 右上角刷新按钮：点击主动同步对账并联动拉霸动效 */}
          <button
            onClick={() => void handleManualRefresh()}
            disabled={manualRefreshing}
            aria-label={t('refresh')}
            title={t('refresh')}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink disabled:pointer-events-none"
          >
            {manualRefreshing ? (
              <BrandSpinner size={13} color="var(--accent)" />
            ) : (
              <RefreshCw size={14} className="transition-transform duration-200" />
            )}
          </button>
        </div>
      </div>
{/* 内容区：key=tab 重挂播 view-enter（轻微上浮淡入）；手动切 tab 滚动位置
    随分区重置，但离开首页再回来会恢复离开前的 tab 与滚动位置 */}
      <div
        ref={listRef}
        onScroll={handleHomeScroll}
        className={`view-enter scrollbar-stable min-h-0 flex-1 space-y-2.5 overflow-y-auto pl-4 pr-3 py-2.5 pb-32 [scrollbar-gutter:stable] ${!sessionsLoaded ? 'flex min-h-full flex-col items-center justify-center' : ''}`}
        style={{
          scrollbarGutter: 'stable',
          WebkitMaskImage: hasScrolledTop
            ? 'linear-gradient(to bottom, transparent 0px, #000 36px, #000 calc(100% - 36px), transparent 100%)'
            : 'linear-gradient(to bottom, #000 calc(100% - 36px), transparent 100%)',
          maskImage: hasScrolledTop
            ? 'linear-gradient(to bottom, transparent 0px, #000 36px, #000 calc(100% - 36px), transparent 100%)'
            : 'linear-gradient(to bottom, #000 calc(100% - 36px), transparent 100%)',
        }}
      >
        {!sessionsLoaded ? (
            /* 连接建立中/列表未同步：品牌拉霸动效占位 —— 不能误报「暂无会话」 */
            <div className="flex flex-col items-center justify-center gap-3">
              <div className="hero-in">
                <BrandHero size={56} />
              </div>
              <span className="hero-in text-[12px]" style={{ color: 'var(--ink-faint)', animationDelay: '120ms' }}>
                {connState === 'ready' ? '正在同步会话…' : '正在连接桌面…'}
              </span>
            </div>
          ) : filtered.length === 0 && approvals.length === 0 && !activeHomeRace ? (
            <Empty text={t('noSessions')} />
          ) : (
            <>
              {/* 活跃/待处理赛马专属条：仅在有活跃/中断赛马时浮现，点击直达赛马大厅 */}
              {activeHomeRace && (() => {
                const raceBusy =
                  activeHomeRace.stage !== 'done' &&
                  !activeHomeRace.interrupted &&
                  !activeHomeRace.error &&
                  !activeHomeRace.awaitingDecision &&
                  !activeHomeRace.awaitingFinalize;
                const stageLabel =
                  activeHomeRace.error || (activeHomeRace.stage === 'done' && !activeHomeRace.delivered)
                    ? t('raceHomeStripError')
                    : activeHomeRace.interrupted
                      ? t('racePillStopped')
                      : activeHomeRace.awaitingDecision || activeHomeRace.awaitingFinalize
                        ? t('raceStageJudging')
                        : activeHomeRace.stage === 'planning'
                          ? activeHomeRace.roles?.racerC
                            ? t('raceStagePlanningThree')
                            : t('raceStagePlanning')
                          : activeHomeRace.stage === 'building' && activeHomeRace.repairRound
                            ? t('raceStageRepairing')
                            : t(STAGE_KEYS[activeHomeRace.stage] ?? 'raceStagePlanning');

                return (
                  <button
                    type="button"
                    onClick={() => {
                      haptics.impact('light');
                      location.hash = `#race/${activeHomeRace.id}`;
                    }}
                    className="flex w-full items-center justify-between gap-2.5 overflow-hidden rounded-[18px] p-2.5 text-left transition active:scale-[0.98] active:bg-bg-hover"
                    style={{
                      background: 'color-mix(in srgb, var(--accent) 10%, var(--bg-panel))',
                      border: '1px solid color-mix(in srgb, var(--accent) 30%, transparent)',
                    }}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      {/* 赛马图标圆片：执行态外圈行星引力星轨公转绕转 */}
                      <span
                        className={`relative flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-all duration-300 ${
                          raceBusy ? 'ring-1 ring-accent/35 shadow-sm' : ''
                        }`}
                        style={{ background: 'color-mix(in srgb, var(--accent) 16%, var(--bg-panel))' }}
                        aria-hidden
                      >
                        <span className="text-[14px] leading-none select-none">🏇</span>
                        {raceBusy ? (
                          <div className="pointer-events-none absolute -inset-1 flex items-center justify-center">
                            <svg width="36" height="36" viewBox="0 0 36 36" fill="none" className="overflow-visible">
                              {/* 淡淡的金色引力星轨 */}
                              <circle
                                cx="18"
                                cy="18"
                                r="15.5"
                                stroke="var(--accent)"
                                strokeWidth="0.8"
                                strokeDasharray="1.5 2.5"
                                opacity="0.35"
                              />
                              {/* 顺时针公转星芒群 */}
                              <g className="engine-orbit-ring" style={{ transformOrigin: '18px 18px' }}>
                                {/* 主星芒 (12点) */}
                                <path
                                  className="brand-sparkle"
                                  style={{ animationDelay: '0s' }}
                                  d={orbitStarPath(18, 2.5, 3.0)}
                                  fill="var(--brand-star, #cea54b)"
                                />
                                {/* 次星芒 (4点) */}
                                <path
                                  className="brand-sparkle"
                                  style={{ animationDelay: '-0.8s' }}
                                  d={orbitStarPath(29.69, 24.75, 2.3)}
                                  fill="var(--brand-star, #cea54b)"
                                />
                                {/* 伴星芒 (8点) */}
                                <path
                                  className="brand-sparkle"
                                  style={{ animationDelay: '-0.4s' }}
                                  d={orbitStarPath(6.31, 24.75, 1.9)}
                                  fill="var(--brand-star, #cea54b)"
                                />
                              </g>
                            </svg>
                          </div>
                        ) : activeHomeRace.error || (activeHomeRace.stage === 'done' && !activeHomeRace.delivered) ? (
                          <span className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-err ring-1.5 ring-bg-panel" />
                        ) : activeHomeRace.interrupted ? (
                          <span className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-warn ring-1.5 ring-bg-panel" />
                        ) : activeHomeRace.awaitingDecision || activeHomeRace.awaitingFinalize ? (
                          <span className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-accent ring-1.5 ring-bg-panel animate-pulse" />
                        ) : null}
                      </span>

                      {/* 赛马任务标题：居中独占主要横向视口 */}
                      <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-ink">
                        {activeHomeRace.prompt}
                      </span>
                    </div>

                    {/* 右侧环节名：精炼呈现当前环节并保留直达箭头 */}
                    <span className="flex shrink-0 items-center gap-0.5 text-[11.5px] font-semibold text-accent">
                      <span>{stageLabel}</span>
                      <ArrowUpRight size={12} className="opacity-75" />
                    </span>
                  </button>
                );
              })()}
              {/* 待审批动态提醒卡片：有待审批或待提问时在会话列表最顶部自然浮现 */}
              {approvals.length > 0 && (
                <div
                  className="overflow-hidden rounded-[18px] p-2.5 transition-all duration-200"
                  style={{
                    background: 'color-mix(in srgb, var(--accent) 10%, var(--bg-panel))',
                    border: '1px solid color-mix(in srgb, var(--accent) 32%, transparent)',
                  }}
                >
                  <div className="flex items-center justify-between gap-2 px-1">
                    <span className="flex items-center gap-1.5 text-[12.5px] font-semibold text-accent">
                      <CircleHelp size={15} className="shrink-0 animate-pulse text-warn" />
                      <span>
                        {isZh
                          ? `${approvals.length} 个操作等待授权审批`
                          : `${approvals.length} approval${approvals.length > 1 ? 's' : ''} pending`}
                      </span>
                    </span>
                    <span className="text-[11px] text-ink-faint">
                      {isZh ? '点击处理' : 'Tap to review'}
                    </span>
                  </div>
                  <div className="mt-2 space-y-1">
                    {approvals.slice(0, 3).map((a) => {
                      const sess = sessions.find((s) => s.id === a.sessionId);
                      return (
                        <button
                          key={`${a.sessionId}/${a.requestId}`}
                          type="button"
                          onClick={() => {
                            haptics.impact('light');
                            location.hash = `#session/${a.sessionId}`;
                          }}
                          className="flex w-full items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-[12px] transition active:scale-[0.98] active:bg-bg-hover"
                          style={{
                            background: 'color-mix(in srgb, var(--bg-panel) 75%, transparent)',
                            color: 'var(--ink)',
                          }}
                        >
                          <span className="min-w-0 flex-1 truncate font-medium">
                            {sess?.title || a.title || '待审批操作'}
                          </span>
                          <span className="shrink-0 font-mono text-[10px] text-ink-faint">
                            {a.isQuestion ? (isZh ? '向你提问' : 'Question') : (isZh ? '等待授权' : 'Approval')}
                          </span>
                        </button>
                      );
                    })}
                    {approvals.length > 3 && (
                      <div className="pt-0.5 text-center text-[10.5px] text-ink-faint">
                        {isZh ? `还有 ${approvals.length - 3} 项待审批` : `+${approvals.length - 3} more`}
                      </div>
                    )}
                  </div>
                </div>
              )}

            {groupByProject ? (
              <div className="space-y-3">
              {pinnedSessions.length > 0 && (
                <PinnedGroup
                  sessions={pinnedSessions}
                  allSessions={sessions}
                  collapsed={Boolean(collapsedGroups[PINNED_GROUP_KEY])}
                  onToggle={() => toggleGroup(PINNED_GROUP_KEY)}
                  collapsedBranches={collapsedBranches}
                  onToggleBranch={toggleBranch}
                  label={t('pinnedChats')}
                />
              )}
              {groups.map((g) => (
                <div key={g.key} className="overflow-hidden rounded-[20px]">
                  <button
                    onClick={() => toggleGroup(g.key)}
                    title={g.key || '聊天'}
                    className="flex w-full items-center gap-2 rounded-[20px] px-2.5 py-2 text-left"
                    style={{ background: 'var(--bg-hover)', color: 'var(--ink-soft)' }}
                  >
                    {g.key ? <Ic name="folder" size={14} /> : <MessageSquare size={14} className="shrink-0 self-center" />}
                    <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium" style={{ color: 'var(--ink)' }}>
                      {g.label}
                    </span>
                    <span className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px]" style={{ background: 'var(--bg-active)', color: 'var(--ink-faint)' }}>
                      {g.sessions.length}
                    </span>
                    <span
                      className="shrink-0 transition-transform duration-200"
                      style={{ transform: collapsedGroups[g.key] ? 'rotate(0deg)' : 'rotate(90deg)' }}
                    >
                      <Ic name="chevR" size={13} />
                    </span>
                  </button>
                  <CollapsibleGroup open={!collapsedGroups[g.key]}>
                    <div className="mt-1.5 space-y-2 pl-1">
                      <SessionListRows
                        sessions={g.sessions}
                        allSessions={sessions}
                        collapsedBranches={collapsedBranches}
                        onToggleBranch={toggleBranch}
                      />
                    </div>
                  </CollapsibleGroup>
                </div>
              ))}
            </div>
          ) : (
            <div className="space-y-2">
              <SessionListRows
                sessions={pinnedSessions.length > 0 ? [...pinnedSessions, ...regularSessions] : filtered}
                allSessions={sessions}
                collapsedBranches={collapsedBranches}
                onToggleBranch={toggleBranch}
              />
            </div>
          )}
        </>
      )}
      </div>

{/* 首页会话浮动中控坞：搜索 + 筛选 + ✦新建对话，一体式磨砂玻璃胶囊 */}
{fab.mounted && (
  <div
    className={`fixed bottom-[84px] right-4 z-30 flex items-center rounded-full p-1 transition-transform duration-150 ${fab.leaving ? 'fab-out' : 'fab-in'}`}
    style={{
      background: 'color-mix(in srgb, var(--bg-panel) 92%, transparent)',
      backdropFilter: 'blur(12px)',
      WebkitBackdropFilter: 'blur(12px)',
      border: '1px solid color-mix(in srgb, var(--line) 65%, transparent)',
      boxShadow: '0 8px 24px rgba(0, 0, 0, 0.16), 0 2px 6px rgba(0, 0, 0, 0.08)',
      pointerEvents: fab.leaving ? 'none' : undefined,
    }}
  >
    {/* 🔍 搜索按钮 */}
    <button
      onClick={toggleSearch}
      aria-label="搜索会话"
      aria-expanded={searchOpen}
      className="flex h-9 w-9 items-center justify-center rounded-full transition-transform active:scale-90"
      style={{
        background: searchOpen ? 'var(--accent-soft)' : 'transparent',
        color: searchOpen ? 'var(--accent)' : 'var(--ink-soft)',
        transition: 'background-color 150ms ease, color 150ms ease',
      }}
    >
      <Ic name="search" size={15} />
    </button>


    {/* 🎛️ 筛选/排序按钮 */}
    <button
      onClick={toggleSort}
      aria-label="排序与视图"
      aria-expanded={sortOpen}
      className="relative flex h-9 w-9 items-center justify-center rounded-full transition-transform active:scale-90"
      style={{
        background: sortOpen || filterActive ? 'var(--accent-soft)' : 'transparent',
        color: sortOpen || filterActive ? 'var(--accent)' : 'var(--ink-soft)',
        transition: 'background-color 150ms ease, color 150ms ease',
      }}
    >
      <Ic name="filter" size={15} />
      {filterActive && (
        <span
          className="absolute right-2 top-2 h-1.5 w-1.5 rounded-full ring-2 ring-[var(--bg-panel)]"
          style={{ background: 'var(--accent)' }}
        />
      )}
    </button>

    {/* 极细垂直分隔线 */}
    <div className="mx-1 h-4 w-[1px]" style={{ background: 'var(--line)' }} />

    {/* ✦ 新建对话按钮：金色高光圆钮 */}
    <button
      onClick={openCreate}
      aria-label="新建对话"
      className="flex h-9 w-9 items-center justify-center rounded-full text-white transition-transform active:scale-90"
      style={{
        background: 'var(--accent)',
        boxShadow: '0 2px 8px color-mix(in srgb, var(--accent) 36%, transparent)',
      }}
    >
      <svg width={18} height={18} viewBox="0 0 24 24" aria-hidden>
        <g transform="translate(12 12)">
          <path d={starPath(7)} fill="currentColor" />
        </g>
      </svg>
    </button>
  </div>
)}





      {/* 排序/筛选弹层：点击右侧筛选图标弹出，复用桌面 FilterMenu 的轻量交互 */}
      <Sheet open={sortOpen} onClose={() => setSortOpen(false)}>
        <div className="mb-2 flex items-center justify-between text-[13px] font-medium" style={{ color: 'var(--ink)' }}>
          <span>{t('sortAndView')}</span>
          <button
            type="button"
            onClick={() => setSortOpen(false)}
            aria-label={t('close')}
            className="flex h-6 w-6 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
          >
            <X size={15} />
          </button>
        </div>
        <div className="space-y-0.5">
          {SORT_OPTION_KEYS.map((opt) => {
            const active = opt.key === sortKey;
            return (
              <button
                key={opt.key}
                onClick={() => setSortKey(opt.key)}
                className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[12.5px] transition active:scale-[0.98]"
                style={{ background: active ? 'var(--accent-soft)' : 'transparent', color: active ? 'var(--accent)' : 'var(--ink)' }}
              >
                <span className="min-w-0 flex-1">{t(opt.msgKey)}</span>
                {active && <Ic name="check" size={14} />}
              </button>
            );
          })}
        </div>
        <div className="mb-1 mt-3 text-[10.5px] font-semibold uppercase tracking-wider" style={{ color: 'var(--ink-faint)' }}>
          视图
        </div>
        <div className="flex rounded-xl p-0.5" style={{ background: 'var(--bg-active)' }}>
          <button
            onClick={() => setGroupByProject(true)}
            aria-pressed={groupByProject}
            className="flex flex-1 items-center justify-center gap-1 rounded-lg px-2.5 py-1.5 text-[12px] font-medium"
            style={groupByProject ? { background: 'var(--bg-panel)', color: 'var(--ink)' } : { color: 'var(--ink-faint)' }}
          >
            <Ic name="folder" size={13} />
            按项目
          </button>
          <button
            onClick={() => setGroupByProject(false)}
            aria-pressed={!groupByProject}
            className="flex flex-1 items-center justify-center gap-1 rounded-lg px-2.5 py-1.5 text-[12px] font-medium"
            style={!groupByProject ? { background: 'var(--bg-panel)', color: 'var(--ink)' } : { color: 'var(--ink-faint)' }}
          >
            <Ic name="list" size={13} />
            平铺
          </button>
        </div>
        <div className="mb-1 mt-3 text-[10.5px] font-semibold uppercase tracking-wider" style={{ color: 'var(--ink-faint)' }}>
          {t('filterMerge')}
        </div>
        {/* 「仅看待合流」开关行：整行可点，勾选态与上方排序列表项同构（accent-soft 底 + accent 字 + 右侧对勾）。 */}
        <button
          type="button"
          onClick={() => setPendingOnly(!pendingOnly)}
          aria-pressed={pendingOnly}
          className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[12.5px] transition active:scale-[0.98]"
          style={{ background: pendingOnly ? 'var(--accent-soft)' : 'transparent', color: pendingOnly ? 'var(--accent)' : 'var(--ink)' }}
        >
          <span className="min-w-0 flex-1">{t('pendingMergeOnly')}</span>
          {pendingOnly && <Ic name="check" size={14} />}
        </button>
        <div className="mt-2 text-[10.5px] leading-4" style={{ color: 'var(--ink-faint)' }}>
          分组视图下，项目组按组内最新会话顺排；平铺视图按当前排序直接排列。
        </div>
      </Sheet>

      {/* 新建对话（同桌面 NewSessionView：引擎分段选择器 → Chat/Project/Workspace 卡 + 已有列表）——
          Sheet dock 贴底抽屉：遮罩淡入 + 整程滑入，关闭反向播放完才卸载 */}
      <Sheet open={showCreate} onClose={closeCreate} dock>
        <div className="flex items-center justify-between px-4 pb-2 pt-3 text-[13px] font-medium">
          <span>{t('newChat')}</span>
          <button
            type="button"
            onClick={closeCreate}
            aria-label={t('close')}
            className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
          >
            <X size={16} />
          </button>
        </div>
        {/* 引擎选择：桌面同款分段选择器（滑动高亮胶囊；未安装置灰可见不可选）。
            列表未到时占位提示（挂载已预取，正常点开即在），不再空壳突现。 */}
        <div className="px-4 pb-3">
          {engines.length === 0 ? (
            <div
              className="flex items-center justify-center gap-2 rounded-xl px-3 py-3 text-[12px]"
              style={{ border: '1px dashed var(--line)', color: 'var(--ink-faint)' }}
            >
              {enginesLoading && <BrandSpinner size={13} color="var(--accent)" />} 正在获取引擎…
            </div>
          ) : (
            <EnginePicker engines={engines} engineId={engineId} onSelect={setEngineId} />
          )}
        </div>
        {/* 隔离 worktree 常驻开关 */}
        <div className="px-4 pb-2">
          <WorktreeToggle
            checked={worktreeOn}
            onChange={handleWorktreeToggle}
            available={true}
          />
        </div>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 pb-5">
          {/* Chat / Project / Workspace 三卡（对齐桌面 NewSessionView） */}
          <div className="grid grid-cols-3 gap-2">
            <button
              disabled={!engineId || creating}
              onClick={() => void createSession({})}
              className="flex h-full flex-col items-center gap-1.5 rounded-2xl px-2 py-4 shadow-sm transition active:scale-[0.98]"
              style={{
                border: creatingTarget?.kind === 'chat'
                  ? '1px solid var(--accent)'
                  : '1px solid color-mix(in srgb, var(--line) 65%, transparent)',
                background: 'var(--bg-input)',
                opacity: !engineId ? 0.5 : (creating && creatingTarget?.kind !== 'chat' ? 0.6 : 1),
              }}
            >
              {creatingTarget?.kind === 'chat' ? (
                <BrandSpinner size={20} color="var(--accent)" />
              ) : (
                <svg width={20} height={20} viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />
                </svg>
              )}
              <span className="text-[13px] font-medium">Chat</span>
              <span className="text-center text-[10.5px] leading-4" style={{ color: 'var(--ink-faint)' }}>
                {creatingTarget?.kind === 'chat' ? '正在创建…' : '不绑定目录的普通聊天'}
              </span>
            </button>
            <button
              disabled={!engineId || creating}
              onClick={() => setShowBrowser(true)}
              className="flex h-full flex-col items-center gap-1.5 rounded-2xl px-2 py-4 shadow-sm"
              style={{ border: '1px solid color-mix(in srgb, var(--line) 65%, transparent)', background: 'var(--bg-input)', opacity: !engineId || creating ? 0.5 : 1 }}
            >
              <Ic name="folder" size={20} />
              <span className="text-[13px] font-medium">Project</span>
              <span className="text-center text-[10.5px] leading-4" style={{ color: 'var(--ink-faint)' }}>
                浏览并选择一个项目目录
              </span>
            </button>
            <button
              disabled={!engineId || creating}
              onClick={openWsCreate}
              className="flex h-full flex-col items-center gap-1.5 rounded-2xl px-2 py-4 shadow-sm"
              style={{ border: '1px solid color-mix(in srgb, var(--line) 65%, transparent)', background: 'var(--bg-input)', opacity: !engineId || creating ? 0.5 : 1 }}
            >
              <svg width={20} height={20} viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z" />
                <path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65" />
                <path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65" />
              </svg>
              <span className="text-[13px] font-medium">Workspace</span>
              <span className="text-center text-[10px] leading-4" style={{ color: 'var(--ink-faint)' }}>
                {t('workspaceCardHint')}
              </span>
            </button>
          </div>
          {/* 已有 Project（work 会话 cwd 去重，同桌面九宫格纯名块） */}
          <div>
            <div className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wider" style={{ color: 'var(--ink-faint)' }}>
              Projects
            </div>
            {projects.length === 0 ? (
              <div className="rounded-xl px-3 py-2 text-[11.5px]" style={{ border: '1px dashed var(--line)', color: 'var(--ink-faint)' }}>
                暂无项目 — 可用上方 Project 卡浏览电脑文件夹，或等桌面端打开过的项目出现在这里
              </div>
            ) : (
              <div className="grid grid-cols-3 gap-1.5">
                {projects.map((p) => {
                  const isThisCreating = creatingTarget?.kind === 'project' && creatingTarget.id === p.cwd;
                  return (
                    <button
                      key={p.cwd}
                      disabled={!engineId || creating}
                      onClick={() => void createSession({ cwd: p.cwd, worktree: worktreeOn }, p.name)}
                      title={p.cwd}
                      className="inline-flex items-center justify-center gap-1.5 truncate rounded-xl border px-3 py-1.5 text-[12px] font-medium transition active:scale-[0.98]"
                      style={{
                        borderColor: isThisCreating ? 'var(--accent)' : 'var(--line)',
                        background: isThisCreating ? 'color-mix(in srgb, var(--accent) 12%, var(--bg-input))' : 'var(--bg-input)',
                        color: isThisCreating ? 'var(--accent)' : 'var(--ink)',
                        opacity: !engineId ? 0.5 : (creating && !isThisCreating ? 0.5 : 1),
                      }}
                    >
                      {isThisCreating && <BrandSpinner size={12} color="var(--accent)" />}
                      <span className="truncate">{p.name}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* 已有 Workspace（多目录工作区，路径不外发只显示目录数） */}
          <div>
            <div className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wider" style={{ color: 'var(--ink-faint)' }}>
              Workspaces
            </div>
            {workspaces.length === 0 ? (
              <div className="rounded-xl px-3 py-2 text-[11.5px]" style={{ border: '1px dashed var(--line)', color: 'var(--ink-faint)' }}>
                {t('workspaceEmptyHint')}
              </div>
            ) : (
              <div className="space-y-1.5">
                {workspaces.map((w) => {
                  const isThisCreating = creatingTarget?.kind === 'workspace' && creatingTarget.id === w.id;
                  return (
                    <button
                      key={w.id}
                      disabled={!engineId || creating}
                      onClick={() => void createSession({ cwd: '', workspaceId: w.id, worktree: worktreeOn }, w.name)}
                      className="flex w-full items-center gap-2.5 rounded-xl border px-3 py-2 text-left transition active:scale-[0.98]"
                      style={{
                        borderColor: isThisCreating ? 'var(--accent)' : 'var(--line)',
                        background: isThisCreating ? 'color-mix(in srgb, var(--accent) 12%, var(--bg-input))' : 'var(--bg-input)',
                        opacity: !engineId ? 0.5 : (creating && !isThisCreating ? 0.5 : 1),
                      }}
                    >
                      <span className="shrink-0 self-center" style={{ color: 'var(--accent)' }}>
                        {isThisCreating ? <BrandSpinner size={14} color="var(--accent)" /> : <Ic name="folder" size={14} />}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium" style={{ color: isThisCreating ? 'var(--accent)' : 'var(--ink)' }}>
                        {w.name}
                      </span>
                      <span className="shrink-0 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
                        {isThisCreating ? '正在创建…' : `${w.folderCount} 目录`}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {trustAsk && (
            <div className="view-enter rounded-xl px-3 py-2.5" style={{ border: '1px solid var(--warn, #d97706)', background: 'var(--bg-input)' }}>
              <div className="text-[12px] font-medium">目录尚未受信任</div>
              <div className="mb-2 mt-0.5 break-all font-mono text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
                {trustAsk.cwd}
              </div>
              <div className="flex gap-2">
                <button
                  onClick={() => setTrustAsk(null)}
                  disabled={creating}
                  className="flex-1 rounded-lg py-1.5 text-[12px]"
                  style={{ border: '1px solid var(--line)' }}
                >
                  {t('cancel')}
                </button>
                <button
                  onClick={() => void confirmTrustCreate()}
                  disabled={creating}
                  className="flex flex-1 items-center justify-center gap-1.5 rounded-lg py-1.5 text-[12px] font-medium text-white transition active:scale-[0.98]"
                  style={{ background: 'var(--accent)', opacity: creating ? 0.85 : 1 }}
                >
                  {creating ? <BrandSpinner size={13} color="#fff" /> : t('confirm')}
                </button>
              </div>
            </div>
          )}
        </div>
        {/* 常驻吸底在途状态栏（Sticky Bottom Bar）：脱离滚动流，无论列表多长都恒定在视口内 */}
        {creating && (
          <div
            className="flex shrink-0 items-center justify-center gap-2 border-t px-4 py-2.5 text-[12.5px] font-medium"
            style={{
              borderColor: 'color-mix(in srgb, var(--line) 40%, transparent)',
              background: 'color-mix(in srgb, var(--bg-panel) 92%, transparent)',
              color: 'var(--ink-soft)',
              paddingBottom: 'max(10px, env(safe-area-inset-bottom, 0px))',
            }}
          >
            <BrandSpinner size={13} color="var(--accent)" />{' '}
            <span className="truncate">
              {worktreeOn
                ? (creatingTarget?.name ? `正在为「${creatingTarget.name}」准备隔离工作区…` : t('worktreePreparing'))
                : (creatingTarget?.name ? `正在创建「${creatingTarget.name}」…` : '正在创建…')}
            </span>
          </div>
        )}
      </Sheet>
      {/* 远程目录浏览器：选定目录直接发起创建 */}
      <FolderBrowser
        open={showBrowser}
        multi={false}
        onClose={() => setShowBrowser(false)}
        onPick={(cwd) => {
          setShowBrowser(false);
          void createSession({ cwd, worktree: worktreeOn }, baseName(cwd));
        }}
      />
      {/* Workspace 卡：新建多目录工作区 → workspace.create 成功后立即在其中开会话 */}
      <WorkspaceCreateSheet
        open={showWsCreate}
        worktreeOn={worktreeOn}
        onClose={() => setShowWsCreate(false)}
        onCreated={handleWorkspaceCreated}
      />
      {/* 全局搜索抽屉：无硬线通透设计 + 跨会话全文检索 + 会话聚合卡片 */}
      <SearchSheet
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        onSelectSession={(id, msgId) => {
          if (msgId) {
            useRemoteStore.getState().setSearchHighlight({
              sessionId: id,
              messageId: msgId,
              nonce: Date.now(),
            });
          }
          location.hash = `#session/${id}`;
        }}
      />
      {/* 非 Git 目录确认弹层：开启隔离但选了非 Git 仓库时触发 */}
      <ConfirmDialog
        open={!!nonGitConfirm}
        title={t('worktreeNotGitTitle')}
        message={t('worktreeNotGitDesc', { name: nonGitConfirm?.label ?? '' })}
        confirmLabel={t('worktreeStartNormal')}
        cancelLabel={t('cancel')}
        onConfirm={() => {
          if (nonGitConfirm) {
            const { cwd, workspaceId, label } = nonGitConfirm;
            setNonGitConfirm(null);
            void createSession({ cwd, workspaceId, worktree: false }, label);
          }
        }}
        onClose={() => setNonGitConfirm(null)}
      />
    </div>
  );
}

function Empty({ text }: { text: string }): JSX.Element {
  return (
    <div className="flex flex-col items-center gap-2 pt-16 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
      <BrandMark size={22} style={{ color: 'var(--ink-faint)' }} />
      {text}
    </div>
  );
}

/** 分组内容折叠容器：grid-rows 0fr↔1fr 高度过渡，关闭时保留离场动画后再卸载。 */
function CollapsibleGroup({ open, children }: { open: boolean; children: ReactNode }): JSX.Element | null {
  const [mounted, setMounted] = useState(open);
  useLayoutEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    const id = setTimeout(() => setMounted(false), 240);
    return () => clearTimeout(id);
  }, [open]);
  return (
    <div className={`collapsible ${open && mounted ? 'open' : ''}`}>
      <div>{mounted ? children : null}</div>
    </div>
  );
}


/** 引擎分段选择器（桌面 NewSessionView 同款）：复用 Segmented 通用分段器（size="md"，严格同心圆角）。 */
function EnginePicker({ engines, engineId, onSelect }: { engines: EngineInfo[]; engineId: string; onSelect: (id: string) => void }): JSX.Element {
  const availableEngines = useMemo(() => engines.filter((e) => e.available), [engines]);
  const options = useMemo(
    () =>
      availableEngines.map((e) => ({
        id: e.id,
        label: e.label,
        icon: <EngineIcon engine={e.id} size={14} />,
      })),
    [availableEngines],
  );
  return (
    <Segmented
      size="md"
      value={engineId}
      options={options}
      onChange={onSelect}
      className="w-full"
    />
  );
}
