/**
 * kimiWireDecoder —— Kimi KAP 协议纯无状态解码器（Wire / KAP Event -> CanonicalFrame[]）。
 *
 * 设计约束（Stage 3）：
 *  · 纯函数模块：零 class、零 async/await、零 IO / logger / Registry / Controller 依赖；
 *  · 所有 `tool.upsert` 帧显式声明 `mode: 'patch' | 'snapshot'`；
 *  · 缺关键标识（如空 `toolCallId`、非法 `retryId`）时静默返回 `undefined` / `[]`，绝不发出脏帧。
 */

import type {
  PermissionOptionView,
  PlanEntry,
  ToolCallContent,
  ToolCallStatus,
} from '@shared/types';
import {
  decodeResult,
  type CanonicalFrame,
  type CanonicalToolUpsertFrame,
  type PureWireDecoder,
  type WireDecodeResult,
} from '../ir';
import type { SubagentProgressFrame } from '../subagentStream';
import { buildToolContent } from '../toolCard';
import { asRecord, mapGoalInfo, mapKapNotice, stringifyOutputFull } from './kapCommon';
import { mapTodoEntries } from './kapToolView';
import { TOWER_WORKER_PROFILE } from './towerBackground';

type Json = Record<string, unknown>;

function strOf(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function nonEmptyId(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v : undefined;
}

function numOf(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/**
 * 内部 `turn.retry` / `permission.resolved` 投影载荷 -> 强类型 `CanonicalFrame`。
 */
export function decodeKapInternalFrame(
  type: 'turn.retry' | 'permission.resolved',
  p: Json,
): CanonicalFrame | undefined {
  if (type === 'permission.resolved') {
    const requestId = nonEmptyId(p.requestId);
    if (!requestId) return undefined;
    const optionId =
      typeof p.optionId === 'string'
        ? p.optionId
        : Array.isArray(p.optionId)
          ? p.optionId.filter((v): v is string => typeof v === 'string')
          : undefined;
    const note = strOf(p.note);
    return {
      kind: 'permission.resolved',
      requestId,
      ...(optionId === undefined ? {} : { optionId }),
      ...(note === undefined ? {} : { note }),
    };
  }

  const phase = strOf(p.phase);
  const turnId = numOf(p.turnId);
  const retryId = nonEmptyId(p.retryId);
  if (!retryId || turnId === undefined) return undefined;
  const attempt = Math.max(1, numOf(p.attempt) ?? 1);
  const maxAttempts = numOf(p.maxAttempts);
  const message = strOf(p.message);
  const source =
    p.source === 'client' || p.source === 'provider' || p.source === 'engine' ? p.source : undefined;

  switch (phase) {
    case 'scheduled':
      return {
        kind: 'turn.retry.scheduled',
        turnId,
        retryId,
        attempt,
        maxAttempts: maxAttempts ?? attempt,
        delayMs: Math.max(0, numOf(p.delayMs) ?? 0),
        nextAt: numOf(p.nextAt) ?? 0,
        message: message ?? '',
      };
    case 'started':
      return {
        kind: 'turn.retry.started',
        turnId,
        retryId,
        attempt,
        ...(maxAttempts === undefined ? {} : { maxAttempts }),
        ...(message === undefined ? {} : { message }),
        ...(source === undefined ? {} : { source }),
      };
    case 'recovered':
      return {
        kind: 'turn.retry.recovered',
        turnId,
        retryId,
        ...(numOf(p.attempt) === undefined ? {} : { attempts: attempt }),
        ...(source === undefined ? {} : { source }),
      };
    case 'exhausted':
      return {
        kind: 'turn.retry.exhausted',
        turnId,
        retryId,
        attempts: Math.max(1, numOf(p.attempt) ?? maxAttempts ?? 1),
        ...(message === undefined ? {} : { message }),
        ...(source === undefined ? {} : { source }),
      };
    case 'cancelled':
      return { kind: 'turn.retry.cancelled', turnId, retryId };
    default:
      return undefined;
  }
}

export function decodeKapStreamDeltaFrame(
  type: 'assistant.delta' | 'thinking.delta',
  p: Json,
  turnId: number,
): CanonicalFrame | undefined {
  if (!p.delta) return undefined;
  return {
    kind: type === 'assistant.delta' ? 'text.delta' : 'thinking.delta',
    turnId,
    text: String(p.delta),
  };
}

export function decodeKapPlanFrame(
  input: { name?: unknown; args?: unknown; display?: unknown },
  turnId: number,
): CanonicalFrame | undefined {
  if (String(input.name ?? '') === 'TodoList') {
    const todos = asRecord(input.args)?.todos;
    if (Array.isArray(todos)) {
      return { kind: 'plan.update', turnId, entries: mapTodoEntries(todos) ?? [] };
    }
  }
  const display = asRecord(input.display);
  if (display?.kind === 'todo_list') {
    const entries: PlanEntry[] | undefined = mapTodoEntries(display.items);
    if (entries) return { kind: 'plan.update', turnId, entries };
  }
  return undefined;
}

export function decodeKapNotifyUserFrame(input: {
  turnId: number;
  toolCallId: string;
  args: unknown;
  fallbackTitle: string;
}): CanonicalToolUpsertFrame | undefined {
  if (!input.toolCallId.trim()) return undefined;
  const notifyArgs = asRecord(input.args);
  const notifyTitle = typeof notifyArgs?.title === 'string' ? notifyArgs.title.trim() : '';
  const notifyMessage = typeof notifyArgs?.message === 'string' ? notifyArgs.message.trim() : '';
  return {
    kind: 'tool.upsert',
    mode: 'patch',
    turnId: input.turnId,
    toolCallId: input.toolCallId,
    title: notifyTitle || input.fallbackTitle,
    toolName: 'NotifyUser',
    status: 'in_progress',
    ...(notifyMessage ? { content: { text: notifyMessage } } : {}),
  };
}

export function decodeKapToolStartedFrame(input: {
  turnId: number;
  toolCallId: string;
  title: string;
  toolName?: string;
  toolKind?: CanonicalToolUpsertFrame['toolKind'];
  content?: ToolCallContent;
  locations?: string[];
  bgWait?: boolean;
}): CanonicalToolUpsertFrame | undefined {
  if (!input.toolCallId.trim()) return undefined;
  const contentInput = input.bgWait ? { ...input.content, bgWait: true } : input.content;
  const built = contentInput ? buildToolContent(contentInput) : undefined;
  return {
    kind: 'tool.upsert',
    mode: 'patch',
    turnId: input.turnId,
    toolCallId: input.toolCallId,
    title: input.title,
    ...(input.toolName === undefined ? {} : { toolName: input.toolName }),
    ...(input.toolKind === undefined ? {} : { toolKind: input.toolKind }),
    status: 'in_progress',
    ...(built === undefined ? {} : { content: built }),
    ...(input.locations === undefined ? {} : { locations: input.locations }),
  };
}

export function decodeKapToolProgressFrame(
  p: Json,
  turnId: number,
): CanonicalToolUpsertFrame | undefined {
  const toolCallId = nonEmptyId(p.toolCallId);
  if (!toolCallId) return undefined;
  const update = asRecord(p.update);
  const line = update?.text == null ? '' : String(update.text);
  if (!line) return undefined;
  const lastLine = line.split(/\r?\n/).pop() ?? line;
  const content = buildToolContent({ progress: { line: lastLine } });
  return {
    kind: 'tool.upsert',
    mode: 'patch',
    turnId,
    toolCallId,
    ...(content === undefined ? {} : { content }),
  };
}

export function decodeKapToolResultFrame(input: {
  turnId: number;
  toolCallId: string;
  isError: boolean;
  output?: unknown;
  toolName?: string;
  receipt?: { brief: string; merged: boolean; existingStatus?: ToolCallStatus };
}): CanonicalToolUpsertFrame | undefined {
  if (!input.toolCallId.trim()) return undefined;
  if (input.receipt) {
    const receiptContent = buildToolContent({
      receipt: true,
      text: input.receipt.brief,
      ...(input.receipt.merged ? { background: true } : {}),
    });
    return {
      kind: 'tool.upsert',
      mode: 'snapshot',
      turnId: input.turnId,
      toolCallId: input.toolCallId,
      status: input.receipt.merged ? (input.receipt.existingStatus ?? 'in_progress') : 'completed',
      ...(input.toolName === undefined ? {} : { toolName: input.toolName }),
      ...(receiptContent === undefined ? {} : { content: receiptContent }),
    };
  }
  const text = stringifyOutputFull(input.output);
  const content = buildToolContent({ text });
  return {
    kind: 'tool.upsert',
    mode: 'snapshot',
    turnId: input.turnId,
    toolCallId: input.toolCallId,
    status: input.isError ? 'failed' : 'completed',
    ...(input.toolName === undefined ? {} : { toolName: input.toolName }),
    ...(content === undefined ? {} : { content }),
  };
}

export function decodeKapCompactFrame(input: {
  turnId: number;
  toolCallId: string;
  title: string;
  status: 'in_progress' | 'completed' | 'canceled';
}): CanonicalToolUpsertFrame | undefined {
  if (!input.toolCallId.trim()) return undefined;
  return {
    kind: 'tool.upsert',
    mode: input.status === 'in_progress' ? 'patch' : 'snapshot',
    turnId: input.turnId,
    toolCallId: input.toolCallId,
    title: input.title,
    toolKind: 'compact',
    status: input.status,
  };
}

export function decodeKapErrorFrame(
  p: Json,
  turnId: number | undefined,
  unknownFallback: string,
): CanonicalFrame {
  const code = String(p.code ?? '');
  const meta = mapKapNotice({
    code,
    source: p.source == null ? undefined : String(p.source),
    retryable: typeof p.retryable === 'boolean' ? p.retryable : undefined,
    quotaExhausted: typeof p.quotaExhausted === 'boolean' ? p.quotaExhausted : undefined,
  });
  return {
    kind: 'error',
    ...(turnId === undefined ? {} : { turnId }),
    source: meta.source,
    message: String(p.message ?? (code || unknownFallback)),
    code,
    transient: meta.transient,
    quotaExhausted: meta.quotaExhausted,
  };
}

export function decodeKapSubagentSpawnFrame(input: {
  turnId: number;
  toolCallId: string;
  title: string;
  accepted: boolean;
  model?: unknown;
  rawName?: string;
  runInBackground?: boolean;
  adopt: boolean;
  childAgentId: string;
}): CanonicalToolUpsertFrame | undefined {
  if (!input.toolCallId.trim()) return undefined;
  const content = buildToolContent({
    subagent: {
      ...(input.model == null ? {} : { model: String(input.model) }),
      ...(input.rawName === TOWER_WORKER_PROFILE ? { agentType: input.rawName } : {}),
      transcriptIds: [input.childAgentId],
    },
    background: input.accepted ? (input.runInBackground === true || !input.adopt ? true : undefined) : false,
  });
  return {
    kind: 'tool.upsert',
    mode: 'patch',
    turnId: input.turnId,
    toolCallId: input.toolCallId,
    title: input.title,
    toolName: 'subagent',
    toolKind: 'task',
    status: input.accepted ? 'in_progress' : 'canceled',
    ...(content === undefined ? {} : { content }),
  };
}

export function decodeKapSubagentModelFrame(input: {
  turnId: number;
  toolCallId: string;
  model: string;
  agentType?: string;
}): CanonicalToolUpsertFrame | undefined {
  if (!input.toolCallId.trim()) return undefined;
  const content = buildToolContent({
    subagent: {
      model: input.model,
      ...(input.agentType === undefined ? {} : { agentType: input.agentType }),
    },
  });
  return {
    kind: 'tool.upsert',
    mode: 'patch',
    turnId: input.turnId,
    toolCallId: input.toolCallId,
    ...(content === undefined ? {} : { content }),
  };
}

export function decodeKapSubagentTerminalFrame(input: {
  turnId: number;
  toolCallId: string;
  status: ToolCallStatus;
  summaryText?: string;
}): CanonicalToolUpsertFrame | undefined {
  if (!input.toolCallId.trim()) return undefined;
  const content = buildToolContent({
    text: input.summaryText ? input.summaryText : undefined,
    receipt: false,
    background: false,
  });
  return {
    kind: 'tool.upsert',
    mode: 'snapshot',
    turnId: input.turnId,
    toolCallId: input.toolCallId,
    status: input.status,
    ...(content === undefined ? {} : { content }),
  };
}

export function decodeKapSubagentProgressFrame(input: {
  turnId: number;
  toolCallId: string;
  progress: SubagentProgressFrame;
}): CanonicalToolUpsertFrame | undefined {
  if (!input.toolCallId.trim()) return undefined;
  const content = buildToolContent({ progress: input.progress });
  return {
    kind: 'tool.upsert',
    mode: 'patch',
    turnId: input.turnId,
    toolCallId: input.toolCallId,
    ...(content === undefined ? {} : { content }),
  };
}

export function decodeKapSubagentCancelFrame(input: {
  turnId: number;
  toolCallId: string;
  cancelText: string;
}): CanonicalToolUpsertFrame | undefined {
  if (!input.toolCallId.trim()) return undefined;
  const content = buildToolContent({
    background: false,
    text: input.cancelText,
  });
  return {
    kind: 'tool.upsert',
    mode: 'snapshot',
    turnId: input.turnId,
    toolCallId: input.toolCallId,
    status: 'canceled',
    ...(content === undefined ? {} : { content }),
  };
}

/**
 * 顶层 KAP wire 信封解码器（供回放测试与在线诊断将 `wire.jsonl` 直接投影为 `CanonicalFrame[]`）。
 */
export function decodeKimiWireEnvelope(
  rawEnvelope: unknown,
  ctx: { turnId?: number; agentId?: string } = {},
): CanonicalFrame[] {
  const outer = asRecord(rawEnvelope);
  if (!outer) return [];
  const msg =
    outer.channel === 'ws' && outer.direction === 'in'
      ? asRecord(outer.payload)
      : outer;
  if (!msg) return [];

  const turnId = ctx.turnId ?? 1;
  const type = String(msg.type ?? '');

  if (type === 'transcript.ops') {
    const inner = asRecord(msg.payload) ?? msg;
    const ops = Array.isArray(inner.ops) ? inner.ops : [];
    const targetAgent = ctx.agentId;
    if (targetAgent && typeof inner.agent_id === 'string' && inner.agent_id !== targetAgent) {
      return [];
    }
    const frames: CanonicalFrame[] = [];
    for (const rawOp of ops) {
      const op = asRecord(rawOp);
      if (!op) continue;
      decodeTranscriptOp(op, turnId, frames);
    }
    return frames;
  }

  if (type === 'interaction') {
    return decodeInteractionWireFrame(msg, turnId);
  }

  if (type === 'usage') {
    const p = asRecord(msg.payload) ?? msg;
    const used = numOf(p.contextTokens ?? p.used);
    const size = numOf(p.maxContextTokens ?? p.size);
    if (used !== undefined && size !== undefined && used >= 0 && size >= 0) {
      return [{ kind: 'usage.update', used, size }];
    }
    return [];
  }

  if (type === 'goal' || type === 'goal.updated') {
    const p = asRecord(msg.payload) ?? msg;
    const snap = asRecord(p.snapshot);
    return [{ kind: 'goal.update', goal: snap ? mapGoalInfo(snap) : null }];
  }

  if (type === 'todo') {
    const p = asRecord(msg.payload) ?? msg;
    const entries = mapTodoEntries(p.items ?? p.todos);
    return entries ? [{ kind: 'plan.update', turnId, entries }] : [];
  }

  if (type === 'error') {
    const p = asRecord(msg.payload) ?? msg;
    return [decodeKapErrorFrame(p, turnId, 'Unknown error')];
  }

  return [];
}

function decodeTranscriptOp(op: Json, turnId: number, out: CanonicalFrame[]): void {
  const kind = String(op.op ?? '');
  if (kind === 'frame.upsert') {
    const frame = asRecord(op.frame);
    if (!frame) return;
    const fKind = String(frame.kind ?? '');
    if (fKind === 'text' && typeof frame.text === 'string' && frame.text.length > 0) {
      out.push({ kind: 'text.delta', turnId, text: frame.text });
      return;
    }
    if (fKind === 'thinking' && typeof frame.text === 'string' && frame.text.length > 0) {
      out.push({ kind: 'thinking.delta', turnId, text: frame.text });
      return;
    }
    if (fKind === 'tool') {
      const toolCallId = nonEmptyId(frame.toolCallId ?? frame.frameId);
      if (!toolCallId) return;
      const status = normalizeWireToolStatus(frame.status);
      const output = frame.output == null ? undefined : stringifyOutputFull(frame.output);
      const content = buildToolContent({ text: output });
      out.push({
        kind: 'tool.upsert',
        mode: status === 'in_progress' || status === 'pending' || status === undefined ? 'patch' : 'snapshot',
        turnId,
        toolCallId,
        ...(typeof frame.toolName === 'string' ? { toolName: frame.toolName } : {}),
        ...(typeof frame.title === 'string' ? { title: frame.title } : {}),
        ...(status === undefined ? {} : { status }),
        ...(content === undefined ? {} : { content }),
      });
    }
    return;
  }

  if (kind === 'append') {
    const target = asRecord(op.target);
    if (target?.type !== 'frame' || typeof op.text !== 'string' || op.text.length === 0) return;
    const frameId = String(target.frameId ?? '');
    // `t0.1.f0` thinking/text delta without prior metadata is decoded as text.delta at wire boundary;
    // thinking vs text disambiguation stays stateful per frameId inside KapTranscriptIngressBase.
    if (frameId.length > 0) {
      out.push({ kind: 'text.delta', turnId, text: op.text });
    }
    return;
  }

  if (kind === 'turn.upsert') {
    const turn = asRecord(op.turn);
    if (!turn) return;
    const state = String(turn.status ?? turn.state ?? '');
    if (state === 'running' || state === 'in_progress') {
      out.push({ kind: 'turn.started', turnId });
    } else if (state === 'completed' || state === 'ended' || state === 'cancelled' || state === 'error') {
      out.push({ kind: 'turn.ended', turnId, stopReason: state === 'ended' ? 'completed' : state });
    }
  }
}

function decodeInteractionWireFrame(msg: Json, turnId: number): CanonicalFrame[] {
  const requestId = nonEmptyId(msg.interaction_id ?? msg.requestId);
  if (!requestId) return [];
  const status = String(msg.status ?? '');
  if (status === 'ended' || status === 'resolved') {
    return [{ kind: 'permission.resolved', requestId }];
  }
  const req = asRecord(msg.request) ?? {};
  const isQuestion = msg.kind === 'question';
  const title = String(req.tool_name ?? req.question ?? msg.kind ?? 'Request');
  const rawOptions = Array.isArray(req.options) ? req.options : [];
  const options: PermissionOptionView[] = rawOptions
    .map((o) => asRecord(o))
    .filter((o): o is Json => o !== undefined)
    .map((o) => ({
      optionId: String(o.option_id ?? o.id ?? o.label ?? ''),
      name: String(o.label ?? o.name ?? o.option_id ?? ''),
      kind: 'allow_once',
    }))
    .filter((o) => o.optionId.length > 0);
  return [
    {
      kind: 'permission.request',
      turnId,
      requestId,
      isQuestion,
      title,
      options,
      ...(typeof msg.tool_call_id === 'string' && msg.tool_call_id.length > 0
        ? { toolCallId: msg.tool_call_id }
        : {}),
    },
  ];
}

function normalizeWireToolStatus(raw: unknown): ToolCallStatus | undefined {
  switch (raw) {
    case 'pending':
    case 'in_progress':
    case 'completed':
    case 'failed':
    case 'canceled':
      return raw;
    case 'running':
      return 'in_progress';
    case 'error':
      return 'failed';
    case 'cancelled':
      return 'canceled';
    default:
      return undefined;
  }
}

export interface KimiWireDecodeContext {
  turnId?: number;
  agentId?: string;
}

/** `PureWireDecoder` 契约入口：将单条或批量 KAP wire 载荷解码为 `{ intents, issues }`。 */
export const decodeKimiWireResult: PureWireDecoder<unknown, KimiWireDecodeContext> = (
  raw,
  ctx = {},
): WireDecodeResult => {
  const intents = Array.isArray(raw)
    ? raw.flatMap((entry) => decodeKimiWireEnvelope(entry, ctx))
    : decodeKimiWireEnvelope(raw, ctx);
  return decodeResult(intents);
};
