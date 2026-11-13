import { randomUUID } from 'node:crypto';
import { getInterruptedResumePrompt } from '@shared/interruptedPrompt';
import type { SessionMeta } from '@shared/types';
import type { SessionManager } from '../engine/SessionManager';
import type { NotificationCenter } from '../notify/NotificationCenter';

export interface SessionInterruptedDeps {
  sessions: Pick<SessionManager, 'list' | 'markRead'>;
  notifications: Pick<NotificationCenter, 'markReadForSession'>;
  msgLang: () => 'zh' | 'en';
  requireSession: (sessionId: unknown) => SessionMeta;
  parseNonce: (raw: unknown) => string;
  sendPrompt: (meta: SessionMeta, text: string, nonce: string) => Promise<{ accepted: true; messageId: string }>;
}

/**
 * session.markRead 处理器：默认清 unread 与 interrupted；传 `keepInterrupted: true`
 * 时仅清未读角标、保留可恢复状态（用于手机端进出查看上下文）。
 */
export function handleSessionMarkRead(
  params: Record<string, unknown>,
  deps: Pick<SessionInterruptedDeps, 'sessions' | 'notifications' | 'requireSession'>,
): Record<string, never> {
  const meta = deps.requireSession(params.sessionId);
  const opts = params.keepInterrupted === true ? { keepInterrupted: true } : undefined;
  deps.sessions.markRead(meta.id, opts);
  deps.notifications.markReadForSession(meta.id);
  return {};
}

/**
 * session.resumeInterrupted 处理器：按桌面设置语言取单一真源提示词，
 * 通过既有 `sessionSend` 同链路投递，自动继承 busy 守卫（4009）、nonce 去重与清算 interrupted。
 */
export function handleSessionResumeInterrupted(
  params: Record<string, unknown>,
  deps: Pick<SessionInterruptedDeps, 'msgLang' | 'requireSession' | 'parseNonce' | 'sendPrompt'>,
): Promise<{ accepted: true; messageId: string }> {
  const meta = deps.requireSession(params.sessionId);
  const rawNonce = params.nonce;
  const nonce = typeof rawNonce === 'string' && rawNonce.length > 0 ? deps.parseNonce(rawNonce) : randomUUID();
  return deps.sendPrompt(meta, getInterruptedResumePrompt(deps.msgLang()), nonce);
}
