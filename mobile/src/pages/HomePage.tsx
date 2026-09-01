/** HomePage — 五个 tab：会话 / 审批 / 通知 / 定时 / 用量（规格 §5.4）。
 *  头部：大标题（常驻显示品牌 logo + CyberSlots 名字，与文字齐高；连接建立中播拉霸动效）
 *  + 会话搜索（collapsible 展开）；连接态移至底部导航右下角（App.tsx）。
 *  新建对话入口 = 右下角金色 ✦ FAB（fab-in/out 进离场）；create 弹层走 Sheet 贴底抽屉动画，
 *  样式对齐桌面 NewSessionView（分段引擎选择器滑动胶囊 + Chat/Project/Workspace 卡 + Projects/Workspaces），
 *  引擎/项目列表挂载即预取，弹层打开不再空壳等列表突现。 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Pin, RefreshCw } from 'lucide-react';

import type { EngineInfo, RemoteProjectEntry, RemoteWorkspaceEntry, SessionCreateResult, SessionSummary } from '../rpc/protocol';
import { RpcError } from '../rpc/client';
import { client } from '../store/remoteStore';
import { useRemoteStore, type HomeTab } from '../store/remoteStore';
import { SessionCard } from '../components/SessionCard';
import { ApprovalCard } from '../components/ApprovalCard';
import { CronCard, NotificationCard } from '../components/NotificationCard';
import CronSheet from '../components/CronSheet';
import { BrandSpinner } from '../components/BrandSpinner';
import { EngineIcon } from '../components/EngineIcon';
import UsageStatsTab from '../components/UsageStatsTab';
import { FolderBrowser } from '../components/FolderBrowser';
import { WorkspaceCreateSheet } from '../components/WorkspaceCreateSheet';
import { Sheet } from '../components/Sheet';
import { starPath, BrandHero } from '../components/BrandHero';
import { BrandMark } from '../components/BrandMark';
import { Ic } from '../components/TurnParts';
import { useEnterLeave } from '../hooks/useEnterLeave';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useT, type MobileMsgKey } from '../i18n';
import { haptics } from '../services/haptics';

const TAB_KEYS: Array<{ id: HomeTab; key: MobileMsgKey }> = [
  { id: 'sessions', key: 'tabSessions' },
  { id: 'approvals', key: 'tabApprovals' },
  { id: 'notifications', key: 'tabNotifications' },
  { id: 'crons', key: 'tabCrons' },
  { id: 'usage', key: 'tabUsage' },
];
/** 会话列表排序键。updatedAt 为默认（与桌面侧栏一致）；标题/状态/未读为移动端常用快速整理。 */
type SessionSortKey = 'updatedAt' | 'updatedAtAsc' | 'title' | 'status' | 'unread';

const SORT_OPTION_KEYS: Array<{ key: SessionSortKey; msgKey: MobileMsgKey }> = [
  { key: 'updatedAt', msgKey: 'sortRecent' },
  { key: 'updatedAtAsc', msgKey: 'sortOldest' },
  { key: 'title', msgKey: 'sortTitle' },
  { key: 'status', msgKey: 'sortStatus' },
  { key: 'unread', msgKey: 'sortUnread' },
];

const SORT_STORAGE_KEY = 'cs.mobile.home.sort';
const GROUP_STORAGE_KEY = 'cs.mobile.home.groupByProject';
const COLLAPSED_STORAGE_KEY = 'cs.mobile.home.collapsedProjects';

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
const homeScrollByTab = new Map<HomeTab, number>();
let lastHomeTab: HomeTab = 'sessions';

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
    default:
      arr.sort((a, b) => b.updatedAt - a.updatedAt);
  }
  return arr;
}

function statusRank(s: SessionSummary, dispatching = false): number {
  if (dispatching || s.status === 'starting' || s.status === 'running') return 0;
  switch (s.status) {
    case 'awaiting':
      return 1;
    case 'error':
      return 2;
    default:
      return 3;
  }
}

interface SessionGroup {
  key: string;
  label: string;
  sessions: SessionSummary[];
}

/** 路径基名（与 SessionCard 同口径；Windows 反斜杠 / POSIX 斜杠通吃）。 */
function baseName(p: string): string {
  const norm = p.replace(/[\\/]+$/, '');
  const i = Math.max(norm.lastIndexOf('/'), norm.lastIndexOf('\\'));
  return i >= 0 ? norm.slice(i + 1) : norm;
}

/** 按项目（cwd）分组；纯聊天会话归入「聊天」组。组序由传入的已排序列表自然决定；
 *  标题排序时额外按项目名 A-Z 排组，避免组序看起来随机。 */
function groupSessions(sorted: SessionSummary[], sortKey: SessionSortKey): SessionGroup[] {
  const groups = new Map<string, SessionSummary[]>();
  for (const s of sorted) {
    const key = s.chatMode === 'work' && s.cwd ? s.cwd : '';
    const list = groups.get(key);
    if (list) list.push(s);
    else groups.set(key, [s]);
  }
  const result = [...groups.entries()].map(([key, sessions]) => ({
    key,
    label: key ? baseName(key) : '聊天',
    sessions,
  }));
  if (sortKey === 'title') {
    result.sort((a, b) => a.label.localeCompare(b.label, 'zh') || b.sessions[0].updatedAt - a.sessions[0].updatedAt);
  }
  return result;
}

/** 首页置顶对话区块：置顶会话从项目/聊天分组中提出，始终显示在列表最上方。 */
function PinnedGroup({ sessions, label }: { sessions: SessionSummary[]; label: string }): JSX.Element {
  return (
    <div className="overflow-hidden rounded-xl">
      <div
        className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2"
        style={{ background: 'var(--bg-hover)', color: 'var(--ink-soft)' }}
      >
        <Pin size={14} style={{ color: 'var(--accent)' }} />
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium" style={{ color: 'var(--ink)' }}>
          {label}
        </span>
        <span className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px]" style={{ background: 'var(--bg-active)', color: 'var(--ink-faint)' }}>
          {sessions.length}
        </span>
      </div>
      <div className="mt-1.5 space-y-2 pl-1">
        {sessions.map((s) => (
          <SessionCard key={s.id} session={s} onOpen={() => (location.hash = `#session/${s.id}`)} />
        ))}
      </div>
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

export default function HomePage(): JSX.Element {
  const t = useT();
  const [tab, setTab] = useState<HomeTab>(() => lastHomeTab);
  const listRef = useRef<HTMLDivElement>(null);
  const restoredRef = useRef(false);
  const initialTabRef = useRef(tab);
  // Tab 滑动高亮胶囊：测量选中项位置，平滑过渡平移
  const tabRefs = useRef<Record<HomeTab, HTMLButtonElement | null>>({} as Record<HomeTab, HTMLButtonElement | null>);
  const [pill, setPill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const updatePill = (): void => {
      const el = tabRefs.current[tab];
      if (!el) return;
      setPill((prev) => {
        const next = { left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight };
        return prev && prev.left === next.left && prev.top === next.top && prev.width === next.width && prev.height === next.height
          ? prev
          : next;
      });
    };
    updatePill();
    window.addEventListener('resize', updatePill);
    return () => window.removeEventListener('resize', updatePill);
  }, [tab]);
  const sessions = useRemoteStore((s) => s.sessions);
  const dispatching = useRemoteStore((s) => s.dispatching);
  const approvals = useRemoteStore((s) => s.approvals);
  const notifications = useRemoteStore((s) => s.notifications);
  const crons = useRemoteStore((s) => s.crons);
  // 连接建立中（首连/重连）→ 品牌 logo 播拉霸动效；已连接/掉线 → 静态 mark
  const connState = useRemoteStore((s) => s.connState);
  const connWorking = connState === 'connecting' || connState === 'reconnecting';
  const sessionsLoaded = useRemoteStore((s) => s.sessionsLoaded);
  const refreshAll = useRemoteStore((s) => s.refreshAll);
  const refreshSessions = useRemoteStore((s) => s.refreshSessions);
  // 新建对话（同桌面 NewSessionView）：选引擎 → Chat / Project / Workspace，
  // 已有项目/工作区直接选，或经 fs.browse 浏览桌面任意文件夹选定。
  const [showCreate, setShowCreate] = useState(false);
  // 初值直接吃模块缓存：进页即有列表，不等 RPC。
  const [engines, setEngines] = useState<EngineInfo[]>(() => createCache.engines ?? []);
  const [enginesLoading, setEnginesLoading] = useState(false);
  const [projects, setProjects] = useState<RemoteProjectEntry[]>(() => createCache.projects ?? []);
  const [workspaces, setWorkspaces] = useState<RemoteWorkspaceEntry[]>(() => createCache.workspaces ?? []);
  const [engineId, setEngineId] = useState<string>('');
  const [creating, setCreating] = useState(false);
  const [showBrowser, setShowBrowser] = useState(false);
  const [showWsCreate, setShowWsCreate] = useState(false);
  /** workspace.list 请求代际：创建成功后 +1，使创建前发出的旧列表响应作废。 */
  const workspaceListSeqRef = useRef(0);
  // 定时任务管理弹层（全局查看/新建/编辑/删除；首页「新建定时任务」直接进新建态）
  const [showCron, setShowCron] = useState(false);
  const [cronInitialCreate, setCronInitialCreate] = useState(false);
  /** 4030 未信任目录：记录 engine/cwd 与原参数，确认后 trust.confirm 再重试。 */
  const [trustAsk, setTrustAsk] = useState<{ engine: string; cwd: string; opts: { cwd?: string; workspaceId?: string } } | null>(null);
  const showToast = useRemoteStore((s) => s.showToast);
  // 会话搜索（仅 sessions tab）：collapsible 展开输入，按标题过滤
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  // 首页会话整理：按项目分组 + 排序（默认与桌面侧栏一致：项目分组、最近更新）
  // 初始值从 localStorage 恢复，用户选择后写回，下次进入首页保持同一视图偏好。
  const [groupByProject, setGroupByProject] = useState<boolean>(readStoredGroup);
  const [sortKey, setSortKey] = useState<SessionSortKey>(readStoredSort);
  const [sortOpen, setSortOpen] = useState(false);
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

  const toggleGroup = (key: string): void => setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  const handleHomeScroll = (): void => {
    const el = listRef.current;
    if (el) homeScrollByTab.set(tab, el.scrollTop);
    if (useRemoteStore.getState().activeSwipeId) {
      useRemoteStore.getState().setActiveSwipeId(null);
    }
  };
  /** 关闭新建对话抽屉：内部可能还叠着 Workspace 创建抽屉，必须一起收起。 */
  const closeCreate = (): void => {
    setShowWsCreate(false);
    setShowBrowser(false);
    setTrustAsk(null);
    setShowCreate(false);
  };

  // ── 系统返回键拦截：首页任何弹层/抽屉/搜索打开时，back 只关弹层不离开首页 ──
  useBackIntercept(searchOpen, () => {
    setSearchOpen(false);
    setQuery('');
  }, { modal: 'home-search' });
  useBackIntercept(sortOpen, () => setSortOpen(false), { modal: 'home-sort' });
  useBackIntercept(showCreate, closeCreate, { modal: 'home-create' });
  useBackIntercept(showCron, () => setShowCron(false), { modal: 'home-cron' });
  useBackIntercept(showBrowser, () => setShowBrowser(false), { modal: 'home-browser' });
  useBackIntercept(!!trustAsk, () => setTrustAsk(null), { modal: 'home-trust' });

  // FAB 进/离场状态机：切到 sessions tab 弹性冒出，离开缩回淡出后再卸载
  const fab = useEnterLeave(tab === 'sessions', 200);
  // Tab 切换拉霸动效：每次切 tab 触发一次拉霸动效（拉杆下压→三星点亮），
  // 播完一轮完整仪式后自动恢复静态 Mark（连接中则恒常 Hero 循环）。
  const [pullingNonce, setPullingNonce] = useState(0);
  const pullTimerRef = useRef<number | undefined>(undefined);

  const triggerSlotPull = useCallback(() => {
    setPullingNonce((n) => n + 1);
    clearTimeout(pullTimerRef.current);
    pullTimerRef.current = window.setTimeout(() => {
      setPullingNonce(0);
    }, 3200);
  }, []);

  useEffect(() => {
    return () => {
      clearTimeout(pullTimerRef.current);
    };
  }, []);

  // 离开首页再回来时记住上次停留的 tab（配合下方滚动恢复）。
  useEffect(() => {
    lastHomeTab = tab;
  }, [tab]);

  // 恢复首页位置：只在本次挂载的初始 tab 上执行一次，避免覆盖手动切 tab
  // 时的「滚动位置随分区重置」语义。sessions 需要等列表同步完成再恢复。
  useLayoutEffect(() => {
    if (restoredRef.current || tab !== initialTabRef.current) return;
    if (tab === 'sessions' && !sessionsLoaded) return;
    const el = listRef.current;
    if (!el) return;
    restoredRef.current = true;
    const saved = homeScrollByTab.get(tab);
    if (saved) el.scrollTop = saved;
  }, [tab, sessionsLoaded]);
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
        createCache.engines = list;
        createCache.at = Date.now();
        adoptEngines(list);
      })
      .catch(() => undefined)
      .finally(() => setEnginesLoading(false));
    void client
      .call<RemoteProjectEntry[]>('project.list', {})
      .then((list) => {
        createCache.projects = list;
        setProjects(list);
      })
      .catch(() => undefined);
    const wsSeq = ++workspaceListSeqRef.current;
    void client
      .call<RemoteWorkspaceEntry[]>('workspace.list', {})
      .then((list) => {
        // 创建工作区或更新的请求已发出 → 本响应是旧快照，不能覆盖新列表。
        if (wsSeq !== workspaceListSeqRef.current) return;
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
  const switchTab = (id: HomeTab): void => {
    haptics.selection();
    if (id !== tab) {
      triggerSlotPull();
      lastHomeTab = id;
      // 手动切 tab 仍按原语义重置该分区滚动位置，避免把上次访问的旧位置带回来。
      homeScrollByTab.set(id, 0);
    }
    setTab(id);
    setSearchOpen(false);
    setSortOpen(false);
    setQuery('');
  };
  const toggleSearch = (): void => {
    haptics.impact('light');
    const opening = !searchOpen;
    setSearchOpen(opening);
    if (opening) setSortOpen(false);
    if (!opening) setQuery('');
    // 等展开动画走出高度再聚焦，避免键盘把还在 0fr 的输入框顶飞
    if (opening) setTimeout(() => searchRef.current?.focus(), 180);
  };
  const toggleSort = (): void => {
    haptics.impact('light');
    const opening = !sortOpen;
    setSortOpen(opening);
    if (opening) setSearchOpen(false);
  };
  const createSession = async (opts: { cwd?: string; workspaceId?: string }): Promise<void> => {
    if (!engineId || creating) return;
    setCreating(true);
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
      haptics.notification('success');
      location.hash = `#session/${r.sessionId}`;
    } catch (err) {
      if (err instanceof RpcError) {
        // 未信任目录：桌面在 error.data 里带回 engine/cwd → 就地确认后重试。
        const data = err.data;
        if (err.code === 4030 && data && typeof data === 'object' && 'cwd' in data && typeof data.cwd === 'string') {
          const engine = 'engine' in data && typeof data.engine === 'string' ? data.engine : engineId;
          setTrustAsk({ engine, cwd: data.cwd, opts });
        } else if (err.code === 4030) showToast('目录未受信任：请先在桌面端打开一次该项目');
        else if (err.code === -32602) showToast('参数无效（工作区可能已被删除）');
        else showToast('新建失败（引擎可能未安装）');
      } else {
        showToast('新建失败（连接可能已断开）');
      }
    } finally {
      setCreating(false);
    }
  };

  /** Workspace 卡创建成功：同步本地缓存与新建抽屉列表，然后立即在该工作区开会话。 */
  const handleWorkspaceCreated = (workspace: RemoteWorkspaceEntry, reused: boolean): void => {
    setShowWsCreate(false);
    workspaceListSeqRef.current += 1; // 使创建前发出的 workspace.list 旧响应作废
    setWorkspaces((prev) => {
      const next = prev.some((w) => w.id === workspace.id) ? prev : [...prev, workspace];
      createCache.workspaces = next;
      return next;
    });
    showToast(reused ? t('workspaceReused') : t('workspaceCreated'));
    void createSession({ workspaceId: workspace.id });
  };

  /** trustAsk 确认：写信任记录（trust.confirm）→ 原参数重试创建。 */
  const confirmTrustCreate = async (): Promise<void> => {
    if (!trustAsk) return;
    setCreating(true);
    try {
      await client.call('trust.confirm', { engine: trustAsk.engine, cwd: trustAsk.cwd }, 30_000);
      const { opts } = trustAsk;
      setTrustAsk(null);
      await createSession(opts);
    } catch {
      showToast('信任确认失败，请重试');
    } finally {
      setCreating(false);
    }
  };

  // 聚焦 / 切 tab 时重拉（定时任务编辑等不做实时推送，聚焦刷新兜底）。
  useEffect(() => {
    void refreshAll();
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') {
        if (tab === 'crons' || tab === 'sessions') void refreshAll();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [refreshAll]);

  useEffect(() => {
    if (tab === 'sessions') void refreshSessions();
  }, [tab, refreshSessions]);

  const visible = useMemo(() => sortSessions(sessions, sortKey, dispatching), [sessions, sortKey, dispatching]);
  const q = query.trim().toLowerCase();
  const filtered = useMemo(() => (q ? visible.filter((s) => s.title.toLowerCase().includes(q)) : visible), [visible, q]);
  // 置顶对话独立成首页顶部区块，不参与项目/聊天分组。
  const pinnedSessions = useMemo(() => filtered.filter((s) => s.pinned), [filtered]);
  const regularSessions = useMemo(() => filtered.filter((s) => !s.pinned), [filtered]);
  const groups = useMemo(() => (groupByProject ? groupSessions(regularSessions, sortKey) : []), [regularSessions, groupByProject, sortKey]);
    // 非默认排序或切到平铺视为“筛选已生效”，筛选图标高亮。
    const filterActive = sortKey !== 'updatedAt' || !groupByProject;


  const markAllRead = async (): Promise<void> => {
    await client.call('notification.markAllRead');
    await refreshAll();
  };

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
        <div className="flex items-center justify-between px-4 pb-0.5 pt-3">
          <div className="flex items-center gap-2" style={{ color: 'var(--ink)' }}>
            {connWorking || pullingNonce > 0 ? (
              <BrandHero key={`hero-${pullingNonce}`} size={36} className="shrink-0 self-center" />
            ) : (
              <BrandMark key="mark" size={36} className="shrink-0 self-center" style={{ color: 'var(--accent)' }} />
            )}
            <span className="text-[21px] font-semibold leading-[30px]">CyberSlots</span>
          </div>

          {/* 右上角刷新按钮：点击主动同步对账并联动拉霸动效 */}
          <button
            onClick={() => void handleManualRefresh()}
            disabled={manualRefreshing}
            aria-label={t('refresh')}
            title={t('refresh')}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink disabled:pointer-events-none"
            style={{
              background: 'color-mix(in srgb, var(--bg-panel) 75%, transparent)',
              border: '1px solid color-mix(in srgb, var(--line) 50%, transparent)',
            }}
          >
            {manualRefreshing ? (
              <BrandSpinner size={13} />
            ) : (
              <RefreshCw size={14} className="transition-transform duration-200" />
            )}
          </button>
        </div>

        {/* Tab 栏：内嵌分段式底槽（Segmented Track） + 滑动高亮胶囊动效 */}
        <div className="px-4 pb-2 pt-1.5">
          <div
            className="relative flex items-center gap-0.5 rounded-xl p-1"
            style={{
              background: 'color-mix(in srgb, var(--bg-panel) 82%, var(--bg))',
              border: '1px solid color-mix(in srgb, var(--line) 55%, transparent)',
            }}
          >
            {/* 滑动高亮胶囊：跟随选中项平移，替代逐按钮背景的瞬移切换 */}
            {pill && (
              <div
                className="pointer-events-none absolute rounded-lg transition-all duration-200 ease-out"
                style={{
                  left: pill.left,
                  top: pill.top,
                  width: pill.width,
                  height: pill.height,
                  background: 'var(--bg-active)',
                  boxShadow: '0 1px 3px rgba(0, 0, 0, 0.16)',
                }}
              />
            )}

            {TAB_KEYS.map((tb) => {
              const active = tab === tb.id;
              const label = t(tb.key);
              return (
                <button
                  key={tb.id}
                  ref={(el) => {
                    tabRefs.current[tb.id] = el;
                  }}
                  onClick={() => switchTab(tb.id)}
                  className="relative z-10 flex flex-1 items-center justify-center gap-0.5 rounded-lg py-1.5 text-[12px] font-medium tracking-tight transition-colors duration-150 active:scale-[0.97]"
                  style={{
                    background: 'transparent',
                    color: active ? 'var(--ink)' : 'var(--ink-faint)',
                  }}
                >
                  <span className="truncate">{label}</span>
                  {tb.id === 'approvals' && approvals.length > 0 && (
                    <span className="rounded-full px-1.5 py-0.2 text-[10px] font-semibold text-white" style={{ background: 'var(--err)' }}>
                      {approvals.length}
                    </span>
                  )}
                  {tb.id === 'notifications' && notifications.some((n) => !n.read) && (
                    <span className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: 'var(--accent)' }} />
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* 搜索展开区：只在会话 tab 内展开，优雅通栏输入框 + 清空/取消 + 平滑高度动画 */}
        {tab === 'sessions' && (
          <div className={`collapsible ${searchOpen ? 'open' : ''}`}>
            <div>
              <div className="flex items-center gap-2 px-4 pb-2 pt-1">
                <div
                  className="flex flex-1 items-center gap-2 rounded-xl px-3 py-2"
                  style={{ border: '1px solid var(--line)', background: 'var(--bg-input)' }}
                >
                  <span style={{ color: 'var(--ink-faint)' }}>
                    <Ic name="search" size={14} />
                  </span>
                  <input
                    ref={searchRef}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={t('searchPlaceholder')}
                    className="min-w-0 flex-1 bg-transparent text-[13px] outline-none"
                    style={{ color: 'var(--ink)' }}
                  />
                  {query && (
                    <button
                      onClick={() => {
                        setQuery('');
                        searchRef.current?.focus();
                      }}
                      className="flex h-4 w-4 items-center justify-center rounded-full text-white active:scale-95"
                      style={{ background: 'var(--ink-faint)' }}
                      aria-label="清空"
                    >
                      <Ic name="x" size={10} />
                    </button>
                  )}
                </div>
                <button
                  onClick={() => {
                    setSearchOpen(false);
                    setQuery('');
                  }}
                  className="shrink-0 px-1 text-[13px] active:opacity-70"
                  style={{ color: 'var(--ink-soft)' }}
                >
                  {t('cancel')}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
{/* 内容区：key=tab 重挂播 view-enter（轻微上浮淡入）；手动切 tab 滚动位置
    随分区重置，但离开首页再回来会恢复离开前的 tab 与滚动位置 */}
      <div
        key={tab}
        ref={listRef}
        onScroll={handleHomeScroll}
        className={`view-enter min-h-0 flex-1 space-y-2 overflow-y-auto px-4 py-3 pb-32 ${tab === 'sessions' && !sessionsLoaded ? 'flex min-h-full flex-col items-center justify-center' : ''}`}
      >
        {tab === 'sessions' &&
          (!sessionsLoaded ? (
            /* 连接建立中/列表未同步：品牌拉霸动效占位 —— 不能误报「暂无会话」 */
            <div className="flex flex-col items-center justify-center gap-3">
              <div className="hero-in">
                <BrandHero size={56} />
              </div>
              <span className="hero-in text-[12px]" style={{ color: 'var(--ink-faint)', animationDelay: '120ms' }}>
                {connState === 'ready' ? '正在同步会话…' : '正在连接桌面…'}
              </span>
            </div>
          ) : filtered.length === 0 ? (
            <Empty text={q ? t('noSessionsFound') : t('noSessions')} />
          ) : groupByProject ? (
            <div className="space-y-3">
                {pinnedSessions.length > 0 && <PinnedGroup sessions={pinnedSessions} label={t('pinnedChats')} />}
              {groups.map((g) => (
                <div key={g.key} className="overflow-hidden rounded-xl">
                  <button
                    onClick={() => toggleGroup(g.key)}
                    title={g.key || '聊天'}
                    className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left"
                    style={{ background: 'var(--bg-hover)', color: 'var(--ink-soft)' }}
                  >
                    <Ic name="folder" size={14} />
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
                      {g.sessions.map((s) => (
                        <SessionCard key={s.id} session={s} onOpen={() => (location.hash = `#session/${s.id}`)} />
                      ))}
                    </div>
                  </CollapsibleGroup>
                </div>
              ))}
            </div>
          ) : (
            <>
              {pinnedSessions.map((s) => (
                <SessionCard key={s.id} session={s} onOpen={() => (location.hash = `#session/${s.id}`)} />
              ))}
              {regularSessions.map((s) => (
                <SessionCard key={s.id} session={s} onOpen={() => (location.hash = `#session/${s.id}`)} />
              ))}
            </>
          ))}

        {tab === 'approvals' &&
          (approvals.length === 0 ? (
            <Empty text={t('noApprovals')} />
          ) : (
            [...approvals]
              .sort((a, b) => a.createdAt - b.createdAt)
              .map((card) => (
                <ApprovalCard key={`${card.sessionId}/${card.requestId}`} card={card} onDone={() => undefined} />
              ))
          ))}

        {tab === 'notifications' && (
          <>
            {notifications.some((n) => n.read) && (
              <div className="flex justify-end">
                <button onClick={() => void markAllRead()} className="rounded-lg border border-line px-2 py-1 text-[11px] text-ink-soft hover:bg-bg-hover">
                  {t('markAsRead')}
                </button>
              </div>
            )}
            {notifications.length === 0 ? <Empty text={t('noNotifications')} /> : notifications.map((n) => <NotificationCard key={n.id} item={n} />)}
          </>
        )}

        {tab === 'crons' && (
          <>
            {crons.length === 0 ? <Empty text={t('noCrons')} /> : crons.map((t) => <CronCard key={t.id} task={t} />)}
            <div className="flex gap-2 pt-1">
              <button
                onClick={() => {
                  setCronInitialCreate(true);
                  setShowCron(true);
                }}
                className="flex flex-1 items-center justify-center gap-1 rounded-xl border border-dashed py-2.5 text-[12px]"
                style={{ borderColor: 'var(--line)', color: 'var(--ink-faint)' }}
              >
                ＋ {t('createCron')}
              </button>
              <button
                onClick={() => {
                  setCronInitialCreate(false);
                  setShowCron(true);
                }}
                className="flex-1 rounded-xl border py-2.5 text-[12px]"
                style={{ borderColor: 'var(--line)', color: 'var(--ink-soft)' }}
              >
                管理
              </button>
            </div>
          </>
        )}

        {tab === 'usage' && <UsageStatsTab />}
      </div>

{/* 首页会话浮动中控坞：搜索 + 筛选 + ✦新建对话，一体式磨砂玻璃胶囊 */}
{fab.mounted && (
  <div
    className={`fixed bottom-[84px] right-4 z-30 flex items-center rounded-full p-1 transition-transform duration-150 ${fab.leaving ? 'fab-out' : 'fab-in'}`}
    style={{
      background: 'color-mix(in srgb, var(--bg-panel) 92%, transparent)',
      backdropFilter: 'blur(12px)',
      WebkitBackdropFilter: 'blur(12px)',
      border: '1px solid var(--line)',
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
        <div className="mb-2 text-[13px] font-medium" style={{ color: 'var(--ink)' }}>
          {t('sortAndView')}
        </div>
        <div className="space-y-0.5">
          {SORT_OPTION_KEYS.map((opt) => {
            const active = opt.key === sortKey;
            return (
              <button
                key={opt.key}
                onClick={() => setSortKey(opt.key)}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-[12.5px]"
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
        <div className="mt-2 text-[10.5px] leading-4" style={{ color: 'var(--ink-faint)' }}>
          分组视图下，项目组按组内最新会话顺排；平铺视图按当前排序直接排列。
        </div>
      </Sheet>

      {/* 新建对话（同桌面 NewSessionView：引擎分段选择器 → Chat/Project/Workspace 卡 + 已有列表）——
          Sheet dock 贴底抽屉：遮罩淡入 + 整程滑入，关闭反向播放完才卸载 */}
      <Sheet open={showCreate} onClose={closeCreate} dock>
        <div className="px-4 pb-2 pt-3 text-[13px] font-medium">{t('newChat')}</div>
        {/* 引擎选择：桌面同款分段选择器（滑动高亮胶囊；未安装置灰可见不可选）。
            列表未到时占位提示（挂载已预取，正常点开即在），不再空壳突现。 */}
        <div className="px-4 pb-3">
          {engines.length === 0 ? (
            <div
              className="flex items-center justify-center gap-2 rounded-xl px-3 py-3 text-[12px]"
              style={{ border: '1px dashed var(--line)', color: 'var(--ink-faint)' }}
            >
              {enginesLoading && <BrandSpinner size={13} />} 正在获取引擎…
            </div>
          ) : (
            <EnginePicker engines={engines} engineId={engineId} onSelect={setEngineId} />
          )}
        </div>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 pb-5">
          {/* Chat / Project / Workspace 三卡（对齐桌面 NewSessionView） */}
          <div className="grid grid-cols-3 gap-2">
            <button
              disabled={!engineId || creating}
              onClick={() => void createSession({})}
              className="flex h-full flex-col items-center gap-1.5 rounded-xl px-2 py-4"
              style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', opacity: !engineId || creating ? 0.5 : 1 }}
            >
              <svg width={20} height={20} viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />
              </svg>
              <span className="text-[13px] font-medium">Chat</span>
              <span className="text-center text-[10.5px] leading-4" style={{ color: 'var(--ink-faint)' }}>
                不绑定目录的普通聊天
              </span>
            </button>
            <button
              disabled={!engineId || creating}
              onClick={() => setShowBrowser(true)}
              className="flex h-full flex-col items-center gap-1.5 rounded-xl px-2 py-4"
              style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', opacity: !engineId || creating ? 0.5 : 1 }}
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
              className="flex h-full flex-col items-center gap-1.5 rounded-xl px-2 py-4"
              style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', opacity: !engineId || creating ? 0.5 : 1 }}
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
                {projects.map((p) => (
                  <button
                    key={p.cwd}
                    disabled={!engineId || creating}
                    onClick={() => void createSession({ cwd: p.cwd })}
                    title={p.cwd}
                    className="truncate rounded-lg border px-3 py-1.5 text-[12px] font-medium"
                    style={{ borderColor: 'var(--line)', background: 'var(--bg-input)' }}
                  >
                    {p.name}
                  </button>
                ))}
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
                {workspaces.map((w) => (
                  <button
                    key={w.id}
                    disabled={!engineId || creating}
                    onClick={() => void createSession({ workspaceId: w.id })}
                    className="flex w-full items-center gap-2.5 rounded-lg border px-3 py-2 text-left"
                    style={{ borderColor: 'var(--line)', background: 'var(--bg-input)' }}
                  >
                    <span className="shrink-0 self-center" style={{ color: 'var(--accent)' }}>
                      <Ic name="folder" size={14} />
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium">{w.name}</span>
                    <span className="shrink-0 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
                      {w.folderCount} 目录
                    </span>
                  </button>
                ))}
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
                  className="flex-1 rounded-lg py-1.5 text-[12px] font-medium text-white"
                  style={{ background: 'var(--accent)', opacity: creating ? 0.5 : 1 }}
                >
                  {t('confirm')}
                </button>
              </div>
            </div>
          )}
          {creating && (
            <div className="flex items-center justify-center gap-2 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
              <BrandSpinner size={13} /> 正在创建…
            </div>
          )}
        </div>
      </Sheet>
      {/* 远程目录浏览器：选定目录 → 走既有 session.create（cwd）；open 驱动进离场动画 */}
      <FolderBrowser
        open={showBrowser}
        onClose={() => setShowBrowser(false)}
        onPick={(cwd) => {
          setShowBrowser(false);
          void createSession({ cwd });
        }}
      />
      {/* Workspace 卡：新建多目录工作区 → workspace.create 成功后立即在其中开会话 */}
      <WorkspaceCreateSheet
        open={showWsCreate}
        onClose={() => setShowWsCreate(false)}
        onCreated={handleWorkspaceCreated}
      />
      {/* 定时任务管理弹层：首页全局入口；新建态由按钮控制 */}
      <CronSheet
        open={showCron}
        onClose={() => setShowCron(false)}
        initialCreate={cronInitialCreate}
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


/** 引擎分段选择器（桌面 NewSessionView 同款）：容器内滑动高亮胶囊跟随选中项平移。
 *  独立组件 —— 随 Sheet 挂载时自身 useLayoutEffect 必跑一次，首开即有胶囊。 */
function EnginePicker({ engines, engineId, onSelect }: { engines: EngineInfo[]; engineId: string; onSelect: (id: string) => void }): JSX.Element {
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [pill, setPill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const el = refs.current[engineId];
    if (!el) return;
    setPill({ left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight });
  }, [engineId, engines]);
  return (
    <div className="relative flex flex-wrap gap-1 rounded-xl p-1" style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)' }}>
      {pill && (
        <div
          className="pointer-events-none absolute rounded-lg transition-all duration-300 ease-out"
          style={{ left: pill.left, top: pill.top, width: pill.width, height: pill.height, background: 'var(--bg)', boxShadow: '0 1px 4px rgba(0,0,0,.18)' }}
        />
      )}
      {engines.map((e) => {
        const selected = engineId === e.id;
        return (
          <button
            key={e.id}
            ref={(el) => {
              refs.current[e.id] = el;
            }}
            disabled={!e.available}
            onClick={() => onSelect(e.id)}
            className={`relative z-10 flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12.5px] transition ${e.available ? '' : 'cursor-not-allowed'}`}
            style={{
              color: e.available ? (selected ? 'var(--ink)' : 'var(--ink-soft)') : 'var(--ink-faint)',
              fontWeight: selected ? 500 : 400,
              opacity: e.available ? 1 : 0.4,
            }}
          >
            <EngineIcon engine={e.id} size={14} />
            <span className="whitespace-nowrap">{e.label}</span>
          </button>
        );
      })}
    </div>
  );
}
