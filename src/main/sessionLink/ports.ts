/**
 * ports — SessionLink 领域层的窄依赖倒置接口，与 Electron / SessionManager / Remote 解耦。
 */

import type {
  AppSettings,
  ChatSelection,
  EngineId,
  PromptDeliveryResult,
  PromptOrigin,
  SessionMeta,
  UnifiedMessage,
} from '@shared/types';
import type {
  SessionLinkCandidate,
  SessionLinkDispatchAck,
  SessionLinkDraftItem,
  SessionLinkOutlineResponse,
  SessionLinkPromptMeta,
  SessionLinkReadScope,
  SessionLinkSettings,
  SessionLinkUiStateSnapshot,
} from '@shared/sessionLink';
import type { SessionSliceOutput } from '@shared/sessionLinkSlice';

export interface CommandSettlementView {
  status: 'done' | 'error' | 'cancelled' | 'superseded' | 'aborted';
  error?: string;
  turnId?: number;
}

export interface SessionLinkSessionPort {
  list(): SessionMeta[];
  metaOf(sessionId: string): SessionMeta | undefined;
  hasSession(sessionId: string): boolean;
  getMessages(sessionId: string): UnifiedMessage[];
  peekCachedMessages?(sessionId: string): UnifiedMessage[] | undefined;
  getMessagesAsync?(sessionId: string): Promise<UnifiedMessage[]>;
  isUserStopped?(sessionId: string): boolean;
  isErrorHeld?(sessionId: string): boolean;
  isSessionBusy(sessionId: string): boolean;
  isDispatching?(sessionId: string): boolean;
  outboxList?(sessionId: string): Array<{
    id: string;
    commandId?: string;
    createdAt?: number;
    sessionLink?: SessionLinkPromptMeta;
  }>;
  outboxRemove?(sessionId: string, itemId: string): boolean;
  automatedPromptBlockingStatus?(sessionId: string): 'running' | 'awaiting' | null;
  appendSystemNote(sessionId: string, note: UnifiedMessage): Promise<void>;
  prompt(input: {
    sessionId: string;
    text: string;
    attachments?: string[];
    effort?: string;
    userMessageId?: string;
    origin?: PromptOrigin;
    selections?: ChatSelection[];
    displayText?: string;
    sessionLinks?: SessionLinkDraftItem[];
    sessionLink?: SessionLinkPromptMeta;
    dispatchContext?: string;
    commandId?: string;
    skipAutoTitle?: boolean;
    ack?: 'dispatch';
  }): Promise<PromptDeliveryResult>;
  enqueuePrompt?(input: {
    sessionId: string;
    text: string;
    attachments?: string[];
    effort?: string;
    clientId?: string;
    selections?: ChatSelection[];
    displayText?: string;
    sessionLinks?: SessionLinkDraftItem[];
    sessionLink?: SessionLinkPromptMeta;
    dispatchContext?: string;
    source?: 'cron' | 'auto';
    commandId?: string;
  }): Promise<void>;
  getMessagesAsync?(sessionId: string): Promise<UnifiedMessage[]>;
  onCommandSettled(
    commandId: string,
    listener: (settlement: CommandSettlementView) => void,
  ): () => void;
}

export interface SessionLinkSettingsPort {
  get(): SessionLinkSettings;
  getSettings(): AppSettings;
  getLanguage(): 'zh' | 'en';
}

export interface SessionLinkNotifyPort {
  onStateChanged(snapshot: SessionLinkUiStateSnapshot): void;
}

export interface SessionLinkCompactionPort {
  readSummaryAsync(meta: SessionMeta): Promise<string | undefined>;
}

export interface SessionLinkReadSliceRequest {
  hostSessionId: string;
  targetSessionId: string;
  scope: SessionLinkReadScope;
  turnIds?: string[];
  turnIndices?: number[];
  includeTools?: boolean;
  charBudget?: number;
}

export interface SessionLinkSubmitUiRequest {
  hostSessionId: string;
  text: string;
  attachments?: string[];
  selections?: ChatSelection[];
  links: SessionLinkDraftItem[];
  displayText?: string;
  effort?: string;
  userMessageId?: string;
  clientNonce?: string;
}

export interface SessionLinkServicePort {
  listCandidates(req: {
    hostSessionId: string;
    query?: string;
    includeArchived?: boolean;
  }): SessionLinkCandidate[];
  getOutline(req: {
    hostSessionId: string;
    targetSessionId: string;
    offset?: number;
    limit?: number;
    charBudget?: number;
  }): Promise<SessionLinkOutlineResponse>;
  getSourceOutline?(req: {
    hostSessionId: string;
    offset?: number;
    limit?: number;
    charBudget?: number;
  }): Promise<SessionLinkOutlineResponse>;
  readSlice(req: SessionLinkReadSliceRequest): Promise<SessionSliceOutput>;
  materializeReadLinks(
    hostSessionId: string,
    links: readonly SessionLinkDraftItem[],
    totalBudget?: number,
  ): Promise<string>;
  submitFromUi(req: SessionLinkSubmitUiRequest): Promise<SessionLinkDispatchAck>;
  peekClientNonceReplay?(hostSessionId: string, clientNonce: string): Promise<SessionLinkDispatchAck | undefined>;
  getState(): SessionLinkUiStateSnapshot;
  cancelLink(linkId: string): Promise<boolean>;
  dismissAlerts(sessionId?: string): void;
  setComposerPresence(sessionId: string, active: boolean): void;
  noteUserTyping?(sessionId: string): void;
  onSessionDeleted(sessionId: string): void;
  onSessionClosed(sessionId: string): void;
  onTurnEnded(sessionId: string): void;
}

export type SessionLinkRecordLookup = Pick<SessionLinkServicePort, 'getState'> & {
  engineOf?(sessionId: string): EngineId | undefined;
};
