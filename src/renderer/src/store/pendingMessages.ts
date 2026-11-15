import type { PromptOrigin, UnifiedMessage } from '@shared/types';
import type { ChatState } from './chatStore';
import { rlog } from '../log/logger';

type SetFn = (fn: (s: ChatState) => Partial<ChatState>) => void;
type GetFn = () => ChatState;
type PendingState = Pick<ChatState, 'pendingMessages'>;

export function appendPendingMessage(state: PendingState, sessionId: string, message: UnifiedMessage): PendingState {
  return {
    pendingMessages: {
      ...(state.pendingMessages ?? {}),
      [sessionId]: [...(state.pendingMessages?.[sessionId] ?? []), message],
    },
  };
}

export function removePendingMessage(state: PendingState, sessionId: string, messageId: string): PendingState {
  const current = state.pendingMessages?.[sessionId] ?? [];
  if (!current.some((m) => m.id === messageId)) return state;
  return {
    pendingMessages: {
      ...(state.pendingMessages ?? {}),
      [sessionId]: current.filter((m) => m.id !== messageId),
    },
  };
}

export function confirmPendingMessages(state: PendingState, sessionId: string, persistedIds: ReadonlySet<string>): PendingState {
  return {
    pendingMessages: {
      ...(state.pendingMessages ?? {}),
      [sessionId]: (state.pendingMessages?.[sessionId] ?? []).filter((m) => !persistedIds.has(m.id)),
    },
  };
}

const missingAnchorHydrationTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function scheduleMissingAnchorHydration(get: GetFn, sessionId: string, afterId: string): void {
  if (missingAnchorHydrationTimers.has(sessionId)) return;
  const timer = setTimeout(() => {
    missingAnchorHydrationTimers.delete(sessionId);
    rlog.warn('chat', 'message op anchor missing; forcing authoritative hydration', { sessionId, afterId });
    get().hydrateSession(sessionId, { force: true });
  }, 50);
  missingAnchorHydrationTimers.set(sessionId, timer);
}

export function applySessionDispatchAborted(
  set: SetFn,
  get: GetFn,
  payload: { sessionId: string; messageId?: string; origin: PromptOrigin },
): void {
  const { sessionId, messageId } = payload;
  if (payload.origin !== 'user') return;
  const ui = get().ui[sessionId];
  const pending = get().pendingMessages?.[sessionId] ?? [];
  if (!ui && pending.length === 0) return;
  const target = messageId
    ? pending.find((m) => m.kind === 'user' && m.id === messageId) ?? ui?.messages.find((m) => m.kind === 'user' && m.id === messageId)
    : undefined;
  if (messageId) {
    set((s) => removePendingMessage(s, sessionId, messageId));
    if (ui) {
      set((s) => ({
        ui: {
          ...s.ui,
          [sessionId]: { ...ui, messages: ui.messages.filter((m) => m.id !== messageId) },
        },
      }));
    }
  }
  if (!target || target.kind !== 'user') return;
  if ((get().queues[sessionId] ?? []).some((q) => q.text === target.text && !q.steering)) return;
  set((s) => ({
    composerDrafts: {
      ...s.composerDrafts,
      [sessionId]: {
        text: target.text,
        attachments: target.attachments,
        selections: target.selections,
        nonce: Date.now(),
      },
    },
  }));
}
