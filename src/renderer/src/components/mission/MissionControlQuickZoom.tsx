import { useEffect, useState, type MutableRefObject } from 'react';
import {
  ArrowUpRight,
  Check,
  CircleHelp,
  Folder,
  FolderGit2,
  GitBranch,
  OctagonX,
  X,
} from 'lucide-react';

import { timeAgo } from '@shared/format';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useT } from '../../i18n';
import { MOTION_MODAL, resolveMotionMs } from '../../lib/motionTokens';
import { useChatStore } from '../../store/chatStore';
import { worktreeDisplayRoot } from '../../workspaceContext';
import { BrandSpinner } from '../brand';
import Composer, { type ComposerHandoverState } from '../Composer';
import DialogFrame from '../DialogFrame';
import { EngineIcon } from '../EngineIcon';
import { IconButton } from '../IconButton';
import { RowIconSlot } from '../RowIconSlot';
import { WorkspaceFoldersTip } from '../Sidebar';
import { Tip } from '../Tip';
import { SessionStreamBody } from './SessionStreamBody';
import { useSessionCardModel } from './useSessionCardModel';

const EMPTY_MESSAGES: UnifiedMessage[] = [];

export interface MissionControlQuickZoomProps {
  sessionId: string | null;
  composerActive: boolean;
  initialComposerState?: { goalMode: boolean; swarmMode: boolean; caretOffset: number | null } | null;
  handoverRef?: MutableRefObject<(() => ComposerHandoverState) | null>;
  onClose: () => void;
  onNavigateToSession: (sessionId: string) => void;
  onSentSuccess?: (sessionId: string) => void;
}

function QuickZoomContent({
  meta,
  composerActive,
  initialComposerState,
  handoverRef,
  onClose,
  onNavigateToSession,
  onSentSuccess,
}: {
  meta: SessionMeta;
  composerActive: boolean;
  initialComposerState?: { goalMode: boolean; swarmMode: boolean; caretOffset: number | null } | null;
  handoverRef?: MutableRefObject<(() => ComposerHandoverState) | null>;
  onClose: () => void;
  onNavigateToSession: (sessionId: string) => void;
  onSentSuccess?: (sessionId: string) => void;
}): JSX.Element {
  const t = useT();
  const model = useSessionCardModel(meta, { viewMode: 'live' });
  const timeLabel = timeAgo(
    model.column === 'done' ? (meta.completedAt ?? meta.updatedAt) : meta.updatedAt,
    model.lang,
  );

  return (
    <>
      <div className="flex shrink-0 items-center gap-3 border-b border-line/60 px-5 pb-3 pt-4">
        <RowIconSlot>
          <EngineIcon engine={meta.engine} size={15} className="shrink-0 text-ink-soft" />
        </RowIconSlot>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <Tip content={meta.title || t('sessionFallback')} onlyOverflow>
              <button
                type="button"
                onClick={() => onNavigateToSession(meta.id)}
                className="min-w-0 cursor-pointer truncate text-left text-[14px] font-semibold text-ink transition hover:text-accent"
              >
                {meta.title || t('sessionFallback')}
              </button>
            </Tip>
            {model.unreadVisible && (
              <Tip content={t('unreadDoneTitle')}>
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

          {(model.origin || meta.worktree?.branch) && (
            <div className="mt-1 flex min-w-0 items-center gap-2">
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
                  <div className="flex w-fit max-w-full items-baseline gap-1 text-[11px] text-ink-faint">
                    {model.origin.workspace ? (
                      <FolderGit2 size={11} className="shrink-0 self-center" />
                    ) : (
                      <Folder size={11} className="shrink-0 self-center" />
                    )}
                    <span className="min-w-0 truncate">{model.origin.name}</span>
                  </div>
                </Tip>
              )}
              {meta.worktree?.branch && (
                <Tip content={meta.worktree.branch} side="bottom" align="start">
                  <span className="inline-flex w-fit max-w-[200px] items-center gap-1 rounded bg-bg-hover/70 px-1.5 py-0.5 font-mono text-[10.5px] leading-none text-ink-faint">
                    <GitBranch size={10} className="shrink-0" />
                    <span className="min-w-0 truncate">{meta.worktree.branch}</span>
                  </span>
                </Tip>
              )}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {model.canMarkRead && (
            <IconButton
              label={t('mcMarkRead')}
              onClick={() => {
                void useChatStore.getState().markSessionRead(meta.id, { keepInterrupted: true });
              }}
            >
              <Check size={14} />
            </IconButton>
          )}
          {model.live && (
            <IconButton
              tone="danger"
              label={model.cancelling ? t('stopping') : t('mcStop')}
              disabled={model.cancelling}
              busy={model.cancelling}
              busySize={13}
              onClick={() => {
                void useChatStore.getState().cancelSession(meta.id);
              }}
            >
              <OctagonX size={14} />
            </IconButton>
          )}
          <IconButton
            label={t('mcViewFullChat')}
            onClick={() => onNavigateToSession(meta.id)}
          >
            <ArrowUpRight size={14} />
          </IconButton>
          <Tip content={t('mcQuickZoomClose')} side="bottom">
            <button
              type="button"
              aria-label={t('mcQuickZoomClose')}
              onClick={onClose}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-line bg-bg-panel text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-95"
            >
              <X size={14} />
            </button>
          </Tip>
        </div>
      </div>

      <SessionStreamBody
        sessionId={meta.id}
        messages={model.messages ?? EMPTY_MESSAGES}
        fetchTurnCosts={true}
        disableTranscriptHost={true}
        showPermissionSheet={true}
        showQuestionPin={true}
        onNavigateToSession={onNavigateToSession}
      />

      {composerActive && (
        <Composer
          hostMode="mission-zoom"
          allowSwarmModalHost={false}
          sessionId={meta.id}
          autoFocus={Boolean(initialComposerState)}
          initialGoalMode={initialComposerState?.goalMode ?? false}
          initialSwarmMode={initialComposerState?.swarmMode ?? false}
          initialCaretOffset={initialComposerState?.caretOffset ?? null}
          handoverRef={handoverRef}
          onSent={(o) => {
            if (o === 'sent' || o === 'queued' || o === 'steered') {
              onSentSuccess?.(meta.id);
            }
          }}
        />
      )}
    </>
  );
}

/**
 * MissionControlQuickZoom — 总控台完整历史与交互放大窗（window 作用域 DialogFrame）。
 *
 * 打开期间通过 `pinHistory` / `unpinHistory` 引用计数保活消息并按需水合，
 * 底部承载 `PermissionSheet` 与 `hostMode="mission-zoom"` 的嵌入式 Composer。
 */
export function MissionControlQuickZoom({
  sessionId,
  composerActive,
  initialComposerState,
  handoverRef,
  onClose,
  onNavigateToSession,
  onSentSuccess,
}: MissionControlQuickZoomProps): JSX.Element {
  const t = useT();
  const liveMeta = useChatStore((s) => (sessionId ? s.sessions.find((m) => m.id === sessionId) : undefined));
  const activeOpen = Boolean(sessionId && liveMeta);
  const [retainedMeta, setRetainedMeta] = useState<SessionMeta | null>(liveMeta ?? null);

  useEffect(() => {
    if (liveMeta && sessionId) {
      setRetainedMeta(liveMeta);
      return;
    }
    if (!retainedMeta) return;
    const timer = setTimeout(() => {
      setRetainedMeta(null);
    }, resolveMotionMs(MOTION_MODAL, 200) + 60);
    return () => clearTimeout(timer);
  }, [liveMeta, sessionId, retainedMeta]);

  const displayMeta = liveMeta ?? retainedMeta ?? undefined;

  useEffect(() => {
    if (!sessionId) return;
    const store = useChatStore.getState();
    store.pinHistory(sessionId);
    store.hydrateSession(sessionId);
    return () => {
      useChatStore.getState().unpinHistory(sessionId);
    };
  }, [sessionId]);

  return (
    <DialogFrame
      open={activeOpen}
      onClose={onClose}
      closeOnBackdrop={false}
      source="mission.quickZoom"
      ariaLabel={displayMeta?.title ?? t('mcQuickZoomOpen')}
      className="flex h-[84vh] max-h-[840px] w-[860px] max-w-[calc(100vw-32px)] flex-col overflow-hidden rounded-modal border border-line bg-bg shadow-2xl"
    >
      {displayMeta && (
        <QuickZoomContent
          meta={displayMeta}
          composerActive={activeOpen && composerActive}
          initialComposerState={initialComposerState}
          handoverRef={handoverRef}
          onClose={onClose}
          onNavigateToSession={onNavigateToSession}
          onSentSuccess={onSentSuccess}
        />
      )}
    </DialogFrame>
  );
}

export default MissionControlQuickZoom;
