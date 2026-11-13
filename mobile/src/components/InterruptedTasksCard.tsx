/**
 * InterruptedTasksCard — 首页顶部聚合「因程序重启中断的任务」一键恢复卡。
 *
 * 与桌面 MissionControl「活跃工作台 · N 项被打断 / 继续执行未完成 (N)」同构：
 *   · 同时汇聚普通会话（`!archivedAt && !!session.interrupted`）与自动任务批量运行（`run.interrupted`）；
 *   · 仅 1 项时直接展成单条精简行动卡（左点进会话/详情查看上下文，右一键 [▷ 继续] + [×]）；
 *   · ≥2 项时默认折叠成 1 行金卡摘要头（`N 项任务因重启中断` + [▷ 全部恢复] + 折叠箭头），
 *     展开后内部独立限高滚动（max-h-[220px]），守住 SwipeRail `rail-row-out` 最大高度；
 *   · 卡片外层接 SwipeRail 左滑暂退（带撤销 Toast），签名绑定全部中断项快照，出现新中断自动重现。
 */
import { useMemo, useState } from 'react';
import { CalendarClock, ChevronDown, Play, X } from 'lucide-react';

import type { CronRun, SessionSummary } from '../rpc/protocol';
import { useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import {
  dismissCronRunReminder,
  dismissInterruptedSession,
  interruptedCardSignature,
  resumeInterruptedCronRun,
  resumeInterruptedSession,
  selectInterruptedCronRuns,
  useInterruptedSnooze,
  useInterruptedStoreVersion,
  writeInterruptedSnooze,
} from '../store/interruptedTasks';
import { haptics } from '../services/haptics';
import { BrandSpinner } from './BrandSpinner';
import { EngineIcon } from './EngineIcon';
import { SwipeRail } from './SwipeRail';
import { relative } from './SessionCard';

export interface InterruptedTasksCardProps {
  onOpenSession: (sessionId: string) => void;
  onOpenCronRun?: (run: CronRun) => void;
}

const CARD_BG = 'color-mix(in srgb, var(--warn) 8%, var(--bg-panel))';
const CARD_BORDER = '1px solid color-mix(in srgb, var(--warn) 32%, transparent)';
const ACTION_BG = 'color-mix(in srgb, var(--warn) 16%, transparent)';
const ACTION_BORDER = '1px solid color-mix(in srgb, var(--warn) 32%, transparent)';
const ROW_BG = 'color-mix(in srgb, var(--bg-card) 72%, transparent)';

function cronRunProgress(run: CronRun): { done: number; total: number } {
  const total = run.items.length;
  const done = run.items.filter((i) => i.status === 'done' || i.status === 'error' || i.status === 'skipped' || i.status === 'canceled').length;
  return { done, total };
}

export function InterruptedTasksCard({
  onOpenSession,
  onOpenCronRun,
}: InterruptedTasksCardProps): JSX.Element | null {
  const t = useT();
  const sessions = useRemoteStore((s) => s.sessions);
  const digests = useRemoteStore((s) => s.digests);
  const dispatching = useRemoteStore((s) => s.dispatching);
  const crons = useRemoteStore((s) => s.crons);
  const cronRuns = useRemoteStore((s) => s.cronRuns);
  const showToast = useRemoteStore((s) => s.showToast);

  useInterruptedStoreVersion();
  const snoozedSig = useInterruptedSnooze();

  const [expanded, setExpanded] = useState(false);
  const [resumingIds, setResumingIds] = useState<Record<string, boolean>>({});
  const [resumingAll, setResumingAll] = useState(false);
  const [dismissingSig, setDismissingSig] = useState<string | null>(null);

  const interruptedSessions = useMemo<SessionSummary[]>(() => {
    return sessions
      .filter(
        (s) =>
          !s.archivedAt &&
          !!s.interrupted &&
          s.status !== 'running' &&
          s.status !== 'awaiting' &&
          s.status !== 'starting' &&
          !dispatching[s.id],
      )
      .sort((a, b) => (b.interrupted?.at ?? b.updatedAt) - (a.interrupted?.at ?? a.updatedAt));
  }, [sessions, dispatching]);

  const interruptedRuns = useMemo<CronRun[]>(() => selectInterruptedCronRuns(cronRuns), [cronRuns]);

  const totalCount = interruptedSessions.length + interruptedRuns.length;
  const signature = useMemo(
    () => interruptedCardSignature(interruptedSessions, interruptedRuns),
    [interruptedSessions, interruptedRuns],
  );

  if (totalCount === 0 || snoozedSig === signature) return null;

  const dismissing = dismissingSig !== null && dismissingSig === signature;

  const handleCardSnooze = (): void => {
    if (dismissing) return;
    setDismissingSig(signature);
    setTimeout(() => {
      writeInterruptedSnooze(signature);
      setDismissingSig(null);
    }, 210);
  };

  const setItemBusy = (key: string, busy: boolean): void => {
    setResumingIds((prev) => {
      const next = { ...prev };
      if (busy) next[key] = true;
      else delete next[key];
      return next;
    });
  };

  const handleResumeSession = async (sessionId: string): Promise<void> => {
    const key = `s:${sessionId}`;
    if (resumingIds[key] || resumingAll) return;
    haptics.impact('light');
    setItemBusy(key, true);
    try {
      const outcome = await resumeInterruptedSession(sessionId);
      if (outcome === 'resumed') {
        haptics.notification('success');
        showToast(t('interruptedResumeStarted'));
      } else if (outcome === 'busy') {
        showToast(t('interruptedBusy'));
      } else {
        haptics.notification('error');
        showToast(t('interruptedResumeFailed'));
      }
    } finally {
      setItemBusy(key, false);
    }
  };

  const handleResumeCron = async (run: CronRun): Promise<void> => {
    const key = `c:${run.id}`;
    if (resumingIds[key] || resumingAll) return;
    haptics.impact('light');
    setItemBusy(key, true);
    try {
      const ok = await resumeInterruptedCronRun(run);
      if (ok) {
        haptics.notification('success');
        showToast(t('interruptedResumeStarted'));
      } else {
        haptics.notification('error');
        showToast(t('interruptedResumeFailed'));
      }
    } finally {
      setItemBusy(key, false);
    }
  };

  const handleResumeAll = async (): Promise<void> => {
    if (resumingAll || totalCount === 0) return;
    haptics.impact('light');
    setResumingAll(true);
    try {
      const sessionTasks = interruptedSessions.map((s) => resumeInterruptedSession(s.id));
      const cronTasks = interruptedRuns.map((r) => resumeInterruptedCronRun(r));
      const [sResults, cResults] = await Promise.all([
        Promise.all(sessionTasks),
        Promise.all(cronTasks),
      ]);
      const okCount =
        sResults.filter((o) => o === 'resumed' || o === 'busy').length +
        cResults.filter(Boolean).length;
      const failCount =
        sResults.filter((o) => o === 'failed').length + cResults.filter((ok) => !ok).length;
      if (okCount > 0) {
        haptics.notification(failCount > 0 ? 'warning' : 'success');
        showToast(t('interruptedResumeBatchDone', { n: okCount }));
      } else if (failCount > 0) {
        haptics.notification('error');
        showToast(t('interruptedResumeFailed'));
      }
    } finally {
      setResumingAll(false);
    }
  };

  const cronTitleOf = (run: CronRun): string =>
    crons.find((c) => c.id === run.taskId)?.name ?? t('interruptedKindCron');

  const renderSingleSession = (s: SessionSummary): JSX.Element => {
    const busy = !!resumingIds[`s:${s.id}`];
    const subtitle = digests[s.id]?.activity?.trim() || t('interruptedCardSingleTitle');
    return (
      <div className="flex items-center gap-2.5 px-3.5 py-2.5">
        <button
          type="button"
          onClick={() => {
            haptics.impact('light');
            onOpenSession(s.id);
          }}
          className="flex min-w-0 flex-1 items-center gap-2.5 text-left active:opacity-75"
        >
          <span
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full"
            style={{ background: 'color-mix(in srgb, var(--warn) 14%, transparent)' }}
          >
            <EngineIcon engine={s.engine} size={14} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="h-[7px] w-[7px] shrink-0 rounded-full" style={{ background: 'var(--warn)' }} />
              <span className="min-w-0 flex-1 truncate text-[13px] font-medium" style={{ color: 'var(--ink)' }}>
                {s.title}
              </span>
              <span className="shrink-0 text-[11px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
                {relative(s.interrupted?.at ?? s.updatedAt)}
              </span>
            </div>
            <div className="mt-0.5 truncate text-[12px]" style={{ color: 'var(--ink-soft)' }}>
              {subtitle}
            </div>
          </div>
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleResumeSession(s.id)}
          className="flex h-7 shrink-0 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium active:opacity-75 disabled:opacity-60"
          style={{ background: ACTION_BG, color: 'var(--warn)', border: ACTION_BORDER }}
        >
          {busy ? <BrandSpinner size={11} color="var(--warn)" /> : <Play size={10} fill="currentColor" />}
          <span>{busy ? t('interruptedResuming') : t('interruptedResume')}</span>
        </button>
        <button
          type="button"
          aria-label={t('interruptedDismiss')}
          onClick={() => {
            haptics.impact('light');
            void dismissInterruptedSession(s.id);
          }}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full active:opacity-60"
          style={{ color: 'var(--ink-faint)' }}
        >
          <X size={13} />
        </button>
      </div>
    );
  };

  const renderCronInfo = (run: CronRun, iconSize: number, titleClass: string, subText: string): JSX.Element => (
    <>
      <span
        className={
          iconSize === 14
            ? 'flex h-7 w-7 shrink-0 items-center justify-center rounded-full'
            : 'flex shrink-0 items-center justify-center'
        }
        style={
          iconSize === 14
            ? { background: 'color-mix(in srgb, var(--warn) 14%, transparent)', color: 'var(--warn)' }
            : { color: 'var(--warn)' }
        }
      >
        <CalendarClock size={iconSize} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          {iconSize === 14 && (
            <span className="h-[7px] w-[7px] shrink-0 rounded-full" style={{ background: 'var(--warn)' }} />
          )}
          <span className={`min-w-0 flex-1 truncate font-medium ${titleClass}`} style={{ color: 'var(--ink)' }}>
            {cronTitleOf(run)}
          </span>
          {iconSize === 14 && (
            <span className="shrink-0 text-[11px]" style={{ color: 'var(--warn)' }}>
              {t('interruptedKindCron')}
            </span>
          )}
        </div>
        <div className={iconSize === 14 ? 'mt-0.5 truncate text-[12px]' : 'truncate text-[11px]'} style={{ color: 'var(--ink-soft)' }}>
          {subText}
        </div>
      </div>
    </>
  );

  const renderSingleCron = (run: CronRun): JSX.Element => {
    const busy = !!resumingIds[`c:${run.id}`];
    const { done, total } = cronRunProgress(run);
    const subText = t('cronInterruptedProgress', { done, total });
    return (
      <div className="flex items-center gap-2.5 px-3.5 py-2.5">
        {onOpenCronRun ? (
          <button
            type="button"
            onClick={() => {
              haptics.impact('light');
              onOpenCronRun(run);
            }}
            className="flex min-w-0 flex-1 items-center gap-2.5 text-left active:opacity-75"
          >
            {renderCronInfo(run, 14, 'text-[13px]', subText)}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            {renderCronInfo(run, 14, 'text-[13px]', subText)}
          </div>
        )}
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleResumeCron(run)}
          className="flex h-7 shrink-0 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium active:opacity-75 disabled:opacity-60"
          style={{ background: ACTION_BG, color: 'var(--warn)', border: ACTION_BORDER }}
        >
          {busy ? <BrandSpinner size={11} color="var(--warn)" /> : <Play size={10} fill="currentColor" />}
          <span>{busy ? t('interruptedResuming') : t('interruptedResume')}</span>
        </button>
        <button
          type="button"
          aria-label={t('interruptedDismiss')}
          onClick={() => {
            haptics.impact('light');
            dismissCronRunReminder(run.id);
          }}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full active:opacity-60"
          style={{ color: 'var(--ink-faint)' }}
        >
          <X size={13} />
        </button>
      </div>
    );
  };

  return (
    <SwipeRail
      onDismiss={handleCardSnooze}
      onUndoDismiss={() => {
        writeInterruptedSnooze('');
        setDismissingSig(null);
      }}
      dismissToastText={t('interruptedDismissToast')}
      dismissing={dismissing}
      className="mb-3 rounded-[18px]"
      style={{ background: CARD_BG, border: CARD_BORDER }}
    >
      {totalCount === 1 ? (
        interruptedSessions[0] ? (
          renderSingleSession(interruptedSessions[0])
        ) : (
          renderSingleCron(interruptedRuns[0]!)
        )
      ) : (
        <div>
          <div className="flex items-center gap-2 px-3.5 py-2.5">
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => {
                haptics.impact('light');
                setExpanded((v) => !v);
              }}
              className="flex min-w-0 flex-1 items-center gap-2 text-left active:opacity-75"
            >
              <span className="h-[7px] w-[7px] shrink-0 rounded-full" style={{ background: 'var(--warn)' }} />
              <span className="truncate text-[13px] font-medium" style={{ color: 'var(--ink)' }}>
                {t('interruptedCardMultiTitle', { n: totalCount })}
              </span>
              <ChevronDown
                size={14}
                className="shrink-0 transition-transform duration-200"
                style={{
                  color: 'var(--ink-faint)',
                  transform: expanded ? 'rotate(180deg)' : 'rotate(0deg)',
                }}
              />
            </button>
            <button
              type="button"
              disabled={resumingAll}
              onClick={() => void handleResumeAll()}
              className="flex h-7 shrink-0 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium active:opacity-75 disabled:opacity-60"
              style={{ background: ACTION_BG, color: 'var(--warn)', border: ACTION_BORDER }}
            >
              {resumingAll ? <BrandSpinner size={11} color="var(--warn)" /> : <Play size={10} fill="currentColor" />}
              <span>{resumingAll ? t('interruptedResuming') : t('interruptedResumeAll')}</span>
            </button>
          </div>
          <div className={`collapsible ${expanded ? 'open' : ''}`}>
            <div>
              <div className="max-h-[220px] space-y-1.5 overflow-y-auto overscroll-contain px-2.5 pb-2.5">
                {interruptedSessions.map((s) => {
                  const busy = !!resumingIds[`s:${s.id}`] || resumingAll;
                  const sub = digests[s.id]?.activity?.trim();
                  return (
                    <div
                      key={`s:${s.id}`}
                      className="flex items-center gap-2 rounded-xl px-2.5 py-2"
                      style={{ background: ROW_BG }}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          haptics.impact('light');
                          onOpenSession(s.id);
                        }}
                        className="flex min-w-0 flex-1 items-center gap-2 text-left active:opacity-75"
                      >
                        <EngineIcon engine={s.engine} size={13} />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[12.5px] font-medium" style={{ color: 'var(--ink)' }}>
                            {s.title}
                          </div>
                          {sub && (
                            <div className="truncate text-[11px]" style={{ color: 'var(--ink-soft)' }}>
                              {sub}
                            </div>
                          )}
                        </div>
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleResumeSession(s.id)}
                        className="flex h-6 shrink-0 items-center gap-1 rounded-full px-2 text-[11px] font-medium active:opacity-75 disabled:opacity-60"
                        style={{ background: ACTION_BG, color: 'var(--warn)' }}
                      >
                        {busy ? <BrandSpinner size={10} color="var(--warn)" /> : <Play size={9} fill="currentColor" />}
                        <span>{t('interruptedResume')}</span>
                      </button>
                      <button
                        type="button"
                        aria-label={t('interruptedDismiss')}
                        onClick={() => {
                          haptics.impact('light');
                          void dismissInterruptedSession(s.id);
                        }}
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full active:opacity-60"
                        style={{ color: 'var(--ink-faint)' }}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  );
                })}
                {interruptedRuns.map((run) => {
                  const busy = !!resumingIds[`c:${run.id}`] || resumingAll;
                  const { done, total } = cronRunProgress(run);
                  return (
                    <div
                      key={`c:${run.id}`}
                      className="flex items-center gap-2 rounded-xl px-2.5 py-2"
                      style={{ background: ROW_BG }}
                    >
                      {onOpenCronRun ? (
                        <button
                          type="button"
                          onClick={() => {
                            haptics.impact('light');
                            onOpenCronRun(run);
                          }}
                          className="flex min-w-0 flex-1 items-center gap-2 text-left active:opacity-75"
                        >
                          {renderCronInfo(run, 13, 'text-[12.5px]', t('cronInterruptedProgress', { done, total }))}
                        </button>
                      ) : (
                        <div className="flex min-w-0 flex-1 items-center gap-2">
                          {renderCronInfo(run, 13, 'text-[12.5px]', t('cronInterruptedProgress', { done, total }))}
                        </div>
                      )}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleResumeCron(run)}
                        className="flex h-6 shrink-0 items-center gap-1 rounded-full px-2 text-[11px] font-medium active:opacity-75 disabled:opacity-60"
                        style={{ background: ACTION_BG, color: 'var(--warn)' }}
                      >
                        {busy ? <BrandSpinner size={10} color="var(--warn)" /> : <Play size={9} fill="currentColor" />}
                        <span>{t('interruptedResume')}</span>
                      </button>
                      <button
                        type="button"
                        aria-label={t('interruptedDismiss')}
                        onClick={() => {
                          haptics.impact('light');
                          dismissCronRunReminder(run.id);
                        }}
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full active:opacity-60"
                        style={{ color: 'var(--ink-faint)' }}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}
    </SwipeRail>
  );
}

export default InterruptedTasksCard;
