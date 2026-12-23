import { memo, useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import {
  ArrowUpRight,
  Check,
  CircleHelp,
  Folder,
  FolderGit2,
  GitBranch,
  Maximize2,
  MessageSquare,
  OctagonX,
  Pause,
  Play,
  RotateCcw,
  Target,
  Unplug,
} from 'lucide-react';

import { fmtShort, timeAgo } from '@shared/format';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import {
  LIVE_CARD_INITIAL_TURNS,
  expandLiveCardTurns,
  loadEarlierLiveTail,
  useLiveTailStore,
} from '../../store/chatStoreLiveTail';
import { worktreeDisplayRoot } from '../../workspaceContext';
import { BrandSpinner } from '../brand';
import Composer, { type ComposerHandoverState } from '../Composer';
import { EngineIcon } from '../EngineIcon';
import { IconButton } from '../IconButton';
import { RowIconSlot } from '../RowIconSlot';
import { WorkspaceFoldersTip } from '../Sidebar';
import { Tip } from '../Tip';
import { SessionDragHandle } from '../sessionLink/SessionDragHandle';
import { useSessionLinkStore } from '../../store/sessionLinkStore';
import { SessionLinkCardBar } from '../sessionLink/SessionLinkCardBar';
import { SessionLinkPopover } from '../sessionLink/SessionLinkPopover';
import { useMissionCardSessionLink } from '../sessionLink/useMissionCardSessionLink';
import { ConversationColumnShell } from '../stream/ConversationColumnShell';
import { resolveComposerHostForSurface } from '../stream/conversationSurface';
import { SessionStreamBody } from './SessionStreamBody';
import { useSessionCardModel, type MissionCardColumn } from './useSessionCardModel';
import { useCardLeaseHandlers } from './useCardLeaseHandlers';
import type { CardDisambiguation } from './cardDisambiguation';
import { CardDisambiguationMeta } from './CardDisambiguationMeta';

const EMPTY_MESSAGES: UnifiedMessage[] = [];
const CAPSULE_BTN_BASE =
  'flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-faint transition active:scale-90 disabled:pointer-events-none';
const CAPSULE_BTN_DEFAULT = `${CAPSULE_BTN_BASE} hover:bg-bg-hover hover:text-ink disabled:opacity-50`;
const CAPSULE_BTN_DANGER = `${CAPSULE_BTN_BASE} hover:bg-err/15 hover:text-err disabled:opacity-40`;

export interface LiveSessionCardProps {
  meta: SessionMeta;
  column: MissionCardColumn;
  selected: boolean;
  composerActive: boolean;
  initialComposerState?: { goalMode: boolean; swarmMode: boolean; caretOffset: number | null } | null;
  handoverRef?: MutableRefObject<(() => ComposerHandoverState) | null>;
  arrivingClass?: string;
  registerElement?: (el: HTMLElement | null, removedEl?: HTMLElement | null) => void;
  onLeaseAcquire?: (source: 'pointer' | 'focus') => void;
  onLeaseRelease?: (source: 'pointer' | 'focus') => void;
  onActivateComposer: (sessionId: string) => void;
  onCollapseComposer: () => void;
  onOpenQuickZoom: (sessionId: string, handover?: ComposerHandoverState) => void;
  onNavigateToSession: (sessionId: string) => void;
  onSentSuccess?: (sessionId: string) => void;
  quickZoomActive?: boolean;
  hydrationDeferred?: boolean;
  onForceLoad?: (sessionId: string) => void;
  disambiguation?: CardDisambiguation;
}

/**
 * LiveSessionCard — 总控台实况网格卡。
 *
 * 固定 400px 高度承载最近两轮实时消息流，支持原地展开嵌入式 Composer、
 * 升格 Quick Zoom（同步交接草稿/mode/光标）与 pointer/focus 交互租约。
 * 切入完整会话仅限头部标题或 `[↗]` 按钮触发，避免误点卡片流区跳走。
 */
function LiveSessionCardInner({
  meta,
  column,
  selected,
  composerActive,
  initialComposerState,
  handoverRef,
  arrivingClass,
  registerElement,
  onLeaseAcquire,
  onLeaseRelease,
  onActivateComposer,
  onCollapseComposer,
  onOpenQuickZoom,
  onNavigateToSession,
  onSentSuccess,
  quickZoomActive = false,
  hydrationDeferred = false,
  onForceLoad,
  disambiguation,
}: LiveSessionCardProps): JSX.Element {
  const t = useT();
  const model = useSessionCardModel(meta, { viewMode: 'live', column });
  const turnLimit = useLiveTailStore((s) => s.turnLimits[meta.id] ?? LIVE_CARD_INITIAL_TURNS);
  const [retrying, setRetrying] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [resuming, setResuming] = useState(false);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const slBarRef = useRef<HTMLDivElement>(null);
  const registerElementRef = useRef(registerElement);
  registerElementRef.current = registerElement;
  const setCardRef = useCallback((el: HTMLDivElement | null) => {
    const removedEl = el ? null : cardRef.current;
    cardRef.current = el;
    registerElementRef.current?.(el, removedEl);
  }, []);

  const leaseHandlers = useCardLeaseHandlers({
    sessionId: meta.id,
    cardRef,
    onLeaseAcquire,
    onLeaseRelease,
    focusLeaseSuppressed: composerActive,
  });

  // 跨对话链路：仅当卡处于收起态且主动把别的卡片/侧栏会话拖到本卡上时才弹出 SessionLinkCardBar；
  // 若从卡内 Composer 收起（即使草稿含 session link），一律收起为悬浮 💬 并由金点提示草稿留存。
  const [slCardBarOpen, setSlCardBarOpen] = useState(false);
  const {
    slSettings,
    slDrafts,
    slHostLocked,
    slInspectId,
    setSlInspectId,
    slDragOver,
    onSessionLinkDragOver,
    onSessionLinkDragLeave,
    onSessionLinkDrop,
    onSessionLinkUpdate,
  } = useMissionCardSessionLink({ meta, leaseHandlers, suppressInspect: composerActive || quickZoomActive });

  useEffect(() => {
    if ((composerActive || quickZoomActive || !slDrafts?.length) && slCardBarOpen) {
      setSlCardBarOpen(false);
    }
  }, [composerActive, quickZoomActive, slDrafts?.length, slCardBarOpen]);

  useEffect(() => {
    if (selected) {
      cardRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    }
  }, [selected]);

  useEffect(() => {
    const onSteer = (e: Event): void => {
      const ce = e as CustomEvent<{ sessionId?: string }>;
      if (ce.detail?.sessionId === meta.id) {
        onActivateComposer(meta.id);
        cardRef.current?.querySelector<HTMLElement>('[data-composer-input]')?.focus();
      }
    };
    window.addEventListener('mc:steer', onSteer);
    return () => window.removeEventListener('mc:steer', onSteer);
  }, [meta.id, onActivateComposer]);

  const resumeInterrupted = async (): Promise<void> => {
    if (resuming) return;
    setResuming(true);
    try {
      await useChatStore.getState().sendPromptTo(meta.id, t('mcInterruptedResumePrompt'));
    } catch {
      // 发送失败不弹错：按钮复位可重试。
    } finally {
      setResuming(false);
    }
  };

  const restartEngine = async (): Promise<void> => {
    if (restarting) return;
    setRestarting(true);
    try {
      await window.cyberslots.sessionWarmUp(meta.id);
    } catch {
      // warmUp 主进程侧已吞错，此处静默复位。
    } finally {
      setRestarting(false);
    }
  };

  const handleOpenZoom = useCallback(() => {
    onOpenQuickZoom(meta.id, composerActive ? handoverRef?.current?.() : undefined);
  }, [meta.id, composerActive, handoverRef, onOpenQuickZoom]);

  const handleLoadEarlier = useCallback(async (): Promise<boolean> => {
    if (model.uiHydrated) {
      expandLiveCardTurns(meta.id);
      return true;
    }
    if (typeof window !== 'undefined' && typeof window.cyberslots?.sessionMessagesTail === 'function') {
      return loadEarlierLiveTail(meta.id, meta.updatedAt);
    }
    if (onForceLoad) {
      expandLiveCardTurns(meta.id);
      onForceLoad(meta.id);
      return true;
    }
    return false;
  }, [model.uiHydrated, meta.id, meta.updatedAt, onForceLoad]);

  const floatingReplyButton = (
    <div className="absolute bottom-3 right-3 z-10">
      <Tip content={t('mcOpenComposer')}>
        <button
          type="button"
          aria-label={t('mcOpenComposer')}
          onClick={(e) => {
            e.stopPropagation();
            onActivateComposer(meta.id);
          }}
          className="relative flex h-8 w-8 items-center justify-center rounded-full border border-line bg-bg-panel text-ink-soft shadow-md transition-colors hover:bg-bg-hover hover:text-ink active:scale-95"
        >
          <MessageSquare size={14} />
          {model.hasDraft && (
            <span
              data-mc-draft-dot=""
              className="absolute right-0.5 top-0.5 h-2 w-2 rounded-full bg-accent ring-1 ring-bg-panel"
            />
          )}
        </button>
      </Tip>
    </div>
  );

  const timeLabel = timeAgo(
    column === 'done' ? (meta.completedAt ?? meta.updatedAt) : meta.updatedAt,
    model.lang,
  );

  return (
    <ConversationColumnShell surface="mission-card">
      <div
        ref={setCardRef}
      data-mc-card={meta.id}
      onDragEnter={leaseHandlers.onDragEnter}
      onDragOver={onSessionLinkDragOver}
      onDragLeave={onSessionLinkDragLeave}
      onDrop={(e) => {
        const prevLinks = useSessionLinkStore.getState().drafts[meta.id];
        onSessionLinkDrop(e);
        if (!composerActive && !quickZoomActive) {
          const nextLinks = useSessionLinkStore.getState().drafts[meta.id];
          if (nextLinks && nextLinks !== prevLinks && nextLinks.length > 0) {
            setSlCardBarOpen(true);
          }
        }
      }}
      onMouseEnter={leaseHandlers.onMouseEnter}
      onMouseLeave={leaseHandlers.onMouseLeave}
      onFocusCapture={leaseHandlers.onFocusCapture}
      onBlurCapture={leaseHandlers.onBlurCapture}
      className={`group relative flex h-[400px] min-w-0 flex-col overflow-hidden rounded-card border bg-bg-panel transition-[border-color,box-shadow] duration-200 ${
        selected
          ? 'border-accent shadow-md ring-1 ring-accent/40'
          : model.unreadVisible
            ? 'border-accent/55'
            : 'border-line'
      } ${slDragOver ? ' ring-1 ring-info/60' : ''} ${arrivingClass ?? ''}`.trim()}
    >
      {/* 卡头：与概览 SessionCard 对齐同一 12px 内边距、头行状态位与右上悬浮操作胶囊；仅标题与 [↗] 可导航进完整会话 */}
      <div className="shrink-0 border-b border-line/60 px-3 pb-2.5 pt-3">
        <div className="flex items-center gap-2">
          <RowIconSlot>
            <EngineIcon engine={meta.engine} size={13} className="shrink-0 text-ink-soft" />
          </RowIconSlot>
          <Tip content={meta.title || t('sessionFallback')} onlyOverflow>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onNavigateToSession(meta.id);
              }}
              className="min-w-0 flex-1 truncate text-left text-[13px] font-medium text-ink transition hover:text-accent"
            >
              {meta.title || t('sessionFallback')}
            </button>
          </Tip>
          <div className="flex shrink-0 items-center gap-1.5 transition-opacity duration-150 group-hover:pointer-events-none group-hover:opacity-0 group-focus-within:pointer-events-none group-focus-within:opacity-0">
            {model.unreadVisible && (
              <Tip content={t('unreadDoneTitle')} side="bottom">
                <span data-mc-unread-dot="" className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
              </Tip>
            )}
            <span className={`flex shrink-0 items-center gap-1 text-[11px] ${model.style.text}`}>
              {model.bgRunning ? (
                <BrandSpinner size={12} color="var(--accent)" className="shrink-0" />
              ) : !model.showInterrupted && meta.status === 'awaiting' ? (
                <CircleHelp size={13} className="shrink-0 animate-pulse" />
              ) : !model.showInterrupted && model.busyUi ? (
                <BrandSpinner size={12} color="var(--accent)" className="shrink-0" />
              ) : (
                <span className={`h-1.5 w-1.5 rounded-full ${model.style.dot}`} />
              )}
              {model.statusLabel}
            </span>
            <span className="shrink-0 text-[11px] tabular-nums text-ink-faint">{timeLabel}</span>
          </div>
        </div>

        {(model.origin || meta.worktree?.branch || model.queueLen > 0) && (
          <div className="mt-1 flex min-w-0 items-center gap-1.5">
            {model.origin && (
              <Tip
                content={
                  model.origin.workspace && model.origin.workspaceInfo ? (
                    <WorkspaceFoldersTip workspace={model.origin.workspaceInfo} />
                  ) : (
                    worktreeDisplayRoot(meta.worktree, meta.cwd)
                  )
                }
                side="bottom"
                align="start"
                maxWidth={model.origin.workspace ? 380 : undefined}
                interactive={Boolean(model.origin.workspace && model.origin.workspaceInfo)}
              >
                <div className="flex w-fit max-w-full items-baseline gap-1 text-[10.5px] text-ink-faint">
                  {model.origin.workspace ? (
                    <FolderGit2 size={10} className="shrink-0 self-center" />
                  ) : (
                    <Folder size={10} className="shrink-0 self-center" />
                  )}
                  <span className="min-w-0 truncate">{model.origin.name}</span>
                </div>
              </Tip>
            )}
            {meta.worktree?.branch && (
              <Tip content={meta.worktree.branch} side="bottom" align="start">
                <span className="inline-flex w-fit max-w-[140px] items-center gap-1 rounded bg-bg-hover/70 px-1.5 py-0.5 font-mono text-[10px] leading-none text-ink-faint">
                  <GitBranch size={10} className="shrink-0" />
                  <span className="min-w-0 truncate">{meta.worktree.branch}</span>
                </span>
              </Tip>
            )}
            {model.queueLen > 0 && (
              <Tip content={t('mcQueueBadge')} side="bottom">
                <span className="shrink-0 rounded bg-bg-hover px-1 text-[10px] tabular-nums text-ink-faint">
                  +{model.queueLen}
                </span>
              </Tip>
            )}
          </div>
        )}
        {disambiguation && (
          <CardDisambiguationMeta
            info={disambiguation}
            lang={model.lang}
            clearTopCapsule={!(model.origin || meta.worktree?.branch || model.queueLen > 0)}
          />
        )}
      </div>

      {/* 操作行：右上角悬浮胶囊（与概览卡同位），hover/focus-within 时平滑淡入置换头行状态 */}
      <div
        className="pointer-events-none absolute right-2.5 top-2.5 z-10 flex items-center gap-1 rounded-lg border border-line/60 bg-bg-panel/95 p-0.5 opacity-0 shadow-sm transition-opacity duration-150 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100"
        onClick={(e) => e.stopPropagation()}
      >
        <SessionDragHandle meta={meta} displayTitle={meta.title || t('sessionFallback')} />
        {model.canMarkRead && (
          <IconButton
            bare
            className={CAPSULE_BTN_DEFAULT}
            label={t('mcMarkRead')}
            onClick={(e) => {
              e.stopPropagation();
              void useChatStore.getState().markSessionRead(meta.id, { keepInterrupted: true });
            }}
          >
            <Check size={13} />
          </IconButton>
        )}
        <IconButton
          bare
          className={CAPSULE_BTN_DEFAULT}
          label={t('mcQuickZoomOpen')}
          onClick={(e) => {
            e.stopPropagation();
            handleOpenZoom();
          }}
        >
          <Maximize2 size={13} />
        </IconButton>
        {model.live && (
          <IconButton
            bare
            className={CAPSULE_BTN_DANGER}
            label={model.cancelling ? t('stopping') : t('mcStop')}
            disabled={model.cancelling}
            busy={model.cancelling}
            busySize={12}
            onClick={(e) => {
              e.stopPropagation();
              void useChatStore.getState().cancelSession(meta.id);
            }}
          >
            <OctagonX size={13} />
          </IconButton>
        )}
        <IconButton
          bare
          className={CAPSULE_BTN_DEFAULT}
          label={t('mcViewFullChat')}
          onClick={(e) => {
            e.stopPropagation();
            onNavigateToSession(meta.id);
          }}
        >
          <ArrowUpRight size={13} />
        </IconButton>
      </div>

      {/* 紧凑状态条：Goal / 被打断续跑 / 错误重试或重连 */}
      {!composerActive && model.goal && (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-line/50 bg-bg-panel/60 px-3 py-1.5 text-[11.5px]">
          <Target
            size={12}
            className={`shrink-0 ${model.goal.status === 'paused' ? 'text-ink-faint' : 'text-accent'}`}
          />
          <span className="min-w-0 flex-1 truncate text-ink-soft">{model.cleanGoalText}</span>
          {model.goal.tokenBudget != null && model.goal.tokenBudget > 0 && (
            <span className="shrink-0 text-[10px] tabular-nums text-ink-faint">
              {fmtShort(model.goal.tokensUsed, model.lang)}/{fmtShort(model.goal.tokenBudget, model.lang)}
            </span>
          )}
          <Tip content={model.goal.status === 'paused' ? t('mcGoalResume') : t('mcGoalPause')}>
            <button
              type="button"
              aria-label={model.goal.status === 'paused' ? t('mcGoalResume') : t('mcGoalPause')}
              onClick={(e) => {
                e.stopPropagation();
                void useChatStore
                  .getState()
                  .controlGoal(model.goal!.status === 'paused' ? 'resume' : 'pause', meta.id);
              }}
              className="shrink-0 rounded p-0.5 text-ink-faint transition hover:bg-bg-active hover:text-ink"
            >
              {model.goal.status === 'paused' ? <Play size={11} /> : <Pause size={11} />}
            </button>
          </Tip>
        </div>
      )}

      {column === 'interrupted' && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-warn/25 bg-warn/10 px-3 py-1.5">
          <span className="min-w-0 flex-1 truncate text-[11.5px] text-warn">
            {model.step ?? t('interrupted')}
          </span>
          <button
            type="button"
            disabled={resuming}
            onClick={(e) => {
              e.stopPropagation();
              void resumeInterrupted();
            }}
            className="flex shrink-0 items-center gap-1 rounded-md bg-warn/20 px-2 py-0.5 text-[11px] font-medium text-warn transition hover:bg-warn/30 disabled:opacity-60"
          >
            {resuming ? <BrandSpinner size={11} color="var(--warn)" /> : <Play size={11} />}
            {t('mcInterruptedResume')}
          </button>
        </div>
      )}

      {model.err && (
        <div className="flex shrink-0 items-center gap-2 border-b border-err/30 bg-err/10 px-3 py-1.5">
          <span className="min-w-0 flex-1 truncate text-[11.5px] text-err">{model.err}</span>
          {model.unanswered ? (
            <button
              type="button"
              disabled={retrying}
              onClick={(e) => {
                e.stopPropagation();
                setRetrying(true);
                void useChatStore
                  .getState()
                  .retryLast(meta.id)
                  .finally(() => setRetrying(false));
              }}
              className="flex shrink-0 items-center gap-1 rounded-md border border-err/40 px-2 py-0.5 text-[11px] text-err transition hover:bg-err/15 disabled:opacity-50"
            >
              {retrying ? <BrandSpinner size={11} color="var(--err)" /> : <RotateCcw size={11} />}
              {t('mcRetry')}
            </button>
          ) : (
            <button
              type="button"
              disabled={restarting}
              onClick={(e) => {
                e.stopPropagation();
                void restartEngine();
              }}
              className="flex shrink-0 items-center gap-1 rounded-md border border-err/40 px-2 py-0.5 text-[11px] text-err transition hover:bg-err/15 disabled:opacity-50"
            >
              {restarting ? <BrandSpinner size={11} color="var(--err)" /> : <Unplug size={11} />}
              {t('mcReconnectEngine')}
            </button>
          )}
        </div>
      )}

      {/* 实时消息流：默认展示最近 2 轮，上滑到顶自动在卡内续加载更早轮次；组合态至少保留 72px。 */}
      <div data-mc-stream-frame="" className="flex min-h-[72px] flex-1 flex-col">
        <SessionStreamBody
          surface="mission-card"
          sessionId={meta.id}
          messages={model.messages ?? EMPTY_MESSAGES}
          maxTurns={turnLimit}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
          suppressPermissionSheet={quickZoomActive}
          omittedTurnsOverride={model.liveTailOmittedTurns}
          hasEarlierOverride={model.liveTailHasEarlier}
          onLoadEarlier={handleLoadEarlier}
          loadingEarlier={model.liveTailLoadingOlder}
          earlierError={model.liveTailLoadOlderError}
          emptyText={
            !model.liveStreamReady
              ? model.liveLoadError || (hydrationDeferred ? t('mcHydrateDeferred') : t('loading'))
              : undefined
          }
          emptyAction={
            !model.liveStreamReady && onForceLoad && (model.liveLoadError || hydrationDeferred) ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onForceLoad(meta.id);
                }}
                className="inline-flex items-center gap-1 rounded-md border border-line bg-bg-canvas px-2.5 py-1 text-[11px] font-medium text-ink-soft transition hover:border-accent/50 hover:bg-bg-hover hover:text-ink"
              >
                <RotateCcw size={11} />
                {model.liveLoadError ? t('mcRetryLoad') : t('mcLoadNow')}
              </button>
            ) : null
          }
          onNavigateToSession={onNavigateToSession}
          onOpenQuickZoom={handleOpenZoom}
          footerOverlay={!composerActive ? floatingReplyButton : null}
        />
      </div>

      {/* 嵌入式 Composer：全局同刻最多一个宿主挂载 */}
      {composerActive && (
        <Composer
          hostMode={resolveComposerHostForSurface('mission-card')}
          allowSwarmModalHost={false}
          sessionId={meta.id}
          initialGoalMode={initialComposerState?.goalMode ?? false}
          initialSwarmMode={initialComposerState?.swarmMode ?? false}
          initialCaretOffset={initialComposerState?.caretOffset ?? null}
          handoverRef={handoverRef}
          onCollapse={onCollapseComposer}
          onPromoteZoom={(h) => onOpenQuickZoom(meta.id, h)}
          onSent={(o) => {
            if (o === 'sent' || o === 'queued' || o === 'steered') {
              onSentSuccess?.(meta.id);
            }
          }}
        />
      )}

      {!composerActive && !quickZoomActive && slCardBarOpen && (
        <>
          <SessionLinkCardBar
            sessionId={meta.id}
            draftLinks={slDrafts ?? []}
            containerRef={slBarRef}
            disabled={Boolean(meta.archived) || slHostLocked || !slSettings.enabled}
            onInspectLink={(linkId) => setSlInspectId(linkId)}
            onExpandZoom={(draftText) =>
              onOpenQuickZoom(meta.id, {
                text: draftText,
                goalMode: false,
                swarmMode: false,
                caretOffset: draftText.length,
              })
            }
            onDismiss={() => {
              setSlCardBarOpen(false);
              useSessionLinkStore.getState().clearDraftLinks(meta.id);
            }}
          />
          <SessionLinkPopover
            hostSessionId={meta.id}
            item={slDrafts?.find((l) => l.id === slInspectId) ?? null}
            open={slInspectId !== null}
            anchorScopeRef={slBarRef}
            fallbackAnchorRef={slBarRef}
            onOpenChange={(open) => {
              if (!open) setSlInspectId(null);
            }}
            onUpdate={onSessionLinkUpdate}
            onRemove={(linkId) => {
              useSessionLinkStore.getState().removeDraftLink(meta.id, linkId);
              setSlInspectId(null);
            }}
          />
        </>
      )}
      </div>
    </ConversationColumnShell>
  );
}

export const LiveSessionCard = memo(LiveSessionCardInner);
export default LiveSessionCard;
