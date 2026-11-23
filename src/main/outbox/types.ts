import type { ChatSelection, QueuedMessage } from '@shared/types';
import type { XAgentDispatchSpec } from '@shared/xagentDispatch';

export const MAX_OUTBOX_PER_SESSION = 200;

export type OutboxMessage = QueuedMessage;

export interface OutboxEnqueueInput {
  sessionId: string;
  id?: string;
  clientId?: string;
  text: string;
  attachments?: string[];
  selections?: ChatSelection[];
  xagentDispatch?: XAgentDispatchSpec;
  source?: QueuedMessage['source'];
  goal?: boolean;
  cronTaskName?: string;
  commandId?: string;
}

export type OutboxMoveDirection = 'up' | 'down' | number;

export interface OutboxStoreOptions {
  /** Path to `outbox.json`. Omit to run strictly in memory (unit tests). */
  filePath?: string;
  /** Debounce delay in ms before flushing mutations atomically to disk. Default 300ms. */
  debounceMs?: number;
  maxPerSession?: number;
  now?: () => number;
  newId?: () => string;
}

export type OutboxChangeListener = (sessionId: string, items: QueuedMessage[]) => void;
