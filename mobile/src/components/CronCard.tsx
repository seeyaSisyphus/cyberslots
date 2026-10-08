import { useRef, useState } from 'react';

import type { RemoteCronTask } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { relative } from './SessionCard';
import { cronTaskHasNoSchedule, describeCrons, describeOnce } from './cron/cronFmt';
import { useT, useI18nStore } from '../i18n';
import { haptics } from '../services/haptics';

/** CronCard — 首页定时任务卡片 */
export function CronCard({ task }: { task: RemoteCronTask }): JSX.Element {
  const t = useT();
  const isZh = useI18nStore((s) => s.locale) === 'zh';
  const sessions = useRemoteStore((s) => s.sessions);
  const boundSession = task.sessionId ? sessions.find((s) => s.id === task.sessionId) : undefined;
  const showToast = useRemoteStore((s) => s.showToast);
  const refreshAll = useRemoteStore((s) => s.refreshAll);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const confirmTimerRef = useRef<number | undefined>(undefined);
  const lang = useI18nStore((s) => s.locale);
  const schedule = task.onceAt ? describeOnce(task.onceAt, lang) : describeCrons(task.crons?.length ? task.crons : [task.cron], lang);
  const hasMeta = !!(task.modelId || task.effort || task.workspaceId || task.cwd || task.attachments?.length);
  const triggerRun = (): void => {
    if (!confirming) {
      haptics.impact('light');
      setConfirming(true);
      clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = window.setTimeout(() => setConfirming(false), 3000);
      return;
    }
    setConfirming(false);
    clearTimeout(confirmTimerRef.current);
    setBusy(true);
    haptics.notification('success');
    client
      .call('cron.trigger', { id: task.id })
      .then(() => {
        showToast(t('success'));
        void refreshAll('cron-card');
      })
      .catch(() => showToast(t('failed')))
      .finally(() => setBusy(false));
  };

  return (
    /* 无触发计划的任务：enabled 启停对它无作用，不做「已停用」式灰化（与列表页口径一致）。 */
    <div className="rounded-xl border border-line bg-bg p-3.5 shadow-sm transition" style={{ opacity: task.enabled || cronTaskHasNoSchedule(task) ? 1 : 0.6 }}>
      <div className="flex items-baseline gap-2">
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{task.name}</span>
        {task.sessionId && (
          <button
            onClick={() => {
              if (boundSession) location.hash = `#session/${task.sessionId}`;
              else showToast(isZh ? '该会话不可在手机查看' : 'Session not viewable on mobile');
            }}
            className="max-w-36 shrink-0 truncate rounded-md bg-bg-panel px-1.5 py-0.5 text-[11px] text-ink-soft border border-line"
          >
            💬 {boundSession?.title ?? task.sessionId}
          </button>
        )}
        <button
          disabled={busy}
          onClick={triggerRun}
          className={`shrink-0 rounded-lg px-2.5 py-1 text-[11px] font-medium transition active:scale-95 ${
            confirming
              ? 'bg-accent text-white shadow-sm'
              : 'border border-line bg-bg-panel text-ink-soft hover:bg-bg-hover'
          }`}
        >
          {confirming ? (isZh ? '确定运行？' : 'Confirm?') : t('cronRunNow')}
        </button>
      </div>
      <div className="mt-1 text-[11px] text-ink-faint">
        ⏰ {schedule} · {task.engine}
      </div>
      {hasMeta && (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[10.5px] text-ink-soft">
          {task.modelId && <span className="rounded bg-bg-panel px-1.5 py-0.5 border border-line/60">{task.modelId}</span>}
          {task.effort && <span className="rounded bg-bg-panel px-1.5 py-0.5 border border-line/60">{task.effort}</span>}
          {task.workspaceId && <span className="rounded bg-accent-soft px-1.5 py-0.5 text-accent border border-accent/20">{t('workspace')}</span>}
          {task.cwd && !task.workspaceId && (
            <span className="max-w-40 truncate rounded bg-bg-panel px-1.5 py-0.5 border border-line/60" title={task.cwd}>{task.cwd}</span>
          )}
          {!!task.attachments?.length && <span className="rounded bg-bg-panel px-1.5 py-0.5 border border-line/60">{task.attachments.length} {isZh ? '附件' : 'files'}</span>}
        </div>
      )}
      <p className={`${hasMeta ? 'mt-1' : 'mt-1.5'} line-clamp-2 text-[11.5px] text-ink-soft`}>
        {task.prompt || (isZh ? '（无 prompt）' : '(No prompt)')}
      </p>
      {(task.lastRunAt || task.lastResult) && (
        <div className="mt-1 text-[11px]" style={{ color: task.lastResult === 'error' ? 'var(--err)' : 'var(--ink-faint)' }}>
          {/* 文案走 i18n 真源（此前是内联 `isZh ? '上次' : 'Last'`）；✓/✗ 字形在部分
              手机字体里缺字形，禁用 Unicode 字符当图标，状态一律用文字。
              时间与状态**各判各的**（不是二选一）：跑过的任务两者都在，写成
              `lastRunAt ? 时间 : 状态` 会把常态下成功/失败的文字整个吃掉，
              只留一行时间 —— 与 CronSheet / 桌面 ScheduledView 的口径不一致。
              无终态（入库即排队的旧数据）不留悬空「 · 」。 */}
          {task.lastRunAt && t('cronLastRun', { time: relative(task.lastRunAt) })}
          {task.lastResult && (
            <>
              {task.lastRunAt && ' · '}
              {task.lastResult === 'ok' ? t('cronOk') : t('cronFail')}
            </>
          )}
        </div>
      )}
    </div>
  );
}
