/**
 * sessionMessageReads — 远程会话消息只读切片与回合目录提取叶子模块（契约 448 / 452）。
 *
 * 承载 `session.getMessages`、`session.getMessagesTail`、`session.getTurnOutline`
 * 的参数校验与消息投影计算；会话可见性守卫仍留在 `RpcHandler` 门面统一把关，
 * 本模块无反向依赖（防 D7 环）。
 */

import type { RemoteMessage, RemoteTurnOutlineResult } from '@shared/remote';
import { collectTurnOutline } from '@shared/turnOutline';
import type { UnifiedMessage } from '@shared/types';
import { RemoteError } from './deviceRegistry';
import { toRemoteMessages } from './settingsProjection';

/** session.getMessages：按 offset/limit 切片投影。 */
export function sliceRemoteMessages(
  all: UnifiedMessage[],
  params: Record<string, unknown>,
  lang: 'zh' | 'en',
): { total: number; items: RemoteMessage[] } {
  let offset = 0;
  if (params.offset !== undefined) {
    if (typeof params.offset !== 'number' || !Number.isInteger(params.offset) || params.offset < 0) {
      throw new RemoteError(-32602, 'invalid_params: offset');
    }
    offset = params.offset;
  }
  let limit = 50;
  if (params.limit !== undefined) {
    if (typeof params.limit !== 'number' || !Number.isInteger(params.limit) || params.limit < 1 || params.limit > 500) {
      throw new RemoteError(-32602, 'invalid_params: limit');
    }
    limit = params.limit;
  }
  return { total: all.length, items: toRemoteMessages(all.slice(offset, offset + limit), lang) };
}

/** session.getMessagesTail：一次返回 total 与尾部 limit 条投影。 */
export function tailRemoteMessages(
  all: UnifiedMessage[],
  params: Record<string, unknown>,
  lang: 'zh' | 'en',
): { total: number; items: RemoteMessage[] } {
  let limit = 80;
  if (params.limit !== undefined) {
    if (typeof params.limit !== 'number' || !Number.isInteger(params.limit) || params.limit < 1 || params.limit > 500) {
      throw new RemoteError(-32602, 'invalid_params: limit');
    }
    limit = params.limit;
  }
  const count = Math.min(limit, all.length);
  return { total: all.length, items: toRemoteMessages(all.slice(all.length - count), lang) };
}

/** session.getTurnOutline：提炼全会话轻量回合目录（sidechat 自动跳过 fork 种子前缀）。 */
export function buildRemoteTurnOutline(
  all: UnifiedMessage[],
  forkSeedCount = 0,
): RemoteTurnOutlineResult {
  const seed = forkSeedCount > 0 ? Math.min(forkSeedCount, all.length) : 0;
  const scoped = seed > 0 ? all.slice(seed) : all;
  const items = collectTurnOutline(scoped).map((it) =>
    seed > 0 ? { ...it, msgIndex: it.msgIndex + seed } : it,
  );
  return { totalMessages: all.length, items };
}
