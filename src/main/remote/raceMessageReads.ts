/** 赛马角色消息的分页与继承边界投影；RPC 门面只做一行委托。 */
import type { RemoteMessage } from '@shared/remote';
import type { SessionManager } from '../engine/SessionManager';
import type { UnifiedMessage } from '@shared/types';
import { RemoteError } from './deviceRegistry';
import { raceRoleMessages } from './raceProjection';

export function assertRaceMessageVisible(sessions: SessionManager, sessionId: string, messageId: string): void {
  const visible = raceRoleMessages(sessions, sessionId).messages;
  if (!visible.some((m) => m.id === messageId)) throw new RemoteError(4000, 'message_not_found');
}

export function readRaceMessages(
  sessions: SessionManager,
  sessionId: string,
  params: Record<string, unknown>,
  lang: 'zh' | 'en',
  project: (messages: UnifiedMessage[], lang: 'zh' | 'en') => RemoteMessage[],
): { total: number; items: RemoteMessage[] } {
  let offset = 0;
  if (params.offset !== undefined) {
    if (typeof params.offset !== 'number' || !Number.isInteger(params.offset) || params.offset < 0) throw new RemoteError(-32602, 'invalid_params: offset');
    offset = params.offset;
  }
  let limit = 120;
  if (params.limit !== undefined) {
    if (typeof params.limit !== 'number' || !Number.isInteger(params.limit) || params.limit < 1 || params.limit > 500) throw new RemoteError(-32602, 'invalid_params: limit');
    limit = params.limit;
  }
  const { messages: all } = raceRoleMessages(sessions, sessionId);
  const items = params.tail === true ? all.slice(-limit) : all.slice(offset, offset + limit);
  return { total: all.length, items: project(items, lang) };
}
