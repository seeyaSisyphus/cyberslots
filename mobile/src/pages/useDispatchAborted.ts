import { useEffect, type Dispatch, type SetStateAction } from 'react';

import type { RemoteMessage } from '../rpc/protocol';
import type { DispatchAbortedNotice } from '../store/dispatchAborted';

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
