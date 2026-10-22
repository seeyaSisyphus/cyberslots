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

import type { SubagentTranscriptEntry, ToolCallStatus, UnifiedMessage, WorkflowAgentState, WorkflowAgentTranscript } from '@shared/types';
import { isSummaryRedundantByTranscript, TRANSCRIPT_STALL_LIMIT, transcriptPollDelayMs } from '@shared/subagentTranscript';
import { useExecTranscriptStore } from '../store/execTranscriptStore';
import { showToast } from '../store/toastStore';
import { useT } from '../i18n';
import { SubagentTranscriptModal } from './SubagentTranscript';

type ToolMsg = Extract<UnifiedMessage, { kind: 'tool_call' }>;

/** 该子代理是否仍在跑：决定轮询是否续期、转录是否保持全程展开。 */
function isLive(state: WorkflowAgentState | undefined): boolean {
  return state === 'running' || state === 'queued';
}

/** 卡级 `ToolCallStatus` → 子代理状态词汇（`WorkflowAgentState`）。
 *
 *  TaskCard 没有逐成员快照，但卡自身状态就是这张卡的执行状态，且两者语义一一对应 ——
 *  收敛到同一套词汇，大窗徽标与卡头/agent 行读起来才是同一件事。
 *  `proposed`（尚未获批）按「排队中」呈现：它同样不是「在跑」，也还不是终态。 */
function cardState(status: ToolCallStatus | undefined): WorkflowAgentState | undefined {
  switch (status) {
    case 'in_progress':
      return 'running';
    case 'pending':
    case 'proposed':
      return 'queued';
    case 'completed':
      return 'done';
    case 'failed':
      return 'failed';
    case 'canceled':
      return 'cancelled';
    default:
      return undefined;
  }
}

export default function ExecTranscriptModalHost({
  sessionId,
  messages,
}: {
  sessionId: string;
  messages: UnifiedMessage[];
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

  const msg = useMemo(
    () => (msgId ? messages.find((m): m is ToolMsg => m.id === msgId && m.kind === 'tool_call') : undefined),
    [msgId, messages],
  );
  const agent = useMemo(
    () => (msg && agentId ? msg.content?.workflow?.phases.flatMap((p) => p.agents).find((a) => a.id === agentId) : undefined),
    [msg, agentId],
  );
  const state = agent?.state;
  const cardActive = msg?.status === 'in_progress' || msg?.status === 'pending';
  // task 卡的完整历史寻址键（首个成员；与卡上 sessionFile 同源）。workflow 卡沿用
  // store 里的 agentId。必须是原始字符串，不能把 msg 对象放进轮询 deps。
  const firstTranscriptId = msg?.content?.subagent?.transcriptIds?.[0];
  const transcriptAgentId = kind === 'task' ? (agentId ?? firstTranscriptId) : agentId;
  // workflow 卡：有 agent 快照就以「该子代理自己的状态 ∧ 卡（run）未终态」为准 —— 卡还
  // 开着但这条已经跑完 → 该折就折；反向成员状态卡在 running（agent-end 丢失）时，run
  // 终态（run-end 兜底收口）也能停表，杜绝无上界轮询。快照里找不到（老 run / 引擎未
  // 下发该成员）才退回卡级状态。
  // task 卡：没有逐成员快照，卡级状态就是它的状态。
  const live = kind === 'workflow' && agent ? isLive(state) && cardActive : cardActive;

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

  // 承载卡被回退/删除（消息流里已无此 id）→ 关窗。`messages.length > 0` 是必要守卫：
  // 会话切换/hydrate 期间的短暂空数组不是「卡没了」，那种情况由上面的卸载清理负责。
  const gone = !!mine && messages.length > 0 && !msg;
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

  // workflow/task 卡：按需读盘转录（运行中轮询刷新，转录文件流式追加；终态/缺失停表）。
  // task 卡优先用完整历史；文件不可读时由主进程返回一次性 RPC 兜底（source 标记）。
  useEffect(() => {
    if (!msgId || !transcriptAgentId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // 零推进退避（阶梯在 @shared/subagentTranscript，双端同构）：指纹优先用
    // nextByte（文件绝对偏移）—— 条目尾部窗口打满后尾 seq 不再前进，但文件仍在增长。
    // 卡与成员状态都卡在运行态时终态判据永不满足，零推进轮询在阶梯放慢后停表。
    let lastAdvance: number | undefined;
    let stall = 0;
    // 换目标先清空：否则新目标的首帧会显示上一个子代理的转录（读盘有往返）。
    setData(null);
    const pull = async (): Promise<void> => {
      let failed = false;
      let advanced = false;
      try {
        const r = await window.cyberslots.sessionWorkflowTranscript(sessionId, msgId, transcriptAgentId);
        if (!cancelled) {
          setData({ forId: transcriptAgentId, data: r });
          const fingerprint = r.nextByte ?? r.entries.at(-1)?.seq;
          advanced = fingerprint !== undefined && fingerprint !== lastAdvance;
          lastAdvance = fingerprint;
        }
      } catch {
        failed = true;
        if (!cancelled) setData({ forId: transcriptAgentId, data: { entries: [], unavailable: true } });
      } finally {
        // 拉取**异常**不续排：永久性失败（IPC 通道异常）会让轮询每 3s 必败空转；
        // 关窗重开即可重试。正常返回（含 missing/unavailable 标记）照旧按 live 续排，
        // 但零推进时逐级退避、连续停滞后停表。
        if (!cancelled && !failed && liveRef.current) {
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
  }, [sessionId, msgId, transcriptAgentId]);

  // 关窗动画（modal-scale-out）需要组件在 open=false 后仍挂一拍：目标一清就 return null
  // 会硬切。故渲染入参留一份「最后一次展示」的快照，离场期间照旧显示原内容。
  const shown = useMemo(() => {
    if (!msg || !mine) return null;
    const summary = msg.content?.text;
    const dataFor =
      data && transcriptAgentId !== undefined && data.forId === transcriptAgentId ? data.data : undefined;
    if (kind === 'task') {
      const legacyBatch = (msg.content?.subagent?.transcriptIds?.length ?? 0) > 1;
      // legacy 批量卡的 live transcript 是**多成员合并流**，不能当成某个成员的实时窗口；
      // 只认按 agentId 拉到的完整历史（未到前显示空/加载态，绝不串台）。
      const liveEntries = legacyBatch
        ? []
        : ((msg.content?.progress?.transcript ?? []) as readonly SubagentTranscriptEntry[]);
      // 完整历史非空才覆盖 live；拉取失败时不能把仍在更新的 live 窗口换成空白。
      // 没有 transcriptAgentId 时 `data` 可能是上一个目标的残留，必须忽略。
      const full = transcriptAgentId !== undefined && dataFor?.entries?.length ? dataFor.entries : undefined;
      const notice =
        transcriptAgentId !== undefined
          ? full
            ? dataFor?.missing
              ? t('workflowProcessMissing')
              : dataFor?.unavailable
                ? t('workflowProcessUnavailable')
                : dataFor?.tooLarge
                  ? t('workflowProcessTooLarge')
                  : undefined
            : (dataFor?.unavailable || dataFor?.missing) && (legacyBatch || liveEntries.length > 0)
              ? legacyBatch
                ? dataFor?.missing
                  ? t('workflowProcessMissing')
                  : t('workflowProcessUnavailable')
                : t('subagentFullHistoryUnavailableLive')
              : undefined
          : undefined;
      return {
        title: label,
        // task 卡没有逐成员快照，但卡自身状态就是它的执行状态（同一套词汇）。
        status: cardState(msg.status),
        closed: !live,
        entries: full ?? liveEntries,
        taskPrompt: dataFor?.taskPrompt ?? (legacyBatch ? undefined : msg.content?.taskPrompt),
        summary: legacyBatch ? undefined : summary,
        receipt: legacyBatch ? false : msg.content?.receipt,
        notice,
      };
    }
    return {
      title: label,
      status: state,
      closed: !live,
      entries: dataFor?.entries ?? [],
      taskPrompt: dataFor?.taskPrompt,
      summary: undefined,
      receipt: undefined,
      notice: dataFor?.missing
        ? t('workflowProcessMissing')
        : dataFor?.unavailable
          ? t('workflowProcessUnavailable')
          : dataFor?.tooLarge
            ? t('workflowProcessTooLarge')
            : undefined,
    };
  }, [msg, mine, kind, label, state, live, data, transcriptAgentId, t]);
  const lastShown = useRef<typeof shown>(null);
  if (shown) lastShown.current = shown;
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

  const showSummary =
    view.summary != null &&
    view.summary !== view.taskPrompt &&
    !(view.receipt !== true && isSummaryRedundantByTranscript(view.summary, view.entries));

  return (
    <SubagentTranscriptModal
      open={shown != null}
      title={view.title}
      status={view.status}
      entries={view.entries}
      closed={view.closed}
      taskPrompt={view.taskPrompt}
      summary={showSummary ? view.summary : undefined}
      receipt={view.receipt}
      sessionId={sessionId}
      notice={view.notice}
      canCancel={canCancel}
      cancelBusy={cancelBusy || cancelRequested}
      onCancel={() => void handleCancel()}
      onClose={() => useExecTranscriptStore.getState().close()}
    />
  );
}
