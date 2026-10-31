/**
 * QueueCommandService - Shared queue dispatch logic for desktop IPC & mobile RPC
 */

import type { SessionManager } from '../engine/SessionManager';
import type { RemoteQueuedItem } from '@shared/remote';

export interface EnqueueParams {
  sessionId: string;
  text: string;
  attachmentPaths?: string[];
  clientId: string;
  goal?: boolean;
}

export class QueueCommandService {
  constructor(
    private readonly sessions: SessionManager,
  ) {}

  async enqueue(params: EnqueueParams): Promise<{ ok: true; queueId: string } | { ok: false; error: string }> {
    const { sessionId, text, attachmentPaths = [], clientId, goal } = params;

    try {
      await this.sessions.enqueueRemote(sessionId, text, attachmentPaths.length ? attachmentPaths : undefined, clientId, !!goal);
      return { ok: true, queueId: clientId };
    } catch (err: unknown) {
      if (err instanceof Error && (err.message.includes('busy') || err.message.includes('dispatching'))) {
        return { ok: false, error: 'system busy: cannot enqueue while sending' };
      }
      return { ok: false, error: err instanceof Error ? err.message : 'enqueue failed' };
    }
  }

  async steerQueued(sessionId: string, id: string, text: string): Promise<{ ok: true } | { ok: false; error: string }> {
    try {
      await this.sessions.steerRemoteQueued(sessionId, id, text);
      return { ok: true };
    } catch (err: unknown) {
      return { ok: false, error: err instanceof Error ? err.message : 'steer failed' };
    }
  }

  async removeQueued(sessionId: string, id: string): Promise<{ ok: true } | { ok: false; error: string }> {
    try {
      await this.sessions.removeRemoteQueued(sessionId, id);
      return { ok: true };
    } catch (err: unknown) {
      return { ok: false, error: err instanceof Error ? err.message : 'remove failed' };
    }
  }

  async moveQueued(sessionId: string, id: string, toIndex: number): Promise<{ ok: true } | { ok: false; error: string }> {
    try {
      await this.sessions.moveRemoteQueued(sessionId, id, toIndex);
      return { ok: true };
    } catch (err: unknown) {
      return { ok: false, error: err instanceof Error ? err.message : 'move failed' };
    }
  }
}
