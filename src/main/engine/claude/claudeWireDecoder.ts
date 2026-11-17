/**
 * claudeWireDecoder —— Claude Code (`stream-json`) 协议纯无状态解码器。
 *
 * 设计约束（Stage 3）：
 *  · 纯函数模块：零 class、零 async/await、零 IO / logger / Registry / Controller 依赖；
 *  · 所有 `tool.upsert` 帧显式声明 `mode: 'patch' | 'snapshot'`（Claude 开卡用 `'snapshot'`，
 *    终态 `completed` / `failed` / `canceled` 用 `'patch'`，与原 `openMode:'full', terminalMode:'patch'` 一致）；
 *  · 直接复用于 `ClaudeAdapter`、各 `claude*Router` 与 `claudeWireDecoder.test.ts`。
 */

import type { PlanEntry, ToolCallStatus } from '@shared/types';
import {
  classifyInboundFrame,
  decodeResult,
  mergeDecodeResults,
  type CanonicalFrame,
  type CanonicalToolUpsertFrame,
  type ProtocolIssue,
  type ToolCardFrameMode,
  type WireDecodeResult,
} from '../ir';
import { buildToolContent, type ToolCardFrame } from '../toolCard';
import { CLAUDE_SYSTEM_SUBTYPE_CATALOG, CLAUDE_TOP_LEVEL_CATALOG } from './dialect';
import {
  classifyResultError,
  extractMessageText,
  isSubagentTool,
  mapToolKind,
  normalizeTodoStatus,
  num,
  readCompactTokens,
  str,
  toolInputContent,
  toolSubject,
} from './claudeWire';

type Json = Record<string, unknown>;

export interface ClaudeWireDecodeContext {
  turnId?: number;
  contextWindow?: number;
  compactCardId?: string;
  emitSafeIgnoreIssue?: boolean;
}

function asRecord(value: unknown): Json | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : undefined;
}

function isTerminalToolStatus(status: ToolCallStatus | undefined): boolean {
  return status === 'completed' || status === 'failed' || status === 'canceled';
}

/** 将 `ToolCardFrame` 转为显式带 `mode` 的 `CanonicalToolUpsertFrame`（Claude 缺省：开卡 `'snapshot'`、终态 `'patch'`）。 */
export function decodeClaudeToolUpsertFrame(
  frame: ToolCardFrame,
  mode?: ToolCardFrameMode,
): CanonicalToolUpsertFrame {
  const resolvedMode = mode ?? (isTerminalToolStatus(frame.status) ? 'patch' : 'snapshot');
  const { locations, ...rest } = frame;
  return {
    kind: 'tool.upsert',
    mode: resolvedMode,
    ...rest,
    ...(locations === undefined ? {} : { locations: [...locations] }),
  };
}

function decodeAssistantContent(
  content: unknown[],
  turnId: number,
  out: CanonicalFrame[],
): void {
  for (const rawBlock of content) {
    const block = asRecord(rawBlock);
    if (!block) continue;
    const blockType = str(block.type);
    if (blockType === 'text') {
      const text = str(block.text);
      if (text) out.push({ kind: 'text.delta', turnId, text });
    } else if (blockType === 'thinking') {
      const thinking = str(block.thinking);
      if (thinking) out.push({ kind: 'thinking.delta', turnId, text: thinking });
    } else if (blockType === 'tool_use') {
      const id = str(block.id);
      const name = str(block.name);
      if (!id || !name) continue;
      const input = asRecord(block.input) ?? {};
      if (name === 'TodoWrite' && Array.isArray(input.todos)) {
        const entries: PlanEntry[] = input.todos
          .map((item) => asRecord(item))
          .filter((item): item is Json => Boolean(item))
          .map((item) => ({
            content: String(item.content ?? item.subject ?? ''),
            status: normalizeTodoStatus(String(item.status ?? 'pending')),
          }))
          .filter((entry) => entry.content.length > 0);
        if (entries.length > 0) out.push({ kind: 'plan.update', turnId, entries });
        continue;
      }
      if (name === 'ExitPlanMode') {
        const plan = str(input.plan);
        if (plan) out.push({ kind: 'plan.document', turnId, text: plan });
      }
      const kind = isSubagentTool(name) ? 'task' : mapToolKind(name);
      const subject = toolSubject(name, input);
      const cardContent = toolInputContent(name, input);
      out.push(
        decodeClaudeToolUpsertFrame(
          {
            turnId,
            toolCallId: id,
            title: subject ?? name,
            toolKind: kind,
            toolName: name,
            status: 'in_progress',
            ...(cardContent !== undefined ? { content: cardContent } : {}),
            ...(kind === 'read' && subject ? { locations: [subject] } : {}),
          },
          'snapshot',
        ),
      );
    }
  }
}

function decodeUserContent(content: unknown[], turnId: number, out: CanonicalFrame[]): void {
  for (const rawBlock of content) {
    const block = asRecord(rawBlock);
    if (!block || str(block.type) !== 'tool_result') continue;
    const id = str(block.tool_use_id);
    if (!id) continue;
    const isError = block.is_error === true;
    const text = extractMessageText(block.content);
    const resultContent = buildToolContent({
      background: false,
      ...(text ? { text } : {}),
    });
    out.push(
      decodeClaudeToolUpsertFrame(
        {
          turnId,
          toolCallId: id,
          status: isError ? 'failed' : 'completed',
          ...(resultContent !== undefined ? { content: resultContent } : {}),
        },
        'patch',
      ),
    );
  }
}

/**
 * 纯无状态解码单条 claude `stream-json` 载荷对象为 `CanonicalFrame[]`。
 */
export function decodeClaudeWireFrame(
  frame: Json,
  ctx: ClaudeWireDecodeContext = {},
): CanonicalFrame[] {
  const type = str(frame.type);
  if (!type) return [];
  const turnId = ctx.turnId ?? 1;
  const contextWindow = ctx.contextWindow ?? 0;

  if (type === 'stream_event') {
    const event = asRecord(frame.event);
    const etype = str(event?.type);
    if (etype === 'content_block_delta') {
      const delta = asRecord(event?.delta);
      const dtype = str(delta?.type);
      if (dtype === 'text_delta') {
        const text = str(delta?.text);
        return text ? [{ kind: 'text.delta', turnId, text }] : [];
      }
      if (dtype === 'thinking_delta') {
        const text = str(delta?.thinking);
        return text ? [{ kind: 'thinking.delta', turnId, text }] : [];
      }
    }
    return [];
  }

  if (type === 'assistant') {
    const message = asRecord(frame.message);
    const content = Array.isArray(message?.content) ? message.content : [];
    const out: CanonicalFrame[] = [];
    decodeAssistantContent(content, turnId, out);
    return out;
  }

  if (type === 'user') {
    const message = asRecord(frame.message);
    const content = Array.isArray(message?.content) ? message.content : [];
    const out: CanonicalFrame[] = [];
    decodeUserContent(content, turnId, out);
    return out;
  }

  if (type === 'system') {
    const subtype = str(frame.subtype);
    if (subtype === 'init') {
      const sessionId = str(frame.session_id);
      return sessionId ? [{ kind: 'session.meta', patch: { engineSessionId: sessionId } }] : [];
    }
    if (subtype === 'compact_boundary') {
      const { pre, post } = readCompactTokens(frame);
      const cardId = ctx.compactCardId ?? `compact-turn-${turnId}`;
      const title =
        pre !== undefined && post !== undefined ? `Compacted context ${pre} -> ${post}` : 'Context compacted';
      const frames: CanonicalFrame[] = [
        decodeClaudeToolUpsertFrame(
          {
            turnId,
            toolCallId: cardId,
            title,
            toolKind: 'compact',
            status: 'completed',
          },
          'patch',
        ),
      ];
      if (post !== undefined) {
        frames.push({ kind: 'usage.update', used: post, size: contextWindow });
      }
      return frames;
    }
    return [];
  }

  if (type === 'result') {
    const isError = frame.is_error === true;
    const stopReason = str(frame.stop_reason) ?? (isError ? 'error' : 'end_turn');
    const totalCostUsd = num(frame.total_cost_usd);
    const usage = asRecord(frame.usage);
    const used =
      usage !== undefined
        ? (num(usage.input_tokens) ?? 0) +
          (num(usage.cache_read_input_tokens) ?? 0) +
          (num(usage.cache_creation_input_tokens) ?? 0)
        : 0;
    const out: CanonicalFrame[] = [];
    if (isError) {
      const msg = Array.isArray(frame.errors) ? String(frame.errors[0] ?? 'Claude execution error') : 'Claude execution error';
      out.push({ kind: 'error', turnId, source: classifyResultError(msg), message: msg });
    }
    if (used > 0 || totalCostUsd !== undefined) {
      out.push({
        kind: 'usage.update',
        used,
        size: contextWindow,
        ...(totalCostUsd !== undefined ? { costUsd: totalCostUsd } : {}),
      });
    }
    out.push({ kind: 'turn.ended', turnId, stopReason });
    out.push({ kind: 'session.status', status: 'idle' });
    return out;
  }

  return [];
}

/** 解码 `wire.jsonl` 记录行（支持 `{ channel: 'proc', direction: 'in', payload }` 与裸载荷）。 */
export function decodeClaudeWireRecord(
  record: unknown,
  ctx: ClaudeWireDecodeContext = {},
): CanonicalFrame[] {
  const obj = asRecord(record);
  if (!obj) return [];
  if (obj.channel === 'proc') {
    if (obj.direction !== 'in') return [];
    const payload = asRecord(obj.payload);
    return payload ? decodeClaudeWireFrame(payload, ctx) : [];
  }
  if (typeof obj.type === 'string') {
    return decodeClaudeWireFrame(obj, ctx);
  }
  return [];
}

function decodeSingleClaudeRecordResult(
  record: unknown,
  ctx: ClaudeWireDecodeContext = {},
): WireDecodeResult {
  const obj = asRecord(record);
  if (!obj) {
    return decodeResult([], [
      { kind: 'parse-fail', engine: 'claude', detail: 'invalid-claude-wire-record', raw: record, severity: 'error' },
    ]);
  }
  let payload = obj;
  if (obj.channel === 'proc') {
    if (obj.direction !== 'in') return decodeResult([]);
    const inner = asRecord(obj.payload);
    if (!inner) {
      return decodeResult([], [
        { kind: 'parse-fail', engine: 'claude', detail: 'invalid-claude-wire-record', raw: record, severity: 'error' },
      ]);
    }
    payload = inner;
  }
  if (typeof payload.type !== 'string') {
    return decodeResult([], [
      { kind: 'parse-fail', engine: 'claude', detail: 'claude-record:missing-type', raw: record, severity: 'error' },
    ]);
  }

  const emitSafeIgnoreIssue = ctx.emitSafeIgnoreIssue ?? true;
  const issues: ProtocolIssue[] = [];
  const topClass = classifyInboundFrame(CLAUDE_TOP_LEVEL_CATALOG, payload.type, payload, {
    emitSafeIgnoreIssue,
    issueDetail: `type:${payload.type}`,
  });
  for (const issue of topClass.result.issues) issues.push(issue);

  if (payload.type === 'system' && typeof payload.subtype === 'string' && payload.subtype.trim()) {
    const subClass = classifyInboundFrame(CLAUDE_SYSTEM_SUBTYPE_CATALOG, payload.subtype, payload, {
      emitSafeIgnoreIssue,
    });
    for (const issue of subClass.result.issues) issues.push(issue);
  }

  return decodeResult(decodeClaudeWireFrame(payload, ctx), issues);
}

/** `PureWireDecoder` 契约入口：将 `wire.jsonl` 记录或裸载荷解码为 `WireDecodeResult { intents, issues }`。 */
export function decodeClaudeWireResult(
  record: unknown,
  ctx: ClaudeWireDecodeContext = {},
): WireDecodeResult {
  if (Array.isArray(record)) {
    return mergeDecodeResults(...record.map((item) => decodeSingleClaudeRecordResult(item, ctx)));
  }
  return decodeSingleClaudeRecordResult(record, ctx);
}

export {
  decodeClaudeInboundObject,
  type ClaudeDecodedActiveGoal,
  type ClaudeDecodedCommandLifecycle,
  type ClaudeDecodedControlRequest,
  type ClaudeDecodedEvent,
  type ClaudeDecodedMessageBlock,
  type ClaudeDecodedMonitorNotification,
  type ClaudeDecodedMonitorUserEvent,
  type ClaudeDecodedQuestionItem,
  type ClaudeDecodedResult,
  type ClaudeDecodedSystemEvent,
  type ClaudeDecodedWorkflowAgentEntry,
  type ClaudeDecodedWorkflowProgressItem,
  type ClaudeInboundDecodeContext,
  type ClaudeInboundDecodeOutcome,
} from './dialectInbound';
