/**
 * SessionCard — 总控制台看板卡片。一张卡 = 一个会话的完整驾驶舱：
 * 状态徽章、「正在做什么」实时行、plan 进度条、上下文占用环、费用角标、
 * Goal 预算条、permission/ask_user 卡面直批、错误一键重试、steer 迷你
 * 输入、停止/标记已读。所有操作都不必切入会话（IPC 本就按 sessionId 寻址）。
 */

import { memo, useCallback, useEffect, useRef, useState, type DragEvent as ReactDragEvent } from 'react';
import {
  CircleHelp,
  CornerDownLeft,
  FileDiff,
  Folder,
  FolderGit2,
  ListChecks,
  Maximize2,
  MessageSquarePlus,
  OctagonX,
  Pause,
  Play,
  RotateCcw,
  Target,
  Unplug,
} from 'lucide-react';

import { MAX_SESSION_LINK_READ_TARGETS } from '@shared/sessionLink';
import { resolveEffectiveHostRaceLock } from '@shared/raceM3Ui';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import { showToast } from '../../store/toastStore';
import { findPendingRequest, hasUnansweredUserTurn } from '../../store/sessionCardSummary';
import { useT } from '../../i18n';
import { worktreeDisplayRoot } from '../../workspaceContext';
import { BrandSpinner } from '../brand';
import { EngineIcon } from '../EngineIcon';
import { RowIconSlot } from '../RowIconSlot';
import { fmtShort, splitPrefixEmoji, timeAgo } from '@shared/format';
import { Tip } from '../Tip';
import { SessionDragHandle } from '../sessionLink/SessionDragHandle';
import type { ComposerHandoverState } from '../Composer';
import { useSessionLinkStore } from '../../store/sessionLinkStore';
import {
  clearActiveSessionDrag,
  getActiveSessionDrag,
  isSessionDragTransfer,
  parseSessionDragPayload,
  payloadToSessionLinkDraft,
} from '../../utils/sessionDrag';
import { SessionLinkCardBar } from '../sessionLink/SessionLinkCardBar';
import { SessionLinkPopover } from '../sessionLink/SessionLinkPopover';
import { WorkspaceFoldersTip } from '../Sidebar';
import { useSessionCardModel } from './useSessionCardModel';
import { useCardLeaseHandlers } from './useCardLeaseHandlers';
// ------------------------------------------------------------- helpers

export { findPendingRequest, hasUnansweredUserTurn };

/** 默认批准项：第一个 allow 类选项（键盘流 a 键与卡面主按钮共用）。 */
export function defaultAllowOption(req: Extract<UnifiedMessage, { kind: 'permission' | 'ask_user' }>): string | undefined {
  return (req.options.find((o) => o.kind.startsWith('allow')) ?? req.options[0])?.optionId;
}

// -------------------------------------------------------------- sub-bits

/** 任务进度条：4px 细条 + n/m 标签，完成时变绿。 */
function PlanBar({ done, total }: { done: number; total: number }): JSX.Element {
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  const color = done >= total ? 'bg-ok' : 'bg-accent';
  return (
    <Tip content={`todo ${done}/${total}`}>
    <span className="flex min-w-0 flex-1 items-center gap-1.5">
      <span className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-line">
        <span className={`block h-full rounded-full ${color} transition-[width] duration-500`} style={{ width: `${pct}%` }} />
      </span>
      <span className="shrink-0 text-[10.5px] tabular-nums text-ink-faint">{done}/{total}</span>
    </span>
    </Tip>
  );
}

/** 上下文占用环：14px SVG 圆环，悬浮显示百分比。 */
function ContextRing({ used, size }: { used: number; size: number }): JSX.Element | null {
  if (!size) return null;
  const pct = Math.min(1, used / size);
  const r = 5.5;
  const c = 2 * Math.PI * r;
  const color = pct >= 0.9 ? 'var(--err)' : pct >= 0.7 ? 'var(--warn)' : 'var(--ink-faint)';
  return (
    <Tip content={`Context ${Math.round(pct * 100)}%`}>
      <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
        <svg width={14} height={14} viewBox="0 0 14 14" className="-rotate-90">
          <circle cx="7" cy="7" r={r} fill="none" stroke="var(--line)" strokeWidth="2" />
          <circle
            cx="7"
            cy="7"
            r={r}
            fill="none"
            stroke={color}
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={`${c * pct} ${c}`}
            className="transition-[stroke-dasharray] duration-500"
          />
        </svg>
      </span>
    </Tip>
  );
}

// ------------------------------------------------------------------ card

export interface SessionCardProps {
  meta: SessionMeta;
  column: 'running' | 'inbox' | 'interrupted' | 'done';
  selected: boolean;
  /** done 列尾部卡片不水合（懒加载帽），其余列全水合。 */
  hydrate: boolean;
  onOpenQuickZoom?: (sessionId: string, handover?: ComposerHandoverState) => void;
  arrivingClass?: string;
  registerElement?: (el: HTMLElement | null) => void;
  onLeaseAcquire?: (source: 'pointer' | 'focus') => void;
  onLeaseRelease?: (source: 'pointer' | 'focus') => void;
  isHeld?: boolean;
}

function SessionCard({
  meta,
  column,
  selected,
  hydrate,
  onOpenQuickZoom,
  arrivingClass,
  registerElement,
  onLeaseAcquire,
  onLeaseRelease,
  isHeld = false,
}: SessionCardProps): JSX.Element {
  const t = useT();
  const model = useSessionCardModel(meta, { viewMode: 'overview', column, isHeld });
  // 跨对话链路：别的卡片/侧栏会话拖到本卡上 → 底部弹出 SessionLinkCardBar（只读上下文，
  // 派发由胶囊浮层切；草稿存 store，切 QuickZoom 不丢）。
  const slSettings = useSessionLinkStore((s) => s.settings);
  const slDrafts = useSessionLinkStore((s) => s.drafts[meta.id]);
  const races = useRaceStore((s) => s.races);
  const hostLockUnlockedKeys = useRaceStore((s) => s.hostLockUnlockedKeys);
  const slHostLocked = !meta.archived && Boolean(resolveEffectiveHostRaceLock(Object.values(races), meta.id, hostLockUnlockedKeys)?.locked);
  const [slInspectId, setSlInspectId] = useState<string | null>(null);
  const [slDragOver, setSlDragOver] = useState(false);

  const onSessionLinkDragOver = (e: ReactDragEvent<HTMLDivElement>): void => {
    if (meta.archived || slHostLocked || !slSettings.enabled || !isSessionDragTransfer(e.dataTransfer)) return;
    if (getActiveSessionDrag()?.sessionId === meta.id) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (!slDragOver) setSlDragOver(true);
  };

  const onSessionLinkDragLeave = (e: ReactDragEvent<HTMLDivElement>): void => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setSlDragOver(false);
    leaseHandlers.onDragLeave();
  };

  const onSessionLinkDrop = (e: ReactDragEvent<HTMLDivElement>): void => {
    setSlDragOver(false);
    leaseHandlers.onDrop();
    if (meta.archived || slHostLocked || !slSettings.enabled || !isSessionDragTransfer(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    clearActiveSessionDrag();
    const payload = parseSessionDragPayload(e.dataTransfer);
    if (!payload || payload.sessionId === meta.id) return;
    const item = payloadToSessionLinkDraft(payload, meta, 'read', {
      defaultReadScope: slSettings.defaultReadScope,
      defaultAwaitReturn: slSettings.defaultAwaitReturn,
    });
    if (item && !useSessionLinkStore.getState().upsertDraftLink(meta.id, item)) {
      showToast({
        message: t('sessionLinkReadCapToast', { max: MAX_SESSION_LINK_READ_TARGETS }),
        kind: 'warn',
      });
    }
  };
  const {
    lang,
    uiHydrated,
    pending,
    plan,
    origin,
    err,
    unanswered,
    summary,
    stats,
    step,
    unreadVisible,
    canMarkRead,
    live,
    busyUi,
    bgRunning,
    showInterrupted,
    statusLabel,
    style,
    queueLen,
    cancelling,
    uiUsage,
    goal,
    cleanGoalText,
  } = model;
  const activity = useChatStore((s) => s.lastActivity[meta.id]);
  const [steerOpen, setSteerOpen] = useState(false);
  const [steerText, setSteerText] = useState('');
  const [steerTip, setSteerTip] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [resuming, setResuming] = useState(false);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const registerElementRef = useRef(registerElement);
  const leaseHandlers = useCardLeaseHandlers({
    sessionId: meta.id,
    cardRef,
    onLeaseAcquire,
    onLeaseRelease,
  });
  registerElementRef.current = registerElement;
  const setCardRef = useCallback((el: HTMLDivElement | null): void => {
    cardRef.current = el;
    registerElementRef.current?.(el);
  }, []);
  const lastRegisteredFnRef = useRef(registerElement);
  useEffect(() => {
    if (lastRegisteredFnRef.current !== registerElement) {
      lastRegisteredFnRef.current = registerElement;
      if (cardRef.current) registerElement?.(cardRef.current);
    }
  }, [registerElement]);
  const tipTimer = useRef<ReturnType<typeof setTimeout>>();
  const hydratedForRef = useRef<string | null>(null);
  const pinHistory = useChatStore((s) => s.pinHistory);
  const unpinHistory = useChatStore((s) => s.unpinHistory);

  // 仅 inbox 卡在挂载期间 pin 住历史（需要卡面实时直批/错误重试）；
  // running 卡走轻量投影免水合；done / interrupted 卡提取 200B 级 cardSummary 后
  // 允许 LRU 立即回收 50MiB+ 历史，并用 hydratedForRef 阻断 hydrate→evict 抖动循环。
  useEffect(() => {
    if (!hydrate || column !== 'inbox') return;
    pinHistory(meta.id);
    return () => unpinHistory(meta.id);
  }, [hydrate, column, meta.id, pinHistory, unpinHistory]);

  // 懒水合：inbox 随时拉取完整历史；done / interrupted 每代 (id, updatedAt) 最多水合一次提取摘要。
  useEffect(() => {
    if (!hydrate || uiHydrated) return;
    if (column === 'running' && !isHeld) return;
    const key = `${meta.id}:${meta.updatedAt}`;
    if (column !== 'inbox') {
      if (hydratedForRef.current === key) return;
      hydratedForRef.current = key;
    }
    useChatStore.getState().hydrateSession(meta.id);
  }, [hydrate, uiHydrated, column, isHeld, meta.id, meta.updatedAt]);

  // 键盘流选中 → 滚入视野。
  useEffect(() => {
    if (selected) cardRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [selected]);

  useEffect(() => () => clearTimeout(tipTimer.current), []);
  useEffect(() => {
    const onSteer = (e: Event): void => {
      const ce = e as CustomEvent<{ sessionId: string }>;
      if (ce.detail?.sessionId === meta.id) {
        setSteerOpen(true);
        cardRef.current?.querySelector<HTMLInputElement>('input')?.focus();
      }
    };
    window.addEventListener('mc:steer', onSteer);
    return () => window.removeEventListener('mc:steer', onSteer);
  }, [meta.id]);

  const showTip = (text: string): void => {
    setSteerTip(text);
    clearTimeout(tipTimer.current);
    tipTimer.current = setTimeout(() => setSteerTip(null), 2600);
  };

  const submitSteer = async (): Promise<void> => {
    const text = steerText.trim();
    if (!text) return;
    setSteerText('');
    setSteerOpen(false);
    const result = await useChatStore.getState().steerLive(meta.id, text);
    if (result === 'steered') showTip(t('mcSteered'));
    else if (result === 'queued') showTip(t('mcQueuedTip'));
    else if (result === 'sent') showTip(t('mcSentTip'));
  };

  /** 被打断卡片一键续跑：直接往该会话发送续跑消息，留在总控台不切入会话。 */
  const resumeInterrupted = async (): Promise<void> => {
    if (resuming) return;
    setResuming(true);
    try {
      await useChatStore.getState().sendPromptTo(meta.id, t('mcInterruptedResumePrompt'));
      // 发送成功后主进程清 interrupted 标记并回推 patch，卡片自动移入「进行中」列。
    } catch {
      // 发送失败不弹错：卡片保留在「被打断」区块，按钮复位可重试。
    } finally {
      setResuming(false);
    }
  };

  /** 引擎重连（已应答错误态）：session:warm-up → 主进程 warmUp() →
   *  ensureRuntime()（adapter 为空时 startRuntime 重新 spawn+握手）。
   *  成功：session.status 事件回 idle，红卡消失；失败：错误事件再落新 error
   *  卡，按钮复位可再试。失败路径已由主进程捕获（warmUp 不抛），这里不再弹错。 */
  const restartEngine = async (): Promise<void> => {
    if (restarting) return;
    setRestarting(true);
    try {
      await window.cyberslots.sessionWarmUp(meta.id);
    } catch {
      // warmUp 主进程侧已吞错（错误经 session.status/error 事件呈现），此处静默。
    } finally {
      setRestarting(false);
    }
  };

  return (
    <div
      ref={setCardRef}
      data-mc-card={meta.id}
      onDragEnter={leaseHandlers.onDragEnter}
      onDragOver={onSessionLinkDragOver}
      onDragLeave={onSessionLinkDragLeave}
      onDrop={onSessionLinkDrop}
      onMouseEnter={leaseHandlers.onMouseEnter}
      onMouseLeave={leaseHandlers.onMouseLeave}
      onFocusCapture={leaseHandlers.onFocusCapture}
      onBlurCapture={leaseHandlers.onBlurCapture}
      onClick={() => {
        // 总控台打开对话 = 导航：侧栏同步定位到该会话行。
        const cs = useChatStore.getState();
        cs.closeNavigationOverlays?.();
        cs.selectSession(meta.id);
        cs.requestSidebarReveal(meta.id);
      }}
      className={`group relative flex min-w-0 cursor-pointer flex-col rounded-xl border bg-bg-panel p-3 transition-all duration-200 hover:bg-bg-hover hover:shadow-md ${
        selected ? 'border-accent shadow-md ring-1 ring-accent/40' : 'border-line'
      }${slDragOver ? ' ring-1 ring-info/60' : ''}${arrivingClass ? ` ${arrivingClass}` : ''}`}
    >
      {/* 头行：引擎 + 标题 + 状态 + 时间 */}
      <div className="flex items-center gap-2">
        <RowIconSlot>
          <EngineIcon engine={meta.engine} size={13} className="shrink-0 text-ink-soft" />
        </RowIconSlot>
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{meta.title}</span>
        <SessionDragHandle meta={meta} displayTitle={meta.title} />
        {/* 常规态右侧：未读点 + 状态指示 + 相对时间（hover/打开追加时淡出让位给操作胶囊） */}
        <div
          className={`flex shrink-0 items-center gap-1.5 transition-opacity duration-150 ${
            steerOpen
              ? 'pointer-events-none opacity-0'
              : 'group-hover:pointer-events-none group-hover:opacity-0 group-focus-within:pointer-events-none group-focus-within:opacity-0'
          }`}
        >
          {unreadVisible && (
            <Tip content={t('unreadDoneTitle')}>
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
            </Tip>
          )}
          <span className={`flex shrink-0 items-center gap-1 text-[11px] ${style.text}`}>
            {/* 状态图标与左侧会话列表保持一致：执行中/后台挂起=品牌三星动效，
                等待操作=黄问号，其余状态=静态圆点（interrupted 优先走琥珀点）。 */}
            {bgRunning ? (
              <BrandSpinner size={12} color="var(--accent)" className="shrink-0" />
            ) : !showInterrupted && meta.status === 'awaiting' ? (
              <CircleHelp size={13} className="shrink-0 animate-pulse" />
            ) : !showInterrupted && busyUi ? (
              <BrandSpinner size={12} color="var(--accent)" className="shrink-0" />
            ) : (
              <span className={`h-1.5 w-1.5 rounded-full ${style.dot}`} />
            )}
            {statusLabel}
          </span>
          {/* done 列显示完成时刻（与列排序键一致），其余列显示最近活动。 */}
          <span className="shrink-0 text-[11px] tabular-nums text-ink-faint">
            {timeAgo(column === 'done' ? (meta.completedAt ?? meta.updatedAt) : meta.updatedAt, lang)}
          </span>
        </div>
      </div>

      {/* 操作行：右上角悬浮胶囊，hover 时平滑淡入置换，平时不占卡片高度 */}
      <div
        className={`absolute right-2.5 top-2.5 z-10 flex items-center gap-0.5 rounded-lg border border-line/60 bg-bg-panel/95 p-0.5 shadow-sm backdrop-blur-sm transition-opacity duration-150 ${
          steerOpen
            ? 'opacity-100'
            : 'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100'
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        <Tip content={t('mcSteerTitle')}>
          <button
            type="button"
            aria-label={t('mcSteerTitle')}
            onClick={() => setSteerOpen((v) => !v)}
            className={`flex h-6 w-6 items-center justify-center rounded-md transition ${
              steerOpen ? 'bg-accent/15 text-accent' : 'text-ink-faint hover:bg-bg-hover hover:text-ink'
            }`}
          >
            <MessageSquarePlus size={13} />
          </button>
        </Tip>
        <Tip content={t('mcQuickZoomOpen')}>
          <button
            type="button"
            aria-label={t('mcQuickZoomOpen')}
            onClick={(e) => {
              e.stopPropagation();
              onOpenQuickZoom?.(meta.id);
            }}
            className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <Maximize2 size={13} />
          </button>
        </Tip>
        {live && (
          <Tip content={cancelling ? t('stopping') : t('mcStop')}>
            <button
              type="button"
              disabled={cancelling}
              aria-label={cancelling ? t('stopping') : t('mcStop')}
              onClick={() => void useChatStore.getState().cancelSession(meta.id)}
              className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-err/15 hover:text-err disabled:opacity-40"
            >
              {cancelling ? <BrandSpinner size={12} color="var(--err)" /> : <OctagonX size={13} />}
            </button>
          </Tip>
        )}
        {canMarkRead && (
          <Tip content={t('mcMarkRead')}>
            <button
              type="button"
              aria-label={t('mcMarkRead')}
              onClick={() => void useChatStore.getState().markSessionRead(meta.id, { keepInterrupted: true })}
              className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            >
              <ListChecks size={13} />
            </button>
          </Tip>
        )}
      </div>

      {/* 归属行：workspace/project 小字标识（弱化一档墨色，truncate 截断，hover 见全路径）。
          固定紧贴标题行（mt-1），全卡片同一 y 偏移，列内扫读时纵向对齐。 */}
      {origin && (
        <div className="mt-1 flex">
          <Tip
            content={
              origin.workspace && origin.workspaceInfo ? (
                <WorkspaceFoldersTip workspace={origin.workspaceInfo} />
              ) : (
                worktreeDisplayRoot(meta.worktree, meta.cwd)
              )
            }
            side="bottom"
            align="start"
            maxWidth={origin.workspace ? 380 : undefined}
            interactive={Boolean(origin.workspace && origin.workspaceInfo)}
          >
            <div className="flex w-fit max-w-full items-baseline gap-1 text-[10.5px] text-ink-faint">
              {origin.workspace ? (
                <FolderGit2 size={10} className="shrink-0 self-center" />
              ) : (
                <Folder size={10} className="shrink-0 self-center" />
              )}
              <span className="min-w-0 truncate">{origin.name}</span>
            </div>
          </Tip>
        </div>
      )}

      {/* 「正在做什么」实时行（运行中 activity-text 双层流光——正文实色保 LCD 抗锯齿，
          ::after 高光层走 background-clip:text 遮罩；出错/完成列不显示避免噪音。
          前缀 emoji 独立渲染，避免 background-clip:text 遮罩将彩色 emoji 整体闪黑） */}
      {live && activity && (() => {
        const { emoji, text: actText } = splitPrefixEmoji(activity);
        const isStreaming = meta.status !== 'awaiting';
        return (
          <div className="mt-1.5 flex min-w-0 items-center text-[12px]">
            {emoji && <span className="mr-1 shrink-0 select-none">{emoji}</span>}
            <span
              className={`min-w-0 truncate ${isStreaming ? 'activity-text' : 'text-ink-soft'}`}
              data-text={actText}
            >
              {actText}
            </span>
          </div>
        );
      })()}

      {/* 被打断：一行「进行到哪一步」（实时活动缺失时从历史消息兜底取） */}
      {column === 'interrupted' && (activity ?? step) && (() => {
        const text = (activity ?? step)!;
        const { emoji, text: actText } = splitPrefixEmoji(text);
        return (
          <div className="mt-1.5 flex min-w-0 items-center text-[12px] text-ink-soft">
            {emoji && <span className="mr-1 shrink-0 select-none">{emoji}</span>}
            <span className="min-w-0 truncate">{actText}</span>
          </div>
        );
      })()}
      {/* 指标行：上下文占用环 · 任务进度条（主角）· 排队数 · 费用 */}
      {(plan || uiUsage || queueLen > 0) && (
        <div className="mt-2 flex items-center gap-2">
          {uiUsage && uiUsage.size > 0 && <ContextRing used={uiUsage.used} size={uiUsage.size} />}
          {plan && <PlanBar done={plan.done} total={plan.total} />}
          {queueLen > 0 && (
            <Tip content={t('mcQueueBadge')}>
            <span className="shrink-0 rounded bg-bg-hover px-1 text-[10.5px] tabular-nums text-ink-faint">
              +{queueLen}
            </span>
            </Tip>
          )}
        </div>
      )}

      {/* Goal 预算条：目标 + 暂停/续跑 + token 预算水位（契约 511 同轴中线对齐） */}
      {goal && (
        <div className="mt-2 flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <RowIconSlot>
              <Target size={13} className={`shrink-0 ${goal.status === 'paused' ? 'text-ink-faint' : 'text-accent'}`} />
            </RowIconSlot>
            <span className="min-w-0 flex-1 truncate text-[11.5px] text-ink-soft">{cleanGoalText}</span>
            <Tip content={goal.status === 'paused' ? t('mcGoalResume') : t('mcGoalPause')}>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  void window.cyberslots.sessionGoalControl(meta.id, goal.status === 'paused' ? 'resume' : 'pause');
                }}
                className="shrink-0 rounded p-0.5 text-ink-faint transition hover:bg-bg-active hover:text-ink"
              >
                {goal.status === 'paused' ? <Play size={12} /> : <Pause size={12} />}
              </button>
            </Tip>
          </div>
          {goal.tokenBudget != null && goal.tokenBudget > 0 && (
            <div className="flex items-center gap-2 pl-[22px]">
              <span className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-line">
                <span
                  className="block h-full rounded-full bg-accent transition-[width] duration-500"
                  style={{ width: `${Math.min(100, (goal.tokensUsed / goal.tokenBudget) * 100)}%` }}
                />
              </span>
              <span className="shrink-0 text-[10px] tabular-nums text-ink-faint">
                {fmtShort(goal.tokensUsed, lang)}/{fmtShort(goal.tokenBudget, lang)}
              </span>
            </div>
          )}
        </div>
      )}

      {/* 待办直批：permission / ask_user 选项按钮直接放卡面 */}
      {pending && (
        <div className="mt-2 rounded-lg border border-warn/30 bg-warn/10 px-2.5 py-2" onClick={(e) => e.stopPropagation()}>
          <div className="line-clamp-2 pb-0.5 text-[12px] leading-normal text-ink">
            {pending.kind === 'permission' ? pending.title : pending.question}
          </div>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {pending.options.slice(0, 4).map((o) => {
              const allow = o.kind.startsWith('allow');
              return (
                <button
                  key={o.optionId}
                  onClick={() => void useChatStore.getState().answerPermissionTo(meta.id, pending.requestId, o.optionId)}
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

      {/* 错误卡：错误首行 + 双态动作（未应答回合 → 重试提问；已应答/启动失败 → 重连引擎，
          绝不重复发送旧提问）。 */}
      {err && (
        <div className="mt-2 flex items-start gap-2 rounded-lg border border-err/30 bg-err/10 px-2.5 py-2" onClick={(e) => e.stopPropagation()}>
          <span className="line-clamp-2 min-w-0 flex-1 pb-0.5 text-[11.5px] leading-normal text-err">
            {err}
          </span>
          {unanswered ? (
            <button
              disabled={retrying}
              onClick={() => {
                setRetrying(true);
                void useChatStore
                  .getState()
                  .retryLast(meta.id)
                  .finally(() => setRetrying(false));
              }}
              className="flex shrink-0 items-center gap-1 rounded-md border border-err/40 px-2 py-0.5 text-[11.5px] text-err transition hover:bg-err/15 disabled:opacity-50"
            >
              {retrying ? <BrandSpinner size={11} color="var(--err)" /> : <RotateCcw size={11} />}
              {t('mcRetry')}
            </button>
          ) : (
            <button
              disabled={restarting}
              onClick={() => void restartEngine()}
              className="flex shrink-0 items-center gap-1 rounded-md border border-err/40 px-2 py-0.5 text-[11.5px] text-err transition hover:bg-err/15 disabled:opacity-50"
            >
              {restarting ? <BrandSpinner size={11} color="var(--err)" /> : <Unplug size={11} />}
              {t('mcReconnectEngine')}
            </button>
          )}
        </div>
      )}

      {/* 成果摘要（done 列）：最终回复首行 + 文件变更统计 */}
      {column === 'done' && (summary || stats) && (
        <div className="mt-2">
          {summary && (
            <div className="line-clamp-2 pb-0.5 text-[12px] leading-normal text-ink-soft">
              {summary}
            </div>
          )}
          {stats && (
            /* 【防破坏守卫——改好了之后不要动】：
             *  本行文件数图标（FileDiff 11px）与「+N / −N」增删行数必须使用 items-center 垂直居中对齐！
             *  【严禁改为 items-baseline】：第一项包含 FileDiff SVG 图标（嵌套 flex items-center 容器），
             *  在 Flexbox 规范下其合成基线会落在 SVG 底边；若外层使用 items-baseline，会导致后方普通
             *  文本基线与图标底边对齐，使加减数字相对图标整体下沉整整 2.00px，破坏单行水平对齐！
             *  items-center 下 DOM 盒坐标（y/bottom/h）100% 重合，墨迹中心绝对水平贯通（残差 ≤0.5px）。
             */
            <div className="mt-1 flex items-center gap-2 font-mono text-[11px] leading-none tabular-nums">
              <span className="flex items-center gap-1 font-sans text-ink-faint">
                <FileDiff size={11} />
                {stats.files}
              </span>
              {stats.add > 0 && <span className="text-ok">+{stats.add}</span>}
              {stats.del > 0 && <span className="text-err">−{stats.del}</span>}
            </div>
          )}
        </div>
      )}

      {/* steer 迷你输入（展开态） */}
      {steerOpen && (
        <div className="mt-2" onClick={(e) => e.stopPropagation()}>
          <div className="flex items-center gap-1.5 rounded-lg border border-line bg-bg-input px-2 py-1 focus-within:border-accent/60">
            <input
              autoFocus
              value={steerText}
              onChange={(e) => setSteerText(e.target.value)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submitSteer();
                if (e.key === 'Escape') setSteerOpen(false);
              }}
              placeholder={t('mcSteerPlaceholder')}
              className="min-w-0 flex-1 bg-transparent text-[12px] text-ink outline-none placeholder:text-ink-faint"
            />
            <CornerDownLeft size={12} className="shrink-0 text-ink-faint" />
          </div>
        </div>
      )}
      {steerTip && <div className="mt-1 text-[11px] text-ok">{steerTip}</div>}

      {/* 被打断：一键续跑按钮（发送续跑消息，不离开总控台）；mt-auto 钉死在卡片底部，
          确保同排双卡内容高度不同时恢复按钮仍水平对齐。 */}
      {column === 'interrupted' && (
        <div className="mt-auto pt-2">
          <button
            disabled={resuming}
            onClick={(e) => {
              e.stopPropagation();
              void resumeInterrupted();
            }}
            className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-warn/15 px-3 py-1.5 text-[11.5px] font-medium text-warn transition hover:bg-warn/25 disabled:opacity-60"
          >
            {resuming ? <BrandSpinner size={11} color="var(--warn)" /> : <Play size={11} />}
            {t('mcInterruptedResume')}
          </button>
        </div>
      )}

      <SessionLinkCardBar
        sessionId={meta.id}
        draftLinks={slDrafts ?? []}
        disabled={Boolean(meta.archived) || slHostLocked || !slSettings.enabled}
        onInspectLink={(linkId) => setSlInspectId(linkId)}
        onExpandZoom={(draftText) =>
          onOpenQuickZoom?.(meta.id, {
            text: draftText,
            goalMode: false,
            swarmMode: false,
            caretOffset: draftText.length,
          })
        }
        onDismiss={() => useSessionLinkStore.getState().clearDraftLinks(meta.id)}
      />
      <SessionLinkPopover
        hostSessionId={meta.id}
        item={slDrafts?.find((l) => l.id === slInspectId) ?? null}
        open={slInspectId !== null}
        onOpenChange={(open) => {
          if (!open) setSlInspectId(null);
        }}
        onUpdate={(linkId, patch) => useSessionLinkStore.getState().updateDraftLink(meta.id, linkId, patch)}
        onRemove={(linkId) => {
          useSessionLinkStore.getState().removeDraftLink(meta.id, linkId);
          setSlInspectId(null);
        }}
      />

    </div>
  );
}

export default memo(SessionCard);
