/**
 * RaceLaneSheet - 单角色执行过程抽屉（赛马泳道「实时输出」查看器）。
 *
 * 渲染口径与主对话完全一致：消息流走 StreamItems 同一条管线（buildStream -> 
 * foldFinishedTurns -> ThinkingBlock / ActivityGroup / ToolStandalone / MessageBubble），
 * 不再把 thinking / tool 拍平成纯文字行（桌面 RaceLane 复用 MessageList 的同构决策）。
 * 赛马泳道不显示 turn_end 统计行，token 汇总收进抽屉头部（与桌面 RaceLane 口径一致）。
 *
 * 数据源 = remoteStore.raceMessages（raceId:role 键）。本组件负责：
 *  - 打开期 2s 轮询该角色消息 tail 窗口，关闭即停；首次失败给可重试错误态，
 *    后续轮询失败保留旧缓存（近实时链路抖动不该把已读过程清空）；
 *  - 流式贴底跟随 + 上划解锁 + 「回到底部」悬浮钮；
 *  - 进离场动画期间沿用最后一份角色/消息渲染，抽屉内容不闪空；
 *  - 引擎等待审批时角色会话不可从侧栏进入，抽屉内提供直通应答入口
 *    （桌面 RaceLane 同款事故兜底：曾出现选手审批卡死 25 分钟）；
 *  - 执行者/审计员运行中提供 💬 人工补充指令（含图片/文档）：race.steer 走引擎
 *    steer 通道即时注入当前回合，**仅引擎确认后回执成功**，不可注入如实报错
 *    并保留草稿（不做「排队到下一条」假成功：执行/审计常常没有下一条 prompt）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { CircleAlert, GitFork, MessageCircle, RotateCcw, SlidersHorizontal, X } from 'lucide-react';

import type { PendingApproval, RemoteMessage, RemoteRaceLaneSubscribeResult, RemoteWorkflowAgentTranscript } from '../rpc/protocol';
import { rpcErrorMessage } from '../rpc/errors';
import { useI18nStore, useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { foldDefaults, resolveFoldProfile } from '@shared/transcriptFold';
import {
  acquireLaneSub,
  getRaceLaneCwd,
  isLaneSubActive,
  isRaceTailInFlight,
  raceLaneCwdKey,
  recordRaceLaneCwd,
  releaseLaneSub,
  subscribeRaceLaneCwd,
} from '../store/raceMessageWindow';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useForeground } from '../hooks/useForeground';
import { useLiveStreamMessages } from '../hooks/useLiveStream';
import { ApprovalCard } from './ApprovalCard';
import { BrandHero } from './BrandHero';
import { EngineIcon } from './EngineIcon';
import RaceInterventionDock from './RaceInterventionDock';
import { RaceRoleElapsed } from './RaceRoleElapsed';
import RaceSteerRail, { type MobileSendingSteerItem } from './RaceSteerRail';
import { StopRoleButton } from './RaceStageReview';
import { MOBILE_ROLE_KEYS, MOBILE_ROLE_SHORT_KEYS, mobileMemberDotStyle, mobileRoleDisplayText, mobileTerminalRoleDisplayText } from './RaceStatusPill';
import { PlanetOrbit } from './PlanetOrbit';
import { fmtTokens } from '@shared/format';
import {
  clampRaceInterventionMode,
  raceRoleSupportsNativeSteer,
  type RaceInterventionMode,
  type RacePendingSteer,
  type RaceRole,
  type RaceStage,
  type RaceSteerableRole,
  type RaceSteeringDelivery,
} from '@shared/race';
import {
  activeAuditorRoles,
  isAuditorRole,
  isSteerableRole,
  resolveAuditRoleLabels,
} from '@shared/raceAuditRoles';
import { useRaceInterventionController } from '@shared-ui/hooks/useRaceInterventionController';
import type { EngineId, SteerCancelResult, UnifiedMessage } from '@shared/types';
import type { RaceMemberStatus } from '@shared/raceMemberStatus';
import { resolveRaceRoleDisplayStatus } from '@shared/raceRoleState';
import { sliceRepairRound } from '@shared/raceTranscript';
import { resolveRaceSurfaceActions, roleStatusForStageView, type RaceViewModel } from '@shared/raceViewModel';
import { raceRoleDisplayModelLabel } from '@shared/claudeModelLabels';
import { Sheet } from './Sheet';
import { buildRenderItems, type StreamRenderContext } from './StreamItems';
import { renderToolStandalone } from './TurnParts';
import { StreamPane, type StreamPanePrependHandle } from './StreamPane';
import { hasOlderMessages } from '../pages/messageWindow';
import { SessionCwdContext, SessionIdContext, MessageBodyFetcherContext, WorkflowTranscriptFetcherContext } from './sessionScope';
import { isPlanReviewSurface } from '@shared/planAnnotation';
import { client, type DraftDocument, type LocalImage } from '../store/remoteStore';
import { addImageFiles, sendTimeoutMs } from '../services/images';
import {
  addDocumentFiles,
  attachmentSendErrorMessage,
  attachmentTotalIssue,
  documentDraftIssue,
  documentIssueText,
  draftDocumentsToPayload,
} from '../services/attachments';
import { imageDraftIssue, imageLimitForEngine, MOBILE_IMAGE_BASE64_MAX } from '@shared/mobileImagePolicy';
import { copyText } from '../services/clipboard';

const EMPTY_MESSAGES: RemoteMessage[] = [];
const EMPTY_ITEMS: ReturnType<typeof buildRenderItems<RemoteMessage>> = [];

/** 触屏设备（粗指针）：虚拟键盘没有 Shift，若拦截 Enter 发送则换行永无入口 ——
 *  触屏上 Enter 不拦截（浏览器原生插入换行），发送只走发送钮（同 SessionPage）。 */
const TOUCH = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;

type LaneState = RaceMemberStatus;

export default function RaceLaneSheet({
  raceId,
  race,
  role,
  readOnly = false,
  reviewStage,
  anchorMessageId,
  onClose,
  onTune,
}: {
  raceId: string;
  race: RaceViewModel<string> | undefined;
  /** 当前打开的角色；关闭动画期间为 null（内容沿用最后一份）。 */
  role: RaceRole | null;
  /** 只读回看模式：隐藏停止/重试/调参/补充指令，非运行态不轮询。 */
  readOnly?: boolean;
  /** 回看目标环节（用于派生历史角色展示态）。 */
  reviewStage?: RaceStage;
  /** 修复回环轮次锚点消息 id：仅展示从该锚点到下一轮前的消息片段。 */
  anchorMessageId?: string;
  onClose: () => void;
  /** 调整当前角色（引擎/模型/思考档）：打开 RaceTuneSheet 并预聚焦该角色。 */
  onTune?: (role: RaceRole) => void;
}): JSX.Element {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const showToast = useRemoteStore((s) => s.showToast);
  const stopRaceRole = useRemoteStore((s) => s.stopRaceRole);
  const retryRacer = useRemoteStore((s) => s.retryRacer);
  const retryRaceAuditor = useRemoteStore((s) => s.retryRaceAuditor);
  const resumeRace = useRemoteStore((s) => s.resumeRace);
  const auditRolePresets = useRemoteStore((s) => s.settings?.race?.auditRolePresets);
  const raceMessages = useRemoteStore((s) => s.raceMessages);
  const raceMessageWindows = useRemoteStore((s) => s.raceMessageWindows);
  const loadRaceMessages = useRemoteStore((s) => s.loadRaceMessages);
  const loadOlderRaceMessages = useRemoteStore((s) => s.loadOlderRaceMessages);
  const loadRaceMessageBody = useRemoteStore((s) => s.loadRaceMessageBody);
  const connState = useRemoteStore((s) => s.connState);
  const clearStream = useRemoteStore((s) => s.clearStream);
  const seedStreamSnapshot = useRemoteStore((s) => s.seedStreamSnapshot);
  const seedThinkingSnapshot = useRemoteStore((s) => s.seedThinkingSnapshot);
  const approvals = useRemoteStore((s) => s.approvals);

  // 离场动画期间 role 已置 null：沿用最后一份角色 + 缓存消息，避免标题/正文闪空。
  const lastRoleRef = useRef<RaceRole | null>(null);
  if (role) lastRoleRef.current = role;
  const shownRole = role ?? lastRoleRef.current;
  const laneKey = shownRole ? `${raceId}:${shownRole}` : '';
  const rawMessages = shownRole ? raceMessages[laneKey] : undefined;
  const msgWindow = shownRole ? raceMessageWindows[laneKey] : undefined;
  const winValid = !!msgWindow && (!rawMessages || msgWindow.items === rawMessages);
  const messages = rawMessages ?? msgWindow?.items ?? EMPTY_MESSAGES;
  const handover = shownRole ? race?.roleViews[shownRole]?.contextHandover : undefined;

  const view = shownRole ? race?.roleViews[shownRole] : undefined;
  const cfg = shownRole ? race?.roles[shownRole] : undefined;
  const sessionId = shownRole ? race?.sessions[shownRole] : undefined;
  const laneCwdKey = shownRole ? raceLaneCwdKey(raceId, shownRole, sessionId) : '';
  const laneCwd = useSyncExternalStore(
    subscribeRaceLaneCwd,
    () => getRaceLaneCwd(laneCwdKey),
    () => undefined,
  );
  const messagesInvalidated = useRemoteStore((s) => (sessionId ? s.messagesInvalidated[sessionId] ?? 0 : 0));
  // 详细过程（CLI 风格）· 手机端独立开关：泳道按**角色自己的引擎**解析。
  const mobileVerboseTranscript = useRemoteStore((s) => s.settings?.mobileVerboseTranscript);
  const anchoredRound = anchorMessageId
    ? race?.repairHistory?.find((h) => h.builderMessageId === anchorMessageId)
    : undefined;
  const state: LaneState = shownRole && race
    ? reviewStage
      ? reviewStage === 'repairing' && (anchoredRound?.endedAt != null || race.stage === 'done')
        ? 'finished'
        : (() => {
            const st = roleStatusForStageView(race, shownRole, reviewStage);
            return st === 'done' ? 'finished' : st;
          })()
      : view?.memberStatus ??
        (() => {
          const st = roleStatusForStageView(race, shownRole, race.stage);
          return st === 'done' ? 'finished' : st;
        })()
    : 'waiting';

  const [fetch, setFetch] = useState<{ key: string; state: 'loading' | 'ready' | 'failed' }>({ key: '', state: 'loading' });
  const [reloadNonce, setReloadNonce] = useState(0);
  const currentLaneKeyRef = useRef(laneKey);
  currentLaneKeyRef.current = laneKey;

  // 首次打开 / 切换角色 / 手动重试拉取该角色消息 tail 窗口。
  useEffect(() => {
    if (!role) return;
    const key = `${raceId}:${role}`;
    let alive = true;
    setFetch({ key, state: 'loading' });
    void loadRaceMessages(raceId, role).then((ok) => {
      if (!alive) return;
      if (!ok && isRaceTailInFlight(raceId, role)) return;
      setFetch((prev) => (prev.key === key && prev.state === 'ready' ? prev : { key, state: ok ? 'ready' : 'failed' }));
    });
    return () => {
      alive = false;
    };
  }, [raceId, role, loadRaceMessages, reloadNonce]);

  // 断线重连恢复 ready 或角色 sessionId 首次落位时，静默补拉一次最新尾窗（不闪 loading）。
  const prevConnRef = useRef(connState);
  const prevSessionIdRef = useRef<string | undefined>(sessionId);
  useEffect(() => {
    const wasReady = prevConnRef.current === 'ready';
    prevConnRef.current = connState;
    const prevSid = prevSessionIdRef.current;
    prevSessionIdRef.current = sessionId;
    if (!role) return;
    const reconnected = !wasReady && connState === 'ready';
    const sidAppeared = !prevSid && Boolean(sessionId);
    if (!reconnected && !sidAppeared) return;
    const key = `${raceId}:${role}`;
    let alive = true;
    void loadRaceMessages(raceId, role, { snapFloor: true }).then((ok) => {
      if (!alive) return;
      if (!ok && isRaceTailInFlight(raceId, role)) return;
      setFetch((prev) => (prev.key === key && prev.state === 'ready' ? prev : { key, state: ok ? 'ready' : 'failed' }));
    });
    return () => {
      alive = false;
    };
  }, [raceId, role, connState, sessionId, loadRaceMessages]);

  // ── 实时流式订阅（race.subscribeLane）：桌面按连接单播该角色的 session.stream /
  //    session.thinking / session.taskProgress / session.invalidate / session.turnEnded，
  //    并回传中途进入基线快照；老桌面不支持（-32601）或离线时自动回退 2s 轮询。
  //    已冲线/已停止的非活跃泳道不再建立订阅、不再轮询、也不叠实时流缓冲。 ──
  const laneActive = state === 'running' || (!readOnly && state === 'waiting');
  const shouldPoll = Boolean(role) && laneActive;
  const shouldStream = shouldPoll && !anchorMessageId;
  const [laneSubscribed, setLaneSubscribed] = useState(false);

  // 运行中转入已冲线/已停止（含只读回看态）：补一次终态对账拉取，确保最后一段正文落地。
  const prevStateRef = useRef<{ key: string; state: LaneState }>({ key: laneKey, state });
  useEffect(() => {
    const prev = prevStateRef.current;
    prevStateRef.current = { key: laneKey, state };
    if (!role || prev.key !== laneKey) return;
    if (prev.state === 'running' && (state === 'finished' || state === 'stopped')) {
      const key = `${raceId}:${role}`;
      let alive = true;
      void loadRaceMessages(raceId, role).then((ok) => {
        if (!alive) return;
        if (!ok && isRaceTailInFlight(raceId, role)) return;
        setFetch((p) => (p.key === key && p.state === 'ready' ? p : { key, state: ok ? 'ready' : 'failed' }));
      });
      return () => {
        alive = false;
      };
    }
    return undefined;
  }, [raceId, role, laneKey, state, loadRaceMessages]);

  useEffect(() => {
    if (!role || !shouldStream || !sessionId || connState !== 'ready') {
      setLaneSubscribed(false);
      return;
    }
    acquireLaneSub(sessionId);
    let alive = true;
    let subscribed = false;
    void client
      .call<RemoteRaceLaneSubscribeResult>('race.subscribeLane', { raceId, role }, 10_000)
      .then((res) => {
        if (!alive) {
          if (res?.ok && !isLaneSubActive(sessionId) && useRemoteStore.getState().connState === 'ready') {
            void client.call('race.unsubscribeLane', { raceId, role, sessionId }, 5_000).catch(() => undefined);
          }
          return;
        }
        if (res?.ok) {
          subscribed = true;
          setLaneSubscribed(true);
          if (res.cwd) recordRaceLaneCwd(raceId, role, res.sessionId ?? sessionId, res.cwd);
          const targetSid = res.sessionId ?? sessionId;
          if (targetSid) {
            if (res.stream) seedStreamSnapshot?.(targetSid, res.stream, { snapFloor: true });
            if (res.thinking) seedThinkingSnapshot?.(targetSid, res.thinking, { snapFloor: true });
          }
        }
      })
      .catch(() => {
        if (alive) setLaneSubscribed(false);
      });
    return () => {
      alive = false;
      setLaneSubscribed(false);
      const isLast = releaseLaneSub(sessionId);
      if (subscribed && isLast && useRemoteStore.getState().connState === 'ready') {
        void client.call('race.unsubscribeLane', { raceId, role, sessionId }, 5_000).catch(() => undefined);
      }
    };
  }, [raceId, role, sessionId, shouldStream, connState, seedStreamSnapshot, seedThinkingSnapshot]);

  // 桌面工具/回合收尾推送 session.invalidate / session.turnEnded 后立即补拉尾窗（150ms 合并）。
  const prevInvRef = useRef<{ key: string; seq: number }>({ key: '', seq: 0 });
  useEffect(() => {
    const invKey = role && sessionId ? `${raceId}:${role}:${sessionId}` : '';
    if (!invKey || !shouldStream) {
      prevInvRef.current = { key: invKey, seq: messagesInvalidated };
      return;
    }
    if (prevInvRef.current.key !== invKey) {
      prevInvRef.current = { key: invKey, seq: messagesInvalidated };
      return;
    }
    if (messagesInvalidated === prevInvRef.current.seq) return;
    prevInvRef.current = { key: invKey, seq: messagesInvalidated };
    const key = `${raceId}:${role}`;
    let alive = true;
    const timer = window.setTimeout(() => {
      if (document.visibilityState !== 'visible') return;
      void loadRaceMessages(raceId, role!).then((ok) => {
        if (!alive) return;
        if (!ok && isRaceTailInFlight(raceId, role!)) return;
        setFetch((prev) => (prev.key === key && prev.state === 'ready' ? prev : { key, state: ok ? 'ready' : 'failed' }));
      });
    }, 150);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [raceId, role, sessionId, shouldStream, messagesInvalidated, loadRaceMessages]);

  const refreshLane = useCallback(
    (skipIfInFlight: boolean, snapFloor = false): void => {
      if (!role) return;
      if (document.visibilityState !== 'visible') return;
      if (skipIfInFlight && isRaceTailInFlight(raceId, role)) return;
      const key = `${raceId}:${role}`;
      void loadRaceMessages(raceId, role, snapFloor ? { snapFloor: true } : undefined).then((ok) => {
        if (currentLaneKeyRef.current !== key) return;
        if (!ok && isRaceTailInFlight(raceId, role)) return;
        setFetch((prev) => (prev.key === key && prev.state === 'ready' ? prev : { key, state: ok ? 'ready' : 'failed' }));
      });
    },
    [raceId, role, loadRaceMessages],
  );

  // 兜底轮询：实时订阅生效后降频为 8s 对账，老桌面回退 2s；后台页签暂停，回前台三通道立即补拉。
  const pollIntervalMs = laneSubscribed ? 8000 : 2000;
  useEffect(() => {
    if (!role || !shouldPoll) return;
    const timer = window.setInterval(() => refreshLane(true), pollIntervalMs);
    return () => {
      window.clearInterval(timer);
    };
  }, [role, shouldPoll, pollIntervalMs, refreshLane]);

  useForeground(() => {
    if (role && shouldPoll) refreshLane(false, true);
  });

  // key 不匹配说明新角色首帧还没发起拉取：按 loading 渲染，防止闪一帧空态。
  const fetchState = fetch.key === laneKey ? fetch.state : 'loading';

  // 已冲线/已停止且最新快照落地后清理残留流缓冲；关闭抽屉/换道在 220ms 离场动画后清理（防闪空与泄漏）。
  useEffect(() => {
    if (!sessionId) return;
    if ((state === 'finished' || state === 'stopped') && fetchState === 'ready') {
      clearStream?.(sessionId);
    }
  }, [sessionId, state, fetchState, clearStream]);

  const activeLaneSidRef = useRef<string | undefined>(undefined);
  activeLaneSidRef.current = role ? sessionId : undefined;
  useEffect(
    () => () => {
      activeLaneSidRef.current = undefined;
    },
    [],
  );
  useEffect(() => {
    if (!role || !sessionId) return;
    const sid = sessionId;
    return () => {
      window.setTimeout(() => {
        if (activeLaneSidRef.current !== sid && !isLaneSubActive(sid)) {
          clearStream?.(sid);
        }
      }, 260);
    };
  }, [role, sessionId, clearStream]);

  // 非运行态泳道（已冲线/已停止/等待）在本次打开的首次拉取成功前**不渲染旧缓存**：
  // 缓存可能是上次打开（选手还在跑）时的快照，会把已收笔的回合渲染成「子代理仍在执行」，
  // 与抽屉头「已冲线」自相矛盾。运行态泳道保留旧缓存即刻上屏（近实时直播不闪空）。
  const anchorFound = Boolean(anchorMessageId && messages.some((m) => m.id === anchorMessageId));
  const staleCache = fetchState !== 'ready' && state !== 'running';
  const hasOlder = !staleCache && !anchorFound && winValid && hasOlderMessages(msgWindow);
  const gapKey =
    !staleCache && winValid && msgWindow.gap
      ? `${laneKey}:${msgWindow.gap.start}:${msgWindow.gap.end}`
      : '';

  const prependRef = useRef<StreamPanePrependHandle | null>(null);
  const loadingOlderRef = useRef(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const olderOpGenRef = useRef(0);
  const autoGapTriedRef = useRef('');

  useEffect(() => {
    olderOpGenRef.current += 1;
    loadingOlderRef.current = false;
    setLoadingOlder(false);
    autoGapTriedRef.current = '';
  }, [laneKey]);

  const handleLoadOlder = useCallback(
    async (opts: { manual?: boolean; trigger?: 'scroll' | 'program' } = {}): Promise<boolean> => {
      if (!shownRole || loadingOlderRef.current) return true;
      const opGen = ++olderOpGenRef.current;
      const isProgrammatic = opts.trigger === 'program';
      loadingOlderRef.current = true;
      setLoadingOlder(true);
      try {
        const res = await loadOlderRaceMessages(raceId, shownRole, {
          waitForIdle: (shouldAbort) =>
            prependRef.current
              ? prependRef.current.waitForIdle(() => shouldAbort() || olderOpGenRef.current !== opGen)
              : Promise.resolve(true),
          beforeApply: (hasGap) => {
            if (olderOpGenRef.current !== opGen) return;
            prependRef.current?.capture({ viewport: hasGap, preservePin: isProgrammatic });
          },
        });
        return res !== 'failed';
      } finally {
        if (olderOpGenRef.current === opGen) {
          loadingOlderRef.current = false;
          setLoadingOlder(false);
        }
      }
    },
    [raceId, shownRole, loadOlderRaceMessages],
  );

  useEffect(() => {
    if (!gapKey || !role || loadingOlderRef.current || autoGapTriedRef.current === gapKey) return;
    autoGapTriedRef.current = gapKey;
    void handleLoadOlder({ trigger: 'program' });
  }, [gapKey, role, handleLoadOlder]);

  const visibleMessages = useMemo(
    () =>
      anchorMessageId
        ? (sliceRepairRound(
            messages as unknown as readonly UnifiedMessage[],
            anchorMessageId,
          ) as unknown as RemoteMessage[])
        : messages,
    [messages, anchorMessageId],
  );

  // 实时正文/思考流平滑叠加（与主对话 / SideChat 共用 useLiveStreamMessages 管线）：
  // 历史锚点切片、非活跃泳道（已冲线/已停止/只读非运行态）或陈旧缓存期间不叠实时流，防串台。
  const liveEcho = useLiveStreamMessages(sessionId, visibleMessages, {
    enabled: Boolean(sessionId) && !staleCache && !anchorMessageId && laneActive,
  });
  const liveMessages = useMemo(
    () =>
      liveEcho.liveThinking || liveEcho.live
        ? [
            ...liveEcho.base,
            ...(liveEcho.liveThinking ? [liveEcho.liveThinking] : []),
            ...(liveEcho.live ? [liveEcho.live] : []),
          ]
        : liveEcho.base,
    [liveEcho.base, liveEcho.liveThinking, liveEcho.live],
  );

  const items = useMemo(
    () =>
      liveMessages.length > 0 && !staleCache
        ? buildRenderItems(liveMessages, {
            hideTurnStats: true,
            taskRunSettled: state !== 'running',
            // 泳道复用同一渲染出口：只有该角色会话真实在跑时才对尾组驻留。
            turnActive: state === 'running',
          })
        : EMPTY_ITEMS,
    [liveMessages, staleCache, state],
  );

  // ── 单角色停止 / 重试 / 换角色 ────────────────────────────────────────
  // 与顶栏「中止」（race.stop → 整场 aborted）严格区分：动作准入统一消费 resolveRaceSurfaceActions。
  const [roleBusy, setRoleBusy] = useState(false);
  const surface = race ? resolveRaceSurfaceActions(race, { platform: 'mobile' }) : null;
  const laneActions = role ? surface?.laneHeader[role] : undefined;
  const canStopRole = !readOnly && Boolean(role && sessionId && laneActions?.showStop);
  const canRetryRole = !readOnly && Boolean(role && sessionId && laneActions?.showRetry);
  // 打断态由页面级横幅独占 ⚙（契约 352 单一入口），抽屉内让位；只读回看态一律隐藏。
  const canTuneRole = !readOnly && Boolean(role && laneActions?.showTune);
  const stopRoleTurn = async (): Promise<void> => {
    if (!role || roleBusy) return;
    setRoleBusy(true);
    try {
      if (!(await stopRaceRole(raceId, role))) showToast(t('raceDecisionError'));
    } finally {
      setRoleBusy(false);
    }
  };
  const retryRoleTurn = async (): Promise<void> => {
    if (!role || roleBusy) return;
    setRoleBusy(true);
    try {
      const isRacer = role === 'racerA' || role === 'racerB' || role === 'racerC';
      const activeAuditors = race ? activeAuditorRoles(race) : [];
      if (isRacer) {
        if (!(await retryRacer(raceId, role))) showToast(t('raceDecisionError'));
      } else if (isAuditorRole(role) && activeAuditors.length > 1) {
        if (!(await retryRaceAuditor(raceId, role))) showToast(t('raceDecisionError'));
      } else {
        // 非选手单路角色没有「只补跑该角色」的通道：重试 = 重跑当前阶段。
        await resumeRace(raceId);
      }
    } catch {
      showToast(t('raceDecisionError'));
    } finally {
      setRoleBusy(false);
    }
  };

  // 角色会话等待审批：手机侧唯一应答入口（角色会话不入侧栏；只读回看态隐藏）。
  const [approvalOpen, setApprovalOpen] = useState(false);
  const [approvalId, setApprovalId] = useState<string | null>(null);
  const laneApprovals = useMemo(
    () => (readOnly ? [] : (approvals ?? []).filter((a) => !!sessionId && a.sessionId === sessionId)),
    [readOnly, approvals, sessionId],
  );
  const approvalCard =
    (approvalId ? laneApprovals.find((a) => a.requestId === approvalId) : undefined) ?? laneApprovals[0];
  const approvalSessionIdRef = useRef(sessionId);
  const laneApprovalsRef = useRef(laneApprovals);
  approvalSessionIdRef.current = sessionId;
  laneApprovalsRef.current = laneApprovals;

  const openApproval = useCallback((requestId?: string): void => {
    const targetSessionId = approvalSessionIdRef.current;
    if (!targetSessionId || readOnly) return;
    const pick = (list: readonly PendingApproval[]): PendingApproval | undefined => {
      const sessionList = list.filter((a) => a.sessionId === targetSessionId).sort((a, b) => a.createdAt - b.createdAt);
      return requestId ? sessionList.find((a) => a.requestId === requestId) : sessionList[0];
    };
    const cached = pick(laneApprovalsRef.current);
    if (cached) {
      setApprovalId(cached.requestId);
      setApprovalOpen(true);
    }
    void (async () => {
      const reconciled = await useRemoteStore.getState().reconcileApprovals();
      if (approvalSessionIdRef.current !== targetSessionId) return;
      if (reconciled === null) return;
      const fresh = pick(reconciled);
      if (fresh) {
        setApprovalId(fresh.requestId);
        setApprovalOpen(true);
        return;
      }
      setApprovalOpen(false);
      setApprovalId(null);
      showToast(t('approvalGone'));
      useRemoteStore.getState().invalidateMessages(targetSessionId);
    })();
  }, [readOnly, showToast, t]);

  useEffect(() => {
    if (!role) {
      setApprovalOpen(false);
      setApprovalId(null);
    }
  }, [role]);

  // ── 💬 人工补充指令（执行者/审计员运行中；含图片附件）─────────────────
  // 只在**正在施工/审计**的角色泳道开放：选手规划/反驳阶段严禁人工插话（会污染
  // 竞赛公平），执行/审计环节才是人机协同的补充通道；角色停跑或只读回看即无入口。
  const steerRole: RaceSteerableRole | null = shownRole && isSteerableRole(shownRole) ? shownRole : null;
  const activeLaneActions = shownRole ? surface?.laneHeader[shownRole] : undefined;
  const canSteer = !readOnly && Boolean(role && activeLaneActions?.showSteer);
  const rolePendingSteers = steerRole ? race?.roleViews?.[steerRole]?.pendingSteers : undefined;
  const steerNative =
    (steerRole ? race?.roleViews?.[steerRole]?.steerNative : undefined) ??
    raceRoleSupportsNativeSteer(cfg?.engine as EngineId | undefined);
  const [steerImages, setSteerImages] = useState<LocalImage[]>([]);
  /** 非图片文档草稿（PDF / Office / 文本 / 代码）：与图片同生命周期（换道/成功清空）。 */
  const [steerDocs, setSteerDocs] = useState<DraftDocument[]>([]);
  const [sendingSteers, setSendingSteers] = useState<MobileSendingSteerItem[]>([]);
  const steerFileRef = useRef<HTMLInputElement>(null);
  /** 文档选择器（与图片选择器分离：accept 白名单不同，共用会互相污染）。 */
  const steerDocRef = useRef<HTMLInputElement>(null);
  // 图片额度按**本角色引擎**取单角色收图口径（omp 5 张、其余 10 张；7MiB 总量）——
  // 不是 race.create 的扇出额度（6 张 / 5MiB，那是对多选手同时抬图的总量收口）。
  const steerImageLimit = imageLimitForEngine(cfg?.engine);
  /** 移除一张草稿图（撤销 blob 预览 URL；与 SessionPage / RaceFireSheet 同款）。 */
  const removeSteerImage = (previewUrl: string): void => {
    if (previewUrl.startsWith('blob:')) {
      try { URL.revokeObjectURL(previewUrl); } catch { /* ignore */ }
    }
    setSteerImages((list) => list.filter((im) => im.previewUrl !== previewUrl));
  };
  /** 泳道代际：关闭/换角色即自增；在途回执的 setState 只落地到发送时的那一代
   *  （否则换道后旧回执会把草稿/发送态写进新泳道，或谎报新泳道的发送结果）。 */
  const steerGenRef = useRef(0);
  useEffect(() => {
    steerGenRef.current += 1;
    setSteerImages([]);
    setSteerDocs([]);
    setSendingSteers([]);
  }, [raceId, role]);

  const makeSteerId = (): string =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `steer-${crypto.randomUUID()}`
      : `steer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  const persistedIds = new Set((rolePendingSteers ?? []).map((s) => s.id));
  const inFlightSendingCount = sendingSteers.filter((s) => !persistedIds.has(s.id)).length;
  const railSteerCount = (rolePendingSteers?.length ?? 0) + inFlightSendingCount;
  const railHasReturned = Boolean(rolePendingSteers?.some((s) => s.status === 'returned'));

  const dispatchSteerRpc = async ({
    text,
    roleAtSend,
    mode,
    imagesPayload,
    attachmentsPayload,
    timeoutItems,
    fromSteerId,
    attachmentCount,
  }: {
    text: string;
    roleAtSend: RaceSteerableRole;
    mode: RaceInterventionMode;
    imagesPayload?: Array<{ mime: string; dataBase64: string }>;
    attachmentsPayload?: ReturnType<typeof draftDocumentsToPayload>;
    timeoutItems: Array<LocalImage | DraftDocument>;
    fromSteerId?: string;
    attachmentCount: number;
  }): Promise<boolean> => {
    const gen = steerGenRef.current;
    const clientId = makeSteerId();
    setSendingSteers((prev) => [
      ...prev,
      { id: clientId, text, attachmentCount, createdAt: Date.now() },
    ]);
    try {
      const ack = await client.call<{ delivery: RaceSteeringDelivery }>(
        'race.steer',
        {
          raceId,
          role: roleAtSend,
          text,
          clientId,
          ...(mode !== 'steer' ? { mode } : {}),
          ...(fromSteerId ? { fromSteerId } : {}),
          ...(imagesPayload?.length ? { images: imagesPayload } : {}),
          // 文档走独立字段：服务端与 images 合并后统一校验落盘（兼容两代客户端）。
          ...(attachmentsPayload?.length ? { attachments: attachmentsPayload } : {}),
        },
        // 超时随载荷体积缩放（图片 + 文档 + 文本，与发送类 RPC 同口径），基线 30s。
        sendTimeoutMs(timeoutItems, 30_000, text),
      );
      const delivery = ack?.delivery;
      if (delivery !== 'steered' && delivery !== 'queued_after_turn' && delivery !== 'interrupted_and_sent') {
        throw new Error('race_steer_unsupported');
      }
      // 只通知当前仍在看的泳道；换道/离场后的迟到回执不得打断新泳道。
      if (steerGenRef.current === gen) {
        if (delivery === 'queued_after_turn') showToast(t('raceSteerQueuedSent'));
        else if (delivery === 'interrupted_and_sent') showToast(t('raceSteerInterruptSent'));
        else showToast(t('raceLaneSteerSent', { role: t(MOBILE_ROLE_KEYS[roleAtSend]) }));
      }
      void useRemoteStore.getState().refreshRaces?.();
      return steerGenRef.current === gen;
    } catch (err) {
      if (steerGenRef.current === gen) {
        // race.* 的状态/能力拒绝是机器码，给人类读的是「未送达，草稿保留」。
        const reason = err instanceof Error ? err.message : '';
        const fallback = t('raceLaneSteerFailed', { role: t(MOBILE_ROLE_KEYS[roleAtSend]) });
        showToast(
          reason === 'race_not_steerable' || reason === 'race_steer_unsupported' || reason === 'race_invalid_state'
            ? fallback
            : reason.includes('attachment')
              ? attachmentSendErrorMessage(reason)
              : rpcErrorMessage(err, fallback),
        );
      }
      return false;
    } finally {
      if (steerGenRef.current === gen) {
        setSendingSteers((prev) => prev.filter((s) => s.id !== clientId));
      }
    }
  };

  const [replacingIdForSummary, setReplacingIdForSummary] = useState<string | null>(null);
  const editableSource = useMemo(
    () =>
      replacingIdForSummary
        ? rolePendingSteers?.find((s) => s.id === replacingIdForSummary && s.status === 'returned')
        : undefined,
    [replacingIdForSummary, rolePendingSteers],
  );
  const attachmentSummary = useMemo(
    () => ({
      imageCount: steerImages.length,
      docCount: steerDocs.length,
      keptCount:
        editableSource && steerImages.length === 0 && steerDocs.length === 0
          ? editableSource.attachmentCount
          : 0,
    }),
    [steerImages.length, steerDocs.length, editableSource],
  );

  const intervention = useRaceInterventionController({
    steerNative,
    steerable: canSteer,
    resetKey: `${raceId}:${role ?? ''}`,
    attachments: attachmentSummary,
    onSubmit: async (payload) => {
      const roleAtSend = steerRole;
      if (!roleAtSend || !canSteer) return false;
      // 图片配额判据走共享 imageDraftIssue（张数/体积/未编码完成），额度按本角色引擎 —— 超限保留草稿。
      const issue = imageDraftIssue(steerImages, undefined, { limit: steerImageLimit, byteLimit: MOBILE_IMAGE_BASE64_MAX });
      if (issue) {
        showToast(
          issue === 'processing'
            ? t('raceFireImageProcessing')
            : issue === 'count'
              ? locale === 'zh'
                ? `图片最多 ${steerImageLimit} 张`
                : `Max ${steerImageLimit} images`
              : locale === 'zh'
                ? '图片总体积过大，请移除部分图片'
                : 'Images are too large — remove some',
        );
        return false;
      }
      // 文档判据走共享 documentDraftIssue（张数 → 处理中 → 类型 → 体积），与 race.steer
      // 服务端口径同源（10 张 / 10MiB）—— 超限保留草稿、不发送；文案映射只走共享
      // documentIssueText（契约 202：不留第二份四出口映射）。
      const docIssue = documentDraftIssue(steerDocs);
      if (docIssue) {
        showToast(documentIssueText(docIssue));
        return false;
      }
      // 图片 + 文档合计整帧预算（分桶各自通过仍可能合计超限）。
      if (attachmentTotalIssue(steerImages, steerDocs)) {
        showToast(t('attachmentTooLarge'));
        return false;
      }
      const replaceId =
        payload.replaceSteerId &&
        rolePendingSteers?.some((s) => s.id === payload.replaceSteerId && s.status === 'returned')
          ? payload.replaceSteerId
          : undefined;
      const ok = await dispatchSteerRpc({
        text: payload.text,
        roleAtSend,
        mode: payload.mode,
        imagesPayload: steerImages.length
          ? steerImages.map((im) => ({ mime: im.mime, dataBase64: im.dataBase64 }))
          : undefined,
        attachmentsPayload: steerDocs.length ? draftDocumentsToPayload(steerDocs) : undefined,
        timeoutItems: [...steerImages, ...steerDocs],
        fromSteerId: replaceId,
        attachmentCount: payload.attachmentCount,
      });
      if (ok) {
        setSteerImages([]);
        setSteerDocs([]);
        setReplacingIdForSummary(null);
      }
      return ok;
    },
  });
  useEffect(() => {
    setReplacingIdForSummary(intervention.replacingSteerId);
  }, [intervention.replacingSteerId]);

  const handleCancelSteer = async (steerId: string): Promise<SteerCancelResult> => {
    if (!steerRole) return 'unknown';
    const res = await client.call<SteerCancelResult>('race.cancelSteer', {
      raceId,
      role: steerRole,
      steerId,
    });
    void useRemoteStore.getState().refreshRaces?.();
    return res;
  };

  const handlePromoteSteer = async (steerId: string): Promise<void> => {
    if (!steerRole || !canSteer) return;
    try {
      const ack = await client.call<{ delivery: RaceSteeringDelivery }>('race.steer', {
        raceId,
        role: steerRole,
        text: '',
        mode: 'interrupt',
        promoteSteerId: steerId,
      });
      if (ack?.delivery === 'interrupted_and_sent') {
        showToast(t('raceSteerInterruptSent'));
      }
      void useRemoteStore.getState().refreshRaces?.();
    } catch {
      showToast(t('raceLaneSteerFailed', { role: t(MOBILE_ROLE_KEYS[steerRole]) }));
    }
  };

  const handleDismissSteer = async (steerId: string): Promise<void> => {
    if (!steerRole) return;
    await client.call<{ ok: boolean }>('race.dismissSteer', {
      raceId,
      role: steerRole,
      steerId,
    });
    void useRemoteStore.getState().refreshRaces?.();
  };

  const handleResendSteer = async (item: RacePendingSteer): Promise<void> => {
    if (!steerRole || !canSteer) return;
    const mode = clampRaceInterventionMode(item.mode, steerNative);
    await dispatchSteerRpc({
      text: item.text,
      roleAtSend: steerRole,
      mode,
      timeoutItems: [],
      fromSteerId: item.id,
      attachmentCount: item.attachmentCount,
    });
  };

  const handleEditSteer = (item: RacePendingSteer): void => {
    if (!canSteer) return;
    setSteerImages([]);
    setSteerDocs([]);
    setReplacingIdForSummary(item.id);
    intervention.beginEdit(item);
  };

  useBackIntercept(!!role, onClose, { modal: 'race-lane' });
  useBackIntercept(approvalOpen, () => setApprovalOpen(false), { modal: 'race-lane-approval' });
  useBackIntercept(intervention.open, () => intervention.setOpen(false), { modal: 'race-lane-steer' });
  const awaiting = laneApprovals.length > 0;
  // 身份必须稳定：每次渲染新建 ctx 会让 RenderItemNode 的 memo 全部失效（契约 315）。
  const ctx = useMemo<StreamRenderContext>(
    () => ({
      sessionEngine: cfg?.engine,
      sessionModelId: cfg?.modelId,
      onToast: showToast,
      onOpenApproval: openApproval,
      onCopyUserPrompt: (text) => {
        // copyText 永不抛（非安全上下文下 navigator.clipboard 是 undefined），
        // 用返回值决定提示：旧写法的 .catch 接不住属性访问的同步抛。
        void copyText(text).then((ok) => showToast(t(ok ? 'copied' : 'copyFailed')));
      },
      hideUndo: true,
      busy: state === 'running',
      awaiting,
      renderToolCall: renderToolStandalone,
      fold: foldDefaults(resolveFoldProfile(mobileVerboseTranscript, cfg?.engine), 'mobile'),
    }),
    [cfg?.engine, cfg?.modelId, showToast, state, awaiting, openApproval, t, mobileVerboseTranscript],
  );

  const terminalState = !reviewStage && race?.stage === 'done' ? view?.terminalRoleState : undefined;
  const displayStage = reviewStage ? (state === 'finished' ? 'done' : reviewStage) : (race?.stage ?? 'config');
  const displayStatus =
    shownRole && race
      ? resolveRaceRoleDisplayStatus({
          role: shownRole,
          stage: displayStage,
          repairRound: race.repairRound,
          status: state,
        })
      : state;
  const stateText = terminalState
    ? mobileTerminalRoleDisplayText(t, terminalState)
    : mobileRoleDisplayText(t, displayStatus);
  const stateColor =
    state === 'running'
      ? 'var(--accent)'
      : terminalState === 'stopped' || (!terminalState && state === 'stopped')
        ? 'var(--warn)'
        : 'var(--ink-faint)';
  // 模型位走 raceRoleDisplayModelLabel：Claude 别名映射与 DSH/OMP 等目录型引擎 displayName 均显示可读名。
  const modelText = cfg
    ? raceRoleDisplayModelLabel(
        cfg.engine,
        cfg.modelId,
        shownRole ? race?.roleViews[shownRole]?.displayModelLabel : undefined,
        race?.modelLabels,
        locale,
        { short: true },
      )
    : '';
  const effortText = cfg?.effort ?? '';
  const roleLabel = (() => {
    if (!shownRole) return '';
    if (isAuditorRole(shownRole) && race) {
      const auditors = activeAuditorRoles(race);
      if (auditors.length > 1 || race.auditRoleBindings?.[shownRole]) {
        return resolveAuditRoleLabels(auditors, race.auditRoleBindings, locale, auditRolePresets)[shownRole];
      }
    }
    return t(MOBILE_ROLE_KEYS[shownRole]);
  })();
  const firstLoad = fetchState === 'loading';
  const planDock = Boolean(approvalCard && isPlanReviewSurface(approvalCard));

  return (
    <>
      <Sheet open={!!role} onClose={onClose} dock cardClassName="h-[82vh] p-0">
        <div className="shrink-0 border-b" style={{ borderColor: 'color-mix(in srgb, var(--line) 55%, transparent)' }}>
          <div className="flex items-start justify-between gap-2 px-4 pt-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <span
                className={`relative flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-all duration-300 ${
                  state === 'running' ? 'ring-1.5 ring-accent/35 shadow-sm' : ''
                }`}
                style={{
                  border: '1px solid var(--line)',
                  background: state === 'running' ? 'color-mix(in srgb, var(--accent) 12%, var(--bg-hover))' : 'var(--bg-hover)',
                }}
                aria-hidden
              >
                {cfg ? (
                  <EngineIcon engine={cfg.engine} size={15} />
                ) : (
                  <span className="text-[13px] font-semibold text-ink-soft">
                    {shownRole ? t(MOBILE_ROLE_SHORT_KEYS[shownRole]) : ''}
                  </span>
                )}
                {state === 'running' && <PlanetOrbit targetSize={32} />}
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-[14px] font-semibold text-ink">
                    {roleLabel} · {t('racePageLaneMessages')}
                  </span>
                </div>
                {(modelText || effortText) && (
                  <div
                    data-testid="race-lane-meta"
                    className="mt-0.5 flex min-w-0 items-center font-mono text-[10.5px] text-ink-faint"
                  >
                    {modelText && <span className="min-w-0 truncate">{modelText}</span>}
                    {modelText && effortText && <span className="shrink-0 whitespace-pre"> · </span>}
                    {effortText && <span className="shrink-0">{effortText}</span>}
                  </div>
                )}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              {/* 顺序统一：辅助/调整（补充指令、换角色）在前，启停控制（重试/单角色停止，与顶栏「中止」解耦）居后，关闭贴最右；
                  触屏无 hover → 常驻可见（契约 346），热区 28px。 */}
              {canSteer && (
                <button
                  type="button"
                  onClick={() => intervention.toggleOpen()}
                  className={`relative flex h-7 w-7 items-center justify-center rounded-full transition active:scale-90 active:bg-bg-hover ${
                    intervention.open ? 'text-accent' : 'text-ink-faint active:text-ink'
                  }`}
                  aria-label={t('raceLaneSteer')}
                  aria-expanded={intervention.open}
                >
                  <MessageCircle size={15} />
                  {railSteerCount > 0 && (
                    <span
                      className="absolute -right-0.5 -top-0.5 flex h-3.5 min-w-[14px] items-center justify-center rounded-full px-1 text-[9px] font-bold leading-none text-white"
                      style={{ background: railHasReturned ? 'var(--warn)' : 'var(--accent)' }}
                    >
                      {railSteerCount}
                    </span>
                  )}
                </button>
              )}
              {canTuneRole && onTune && role && (
                <button
                  type="button"
                  onClick={() => onTune(role)}
                  className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
                  aria-label={t('raceTuneAdjust')}
                >
                  <SlidersHorizontal size={15} />
                </button>
              )}
              {canRetryRole && (
                <button
                  type="button"
                  disabled={roleBusy}
                  onClick={() => void retryRoleTurn()}
                  className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink disabled:opacity-40"
                  aria-label={t('raceRetry')}
                >
                  <RotateCcw size={15} />
                </button>
              )}
              {canStopRole && (
                <StopRoleButton
                  shape="rounded-full"
                  iconSize={12}
                  disabled={roleBusy}
                  resetKey={`${raceId}:${role ?? ''}`}
                  onConfirm={() => void stopRoleTurn()}
                />
              )}
              <button
                type="button"
                onClick={onClose}
                className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
                aria-label={t('close')}
              >
                <X size={15} />
              </button>
            </div>
          </div>
          <div className="flex items-center gap-1.5 px-4 pb-2.5 pt-1.5 text-[10.5px]">
            {(state === 'stopped' || state === 'waiting' || displayStatus === 'pending_review') && (
              <span style={mobileMemberDotStyle(state === 'stopped' ? 'stopped' : 'waiting')} />
            )}
            <span style={{ color: stateColor, fontWeight: state === 'running' ? 500 : 400 }}>{stateText}</span>
            {(!readOnly || (!anchorMessageId && (!reviewStage || reviewStage === race?.stage))) && (
              <RaceRoleElapsed
                raceId={race?.id ?? ''}
                stage={race?.stage ?? 'config'}
                role={shownRole}
                view={view}
                running={state === 'running'}
                prefix="· "
                className="text-[10.5px] leading-normal"
              />
            )}
            {(view?.inputTokens != null || view?.outputTokens != null) && (
              <span className="ml-auto shrink-0 font-mono tabular-nums" style={{ color: 'var(--ink-faint)' }}>
                ↑ {fmtTokens(view?.inputTokens)} · ↓ {fmtTokens(view?.outputTokens)}
              </span>
            )}
          </div>
        </div>

        {/* 泳道也渲染工具卡（StreamPane → RenderItemNode）：注入本角色会话 id 与
            **race 面的取回通道** —— 角色会话带 raceId，`session.messageBody` 的守卫会
            按 4004 拒，必须走 `race.messageBody {raceId, role}`（信任边界与 race.messages 一致）。 */}
        <SessionIdContext.Provider value={sessionId ?? ''}>
        <SessionCwdContext.Provider value={laneCwd}>
        <MessageBodyFetcherContext.Provider
          value={
            shownRole && sessionId
              ? (messageId) => loadRaceMessageBody(raceId, shownRole, sessionId, messageId)
              : null
          }
        >
        {/* Workflow 子代理转录同款：泳道内「查看执行过程」走 race.workflowTranscript
            （角色会话被 session 面守卫 4004 拒；无覆盖时 TurnParts 回退会话面通道）。 */}
        <WorkflowTranscriptFetcherContext.Provider
          value={
            shownRole
              ? (messageId, agentId) =>
                  client.call<RemoteWorkflowAgentTranscript>(
                    'race.workflowTranscript',
                    { raceId, role: shownRole, messageId, agentId },
                    30_000,
                  )
              : null
          }
        >
        <StreamPane
          items={items}
          ctx={ctx}
          scrollKey={(() => {
            const sessionLaneKey = sessionId ? `${laneKey}:${sessionId}` : laneKey;
            return anchorMessageId ? `${sessionLaneKey}:${anchorMessageId}` : sessionLaneKey;
          })()}
          hasOlder={hasOlder}
          loadingOlder={loadingOlder}
          onLoadOlder={handleLoadOlder}
          prependHandleRef={prependRef}
          before={<>
          {handover && (
            <div className="mb-2.5 flex items-start justify-center gap-1.5 px-3 text-center text-[11px] leading-5" style={{ color: 'var(--ink-faint)' }} data-testid="race-context-handover">
              <GitFork size={12} className="mt-1 shrink-0 rotate-180" />
              <span className="min-w-0" data-testid="race-context-handover-copy">
                <span className="block">{t(handover.pending ? 'raceContextHandoverPending' : handover.channel === 'native' ? 'raceContextInjectedNative' : 'raceContextInjectedText', { n: handover.turns })}</span>
                {(handover.truncated || (handover.droppedTurns ?? 0) > 0 || (handover.droppedToolOutputs ?? 0) > 0) && (
                  <span className="block" data-testid="race-context-handover-trimmed">· {t('raceContextHandoverTrimmed')}</span>
                )}
              </span>
            </div>
          )}
          {laneApprovals.length > 0 && (
              <button
                type="button"
                onClick={() => openApproval(laneApprovals[0]!.requestId)}
                className="mb-2.5 flex w-full items-center gap-2 rounded-xl border px-3 py-2 text-left transition active:scale-[0.99]"
                style={{
                  borderColor: 'color-mix(in srgb, var(--warn) 35%, transparent)',
                  background: 'color-mix(in srgb, var(--warn) 10%, transparent)',
                }}
              >
                <CircleAlert size={14} className="shrink-0" style={{ color: 'var(--warn)' }} />
                <span className="min-w-0 flex-1">
                  <span className="block text-[12px] font-medium" style={{ color: 'var(--ink)' }}>
                    {t('approvalTitle')}
                  </span>
                  <span className="block truncate text-[11px]" style={{ color: 'var(--ink-faint)' }}>
                    {laneApprovals[0]!.title}
                  </span>
                </span>
                <span className="shrink-0 text-[11px] font-medium" style={{ color: 'var(--warn)' }}>
                  {t('reviewApproval')} {'›'} 
                </span>
              </button>
          )}
        </>} empty={fetchState === 'failed' ? (
              <div className="flex h-full min-h-40 flex-col items-center justify-center gap-2 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
                <span>{t('raceLaneLoadFailed')}</span>
                <button
                  type="button"
                  onClick={() => setReloadNonce((n) => n + 1)}
                  className="rounded-lg border px-3 py-1"
                  style={{ borderColor: 'var(--line)', color: 'var(--ink-soft)' }}
                >
                  {t('raceRetry')}
                </button>
              </div>
            ) : firstLoad || state === 'running' ? (
              <div className="flex h-full min-h-40 flex-col items-center justify-center gap-3">
                <BrandHero size={firstLoad && state !== 'running' ? 44 : 48} />
                <span className="text-[12px]" style={{ color: 'var(--ink-faint)' }}>
                  {firstLoad && state !== 'running' ? t('loading') : t('raceWaitingOutput')}
                </span>
              </div>
            ) : (
              <div className="flex h-full min-h-40 items-center justify-center text-[12px]" style={{ color: 'var(--ink-faint)' }}>
                {t('raceNoOutput')}
              </div>
            )}
        />
        </WorkflowTranscriptFetcherContext.Provider>
        </MessageBodyFetcherContext.Provider>
        </SessionCwdContext.Provider>
        </SessionIdContext.Provider>
        {!readOnly && (
          <RaceSteerRail
            pendingSteers={rolePendingSteers}
            sendingSteers={sendingSteers}
            onCancel={steerRole ? handleCancelSteer : undefined}
            onPromote={canSteer && steerRole ? handlePromoteSteer : undefined}
            onResend={canSteer && steerRole ? handleResendSteer : undefined}
            onEdit={canSteer && steerRole ? handleEditSteer : undefined}
            onDismiss={steerRole ? handleDismissSteer : undefined}
          />
        )}
        {canSteer && (
          <RaceInterventionDock
            open={intervention.open}
            onOpenChange={intervention.setOpen}
            steerNative={steerNative}
            options={intervention.options}
            mode={intervention.mode}
            onModeChange={intervention.setMode}
            text={intervention.text}
            onTextChange={intervention.setText}
            images={steerImages}
            docs={steerDocs}
            hasKeptAttachments={intervention.attachmentSummary.hasKeptAttachments}
            keptAttachmentCount={intervention.attachmentSummary.keptCount}
            sending={intervention.sending}
            canSubmit={intervention.canSubmit}
            touch={TOUCH}
            fileInputRef={steerFileRef}
            docInputRef={steerDocRef}
            onAddImages={(files) =>
              addImageFiles(files, steerImages, setSteerImages, showToast, {
                limit: steerImageLimit,
                byteLimit: MOBILE_IMAGE_BASE64_MAX,
              })
            }
            onRemoveImage={removeSteerImage}
            onAddDocs={(files) =>
              addDocumentFiles(files, steerDocs, setSteerDocs, showToast, {
                imageTarget: {
                  images: steerImages,
                  setImages: setSteerImages,
                  limit: steerImageLimit,
                  byteLimit: MOBILE_IMAGE_BASE64_MAX,
                },
              })
            }
            onRemoveDoc={(key) => setSteerDocs((prev) => prev.filter((item) => item.key !== key))}
            onSubmit={() => void intervention.submit()}
          />
        )}
      </Sheet>

      {/* 等待审批直通应答（嵌套 Sheet 盖在执行过程之上；应答成功后 approval.resolved
          推送把卡片移出列表，本层随之自动收起）。 */}
      <Sheet
        open={approvalOpen && !!approvalCard}
        onClose={() => setApprovalOpen(false)}
        dock={planDock}
        portal
        zLayer="highSheet"
        cardClassName={planDock ? 'h-[85vh] max-h-[88vh] flex flex-col p-0' : ''}
      >
        {approvalCard && (
          <ApprovalCard
            key={approvalCard.requestId}
            card={approvalCard}
            dock={planDock}
            onSnooze={() => setApprovalOpen(false)}
            onDone={() => undefined}
          />
        )}
      </Sheet>
    </>
  );
}
