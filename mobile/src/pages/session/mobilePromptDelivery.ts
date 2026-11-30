/**
 * mobilePromptDelivery — 移动端快捷操作入口（计划实施 / Tower 汇报与收尾等）的
 * 统一投递/排队辅助：
 *  - 直发 `session.send` 必带合法 `nonce`（过服务端 `NONCE_RE` 强校验）与 `preserveFifo: true`；
 *  - 会话处于 `running` / `awaiting` / `dispatching` / `undoing` 时走 `session.enqueue`
 *    入队并弹同步提示；
 *  - 会话空闲但队列非空（停止/错误闩锁扣留的桌面 synced 队列或本机队列）时绝不绕过 FIFO：
 *    - 存在桌面 synced 项 → 走 `session.send(..., preserveFifo: true)` 由主进程按 FIFO 追加并
 *      解除闩锁先派发旧队首，返回 `queued: true`；
 *    - 仅存在本机队列项 → 追加至本机队尾并解除本机停止跳过标记（`onResumeLocalQueue`），
 *      确保旧本机队首优先派发；
 *  - 处理竞态兜底：`session.send` 撞 `4009 busy` → 自动转 `session.enqueue`；
 *    `session.enqueue` 遇 `4005 not_busy` → 按实时队列状态走 FIFO 通道或带 `preserveFifo: true`
 *    的 `session.send`（绝不越过桌面既有队列）；
 *    `session.enqueue` 遇 `4009 undoing` → 落本机队列等回退收尾后自动补发。
 */

import type { MobileMsgKey } from '../../i18n';
import { RpcError } from '../../rpc/client';
import type { SessionSummary } from '../../rpc/protocol';
import type { QueuedMessage } from '../../store/remoteStore';

export type MobilePromptDeliveryOutcome = 'sent' | 'queued' | 'blocked' | 'failed';

export interface MobilePromptDeliveryParams {
  sessionId: string;
  text: string;
  connState: string;
  session: Pick<SessionSummary, 'status' | 'archivedAt'> | undefined;
  dispatching: boolean;
  undoing: boolean;
  /** 实时队列快照（用于空闲但已有排队项时保 FIFO，禁止越过旧队首裸发）。 */
  queue?: readonly Pick<QueuedMessage, 'id' | 'synced'>[];
  /** 空闲且仅有本机排队项被停止扣留时，解除本机停止跳过标记以按 FIFO 推进旧队首。 */
  onResumeLocalQueue?: () => void;
  sendRpc: (
    params: { sessionId: string; text: string; nonce: string; preserveFifo?: boolean },
    timeoutMs: number,
  ) => Promise<{ accepted?: boolean; messageId?: string; queued?: boolean } | unknown>;
  enqueueRpc: (params: { sessionId: string; text: string; clientId: string }, timeoutMs: number) => Promise<unknown>;
  enqueueLocal: (sessionId: string, item: QueuedMessage) => boolean;
  showToast: (msg: string) => void;
  t: (key: MobileMsgKey) => string;
  newId?: () => string;
}

function rpcCodeOf(err: unknown): number | undefined {
  if (err instanceof RpcError) return err.code;
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'number') {
    return (err as { code: number }).code;
  }
  return undefined;
}

function isQueuedSendResult(res: unknown): boolean {
  return Boolean(res && typeof res === 'object' && (res as { queued?: unknown }).queued === true);
}

export async function deliverOrQueueMobilePrompt(
  params: MobilePromptDeliveryParams,
): Promise<MobilePromptDeliveryOutcome> {
  const {
    sessionId,
    text,
    connState,
    session,
    dispatching,
    undoing,
    queue,
    onResumeLocalQueue,
    sendRpc,
    enqueueRpc,
    enqueueLocal,
    showToast,
    t,
  } = params;
  const nextId = params.newId ?? (() => crypto.randomUUID());

  if (!text.trim()) return 'blocked';
  if (session?.archivedAt || session?.status === 'closed') {
    showToast(t('sessionClosed'));
    return 'blocked';
  }

  const pushLocal = (toastKey: MobileMsgKey, resumeLocal = false): MobilePromptDeliveryOutcome => {
    const ok = enqueueLocal(sessionId, {
      id: nextId(),
      text,
      createdAt: Date.now(),
    });
    if (!ok) {
      showToast(t('failed'));
      return 'failed';
    }
    if (resumeLocal) onResumeLocalQueue?.();
    showToast(t(toastKey));
    return 'queued';
  };

  if (connState !== 'ready') {
    return pushLocal('queuedLocal');
  }

  const inFlight =
    session?.status === 'running' ||
    session?.status === 'awaiting' ||
    dispatching ||
    undoing;
  const hasSyncedQueue = Boolean(queue?.some((q) => q.synced));
  const hasLocalQueue = Boolean(queue?.some((q) => !q.synced));

  const sendDirectOrResumeFifo = async (allowBusyFallback: boolean): Promise<MobilePromptDeliveryOutcome> => {
    try {
      const res = await sendRpc({ sessionId, text, nonce: nextId(), preserveFifo: true }, 60_000);
      if (isQueuedSendResult(res)) {
        showToast(t('queuedSynced'));
        return 'queued';
      }
      return 'sent';
    } catch (err) {
      const code = rpcCodeOf(err);
      if (code === 4009 && allowBusyFallback) {
        return enqueueRemote(false);
      }
      showToast(code === 4003 ? t('sessionClosed') : t('failed'));
      return 'failed';
    }
  };

  const enqueueRemote = async (allowIdleFallback: boolean): Promise<MobilePromptDeliveryOutcome> => {
    try {
      await enqueueRpc({ sessionId, text, clientId: nextId() }, 20_000);
      showToast(t('queuedSynced'));
      return 'queued';
    } catch (err) {
      const code = rpcCodeOf(err);
      if (code === 4005 && allowIdleFallback) {
        if (!hasSyncedQueue && hasLocalQueue) {
          return pushLocal('queuedBusy', true);
        }
        return sendDirectOrResumeFifo(false);
      }
      if (code === 4009) {
        return pushLocal('queuedBusy');
      }
      showToast(code === 4003 ? t('sessionClosed') : t('failed'));
      return 'failed';
    }
  };

  if (inFlight) {
    return enqueueRemote(true);
  }
  if (!hasSyncedQueue && hasLocalQueue) {
    return pushLocal('queuedBusy', true);
  }
  return sendDirectOrResumeFifo(true);
}
