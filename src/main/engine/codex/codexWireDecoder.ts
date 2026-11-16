/**
 * codexWireDecoder —— Codex app-server v2 协议纯无状态解码器。
 *
 * 设计约束（Stage 3）：
 *  · 纯函数模块：零 class、零 async/await、零 IO / logger / Registry / Controller 依赖；
 *  · 所有 `tool.upsert` 帧显式声明 `mode: 'patch' | 'snapshot'`（Codex 开卡用 `'snapshot'`、
 *    终态 `completed` / `failed` / `canceled` 用 `'patch'`）；
 *  · 直接复用于 `CodexAdapter`、`codexTurnStream`、`codexWire` 与 `codexWireDecoder.test.ts`。
 */

import type { EngineEvent, GoalInfo, PlanEntry, ToolCallStatus } from '@shared/types';
import { L } from '../../i18n';
import type { CanonicalFrame, CanonicalToolUpsertFrame, ToolCardFrameMode } from '../ir';
import { buildToolContent, type ToolCardFrame } from '../toolCard';

export type CodexDecoderJson = Record<string, unknown>;

export const CODEX_INCOMPLETE_RESPONSE_RE = /incomplete response returned/i;
export const CODEX_MODEL_NOT_FOUND_ERROR_INFO = 'modelNotFound';

export interface CodexWireDecodeContext {
  turnId?: number;
  parentThreadId?: string;
}

function asRecord(value: unknown): CodexDecoderJson | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as CodexDecoderJson)
    : undefined;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function isTerminalToolStatus(status: ToolCallStatus | undefined): boolean {
  return status === 'completed' || status === 'failed' || status === 'canceled';
}

export function codexErrorCodeFromError(err: CodexDecoderJson | undefined): string | undefined {
  const info = err?.codexErrorInfo;
  return typeof info === 'string' && info ? info : undefined;
}

export function mapCodexItemStatus(s: string): ToolCallStatus {
  switch (s) {
    case 'inProgress':
      return 'in_progress';
    case 'completed':
      return 'completed';
    case 'failed':
    case 'declined':
      return 'failed';
    default:
      return 'pending';
  }
}

function codexMcpResultText(item: CodexDecoderJson): string | undefined {
  const errObj = asRecord(item.error);
  const errMsg = str(errObj?.message) || str(item.error);
  if (errMsg) return errMsg;
  const result = asRecord(item.result);
  if (!result) return undefined;
  const blocks = Array.isArray(result.content) ? result.content : [];
  const texts: string[] = [];
  for (const b of blocks) {
    const rec = asRecord(b);
    if (!rec) continue;
    if (rec.type === 'text' && typeof rec.text === 'string' && rec.text) {
      texts.push(rec.text);
    } else if (rec.type === 'resource') {
      const res = asRecord(rec.resource);
      const t = typeof res?.text === 'string' ? res.text : typeof res?.uri === 'string' ? res.uri : '';
      if (t) texts.push(t);
    }
  }
  if (texts.length > 0) return texts.join('\n');
  if (result.structuredContent !== undefined && result.structuredContent !== null) {
    try {
      return typeof result.structuredContent === 'string'
        ? result.structuredContent
        : JSON.stringify(result.structuredContent);
    } catch {
      return String(result.structuredContent);
    }
  }
  return undefined;
}

export function buildCodexPlanEntries(raw: unknown): PlanEntry[] {
  const list = Array.isArray(raw) ? raw : [];
  const entries: PlanEntry[] = [];
  for (const item of list) {
    const p = asRecord(item);
    if (!p) continue;
    const rawStatus = p.status;
    const status: PlanEntry['status'] =
      rawStatus === 'completed' || rawStatus === 'in_progress' || rawStatus === 'pending'
        ? rawStatus
        : rawStatus === 'inProgress'
          ? 'in_progress'
          : 'pending';
    entries.push({ content: String(p.step ?? ''), status });
  }
  return entries;
}

export function decodeCodexGoalPayload(raw: CodexDecoderJson | null | undefined): GoalInfo | null {
  if (!raw) return null;
  const rawStatus = raw.status;
  const status: GoalInfo['status'] =
    rawStatus === 'paused' || rawStatus === 'complete' || rawStatus === 'active' ? rawStatus : 'active';
  return {
    objective: String(raw.objective ?? ''),
    status,
    tokensUsed: Number(raw.tokensUsed ?? 0),
    timeUsedSeconds: Number(raw.timeUsedSeconds ?? 0),
    tokenBudget: raw.tokenBudget == null ? undefined : Number(raw.tokenBudget),
  };
}

/** 将 `ToolCardFrame` 转为显式带 `mode` 的 `CanonicalToolUpsertFrame`（Codex：开卡 `'snapshot'`、终态 `'patch'`）。 */
export function decodeCodexToolUpsertFrame(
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

/** 将 Codex app-server 的普通工具 item 映射为显式带 `mode` 的 `CanonicalToolUpsertFrame`。 */
export function decodeCodexItemToToolFrame(
  item: CodexDecoderJson,
  turnId: number,
): CanonicalToolUpsertFrame | undefined {
  const id = String(item.id ?? '');
  if (!id) return undefined;
  switch (item.type) {
    case 'commandExecution': {
      const status = mapCodexItemStatus(String(item.status ?? 'inProgress'));
      const command = item.command != null ? String(item.command) : '';
      return decodeCodexToolUpsertFrame({
        turnId,
        toolCallId: id,
        title: command.trim() || 'command',
        toolKind: 'execute',
        status,
        content: buildToolContent({
          command: item.command != null ? command : undefined,
          text: item.aggregatedOutput ? String(item.aggregatedOutput) : undefined,
        }),
      });
    }
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const paths = changes
        .filter((c): c is CodexDecoderJson => !!c && typeof c === 'object' && !Array.isArray(c))
        .map((c) => String(c.path ?? ''))
        .filter(Boolean);
      const status = mapCodexItemStatus(String(item.status ?? 'inProgress'));
      return decodeCodexToolUpsertFrame({
        turnId,
        toolCallId: id,
        title: paths.length
          ? `${L('修改', 'Edit')} ${paths.map((p) => p.split(/[\\/]/).pop()).join(', ')}`
          : L('修改文件', 'Edit files'),
        toolKind: 'edit',
        status,
        locations: paths,
      });
    }
    case 'mcpToolCall': {
      const status = mapCodexItemStatus(String(item.status ?? 'inProgress'));
      const qualifiedName = `${String(item.server ?? 'mcp')}.${String(item.tool ?? '')}`;
      const text = codexMcpResultText(item);
      const elapsedMs = typeof item.durationMs === 'number' && Number.isFinite(item.durationMs) ? item.durationMs : undefined;
      const content = buildToolContent({
        ...(text !== undefined ? { text } : {}),
        ...(elapsedMs !== undefined ? { elapsedMs } : {}),
      });
      return decodeCodexToolUpsertFrame({
        turnId,
        toolCallId: id,
        title: qualifiedName,
        toolName: qualifiedName,
        toolKind: 'other',
        status,
        ...(content !== undefined ? { content } : {}),
      });
    }
    case 'webSearch':
      return decodeCodexToolUpsertFrame(
        {
          turnId,
          toolCallId: id,
          title: `${L('搜索', 'Search')}: ${String(item.query ?? '')}`,
          toolKind: 'fetch',
          status: 'completed',
        },
        'patch',
      );
    default:
      return undefined;
  }
}

/** 将 `CodexAdapter` 产生的标准协议 `EngineEvent` 映射为强类型 `CanonicalFrame`。 */
export function decodeCodexEngineEventToCanonical(
  event: EngineEvent,
  mode?: ToolCardFrameMode,
): CanonicalFrame {
  if (event.type === 'tool.upsert') {
    const { type: _type, locations, ...rest } = event;
    return {
      kind: 'tool.upsert',
      mode: mode ?? (isTerminalToolStatus(event.status) ? 'patch' : 'snapshot'),
      ...rest,
      ...(locations === undefined ? {} : { locations: [...locations] }),
    };
  }
  const { type, ...rest } = event;
  return { kind: type, ...rest } as CanonicalFrame;
}

function unwrapNotification(raw: unknown): { method: string; params: CodexDecoderJson } | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  if (rec.channel === 'proc') {
    if (rec.direction !== 'in') return undefined;
    const payload = asRecord(rec.payload);
    if (!payload) return undefined;
    const method = str(payload.method);
    if (!method || payload.id !== undefined) return undefined;
    return { method, params: asRecord(payload.params) ?? {} };
  }
  const method = str(rec.method);
  if (!method) return undefined;
  return { method, params: asRecord(rec.params) ?? {} };
}

/** 将单条 Codex app-server 入站通知或 proc 录制行无状态解码为 `CanonicalFrame[]`。 */
export function decodeCodexWireFrame(
  raw: unknown,
  ctx: CodexWireDecodeContext = {},
): CanonicalFrame[] {
  const notif = unwrapNotification(raw);
  if (!notif) return [];
  const { method, params } = notif;
  if (ctx.parentThreadId) {
    const threadId = str(params.threadId);
    if (threadId && threadId !== ctx.parentThreadId) return [];
  }
  const turnId = ctx.turnId ?? 1;
  switch (method) {
    case 'item/agentMessage/delta':
      return [{ kind: 'text.delta', turnId, text: String(params.delta ?? '') }];
    case 'item/reasoning/summaryTextDelta':
    case 'item/reasoning/textDelta':
      return [{ kind: 'thinking.delta', turnId, text: String(params.delta ?? '') }];
    case 'turn/plan/updated':
      return [{ kind: 'plan.update', turnId, entries: buildCodexPlanEntries(params.plan) }];
    case 'thread/goal/updated':
      return [{ kind: 'goal.update', goal: decodeCodexGoalPayload(asRecord(params.goal) ?? null) }];
    case 'thread/goal/cleared':
      return [{ kind: 'goal.update', goal: null }];
    case 'thread/tokenUsage/updated': {
      const usage = asRecord(params.tokenUsage);
      const last = asRecord(usage?.last);
      const total = asRecord(usage?.total);
      const used = Number(last?.totalTokens ?? total?.totalTokens ?? 0);
      const size = Number(usage?.modelContextWindow ?? 0);
      if (!Number.isFinite(used) || used < 0 || !Number.isFinite(size) || size < 0) return [];
      return [{ kind: 'usage.update', used, size }];
    }
    case 'item/started':
    case 'item/completed': {
      const item = asRecord(params.item);
      if (!item) return [];
      if (item.type === 'plan') {
        const text = String(item.text ?? '');
        return text.trim() ? [{ kind: 'plan.document', turnId, text }] : [];
      }
      if (item.type === 'contextCompaction') {
        const id = String(item.id ?? '');
        if (!id) return [];
        const completed = method === 'item/completed' || item.status === 'completed';
        return [
          decodeCodexToolUpsertFrame(
            {
              turnId,
              toolCallId: id,
              title: completed
                ? L('已压缩上下文', 'Context compacted')
                : L('正在压缩上下文…', 'Compacting context…'),
              toolKind: 'compact',
              status: completed ? 'completed' : 'in_progress',
            },
            completed ? 'patch' : 'snapshot',
          ),
        ];
      }
      const toolFrame = decodeCodexItemToToolFrame(item, turnId);
      return toolFrame ? [toolFrame] : [];
    }
    case 'error': {
      if (params.willRetry === true) return [];
      const err = asRecord(params.error);
      const message = String(err?.message ?? L('未知引擎错误', 'Unknown engine error'));
      const code = codexErrorCodeFromError(err);
      return [
        {
          kind: 'error',
          turnId,
          source: 'provider',
          message,
          ...(code ? { code } : {}),
          ...(CODEX_INCOMPLETE_RESPONSE_RE.test(message) || code === CODEX_MODEL_NOT_FOUND_ERROR_INFO
            ? { transient: false }
            : {}),
        },
      ];
    }
    case 'turn/completed': {
      const turn = asRecord(params.turn);
      const status = String(turn?.status ?? 'completed');
      const stopReason = status === 'completed' ? 'end_turn' : status;
      return [{ kind: 'turn.ended', turnId, stopReason }];
    }
    default:
      return [];
  }
}

/** 批量解码一段 Codex wire 录制行。 */
export function decodeCodexWireRecord(
  lines: readonly unknown[],
  ctx: CodexWireDecodeContext = {},
): CanonicalFrame[] {
  const out: CanonicalFrame[] = [];
  for (const line of lines) {
    out.push(...decodeCodexWireFrame(line, ctx));
  }
  return out;
}
