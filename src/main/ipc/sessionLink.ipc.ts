/**
 * SessionLink IPC domain registration (D12 compliant: delegates solely to `apps.sessionLink`).
 */

import { IPC } from '@shared/ipc';
import type { SessionLinkSubmitUiRequest } from '../sessionLink/ports';
import { handleIpc as handle } from '../util/ipcHandle';
import type { IpcRegisterContext } from './types';

export function registerSessionLinkIpc({ apps }: IpcRegisterContext): void {
  handle(
    IPC.sessionLinkListCandidates,
    (_e, req: { hostSessionId: string; query?: string; includeArchived?: boolean }) =>
      apps.sessionLink.listCandidates(req),
  );
  handle(
    IPC.sessionLinkOutline,
    (_e, req: { hostSessionId: string; targetSessionId: string; offset?: number; limit?: number }) =>
      apps.sessionLink.getOutline(req),
  );
  handle(
    IPC.sessionLinkSourceOutline,
    (_e, req: { hostSessionId: string; offset?: number; limit?: number }) =>
      apps.sessionLink.getSourceOutline(req),
  );
  handle(IPC.sessionLinkSubmit, (_e, req: SessionLinkSubmitUiRequest) =>
    apps.sessionLink.submit(req),
  );
  handle(IPC.sessionLinkState, () => apps.sessionLink.getState());
  handle(IPC.sessionLinkCancel, (_e, linkId: string) => apps.sessionLink.cancel(linkId));
  handle(IPC.sessionLinkDismissAlerts, (_e, sessionId?: string) =>
    apps.sessionLink.dismissAlerts(sessionId),
  );
}
