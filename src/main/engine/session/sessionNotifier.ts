/**
 * sessionNotifier —— 会话事件通知派发器（Goal 完成 / 任务完成 / 提问确认 / 报错与重试耗尽）。
 * 从 sessionEventRouter.ts 抽出。
 */
import { cleanGoalObjective } from '@shared/goal';
import type { EngineEvent, SessionMeta } from '@shared/types';
import { L } from '../../i18n';
import type { EventRouterHost } from './sessionRouterTypes';

export function notifyGoalComplete(host: EventRouterHost, meta: SessionMeta, objective: string): void {
  if (meta.sidechat) return;
  const prefs = host.settings.get().notifications;
  if (!prefs.taskComplete) return;
  host.notify({
    title: L(`Goal 执行完成：${meta.title}`, `Goal completed: ${meta.title}`),
    body: cleanGoalObjective(objective).slice(0, 100),
    sessionId: meta.id,
    kind: 'goal',
  });
}

export function notifyTaskComplete(host: EventRouterHost, meta: SessionMeta): void {
  if (meta.sidechat) return;
  host.notify({
    title: L(`任务完成：${meta.title}`, `Task done: ${meta.title}`),
    body: L('点击查看结果', 'Click to view the result'),
    sessionId: meta.id,
    kind: 'taskComplete',
  });
}

export function maybeNotify(
  host: EventRouterHost,
  meta: SessionMeta,
  event: EngineEvent,
  hasActiveRetry: (sessionId: string) => boolean,
): void {
  if (meta.sidechat) return;
  const prefs = host.settings.get().notifications;
  if (event.type === 'turn.ended' && prefs.taskComplete && !meta.title.startsWith('⏰')) {
    if (
      event.stopReason === 'error' ||
      event.stopReason === 'cancelled' ||
      event.stopReason === 'interrupted' ||
      event.stopReason === 'background' ||
      event.userStopped === true
    ) {
      return;
    }
    if (event.backgroundPending === true || host.deferredCompletion.has(meta.id)) return;
    notifyTaskComplete(host, meta);
  } else if (event.type === 'permission.request' && prefs.question) {
    host.notify({
      title: L(`需要你的确认：${meta.title}`, `Needs your confirmation: ${meta.title}`),
      body: event.title,
      sessionId: meta.id,
      kind: 'question',
      requestId: event.requestId,
    });
  } else if (event.type === 'error' && prefs.error) {
    if (!hasActiveRetry(meta.id)) {
      host.notify({
        title: L(`出错了：${meta.title}`, `Error: ${meta.title}`),
        body: event.message.slice(0, 120),
        sessionId: meta.id,
        kind: 'error',
      });
    }
  } else if (event.type === 'turn.retry.exhausted' && prefs.error) {
    host.notify({
      title: L(`自动重试失败：${meta.title}`, `Auto-retry failed: ${meta.title}`),
      body: L(
        `${event.attempts} 次自动重试后仍失败：${event.message}`,
        `${event.attempts} automatic retries failed: ${event.message}`,
      ).slice(0, 180),
      sessionId: meta.id,
      kind: 'error',
    });
  }
}
