/**
 * pushDismiss — 系统通知栏（Web Push 展示的通知）与源头上已读状态对账。
 *
 * 桌面通知中心是唯一权威；当 notification.updated 显示某条已读、或
 * approval.resolved 到达时，按同样的 tag 规则关闭本机 service worker 弹出的
 * 系统通知。页面未打开时无法执行（浏览器限制），用户下次打开 PWA 时会随
 * refreshAll 补一次对账。
 */

import type { RemoteNotificationItem } from './rpc/protocol';

/** 桌面 dispatchNotificationPush 的 tag 规则（与 remoteService 保持一致）。 */
export function pushTagsForNotification(item: Pick<RemoteNotificationItem, 'kind' | 'sessionId' | 'requestId'>): string[] {
  const tags: string[] = [];
  if (item.kind === 'question' && item.requestId) {
    // question 类不直接发 notif:question:*，系统通知由 approval.new 以
    // approval:<requestId> 发出，关闭时要对准这个 tag。
    tags.push(`approval:${item.requestId}`);
  }
  tags.push(item.sessionId ? `notif:${item.kind}:${item.sessionId}` : `notif:${item.kind}`);
  return tags;
}

/** 关闭指定 tag 的系统通知（PWA 页面在线时 best-effort）。 */
export async function dismissPushNotifications(tags: string[]): Promise<void> {
  const wanted = new Set(tags.map((t) => t.trim()).filter(Boolean));
  if (wanted.size === 0 || !('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg || typeof reg.getNotifications !== 'function') return;
    const shown = await reg.getNotifications();
    await Promise.all(shown.filter((n) => n.tag && wanted.has(n.tag)).map((n) => n.close()));
  } catch {
    /* 系统通知关闭失败不影响应用内已读状态 */
  }
}

/**
 * 以桌面权威状态对账整个系统通知栏：只保留「应用内仍未读」或「仍待审批」
 * 对应的 tag，其余 CyberSlots 系统通知关闭。页面重开 / refreshAll / 任何
 * notification.updated 时调用，覆盖手机离线期间桌面已读/已审的积压通知。
 */
export async function reconcilePushNotifications(keepTags: string[]): Promise<void> {
  const wanted = new Set(keepTags.map((t) => t.trim()).filter(Boolean));
  if (!('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg || typeof reg.getNotifications !== 'function') return;
    const shown = await reg.getNotifications();
    await Promise.all(
      shown
        .filter((n) => {
          if (!n.tag) return false;
          if (!n.tag.startsWith('notif:') && !n.tag.startsWith('approval:')) return false;
          return !wanted.has(n.tag);
        })
        .map((n) => n.close()),
    );
  } catch {
    /* 系统通知关闭失败不影响应用内已读状态 */
  }
}

/** 待审批卡对应的系统通知 tag。 */
export function approvalPushTag(requestId: string): string {
  return `approval:${requestId}`;
}

/** 按「未读通知 + 待审批」最新权威状态统一对账系统通知栏。 */
export function reconcileActivePushNotifications(
  notifications: ReadonlyArray<Pick<RemoteNotificationItem, 'kind' | 'sessionId' | 'requestId' | 'read'>>,
  approvals: ReadonlyArray<{ requestId: string }>,
): void {
  void reconcilePushNotifications([
    ...notifications.filter((n) => !n.read).flatMap((n) => pushTagsForNotification(n)),
    ...approvals.map((a) => approvalPushTag(a.requestId)),
  ]);
}
