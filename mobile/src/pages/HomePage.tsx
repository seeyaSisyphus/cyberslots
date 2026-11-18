/** HomePage — 四个 tab：会话 / 审批 / 定时 / 用量（规格 §5.4）。
 *  头部：大标题（常驻显示品牌 logo + CyberSlots 名字，与文字齐高；连接建立中播拉霸动效）
 *  + 会话搜索（collapsible 展开）；连接态移至底部导航右下角（App.tsx）。
 *  新建对话入口 = 右下角金色 ✦ FAB（fab-in/out 进离场）；create 弹层走 Sheet 贴底抽屉动画，
 *  样式对齐桌面 NewSessionView（分段引擎选择器滑动胶囊 + Chat/Project/Workspace 卡 + Projects/Workspaces
 *  + 选定目标后的隔离 worktree 创建条），引擎/项目列表挂载即预取，弹层打开不再空壳等列表突现。 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowUpRight, ChevronDown, CircleHelp, GitBranch, MessageSquare, Pencil, Pin, RefreshCw, Settings2, X } from 'lucide-react';

import { useForeground } from '../hooks/useForeground';
import { useDisplayConnState } from '../hooks/useConnStateGrace';
import type { EngineInfo, PendingApproval, RemoteEngineSettingsCatalog, RemoteProjectEntry, RemoteRaceGroup, RemoteWorkspaceEntry, SessionCreateResult, SessionSummary, WorktreeInspectResult, WorktreePendingSummary } from '../rpc/protocol';
import { RpcError } from '../rpc/client';
import { client, refreshAllOnNavigate, scheduleAutoRefreshAll } from '../store/remoteStore';
import { useRemoteStore } from '../store/remoteStore';
import { mergeMobileXAgentSignals, useMobileXAgentStore } from '../store/xagentRemoteActions';
import { useBackgroundRunningIds } from '../hooks/useBackgroundRunningIds';
import { SessionCard } from '../components/SessionCard';
import { SessionListRows, sliceSessionTreeRows, DEFAULT_TREE_LIMIT, TREE_ALL_STEP, TREE_STEP_LIMITS } from '../components/SessionListRows';
export { sliceSessionTreeRows, DEFAULT_TREE_LIMIT, TREE_ALL_STEP, TREE_STEP_LIMITS };
import { PositionGroupHeader, StarGlyph, type GroupNewChatTarget } from '../components/PositionGroupHeader';
import { arrangeSessions, filterCollapsedBranches, mergeSessionUniverse, BranchRailWrapper, computeMobileRailProps, sortSessions, type SessionSortKey } from '../components/sessionTree';
import { baseName, timeAgo } from '@shared/format';
import { raceResumeDirectly, raceTerminalNeedsAttention } from '@shared/race';
import { raceNoticeSignature, resolveVisibleRaceNotice } from '@shared/raceNotice';
import { engineLabel, isKnownEngineId, type EngineId } from '@shared/types';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { SwipeRail } from '../components/SwipeRail';
import { InterruptedTasksCard } from '../components/InterruptedTasksCard';
import { HomeRaceBatchResumeChip, HomeRaceResumeChip } from '../components/HomeRaceResumeChip';
import { selectInterruptedCronRuns, useInterruptedStoreVersion } from '../store/interruptedTasks';
import { mobileRaceHintForSession, raceHostSignals } from '../components/RaceStatusPill';
import { appendEmptyPositionGroups, groupSessionsByProject, type ProjectGroup, type WorkspaceRef } from './projectGroups';
import { BrandSpinner } from '../components/BrandSpinner';
import { EngineIcon } from '../components/EngineIcon';
import { EnginePicker } from '../components/EnginePicker';
import { PlanetOrbit } from '../components/PlanetOrbit';
import { SearchSheet } from '../components/SearchSheet';
import { canAdoptMobileSearch } from '@shared/searchReturn';
import { useSearchReturnStore } from '../services/searchReturn';
import { FolderBrowser } from '../components/FolderBrowser';
import { WorkspaceCreateSheet } from '../components/WorkspaceCreateSheet';
import { WorktreeToggle } from '../components/WorktreeToggle';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { HomeConnectState } from '../components/ConnectionRecoveryCard';
import { Sheet } from '../components/Sheet';
import { HomeFilterSheet, useHomeFilterPrefs } from '../components/HomeFilterSheet';
import { starPath, BrandHero } from '../components/BrandHero';
import { BrandMark } from '../components/BrandMark';
import { Ic } from '../components/TurnParts';
import { useEnterLeave } from '../hooks/useEnterLeave';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { translate, useI18nStore, useT, type MobileMsgKey } from '../i18n';
import { resolveEffectiveDshPreset } from '@shared/dshPresets';
import { haptics } from '../services/haptics';

const STAGE_KEYS: Record<string, MobileMsgKey> = {
  planning: 'raceStagePlanning',
  rebuttal: 'raceStageRebuttal',
  judging: 'raceStageJudging',
  building: 'raceStageBuilding',
  auditing: 'raceStageAuditing',
  repairing: 'raceStageRepairing',
  done: 'raceStageDone',
};

/** 赛马是否处于「正在跑」：未终结且无任何需人工介入的状态。三处消费方
 *  （多场头部 / 展开列表行 / 单场卡片）必须同口径，否则同一场赛马在头部与
 *  列表行会呈现不同的状态指示（星轨 vs 静态点）。 */
function isRaceRunning(r: RemoteRaceGroup): boolean {
  return (
    r.stage !== 'done' &&
    !r.interrupted &&
    !r.error &&
    !r.awaitingDecision &&
    !r.awaitingFinalize
  );
}

/** 赛马紧急度评分（排序优先级 SSOT）：待决策(3) > 异常/未交付(2) > 进行中(1) */
function racePriorityScore(r: RemoteRaceGroup): number {
  if (r.awaitingDecision || r.awaitingFinalize) return 3;
  if (r.error || raceTerminalNeedsAttention(r) || r.interrupted) return 2;
  return 1;
}

function compareHomeRace(a: RemoteRaceGroup, b: RemoteRaceGroup): number {
  const diff = racePriorityScore(b) - racePriorityScore(a);
  if (diff !== 0) return diff;
  return b.updatedAt - a.updatedAt;
}

function stageLabelForRace(
  race: RemoteRaceGroup,
  t: (key: MobileMsgKey) => string,
): string {
  if (race.error || raceTerminalNeedsAttention(race)) {
    return t('raceHomeStripError');
  }
  if (race.interrupted) {
    return t('racePillStopped');
  }
  if (race.awaitingDecision || race.awaitingFinalize) {
    return t('raceStageJudging');
  }
  if (race.stage === 'planning') {
    return race.roles?.racerC ? t('raceStagePlanningThree') : t('raceStagePlanning');
  }
  if (race.stage === 'building' && race.repairRound) {
    return t('raceStageRepairing');
  }
  return t(STAGE_KEYS[race.stage] ?? 'raceStagePlanning');
}

const COLLAPSED_STORAGE_KEY = 'cs.mobile.home.collapsedProjects';
/** 大组阶梯展开阶段（组 key → step）。PWA 生命周期内持久化：
 *  进会话/设置再返回首页时，已展开的档位不得回退成默认 7 条。 */
const GROUP_STEPS_STORAGE_KEY = 'cs.mobile.home.groupSteps';
/** 阶段表上限 200 组：历史组 key 不无限堆积（超限丢最早写入项）。 */
const GROUP_STEPS_MAX_KEYS = 200;

const PINNED_GROUP_KEY = '__pinned__';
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

/** 读展开阶段：逐项钳到 `[0, TREE_ALL_STEP]`（旧版本阶段表或脏数据不得越界）。 */
function readStoredGroupSteps(): Record<string, number> {
  try {
    const raw = localStorage.getItem(GROUP_STEPS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        out[k] = Math.max(0, Math.min(TREE_ALL_STEP, Math.floor(v)));
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeStoredGroupSteps(value: Record<string, number>): void {
  try {
    const entries = Object.entries(value);
    const capped = entries.length > GROUP_STEPS_MAX_KEYS ? Object.fromEntries(entries.slice(-GROUP_STEPS_MAX_KEYS)) : value;
    localStorage.setItem(GROUP_STEPS_STORAGE_KEY, JSON.stringify(capped));
  } catch {
    /* 隐私模式等不可写场景静默忽略 */
  }
}

// ── 首页位置记忆（进入会话/设置等深页再返回时恢复）─────────────────
// HomePage 在 App 的 key=route.page 下会随路由切换卸载/重挂，模块级缓存
// 让「离开首页前的 tab 与滚动位置」在返回时恢复。手动切 tab 仍保持原有
// 「滚动位置随分区重置」：restore 只在首页本次挂载的初始 tab 上执行一次。
let homeSavedScroll = 0;

/** 按位置分组；命名工作区优先于 cwd 项目（worktree 会话归源项目组），纯聊天归「聊天」组。
 *  组序由传入的已排序列表自然决定；标题排序时额外按组名 A-Z 排组。 */
function groupSessions(
  sorted: SessionSummary[],
  workspaces: ReadonlyArray<WorkspaceRef>,
  sortKey: SessionSortKey,
  chatLabel = translate('groupChatLabel'),
  /** 传全量会话宇宙 = 补齐空组（开关关闭时）；缺省只显示有可见会话的组。 */
  emptyUniverse?: ReadonlyArray<SessionSummary>,
): ProjectGroup<SessionSummary>[] {
  let result = groupSessionsByProject(sorted, workspaces, chatLabel);
  if (emptyUniverse) result = appendEmptyPositionGroups(result, emptyUniverse, workspaces);
  if (sortKey === 'title') {
    result.sort((a, b) => a.label.localeCompare(b.label, 'zh') || (b.sessions[0]?.updatedAt ?? 0) - (a.sessions[0]?.updatedAt ?? 0));
  }
  return result;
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
    <div className="overflow-hidden rounded-sheet">
      <button
        onClick={onToggle}
        title={label}
        className="flex w-full items-center gap-2 rounded-sheet px-2.5 py-2 text-left"
        style={{ background: 'color-mix(in srgb, var(--bg-panel) 75%, transparent)', color: 'var(--ink-soft)' }}
      >
        <Pin size={14} className="shrink-0 self-center" style={{ color: 'var(--accent)' }} />
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium" style={{ color: 'var(--ink)' }}>
          {label}
        </span>
        <span className="shrink-0 font-mono text-[11px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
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
  const [atListBottom, setAtListBottom] = useState(false);
  // 大组展开阶梯（按组 key 记录阶段：0=默认 7 棵 → 1=17 棵 → 2=32 棵 → 3=全展）。
  // 初值取持久化快照：进会话/设置再返回（HomePage 重挂）时阶段必须原样恢复。
  const [groupSteps, setGroupSteps] = useState<Record<string, number>>(readStoredGroupSteps);
  const sessions = useRemoteStore((s) => s.sessions);
  const archivedSessions = useRemoteStore((s) => s.archivedSessions);
  // 树形编排的「全量宇宙」= 展示集 ∪ 归档集：归档会话不展示，但必须参与 parentId
  // 链上溯 —— 中间层归档后其子会话要挂到最近存活祖先下，严禁提升为一级 root。
  const treeUniverse = useMemo(
    () => mergeSessionUniverse(sessions, archivedSessions),
    [sessions, archivedSessions],
  );
  const dispatching = useRemoteStore((s) => s.dispatching);
  const digests = useRemoteStore((s) => s.digests);
  const xagentLiveSignals = useMobileXAgentStore((s) => s.parentSignals);
  const approvals = useRemoteStore((s) => s.approvals);
  const crons = useRemoteStore((s) => s.crons);
  const cronRuns = useRemoteStore((s) => s.cronRuns);
  useInterruptedStoreVersion();
  // 连接建立中（首连/重连）→ 品牌 logo 播拉霸动效（经 1.5s 瞬态宽限平滑短闪）；已连接/掉线 → 静态 mark
  const connState = useRemoteStore((s) => s.connState);
  const displayConnState = useDisplayConnState();
  const connWorking = displayConnState === 'connecting' || displayConnState === 'reconnecting';
  const sessionsLoaded = useRemoteStore((s) => s.sessionsLoaded);
  const refreshAll = useRemoteStore((s) => s.refreshAll);
  const refreshSessions = useRemoteStore((s) => s.refreshSessions);
  const refreshRaces = useRemoteStore((s) => s.refreshRaces);
  const races = useRemoteStore((s) => s.races);
  const activeHomeRaces = useMemo(() => {
    return (races ?? [])
      .filter((r) => {
        // 已归档 / 已删除对话的赛马无需展示到首页
        if (r.parentSessionId) {
          const parent = sessions.find((s) => s.id === r.parentSessionId);
          if (!parent || parent.archivedAt) return false;
        }
        if (r.stage === 'config') return false;
        if (r.stage !== 'done') return true;
        // 终态：只留「需要人工决策」的（修复预算耗尽未交付）与错误/中断。
        return raceTerminalNeedsAttention(r) || !!r.error || !!r.interrupted;
      })
      .sort(compareHomeRace);
  }, [races, sessions]);

  // 赛马提示条的「关闭记忆」：按各自签名过滤未关闭赛马
  const raceNoticeDismissed = useRemoteStore((s) => s.raceNoticeDismissed);
  const dismissRaceNotice = useRemoteStore((s) => s.dismissRaceNotice);

  const visibleHomeRaces = useMemo(() => {
    return activeHomeRaces.filter((r) => {
      const sig = raceNoticeDismissed[r.id];
      return resolveVisibleRaceNotice(r, sig) !== null;
    });
  }, [activeHomeRaces, raceNoticeDismissed]);

  const activeHomeRace = visibleHomeRaces[0];
  const homeRaceNotice = activeHomeRace ?? null;

  // 多赛马手风琴展开状态（默认收起，多场聚合展示；用户可点按展开/收起）
  const [racesExpanded, setRacesExpanded] = useState(false);

  // 正在关闭的签名（离场动画窗口）：仅当它与当前赛马签名一致时才走离场态
  const [dismissingRaceNoticeSig, setDismissingRaceNoticeSig] = useState<string | null>(null);
  const homeRaceSig = activeHomeRace ? raceNoticeSignature(activeHomeRace) : '';
  const dismissingRaceNotice = dismissingRaceNoticeSig !== null && dismissingRaceNoticeSig === homeRaceSig;

  const handleDismissRaceNotice = useCallback((): void => {
    if (!activeHomeRace) return;
    const sig = raceNoticeSignature(activeHomeRace);
    setDismissingRaceNoticeSig(sig);
    window.setTimeout(() => {
      setDismissingRaceNoticeSig((cur) => (cur === sig ? null : cur));
      const latest = (useRemoteStore.getState().races ?? []).find((r) => r.id === activeHomeRace.id);
      if (!latest || raceNoticeSignature(latest) !== sig) return;
      dismissRaceNotice(activeHomeRace.id, sig);
    }, 210);
  }, [activeHomeRace, dismissRaceNotice]);

  const handleUndoRaceNoticeDismiss = useCallback((): void => {
    setDismissingRaceNoticeSig(null);
    if (activeHomeRace) dismissRaceNotice(activeHomeRace.id, '');
  }, [activeHomeRace, dismissRaceNotice]);

  // 多赛马批量关闭全部（左滑外层卡片一键 Snooze 当前全部可见赛马）。
  // 撤销**刻意依赖闭包捕获**（与单场路径同机制）：SwipeRail 把 onUndoDismiss
  // 作为函数对象存进 toast，此刻闭包里的 visibleHomeRaces 仍是关闭前的非空
  // 快照（关闭在 210ms 后才落库），故撤销能精确还原这一批。改用 ref 记
  // 「本次关掉了谁」反而更差：第二批关闭会覆盖 ref，点旧 toast 的撤销会串味。
  const handleDismissAllVisibleRaces = useCallback((): void => {
    if (visibleHomeRaces.length === 0) return;
    const targets = visibleHomeRaces.map((r) => ({ id: r.id, sig: raceNoticeSignature(r) }));
    setDismissingRaceNoticeSig('multi');
    window.setTimeout(() => {
      setDismissingRaceNoticeSig((cur) => (cur === 'multi' ? null : cur));
      const latestRaces = useRemoteStore.getState().races ?? [];
      for (const t of targets) {
        const cur = latestRaces.find((r) => r.id === t.id);
        if (cur && raceNoticeSignature(cur) === t.sig) {
          dismissRaceNotice(t.id, t.sig);
        }
      }
    }, 210);
  }, [visibleHomeRaces, dismissRaceNotice]);

  const handleUndoDismissAllVisibleRaces = useCallback((): void => {
    setDismissingRaceNoticeSig(null);
    for (const r of visibleHomeRaces) {
      dismissRaceNotice(r.id, '');
    }
  }, [visibleHomeRaces, dismissRaceNotice]);
  // 新建对话（同桌面 NewSessionView）：选引擎 → Chat 直建 / Project / Workspace；
  // 已有项目/工作区点选为创建目标（出现 worktree 创建条），或经 fs.browse 浏览桌面任意文件夹选定。
  const [showCreate, setShowCreate] = useState(false);
  // 初值直接吃模块缓存：进页即有列表，不等 RPC。
  const [engines, setEngines] = useState<EngineInfo[]>(() => createCache.engines ?? []);
  const [enginesLoading, setEnginesLoading] = useState(false);
  // dsh 模式清单（仅选中 dsh 时拉；见下方 effect）。空数组 = 未拉到/该引擎无此概念。
  const [dshPresets, setDshPresets] = useState<Array<{ id: string; label?: string; description?: string; isDefault?: true }>>([]);
  const [agentPreset, setAgentPreset] = useState<string>('');
  const [projects, setProjects] = useState<RemoteProjectEntry[]>(() => createCache.projects ?? []);
  const [workspacesRpc, setWorkspaces] = useState<RemoteWorkspaceEntry[]>(() => createCache.workspaces ?? []);
  // 工作区实体列表的权威源是 settings 投影（桌面增删改都广播 settings.updated）；
  // workspace.list 只服务旧桌面兜底（不投影 workspaces 字段时仍能列出实体）。
  // 两者共用同一形状，优先吃 settings —— 桌面改名后手机端无需任何请求即同步。
  const settingsWorkspaces = useRemoteStore((s) => s.settings?.workspaces);
  const workspaces = Array.isArray(settingsWorkspaces) ? settingsWorkspaces : workspacesRpc;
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
  /** 待审批入口的唯一出口（横幅标题与每行都走它）：**先与宿主对账** approval.list，
   *  再按最新快照导航。反例（真机）：断线期丢了一条 resolved 推送，首页横幅挂着两张
   *  早已超时的浏览器审批 —— 点进去两端都没有卡，点横幅也没反应。对账后已失效的卡
   *  直接消失并如实提示；对账失败（离线/限流）才退回本地缓存导航，避免"点了没反应"。 */
  const openApprovalTarget = useCallback(
    async (target?: PendingApproval): Promise<void> => {
      haptics.impact('light');
      const list = await useRemoteStore.getState().reconcileApprovals();
      if (list === null) {
        if (target) location.hash = `#session/${target.sessionId}`;
        return;
      }
      const fresh = target ? list.find((a) => a.requestId === target.requestId) : list[0];
      if (!fresh) {
        showToast(t('approvalGone'));
        return;
      }
      location.hash = `#session/${fresh.sessionId}`;
    },
    [showToast, t],
  );
  // 会话全局搜索抽屉开关
  const [searchOpen, setSearchOpen] = useState(() => {
    const snapshot = useSearchReturnStore.getState().snapshot;
    return canAdoptMobileSearch(snapshot, 'mobile-home', history.state);
  });
  // 首页会话整理：按项目分组 + 排序（默认与桌面侧栏一致：项目分组、最近更新）
  // 初始值从 localStorage 恢复，用户选择后写回，下次进入首页保持同一视图偏好。
  const {
    groupByProject,
    setGroupByProject,
    sortKey,
    setSortKey,
    hideEmptyGroups,
    setHideEmptyGroups,
  } = useHomeFilterPrefs();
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
  // 工作区组左滑菜单：renaming/removing 是两级浮层（重命名输入、移除确认），
  // 各自压独立返回栈帧（契约 59：父子弹层不得共用单 entry）。
  const [wsMenu, setWsMenu] = useState<WorkspaceRef | null>(null);
  const [wsRenaming, setWsRenaming] = useState<{ id: string; name: string } | null>(null);
  const [wsRenameDraft, setWsRenameDraft] = useState('');
  const [wsBusy, setWsBusy] = useState(false);
  /** 组头「在此新建对话」的目标：项目组 = cwd；工作区组 = workspaceId；聊天组 = 无目录。
   *  null 表示未开启（面板关闭）；预置面板复用自己的引擎选择器与 worktree 开关。 */
  const [groupNewChat, setGroupNewChat] = useState<GroupNewChatTarget | null>(null);
  /** 最后一次打开的目标（只由 openGroupNewChat 写入，关闭时不复位）—— 面板**内容**（标题 /
   *  副标题 / worktree 行）的判据必须吃这份滞留值：Sheet 离场动画期（useEnterLeave 240ms）
   *  groupNewChat 已置 null 但子树仍挂载，直接读它会让内容整块塌陷（标题掉回「新建对话」、
   *  副标题消失、聊天组凭空多出 worktree 整行，卡片上抬约 40px）。
   *  动作面（主按钮 / 返回栈帧 / Sheet 开合）仍读实时的 groupNewChat。 */
  const [groupNewChatShown, setGroupNewChatShown] = useState<GroupNewChatTarget | null>(null);
  // 组行左滑展开停留态：与会话卡共用 activeSwipeId 全局单行互斥
  const activeSwipeId = useRemoteStore((s) => s.activeSwipeId);
  const setActiveSwipeId = useRemoteStore((s) => s.setActiveSwipeId);
  const renameWorkspace = useRemoteStore((s) => s.renameWorkspace);
  const renameInputRef = useRef<HTMLInputElement>(null);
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

  const toggleGroup = (key: string): void => {
    haptics.impact('light');
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };
  const [collapsedBranches, setCollapsedBranches] = useState<ReadonlySet<string>>(new Set());
  const toggleBranch = useCallback((id: string) => {
    haptics.impact('light');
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
    setGroupNewChat(null);
    setShowCreate(false);
  };
  // 搜索抽屉与目录浏览器的返回键拦截分别由 SearchSheet 与 FolderBrowser 内部自行注册，避免同一弹层重复压入
  // 两条 history 记录：点击搜索结果会先写 #session/:id 再关抽屉，残留的第二条
  // 记录会在 cleanup 时 history.back()，把刚完成的跳转退回首页/归档页。
  useBackIntercept(sortOpen, () => setSortOpen(false), { modal: 'home-sort' });
  useBackIntercept(showCreate, closeCreate, { modal: 'home-create' });
  useBackIntercept(!!trustAsk, () => setTrustAsk(null), { modal: 'home-trust' });
  // 工作区两级浮层各自独立栈帧：返回键先进后出（关子级不消费父级 entry）。
  useBackIntercept(!!wsMenu, () => setWsMenu(null), { modal: 'home-ws-menu' });
  useBackIntercept(!!wsRenaming, () => setWsRenaming(null), { modal: 'home-ws-rename' });


  // 组头预置新建面板：独立返回栈帧，返回键先关它。
  useBackIntercept(!!groupNewChat, () => setGroupNewChat(null), { modal: 'home-group-newchat' });

  /** 组头「在此新建对话」：把目标预置进新建面板（引擎选择器 / worktree 开关全量复用）。 */
  const openGroupNewChat = (target: GroupNewChatTarget): void => {
    haptics.impact('light');
    setActiveSwipeId(null);
    loadCreateData();
    setTrustAsk(null);
    setNonGitConfirm(null);
    setShowWsCreate(false);
    setShowBrowser(false);
    setGroupNewChatShown(target);
    setGroupNewChat(target);
  };

  /** 打开重命名浮层：预填当前名并选中全文（与会话重命名同款交互）。 */
  const openWsRename = (ws: WorkspaceRef): void => {
    setWsMenu(null);
    setWsRenameDraft(ws.name);
    setWsRenaming({ id: ws.id, name: ws.name });
    setTimeout(() => renameInputRef.current?.select(), 80);
  };

  /** 提交重命名：空名不让交；成功关闭，失败保持弹层供修改。 */
  const confirmWsRename = async (): Promise<void> => {
    if (!wsRenaming) return;
    const name = wsRenameDraft.trim();
    if (!name) return;
    setWsBusy(true);
    try {
      const ok = await renameWorkspace(wsRenaming.id, name);
      if (ok) {
        showToast(t('workspaceRenamed'));
        setWsRenaming(null);
        // 会话卡当前工作目录基名要跟上新工作区名，主动触发会话轻拉对账。
        void refreshSessions();
      }
    } finally {
      setWsBusy(false);
    }
  };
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
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 4;
    if (atBottom !== atListBottom) {
      setAtListBottom(atBottom);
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
  /** 默认选中排序首位可用引擎（同桌面 engineOrder 首个 available）。
   *  先按在册引擎收敛：旧宿主会把已退役 id 混进 engine.listAvailable，不收敛时
   *  默认选中可能落到没有字形/展示名的幽灵引擎上（契约 447 退役收口）。 */
  const adoptEngines = (list: EngineInfo[]): void => {
    const known = list.filter((e) => isKnownEngineId(e.id));
    setEngines(known);
    setEngineId((cur) => (cur && known.some((e) => e.id === cur && e.available) ? cur : (known.find((e) => e.available)?.id ?? '')));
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
  // 选中 dsh 时按需拉模式清单；默认值（设置默认 → roster isDefault → 首项）由
  // resolveEffectiveDshPreset 在渲染/提交时统一算出，状态只存用户手选。
  const supportsAgentPreset = engineSupportsAgentPreset(engineId);
  useEffect(() => {
    if (!supportsAgentPreset) {
      setDshPresets([]);
      setAgentPreset('');
      return;
    }
    if (dshPresets.length > 0) return;
    void client
      .call<RemoteEngineSettingsCatalog>('engine.settingsCatalog', { force: false })
      .then((cat) => {
        const list = cat?.dsh?.presets ?? [];
        if (Array.isArray(list)) setDshPresets(list);
      })
      .catch(() => undefined);
  }, [supportsAgentPreset, dshPresets.length]);
  // 生效模式（显示与 session.create 同源）：手选/设置默认 → roster 默认。
  const dshDefaultPreset = useRemoteStore((s) => s.settings?.engineDefaults?.dsh?.agentPreset);
  const effectiveAgentPreset =
    supportsAgentPreset ? resolveEffectiveDshPreset(dshPresets, agentPreset || dshDefaultPreset) : undefined;
  const createSession = async (
    opts: { cwd?: string; workspaceId?: string; worktree?: boolean; agentPreset?: string },
    targetLabel?: string,
  ): Promise<boolean> => {
    if (!engineId || creating) return false;
    const kind: 'chat' | 'project' | 'workspace' = opts.workspaceId ? 'workspace' : opts.cwd ? 'project' : 'chat';
    const id = opts.workspaceId || opts.cwd;
    const name = targetLabel || (opts.cwd ? opts.cwd.split(/[\\/]/).filter(Boolean).pop() : undefined);
    setCreatingTarget({ kind, id, name });
    try {
      // dsh agent preset：未显式传时用新建页已解析的生效值（与附翼显示同源）；
      // 仅 dsh 且非空才带 → 否则主进程按 settings → roster 默认回退。
      const preset = opts.agentPreset ?? (supportsAgentPreset ? effectiveAgentPreset : '');
      const { agentPreset: _ignored, ...rest } = opts;
      const r = await client.call<SessionCreateResult>(
        'session.create',
        { engineId, ...rest, ...(supportsAgentPreset && preset ? { agentPreset: preset } : {}) },
        60_000,
      );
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
      // 组头入口（左滑 / 长按）的预置面板同样要在成功后收起，否则返回首页残留浮层
      setGroupNewChat(null);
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
        }
        // worktree 类型化错误先按 message 归因（桌面以 -32602 透传 WORKTREE_ 前缀
        // message，不能先进 -32602 通用分支）：非 git 目录弹确认层转普通模式。
        else if (opts.worktree && (err.message.includes('NOT_GIT') || err.message.includes('not a git repository'))) {
          setNonGitConfirm({
            cwd: opts.cwd,
            workspaceId: opts.workspaceId,
            label: targetLabel || opts.cwd?.split(/[\\/]/).filter(Boolean).pop() || t('currentFolder'),
          });
        }
        // 其余 worktree 类型化错误（WORKTREE_* 前缀）；旧桌面内部错误码被掩码为
        // -32603 internal_error，此时仅凭本次请求带 worktree 归因到隔离创建失败。
        else if (err.message.startsWith('WORKTREE_') || (opts.worktree && err.code === -32603)) showToast(t('worktreeCreateFailed'));
        else if (err.code === -32602) showToast(t('createInvalidWorkspace'));
        else showToast(t('createFailedEngine'));
      } else {
        showToast(t('createFailedConnection'));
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
      showToast(t('trustFailed'));
      setCreatingTarget(null);
    }
  };

  // 聚焦时重拉（定时任务编辑等不做实时推送，聚焦刷新兜底）。回前台一并重拉
  // 待合流快照 —— 会话可能刚在桌面侧跑完回合产出新提交/改动，分支图标高亮
  // 需要最新状态。仅挂载期 fetch 不在此处（effect ③ 已覆盖，且本 effect 随
  // refreshAll 身份变化重跑，直接 fetch 会跟着 state 抖动连发）。
  useEffect(() => {
    // 导航期挂载刷新走「数据新鲜度」判据：页面间跳转不改变服务端状态，
    // 而每次跳转都全量打 7 个请求是突发量的第一大来源（见 refreshAllOnNavigate 注释）。
    refreshAllOnNavigate('home-mount');
  }, [refreshAll]);

  // 回前台三通道重拉（含 bfcache 还原与飞行模式恢复的 online）：
  // 先等连接就绪（由 client.ensureForegroundConnection 承担 1-RTT 游标/按需刷新），
  // 仅当首屏尚未拉全或确需补齐待合流角标时再动作，避免与 auth 窗口争抢并发与限流桶。
  useForeground(() => {
    void (async () => {
      const ok = useRemoteStore.getState().connState === 'ready' ? true : await client.waitReady(6_000);
      if (!ok || document.visibilityState !== 'visible') return;
      if (!useRemoteStore.getState().sessionsLoaded) {
        scheduleAutoRefreshAll('foreground');
      }
      fetchPendingMerge();
    })();
  });

  // 赛马状态轮询：race.updated 推送之外的首页兜底（角色回合期间无逐条事件推送，
  // 宿主会话卡片要靠 races 投影表达「赛马进行中/待决策」）。
  useEffect(() => {
    void refreshRaces();
    // 隐藏期不轮询：用户看不到，纯粹白占配额与链路；回前台由 useForeground 的
    // 整轮对账收口（2026-10-08：race.list 是活跃段 Top4 方法，219 次/5.5h）。
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      void refreshRaces();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [refreshRaces]);

  // 家族排序键基于全量宇宙（含已归档成员）推导：归档中间层不断链，
  // 子孙最新活动仍能顶起整族（详见 sessionTree.sortSessions 契约注释）。
  // 赛马信号：角色会话不在手机端宇宙内，用投影合成家族节点补链 + 空闲宿主
  // 按赛马状态接管「进行中优先」梯队（与卡片状态图标同源）。
  const raceSignals = useMemo(() => raceHostSignals(races), [races]);
  // 引擎后台任务仍存活/待接续的会话：回合已收尾但工作没结束，「进行中优先」
  // 必须与前台在跑同梯队（桌面看板 / 侧栏筛选同口径）。
  const bgRunning = useBackgroundRunningIds();
  const xagentSignals = useMemo(
    () => mergeMobileXAgentSignals(digests, xagentLiveSignals),
    [digests, xagentLiveSignals],
  );
  const visible = useMemo(
    () => sortSessions(sessions, sortKey, dispatching, treeUniverse, raceSignals, bgRunning, xagentSignals),
    [sessions, sortKey, dispatching, treeUniverse, raceSignals, bgRunning, xagentSignals],
  );
  // 运行中的对话应该不受默认展示的对话数量限制：包含运行态、在途派发、后台活跃、赛马进行/待决策中
  const isSessionActive = useCallback(
    (s: SessionSummary): boolean => {
      if (s.status === 'running' || s.status === 'awaiting' || s.interrupted) return true;
      if (Boolean(dispatching[s.id])) return true;
      if (Boolean(bgRunning?.has(s.id))) return true;
      if (races && (mobileRaceHintForSession(races, s.id) === 'running' || mobileRaceHintForSession(races, s.id) === 'awaiting')) return true;
      return false;
    },
    [dispatching, bgRunning, races],
  );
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
  const groups = useMemo(
    () =>
      groupByProject
        ? groupSessions(
            regularSessions,
            workspaces,
            sortKey,
            t('groupChatLabel'),
            hideEmptyGroups ? undefined : treeUniverse,
          )
        : [],
    [regularSessions, workspaces, groupByProject, sortKey, isZh, hideEmptyGroups, treeUniverse],
  );
  // 展开阶段落盘（PWA 生命周期记忆）：进会话再返回时组内已展开到哪一档原样恢复。
  useEffect(() => {
    writeStoredGroupSteps(groupSteps);
  }, [groupSteps]);
  // 工作区设置窗的数据源：该工作区下的**全部**会话（含置顶）——不能只看渲染出的
  // 组（`groups` 由非置顶会话构成，置顶成员会被漏掉）。
  const wsSessions = useMemo(() => {
    if (!wsMenu) return [];
    return visible.filter((s) => s.workspaceId === wsMenu.id);
  }, [wsMenu, visible]);
  // 目录清单三源兜底（用户实测踩坑：旧桌面只发 workspaceId + workspaceRoots，
  // 实体不带 folders，只认 folders 会让清单整块空白）：
  //   ① 新桌面下发的实体 folders（权威，含未开会话的空目录）；
  //   ② 会话 workspaceRoots 反推（旧桌面唯一可用来源）；
  //   ③ 会话 cwd 反推（连 workspaceRoots 都没有的极旧形态）。
  const wsDisplayFolders = useMemo(() => {
    if (!wsMenu) return [];
    if (wsMenu.folders && wsMenu.folders.length > 0) return wsMenu.folders;
    const seen = new Set<string>();
    for (const s of wsSessions) {
      if (s.workspaceRoots && s.workspaceRoots.length > 0) {
        for (const r of s.workspaceRoots) seen.add(baseName(r) || r);
      } else if (s.cwd) {
        seen.add(baseName(s.cwd) || s.cwd);
      }
    }
    return Array.from(seen);
  }, [wsMenu, wsSessions]);
  /** 设置窗的目录清单渲染（目录三源兜底逻辑的唯一一份）。 */
  const renderWsFolders = (): JSX.Element => (
    <div>
      <div className="mb-1.5 flex items-center justify-between px-0.5 text-[11px] font-medium" style={{ color: 'var(--ink-faint)' }}>
        <span>{t('workspaceFoldersTitle')}</span>
        {wsDisplayFolders.length > 0 && (
          <span className="rounded-full px-1.5 py-0.2 font-mono text-[9.5px] tabular-nums" style={{ background: 'var(--bg-active)', color: 'var(--ink-soft)' }}>
            {wsDisplayFolders.length}
          </span>
        )}
      </div>
      <div
        className="overflow-hidden rounded-2xl divide-y"
        style={{
          background: 'var(--bg-panel)',
          borderColor: 'color-mix(in srgb, var(--line) 35%, transparent)',
        }}
      >
        {wsDisplayFolders.length > 0 ? (
          wsDisplayFolders.map((f, i) => (
            <div key={`${f}-${i}`} className="flex items-center gap-2.5 px-3 py-2 text-[12.5px]" style={{ color: 'var(--ink)' }}>
              <span className="flex shrink-0 self-center text-ink-faint">
                <Ic name="folder" size={13} />
              </span>
              <span className="min-w-0 flex-1 truncate font-mono text-[12px]">{f}</span>
              {i === 0 && (
                <span
                  className="shrink-0 rounded-full px-1.5 py-0.5 text-[9.5px] font-medium"
                  style={{
                    background: 'color-mix(in srgb, var(--accent) 14%, transparent)',
                    color: 'var(--accent)',
                  }}
                >
                  {t('workspacePrimaryFolder')}
                </span>
              )}
            </div>
          ))
        ) : (
          <div className="px-3 py-2 text-[11.5px] text-ink-faint">
            {t('workspaceNoFolders')}
          </div>
        )}
      </div>
      <p className="mt-2 px-1 text-[10.5px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>
        {t('workspaceFoldersHint')}
      </p>
    </div>
  );
  // 非默认排序、切到平铺、关闭隐藏空组或开启仅看待合流视为筛选生效。
  const filterActive = sortKey !== 'updatedAt' || !groupByProject || pendingOnly || !hideEmptyGroups;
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
        refreshAll('manual'),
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
    随分区重置，但离开首页再回来会恢复离开前的 tab 与滚动位置。
    滚动条：触屏无 hover，全局桌面口径的 4px 滑块会**常驻显形**（契约 357），故显式挂
    `no-scrollbar` 彻底隐藏（手势/惯性滚动完整保留）；滚动条不再占位后原 `pr-3` + 4px
    槽位的对称补偿改由 `pr-4` 承担（左右各 16px，卡片宽度与旧版逐像素一致，且宽度恒定
    无抖动 —— 契约 96 的防抖目标由「没有滚动条」本身兑现，无需再预留槽位）。 */}
      <div
        ref={listRef}
        onScroll={handleHomeScroll}
        className={`view-enter no-scrollbar min-h-0 flex-1 space-y-2.5 overflow-y-auto pl-4 pr-4 py-2.5 pb-32 ${!sessionsLoaded ? 'flex min-h-full flex-col items-center justify-center' : ''}`}
        style={{
          WebkitMaskImage: (() => {
            const topPart = hasScrolledTop ? 'transparent 0px, #000 36px' : '#000 0px';
            const bottomPart = atListBottom ? '#000 100%' : '#000 calc(100% - 36px), transparent 100%';
            return `linear-gradient(to bottom, ${topPart}, ${bottomPart})`;
          })(),
          maskImage: (() => {
            const topPart = hasScrolledTop ? 'transparent 0px, #000 36px' : '#000 0px';
            const bottomPart = atListBottom ? '#000 100%' : '#000 calc(100% - 36px), transparent 100%';
            return `linear-gradient(to bottom, ${topPart}, ${bottomPart})`;
          })(),
        }}
      >
        {!sessionsLoaded ? (
            /* 连接建立中/列表未同步：等待态或 8s 恢复卡（见 ConnectionRecoveryCard） */
            <HomeConnectState />
          ) : filtered.length === 0 && approvals.length === 0 && visibleHomeRaces.length === 0 && selectInterruptedCronRuns(cronRuns).length === 0 ? (
            <Empty text={t('noSessions')} />
          ) : (
            <>
              {/* 活跃/待处理赛马专属条：
                  1. 存在多场（>=2）活跃赛马时：手风琴聚合卡片，默认紧凑单行，点击展开全量列表；
                  2. 仅 1 场活跃赛马时：保持单行直显，无多余层级；
                  3. 均支持左滑隐藏（SwipeRail），签名机制保障新进展自愈重现。 */}
              {visibleHomeRaces.length > 1 ? (() => {
                // 单次遍历聚合头部所需全部计数（此前 4 次独立遍历同一数组）。
                let runningCount = 0;
                let awaitingCount = 0;
                let failedCount = 0;
                let interruptedCount = 0;
                const resumableRaceIds: string[] = [];
                for (const r of visibleHomeRaces) {
                  if (r.error || raceTerminalNeedsAttention(r)) failedCount += 1;
                  else if (r.interrupted) interruptedCount += 1;
                  if (raceResumeDirectly(r)) resumableRaceIds.push(r.id);
                  if (r.awaitingDecision || r.awaitingFinalize) awaitingCount += 1;
                  if (isRaceRunning(r)) runningCount += 1;
                }

                return (
                  <SwipeRail
                    onDismiss={handleDismissAllVisibleRaces}
                    onUndoDismiss={handleUndoDismissAllVisibleRaces}
                    dismissToastText={t('raceNoticeDismissToast')}
                    dismissing={dismissingRaceNoticeSig === 'multi'}
                    className="rounded-[18px]"
                    style={{
                      background: 'color-mix(in srgb, var(--accent) 10%, var(--bg-panel))',
                      border: '1px solid color-mix(in srgb, var(--accent) 30%, transparent)',
                    }}
                  >
                    <div className="flex w-full flex-col">
                      {/* 卡片头部（点击切换展开/收起；有可直接恢复赛马时右侧并列批量恢复胶囊） */}
                      <div className="flex w-full items-center gap-1.5 pr-2.5">
                        <button
                          type="button"
                          onClick={() => {
                            haptics.impact('light');
                            setRacesExpanded(!racesExpanded);
                          }}
                          className="flex min-w-0 flex-1 items-center justify-between gap-2.5 py-2.5 pl-2.5 text-left transition active:opacity-90"
                          aria-expanded={racesExpanded}
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-2">
                            {/* 赛马图标圆片 */}
                            <span
                              className={`relative flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-all duration-300 ${
                                runningCount > 0 ? 'ring-1 ring-accent/35 shadow-sm' : ''
                              }`}
                              style={{ background: 'color-mix(in srgb, var(--accent) 16%, var(--bg-panel))' }}
                              aria-hidden
                            >
                              <span className="text-[14px] leading-none select-none">🏇</span>
                              {runningCount > 0 ? (
                                <PlanetOrbit targetSize={28} />
                              ) : awaitingCount > 0 ? (
                                <span className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-accent ring-1.5 ring-bg-panel animate-pulse" />
                              ) : failedCount > 0 ? (
                                <span className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-err ring-1.5 ring-bg-panel" />
                              ) : interruptedCount > 0 ? (
                                <span className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-warn ring-1.5 ring-bg-panel" />
                              ) : null}
                            </span>

                            {/* 头部标题与徽标：待决策（琥珀，最高优先）> 失败（红）> 打断（琥珀） */}
                            <div className="flex min-w-0 flex-1 items-center gap-1.5">
                              <span className="text-[12.5px] font-semibold text-ink">
                                {t('raceHomeMultiTitle', { n: visibleHomeRaces.length })}
                              </span>
                              {awaitingCount > 0 && (
                                <span className="rounded-md bg-warn/15 px-1.5 py-0.5 text-[10.5px] font-medium text-warn animate-pulse">
                                  {t('raceHomeMultiDecision', { n: awaitingCount })}
                                </span>
                              )}
                              {awaitingCount === 0 && failedCount > 0 && (
                                <span className="rounded-md bg-err/10 px-1.5 py-0.5 text-[10.5px] font-medium text-err">
                                  {t('raceHomeMultiAttention', { n: failedCount })}
                                </span>
                              )}
                              {awaitingCount === 0 && failedCount === 0 && interruptedCount > 0 && (
                                <span className="rounded-md bg-warn/15 px-1.5 py-0.5 text-[10.5px] font-medium text-warn">
                                  {t('raceHomeMultiAttention', { n: interruptedCount })}
                                </span>
                              )}
                            </div>
                          </div>

                          {/* 右侧展开/收起指示 */}
                          <span className="flex shrink-0 items-center gap-1 text-[11.5px] font-medium text-ink-faint">
                            <span>{racesExpanded ? t('raceHomeCollapse') : t('raceHomeExpand')}</span>
                            <ChevronDown
                              size={13}
                              className={`transition-transform duration-200 ${racesExpanded ? 'rotate-180' : ''}`}
                            />
                          </span>
                        </button>
                        <HomeRaceBatchResumeChip raceIds={resumableRaceIds} />
                      </div>

                      {/* 展开列表：CollapsibleGroup 0fr↔1fr 平滑动画。
                          限高内滚：一是防长列表把下方会话区顶出视口，二是
                          SwipeRail 离场动画（rail-row-out）首帧 max-height
                          为 320px —— 卡片总高必须低于它，否则左滑隐藏时
                          会先被钳到 320px 再收拢（高度跳变）。 */}
                      <CollapsibleGroup open={racesExpanded}>
                        <div className="no-scrollbar max-h-[232px] divide-y divide-line/30 overflow-y-auto overscroll-contain border-t border-line/25 px-1 pb-1 pt-0.5">
                          {visibleHomeRaces.map((r) => {
                            const isBusy = isRaceRunning(r);
                            const label = stageLabelForRace(r, t);
                            return (
                              <div key={r.id} className="flex w-full items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    haptics.impact('light');
                                    location.hash = `#race/${r.id}`;
                                  }}
                                  className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition active:bg-bg-hover/60"
                                >
                                  <div className="flex min-w-0 flex-1 items-center gap-2">
                                    {/* 单项状态指示 */}
                                    <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                                      {isBusy ? (
                                        <BrandSpinner size={12} color="var(--accent)" />
                                      ) : r.awaitingDecision || r.awaitingFinalize ? (
                                        <span className="h-2 w-2 rounded-full bg-accent animate-pulse" />
                                      ) : r.error || raceTerminalNeedsAttention(r) ? (
                                        <span className="h-2 w-2 rounded-full bg-err" />
                                      ) : r.interrupted ? (
                                        <span className="h-2 w-2 rounded-full bg-warn" />
                                      ) : (
                                        <span className="h-1.5 w-1.5 rounded-full bg-line" />
                                      )}
                                    </span>
                                    <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink">
                                      {r.prompt}
                                    </span>
                                  </div>
                                  <span
                                    className={`flex shrink-0 items-center gap-0.5 text-[11px] font-semibold ${
                                      r.awaitingDecision || r.awaitingFinalize ? 'text-warn' : 'text-accent'
                                    }`}
                                  >
                                    <span>{label}</span>
                                    <ArrowUpRight size={11} className="opacity-75" />
                                  </span>
                                </button>
                                {raceResumeDirectly(r) && (
                                  <div className="pr-1.5 shrink-0">
                                    <HomeRaceResumeChip raceId={r.id} />
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </CollapsibleGroup>
                    </div>
                  </SwipeRail>
                );
              })() : homeRaceNotice ? (() => {
                const raceBusy = isRaceRunning(homeRaceNotice);
                const stageLabel = stageLabelForRace(homeRaceNotice, t);

                return (
                  <SwipeRail
                    onDismiss={handleDismissRaceNotice}
                    onUndoDismiss={handleUndoRaceNoticeDismiss}
                    dismissToastText={t('raceNoticeDismissToast')}
                    dismissing={dismissingRaceNotice}
                    className="rounded-[18px]"
                    style={{
                      background: 'color-mix(in srgb, var(--accent) 10%, var(--bg-panel))',
                      border: '1px solid color-mix(in srgb, var(--accent) 30%, transparent)',
                    }}
                  >
                  {(() => {
                    const mainBtn = (
                      <button
                        type="button"
                        onClick={() => {
                          haptics.impact('light');
                          location.hash = `#race/${homeRaceNotice.id}`;
                        }}
                        className={raceResumeDirectly(homeRaceNotice)
                          ? 'flex min-w-0 flex-1 items-center justify-between gap-2 text-left transition active:opacity-90'
                          : 'flex w-full items-center justify-between gap-2.5 p-2.5 text-left transition active:opacity-90'}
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
                              <PlanetOrbit targetSize={28} />
                            ) : homeRaceNotice.error || raceTerminalNeedsAttention(homeRaceNotice) ? (
                              <span className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-err ring-1.5 ring-bg-panel" />
                            ) : homeRaceNotice.interrupted ? (
                              <span className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-warn ring-1.5 ring-bg-panel" />
                            ) : homeRaceNotice.awaitingDecision || homeRaceNotice.awaitingFinalize ? (
                              <span className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-accent ring-1.5 ring-bg-panel animate-pulse" />
                            ) : null}
                          </span>

                          {/* 赛马任务标题：居中独占主要横向视口 */}
                          <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-ink">
                            {homeRaceNotice.prompt}
                          </span>
                        </div>

                        {/* 右侧环节名：精炼呈现当前环节并保留直达箭头 */}
                        <span className="flex shrink-0 items-center gap-0.5 text-[11.5px] font-semibold text-accent">
                          <span>{stageLabel}</span>
                          <ArrowUpRight size={12} className="opacity-75" />
                        </span>
                      </button>
                    );
                    if (raceResumeDirectly(homeRaceNotice)) {
                      return (
                        <div className="flex w-full items-center gap-2 p-2.5">
                          {mainBtn}
                          <HomeRaceResumeChip raceId={homeRaceNotice.id} />
                        </div>
                      );
                    }
                    return mainBtn;
                  })()}
                  </SwipeRail>
                );
              })() : null}
              {/* 待审批动态提醒卡片：有待审批或待提问时在会话列表最顶部自然浮现 */}
              {approvals.length > 0 && (
                <div
                  className="overflow-hidden rounded-[18px] p-2.5 transition-all duration-200"
                  style={{
                    background: 'color-mix(in srgb, var(--accent) 10%, var(--bg-panel))',
                    border: '1px solid color-mix(in srgb, var(--accent) 32%, transparent)',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => void openApprovalTarget()}
                    className="flex w-full items-center justify-between gap-2 px-1 text-left transition active:scale-[0.99]"
                  >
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
                  </button>
                  <div className="mt-2 space-y-1">
                    {approvals.slice(0, 3).map((a) => {
                      const sess = sessions.find((s) => s.id === a.sessionId);
                      return (
                        <button
                          key={`${a.sessionId}/${a.requestId}`}
                          type="button"
                          onClick={() => void openApprovalTarget(a)}
                          className="flex w-full items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-[12px] transition active:scale-[0.98] active:bg-bg-hover"
                          style={{
                            background: 'color-mix(in srgb, var(--bg-panel) 75%, transparent)',
                            color: 'var(--ink)',
                          }}
                        >
                          <span className="min-w-0 flex-1 truncate font-medium">
                            {sess?.title || a.title || t('pendingApprovalItem')}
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

              {/* 重启中断任务聚合恢复卡：汇总未归档中断会话与未完成的定时批量运行 */}
              <InterruptedTasksCard
                onOpenSession={(id) => {
                  location.hash = `#session/${id}`;
                }}
              />

            {groupByProject ? (
              <div className="space-y-2">
              {pinnedSessions.length > 0 && (
                <PinnedGroup
                  sessions={pinnedSessions}
                  allSessions={treeUniverse}
                  collapsed={Boolean(collapsedGroups[PINNED_GROUP_KEY])}
                  onToggle={() => toggleGroup(PINNED_GROUP_KEY)}
                  collapsedBranches={collapsedBranches}
                  onToggleBranch={toggleBranch}
                  label={t('pinnedChats')}
                />
              )}
              {groups.map((g) => (
                <div key={g.key} className="overflow-hidden rounded-sheet">
                  {(() => {
                    const roots = g.sessions.flatMap((x) => x.workspaceRoots ?? (x.cwd ? [x.cwd] : []));
                    const fallbackFolders = Array.from(new Set(roots.map((r) => baseName(r) || r)));
                    const wsFound = g.workspaceId ? workspaces.find((w) => w.id === g.workspaceId) : undefined;
                    const wsFolders = wsFound?.folders && wsFound.folders.length > 0
                      ? wsFound.folders
                      : fallbackFolders;
                    const ws = g.workspaceId
                      ? (wsFound ?? {
                          id: g.workspaceId,
                          name: g.label,
                          folderCount: wsFolders.length || (g.folderCount ?? 0),
                          folders: wsFolders,
                        })
                      : undefined;
                    const swipeKey = `ws-head:${g.key}`;
                    /** 组头动作目标：项目组下发真实 cwd（group.cwd，严禁从归一化 key 反解）；
                     *  工作区组下发 workspaceId（主目录仅用于面板副标题展示，路径不外发）；
                     *  聊天组无目录（不下发任何目标字段），只带组名供面板标题点名。 */
                    const actionTarget: GroupNewChatTarget | null =
                      g.kind === 'workspace' && g.workspaceId
                        ? {
                            kind: 'workspace',
                            workspaceId: g.workspaceId,
                            name: g.label,
                            firstFolder: wsFolders[0] ?? (roots[0] ? baseName(roots[0]) || roots[0] : undefined),
                            folderCount: wsFolders.length || (g.folderCount ?? 0),
                            folders: wsFolders,
                          }
                        : g.kind === 'project' && g.cwd
                          ? { kind: 'project', cwd: g.cwd, name: g.label }
                          : g.kind === 'chat'
                            ? { kind: 'chat', name: g.label }
                            : null;
                    return (
                      <PositionGroupHeader
                        group={g}
                        collapsed={Boolean(collapsedGroups[g.key])}
                        onToggle={() => {
                          toggleGroup(g.key);
                          if (!collapsedGroups[g.key]) {
                            setGroupSteps((prev) => (prev[g.key] ? { ...prev, [g.key]: 0 } : prev));
                          }
                        }}
                        onOpenSettings={
                          ws
                            ? () => {
                                setActiveSwipeId(null);
                                setWsMenu(ws);
                              }
                            : undefined
                        }
                        onNewChat={actionTarget ? () => openGroupNewChat(actionTarget) : undefined}
                        swipeOpen={activeSwipeId === swipeKey}
                        onSwipeOpenChange={(open) => setActiveSwipeId(open ? swipeKey : null)}
                        bgRunning={bgRunning}
                      />
                    );
                  })()}
                  <CollapsibleGroup open={!collapsedGroups[g.key]}>
                    <div className="mt-1.5 space-y-2 pl-1">
                      <SessionListRows
                        sessions={g.sessions}
                        allSessions={treeUniverse}
                        collapsedBranches={collapsedBranches}
                        onToggleBranch={toggleBranch}
                        hideFolder
                        step={groupSteps[g.key] ?? 0}
                        onExpandStep={() => {
                          setGroupSteps((prev) => ({
                            ...prev,
                            [g.key]: Math.min(TREE_ALL_STEP, (prev[g.key] ?? 0) + 1),
                          }));
                        }}
                        onCollapseReset={() => {
                          setGroupSteps((prev) => ({ ...prev, [g.key]: 0 }));
                        }}
                        isSessionActive={isSessionActive}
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
                allSessions={treeUniverse}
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
      aria-label={t('searchSessions')}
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
      aria-label={t('sortAndView')}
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
      aria-label={t('newChat')}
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

      {/* 组头「在此新建对话」预置面板：引擎选择器 + DSH 模式附翼 + worktree 开关 + 金色主按钮。
          与 FAB 新建抽屉同源（共用 createCache / createSession / trustAsk / 非 git 降级链），
          仅把目标从「三卡选一」收敛为已定的项目 cwd / 工作区 workspaceId / 聊天组的普通聊天。 */}
      <Sheet open={!!groupNewChat} onClose={() => setGroupNewChat(null)} dock>
        <div className="flex items-start justify-between px-4 pb-2 pt-3">
          <div className="min-w-0 flex-1 pr-2">
            <div className="flex items-center gap-1.5 text-[13px] font-medium">
              <span className="shrink-0 self-center" style={{ color: 'var(--accent)' }}>
                <StarGlyph size={13} />
              </span>
              <span className="min-w-0 truncate" style={{ color: 'var(--ink)' }}>
                {groupNewChatShown ? t('newChatIn', { name: groupNewChatShown.name }) : t('newChat')}
              </span>
            </div>
            {groupNewChatShown?.kind === 'project' ? (
              <div className="mt-0.5 truncate font-mono text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
                {groupNewChatShown.cwd}
              </div>
            ) : groupNewChatShown?.kind === 'workspace' ? (
              (() => {
                const folders = groupNewChatShown.folders && groupNewChatShown.folders.length > 0
                  ? groupNewChatShown.folders
                  : (groupNewChatShown.firstFolder ? [groupNewChatShown.firstFolder] : []);
                if (folders.length === 0) {
                  return (
                    <div className="mt-0.5 truncate font-mono text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
                      {t('newChatInWorkspaceHint', { first: '-', n: groupNewChatShown.folderCount })}
                    </div>
                  );
                }
                const primary = folders[0];
                const rest = folders.slice(1);
                return (
                  <div className="mt-1 flex items-center gap-1.5 overflow-x-auto no-scrollbar py-0.5 text-[10.5px]">
                    <span
                      className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[10px] font-medium"
                      style={{
                        background: 'color-mix(in srgb, var(--accent) 14%, transparent)',
                        color: 'var(--accent)',
                      }}
                      title={primary}
                    >
                      <span className="text-[9px] font-normal opacity-80">{t('workspacePrimaryFolder')} </span>
                      <span className="max-w-[120px] truncate">{primary}</span>
                    </span>
                    {rest.map((f, i) => (
                      <span
                        key={`${f}-${i}`}
                        className="inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 font-mono text-[10px]"
                        style={{
                          background: 'var(--bg-input)',
                          color: 'var(--ink-soft)',
                        }}
                        title={f}
                      >
                        <span className="max-w-[120px] truncate">{f}</span>
                      </span>
                    ))}
                    {groupNewChatShown.folderCount > 0 && (
                      <span className="shrink-0 font-mono text-[10px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
                        {isZh ? `共 ${groupNewChatShown.folderCount} 个目录` : `${groupNewChatShown.folderCount} folders`}
                      </span>
                    )}
                  </div>
                );
              })()
            ) : null}
          </div>
          <button
            type="button"
            onClick={() => setGroupNewChat(null)}
            aria-label={t('close')}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
          >
            <X size={16} />
          </button>
        </div>
        <div className="px-4 pb-3">
          {engines.length === 0 ? (
            <div
              className="flex items-center justify-center gap-2 rounded-xl px-3 py-3 text-[12px]"
              style={{ border: '1px dashed var(--line)', color: 'var(--ink-faint)' }}
            >
              {enginesLoading && <BrandSpinner size={13} color="var(--accent)" />} {t('loadingEngines')}
            </div>
          ) : (
            <EnginePicker
              engines={engines}
              engineId={engineId}
              onSelect={setEngineId}
              agentPreset={effectiveAgentPreset}
              dshPresets={dshPresets}
              onSelectPreset={setAgentPreset}
            />
          )}
        </div>
        {groupNewChatShown?.kind !== 'chat' && (
          <div className="px-4 pb-3">
            <WorktreeToggle checked={worktreeOn} onChange={handleWorktreeToggle} available={true} />
          </div>
        )}
        {trustAsk && (
          <div className="mx-4 mb-3 rounded-xl px-3 py-2.5" style={{ border: '1px solid var(--warn, #d97706)', background: 'var(--bg-input)' }}>
            <div className="text-[12px] font-medium">{t('folderNotTrusted')}</div>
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
        <div className="px-4 pb-4" style={{ paddingBottom: 'max(16px, env(safe-area-inset-bottom, 0px))' }}>
          <button
            type="button"
            disabled={!engineId || creating}
            onClick={() => {
              const target = groupNewChat;
              if (!target) return;
              if (target.kind === 'workspace') {
                void createSession({ cwd: '', workspaceId: target.workspaceId, worktree: worktreeOn }, target.name);
              } else if (target.kind === 'chat') {
                // 聊天组无目录：与会话页 FAB 的 Chat 卡同源 —— 不下发 cwd / workspaceId / worktree。
                void createSession({});
              } else {
                void createSession({ cwd: target.cwd, worktree: worktreeOn }, target.name);
              }
            }}
            className="flex w-full items-center justify-center gap-2 rounded-2xl py-3 text-[13.5px] font-medium text-white shadow-sm transition active:scale-[0.98] disabled:opacity-50"
            style={{ background: 'var(--accent)' }}
          >
            {creating ? <BrandSpinner size={14} color="#fff" /> : <StarGlyph size={14} />}
            {creating
              ? (creatingTarget?.name ? t('creatingNamed', { name: creatingTarget.name }) : t('creating'))
              : t('startChat')}
          </button>
        </div>
      </Sheet>

      {/* 工作区设置框（仅由组行**左滑**露出的 ⚙ 圆钮 / 左滑深滑贯穿打开）：
          目录清单 + 重命名。「×N」微标不再走这里（它只弹只读目录清单，见下一个 Sheet）。 */}
      <Sheet open={!!wsMenu} onClose={() => setWsMenu(null)} cardClassName="rounded-[22px]">
        {/* 标题栏：左侧图标 + 工作区名 + 弱化微胶囊「重命名」+ 右侧关闭 ✕ */}
        <div className="mb-3 flex items-center justify-between">
          <div className="flex min-w-0 flex-1 items-center gap-2 pr-2">
            <span className="flex shrink-0 self-center" style={{ color: 'var(--accent)' }}>
              <Ic name="layers" size={15} />
            </span>
            <span className="min-w-0 truncate text-[14px] font-semibold" style={{ color: 'var(--ink)' }}>
              {wsMenu?.name ?? t('workspaceSettings')}
            </span>
            <button
              type="button"
              onClick={() => wsMenu && openWsRename(wsMenu)}
              aria-label={t('rename')}
              title={t('rename')}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-90"
            >
              <Pencil size={13} />
            </button>
          </div>
          <button
            type="button"
            onClick={() => setWsMenu(null)}
            aria-label={t('close')}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
          >
            <X size={15} />
          </button>
        </div>

        {/* 包含的项目目录列表（iOS Inset Grouped 一体化无框风格） */}
        {renderWsFolders()}
      </Sheet>

      {/* 重命名工作区：编辑类弹层不做点击外部关闭（防误触丢输入） */}
      <Sheet open={!!wsRenaming} onClose={() => setWsRenaming(null)} dismissable={false}>
        <div className="mb-2 flex items-center justify-between text-[13px] font-medium" style={{ color: 'var(--ink)' }}>
          <span>{t('workspaceRenameTitle')}</span>
          <button
            type="button"
            onClick={() => setWsRenaming(null)}
            aria-label={t('close')}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
          >
            <X size={15} />
          </button>
        </div>
        <input
          ref={renameInputRef}
          type="text"
          value={wsRenameDraft}
          maxLength={80}
          onChange={(e) => setWsRenameDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void confirmWsRename();
          }}
          placeholder={t('workspaceNamePlaceholder')}
          className="w-full rounded-xl px-3 py-2 text-[13px] outline-none transition"
          style={{ background: 'var(--bg-input)', border: '1px solid var(--line)', color: 'var(--ink)' }}
        />
        <p className="mt-1.5 text-[10.5px] leading-4" style={{ color: 'var(--ink-faint)' }}>
          {t('workspaceRenameSync')}
        </p>
        <div className="mt-3 flex justify-end gap-2">
          <button
            type="button"
            onClick={() => setWsRenaming(null)}
            className="rounded-full px-3.5 py-1.5 text-[12.5px] font-medium transition active:scale-95"
            style={{ background: 'var(--bg-panel)', color: 'var(--ink-soft)' }}
          >
            {t('cancel')}
          </button>
          <button
            type="button"
            disabled={!wsRenameDraft.trim() || wsBusy}
            onClick={() => void confirmWsRename()}
            className="flex items-center gap-1 rounded-full px-4 py-1.5 text-[12.5px] font-medium text-white transition active:scale-95 disabled:opacity-40"
            style={{ background: 'var(--accent)' }}
          >
            {wsBusy ? <BrandSpinner size={12} color="#fff" /> : t('confirm')}
          </button>
        </div>
      </Sheet>

      {/* 排序/筛选弹层：点击右侧筛选图标弹出，复用桌面 FilterMenu 的轻量交互 */}
      <HomeFilterSheet
        open={sortOpen}
        onClose={() => setSortOpen(false)}
        groupByProject={groupByProject}
        onGroupByProjectChange={setGroupByProject}
        sortKey={sortKey}
        onSortKeyChange={setSortKey}
        pendingOnly={pendingOnly}
        onPendingOnlyChange={setPendingOnly}
        hideEmptyGroups={hideEmptyGroups}
        onHideEmptyGroupsChange={setHideEmptyGroups}
        filterActive={filterActive}
        onReset={() => {
          setGroupByProject(true);
          setSortKey('updatedAt');
          setPendingOnly(false);
          setHideEmptyGroups(true);
        }}
      />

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
              {enginesLoading && <BrandSpinner size={13} color="var(--accent)" />} {t('loadingEngines')}
            </div>
          ) : (
            <EnginePicker
              engines={engines}
              engineId={engineId}
              onSelect={setEngineId}
              agentPreset={effectiveAgentPreset}
              dshPresets={dshPresets}
              onSelectPreset={setAgentPreset}
            />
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
                {creatingTarget?.kind === 'chat' ? t('creating') : t('chatNoFolder')}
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
                {t('browseProjectFolder')}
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
                {t('noProjectsHint')}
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
                        {isThisCreating ? t('creating') : t('workspaceFolderCount', { n: w.folderCount })}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {trustAsk && (
            <div className="view-enter rounded-xl px-3 py-2.5" style={{ border: '1px solid var(--warn, #d97706)', background: 'var(--bg-input)' }}>
              <div className="text-[12px] font-medium">{t('folderNotTrusted')}</div>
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
                ? (creatingTarget?.name ? t('preparingWorktreeNamed', { name: creatingTarget.name }) : t('worktreePreparing'))
                : (creatingTarget?.name ? t('creatingNamed', { name: creatingTarget.name }) : t('creating'))}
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
