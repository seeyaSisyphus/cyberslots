/**
 * SessionLinkAppService — 对话间互读与委派（SessionLink）的跨端应用门面。
 *
 * 严格遵守 D9 / D6：只通过 `SessionLinkServicePort` 类型端口消费领域层，
 * 不直接 runtime-import `sessionLink/`、`remote/`、`ipc/` 或 `electron`。
 */

import type {
  SessionLinkCandidate,
  SessionLinkDispatchAck,
  SessionLinkOutlineResponse,
  SessionLinkUiStateSnapshot,
} from '@shared/sessionLink';
import { DEFAULT_SESSION_LINK_SETTINGS, SESSION_LINK_PROTOCOL_VERSION } from '@shared/sessionLink';
import type { SessionLinkServicePort, SessionLinkSubmitUiRequest } from '../sessionLink/ports';

export interface SessionLinkAppDeps {
  sessionLink?: SessionLinkServicePort;
}

export class SessionLinkAppService {
  constructor(private readonly deps: SessionLinkAppDeps) {}

  listCandidates(req: {
    hostSessionId: string;
    query?: string;
    includeArchived?: boolean;
  }): SessionLinkCandidate[] {
    return this.deps.sessionLink?.listCandidates(req) ?? [];
  }

  async getOutline(req: {
    hostSessionId: string;
    targetSessionId: string;
    offset?: number;
    limit?: number;
  }): Promise<SessionLinkOutlineResponse> {
    if (!this.deps.sessionLink) {
      throw new Error('SessionLink service unavailable');
    }
    return this.deps.sessionLink.getOutline(req);
  }

  async getSourceOutline(req: {
    hostSessionId: string;
    offset?: number;
    limit?: number;
  }): Promise<SessionLinkOutlineResponse> {
    if (!this.deps.sessionLink?.getSourceOutline) {
      throw new Error('SessionLink source outline unavailable');
    }
    return this.deps.sessionLink.getSourceOutline(req);
  }

  async submit(req: SessionLinkSubmitUiRequest): Promise<SessionLinkDispatchAck> {
    if (!this.deps.sessionLink) {
      return { ok: false, mode: 'dispatch', error: 'SessionLink service unavailable' };
    }
    return this.deps.sessionLink.submitFromUi(req);
  }

  async peekNonceReplay(hostSessionId: string, clientNonce: string): Promise<SessionLinkDispatchAck | undefined> {
    return this.deps.sessionLink?.peekClientNonceReplay?.(hostSessionId, clientNonce);
  }

  getState(): SessionLinkUiStateSnapshot {
    return (
      this.deps.sessionLink?.getState() ?? {
        protocolVersion: SESSION_LINK_PROTOCOL_VERSION,
        settings: DEFAULT_SESSION_LINK_SETTINGS,
        records: [],
        alerts: [],
      }
    );
  }

  async cancel(linkId: string): Promise<boolean> {
    return (await this.deps.sessionLink?.cancelLink(linkId)) ?? false;
  }

  dismissAlerts(sessionId?: string): void {
    this.deps.sessionLink?.dismissAlerts(sessionId);
  }

  setComposerPresence(sessionId: string, active: boolean): void {
    this.deps.sessionLink?.setComposerPresence(sessionId, active);
  }
}
