/**
 * 通知统一出口：先落库通知中心（永不丢），窗口失焦时才额外弹品牌化悬浮窗；
 * 聚焦场景由渲染层气泡表达。点击悬浮窗回到窗口并定位会话。
 */

import type { NotificationKind } from '@shared/types';

import { notificationCenter } from './notify/NotificationCenter';

export interface NotifyOptions {
  title: string;
  body: string;
  /** 点击通知时要定位到的会话；缺省则仅恢复/聚焦窗口。 */
  sessionId?: string;
  kind: NotificationKind;
}

/**
 * 记录一条通知：无论聚焦与否都落库通知中心（并全量推送渲染层）。
 * 悬浮窗只在窗口失焦时弹出（NotificationCenter 内部判定）。
 */
export function notifyWithSession(opts: NotifyOptions): void {
  notificationCenter().record({
    kind: opts.kind,
    title: opts.title,
    body: opts.body,
    sessionId: opts.sessionId,
  });
}
