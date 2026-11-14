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

/** session.getMessages：按 beforeId 锚点或 offset/limit 切片投影。
 *  提供 beforeId 时服务端直接定位锚点下标并切紧邻前页（连同锚点返回供校验），
 *  同时回传真实 start 下标以自愈活跃流式/重排带来的下标漂移；锚点已被压缩/回退
 *  移除时返回 anchorMissing: true 供客户端立刻重对齐尾窗。 */
export function sliceRemoteMessages(
  all: UnifiedMessage[],
  params: Record<string, unknown>,
  lang: 'zh' | 'en',
): { total: number; start?: number; anchorMissing?: true; items: RemoteMessage[] } {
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
  if (params.beforeId !== undefined) {
    if (typeof params.beforeId !== 'string' || !params.beforeId || params.beforeId.length > 128) {
      throw new RemoteError(-32602, 'invalid_params: beforeId');
    }
    const anchorIdx = all.findIndex((m) => m.id === params.beforeId);
    if (anchorIdx < 0) {
      return { total: all.length, anchorMissing: true, items: [] };
    }
    const olderCount = Math.max(0, limit - 1);
    const sliceStart = Math.max(0, anchorIdx - olderCount);
    return {
      total: all.length,
      start: sliceStart,
      items: toRemoteMessages(all.slice(sliceStart, anchorIdx + 1), lang),
    };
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
