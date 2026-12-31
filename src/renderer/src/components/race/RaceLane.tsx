/**
 * RaceLane — 一条赛道：渲染某个角色 session 的实时输出流。
 * 渲染层直接复用主区 MessageList（ChatView / SideChatPanel 同款）：
 * thinking 动效与折叠、shell/explore 分组进行中展开·结束自动折叠、
 * 活动指示器等交互与主对话完全一致，主区逻辑演进时泳道自动同步。
 */
import { GitFork, Maximize2, MessageCircle, RotateCcw } from 'lucide-react';
import {
  classifyApprovalButtonRole,
  orderApprovalOptionsForCompactCard,
} from '@shared/approvalOptions';
import { COMPACT_APPROVAL_BUTTON_CLASS } from '../approvalButtonStyles';
import { Tip } from '../Tip';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';

import { BrandHero, BrandSpinner } from '../brand';

import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import { showToast } from '../../store/toastStore';
import { useT } from '../../i18n';
import { useAttachmentDraftPipeline } from '../../hooks/useAttachmentDraftPipeline';
import { useSendKeyHandler } from '../../hooks/useSendKeyHandler';
import { useStickToBottom } from '../../hooks/useStickToBottom';
import { useRaceInterventionController } from '@shared-ui/hooks/useRaceInterventionController';
import EliminateButton from './EliminateButton';
import RaceStopButton from './RaceStopButton';
import TuneEntryButton from './TuneEntryButton';
import MessageList from '../MessageList';
import { sliceRepairRound } from '@shared/raceTranscript';
import { sliceInheritedHistory, type RaceHandoverReceipt } from '@shared/raceContext';
import { findRaceRoleViewBySession, resolveRoleLaneElapsedMs, type RaceTerminalRoleState } from '@shared/raceViewModel';
import { type RaceConfirmMode } from '@shared/raceSpec';
import {
  clampRaceInterventionMode,
  raceRoleSupportsNativeSteer,
  type RaceInterventionMode,
  type RacePendingSteer,
  type RaceSendSteeringOptions,
  type RaceSteeringDelivery,
} from '@shared/race';
import { isSidecarBlobRef, type SteerCancelResult } from '@shared/types';
import { stripIpcError } from '@shared/ipcError';
import { fmtElapsed } from '@shared/format';
import { findPendingRequest } from '../mission/SessionCard';
import RaceInterventionDock from './RaceInterventionDock';
import RaceSteerRail, { type SendingSteerItem } from './RaceSteerRail';

/** 无消息时的稳定空数组：选择器每次返回新 [] 会让 hook 的 items 依赖抖动。 */
const EMPTY_MESSAGES: never[] = [];

function RaceAskFreeTextRow({
  sessionId,
  requestId,
  allowFreeText,
}: {
  sessionId: string;
  requestId: string;
  allowFreeText: boolean;
}): JSX.Element {
  const t = useT();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const sendAnswer = (optionId?: string, text?: string): void => {
    if (busy) return;
    setBusy(true);
    void useChatStore
      .getState()
      .answerPermissionTo(sessionId, requestId, optionId, text)
      .catch((err) => {
        showToast({ message: stripIpcError(err) || t('askAnswerFailed'), kind: 'warn' });
      })
      .finally(() => setBusy(false));
  };
  const submit = (): void => {
    if (!note.trim()) return;
    sendAnswer(undefined, note);
  };
  if (!allowFreeText) {
    return (
      <button
        type="button"
        disabled={busy}
        onClick={() => sendAnswer()}
        className="rounded-md border border-line bg-bg px-2 py-0.5 text-[11.5px] text-ink-soft transition hover:bg-bg-hover disabled:opacity-40"
      >
        {t('skip')}
      </button>
    );
  }
  return (
    <div className="flex w-full items-center gap-1.5">
      <input
        type="text"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault();
            submit();
          }
        }}
        placeholder={t('askNotePlaceholder')}
        className="min-w-0 flex-1 rounded-md border border-line bg-bg px-2 py-0.5 text-[11.5px] text-ink outline-none focus:border-accent"
      />
      <button
        type="button"
        disabled={busy || !note.trim()}
        onClick={submit}
        className="shrink-0 rounded-md bg-accent px-2 py-0.5 text-[11.5px] text-white transition hover:opacity-85 disabled:opacity-40"
      >
        {t('send')}
      </button>
    </div>
  );
}

function DeferredRacePendingCard({
  sessionId,
  pending,
}: {
  sessionId: string;
  pending: NonNullable<ReturnType<typeof findPendingRequest>>;
}): JSX.Element {
  const t = useT();
  const [retryNonce, setRetryNonce] = useState(0);
  const [state, setState] = useState<{
    key: string;
    status: 'loading' | 'error';
  }>({ key: '', status: 'loading' });
  const targetKey = `${sessionId}|${pending.id}|${pending.requestId}|${retryNonce}`;
  // 同步记录最新 pending 引用：拦截旧响应在被动 effect 清理前覆写同 id/requestId 的新修订（Round-11 P1）。
  const latestPendingRef = useRef({ targetKey, pending });
  latestPendingRef.current = { targetKey, pending };

  useEffect(() => {
    const capturedPending = pending;
    const fetchFn = window.cyberslots?.sessionMessageBodyGet;
    if (typeof fetchFn !== 'function') {
      setState({ key: targetKey, status: 'error' });
      return;
    }
    let cancelled = false;
    setState({ key: targetKey, status: 'loading' });
    void fetchFn(sessionId, capturedPending.id)
      .then((res) => {
        if (cancelled) return;
        if (
          latestPendingRef.current.targetKey !== targetKey ||
          latestPendingRef.current.pending !== capturedPending
        ) {
          return;
        }
        if (!res) {
          setState({ key: targetKey, status: 'error' });
          return;
        }
        const resolvedOptions =
          Array.isArray(res.body.options) && res.body.options.length > 0
            ? res.body.options
            : capturedPending.options;
        // 仅 permission 缺选项视为异常；ask_user 允许 0 选项纯文本作答（Round-8 P1）。
        if (capturedPending.kind === 'permission' && resolvedOptions.length === 0) {
          setState({ key: targetKey, status: 'error' });
          return;
        }
        // 必须按身份、requestId 与消息修订护栏同时写回 ui.messages 与 ui.pendingRequest 并清除 bodyRef，
        // 否则 answerPermissionTo 会命中旧 ui.pendingRequest.bodyRef 被 fail-closed 拦截（Round-8/9/11 P0/P1）。
        useChatStore.setState((s) => {
          const ui = s.ui[sessionId];
          if (!ui) return s;
          let changed = false;
          let targetMsg: (typeof ui.messages)[number] | undefined;
          let hydratedMsg: (typeof ui.messages)[number] | undefined;
          const hydrateDecision = (
            m: (typeof ui.messages)[number],
          ): (typeof ui.messages)[number] => {
            if (m.kind === 'ask_user') {
              return {
                ...m,
                ...(res.body.text !== undefined ? { body: res.body.text } : {}),
                ...(res.body.question !== undefined ? { question: res.body.question } : {}),
                ...(Array.isArray(res.body.options) ? { options: res.body.options } : {}),
                bodyRef: undefined,
              };
            }
            if (m.kind === 'permission') {
              return {
                ...m,
                ...(res.body.text !== undefined ? { body: res.body.text } : {}),
                ...(Array.isArray(res.body.options) && res.body.options.length > 0 ? { options: res.body.options } : {}),
                ...(res.body.previewImage && m.browserAction
                  ? { browserAction: { ...m.browserAction, previewImage: res.body.previewImage } }
                  : {}),
                ...(res.body.previewImage && m.computerAction
                  ? { computerAction: { ...m.computerAction, previewImage: res.body.previewImage } }
                  : {}),
                bodyRef: undefined,
              };
            }
            return m;
          };
          const messages = ui.messages.map((m) => {
            if (
              m !== capturedPending ||
              (m.kind !== 'permission' && m.kind !== 'ask_user') ||
              m.id !== capturedPending.id ||
              m.requestId !== capturedPending.requestId ||
              m.answeredOptionId !== undefined ||
              !isSidecarBlobRef(m.bodyRef)
            ) {
              return m;
            }
            changed = true;
            targetMsg = m;
            hydratedMsg = hydrateDecision(m);
            return hydratedMsg;
          });
          const pendingReq = ui.pendingRequest;
          const matchPendingReq =
            pendingReq &&
            (pendingReq === targetMsg ||
              (pendingReq === capturedPending &&
                pendingReq.answeredOptionId === undefined &&
                isSidecarBlobRef(pendingReq.bodyRef)));
          if (!changed && !matchPendingReq) return s;
          const nextPendingReq = matchPendingReq
            ? (hydratedMsg && (hydratedMsg.kind === 'permission' || hydratedMsg.kind === 'ask_user')
                ? hydratedMsg
                : (hydrateDecision(pendingReq) as typeof pendingReq))
            : ui.pendingRequest;
          return {
            ui: {
              ...s.ui,
              [sessionId]: {
                ...ui,
                messages: changed ? messages : ui.messages,
                ...(matchPendingReq ? { pendingRequest: nextPendingReq } : {}),
              },
            },
          };
        });
      })
      .catch(() => {
        if (
          cancelled ||
          latestPendingRef.current.targetKey !== targetKey ||
          latestPendingRef.current.pending !== capturedPending
        ) {
          return;
        }
        setState({ key: targetKey, status: 'error' });
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, pending, targetKey]);

  const active = state.key === targetKey;
  if (!active || state.status === 'loading') {
    return <span className="text-[11px] text-ink-soft">{t('loading')}</span>;
  }
  return (
    <div className="flex items-center gap-2 text-[11px] text-ink-soft">
      <span>{t('readFailed')}</span>
      <button
        type="button"
        onClick={() => setRetryNonce((n) => n + 1)}
        className="rounded-md border border-line bg-bg px-2 py-0.5 text-[11.5px] text-ink-soft transition hover:bg-bg-hover"
      >
        {t('retry')}
      </button>
    </div>
  );
}

function HandoverHint({ handover, className = '' }: { handover: RaceHandoverReceipt; className?: string }): JSX.Element {
  const t = useT();
  const trimmed = handover.truncated || (handover.droppedTurns ?? 0) > 0 || (handover.droppedToolOutputs ?? 0) > 0;
  return (
    <div className={`flex items-center justify-center gap-1.5 text-center text-[11.5px] leading-5 text-ink-faint ${className}`} data-testid="race-context-handover">
      <GitFork size={12} className="shrink-0 rotate-180" />
      <span>{t(handover.pending ? 'raceContextHandoverPending' : handover.channel === 'native' ? 'raceContextInjectedNative' : 'raceContextInjectedText', { n: handover.turns })}</span>
      {trimmed && <Tip content={t('raceContextHandoverTrimmed')}><span className="cursor-default">ⓘ</span></Tip>}
    </div>
  );
}

export default function RaceLane({
  title,
  subtitle,
  sessionId,
  tone = 'a',
  running,
  fill = false,
  badge,
  onStop,
  stopTitle,
  stopBusy,
  onRetry,
  retryTitle,
  onEliminate,
  eliminateDesignatedTarget,
  eliminateConfirmMode,
  eliminateResetKey,
  /** 提供则在头部显示 ⚙ 调整角色（引擎/模型/思考档；保存即停当前回合并按新配置重跑）。 */
  onTune,
  finished,
  terminalState,
  runningLabel,
  finishedLabel,
  onZoom,
  steeringOpen,
  onSteeringOpenChange,
  sendSteering,
  steerNative: steerNativeProp,
  pendingSteers,
  onCancelSteering,
  onDismissSteering,
  anchorMessageId,
  hideHeader = false,
  borderless = false,
  panelShell = false,
  headerTag,
  headerExtra,
}: {
  title: string;
  subtitle: string;
  /** 角色 session 尚未创建时为 undefined（显示等待占位）。 */
  sessionId?: string;
  /** 视觉基调：a/b/c=选手 A/B/C（徽章同为品牌金，字母区分）/ neutral=裁判·执行等。 */
  tone?: 'a' | 'b' | 'c' | 'neutral';
  running: boolean;
  /** true = 撞满父容器高度（竞速双泳道：头固定、仅内容区滚动）；
   *  false = 限高内滚（Builder/裁判对照区等页面流式布局里）。 */
  fill?: boolean;
  /** 头像字符（缺省取标题末字：选手 A→A；中文角色名需显式指定）。 */
  badge?: string;
  /** 提供则在进行中时显示 ■ 单角色停止按钮（二段原地确认，停止后可重试该阶段）。 */
  onStop?: () => void;
  /** 停止按钮的提示文案（缺省为选手口径 raceLaneStopTitle）。 */
  stopTitle?: string;
  /** 显式停止请求在途态（来自 raceStore.stoppingRoles）。 */
  stopBusy?: boolean;
  /** 提供则在「已停止」态显示 ↻ 单选手重试按钮（只重跑本选手）。 */
  onRetry?: () => void;
  /** 重试按钮的悬浮提示文案（缺省为选手口径 raceLaneRetryTitle）。 */
  retryTitle?: string;
  /** 提供则显示 ✂ 剔除按钮（二段确认；仅三人以上在场时由父层传入）。 */
  onEliminate?: () => void;
  /** 被剔除者是否为「指定选手」预置目标（二次确认文案提示会切回手动选策略）。 */
  eliminateDesignatedTarget?: boolean;
  /** 剔除确认模式（由表面策略裁决）。 */
  eliminateConfirmMode?: RaceConfirmMode;
  /** 剔除确认状态复位键。 */
  eliminateResetKey?: string | number;
  /** 提供则显示 ⚙ 调整角色（父层按环节/打断态决定是否给）。 */
  onTune?: () => void;
  /** 本阶段产物已落盘 = 真冲线（缺省：!running 视为已冲线，兼容对照区/执行道）。 */
  finished?: boolean;
  /** done 态三分解状态：finished / stopped / skipped（用于终态展示区分）。 */
  terminalState?: RaceTerminalRoleState;
  /** 覆盖运行中状态文案（如「修复中 / 复审中」）。 */
  runningLabel?: string;
  /** 覆盖已交卷状态文案（如未完赛闭环中的「待审阅」）。 */
  finishedLabel?: string;
  /** 提供则在头部显示 ⤢ 放大按钮（父层挂 LaneZoom 弹层）；不传零影响。 */
  onZoom?: () => void;
  /** 内嵌追加指令输入框是否展开（受控；hideHeader 泳道由父层按钮控制，如审计卡）。 */
  steeringOpen?: boolean;
  /** 受控展开态变更回调（缺省 = RaceLane 内部自管）。显式布尔而非 toggle：
   *  发送成功/取消的闭合动作必须幂等，不依赖调用时序。 */
  onSteeringOpenChange?: (open: boolean) => void;
  /** 提供则在运行中显示底部介入坞与 💬 快捷切换；支持立即插话 / 本轮后追加 / 打断并发送。 */
  sendSteering?: (
    text: string,
    attachments?: string[],
    opts?: RaceSendSteeringOptions,
  ) => Promise<{ delivery: RaceSteeringDelivery }>;
  /** 当前角色是否支持原生回合内 steer（缺省按会话能力/引擎矩阵推断）。 */
  steerNative?: boolean;
  /** 待读取 / 待追加 / 已退回的追加指令列表（主进程瞬态投影）。 */
  pendingSteers?: RacePendingSteer[];
  /** 撤回一条已受理待读取指令。 */
  onCancelSteering?: (steerId: string) => Promise<SteerCancelResult>;
  /** 移除一条已退回指令。 */
  onDismissSteering?: (steerId: string) => Promise<boolean>;
  /** 只显示该用户消息起、下一条用户消息前的区间（回看单轮修复）。 */
  anchorMessageId?: string;
  /** 隐藏泳道内置标题栏（嵌入已有独立标题栏的卡片如 AuditCard 时使用）。 */
  hideHeader?: boolean;
  /** 无边框与无独立底衬（直接融入宿主卡片面板背景，避免嵌套框与内边距叠加）。 */
  borderless?: boolean;
  /** 与 AuditCard 并排分栏时共用同一面板壳、h-6 头行盒与内联副标题（A3/A5 轴对齐 + D2 去套娃框）。 */
  panelShell?: boolean;
  /** 泳道头标题右侧轻量标签（如裁判采纳策略胶囊）；传入时由该槽位承担窄屏截断收缩。 */
  headerTag?: ReactNode;
  /** 右侧控制簇内的附加动作按钮位（无视忙碌与否均可达，如「重新选择策略」）。 */
  headerExtra?: ReactNode;
}): JSX.Element {
  const t = useT();
  const messages = useChatStore((s) => (sessionId ? s.ui[sessionId]?.messages : undefined));
  const storeTurnStart = useChatStore((s) => (sessionId ? s.ui[sessionId]?.turnStartedAt : undefined));
  const meta = useChatStore((s) => (sessionId ? s.sessions.find((m) => m.id === sessionId) : undefined));
  const handover = meta?.raceHandoverReceipt;
  const cancelling = useChatStore((s) => (sessionId ? !!s.cancelling[sessionId] : false));
  // 重启后会话消息是懒加载的（仅 selectSession 时水合）；泳道不走
  // 选择链路，需自行触发一次，否则已冲线角色（如执行者）恢复后
  // 永远空白。hydrateSession 幂等，重复调用零成本。
  const hydrateSession = useChatStore((s) => s.hydrateSession);
  const pinHistory = useChatStore((s) => s.pinHistory);
  const unpinHistory = useChatStore((s) => s.unpinHistory);
  useEffect(() => {
    if (!sessionId) return;
    pinHistory(sessionId);
    return () => unpinHistory(sessionId);
  }, [sessionId, pinHistory, unpinHistory]);
  useEffect(() => {
    if (sessionId) hydrateSession(sessionId);
  }, [sessionId, hydrateSession]);
  // 赛马泳道不显示回合 token 统计行（竞速时只看产出；codex 内部多回合
  // 会让统计行夹在提问/输出之间造成误读）。消耗数据不丢：角色会话
  // 从主视图打开时照常显示，用量统计页也照常累计。
  // meta 未到时宁可短暂空白，也不能把继承宿主消息当成角色新产出。
  const scopedMessages = useMemo(() => meta ? sliceInheritedHistory(messages ?? EMPTY_MESSAGES, meta.forkSeedCount) : EMPTY_MESSAGES, [messages, meta]);
  // 回看单轮修复：先按锚点切区间，再滤掉回合统计行（顺序无关，但先切后滤
  // 让 anchorMessageId 命中用户气泡本身 —— 它不会被 turn_end 过滤掉）。
  const visible = useMemo(
    () => sliceRepairRound(scopedMessages, anchorMessageId).filter((m) => m.kind !== 'turn_end'),
    [scopedMessages, anchorMessageId],
  );
  // 待审批/待答直通卡：泳道没有底部 PermissionSheet，引擎弹审批时泳道只
  // 显示一行 "Waiting for approval" 却无处可点，阶段链干等到死（2026-08-03
  // kimi 选手 ls 审批卡死 25 分钟事故）。复用总控台同款直批卡按会话应答。
  const pending = useMemo(() => findPendingRequest(scopedMessages), [scopedMessages]);
  // 优先读取主进程下发的 RaceRoleViewModel 权威态（含后台挂起与成员状态/角色计时）；
  // 独立单元测试直接挂载 RaceLane（raceStore 无记录）时回落本地 chatStore。
  const races = useRaceStore((s) => s.races);
  const roleEntry = useMemo(
    () => (sessionId ? findRaceRoleViewBySession(Object.values(races), sessionId) : undefined),
    [races, sessionId],
  );
  const roleView = roleEntry?.roleView;
  const raceStopping = useRaceStore((s) =>
    roleEntry ? Boolean(s.stoppingRoles[`${roleEntry.vm.id}:${roleEntry.role}`]) : false,
  );
  const stopInFlight = Boolean(stopBusy || raceStopping || (!roleEntry && cancelling));
  const status = useChatStore((s) => (sessionId ? s.sessions.find((m) => m.id === sessionId)?.status : undefined));
  const bgPending = useChatStore((s) => (sessionId ? s.ui[sessionId]?.bgPending : undefined));
  const bgTasks = useChatStore((s) => (sessionId ? s.ui[sessionId]?.backgroundTasks?.tasks : undefined));
  const roleBusy = roleView
    ? roleView.memberStatus === 'running' || Boolean(roleView.backgroundPending)
    : (() => {
        const bgActive = Boolean(bgPending) || Boolean(bgTasks?.some((b) => b.status === 'running'));
        if (bgActive && status !== 'error' && status !== 'closed') return true;
        return status === undefined || status === 'starting' || status === 'running' || status === 'awaiting';
      })();
  const busy = running && !!sessionId && roleBusy;
  const done = Boolean(terminalState) || (finished ?? !running);
  const showBusy = busy;
  // 当前角色实时用时：优先读取主进程投影的 stageRoleDurationMs + turnStartedAt；
  // 独立挂载无 raceStore 记录时回落 chatStore.turnStartedAt 或消息组起点。
  const messageTurnStart = useMemo(() => {
    let end = scopedMessages.length - 1;
    while (end >= 0 && scopedMessages[end]?.kind === 'turn_end') end--;
    for (let i = end; i >= 0; i--) {
      if (scopedMessages[i]?.kind === 'turn_end') return scopedMessages[i + 1]?.createdAt;
    }
    // 首个真实回合还没有边界时，从该回合首条新消息起算；绝不回落宿主时间。
    return end >= 0 ? scopedMessages[0]?.createdAt : undefined;
  }, [scopedMessages]);
  const turnStart = storeTurnStart ?? messageTurnStart;
  const [now, setNow] = useState(() => Date.now());
  const elapsedMs =
    resolveRoleLaneElapsedMs(roleView, now) ??
    (turnStart !== undefined ? Math.max(0, now - turnStart) : undefined);
  useEffect(() => {
    if (!showBusy) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [showBusy]);
  // 选手徽章三档统一品牌金（靠字母区分），neutral 留给裁判/执行等非选手道。
  // 勿改回 warn —— warn 是警示琥珀（浅色 #b45309 / 暗色香槟金），会让 B 徽章从品牌金
  // 里跳出来，违背「选手徽章统一品牌金」这条用户决策（2026-08-12 UI 收口）。
  const toneText = tone === 'neutral' ? 'text-ink-soft' : 'text-accent';
  const toneBorder = tone === 'neutral' ? 'border-line' : 'border-accent';

  // 底部一体式介入坞状态由共享无头控制器统一接管；图片与文档附件走 useAttachmentDraftPipeline。
  const [sendingSteers, setSendingSteers] = useState<SendingSteerItem[]>([]);
  const effectiveSteerNative =
    steerNativeProp ??
    roleView?.steerNative ??
    raceRoleSupportsNativeSteer(meta?.engine, meta?.capabilities?.steer);
  const steerable = showBusy && !!sessionId && !!sendSteering;
  const draftAtts = useAttachmentDraftPipeline({
    disabled: !steerable,
    revokeOnUnmount: true,
    scopeKey: sessionId ?? '',
    pastedImageLabel: t('pastedImage'),
    onFileError: () => showToast({ message: t('raceSteeringImageFailed'), kind: 'error' }),
  });
  const clearDraftAtts = draftAtts.clear;
  const prevSessionIdRef = useRef(sessionId);
  useEffect(() => {
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId;
      clearDraftAtts();
    }
  }, [sessionId, clearDraftAtts]);

  const makeSteerId = (): string =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `steer-${crypto.randomUUID()}`
      : `steer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  const dispatchSteering = async (
    text: string,
    attachmentPaths: string[],
    opts: { replaceSteerId?: string; mode?: RaceInterventionMode } = {},
  ): Promise<boolean> => {
    if (!sendSteering) return false;
    const clientId = makeSteerId();
    const mode = opts.mode ?? intervention.mode;
    setSendingSteers((prev) => [
      ...prev,
      { id: clientId, text, attachmentCount: attachmentPaths.length, createdAt: Date.now() },
    ]);
    try {
      const ack = await sendSteering(text, attachmentPaths.length ? attachmentPaths : undefined, {
        clientId,
        ...(opts.replaceSteerId ? { replaceSteerId: opts.replaceSteerId } : {}),
        ...(mode !== 'steer' ? { mode } : {}),
      });
      if (ack?.delivery === 'steered') {
        showToast({ message: t('raceSteeringSent'), kind: 'success' });
        return true;
      }
      if (ack?.delivery === 'queued_after_turn') {
        showToast({ message: t('raceSteerQueuedSent'), kind: 'success' });
        return true;
      }
      if (ack?.delivery === 'interrupted_and_sent') {
        showToast({ message: t('raceSteerInterruptSent'), kind: 'success' });
        return true;
      }
      throw new Error('steer_not_acknowledged');
    } catch {
      showToast({ message: t('raceSteeringFailed'), kind: 'error', duration: 5000 });
      return false;
    } finally {
      setSendingSteers((prev) => prev.filter((s) => s.id !== clientId));
    }
  };

  const attachmentSummary = useMemo(() => {
    let imageCount = 0;
    let docCount = 0;
    for (const a of draftAtts.attachments) {
      if (a.isImage) imageCount += 1;
      else docCount += 1;
    }
    return { imageCount, docCount, processing: draftAtts.saving };
  }, [draftAtts.attachments, draftAtts.saving]);

  const intervention = useRaceInterventionController({
    steerNative: effectiveSteerNative,
    steerable,
    open: steeringOpen,
    onOpenChange: onSteeringOpenChange,
    resetKey: sessionId ?? '',
    attachments: attachmentSummary,
    onSubmit: async (payload) => {
      const paths = draftAtts.attachments.map((a) => a.path);
      const validReplaceId =
        payload.replaceSteerId && pendingSteers?.some((s) => s.id === payload.replaceSteerId && s.status === 'returned')
          ? payload.replaceSteerId
          : undefined;
      const ok = await dispatchSteering(payload.text, paths, {
        replaceSteerId: validReplaceId,
        mode: payload.mode,
      });
      if (ok) draftAtts.clear();
      return ok;
    },
  });
  const steeringShown = steerable && intervention.open;
  const setSteeringOpen = intervention.setOpen;

  const promoteSteering = async (steerId: string): Promise<void> => {
    if (!steerable || !sendSteering) return;
    try {
      const ack = await sendSteering('', undefined, { mode: 'interrupt', promoteSteerId: steerId });
      if (ack?.delivery === 'interrupted_and_sent') {
        showToast({ message: t('raceSteerInterruptSent'), kind: 'success' });
      }
    } catch {
      showToast({ message: t('raceSteeringFailed'), kind: 'error', duration: 5000 });
    }
  };

  const resendSteering = async (item: RacePendingSteer): Promise<void> => {
    if (!steerable || !sendSteering) return;
    const mode = clampRaceInterventionMode(item.mode, effectiveSteerNative);
    await dispatchSteering(item.text, item.attachments?.length ? item.attachments : [], {
      replaceSteerId: item.id,
      mode,
    });
  };

  const editSteering = (item: RacePendingSteer): void => {
    if (!steerable) return;
    draftAtts.clear();
    if (item.attachments?.length) draftAtts.restorePaths(item.attachments);
    intervention.beginEdit(item);
  };

  const persistedIds = new Set((pendingSteers ?? []).map((s) => s.id));
  const inFlightSendingCount = sendingSteers.filter((s) => !persistedIds.has(s.id)).length;
  const railSteerCount = (pendingSteers?.length ?? 0) + inFlightSendingCount;
  const railHasReturned = Boolean(pendingSteers?.some((s) => s.status === 'returned'));

  // 流式期间贴底自动滚动；用户上翻离底后不打扰（与 SideChatPanel 同策略）。
  // 实现下沉到共享件 useStickToBottom（桌面唯一真源，含「输入层立即打断 + 位置归属
  // 校验 + 粘性打断复挂门禁」三道闸）—— 泳道窄、流式又密，此前那份私有实现只按
  // `messages` 变化无条件钉底、跟随态只由 scroll 读数维护，用户上翻后一推流就被拽回。
  // resetKey 用会话 id：泳道实例跨赛马复用，换会话时复位跟随态。
  const onSteeringKeyDown = useSendKeyHandler<HTMLTextAreaElement>({
    onSend: () => void intervention.submit(),
    onEscape: () => setSteeringOpen(false),
  });
  const stick = useStickToBottom(visible ?? EMPTY_MESSAGES, sessionId ?? '');
  const { scrollRef, contentRef } = stick;

  const isSkipped = terminalState === 'skipped';
  const useBorderlessBody = borderless || panelShell;

  return (
    <div
      className={
        panelShell
          ? `flex min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-line bg-bg-panel p-4 ${fill ? 'min-h-0' : ''} ${isSkipped ? 'opacity-60' : ''}`
          : `flex min-w-0 flex-1 flex-col ${fill ? 'min-h-0' : ''} ${isSkipped ? 'opacity-60' : ''}`
      }
    >
      {!hideHeader && (
        <div className={panelShell ? 'mb-2 flex h-6 shrink-0 flex-col justify-center' : 'flex shrink-0 flex-col gap-0.5 px-1 py-2'}>
          <div className={`flex items-center gap-2 ${panelShell ? 'h-6' : ''}`}>
            <span
              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md border bg-bg-input text-[11px] font-bold ${toneText} ${toneBorder}`}
            >
              {badge ?? title.slice(-1)}
            </span>
            {headerTag ? (
              <>
                <div className="shrink-0 text-[13px] font-semibold text-ink">{title}</div>
                <div className="min-w-0 flex-1 truncate">{headerTag}</div>
              </>
            ) : panelShell && subtitle ? (
              <>
                <div className="shrink-0 text-[13px] font-semibold text-ink">{title}</div>
                <Tip content={subtitle}>
                  <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] font-normal text-ink-faint">
                    {subtitle}
                  </span>
                </Tip>
              </>
            ) : (
              <div className="min-w-0 flex-1 truncate text-[13px] font-semibold text-ink">{title}</div>
            )}
            {/* 右侧状态区 shrink-0 + nowrap：长型号名下移至第二行占满整道宽度，
                首行只留简短角色名与状态/控制按钮，永不互相挤压换行 */}
            <div className="ml-auto flex shrink-0 items-center gap-1 whitespace-nowrap text-[11px] text-ink-faint">
            {terminalState === 'stopped' ? (
              <span className="inline-flex items-center gap-1 font-medium text-warn">
                <span className="h-1.5 w-1.5 rounded-full bg-warn" aria-hidden="true" />
                {t('raceTerminalStopped')}
              </span>
            ) : terminalState === 'skipped' ? (
              <span className="text-ink-faint">{t('raceTerminalSkipped')}</span>
            ) : done ? (
              finishedLabel ?? t('raceLaneFinished')
            ) : showBusy ? (
              <>
                <BrandSpinner size={11} color="var(--accent)" /> {runningLabel ?? t('raceLaneRunning')}
                {elapsedMs !== undefined && (
                  <span className="tabular-nums">· {fmtElapsed(elapsedMs)}</span>
                )}
              </>
            ) : (
              <span className="font-medium text-warn">{t('raceLaneStopped')}</span>
            )}
            {/* 按钮顺序统一：辅助/配置（追加指令、外跳/重选策略、剔除、调整角色）在前，
                启停控制（停止/重试）居后，放大视图收口最右（与顶栏「调整→中止」一致）。 */}
            {!done && steerable && (
              <Tip content={t('raceQuickQuestion')}>
                <button
                  onClick={() => setSteeringOpen(!steeringShown)}
                  aria-label={t('raceSteeringLabel')}
                  aria-expanded={steeringShown}
                  className={`inline-flex items-center gap-1 rounded-md p-1 transition hover:bg-bg-hover hover:text-accent ${
                    steeringShown ? 'text-accent' : 'text-ink-faint'
                  }`}
                >
                  <MessageCircle size={12} />
                  {railSteerCount > 0 && (
                    <span
                      className={`rounded-full px-1 text-[9.5px] font-semibold leading-[14px] ${
                        railHasReturned ? 'bg-warn/20 text-warn' : 'bg-accent-soft text-accent'
                      }`}
                    >
                      {railSteerCount}
                    </span>
                  )}
                </button>
              </Tip>
            )}
            {headerExtra}
            {onEliminate && (
              <EliminateButton
                label={title}
                isDesignatedTarget={eliminateDesignatedTarget}
                confirmMode={eliminateConfirmMode}
                resetKey={eliminateResetKey}
                onConfirm={onEliminate}
              />
            )}
            {onTune && <TuneEntryButton onClick={onTune} variant="icon" />}
            {!done && showBusy && onStop && sessionId && (
              <RaceStopButton
                title={stopTitle ?? t('raceLaneStopTitle')}
                busy={stopInFlight}
                resetKey={sessionId}
                onConfirm={onStop}
              />
            )}
            {!done && !showBusy && onRetry && sessionId && (
              <Tip content={retryTitle ?? t('raceLaneRetryTitle')}>
                <button
                  onClick={onRetry}
                  className="flex items-center gap-1 rounded-md border border-line px-1.5 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                >
                  <RotateCcw size={10} /> {t('raceRetry')}
                </button>
              </Tip>
            )}
            {!isSkipped && onZoom && (
              <Tip content={t('raceZoom')}>
                <button
                  onClick={onZoom}
                  aria-label={t('raceZoom')}
                  className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                >
                  <Maximize2 size={13} />
                </button>
              </Tip>
            )}
          </div>
          </div>
          {subtitle && !panelShell && (
            <Tip content={subtitle} side="bottom" align="start" onlyOverflow>
              <div className="w-fit max-w-full truncate pl-8 font-mono text-[10.5px] text-ink-faint">{subtitle}</div>
            </Tip>
          )}
        </div>
      )}
      {pending && sessionId && (
        <div className="mx-1 mb-1.5 shrink-0 rounded-lg border border-warn/30 bg-warn/10 px-2.5 py-2">
          <div className="line-clamp-2 pb-0.5 text-[12px] leading-normal text-ink">
            {pending.kind === 'permission' ? pending.title : pending.question}
          </div>
          {!isSidecarBlobRef(pending.bodyRef) && pending.body && (
            <div className="mt-1 line-clamp-4 whitespace-pre-wrap text-[11.5px] leading-relaxed text-ink-soft">
              {pending.body}
            </div>
          )}
          {isSidecarBlobRef(pending.bodyRef) ? (
            <div className="mt-1.5 flex items-center gap-2" data-deferred-pending-guard="">
              {onZoom ? (
                <button
                  type="button"
                  onClick={onZoom}
                  className="rounded-md border border-line bg-bg px-2 py-0.5 text-[11.5px] text-ink-soft transition hover:bg-bg-hover"
                >
                  {t('expand')}
                </button>
              ) : (
                <DeferredRacePendingCard sessionId={sessionId} pending={pending} />
              )}
            </div>
          ) : pending.kind === 'ask_user' && pending.options.length === 0 ? (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              <RaceAskFreeTextRow
                sessionId={sessionId}
                requestId={pending.requestId}
                allowFreeText={pending.allowFreeText !== false}
              />
            </div>
          ) : (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {orderApprovalOptionsForCompactCard(pending.options.slice(0, 4)).map((o) => {
                const role = classifyApprovalButtonRole(o);
                return (
                  <button
                    key={o.optionId}
                    onClick={() => void useChatStore.getState().answerPermissionTo(sessionId, pending.requestId, o.optionId)}
                    className={`rounded-md px-2 py-0.5 text-[11.5px] transition ${COMPACT_APPROVAL_BUTTON_CLASS[role]}`}
                  >
                    {o.name}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
      {(() => {
        const scrollBody = (
          <>
            {handover && (!sessionId || !visible?.length) && <HandoverHint handover={handover} className="px-3 pt-3" />}
            {!sessionId || !visible?.length ? (
              <div className="flex h-full min-h-32 flex-col items-center justify-center gap-2 text-[12px] text-ink-faint">
                {/* 泳道级等待按规范用 BrandHero；（无输出）是终态非 loading，保持纯文字 */}
                {showBusy ? (
                  <>
                    <BrandHero size={48} />
                    {t('raceWaitingOutput')}
                  </>
                ) : (
                  t('raceNoOutput')
                )}
              </div>
            ) : (
              <div ref={contentRef} className={`flex min-w-0 flex-col gap-3 ${useBorderlessBody ? 'px-0 pt-1' : 'px-3 pt-3'} pb-6 text-[13px]`} style={{ overflowWrap: 'anywhere' }}>
                {handover && <HandoverHint handover={handover} />}
                <MessageList key={sessionId} sessionId={sessionId} messages={visible} />
              </div>
            )}
          </>
        );
        const rail = (
          <RaceSteerRail
            borderless={useBorderlessBody}
            pendingSteers={pendingSteers}
            sendingSteers={sendingSteers}
            onCancel={onCancelSteering}
            onPromote={steerable ? promoteSteering : undefined}
            onResend={steerable ? resendSteering : undefined}
            onEdit={steerable ? editSteering : undefined}
            onDismiss={onDismissSteering}
          />
        );
        const dock = steerable ? (
          <RaceInterventionDock
            open={steeringShown}
            onOpenChange={setSteeringOpen}
            steerNative={effectiveSteerNative}
            options={intervention.options}
            mode={intervention.mode}
            onModeChange={intervention.setMode}
            text={intervention.text}
            onTextChange={intervention.setText}
            attachments={draftAtts.attachments}
            attachmentsSaving={draftAtts.saving}
            canSubmit={intervention.canSubmit}
            onPaste={draftAtts.onPaste}
            onAddFiles={draftAtts.addFiles}
            onRemoveAttachment={draftAtts.removeAttachment}
            sending={intervention.sending}
            borderless={useBorderlessBody}
            onKeyDown={onSteeringKeyDown}
            onSubmit={() => void intervention.submit()}
          />
        ) : null;
        if (useBorderlessBody) {
          return (
            <>
              <div
                ref={scrollRef}
                onScroll={stick.onScroll}
                className={`overflow-y-auto overflow-x-hidden ${fill ? 'min-h-0 flex-1' : 'max-h-[60vh] min-h-40'}`}
              >
                {scrollBody}
              </div>
              {rail}
              {dock}
            </>
          );
        }
        return (
          <div
            className={`flex flex-col overflow-hidden rounded-xl border border-line bg-bg-panel ${
              fill ? 'min-h-0 flex-1' : 'max-h-[60vh] min-h-40'
            }`}
          >
            <div ref={scrollRef} onScroll={stick.onScroll} className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
              {scrollBody}
            </div>
            {rail}
            {dock}
          </div>
        );
      })()}
    </div>
  );
}
