/**
 * RaceLane — 一条赛道：渲染某个角色 session 的实时输出流。
 * 渲染层直接复用主区 MessageList（ChatView / SideChatPanel 同款）：
 * thinking 动效与折叠、shell/explore 分组进行中展开·结束自动折叠、
 * 活动指示器等交互与主对话完全一致，主区逻辑演进时泳道自动同步。
 */
import { GitFork, ImagePlus, Maximize2, MessageCircle, RotateCcw, Square } from 'lucide-react';
import { Tip } from '../Tip';
import { type ChangeEvent, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';

import { BrandHero, BrandSpinner } from '../brand';

import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import { showToast } from '../../store/toastStore';
import { useT } from '../../i18n';
import { usePasteImages } from '../../hooks/usePasteImages';
import { useSendKeyHandler } from '../../hooks/useSendKeyHandler';
import { useStickToBottom } from '../../hooks/useStickToBottom';
import EliminateButton from './EliminateButton';
import TuneEntryButton from './TuneEntryButton';
import { IconButton } from '../IconButton';
import MessageList from '../MessageList';
import { PastedImageTray } from '../PastedImageTray';
import { sliceRepairRound } from '@shared/raceTranscript';
import { sliceInheritedHistory, type RaceHandoverReceipt } from '@shared/raceContext';
import { findRaceRoleViewBySession, resolveRoleLaneElapsedMs } from '@shared/raceViewModel';
import type { RacePendingSteer } from '@shared/race';
import type { SteerCancelResult } from '@shared/types';
import { fmtElapsed } from '@shared/format';
import { findPendingRequest } from '../mission/SessionCard';
import RaceSteerRail, { type SendingSteerItem } from './RaceSteerRail';

/** 无消息时的稳定空数组：选择器每次返回新 [] 会让 hook 的 items 依赖抖动。 */
const EMPTY_MESSAGES: never[] = [];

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
  onRetry,
  onEliminate,
  /** 提供则在头部显示 ⚙ 调整角色（引擎/模型/思考档；保存即停当前回合并按新配置重跑）。 */
  onTune,
  finished,
  runningLabel,
  finishedLabel,
  onZoom,
  steeringOpen,
  onSteeringOpenChange,
  sendSteering,
  pendingSteers,
  onCancelSteering,
  onDismissSteering,
  anchorMessageId,
  hideHeader = false,
  borderless = false,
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
  /** 提供则在进行中时显示 ■ 单选手中止按钮（中止后可重试该阶段）。 */
  onStop?: () => void;
  /** 提供则在「已停止」态显示 ↻ 单选手重试按钮（只重跑本选手）。 */
  onRetry?: () => void;
  /** 提供则显示 ✂ 剔除按钮（二段确认；仅三人以上在场时由父层传入）。 */
  onEliminate?: () => void;
  /** 提供则显示 ⚙ 调整角色（父层按环节/打断态决定是否给）。 */
  onTune?: () => void;
  /** 本阶段产物已落盘 = 真冲线（缺省：!running 视为已冲线，兼容对照区/执行道）。 */
  finished?: boolean;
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
  /** 提供则在运行中显示 💬 追加指令入口；走 steer 通道即时发送（可带图片附件）。
   *  引擎/环节不受理时 Promise reject（不静默排队）—— UI 据此如实报失败并保留草稿。 */
  sendSteering?: (
    text: string,
    attachments?: string[],
    opts?: { clientId?: string; replaceSteerId?: string },
  ) => Promise<{ delivery: 'steered' }>;
  /** 待读取 / 已退回的追加指令列表（主进程瞬态投影）。 */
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
  const raceInterrupted = roleEntry?.vm.interrupted === true;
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
  const done = finished ?? !running;
  // 另一侧空窗：回合正常收笔（status→idle）与产物落盘（race.artifacts）
  // 是两条 IPC 链路，前者先到会闪一帧「已停止」再翻「已冲线」。正常
  // 收笔给一小段宽限期继续算忙碌；宽限内产物仍未落盘（真异常）才落停。
  // 用户 ■ 中止（stopReason=cancelled）或整场已打断（raceInterrupted）不进宽限，立即显示已停止。
  const lastStopReason = useMemo(() => {
    for (let i = scopedMessages.length - 1; i >= 0; i--) {
      const m = scopedMessages[i];
      if (m?.kind === 'turn_end') return m.stopReason;
    }
    return undefined;
  }, [scopedMessages]);
  const settling =
    running &&
    !raceInterrupted &&
    !done &&
    !busy &&
    (roleView ? roleView.status === 'idle' : status === 'idle') &&
    lastStopReason !== 'cancelled';
  const [graceBusy, setGraceBusy] = useState(false);
  useEffect(() => {
    if (!settling) {
      setGraceBusy(false);
      return;
    }
    setGraceBusy(true);
    const t = window.setTimeout(() => setGraceBusy(false), 2000);
    return () => window.clearTimeout(t);
  }, [settling]);
  const showBusy = busy || graceBusy;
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

  // 追加指令内嵌输入框：父层没给 onSteeringOpenChange 时自管展开态（普通泳道头部 💬）；
  // 父层给了（如审计卡 hideHeader 把按钮挂卡头）则以父层为准。
  const [steeringOpenInner, setSteeringOpenInner] = useState(false);
  const [steeringText, setSteeringText] = useState('');
  const [steeringSending, setSteeringSending] = useState(false);
  const [sendingSteers, setSendingSteers] = useState<SendingSteerItem[]>([]);
  const [replacingSteerId, setReplacingSteerId] = useState<string | null>(null);
  const images = usePasteImages({
    onFileError: () => showToast({ message: t('raceSteeringImageFailed'), kind: 'error' }),
  });
  const attachInputRef = useRef<HTMLInputElement>(null);
  const setSteeringOpen = (open: boolean): void => {
    if (onSteeringOpenChange) onSteeringOpenChange(open);
    else setSteeringOpenInner(open);
  };
  // 只有「运行中 + 有会话 + 有 steer 通道」才可发指令：停摆/冲线后不该挂着可编辑
  // 输入框。渲染期同步收起本地展开态 —— 不放进 effect 反向调父层回调（那等于在父层
  // 渲染里 setState，且回调身份每拍变化会让 effect 反复跑）；受控方的展开态由父层按
  // 同样的「停摆即收起」规则自行复位（见 AuditCard）。
  const steerable = showBusy && !!sessionId && !!sendSteering;
  const [prevSteerable, setPrevSteerable] = useState(steerable);
  if (prevSteerable !== steerable) {
    setPrevSteerable(steerable);
    if (!steerable) setSteeringOpenInner(false);
  }
  const steeringShown = steerable && (steeringOpen ?? steeringOpenInner);

  const makeSteerId = (): string =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `steer-${crypto.randomUUID()}`
      : `steer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  const dispatchSteering = async (
    text: string,
    attachmentPaths: string[],
    replaceSteerId?: string,
  ): Promise<boolean> => {
    if (!sendSteering) return false;
    const clientId = makeSteerId();
    setSendingSteers((prev) => [
      ...prev,
      { id: clientId, text, attachmentCount: attachmentPaths.length, createdAt: Date.now() },
    ]);
    try {
      const ack = await sendSteering(text, attachmentPaths.length ? attachmentPaths : undefined, {
        clientId,
        ...(replaceSteerId ? { replaceSteerId } : {}),
      });
      // 只有真实 steer 受理才算成功（resolve 但无投递标记 = 异常通道，报失败不装成功）。
      if (ack?.delivery !== 'steered') throw new Error('steer_not_acknowledged');
      showToast({ message: t('raceSteeringSent'), kind: 'success' });
      return true;
    } catch {
      // 失败不清草稿、不 clear 图片（预览 objectURL 一并保留）：原样可重试。
      showToast({ message: t('raceSteeringFailed'), kind: 'error', duration: 5000 });
      return false;
    } finally {
      setSendingSteers((prev) => prev.filter((s) => s.id !== clientId));
    }
  };

  const submitSteering = async (): Promise<void> => {
    const text = steeringText.trim();
    const paths = images.paths;
    // 上传在途时禁发：刚落盘的图还没进 paths，此刻发会静默漏附件。
    if (!sendSteering || steeringSending || images.saving) return;
    if (!text && !paths.length) return; // 文字与图片至少有一项
    const effectiveReplaceId =
      replacingSteerId && pendingSteers?.some((s) => s.id === replacingSteerId && s.status === 'returned')
        ? replacingSteerId
        : undefined;
    setSteeringSending(true);
    try {
      const ok = await dispatchSteering(text, paths, effectiveReplaceId);
      if (ok) {
        setSteeringText('');
        images.clear();
        setReplacingSteerId(null);
        setSteeringOpen(false);
      }
    } finally {
      setSteeringSending(false);
    }
  };

  const resendSteering = async (item: RacePendingSteer): Promise<void> => {
    if (!steerable || !sendSteering) return;
    await dispatchSteering(item.text, item.attachments?.length ? item.attachments : [], item.id);
  };

  const editSteering = (item: RacePendingSteer): void => {
    if (!steerable) return;
    setSteeringText(item.text);
    images.clear();
    if (item.attachments?.length) images.restorePaths(item.attachments);
    setReplacingSteerId(item.id);
    setSteeringOpen(true);
  };

  const persistedIds = new Set((pendingSteers ?? []).map((s) => s.id));
  const inFlightSendingCount = sendingSteers.filter((s) => !persistedIds.has(s.id)).length;
  const railSteerCount = (pendingSteers?.length ?? 0) + inFlightSendingCount;
  const railHasReturned = Boolean(pendingSteers?.some((s) => s.status === 'returned'));
  const pickImageFiles = (e: ChangeEvent<HTMLInputElement>): void => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = ''; // 清值：同一张图连选两次也要触发 change
    if (files.length) images.addFiles(files);
  };

  // 流式期间贴底自动滚动；用户上翻离底后不打扰（与 SideChatPanel 同策略）。
  // 实现下沉到共享件 useStickToBottom（桌面唯一真源，含「输入层立即打断 + 位置归属
  // 校验 + 粘性打断复挂门禁」三道闸）—— 泳道窄、流式又密，此前那份私有实现只按
  // `messages` 变化无条件钉底、跟随态只由 scroll 读数维护，用户上翻后一推流就被拽回。
  // resetKey 用会话 id：泳道实例跨赛马复用，换会话时复位跟随态。
  const onSteeringKeyDown = useSendKeyHandler<HTMLTextAreaElement>({
    onSend: () => void submitSteering(),
    onEscape: () => setSteeringOpen(false),
  });
  const stick = useStickToBottom(visible ?? EMPTY_MESSAGES, sessionId ?? '');
  const { scrollRef, contentRef } = stick;

  return (
    <div className={`flex min-w-0 flex-1 flex-col ${fill ? 'min-h-0' : ''}`}>
      {!hideHeader && (
        <div className="flex shrink-0 flex-col gap-0.5 px-1 py-2">
          <div className="flex items-center gap-2">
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
            ) : (
              <div className="min-w-0 flex-1 truncate text-[13px] font-semibold text-ink">{title}</div>
            )}
            {/* 右侧状态区 shrink-0 + nowrap：长型号名下移至第二行占满整道宽度，
                首行只留简短角色名与状态/控制按钮，永不互相挤压换行 */}
            <div className="ml-auto flex shrink-0 items-center gap-1 whitespace-nowrap text-[11px] text-ink-faint">
            {done ? (
              finishedLabel ?? t('raceLaneFinished')
            ) : showBusy ? (
              <>
                <BrandSpinner size={11} color="var(--accent)" /> {runningLabel ?? t('raceLaneRunning')}
                {elapsedMs !== undefined && (
                  <span className="tabular-nums">· {fmtElapsed(elapsedMs)}</span>
                )}
                {onStop && sessionId && (
                  <Tip content={cancelling ? t('stopping') : t('raceLaneStopTitle')}>
                    <button
                      disabled={cancelling}
                      onClick={onStop}
                      className="ml-1 rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-err disabled:opacity-40"
                    >
                      {cancelling ? <BrandSpinner size={11} color="var(--accent)" /> : <Square size={10} fill="currentColor" />}
                    </button>
                  </Tip>
                )}
                {/* 💬 追加指令：运行中且父层提供了 sendSteering 通道时显示。
                    展开后输入框内嵌在泳道内容区顶部（见下方 steeringShown 分支）。 */}
                {steerable && (
                  <Tip content={t('raceQuickQuestion')}>
                    <button
                      onClick={() => setSteeringOpen(!steeringShown)}
                      aria-label={t('raceSteeringLabel')}
                      aria-expanded={steeringShown}
                      className={`ml-1 inline-flex items-center gap-1 rounded-md p-1 transition hover:bg-bg-hover hover:text-accent ${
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
              </>
            ) : (
              <>
                <span className="font-medium text-warn">{t('raceLaneStopped')}</span>
                {onRetry && sessionId && (
                  <Tip content={t('raceLaneRetryTitle')}>
                    <button
                      onClick={onRetry}
                      className="ml-0.5 flex items-center gap-1 rounded-md border border-line px-1.5 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                    >
                      <RotateCcw size={10} /> {t('raceRetry')}
                    </button>
                  </Tip>
                )}
              </>
            )}
            {headerExtra}
            {onEliminate && <EliminateButton label={title} onConfirm={onEliminate} />}
            {onTune && <TuneEntryButton onClick={onTune} variant="icon" />}
            {onZoom && (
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
          {subtitle && (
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
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {pending.options.slice(0, 4).map((o) => {
              const allow = o.kind.startsWith('allow');
              return (
                <button
                  key={o.optionId}
                  onClick={() => void useChatStore.getState().answerPermissionTo(sessionId, pending.requestId, o.optionId)}
                  className={`rounded-md px-2 py-0.5 text-[11.5px] transition ${allow
                      ? 'bg-accent text-white hover:opacity-85'
                      : 'border border-line bg-bg text-ink-soft hover:bg-bg-hover'
                    }`}
                >
                  {o.name}
                </button>
              );
            })}
          </div>
        </div>
      )}
      {/* 追加指令内嵌输入框（展开态）：钉在滚动区上方，与审批直通卡同层 ——
          泳道无消息（等待输出）时也能发指令。submit 走父层 sendSteering → steer 通道，
          可带图片附件（粘贴或选择图片，attachmentSaveTemp 落盘后随指令发送）。
          Enter 发送 / Shift+Enter 换行；Esc 收起（草稿与图片保留）。 */}
      {steeringShown && (
        <div
          role="group"
          aria-label={t('raceSteeringLabel')}
          className="mx-1 mb-1.5 shrink-0 rounded-lg border border-accent/40 bg-bg-input p-2"
        >
          <textarea
            value={steeringText}
            onChange={(e) => setSteeringText(e.target.value)}
            onPaste={images.paste}
            placeholder={t('raceSteeringPlaceholder')}
            aria-label={t('raceSteeringLabel')}
            className="w-full resize-none rounded-md border border-line bg-bg px-2.5 py-1.5 text-[12.5px] leading-snug outline-none placeholder:text-ink-faint focus:border-accent"
            rows={2}
            // eslint-disable-next-line jsx-a11y/no-autofocus
            autoFocus
            onKeyDown={onSteeringKeyDown}
          />
          <PastedImageTray
            images={images.images}
            onRemove={images.remove}
            removeLabel={t('raceSteerRemoveImage')}
            className="mt-1.5"
          />
          <div className="mt-1.5 flex items-center gap-1.5">
            <input
              ref={attachInputRef}
              type="file"
              accept="image/*"
              multiple
              className="hidden"
              onChange={pickImageFiles}
            />
            <IconButton
              label={t('addImage')}
              onClick={() => attachInputRef.current?.click()}
              disabled={steeringSending}
            >
              <ImagePlus size={14} />
            </IconButton>
            {images.saving && (
              <span className="flex items-center gap-1 text-[11px] text-ink-faint">
                <BrandSpinner size={10} color="var(--accent)" /> {t('raceSteeringUploading')}
              </span>
            )}
            <div className="ml-auto flex items-center gap-2">
              <button
                onClick={() => setSteeringOpen(false)}
                className="rounded-md px-2.5 py-1 text-[11.5px] text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                {t('cancel')}
              </button>
              <button
                onClick={() => void submitSteering()}
                disabled={(!steeringText.trim() && !images.paths.length) || steeringSending || images.saving}
                className="flex items-center gap-1.5 rounded-md bg-accent px-3 py-1 text-[11.5px] font-semibold text-white transition hover:opacity-90 disabled:opacity-40"
              >
                {steeringSending && <BrandSpinner size={10} color="#fff" />}
                {t('send')}
              </button>
            </div>
          </div>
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
              <div ref={contentRef} className={`flex min-w-0 flex-col gap-3 ${borderless ? 'px-0 pt-1' : 'px-3 pt-3'} pb-6 text-[13px]`} style={{ overflowWrap: 'anywhere' }}>
                {handover && <HandoverHint handover={handover} />}
                <MessageList sessionId={sessionId} messages={visible} />
              </div>
            )}
          </>
        );
        const rail = (
          <RaceSteerRail
            borderless={borderless}
            pendingSteers={pendingSteers}
            sendingSteers={sendingSteers}
            onCancel={onCancelSteering}
            onResend={steerable ? resendSteering : undefined}
            onEdit={steerable ? editSteering : undefined}
            onDismiss={onDismissSteering}
          />
        );
        if (borderless) {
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
          </div>
        );
      })()}
    </div>
  );
}
