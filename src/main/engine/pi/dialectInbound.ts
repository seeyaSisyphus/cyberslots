/**
 * pi/dialectInbound — Pi RPC 协议入站帧统一分类 + 普查计数 + 强类型解码。
 *
 * 将原始 `PiEventFrame` 与 `PiExtensionUIRequest` 一次性归类并转为强类型解码结果，
 * 使 `PiAdapter` 的事件/UI 分发不再在方言目录之外直接拆解 raw wire 字段。
 */

import { classifyInboundFrame, type DialectCensusTracker, type WireDecodeResult } from '../ir';
import { PI_EVENT_CATALOG, PI_UI_METHOD_CATALOG } from './dialect';
import {
  isRecord,
  piAssistantText,
  piAssistantThinking,
  piModelSlug,
  piToolCalls,
  piUsageBuckets,
  piUsageCost,
  piUsageTotals,
  type PiEventFrame,
  type PiExtensionUIRequest,
  type PiModel,
  type PiUsage,
} from './piProtocol';


export type PiDecodedUiInbound =
  | {
      readonly kind: 'prompt';
      readonly requestId: string;
      readonly method: 'select' | 'confirm' | 'input' | 'editor';
      readonly options?: string[];
      readonly timeout?: number;
      readonly title?: string;
      readonly req: PiExtensionUIRequest;
    }
  | { readonly kind: 'notify'; readonly message: string }
  | { readonly kind: 'ignored' | 'unknown'; readonly method: string };

export function decodePiUiInbound(
  req: PiExtensionUIRequest,
  ctx: { census?: DialectCensusTracker; emitSafeIgnoreIssue?: boolean } = {},
): { result: WireDecodeResult; event: PiDecodedUiInbound } {
  const uiClass = classifyInboundFrame(PI_UI_METHOD_CATALOG, req.method, req, {
    census: ctx.census,
    emitSafeIgnoreIssue: ctx.emitSafeIgnoreIssue,
    issueDetail: `extension-ui:${String((req as { method?: string }).method)}`,
  });
  let event: PiDecodedUiInbound;
  switch (req.method) {
    case 'select':
    case 'confirm':
    case 'input':
    case 'editor':
      event = {
        kind: 'prompt',
        requestId: req.id,
        method: req.method,
        options: req.options,
        timeout: typeof req.timeout === 'number' && req.timeout > 0 ? req.timeout : undefined,
        title: req.title,
        req,
      };
      break;
    case 'notify':
      event = { kind: 'notify', message: req.message ?? '' };
      break;
    default:
      event = { kind: uiClass.status === 'ignored' ? 'ignored' : 'unknown', method: req.method };
      break;
  }
  return { result: uiClass.result, event };
}

export type PiDecodedEventInbound =
  | { readonly kind: 'agent_start' }
  | { readonly kind: 'agent_end'; readonly willRetry: boolean }
  | { readonly kind: 'agent_settled'; readonly aborted: boolean }
  | { readonly kind: 'turn_start' }
  | { readonly kind: 'turn_end'; readonly toolResults: readonly Record<string, unknown>[] }
  | { readonly kind: 'message_start'; readonly role?: string }
  | {
      readonly kind: 'message_update';
      readonly usageBuckets?: ReturnType<typeof piUsageBuckets>;
      readonly deltaKind?: 'text' | 'thinking' | 'text_end' | 'thinking_end' | 'error';
      readonly content?: string;
    }
  | {
      readonly kind: 'message_end';
      readonly isAssistant: boolean;
      readonly usageBuckets?: ReturnType<typeof piUsageBuckets>;
      readonly usageTotals?: ReturnType<typeof piUsageTotals>;
      readonly usageCost?: number;
      readonly messageModel?: string;
      readonly text?: string;
      readonly thinking?: string;
      readonly toolCalls: ReturnType<typeof piToolCalls>;
      readonly stopReason?: string;
      readonly errorMessage?: string;
      readonly rawStopReason?: string;
      readonly durationMs?: number;
      readonly responseId?: string;
      readonly messageId?: string;
      readonly timestamp?: number;
    }
  | {
      readonly kind: 'tool_execution_start';
      readonly toolCallId: string;
      readonly toolName: string;
      readonly args: Record<string, unknown>;
      readonly parentToolCallId?: string;
    }
  | {
      readonly kind: 'tool_execution_update';
      readonly toolCallId: string;
      readonly toolName?: string;
      readonly partialResult: unknown;
    }
  | {
      readonly kind: 'tool_execution_end';
      readonly toolCallId: string;
      readonly toolName?: string;
      readonly isError: boolean;
      readonly result: unknown;
    }
  | { readonly kind: 'queue_update' }
  | { readonly kind: 'thinking_level_changed'; readonly level?: string }
  | { readonly kind: 'compaction_start'; readonly reason: string }
  | {
      readonly kind: 'compaction_end';
      readonly aborted: boolean;
      readonly errorMessage?: string;
      readonly willRetry: boolean;
      readonly reason: string;
      readonly usageBuckets?: ReturnType<typeof piUsageBuckets>;
      readonly usageTotals?: ReturnType<typeof piUsageTotals>;
      readonly usageCost?: number;
      readonly estimatedTokensAfter?: number;
    }
  | {
      readonly kind: 'auto_retry_start';
      readonly attempt: number;
      readonly maxAttempts: number;
      readonly delayMs: number;
      readonly message: string;
    }
  | { readonly kind: 'auto_retry_end'; readonly success: boolean; readonly attempt: number; readonly finalError?: string }
  | {
      readonly kind: 'summarization_retry_scheduled';
      readonly attempt: number;
      readonly maxAttempts: number;
      readonly delayMs: number;
      readonly message: string;
    }
  | { readonly kind: 'summarization_retry_attempt_start' | 'summarization_retry_finished' }
  | { readonly kind: 'extension_error'; readonly detail: string; readonly extensionPath?: string; readonly eventName?: unknown }
  | { readonly kind: 'ignored' | 'unknown'; readonly type: string };

export function decodePiEventInbound(
  frame: PiEventFrame,
  ctx: { census?: DialectCensusTracker; emitSafeIgnoreIssue?: boolean; fallbackModel?: string } = {},
): { result: WireDecodeResult; event: PiDecodedEventInbound } {
  const evtClass = classifyInboundFrame(PI_EVENT_CATALOG, frame.type, frame, {
    census: ctx.census,
    emitSafeIgnoreIssue: ctx.emitSafeIgnoreIssue,
    issueDetail: `event:${frame.type}`,
  });

  let event: PiDecodedEventInbound;
  switch (frame.type) {
    case 'agent_start':
    case 'turn_start':
    case 'queue_update':
    case 'summarization_retry_attempt_start':
    case 'summarization_retry_finished':
      event = { kind: frame.type };
      break;
    case 'agent_end':
      event = { kind: 'agent_end', willRetry: frame.willRetry === true };
      break;
    case 'agent_settled':
      event = { kind: 'agent_settled', aborted: frame.aborted === true };
      break;
    case 'turn_end':
      event = {
        kind: 'turn_end',
        toolResults: (Array.isArray(frame.toolResults) ? frame.toolResults : []).filter(isRecord),
      };
      break;
    case 'message_start': {
      const msg = isRecord(frame.message) ? frame.message : undefined;
      event = { kind: 'message_start', role: typeof msg?.role === 'string' ? msg.role : undefined };
      break;
    }
    case 'message_update': {
      const usageBuckets = piUsageBuckets(frame.usage as PiUsage | undefined);
      const ev = isRecord(frame.assistantMessageEvent) ? frame.assistantMessageEvent : undefined;
      const t = ev?.type;
      let deltaKind: Extract<PiDecodedEventInbound, { kind: 'message_update' }>['deltaKind'];
      let content: string | undefined;
      if (t === 'text_delta' && typeof ev?.delta === 'string' && ev.delta) {
        deltaKind = 'text';
        content = ev.delta;
      } else if (t === 'thinking_delta' && typeof ev?.delta === 'string' && ev.delta) {
        deltaKind = 'thinking';
        content = ev.delta;
      } else if (t === 'text_end' && typeof ev?.content === 'string') {
        deltaKind = 'text_end';
        content = ev.content;
      } else if (t === 'thinking_end' && typeof ev?.content === 'string') {
        deltaKind = 'thinking_end';
        content = ev.content;
      } else if (t === 'error') {
        deltaKind = 'error';
      }
      event = { kind: 'message_update', usageBuckets, deltaKind, content };
      break;
    }
    case 'message_end': {
      const msg = isRecord(frame.message) ? frame.message : undefined;
      const isAssistant = msg?.role === 'assistant';
      const usage = isAssistant ? (msg.usage as PiUsage | undefined) : undefined;
      const model = msg?.model as PiModel | undefined;
      const explicitModel =
        model && typeof model === 'object' ? piModelSlug(model) : undefined;
      const rawProvider = typeof msg?.provider === 'string' ? msg.provider : undefined;
      const rawModel = typeof msg?.model === 'string' ? msg.model : undefined;
      const messageModel =
        explicitModel || (rawProvider && rawModel ? `${rawProvider}/${rawModel}` : rawModel || ctx.fallbackModel);
      const durationMs =
        isAssistant && typeof msg?.durationMs === 'number' && Number.isFinite(msg.durationMs) && msg.durationMs > 0
          ? msg.durationMs
          : undefined;
      const responseId = isAssistant && typeof msg?.responseId === 'string' && msg.responseId ? msg.responseId : undefined;
      const messageId = isAssistant && typeof msg?.id === 'string' && msg.id ? msg.id : undefined;
      const timestamp =
        isAssistant && typeof msg?.timestamp === 'number' && Number.isFinite(msg.timestamp) ? msg.timestamp : undefined;
      event = {
        kind: 'message_end',
        isAssistant,
        usageBuckets: isAssistant ? piUsageBuckets(usage) : undefined,
        usageTotals: isAssistant ? piUsageTotals(usage) : undefined,
        usageCost: isAssistant ? piUsageCost(usage) : undefined,
        messageModel,
        text: msg && isAssistant ? piAssistantText(msg) : undefined,
        thinking: msg && isAssistant ? piAssistantThinking(msg) : undefined,
        toolCalls: msg && isAssistant ? piToolCalls(msg) : [],
        stopReason: typeof msg?.stopReason === 'string' ? msg.stopReason : undefined,
        errorMessage: typeof msg?.errorMessage === 'string' && msg.errorMessage ? msg.errorMessage : undefined,
        rawStopReason: typeof msg?.rawStopReason === 'string' ? msg.rawStopReason : undefined,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(responseId !== undefined ? { responseId } : {}),
        ...(messageId !== undefined ? { messageId } : {}),
        ...(timestamp !== undefined ? { timestamp } : {}),
      };
      break;
    }
    case 'tool_execution_start':
      event = {
        kind: 'tool_execution_start',
        toolCallId: typeof frame.toolCallId === 'string' ? frame.toolCallId : '',
        toolName: typeof frame.toolName === 'string' ? frame.toolName : '',
        args: isRecord(frame.args) ? frame.args : {},
        parentToolCallId:
          typeof frame.parentToolCallId === 'string' && frame.parentToolCallId.length > 0
            ? frame.parentToolCallId
            : undefined,
      };
      break;
    case 'tool_execution_update':
      event = {
        kind: 'tool_execution_update',
        toolCallId: typeof frame.toolCallId === 'string' ? frame.toolCallId : '',
        toolName: typeof frame.toolName === 'string' ? frame.toolName : undefined,
        partialResult: frame.partialResult,
      };
      break;
    case 'tool_execution_end':
      event = {
        kind: 'tool_execution_end',
        toolCallId: typeof frame.toolCallId === 'string' ? frame.toolCallId : '',
        toolName: typeof frame.toolName === 'string' ? frame.toolName : undefined,
        isError: frame.isError === true,
        result: frame.result,
      };
      break;
    case 'thinking_level_changed':
      event = { kind: 'thinking_level_changed', level: typeof frame.level === 'string' ? frame.level : undefined };
      break;
    case 'compaction_start':
      event = { kind: 'compaction_start', reason: typeof frame.reason === 'string' ? frame.reason : 'unknown' };
      break;
    case 'compaction_end': {
      const result = isRecord(frame.result) ? frame.result : undefined;
      const usage = result?.usage as PiUsage | undefined;
      const est = result?.estimatedTokensAfter;
      event = {
        kind: 'compaction_end',
        aborted: frame.aborted === true,
        errorMessage: typeof frame.errorMessage === 'string' ? frame.errorMessage : undefined,
        willRetry: frame.willRetry === true,
        reason: typeof frame.reason === 'string' ? frame.reason : 'unknown',
        usageBuckets: usage ? piUsageBuckets(usage) : undefined,
        usageTotals: usage ? piUsageTotals(usage) : undefined,
        usageCost: usage ? piUsageCost(usage) : undefined,
        estimatedTokensAfter: typeof est === 'number' && Number.isFinite(est) && est >= 0 ? est : undefined,
      };
      break;
    }
    case 'auto_retry_start':
      event = {
        kind: 'auto_retry_start',
        attempt: typeof frame.attempt === 'number' ? frame.attempt : 1,
        maxAttempts: typeof frame.maxAttempts === 'number' ? frame.maxAttempts : typeof frame.attempt === 'number' ? frame.attempt : 1,
        delayMs: typeof frame.delayMs === 'number' ? frame.delayMs : 0,
        message: typeof frame.errorMessage === 'string' ? frame.errorMessage : 'retry',
      };
      break;
    case 'auto_retry_end':
      event = {
        kind: 'auto_retry_end',
        success: frame.success === true,
        attempt: typeof frame.attempt === 'number' ? frame.attempt : 1,
        finalError: typeof frame.finalError === 'string' ? frame.finalError : undefined,
      };
      break;
    case 'summarization_retry_scheduled':
      event = {
        kind: 'summarization_retry_scheduled',
        attempt: typeof frame.attempt === 'number' ? frame.attempt : 1,
        maxAttempts: typeof frame.maxAttempts === 'number' ? frame.maxAttempts : typeof frame.attempt === 'number' ? frame.attempt : 1,
        delayMs: typeof frame.delayMs === 'number' ? frame.delayMs : 0,
        message: typeof frame.errorMessage === 'string' ? frame.errorMessage : 'retry',
      };
      break;
    case 'extension_error':
      event = {
        kind: 'extension_error',
        detail: typeof frame.error === 'string' ? frame.error : 'extension error',
        extensionPath: typeof frame.extensionPath === 'string' ? frame.extensionPath : undefined,
        eventName: frame.event,
      };
      break;
    default:
      event = { kind: evtClass.status === 'ignored' ? 'ignored' : 'unknown', type: frame.type };
      break;
  }

  return { result: evtClass.result, event };
}
