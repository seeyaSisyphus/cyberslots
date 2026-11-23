import type { EngineEvent, EngineEventEnvelope, PromptOrigin, UnifiedMessage } from '@shared/types';
import { withoutXAgentDispatchId } from '@shared/xagentDispatch';
import type { ChatState } from './chatStoreTypes';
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

export function triggerFoldResyncIfNeeded(get: GetFn, sessionId: string, eventType: EngineEvent['type'], resync?: true): void {
  if (!resync || !get().ui[sessionId]?.hydrated) return;
  rlog.warn('chat', 'message fold resync requested; rehydrate', { sessionId, type: eventType });
  get().hydrateSession(sessionId, { force: true });
}

type StreamDeltaEvent = Extract<EngineEvent, { type: 'text.delta' | 'thinking.delta' }>;

function isStreamDelta(event: EngineEvent): event is StreamDeltaEvent {
  return event.type === 'text.delta' || event.type === 'thinking.delta';
}

export function coalesceEngineEventEnvelopes(envelopes: EngineEventEnvelope[]): EngineEventEnvelope[] {
  const out: EngineEventEnvelope[] = [];
  for (const envelope of envelopes) {
    const prev = out[out.length - 1];
    const sameLane = (prev?.lane ?? 'session') === (envelope.lane ?? 'session');
    const sameEpoch = prev?.producerEpoch === envelope.producerEpoch;
    const monotonicOk =
      sameEpoch &&
      (prev?.seq === undefined || envelope.seq === undefined || envelope.seq > prev.seq);
    if (
      prev &&
      sameLane &&
      monotonicOk &&
      prev.sessionId === envelope.sessionId &&
      isStreamDelta(prev.event) &&
      isStreamDelta(envelope.event) &&
      prev.event.type === envelope.event.type &&
      prev.event.turnId === envelope.event.turnId
    ) {
      const ops = [...(prev.ops ?? []), ...(envelope.ops ?? [])];
      const digest = envelope.digest ?? prev.digest;
      const resync = prev.resync || envelope.resync;
      const lane = envelope.lane ?? prev.lane;
      const producerEpoch = envelope.producerEpoch ?? prev.producerEpoch;
      const seq = envelope.seq ?? prev.seq;
      const runtimePatch = envelope.runtimePatch ?? prev.runtimePatch;
      const carry = {
        ...(lane !== undefined ? { lane } : {}),
        ...(producerEpoch !== undefined ? { producerEpoch } : {}),
        ...(seq !== undefined ? { seq } : {}),
        ...(runtimePatch !== undefined ? { runtimePatch } : {}),
        ...(ops.length ? { ops } : {}),
        ...(digest ? { digest } : {}),
        ...(resync ? { resync: true as const } : {}),
      };
      if (prev.event.type === 'thinking.delta' && envelope.event.type === 'thinking.delta') {
        out[out.length - 1] = {
          sessionId: envelope.sessionId,
          ts: envelope.ts,
          event: {
            type: 'thinking.delta',
            turnId: envelope.event.turnId,
            text: prev.event.text + envelope.event.text,
            durationMs: envelope.event.durationMs ?? prev.event.durationMs,
          },
          ...carry,
        };
      } else {
        out[out.length - 1] = {
          sessionId: envelope.sessionId,
          ts: envelope.ts,
          event: {
            type: prev.event.type,
            turnId: envelope.event.turnId,
            text: prev.event.text + envelope.event.text,
          },
          ...carry,
        };
      }
      continue;
    }
    out.push(envelope);
  }
  return out;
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
        xagentDispatch: withoutXAgentDispatchId(target.xagentDispatch),
        nonce: Date.now(),
      },
    },
  }));
}
