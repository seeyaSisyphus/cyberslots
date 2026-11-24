import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Clock, MessageCircle, Paperclip, Pencil, RotateCw, X } from 'lucide-react';
import type { RacePendingSteer, RacePendingSteerReturnReason } from '@shared/race';
import type { SteerCancelResult } from '@shared/types';
import { fmtElapsed } from '@shared/format';
import { useT } from '../i18n';
import type { MobileMsgKey } from '../i18n/types';
import { useRemoteStore } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';
import { RAIL_KIND_CHIP, RAIL_PRESS, RailHeaderRow, RailIconSlot, RailRow, RailShell } from './RailRow';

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
 * 移动端赛马泳道底部追加指令行条：复用 RailRow 壳原语。
 * 注意严格遵守行条一致性契约：BrandSpinner 只放状态文字旁，不进 RailIconSlot / header icon；
 * 交互按压一律走 RAIL_PRESS。
 */
export default function RaceSteerRail({
  pendingSteers,
  sendingSteers,
  onCancel,
  onResend,
  onEdit,
  onDismiss,
}: RaceSteerRailProps): JSX.Element | null {
  const t = useT();
  const showToast = useRemoteStore((s) => s.showToast);
  const [expanded, setExpanded] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const [cancellingIds, setCancellingIds] = useState<Record<string, boolean>>({});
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

  const waitingCount = persisted.filter((s) => s.status === 'accepted').length + inFlightSending.length;
  const returnedCount = persisted.filter((s) => s.status === 'returned').length;
  const totalCount = waitingCount + returnedCount;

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

  const hasTicking = waitingCount > 0;
  useEffect(() => {
    if (!hasTicking) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasTicking]);

  if (totalCount === 0) return null;

  const resolveAcceptedElapsedMs = (item: RacePendingSteer): number => {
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

  const badges = (
    <span className="flex shrink-0 items-center gap-1">
      {waitingCount > 0 && (
        <span
          className={RAIL_KIND_CHIP}
          style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
        >
          {t('raceSteerWaitingCount', { n: waitingCount })}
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

  return (
    <RailShell separator className="shrink-0" style={{ background: 'var(--bg-surface)' }}>
      <div data-race-steer-rail="">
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
          <div className="collapsible-inner max-h-44 overflow-y-auto">
            {persisted.map((item) => {
              const isReturned = item.status === 'returned';
              const isCancelling = Boolean(cancellingIds[item.id]);
              const isResending = Boolean(resendingIds[item.id]);
              const isDismissing = Boolean(dismissingIds[item.id]);
              const reasonText = item.returnReason
                ? t(RETURN_REASON_KEY[item.returnReason])
                : t('raceSteerReturnUnknown');
              const preview = item.text.trim() ? item.text : t('raceSteerEmptyText');

              return (
                <RailShell
                  key={item.id}
                  separator
                  style={
                    isReturned
                      ? { background: 'color-mix(in srgb, var(--warn) 10%, transparent)' }
                      : undefined
                  }
                >
                  <div data-race-steer-item={item.id} data-race-steer-status={item.status}>
                    <RailRow className="items-start">
                      <RailIconSlot
                        className="mt-0.5"
                        style={{ color: isReturned ? 'var(--warn)' : 'var(--accent)' }}
                      >
                        {isReturned ? <AlertTriangle size={12} /> : <Clock size={12} />}
                      </RailIconSlot>
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="line-clamp-2 break-words text-[12px]" style={{ color: 'var(--ink)' }}>
                            {preview}
                          </span>
                          {item.attachmentCount > 0 && (
                            <span
                              className="inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px]"
                              style={{ background: 'var(--bg-input)', color: 'var(--ink-soft)' }}
                            >
                              <Paperclip size={10} />
                              {t('raceSteerAttachmentsCount', { n: item.attachmentCount })}
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            {isReturned ? (
                              <span className="font-medium" style={{ color: 'var(--warn)' }}>
                                {t('raceSteerReturnedLabel')} · {reasonText}
                              </span>
                            ) : (
                              <>
                                <BrandSpinner size={10} color="var(--accent)" />
                                <span style={{ color: 'var(--ink-soft)' }}>{t('raceSteerAcceptedLabel')}</span>
                                <span className="tabular-nums" style={{ color: 'var(--ink-faint)' }}>
                                  {fmtElapsed(resolveAcceptedElapsedMs(item))}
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
                                    className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] ${RAIL_PRESS} disabled:opacity-50`}
                                    style={{
                                      borderColor: 'color-mix(in srgb, var(--warn) 40%, transparent)',
                                      background: 'var(--bg-panel)',
                                      color: 'var(--ink)',
                                    }}
                                  >
                                    {isResending ? (
                                      <BrandSpinner size={10} color="var(--accent)" />
                                    ) : (
                                      <RotateCw size={10} />
                                    )}
                                    <span>{t('raceSteerResendAction')}</span>
                                  </button>
                                )}
                                {onEdit && (
                                  <button
                                    type="button"
                                    disabled={isResending || isDismissing}
                                    onClick={() => onEdit(item)}
                                    aria-label={t('raceSteerEditAction')}
                                    className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] ${RAIL_PRESS} disabled:opacity-50`}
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
                                    className={`inline-flex items-center justify-center rounded p-1 ${RAIL_PRESS} disabled:opacity-50`}
                                    style={{ color: 'var(--ink-faint)' }}
                                  >
                                    <X size={11} />
                                  </button>
                                )}
                              </>
                            ) : item.cancellable && onCancel ? (
                              <button
                                type="button"
                                disabled={isCancelling}
                                onClick={() => void handleCancel(item.id)}
                                aria-label={t('raceSteerCancelAction')}
                                className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] ${RAIL_PRESS} disabled:opacity-50`}
                                style={{
                                  borderColor: 'var(--line)',
                                  background: 'var(--bg-panel)',
                                  color: 'var(--ink-soft)',
                                }}
                              >
                                {isCancelling ? <BrandSpinner size={10} color="var(--accent)" /> : <X size={10} />}
                                <span>{isCancelling ? t('raceSteerCancelling') : t('raceSteerCancelAction')}</span>
                              </button>
                            ) : (
                              <span className="text-[10px] opacity-70" style={{ color: 'var(--ink-faint)' }}>
                                {t('raceSteerCancelUnsupported')}
                              </span>
                            )}
                          </div>
                        </div>
                        {!isReturned && !item.confirmable && (
                          <div className="text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
                            {t('raceSteerAcceptedNonConfirmableHint')}
                          </div>
                        )}
                        {!isReturned && consumedHints[item.id] && (
                          <div className="text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
                            {t('raceSteerConsumedHint')}
                          </div>
                        )}
                      </div>
                    </RailRow>
                  </div>
                </RailShell>
              );
            })}
            {inFlightSending.map((item) => (
              <RailShell key={item.id} separator>
                <div data-race-steer-item={item.id} data-race-steer-status="sending">
                  <RailRow className="items-start">
                    <RailIconSlot className="mt-0.5" style={{ color: 'var(--accent)' }}>
                      <Clock size={12} />
                    </RailIconSlot>
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="line-clamp-2 break-words text-[12px]" style={{ color: 'var(--ink)' }}>
                          {item.text.trim() ? item.text : t('raceSteerEmptyText')}
                        </span>
                        {item.attachmentCount > 0 && (
                          <span
                            className="inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px]"
                            style={{ background: 'var(--bg-input)', color: 'var(--ink-soft)' }}
                          >
                            <Paperclip size={10} />
                            {t('raceSteerAttachmentsCount', { n: item.attachmentCount })}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--ink-soft)' }}>
                        <BrandSpinner size={10} color="var(--accent)" />
                        <span>{t('raceSteerSendingLabel')}</span>
                        <span className="tabular-nums" style={{ color: 'var(--ink-faint)' }}>
                          {fmtElapsed(Math.max(0, now - item.createdAt))}
                        </span>
                      </div>
                    </div>
                  </RailRow>
                </div>
              </RailShell>
            ))}
          </div>
        </div>
      </div>
    </RailShell>
  );
}
