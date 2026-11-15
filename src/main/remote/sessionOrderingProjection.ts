import type { EngineEventEnvelope, SessionMeta } from '@shared/types';
import { isRemoteEventVisible } from '@shared/remote';
import { log } from '../log/logger';

type DispatchAbortedPayload = { sessionId: string } & Omit<Extract<EngineEventEnvelope['event'], { type: 'session.dispatchAborted' }>, 'type'>;

interface SessionOrderingSink {
  invalidate(sessionId: string): void;
  dispatchAborted(payload: DispatchAbortedPayload): void;
}

export function ingestIsolatedBatch(batch: readonly EngineEventEnvelope[], handle: (env: EngineEventEnvelope) => void): void {
  for (const env of batch) {
    try {
      handle(env);
    } catch (err) {
      log.warn('remote', 'ingest failed', { sessionId: env?.sessionId, type: env?.event?.type }, err instanceof Error ? err : undefined);
    }
  }
}

export function projectEnvelopeResync(
  meta: SessionMeta | undefined,
  env: EngineEventEnvelope,
  sink: { invalidateRuntime(sessionId: string): void; markUpdated(sessionId: string): void; invalidate(sessionId: string): void },
): void {
  if (!env.resync) return;
  sink.invalidateRuntime(env.sessionId);
  sink.markUpdated(env.sessionId);
  if (meta && isRemoteEventVisible(meta)) sink.invalidate(env.sessionId);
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
