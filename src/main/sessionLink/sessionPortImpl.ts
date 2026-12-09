/**
 * sessionPortImpl — 将 SessionManager / SettingsStore / SessionDispatchAppService
 * 适配为 SessionLink 领域层窄端口（D4/D11：仅对 `engine/` 使用 `import type`）。
 */

import type { UnifiedMessage } from '@shared/types';
import { DEFAULT_SESSION_LINK_SETTINGS, sanitizeSessionLinkSettings } from '@shared/sessionLink';
import type { SessionDispatchAppService } from '../app/sessionDispatch';
import type { SettingsStore } from '../config/settings';
import type { SessionManager } from '../engine/SessionManager';
import { log } from '../log/logger';
import type { SessionLinkSessionPort, SessionLinkSettingsPort } from './ports';
import { safeSessionLinkError } from './sessionLinkReturnHelpers';

export function createSessionLinkSessionPort(
  sessions: SessionManager,
  getDispatch?: () => SessionDispatchAppService | undefined,
): SessionLinkSessionPort {
  return {
    list() {
      return sessions.list();
    },
    metaOf(sessionId: string) {
      return sessions.metaOf(sessionId);
    },
    hasSession(sessionId: string): boolean {
      return Boolean(sessions.metaOf(sessionId));
    },
    getMessages(sessionId: string): UnifiedMessage[] {
      return sessions.getMessages(sessionId);
    },
    peekCachedMessages(sessionId: string): UnifiedMessage[] | undefined {
      return sessions.peekCachedMessages(sessionId);
    },
    getMessagesAsync(sessionId: string): Promise<UnifiedMessage[]> {
      return sessions.getMessagesAsync(sessionId);
    },
    isUserStopped(sessionId: string): boolean {
      return sessions.isUserStopped(sessionId);
    },
    isErrorHeld(sessionId: string): boolean {
      return sessions.isErrorHeld(sessionId);
    },
    isSessionBusy(sessionId: string): boolean {
      return sessions.isSessionBusy(sessionId);
    },
    isDispatching(sessionId: string): boolean {
      return sessions.isDispatching(sessionId);
    },
    outboxList(sessionId: string) {
      return sessions.outboxList(sessionId);
    },
    outboxRemove(sessionId: string, itemId: string): boolean {
      const res = sessions.outboxRemove(sessionId, itemId);
      if (!res.removed) return false;
      try {
        sessions.outboxFlushSyncOrThrow?.();
      } catch (err) {
        log.warn('sessionLink', 'failed flushing outbox after link cancel/remove', {
          sessionId,
          itemId,
          error: safeSessionLinkError(err),
        });
      }
      return true;
    },
    automatedPromptBlockingStatus(sessionId: string) {
      return sessions.automatedPromptBlockingStatus(sessionId);
    },
    appendSystemNote(sessionId: string, note: UnifiedMessage): Promise<void> {
      return sessions.appendSystemNote(sessionId, note);
    },
    prompt(input) {
      const dispatch = getDispatch?.();
      if (dispatch) {
        return dispatch.prompt({
          sessionId: input.sessionId,
          text: input.text,
          attachments: input.attachments,
          effort: input.effort,
          userMessageId: input.userMessageId,
          origin: input.origin,
          selections: input.selections,
          displayText: input.displayText,
          sessionLinks: input.sessionLinks,
          sessionLink: input.sessionLink,
          dispatchContext: input.dispatchContext,
          commandId: input.commandId,
          skipAutoTitle: input.skipAutoTitle,
          ack: input.ack,
        });
      }
      return sessions.prompt(
        input.sessionId,
        input.text,
        input.attachments,
        input.effort,
        input.userMessageId,
        input.origin ?? 'user',
        {
          ...(input.selections?.length ? { selections: input.selections } : {}),
          ...(input.displayText !== undefined ? { displayText: input.displayText } : {}),
          ...(input.sessionLinks?.length ? { sessionLinks: input.sessionLinks } : {}),
          ...(input.sessionLink ? { sessionLink: input.sessionLink } : {}),
          ...(input.dispatchContext ? { dispatchContext: input.dispatchContext } : {}),
        },
        input.ack,
        false,
        input.commandId,
      );
    },
    async enqueuePrompt(input) {
      const enq = await sessions.outboxEnqueue({
        sessionId: input.sessionId,
        id: input.clientId,
        clientId: input.clientId,
        text: input.text,
        ...(input.displayText !== undefined ? { displayText: input.displayText } : {}),
        attachments: input.attachments,
        ...(input.effort ? { effort: input.effort } : {}),
        selections: input.selections,
        sessionLinks: input.sessionLinks,
        sessionLink: input.sessionLink,
        dispatchContext: input.dispatchContext,
        ...(input.source ? { source: input.source } : {}),
        commandId: input.commandId,
      });
      try {
        sessions.outboxFlushSyncOrThrow?.();
      } catch (err) {
        const queuedId = enq?.enqueued?.id ?? input.clientId;
        if (queuedId) {
          try {
            sessions.outboxRemove(input.sessionId, queuedId);
          } catch {
            /* ignore cleanup error */
          }
        }
        throw err;
      }
    },
    onCommandSettled(commandId, listener) {
      return sessions.commandCausality.onSettled(commandId, (s) => {
        const status =
          s.reason === 'completed'
            ? 'done'
            : s.reason === 'aborted'
              ? 'aborted'
              : s.reason === 'error' || s.reason === 'dropped'
                ? 'error'
                : 'cancelled';
        listener({
          status,
          ...(s.turnId !== undefined ? { turnId: s.turnId } : {}),
          ...(s.error ? { error: s.error } : {}),
        });
      });
    },
  };
}

export function createSessionLinkSettingsPort(settings: SettingsStore): SessionLinkSettingsPort {
  return {
    get() {
      return sanitizeSessionLinkSettings(settings.get().sessionLink ?? DEFAULT_SESSION_LINK_SETTINGS);
    },
    getSettings() {
      return settings.get();
    },
    getLanguage() {
      return settings.get().language === 'en' ? 'en' : 'zh';
    },
  };
}
