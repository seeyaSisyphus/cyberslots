/**
 * MissionControl — One-Man Army 看板（无活动会话时的首页）。
 * 双区工作台（活跃工作台自适应双列平铺 + 成果流水线）
 * + 赛马泳道 + cron 任务条 + 键盘流（j/k/Enter/a/s）。
 * 所有卡面操作都不必切入会话；纯增量渲染，不触碰消息持久化路径。
 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlarmClock,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  CircleCheck,
  Info,
  Layers,
  LayoutDashboard,
  ListChecks,
  MessageSquare,
  OctagonX,
  Play,
  X,
  Zap,
} from 'lucide-react';

import { isSidecarBlobRef, type CronRun, type CronTask, type SessionMeta } from '@shared/types';
import { resolveRaceWorkflowMode } from '@shared/race';
import { RACE_FLOW_SPECS } from '@shared/raceFlow';
import type { RaceViewModel } from '@shared/raceViewModel';
import { computeFamilyTimestamps, withDerivedFamilyNodes } from '@shared/sessionFamily';
import { isSessionUnreadVisible, NO_HOST_RACE, resolveSessionActivity } from '@shared/sessionActivity';
import { hasActiveBackgroundWork } from '@shared/toolPresentation';
import { useChatStore } from '../../store/chatStore';
import { useExecTranscriptStore } from '../../store/execTranscriptStore';
import { useRaceStore } from '../../store/raceStore';
import { useXAgentStore } from '../../store/xagentStore';
import { raceStageKey, useT } from '../../i18n';
import { anyOverlayOpen } from '../../shortcuts';
import { LayerScopeProvider } from '../../layers/LayerScope';
import SessionCard, { defaultAllowOption, findPendingRequest } from './SessionCard';
import { LiveSessionCard } from './LiveSessionCard';
import { MissionControlQuickZoom } from './MissionControlQuickZoom';
import { useBoardLaneTransitions } from './useBoardLaneTransitions';
import { useCardGridFlip } from './useCardGridFlip';
import { useViewportHydration, type LiveHydrationCandidate } from './useViewportHydration';
import type { ComposerHandoverState } from '../Composer';
import DialogFrame from '../DialogFrame';
import ExecTranscriptModalHost from '../ExecTranscriptModalHost';
import { SlideTabs } from '../SlideTabs';
import { SwarmBoardModalHost } from '../SwarmRail';
import {
  boardSessionLane,
  collectBoardActiveSessionIds,
  isBoardCandidateSession,
  selectBoardSessions,
} from '@shared/boardSessions';
import { HOLD_GRACE_POINTER_MS } from '@shared/boardTransitions';
import { buildDuplicateCardDisambiguations, type CardDisambiguation } from './cardDisambiguation';
import { taskTargetIds } from '@shared/cronTargets';
import { useBackgroundRunningIds } from '../../hooks/useBackgroundRunningIds';
import { RunDetailModal } from '../cron/RunDetailModal';
import { BrandHero, BrandSpinner } from '../brand';
import { RaceHorse } from '../RaceHorse';
import { fmtEta, nextRunAtAny } from './cronNext';
import { Tip } from '../Tip';
import { ACTIVITY_TEXT_AXIS_PL } from '../RowIconSlot';
import { applySessionLinkZoomHandover, type ZoomHandoverDraftStore } from '../../utils/sessionDrag';

/** 键盘流游标项：会话卡或赛马决策卡。 */
interface FlatItem {
  key: string;
  kind: 'session' | 'race';
  id: string;
}

type RatioPreset = '2:1' | '1:1' | '1:2';
type ViewMode = 'overview' | 'live';

interface ComposerOwnerState {
  sessionId: string;
  host: 'grid' | 'zoom';
  promotedFromGrid?: boolean;
}

interface ComposerHandoverSnapshot {
  goalMode: boolean;
  swarmMode: boolean;
  caretOffset: number | null;
}

const MC_RATIO_STORAGE_KEY = 'cyberslots:mc-ratio';
const MC_VIEW_STORAGE_KEY = 'cyberslots:mc-view';
const DONE_DISPLAY_CAP = 30;

const RATIO_FLEX_CLASSES: Record<RatioPreset, { left: string; right: string }> = {
  '2:1': { left: 'flex-[2]', right: 'flex-[1]' },
  '1:1': { left: 'flex-1', right: 'flex-1' },
  '1:2': { left: 'flex-[1]', right: 'flex-[2]' },
};

function readStoredRatio(): RatioPreset {
  try {
    const v = localStorage.getItem(MC_RATIO_STORAGE_KEY);
    if (v === '2:1' || v === '1:1' || v === '1:2') return v;
  } catch {
    // 忽略存储异常，回落默认比例
  }
  return '2:1';
}

function readStoredViewMode(): ViewMode {
  try {
    const v = localStorage.getItem(MC_VIEW_STORAGE_KEY);
    if (v === 'overview' || v === 'live') return v;
  } catch {
    // 忽略存储异常，回落默认视图
  }
  return 'overview';
}

/** done 列懒水合帽 — 只有前 N 张卡拉取历史做成果摘要（免 pin，淘汰后保轻量摘要）。 */
const DONE_HYDRATE_CAP = 12;
/** interrupted 列懒水合帽 — 限制冷启批量拉取，避免 16+ 中断会话同时灌入历史堆。 */
const INTERRUPTED_HYDRATE_CAP = 8;

/**
 * 进行中泳道的稳定排序：只有「新成员」置顶，已在列内的会话保持相对顺序不动。
 * 并行会话每回合开始的排序键抖动不再让列内卡片反复换位（滚动阅读不受惊扰）。
 * 新成员（首次进入本列 / 离开后重新进入）按家族时间戳降序排在最前（子分支
 * 开跑 = 该树最新活动，整棵树的新成员排最前），老成员沿用上一次顺序。
 * 老成员返回的是 `next` 里的最新 meta 快照 —— 只借 prev 记顺序，不沿用旧状态，
 * 否则卡片进入本列后 status/标题等变化会一直被旧对象冻结（如续跑卡永远显示「启动中」）。
 * 纯函数，prev 取自组件 ref，导出供单测。
 * familyTimes 由调用方按全量会话传入（家族宇宙含被滤掉的 sidechat/赛马角色），
 * 缺省时按本列成员自行推导（单测/无外部宇宙场景）。
 */
export function stableRunningOrder(prev: SessionMeta[], next: SessionMeta[], familyTimes?: Map<string, number>): SessionMeta[] {
  const nextById = new Map(next.map((s) => [s.id, s]));
  const keptIds = new Set<string>();
  const kept: SessionMeta[] = [];
  for (const s of prev) {
    const fresh = nextById.get(s.id);
    if (!fresh) continue;
    keptIds.add(s.id);
    kept.push(fresh);
  }
  const ft = familyTimes ?? computeFamilyTimestamps(next);
  const fresh = next
    .filter((s) => !keptIds.has(s.id))
    .sort((a, b) => (ft.get(b.id) ?? b.updatedAt) - (ft.get(a.id) ?? a.updatedAt));
  return [...fresh, ...kept];
}

/**
 * 最近完成列排序键：按「完成时刻」降序（刚完成的在队首）。
 * 不能用（家族）排序时间 —— 排序期冒泡会让分支所在整棵树浮上来，且
 * updatedAt 会被已读/改名/切模型等展示态操作刷新，早完成的会话可能因此
 * 被顶到刚完成的之上。completedAt 缺省（旧数据 / 从未跑完回合）回落
 * updatedAt。导出供单测。
 */
export function byCompletionDesc(a: SessionMeta, b: SessionMeta): number {
  return (b.completedAt ?? b.updatedAt) - (a.completedAt ?? a.updatedAt);
}

/** 看板原始分桶（排序前）。starting 是引擎生命周期状态，不是对话回合在途：
 *  只有 running、发送/主进程投递在途，或引擎侧后台任务仍存活/待接续（`bgRunning`）
 *  才进 running 桶；其余会话须有完成记录才进 done 桶，空对话不属于任务看板的任何泳道。 */
export interface BoardPartition {
  running: SessionMeta[];
  inbox: SessionMeta[];
  interrupted: SessionMeta[];
  done: SessionMeta[];
}

const EMPTY_BG: ReadonlySet<string> = new Set();

export function partitionBoardSessions(
  sessions: SessionMeta[],
  sending: Record<string, boolean>,
  dispatching: Record<string, boolean>,
  bgRunning: ReadonlySet<string> = EMPTY_BG,
): BoardPartition {
  const running: SessionMeta[] = [];
  const inbox: SessionMeta[] = [];
  const interrupted: SessionMeta[] = [];
  const done: SessionMeta[] = [];
  for (const s of sessions) {
    // 普通会话泳道绝不叠加宿主赛马：显式 NO_HOST_RACE，只取共享核的
    // inFlight / bgRunning 与本体状态（赛马另有 liveRaces 独立条带）。
    const activity = resolveSessionActivity({
      status: s.status,
      sending: Boolean(sending[s.id]),
      dispatching: Boolean(dispatching[s.id]),
      bgActive: bgRunning.has(s.id),
      interrupted: Boolean(s.interrupted),
      hostRace: NO_HOST_RACE,
    });
    const lane = boardSessionLane(s, activity.inFlight, activity.bgRunning);
    if (lane === 'inbox') inbox.push(s);
    else if (lane === 'interrupted') interrupted.push(s);
    else if (lane === 'running') running.push(s);
    else if (lane === 'done') done.push(s);
  }
  return { running, inbox, interrupted, done };
}

/** 若目标会话仍标有 unread，在保留 interrupted 标记的前提下同步消未读。 */
function markMissionSessionReadIfUnread(sessionId: string): void {
  const cs = useChatStore.getState();
  const meta = cs.sessions.find((m) => m.id === sessionId);
  if (meta?.unread) {
    void cs.markSessionRead(sessionId, { keepInterrupted: true });
  }
}

export default function MissionControl(): JSX.Element {
  const t = useT();
  const sessions = useChatStore((s) => s.sessions);
  const sending = useChatStore((s) => s.sending);
  // 主进程侧投递在途（cron/赛马等来源无 sending）——同样归入「进行中」泳道。
  const dispatching = useChatStore((s) => s.dispatching);
  const cancelling = useChatStore((s) => s.cancelling);
  const missionZoomSessionId = useChatStore((s) => s.missionZoomSessionId);
  const execTargetSessionId = useExecTranscriptStore((s) => s.target?.sessionId ?? null);
  // 引擎侧后台任务仍存活/待接续的会话：回合已收尾但工作没结束，看板必须留在
  // 「活跃工作台」（主进程同样不盖 completedAt、不发完成通知，见 SessionManager）。
  const bgRunning = useBackgroundRunningIds();
  const xagentSignals = useXAgentStore((s) => s.parentSignals);
  const races = useRaceStore((s) => s.races);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [confirmStopAll, setConfirmStopAll] = useState(false);
  const [resumeAllBusy, setResumeAllBusy] = useState(false);
  const [ratioPreset, setRatioPreset] = useState<RatioPreset>(readStoredRatio);
  const [viewMode, setViewMode] = useState<ViewMode>(readStoredViewMode);
  const [viewSwapGen, setViewSwapGen] = useState(0);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [composerOwner, setComposerOwner] = useState<ComposerOwnerState | null>(null);
  const [handoverState, setHandoverState] = useState<ComposerHandoverSnapshot | null>(null);
  const [retainedLeaseIds, setRetainedLeaseIds] = useState<ReadonlySet<string>>(() => new Set());
  const leaseSourcesRef = useRef<Map<string, Set<'pointer' | 'focus'>>>(new Map());
  const leaseReleaseTimersRef = useRef<Map<string, { timer: ReturnType<typeof setTimeout>; gen: number }>>(new Map());
  const handoverRef = useRef<(() => ComposerHandoverState) | null>(null);
  const composerOwnerRef = useRef(composerOwner);
  composerOwnerRef.current = composerOwner;
  const viewModeRef = useRef(viewMode);
  viewModeRef.current = viewMode;
  const leftScrollRef = useRef<HTMLDivElement | null>(null);
  const rightScrollRef = useRef<HTMLDivElement | null>(null);
  // ------------------------------------------------------------ grouping

  // 参与 chained 切引擎边的候选会话集合：仅对处于链内的成员维持交互暂留，
  // 悬停/离开普通独立卡片时零额外 state 更新与零全量看板重算。
  const chainedMemberIds = useMemo(() => {
    const candidates = sessions.filter(isBoardCandidateSession);
    const candidateIds = new Set(candidates.map((s) => s.id));
    const members = new Set<string>();
    for (const s of candidates) {
      if (s.chained && s.parentId && candidateIds.has(s.parentId)) {
        members.add(s.id);
        members.add(s.parentId);
      }
    }
    return members;
  }, [sessions]);
  const chainedMemberIdsRef = useRef<ReadonlySet<string>>(chainedMemberIds);
  useLayoutEffect(() => {
    chainedMemberIdsRef.current = chainedMemberIds;
  }, [chainedMemberIds]);

  // 切引擎 chained 分支折叠规则：仍有活跃成员（running / awaiting / 发送或投递在途 /
  // 后台运行中）时按 sessionId 全部保留，确保 Active Tasks 与 Stop all 不漏掉任何运行中会话；
  // 同链另一成员仍在跑时，持有 Composer / QuickZoom / 悬停焦点租约的链内成员也暂留 visible，
  // 避免刚结束就被立刻拆掉输入框、弹窗或打断 hover 点击（归档/删除仍由候选谓词立即过滤）。
  const activeSessionIds = useMemo(() => {
    const base = collectBoardActiveSessionIds(sessions, sending, dispatching, bgRunning);
    if (chainedMemberIds.size === 0) return base;
    const composerChained = composerOwner?.sessionId && chainedMemberIds.has(composerOwner.sessionId)
      ? composerOwner.sessionId
      : null;
    const zoomChained = missionZoomSessionId && chainedMemberIds.has(missionZoomSessionId)
      ? missionZoomSessionId
      : null;
    let hasRetained = false;
    for (const id of retainedLeaseIds) {
      if (chainedMemberIds.has(id)) {
        hasRetained = true;
        break;
      }
    }
    if (!composerChained && !zoomChained && !hasRetained) return base;
    const ids = new Set<string>(base);
    if (composerChained) ids.add(composerChained);
    if (zoomChained) ids.add(zoomChained);
    for (const id of retainedLeaseIds) {
      if (chainedMemberIds.has(id)) ids.add(id);
    }
    return ids;
  }, [
    sessions,
    sending,
    dispatching,
    bgRunning,
    chainedMemberIds,
    composerOwner?.sessionId,
    missionZoomSessionId,
    retainedLeaseIds,
  ]);
  const visible = useMemo(
    () => selectBoardSessions(sessions, activeSessionIds ? { activeIds: activeSessionIds } : undefined),
    [sessions, activeSessionIds],
  );
  const visibleIdSet = useMemo(() => new Set(visible.map((s) => s.id)), [visible]);

  // 宿主对话已归档或已删除的赛马一并收纳（不进泳道/待办），还原宿主后自动回来。
  const liveSessionIds = useMemo(() => new Set(sessions.filter((s) => !s.archived).map((s) => s.id)), [sessions]);
  const isHostHidden = (g: RaceViewModel): boolean => !!g.parentSessionId && !liveSessionIds.has(g.parentSessionId);

  // 家族时间戳：子分支活动把整棵树浮上来，但父卡自身时间保持真实。
  // 必须基于全量 sessions 计算 —— 看板已折叠 chained 祖先、滤掉赛马角色/
  // sidechat/归档成员，这些不可见子孙的活动仍应把父卡顶到最新（与侧栏/
  // 托盘同口径：家族宇宙 = 全量会话，展示子集只做呈现）。
  const familyTimes = useMemo(
    () => computeFamilyTimestamps(withDerivedFamilyNodes(sessions, xagentSignals, '__xagent__')),
    [sessions, xagentSignals],
  );

  // 权威分区 + 排序（在 30 条截断之前），供租约状态机与未读统计共用。
  const authoritative = useMemo(() => {
    const { running, inbox, interrupted, done } = partitionBoardSessions(visible, sending, dispatching, bgRunning);
    const byUpdated = (a: SessionMeta, b: SessionMeta): number =>
      (familyTimes.get(b.id) ?? b.updatedAt) - (familyTimes.get(a.id) ?? a.updatedAt);
    inbox.sort(byUpdated);
    interrupted.sort(byUpdated);
    done.sort(byCompletionDesc);
    return { inbox, interrupted, running, doneAll: done };
  }, [visible, sending, dispatching, bgRunning, familyTimes]);

  const transitions = useBoardLaneTransitions(authoritative, {
    composerOwnerSessionId: composerOwner?.sessionId ?? null,
    zoomSessionId: missionZoomSessionId,
  });

  // 进行中泳道稳定排序的上一次快照 — 跨渲染记住列内相对顺序，
  // 新成员才置顶、老成员不动（避免并行会话每回合开跑把卡片重新洗牌）；
  // 输入走 transitions.running 以确保原地滞留的卡片留在输入集合内。
  const runningOrderRef = useRef<SessionMeta[]>([]);
  const orderedRunning = useMemo(
    () => stableRunningOrder(runningOrderRef.current, transitions.running, familyTimes),
    [transitions.running, familyTimes],
  );
  // 仅在提交后同步顺序快照，避免未提交渲染（StrictMode / render 期 setMachine 重试）
  // 提前删掉仍在 DOM 里的会话，防止下一拍误置顶引发 React appendChild 重排并静默归零卡片 scrollTop。
  useLayoutEffect(() => {
    runningOrderRef.current = orderedRunning;
  }, [orderedRunning]);

  // 右区顶栏计数与「未读 / 全部已读」跟随卡片实际落位（排除仍被交互租约滞留在左区的 heldIds），
  // 但仍基于 30 条展示帽截断前的全量完成集（契约 292 / 761）。权威 doneAll 保留给状态机语义。
  const visibleDoneAll = useMemo(
    () => transitions.doneAll.filter((s) => !transitions.heldIds.has(s.id)),
    [transitions.doneAll, transitions.heldIds],
  );
  const unreadDoneIds = useMemo(() => {
    const ids: string[] = [];
    for (const meta of visibleDoneAll) {
      const activity = resolveSessionActivity({
        status: meta.status,
        sending: Boolean(sending[meta.id]),
        dispatching: Boolean(dispatching[meta.id]),
        bgActive: bgRunning.has(meta.id),
        interrupted: Boolean(meta.interrupted),
        locked: meta.locked,
        hostRace: NO_HOST_RACE,
      });
      if (isSessionUnreadVisible(meta, activity)) {
        ids.push(meta.id);
      }
    }
    return ids;
  }, [visibleDoneAll, sending, dispatching, bgRunning]);
  const unreadDoneSet = useMemo(() => new Set(unreadDoneIds), [unreadDoneIds]);
  const unreadCount = unreadDoneIds.length;
  const displayedDone = useMemo(
    () =>
      unreadOnly
        ? visibleDoneAll
            .filter((s) => unreadDoneSet.has(s.id))
            .slice(0, DONE_DISPLAY_CAP)
        : transitions.done,
    [unreadOnly, visibleDoneAll, unreadDoneSet, transitions.done],
  );

  // 同名卡片区分元信息（仅在当前展示卡片存在同标题时生成；字段未变的条目复用旧引用以保 React.memo）。
  const prevDisambiguationsRef = useRef<ReadonlyMap<string, CardDisambiguation>>(new Map());
  const fallbackTitle = t('sessionFallback');
  const disambiguations = useMemo(
    () =>
      buildDuplicateCardDisambiguations(
        [
          ...transitions.inbox,
          ...transitions.interrupted,
          ...orderedRunning,
          ...displayedDone,
        ],
        { fallbackTitle, prev: prevDisambiguationsRef.current },
      ),
    [transitions.inbox, transitions.interrupted, orderedRunning, displayedDone, fallbackTitle],
  );
  useLayoutEffect(() => {
    prevDisambiguationsRef.current = disambiguations;
  }, [disambiguations]);

  // 「全部停止」只认真实回合（running / 发送或主进程投递在途）：后台任务挂起的会话
  // 主回合已收尾，对它调 cancel 停不掉引擎侧后台工作，反而会留下 userStopPending /
  // cancelRequested 挂账，误杀随后的自动接续回合（ClaudeAdapter.cancel 空窗期记账语义）。
  const cancellable = useMemo(
    () => orderedRunning.filter((s) => s.status === 'running' || sending[s.id] || dispatching[s.id]),
    [orderedRunning, sending, dispatching],
  );
  // 任一 running 会话的中止请求在途 → 全部停止按钮进入进行中态。
  const stopAllBusy = useMemo(
    () => cancellable.some((s) => cancelling[s.id]),
    [cancellable, cancelling],
  );

  /** 一键续跑所有被打断的会话。 */
  const resumeAll = async (): Promise<void> => {
    if (resumeAllBusy || transitions.interrupted.length === 0) return;
    setResumeAllBusy(true);
    try {
      const store = useChatStore.getState();
      const prompt = t('mcInterruptedResumePrompt');
      await Promise.all(transitions.interrupted.map((s) => store.sendPromptTo(s.id, prompt)));
    } finally {
      setResumeAllBusy(false);
    }
  };

  /** 进行中的赛马（非终态）→ 泳道条。
   *  另收「终态但需人工处理」的场次（修复预算耗尽未交付）：它此前从赛马栏
   *  消失得无影无踪，用户只能去对话页碰运气。**不进待办泳道**（那是会话的
   *  列，赛马栏才是赛马的家）。判据走 raceOutcome 单一真源。 */
  const liveRaces = useMemo(
    () =>
      Object.values(races)
        .filter(
          (g) =>
            !isHostHidden(g) &&
            ((g.stage !== 'done' && g.stage !== 'config') || g.needsAttention),
        )
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [races, liveSessionIds],
  );

  const hydrationCandidates = useMemo<LiveHydrationCandidate[]>(() => {
    if (viewMode !== 'live') return [];
    const list: LiveHydrationCandidate[] = [];
    let priority = 0;
    for (const s of transitions.inbox) {
      list.push({ id: s.id, updatedAt: s.updatedAt, pane: 'left', priority: priority++, preferTailPreview: false });
    }
    for (const s of transitions.interrupted) {
      list.push({ id: s.id, updatedAt: s.updatedAt, pane: 'left', priority: priority++, preferTailPreview: true });
    }
    for (const s of orderedRunning) {
      list.push({ id: s.id, updatedAt: s.updatedAt, pane: 'left', priority: priority++, preferTailPreview: false });
    }
    for (const s of displayedDone) {
      list.push({ id: s.id, updatedAt: s.updatedAt, pane: 'right', priority: priority++, preferTailPreview: true });
    }
    return list;
  }, [viewMode, transitions.inbox, transitions.interrupted, orderedRunning, displayedDone]);

  const { registerCardElement, deferredIds, forceLoadCard } = useViewportHydration({
    enabled: viewMode === 'live' && (visible.length > 0 || liveRaces.length > 0),
    leftRootRef: leftScrollRef,
    rightRootRef: rightScrollRef,
    candidates: hydrationCandidates,
    composerOwnerSessionId: composerOwner?.sessionId ?? null,
    protectedTailSessionId: execTargetSessionId,
  });

  useCardGridFlip({
    enabled: visible.length > 0 || liveRaces.length > 0,
    leftScrollRef,
    rightScrollRef,
    viewMode,
    ratioPreset,
    inbox: transitions.inbox,
    interrupted: transitions.interrupted,
    running: orderedRunning,
    done: displayedDone,
  });

  const registerCardElementRef = useRef(registerCardElement);
  registerCardElementRef.current = registerCardElement;
  const acquireLeaseRef = useRef(transitions.acquireCardLease);
  acquireLeaseRef.current = transitions.acquireCardLease;
  const releaseLeaseRef = useRef(transitions.releaseCardLease);
  releaseLeaseRef.current = transitions.releaseCardLease;

  const cardCallbacksRef = useRef<
    Map<
      string,
      {
        registerElement: (el: HTMLElement | null, removedEl?: HTMLElement | null) => void;
        onLeaseAcquire: (source: 'pointer' | 'focus') => void;
        onLeaseRelease: (source: 'pointer' | 'focus') => void;
      }
    >
  >(new Map());

  const retainCardLease = useCallback((sessionId: string, source: 'pointer' | 'focus'): void => {
    if (!chainedMemberIdsRef.current.has(sessionId)) return;
    const timerKey = `${sessionId}:${source}`;
    const existing = leaseReleaseTimersRef.current.get(timerKey);
    if (existing) {
      clearTimeout(existing.timer);
      leaseReleaseTimersRef.current.delete(timerKey);
    }
    let sources = leaseSourcesRef.current.get(sessionId);
    if (!sources) {
      sources = new Set();
      leaseSourcesRef.current.set(sessionId, sources);
    }
    sources.add(source);
    setRetainedLeaseIds((prev) => {
      if (prev.has(sessionId)) return prev;
      const next = new Set(prev);
      next.add(sessionId);
      return next;
    });
  }, []);

  const unretainCardLease = useCallback((sessionId: string, source: 'pointer' | 'focus'): void => {
    const timerKey = `${sessionId}:${source}`;
    const existing = leaseReleaseTimersRef.current.get(timerKey);
    const sources = leaseSourcesRef.current.get(sessionId);
    const hadSource = Boolean(sources?.delete(source));
    if (!hadSource && !existing) return;
    if (sources && sources.size === 0) leaseSourcesRef.current.delete(sessionId);
    if (existing) clearTimeout(existing.timer);
    const finalize = (): void => {
      if ((leaseSourcesRef.current.get(sessionId)?.size ?? 0) > 0) return;
      for (const s of ['pointer', 'focus'] as const) {
        if (leaseReleaseTimersRef.current.has(`${sessionId}:${s}`)) return;
      }
      setRetainedLeaseIds((prev) => {
        if (!prev.has(sessionId)) return prev;
        const next = new Set(prev);
        next.delete(sessionId);
        return next;
      });
    };
    const graceMs = source === 'pointer' ? HOLD_GRACE_POINTER_MS : 0;
    if (graceMs <= 0) {
      leaseReleaseTimersRef.current.delete(timerKey);
      finalize();
      return;
    }
    const gen = (existing?.gen ?? 0) + 1;
    const timer = setTimeout(() => {
      const latest = leaseReleaseTimersRef.current.get(timerKey);
      if (!latest || latest.gen !== gen) return;
      leaseReleaseTimersRef.current.delete(timerKey);
      finalize();
    }, graceMs);
    leaseReleaseTimersRef.current.set(timerKey, { timer, gen });
  }, []);

  const retainLeaseRef = useRef(retainCardLease);
  retainLeaseRef.current = retainCardLease;
  const unretainLeaseRef = useRef(unretainCardLease);
  unretainLeaseRef.current = unretainCardLease;

  useEffect(() => {
    for (const key of cardCallbacksRef.current.keys()) {
      const sep = key.indexOf(':');
      const sid = sep >= 0 ? key.slice(sep + 1) : key;
      if (!liveSessionIds.has(sid)) {
        cardCallbacksRef.current.delete(key);
      }
    }
    for (const sid of [...leaseSourcesRef.current.keys()]) {
      if (!liveSessionIds.has(sid) || !chainedMemberIds.has(sid)) leaseSourcesRef.current.delete(sid);
    }
    for (const [key, entry] of [...leaseReleaseTimersRef.current.entries()]) {
      const sep = key.indexOf(':');
      const sid = sep >= 0 ? key.slice(0, sep) : key;
      if (!liveSessionIds.has(sid) || !chainedMemberIds.has(sid)) {
        clearTimeout(entry.timer);
        leaseReleaseTimersRef.current.delete(key);
      }
    }
    setRetainedLeaseIds((prev) => {
      let changed = false;
      for (const sid of prev) {
        if (!liveSessionIds.has(sid) || !chainedMemberIds.has(sid)) {
          changed = true;
          break;
        }
      }
      if (!changed) return prev;
      const next = new Set<string>();
      for (const sid of prev) {
        if (liveSessionIds.has(sid) && chainedMemberIds.has(sid)) next.add(sid);
      }
      return next;
    });
  }, [liveSessionIds, chainedMemberIds]);

  useEffect(() => () => {
    cardCallbacksRef.current.clear();
    for (const entry of leaseReleaseTimersRef.current.values()) clearTimeout(entry.timer);
    leaseReleaseTimersRef.current.clear();
    leaseSourcesRef.current.clear();
  }, []);

  const getCardCallbacks = useCallback((sessionId: string, pane: 'left' | 'right') => {
    const cacheKey = `${pane}:${sessionId}`;
    let entry = cardCallbacksRef.current.get(cacheKey);
    if (!entry) {
      entry = {
        registerElement: (el, removedEl) => registerCardElementRef.current(sessionId, pane, el, removedEl),
        onLeaseAcquire: (source) => {
          retainLeaseRef.current(sessionId, source);
          acquireLeaseRef.current(sessionId, source);
        },
        onLeaseRelease: (source) => {
          releaseLeaseRef.current(sessionId, source);
          unretainLeaseRef.current(sessionId, source);
        },
      };
      cardCallbacksRef.current.set(cacheKey, entry);
    }
    return entry;
  }, []);

  const navigateToSession = useCallback((sessionId: string): void => {
    const cs = useChatStore.getState();
    cs.closeNavigationOverlays?.();
    cs.selectSession(sessionId);
    cs.requestSidebarReveal(sessionId);
  }, []);

  const handleSentSuccess = useCallback((sessionId: string): void => {
    markMissionSessionReadIfUnread(sessionId);
  }, []);

  const handleActivateGridComposer = useCallback((sessionId: string): void => {
    useChatStore.getState().warmUpSessionDebounced?.(sessionId);
    const curOwner = composerOwnerRef.current;
    if (curOwner?.host === 'grid' && curOwner.sessionId === sessionId) return;
    if (curOwner) {
      // 切换前同步捕获/刷回旧宿主草稿，防止输入丢失。
      handoverRef.current?.();
    }
    setHandoverState(null);
    setComposerOwner({ sessionId, host: 'grid' });
  }, []);

  const handleCollapseComposer = useCallback((): void => {
    const curOwner = composerOwnerRef.current;
    if (curOwner) {
      useChatStore.getState().cancelWarmUpSessionDebounced?.(curOwner.sessionId);
    }
    handoverRef.current?.();
    setHandoverState(null);
    setComposerOwner(null);
  }, []);

  const handleOpenQuickZoom = useCallback((sessionId: string, explicitHandover?: ComposerHandoverState): void => {
    const cs = useChatStore.getState();
    cs.warmUpSessionDebounced?.(sessionId);
    markMissionSessionReadIfUnread(sessionId);
    const curOwner = composerOwnerRef.current;
    const sameSessionFromGrid = curOwner?.sessionId === sessionId && curOwner.host === 'grid';
    const captured = explicitHandover ?? (curOwner ? (handoverRef.current?.() ?? undefined) : undefined);
    if (!sameSessionFromGrid && explicitHandover?.text !== undefined) {
      applySessionLinkZoomHandover(
        sessionId,
        explicitHandover.text,
        useChatStore as unknown as ZoomHandoverDraftStore,
      );
    }
    if (captured && (explicitHandover !== undefined || sameSessionFromGrid)) {
      setHandoverState({
        goalMode: captured.goalMode,
        swarmMode: captured.swarmMode,
        caretOffset: captured.caretOffset,
      });
    } else {
      setHandoverState(null);
    }
    setComposerOwner({
      sessionId,
      host: 'zoom',
      promotedFromGrid: sameSessionFromGrid || Boolean(explicitHandover),
    });
    cs.setMissionZoomSessionId(sessionId);
  }, []);

  const handleCloseQuickZoom = useCallback((): void => {
    const curOwner = composerOwnerRef.current;
    const captured = curOwner?.host === 'zoom' ? (handoverRef.current?.() ?? null) : null;
    const keepGridComposer = curOwner?.host === 'zoom' && curOwner.promotedFromGrid && viewModeRef.current === 'live';
    if (curOwner?.host === 'zoom' && !keepGridComposer) {
      useChatStore.getState().cancelWarmUpSessionDebounced?.(curOwner.sessionId);
    }
    useChatStore.getState().setMissionZoomSessionId(null);
    if (keepGridComposer) {
      setHandoverState(
        captured
          ? {
              goalMode: captured.goalMode,
              swarmMode: captured.swarmMode,
              caretOffset: captured.caretOffset,
            }
          : null,
      );
      setComposerOwner({ sessionId: curOwner.sessionId, host: 'grid' });
    } else {
      setHandoverState(null);
      setComposerOwner(null);
    }
  }, []);

  const handleRatioChange = useCallback((id: string): void => {
    if (id !== '2:1' && id !== '1:1' && id !== '1:2') return;
    setRatioPreset(id);
    try {
      localStorage.setItem(MC_RATIO_STORAGE_KEY, id);
    } catch {
      // 忽略存储异常
    }
  }, []);

  const handleViewModeChange = useCallback((id: string): void => {
    if (id !== 'overview' && id !== 'live') return;
    if (id !== viewModeRef.current) {
      setViewSwapGen((n) => n + 1);
    }
    setViewMode(id);
    try {
      localStorage.setItem(MC_VIEW_STORAGE_KEY, id);
    } catch {
      // 忽略存储异常
    }
    if (id === 'overview' && composerOwnerRef.current?.host === 'grid') {
      useChatStore.getState().cancelWarmUpSessionDebounced?.(composerOwnerRef.current.sessionId);
      handoverRef.current?.();
      setComposerOwner(null);
      setHandoverState(null);
    }
  }, []);

  useEffect(() => () => {
    useChatStore.getState().cancelWarmUpSessionDebounced?.();
  }, []);

  // 外部（如 closeNavigationOverlays）清掉 missionZoomSessionId 时同步回收 zoom 宿主所有权。
  useEffect(() => {
    if (missionZoomSessionId === null && composerOwner?.host === 'zoom') {
      setComposerOwner(null);
      setHandoverState(null);
    }
  }, [missionZoomSessionId, composerOwner]);

  // 持有 Composer / Quick Zoom 的会话离开展示集（归档/删除/chained 接管）时收口。
  useEffect(() => {
    if (composerOwner && !visibleIdSet.has(composerOwner.sessionId)) {
      useChatStore.getState().cancelWarmUpSessionDebounced?.(composerOwner.sessionId);
      setComposerOwner(null);
      setHandoverState(null);
    }
    if (missionZoomSessionId && !visibleIdSet.has(missionZoomSessionId)) {
      useChatStore.getState().cancelWarmUpSessionDebounced?.(missionZoomSessionId);
      useChatStore.getState().setMissionZoomSessionId(null);
    }
    // 仅在会话真正归档或删除时关闭大窗；chained 切换折叠不影响已打开的执行过程查看。
    if (execTargetSessionId && !liveSessionIds.has(execTargetSessionId)) {
      useExecTranscriptStore.getState().close();
    }
  }, [visibleIdSet, liveSessionIds, composerOwner, missionZoomSessionId, execTargetSessionId]);

  // ---------------------------------------------------------- 键盘流

  const flat = useMemo<FlatItem[]>(() => {
    const list: FlatItem[] = [];
    for (const s of transitions.inbox) list.push({ key: `s:${s.id}`, kind: 'session', id: s.id });
    for (const s of transitions.interrupted) list.push({ key: `s:${s.id}`, kind: 'session', id: s.id });
    for (const s of orderedRunning) list.push({ key: `s:${s.id}`, kind: 'session', id: s.id });
    for (const s of displayedDone) list.push({ key: `s:${s.id}`, kind: 'session', id: s.id });
    return list;
  }, [transitions.inbox, transitions.interrupted, orderedRunning, displayedDone]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented) return;
      if (anyOverlayOpen() || confirmStopAll || useChatStore.getState().missionZoomSessionId) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const el = e.target;
      if (
        el instanceof HTMLElement &&
        (el.isContentEditable ||
          Boolean(
            el.closest(
              'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="menuitem"], [role="option"], [role="menu"], [role="listbox"], [data-airspace-popover]',
            ),
          ))
      ) {
        return;
      }
      const inInteractive =
        el instanceof HTMLElement &&
        Boolean(el.closest('button, a[href], summary, [role="button"]'));
      const focusedCardId =
        el instanceof HTMLElement ? el.closest<HTMLElement>('[data-mc-card]')?.dataset.mcCard : undefined;
      if (flat.length === 0) return;
      const idx = flat.findIndex((f) => f.key === selectedKey);
      if (e.key === 's') {
        const item = idx >= 0 ? flat[idx]! : undefined;
        const targetSessionId = focusedCardId ?? (item?.kind === 'session' ? item.id : undefined);
        if (targetSessionId && (!inInteractive || focusedCardId !== undefined)) {
          e.preventDefault();
          window.dispatchEvent(new CustomEvent('mc:steer', { detail: { sessionId: targetSessionId } }));
          return;
        }
      }
      if (inInteractive) return;
      if (e.key === 'j' || e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedKey(flat[Math.min(idx + 1, flat.length - 1)]!.key);
      } else if (e.key === 'k' || e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedKey(flat[Math.max(idx - 1, 0)]!.key);
      } else if (e.key === 'Enter' && idx >= 0) {
        e.preventDefault();
        const item = flat[idx]!;
        if (item.kind === 'race') useRaceStore.getState().openRace(item.id);
        else navigateToSession(item.id);
      } else if (e.key === 'a' && idx >= 0) {
        const item = flat[idx]!;
        if (item.kind === 'race') {
          useRaceStore.getState().openRace(item.id);
          return;
        }
        const itemUi = useChatStore.getState().ui[item.id];
        const req = itemUi?.pendingRequest ?? findPendingRequest(itemUi?.messages);
        if (req) {
          if (isSidecarBlobRef(req.bodyRef)) {
            navigateToSession(item.id);
            return;
          }
          void useChatStore.getState().answerPermissionTo(item.id, req.requestId, defaultAllowOption(req));
        }
      } else if (e.key === 'r' && idx >= 0) {
        const item = flat[idx]!;
        if (item.kind !== 'session') return;
        const cs = useChatStore.getState();
        const meta = cs.sessions.find((s) => s.id === item.id);
        if (!meta) return;
        const ui = cs.ui[meta.id];
        const activity = resolveSessionActivity({
          status: meta.status,
          sending: Boolean(cs.sending[meta.id]),
          dispatching: Boolean(cs.dispatching[meta.id]),
          bgActive:
            hasActiveBackgroundWork(ui?.bgPending, ui?.backgroundTasks?.tasks) ||
            Boolean(useXAgentStore.getState().parentSignals[meta.id]?.active),
          interrupted: Boolean(meta.interrupted),
          locked: meta.locked,
          hostRace: NO_HOST_RACE,
        });
        if (isSessionUnreadVisible(meta, activity)) {
          e.preventDefault();
          void cs.markSessionRead(meta.id, { keepInterrupted: true });
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [flat, selectedKey, confirmStopAll, navigateToSession]);

  // 列表变化后游标失效 → 清除（避免幽灵高亮）。
  useEffect(() => {
    if (selectedKey && !flat.some((f) => f.key === selectedKey)) setSelectedKey(null);
  }, [flat, selectedKey]);

  if (visible.length === 0 && liveRaces.length === 0) return <EmptyHero />;

  const ratioClasses = RATIO_FLEX_CLASSES[ratioPreset];
  const viewSwapClass =
    viewSwapGen > 0 ? (viewMode === 'live' ? 'mc-view-swap-live' : 'mc-view-swap-overview') : '';
  const renderLaneCard = (
    s: SessionMeta,
    column: 'inbox' | 'interrupted' | 'running' | 'done',
    hydrate: boolean,
  ): JSX.Element => {
    const pane: 'left' | 'right' = column === 'done' ? 'right' : 'left';
    const cb = getCardCallbacks(s.id, pane);
    const arrivingClass =
      pane === 'right'
        ? transitions.arrivingRight.has(s.id)
          ? 'mc-arrive-right'
          : undefined
        : transitions.arrivingLeft.has(s.id)
          ? 'mc-arrive-left'
          : undefined;
    if (viewMode === 'live') {
      const composerActive =
        composerOwner?.host === 'grid' &&
        composerOwner.sessionId === s.id &&
        missionZoomSessionId !== s.id;
      return (
        <LiveSessionCard
          key={s.id}
          meta={s}
          column={column}
          selected={selectedKey === `s:${s.id}`}
          composerActive={composerActive}
          initialComposerState={
            composerOwner?.host === 'grid' && composerOwner.sessionId === s.id ? handoverState : null
          }
          handoverRef={handoverRef}
          arrivingClass={arrivingClass}
          registerElement={cb.registerElement}
          onLeaseAcquire={cb.onLeaseAcquire}
          onLeaseRelease={cb.onLeaseRelease}
          onActivateComposer={handleActivateGridComposer}
          onCollapseComposer={handleCollapseComposer}
          onOpenQuickZoom={handleOpenQuickZoom}
          onNavigateToSession={navigateToSession}
          onSentSuccess={handleSentSuccess}
          quickZoomActive={missionZoomSessionId === s.id}
          hydrationDeferred={deferredIds.has(s.id)}
          onForceLoad={forceLoadCard}
          disambiguation={disambiguations.get(s.id)}
        />
      );
    }
    return (
      <SessionCard
        key={s.id}
        meta={s}
        column={column}
        selected={selectedKey === `s:${s.id}`}
        hydrate={hydrate}
        onOpenQuickZoom={handleOpenQuickZoom}
        arrivingClass={arrivingClass}
        registerElement={cb.registerElement}
        onLeaseAcquire={cb.onLeaseAcquire}
        onLeaseRelease={cb.onLeaseRelease}
        isHeld={column === 'running' && transitions.heldIds.has(s.id)}
        quickZoomActive={missionZoomSessionId === s.id}
        disambiguation={disambiguations.get(s.id)}
      />
    );
  };

  return (
    <LayerScopeProvider scope="window">
    <div data-testid="mission-control-view" className="view-enter flex h-full flex-col overflow-hidden">
      {/* 头部：标题 + 双区比率切换 + 概览/实况切换 */}
      <div className="flex h-12 shrink-0 items-center gap-3 px-6">
        <LayoutDashboard size={18} className="self-center text-accent" />
        <h1 className="self-center text-[16px] font-semibold leading-[19px] text-ink">{t('mcTitle')}</h1>
        <span className="flex-1" />
        <div className="flex shrink-0 items-center gap-2">
          <div role="group" aria-label={t('mcRatioGroupLabel')}>
            <SlideTabs
              small
              value={ratioPreset}
              onChange={handleRatioChange}
              options={[
                { id: '2:1', label: t('mcRatio21') },
                { id: '1:1', label: t('mcRatio11') },
                { id: '1:2', label: t('mcRatio12') },
              ]}
            />
          </div>
          <div role="group" aria-label={t('mcViewGroupLabel')}>
            <SlideTabs
              small
              value={viewMode}
              onChange={handleViewModeChange}
              options={[
                { id: 'overview', label: t('mcViewOverview') },
                { id: 'live', label: t('mcViewLive') },
              ]}
            />
          </div>
        </div>
      </div>

      {/* 全局条带：赛马泳道 + cron（仅当存在真实条带时才渲染外层容器，杜绝空态幽灵 pb-3 占位） */}
      <GlobalStrips liveRaces={liveRaces} />

      {/* 双区工作台：左区活跃工作台 + 右区成果流水线（支持 2:1 / 1:1 / 1:2 与容器查询响应式多列） */}
      <div data-mc-board className="flex min-h-0 flex-1 gap-4 px-6 pb-5">
        {/* 左区：活跃工作台（In-Action Zone） */}
        <div className={`mc-pane-container flex min-h-0 min-w-0 ${ratioClasses.left} flex-col rounded-2xl bg-bg-canvas/60 pt-2 pb-1.5 overflow-hidden`}>
          <div className={`flex shrink-0 items-center gap-2 ${ACTIVITY_TEXT_AXIS_PL} pr-3.5 py-1`}>
            <Zap size={13} className="text-accent" />
            <span className="text-[12px] font-semibold text-ink-soft">{t('mcColActive')}</span>
            <span className="rounded-full bg-bg-hover px-1.5 text-[11px] tabular-nums text-ink-faint">
              {transitions.inbox.length + transitions.interrupted.length + orderedRunning.length}
            </span>
            {transitions.inbox.length > 0 && (
              <span className="flex items-center gap-1 rounded-full bg-warn/15 px-2 py-0.5 text-[10.5px] font-medium text-warn">
                <span className="h-1.5 w-1.5 rounded-full bg-warn animate-pulse" />
                {t('mcAwaitingCount', { n: transitions.inbox.length })}
              </span>
            )}
            {transitions.interrupted.length > 0 && (
              <span className="flex items-center gap-1 rounded-full bg-bg-hover px-2 py-0.5 text-[10.5px] text-ink-faint">
                <span className="h-1.5 w-1.5 rounded-full bg-warn" />
                {t('mcInterruptedCount', { n: transitions.interrupted.length })}
              </span>
            )}
            <span className="flex-1" />
            {transitions.interrupted.length > 0 && (
              <Tip content={t('mcInterruptedResumePrompt')} side="bottom">
                <button
                  disabled={resumeAllBusy}
                  onClick={resumeAll}
                  className="flex items-center gap-1 rounded-md bg-warn/15 px-2 py-0.5 text-[11px] font-medium text-warn transition hover:bg-warn/25 disabled:opacity-40"
                >
                  {resumeAllBusy ? <BrandSpinner size={11} color="var(--warn)" /> : <Play size={11} />}
                  {t('mcResumeInterrupted', { n: transitions.interrupted.length })}
                </button>
              </Tip>
            )}
            {cancellable.length > 0 && (
              <Tip content={stopAllBusy ? t('stopping') : t('mcStopAllConfirmTitle')} side="bottom">
                <button
                  disabled={stopAllBusy}
                  onClick={() => setConfirmStopAll(true)}
                  className="flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-ink-faint transition hover:bg-err/15 hover:text-err disabled:opacity-40"
                >
                  {stopAllBusy ? <BrandSpinner size={11} color="var(--err)" /> : <OctagonX size={11} />}
                  {cancellable.length > 1
                    ? t('mcStopRunning', { n: cancellable.length })
                    : t('mcStop')}
                </button>
              </Tip>
            )}
          </div>
          <div ref={leftScrollRef} className="mc-scroll flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto pl-2.5 pr-1.5 pb-1 pt-0.5 [scrollbar-gutter:stable]">
            {transitions.inbox.length + transitions.interrupted.length + orderedRunning.length === 0 ? (
              <div key={viewMode} className={`px-2 py-12 text-center text-[12px] text-ink-faint ${viewSwapClass}`.trim()}>
                {t('mcColActiveEmpty')}
              </div>
            ) : (
              <div key={viewMode} className={`flex flex-col gap-2.5 ${viewSwapClass}`.trim()}>
                {/* 待审批与待回答：独立网格，绝不与打断或运行中混在同一行 */}
                {transitions.inbox.length > 0 && (
                  <div data-mc-inbox-grid className="mc-grid">
                    {transitions.inbox.map((s) => renderLaneCard(s, 'inbox', true))}
                  </div>
                )}
                {/* 被打断：独立网格另起一行，绝不与待审批或运行中混在同一行 */}
                {transitions.interrupted.length > 0 && (
                  <div data-mc-interrupted-grid className="mc-grid">
                    {transitions.interrupted.map((s, i) =>
                      renderLaneCard(s, 'interrupted', i < INTERRUPTED_HYDRATE_CAP),
                    )}
                  </div>
                )}
                {/* 正常进行中任务：在独立网格中平铺，绝不上浮挤入待审批/打断行的空位 */}
                {orderedRunning.length > 0 && (
                  <div data-mc-running-grid className="mc-grid">
                    {orderedRunning.map((s) => renderLaneCard(s, 'running', false))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* 右区：成果流水线（Completed Zone） */}
        <div className={`mc-pane-container flex min-h-0 min-w-0 ${ratioClasses.right} flex-col rounded-2xl bg-bg-canvas/60 pt-2 pb-1.5 overflow-hidden`}>
          <div
            data-mc-done-header
            className={`flex shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 ${ACTIVITY_TEXT_AXIS_PL} pr-3.5 py-1`}
          >
            <div data-mc-done-header-meta className="flex shrink-0 items-center gap-2">
              <CircleCheck size={13} className="shrink-0 text-ok" />
              <span className="shrink-0 whitespace-nowrap text-[12px] font-semibold text-ink-soft">{t('mcColDone')}</span>
              <span className="shrink-0 rounded-full bg-bg-hover px-1.5 text-[11px] tabular-nums text-ink-faint">
                {visibleDoneAll.length}
              </span>
              {unreadCount > 0 && (
                <span className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-accent/15 px-2 py-0.5 text-[10.5px] font-medium tabular-nums text-accent">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
                  {t('mcUnreadCount', { n: unreadCount })}
                </span>
              )}
            </div>
            <div data-mc-done-header-actions className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                aria-pressed={unreadOnly}
                onClick={() => setUnreadOnly((v) => !v)}
                className={`flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 py-0.5 text-[11px] transition ${
                  unreadOnly
                    ? 'bg-accent/15 font-medium text-accent'
                    : 'text-ink-faint hover:bg-bg-hover hover:text-ink'
                }`}
              >
                {t('mcUnreadOnly')}
              </button>
              {unreadCount > 0 && (
                <button
                  type="button"
                  onClick={() => void useChatStore.getState().markSessionsRead(unreadDoneIds)}
                  className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 py-0.5 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                >
                  <ListChecks size={11} className="shrink-0" />
                  {t('mcMarkAllRead')}
                </button>
              )}
            </div>
          </div>
          <div ref={rightScrollRef} className="mc-scroll flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pl-2.5 pr-1.5 pb-1 pt-0.5 [scrollbar-gutter:stable]">
            {displayedDone.length === 0 ? (
              <div key={viewMode} className={`px-2 py-12 text-center text-[12px] text-ink-faint ${viewSwapClass}`.trim()}>
                {t(unreadOnly ? 'mcEmptyDoneUnread' : 'mcEmptyDone')}
              </div>
            ) : (
              <div key={viewMode} className={viewSwapClass || undefined}>
                <div data-mc-done-grid className="mc-grid">
                  {displayedDone.map((s, i) => renderLaneCard(s, 'done', i < DONE_HYDRATE_CAP))}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
      <DialogFrame
        open={confirmStopAll}
        onClose={() => setConfirmStopAll(false)}
        closeOnBackdrop
        mode="window"
        z="z-50"
        source="mission.stopAllConfirm"
        ariaLabel={t('mcStopAllConfirmTitle')}
        className="flex w-[360px] flex-col rounded-2xl border border-line bg-bg p-5 shadow-2xl"
      >
        <div className="mb-1 flex items-center gap-2">
          <OctagonX size={15} className="shrink-0 text-err" />
          <span className="text-sm font-semibold">{t('mcStopAllConfirmTitle')}</span>
        </div>
        <p className="mt-1 text-ui text-ink-soft">{t('mcStopAllConfirmBody')}</p>
        <div className="mt-4 flex justify-end gap-2">
          <button
            onClick={() => setConfirmStopAll(false)}
            className="rounded-lg border border-line px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover"
          >
            {t('cancel')}
          </button>
          <button
            onClick={() => {
              setConfirmStopAll(false);
              for (const s of cancellable) void useChatStore.getState().cancelSession(s.id);
            }}
            className="flex items-center gap-1.5 rounded-lg bg-err px-5 py-1.5 text-ui font-medium text-white transition hover:opacity-90"
          >
            <OctagonX size={12} />
            {t('mcStopAllConfirmBtn')}
          </button>
        </div>
      </DialogFrame>
      <MissionControlQuickZoom
        sessionId={missionZoomSessionId}
        composerActive={
          composerOwner?.host === 'zoom' && composerOwner.sessionId === missionZoomSessionId
        }
        initialComposerState={
          composerOwner?.host === 'zoom' && composerOwner.sessionId === missionZoomSessionId
            ? handoverState
            : null
        }
        handoverRef={handoverRef}
        onClose={handleCloseQuickZoom}
        onNavigateToSession={navigateToSession}
        onSentSuccess={handleSentSuccess}
      />
      <SwarmBoardModalHost />
      {/* 常驻挂载：避免 StrictMode 下条件挂载首次 mount→cleanup→mount 同步 close() 导致 dev 下点 ⤢ 一闪自关，同时保住离场动画快照。 */}
      <ExecTranscriptModalHost
        sessionId={execTargetSessionId ?? ''}
        fallbackScope="window"
      />
    </div>
    </LayerScopeProvider>
  );
}

// ------------------------------------------------------------ race strip

function RaceStrip({ races }: { races: RaceViewModel[] }): JSX.Element {
  const t = useT();
  const [resumingAll, setResumingAll] = useState(false);
  const [resumingIds, setResumingIds] = useState<Set<string>>(new Set());

  const interruptedRaces = useMemo(
    () => races.filter((g) => g.canResumeDirectly && !g.awaitingDecision),
    [races],
  );

  const handleResumeSingle = async (raceId: string): Promise<void> => {
    if (resumingIds.has(raceId)) return;
    setResumingIds((prev) => new Set(prev).add(raceId));
    try {
      await useRaceStore.getState().resumeRaceById(raceId);
    } catch {
      // 失败静默吸收：refreshRace 已将权威状态盖回，errors 徽标就地提示。
    } finally {
      setResumingIds((prev) => {
        const next = new Set(prev);
        next.delete(raceId);
        return next;
      });
    }
  };

  const handleResumeAll = async (): Promise<void> => {
    if (resumingAll || interruptedRaces.length === 0) return;
    setResumingAll(true);
    try {
      const store = useRaceStore.getState();
      await Promise.all(interruptedRaces.map((g) => store.resumeRaceById(g.id).catch(() => undefined)));
    } finally {
      setResumingAll(false);
    }
  };

  return (
    <div className="rounded-xl border border-line bg-bg-panel px-3 py-2">
      <div className="mb-1.5 flex items-center gap-1.5 text-[11.5px] font-semibold text-ink-soft">
        <RaceHorse size={18} className="shrink-0" />
        <span>{t('mcRaceLane')}</span>
        <span className="rounded-full bg-bg-hover px-1.5 text-[11px] tabular-nums text-ink-faint">
          {races.length}
        </span>
        {interruptedRaces.length > 0 && (
          <span className="flex items-center gap-1 rounded-full bg-bg-hover px-2 py-0.5 text-[10.5px] text-ink-faint">
            <span className="h-1.5 w-1.5 rounded-full bg-warn" />
            {t('mcRaceInterruptedCount', { n: interruptedRaces.length })}
          </span>
        )}
        {interruptedRaces.some((g) => Boolean(g.error)) && (
          <Tip content={t('mcRaceResumeFailedHint')} side="bottom">
            <span className="flex items-center gap-1 rounded-full bg-err/10 px-2 py-0.5 text-[10.5px] text-err">
              <CircleAlert size={10} />
              {t('mcRaceResumeFailed')}
            </span>
          </Tip>
        )}
        <span className="flex-1" />
        {interruptedRaces.length > 0 && (
          <Tip content={t('mcRaceResumeAllHint')} side="bottom">
            <button
              disabled={resumingAll}
              onClick={() => void handleResumeAll()}
              className="flex items-center gap-1 rounded-md bg-warn/15 px-2 py-0.5 text-[11px] font-medium text-warn transition hover:bg-warn/25 disabled:opacity-40"
            >
              {resumingAll ? <BrandSpinner size={11} color="var(--warn)" /> : <Play size={11} />}
              {t('mcResumeInterruptedRaces', { n: interruptedRaces.length })}
            </button>
          </Tip>
        )}
      </div>
      <div className="flex flex-col gap-1.5">
        {races.map((g) => {
          const activeIdx = g.circuitActiveRank ?? g.circuitRank;
          const reachedIdx = g.circuitRank;
          const segStages = RACE_FLOW_SPECS[resolveRaceWorkflowMode(g.mode)].circuitStages.filter((s) => s !== 'done');
          const waiting = g.awaitingDecision;
          const canResume = g.canResumeDirectly;
          return (
            <div
              key={g.id}
              role="button"
              tabIndex={0}
              onClick={() => useRaceStore.getState().openRace(g.id)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  e.stopPropagation();
                  useRaceStore.getState().openRace(g.id);
                }
              }}
              className="group flex w-full cursor-pointer items-center gap-3 rounded-lg px-1.5 py-1 text-left transition hover:bg-bg-hover"
            >
              <span className="min-w-0 flex-1 truncate text-[12px] text-ink">{g.prompt}</span>
              {/* 阶段分段进度条（按当前赛马模式动态段数，区分当前激活段与已达段） */}
              <span className="flex shrink-0 items-center gap-0.5">
                {segStages.map((st, i) => (
                  <Tip key={st} content={t(raceStageKey(st, Boolean(g.roles?.racerC)))} side="bottom">
                    <span
                      className={`h-1 w-5 rounded-full transition-colors ${
                        i === activeIdx
                          ? g.interrupted
                            ? 'bg-accent'
                            : 'bg-accent animate-pulse'
                          : i < reachedIdx
                            ? 'bg-accent'
                            : 'bg-line'
                      }`}
                    />
                  </Tip>
                ))}
              </span>
              <span className="w-16 shrink-0 truncate text-[11px] text-ink-soft">
                {t(raceStageKey(g.stage, Boolean(g.roles?.racerC)))}
              </span>
              <span className="flex w-[88px] shrink-0 items-center justify-end">
                {waiting ? (
                  <span className="shrink-0 animate-pulse rounded-md bg-warn/15 px-1.5 py-0.5 text-[11px] font-medium text-warn whitespace-nowrap">
                    {t('mcRaceDecision')}
                  </span>
                ) : g.needsAttention ? (
                  <span className="shrink-0 rounded-md bg-warn/15 px-1.5 py-0.5 text-[11px] font-medium text-warn whitespace-nowrap">
                    {t('mcRaceUndelivered')}
                  </span>
                ) : canResume ? (
                  <button
                    disabled={resumingIds.has(g.id)}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleResumeSingle(g.id);
                    }}
                    className="flex shrink-0 items-center gap-1 rounded-md bg-warn/15 px-2 py-0.5 text-[11px] font-medium text-warn transition hover:bg-warn/25 disabled:opacity-50 whitespace-nowrap"
                  >
                    {resumingIds.has(g.id) ? <BrandSpinner size={11} color="var(--warn)" /> : <Play size={10} />}
                    {t('mcRaceResume')}
                  </button>
                ) : g.interrupted ? (
                  <span className="shrink-0 rounded-md bg-err/10 px-1.5 py-0.5 text-[11px] text-err whitespace-nowrap">
                    {t('mcRaceInterrupted')}
                  </span>
                ) : (
                  <span className="shrink-0 text-[11px] text-ink-faint opacity-0 transition group-hover:opacity-100 whitespace-nowrap">
                    {t('mcRaceOpen')} →
                  </span>
                )}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ------------------------------------------------------------ cron strip

/** 会话级（应用运行期）已暂缓的中断 run id——点 × 后本次运行期不再打扰；
 *  重启应用若仍未处理（无新 run 顶替）会再次出现，与「未处理事实」一致。 */
const dismissedInterruptedRuns = new Set<string>();

export interface InterruptedCronEntry {
  run: CronRun;
  task: CronTask;
  done: number;
  remaining: string[];
}

function useInterruptedCronEntries(): {
  entries: InterruptedCronEntry[];
  triggerDismiss: () => void;
} {
  const cronRuns = useChatStore((s) => s.cronRuns);
  const cronTasks = useChatStore((s) => s.cronTasks);
  const [dismissBump, setDismissBump] = useState(0);

  const entries = useMemo(() => {
    void dismissBump; // 模块级暂缓集合变更后触发重算
    const latestByTask = new Map<string, (typeof cronRuns)[number]>();
    for (const r of cronRuns) {
      const cur = latestByTask.get(r.taskId);
      if (!cur || r.firedAt > cur.firedAt) latestByTask.set(r.taskId, r);
    }
    return [...latestByTask.values()]
      .filter((r) => r.interrupted === true && !dismissedInterruptedRuns.has(r.id))
      .map((r) => {
        const task = cronTasks.find((x) => x.id === r.taskId);
        return {
          run: r,
          task: task!,
          done: r.items.filter((i) => i.status === 'done').length,
          remaining: r.items.filter((i) => i.status !== 'done').map((i) => i.sessionId),
        };
      })
      .filter((e) => Boolean(e.task) && e.remaining.length > 0);
  }, [cronRuns, cronTasks, dismissBump]);

  return { entries, triggerDismiss: () => setDismissBump((n) => n + 1) };
}

/** 中断恢复卡：启动自愈标记的 interrupted run（每任务只取最新一条，被「继续」
 *  产生的新 run 顶替后自然消失）。「继续剩余 N 项」复用 runNow(onlySessionIds)
 *  重跑未完成目标——产生新 run，历史留痕可回查。 */
function InterruptedCronCard({
  entries,
  onDismiss,
}: {
  entries: InterruptedCronEntry[];
  onDismiss: () => void;
}): JSX.Element {
  const t = useT();
  const [resumeBusy, setResumeBusy] = useState<string | null>(null);
  const [detailTask, setDetailTask] = useState<CronTask | null>(null);

  const resume = async (runId: string, taskId: string, remaining: string[]): Promise<void> => {
    setResumeBusy(runId);
    try {
      await useChatStore.getState().runCronNow(taskId, remaining);
    } finally {
      setResumeBusy(null);
    }
  };

  return (
    <div className="rounded-xl border border-warn/40 bg-bg-panel px-3 py-2">
      <div className="mb-1.5 flex items-center gap-1.5 text-[11.5px] font-semibold text-ink-soft">
        <CircleAlert size={12} className="text-warn" />
        {t('mcCronInterruptedTitle')}
      </div>
      <div className="flex flex-col gap-1">
        {entries.map(({ run, task, done, remaining }) => (
          <div key={run.id} className="flex items-center gap-2 rounded-lg px-1.5 py-1 transition hover:bg-bg-hover">
            <button onClick={() => setDetailTask(task)} className="flex min-w-0 flex-1 items-baseline gap-1.5 text-left">
              <span className="min-w-0 truncate text-[12.5px] text-ink">{task.name}</span>
              <span className="shrink-0 text-[11px] tabular-nums text-ink-faint">
                {t('mcCronInterruptedProgress', { done, total: run.items.length })}
              </span>
            </button>
            <button
              disabled={resumeBusy === run.id}
              onClick={() => void resume(run.id, run.taskId, remaining)}
              className="flex shrink-0 items-center gap-1 rounded-md bg-warn/15 px-2 py-0.5 text-[11px] font-medium text-warn transition hover:bg-warn/25 disabled:opacity-60"
            >
              {resumeBusy === run.id && <BrandSpinner size={11} />}
              {t('mcCronInterruptedResume', { n: remaining.length })}
            </button>
            <Tip content={t('mcCronInterruptedDismiss')}>
              <button
                onClick={() => {
                  dismissedInterruptedRuns.add(run.id);
                  onDismiss();
                }}
                className="shrink-0 rounded p-0.5 text-ink-faint hover:text-ink"
              >
                <X size={11} />
              </button>
            </Tip>
          </div>
        ))}
      </div>
      {detailTask && <RunDetailModal open task={detailTask} onClose={() => setDetailTask(null)} />}
    </div>
  );
}

/** 总控台 cron 条只展示临近执行窗口内的任务；暂停 / 更远的任务去「定时任务」管理面板。 */
const CRON_STRIP_WINDOW_MS = 5 * 3600_000;

/** 任务的下次触发时刻：一次性任务看 onceAt（已过期的 enabled 任务 tick 即补触发，同样算临近），
 *  周期任务扫 cron 表取最近命中；暂停 / 畸形表达式 → null。 */
function cronNextAt(task: CronTask, now: number): number | null {
  if (!task.enabled) return null;
  if (task.onceAt != null) return task.onceAt;
  const crons = task.crons?.length ? task.crons : [task.cron];
  return nextRunAtAny(crons, now);
}

function useImminentCronTasks(): {
  visible: Array<{ task: CronTask; next: number }>;
  now: number;
} {
  const tasks = useChatStore((s) => s.cronTasks);
  const sessions = useChatStore((s) => s.sessions);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    void useChatStore.getState().loadCron();
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const visible = useMemo(() => {
    // 防御：绑定会话已归档的任务调度已暂停（历史脏数据可能仍 enabled），不算临近。
    const archivedIds = new Set(sessions.filter((s) => s.archived).map((s) => s.id));
    return tasks
      .map((task) => ({ task, next: cronNextAt(task, now) }))
      .filter(
        (r): r is { task: CronTask; next: number } => {
          if (r.next == null || r.next - now > CRON_STRIP_WINDOW_MS) return false;
          const targets = taskTargetIds(r.task);
          if (targets.length > 0 && targets.every((id) => archivedIds.has(id))) return false;
          return true;
        },
      );
  }, [tasks, sessions, now]);

  return { visible, now };
}

function CronStrip({ visible, now }: { visible: Array<{ task: CronTask; next: number }>; now: number }): JSX.Element {
  const t = useT();
  const [detailTask, setDetailTask] = useState<CronTask | null>(null);
  const [expanded, setExpanded] = useState(false);

  const canCollapse = visible.length > 4;
  const displayTasks = canCollapse && !expanded ? visible.slice(0, 4) : visible;

  return (
    <div className="rounded-xl border border-line bg-bg-panel px-3 py-1.5">
      <div className="mb-1 flex items-center justify-between text-[11.5px] font-semibold text-ink-soft">
        <div className="flex items-center gap-1.5">
          <AlarmClock size={12} className="text-info" />
          {t('scheduled')}
          <span className="text-[10.5px] font-normal text-ink-faint tabular-nums">
            {visible.length}
          </span>
          {/* 窗口过滤说明 */}
          <Tip content={t('mcCronWindowHint')}>
            <span className="inline-flex cursor-help self-center text-ink-faint">
              <Info size={11} />
            </span>
          </Tip>
        </div>
        {canCollapse && (
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-normal text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            {expanded ? t('collapse') : t('sidebarShowMore', { n: visible.length - 4 })}
            {expanded ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
          </button>
        )}
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-x-4 gap-y-0.5">
        {displayTasks.map(({ task, next }) => (
          <CronRow key={task.id} task={task} next={next} now={now} onOpenDetail={setDetailTask} />
        ))}
      </div>
      {detailTask && <RunDetailModal open task={detailTask} onClose={() => setDetailTask(null)} />}
    </div>
  );
}

/** 全局条带（赛马泳道 + cron）：只有在至少有一个条带需要渲染时才渲染外层容器，
 *  空态（无赛马且无临近/中断 cron）彻底返回 null，消除幽灵 pb-3（12px）占位。 */
const GlobalStrips = memo(function GlobalStrips({ liveRaces }: { liveRaces: RaceViewModel[] }): JSX.Element | null {
  const { entries: interruptedEntries, triggerDismiss } = useInterruptedCronEntries();
  const { visible: imminentCron, now: cronNow } = useImminentCronTasks();

  const hasRaces = liveRaces.length > 0;
  const hasInterrupted = interruptedEntries.length > 0;
  const hasCron = imminentCron.length > 0;

  if (!hasRaces && !hasInterrupted && !hasCron) return null;

  return (
    <div data-mc-strips className="flex shrink-0 flex-col gap-2 px-6 pb-2.5">
      {hasRaces && <RaceStrip races={liveRaces} />}
      {hasInterrupted && <InterruptedCronCard entries={interruptedEntries} onDismiss={triggerDismiss} />}
      {hasCron && <CronStrip visible={imminentCron} now={cronNow} />}
    </div>
  );
});

// 只接已过滤的行：task 必 enabled 且 next 非空（CronStrip 的 visible 不变量）。
function CronRow({
  task,
  next,
  now,
  onOpenDetail,
}: {
  task: CronTask;
  next: number;
  now: number;
  onOpenDetail?: (task: CronTask) => void;
}): JSX.Element {
  const t = useT();
  const crons = task.crons?.length ? task.crons : [task.cron];
  const [running, setRunning] = useState(false);
  const sessions = useChatStore((s) => s.sessions);

  const targets = useMemo(() => taskTargetIds(task), [task.sessionId, task.sessionIds]);
  const singleTarget = targets.length === 1 ? targets[0] : undefined;
  const boundSession = singleTarget ? sessions.find((m) => m.id === singleTarget) : undefined;
  const lastSession = task.lastSessionId ? sessions.find((m) => m.id === task.lastSessionId) : undefined;
  const navSessionId = singleTarget ?? task.lastSessionId;

  const navigateToSession = (sessionId: string): void => {
    const cs = useChatStore.getState();
    cs.closeNavigationOverlays?.();
    cs.selectSession(sessionId);
    cs.requestSidebarReveal(sessionId);
  };

  const hasPill = targets.length > 0 || Boolean(task.lastSessionId);

  return (
    // 行内混排对齐（离屏墨迹实测 scripts/_cron-align.cjs + scripts/_cron-once-probe.cjs）：
    // items-baseline + 文本 leading-[19px]（行内容高 = 19px 图标按钮），chip / 按钮组 / sessionPill self-center；
    // chip 挂 relative top-px 下移 1px 补齐 self-center 盒几何中心与 19px 行盒 baseline 文本墨迹低 ~1px 差额；
    // 一次性任务自然语言标签使用 font-sans（避免 monospace 中文字形回退上浮失真，实测残差从 -2.52px 降至 -0.53px）；
    // mono 的 * 字形天然上浮 ~2.7px，inline-block + translate-y-[1.5px] 后与数字质心齐平（残差 0.1px）；
    // OctagonX 图标上下左右严格对称，在 self-center 下天然居中对齐；终止/暂停任务统一为 OctagonX。
    <div className="group flex items-baseline gap-1.5 rounded-lg px-1.5 py-0.5 transition hover:bg-bg-hover">
      <div className="min-w-0 flex-1 flex items-baseline gap-1.5">
        <span
          className={`truncate text-[12px] leading-[19px] text-ink ${
            hasPill ? 'shrink-0 max-w-[140px] xl:max-w-[200px]' : 'min-w-0 flex-1'
          }`}
        >
          {task.name}
        </span>
        {singleTarget && (
          <Tip content={boundSession ? `${t('mcCronEnterBoundSession')}: ${boundSession.title}` : t('mcCronEnterBoundSession')}>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                navigateToSession(singleTarget);
              }}
              className="group/pill inline-flex h-[19px] shrink-0 self-center items-center gap-1 rounded-md bg-bg-active/70 px-1.5 text-[11px] leading-[19px] text-ink-soft transition hover:bg-bg-active hover:text-accent"
            >
              <MessageSquare size={10.5} className="shrink-0 self-center text-ink-faint transition group-hover/pill:text-accent" />
              <span className="truncate max-w-[140px] xl:max-w-[200px]">{boundSession?.title ?? singleTarget}</span>
            </button>
          </Tip>
        )}
        {targets.length > 1 && (
          <Tip content={t('cronTargetsBadge', { n: targets.length })}>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenDetail?.(task);
              }}
              className="group/pill inline-flex h-[19px] shrink-0 self-center items-center gap-1 rounded-md bg-bg-active/70 px-1.5 text-[11px] leading-[19px] text-ink-soft transition hover:bg-bg-active hover:text-accent"
            >
              <Layers size={10.5} className="shrink-0 self-center text-ink-faint transition group-hover/pill:text-accent" />
              <span className="tabular-nums">{t('cronTargetsBadge', { n: targets.length })}</span>
            </button>
          </Tip>
        )}
        {targets.length === 0 && task.lastSessionId && (
          <Tip content={lastSession ? `${t('mcCronLastSession')}: ${lastSession.title}` : t('mcCronLastSession')}>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                navigateToSession(task.lastSessionId!);
              }}
              className="group/pill inline-flex h-[19px] shrink-0 self-center items-center gap-1 rounded-md bg-bg-active/40 px-1.5 text-[11px] leading-[19px] text-ink-faint transition hover:bg-bg-active hover:text-accent"
            >
              <MessageSquare size={10.5} className="shrink-0 self-center text-ink-faint transition group-hover/pill:text-accent" />
              <span className="truncate max-w-[140px] xl:max-w-[180px]">{lastSession?.title ?? t('mcCronLastSession')}</span>
            </button>
          </Tip>
        )}
      </div>
      <Tip content={task.onceAt != null ? new Date(task.onceAt).toLocaleString() : crons.join(' | ')}>
        <code
          className={`shrink-0 self-center relative top-px rounded bg-bg-hover px-1.5 text-[10.5px] text-ink-faint ${task.onceAt != null ? 'font-sans' : 'font-mono'}`}
        >
          {task.onceAt != null
            ? t('mcCronOnce')
            : crons.length > 1
              ? `${crons.length}×`
              : (crons[0] ?? task.cron).split(/(\*)/).map((seg, i) =>
                  seg === '*' ? (
                    <span key={i} className="inline-block translate-y-[1.5px]">
                      *
                    </span>
                  ) : (
                    seg
                  ),
                )}
        </code>
      </Tip>
      <Tip content={new Date(next).toLocaleString()}>
        <span className="shrink-0 text-[11px] leading-[19px] tabular-nums text-ink-soft">
          {/* 一次性任务已到期未触发（tick 间隙/补触发窗口）显示「即将触发」而非 0m */}
          {t('mcCronNext')} {task.onceAt != null && next <= now ? t('cronOnceDue') : fmtEta(next, now)}
        </span>
      </Tip>
      <span className={`w-3 shrink-0 text-center text-[11px] leading-[19px] ${task.lastResult === 'ok' ? 'text-ok' : task.lastResult === 'error' ? 'text-err' : 'text-transparent'}`}>
        {task.lastResult === 'ok' ? '✓' : task.lastResult === 'error' ? '✗' : '\u00A0'}
      </span>
      <span className="flex w-[61px] shrink-0 items-center justify-end gap-0.5 self-center opacity-0 transition group-hover:opacity-100">
        {navSessionId && (
          <Tip content={singleTarget ? t('mcCronEnterBoundSession') : t('mcCronLastSession')}>
            <button
              onClick={() => {
                if (navSessionId) navigateToSession(navSessionId);
              }}
              className="rounded-md p-1 text-ink-faint transition hover:bg-bg-active hover:text-ink"
            >
              <MessageSquare size={11} />
            </button>
          </Tip>
        )}
        <Tip content={t('mcCronRunNow')}>
          <button
            disabled={running}
            onClick={() => {
              setRunning(true);
              void useChatStore
                .getState()
                .runCronNow(task.id)
                .finally(() => setTimeout(() => setRunning(false), 1500));
            }}
            className="rounded-md p-1 text-ink-faint transition hover:bg-bg-active hover:text-accent disabled:opacity-50"
          >
            {/* 进行中态用品牌 spinner 替换图标，不用 animate-pulse 表达 loading */}
            {running ? <BrandSpinner size={11} color="var(--accent)" /> : <Play size={11} />}
          </button>
        </Tip>
        <Tip content={t('mcCronPause')}>
          <button
            onClick={() => void useChatStore.getState().saveCron({ ...task, enabled: false })}
            className="rounded-md p-1 text-ink-faint transition hover:bg-err/15 hover:text-err"
          >
            <OctagonX size={11} />
          </button>
        </Tip>
      </span>
    </div>
  );
}

// ------------------------------------------------------------ empty hero

/** 全空看板：优雅的落地空态，引导去新建会话或发起赛马。 */
function EmptyHero(): JSX.Element {
  const t = useT();
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 panel-in">
      {/* 品牌拉霸仪式循环 —— 空看板也有期待感 */}
      <BrandHero size={72} />
      <div className="text-[16px] font-semibold text-ink">{t('mcTitle')}</div>
      <div className="max-w-sm text-center text-[13px] leading-relaxed text-ink-soft">{t('mcEmptyAll')}</div>
      <div className="mt-2 flex items-center gap-3">
        <button
          onClick={() => useChatStore.getState().openNewSession()}
          className="rounded-xl bg-accent px-4 py-2 text-[13px] font-medium text-white transition hover:opacity-85"
        >
          {t('newSession')}
        </button>
        <button
          onClick={() => useRaceStore.getState().openSetup()}
          className="flex items-center gap-1.5 rounded-xl border border-line px-4 py-2 text-[13px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
        >
          <RaceHorse size={18} className="shrink-0" />
          {t('mcStartRace')}
        </button>
      </div>
    </div>
  );
}
