/**
 * sessionNotifier —— 会话事件通知派发器（Goal 完成 / 任务完成 / 提问确认 / 报错与重试耗尽）。
 * 从 sessionEventRouter.ts 抽出。
 */
import { cleanGoalObjective } from '@shared/goal';
import { isDuplicateInteractionSurface } from '@shared/interactionPolicy';
import type { AppSettings, EngineEvent, SessionMeta, UnifiedMessage } from '@shared/types';
import { L } from '../../i18n';
import type { EventRouterHost } from './sessionRouterTypes';

type SessionNotifierHost = Pick<EventRouterHost, 'notify' | 'getMessages' | 'deferredCompletion'> & {
  settings: { get: () => Pick<AppSettings, 'notifications'> };
};

function isSilentDerivedSession(meta: SessionMeta): boolean {
  return Boolean(meta.sidechat || meta.derivedKind === 'xagent');
}

export function notifyGoalComplete(host: SessionNotifierHost, meta: SessionMeta, objective: string): void {
  if (isSilentDerivedSession(meta)) return;
  const prefs = host.settings.get().notifications;
  if (!prefs.taskComplete) return;
  host.notify({
    title: L(`Goal 执行完成：${meta.title}`, `Goal completed: ${meta.title}`),
    body: cleanGoalObjective(objective).slice(0, 100),
    sessionId: meta.id,
    kind: 'goal',
  });
}

export function notifyTaskComplete(host: SessionNotifierHost, meta: SessionMeta): void {
  if (isSilentDerivedSession(meta)) return;
  host.notify({
    title: L(`任务完成：${meta.title}`, `Task done: ${meta.title}`),
    body: L('点击查看结果', 'Click to view the result'),
    sessionId: meta.id,
    kind: 'taskComplete',
  });
}

export function notifySessionError(host: SessionNotifierHost, meta: SessionMeta, message: string): void {
  if (isSilentDerivedSession(meta)) return;
  if (!host.settings.get().notifications.error) return;
  host.notify({
    title: L(`出错了：${meta.title}`, `Error: ${meta.title}`),
    body: message.slice(0, 120),
    sessionId: meta.id,
    kind: 'error',
  });
}

export function maybeNotify(
  host: SessionNotifierHost,
  meta: SessionMeta,
  event: EngineEvent,
  hasActiveRetry: (sessionId: string) => boolean,
): void {
  if (isSilentDerivedSession(meta)) return;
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
    // 同 requestId 的重放 / 原位升级是同一 surface：通知只发一次（已答旧卡重放
    // 同样不重复弹），由 shared interactionPolicy 统一判定。
    const existing = host.getMessages?.(meta.id)?.find(
      (m): m is Extract<UnifiedMessage, { kind: 'permission' | 'ask_user' }> =>
        (m.kind === 'ask_user' || m.kind === 'permission') && m.requestId === event.requestId,
    );
    if (isDuplicateInteractionSurface(existing, event)) return;
    host.notify({
      title: L(`需要你的确认：${meta.title}`, `Needs your confirmation: ${meta.title}`),
      body: event.title,
      sessionId: meta.id,
      kind: 'question',
      requestId: event.requestId,
    });
  } else if (event.type === 'error' && prefs.error) {
    if (!hasActiveRetry(meta.id)) {
      notifySessionError(host, meta, event.message);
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
