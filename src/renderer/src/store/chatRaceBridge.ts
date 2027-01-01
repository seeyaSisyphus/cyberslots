import type { SessionMeta } from '@shared/types';

export interface ChatRaceBridge {
  setSessions(sessions: SessionMeta[], requestedAt: number): void;
  announceSystem(sessionId: string, text: string): void;
  getWorkspaceAutoTrust(): boolean;
  autoTitleIfDefault(sessionId: string, sourceText: string): void;
  getActiveSessionId(): string | null;
  closeMissionZoom(): void;
}

let bridge: ChatRaceBridge = {
  setSessions() {},
  announceSystem(sessionId, text) {
    void window.cyberslots?.sessionAppendNote(sessionId, text).catch(() => undefined);
  },
  getWorkspaceAutoTrust() {
    return false;
  },
  autoTitleIfDefault() {},
  getActiveSessionId() {
    return null;
  },
  closeMissionZoom() {},
};

export function registerChatRaceBridge(impl: ChatRaceBridge): void {
  bridge = impl;
}

export function getChatRaceBridge(): ChatRaceBridge {
  return bridge;
}
