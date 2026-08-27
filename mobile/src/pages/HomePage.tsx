/** HomePage — 五个 tab：会话 / 审批 / 通知 / 定时 / 用量（规格 §5.4）。
 *  头部：大标题（常驻显示品牌 logo + CyberSlots 名字，与文字齐高；连接建立中播拉霸动效）
 *  + 会话搜索（collapsible 展开）；连接态移至底部导航右下角（App.tsx）。
 *  新建对话入口 = 右下角金色 ✦ FAB（fab-in/out 进离场）；create 弹层走 Sheet 贴底抽屉动画，
 *  样式对齐桌面 NewSessionView（分段引擎选择器滑动胶囊 + Chat/Project 卡 + Projects/Workspaces），
 *  引擎/项目列表挂载即预取，弹层打开不再空壳等列表突现。 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';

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
import { Sheet } from '../components/Sheet';
import { starPath, BrandHero } from '../components/BrandHero';
import { BrandMark } from '../components/BrandMark';
import { Ic } from '../components/TurnParts';
import { useEnterLeave } from '../hooks/useEnterLeave';

const TABS: Array<{ id: HomeTab; label: string }> = [
  { id: 'sessions', label: '会话' },
  { id: 'approvals', label: '审批' },
  { id: 'notifications', label: '通知' },
  { id: 'crons', label: '定时' },
  { id: 'usage', label: '用量' },
];

/** 会话列表排序键。updatedAt 为默认（与桌面侧栏一致）；标题/状态/未读为移动端常用快速整理。 */
type SessionSortKey = 'updatedAt' | 'updatedAtAsc' | 'title' | 'status' | 'unread';

const SORT_OPTIONS: Array<{ key: SessionSortKey; label: string }> = [
  { key: 'updatedAt', label: '最近更新' },
  { key: 'updatedAtAsc', label: '最早更新' },
  { key: 'title', label: '标题 A-Z' },
  { key: 'status', label: '进行中优先' },
  { key: 'unread', label: '未读优先' },
];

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
  const [tab, setTab] = useState<HomeTab>(() => lastHomeTab);
  const listRef = useRef<HTMLDivElement>(null);
  const restoredRef = useRef(false);
  const initialTabRef = useRef(tab);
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
  // 新建对话（同桌面 NewSessionView）：选引擎 → Chat / Project，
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
  const [groupByProject, setGroupByProject] = useState(true);
  const [sortKey, setSortKey] = useState<SessionSortKey>('updatedAt');
  const [sortOpen, setSortOpen] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const toggleGroup = (key: string): void => setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  const handleHomeScroll = (): void => {
    const el = listRef.current;
    if (el) homeScrollByTab.set(tab, el.scrollTop);
  };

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
    void client
      .call<RemoteWorkspaceEntry[]>('workspace.list', {})
      .then((list) => {
        createCache.workspaces = list;
        setWorkspaces(list);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    loadCreateData();
  }, [loadCreateData]);

  const openCreate = (): void => {
    loadCreateData(); // 缓存新鲜零开销；过期静默刷新（旧值先显示）
    setTrustAsk(null);
    setShowCreate(true);
  };

  const switchTab = (id: HomeTab): void => {
    if (id !== tab) {
      triggerSlotPull();
      lastHomeTab = id;
      // 手动切 tab 仍按原语义重置该分区滚动位置，避免把上次访问的旧位置带回来。
      homeScrollByTab.set(id, 0);
    }
    setTab(id);
    setSearchOpen(false);
    setQuery('');
  };

  const toggleSearch = (): void => {
    const opening = !searchOpen;
    setSearchOpen(opening);
    if (!opening) setQuery('');
    // 等展开动画走出高度再聚焦，避免键盘把还在 0fr 的输入框顶飞
    if (opening) setTimeout(() => searchRef.current?.focus(), 180);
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
      setTrustAsk(null);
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
  const groups = useMemo(() => (groupByProject ? groupSessions(filtered, sortKey) : []), [filtered, groupByProject, sortKey]);

  const markAllRead = async (): Promise<void> => {
    await client.call('notification.markAllRead');
    await refreshAll();
  };

  return (
    <div className="flex h-full flex-col">
      {/* 大标题行：固定常驻显示品牌 logo + CyberSlots 名字（全 tab 保持一致不随 tab 切换），
          logo 尺寸与文字墨迹齐高；连接建立中播拉霸动效；仅 sessions tab 显示会话搜索圆钮（行内 items-center 垂直中线对齐） */}
      <div className="flex items-center justify-between px-4 pb-0.5 pt-3">
        <div className="flex items-center gap-2" style={{ color: 'var(--ink)' }}>
          {connWorking || pullingNonce > 0 ? (
            <BrandHero key={`hero-${pullingNonce}`} size={36} className="shrink-0 self-center" />
          ) : (
            <BrandMark key="mark" size={36} className="shrink-0 self-center" style={{ color: 'var(--accent)' }} />
          )}
          <span className="text-[21px] font-semibold leading-[30px]">CyberSlots</span>
        </div>
        {tab === 'sessions' && (
          <button
            onClick={toggleSearch}
            aria-label="搜索会话"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full"
            style={{
              background: searchOpen ? 'var(--accent-soft)' : 'var(--bg-active)',
              color: searchOpen ? 'var(--accent)' : 'var(--ink-soft)',
              transition: 'background-color 150ms ease, color 150ms ease',
            }}
          >
            <Ic name="search" size={16} />
          </button>
        )}
      </div>

      {/* 搜索行：collapsible 0fr↔1fr 高度展开（SessionCard 行高合拢同款动画） */}
      <div className={`collapsible ${searchOpen ? 'open' : ''}`}>
        <div>
          <div className="px-4 pb-2 pt-1">
            <input
              ref={searchRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索会话标题…"
              className="w-full rounded-xl px-3 py-2 text-[13px] outline-none"
              style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink)' }}
            />
          </div>
        </div>
      </div>

      {/* Tab 条 */}
      <div className="flex gap-1 px-4 py-2" style={{ borderBottom: '1px solid var(--line)' }}>
        {TABS.map((tb) => (
          <button
            key={tb.id}
            onClick={() => switchTab(tb.id)}
            className="flex-1 rounded-lg py-1.5 text-[12.5px] font-medium transition"
            style={{
              background: tab === tb.id ? 'var(--bg-active)' : 'transparent',
              color: tab === tb.id ? 'var(--ink)' : 'var(--ink-faint)',
            }}
          >
            {tb.label}
            {tb.id === 'approvals' && approvals.length > 0 && (
              <span className="ml-1 rounded-full px-1.5 py-0.5 text-[10px] text-white" style={{ background: 'var(--err)' }}>
                {approvals.length}
              </span>
            )}
            {tb.id === 'notifications' && notifications.some((n) => !n.read) && (
              <span className="ml-1 inline-block h-1.5 w-1.5 rounded-full align-middle" style={{ background: 'var(--accent)' }} />
            )}
          </button>
        ))}
      </div>

      {/* 会话整理工具条：分组/平铺 + 排序（仅 sessions tab） */}
      {tab === 'sessions' && (
        <div className="flex items-center justify-between gap-2 px-4 pb-1.5 pt-2">
          <div className="flex rounded-xl p-0.5" style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)' }}>
            <button
              onClick={() => setGroupByProject(true)}
              aria-pressed={groupByProject}
              className="flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition"
              style={groupByProject ? { background: 'var(--bg-active)', color: 'var(--ink)' } : { color: 'var(--ink-faint)' }}
            >
              <Ic name="folder" size={13} />
              按项目
            </button>
            <button
              onClick={() => setGroupByProject(false)}
              aria-pressed={!groupByProject}
              className="flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition"
              style={!groupByProject ? { background: 'var(--bg-active)', color: 'var(--ink)' } : { color: 'var(--ink-faint)' }}
            >
              <Ic name="list" size={13} />
              平铺
            </button>
          </div>
          <button
            onClick={() => setSortOpen(true)}
            aria-haspopup="dialog"
            className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-[11.5px]"
            style={{ background: 'var(--bg-active)', color: 'var(--ink-soft)' }}
          >
            <Ic name="sort" size={13} />
            {SORT_OPTIONS.find((o) => o.key === sortKey)?.label}
            <Ic name="chevD" size={11} />
          </button>
        </div>
      )}


      {/* 内容区：key=tab 重挂播 view-enter（轻微上浮淡入）；手动切 tab 滚动位置
          随分区重置，但离开首页再回来会恢复离开前的 tab 与滚动位置 */}
      <div key={tab} ref={listRef} onScroll={handleHomeScroll} className="view-enter min-h-0 flex-1 space-y-2 overflow-y-auto px-4 py-3">
        {tab === 'sessions' &&
          (!sessionsLoaded ? (
            /* 连接建立中/列表未同步：品牌拉霸动效占位 —— 不能误报「暂无会话」 */
            <div className="flex flex-col items-center gap-3 pt-14">
              <div className="hero-in">
                <BrandHero size={56} />
              </div>
              <span className="hero-in text-[12px]" style={{ color: 'var(--ink-faint)', animationDelay: '120ms' }}>
                {connState === 'ready' ? '正在同步会话…' : '正在连接桌面…'}
              </span>
            </div>
          ) : filtered.length === 0 ? (
            <Empty text={q ? '无匹配会话' : '暂无会话'} />
          ) : groupByProject ? (
            <div className="space-y-3">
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
            filtered.map((s) => <SessionCard key={s.id} session={s} onOpen={() => (location.hash = `#session/${s.id}`)} />)
          ))}

        {tab === 'approvals' &&
          (approvals.length === 0 ? (
            <Empty text="没有等待处理的审批" />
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
                <button onClick={() => void markAllRead()} className="rounded-lg px-2 py-1 text-[11px]" style={{ border: '1px solid var(--line)' }}>
                  全部已读
                </button>
              </div>
            )}
            {notifications.length === 0 ? <Empty text="暂无通知" /> : notifications.map((n) => <NotificationCard key={n.id} item={n} />)}
          </>
        )}

        {tab === 'crons' && (
          <>
            {crons.length === 0 ? <Empty text="暂无定时任务" /> : crons.map((t) => <CronCard key={t.id} task={t} />)}
            <div className="flex gap-2 pt-1">
              <button
                onClick={() => {
                  setCronInitialCreate(true);
                  setShowCron(true);
                }}
                className="flex flex-1 items-center justify-center gap-1 rounded-xl border border-dashed py-2.5 text-[12px]"
                style={{ borderColor: 'var(--line)', color: 'var(--ink-faint)' }}
              >
                ＋ 新建定时任务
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

      {/* 新建对话 FAB：金色 ✦ 星芒（品牌图形），仅 sessions tab；离场播 fab-out 后卸载 */}
      {fab.mounted && (
        <button
          onClick={openCreate}
          aria-label="新建对话"
          className={`fixed bottom-14 right-4 z-30 flex h-14 w-14 items-center justify-center rounded-full text-white transition-transform duration-150 active:scale-90 ${fab.leaving ? 'fab-out' : 'fab-in'}`}
          style={{
            background: 'var(--accent)',
            boxShadow: '0 6px 20px color-mix(in srgb, var(--accent) 32%, transparent)',
            pointerEvents: fab.leaving ? 'none' : undefined,
          }}
        >
          <svg width={24} height={24} viewBox="0 0 24 24" aria-hidden>
            <g transform="translate(12 12)">
              <path d={starPath(8.5)} fill="currentColor" />
            </g>
          </svg>
        </button>
      )}

      {/* 排序弹层：轻量底部卡片，选中即生效并关闭 */}
      <Sheet open={sortOpen} onClose={() => setSortOpen(false)}>
        <div className="mb-1 px-1 text-[13px] font-medium" style={{ color: 'var(--ink)' }}>
          排序会话
        </div>
        <div className="space-y-0.5">
          {SORT_OPTIONS.map((opt) => {
            const active = opt.key === sortKey;
            return (
              <button
                key={opt.key}
                onClick={() => {
                  setSortKey(opt.key);
                  setSortOpen(false);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-[12.5px]"
                style={{ background: active ? 'var(--accent-soft)' : 'transparent', color: active ? 'var(--accent)' : 'var(--ink)' }}
              >
                <span className="min-w-0 flex-1">{opt.label}</span>
                {active && <Ic name="check" size={14} />}
              </button>
            );
          })}
        </div>
        <div className="mt-2 px-1 text-[10.5px] leading-4" style={{ color: 'var(--ink-faint)' }}>
          分组视图下，项目组按组内最新会话顺排；平铺视图按当前排序直接排列。
        </div>
      </Sheet>


      {/* 新建对话（同桌面 NewSessionView：引擎分段选择器 → Chat/Project 卡 + 已有列表）——
          Sheet dock 贴底抽屉：遮罩淡入 + 整程滑入，关闭反向播放完才卸载 */}
      <Sheet open={showCreate} onClose={() => setShowCreate(false)} dock>
        <div className="px-4 pb-2 pt-3 text-[13px] font-medium">新建对话</div>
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
          {/* Chat / Project 双卡（桌面同款竖排布局）：Chat 纯聊天，Project 浏览电脑文件夹选定项目 */}
          <div className="flex gap-2.5">
            <button
              disabled={!engineId || creating}
              onClick={() => void createSession({})}
              className="flex flex-1 flex-col items-center gap-1.5 rounded-xl px-3 py-4"
              style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', opacity: !engineId || creating ? 0.5 : 1 }}
            >
              <svg width={20} height={20} viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />
              </svg>
              <span className="text-[13px] font-medium">Chat</span>
              <span className="text-center text-[10.5px] leading-4" style={{ color: 'var(--ink-faint)' }}>
                不绑定项目目录，模型/权限跟随桌面默认配置
              </span>
            </button>
            <button
              disabled={!engineId || creating}
              onClick={() => setShowBrowser(true)}
              className="flex flex-1 flex-col items-center gap-1.5 rounded-xl px-3 py-4"
              style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', opacity: !engineId || creating ? 0.5 : 1 }}
            >
              <Ic name="folder" size={20} />
              <span className="text-[13px] font-medium">Project</span>
              <span className="text-center text-[10.5px] leading-4" style={{ color: 'var(--ink-faint)' }}>
                浏览电脑文件夹，任选目录作为项目根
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
                暂无工作区 — 在桌面端「Workspace」卡创建后可从这里进入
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
                  取消
                </button>
                <button
                  onClick={() => void confirmTrustCreate()}
                  disabled={creating}
                  className="flex-1 rounded-lg py-1.5 text-[12px] font-medium text-white"
                  style={{ background: 'var(--accent)', opacity: creating ? 0.5 : 1 }}
                >
                  信任并创建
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
