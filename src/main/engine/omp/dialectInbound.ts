/**
 * omp/dialectInbound — oh-my-pi (`omp --mode rpc-ui`) 入站 RPC 帧统一分类 + 普查 + 纯解码。
 *
 * 将原始 `OmpFrame` 一次性归类计数并解码为强类型 `OmpDecodedInboundFrame`，
 * 使 `OmpAdapter`、`OmpTurnLifecycle`、`OmpCompactCards`、`OmpRuntimeSync`
 * 与 `OmpControlPlane` 不再在方言目录之外各自读取未经解码的 wire 字段。
 */

import type { GoalInfo, PlanEntry, SlashCommandInfo } from '@shared/types';
import {
  classifyInboundFrame,
  mergeDecodeResults,
  type DialectCensusTracker,
  type WireDecodeResult,
} from '../ir';
import { OMP_FRAME_CATALOG, OMP_UI_REQUEST_CATALOG } from './dialect';
import {
  asyncJobOf,
  commandInfoFrom,
  goalInfoFrom,
  isRecord,
  mapOmpTodos,
  num,
  str,
  toolCardContentFor,
} from './ompWire';
import type { OmpFrame } from './rpcTransport';
import { resultText, stripOversizedToolDiagnostics, toolResultLocationsFor } from './toolResult';
import { resolvedToolLocationsFor } from './ompWire';

export interface OmpDecodedNarrationBlock {
  readonly thinking: string;
}

export type OmpDecodedInboundFrame =
  | { readonly kind: 'agent_start' }
  | { readonly kind: 'turn_start' }
  | { readonly kind: 'session_settled' }
  | { readonly kind: 'ready' | 'rpc_chunk' }
  | {
      readonly kind: 'message_start' | 'message_update';
      readonly messageId?: string;
      readonly eventType?: string;
      readonly delta?: string;
    }
  | {
      readonly kind: 'message_end';
      readonly messageId?: string;
      readonly role?: string;
      readonly rawMessage?: Record<string, unknown>;
      readonly customType?: string;
      readonly customContent?: string;
      readonly customTimestamp?: number;
      readonly customJobs?: readonly Record<string, unknown>[];
      readonly narrationBlocks: readonly OmpDecodedNarrationBlock[];
      readonly usage?: {
        readonly input: number;
        readonly cacheRead: number;
        readonly cacheWrite: number;
        readonly output: number;
        readonly modelKey?: string;
      };
      readonly stopReason?: string;
      readonly errorStatus?: number;
      readonly errorId?: number;
      readonly errorMessage?: string;
    }
  | {
      readonly kind: 'tool_execution_start';
      readonly toolCallId: string;
      readonly toolName: string;
      readonly args?: Record<string, unknown>;
      readonly intent?: string;
      readonly readPath?: string;
      readonly cardContentData?: ReturnType<typeof toolCardContentFor>;
    }
  | {
      readonly kind: 'tool_execution_update';
      readonly toolCallId: string;
      readonly toolName: string;
      readonly text?: string;
      readonly partialResult: unknown;
    }
  | {
      readonly kind: 'tool_execution_end';
      readonly toolCallId: string;
      readonly toolName: string;
      readonly text?: string;
      readonly locations?: readonly string[];
      readonly detached: boolean;
      readonly isError: boolean;
      readonly result: unknown;
      readonly rawFrame: OmpFrame;
    }
  | { readonly kind: 'turn_end'; readonly isAssistant: boolean; readonly durationMs?: number }
  | { readonly kind: 'agent_end'; readonly awaitingAsyncWork: boolean; readonly isTerminal: boolean }
  | {
      readonly kind: 'prompt_result';
      readonly id?: string;
      readonly status: string;
      readonly error?: { readonly message?: string; readonly retryable?: boolean; readonly code?: string; readonly httpStatus?: number };
      readonly sessionSettled: boolean;
    }
  | { readonly kind: 'auto_compaction_start'; readonly reason?: string }
  | {
      readonly kind: 'auto_compaction_end';
      readonly tokensBefore?: number;
      readonly aborted: boolean;
      readonly errorMessage?: string;
    }
  | { readonly kind: 'extension_ui_request'; readonly id?: string; readonly method?: string; readonly frame: OmpFrame }
  | { readonly kind: 'host_tool_call' | 'host_tool_cancel' | 'host_uri_request'; readonly frame: OmpFrame }
  | { readonly kind: 'host_uri_cancel'; readonly id: string; readonly targetId: string }
  | { readonly kind: 'host_tool_update'; readonly id: string }
  | { readonly kind: 'thinking_level_changed'; readonly thinkingLevel?: string }
  | {
      readonly kind: 'config_update';
      readonly model?: Record<string, unknown>;
      readonly modelKey?: string;
      readonly thinkingLevel?: string;
    }
  | { readonly kind: 'session_info_update'; readonly title?: string }
  | { readonly kind: 'subagent_lifecycle' | 'subagent_progress' | 'subagent_event'; readonly type: string; readonly frame: OmpFrame }
  | { readonly kind: 'queue_update'; readonly steering: number; readonly followUp: number }
  | { readonly kind: 'goal_updated'; readonly goal: GoalInfo | null }
  | { readonly kind: 'todo_reminder'; readonly entries?: PlanEntry[] }
  | { readonly kind: 'available_commands_update'; readonly commands?: SlashCommandInfo[] }
  | { readonly kind: 'command_output'; readonly text?: string }
  | { readonly kind: 'notice'; readonly level: string; readonly message: string }
  | { readonly kind: 'extension_error' | 'rpc_frame_error'; readonly message: string; readonly auditRaw: OmpFrame }
  | { readonly kind: 'response'; readonly command?: string; readonly success: unknown }
  | { readonly kind: 'auto_retry_start'; readonly attempt: number; readonly maxAttempts: number; readonly delayMs: number; readonly message: string; readonly errorId?: number }
  | { readonly kind: 'auto_retry_end'; readonly attempt: number; readonly success: boolean; readonly finalError?: string }
  | { readonly kind: 'ignored' | 'unknown'; readonly type: string };

export interface OmpInboundDecodeOutcome {
  readonly result: WireDecodeResult;
  readonly event: OmpDecodedInboundFrame;
  readonly type: string;
}

export function decodeOmpInboundFrame(
  frame: OmpFrame,
  ctx: { census?: DialectCensusTracker; emitSafeIgnoreIssue?: boolean } = {},
): OmpInboundDecodeOutcome {
  const type = str(frame.type) ?? '';
  if (!type) {
    return { result: { intents: [], issues: [] }, event: { kind: 'ignored', type: '' }, type: '' };
  }
  const frameClass = classifyInboundFrame(OMP_FRAME_CATALOG, type, frame, {
    census: ctx.census,
    emitSafeIgnoreIssue: ctx.emitSafeIgnoreIssue,
    issueDetail: `frame:${type}`,
  });
  const extraResults: WireDecodeResult[] = [frameClass.result];

  let event: OmpDecodedInboundFrame;
  switch (type) {
    case 'agent_start':
    case 'turn_start':
    case 'session_settled':
    case 'ready':
    case 'rpc_chunk':
      event = { kind: type };
      break;
    case 'message_start':
    case 'message_update': {
      const am = isRecord(frame.assistantMessageEvent) ? frame.assistantMessageEvent : undefined;
      event = {
        kind: type,
        messageId: str(frame.messageId),
        eventType: am ? str(am.type) : undefined,
        delta: am ? str(am.delta) : undefined,
      };
      break;
    }
    case 'message_end': {
      const msg = isRecord(frame.message) ? frame.message : undefined;
      const role = msg ? str(msg.role) : undefined;
      const narrationBlocks: OmpDecodedNarrationBlock[] = [];
      if (msg && role === 'assistant' && Array.isArray(msg.content)) {
        for (let i = msg.content.length - 1; i >= 0; i--) {
          const b = msg.content[i];
          if (!isRecord(b) || b.type !== 'thinking' || b.narration !== true) continue;
          const thinking = str(b.thinking);
          if (thinking !== undefined) narrationBlocks.push({ thinking });
        }
      }
      const usageRec = msg && isRecord(msg.usage) ? msg.usage : undefined;
      const provider = msg ? str(msg.provider) : undefined;
      const model = msg ? str(msg.model) : undefined;
      const modelKey = provider && model ? `${provider}/${model}` : model;
      const details = msg && isRecord(msg.details) ? msg.details : undefined;
      const customJobs =
        details && Array.isArray(details.jobs)
          ? details.jobs.filter((j): j is Record<string, unknown> => isRecord(j))
          : undefined;
      event = {
        kind: 'message_end',
        messageId: str(frame.messageId),
        role,
        rawMessage: msg,
        customType: msg ? str(msg.customType) : undefined,
        customContent: msg ? str(msg.content) : undefined,
        customTimestamp: msg ? num(msg.timestamp) : undefined,
        customJobs,
        narrationBlocks,
        usage: usageRec
          ? {
              input: num(usageRec.input) ?? 0,
              cacheRead: num(usageRec.cacheRead) ?? 0,
              cacheWrite: num(usageRec.cacheWrite) ?? 0,
              output: num(usageRec.output) ?? 0,
              modelKey,
            }
          : undefined,
        stopReason: msg ? str(msg.stopReason) : undefined,
        errorStatus: msg ? num(msg.errorStatus) : undefined,
        errorId: msg ? num(msg.errorId) : undefined,
        errorMessage: msg ? str(msg.errorMessage) : undefined,
      };
      break;
    }
    case 'tool_execution_start': {
      const toolName = str(frame.toolName) ?? '';
      const args = isRecord(frame.args) ? frame.args : undefined;
      const intent = str(frame.intent);
      event = {
        kind: 'tool_execution_start',
        toolCallId: str(frame.toolCallId) ?? '',
        toolName,
        args,
        intent,
        readPath: toolName === 'read' ? str(args?.path) : undefined,
        cardContentData: toolCardContentFor(toolName, args, intent),
      };
      break;
    }
    case 'tool_execution_update': {
      // 超大诊断字段（details.trace）在此裁剪：本事件把信封透传给下游（工具卡/消息库/子代理
      // 协调器），不裁则 3MB 级诊断对象随每次进度刷新进入消息库与跨端推送。
      const partialResult = stripOversizedToolDiagnostics(frame.partialResult);
      event = {
        kind: 'tool_execution_update',
        toolCallId: str(frame.toolCallId) ?? '',
        toolName: str(frame.toolName) ?? '',
        text: resultText(partialResult),
        partialResult,
      };
      break;
    }
    case 'tool_execution_end': {
      const toolName = str(frame.toolName) ?? '';
      const result = stripOversizedToolDiagnostics(frame.result);
      event = {
        kind: 'tool_execution_end',
        toolCallId: str(frame.toolCallId) ?? '',
        toolName,
        text: resultText(result),
        locations: toolResultLocationsFor(toolName, result) ?? resolvedToolLocationsFor(toolName, result),
        detached: str(asyncJobOf(result)?.state) === 'running',
        isError: frame.isError === true,
        result,
        rawFrame: frame,
      };
      break;
    }
    case 'turn_end': {
      const msg = isRecord(frame.message) ? frame.message : undefined;
      event = {
        kind: 'turn_end',
        isAssistant: msg?.role === 'assistant',
        durationMs: msg ? num(msg.duration) : undefined,
      };
      break;
    }
    case 'agent_end':
      event = {
        kind: 'agent_end',
        awaitingAsyncWork: frame.awaitingAsyncWork === true,
        isTerminal: frame.isTerminal === true,
      };
      break;
    case 'prompt_result': {
      const err = isRecord(frame.error) ? frame.error : undefined;
      event = {
        kind: 'prompt_result',
        id: str(frame.id),
        status: str(frame.status) ?? 'completed',
        error: err
          ? {
              message: str(err.message),
              retryable: typeof err.retryable === 'boolean' ? err.retryable : undefined,
              code: str(err.code),
              httpStatus: num(err.httpStatus),
            }
          : undefined,
        sessionSettled: frame.sessionSettled !== false,
      };
      break;
    }
    case 'auto_compaction_start':
      event = { kind: 'auto_compaction_start', reason: str(frame.reason) };
      break;
    case 'auto_compaction_end': {
      const res = isRecord(frame.result) ? frame.result : undefined;
      event = {
        kind: 'auto_compaction_end',
        tokensBefore: res ? num(res.tokensBefore) : undefined,
        aborted: frame.aborted === true,
        errorMessage: str(frame.errorMessage),
      };
      break;
    }
    case 'extension_ui_request': {
      const method = str(frame.method);
      if (method) {
        const uiClass = classifyInboundFrame(OMP_UI_REQUEST_CATALOG, method, frame, {
          census: ctx.census,
          emitSafeIgnoreIssue: ctx.emitSafeIgnoreIssue,
          issueDetail: `extension_ui_request:${method}`,
        });
        extraResults.push(uiClass.result);
      }
      event = { kind: 'extension_ui_request', id: str(frame.id), method, frame };
      break;
    }
    case 'host_tool_call':
    case 'host_tool_cancel':
    case 'host_uri_request':
      event = { kind: type, frame };
      break;
    case 'host_uri_cancel':
      event = { kind: 'host_uri_cancel', id: str(frame.id) ?? '', targetId: str(frame.targetId) ?? '' };
      break;
    case 'host_tool_update':
      event = { kind: 'host_tool_update', id: str(frame.id) ?? '' };
      break;
    case 'thinking_level_changed':
      event = { kind: 'thinking_level_changed', thinkingLevel: str(frame.thinkingLevel) };
      break;
    case 'config_update': {
      const model = isRecord(frame.model) ? frame.model : undefined;
      const p = model ? str(model.provider) : undefined;
      const mid = model ? str(model.id) : undefined;
      event = {
        kind: 'config_update',
        model,
        modelKey: p && mid ? `${p}/${mid}` : mid,
        thinkingLevel: str(frame.thinkingLevel),
      };
      break;
    }
    case 'session_info_update':
      event = { kind: 'session_info_update', title: str(frame.title) };
      break;
    case 'subagent_lifecycle':
    case 'subagent_progress':
    case 'subagent_event':
      event = { kind: type, type, frame };
      break;
    case 'queue_update':
      event = {
        kind: 'queue_update',
        steering: Array.isArray(frame.steering) ? frame.steering.length : 0,
        followUp: Array.isArray(frame.followUp) ? frame.followUp.length : 0,
      };
      break;
    case 'goal_updated':
      event = { kind: 'goal_updated', goal: goalInfoFrom(isRecord(frame.goal) ? frame.goal : undefined) };
      break;
    case 'todo_reminder':
      event = { kind: 'todo_reminder', entries: Array.isArray(frame.todos) ? (mapOmpTodos(frame.todos) ?? []) : undefined };
      break;
    case 'available_commands_update': {
      let commands: SlashCommandInfo[] | undefined;
      if (Array.isArray(frame.commands)) {
        commands = [];
        for (const item of frame.commands) {
          if (!isRecord(item)) continue;
          const info = commandInfoFrom(item);
          if (info) commands.push(info);
        }
      }
      event = { kind: 'available_commands_update', commands };
      break;
    }
    case 'command_output':
      event = { kind: 'command_output', text: str(frame.text) };
      break;
    case 'notice':
      event = { kind: 'notice', level: str(frame.level) ?? 'info', message: str(frame.message) ?? '' };
      break;
    case 'extension_error':
    case 'rpc_frame_error':
      event = { kind: type, message: str(frame.message) ?? str(frame.error) ?? '', auditRaw: frame };
      break;
    case 'response':
      event = { kind: 'response', command: str(frame.command), success: frame.success };
      break;
    case 'auto_retry_start':
      event = {
        kind: 'auto_retry_start',
        attempt: num(frame.attempt) ?? 1,
        maxAttempts: num(frame.maxAttempts) ?? 10,
        delayMs: num(frame.delayMs) ?? 0,
        message: str(frame.errorMessage) ?? '',
        errorId: num(frame.errorId),
      };
      break;
    case 'auto_retry_end':
      event = {
        kind: 'auto_retry_end',
        attempt: num(frame.attempt) ?? 1,
        success: frame.success === true,
        finalError: str(frame.finalError),
      };
      break;
    default:
      event = { kind: frameClass.status === 'ignored' ? 'ignored' : 'unknown', type };
      break;
  }

  return { result: mergeDecodeResults(...extraResults), event, type };
}
