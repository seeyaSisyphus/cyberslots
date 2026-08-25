import { useState } from 'react';

import type { RemoteCronTask, RemoteNotificationItem } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { relative } from './SessionCard';

/** NotificationCard — 通知行：目标会话可见才可点跳转，否则 toast。 */
export function NotificationCard({ item }: { item: RemoteNotificationItem }): JSX.Element {
  const sessions = useRemoteStore((s) => s.sessions);
  const showToast = useRemoteStore((s) => s.showToast);
  const clickable = !!item.sessionId && sessions.some((x) => x.id === item.sessionId);
  return (
    <button
      onClick={() => {
        if (!clickable) {
          showToast('该会话不可在手机查看');
          return;
        }
        location.hash = `#session/${item.sessionId}`;
      }}
      className="w-full rounded-xl border p-3 text-left"
      style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)', opacity: item.read ? 0.55 : 1 }}
    >
      <div className="flex items-baseline gap-2">
        {!item.read && <span className="h-1.5 w-1.5 shrink-0 self-center rounded-full" style={{ background: 'var(--accent)' }} />}
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{item.title}</span>
        <span className="shrink-0 text-[10px]" style={{ color: 'var(--ink-faint)' }}>
          {relative(item.createdAt)}
        </span>
      </div>
      <p className="mt-0.5 line-clamp-2 text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>
        {item.body}
      </p>
    </button>
  );
}

/** CronCard — 只显示计划与上次结果；立即运行需二次确认，不展示 prompt/附件。 */
export function CronCard({ task }: { task: RemoteCronTask }): JSX.Element {
  const showToast = useRemoteStore((s) => s.showToast);
  const refreshAll = useRemoteStore((s) => s.refreshAll);
  const [busy, setBusy] = useState(false);
  const schedule = task.onceAt ? new Date(task.onceAt).toLocaleString() : (task.crons ?? [task.cron]).filter(Boolean).join(', ');
  return (
    <div className="rounded-xl border p-3" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)', opacity: task.enabled ? 1 : 0.55 }}>
      <div className="flex items-baseline gap-2">
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{task.name}</span>
        <button
          disabled={busy}
          onClick={() => {
            if (!window.confirm(`立即运行「${task.name}」？`)) return;
            setBusy(true);
            client
              .call('cron.trigger', { id: task.id })
              .then(() => {
                showToast('已触发');
                void refreshAll();
              })
              .catch(() => showToast('触发失败（任务可能已暂停）'))
              .finally(() => setBusy(false));
          }}
          className="shrink-0 rounded-lg px-2 py-1 text-[11px]"
          style={{ border: '1px solid var(--line)' }}
        >
          立即运行
        </button>
      </div>
      <div className="mt-1 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
        ⏰ {schedule} · 引擎 {task.engine}
      </div>
      {(task.lastRunAt || task.lastResult) && (
        <div className="mt-0.5 text-[11px]" style={{ color: task.lastResult === 'error' ? 'var(--err)' : 'var(--ink-faint)' }}>
          上次{task.lastRunAt ? ` ${relative(task.lastRunAt)}` : ''} {task.lastResult === 'ok' ? '✓ 成功' : task.lastResult === 'error' ? '✗ 失败' : ''}
        </div>
      )}
    </div>
  );
}
