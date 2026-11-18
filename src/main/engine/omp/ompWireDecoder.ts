/**
 * ompWireDecoder —— oh-my-pi (`omp --mode rpc-ui`) 协议纯无状态解码器。
 *
 * 设计约束（Stage 3）：
 *  · 纯函数模块：零 class、零 async/await、零 IO / logger / Registry / Controller 依赖；
 *  · 所有 `tool.upsert` 帧显式声明 `mode: 'patch' | 'snapshot'`（开卡/流式进度与后台在途
 *    用 `'patch'`，终态 `completed` / `failed` / `canceled` 一律 `'snapshot'`）；
 *  · 直接复用于 `OmpAdapter`、`OmpCompactCards`、`OmpTurnLifecycle` 与 `ompWireDecoder.test.ts`。
 */

import type {
  GoalInfo,
  PermissionMode,
  PlanEntry,
  SlashCommandInfo,
  ToolCallContent,
  ToolCallStatus,
  UsageInfo,
} from '@shared/types';
import { ompToolKind } from '@shared/ompTool';
import { shellCommandTitle } from '@shared/shellCommand';
import { captureTaskPrompt } from '@shared/subagentTranscript';
import {
  classifyInboundFrame,
  decodeResult,
  mergeDecodeResults,
  type CanonicalFrame,
  type CanonicalToolUpsertFrame,
  type PureWireDecoder,
  type WireDecodeResult,
} from '../ir';
import { buildToolContent, syntheticCardId, type ToolCardFrame } from '../toolCard';
import { OMP_FRAME_CATALOG } from './dialect';
import {
  AVAILABLE_MODES,
  asyncJobOf,
  batchTaskOf,
  goalInfoFrom,
  isRecord,
  mapOmpTodos,
  num,
  resolvedToolLocationsFor,
  str,
  toolCardContentFor,
} from './ompWire';
import type { OmpFrame } from './rpcTransport';
import { resultText, toolResultLocationsFor } from './toolResult';

function isTerminalToolStatus(status: ToolCallStatus | undefined): boolean {
  return status === 'completed' || status === 'failed' || status === 'canceled';
}

export function decodeOmpToolCardFrame(
  frame: ToolCardFrame,
  mode?: 'patch' | 'snapshot',
): CanonicalToolUpsertFrame {
  const resolvedMode = mode ?? (isTerminalToolStatus(frame.status) ? 'snapshot' : 'patch');
  const { locations, ...rest } = frame;
  return {
    kind: 'tool.upsert',
    mode: resolvedMode,
    ...rest,
    ...(locations === undefined ? {} : { locations: [...locations] }),
  };
}

export function decodeOmpCompactCardFrame(input: {
  turnId: number;
  toolCallId: string;
  status: ToolCallStatus;
  title: string;
  reason?: string;
}): CanonicalToolUpsertFrame {
  return {
    kind: 'tool.upsert',
    mode: isTerminalToolStatus(input.status) ? 'snapshot' : 'patch',
    turnId: input.turnId,
    toolCallId: input.toolCallId,
    title: input.title,
    toolKind: 'compact',
    status: input.status,
    ...(input.reason ? { content: buildToolContent({ text: input.reason }) } : {}),
  };
}

export function decodeOmpTaskToolCardFrame(input: {
  turnId: number;
  toolCallId: string;
  title?: string;
  status?: ToolCallStatus;
  content?: ToolCallContent;
}): CanonicalToolUpsertFrame {
  return {
    kind: 'tool.upsert',
    mode: isTerminalToolStatus(input.status) ? 'snapshot' : 'patch',
    turnId: input.turnId,
    toolCallId: input.toolCallId,
    toolKind: 'task',
    toolName: 'task',
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.content !== undefined ? { content: input.content } : {}),
  };
}

export function decodeOmpToolCardPayload(input: {
  turnId: number;
  toolCallId: string;
  toolName: string;
  cwd: string;
  args?: Record<string, unknown>;
  title?: string;
  status?: ToolCallStatus;
  content?: ToolCallContent;
  locations?: readonly string[];
}): CanonicalToolUpsertFrame {
  const rawTitle = input.title;
  const cleaned =
    rawTitle !== undefined && rawTitle !== ''
      ? shellCommandTitle(rawTitle, { cwd: input.cwd }) || rawTitle
      : undefined;
  let content = input.content;
  if (input.toolName === 'task' && input.args && !content?.taskPrompt) {
    const captured = captureTaskPrompt(input.args.task) ?? captureTaskPrompt(batchTaskOf(input.args));
    if (captured) content = { ...(content ?? {}), ...captured };
  }
  return {
    kind: 'tool.upsert',
    mode: isTerminalToolStatus(input.status) ? 'snapshot' : 'patch',
    turnId: input.turnId,
    toolCallId: input.toolCallId,
    ...(cleaned !== undefined ? { title: cleaned } : {}),
    toolKind: ompToolKind(input.toolName),
    ...(input.toolName ? { toolName: input.toolName } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(content !== undefined ? { content } : {}),
    ...(input.locations !== undefined ? { locations: [...input.locations] } : {}),
  };
}

export function decodeOmpSessionStatusFrame(
  status: 'starting' | 'running' | 'awaiting' | 'idle' | 'closed' | 'error',
  detail?: string,
): CanonicalFrame {
  return {
    kind: 'session.status',
    status,
    ...(detail !== undefined ? { detail } : {}),
  };
}

export function decodeOmpModesFrame(current: PermissionMode): CanonicalFrame {
  return { kind: 'modes.update', current, available: [...AVAILABLE_MODES], planMode: false };
}

export function decodeOmpModelsFrame(current: string, available: string[]): CanonicalFrame {
  return { kind: 'models.update', current, available };
}

export function decodeOmpTurnStartedFrame(turnId: number): CanonicalFrame {
  return { kind: 'turn.started', turnId };
}

export function decodeOmpTurnEndedFrame(input: {
  turnId: number;
  stopReason: string;
  usage?: UsageInfo;
  durationMs: number;
  apiDurationMs?: number;
  backgroundPending?: boolean;
  backgroundKind?: 'compact' | 'goal-idle' | 'task';
  showStats?: true;
}): CanonicalFrame {
  return {
    kind: 'turn.ended',
    turnId: input.turnId,
    stopReason: input.stopReason,
    ...(input.usage ? { usage: input.usage } : {}),
    durationMs: input.durationMs,
    ...(input.apiDurationMs !== undefined ? { apiDurationMs: input.apiDurationMs } : {}),
    ...(input.backgroundPending ? { backgroundPending: true } : {}),
    ...(input.backgroundKind ? { backgroundKind: input.backgroundKind } : {}),
    ...(input.showStats ? { showStats: true } : {}),
  };
}

export function decodeOmpErrorFrame(input: {
  turnId?: number;
  source: 'client' | 'engine' | 'provider';
  message: string;
  code?: string;
  status?: number;
  transient?: boolean;
  retry?: { text?: string; displayText?: string; maxAttempts?: number };
}): CanonicalFrame {
  return {
    kind: 'error',
    ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
    source: input.source,
    message: input.message,
    ...(input.code ? { code: input.code } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.transient !== undefined ? { transient: input.transient } : {}),
    ...(input.retry?.text ? { retryText: input.retry.text } : {}),
    ...(input.retry?.displayText ? { retryDisplayText: input.retry.displayText } : {}),
    ...(input.retry?.maxAttempts !== undefined ? { retryMaxAttempts: input.retry.maxAttempts } : {}),
  };
}

export function decodeOmpNoticeFrame(turnId: number, text: string): CanonicalFrame {
  return { kind: 'system.notice', turnId, text };
}

export function decodeOmpUsageFrame(used: number, size: number, origin?: 'model-switch'): CanonicalFrame {
  return { kind: 'usage.update', used, size, ...(origin ? { origin } : {}) };
}

export function decodeOmpPlanUpdateFrame(
  turnId: number,
  entries: PlanEntry[],
  sessionLevel?: boolean,
): CanonicalFrame {
  return { kind: 'plan.update', turnId, ...(sessionLevel ? { sessionLevel: true } : {}), entries };
}

export function decodeOmpGoalUpdateFrame(goal: GoalInfo | null): CanonicalFrame {
  return { kind: 'goal.update', goal };
}

export function decodeOmpThinkingUpdateFrame(current: string, available: string[], model?: string): CanonicalFrame {
  return { kind: 'thinking.update', current, available, ...(model ? { model } : {}) };
}

export function isOmpCustomMessageEndFrame(frame: OmpFrame | undefined): boolean {
  const message = frame && isRecord(frame.message) ? frame.message : undefined;
  return message?.role === 'custom';
}

export function decodeOmpSubagentDurationFrame(durationMs: number, turnId?: number): CanonicalFrame {
  return {
    kind: 'usage.subagent-duration',
    ...(turnId !== undefined ? { turnId } : {}),
    durationMs,
  };
}

function modelKeyOfRecord(model: Record<string, unknown>): string | undefined {
  const provider = str(model.provider);
  const id = str(model.id);
  if (provider && id) return `${provider}/${id}`;
  return id;
}

/**
 * 纯无状态解码单条 OMP 录制 `wire.jsonl` 行或裸 `OmpFrame` 到 `CanonicalFrame[]`，
 * 供 `ompWireDecoder.test.ts` 全场景 `wire.jsonl` 回放验证。
 */
export function decodeOmpWireRecord(
  raw: unknown,
  context: {
    turnId: number;
    cwd?: string;
    availableModels?: string[];
  },
): CanonicalFrame[] {
  if (!isRecord(raw)) return [];
  let frame: OmpFrame | undefined;
  if (typeof raw.channel === 'string' && 'payload' in raw) {
    if (raw.direction !== 'in' || raw.channel !== 'rpc') return [];
    if (!isRecord(raw.payload)) return [];
    frame = raw.payload as OmpFrame;
  } else {
    frame = raw as OmpFrame;
  }
  const type = str(frame.type);
  if (!type) return [];
  const turnId = context.turnId;
  const cwd = context.cwd ?? '/tmp/workspace';

  switch (type) {
    case 'agent_start':
      return [decodeOmpTurnStartedFrame(turnId), decodeOmpSessionStatusFrame('running')];
    case 'message_update': {
      const event = isRecord(frame.assistantMessageEvent) ? frame.assistantMessageEvent : undefined;
      if (!event) return [];
      const eventType = str(event.type);
      const delta = str(event.delta);
      if (delta === undefined) return [];
      if (eventType === 'thinking_delta') {
        return delta.length > 0 ? [{ kind: 'thinking.delta', turnId, text: delta }] : [];
      }
      if (eventType === 'text_delta') {
        return delta.length > 0 ? [{ kind: 'text.delta', turnId, text: delta }] : [];
      }
      return [];
    }
    case 'tool_execution_start': {
      const toolCallId = str(frame.toolCallId);
      if (!toolCallId) return [];
      const toolName = str(frame.toolName) ?? '';
      const args = isRecord(frame.args) ? frame.args : undefined;
      const intent = str(frame.intent);
      const readPath = toolName === 'read' ? str(args?.path) : undefined;
      const rawTitle = readPath ?? intent?.split('\n', 1)[0]?.trim();
      const content = buildToolContent(toolCardContentFor(toolName, args, intent) ?? {});
      return [
        decodeOmpToolCardPayload({
          turnId,
          toolCallId,
          toolName,
          cwd,
          args,
          ...(rawTitle ? { title: rawTitle } : {}),
          status: 'in_progress',
          ...(content !== undefined ? { content } : {}),
        }),
      ];
    }
    case 'tool_execution_update': {
      const toolCallId = str(frame.toolCallId);
      if (!toolCallId) return [];
      const toolName = str(frame.toolName) ?? '';
      const text = resultText(frame.partialResult);
      const rawTitle = text?.split('\n', 1)[0]?.trim();
      const content = text !== undefined ? buildToolContent({ text }) : undefined;
      return [
        decodeOmpToolCardPayload({
          turnId,
          toolCallId,
          toolName,
          cwd,
          ...(rawTitle ? { title: rawTitle } : {}),
          status: 'in_progress',
          ...(content !== undefined ? { content } : {}),
        }),
      ];
    }
    case 'tool_execution_end': {
      const toolCallId = str(frame.toolCallId);
      if (!toolCallId) return [];
      const toolName = str(frame.toolName) ?? '';
      const text = resultText(frame.result);
      const rawTitle = text?.split('\n', 1)[0]?.trim();
      const locations = toolResultLocationsFor(toolName, frame.result) ?? resolvedToolLocationsFor(toolName, frame.result);
      const detached = str(asyncJobOf(frame.result)?.state) === 'running';
      const isLoading = detached && toolName === 'task';
      const status: ToolCallStatus = frame.isError === true ? 'failed' : isLoading ? 'in_progress' : 'completed';
      const content = buildToolContent(
        isLoading
          ? { ...(text !== undefined ? { text } : {}), background: true, receipt: true }
          : text !== undefined
            ? { text }
            : {},
      );
      return [
        decodeOmpToolCardPayload({
          turnId,
          toolCallId,
          toolName,
          cwd,
          ...(rawTitle ? { title: rawTitle } : {}),
          status,
          ...(content !== undefined ? { content } : {}),
          ...(locations !== undefined ? { locations } : {}),
        }),
      ];
    }
    case 'prompt_result': {
      const status = str(frame.status) ?? 'completed';
      const stopReason = status === 'aborted' ? 'cancelled' : status === 'error' ? 'error' : 'end_turn';
      return [
        decodeOmpTurnEndedFrame({
          turnId,
          stopReason,
          durationMs: 0,
        }),
        decodeOmpSessionStatusFrame('idle'),
      ];
    }
    case 'auto_compaction_start': {
      const reason = str(frame.reason);
      return [
        decodeOmpCompactCardFrame({
          turnId,
          toolCallId: syntheticCardId('compact'),
          status: 'in_progress',
          title: 'Auto-compacting context...',
          ...(reason ? { reason } : {}),
        }),
      ];
    }
    case 'auto_compaction_end': {
      if (frame.aborted === true) {
        return [
          decodeOmpCompactCardFrame({
            turnId,
            toolCallId: syntheticCardId('compact'),
            status: 'canceled',
            title: 'Auto-compaction aborted',
          }),
        ];
      }
      const err = str(frame.errorMessage);
      return [
        decodeOmpCompactCardFrame({
          turnId,
          toolCallId: syntheticCardId('compact'),
          status: err ? 'failed' : 'completed',
          title: err ?? 'Compaction completed',
        }),
      ];
    }
    case 'thinking_level_changed': {
      const level = str(frame.thinkingLevel);
      return level ? [decodeOmpThinkingUpdateFrame(level, [])] : [];
    }
    case 'config_update': {
      const out: CanonicalFrame[] = [];
      const model = isRecord(frame.model) ? frame.model : undefined;
      if (model) {
        const key = modelKeyOfRecord(model);
        if (key) out.push(decodeOmpModelsFrame(key, context.availableModels ?? []));
      }
      const level = str(frame.thinkingLevel);
      if (level) out.push(decodeOmpThinkingUpdateFrame(level, []));
      return out;
    }
    case 'session_info_update': {
      const title = str(frame.title);
      return title ? [{ kind: 'session.meta', patch: { title } }] : [];
    }
    case 'goal_updated': {
      const goal = isRecord(frame.goal) ? frame.goal : undefined;
      return [decodeOmpGoalUpdateFrame(goalInfoFrom(goal))];
    }
    case 'todo_reminder': {
      if (!Array.isArray(frame.todos)) return [];
      const entries = mapOmpTodos(frame.todos) ?? [];
      return [decodeOmpPlanUpdateFrame(turnId, entries)];
    }
    case 'available_commands_update': {
      if (!Array.isArray(frame.commands)) return [];
      const commands: SlashCommandInfo[] = [];
      for (const item of frame.commands) {
        if (!isRecord(item)) continue;
        const name = str(item.name);
        if (!name) continue;
        const desc = str(item.description);
        commands.push({ name, description: desc ?? '' });
      }
      return [{ kind: 'commands.update', commands }];
    }
    case 'command_output': {
      const text = str(frame.text);
      return text ? [decodeOmpNoticeFrame(-1, text)] : [];
    }
    case 'notice': {
      const level = str(frame.level) ?? 'info';
      const message = str(frame.message);
      if (!message) return [];
      if (level === 'error') {
        return [decodeOmpErrorFrame({ source: 'engine', message, code: 'omp-notice-error' })];
      }
      return [decodeOmpNoticeFrame(-1, message)];
    }
    case 'extension_error': {
      const message = str(frame.message) ?? str(frame.error) ?? 'Engine extension error';
      return [decodeOmpErrorFrame({ source: 'engine', message, code: 'omp-extension-error' })];
    }
    case 'rpc_frame_error': {
      const message = str(frame.message) ?? str(frame.error) ?? 'RPC frame error';
      return [decodeOmpErrorFrame({ source: 'engine', message, code: 'omp-frame-error' })];
    }
    case 'auto_retry_start': {
      const attempt = num(frame.attempt) ?? 1;
      const maxAttempts = num(frame.maxAttempts) ?? 10;
      const delayMs = num(frame.delayMs) ?? 0;
      const message = str(frame.errorMessage) ?? '';
      const errorId = num(frame.errorId);
      const retryId = errorId !== undefined ? `omp-retry-${errorId}` : 'omp-retry';
      return [
        {
          kind: 'turn.retry.scheduled',
          turnId,
          retryId,
          attempt,
          maxAttempts,
          delayMs,
          nextAt: delayMs,
          message,
        },
      ];
    }
    case 'auto_retry_end': {
      const attempts = num(frame.attempt) ?? 1;
      const errorId = num(frame.errorId);
      const retryId = errorId !== undefined ? `omp-retry-${errorId}` : 'omp-retry';
      if (frame.success === true) {
        return [{ kind: 'turn.retry.recovered', turnId, retryId, attempts, source: 'engine' }];
      }
      return [
        {
          kind: 'turn.retry.exhausted',
          turnId,
          retryId,
          attempts,
          message: str(frame.finalError) ?? 'Engine auto-retry failed',
          source: 'engine',
        },
      ];
    }
    default:
      return [];
  }
}

export interface OmpWireDecodeContext {
  turnId?: number;
  cwd?: string;
  availableModels?: string[];
  emitSafeIgnoreIssue?: boolean;
}

function decodeSingleOmpRecordResult(
  raw: unknown,
  context: OmpWireDecodeContext = {},
): WireDecodeResult {
  if (!isRecord(raw)) {
    return decodeResult([], [
      { kind: 'parse-fail', engine: 'omp', detail: 'invalid-omp-wire-record', raw, severity: 'error' },
    ]);
  }
  let frame: OmpFrame | undefined;
  if (typeof raw.channel === 'string' && 'payload' in raw) {
    if (raw.channel !== 'rpc') return decodeResult([]);
    if (raw.direction !== undefined && raw.direction !== 'in') return decodeResult([]);
    if (!isRecord(raw.payload)) {
      return decodeResult([], [
        { kind: 'parse-fail', engine: 'omp', detail: 'invalid-omp-wire-record', raw, severity: 'error' },
      ]);
    }
    frame = raw.payload as OmpFrame;
  } else {
    frame = raw as OmpFrame;
  }
  const type = str(frame.type);
  if (!type) {
    return decodeResult([], [
      { kind: 'parse-fail', engine: 'omp', detail: 'omp-record:missing-type', raw, severity: 'error' },
    ]);
  }
  const cls = classifyInboundFrame(OMP_FRAME_CATALOG, type, frame, {
    emitSafeIgnoreIssue: context.emitSafeIgnoreIssue ?? true,
    issueDetail: `frame:${type}`,
  });
  return decodeResult(
    decodeOmpWireRecord(raw, {
      turnId: context.turnId ?? 1,
      cwd: context.cwd,
      availableModels: context.availableModels,
    }),
    cls.result.issues,
  );
}

/** `PureWireDecoder` 契约入口：将单条或批量 OMP RPC 录制记录解码为 `{ intents, issues }`。 */
export const decodeOmpWireResult: PureWireDecoder<unknown, OmpWireDecodeContext> = (
  raw,
  context = {},
): WireDecodeResult => {
  if (Array.isArray(raw)) {
    return mergeDecodeResults(...raw.map((entry) => decodeSingleOmpRecordResult(entry, context)));
  }
  return decodeSingleOmpRecordResult(raw, context);
};

export {
  decodeOmpInboundFrame,
  type OmpDecodedInboundFrame,
  type OmpDecodedNarrationBlock,
  type OmpInboundDecodeOutcome,
} from './dialectInbound';
