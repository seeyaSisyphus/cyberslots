import type { ChatSelection, QueuedMessage, WebDebugCard } from '@shared/types';
import type { SessionLinkDraftItem, SessionLinkPromptMeta } from '@shared/sessionLink';
import type { XAgentDispatchSpec } from '@shared/xagentDispatch';

export const MAX_OUTBOX_PER_SESSION = 200;

export type OutboxMessage = QueuedMessage;

export interface OutboxEnqueueInput {
  sessionId: string;
  id?: string;
  clientId?: string;
  text: string;
  displayText?: string;
  attachments?: string[];
  selections?: ChatSelection[];
  webDebugCard?: WebDebugCard;
  xagentDispatch?: XAgentDispatchSpec;
  sessionLinks?: SessionLinkDraftItem[];
  sessionLink?: SessionLinkPromptMeta;
  dispatchContext?: string;
  source?: QueuedMessage['source'];
  unattendedAuto?: boolean;
  goal?: boolean;
  cronTaskName?: string;
  modelId?: string;
  effort?: string;
  commandId?: string;
  /** 空闲且存在停止/错误扣留闩锁时，用户主动提交新条目允许解除闩锁并按 FIFO 派发既有队首。 */
  resumeHeldQueue?: boolean;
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
