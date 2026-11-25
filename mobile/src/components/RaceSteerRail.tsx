import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CornerDownRight, MessageCircle, Paperclip, Pencil, RotateCw, X, Zap } from 'lucide-react';
import type { RacePendingSteer, RacePendingSteerReturnReason } from '@shared/race';
import type { SteerCancelResult } from '@shared/types';
import { fmtElapsed } from '@shared/format';
import { useT } from '../i18n';
import type { MobileMsgKey } from '../i18n/types';
import { useRemoteStore } from '../store/remoteStore';
import { haptics } from '../services/haptics';
import { BrandSpinner } from './BrandSpinner';
import { RAIL_KIND_CHIP, RAIL_PRESS, RailHeaderRow, RailShell } from './RailRow';

export interface MobileSendingSteerItem {
  id: string;
  text: string;
  attachmentCount: number;
  createdAt: number;
}

export interface RaceSteerRailProps {
  pendingSteers?: RacePendingSteer[];
  sendingSteers?: readonly MobileSendingSteerItem[];
  onCancel?: (steerId: string) => Promise<SteerCancelResult | void> | void;
  onPromote?: (steerId: string) => Promise<void> | void;
  onResend?: (item: RacePendingSteer) => Promise<void> | void;
  onEdit?: (item: RacePendingSteer) => void;
  onDismiss?: (steerId: string) => Promise<unknown> | void;
}

const RETURN_REASON_KEY: Record<RacePendingSteerReturnReason, MobileMsgKey> = {
  'stage-changed': 'raceSteerReturnStageEnded',
  halted: 'raceSteerReturnInterrupted',
  engine: 'raceSteerReturnEngineRejected',
  user: 'raceSteerReturnCancelled',
};

/**
 * 移动端赛马泳道底部紧凑介入队列条（与桌面 RaceSteerRail 同构）：
 * - 单条直接呈现轻量胶囊；≥2 条展示可折叠单行汇总头
 * - 区分三态：accepted / queued_after_turn（支持「立即打断执行」与撤回） / returned
 * - 不支持撤回时隐藏撤回占位；BrandSpinner 只放状态文字旁，按压一律走 RAIL_PRESS
 */
export default function RaceSteerRail({
  pendingSteers,
  sendingSteers,
  onCancel,
  onPromote,
  onResend,
  onEdit,
  onDismiss,
}: RaceSteerRailProps): JSX.Element | null {
  const t = useT();
  const showToast = useRemoteStore((s) => s.showToast);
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
    haptics.impact('light');
    setCancellingIds((prev) => ({ ...prev, [steerId]: true }));
    try {
      const res = await onCancel(steerId);
      if (res === 'consumed') {
        setConsumedHints((prev) => ({ ...prev, [steerId]: true }));
      } else if (res === 'unsupported' || res === 'unknown') {
        showToast(t('raceSteerCancelFailed'));
      }
    } catch {
      showToast(t('raceSteerCancelFailed'));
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
    haptics.impact('medium');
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
    haptics.impact('light');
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
    haptics.impact('light');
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

  const badges = (
    <span className="flex shrink-0 items-center gap-1">
      {acceptedCount > 0 && (
        <span
          className={RAIL_KIND_CHIP}
          style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
        >
          {t('raceSteerWaitingCount', { n: acceptedCount })}
        </span>
      )}
      {queuedCount > 0 && (
        <span
          className={RAIL_KIND_CHIP}
          style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
        >
          {t('raceSteerQueuedCount', { n: queuedCount })}
        </span>
      )}
      {returnedCount > 0 && (
        <span
          className={RAIL_KIND_CHIP}
          style={{
            background: 'color-mix(in srgb, var(--warn) 16%, transparent)',
            color: 'var(--warn)',
          }}
        >
          {t('raceSteerReturnedCount', { n: returnedCount })}
        </span>
      )}
    </span>
  );

  const cards = (
    <div className="max-h-44 space-y-1.5 overflow-y-auto px-3 py-2">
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

        const cardStyle = isReturned
          ? {
              borderColor: 'color-mix(in srgb, var(--warn) 35%, transparent)',
              borderLeftWidth: 2,
              borderLeftColor: 'var(--warn)',
              background: 'color-mix(in srgb, var(--warn) 8%, transparent)',
            }
          : isInterrupting
            ? {
                borderColor: 'color-mix(in srgb, var(--warn) 35%, transparent)',
                borderLeftWidth: 2,
                borderLeftColor: 'var(--warn)',
                background: 'color-mix(in srgb, var(--warn) 6%, transparent)',
              }
            : isQueued
              ? {
                  borderColor: 'color-mix(in srgb, var(--accent) 28%, transparent)',
                  borderLeftWidth: 2,
                  borderLeftColor: 'var(--accent)',
                  background: 'color-mix(in srgb, var(--accent) 5%, transparent)',
                }
              : {
                  borderColor: 'color-mix(in srgb, var(--line) 75%, transparent)',
                  background: 'var(--bg-panel)',
                };

        return (
          <div
            key={item.id}
            data-race-steer-item={item.id}
            data-race-steer-status={item.status}
            className="rounded-xl border px-2.5 py-2"
            style={cardStyle}
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="line-clamp-2 break-words text-[12px] leading-normal" style={{ color: 'var(--ink)' }}>
                {preview}
              </span>
              {item.attachmentCount > 0 && (
                <span
                  className="inline-flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10px]"
                  style={{ background: 'var(--bg-input)', color: 'var(--ink-soft)' }}
                >
                  <Paperclip size={10} />
                  {t('raceSteerAttachmentsCount', { n: item.attachmentCount })}
                </span>
              )}
            </div>
            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                {isReturned ? (
                  <>
                    <AlertTriangle size={11} className="shrink-0" style={{ color: 'var(--warn)' }} />
                    <span className="font-medium" style={{ color: 'var(--warn)' }}>
                      {t('raceSteerReturnedLabel')} · {reasonText}
                    </span>
                  </>
                ) : isInterrupting ? (
                  <>
                    <BrandSpinner size={10} color="var(--warn)" />
                    <span className="font-medium" style={{ color: 'var(--warn)' }}>
                      {t('raceSteerInterruptingLabel')}
                    </span>
                  </>
                ) : isQueued ? (
                  <>
                    <span
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium"
                      style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                    >
                      <CornerDownRight size={10} />
                      {t('raceSteerQueuedLabel')}
                    </span>
                    <span className="tabular-nums" style={{ color: 'var(--ink-faint)' }}>
                      {fmtElapsed(resolveActiveElapsedMs(item))}
                    </span>
                  </>
                ) : (
                  <>
                    <span
                      className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full"
                      style={{ background: 'var(--accent)' }}
                    />
                    <span style={{ color: 'var(--ink-soft)' }}>{t('raceSteerAcceptedLabel')}</span>
                    <span className="tabular-nums" style={{ color: 'var(--ink-faint)' }}>
                      {fmtElapsed(resolveActiveElapsedMs(item))}
                    </span>
                  </>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {isReturned ? (
                  <>
                    {onResend && (
                      <button
                        type="button"
                        disabled={isResending || isDismissing}
                        onClick={() => void handleResend(item)}
                        aria-label={t('raceSteerResendAction')}
                        className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[10.5px] font-medium ${RAIL_PRESS} disabled:opacity-50`}
                        style={{
                          borderColor: 'color-mix(in srgb, var(--warn) 45%, transparent)',
                          background: 'var(--bg-panel)',
                          color: 'var(--ink)',
                        }}
                      >
                        {isResending ? <BrandSpinner size={10} color="var(--accent)" /> : <RotateCw size={10} />}
                        <span>{t('raceSteerResendAction')}</span>
                      </button>
                    )}
                    {onEdit && (
                      <button
                        type="button"
                        disabled={isResending || isDismissing}
                        onClick={() => onEdit(item)}
                        aria-label={t('raceSteerEditAction')}
                        className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[10.5px] ${RAIL_PRESS} disabled:opacity-50`}
                        style={{
                          borderColor: 'var(--line)',
                          background: 'var(--bg-panel)',
                          color: 'var(--ink-soft)',
                        }}
                      >
                        <Pencil size={10} />
                        <span>{t('raceSteerEditAction')}</span>
                      </button>
                    )}
                    {onDismiss && (
                      <button
                        type="button"
                        disabled={isResending || isDismissing}
                        onClick={() => void handleDismiss(item.id)}
                        aria-label={t('raceSteerDismissAction')}
                        className={`inline-flex h-6 w-6 items-center justify-center rounded-lg ${RAIL_PRESS} disabled:opacity-50`}
                        style={{ color: 'var(--ink-faint)' }}
                      >
                        <X size={12} />
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    {isQueued && !isInterrupting && onPromote && (
                      <button
                        type="button"
                        disabled={isPromoting || isCancelling}
                        onClick={() => void handlePromote(item.id)}
                        aria-label={t('raceSteerPromoteAction')}
                        className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[10.5px] font-medium ${RAIL_PRESS} disabled:opacity-50`}
                        style={{
                          borderColor: 'color-mix(in srgb, var(--warn) 45%, transparent)',
                          background: 'color-mix(in srgb, var(--warn) 12%, transparent)',
                          color: 'var(--warn)',
                        }}
                      >
                        {isPromoting ? <BrandSpinner size={10} color="var(--warn)" /> : <Zap size={10} />}
                        <span>{isPromoting ? t('raceSteerPromoting') : t('raceSteerPromoteAction')}</span>
                      </button>
                    )}
                    {item.cancellable && onCancel && !isInterrupting && (
                      <button
                        type="button"
                        disabled={isCancelling || isPromoting}
                        onClick={() => void handleCancel(item.id)}
                        aria-label={t('raceSteerCancelAction')}
                        className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[10.5px] ${RAIL_PRESS} disabled:opacity-50`}
                        style={{
                          borderColor: 'var(--line)',
                          background: 'var(--bg-panel)',
                          color: 'var(--ink-soft)',
                        }}
                      >
                        {isCancelling ? <BrandSpinner size={10} color="var(--accent)" /> : <X size={10} />}
                        <span>{isCancelling ? t('raceSteerCancelling') : t('raceSteerCancelAction')}</span>
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
            {!isReturned && !isQueued && !item.confirmable && (
              <div className="mt-1 text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
                {t('raceSteerAcceptedNonConfirmableHint')}
              </div>
            )}
            {!isReturned && consumedHints[item.id] && (
              <div className="mt-1 text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
                {t('raceSteerConsumedHint')}
              </div>
            )}
          </div>
        );
      })}
      {inFlightSending.map((item) => (
        <div
          key={item.id}
          data-race-steer-item={item.id}
          data-race-steer-status="sending"
          className="rounded-xl border px-2.5 py-2"
          style={{
            borderColor: 'color-mix(in srgb, var(--line) 75%, transparent)',
            background: 'var(--bg-panel)',
          }}
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="line-clamp-2 break-words text-[12px]" style={{ color: 'var(--ink)' }}>
              {item.text.trim() ? item.text : t('raceSteerEmptyText')}
            </span>
            {item.attachmentCount > 0 && (
              <span
                className="inline-flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10px]"
                style={{ background: 'var(--bg-input)', color: 'var(--ink-soft)' }}
              >
                <Paperclip size={10} />
                {t('raceSteerAttachmentsCount', { n: item.attachmentCount })}
              </span>
            )}
          </div>
          <div className="mt-1 flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--ink-soft)' }}>
            <BrandSpinner size={10} color="var(--accent)" />
            <span>{t('raceSteerSendingLabel')}</span>
            <span className="tabular-nums" style={{ color: 'var(--ink-faint)' }}>
              {fmtElapsed(Math.max(0, now - item.createdAt))}
            </span>
          </div>
        </div>
      ))}
    </div>
  );

  const showHeader = totalCount >= 2;
  return (
    <RailShell separator className="shrink-0" style={{ background: 'var(--bg-surface)' }}>
      <div data-race-steer-rail="">
        {showHeader ? (
          <>
            <RailHeaderRow
              icon={returnedCount > 0 ? <AlertTriangle size={13} /> : <MessageCircle size={13} />}
              iconStyle={{ color: returnedCount > 0 ? 'var(--warn)' : 'var(--accent)' }}
              title={t('raceSteerRailTitle')}
              badge={badges}
              expanded={expanded}
              ariaLabel={t('raceSteerRailTitle')}
              onClick={() => setExpanded((v) => !v)}
            />
            <div className={`collapsible ${expanded ? 'open' : ''}`}>
              <div className="collapsible-inner">{cards}</div>
            </div>
          </>
        ) : (
          cards
        )}
      </div>
    </RailShell>
  );
}
