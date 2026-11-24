import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Clock, MessageCircle, Paperclip, Pencil, RotateCw, X } from 'lucide-react';
import type { RacePendingSteer, RacePendingSteerReturnReason } from '@shared/race';
import type { SteerCancelResult } from '@shared/types';
import { fmtElapsed } from '@shared/format';
import { useT } from '../../i18n';
import { showToast } from '../../store/toastStore';
import { BrandSpinner } from '../brand';
import { CollapsibleGroup } from '../CollapsibleGroup';
import { Tip } from '../Tip';
import { RailHeaderRow, RailHint, RailLeadIcon, RailRow } from '../railRow';
import type { MsgKey } from '../../i18n';

export interface SendingSteerItem {
  id: string;
  text: string;
  attachmentCount: number;
  createdAt: number;
}

export interface RaceSteerRailProps {
  /** 主进程投影的待读取 / 已退回追加指令。 */
  pendingSteers?: RacePendingSteer[];
  /** 本地尚在等待 raceSendSteering IPC 受理的发送中项（防重复按 id 去重）。 */
  sendingSteers?: readonly SendingSteerItem[];
  /** 是否处于无外框 Borderless 泳道内（例如 AuditCard 内部）。 */
  borderless?: boolean;
  /** 撤回一条待读取指令（仅当 cancellable=true 时调用）。 */
  onCancel?: (steerId: string) => Promise<SteerCancelResult | void> | void;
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
 * 泳道底部追加指令队列条（steer waiting / returned rail）。
 * - accepted：引擎已受理，等待读取（若不可确认则展示 honestly non-confirmable 提示）
 * - returned：未读取即退回 / 环节切换 / 中断，保留原文与附件供一键重发 / 编辑 / 移除
 */
export default function RaceSteerRail({
  pendingSteers,
  sendingSteers,
  borderless = false,
  onCancel,
  onResend,
  onEdit,
  onDismiss,
}: RaceSteerRailProps): JSX.Element | null {
  const t = useT();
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

  // 新出现退回指令时自动展开，避免用户在折叠态漏看未送达提示
  const prevReturnedRef = useRef(returnedCount);
  useEffect(() => {
    if (returnedCount > prevReturnedRef.current) setExpanded(true);
    prevReturnedRef.current = returnedCount;
  }, [returnedCount]);

  // 清掉已离开 pendingSteers 的临时标记与时钟锚点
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
        <span className="rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
          {t('raceSteerWaitingCount', { n: waitingCount })}
        </span>
      )}
      {returnedCount > 0 && (
        <span className="rounded bg-warn/15 px-1.5 py-0.5 text-[10px] font-medium text-warn">
          {t('raceSteerReturnedCount', { n: returnedCount })}
        </span>
      )}
    </span>
  );

  return (
    <div
      data-race-steer-rail=""
      className={
        borderless
          ? 'mt-2 rounded-lg border border-line bg-bg-surface/60'
          : 'shrink-0 border-t border-line bg-bg-surface/60'
      }
    >
      <RailHeaderRow
        icon={returnedCount > 0 ? <AlertTriangle size={13} /> : <MessageCircle size={13} />}
        iconTone={returnedCount > 0 ? 'text-warn' : 'text-accent'}
        title={t('raceSteerRailTitle')}
        badge={badges}
        expanded={expanded}
        ariaLabel={expanded ? t('raceSteerCollapse') : t('raceSteerExpand')}
        onClick={() => setExpanded((v) => !v)}
      />
      <CollapsibleGroup expanded={expanded}>
        <div className="divide-y divide-line/60 border-t border-line/60">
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
              <div
                key={item.id}
                data-race-steer-item={item.id}
                data-race-steer-status={item.status}
                className={isReturned ? 'bg-warn/10' : ''}
              >
                <RailRow as="div" className="items-start">
                  <RailLeadIcon tone={isReturned ? 'text-warn' : 'text-accent'} className="mt-0.5">
                    {isReturned ? <AlertTriangle size={12} /> : <Clock size={12} />}
                  </RailLeadIcon>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="line-clamp-2 break-words text-[12px] text-ink">{preview}</span>
                      {item.attachmentCount > 0 && (
                        <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-bg-input px-1.5 py-0.5 text-[10px] text-ink-soft">
                          <Paperclip size={10} />
                          {t('raceSteerAttachmentsCount', { n: item.attachmentCount })}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        {isReturned ? (
                          <span className="font-medium text-warn">
                            {t('raceSteerReturnedLabel')} · {reasonText}
                          </span>
                        ) : (
                          <>
                            <BrandSpinner size={10} color="var(--accent)" />
                            <span className="text-ink-soft">{t('raceSteerAcceptedLabel')}</span>
                            <span className="tabular-nums text-ink-faint">
                              {fmtElapsed(resolveAcceptedElapsedMs(item))}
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
                                  className="inline-flex items-center gap-1 rounded border border-warn/40 bg-bg-panel px-1.5 py-0.5 text-[10px] text-ink transition hover:border-accent hover:text-accent disabled:opacity-50"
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
                                  className="inline-flex items-center gap-1 rounded border border-line bg-bg-panel px-1.5 py-0.5 text-[10px] text-ink-soft transition hover:border-accent hover:text-accent disabled:opacity-50"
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
                                  className="inline-flex items-center justify-center rounded p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:opacity-50"
                                >
                                  <X size={11} />
                                </button>
                              </Tip>
                            )}
                          </>
                        ) : item.cancellable && onCancel ? (
                          <Tip content={isCancelling ? t('raceSteerCancelling') : t('raceSteerCancelAction')}>
                            <button
                              type="button"
                              disabled={isCancelling}
                              onClick={() => void handleCancel(item.id)}
                              aria-label={t('raceSteerCancelAction')}
                              className="inline-flex items-center gap-1 rounded border border-line bg-bg-panel px-1.5 py-0.5 text-[10px] text-ink-soft transition hover:border-err hover:text-err disabled:opacity-50"
                            >
                              {isCancelling ? <BrandSpinner size={10} color="var(--accent)" /> : <X size={10} />}
                              <span>{isCancelling ? t('raceSteerCancelling') : t('raceSteerCancelAction')}</span>
                            </button>
                          </Tip>
                        ) : (
                          <Tip content={t('raceSteerCancelUnsupportedTip')}>
                            <span className="cursor-default px-1 text-[10px] text-ink-faint opacity-70">
                              {t('raceSteerCancelAction')}
                            </span>
                          </Tip>
                        )}
                      </div>
                    </div>
                  </div>
                </RailRow>
                {!isReturned && consumedHints[item.id] && (
                  <RailHint className="pb-1.5 text-ink-faint">{t('raceSteerConsumedHint')}</RailHint>
                )}
              </div>
            );
          })}
          {inFlightSending.map((item) => (
            <div key={item.id} data-race-steer-item={item.id} data-race-steer-status="sending">
              <RailRow as="div" className="items-start">
                <RailLeadIcon tone="text-accent" className="mt-0.5">
                  <Clock size={12} />
                </RailLeadIcon>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="line-clamp-2 break-words text-[12px] text-ink">
                      {item.text.trim() ? item.text : t('raceSteerEmptyText')}
                    </span>
                    {item.attachmentCount > 0 && (
                      <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-bg-input px-1.5 py-0.5 text-[10px] text-ink-soft">
                        <Paperclip size={10} />
                        {t('raceSteerAttachmentsCount', { n: item.attachmentCount })}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 text-[11px] text-ink-soft">
                    <BrandSpinner size={10} color="var(--accent)" />
                    <span>{t('raceSteerSendingLabel')}</span>
                    <span className="tabular-nums text-ink-faint">
                      {fmtElapsed(Math.max(0, now - item.createdAt))}
                    </span>
                  </div>
                </div>
              </RailRow>
            </div>
          ))}
        </div>
      </CollapsibleGroup>
    </div>
  );
}
