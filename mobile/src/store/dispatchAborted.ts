import { useEffect, type Dispatch, type SetStateAction } from 'react';

import type { RemoteMessage } from '../rpc/protocol';

export interface DispatchAbortedNotice {
  messageId?: string;
  origin: string;
  nonce: number;
}

export function normalizeDispatchAborted(params: Record<string, unknown>): DispatchAbortedNotice {
  return {
    ...(typeof params.messageId === 'string' ? { messageId: params.messageId } : {}),
    origin: String(params.origin ?? 'user'),
    nonce: Date.now(),
  };
}

/** 投递期中止 → 撤下本机未送达气泡（草稿回填由主进程 dispatchAborted 链路负责）。 */
export function useDispatchAbortedEffect(
  notice: DispatchAbortedNotice | undefined,
  setPending: Dispatch<SetStateAction<RemoteMessage[]>>,
  setPreviews: Dispatch<SetStateAction<Record<string, string[]>>>,
): void {
  useEffect(() => {
    const messageId = notice?.messageId;
    if (!messageId) return;
    setPending((current) => current.filter((message) => message.id !== messageId));
    setPreviews((current) => {
      if (!(messageId in current)) return current;
      const next = { ...current };
      delete next[messageId];
      return next;
    });
  }, [notice, setPending, setPreviews]);
}
