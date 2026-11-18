/**
 * SwarmPill —— 输入框上方 rails 行条：Antigravity 原生 Swarm（Live Board）激活或存在记录时浮现。
 *
 * 与桌面 `SwarmRail` 共用 `@shared/swarmRail` 唯一真源（可见性 / Snooze 关闭签名 / 态势汇总 / 成员状态）。
 * 全链路纯只读：刷新快照、展开完整消息板（Markdown 渲染）与下钻成员执行过程（`SubagentTranscriptSheet`）
 * 均不写盘、不推进引擎侧已读水位线、不唤醒冷会话。
 */

import { Fragment, useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Maximize2, Network, RefreshCw, X } from 'lucide-react';

import { stampLabel } from '@shared/dates';
import { TRANSCRIPT_STALL_LIMIT, transcriptPollDelayMs } from '@shared/subagentTranscript';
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
  type SwarmMemberView,
  type SwarmRailSummaryTone,
} from '@shared/swarmRail';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useT } from '../i18n';
import type {
  RemoteSwarmBoardView,
  RemoteSwarmSnapshot,
  WorkflowAgentTranscript,
} from '../rpc/protocol';
import { haptics } from '../services/haptics';
import { useRemoteStore } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';
import { Md } from './MdBody';
import { RailChevron, RailIconSlot, RailRow, RailRowButton } from './RailRow';
import { SessionIdContext } from './sessionScope';
import { Sheet } from './Sheet';
import { SubagentTranscriptSheet } from './SubagentTranscript';
import { SwipeRail } from './SwipeRail';

function SwarmRefreshGlyph({ loading, size }: { loading: boolean; size: number }): JSX.Element {
  if (loading) return <BrandSpinner size={size} color="var(--accent)" />;
  return <RefreshCw size={size} />;
}

const SWARM_POLL_INTERVAL_MS = 3_000;

type SwarmActiveSheet =
  | { kind: 'board' }
  | { kind: 'inspect'; agentId: string; label: string; model?: string };

interface SwarmSheetHostState {
  sessionId: string | null;
  sheet: SwarmActiveSheet | null;
  hostCount: number;
}

let swarmSheetState: SwarmSheetHostState = { sessionId: null, sheet: null, hostCount: 0 };
const swarmSheetListeners = new Set<() => void>();

function emitSwarmSheet(): void {
  for (const listener of swarmSheetListeners) listener();
}

function subscribeSwarmSheet(listener: () => void): () => void {
  swarmSheetListeners.add(listener);
  return () => swarmSheetListeners.delete(listener);
}

function getSwarmSheetSnapshot(): SwarmSheetHostState {
  return swarmSheetState;
}

function setActiveSwarmSheet(sessionId: string | null, sheet: SwarmActiveSheet | null): void {
  swarmSheetState = { ...swarmSheetState, sessionId, sheet };
  emitSwarmSheet();
}

function registerSwarmSheetHost(): () => void {
  swarmSheetState = { ...swarmSheetState, hostCount: swarmSheetState.hostCount + 1 };
  emitSwarmSheet();
  return () => {
    const nextCount = Math.max(0, swarmSheetState.hostCount - 1);
    swarmSheetState = {
      sessionId: nextCount === 0 ? null : swarmSheetState.sessionId,
      sheet: nextCount === 0 ? null : swarmSheetState.sheet,
      hostCount: nextCount,
    };
    emitSwarmSheet();
  };
}

export interface SwarmPillSheetsProps {
  sessionId: string;
  snapshot: RemoteSwarmSnapshot | undefined;
  runningMembers?: number;
  onRefresh?: () => Promise<void>;
  onLoadBoard?: () => Promise<RemoteSwarmBoardView>;
  onLoadTranscript?: (agentId: string) => Promise<WorkflowAgentTranscript>;
  onOpenFileRef?: (path: string) => void;
}

/** `SessionPage` 底层抽屉宿主：把消息板与成员转录 Sheet 提离 `railsVis`，防关闭或清空时硬切卸载。 */
export function SwarmPillSheets(props: SwarmPillSheetsProps): JSX.Element {
  useEffect(() => registerSwarmSheetHost(), []);
  return <SwarmPillSheetHost {...props} />;
}

const SUMMARY_TONE_COLOR: Record<SwarmRailSummaryTone, string> = {
  err: 'var(--err)',
  accent: 'var(--accent)',
  ok: 'var(--ok)',
  warn: 'var(--warn)',
  soft: 'var(--ink-soft)',
  faint: 'var(--ink-faint)',
};

export function useSwarmPillView(
  sessionId: string,
  snapshot: RemoteSwarmSnapshot | undefined,
  runningMembers = 0,
): ReturnType<typeof buildSwarmRailView> {
  const dismissed = useRemoteStore((s) => s.swarmDismissed[sessionId]);
  const view = buildSwarmRailView({ snapshot, runningMembers });
  if (!view) return null;
  if (dismissed === view.signature) return null;
  return view;
}

export function SwarmPill({
  sessionId,
  snapshot,
  runningMembers = 0,
  separator = false,
  onRefresh,
  onLoadBoard,
  onLoadTranscript,
  onOpenFileRef,
}: {
  sessionId: string;
  snapshot: RemoteSwarmSnapshot | undefined;
  runningMembers?: number;
  separator?: boolean;
  onRefresh?: () => Promise<void>;
  onLoadBoard?: () => Promise<RemoteSwarmBoardView>;
  onLoadTranscript?: (agentId: string) => Promise<WorkflowAgentTranscript>;
  onOpenFileRef?: (path: string) => void;
}): JSX.Element | null {
  const t = useT();
  const dismissed = useRemoteStore((s) => s.swarmDismissed[sessionId]);
  const dismiss = useRemoteStore((s) => s.dismissSwarm);
  const showToast = useRemoteStore((s) => s.showToast);

  const [open, setOpen] = useState(false);
  const [dismissingSig, setDismissingSig] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const sheetState = useSyncExternalStore(subscribeSwarmSheet, getSwarmSheetSnapshot);
  const hosted = sheetState.hostCount > 0;
  const sessionSheet = sheetState.sessionId === sessionId ? sheetState.sheet : null;
  const [inlineSheetActive, setInlineSheetActive] = useState(false);

  const dismissTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dismissResolveRef = useRef<((committed: boolean) => void) | null>(null);
  const latestSigRef = useRef<string | null>(null);
  const prevSessionIdRef = useRef(sessionId);

  const cancelPendingDismiss = (committed = false): void => {
    if (dismissTimer.current !== null) {
      clearTimeout(dismissTimer.current);
      dismissTimer.current = null;
    }
    if (dismissResolveRef.current !== null) {
      const resolve = dismissResolveRef.current;
      dismissResolveRef.current = null;
      resolve(committed);
    }
  };

  useEffect(
    () => () => {
      cancelPendingDismiss(false);
      if (swarmSheetState.hostCount === 0 && swarmSheetState.sessionId === sessionId) {
        setActiveSwarmSheet(null, null);
      }
    },
    [sessionId],
  );

  useEffect(() => {
    if (!hosted && sessionSheet !== null) setInlineSheetActive(true);
  }, [hosted, sessionSheet]);

  useEffect(() => {
    const prev = prevSessionIdRef.current;
    prevSessionIdRef.current = sessionId;
    cancelPendingDismiss(false);
    setDismissingSig(null);
    setOpen(false);
    setRefreshing(false);
    setInlineSheetActive(false);
    if (!hosted && prev !== sessionId && swarmSheetState.sessionId === prev) {
      setActiveSwarmSheet(null, null);
    }
  }, [sessionId, hosted]);

  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  useEffect(() => {
    if (open && onRefreshRef.current) {
      void onRefreshRef.current().catch(() => undefined);
    }
  }, [open, sessionId]);

  const view = buildSwarmRailView({ snapshot, runningMembers });
  latestSigRef.current = view?.signature ?? null;

  const isSwarmActive = Boolean(
    view && (view.runningMembers > 0 || (snapshot?.status === 'ok' && !snapshot.swarmDone)),
  );
  useEffect(() => {
    if (!isSwarmActive || !open || !onRefreshRef.current) return;
    const pollIfVisible = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void onRefreshRef.current?.().catch(() => undefined);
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
  }, [isSwarmActive, open, sessionId]);

  const sheetNode =
    !hosted && inlineSheetActive ? (
      <SwarmPillSheetHost
        sessionId={sessionId}
        snapshot={snapshot}
        runningMembers={runningMembers}
        onRefresh={onRefresh}
        onLoadBoard={onLoadBoard}
        onLoadTranscript={onLoadTranscript}
        onOpenFileRef={onOpenFileRef}
      />
    ) : null;

  if (!view) return sheetNode;

  const signature = view.signature;
  const dismissing = dismissingSig !== null && dismissingSig === signature;
  if (dismissed === signature) return sheetNode;

  const degrade = swarmDegradeReason(snapshot);
  const stamp = snapshot?.status === 'ok' ? stampLabel(snapshot.readAt) : null;
  const plan = snapshot?.status === 'ok' ? snapshot.plan : undefined;
  const planTasks = plan && plan.threads.length === 0 && plan.tasks ? Object.entries(plan.tasks) : [];

  const handleDismiss = (): Promise<boolean> => {
    if (dismissing) return Promise.resolve(false);
    cancelPendingDismiss(false);
    setOpen(false);
    setDismissingSig(signature);
    return new Promise<boolean>((resolve) => {
      dismissResolveRef.current = resolve;
      dismissTimer.current = setTimeout(() => {
        dismissTimer.current = null;
        dismissResolveRef.current = null;
        setDismissingSig(null);
        if (latestSigRef.current !== signature) {
          resolve(false);
          return;
        }
        dismiss(sessionId, signature);
        resolve(true);
      }, 210);
    });
  };

  const handleRefresh = (): void => {
    if (!onRefresh || refreshing) return;
    haptics.impact('light');
    setRefreshing(true);
    void onRefresh()
      .catch(() => showToast(t('failed')))
      .finally(() => setRefreshing(false));
  };

  const openBoard = (): void => {
    if (!onLoadBoard) return;
    haptics.impact('light');
    if (!hosted) setInlineSheetActive(true);
    setActiveSwarmSheet(sessionId, { kind: 'board' });
  };

  const openMemberTranscript = (m: SwarmMemberView): void => {
    if (!m.conversationId || !onLoadTranscript) return;
    haptics.impact('light');
    if (!hosted) setInlineSheetActive(true);
    setActiveSwarmSheet(sessionId, {
      kind: 'inspect',
      agentId: m.conversationId,
      label: formatSwarmMemberInspectLabel(m),
      ...(m.model ? { model: m.model } : {}),
    });
  };

  return (
    <>
      <SwipeRail
        onDismiss={handleDismiss}
        onUndoDismiss={() => {
          cancelPendingDismiss(false);
          dismiss(sessionId, '');
          setDismissingSig(null);
        }}
        dismissToastText={t('swarmDismissToast')}
        dismissing={dismissing}
        separator={separator}
        style={{ background: 'transparent' }}
      >
        <div className="flex flex-col" style={{ color: 'var(--ink-faint)' }}>
          <RailRow>
            <RailRowButton
              variant="bare"
              expanded={open}
              onClick={() => {
                haptics.impact('light');
                setOpen((v) => !v);
              }}
            >
              <RailIconSlot style={{ color: 'var(--accent)' }}>
                <Network size={12} />
              </RailIconSlot>
              <span className="shrink-0 font-medium leading-[20px]" style={{ color: 'var(--ink)' }}>
                {t('swarmRailTitle')}
              </span>
              {view.title && (
                <span
                  className="min-w-0 max-w-[38%] truncate rounded-md px-1.5 text-[10.5px] leading-[16px]"
                  style={{ border: '1px solid var(--line)', color: 'var(--ink-soft)' }}
                >
                  {view.title}
                </span>
              )}
              <span className="min-w-0 flex-1" />
              <span data-swarm-rail-summary="1" className="shrink-0 text-[11px] leading-[20px] tabular-nums">
                {view.summary.map((item, idx) => (
                  <Fragment key={item.kind}>
                    {idx > 0 && <span style={{ color: 'var(--ink-faint)' }}> · </span>}
                    <span style={{ color: SUMMARY_TONE_COLOR[item.tone] }}>
                      {formatSwarmSummaryItem(item, t)}
                    </span>
                  </Fragment>
                ))}
              </span>
              <RailChevron expanded={open} />
            </RailRowButton>
          </RailRow>

          <div className={`collapsible ${open ? 'open' : ''}`}>
            <div>
              <div className="px-3 pb-1.5 pl-[38px] text-[11px] leading-5">
                <div className="max-h-[min(46dvh,400px)] overflow-y-auto overscroll-contain no-scrollbar">
                  {degrade ? (
                    <div>{t(swarmDegradeKey(degrade))}</div>
                  ) : !view.hasBoard ? (
                    <div>{t('swarmRailNoBoard')}</div>
                  ) : (
                    <div className="space-y-2">
                      {hasSwarmPlan(plan) && (
                        <SwarmSection title={t('swarmSectionPlan')} n={swarmPlanEntryCount(plan)}>
                          {(plan.goalTitle || plan.goalLine) && (
                            <div className="text-[11px] leading-5" style={{ color: 'var(--ink-soft)' }}>
                              {plan.goalTitle && (
                                <span className="font-medium" style={{ color: 'var(--ink)' }}>
                                  {plan.goalTitle}
                                </span>
                              )}
                              {plan.goalTitle && plan.goalLine && <span> · </span>}
                              {plan.goalLine && <span>{plan.goalLine}</span>}
                            </div>
                          )}
                          {plan.threads.map((th) => (
                            <div key={th.id} className="flex items-baseline gap-1.5">
                              <span className="w-7 shrink-0 font-mono text-[10.5px]">{th.id}</span>
                              <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--ink)' }}>
                                {th.title}
                              </span>
                              {th.tasks.length > 0 && (
                                <span className="shrink-0 font-mono text-[10.5px] tabular-nums">{th.tasks.length}</span>
                              )}
                            </div>
                          ))}
                          {planTasks.map(([taskKey, taskDesc]) => (
                            <div key={taskKey} className="flex items-baseline gap-1.5">
                              <span className="w-7 shrink-0 truncate font-mono text-[10.5px]">{taskKey}</span>
                              <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--ink)' }}>
                                {taskDesc}
                              </span>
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
                            const canInspect = Boolean(m.conversationId) && !isCoord && Boolean(onLoadTranscript);
                            return (
                              <div key={m.name} className="flex items-baseline gap-1.5">
                                <span
                                  className="w-3.5 shrink-0 text-center font-mono text-[10.5px]"
                                  style={{ color: SUMMARY_TONE_COLOR[tone] }}
                                >
                                  {swarmMemberSymbol(displayState)}
                                </span>
                                <span
                                  className="min-w-0 max-w-[120px] shrink-0 truncate font-mono text-[11px]"
                                  style={{ color: 'var(--ink)' }}
                                >
                                  {m.name}
                                </span>
                                {roleText ? (
                                  <span className="min-w-0 flex-1 truncate text-[10.5px]">{roleText}</span>
                                ) : (
                                  <span className="min-w-0 flex-1" />
                                )}
                                <span
                                  className="shrink-0 text-[10.5px]"
                                  style={{ color: SUMMARY_TONE_COLOR[tone] }}
                                >
                                  {t(swarmMemberStateKey(displayState))}
                                </span>
                                {canInspect ? (
                                  <button
                                    type="button"
                                    onClick={() => openMemberTranscript(m)}
                                    aria-label={t('swarmInspectMember')}
                                    data-swarm-inspect={m.name}
                                    className="flex h-6 w-6 shrink-0 self-center items-center justify-center rounded-full active:opacity-60"
                                    style={{ color: 'var(--ink-faint)' }}
                                  >
                                    <Maximize2 size={11} />
                                  </button>
                                ) : (
                                  <span className="h-6 w-6 shrink-0 self-center" aria-hidden />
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
                                className="flex w-full items-baseline gap-1.5 text-left active:opacity-60"
                              >
                                <span className="w-6 shrink-0 font-mono text-[10px] tabular-nums">#{post.seq}</span>
                                <span
                                  className="max-w-[78px] shrink-0 truncate font-mono text-[10.5px]"
                                  style={{ color: 'var(--ink-soft)' }}
                                >
                                  {post.agent}
                                </span>
                                <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--ink)' }}>
                                  {preview}
                                </span>
                                {timeLabel && (
                                  <span className="shrink-0 font-mono text-[10px] tabular-nums">{timeLabel}</span>
                                )}
                              </button>
                            );
                          })}
                        </SwarmSection>
                      )}
                    </div>
                  )}
                </div>

                <div
                  className="mt-1.5 flex items-center gap-1 border-t pt-1.5 text-[10.5px]"
                  style={{ borderColor: 'color-mix(in srgb, var(--line) 35%, transparent)', color: 'var(--ink-faint)' }}
                >
                  {stamp !== null && <span className="shrink-0">{t('swarmSyncedAt', { time: stamp })}</span>}
                  {onRefresh && (
                    <button
                      type="button"
                      aria-label={t('swarmRefresh')}
                      onClick={handleRefresh}
                      className="grid h-6 w-6 shrink-0 place-items-center rounded-full active:opacity-60"
                      style={{ color: 'var(--ink-faint)' }}
                    >
                      <SwarmRefreshGlyph loading={refreshing} size={11} />
                    </button>
                  )}
                  <span className="flex-1" />
                  {onLoadBoard && view.hasBoard && (
                    <button
                      type="button"
                      onClick={openBoard}
                      data-swarm-open-board="1"
                      className="rounded-full px-2.5 py-1 text-[11.5px] font-medium active:opacity-60"
                      style={{ color: 'var(--ink-soft)' }}
                    >
                      {t('swarmOpenBoard')}
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      </SwipeRail>
      {sheetNode}
    </>
  );
}

function SwarmPillSheetHost({
  sessionId,
  snapshot,
  runningMembers = 0,
  onRefresh,
  onLoadBoard,
  onLoadTranscript,
  onOpenFileRef,
}: SwarmPillSheetsProps): JSX.Element {
  const t = useT();
  const sheetState = useSyncExternalStore(subscribeSwarmSheet, getSwarmSheetSnapshot);
  const activeSheet = sheetState.sessionId === sessionId ? sheetState.sheet : null;
  const boardOpen = activeSheet?.kind === 'board';
  const inspectTarget = activeSheet?.kind === 'inspect' ? activeSheet : null;

  const [boardLoading, setBoardLoading] = useState(false);
  const [board, setBoard] = useState<RemoteSwarmBoardView | null>(null);
  const [transcriptData, setTranscriptData] = useState<WorkflowAgentTranscript | null>(null);

  const boardReqSeqRef = useRef(0);
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const onLoadBoardRef = useRef(onLoadBoard);
  onLoadBoardRef.current = onLoadBoard;
  const onLoadTranscriptRef = useRef(onLoadTranscript);
  onLoadTranscriptRef.current = onLoadTranscript;

  const closeSheet = useCallback((): void => {
    setActiveSwarmSheet(null, null);
  }, []);

  useEffect(
    () => () => {
      if (swarmSheetState.sessionId === sessionId) setActiveSwarmSheet(null, null);
    },
    [sessionId],
  );

  useBackIntercept(boardOpen, closeSheet, { modal: 'swarm-board' });

  const loadBoard = useCallback((): void => {
    const loader = onLoadBoardRef.current;
    if (!loader) return;
    const reqSeq = ++boardReqSeqRef.current;
    setBoardLoading(true);
    void loader()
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
  }, []);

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

  const isSwarmActive = runningMembers > 0 || (snapshot?.status === 'ok' && !snapshot.swarmDone);
  useEffect(() => {
    if (activeSheet === null || !isSwarmActive || !onRefreshRef.current) return;
    const pollIfVisible = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void onRefreshRef.current?.().catch(() => undefined);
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
  }, [activeSheet, isSwarmActive, sessionId]);

  const inspectAgentId = inspectTarget?.agentId;
  useEffect(() => {
    if (activeSheet === null) return;
    const visible = swarmRailVisible({ snapshot, runningMembers });
    const missingMember =
      inspectAgentId !== undefined &&
      snapshot?.status === 'ok' &&
      !snapshot.members?.some((m) => m.conversationId === inspectAgentId);
    if (!visible || missingMember) closeSheet();
  }, [activeSheet, snapshot, runningMembers, inspectAgentId, closeSheet]);

  const inspectedMember = snapshot?.members?.find((m) => m.conversationId === inspectAgentId);
  const memberLive = inspectedMember?.state === 'working';
  const memberLiveRef = useRef(memberLive);
  memberLiveRef.current = memberLive;
  const lastInspectKeyRef = useRef('');
  const inspectKey = inspectAgentId ? `${sessionId}|${inspectAgentId}` : '';

  useEffect(() => {
    if (!inspectAgentId || !onLoadTranscriptRef.current) {
      lastInspectKeyRef.current = '';
      setTranscriptData(null);
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastAdvance: number | undefined;
    let stall = 0;
    if (lastInspectKeyRef.current !== inspectKey) {
      lastInspectKeyRef.current = inspectKey;
      setTranscriptData(null);
    }
    const pull = async (): Promise<void> => {
      const loader = onLoadTranscriptRef.current;
      if (!loader) return;
      let failed = false;
      let advanced = false;
      try {
        const res = await loader(inspectAgentId);
        if (!cancelled) {
          setTranscriptData(res);
          const fp = res.nextByte ?? res.entries.at(-1)?.seq;
          advanced = fp !== undefined && fp !== lastAdvance;
          lastAdvance = fp;
        }
      } catch {
        failed = true;
        if (!cancelled) setTranscriptData({ entries: [], unavailable: true });
      } finally {
        if (!cancelled && !failed && memberLiveRef.current) {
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
  }, [sessionId, inspectAgentId, inspectKey, memberLive]);

  const viewTitle = snapshot?.status === 'ok' ? snapshot.title : undefined;
  const transcriptNotice = transcriptData?.missing
    ? t('workflowProcessMissing')
    : transcriptData?.unavailable
      ? t('workflowProcessUnavailable')
      : transcriptData?.tooLarge
        ? t('workflowProcessTooLarge')
        : undefined;

  return (
    <SessionIdContext.Provider value={sessionId}>
      <Sheet
        open={boardOpen}
        onClose={closeSheet}
        dock
        portal
        dismissable={false}
        cardClassName="flex flex-col"
      >
        <div
          className="flex shrink-0 items-center justify-between gap-2 px-4 py-3 select-none z-10 rounded-t-sheet"
          style={{
            background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
            backdropFilter: 'blur(20px)',
            WebkitBackdropFilter: 'blur(20px)',
          }}
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className="shrink-0" style={{ color: 'var(--accent)' }}>
              <Network size={14} />
            </span>
            <span className="min-w-0 truncate text-[15px] font-semibold" style={{ color: 'var(--ink)' }}>
              {board?.title || viewTitle || t('swarmBoardTitle')}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {onLoadBoard && (
              <button
                type="button"
                onClick={loadBoard}
                aria-label={t('swarmRefresh')}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-95 active:bg-bg-hover active:text-ink"
              >
                <SwarmRefreshGlyph loading={boardLoading} size={14} />
              </button>
            )}
            <button
              type="button"
              onClick={closeSheet}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-95 active:bg-bg-hover active:text-ink"
              aria-label={t('close')}
            >
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain px-4 pb-4 no-scrollbar">
          {board === null ? (
            <div className="flex items-center justify-center py-8">
              <BrandSpinner size={16} color="var(--accent)" />
              <span className="sr-only">{t('swarmBoardLoading')}</span>
            </div>
          ) : !board.ok ? (
            <div className="py-8 text-center text-[12.5px] leading-5" style={{ color: 'var(--ink-faint)' }}>
              {t(swarmBoardFailureKey(board.reason))}
            </div>
          ) : board.posts.length === 0 ? (
            <div className="py-8 text-center text-[12.5px]" style={{ color: 'var(--ink-faint)' }}>
              {t('swarmBoardEmpty')}
            </div>
          ) : (
            <>
              {board.omitted > 0 && (
                <div className="pt-1 text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>
                  {t('swarmBoardOmitted', { n: board.omitted })}
                </div>
              )}
              {board.posts.map((post, idx) => {
                const timeLabel = fmtSwarmTime(post.time);
                return (
                  <div
                    key={`${String(post.seq)}-${String(idx)}`}
                    className="rounded-xl px-3 py-2.5"
                    style={{ background: 'var(--bg-panel)' }}
                  >
                    <div
                      className="flex flex-wrap items-baseline gap-x-1.5 text-[11px]"
                      style={{ color: 'var(--ink-faint)' }}
                    >
                      <span className="font-mono tabular-nums">#{post.seq}</span>
                      <span className="font-mono font-medium" style={{ color: 'var(--ink-soft)' }}>
                        {post.agent}
                      </span>
                      {post.channel && post.channel !== '#general' && (
                        <span
                          className="rounded-md px-1.5 font-mono text-[10px]"
                          style={{ border: '1px solid var(--line)', color: 'var(--ink-soft)' }}
                        >
                          {post.channel}
                        </span>
                      )}
                      {post.kind && (
                        <span
                          className="rounded-md px-1.5 font-mono text-[10px]"
                          style={{ border: '1px solid var(--line)', color: 'var(--ink-soft)' }}
                        >
                          {post.kind}
                        </span>
                      )}
                      <span className="flex-1" />
                      {timeLabel && <span className="font-mono tabular-nums">{timeLabel}</span>}
                    </div>
                    <div className="mt-1.5" style={{ color: 'var(--ink)' }}>
                      <Md text={post.text} onOpenFileRef={onOpenFileRef} />
                    </div>
                  </div>
                );
              })}
            </>
          )}
        </div>
      </Sheet>

      <SubagentTranscriptSheet
        open={inspectTarget !== null}
        title={inspectTarget?.label ?? ''}
        name={inspectedMember?.model ?? inspectTarget?.model}
        entries={transcriptData?.entries ?? []}
        closed={!memberLive}
        taskPrompt={transcriptData?.taskPrompt}
        taskId={inspectTarget?.agentId}
        notice={transcriptNotice}
        onClose={closeSheet}
      />
    </SessionIdContext.Provider>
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
      <div className="flex items-center gap-1.5 py-0.5 text-[11px] font-semibold" style={{ color: 'var(--ink-soft)' }}>
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <span
          className="shrink-0 rounded-full px-1.5 font-mono text-[10px] tabular-nums"
          style={{ background: 'var(--bg-active)', color: 'var(--ink-faint)' }}
        >
          {n}
        </span>
      </div>
      {children}
    </div>
  );
}

export default SwarmPill;
