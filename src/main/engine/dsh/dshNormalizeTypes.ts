/**
 * dshNormalizeTypes —— DSH wire 帧与归一化内部事件类型定义。
 * 从 dshNormalize.ts 抽出以保持单向依赖，所有公开类型仍由 dshNormalize.ts 统一导出。
 */

export interface DshTokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
}

export interface DshQuestion {
  id: string;
  question: string;
  header?: string;
  detail?: string;
  options: Array<{ label: string; description?: string }>;
  multiSelect?: boolean;
  intent?: { kind: string; approve?: string };
}

export interface DshModelSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

export interface DshContextPressure {
  used?: number;
  size?: number;
}

export type DshTurnEndReason =
  | 'completed'
  | 'aborted'
  | 'blocked'
  | 'error'
  | 'max-tokens'
  | 'interrupted'
  | 'forked'
  | 'unknown';

export interface DshImageAttachmentRef {
  attachmentId: string;
  mediaType: string;
  bytes: number;
  width: number;
  height: number;
  name?: string;
}

export interface DshDroppedImage {
  reason: 'malformed';
}

export type DshGoalProjection = {
  objective: string;
  status: 'active' | 'paused' | 'blocked' | 'complete';
  tokensUsed: number;
  timeUsedSeconds: number;
  roundsStarted?: number;
  maxGoalRounds?: number;
  createdAtMs?: number;
  updatedAtMs?: number;
};

export type DshTodoProjectionItem = {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
};

export type DshNormalizedEvent =
  | {
      kind: 'followSnapshot';
      sessionId: string;
      cursor: number;
      events: DshNormalizedEvent[];
      hasMore?: boolean;
      modelSelection?: DshModelSelection | null;
      contextPressure?: DshContextPressure | null;
      agentPresetProjection?: string;
      goalProjection?: DshGoalProjection | null;
      todosProjection?: DshTodoProjectionItem[] | null;
      planProjection?: { active: boolean } | null;
    }
  | { kind: 'turnStart'; sessionId: string; turn: number; seq?: number; time?: number }
  | { kind: 'turnEnd'; sessionId: string; turn: number; reason: DshTurnEndReason; errorMessage?: string; errorCode?: string; seq?: number; time?: number }
  | { kind: 'textDelta'; sessionId: string; text: string; attemptId?: string; seq?: number; time?: number }
  | { kind: 'thinkingDelta'; sessionId: string; text: string; attemptId?: string; seq?: number; time?: number }
  | { kind: 'assistantBaseline'; sessionId: string; attemptId?: string; text: string; thinking: string }
  | {
      kind: 'assistantSettled';
      sessionId: string;
      turn: number;
      step: number;
      text: string;
      thinking: string;
      usage?: DshTokenUsage;
      seq?: number;
      time?: number;
    }
  | {
      kind: 'userMessage';
      sessionId: string;
      messageId: string;
      rpcId?: string;
      goalRound?: number;
      sourceKind?: string;
      sourceSummary?: string;
      senderSessionId?: string;
      text?: string;
      seq?: number;
      time?: number;
    }
  | {
      kind: 'inboxSpliced';
      sessionId: string;
      target: string;
      inserted: Array<{ id: string; rpcId?: string }>;
      removedCount?: number;
      outcome?: string;
      seq?: number;
      time?: number;
    }
  | { kind: 'toolCall'; sessionId: string; callId: string; name: string; argumentsText: string; seq?: number; time?: number }
  | {
      kind: 'toolResult';
      sessionId: string;
      callId: string;
      isError: boolean;
      text: string;
      meta?: unknown;
      images?: DshImageAttachmentRef[];
      droppedImages?: DshDroppedImage[];
      seq?: number;
      time?: number;
    }
  | { kind: 'usage'; sessionId: string; usage: DshTokenUsage; seq?: number; time?: number }
  | { kind: 'requestContext'; sessionId: string; provider: string; model: string; contextWindow?: number; seq?: number; time?: number }
  | { kind: 'goalChange'; sessionId: string; operation: string; goal: DshGoalProjection | null }
  | { kind: 'subagentCatalog'; sessionId: string; childId: string; childCreatedAt?: number; mode: string; label?: string; name?: string; seq?: number; time?: number }
  | { kind: 'subagentSettled'; sessionId: string; childId: string; summary: string; text: string; seq?: number; time?: number }
  | { kind: 'approvalRequested'; sessionId: string; eventId: string; toolName: string; callId?: string; reason?: string }
  | { kind: 'questionRequested'; sessionId: string; eventId: string; questions: DshQuestion[] }
  | { kind: 'waterfallCancelled'; sessionId: string; eventId: string }
  | { kind: 'eventsReset' }
  | { kind: 'agentError'; sessionId: string; message: string }
  | { kind: 'todoWrite'; sessionId: string; todos: DshTodoProjectionItem[]; seq?: number; time?: number }
  | { kind: 'planMode'; sessionId: string; active: boolean; seq?: number; time?: number }
  | { kind: 'compactionStart'; sessionId: string; compactionId: string; sourceCommandId?: string; seq?: number; time?: number }
  | { kind: 'compactionEnd'; sessionId: string; compactionId: string; sourceCommandId?: string; error?: string; seq?: number; time?: number }
  | { kind: 'workflowRunStart'; sessionId: string; runId: string; name: string; seq?: number; time?: number }
  | { kind: 'workflowAgentStart'; sessionId: string; runId: string; memberSeq: number; label: string; phase?: string; childId: string; seq?: number; time?: number }
  | { kind: 'workflowAgentEnd'; sessionId: string; runId: string; memberSeq: number; outcome: string; seq?: number; time?: number }
  | { kind: 'workflowRunEnd'; sessionId: string; runId: string; stopReason: string; seq?: number; time?: number }
  | {
      kind: 'retryScheduled';
      sessionId: string;
      retryId: string;
      turn: number;
      step: number;
      provider: string;
      mode: string;
      retry: number;
      maxRetries?: number;
      delayMs?: number;
      failureMessage?: string;
      failureCode?: string;
      seq?: number;
      time?: number;
    }
  | { kind: 'streamError'; sessionId?: string; message: string }
  | { kind: 'unknown'; sessionId?: string; frameType: string; raw: unknown };

export type DshEventsItem =
  | DshNormalizedEvent
  | { kind: 'ready'; clientId: string; home?: string }
  | { kind: 'catalogSignal'; event: string }
  | { kind: 'commandsChange' }
  | { kind: 'pluginsChange'; reason: string };
