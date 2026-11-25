import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ChevronDown, CornerDownRight, Paperclip, Pencil, RotateCw, X, Zap } from 'lucide-react';
import type { RacePendingSteer, RacePendingSteerReturnReason } from '@shared/race';
import type { SteerCancelResult } from '@shared/types';
import { fmtElapsed } from '@shared/format';
import { useT } from '../../i18n';
import { showToast } from '../../store/toastStore';
import { BrandSpinner } from '../brand';
import { CollapsibleGroup } from '../CollapsibleGroup';
import { Tip } from '../Tip';
import type { MsgKey } from '../../i18n';

export interface SendingSteerItem {
  id: string;
  text: string;
  attachmentCount: number;
  createdAt: number;
}

export interface RaceSteerRailProps {
  /** 主进程投影的待读取 / 本轮后追加 / 已退回指令。 */
  pendingSteers?: RacePendingSteer[];
  /** 本地尚在等待 raceSendSteering IPC 受理的发送中项（防重复按 id 去重）。 */
  sendingSteers?: readonly SendingSteerItem[];
  /** 是否处于无外框 Borderless 泳道内（例如 AuditCard 内部）。 */
  borderless?: boolean;
  /** 撤回一条待读取或待追加指令（仅当 cancellable=true 时调用）。 */
  onCancel?: (steerId: string) => Promise<SteerCancelResult | void> | void;
  /** 将一条 `queued_after_turn` 指令提速为立即打断当前步并执行。 */
  onPromote?: (steerId: string) => Promise<void> | void;
  /** 重发一条已退回指令。 */
  onResend?: (item: RacePendingSteer) => Promise<void> | void;
  /** 编辑一条已退回指令（回填草稿与附件）。 */
  onEdit?: (item: RacePendingSteer) => void;
  /** 移除一条已退回指令。 */
  onDismiss?: (steerId: string) => Promise<unknown> | void;
}

const RETURN_REASON_KEY: Record<RacePendingSteerReturnReason, MsgKey> = {
  'stage-changed': 'raceSteerReturnStageEnded',
  halted: 'raceSteerReturnInterrupted',
  engine: 'raceSteerReturnEngineRejected',
  user: 'raceSteerReturnCancelled',
};

/**
 * 泳道底部紧凑介入队列条（紧贴底部介入坞上方）：
 * - 单条直接呈现轻量胶囊，避免三层嵌套头；≥2 条展示精简单行折叠汇总头
 * - 清晰区分三态：accepted（原生等待读取）/ queued_after_turn（编排器托管本轮后追加）/ returned（退回）
 * - 引擎不支持撤回时直接隐藏撤回按钮，不留灰色假按钮占位
 */
export default function RaceSteerRail({
  pendingSteers,
  sendingSteers,
  borderless = false,
  onCancel,
  onPromote,
  onResend,
  onEdit,
  onDismiss,
}: RaceSteerRailProps): JSX.Element | null {
  const t = useT();
  const [expanded, setExpanded] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const [cancellingIds, setCancellingIds] = useState<Record<string, boolean>>({});
  const [promotingIds, setPromotingIds] = useState<Record<string, boolean>>({});
  const [resendingIds, setResendingIds] = useState<Record<string, boolean>>({});
  const [dismissingIds, setDismissingIds] = useState<Record<string, boolean>>({});
  const [consumedHints, setConsumedHints] = useState<Record<string, boolean>>({});
  const elapsedAnchorRef = useRef<Map<string, { elapsedMs: number; at: number }>>(new Map());

  const persisted = pendingSteers ?? [];
  const persistedIds = useMemo(() => new Set(persisted.map((s) => s.id)), [persisted]);
  const inFlightSending = useMemo(
    () => (sendingSteers ?? []).filter((s) => !persistedIds.has(s.id)),
    [sendingSteers, persistedIds],
  );

  const acceptedCount = persisted.filter((s) => s.status === 'accepted').length + inFlightSending.length;
  const queuedCount = persisted.filter((s) => s.status === 'queued_after_turn').length;
  const returnedCount = persisted.filter((s) => s.status === 'returned').length;
  const totalCount = acceptedCount + queuedCount + returnedCount;

  // 新出现退回指令时自动展开，避免用户在折叠态漏看未送达提示
  const prevReturnedRef = useRef(returnedCount);
  useEffect(() => {
    if (returnedCount > prevReturnedRef.current) setExpanded(true);
    prevReturnedRef.current = returnedCount;
  }, [returnedCount]);

  useEffect(() => {
    for (const key of elapsedAnchorRef.current.keys()) {
      if (!persistedIds.has(key)) elapsedAnchorRef.current.delete(key);
    }
    setConsumedHints((prev) => {
      const next: Record<string, boolean> = {};
      let changed = false;
      for (const [id, val] of Object.entries(prev)) {
        if (val && persistedIds.has(id)) next[id] = true;
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [persistedIds]);

  const hasTicking = acceptedCount + queuedCount > 0;
  useEffect(() => {
    if (!hasTicking) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasTicking]);

  if (totalCount === 0) return null;

  const resolveActiveElapsedMs = (item: RacePendingSteer): number => {
    if (typeof item.elapsedMs === 'number') {
      const prev = elapsedAnchorRef.current.get(item.id);
      if (!prev || prev.elapsedMs !== item.elapsedMs) {
        elapsedAnchorRef.current.set(item.id, { elapsedMs: item.elapsedMs, at: Date.now() });
        return Math.max(0, item.elapsedMs);
      }
      return Math.max(0, prev.elapsedMs + Math.max(0, now - prev.at));
    }
    return Math.max(0, now - item.createdAt);
  };

  const handleCancel = async (steerId: string): Promise<void> => {
    if (!onCancel || cancellingIds[steerId]) return;
    setCancellingIds((prev) => ({ ...prev, [steerId]: true }));
    try {
      const res = await onCancel(steerId);
      if (res === 'consumed') {
        setConsumedHints((prev) => ({ ...prev, [steerId]: true }));
      } else if (res === 'unsupported' || res === 'unknown') {
        showToast({ message: t('raceSteerCancelFailed'), kind: 'error' });
      }
    } catch {
      showToast({ message: t('raceSteerCancelFailed'), kind: 'error' });
    } finally {
      setCancellingIds((prev) => {
        const next = { ...prev };
        delete next[steerId];
        return next;
      });
    }
  };

  const handlePromote = async (steerId: string): Promise<void> => {
    if (!onPromote || promotingIds[steerId]) return;
    setPromotingIds((prev) => ({ ...prev, [steerId]: true }));
    try {
      await onPromote(steerId);
    } finally {
      setPromotingIds((prev) => {
        const next = { ...prev };
        delete next[steerId];
        return next;
      });
    }
  };

  const handleResend = async (item: RacePendingSteer): Promise<void> => {
    if (!onResend || resendingIds[item.id]) return;
    setResendingIds((prev) => ({ ...prev, [item.id]: true }));
    try {
      await onResend(item);
    } finally {
      setResendingIds((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
    }
  };

  const handleDismiss = async (steerId: string): Promise<void> => {
    if (!onDismiss || dismissingIds[steerId]) return;
    setDismissingIds((prev) => ({ ...prev, [steerId]: true }));
    try {
      await onDismiss(steerId);
    } finally {
      setDismissingIds((prev) => {
        const next = { ...prev };
        delete next[steerId];
        return next;
      });
    }
  };

  const showHeader = totalCount >= 2;
  const rows = (
    <div className="space-y-1.5 px-2.5 py-2">
      {persisted.map((item) => {
        const isReturned = item.status === 'returned';
        const isQueued = item.status === 'queued_after_turn';
        const isInterrupting = isQueued && item.mode === 'interrupt';
        const isCancelling = Boolean(cancellingIds[item.id]);
        const isPromoting = Boolean(promotingIds[item.id]);
        const isResending = Boolean(resendingIds[item.id]);
        const isDismissing = Boolean(dismissingIds[item.id]);
        const reasonText = item.returnReason
          ? t(RETURN_REASON_KEY[item.returnReason])
          : t('raceSteerReturnUnknown');
        const preview = item.text.trim() ? item.text : t('raceSteerEmptyText');

        const cardTone = isReturned
          ? 'border-warn/30 border-l-2 border-l-warn bg-warn/[0.07]'
          : isInterrupting
            ? 'border-warn/30 border-l-2 border-l-warn bg-warn/[0.05]'
            : isQueued
              ? 'border-accent/25 border-l-2 border-l-accent/80 bg-accent/[0.04]'
              : 'border-line/80 bg-bg-panel/80';

        return (
          <div
            key={item.id}
            data-race-steer-item={item.id}
            data-race-steer-status={item.status}
            className={`rounded-lg border px-2.5 py-1.5 transition ${cardTone}`}
          >
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="line-clamp-2 break-words text-[12px] leading-normal text-ink">{preview}</span>
                  {item.attachmentCount > 0 && (
                    <span className="inline-flex shrink-0 items-center gap-0.5 rounded-md bg-bg-input px-1.5 py-0.5 text-[10px] text-ink-soft">
                      <Paperclip size={10} />
                      {t('raceSteerAttachmentsCount', { n: item.attachmentCount })}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    {isReturned ? (
                      <>
                        <AlertTriangle size={11} className="shrink-0 text-warn" />
                        <span className="font-medium text-warn">
                          {t('raceSteerReturnedLabel')} · {reasonText}
                        </span>
                      </>
                    ) : isInterrupting ? (
                      <>
                        <BrandSpinner size={10} color="var(--warn)" />
                        <span className="font-medium text-warn">{t('raceSteerInterruptingLabel')}</span>
                      </>
                    ) : isQueued ? (
                      <>
                        <span className="inline-flex items-center gap-1 rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
                          <CornerDownRight size={10} />
                          {t('raceSteerQueuedLabel')}
                        </span>
                        <span className="tabular-nums text-ink-faint">
                          {fmtElapsed(resolveActiveElapsedMs(item))}
                        </span>
                      </>
                    ) : (
                      <>
                        <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-accent" />
                        <span className="text-ink-soft">{t('raceSteerAcceptedLabel')}</span>
                        <span className="tabular-nums text-ink-faint">
                          {fmtElapsed(resolveActiveElapsedMs(item))}
                        </span>
                        {!item.confirmable && (
                          <Tip content={t('raceSteerAcceptedNonConfirmableTip')}>
                            <span className="cursor-help rounded bg-bg-input px-1 py-0.5 text-[10px] text-ink-faint">
                              ⓘ
                            </span>
                          </Tip>
                        )}
                      </>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {isReturned ? (
                      <>
                        {onResend && (
                          <Tip content={t('raceSteerResendAction')}>
                            <button
                              type="button"
                              disabled={isResending || isDismissing}
                              onClick={() => void handleResend(item)}
                              aria-label={t('raceSteerResendAction')}
                              className="inline-flex items-center gap-1 rounded-md border border-warn/40 bg-bg-panel px-1.5 py-0.5 text-[10.5px] font-medium text-ink transition hover:border-accent hover:text-accent disabled:opacity-50"
                            >
                              {isResending ? <BrandSpinner size={10} color="var(--accent)" /> : <RotateCw size={10} />}
                              <span>{t('raceSteerResendAction')}</span>
                            </button>
                          </Tip>
                        )}
                        {onEdit && (
                          <Tip content={t('raceSteerEditAction')}>
                            <button
                              type="button"
                              disabled={isResending || isDismissing}
                              onClick={() => onEdit(item)}
                              aria-label={t('raceSteerEditAction')}
                              className="inline-flex items-center gap-1 rounded-md border border-line bg-bg-panel px-1.5 py-0.5 text-[10.5px] text-ink-soft transition hover:border-accent hover:text-accent disabled:opacity-50"
                            >
                              <Pencil size={10} />
                              <span>{t('raceSteerEditAction')}</span>
                            </button>
                          </Tip>
                        )}
                        {onDismiss && (
                          <Tip content={t('raceSteerDismissAction')}>
                            <button
                              type="button"
                              disabled={isResending || isDismissing}
                              onClick={() => void handleDismiss(item.id)}
                              aria-label={t('raceSteerDismissAction')}
                              className="inline-flex items-center justify-center rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:opacity-50"
                            >
                              <X size={11} />
                            </button>
                          </Tip>
                        )}
                      </>
                    ) : (
                      <>
                        {isQueued && !isInterrupting && onPromote && (
                          <Tip content={t('raceSteerPromoteTip')}>
                            <button
                              type="button"
                              disabled={isPromoting || isCancelling}
                              onClick={() => void handlePromote(item.id)}
                              aria-label={t('raceSteerPromoteAction')}
                              className="inline-flex items-center gap-1 rounded-md border border-warn/40 bg-warn/10 px-1.5 py-0.5 text-[10.5px] font-medium text-warn transition hover:bg-warn/20 disabled:opacity-50"
                            >
                              {isPromoting ? <BrandSpinner size={10} color="var(--warn)" /> : <Zap size={10} />}
                              <span>{isPromoting ? t('raceSteerPromoting') : t('raceSteerPromoteAction')}</span>
                            </button>
                          </Tip>
                        )}
                        {item.cancellable && onCancel && !isInterrupting && (
                          <Tip content={isCancelling ? t('raceSteerCancelling') : t('raceSteerCancelAction')}>
                            <button
                              type="button"
                              disabled={isCancelling || isPromoting}
                              onClick={() => void handleCancel(item.id)}
                              aria-label={t('raceSteerCancelAction')}
                              className="inline-flex items-center gap-1 rounded-md border border-line bg-bg-panel px-1.5 py-0.5 text-[10.5px] text-ink-soft transition hover:border-err hover:text-err disabled:opacity-50"
                            >
                              {isCancelling ? <BrandSpinner size={10} color="var(--accent)" /> : <X size={10} />}
                              <span>{isCancelling ? t('raceSteerCancelling') : t('raceSteerCancelAction')}</span>
                            </button>
                          </Tip>
                        )}
                      </>
                    )}
                  </div>
                </div>
                {!isReturned && consumedHints[item.id] && (
                  <div className="text-[10.5px] text-ink-faint">{t('raceSteerConsumedHint')}</div>
                )}
              </div>
            </div>
          </div>
        );
      })}
      {inFlightSending.map((item) => (
        <div
          key={item.id}
          data-race-steer-item={item.id}
          data-race-steer-status="sending"
          className="rounded-lg border border-line/70 bg-bg-panel/70 px-2.5 py-1.5"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="line-clamp-2 break-words text-[12px] text-ink">
              {item.text.trim() ? item.text : t('raceSteerEmptyText')}
            </span>
            {item.attachmentCount > 0 && (
              <span className="inline-flex shrink-0 items-center gap-0.5 rounded-md bg-bg-input px-1.5 py-0.5 text-[10px] text-ink-soft">
                <Paperclip size={10} />
                {t('raceSteerAttachmentsCount', { n: item.attachmentCount })}
              </span>
            )}
          </div>
          <div className="mt-1 flex items-center gap-1.5 text-[11px] text-ink-soft">
            <BrandSpinner size={10} color="var(--accent)" />
            <span>{t('raceSteerSendingLabel')}</span>
            <span className="tabular-nums text-ink-faint">{fmtElapsed(Math.max(0, now - item.createdAt))}</span>
          </div>
        </div>
      ))}
    </div>
  );

  return (
    <div
      data-race-steer-rail=""
      className={
        borderless
          ? 'mt-2 shrink-0 rounded-xl border border-line/80 bg-bg-surface/50'
          : 'shrink-0 border-t border-line/80 bg-bg-surface/50'
      }
    >
      {showHeader ? (
        <>
          <button
            type="button"
            aria-label={expanded ? t('raceSteerCollapse') : t('raceSteerExpand')}
            onClick={() => setExpanded((v) => !v)}
            className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-[11px] transition hover:bg-bg-hover/50"
          >
            <span className="font-medium text-ink-soft">{t('raceSteerRailTitle')}</span>
            <span className="flex items-center gap-1">
              {acceptedCount > 0 && (
                <span className="rounded-md bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
                  {t('raceSteerWaitingCount', { n: acceptedCount })}
                </span>
              )}
              {queuedCount > 0 && (
                <span className="rounded-md bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
                  {t('raceSteerQueuedCount', { n: queuedCount })}
                </span>
              )}
              {returnedCount > 0 && (
                <span className="rounded-md bg-warn/15 px-1.5 py-0.5 text-[10px] font-medium text-warn">
                  {t('raceSteerReturnedCount', { n: returnedCount })}
                </span>
              )}
            </span>
            <ChevronDown
              size={12}
              className={`ml-auto shrink-0 text-ink-faint transition-transform duration-200 ${expanded ? 'rotate-180' : ''}`}
            />
          </button>
          <CollapsibleGroup expanded={expanded}>
            <div className="border-t border-line/50">{rows}</div>
          </CollapsibleGroup>
        </>
      ) : (
        rows
      )}
    </div>
  );
}
