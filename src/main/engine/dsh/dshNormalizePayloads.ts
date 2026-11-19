/**
 * dshNormalizePayloads —— DSH 会话事件载荷与投影切片归一化。
 * 从 dshNormalize.ts 抽出。
 */
import {
  isPlainRecord as isObj,
  optNum as numOr,
  optStr as strOr,
} from '@shared/jsonNarrow';
import { DSH_SESSION_EVENT_CATALOG } from './dialect';
import type {
  DshDroppedImage,
  DshGoalProjection,
  DshImageAttachmentRef,
  DshModelSelection,
  DshNormalizedEvent,
  DshQuestion,
  DshTodoProjectionItem,
  DshTokenUsage,
  DshTurnEndReason,
} from './dshNormalizeTypes';

const DSH_IMAGE_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

const KNOWN_IGNORED_SESSION_EVENTS = new Set(DSH_SESSION_EVENT_CATALOG.listKnownTypes().ignored);
const SUBAGENT_CLOSING_LEAD = 'Its closing message:';
const SUBAGENT_NO_CLOSING = 'It left no closing message.';

export function toolResultBodies(
  content: unknown[],
  block: Record<string, unknown> | undefined,
): unknown[] {
  const inner = block !== undefined && Array.isArray(block.content) ? block.content : [];
  return inner.length > 0 ? inner : content;
}

export function imagePartsOf(
  bodies: unknown[],
): { images: DshImageAttachmentRef[]; dropped: DshDroppedImage[] } {
  const images: DshImageAttachmentRef[] = [];
  const dropped: DshDroppedImage[] = [];
  for (const b of bodies) {
    if (!isObj(b) || b.type !== 'image') continue;
    const ref = parseImageAttachment(b.attachment);
    if (ref) images.push(ref);
    else dropped.push({ reason: 'malformed' });
  }
  return { images, dropped };
}

function parseImageAttachment(value: unknown): DshImageAttachmentRef | undefined {
  if (!isObj(value)) return undefined;
  const attachmentId = strOr(value.attachmentId);
  const mediaType = strOr(value.mediaType);
  if (!attachmentId || !mediaType || !DSH_IMAGE_MEDIA_TYPES.has(mediaType)) return undefined;
  const bytes = numOr(value.bytes);
  if (bytes === undefined || !Number.isInteger(bytes) || bytes < 0) return undefined;
  const width = numOr(value.width);
  const height = numOr(value.height);
  if (width === undefined || height === undefined || !Number.isInteger(width) || !Number.isInteger(height)) {
    return undefined;
  }
  if (width <= 0 || height <= 0) return undefined;
  const name = strOr(value.name);
  return { attachmentId, mediaType, bytes, width, height, ...(name === undefined ? {} : { name }) };
}

export function parseUsage(value: unknown): DshTokenUsage {
  const u = isObj(value) ? value : {};
  return {
    input: numOr(u.inputTokens) ?? 0,
    output: numOr(u.outputTokens) ?? 0,
    cacheRead: numOr(u.cacheReadTokens) ?? 0,
    cacheWrite: numOr(u.cacheWriteTokens) ?? 0,
    reasoning: numOr(u.reasoningTokens) ?? 0,
  };
}

export function parseModelSelection(value: unknown): DshModelSelection | null {
  if (!isObj(value)) return null;
  const pick = (v: unknown): DshModelSelection | null => {
    if (!isObj(v)) return null;
    const provider = strOr(v.provider);
    const model = strOr(v.model);
    return provider && model ? { provider, model, reasoningEffort: strOr(v.reasoningEffort) } : null;
  };
  return pick(value.next) ?? pick(value.lastUsed);
}

export function parseAgentPreset(value: unknown): string | undefined {
  if (typeof value === 'string') return strOr(value);
  if (!isObj(value)) return undefined;
  return strOr(value.preset);
}

export function parseTodosProjection(value: unknown): DshTodoProjectionItem[] | null {
  if (!Array.isArray(value)) return null;
  const todos: DshTodoProjectionItem[] = [];
  for (const item of value) {
    if (!isObj(item)) continue;
    const content = (strOr(item.content) ?? '').trim();
    if (!content) continue;
    const s = strOr(item.status) ?? '';
    todos.push({
      content,
      status: s === 'completed' ? 'completed' : s === 'in_progress' ? 'in_progress' : 'pending',
    });
  }
  return todos;
}

export function parsePlanProjection(value: unknown): { active: boolean } | null {
  if (!isObj(value)) return null;
  return { active: value.active === true };
}

export function parseGoalProjection(value: unknown): DshGoalProjection | null {
  if (!isObj(value)) return null;
  const g = isObj(value.goal) ? value.goal : undefined;
  if (!g) return null;
  return parseGoalFields(g, numOr(value.roundsStarted), numOr(value.createdAt), numOr(value.updatedAt), '');
}

function operationPhaseFallback(operation: string): string {
  switch (operation) {
    case 'pause':
      return 'paused';
    case 'block':
      return 'blocked';
    case 'complete':
      return 'complete';
    default:
      return 'active';
  }
}

function parseGoalFields(
  g: Record<string, unknown>,
  roundsStarted: number | undefined,
  createdAtMs: number | undefined,
  updatedAtMs: number | undefined,
  operation: string,
): DshGoalProjection | null {
  const objective = strOr(g.objective) ?? '';
  if (!objective) return null;
  const phase = strOr(g.phase) ?? operationPhaseFallback(operation);
  return {
    objective,
    status: phase === 'paused' || phase === 'blocked' || phase === 'complete' ? phase : 'active',
    tokensUsed: 0,
    timeUsedSeconds: 0,
    ...(roundsStarted === undefined ? {} : { roundsStarted }),
    ...(numOr(g.maxGoalRounds) === undefined ? {} : { maxGoalRounds: numOr(g.maxGoalRounds) }),
    ...(createdAtMs === undefined ? {} : { createdAtMs }),
    ...(updatedAtMs === undefined ? {} : { updatedAtMs }),
  };
}

export function parseQuestions(value: unknown): DshQuestion[] {
  if (!Array.isArray(value)) return [];
  const out: DshQuestion[] = [];
  for (const item of value) {
    if (!isObj(item)) continue;
    const question = strOr(item.question) ?? '';
    if (!question) continue;
    const options = (Array.isArray(item.options) ? item.options : [])
      .filter(isObj)
      .map((o) => ({ label: strOr(o.label) ?? '', description: strOr(o.description) }))
      .filter((o) => !!o.label);
    const rawIntent = isObj(item.intent) ? item.intent : undefined;
    const intentKind = rawIntent ? strOr(rawIntent.kind) : undefined;
    const intentApprove = rawIntent ? strOr(rawIntent.approve) : undefined;
    out.push({
      id: strOr(item.id) ?? '',
      question,
      header: strOr(item.header),
      detail: strOr(item.detail),
      options,
      multiSelect: item.multiSelect === true ? true : undefined,
      ...(intentKind ? { intent: { kind: intentKind, ...(intentApprove ? { approve: intentApprove } : {}) } } : {}),
    });
  }
  return out;
}

export function normalizeSessionEvent(
  sessionId: string,
  event: Record<string, unknown>,
): DshNormalizedEvent | null {
  const type = strOr(event.type) ?? '';
  const data = isObj(event.data) ? event.data : {};
  switch (type) {
    case 'turn/start':
      return { kind: 'turnStart', sessionId, turn: numOr(data.turn) ?? 0 };
    case 'turn/end':
      return normalizeTurnEnd(sessionId, data);
    case 'assistant/message':
      return normalizeAssistantMessage(sessionId, data);
    case 'user/message':
      return normalizeUserMessage(sessionId, event, data);
    case 'agent/inbox/spliced':
      return normalizeInboxSpliced(sessionId, event, data);
    case 'subagent/catalog':
      return normalizeSubagentCatalog(sessionId, data);
    case 'tool/call':
      return {
        kind: 'toolCall',
        sessionId,
        callId: strOr(data.callId) ?? '',
        name: strOr(data.name) ?? 'tool',
        argumentsText: typeof data.arguments === 'string' ? data.arguments : '',
      };
    case 'tool/result':
      return normalizeToolResult(sessionId, data);
    case 'request/context':
      return {
        kind: 'requestContext',
        sessionId,
        provider: strOr(data.provider) ?? '',
        model: strOr(data.model) ?? '',
        contextWindow: numOr(data.contextWindow),
      };
    case 'goal/change':
      return normalizeGoalChange(sessionId, data);
    case 'llm/retry':
      return normalizeRetryScheduled(sessionId, event, data);
    case 'todo/write':
      return normalizeTodoWrite(sessionId, event, data);
    case 'plan/mode':
      return { kind: 'planMode', sessionId, active: data.active === true };
    case 'compaction/start':
    case 'compaction/end': {
      const compactionId = strOr(data.compactionId) ?? '';
      if (!compactionId) {
        return { kind: 'unknown', sessionId, frameType: `event:${type}:no-compactionId`, raw: event };
      }
      const sourceCommandId = strOr(data.sourceCommandId);
      const source = sourceCommandId === undefined ? {} : { sourceCommandId };
      if (type === 'compaction/start') return { kind: 'compactionStart', sessionId, compactionId, ...source };
      const error = strOr(data.error);
      return { kind: 'compactionEnd', sessionId, compactionId, ...source, ...(error === undefined ? {} : { error }) };
    }
    case 'tool-workflow/run-start': {
      const runId = strOr(data.runId) ?? '';
      if (!runId) {
        return { kind: 'unknown', sessionId, frameType: 'event:tool-workflow/run-start:no-runId', raw: event };
      }
      return { kind: 'workflowRunStart', sessionId, runId, name: strOr(data.name) ?? '' };
    }
    case 'tool-workflow/agent-start': {
      const runId = strOr(data.runId) ?? '';
      const childId = strOr(data.childId) ?? '';
      const memberSeq = numOr(data.seq);
      if (!runId || !childId || memberSeq === undefined) {
        return { kind: 'unknown', sessionId, frameType: 'event:tool-workflow/agent-start:bad-payload', raw: event };
      }
      return {
        kind: 'workflowAgentStart',
        sessionId,
        runId,
        memberSeq,
        label: strOr(data.label) ?? '',
        ...(strOr(data.phase) === undefined ? {} : { phase: strOr(data.phase) }),
        childId,
      };
    }
    case 'tool-workflow/agent-end': {
      const runId = strOr(data.runId) ?? '';
      const memberSeq = numOr(data.seq);
      if (!runId || memberSeq === undefined) {
        return { kind: 'unknown', sessionId, frameType: 'event:tool-workflow/agent-end:bad-payload', raw: event };
      }
      return { kind: 'workflowAgentEnd', sessionId, runId, memberSeq, outcome: strOr(data.outcome) ?? '' };
    }
    case 'tool-workflow/run-end': {
      const runId = strOr(data.runId) ?? '';
      if (!runId) {
        return { kind: 'unknown', sessionId, frameType: 'event:tool-workflow/run-end:no-runId', raw: event };
      }
      return { kind: 'workflowRunEnd', sessionId, runId, stopReason: strOr(data.stopReason) ?? '' };
    }
    default:
      if (KNOWN_IGNORED_SESSION_EVENTS.has(type)) return null;
      return { kind: 'unknown', sessionId, frameType: `event:${type}`, raw: event };
  }
}

function normalizeUserMessage(
  sessionId: string,
  event: Record<string, unknown>,
  data: Record<string, unknown>,
): DshNormalizedEvent {
  const source = isObj(data.source) ? data.source : {};
  const kind = strOr(source.kind) ?? '';
  if (kind === 'subagent-settled') {
    const senderSessionId = strOr(source.senderSessionId) ?? '';
    if (!senderSessionId) {
      return { kind: 'unknown', sessionId, frameType: 'user/message:subagent-settled-no-sender', raw: event };
    }
    return {
      kind: 'subagentSettled',
      sessionId,
      childId: senderSessionId,
      summary: strOr(source.summary) ?? '',
      text: subagentSettlementBody(data),
    };
  }
  const goalRound = kind === 'goal' ? numOr(source.round) : undefined;
  const text = (Array.isArray(data.content) ? data.content : [])
    .filter(isObj)
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('\n');
  return {
    kind: 'userMessage',
    sessionId,
    messageId: strOr(data.id) ?? '',
    rpcId: strOr(source.rpcId),
    ...(text ? { text } : {}),
    ...(goalRound === undefined ? {} : { goalRound }),
    ...(kind ? { sourceKind: kind } : {}),
    ...(strOr(source.summary) === undefined ? {} : { sourceSummary: strOr(source.summary) }),
    ...(strOr(source.senderSessionId) === undefined ? {} : { senderSessionId: strOr(source.senderSessionId) }),
  };
}

function normalizeInboxSpliced(
  sessionId: string,
  event: Record<string, unknown>,
  data: Record<string, unknown>,
): DshNormalizedEvent {
  const target = strOr(data.target);
  if (!target || !Array.isArray(data.inserted)) {
    return { kind: 'unknown', sessionId, frameType: 'event:agent/inbox/spliced:bad-payload', raw: event };
  }
  const inserted: Array<{ id: string; rpcId?: string }> = [];
  for (const item of data.inserted) {
    if (!isObj(item)) continue;
    const id = strOr(item.id);
    if (!id) continue;
    const source = isObj(item.source) ? item.source : {};
    const rpcId = strOr(source.rpcId);
    inserted.push({ id, ...(rpcId === undefined ? {} : { rpcId }) });
  }
  const removedCount = numOr(data.removedCount);
  const outcome = strOr(data.outcome);
  return {
    kind: 'inboxSpliced',
    sessionId,
    target,
    inserted,
    ...(removedCount === undefined ? {} : { removedCount }),
    ...(outcome === undefined ? {} : { outcome }),
  };
}

function normalizeTodoWrite(
  sessionId: string,
  event: Record<string, unknown>,
  data: Record<string, unknown>,
): DshNormalizedEvent {
  if (!Array.isArray(data.todos)) {
    return { kind: 'unknown', sessionId, frameType: 'event:todo/write:bad-payload', raw: event };
  }
  const todos: DshTodoProjectionItem[] = [];
  for (const item of data.todos) {
    if (!isObj(item)) continue;
    const content = (strOr(item.content) ?? '').trim();
    if (!content) continue;
    const s = strOr(item.status) ?? '';
    todos.push({
      content,
      status: s === 'completed' ? 'completed' : s === 'in_progress' ? 'in_progress' : 'pending',
    });
  }
  return { kind: 'todoWrite', sessionId, todos };
}

function normalizeGoalChange(sessionId: string, data: Record<string, unknown>): DshNormalizedEvent {
  const operation = strOr(data.operation) ?? '';
  if (operation === 'clear') {
    return { kind: 'goalChange', sessionId, goal: null, operation };
  }
  const g = isObj(data.goal) ? data.goal : undefined;
  if (!g) return { kind: 'goalChange', sessionId, goal: null, operation };
  const goal = parseGoalFields(g, numOr(data.roundsStarted), numOr(data.createdAt), numOr(data.updatedAt), operation);
  if (!goal) return { kind: 'goalChange', sessionId, goal: null, operation };
  return { kind: 'goalChange', sessionId, operation, goal };
}

function normalizeSubagentCatalog(sessionId: string, data: Record<string, unknown>): DshNormalizedEvent | null {
  const childId = strOr(data.childId) ?? '';
  if (!childId) return null;
  return {
    kind: 'subagentCatalog',
    sessionId,
    childId,
    childCreatedAt: numOr(data.childCreatedAt),
    mode: strOr(data.mode) ?? 'unknown',
    label: strOr(data.label),
    name: strOr(data.name),
  };
}

function subagentSettlementBody(data: Record<string, unknown>): string {
  const blocks = (Array.isArray(data.content) ? data.content : [])
    .filter(isObj)
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string);
  if (blocks.length === 0) return '';
  const source = isObj(data.source) ? data.source : {};
  const summary = strOr(source.summary) ?? '';
  let rest = blocks[0] === summary ? blocks.slice(1) : blocks;
  if (rest[0] === SUBAGENT_CLOSING_LEAD) rest = rest.slice(1);
  else if (rest[0] === SUBAGENT_NO_CLOSING) rest = rest.slice(1);
  return rest.join('\n').trim();
}

function normalizeTurnEnd(sessionId: string, data: Record<string, unknown>): DshNormalizedEvent {
  const reason = isObj(data.reason) ? data.reason : {};
  const kind = strOr(reason.kind) ?? '';
  let errorMessage: string | undefined;
  let errorCode: string | undefined;
  if (kind === 'error') {
    const failure = isObj(reason.error) ? reason.error : {};
    errorMessage = strOr(failure.message) ?? 'unknown engine error';
    errorCode = strOr(failure.code);
  }
  const mapped: DshTurnEndReason =
    kind === 'completed' ||
    kind === 'aborted' ||
    kind === 'blocked' ||
    kind === 'error' ||
    kind === 'max-tokens' ||
    kind === 'interrupted' ||
    kind === 'forked'
      ? kind
      : 'unknown';
  return {
    kind: 'turnEnd',
    sessionId,
    turn: numOr(data.turn) ?? 0,
    reason: mapped,
    errorMessage,
    ...(errorCode === undefined ? {} : { errorCode }),
  };
}

function normalizeRetryScheduled(
  sessionId: string,
  event: Record<string, unknown>,
  data: Record<string, unknown>,
): DshNormalizedEvent {
  const retryId = strOr(data.retryId) ?? '';
  const retry = numOr(data.retry);
  if (!retryId || retry === undefined) {
    return { kind: 'unknown', sessionId, frameType: 'event:llm/retry:bad-payload', raw: event };
  }
  const failure = isObj(data.failure) ? data.failure : {};
  const maxRetries = numOr(data.maxRetries);
  const delayMs = numOr(data.delayMs);
  const failureMessage = strOr(failure.message);
  const failureCode = strOr(failure.code);
  return {
    kind: 'retryScheduled',
    sessionId,
    retryId,
    turn: numOr(data.turn) ?? 0,
    step: numOr(data.step) ?? 0,
    provider: strOr(data.provider) ?? '',
    mode: strOr(data.mode) ?? '',
    retry,
    ...(maxRetries === undefined ? {} : { maxRetries }),
    ...(delayMs === undefined ? {} : { delayMs }),
    ...(failureMessage === undefined ? {} : { failureMessage }),
    ...(failureCode === undefined ? {} : { failureCode }),
  };
}

function normalizeAssistantMessage(sessionId: string, data: Record<string, unknown>): DshNormalizedEvent {
  const message = isObj(data.message) ? data.message : {};
  let text = '';
  let thinking = '';
  for (const block of Array.isArray(message.content) ? message.content : []) {
    if (!isObj(block) || typeof block.text !== 'string') continue;
    if (block.type === 'text') text += block.text;
    else if (block.type === 'reasoning') thinking += block.text;
  }
  return {
    kind: 'assistantSettled',
    sessionId,
    turn: numOr(data.turn) ?? 0,
    step: numOr(data.step) ?? 0,
    text,
    thinking,
    usage: isObj(data.usage) ? parseUsage(data.usage) : undefined,
  };
}

function normalizeToolResult(sessionId: string, data: Record<string, unknown>): DshNormalizedEvent {
  const message = isObj(data.message) ? data.message : {};
  const content = Array.isArray(message.content) ? message.content : [];
  const block = content.find(isObj);
  const source = isObj(message.source) ? message.source : {};
  const callId =
    strOr(message.toolCallId) ??
    strOr(source.callId) ??
    (block === undefined ? undefined : strOr(block.toolCallId)) ??
    '';
  const bodies = toolResultBodies(content, block);
  const text = bodies
    .filter(isObj)
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('\n');
  const { images, dropped } = imagePartsOf(bodies);
  return {
    kind: 'toolResult',
    sessionId,
    callId,
    isError: message.isError === true || (block !== undefined && block.isError === true) || isObj(data.error),
    text,
    meta: data.meta,
    ...(images.length ? { images } : {}),
    ...(dropped.length ? { droppedImages: dropped } : {}),
  };
}
