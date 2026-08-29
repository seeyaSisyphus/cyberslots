import { useRef, useState } from 'react';

import type { RemoteCronTask, RemoteNotificationItem, SessionLocateResult } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { relative } from './SessionCard';
import { describeCrons, describeOnce } from './cron/cronFmt';
import { useT, useI18nStore } from '../i18n';
import { haptics } from '../services/haptics';
function locateMessage(r: SessionLocateResult, isZh: boolean): string | null {
  if (!r.found) return isZh ? '该会话已删除' : 'Session deleted';
  switch (r.reason) {
    case 'archived':
      return isZh ? '该会话已归档，请在电脑端还原后再查看' : 'Session archived, restore on desktop to view';
    case 'race':
      return isZh ? '赛马角色会话不在手机展示' : 'Race subagent session not visible on mobile';
    case 'sidechat':
      return isZh ? 'Sidechat 会话不在手机展示' : 'Sidechat session not visible on mobile';
    default:
      return null;
  }
}

/** NotificationCard — 通知行 */
export function NotificationCard({ item }: { item: RemoteNotificationItem }): JSX.Element {
  const t = useT();
  const isZh = useI18nStore((s) => s.locale) === 'zh';
  const sessions = useRemoteStore((s) => s.sessions);
  const showToast = useRemoteStore((s) => s.showToast);
  const refreshSessions = useRemoteStore((s) => s.refreshSessions);
  const onClick = (): void => {
    if (!item.read) void client.call('notification.markRead', { id: item.id }).catch(() => undefined);
    if (!item.sessionId) {
      showToast(isZh ? '该通知未关联会话' : 'Notification has no linked session');
      return;
    }
    if (sessions.some((x) => x.id === item.sessionId)) {
      location.hash = `#session/${item.sessionId}`;
      return;
    }
    client
      .call<SessionLocateResult>('session.locate', { sessionId: item.sessionId }, 10_000)
      .then((r) => {
        const msg = locateMessage(r, isZh);
        if (msg) {
          showToast(msg);
          return;
        }
        void refreshSessions();
        location.hash = `#session/${item.sessionId}`;
      })
      .catch(() => showToast(isZh ? '该会话不可在手机查看' : 'Session cannot be viewed on mobile'));
  };
  return (
    <button
      onClick={onClick}
      className="w-full rounded-xl border border-line bg-bg p-3.5 text-left shadow-sm transition active:scale-[0.99]"
      style={{ opacity: item.read ? 0.6 : 1 }}
    >
      <div className="flex items-baseline gap-2">
        {!item.read && <span className="h-2 w-2 shrink-0 self-center rounded-full bg-accent" />}
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{item.title}</span>
        <span className="shrink-0 text-[10.5px] text-ink-faint">
          {relative(item.createdAt)}
        </span>
      </div>
      <p className="mt-1 line-clamp-2 text-[11.5px] text-ink-soft">
        {item.body}
      </p>
    </button>
  );
}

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
        void refreshAll();
      })
      .catch(() => showToast(t('failed')))
      .finally(() => setBusy(false));
  };

  return (
    <div className="rounded-xl border border-line bg-bg p-3.5 shadow-sm transition" style={{ opacity: task.enabled ? 1 : 0.6 }}>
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
          {isZh ? '上次' : 'Last'}{task.lastRunAt ? ` ${relative(task.lastRunAt)}` : ''} {task.lastResult === 'ok' ? '✓' : task.lastResult === 'error' ? '✗' : ''}
        </div>
      )}
    </div>
  );
}
