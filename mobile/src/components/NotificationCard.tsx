import { useState } from 'react';

import type { RemoteCronTask, RemoteNotificationItem, SessionLocateResult } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { relative } from './SessionCard';
import { describeCrons, describeOnce } from './cron/cronFmt';

/** 不可见原因 → 具体文案：把笼统的「不可在手机查看」换成可行动的原因
 * （最常见是点击前会话刚被归档 —— 手机端无还原入口，需回电脑端操作）。 */
function locateMessage(r: SessionLocateResult): string | null {
  if (!r.found) return '该会话已删除';
  switch (r.reason) {
    case 'archived':
      return '该会话已归档，请在电脑端还原后再查看';
    case 'race':
      return '赛马角色会话不在手机展示';
    case 'sidechat':
      return '分支会话不在手机展示';
    default:
      return null; // 桌面侧可见，仅本地列表滞后 —— 直接跳转
  }
}

/** NotificationCard — 通知行：目标会话可见才可点跳转；本地列表没有时向
 * 桌面查询具体原因再提示（已归档 / 已删除 / 赛马角色 / 分支），查询失败
 * 才回落到笼统文案。 */
export function NotificationCard({ item }: { item: RemoteNotificationItem }): JSX.Element {
  const sessions = useRemoteStore((s) => s.sessions);
  const showToast = useRemoteStore((s) => s.showToast);
  const refreshSessions = useRemoteStore((s) => s.refreshSessions);
  const onClick = (): void => {
    if (!item.sessionId) {
      showToast('该通知未关联会话');
      return;
    }
    if (sessions.some((x) => x.id === item.sessionId)) {
      location.hash = `#session/${item.sessionId}`;
      return;
    }
    // 本地列表没有目标会话：查桌面拿具体原因（列表可能滞后 / 已归档 / 已删除）。
    client
      .call<SessionLocateResult>('session.locate', { sessionId: item.sessionId }, 10_000)
      .then((r) => {
        const msg = locateMessage(r);
        if (msg) {
          showToast(msg);
          return;
        }
        void refreshSessions(); // 对账本地列表；桌面可见即可跳转
        location.hash = `#session/${item.sessionId}`;
      })
      .catch(() => showToast('该会话不可在手机查看'));
  };
  return (
    <button
      onClick={onClick}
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

/** CronCard — 首页定时任务卡片：计划/引擎/prompt/上次结果；立即运行需二次确认。 */
export function CronCard({ task }: { task: RemoteCronTask }): JSX.Element {
  const showToast = useRemoteStore((s) => s.showToast);
  const refreshAll = useRemoteStore((s) => s.refreshAll);
  const sessions = useRemoteStore((s) => s.sessions);
  const [busy, setBusy] = useState(false);
  const schedule = task.onceAt ? describeOnce(task.onceAt) : describeCrons(task.crons?.length ? task.crons : [task.cron]);
  const boundSession = task.sessionId ? sessions.find((s) => s.id === task.sessionId) : undefined;
  const hasMeta = !!(task.modelId || task.effort || task.workspaceId || task.cwd || task.attachments?.length);
  return (
    <div className="rounded-xl border p-3" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)', opacity: task.enabled ? 1 : 0.55 }}>
      <div className="flex items-baseline gap-2">
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{task.name}</span>
        {task.sessionId && (
          <button
            onClick={() => {
              if (boundSession) location.hash = `#session/${task.sessionId}`;
              else showToast('该会话不可在手机查看');
            }}
            className="max-w-36 shrink-0 truncate rounded-md px-1.5 py-0.5 text-[11px]"
            style={{ background: 'var(--bg-active)', color: 'var(--ink-soft)' }}
          >
            💬 {boundSession?.title ?? task.sessionId}
          </button>
        )}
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
      {hasMeta && (
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[10.5px]" style={{ color: 'var(--ink-soft)' }}>
          {task.modelId && <span className="rounded px-1.5 py-0.5" style={{ background: 'var(--bg-active)' }}>{task.modelId}</span>}
          {task.effort && <span className="rounded px-1.5 py-0.5" style={{ background: 'var(--bg-active)' }}>{task.effort}</span>}
          {task.workspaceId && <span className="rounded px-1.5 py-0.5" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>工作区</span>}
          {task.cwd && !task.workspaceId && (
            <span className="max-w-40 truncate rounded px-1.5 py-0.5" title={task.cwd} style={{ background: 'var(--bg-active)' }}>{task.cwd}</span>
          )}
          {!!task.attachments?.length && <span className="rounded px-1.5 py-0.5" style={{ background: 'var(--bg-active)' }}>{task.attachments.length} 附件</span>}
        </div>
      )}
      <p className={`${hasMeta ? 'mt-1' : 'mt-1.5'} line-clamp-2 text-[11.5px]`} style={{ color: 'var(--ink-faint)' }}>
        {task.prompt || '（无 prompt）'}
      </p>
      {(task.lastRunAt || task.lastResult) && (
        <div className="mt-0.5 text-[11px]" style={{ color: task.lastResult === 'error' ? 'var(--err)' : 'var(--ink-faint)' }}>
          上次{task.lastRunAt ? ` ${relative(task.lastRunAt)}` : ''} {task.lastResult === 'ok' ? '✓ 成功' : task.lastResult === 'error' ? '✗ 失败' : ''}
        </div>
      )}
    </div>
  );
}
