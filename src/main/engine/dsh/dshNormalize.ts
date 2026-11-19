/**
 * dshNormalize — DSH（deepseek-harness）wire 帧与会话事件归一化。
 *
 * 从 `protocol.ts` 拆出（保持纯函数、无 electron/logger 依赖），所有归一化类型
 * 与入口仍由 `protocol.ts` 统一 re-export。
 */
import {
  isPlainRecord as isObj,
  optNum as numOr,
  optStr as strOr,
} from '@shared/jsonNarrow';
import {
  DSH_CHUNK_CATALOG,
  DSH_EMIT_CATALOG,
} from './dialect';
import {
  normalizeSessionEvent,
  parseAgentPreset,
  parseGoalProjection,
  parseModelSelection,
  parsePlanProjection,
  parseQuestions,
  parseTodosProjection,
  parseUsage,
} from './dshNormalizePayloads';
import type {
  DshContextPressure,
  DshDroppedImage,
  DshEventsItem,
  DshImageAttachmentRef,
  DshModelSelection,
  DshNormalizedEvent,
  DshQuestion,
  DshTokenUsage,
  DshTurnEndReason,
} from './dshNormalizeTypes';

export type {
  DshContextPressure,
  DshDroppedImage,
  DshEventsItem,
  DshImageAttachmentRef,
  DshModelSelection,
  DshNormalizedEvent,
  DshQuestion,
  DshTokenUsage,
  DshTurnEndReason,
};

const KNOWN_IGNORED_CHUNKS = new Set(DSH_CHUNK_CATALOG.listKnownTypes().ignored);
const DSH_CATALOG_SIGNAL_EVENTS = new Set([
  'llm/adapters-updated',
  'llm/models-updated',
  'settings/document-updated',
]);
const KNOWN_IGNORED_EMITS = new Set(DSH_EMIT_CATALOG.listKnownTypes().ignored);

export function normalizeEventsItem(value: unknown): DshEventsItem | null {
  if (!isObj(value)) return null;
  switch (value.type) {
    case 'ready':
      return {
        kind: 'ready',
        clientId: strOr(value.clientId) ?? '',
        home: isObj(value.host) ? strOr(value.host.home) : undefined,
      };
    case 'emit': {
      const event = strOr(value.event) ?? '';
      if (DSH_CATALOG_SIGNAL_EVENTS.has(event)) return { kind: 'catalogSignal', event };
      if (event === 'commands/change') return { kind: 'commandsChange' };
      if (event === 'plugin-manager/changed') {
        const args = Array.isArray(value.args) ? value.args : [];
        const change = isObj(args[0]) ? args[0] : {};
        return { kind: 'pluginsChange', reason: strOr(change.reason) ?? 'unknown' };
      }
      if (event === 'api-session/error') {
        const args = Array.isArray(value.args) ? value.args : [];
        return { kind: 'agentError', sessionId: strOr(args[0]) ?? '', message: strOr(args[1]) ?? 'agent error' };
      }
      if (KNOWN_IGNORED_EMITS.has(event)) return null;
      return { kind: 'unknown', frameType: `emit:${event}`, raw: value };
    }
    case 'waterfall': {
      const event = strOr(value.event) ?? '';
      const eventId = strOr(value.eventId) ?? '';
      const sessionId = strOr(value.agentId) ?? '';
      const request = isObj(value.request) ? value.request : {};
      if (!eventId || !sessionId) {
        return { kind: 'unknown', frameType: `waterfall:${event}:missing-id`, raw: value };
      }
      if (event === 'approval/request') {
        return {
          kind: 'approvalRequested',
          sessionId,
          eventId,
          toolName: strOr(request.toolName) ?? 'tool',
          callId: strOr(request.callId),
          reason: strOr(request.reason),
        };
      }
      if (event === 'user-questions/request') {
        return { kind: 'questionRequested', sessionId, eventId, questions: parseQuestions(request.questions) };
      }
      return { kind: 'unknown', frameType: `waterfall:${event}`, raw: value };
    }
    case 'cancel': {
      const eventId = strOr(value.eventId) ?? '';
      return eventId ? { kind: 'waterfallCancelled', sessionId: '', eventId } : null;
    }
    default:
      return { kind: 'unknown', frameType: `events:${String(value.type)}`, raw: value };
  }
}

export function normalizeFollowItem(sessionId: string, value: unknown): DshNormalizedEvent | null {
  if (!isObj(value)) return null;
  if (value.type === 'snapshot') {
    const projections = isObj(value.projections) ? value.projections : {};
    const values = isObj(projections.values) ? projections.values : {};
    const modelSelection = 'modelSelection' in values ? parseModelSelection(values.modelSelection) : undefined;
    const contextPressure = 'contextPressure' in values ? parseContextPressure(values.contextPressure) : undefined;
    const agentPresetProjection = 'agentPreset' in values ? parseAgentPreset(values.agentPreset) : undefined;
    const goalProjection = 'goal' in values ? parseGoalProjection(values.goal) : undefined;
    const todosProjection = 'todos' in values ? parseTodosProjection(values.todos) : undefined;
    const planProjection = 'plan' in values ? parsePlanProjection(values.plan) : undefined;
    const events: DshNormalizedEvent[] = [];
    for (const record of Array.isArray(value.records) ? value.records : []) {
      const evt = normalizeHistoryRecord(sessionId, record);
      if (evt) events.push(...evt);
    }
    const baseline = normalizeAssistantBaseline(sessionId, value.assistantStream);
    if (baseline) events.push(baseline);
    return {
      kind: 'followSnapshot',
      sessionId,
      cursor: numOr(value.cursor) ?? -1,
      events,
      ...(value.hasMore === true ? { hasMore: true } : {}),
      modelSelection,
      contextPressure,
      agentPresetProjection,
      goalProjection,
      todosProjection,
      planProjection,
    };
  }
  if (value.type === 'event') return normalizeWireEvent(sessionId, value.event);
  if (value.type === 'assistant-stream') return normalizeAssistantFrame(sessionId, value.frame);
  return { kind: 'unknown', sessionId, frameType: `follow:${String(value.type)}`, raw: value };
}

function normalizeHistoryRecord(sessionId: string, record: unknown): DshNormalizedEvent[] | null {
  if (!isObj(record)) return null;
  if (record.type === 'event') {
    const evt = normalizeWireEvent(sessionId, record.event);
    return evt ? [evt] : null;
  }
  return [{ kind: 'unknown', sessionId, frameType: `record:${String(record.type)}`, raw: record }];
}

function normalizeWireEvent(sessionId: string, event: unknown): DshNormalizedEvent | null {
  if (!isObj(event)) return { kind: 'unknown', sessionId, frameType: 'event(non-object)', raw: event };
  const seq = numOr(event.seq);
  const time = numOr(event.time);
  const evt = normalizeSessionEvent(sessionId, event);
  if (evt && seq !== undefined && evt.kind !== 'unknown') {
    const stamped = evt as { seq?: number; time?: number };
    stamped.seq = seq;
    if (time !== undefined) stamped.time = time;
  }
  return evt;
}

export function subagentSettlementStatus(summary: string): 'completed' | 'failed' | 'canceled' | 'unknown' {
  const s = summary.trim();
  if (s.endsWith('finished and will do no further work unless you send it more.')) return 'completed';
  if (s.endsWith('finished. It cannot receive follow-up messages.')) return 'completed';
  if (s.endsWith('was stopped before it finished.')) return 'canceled';
  if (s.endsWith('ran out of room before it finished.')) return 'failed';
  if (s.endsWith('failed before it finished.') || s.endsWith('declined the task.')) return 'failed';
  if (s.includes('ended abnormally')) return 'failed';
  return 'unknown';
}

export function jobSettlementStatus(summary: string): string | undefined {
  const m = /\[status:\s*([^,\]]+)/.exec(summary);
  return m?.[1]?.trim();
}

function normalizeChunk(sessionId: string, chunk: unknown): DshNormalizedEvent | null {
  if (!isObj(chunk)) return null;
  switch (strOr(chunk.type) ?? '') {
    case 'text-delta':
      return { kind: 'textDelta', sessionId, text: typeof chunk.text === 'string' ? chunk.text : '' };
    case 'reasoning-delta':
      return { kind: 'thinkingDelta', sessionId, text: typeof chunk.text === 'string' ? chunk.text : '' };
    case 'usage':
      return { kind: 'usage', sessionId, usage: parseUsage(chunk.usage) };
    default: {
      const t = strOr(chunk.type) ?? '';
      if (KNOWN_IGNORED_CHUNKS.has(t)) return null;
      return { kind: 'unknown', sessionId, frameType: `chunk:${t}`, raw: chunk };
    }
  }
}

const assistantChunkKeys = new WeakMap<DshNormalizedEvent, string>();

export function assistantChunkKeyOf(event: DshNormalizedEvent): string | undefined {
  return assistantChunkKeys.get(event);
}

function assistantChunkKey(frame: Record<string, unknown>): string | undefined {
  const attemptId = strOr(frame.attemptId);
  const revision = numOr(frame.revision);
  const index = numOr(frame.index);
  const time = numOr(frame.time);
  if (!attemptId || revision === undefined || index === undefined || time === undefined) {
    return undefined;
  }
  return `${attemptId}\u0000${revision}\u0000${index}\u0000${time}`;
}

function normalizeAssistantFrame(sessionId: string, frame: unknown): DshNormalizedEvent | null {
  if (!isObj(frame)) return null;
  const attemptId = strOr(frame.attemptId) ?? '';
  const chunkKey = assistantChunkKey(frame);
  switch (strOr(frame.type) ?? '') {
    case 'start':
    case 'end':
      return null;
    case 'chunk': {
      let evt = normalizeChunk(sessionId, frame.chunk);
      if (!evt) return null;
      if (attemptId && (evt.kind === 'textDelta' || evt.kind === 'thinkingDelta')) {
        evt = { ...evt, attemptId };
      }
      if (chunkKey !== undefined) assistantChunkKeys.set(evt, chunkKey);
      return evt;
    }
    default:
      return { kind: 'unknown', sessionId, frameType: `assistant-stream:${String(frame.type)}`, raw: frame };
  }
}

function normalizeAssistantBaseline(sessionId: string, value: unknown): DshNormalizedEvent | null {
  if (!isObj(value)) return null;
  const attempt = isObj(value.activeAttempt) ? value.activeAttempt : undefined;
  if (!attempt) return { kind: 'assistantBaseline', sessionId, text: '', thinking: '' };
  const expanded = expandLiveStream(attempt.stream);
  return { kind: 'assistantBaseline', sessionId, attemptId: strOr(attempt.attemptId), ...expanded };
}

function expandLiveStream(stream: unknown): { text: string; thinking: string } {
  let text = '';
  let thinking = '';
  for (const record of Array.isArray(stream) ? stream : []) {
    if (!isObj(record)) continue;
    switch (strOr(record.type) ?? '') {
      case 'text-chunks':
        text += joinTexts(record.texts);
        break;
      case 'reasoning-chunks':
        thinking += joinTexts(record.texts);
        break;
      case 'chunk': {
        const chunk = isObj(record.chunk) ? record.chunk : {};
        const body = typeof chunk.text === 'string' ? chunk.text : '';
        if (chunk.type === 'text-delta') text += body;
        else if (chunk.type === 'reasoning-delta') thinking += body;
        break;
      }
      default:
        break;
    }
  }
  return { text, thinking };
}

function joinTexts(value: unknown): string {
  return (Array.isArray(value) ? value : []).filter((t): t is string => typeof t === 'string').join('');
}

export function parseContextPressure(value: unknown): DshContextPressure | null {
  if (!isObj(value)) return null;
  const used = numOr(value.projectedTokens) ?? numOr(value.pressureTokens);
  const size = numOr(value.contextWindow);
  if (used === undefined && size === undefined) return null;
  return { ...(used === undefined ? {} : { used }), ...(size === undefined ? {} : { size }) };
}

export function parseProjectionsResult(
  value: unknown,
): { kind: 'sequenced'; values: unknown } | { kind: 'migration-required'; values: unknown } | null {
  if (!isObj(value)) return null;
  const kind = strOr(value.kind) as string | undefined;
  if (kind !== 'sequenced' && kind !== 'migration-required') return null;
  const values = isObj(value.values) ? value.values : {};
  return { kind, values };
}

export { isObj, strOr, numOr };
