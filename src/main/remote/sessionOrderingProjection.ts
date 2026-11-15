import type { EngineEventEnvelope, SessionMeta } from '@shared/types';
import { isRemoteEventVisible } from '@shared/remote';

type DispatchAbortedPayload = { sessionId: string } & Omit<Extract<EngineEventEnvelope['event'], { type: 'session.dispatchAborted' }>, 'type'>;

interface SessionOrderingSink {
  invalidate(sessionId: string): void;
  dispatchAborted(payload: DispatchAbortedPayload): void;
}

export function projectSessionOrderingEvent(meta: SessionMeta | undefined, env: EngineEventEnvelope, sink: SessionOrderingSink): void {
  if (!meta || !isRemoteEventVisible(meta)) return;
  const event = env.event;
  if (event.type === 'user.echo' || event.type === 'session.noteAppended') {
    sink.invalidate(env.sessionId);
    return;
  }
  if (event.type === 'session.dispatchAborted') {
    sink.dispatchAborted({
      sessionId: env.sessionId,
      ...(event.messageId ? { messageId: event.messageId } : {}),
      origin: event.origin,
      persisted: event.persisted,
      phase: event.phase,
    });
  }
}
