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
import { normalizeErrorStatus } from '@shared/errorDetail';
import {
  classifyInboundFrame,
  decodeResult,
  mergeDecodeResults,
  type CanonicalFrame,
  type CanonicalToolUpsertFrame,
  type PureWireDecoder,
  type WireDecodeResult,
} from '../ir';
import type { SubagentProgressFrame } from '../subagentStream';
import { buildToolContent } from '../toolCard';
import { KAP_WS_ENVELOPE_CATALOG } from './dialect';
import { parseKapJsonValue } from './dialect/wireParse';
import {
  asRecord,
  formatKapNoticeMessage,
  mapGoalInfo,
  mapKapNotice,
  stringifyOutputFull,
  type KapNoticeSource,
} from './kapCommon';
import { mapTodoEntries } from './kapToolView';
import type { ConversationToolCallItem } from './kapTranscriptTypes';
import { TOWER_WORKER_PROFILE } from './towerBackground';

type Json = Record<string, unknown>;

function strOf(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function isKapQuestionToolItem(item: ConversationToolCallItem): boolean {
  const taskKind = strOf(asRecord(asRecord(item.fields)?.task)?.kind);
  return (
    Boolean(item.interaction_id?.startsWith('question_')) ||
    item.name === 'AskUserQuestion' ||
    taskKind === 'question'
  );
}

/**
 * 判断 `tool_call` 是否是 KAP 2.7.2+ 的后台非阻塞提问（`AskUserQuestion` with `background: true`）。
 *
 * **仅用于元信息**（adapter 的 `noteDetachedQuestion` / 卡面 `background` 标记），
 * 绝不用于推断 interaction 终态：tool_call 的 ended/failed/interrupted 只代表
 * 派发工具自身，真正的 `interaction` 是否收口只由服务端 `interaction ended`、
 * 成功 POST 与权威列表裁决。
 *
 * 结构化证据优先：`task_id`、`input.background`（含 `input_text` 里的 JSON），
 * 以及 interaction 帧带来的 `tool_call_id` 关联（adapter 侧按该 id 记 detached）；
 * 都缺时才用工具回执兜底 —— 且必须是**严格行首**的 `task_id:` 与
 * `status: running` 两行同时命中，正文里偶然出现的同形文本不算。
 * 若 `outcome` 为 `failed` / `interrupted`，说明工具自身已失败/被中断，不算仍在挂起的提问。
 */
export function isKapDetachedQuestionToolItem(item: ConversationToolCallItem): boolean {
  if (!isKapQuestionToolItem(item)) return false;
  if (item.outcome === 'failed' || item.outcome === 'interrupted') return false;
  if (strOf(item.task_id) !== undefined) return true;
  if (asRecord(item.input)?.background === true) return true;
  if (item.input == null && typeof item.input_text === 'string' && item.input_text.trim().length > 0) {
    try {
      if (asRecord(parseKapJsonValue(item.input_text))?.background === true) return true;
    } catch {
      /* 流式 JSON 未闭合时不猜 */
    }
  }
  return (
    typeof item.output === 'string' &&
    /^\s*task_id:\s*\S+/m.test(item.output) &&
    /^\s*status:\s*running\b/m.test(item.output)
  );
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
  const name = p.name == null ? undefined : String(p.name);
  const status = normalizeErrorStatus(p.status ?? p.status_code);
  const meta = mapKapNotice({
    code,
    name,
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
    ...(status === undefined ? {} : { status }),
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
      // 运行中成员 id 列表：UI（ExecTranscriptModalHost / TurnParts）凭 subagent.ids 显示单停按钮并调 cancelSubagent。
      ...(input.accepted ? { ids: [input.childAgentId] } : {}),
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
  subagent?: {
    model?: string;
    agentType?: string;
    transcriptIds?: string[];
    stats?: { totalTokens?: number; totalToolUseCount?: number };
  };
}): CanonicalToolUpsertFrame | undefined {
  if (!input.toolCallId.trim()) return undefined;
  const content = buildToolContent({
    ...(input.subagent === undefined ? {} : { subagent: input.subagent }),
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

export function decodeKapSubagentStatsPatchFrame(input: {
  turnId: number;
  toolCallId: string;
  subagent: {
    model?: string;
    agentType?: string;
    transcriptIds?: string[];
    stats: { totalTokens?: number; totalToolUseCount?: number };
  };
}): CanonicalToolUpsertFrame | undefined {
  if (!input.toolCallId.trim()) return undefined;
  const content = buildToolContent({ subagent: input.subagent });
  return {
    kind: 'tool.upsert',
    mode: 'patch',
    turnId: input.turnId,
    toolCallId: input.toolCallId,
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
  subagent?: {
    model?: string;
    agentType?: string;
    transcriptIds?: string[];
    stats?: { totalTokens?: number; totalToolUseCount?: number };
  };
}): CanonicalToolUpsertFrame | undefined {
  if (!input.toolCallId.trim()) return undefined;
  const content = buildToolContent({
    ...(input.subagent === undefined ? {} : { subagent: input.subagent }),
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
  const targetAgent = ctx.agentId;
  if (targetAgent && typeof msg.agent_id === 'string' && msg.agent_id !== targetAgent) {
    return [];
  }

  if (type === 'turns') {
    const turns = Array.isArray(msg.turns) ? msg.turns : [];
    const frames: CanonicalFrame[] = [];
    for (const rawTurn of turns) {
      const turn = asRecord(rawTurn);
      if (turn) decodeConversationTurn(turn, turnId, frames);
    }
    return frames;
  }

  if (type === 'turn.started' || type === 'turn.ended') {
    const turn = asRecord(msg.turn);
    if (!turn || turn.kind === 'system') return [];
    const tid = convTurnNumber(turn, turnId);
    if (type === 'turn.started') {
      return turn.status === 'running' ? [{ kind: 'turn.started', turnId: tid }] : [];
    }
    const frames: CanonicalFrame[] = [];
    pushConvTurnEnded(turn, tid, frames);
    return frames;
  }

  if (type === 'item.started' || type === 'item.ended') {
    const item = asRecord(msg.item);
    if (!item) return [];
    const frames: CanonicalFrame[] = [];
    decodeConversationItem(item, turnId, frames);
    return frames;
  }

  if (type === 'item.updated') {
    const toolCallId = nonEmptyId(msg.item_id);
    const set = asRecord(msg.set);
    if (!toolCallId || !set) return [];
    const frames: CanonicalFrame[] = [];
    decodeConversationToolUpdate(toolCallId, set, turnId, frames);
    return frames;
  }

  if (type === 'item.delta') {
    const delta = strOf(msg.delta);
    const itemId = nonEmptyId(msg.item_id);
    if (!delta || !itemId) return [];
    if (msg.field === 'text') return [{ kind: 'text.delta', turnId, text: delta }];
    if (msg.field === 'output') {
      const content = buildToolContent({ text: delta });
      return [{ kind: 'tool.upsert', mode: 'patch', turnId, toolCallId: itemId, ...(content ? { content } : {}) }];
    }
    return [];
  }

  if (type === 'notice') {
    const level = String(msg.level ?? 'info');
    const title = strOf(msg.title);
    const detail = strOf(msg.detail);
    const text = formatKapNoticeMessage(title, detail);
    if (level === 'error') {
      const normalized = normalizeKapErrorNotice(
        {
          code: msg.code,
          title,
          detail: msg.detail,
          name: msg.name,
          source: msg.source,
          retryable: msg.retryable,
          quotaExhausted: msg.quotaExhausted,
          status: msg.status_code ?? msg.status,
        },
        'Unknown error',
        text,
      );
      return [
        decodeKapErrorFrame(
          {
            code: normalized.code,
            ...(normalized.name !== undefined ? { name: normalized.name } : {}),
            source: normalized.source,
            retryable: normalized.transient,
            quotaExhausted: normalized.quotaExhausted,
            ...(normalized.status !== undefined ? { status_code: normalized.status } : {}),
            message: normalized.message,
          },
          turnId,
          'Unknown error',
        ),
      ];
    }
    return text ? [{ kind: 'system.notice', turnId, text }] : [];
  }

  if (type === 'interaction') {
    return decodeInteractionWireFrame(msg, turnId);
  }

  if (type === 'context') {
    const p = asRecord(msg.payload) ?? msg;
    const used = numOf(p.context_tokens ?? p.contextTokens ?? p.used);
    const size = numOf(p.max_context_tokens ?? p.maxContextTokens ?? p.size);
    if (used !== undefined && size !== undefined && used >= 0 && size >= 0) {
      return [{ kind: 'usage.update', used, size }];
    }
    return [];
  }

  if (type === 'goal' || type === 'goal.updated') {
    const p = asRecord(msg.payload) ?? msg;
    const snap = asRecord(p.goal ?? p.snapshot);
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

function convTurnNumber(turn: Json, fallback: number): number {
  const ord = numOf(turn.ordinal);
  return ord !== undefined && ord >= 0 ? ord : fallback;
}

function mapConvOutcomeStopReason(outcome: unknown): string {
  if (outcome === 'interrupted') return 'cancelled';
  if (outcome === 'failed') return 'error';
  return 'completed';
}

function pushConvTurnEnded(turn: Json, turnId: number, out: CanonicalFrame[]): void {
  const stopReason = mapConvOutcomeStopReason(turn.outcome);
  const dur = numOf(turn.duration_ms);
  const err = asRecord(turn.error);
  let quotaExhausted = false;
  if (err) {
    const errFrame = decodeKapErrorFrame(err, turnId, 'Unknown error');
    quotaExhausted = errFrame.kind === 'error' && errFrame.quotaExhausted === true;
    out.push(errFrame);
  }
  out.push({
    kind: 'turn.ended',
    turnId,
    stopReason,
    ...(dur !== undefined && dur >= 0 ? { durationMs: dur } : {}),
    ...(quotaExhausted ? { quotaExhausted: true } : {}),
  });
}

function decodeConversationTurn(turn: Json, fallbackTurnId: number, out: CanonicalFrame[]): void {
  const tid = convTurnNumber(turn, fallbackTurnId);
  const isSystem = turn.kind === 'system';
  if (!isSystem && turn.status === 'running') {
    out.push({ kind: 'turn.started', turnId: tid });
  }
  const items = Array.isArray(turn.items) ? turn.items : [];
  for (const rawItem of items) {
    const item = asRecord(rawItem);
    if (item) decodeConversationItem(item, tid, out);
  }
  if (!isSystem && turn.status === 'ended') {
    pushConvTurnEnded(turn, tid, out);
  }
}

function mapConvToolStatus(raw: Json): ToolCallStatus {
  if (raw.status === 'ended') {
    if (strOf(raw.error) || raw.outcome === 'failed') return 'failed';
    if (raw.outcome === 'interrupted') return 'canceled';
    return 'completed';
  }
  return 'in_progress';
}

function decodeConversationItem(item: Json, turnId: number, out: CanonicalFrame[]): void {
  const kind = String(item.type ?? '');
  if (kind === 'assistant_message') {
    const text = strOf(item.text);
    if (text) out.push({ kind: 'text.delta', turnId, text });
    return;
  }
  if (kind === 'reasoning') {
    const text = strOf(item.text);
    if (text) out.push({ kind: 'thinking.delta', turnId, text });
    return;
  }
  if (kind === 'tool_call') {
    const toolCallId = nonEmptyId(item.item_id);
    if (!toolCallId) return;
    const status = mapConvToolStatus(item);
    const mode = status === 'in_progress' ? 'patch' : 'snapshot';
    const output = stringifyOutputFull(item.error ?? item.output);
    const content = buildToolContent({ text: output });
    const display = asRecord(item.display);
    const title = strOf(display?.title) ?? strOf(item.name);
    out.push({
      kind: 'tool.upsert',
      mode,
      turnId,
      toolCallId,
      ...(strOf(item.name) ? { toolName: strOf(item.name) } : {}),
      ...(title ? { title } : {}),
      status,
      ...(content === undefined ? {} : { content }),
    });
    return;
  }
  if (kind === 'system' && item.kind === 'compaction') {
    const toolCallId = nonEmptyId(item.item_id);
    if (!toolCallId) return;
    const ended = item.status === 'ended';
    const frame = decodeKapCompactFrame({
      turnId,
      toolCallId,
      title: ended ? 'Compacted context' : 'Compacting context…',
      status: ended ? 'completed' : 'in_progress',
    });
    if (frame) out.push(frame);
  }
}

function decodeConversationToolUpdate(
  toolCallId: string,
  set: Json,
  turnId: number,
  out: CanonicalFrame[],
): void {
  const ended = set.status === 'ended';
  const hasPayload =
    ended ||
    set.output !== undefined ||
    set.error !== undefined ||
    set.display !== undefined ||
    set.stage !== undefined;
  if (!hasPayload) return;
  const status: ToolCallStatus | undefined = ended
    ? strOf(set.error) || set.outcome === 'failed'
      ? 'failed'
      : set.outcome === 'interrupted'
        ? 'canceled'
        : 'completed'
    : 'in_progress';
  const output = stringifyOutputFull(set.error ?? set.output);
  const content = buildToolContent({ text: output });
  out.push({
    kind: 'tool.upsert',
    mode: ended ? 'snapshot' : 'patch',
    turnId,
    toolCallId,
    status,
    ...(content === undefined ? {} : { content }),
  });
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
      ...(isQuestion ? { allowFreeText: req.allow_other !== false } : {}),
      title,
      options,
      ...(typeof msg.tool_call_id === 'string' && msg.tool_call_id.length > 0
        ? { toolCallId: msg.tool_call_id }
        : {}),
    },
  ];
}

export interface KimiWireDecodeContext {
  turnId?: number;
  agentId?: string;
  emitSafeIgnoreIssue?: boolean;
}

function decodeSingleKimiEnvelopeResult(
  rawEnvelope: unknown,
  ctx: KimiWireDecodeContext = {},
): WireDecodeResult {
  const outer = asRecord(rawEnvelope);
  if (!outer) {
    return decodeResult([], [
      { kind: 'parse-fail', engine: 'kimi', detail: 'invalid-kimi-wire-envelope', raw: rawEnvelope, severity: 'error' },
    ]);
  }
  let msg = outer;
  if (outer.channel !== undefined) {
    if (outer.channel !== 'ws') return decodeResult([]);
    if (outer.direction !== undefined && outer.direction !== 'in') return decodeResult([]);
    const inner = asRecord(outer.payload);
    if (!inner) {
      return decodeResult([], [
        { kind: 'parse-fail', engine: 'kimi', detail: 'invalid-kimi-wire-envelope', raw: rawEnvelope, severity: 'error' },
      ]);
    }
    msg = inner;
  }
  if (ctx.agentId && typeof msg.agent_id === 'string' && msg.agent_id !== ctx.agentId) {
    return decodeResult([]);
  }
  const type = typeof msg.type === 'string' ? msg.type : '';
  const cls = classifyInboundFrame(
    KAP_WS_ENVELOPE_CATALOG,
    type,
    { kind: type || 'missing' },
    {
      emitSafeIgnoreIssue: ctx.emitSafeIgnoreIssue ?? false,
      issueDetail: `kap-ws:${type || 'missing'}`,
    },
  );
  return decodeResult(decodeKimiWireEnvelope(rawEnvelope, ctx), cls.result.issues);
}

/** `PureWireDecoder` 契约入口：将单条或批量 KAP wire 载荷解码为 `{ intents, issues }`。 */
export const decodeKimiWireResult: PureWireDecoder<unknown, KimiWireDecodeContext> = (
  raw,
  ctx = {},
): WireDecodeResult => {
  if (Array.isArray(raw)) {
    return mergeDecodeResults(...raw.map((entry) => decodeSingleKimiEnvelopeResult(entry, ctx)));
  }
  return decodeSingleKimiEnvelopeResult(raw, ctx);
};

export interface ParsedKapNoticeDetail {
  name?: string;
  retryable?: boolean;
  status?: number;
}

function parseJsonObjectRecord(detail: unknown): Json | undefined {
  if (typeof detail !== 'string') return undefined;
  const trimmed = detail.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    return asRecord(parseKapJsonValue(trimmed));
  } catch {
    return undefined;
  }
}

export function isKapJsonObjectText(detail: unknown): boolean {
  return parseJsonObjectRecord(detail) !== undefined;
}

/**
 * 解析 KAP `notice.detail` 中由上游 `errorNotice` 序列化的元数据 JSON。
 * 非结构化文本 detail 返回 undefined，保持原文展示。
 */
export function parseKapErrorNoticeDetail(detail: unknown): ParsedKapNoticeDetail | undefined {
  const rec = parseJsonObjectRecord(detail);
  if (!rec) return undefined;
  const name = typeof rec.name === 'string' && rec.name ? rec.name : undefined;
  const retryable = typeof rec.retryable === 'boolean' ? rec.retryable : undefined;
  const details = asRecord(rec.details);
  const status = normalizeErrorStatus(details?.statusCode ?? details?.status_code ?? rec.statusCode ?? rec.status_code);
  if (name === undefined && retryable === undefined && status === undefined) return undefined;
  return { name, retryable, status };
}

/** 离线 envelope 解码与实时 transcript notice 共享同一误差归一化口径（避免字段优先级/JSON 防漏分叉）。 */
export function normalizeKapErrorNotice(
  input: {
    code?: unknown;
    title?: unknown;
    detail?: unknown;
    name?: unknown;
    source?: unknown;
    retryable?: unknown;
    quotaExhausted?: unknown;
    status?: unknown;
  },
  fallbackMessage: string,
  combinedMessage?: string,
): {
  code: string;
  message: string;
  name?: string;
  source: KapNoticeSource;
  transient: boolean;
  quotaExhausted: boolean;
  status?: number;
} {
  const code = strOf(input.code) ?? '';
  const title = strOf(input.title);
  const detail = strOf(input.detail);
  const text = combinedMessage ?? formatKapNoticeMessage(title, detail);
  const parsed = parseKapErrorNoticeDetail(input.detail);
  const structuredJsonDetail = !parsed && isKapJsonObjectText(input.detail);
  const message = parsed || structuredJsonDetail ? title || code || fallbackMessage : text || code || fallbackMessage;
  const name = strOf(input.name) ?? parsed?.name;
  const retryable = typeof input.retryable === 'boolean' ? input.retryable : parsed?.retryable;
  const status = normalizeErrorStatus(input.status) ?? parsed?.status;
  const meta = mapKapNotice({
    ...(code ? { code } : {}),
    ...(name ? { name } : {}),
    source: strOf(input.source),
    retryable,
    quotaExhausted: typeof input.quotaExhausted === 'boolean' ? input.quotaExhausted : undefined,
  });
  return {
    code,
    message,
    ...(name !== undefined ? { name } : {}),
    source: meta.source,
    transient: meta.transient,
    quotaExhausted: meta.quotaExhausted,
    ...(status === undefined ? {} : { status }),
  };
}

export {
  classifyKapWsFrame,
  decodeKapInboundEvent,
  type KapDecodedEvent,
  type KapDecodedUsageBuckets,
  type KapInboundDecodeOutcome,
} from './dialectInbound';
