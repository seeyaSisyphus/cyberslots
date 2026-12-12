/**
 * SwarmRail —— Antigravity 原生 Swarm（Live Board）桌面行条（输入框上方 TopRails）。
 *
 * 数据只读投影自 `<appDataDir>/brain/<engineSessionId>/.system_generated/swarm/`：
 *   · 实时层：`BackgroundTaskRegistry` 中 `detail.agentType === 'swarm-worker'` 的在跑计数；
 *   · 快照层：`swarm.snapshot` 事件推送 + 会话水合/展开重拉；
 *   · 全量消息板：点「打开消息板」或最近消息按需走 `sessionSwarmBoard` 只读拉取（不改已读游标）；
 *   · 成员执行过程：点击成员右侧 `⤢` 复用 `ExecTranscriptModalHost`（`kind: 'swarm'`）查看完整转录。
 */

import { Fragment, useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Maximize2, Network, RefreshCw, X } from 'lucide-react';

import { countRunningSwarmTasks } from '@shared/backgroundTask';
import { stampLabel } from '@shared/dates';
import {
  buildSwarmRailView,
  fmtSwarmTime,
  formatSwarmMemberInspectLabel,
  formatSwarmSummaryItem,
  hasSwarmPlan,
  isSwarmBoardView,
  isSwarmCoordinator,
  swarmBoardFailureKey,
  swarmDegradeKey,
  swarmDegradeReason,
  swarmMemberDisplayState,
  swarmMemberRoleLabel,
  swarmMemberStateKey,
  swarmMemberSymbol,
  swarmMemberTone,
  swarmPlanEntryCount,
  swarmPostPreview,
  swarmRailVisible,
  type SwarmBoardView,
  type SwarmMemberView,
  type SwarmRailSummaryTone,
  type SwarmRailView,
} from '@shared/swarmRail';
import { useRailExpanded } from '../hooks/useRailExpanded';
import { useT } from '../i18n';
import { MOTION_MODAL, resolveMotionMs } from '../lib/motionTokens';
import { useChatStore } from '../store/chatStore';
import { openExecTranscript } from '../store/execTranscriptStore';
import { showToast } from '../store/toastStore';
import { BrandSpinner } from './brand';
import { CollapsibleGroup } from './CollapsibleGroup';
import DialogFrame, { COLUMN_DIALOG_WIDTH } from './DialogFrame';
import MdLink from './MdLink';
import { MdRender } from './MdRender';
import { RailHeaderRow } from './railRow';
import { MdCode } from './stream/leaves/MdCode';
import { Tip } from './Tip';

const SWARM_POLL_INTERVAL_MS = 3_000;

interface SwarmBoardModalState {
  sessionId: string | null;
  hostCount: number;
}

let swarmBoardModalState: SwarmBoardModalState = { sessionId: null, hostCount: 0 };
const swarmBoardListeners = new Set<() => void>();

function emitSwarmBoardModal(): void {
  for (const listener of swarmBoardListeners) listener();
}

function subscribeSwarmBoardModal(listener: () => void): () => void {
  swarmBoardListeners.add(listener);
  return () => swarmBoardListeners.delete(listener);
}

function getSwarmBoardModalSnapshot(): SwarmBoardModalState {
  return swarmBoardModalState;
}

function setOpenSwarmBoardSession(sessionId: string | null): void {
  if (swarmBoardModalState.sessionId === sessionId) return;
  swarmBoardModalState = { ...swarmBoardModalState, sessionId };
  emitSwarmBoardModal();
}

function registerSwarmBoardHost(): () => void {
  swarmBoardModalState = { ...swarmBoardModalState, hostCount: swarmBoardModalState.hostCount + 1 };
  emitSwarmBoardModal();
  return () => {
    const nextCount = Math.max(0, swarmBoardModalState.hostCount - 1);
    swarmBoardModalState = {
      sessionId: nextCount === 0 ? null : swarmBoardModalState.sessionId,
      hostCount: nextCount,
    };
    emitSwarmBoardModal();
  };
}

/** `Composer` 根部常驻挂载：把消息板大窗从可收起行条 `SwarmRail` 提至上层，防行条收起/dismiss 时硬切卸载弹窗。 */
export function SwarmBoardModalHost({ sessionId }: { sessionId?: string }): JSX.Element | null {
  useEffect(() => registerSwarmBoardHost(), []);
  useEffect(
    () => () => {
      if (sessionId && swarmBoardModalState.sessionId === sessionId) setOpenSwarmBoardSession(null);
    },
    [sessionId],
  );
  const modalState = useSyncExternalStore(subscribeSwarmBoardModal, getSwarmBoardModalSnapshot);
  const targetSessionId = sessionId ?? modalState.sessionId;
  const [retainedSessionId, setRetainedSessionId] = useState<string | null>(targetSessionId);

  useEffect(() => {
    if (targetSessionId) {
      setRetainedSessionId(targetSessionId);
      return;
    }
    if (!retainedSessionId) return;
    const timer = setTimeout(() => {
      setRetainedSessionId(null);
    }, resolveMotionMs(MOTION_MODAL, 200) + 60);
    return () => clearTimeout(timer);
  }, [targetSessionId, retainedSessionId]);

  const shownSessionId = targetSessionId ?? retainedSessionId;
  if (!shownSessionId) return null;
  return <SwarmBoardDialog sessionId={shownSessionId} />;
}

const SUMMARY_TONE_CLASS: Record<SwarmRailSummaryTone, string> = {
  err: 'text-err',
  accent: 'text-accent',
  ok: 'text-ok',
  warn: 'text-warn',
  soft: 'text-ink-soft',
  faint: 'text-ink-faint',
};

/** 行条可见性（由 TopRails 调用，参与空壳守卫；关闭签名在此一并折入）。 */
export function useSwarmRailState(sessionId: string): SwarmRailView | null {
  const snapshot = useChatStore((s) => s.ui[sessionId]?.swarmSnapshot);
  const running = useChatStore((s) => countRunningSwarmTasks(s.ui[sessionId]?.backgroundTasks?.tasks));
  const dismissed = useChatStore((s) => s.dismissedSwarm[sessionId]);
  const view = buildSwarmRailView({ snapshot, runningMembers: running });
  if (!view) return null;
  if (dismissed === view.signature) return null;
  return view;
}

export default function SwarmRail({ sessionId }: { sessionId: string }): JSX.Element | null {
  const t = useT();
  const { open, toggle } = useRailExpanded({ sessionId, railId: 'swarm' });
  const [refreshing, setRefreshing] = useState(false);

  const view = useSwarmRailState(sessionId);
  const snapshot = useChatStore((s) => s.ui[sessionId]?.swarmSnapshot);
  const dismiss = useChatStore((s) => s.dismissSwarm);
  const refreshSwarm = useChatStore((s) => s.refreshSwarm);
  const modalState = useSyncExternalStore(subscribeSwarmBoardModal, getSwarmBoardModalSnapshot);
  const boardOpen = modalState.sessionId === sessionId;
  const hosted = modalState.hostCount > 0;
  const [inlineActive, setInlineActive] = useState(false);
  const prevSessionIdRef = useRef(sessionId);
  useEffect(() => {
    if (!hosted && boardOpen) setInlineActive(true);
  }, [hosted, boardOpen]);

  useEffect(() => {
    const prev = prevSessionIdRef.current;
    prevSessionIdRef.current = sessionId;
    setRefreshing(false);
    setInlineActive(false);
    if (!hosted && prev !== sessionId && swarmBoardModalState.sessionId === prev) {
      setOpenSwarmBoardSession(null);
    }
  }, [sessionId, hosted]);

  useEffect(() => {
    if (open) void refreshSwarm(sessionId);
  }, [open, sessionId, refreshSwarm]);

  const isSwarmActive = Boolean(
    view && (view.runningMembers > 0 || (snapshot?.status === 'ok' && !snapshot.swarmDone)),
  );
  useEffect(() => {
    if (!isSwarmActive || !open) return;
    const pollIfVisible = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void refreshSwarm(sessionId);
    };
    const timer = setInterval(pollIfVisible, SWARM_POLL_INTERVAL_MS);
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') pollIfVisible();
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(timer);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [isSwarmActive, open, sessionId, refreshSwarm]);

  useEffect(() => () => {
    if (swarmBoardModalState.hostCount === 0 && swarmBoardModalState.sessionId === sessionId) {
      setOpenSwarmBoardSession(null);
    }
  }, [sessionId]);

  if (!view) {
    return !hosted && inlineActive ? <SwarmBoardDialog sessionId={sessionId} /> : null;
  }

  const signature = view.signature;
  const degrade = swarmDegradeReason(snapshot);
  const stamp = snapshot?.status === 'ok' ? stampLabel(snapshot.readAt) : null;
  const plan = snapshot?.status === 'ok' ? snapshot.plan : undefined;
  const planTasks = plan && plan.threads.length === 0 && plan.tasks ? Object.entries(plan.tasks) : [];

  const manualRefresh = (): void => {
    if (refreshing) return;
    setRefreshing(true);
    void refreshSwarm(sessionId, { surfaceError: true }).finally(() => setRefreshing(false));
  };

  const openBoard = (): void => {
    if (!hosted) setInlineActive(true);
    setOpenSwarmBoardSession(sessionId);
  };

  const inspectMember = (m: SwarmMemberView): void => {
    if (!m.conversationId) return;
    openExecTranscript({
      sessionId,
      msgId: 'swarm-board',
      kind: 'swarm',
      agentId: m.conversationId,
      label: formatSwarmMemberInspectLabel(m),
    });
  };

  return (
    <div className="border-b border-line bg-bg-panel/60">
      <RailHeaderRow
        icon={<Network size={12} />}
        iconTone="text-accent"
        title={t('swarmRailTitle')}
        badge={
          view.title ? (
            <Tip content={view.title} onlyOverflow>
              <span className="min-w-0 max-w-[220px] truncate self-center text-[10.5px] leading-[16px] text-ink-soft">
                {view.title}
              </span>
            </Tip>
          ) : undefined
        }
        onClick={toggle}
        expanded={open}
        metrics={
          view.summary.length === 0 ? undefined : (
            <span data-swarm-rail-summary="1" className="font-sans text-[12px] leading-[19px]">
              {view.summary.map((item, idx) => (
                <Fragment key={item.kind}>
                  {idx > 0 && <span className="text-ink-faint"> · </span>}
                  <span className={SUMMARY_TONE_CLASS[item.tone]}>{formatSwarmSummaryItem(item, t)}</span>
                </Fragment>
              ))}
            </span>
          )
        }
        dismiss={{
          label: t('swarmRailDismissHint'),
          onClick: () => {
            dismiss(sessionId, signature);
            showToast({ message: t('swarmDismissToast'), kind: 'info' });
          },
        }}
      />

      <CollapsibleGroup expanded={open}>
        <div className="border-t border-line/60 px-3 pb-2.5 pt-2">
          {degrade ? (
            <div className="py-1 text-[11.5px] leading-5 text-ink-faint">{t(swarmDegradeKey(degrade))}</div>
          ) : !view.hasBoard ? (
            <div className="py-1 text-[11.5px] leading-5 text-ink-faint">{t('swarmRailNoBoard')}</div>
          ) : (
            <div className="-mr-3 max-h-[440px] space-y-3 overflow-y-auto overscroll-contain pr-3 scroll-quiet">
              {hasSwarmPlan(plan) && (
                <SwarmSection title={t('swarmSectionPlan')} n={swarmPlanEntryCount(plan)}>
                  {(plan.goalTitle || plan.goalLine) && (
                    <div data-swarm-plan-goal="1" className="space-y-0.5 py-0.5 text-[11.5px] leading-[18px]">
                      {plan.goalTitle && <div className="break-words font-medium text-ink">{plan.goalTitle}</div>}
                      {plan.goalLine && <div className="break-words text-ink-soft">{plan.goalLine}</div>}
                    </div>
                  )}
                  {plan.threads.map((th) => (
                    <div key={th.id} data-swarm-plan-thread={th.id} className="flex items-baseline gap-2 py-0.5">
                      <Tip content={th.goal ? `${th.title} — ${th.goal}` : th.title} onlyOverflow={!th.goal}>
                        <span className="min-w-0 flex-1 truncate text-[11.5px] leading-[18px] text-ink">
                          {th.title}
                        </span>
                      </Tip>
                      {th.tasks.length > 0 && (
                        <span className="shrink-0 font-mono text-[10.5px] leading-[18px] tabular-nums text-ink-faint">
                          {th.tasks.length}
                        </span>
                      )}
                    </div>
                  ))}
                  {planTasks.map(([taskKey, taskDesc]) => (
                    <div key={taskKey} data-swarm-plan-task={taskKey} className="flex items-baseline gap-2 py-0.5">
                      <Tip content={taskKey} onlyOverflow>
                        <span className="min-w-0 max-w-[150px] shrink-0 truncate font-mono text-[10.5px] leading-[18px] text-ink-faint">
                          {taskKey}
                        </span>
                      </Tip>
                      <Tip content={taskDesc} onlyOverflow>
                        <span className="min-w-0 flex-1 truncate text-[11.5px] leading-[18px] text-ink">
                          {taskDesc}
                        </span>
                      </Tip>
                    </div>
                  ))}
                </SwarmSection>
              )}

              {snapshot && snapshot.members.length > 0 && (
                <SwarmSection title={t('swarmSectionMembers')} n={snapshot.members.length}>
                  {snapshot.members.map((m) => {
                    const isCoord = isSwarmCoordinator(m);
                    const displayState = swarmMemberDisplayState(m);
                    const tone = swarmMemberTone(displayState);
                    const roleText = swarmMemberRoleLabel(m, {
                      coordinator: t('swarmRoleCoordinator'),
                      auxiliary: t('swarmRoleAuxiliary'),
                    });
                    const canInspect = Boolean(m.conversationId) && !isCoord;
                    return (
                      <div key={m.name} className="flex items-baseline gap-2 py-0.5">
                        <span
                          className={`flex w-3.5 shrink-0 justify-center self-center font-mono text-[10.5px] ${SUMMARY_TONE_CLASS[tone]}`}
                        >
                          {swarmMemberSymbol(displayState)}
                        </span>
                        <Tip content={m.model ? `${m.name} (${m.model})` : m.name} onlyOverflow={!m.model}>
                          <span className="min-w-0 max-w-[150px] shrink-0 truncate font-mono text-[11px] leading-[18px] text-ink">
                            {m.name}
                          </span>
                        </Tip>
                        {roleText ? (
                          <Tip content={roleText} onlyOverflow>
                            <span className="min-w-0 flex-1 truncate text-[11px] leading-[18px] text-ink-faint">
                              {roleText}
                            </span>
                          </Tip>
                        ) : (
                          <span className="min-w-0 flex-1" />
                        )}
                        <span className={`shrink-0 text-[11px] leading-[18px] ${SUMMARY_TONE_CLASS[tone]}`}>
                          {t(swarmMemberStateKey(displayState))}
                        </span>
                        {canInspect ? (
                          <Tip content={t('swarmInspectMember')}>
                            <button
                              type="button"
                              onClick={() => inspectMember(m)}
                              aria-label={t('swarmInspectMember')}
                              data-swarm-inspect={m.name}
                              className="grid h-5 w-5 shrink-0 self-center place-items-center rounded text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                            >
                              <Maximize2 size={11} />
                            </button>
                          </Tip>
                        ) : (
                          <span className="h-5 w-5 shrink-0 self-center" aria-hidden />
                        )}
                      </div>
                    );
                  })}
                </SwarmSection>
              )}

              {snapshot && snapshot.recentPosts.length > 0 && (
                <SwarmSection title={t('swarmSectionRecentPosts')} n={snapshot.postCount}>
                  {snapshot.recentPosts.slice(-4).map((post, idx) => {
                    const preview = swarmPostPreview(post.text);
                    const timeLabel = fmtSwarmTime(post.time);
                    return (
                      <button
                        key={`${String(post.seq)}-${String(idx)}`}
                        type="button"
                        onClick={openBoard}
                        className="flex w-full items-baseline gap-2 rounded px-1 py-0.5 text-left transition hover:bg-bg-hover"
                      >
                        <span className="w-7 shrink-0 font-mono text-[10.5px] leading-[18px] tabular-nums text-ink-faint">
                          #{post.seq}
                        </span>
                        <Tip content={post.agent} onlyOverflow>
                          <span className="max-w-[96px] shrink-0 truncate font-mono text-[10.5px] leading-[18px] text-ink-soft">
                            {post.agent}
                          </span>
                        </Tip>
                        <Tip content={preview} onlyOverflow>
                          <span className="min-w-0 flex-1 truncate text-[11px] leading-[18px] text-ink">
                            {preview}
                          </span>
                        </Tip>
                        {timeLabel && (
                          <span className="shrink-0 font-mono text-[10px] leading-[18px] tabular-nums text-ink-faint">
                            {timeLabel}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </SwarmSection>
              )}
            </div>
          )}

          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-line/60 pt-1.5 text-[10.5px] leading-[16px] text-ink-faint">
            {stamp !== null && <span className="shrink-0">{t('swarmSyncedAt', { time: stamp })}</span>}
            <Tip content={t('swarmRefresh')}>
              <button
                type="button"
                onClick={manualRefresh}
                aria-label={t('swarmRefresh')}
                className="grid h-5 w-5 shrink-0 place-items-center rounded text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                {refreshing ? <BrandSpinner size={11} color="var(--accent)" /> : <RefreshCw size={11} />}
              </button>
            </Tip>
            <span className="flex-1" />
            {view.hasBoard && (
              <button
                type="button"
                onClick={openBoard}
                data-swarm-open-board="1"
                className="rounded-full border border-line px-2.5 py-1 text-[11.5px] font-medium leading-[18px] text-ink-soft transition hover:border-accent hover:bg-bg-hover hover:text-ink"
              >
                {t('swarmOpenBoard')}
              </button>
            )}
          </div>
        </div>
      </CollapsibleGroup>

      {!hosted && inlineActive && <SwarmBoardDialog sessionId={sessionId} />}
    </div>
  );
}

function SwarmBoardDialog({ sessionId }: { sessionId: string }): JSX.Element {
  const t = useT();
  const snapshot = useChatStore((s) => s.ui[sessionId]?.swarmSnapshot);
  const running = useChatStore((s) => countRunningSwarmTasks(s.ui[sessionId]?.backgroundTasks?.tasks));
  const refreshSwarm = useChatStore((s) => s.refreshSwarm);
  const view = buildSwarmRailView({ snapshot, runningMembers: running });
  const modalState = useSyncExternalStore(subscribeSwarmBoardModal, getSwarmBoardModalSnapshot);
  const boardOpen = modalState.sessionId === sessionId;
  const [boardLoading, setBoardLoading] = useState(false);
  const [board, setBoard] = useState<SwarmBoardView | null>(null);
  const boardReqSeqRef = useRef(0);

  const closeBoard = useCallback((): void => {
    setOpenSwarmBoardSession(null);
  }, []);

  const loadBoard = useCallback((): void => {
    const reqSeq = ++boardReqSeqRef.current;
    const reqSession = sessionId;
    const invoke = window.cyberslots?.sessionSwarmBoard;
    if (!invoke) {
      setBoard({ ok: false, reason: 'unreadable', headSeq: 0, posts: [], omitted: 0 });
      setBoardLoading(false);
      return;
    }
    setBoardLoading(true);
    void invoke(reqSession)
      .then((res) => {
        if (boardReqSeqRef.current !== reqSeq) return;
        setBoard(
          isSwarmBoardView(res)
            ? res
            : { ok: false, reason: 'unreadable', headSeq: 0, posts: [], omitted: 0 },
        );
      })
      .catch(() => {
        if (boardReqSeqRef.current === reqSeq) {
          setBoard({ ok: false, reason: 'unreadable', headSeq: 0, posts: [], omitted: 0 });
        }
      })
      .finally(() => {
        if (boardReqSeqRef.current === reqSeq) setBoardLoading(false);
      });
  }, [sessionId]);

  const boardFeedKey =
    snapshot?.status === 'ok' ? `${String(snapshot.headSeq)}:${String(snapshot.postCount)}` : '';

  useEffect(() => {
    if (!boardOpen) {
      boardReqSeqRef.current += 1;
      setBoard(null);
      setBoardLoading(false);
      return;
    }
    loadBoard();
  }, [boardOpen, sessionId, boardFeedKey, loadBoard]);

  const isSwarmActive = running > 0 || (snapshot?.status === 'ok' && !snapshot.swarmDone);
  useEffect(() => {
    if (!boardOpen || !isSwarmActive) return;
    const pollIfVisible = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void refreshSwarm(sessionId);
    };
    const timer = setInterval(pollIfVisible, SWARM_POLL_INTERVAL_MS);
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') pollIfVisible();
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(timer);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [boardOpen, isSwarmActive, sessionId, refreshSwarm]);

  useEffect(() => {
    if (boardOpen && !swarmRailVisible({ snapshot, runningMembers: running })) {
      closeBoard();
    }
  }, [boardOpen, snapshot, running, closeBoard]);

  return (
    <DialogFrame
      open={boardOpen}
      onClose={closeBoard}
      closeOnBackdrop
      ariaLabel={t('swarmBoardTitle')}
      className={`flex max-h-[80vh] ${COLUMN_DIALOG_WIDTH} flex-col rounded-2xl border border-line bg-bg p-4 shadow-2xl`}
    >
      <div className="mb-2.5 flex items-center gap-2">
        <span className="shrink-0 text-accent">
          <Network size={14} />
        </span>
        <Tip content={board?.title || view?.title || t('swarmBoardTitle')} onlyOverflow>
          <span className="min-w-0 truncate text-sm font-semibold text-ink">
            {board?.title || view?.title || t('swarmBoardTitle')}
          </span>
        </Tip>
        <span className="flex-1" />
        <Tip content={t('swarmRefresh')}>
          <button
            type="button"
            onClick={loadBoard}
            aria-label={t('swarmRefresh')}
            className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            {boardLoading ? <BrandSpinner size={12} color="var(--accent)" /> : <RefreshCw size={12} />}
          </button>
        </Tip>
        <button
          type="button"
          onClick={closeBoard}
          aria-label={t('close')}
          className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
        >
          <X size={13} />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain pr-1 scroll-quiet">
        {board === null ? (
          <div className="flex items-center justify-center py-6">
            <BrandSpinner size={16} color="var(--accent)" />
            <span className="sr-only">{t('swarmBoardLoading')}</span>
          </div>
        ) : !board.ok ? (
          <div className="py-6 text-center text-[12px] leading-5 text-ink-faint">
            {t(swarmBoardFailureKey(board.reason))}
          </div>
        ) : board.posts.length === 0 ? (
          <div className="py-6 text-center text-[12px] text-ink-faint">{t('swarmBoardEmpty')}</div>
        ) : (
          <>
            {board.omitted > 0 && (
              <div className="text-[11px] leading-[16px] text-ink-faint">
                {t('swarmBoardOmitted', { n: board.omitted })}
              </div>
            )}
            {board.posts.map((post, idx) => {
              const timeLabel = fmtSwarmTime(post.time);
              return (
                <div
                  key={`${String(post.seq)}-${String(idx)}`}
                  className="rounded-lg border border-line/60 bg-bg-input px-3 py-2.5"
                >
                  <div className="flex flex-wrap items-baseline gap-x-2 text-[11px] leading-[16px] text-ink-faint">
                    <span className="font-mono tabular-nums text-ink-faint">#{post.seq}</span>
                    <span className="font-mono font-medium text-ink-soft">{post.agent}</span>
                    {post.channel && post.channel !== '#general' && (
                      <span className="rounded-md border border-line bg-bg px-1.5 font-mono text-[10px] text-ink-soft">
                        {post.channel}
                      </span>
                    )}
                    {post.kind && (
                      <span className="rounded-md border border-line bg-bg px-1.5 font-mono text-[10px] text-ink-soft">
                        {post.kind}
                      </span>
                    )}
                    <span className="flex-1" />
                    {timeLabel && <span className="font-mono tabular-nums">{timeLabel}</span>}
                  </div>
                  <MdRender
                    text={post.text}
                    sessionId={sessionId}
                    messageId={`swarm-post-${String(post.seq)}`}
                    className="md-body mt-1.5 text-[12.5px] leading-5 text-ink"
                    code={(props) => <MdCode {...props} sessionId={sessionId} />}
                    a={(props) => <MdLink {...props} sessionId={sessionId} />}
                  />
                </div>
              );
            })}
          </>
        )}
      </div>
    </DialogFrame>
  );
}

function SwarmSection({
  title,
  n,
  children,
}: {
  title: string;
  n: number;
  children: ReactNode;
}): JSX.Element {
  return (
    <div className="space-y-0.5">
      <div className="flex items-center gap-2 py-1 text-[12px] font-semibold text-ink-soft">
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <span className="shrink-0 rounded-full bg-bg-active/70 px-2 py-0.5 font-mono text-[10.5px] tabular-nums text-ink-faint">
          {n}
        </span>
      </div>
      {children}
    </div>
  );
}
