/**
 * dshWireDecoder —— DSH（deepseek-harness）协议纯无状态解码器（Wire / DshNormalizedEvent -> CanonicalFrame[]）。
 *
 * 设计约束（Stage 3）：
 *  · 纯函数模块：零 class、零 async/await、零 IO / logger / Registry / Controller 依赖；
 *  · 所有 `tool.upsert` 帧显式声明 `mode: 'patch' | 'snapshot'`（开卡与局部补丁用 `'patch'`，
 *    终态 `completed` / `failed` / `canceled` 一律 `'snapshot'` 以由 ToolCardRegistry 逐键保留开卡结构）；
 *  · 直接复用于 `DshAdapter` 与 `dshWireDecoder.test.ts` 的真实 `wire.jsonl` 回放验证。
 */

import { optStr as strOf } from '@shared/jsonNarrow';
import { isBuiltinMcpTool } from '@shared/mcpToolName';
import type {
  GoalInfo,
  PermissionMode,
  PermissionOptionView,
  PlanEntry,
  UsageInfo,
} from '@shared/types';
import {
  decodeResult,
  mergeDecodeResults,
  type CanonicalFrame,
  type CanonicalToolUpsertFrame,
  type ProtocolIssue,
  type PureWireDecoder,
  type WireDecodeResult,
} from '../ir';
import { isTerminal } from '../lifecycle/toolCardRegistry';
import { buildToolContent, type ToolCardFrame } from '../toolCard';
import { dshToolCardParts } from './dshFileEdit';
import { dshPatchCardParts } from './dshPatchCard';
import {
  isObj,
  normalizeEventsItem,
  normalizeFollowItem,
  numOr,
  type DshEventsItem,
  type DshModelSelection,
} from './protocol';

/** DSH 工具种类按名兜底（0.1.2 起无 view.kind 词表可透传）。 */
export function mapDshToolKind(name: string): string {
  if (isBuiltinMcpTool(name)) return 'other';
  const t = name.toLowerCase();
  if (t.includes('bash') || t.includes('shell') || t.includes('pwsh')) return 'execute';
  if (t.includes('edit') || t.includes('write') || t.includes('patch')) return 'edit';
  if (t.includes('grep') || t.includes('glob')) return 'search';
  if (t.includes('read') || t.includes('list')) return 'read';
  if (t.includes('fetch') || t.includes('web')) return 'fetch';
  if (t.includes('todo')) return 'think';
  return 'other';
}

export function decodeDshToolCardFrame(
  frame: ToolCardFrame,
  mode?: 'patch' | 'snapshot',
): CanonicalToolUpsertFrame {
  const resolvedMode = mode ?? (isTerminal(frame.status) ? 'snapshot' : 'patch');
  const { locations, ...rest } = frame;
  return {
    kind: 'tool.upsert',
    mode: resolvedMode,
    ...rest,
    ...(locations === undefined ? {} : { locations: [...locations] }),
  };
}

export function decodeDshToolCallFrame(input: {
  turnId: number;
  toolCallId: string;
  toolName: string;
  argsText: string;
}): CanonicalToolUpsertFrame {
  const parts = dshToolCardParts(input.toolName, input.argsText, mapDshToolKind(input.toolName));
  return {
    kind: 'tool.upsert',
    mode: 'patch',
    turnId: input.turnId,
    toolCallId: input.toolCallId,
    title: parts.title,
    toolKind: parts.toolKind,
    toolName: input.toolName,
    status: 'in_progress',
    ...(parts.locations === undefined ? {} : { locations: [...parts.locations] }),
    ...(parts.content === undefined ? {} : { content: parts.content }),
  };
}

export function decodeDshToolResultFrame(input: {
  turnId: number;
  toolCallId: string;
  isError: boolean;
  text: string;
  meta?: Record<string, unknown>;
  images?: string[];
}): CanonicalToolUpsertFrame {
  const patch = dshPatchCardParts(input.meta);
  const exitCode = input.meta ? numOr(input.meta.exitCode) : undefined;
  const matches = input.meta ? numOr(input.meta.total) : undefined;
  const resultContent = buildToolContent({
    text: input.text ? input.text : undefined,
    ...(patch.diff ? { diff: patch.diff } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(matches !== undefined ? { matches } : {}),
    ...(input.images && input.images.length ? { images: input.images } : {}),
  });
  return {
    kind: 'tool.upsert',
    mode: 'snapshot',
    turnId: input.turnId,
    toolCallId: input.toolCallId,
    status: input.isError ? 'failed' : 'completed',
    ...(resultContent === undefined ? {} : { content: resultContent }),
    ...(patch.locations?.length ? { locations: [...patch.locations] } : {}),
  };
}

export function decodeDshSubagentOpenFrame(input: {
  turnId: number;
  toolCallId: string;
  title: string;
  toolName: string;
  taskPrompt?: string;
  taskPromptTruncated?: boolean;
}): CanonicalToolUpsertFrame {
  const content = buildToolContent({
    background: true,
    subagent: {},
    ...(input.taskPrompt !== undefined ? { taskPrompt: input.taskPrompt } : {}),
    ...(input.taskPromptTruncated !== undefined ? { taskPromptTruncated: input.taskPromptTruncated } : {}),
  });
  return {
    kind: 'tool.upsert',
    mode: 'patch',
    turnId: input.turnId,
    toolCallId: input.toolCallId,
    title: input.title,
    toolKind: 'task',
    toolName: input.toolName,
    status: 'in_progress',
    ...(content === undefined ? {} : { content }),
  };
}

export function decodeDshSubagentHydrateFrame(input: {
  turnId: number;
  toolCallId: string;
  model?: string;
  totalTokens?: number;
  totalToolUseCount?: number;
  transcript?: Array<{ seq: number; kind: 'text'; text: string; ts: number }>;
  lastResponseLine?: string;
}): CanonicalToolUpsertFrame {
  const hasStats = input.totalTokens !== undefined || input.totalToolUseCount !== undefined;
  const content = buildToolContent({
    ...(input.model !== undefined || hasStats
      ? {
          subagent: {
            ...(input.model ? { model: input.model, modelSource: 'engine' as const } : {}),
            ...(hasStats
              ? {
                  stats: {
                    ...(input.totalTokens !== undefined ? { totalTokens: input.totalTokens } : {}),
                    ...(input.totalToolUseCount !== undefined ? { totalToolUseCount: input.totalToolUseCount } : {}),
                  },
                }
              : {}),
          },
        }
      : {}),
    ...(input.transcript?.length
      ? {
          progress: {
            line: input.lastResponseLine ?? '',
            transcript: input.transcript,
          },
        }
      : {}),
  });
  return {
    kind: 'tool.upsert',
    mode: 'patch',
    turnId: input.turnId,
    toolCallId: input.toolCallId,
    ...(content === undefined ? {} : { content }),
  };
}

export function decodeDshSessionStatusFrame(
  status: 'starting' | 'running' | 'awaiting' | 'idle' | 'closed' | 'error',
  detail?: string,
): CanonicalFrame {
  return {
    kind: 'session.status',
    status,
    ...(detail !== undefined ? { detail } : {}),
  };
}

export function decodeDshSessionMetaFrame(
  patch: Partial<{
    engineSessionId: string;
    resumeDowngraded: boolean;
    agentPreset: string;
  }>,
): CanonicalFrame {
  return { kind: 'session.meta', patch };
}

export function decodeDshModelsFrame(current: string, available: string[]): CanonicalFrame {
  return { kind: 'models.update', current, available };
}

export function decodeDshModesFrame(
  current: PermissionMode,
  planMode: boolean,
  available: PermissionMode[] = ['default', 'auto', 'yolo'],
): CanonicalFrame {
  return { kind: 'modes.update', current, available, planMode };
}

export function decodeDshUsageFrame(used: number, size: number): CanonicalFrame {
  return { kind: 'usage.update', used, size };
}

export function decodeDshPlanUpdateFrame(turnId: number, entries: PlanEntry[]): CanonicalFrame {
  return { kind: 'plan.update', turnId, entries };
}

export function decodeDshGoalUpdateFrame(goal: GoalInfo | null): CanonicalFrame {
  return { kind: 'goal.update', goal };
}

export function decodeDshPermissionRequestFrame(input: {
  turnId: number;
  requestId: string;
  isQuestion: boolean;
  title: string;
  options: PermissionOptionView[];
  toolCallId?: string;
  multiSelect?: boolean;
  body?: string;
  planReviewIntent?: boolean;
  allowFreeText?: boolean;
  /** 仅合法「返回上一题」置 true；普通 requested / 服务端重放省略。 */
  reopen?: boolean;
}): CanonicalFrame {
  return {
    kind: 'permission.request',
    turnId: input.turnId,
    requestId: input.requestId,
    isQuestion: input.isQuestion,
    title: input.title,
    options: input.options,
    ...(input.toolCallId !== undefined ? { toolCallId: input.toolCallId } : {}),
    ...(input.multiSelect !== undefined ? { multiSelect: input.multiSelect } : {}),
    ...(input.body !== undefined ? { body: input.body } : {}),
    ...(input.planReviewIntent !== undefined ? { planReviewIntent: input.planReviewIntent } : {}),
    ...(input.allowFreeText !== undefined ? { allowFreeText: input.allowFreeText } : {}),
    ...(input.reopen === true ? { reopen: true } : {}),
  };
}

export function decodeDshPermissionResolvedFrame(
  requestId: string,
  optionId?: string | string[],
  note?: string,
): CanonicalFrame {
  return {
    kind: 'permission.resolved',
    requestId,
    ...(optionId !== undefined ? { optionId } : {}),
    ...(note !== undefined ? { note } : {}),
  };
}

export function decodeDshSteerConfirmedFrame(turnId: number, messageId: string): CanonicalFrame {
  return { kind: 'steer.confirmed', turnId, messageId };
}

export function decodeDshSteerCancelledFrame(
  messageId: string,
  reason: 'user' | 'engine',
): CanonicalFrame {
  return { kind: 'steer.cancelled', messageId, reason };
}

export function decodeDshTurnStartedFrame(turnId: number): CanonicalFrame {
  return { kind: 'turn.started', turnId };
}

export function decodeDshTurnEndedFrame(input: {
  turnId: number;
  stopReason: string;
  backgroundKind?: 'compact' | 'goal-idle' | 'task';
  showStats?: true;
  usage: UsageInfo | undefined;
  durationMs: number | undefined;
  backgroundPending?: boolean;
  resolvedModel?: string;
}): CanonicalFrame {
  return {
    kind: 'turn.ended',
    turnId: input.turnId,
    stopReason: input.stopReason,
    backgroundKind: input.backgroundKind,
    ...(input.showStats ? { showStats: true as const } : {}),
    usage: input.usage,
    durationMs: input.durationMs,
    ...(input.backgroundPending !== undefined ? { backgroundPending: input.backgroundPending } : {}),
    resolvedModel: input.resolvedModel,
  };
}

export function decodeDshStreamDeltaFrame(
  turnId: number,
  streamKind: 'text' | 'thinking',
  text: string,
): CanonicalFrame {
  return {
    kind: streamKind === 'text' ? 'text.delta' : 'thinking.delta',
    turnId,
    text,
  };
}

export function decodeDshNoticeFrame(turnId: number, text: string): CanonicalFrame {
  return { kind: 'system.notice', turnId, text };
}

export function decodeDshErrorFrame(input: {
  turnId?: number;
  source: 'engine' | 'provider' | 'client';
  message: string;
  code?: string;
  transient?: boolean;
}): CanonicalFrame {
  return {
    kind: 'error',
    ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
    source: input.source,
    message: input.message,
    ...(input.code !== undefined ? { code: input.code } : {}),
    ...(input.transient !== undefined ? { transient: input.transient } : {}),
  };
}

export function decodeDshDefaultPermissionOptions(
  localize: (zh: string, en: string) => string,
): PermissionOptionView[] {
  return [
    { optionId: 'once', name: localize('允许一次', 'Allow once'), kind: 'allow_once' },
    { optionId: 'reject', name: localize('拒绝', 'Reject'), kind: 'reject_once' },
  ];
}

export function decodeDshRetryNoticeText(input: {
  retry: number;
  maxRetries?: number;
  failureMessage?: string;
  localize: (zh: string, en: string) => string;
}): string {
  const reason = (input.failureMessage ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
  const budget = input.maxRetries === undefined ? `${input.retry}` : `${input.retry}/${input.maxRetries}`;
  return reason
    ? input.localize(
        `上游请求失败（${reason}），正在自动重试（第 ${budget} 次）…`,
        `Upstream request failed (${reason}); retrying automatically (${budget})…`,
      )
    : input.localize(
        `上游请求失败，正在自动重试（第 ${budget} 次）…`,
        `Upstream request failed; retrying automatically (${budget})…`,
      );
}

/** 将任一条已归一化的 `DshNormalizedEvent` 无状态解码为等价的 `CanonicalFrame[]`。 */
export function decodeDshNormalizedEvent(
  evt: DshEventsItem,
  context: {
    turnId: number;
    mode?: PermissionMode;
    planMode?: boolean;
    modelId?: string;
    availableModels?: string[];
    localize?: (zh: string, en: string) => string;
  },
): CanonicalFrame[] {
  const localize = context.localize ?? ((_zh: string, en: string) => en);
  const turnId = context.turnId;
  switch (evt.kind) {
    case 'turnStart':
      return [decodeDshTurnStartedFrame(turnId)];
    case 'turnEnd': {
      const out: CanonicalFrame[] = [];
      if (evt.errorMessage) {
        out.push(
          decodeDshErrorFrame({
            turnId,
            source: 'provider',
            message: evt.errorMessage,
            ...(evt.errorCode === undefined ? {} : { code: evt.errorCode }),
          }),
        );
      }
      const stopReason =
        evt.reason === 'aborted' || evt.reason === 'interrupted'
          ? 'cancelled'
          : evt.reason === 'error'
            ? 'error'
            : evt.reason === 'max-tokens'
              ? 'max_tokens'
              : 'end_turn';
      out.push(
        decodeDshTurnEndedFrame({
          turnId,
          stopReason,
          usage: undefined,
          durationMs: undefined,
        }),
      );
      return out;
    }
    case 'textDelta':
      return evt.text ? [decodeDshStreamDeltaFrame(turnId, 'text', evt.text)] : [];
    case 'thinkingDelta':
      return evt.text ? [decodeDshStreamDeltaFrame(turnId, 'thinking', evt.text)] : [];
    case 'assistantSettled': {
      const out: CanonicalFrame[] = [];
      if (evt.text) out.push(decodeDshStreamDeltaFrame(turnId, 'text', evt.text));
      if (evt.thinking) out.push(decodeDshStreamDeltaFrame(turnId, 'thinking', evt.thinking));
      return out;
    }
    case 'toolCall':
      return [
        decodeDshToolCallFrame({
          turnId,
          toolCallId: evt.callId || `call-${evt.name}-${turnId}`,
          toolName: evt.name,
          argsText: evt.argumentsText ?? '',
        }),
      ];
    case 'toolResult':
      return [
        decodeDshToolResultFrame({
          turnId,
          toolCallId: evt.callId || `result-${turnId}`,
          isError: evt.isError,
          text: evt.text,
          meta: isObj(evt.meta) ? evt.meta : undefined,
        }),
      ];
    case 'retryScheduled':
      return [
        decodeDshNoticeFrame(
          turnId,
          decodeDshRetryNoticeText({
            retry: evt.retry,
            maxRetries: evt.maxRetries,
            failureMessage: evt.failureMessage,
            localize,
          }),
        ),
      ];
    case 'todoWrite':
      return [decodeDshPlanUpdateFrame(turnId, evt.todos.map((t) => ({ content: t.content, status: t.status })))];
    case 'planMode':
      return [decodeDshModesFrame(context.mode ?? 'default', evt.active)];
    case 'goalChange':
      return [decodeDshGoalUpdateFrame(evt.goal)];
    case 'usage': {
      const used = evt.usage.input + evt.usage.output + evt.usage.cacheRead + evt.usage.cacheWrite;
      return used > 0 ? [decodeDshUsageFrame(used, 0)] : [];
    }
    case 'approvalRequested':
      return evt.eventId
        ? [
            decodeDshPermissionRequestFrame({
              turnId,
              requestId: evt.eventId,
              isQuestion: false,
              title: evt.reason ? `${evt.toolName} — ${evt.reason}` : evt.toolName,
              toolCallId: evt.callId,
              options: decodeDshDefaultPermissionOptions(localize),
            }),
          ]
        : [];
    case 'waterfallCancelled':
      return evt.eventId ? [decodeDshPermissionResolvedFrame(evt.eventId)] : [];
    case 'streamError':
      return [
        decodeDshErrorFrame({
          turnId,
          source: 'engine',
          code: 'event-stream-error',
          message: `dsh event stream error: ${evt.message}`,
        }),
      ];
    case 'agentError':
      return [decodeDshErrorFrame({ source: 'engine', message: evt.message })];
    case 'followSnapshot': {
      const out: CanonicalFrame[] = [];
      if (evt.contextPressure?.used !== undefined && evt.contextPressure?.size !== undefined) {
        out.push(decodeDshUsageFrame(evt.contextPressure.used, evt.contextPressure.size));
      }
      if (evt.planProjection) {
        out.push(decodeDshModesFrame(context.mode ?? 'default', evt.planProjection.active));
      }
      if (evt.todosProjection) {
        out.push(decodeDshPlanUpdateFrame(turnId, evt.todosProjection.map((t) => ({ content: t.content, status: t.status }))));
      }
      if (evt.goalProjection !== undefined) {
        out.push(decodeDshGoalUpdateFrame(evt.goalProjection));
      }
      for (const inner of evt.events) {
        out.push(...decodeDshNormalizedEvent(inner, context));
      }
      return out;
    }
    default:
      return [];
  }
}

/**
 * 纯无状态解码单条 DSH 录制 `wire.jsonl` 行（支持 `{channel, direction, payload}` 信封及裸帧），
 * 供 `dshWireDecoder.test.ts` 全场景 `wire.jsonl` 回放验证使用。
 */
export function decodeDshWireRecord(
  raw: unknown,
  context: {
    turnId: number;
    sessionId?: string;
    localize?: (zh: string, en: string) => string;
  },
): CanonicalFrame[] {
  if (!isObj(raw)) return [];
  const sessionId = context.sessionId ?? strOf(raw.sessionId) ?? 'replay-session';
  let normalized: DshEventsItem | undefined;
  if (typeof raw.channel === 'string' && 'payload' in raw) {
    if (raw.direction !== 'in' || raw.channel !== 'ws') return [];
    const payload = raw.payload;
    if (!isObj(payload) || payload.type !== 'item') return [];
    const streamId = strOf(payload.streamId) ?? '';
    if (streamId === 'events') {
      normalized = normalizeEventsItem(payload.value) ?? undefined;
    } else if (streamId.startsWith('follow')) {
      normalized = normalizeFollowItem(sessionId, payload.value) ?? undefined;
    }
  } else {
    normalized = normalizeFollowItem(sessionId, raw) ?? undefined;
  }
  if (!normalized) return [];
  return decodeDshNormalizedEvent(normalized, context);
}

export function decodeDshModelSlug(sel: DshModelSelection | undefined): string | undefined {
  if (!sel?.provider || !sel?.model) return undefined;
  return `${sel.provider}/${sel.model}`;
}

export interface DshWireDecodeContext {
  turnId: number;
  sessionId?: string;
  localize?: (zh: string, en: string) => string;
}

function decodeSingleDshWireResult(
  raw: unknown,
  context: DshWireDecodeContext,
): WireDecodeResult {
  if (!isObj(raw)) {
    return decodeResult([], [
      { kind: 'parse-fail', engine: 'dsh', detail: 'invalid-dsh-wire-record', raw, severity: 'error' },
    ]);
  }
  const sessionId = context.sessionId ?? strOf(raw.sessionId) ?? 'replay-session';
  const issues: ProtocolIssue[] = [];
  let normalized: DshEventsItem | undefined;
  let wireCandidate = false;
  if (typeof raw.channel === 'string' && 'payload' in raw) {
    if (raw.direction !== 'in' || raw.channel !== 'ws') return decodeResult([]);
    const payload = raw.payload;
    if (!isObj(payload) || payload.type !== 'item') return decodeResult([]);
    wireCandidate = true;
    const streamId = strOf(payload.streamId) ?? '';
    if (streamId === 'events') {
      normalized = normalizeEventsItem(payload.value) ?? undefined;
    } else if (streamId.startsWith('follow')) {
      normalized = normalizeFollowItem(sessionId, payload.value) ?? undefined;
    }
  } else if (typeof raw.type === 'string') {
    wireCandidate = true;
    normalized = normalizeFollowItem(sessionId, raw) ?? undefined;
  } else {
    normalized = normalizeFollowItem(sessionId, raw) ?? undefined;
  }
  if (!normalized) return decodeResult([]);
  if (normalized.kind === 'unknown') {
    if (wireCandidate) {
      issues.push({ kind: 'unknown', engine: 'dsh', detail: normalized.frameType, raw: normalized.raw });
    }
    return decodeResult([], issues);
  }
  if (normalized.kind === 'followSnapshot') {
    for (const inner of normalized.events) {
      if (inner.kind === 'unknown') {
        issues.push({ kind: 'unknown', engine: 'dsh', detail: inner.frameType, raw: inner.raw });
      }
    }
  }
  return decodeResult(decodeDshNormalizedEvent(normalized, context), issues);
}

/** `PureWireDecoder` 契约入口：将单条或批量 DSH wire 记录解码为 `{ intents, issues }`。 */
export const decodeDshWireResult: PureWireDecoder<unknown, DshWireDecodeContext> = (
  raw,
  context,
): WireDecodeResult => {
  if (Array.isArray(raw)) {
    return mergeDecodeResults(...raw.map((line) => decodeSingleDshWireResult(line, context)));
  }
  return decodeSingleDshWireResult(raw, context);
};
