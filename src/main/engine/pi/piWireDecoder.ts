/**
 * piWireDecoder —— Pi RPC 协议纯无状态解码器（Wire / EventFrame -> CanonicalFrame[]）。
 *
 * 设计约束（Stage 3）：
 *  · 纯函数模块：零 class、零 async/await、零 IO / logger / Registry / Controller 依赖；
 *  · `tool.upsert` 显式声明 `mode: 'patch' | 'snapshot'`：沿用 Pi 既有的补丁语义（开卡、`tool_execution_update`
 *    与终态 `tool_execution_end` / `turn_end` 均传 `'patch'`，由 `ToolCardController` 防回退并在终态保留结构）；
 *  · 直接复用于 `PiAdapter` 与 `piWireDecoder.test.ts` 的真实 `wire.jsonl` 回放验证。
 */

import type {
  EngineEvent,
  PermissionMode,
  ToolCallContent,
  ToolCallStatus,
  UsageInfo,
} from '@shared/types';
import {
  classifyInboundFrame,
  mergeDecodeResults,
  reduceTurnSettlement,
  type CanonicalFrame,
  type CanonicalToolUpsertFrame,
  type ProtocolIssue,
  type PureWireDecoder,
  type TurnBackgroundKind,
  type WireDecodeResult,
} from '../ir';
import { piToolStartContent } from './piAdapterInputs';
import { PI_EVENT_CATALOG, PI_STATELESS_NOOP_TELEMETRY } from './dialect';
import {
  isPiExtensionUIRequest,
  isPiResponse,
  parsePiFrame,
  piToolKind,
  piToolLocations,
  piToolStatus,
  piToolTitle,
  type PiEventFrame,
  type PiExtensionUIRequest,
  type PiFrame,
} from './piProtocol';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `piProtocol.piToolResultText` 的镜像：避免任何非纯依赖同时抽取 result 文本。 */
function extractPiToolResultText(result: unknown): string | undefined {
  if (!isRecord(result)) return undefined;
  const content = result.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) {
    return typeof result.output === 'string' ? result.output : undefined;
  }
  const parts: string[] = [];
  let images = 0;
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (block.type === 'image') images += 1;
  }
  const text = parts.join('\n');
  if (images > 0) return text ? `${text}\n[image]` : '[image]';
  return text || undefined;
}

export function decodePiToolStartFrame(input: {
  turnId: number;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  mode?: 'patch' | 'snapshot';
}): CanonicalToolUpsertFrame {
  const kind = piToolKind(input.toolName);
  const startContent = piToolStartContent(kind, input.args);
  const locations = piToolLocations(input.args);
  const title = piToolTitle(input.toolName, input.args);
  return {
    kind: 'tool.upsert',
    mode: input.mode ?? 'patch',
    turnId: input.turnId,
    toolCallId: input.toolCallId,
    toolName: input.toolName,
    ...(title === undefined ? {} : { title }),
    toolKind: kind,
    status: 'in_progress',
    ...(locations.length > 0 ? { locations } : {}),
    ...(startContent === undefined ? {} : { content: startContent as ToolCallContent }),
  };
}

export function decodePiToolUpdateFrame(input: {
  turnId: number;
  toolCallId: string;
  toolName?: string;
  partialResult: unknown;
}): CanonicalToolUpsertFrame | undefined {
  const text = extractPiToolResultText(input.partialResult);
  if (!text) return undefined;
  const name = input.toolName ?? '';
  return {
    kind: 'tool.upsert',
    mode: 'patch',
    turnId: input.turnId,
    toolCallId: input.toolCallId,
    ...(name ? { toolName: name } : {}),
    toolKind: piToolKind(name),
    status: 'in_progress',
    content: { text },
  };
}

export function decodePiToolEndFrame(input: {
  turnId: number;
  toolCallId: string;
  toolName?: string;
  isError: boolean;
  result: unknown;
}): CanonicalToolUpsertFrame {
  const name = input.toolName ?? '';
  const text = extractPiToolResultText(input.result);
  const status: ToolCallStatus = piToolStatus(input.isError, input.result);
  return {
    kind: 'tool.upsert',
    mode: 'patch',
    turnId: input.turnId,
    toolCallId: input.toolCallId,
    ...(name ? { toolName: name } : {}),
    toolKind: piToolKind(name),
    status,
    ...(text ? { content: { text } } : {}),
  };
}

export function decodePiModelsFrame(current: string, available: string[]): CanonicalFrame {
  return { kind: 'models.update', current, available };
}

export function decodePiModesFrame(
  current: PermissionMode = 'default',
  available: PermissionMode[] = ['default'],
  planMode = false,
): CanonicalFrame {
  return { kind: 'modes.update', current, available, planMode };
}

export function decodePiThinkingFrame(
  current: string,
  available: string[],
  model?: string,
): CanonicalFrame {
  return {
    kind: 'thinking.update',
    current,
    available,
    ...(model ? { model } : {}),
  };
}

export function decodePiUsageFrame(
  used: number,
  size: number,
  costUsd?: number,
  origin?: 'model-switch',
): CanonicalFrame {
  return {
    kind: 'usage.update',
    used,
    size,
    ...(costUsd !== undefined && costUsd > 0 ? { costUsd } : {}),
    ...(origin ? { origin } : {}),
  };
}

export function decodePiCommandsFrame(
  commands: Array<{ name: string; description?: string; argumentHint?: string }>,
): CanonicalFrame {
  return { kind: 'commands.update', commands };
}

export function decodePiErrorFrame(input: {
  turnId?: number;
  source?: 'engine' | 'provider';
  message: string;
  code?: string;
  transient?: boolean;
}): CanonicalFrame {
  return {
    kind: 'error',
    ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
    source: input.source ?? 'provider',
    message: input.message,
    ...(input.code !== undefined ? { code: input.code } : {}),
    ...(input.transient !== undefined ? { transient: input.transient } : {}),
  };
}

export type PiBackgroundKind = TurnBackgroundKind;

export function decodePiTurnEndFrame(input: {
  turnId: number;
  stopReason: string;
  usage: UsageInfo | undefined;
  turnStartAt: number | undefined;
  backgroundKind?: PiBackgroundKind;
  now: number;
}): CanonicalFrame {
  const piTurnProfile = {
    quietWindowMs: 2_000,
    selfResumedQuietMs: 0,
    noOpVerifyMs: 45_000,
    supportsSpontaneousTurns: true,
    spontaneousStopReason: 'background' as const,
    continuationFlagMode: 'spontaneous' as const,
    supportsNoOpReplayGuard: false,
    watchdogKillStopReason: 'error' as const,
    settleOpenQuestionsOnTurnEnd: false,
    spontaneousShowStats: false,
    keepDurationKey: true,
    keepUsageKey: true,
  };
  const active = reduceTurnSettlement(
    {
      nextTurnId: Math.max(0, input.turnId - 1),
      activeTurn: {
        turnId: input.turnId,
        origin: input.backgroundKind ? 'background' : 'user',
        startedAtMs: input.turnStartAt ?? 0,
        keepDurationKey: true,
        ...(input.backgroundKind !== undefined ? { backgroundKind: input.backgroundKind } : {}),
      },
      settledTurnIds: [],
      cancelRequested: false,
      turnHadError: false,
      pendingBackgroundKind: undefined,
      disposed: false,
    },
    {
      kind: 'turn.settlement',
      op: 'turn-finished',
      turnId: input.turnId,
      stopReason: input.stopReason,
      usage: input.usage,
      showStats: false,
      ...(input.backgroundKind !== undefined ? { backgroundKind: input.backgroundKind } : {}),
      durationMs: input.turnStartAt ? input.now - input.turnStartAt : undefined,
      emitIdle: false,
    },
    piTurnProfile,
    input.now,
  );
  const turnEnd = active.frames.find((f): f is Extract<CanonicalFrame, { kind: 'turn.ended' }> => f.kind === 'turn.ended');
  return turnEnd!;
}

export function decodePiStreamDeltaFrame(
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

export function decodePiNoticeFrame(turnId: number, text: string): CanonicalFrame {
  return { kind: 'system.notice', turnId, text };
}

export function decodePiRetryScheduledFrame(input: {
  turnId: number;
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  nextAt: number;
  message?: string;
}): CanonicalFrame {
  return {
    kind: 'turn.retry.scheduled',
    turnId: input.turnId,
    retryId: `pi-retry-${input.turnId}`,
    attempt: input.attempt,
    maxAttempts: input.maxAttempts,
    delayMs: input.delayMs,
    nextAt: input.nextAt,
    message: input.message ?? 'retry',
  };
}

export function decodePiRetryRecoveredFrame(turnId: number, attempts: number): CanonicalFrame {
  return {
    kind: 'turn.retry.recovered',
    turnId,
    retryId: `pi-retry-${turnId}`,
    attempts,
  };
}

export function decodePiRetryExhaustedFrame(
  turnId: number,
  attempts: number,
  message?: string,
): CanonicalFrame {
  return {
    kind: 'turn.retry.exhausted',
    turnId,
    retryId: `pi-retry-${turnId}`,
    attempts,
    ...(message !== undefined ? { message } : {}),
  };
}

export function decodePiPermissionResolvedFrame(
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

export function decodePiSessionStatusFrame(
  status: 'starting' | 'running' | 'awaiting' | 'idle' | 'closed' | 'error',
  detail?: string,
): CanonicalFrame {
  return {
    kind: 'session.status',
    status,
    ...(detail !== undefined ? { detail } : {}),
  };
}

export function decodePiSessionMetaFrame(
  patch: Partial<{ engineSessionId: string; resumeDowngraded: boolean }>,
): CanonicalFrame {
  return { kind: 'session.meta', patch };
}

export function decodePiTurnStartedFrame(turnId: number): CanonicalFrame {
  return { kind: 'turn.started', turnId };
}

export interface PiWireDecodeResult {
  frames: CanonicalFrame[];
  issues: ProtocolIssue[];
}

/**
 * 纯无状态解码单条录制 `wire.jsonl` 行（兼容 `{channel, direction, payload}` 信封与裸 `PiFrame`），
 * 返回合法 `CanonicalFrame[]` 以及结构化 `ProtocolIssue[]`（区别 `safe-ignore` / `unknown` / `parse-fail`）。
 */
export function decodePiWireRecordWithIssues(
  raw: unknown,
  context: { turnId: number; now?: number; localize?: (zh: string, en: string) => string },
): PiWireDecodeResult {
  const localize = context.localize ?? ((_zh: string, en: string) => en);
  let payload: unknown = raw;
  if (isRecord(raw) && typeof raw.direction === 'string' && 'payload' in raw) {
    if (raw.direction !== 'in') return { frames: [], issues: [] };
    payload = raw.payload;
  }
  const parsed = isRecord(payload)
    ? typeof payload.type === 'string' && payload.type.length > 0
      ? { frame: payload as PiFrame }
      : undefined
    : typeof payload === 'string'
      ? parsePiFrame(payload)
      : undefined;
  const frame = parsed?.frame;
  if (!frame) {
    return {
      frames: [],
      issues: [{ kind: 'parse-fail', engine: 'pi', detail: 'invalid-pi-wire-record', raw }],
    };
  }
  if (isPiResponse(frame) || isPiExtensionUIRequest(frame)) {
    return { frames: [], issues: [] };
  }
  return decodePiEventStatelessWithIssues(frame, { ...context, localize });
}

/**
 * 纯无状态解码单条录制 `wire.jsonl` 行（仅返回 `CanonicalFrame[]`，兼容既有调用方）。
 */
export function decodePiWireRecord(
  raw: unknown,
  context: { turnId: number; now?: number; localize?: (zh: string, en: string) => string },
): CanonicalFrame[] {
  return decodePiWireRecordWithIssues(raw, context).frames;
}

function decodePiEventStatelessWithIssues(
  frame: PiEventFrame,
  context: { turnId: number; now?: number; localize: (zh: string, en: string) => string },
): PiWireDecodeResult {
  const { turnId, localize } = context;
  switch (frame.type) {
    case 'message_update': {
      const ev = isRecord(frame.assistantMessageEvent) ? frame.assistantMessageEvent : undefined;
      if (!ev || typeof ev.delta !== 'string' || !ev.delta) return { frames: [], issues: [] };
      if (ev.type === 'text_delta') return { frames: [decodePiStreamDeltaFrame(turnId, 'text', ev.delta)], issues: [] };
      if (ev.type === 'thinking_delta') return { frames: [decodePiStreamDeltaFrame(turnId, 'thinking', ev.delta)], issues: [] };
      return { frames: [], issues: [] };
    }
    case 'tool_execution_start': {
      const id = typeof frame.toolCallId === 'string' ? frame.toolCallId : '';
      const name = typeof frame.toolName === 'string' ? frame.toolName : '';
      if (!id || !name) return { frames: [], issues: [] };
      const args = isRecord(frame.args) ? frame.args : {};
      return { frames: [decodePiToolStartFrame({ turnId, toolCallId: id, toolName: name, args })], issues: [] };
    }
    case 'tool_execution_update': {
      const id = typeof frame.toolCallId === 'string' ? frame.toolCallId : '';
      if (!id) return { frames: [], issues: [] };
      const u = decodePiToolUpdateFrame({
        turnId,
        toolCallId: id,
        toolName: typeof frame.toolName === 'string' ? frame.toolName : undefined,
        partialResult: frame.partialResult,
      });
      return { frames: u ? [u] : [], issues: [] };
    }
    case 'tool_execution_end': {
      const id = typeof frame.toolCallId === 'string' ? frame.toolCallId : '';
      if (!id) return { frames: [], issues: [] };
      return {
        frames: [
          decodePiToolEndFrame({
            turnId,
            toolCallId: id,
            toolName: typeof frame.toolName === 'string' ? frame.toolName : undefined,
            isError: frame.isError === true,
            result: frame.result,
          }),
        ],
        issues: [],
      };
    }
    case 'turn_end': {
      const results = Array.isArray(frame.toolResults) ? frame.toolResults : [];
      const out: CanonicalFrame[] = [];
      for (const r of results) {
        if (!isRecord(r)) continue;
        const id = typeof r.toolCallId === 'string' ? r.toolCallId : '';
        if (!id) continue;
        out.push(
          decodePiToolEndFrame({
            turnId,
            toolCallId: id,
            toolName: typeof r.toolName === 'string' ? r.toolName : undefined,
            isError: r.isError === true,
            result: r,
          }),
        );
      }
      return { frames: out, issues: [] };
    }
    case 'agent_end':
      return {
        frames:
          frame.willRetry === true
            ? [decodePiNoticeFrame(turnId, localize('Pi 将自动重试本次调用', 'Pi will retry this call automatically'))]
            : [],
        issues: [],
      };
    case 'auto_retry_start': {
      const attempt = typeof frame.attempt === 'number' ? frame.attempt : 1;
      const maxAttempts = typeof frame.maxAttempts === 'number' ? frame.maxAttempts : attempt;
      const delayMs = typeof frame.delayMs === 'number' ? frame.delayMs : 0;
      const now = context.now ?? 0;
      return {
        frames: [
          decodePiRetryScheduledFrame({
            turnId,
            attempt,
            maxAttempts,
            delayMs,
            nextAt: now + delayMs,
            message: typeof frame.errorMessage === 'string' ? frame.errorMessage : 'retry',
          }),
        ],
        issues: [],
      };
    }
    case 'auto_retry_end': {
      const attempt = typeof frame.attempt === 'number' ? frame.attempt : 1;
      if (frame.success === true) return { frames: [decodePiRetryRecoveredFrame(turnId, attempt)], issues: [] };
      return {
        frames: [
          decodePiRetryExhaustedFrame(
            turnId,
            attempt,
            typeof frame.finalError === 'string' ? frame.finalError : undefined,
          ),
        ],
        issues: [],
      };
    }
    case 'agent_settled':
      return {
        frames: [
          decodePiTurnEndFrame({
            turnId,
            stopReason: frame.aborted === true ? 'cancelled' : 'end_turn',
            usage: undefined,
            turnStartAt: undefined,
            now: context.now ?? 0,
          }),
        ],
        issues: [],
      };
    case 'extension_error': {
      const detail = typeof frame.error === 'string' ? frame.error : 'extension error';
      return {
        frames: [],
        issues: [
          {
            kind: 'unsupported',
            engine: 'pi',
            detail: `extension-error:${String(frame.event ?? 'unknown')}`,
            raw: detail,
          },
        ],
      };
    }
    default: {
      if (PI_STATELESS_NOOP_TELEMETRY.has(frame.type)) {
        return {
          frames: [],
          issues: [{ kind: 'safe-ignore', engine: 'pi', detail: `event:${frame.type}`, raw: frame }],
        };
      }
      const cls = classifyInboundFrame(PI_EVENT_CATALOG, frame.type, frame, {
        emitSafeIgnoreIssue: true,
        issueDetail: `event:${String(frame.type)}`,
      });
      return {
        frames: [],
        issues: [...cls.result.issues.map((issue) => ({ ...issue, raw: frame }))],
      };
    }
  }
}

export function decodePiUiCardToCanonical(
  event: Extract<EngineEvent, { type: 'permission.request' }>,
): CanonicalFrame {
  const { type: _type, ...rest } = event;
  return { kind: 'permission.request', ...rest };
}

export function decodePiExtensionUiMethodName(req: PiExtensionUIRequest): string {
  return req.method;
}

export interface PiWireDecodeContext {
  turnId: number;
  now?: number;
  localize?: (zh: string, en: string) => string;
}

/** `PureWireDecoder` 契约入口：将单条或批量 Pi wire 记录解码为 `{ intents, issues }`。 */
export const decodePiWireResult: PureWireDecoder<unknown, PiWireDecodeContext> = (
  raw,
  context,
): WireDecodeResult => {
  if (Array.isArray(raw)) {
    return mergeDecodeResults(
      ...raw.map((entry) => {
        const { frames, issues } = decodePiWireRecordWithIssues(entry, context);
        return { intents: frames, issues };
      }),
    );
  }
  const { frames, issues } = decodePiWireRecordWithIssues(raw, context);
  return { intents: frames, issues };
};

export {
  decodePiEventInbound,
  decodePiUiInbound,
  type PiDecodedEventInbound,
  type PiDecodedUiInbound,
} from './dialectInbound';
