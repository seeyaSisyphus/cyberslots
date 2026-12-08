/**
 * ExecTranscriptModalHost — 「子代理执行过程」大窗的宿主（挂在消息流层，跨卡片折叠存活）。
 *
 * 为什么宿主必须在消息流层：大窗原先长在卡片（`WorkflowCard` / `TaskCard`）内部，而卡片是
 * **回合折叠的子树** —— 子代理一终态，`foldFinishedTurns` 就把整张卡折进 `Worked for` 一行，
 * 卡片连同大窗一起被卸载。用户报障「我查看时还在执行，subagent 完成后自动把我弹窗关了」，
 * 关窗的不是关闭按钮，是折叠把宿主组件删了。
 *
 * 折叠只发生在**渲染投影**里（`foldFinishedTurns` 的输出），底层 `messages` 数组里那条卡
 * 始终在 —— 所以本宿主按 `(sessionId, msgId)` 直接回查原始消息拿实时快照，既不依赖卡片
 * 存活，也不丢进度。
 *
 * 两条转录来源（与两个 ⤢ 入口一一对应）：
 *  - `kind='workflow'`：卡内 `content.workflow`，按 agentId 经 IPC 读盘，**运行中**每 3s 轮询；
 *  - `kind='task'`：卡内 `content.progress.transcript`，随消息帧到达，直接取用（不读盘）。
 *
 * 关窗只走两条路：①用户点 ✕ / Esc / 遮罩；②宿主真卸载（切会话时 `ChatView` 以
 * `activeSessionId` 为 key 重建）。**终态绝不关窗** —— 终态只把转录折成 `Worked for`
 * 一行（`closed`），内容仍在，一点就开。
 */
import { useEffect, useMemo, useRef, useState } from 'react';

import type { SubagentTranscriptEntry, UnifiedMessage, WorkflowAgentState, WorkflowAgentTranscript } from '@shared/types';
import { agentStateOfToolStatus } from '@shared/agentState';
import { swarmMemberWorkflowState } from '@shared/swarmRail';
import { hasToolCallFallbackSettled, isToolCallActive } from '@shared/toolCallActivity';
import { shouldRenderSubagentResult, TRANSCRIPT_STALL_LIMIT, transcriptPollDelayMs } from '@shared/subagentTranscript';
import { normalizeSubagentStats } from '@shared/taskCardViewModel';
import { useChatStore } from '../store/chatStore';
import { useExecTranscriptStore } from '../store/execTranscriptStore';
import { showToast } from '../store/toastStore';
import { useT } from '../i18n';
import { MOTION_MODAL, resolveMotionMs } from '../lib/motionTokens';
import type { LayerScope } from '../layers/layerStore';
import { SubagentTranscriptModal } from './SubagentTranscript';

type ToolMsg = Extract<UnifiedMessage, { kind: 'tool_call' }>;

/** 该子代理是否仍在跑：决定轮询是否续期、转录是否保持全程展开。 */
function isLive(state: WorkflowAgentState | undefined): boolean {
  return state === 'running' || state === 'queued';
}

const EMPTY_MESSAGES: UnifiedMessage[] = [];

export default function ExecTranscriptModalHost({
  sessionId,
  messages,
  fallbackScope,
}: {
  sessionId: string;
  messages?: UnifiedMessage[];
  fallbackScope?: LayerScope;
}): JSX.Element | null {
  const t = useT();
  const target = useExecTranscriptStore((s) => s.target);
  // 单槽目标可能属于别的会话（侧栏切走但本 MessageList 仍在过渡帧里）：不是我的就不认。
  const mine = target && target.sessionId === sessionId ? target : null;
  const msgId = mine?.msgId;
  const agentId = mine?.agentId;
  const kind = mine?.kind;
  const label = mine?.label ?? '';

  const [data, setData] = useState<{ forId: string; data: WorkflowAgentTranscript } | null>(null);

  const swarmSnapshot = useChatStore((s) =>
    kind === 'swarm' ? s.ui[sessionId]?.swarmSnapshot : undefined,
  );
  const swarmMember =
    kind === 'swarm' && agentId
      ? swarmSnapshot?.members?.find((m) => m.conversationId === agentId)
      : undefined;

  const storeMessages = useChatStore((s) => (messages ? undefined : s.ui[sessionId]?.messages));
  const resolvedMessages = messages ?? storeMessages ?? EMPTY_MESSAGES;

  const msg = useMemo(
    () => (msgId ? resolvedMessages.find((m): m is ToolMsg => m.id === msgId && m.kind === 'tool_call') : undefined),
    [msgId, resolvedMessages],
  );
  const agent = useMemo(
    () => (msg && agentId ? msg.content?.workflow?.phases.flatMap((p) => p.agents).find((a) => a.id === agentId) : undefined),
    [msg, agentId],
  );
  const state = agent?.state;
  const cardActive = isToolCallActive(msg);
  const fallbackSettled = hasToolCallFallbackSettled(msg);
  // task 卡的完整历史寻址键（首个成员；与卡上 sessionFile 同源）。workflow 卡沿用
  // store 里的 agentId。必须是原始字符串，不能把 msg 对象放进轮询 deps。
  const firstTranscriptId = msg?.content?.subagent?.transcriptIds?.[0];
  const transcriptAgentId = kind === 'task' ? (agentId ?? firstTranscriptId) : agentId;
  // workflow 卡：有 agent 快照就以「该子代理自己的状态 ∧ 卡（run）未终态」为准 —— 卡还
  // 开着但这条已经跑完 → 该折就折；反向成员状态卡在 running（agent-end 丢失）时，run
  // 终态（run-end 兜底收口）也能停表，杜绝无上界轮询。快照里找不到（老 run / 引擎未
  // 下发该成员）才退回卡级状态。
  // task 卡：没有逐成员快照，卡级状态就是它的状态。
  const live =
    kind === 'swarm'
      ? swarmMember?.state === 'working'
      : kind === 'workflow' && agent
        ? isLive(state) && cardActive
        : cardActive;

  // 运行中子代理的单独停止：能力由**数据在场**判定（卡上有引擎侧 ids），不按引擎名
  // 硬编码；前台/后台都显示（OMP 的 cancel_subagent 支持任意运行中成员，且不打断
  // 主回合）。批量派发一张卡聚合多个 id → 一次全停。
  const subagentIds = useMemo(() => msg?.content?.subagent?.ids ?? [], [msg]);
  const canCancel = kind === 'task' && cardActive && subagentIds.length > 0;
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelRequested, setCancelRequested] = useState(false);

  // 轮询停表判据要读「最新」状态，但又不能把 agent 放进 effect deps（每个 workflow 帧
  // 都是新对象，会把在飞的请求整片打断重起）。渲染期同步进 ref，与卡片同款做法。
  const stateRef = useRef<WorkflowAgentState | undefined>(undefined);
  stateRef.current = state;
  const liveRef = useRef(live);
  liveRef.current = live;

  // 真卸载（切会话）→ 关窗。依赖只有 (msgId, agentId)：绝不依赖 messages —— 每条消息
  // 更新都会重跑 cleanup，那会把刚打开的大窗自己关掉。
  // 换看另一个子代理时 cleanup 也会先跑，故必须比对「当前目标是否还是我这一个」再关。
  useEffect(() => {
    if (!msgId) return;
    return () => {
      const cur = useExecTranscriptStore.getState().target;
      if (cur && cur.msgId === msgId && cur.agentId === agentId) useExecTranscriptStore.getState().close();
    };
  }, [msgId, agentId]);

  // 承载卡被回退/删除，或 Swarm 快照在 undo/切引擎/切号时被重置或移出成员 → 关窗。
  const swarmGone =
    kind === 'swarm' &&
    (!swarmSnapshot ||
      swarmSnapshot.status === 'not-initialized' ||
      (swarmSnapshot.status === 'ok' &&
        Boolean(agentId) &&
        !swarmSnapshot.members?.some((m) => m.conversationId === agentId)));
  const gone = !!mine && (swarmGone || (kind !== 'swarm' && resolvedMessages.length > 0 && !msg));
  useEffect(() => {
    if (gone) useExecTranscriptStore.getState().close();
  }, [gone]);

  // 引擎终态帧收卡 → 复位停止态（按钮随 canCancel 一起消失）。
  useEffect(() => {
    if (!cardActive) setCancelRequested(false);
  }, [cardActive]);

  // 兜底：请求已发但终态帧迟迟不到 → 复位并中性提示（不谎报成功、不无限转圈）。
  useEffect(() => {
    if (!cancelRequested) return;
    const timer = setTimeout(() => {
      setCancelRequested(false);
      showToast({ message: t('subagentCancelPending'), kind: 'info' });
    }, 12_000);
    return () => clearTimeout(timer);
  }, [cancelRequested, t]);

  const lastTargetKeyRef = useRef('');
  const transcriptTargetKey = msgId && transcriptAgentId ? `${sessionId}|${msgId}|${transcriptAgentId}` : '';
  const dataFor =
    data && transcriptAgentId !== undefined && data.forId === transcriptAgentId ? data.data : undefined;
  const legacyBatch = (msg?.content?.subagent?.transcriptIds?.length ?? 0) > 1;
  const hasInlineTranscript = Boolean(msg?.content?.progress?.transcript?.length);
  const taskDeferredRef =
    kind === 'task' && !legacyBatch && !hasInlineTranscript
      ? msg?.content?.progress?.transcriptRef
      : undefined;
  const taskDeferredIdentity =
    msgId && taskDeferredRef
      ? `${sessionId}|${msgId}|e${msg?.content?.subagent?.runEpoch ?? 1}|w${msg?.content?.subagent?.wave ?? 1}|n${msg?.content?.progress?.transcriptCount ?? 0}`
      : '';
  // 若卡同时带 transcriptAgentId（优先走完整历史通道 sessionWorkflowTranscript），仅在完整历史通道
  // 明确落定且未产出 entries（如 live-only / missing / unavailable）时再回退读取侧车，避免并发双拉与滚动复位。
  const shouldFetchDeferred = Boolean(
    taskDeferredIdentity &&
      msgId &&
      (transcriptAgentId === undefined || (dataFor !== undefined && dataFor.entries.length === 0)),
  );
  const [deferredLive, setDeferredLive] = useState<{
    identity: string;
    ref: string;
    status: 'loading' | 'loaded' | 'error';
    entries: readonly SubagentTranscriptEntry[];
  } | null>(null);
  const deferredLoadedRef = useRef<{ identity: string; ref: string } | null>(null);

  // task 卡外置转录按需读取：仅在打开 ⤢ 大窗且需要回退读取侧车时拉取，关窗立即释放。
  useEffect(() => {
    if (!shouldFetchDeferred || !taskDeferredRef || !msgId) {
      deferredLoadedRef.current = null;
      setDeferredLive(null);
      return;
    }
    const prevLoaded = deferredLoadedRef.current;
    if (
      prevLoaded &&
      prevLoaded.identity === taskDeferredIdentity &&
      (prevLoaded.ref === taskDeferredRef || prevLoaded.ref === '__inline__')
    ) {
      return;
    }
    const fetchFn = window.cyberslots?.sessionMessageTranscript;
    if (!fetchFn) {
      deferredLoadedRef.current = null;
      setDeferredLive({ identity: taskDeferredIdentity, ref: taskDeferredRef, status: 'error', entries: [] });
      return;
    }
    let cancelled = false;
    setDeferredLive({ identity: taskDeferredIdentity, ref: taskDeferredRef, status: 'loading', entries: [] });
    void fetchFn(sessionId, msgId)
      .then((entries) => {
        if (cancelled) return;
        if (entries && entries.length > 0) {
          deferredLoadedRef.current = { identity: taskDeferredIdentity, ref: taskDeferredRef };
          setDeferredLive({ identity: taskDeferredIdentity, ref: taskDeferredRef, status: 'loaded', entries });
        } else {
          deferredLoadedRef.current = null;
          setDeferredLive({ identity: taskDeferredIdentity, ref: taskDeferredRef, status: 'error', entries: [] });
        }
      })
      .catch(() => {
        if (cancelled) return;
        deferredLoadedRef.current = null;
        setDeferredLive({ identity: taskDeferredIdentity, ref: taskDeferredRef, status: 'error', entries: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [shouldFetchDeferred, taskDeferredIdentity, taskDeferredRef, sessionId, msgId]);

  // workflow/task/swarm 卡：按需读盘转录（运行中轮询刷新，支持 waiting→working 复醒续拉；终态/缺失停表）。
  useEffect(() => {
    if (!msgId || !transcriptAgentId) {
      lastTargetKeyRef.current = '';
      setData(null);
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // 零推进退避（阶梯在 @shared/subagentTranscript，双端同构）：指纹优先用
    // nextByte（文件绝对偏移）—— 条目尾部窗口打满后尾 seq 不再前进，但文件仍在增长。
    // 卡与成员状态都卡在运行态时终态判据永不满足，零推进轮询在阶梯放慢后停表。
    let lastAdvance: number | undefined;
    let stall = 0;
    // 仅真正切换查看目标时清空旧数据，waiting↔working 态跃迁复用既有内容原地续拉。
    if (lastTargetKeyRef.current !== transcriptTargetKey) {
      lastTargetKeyRef.current = transcriptTargetKey;
      setData(null);
    }
    const pull = async (): Promise<void> => {
      let failed = false;
      let stopPolling = false;
      let advanced = false;
      try {
        const r = await window.cyberslots.sessionWorkflowTranscript(sessionId, msgId, transcriptAgentId);
        if (!cancelled) {
          setData({ forId: transcriptAgentId, data: r });
          if (r.source === 'live-only') stopPolling = true;
          const fingerprint = r.nextByte ?? r.entries.at(-1)?.seq;
          advanced = fingerprint !== undefined && fingerprint !== lastAdvance;
          lastAdvance = fingerprint;
        }
      } catch {
        failed = true;
        if (!cancelled) setData({ forId: transcriptAgentId, data: { entries: [], unavailable: true } });
      } finally {
        // 拉取**异常**或后端明确标 live-only（该引擎无独立完整历史通道）时不续排；
        // 正常返回（含 missing/unavailable 标记）照旧按 live 续排，
        // 但零推进时逐级退避、连续停滞后停表。
        if (!cancelled && !failed && !stopPolling && liveRef.current) {
          stall = advanced ? 0 : stall + 1;
          if (stall < TRANSCRIPT_STALL_LIMIT) {
            timer = setTimeout(() => void pull(), transcriptPollDelayMs(stall));
          }
        }
      }
    };
    void pull();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [sessionId, msgId, transcriptAgentId, transcriptTargetKey, live]);

  // 关窗动画（modal-scale-out）需要组件在 open=false 后仍挂一拍：目标一清就 return null
  // 会硬切。故渲染入参留一份「最后一次展示」的快照，离场期间照旧显示原内容；
  // 动画结束后定时清空 lastShown.current，避免大转录 entries 在关窗后常驻堆内存。
  const shown = useMemo(() => {
    if (!mine) return null;
    if (kind === 'swarm') {
      return {
        title: label,
        name: swarmMember?.model,
        status: swarmMemberWorkflowState(swarmMember),
        closed: !live,
        entries: dataFor?.entries ?? [],
        taskPrompt: dataFor?.taskPrompt,
        summary: undefined,
        showSummary: false,
        receipt: undefined,
        statsPresent: false,
        notice: dataFor?.missing
          ? t('workflowProcessMissing')
          : dataFor?.unavailable
            ? t('workflowProcessUnavailable')
            : dataFor?.tooLarge
              ? t('workflowProcessTooLarge')
              : undefined,
      };
    }
    if (!msg) return null;
    const summary = msg.content?.text;
    if (kind === 'task') {
      const deferredMatches = Boolean(
        deferredLive &&
          taskDeferredRef &&
          deferredLive.identity === taskDeferredIdentity &&
          (deferredLive.ref === taskDeferredRef || deferredLive.ref === '__inline__'),
      );
      const deferredEntries =
        deferredMatches && deferredLive?.status === 'loaded' ? deferredLive.entries : undefined;
      const deferredWaiting = Boolean(
        shouldFetchDeferred && (!deferredMatches || deferredLive?.status === 'loading'),
      );
      const deferredFailed = Boolean(
        shouldFetchDeferred && deferredMatches && deferredLive?.status === 'error',
      );
      const awaitingPrimary = Boolean(
        transcriptAgentId !== undefined && dataFor === undefined && taskDeferredRef,
      );
      // legacy 批量卡的 live transcript 是**多成员合并流**，不能当成某个成员的实时窗口；
      // 只认按 agentId 拉到的完整历史（未到前显示空/加载态，绝不串台）。
      const liveEntries = legacyBatch
        ? []
        : hasInlineTranscript
          ? (msg.content!.progress!.transcript as readonly SubagentTranscriptEntry[])
          : (deferredEntries ?? []);
      // 完整历史非空才覆盖 live；拉取失败时不能把仍在更新的 live 窗口换成空白。
      // 没有 transcriptAgentId 时 `data` 可能是上一个目标的残留，必须忽略。
      const full = transcriptAgentId !== undefined && dataFor?.entries?.length ? dataFor.entries : undefined;
      let notice: string | undefined;
      if (transcriptAgentId !== undefined) {
        if (full) {
          notice = dataFor?.missing
            ? t('workflowProcessMissing')
            : dataFor?.unavailable
              ? t('workflowProcessUnavailable')
              : dataFor?.tooLarge
                ? t('workflowProcessTooLarge')
                : undefined;
        } else if (deferredWaiting) {
          notice = t('loading');
        } else if (dataFor?.unavailable || dataFor?.missing) {
          notice =
            legacyBatch || liveEntries.length === 0
              ? dataFor.missing
                ? t('workflowProcessMissing')
                : t('workflowProcessUnavailable')
              : t('subagentFullHistoryUnavailableLive');
        } else if (deferredFailed) {
          notice = t('workflowProcessUnavailable');
        }
      } else if (deferredWaiting) {
        notice = t('loading');
      } else if (deferredFailed) {
        notice = t('workflowProcessUnavailable');
      }
      const entries = full ?? liveEntries;
      const taskPrompt = dataFor?.taskPrompt ?? (legacyBatch ? undefined : msg.content?.taskPrompt);
      const receipt = legacyBatch ? false : msg.content?.receipt;
      const statsPresent = legacyBatch ? false : Boolean(normalizeSubagentStats(msg.content?.subagent?.stats));
      const effectiveSummary = legacyBatch ? undefined : summary;
      const showSummary =
        !deferredWaiting &&
        !awaitingPrimary &&
        shouldRenderSubagentResult({
          summary: effectiveSummary,
          taskPrompt,
          entries,
          receipt,
          statsPresent,
        });
      return {
        title: label,
        // 引擎侧同级唯一子代理名（dsh catalog v3）：卡面与放大 header 的身份徽标。
        name: legacyBatch ? undefined : msg.content?.subagent?.name,
        // task 卡没有逐成员快照，但卡自身状态就是它的执行状态（同一套词汇）。
        status: fallbackSettled ? undefined : agentStateOfToolStatus(msg.status),
        closed: !live,
        entries,
        taskPrompt,
        summary: effectiveSummary,
        showSummary,
        receipt,
        statsPresent,
        notice,
      };
    }
    return {
      title: label,
      name: undefined,
      status: fallbackSettled ? undefined : state,
      closed: !live,
      entries: dataFor?.entries ?? [],
      taskPrompt: dataFor?.taskPrompt,
      summary: undefined,
      showSummary: false,
      receipt: undefined,
      statsPresent: false,
      notice: dataFor?.missing
        ? t('workflowProcessMissing')
        : dataFor?.unavailable
          ? t('workflowProcessUnavailable')
          : dataFor?.tooLarge
            ? t('workflowProcessTooLarge')
            : undefined,
    };
  }, [
    msg,
    mine,
    kind,
    label,
    state,
    live,
    dataFor,
    transcriptAgentId,
    fallbackSettled,
    legacyBatch,
    hasInlineTranscript,
    swarmMember,
    deferredLive,
    taskDeferredRef,
    taskDeferredIdentity,
    shouldFetchDeferred,
    t,
  ]);
  const lastShown = useRef<typeof shown>(null);
  if (shown) lastShown.current = shown;
  const [, setReleasedTick] = useState(0);
  useEffect(() => {
    if (shown != null || lastShown.current === null) return;
    const timer = setTimeout(() => {
      if (typeof window === 'undefined') return;
      if (lastShown.current !== null) {
        lastShown.current = null;
        setReleasedTick((n) => n + 1);
      }
    }, resolveMotionMs(MOTION_MODAL, 200) + 60);
    return () => clearTimeout(timer);
  }, [shown]);
  const view = shown ?? lastShown.current;
  if (!view) return null;
  // task 卡：结果摘要与转录正文同源时不重复渲染（与卡内 `!receipt` 同款判据）。
  /** 停止 = 一次取消这张卡聚合的全部运行中子代理（引擎按 id 硬杀；已结束的 no-op）。 */
  const handleCancel = async (): Promise<void> => {
    if (cancelBusy || subagentIds.length === 0) return;
    setCancelBusy(true);
    try {
      const r = await window.cyberslots.sessionCancelSubagents(sessionId, subagentIds);
      if (r.cancelled > 0) {
        setCancelRequested(true);
        // 部分失败不能静默：用户需要知道有 id 没停成（否则以为全停了）。
        showToast({
          message: r.failed > 0 ? t('subagentCancelPartial', { n: r.failed }) : t('subagentCancelSent'),
          kind: r.failed > 0 ? 'warn' : 'info',
        });
      } else if (r.noop > 0) {
        showToast({ message: t('subagentCancelAlreadyDone'), kind: 'info' });
      } else {
        showToast({ message: t('subagentCancelFailed'), kind: 'warn' });
      }
    } catch {
      showToast({ message: t('subagentCancelFailed'), kind: 'warn' });
    } finally {
      setCancelBusy(false);
    }
  };

  return (
    <SubagentTranscriptModal
      open={shown != null}
      title={view.title}
      name={view.name}
      status={view.status}
      fallbackSettled={fallbackSettled}
      entries={view.entries}
      closed={view.closed}
      taskPrompt={view.taskPrompt}
      summary={view.showSummary ? view.summary : undefined}
      receipt={view.receipt}
      statsPresent={view.statsPresent}
      sessionId={sessionId}
      notice={view.notice}
      canCancel={canCancel}
      cancelBusy={cancelBusy || cancelRequested}
      onCancel={() => void handleCancel()}
      fallbackScope={fallbackScope}
      onClose={() => useExecTranscriptStore.getState().close()}
    />
  );
}
