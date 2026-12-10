import { useMemo } from 'react';

import { boardSessionLane } from '@shared/boardSessions';
import { cleanGoalObjective } from '@shared/goal';
import {
  isSessionTurnActive,
  isSessionUnreadVisible,
  NO_HOST_RACE,
  resolveSessionActivity,
  type SessionActivitySnapshot,
} from '@shared/sessionActivity';
import { hasActiveBackgroundWork } from '@shared/toolPresentation';
import type { GoalInfo, SessionMeta, UnifiedMessage, WorkspaceInfo } from '@shared/types';
import { useT } from '../../i18n';
import { useChatStore, type SessionUiState } from '../../store/chatStore';
import { useLiveTailStore } from '../../store/chatStoreLiveTail';
import {
  fileStats,
  finalReply,
  findPendingRequest,
  hasUnansweredUserTurn,
  lastError,
  lastStep,
  planProgress,
} from '../../store/sessionCardSummary';
import { useXAgentStore } from '../../store/xagentStore';
import { useSessionLinkStore } from '../../store/sessionLinkStore';
import { pathBaseName, sessionProjectKey } from '../../workspaceContext';

export const STATUS_STYLE: Record<string, { dot: string; text: string }> = {
  // starting 只表示引擎启动，不属于对话进行中：静态金点 + 「正在启动」文字。
  starting: { dot: 'bg-accent', text: 'text-accent' },
  running: { dot: 'bg-accent animate-pulse', text: 'text-accent' },
  bgRunning: { dot: 'bg-accent', text: 'text-accent' },
  awaiting: { dot: 'bg-warn animate-pulse', text: 'text-warn' },
  interrupted: { dot: 'bg-warn', text: 'text-warn' },
  error: { dot: 'bg-err', text: 'text-err' },
  idle: { dot: 'bg-ok', text: 'text-ok' },
  closed: { dot: 'bg-ok', text: 'text-ok' },
};

export type MissionCardViewMode = 'overview' | 'live';
export type MissionCardColumn = 'running' | 'inbox' | 'interrupted' | 'done';

export interface CardOriginInfo {
  name: string;
  workspace: boolean;
  workspaceInfo?: WorkspaceInfo;
}

export interface SessionCardModel {
  column: MissionCardColumn;
  lang: 'zh' | 'en';
  uiHydrated: boolean;
  hydrateError: string | undefined;
  /** 实况流是否已就绪（已全量水合、已有活跃流消息、或轻量尾段已加载完成）。 */
  liveStreamReady: boolean;
  /** 实况加载失败时的文案（全量水合或轻量尾段错误）。 */
  liveLoadError: string | undefined;
  /** 仅使用轻量尾段预览时的精确省略轮数（大快照局部读时为 null）；使用全量消息时为 undefined。 */
  liveTailOmittedTurns: number | null | undefined;
  /** 仅使用轻量尾段预览时是否存在更早内容；使用全量消息时为 undefined。 */
  liveTailHasEarlier: boolean | undefined;
  /** 尾段模式下正在向上续加载更早轮次。 */
  liveTailLoadingOlder: boolean;
  /** 尾段模式下向上续加载更早轮次失败文案。 */
  liveTailLoadOlderError: string | undefined;
  messages: UnifiedMessage[] | undefined;
  hasLiveMessages: boolean;
  pending: ReturnType<typeof findPendingRequest>;
  plan: ReturnType<typeof planProgress>;
  origin: CardOriginInfo | null;
  err: string | null;
  unanswered: boolean;
  summary: string | null;
  stats: ReturnType<typeof fileStats>;
  step: string | null;
  sessionActivity: SessionActivitySnapshot;
  unreadVisible: boolean;
  canMarkRead: boolean;
  hasDraft: boolean;
  live: boolean;
  busyUi: boolean;
  bgRunning: boolean;
  showInterrupted: boolean;
  dispatchStarting: boolean;
  statusLabel: string;
  style: { dot: string; text: string };
  queueLen: number;
  cancelling: boolean;
  sending: boolean;
  uiUsage: SessionUiState['usage'];
  goal: GoalInfo | undefined;
  cleanGoalText: string | null;
}

/** 将发送在途的乐观提问（pendingMessages）按 id 去重追加到视图末尾，不污染持久化尾段基准。 */
function appendUnseenPending(
  base: UnifiedMessage[] | undefined,
  pending: UnifiedMessage[] | undefined,
): UnifiedMessage[] | undefined {
  if (!pending || pending.length === 0) return base;
  if (!base || base.length === 0) return pending;
  const seen = new Set(base.map((m) => m.id));
  const extra = pending.filter((m) => !seen.has(m.id));
  return extra.length > 0 ? [...base, ...extra] : base;
}

/**
 * useSessionCardModel — 概览卡与实况卡共享的无头模型（单一状态真源）。
 *
 * 契约对齐：
 * - 契约 757：概览视图下非滞留 `running` 卡不订阅 `ui[id].messages`；
 * - 契约 761：未读展示与 ✓ / `r` 开放判据一律走 `isSessionUnreadVisible`，绝不裸读 `meta.unread`。
 */
export function useSessionCardModel(
  meta: SessionMeta,
  opts: {
    viewMode: MissionCardViewMode;
    column?: MissionCardColumn;
    isHeld?: boolean;
  },
): SessionCardModel {
  const { viewMode, isHeld = false } = opts;
  const t = useT();
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');

  const uiBgPending = useChatStore((s) => s.ui[meta.id]?.bgPending);
  const uiBgTasks = useChatStore((s) => s.ui[meta.id]?.backgroundTasks?.tasks);
  const sending = useChatStore((s) => !!s.sending[meta.id]);
  const mainDispatching = useChatStore((s) => !!s.dispatching[meta.id]);
  const xagentActive = useXAgentStore((s) => !!s.parentSignals[meta.id]?.active);

  const sessionActivity = resolveSessionActivity({
    status: meta.status,
    sending,
    dispatching: mainDispatching,
    bgActive: hasActiveBackgroundWork(uiBgPending, uiBgTasks) || xagentActive,
    interrupted: Boolean(meta.interrupted),
    locked: meta.locked,
    hostRace: NO_HOST_RACE,
  });

  const { inFlight, conversationRunning, bgRunning, isInterrupted } = sessionActivity;
  const column: MissionCardColumn = opts.column ?? boardSessionLane(meta, inFlight, bgRunning) ?? 'done';
  const subscribeMessages = viewMode === 'live' || column !== 'running' || isHeld;

  const uiHydrated = useChatStore((s) => s.ui[meta.id]?.hydrated === true);
  const hydrateError = useChatStore((s) => s.ui[meta.id]?.hydrateError);
  const uiMessages = useChatStore((s) => (subscribeMessages ? s.ui[meta.id]?.messages : undefined));
  const pendingMessages = useChatStore((s) => (subscribeMessages ? s.pendingMessages?.[meta.id] : undefined));
  const liveTail = useLiveTailStore((s) => (viewMode === 'live' ? s.entries[meta.id] : undefined));
  const uiPlanProgress = useChatStore((s) => s.ui[meta.id]?.planProgress);
  const uiPendingRequest = useChatStore((s) => s.ui[meta.id]?.pendingRequest ?? null);
  const uiCardSummary = useChatStore((s) =>
    column === 'done' || column === 'interrupted' || viewMode === 'live' ? s.ui[meta.id]?.cardSummary : undefined,
  );
  const uiUsage = useChatStore((s) => s.ui[meta.id]?.usage);
  const goal = useChatStore((s) => s.goals[meta.id]) as GoalInfo | undefined;
  const queueLen = useChatStore((s) => s.queues[meta.id]?.length ?? 0);
  const cancelling = useChatStore((s) => !!s.cancelling[meta.id]);
  const draftText = useChatStore((s) => s.drafts?.[meta.id]);
  const draftAttachments = useChatStore((s) => s.draftAttachments?.[meta.id]);
  const undoDraft = useChatStore((s) => s.composerDrafts?.[meta.id]);
  const hasDraftXAgent = useChatStore((s) => !!s.draftXAgent?.[meta.id]);
  const hasSelectionDraft = useChatStore((s) => (s.selections?.[meta.id]?.length ?? 0) > 0);
  const hasSessionLinkDraft = useSessionLinkStore((s) => (s.drafts[meta.id]?.length ?? 0) > 0);
  const workspaces = useChatStore((s) => s.settings?.workspaces);

  const uiHasAuthoritativeMessages = subscribeMessages && uiHydrated;
  const uiHasOptimisticMessages =
    subscribeMessages && !uiHydrated && uiMessages !== undefined && uiMessages.length > 0;
  const hasPendingMessages = Boolean(pendingMessages && pendingMessages.length > 0);
  const tailReady =
    viewMode === 'live' && !uiHasAuthoritativeMessages && Boolean(liveTail && !liveTail.loading && !liveTail.error);
  const baseMessages = uiHasAuthoritativeMessages ? uiMessages : tailReady ? liveTail!.messages : uiMessages;
  const messages = useMemo(
    () => appendUnseenPending(baseMessages, pendingMessages),
    [baseMessages, pendingMessages],
  );
  const hasLiveMessages = uiHasAuthoritativeMessages || tailReady || uiHasOptimisticMessages || hasPendingMessages;
  const liveStreamReady = hasLiveMessages;
  const liveLoadError =
    hydrateError ?? (viewMode === 'live' && !uiHasAuthoritativeMessages && !tailReady ? liveTail?.error : undefined);
  const liveTailOmittedTurns = tailReady ? liveTail!.omittedTurns : undefined;
  const liveTailHasEarlier = tailReady ? liveTail!.hasEarlier : undefined;
  const liveTailLoadingOlder = tailReady ? Boolean(liveTail!.loadingOlder) : false;
  const liveTailLoadOlderError = tailReady ? liveTail!.loadOlderError : undefined;
  const pending = useMemo(
    () => (hasLiveMessages ? (findPendingRequest(messages) ?? (uiHydrated ? null : uiPendingRequest)) : uiPendingRequest),
    [hasLiveMessages, messages, uiHydrated, uiPendingRequest],
  );
  const plan = useMemo(
    () => (hasLiveMessages ? planProgress(messages) : (uiPlanProgress ?? uiCardSummary?.plan ?? null)),
    [hasLiveMessages, messages, uiPlanProgress, uiCardSummary],
  );
  const origin = useMemo<CardOriginInfo | null>(() => {
    if (meta.chatMode !== 'work' || !meta.cwd) return null;
    const ws = meta.workspaceId ? workspaces?.find((w) => w.id === meta.workspaceId) : undefined;
    const key = sessionProjectKey(meta);
    return ws
      ? { name: ws.name, workspace: true, workspaceInfo: ws }
      : { name: pathBaseName(key), workspace: false };
  }, [meta, workspaces]);

  const err = useMemo(() => (meta.status === 'error' ? lastError(messages) : null), [meta.status, messages]);
  const unanswered = useMemo(
    () => (meta.status === 'error' ? hasUnansweredUserTurn(messages) : false),
    [meta.status, messages],
  );
  const summary = useMemo(
    () => (column === 'done' ? (hasLiveMessages ? finalReply(messages) : (uiCardSummary?.summary ?? null)) : null),
    [column, hasLiveMessages, messages, uiCardSummary],
  );
  const stats = useMemo(
    () => (column === 'done' ? (hasLiveMessages ? fileStats(messages) : (uiCardSummary?.stats ?? null)) : null),
    [column, hasLiveMessages, messages, uiCardSummary],
  );
  const step = useMemo(
    () => (column === 'interrupted' ? (hasLiveMessages ? lastStep(messages) : (uiCardSummary?.step ?? null)) : null),
    [column, hasLiveMessages, messages, uiCardSummary],
  );

  const unreadVisible = isSessionUnreadVisible(meta, sessionActivity);
  const dispatchStarting =
    inFlight && (meta.status === 'idle' || meta.status === 'closed' || meta.status === 'starting');
  const showInterrupted = isInterrupted;
  const style =
    STATUS_STYLE[bgRunning ? 'bgRunning' : showInterrupted ? 'interrupted' : dispatchStarting ? 'starting' : meta.status] ??
    STATUS_STYLE.idle!;
  const live = isSessionTurnActive(meta.status) || inFlight;
  const busyUi = conversationRunning;

  const statusLabel = bgRunning
    ? t('statusBgRunning')
    : showInterrupted
      ? t('interrupted')
      : meta.status === 'running'
        ? t('running')
        : meta.status === 'starting' || dispatchStarting
          ? t('startingEngine')
          : meta.status === 'awaiting'
            ? t('awaiting')
            : meta.status === 'error'
              ? t('failed')
              : t('statusDone');

  const hasDraft = Boolean(
    draftText?.trim() ||
      (draftAttachments?.length ?? 0) > 0 ||
      undoDraft?.text.trim() ||
      (undoDraft?.attachments?.length ?? 0) > 0 ||
      hasSelectionDraft ||
      hasDraftXAgent ||
      hasSessionLinkDraft,
  );
  const cleanGoalText = goal ? cleanGoalObjective(goal.objective) : null;

  return {
    column,
    lang,
    uiHydrated,
    hydrateError,
    liveStreamReady,
    liveLoadError,
    liveTailOmittedTurns,
    liveTailHasEarlier,
    liveTailLoadingOlder,
    liveTailLoadOlderError,
    messages,
    hasLiveMessages,
    pending,
    plan,
    origin,
    err,
    unanswered,
    summary,
    stats,
    step,
    sessionActivity,
    unreadVisible,
    canMarkRead: unreadVisible,
    hasDraft,
    live,
    busyUi,
    bgRunning,
    showInterrupted,
    dispatchStarting,
    statusLabel,
    style,
    queueLen,
    cancelling,
    sending,
    uiUsage,
    goal,
    cleanGoalText,
  };
}
