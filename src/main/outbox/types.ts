/**
 * Outbox Domain Types - Separated persistence format from renderer state
 */

export interface OutboxMessage {
  id: string;
  text: string;
  attachments?: string[];
  selections?: Array<{ kind: string; range?: [number, number]; instructions: string }>;
  steering?: boolean;
  steerAcked?: boolean;
  goal?: boolean;
  source?: 'user' | 'cron' | 'auto' | 'remote';
  createdAt: number;
  scheduledAt?: number;
}

export interface OutboxSnapshot {
  messages: OutboxMessage[];
  lastSyncAt: number;
}
