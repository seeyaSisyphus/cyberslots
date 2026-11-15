/**
 * localQueueReconcile — 手机端本机待发队列的退避重排与历史对账纯函数。
 */

import type { RemoteMessage } from '../rpc/protocol';
import type { QueuedMessage } from '../store/remoteStore';

const SYNCED_DELIVERED_BEFORE_MS = 60_000;
const TIMEOUT_FALLBACK_MATCH_BEFORE_MS = 20_000;
const TIMEOUT_FALLBACK_MATCH_AFTER_MS = 120_000;

export interface LocalRetryRecord {
  attempts: number;
  nextAt: number;
}

/** 判断队列项是否已在服务端历史尾部落盘：synced 项回溯 60s，retryNonce 项回溯 `[createdAt - 20s, (retryAt ?? createdAt) + 120s]`。 */
export function isQueuedItemDelivered(item: QueuedMessage, tailItems: readonly RemoteMessage[]): boolean {
  const userMatch = (m: RemoteMessage): boolean => m.kind === 'user' && m.text === item.text;
  if (item.synced) {
    return tailItems.some((m) => userMatch(m) && m.createdAt >= item.createdAt - SYNCED_DELIVERED_BEFORE_MS);
  }
  if (!item.retryNonce) return false;
  const upperAnchor = item.retryAt ?? item.createdAt;
  return tailItems.some(
    (m) =>
      userMatch(m) &&
      m.createdAt >= item.createdAt - TIMEOUT_FALLBACK_MATCH_BEFORE_MS &&
      m.createdAt <= upperAnchor + TIMEOUT_FALLBACK_MATCH_AFTER_MS,
  );
}

/** 计算本机队首派发失败后的下一轮退避记录（4009 仅顺延一拍、不累加退避指数）。 */
export function nextRetryAfterFailure(
  prevRec: LocalRetryRecord | undefined,
  code: number | undefined,
  now: number,
  tickMs: number,
  maxMs: number,
): LocalRetryRecord | null {
  if (code === 4009) {
    return {
      attempts: prevRec?.attempts ?? 0,
      nextAt: Math.max(prevRec?.nextAt ?? 0, now + tickMs),
    };
  }
  if (!prevRec || now >= prevRec.nextAt) {
    const prevAttempts = prevRec?.attempts ?? 0;
    const delay = Math.min(maxMs, tickMs * 2 ** prevAttempts);
    return { attempts: prevAttempts + 1, nextAt: now + delay };
  }
  return null;
}

/** 为不确定结果（-32000 / undefined）的失败附加本次发送 nonce 与时间戳（供后续对账锚定）。 */
export function buildRequeuedItem(
  item: QueuedMessage,
  res: { code?: number; nonce?: string },
  attemptAt: number,
): QueuedMessage {
  const uncertain = res.code === -32000 || res.code === undefined;
  if (!uncertain) return item;
  const nextNonce = item.retryNonce ?? res.nonce;
  return {
    ...item,
    ...(nextNonce ? { retryNonce: nextNonce } : {}),
    createdAt: item.retryNonce ? item.createdAt : attemptAt,
    ...(item.retryNonce ? { retryAt: attemptAt } : {}),
  };
}

/** 返回将刚回插项归位到本机段（!synced）队首所需的 `moveQueued` 下标对；无需移动返回 null。 */
export function findLocalHeadMove(
  queue: readonly QueuedMessage[],
  itemId: string,
): { from: number; to: number } | null {
  const from = queue.findIndex((x) => x.id === itemId);
  const to = queue.findIndex((x) => !x.synced);
  return from > 0 && to >= 0 && to < from ? { from, to } : null;
}
