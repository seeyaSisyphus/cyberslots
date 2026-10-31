/**
 * PromptCommandService - Simplified version using direct AttachmentStore API
 */

import { randomUUID } from 'node:crypto';
import type { SessionManager } from '../engine/SessionManager';

export interface SendMessageParams {
  sessionId: string;
  text: string;
  filePaths?: string[];
  goal?: boolean;
}

export interface EnqueueParams extends SendMessageParams {
  clientId?: string;
}

export class PromptCommandService {
  private readonly maxTextLength = 4009;
  
  constructor(
    private readonly sessions: SessionManager,
  ) {}

  async send(params: SendMessageParams): Promise<{ ok: true; messageId: string } | { ok: false; error: string }> {
    const { sessionId, text, goal } = params;

    if (text.length > this.maxTextLength) {
      return { ok: false, error: `text length ${text.length} exceeds limit ${this.maxTextLength}` };
    }

    // Simplified: just announce user directly without attachment planning
    // Full implementation would integrate with attachmentStore properly
    const nonce = randomUUID();
    
    try {
      this.sessions.announceUser(sessionId, text, undefined, nonce, { sentAsGoal: !!goal });
      return { ok: true, messageId: nonce };
    } catch (err: unknown) {
      return { ok: false, error: err instanceof Error ? err.message : 'send failed' };
    }
  }

  async enqueue(params: EnqueueParams): Promise<{ ok: true; queueId: string } | { ok: false; error: string }> {
    const { sessionId, text, goal, clientId } = params;

    if (text.length > this.maxTextLength) {
      return { ok: false, error: `text length ${text.length} exceeds limit ${this.maxTextLength}` };
    }

    const nonce = randomUUID();

    try {
      await this.sessions.enqueueRemote(sessionId, text, undefined, clientId ?? nonce, !!goal);
      return { ok: true, queueId: nonce };
    } catch (err: unknown) {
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
}
