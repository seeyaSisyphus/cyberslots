import type { SessionMeta } from '@shared/types';

export interface RaceResultDeliveryInput {
  raceId: string;
  prompt: string;
  finalPlan: string;
  version: number;
  delivered: boolean;
  overridden?: boolean;
  auditPassed: boolean;
  repairRound: number;
}

export interface ChatRaceBridge {
  setSessions(sessions: SessionMeta[]): void;
  announceSystem(sessionId: string, text: string): void;
  sendRaceResult(sessionId: string, result: RaceResultDeliveryInput): Promise<void>;
  getWorkspaceAutoTrust(): boolean;
  autoTitleIfDefault(sessionId: string, sourceText: string): void;
  getActiveSessionId(): string | null;
}

let bridge: ChatRaceBridge = {
  setSessions() {},
  announceSystem(sessionId, text) {
    void window.cyberslots?.sessionAppendNote(sessionId, text).catch(() => undefined);
  },
  async sendRaceResult() {},
  getWorkspaceAutoTrust() {
    return false;
  },
  autoTitleIfDefault() {},
  getActiveSessionId() {
    return null;
  },
};

export function registerChatRaceBridge(impl: ChatRaceBridge): void {
  bridge = impl;
}

export function getChatRaceBridge(): ChatRaceBridge {
  return bridge;
}
