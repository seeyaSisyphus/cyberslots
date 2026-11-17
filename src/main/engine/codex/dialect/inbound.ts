import type { GoalInfo, PlanEntry, ToolCallStatus, UsageInfo } from '@shared/types';
import { L } from '../../../i18n';
import {
  classifyInboundFrame,
  decodeResult,
  mergeDecodeResults,
  type CanonicalFrame,
  type CanonicalToolUpsertFrame,
  type DialectCensusTracker,
  type ProtocolIssue,
  type ToolCardFrameMode,
  type WireDecodeResult,
} from '../../ir';
import { buildToolContent, type ToolCardFrame } from '../../toolCard';
import { diffBreakdown, type UsageBreakdown } from '../../turnUsage';
import { CODEX_ITEM_CATALOG, CODEX_NOTIFICATION_CATALOG, CODEX_SUBAGENT_EXTRA_HANDLED } from './catalog';

export type CodexRawRecord = Record<string, unknown>;

export const CODEX_INCOMPLETE_RESPONSE_RE = /incomplete response returned/i;
export const CODEX_MODEL_NOT_FOUND_ERROR_INFO = 'modelNotFound';

export interface CodexWireDecodeContext {
  turnId?: number;
  parentThreadId?: string;
  emitSafeIgnoreIssue?: boolean;
}

export interface CodexInboundDecodeContext {
  readonly turnId: number;
  readonly parentThreadId?: string;
  readonly census?: DialectCensusTracker;
  readonly emitSafeIgnoreIssue?: boolean;
}

export type CodexDecodedItem =
  | {
      readonly kind: 'tool';
      readonly id: string;
      readonly trackBusy: boolean;
      readonly holdTool: boolean;
      readonly frame: CanonicalToolUpsertFrame;
    }
  | {
      readonly kind: 'userMessage';
      readonly id: string;
      readonly clientId: string;
    }
  | {
      readonly kind: 'collabToolCall';
      readonly id: string;
      readonly turnId: number;
      readonly tool: string;
      readonly status: ToolCallStatus;
      readonly receiverThreadIds: readonly string[];
      readonly prompt: unknown;
      readonly model?: string;
    }
  | {
      readonly kind: 'subAgentActivity';
      readonly id: string;
      readonly agentThreadId: string;
      readonly activityKind: string;
      readonly agentPath: string;
    }
  | {
      readonly kind: 'contextCompaction';
      readonly id: string;
      readonly completed: boolean;
    }
  | {
      readonly kind: 'plan';
      readonly id: string;
      readonly text: string;
    }
  | {
      readonly kind: 'ignored' | 'unknown';
      readonly id: string;
      readonly rawType: string;
    };

export type CodexDecodedSubagentEvent =
  | { readonly kind: 'thread.started'; readonly isGuardian: boolean; readonly agentRole?: string; readonly preview?: string }
  | { readonly kind: 'turn.started'; readonly codexTurnId?: string }
  | {
      readonly kind: 'tokenUsage.updated';
      readonly totalBreakdown?: UsageBreakdown;
      readonly lastBreakdown?: UsageBreakdown;
      readonly hasLast: boolean;
    }
  | { readonly kind: 'text.delta'; readonly delta: string }
  | { readonly kind: 'thinking.delta'; readonly delta: string }
  | { readonly kind: 'item.started.userMessage'; readonly text: string }
  | { readonly kind: 'item.started.commandExecution'; readonly id: string; readonly command: string }
  | { readonly kind: 'item.completed.commandExecution'; readonly id: string; readonly aggregatedOutput: string }
  | { readonly kind: 'turn.completed'; readonly status: string }
  | { readonly kind: 'ignored'; readonly method: string };

export type CodexDecodedNotification =
  | { readonly kind: 'serverRequest.resolved'; readonly requestId: string }
  | {
      readonly kind: 'warning';
      readonly method: 'configWarning' | 'warning' | 'deprecationNotice';
      readonly summary: string;
      readonly details: string;
      readonly path: string;
    }
  | { readonly kind: 'subagent'; readonly threadId: string; readonly event: CodexDecodedSubagentEvent }
  | { readonly kind: 'turn.started'; readonly codexTurnId?: string }
  | { readonly kind: 'text.delta'; readonly turnId: number; readonly delta: string }
  | { readonly kind: 'thinking.delta'; readonly turnId: number; readonly delta: string }
  | { readonly kind: 'item'; readonly phase: 'started' | 'completed'; readonly turnId: number; readonly item?: CodexDecodedItem }
  | { readonly kind: 'turn.plan.updated'; readonly turnId: number; readonly entries: PlanEntry[] }
  | {
      readonly kind: 'thread.tokenUsage.updated';
      readonly used: number;
      readonly size: number;
      readonly frameTurnId?: string;
      readonly last?: UsageInfo;
      readonly lastBreakdown?: UsageBreakdown;
      readonly totalBreakdown?: UsageBreakdown;
    }
  | { readonly kind: 'thread.goal.updated'; readonly goal: GoalInfo | null }
  | { readonly kind: 'thread.goal.cleared' }
  | {
      readonly kind: 'turn.completed';
      readonly turnId: number;
      readonly codexTurnId?: string;
      readonly status: string;
      readonly durationMs?: number;
      readonly error?: { readonly message: string; readonly code?: string };
    }
  | { readonly kind: 'error'; readonly turnId: number; readonly willRetry: boolean; readonly message: string; readonly code?: string }
  | { readonly kind: 'thread.settings.updated'; readonly model: string }
  | { readonly kind: 'ignored'; readonly method: string; readonly reason: string }
  | { readonly kind: 'unknown'; readonly method: string };

export interface CodexInboundDecodeOutcome {
  readonly result: WireDecodeResult;
  readonly notification: CodexDecodedNotification;
}

function asRecord(value: unknown): CodexRawRecord | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as CodexRawRecord)
    : undefined;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function isTerminalToolStatus(status: ToolCallStatus | undefined): boolean {
  return status === 'completed' || status === 'failed' || status === 'canceled';
}

export function codexErrorCodeFromError(err: CodexRawRecord | undefined): string | undefined {
  const info = err?.codexErrorInfo;
  return typeof info === 'string' && info ? info : undefined;
}

export function codexBreakdownFromRaw(raw: CodexRawRecord | undefined): UsageBreakdown | undefined {
  if (!raw) return undefined;
  return {
    inputTokens: Number(raw.inputTokens ?? 0),
    cachedInputTokens: Number(raw.cachedInputTokens ?? 0),
    outputTokens: Number(raw.outputTokens ?? 0),
  };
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

export function extractCodexUserMessageText(item: CodexRawRecord): string {
  const parts: string[] = [];
  const push = (v: unknown): void => {
    if (typeof v === 'string' && v.trim()) parts.push(v);
  };
  push(item.text);
  if (typeof item.content === 'string') push(item.content);
  if (Array.isArray(item.content)) {
    for (const block of item.content as CodexRawRecord[]) {
      if (block) push(block.text);
    }
  }
  if (Array.isArray(item.fragments)) {
    for (const frag of item.fragments as CodexRawRecord[]) {
      if (frag) push(frag.text);
    }
  }
  return parts.join('\n').trim();
}

function codexMcpResultText(item: CodexRawRecord): string | undefined {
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

export function decodeCodexGoalPayload(raw: CodexRawRecord | null | undefined): GoalInfo | null {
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

export function decodeCodexGoalFromRpcResponse(res: unknown): GoalInfo | null {
  const rec = asRecord(res);
  return decodeCodexGoalPayload(asRecord(rec?.goal) ?? null);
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
  item: CodexRawRecord,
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
        .filter((c): c is CodexRawRecord => !!c && typeof c === 'object' && !Array.isArray(c))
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

export function unwrapCodexWireNotification(raw: unknown): { method: string; params: CodexRawRecord } | undefined {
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

function decodeSubagentNotification(method: string, params: CodexRawRecord): CodexDecodedSubagentEvent {
  switch (method) {
    case 'thread/started': {
      const info = asRecord(params.thread);
      const sourceJson = asRecord(info?.source);
      const subAgentSource = asRecord(sourceJson?.subAgent);
      if (String(subAgentSource?.other ?? '') === 'guardian') {
        return { kind: 'thread.started', isGuardian: true };
      }
      const role = info?.agentRole;
      const preview = typeof info?.preview === 'string' && info.preview.trim() ? info.preview.trim() : undefined;
      return {
        kind: 'thread.started',
        isGuardian: false,
        agentRole: role == null || role === '' ? undefined : String(role),
        preview,
      };
    }
    case 'turn/started': {
      const turn = asRecord(params.turn);
      return { kind: 'turn.started', codexTurnId: turn?.id ? String(turn.id) : undefined };
    }
    case 'thread/tokenUsage/updated': {
      const subUsage = asRecord(params.tokenUsage);
      return {
        kind: 'tokenUsage.updated',
        totalBreakdown: codexBreakdownFromRaw(asRecord(subUsage?.total)),
        lastBreakdown: codexBreakdownFromRaw(asRecord(subUsage?.last)),
        hasLast: Boolean(subUsage?.last),
      };
    }
    case 'item/agentMessage/delta':
      return { kind: 'text.delta', delta: String(params.delta ?? '') };
    case 'item/reasoning/summaryTextDelta':
    case 'item/reasoning/textDelta':
      return { kind: 'thinking.delta', delta: String(params.delta ?? '') };
    case 'item/started': {
      const item = asRecord(params.item);
      if (item?.type === 'userMessage') {
        return { kind: 'item.started.userMessage', text: extractCodexUserMessageText(item) };
      }
      if (item?.type === 'commandExecution') {
        return {
          kind: 'item.started.commandExecution',
          id: String(item.id ?? ''),
          command: String(item.command ?? ''),
        };
      }
      return { kind: 'ignored', method };
    }
    case 'item/completed': {
      const item = asRecord(params.item);
      const id = String(item?.id ?? '');
      if (item?.type === 'commandExecution' && id) {
        return {
          kind: 'item.completed.commandExecution',
          id,
          aggregatedOutput: String(item.aggregatedOutput ?? ''),
        };
      }
      return { kind: 'ignored', method };
    }
    case 'turn/completed': {
      const turn = asRecord(params.turn);
      return { kind: 'turn.completed', status: String(turn?.status ?? 'completed') };
    }
    default:
      return { kind: 'ignored', method };
  }
}

function decodeMainItem(
  item: CodexRawRecord,
  turnId: number,
  phase: 'started' | 'completed',
  issues: ProtocolIssue[],
  census?: DialectCensusTracker,
  emitSafeIgnoreIssue = true,
): CodexDecodedItem {
  const id = String(item.id ?? '');
  const rawType = String(item.type ?? '');
  const itemClass = classifyInboundFrame(CODEX_ITEM_CATALOG, rawType, item, {
    census,
    emitSafeIgnoreIssue,
  });
  if (itemClass.result.issues.length > 0) {
    for (const issue of itemClass.result.issues) issues.push(issue);
  }

  const toolFrame = decodeCodexItemToToolFrame(item, turnId);
  if (toolFrame) {
    const isTrackedTool =
      rawType === 'commandExecution' || rawType === 'fileChange' || rawType === 'mcpToolCall';
    return {
      kind: 'tool',
      id,
      trackBusy: isTrackedTool && Boolean(id),
      holdTool: (rawType === 'commandExecution' || rawType === 'fileChange') && Boolean(id),
      frame: toolFrame,
    };
  }

  switch (rawType) {
    case 'userMessage':
      return { kind: 'userMessage', id, clientId: String(item.clientId ?? '') };
    case 'collabToolCall':
    case 'collabAgentToolCall': {
      const receiversRaw = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : [];
      return {
        kind: 'collabToolCall',
        id,
        turnId,
        tool: String(item.tool ?? ''),
        status: mapCodexItemStatus(String(item.status ?? 'inProgress')),
        receiverThreadIds: receiversRaw.map((r) => String(r)),
        prompt: item.prompt,
        model: item.model == null ? undefined : String(item.model),
      };
    }
    case 'subAgentActivity':
      return {
        kind: 'subAgentActivity',
        id,
        agentThreadId: String(item.agentThreadId ?? ''),
        activityKind: String(item.kind ?? ''),
        agentPath: String(item.agentPath ?? ''),
      };
    case 'contextCompaction':
      return {
        kind: 'contextCompaction',
        id,
        completed: phase === 'completed' || item.status === 'completed',
      };
    case 'plan':
      return { kind: 'plan', id, text: String(item.text ?? '') };
    default:
      return {
        kind: itemClass.status === 'ignored' ? 'ignored' : 'unknown',
        id,
        rawType,
      };
  }
}

/**
 * Codex 统一入站入口：完成帧分类、Census 采样、ProtocolIssue 产出，并把 raw wire 转为强类型 `CodexDecodedNotification`。
 */
export function decodeCodexInboundNotification(
  method: string,
  rawParams: unknown,
  ctx: CodexInboundDecodeContext,
): CodexInboundDecodeOutcome {
  const params = asRecord(rawParams) ?? {};
  const issues: ProtocolIssue[] = [];
  const emitSafeIgnoreIssue = ctx.emitSafeIgnoreIssue ?? true;
  const { turnId, parentThreadId, census } = ctx;

  if (method === 'serverRequest/resolved') {
    classifyInboundFrame(CODEX_NOTIFICATION_CATALOG, method, params, { census, emitSafeIgnoreIssue });
    const rpcId = params.requestId == null ? '' : String(params.requestId);
    return {
      result: decodeResult([], issues),
      notification: { kind: 'serverRequest.resolved', requestId: rpcId },
    };
  }

  if (method === 'configWarning' || method === 'warning' || method === 'deprecationNotice') {
    classifyInboundFrame(CODEX_NOTIFICATION_CATALOG, method, params, { census, emitSafeIgnoreIssue });
    const summary = String(params.summary ?? params.message ?? '').trim();
    if (!summary) {
      issues.push({
        kind: 'parse-fail',
        engine: 'codex',
        detail: `${method}:empty`,
        raw: params,
        severity: 'error',
      });
    }
    return {
      result: decodeResult([], issues),
      notification: {
        kind: 'warning',
        method,
        summary,
        details: params.details == null ? '' : String(params.details).trim(),
        path: params.path == null ? '' : String(params.path),
      },
    };
  }

  const notifThread = str(params.threadId);
  if (notifThread && parentThreadId && notifThread !== parentThreadId) {
    const subClass = classifyInboundFrame(CODEX_NOTIFICATION_CATALOG, method, params, {
      census,
      emitSafeIgnoreIssue,
      extraHandled: CODEX_SUBAGENT_EXTRA_HANDLED,
    });
    if (subClass.status === 'ignored' && subClass.issue) {
      issues.push(subClass.issue);
    }
    return {
      result: decodeResult([], issues),
      notification: {
        kind: 'subagent',
        threadId: notifThread,
        event: decodeSubagentNotification(method, params),
      },
    };
  }

  const deltaFallback =
    !CODEX_NOTIFICATION_CATALOG.isHandled(method) &&
    !CODEX_NOTIFICATION_CATALOG.isIgnored(method) &&
    method.endsWith('Delta');

  if (deltaFallback) {
    census?.record(method, 'ignored', params);
    if (emitSafeIgnoreIssue) {
      issues.push({
        kind: 'safe-ignore',
        engine: 'codex',
        detail: `notification:${method}`,
        severity: 'info',
      });
    }
    return {
      result: decodeResult([], issues),
      notification: { kind: 'ignored', method, reason: 'streaming delta suffix fallback' },
    };
  }

  const mainClass = classifyInboundFrame(CODEX_NOTIFICATION_CATALOG, method, params, {
    census,
    emitSafeIgnoreIssue,
  });
  for (const issue of mainClass.result.issues) issues.push(issue);

  switch (method) {
    case 'turn/started': {
      const startedTurn = asRecord(params.turn);
      return {
        result: decodeResult([], issues),
        notification: {
          kind: 'turn.started',
          codexTurnId: startedTurn?.id ? String(startedTurn.id) : undefined,
        },
      };
    }
    case 'item/agentMessage/delta': {
      const delta = String(params.delta ?? '');
      return {
        result: decodeResult([{ kind: 'text.delta', turnId, text: delta }], issues),
        notification: { kind: 'text.delta', turnId, delta },
      };
    }
    case 'item/reasoning/summaryTextDelta':
    case 'item/reasoning/textDelta': {
      const delta = String(params.delta ?? '');
      return {
        result: decodeResult([{ kind: 'thinking.delta', turnId, text: delta }], issues),
        notification: { kind: 'thinking.delta', turnId, delta },
      };
    }
    case 'item/started':
    case 'item/completed': {
      const phase = method === 'item/started' ? 'started' : 'completed';
      const itemRaw = asRecord(params.item);
      const item = itemRaw
        ? decodeMainItem(itemRaw, turnId, phase, issues, census, emitSafeIgnoreIssue)
        : undefined;
      return {
        result: decodeResult([], issues),
        notification: { kind: 'item', phase, turnId, item },
      };
    }
    case 'turn/plan/updated':
      return {
        result: decodeResult([], issues),
        notification: {
          kind: 'turn.plan.updated',
          turnId,
          entries: buildCodexPlanEntries(params.plan),
        },
      };
    case 'thread/tokenUsage/updated': {
      const usage = asRecord(params.tokenUsage);
      const lastRaw = asRecord(usage?.last);
      const totalRaw = asRecord(usage?.total);
      const used = Number(lastRaw?.totalTokens ?? totalRaw?.totalTokens ?? 0);
      const size = Number(usage?.modelContextWindow ?? 0);
      const frameTurnId = typeof params.turnId === 'string' ? params.turnId : undefined;
      const last: UsageInfo | undefined = lastRaw
        ? {
            inputTokens: Number(lastRaw.inputTokens ?? 0),
            cachedInputTokens: Number(lastRaw.cachedInputTokens ?? 0),
            outputTokens: Number(lastRaw.outputTokens ?? 0),
            totalTokens: Number(lastRaw.totalTokens ?? 0),
            contextUsed: used,
            contextMax: size || undefined,
          }
        : undefined;
      return {
        result: decodeResult([], issues),
        notification: {
          kind: 'thread.tokenUsage.updated',
          used,
          size,
          frameTurnId,
          last,
          lastBreakdown: codexBreakdownFromRaw(lastRaw),
          totalBreakdown: codexBreakdownFromRaw(totalRaw),
        },
      };
    }
    case 'thread/goal/updated':
      return {
        result: decodeResult([], issues),
        notification: {
          kind: 'thread.goal.updated',
          goal: decodeCodexGoalPayload(asRecord(params.goal) ?? null),
        },
      };
    case 'thread/goal/cleared':
      return {
        result: decodeResult([], issues),
        notification: { kind: 'thread.goal.cleared' },
      };
    case 'turn/completed': {
      const turn = asRecord(params.turn);
      const status = String(turn?.status ?? 'completed');
      const errRaw = asRecord(turn?.error);
      const engineDurationMs = Number(turn?.durationMs ?? 0);
      return {
        result: decodeResult([], issues),
        notification: {
          kind: 'turn.completed',
          turnId,
          codexTurnId: turn?.id ? String(turn.id) : undefined,
          status,
          durationMs: engineDurationMs > 0 ? engineDurationMs : undefined,
          ...(errRaw
            ? {
                error: {
                  message: String(errRaw.message ?? 'turn failed'),
                  code: codexErrorCodeFromError(errRaw),
                },
              }
            : {}),
        },
      };
    }
    case 'error': {
      const errRaw = asRecord(params.error);
      const message = String(errRaw?.message ?? L('未知引擎错误', 'Unknown engine error'));
      return {
        result: decodeResult([], issues),
        notification: {
          kind: 'error',
          turnId,
          willRetry: params.willRetry === true,
          message,
          code: codexErrorCodeFromError(errRaw),
        },
      };
    }
    case 'thread/settings/updated': {
      const settings = asRecord(params.threadSettings);
      const model = settings?.model == null ? '' : String(settings.model);
      return {
        result: decodeResult([], issues),
        notification: { kind: 'thread.settings.updated', model },
      };
    }
    default:
      if (mainClass.status === 'ignored') {
        return {
          result: decodeResult([], issues),
          notification: { kind: 'ignored', method, reason: mainClass.reason },
        };
      }
      return {
        result: decodeResult([], issues),
        notification: { kind: 'unknown', method },
      };
  }
}

function codexOutcomeToFrames(outcome: CodexInboundDecodeOutcome): CanonicalFrame[] {
  const n = outcome.notification;
  switch (n.kind) {
    case 'text.delta':
      return [{ kind: 'text.delta', turnId: n.turnId, text: n.delta }];
    case 'thinking.delta':
      return [{ kind: 'thinking.delta', turnId: n.turnId, text: n.delta }];
    case 'turn.plan.updated':
      return [{ kind: 'plan.update', turnId: n.turnId, entries: n.entries }];
    case 'thread.goal.updated':
      return [{ kind: 'goal.update', goal: n.goal }];
    case 'thread.goal.cleared':
      return [{ kind: 'goal.update', goal: null }];
    case 'thread.tokenUsage.updated':
      if (!Number.isFinite(n.used) || n.used < 0 || !Number.isFinite(n.size) || n.size < 0) return [];
      return [{ kind: 'usage.update', used: n.used, size: n.size }];
    case 'item': {
      const item = n.item;
      if (!item) return [];
      if (item.kind === 'plan') {
        return item.text.trim() ? [{ kind: 'plan.document', turnId: n.turnId, text: item.text }] : [];
      }
      if (item.kind === 'contextCompaction') {
        if (!item.id) return [];
        return [
          decodeCodexToolUpsertFrame(
            {
              turnId: n.turnId,
              toolCallId: item.id,
              title: item.completed ? L('已压缩上下文', 'Context compacted') : L('正在压缩上下文…', 'Compacting context…'),
              toolKind: 'compact',
              status: item.completed ? 'completed' : 'in_progress',
            },
            item.completed ? 'patch' : 'snapshot',
          ),
        ];
      }
      if (item.kind === 'tool') return [item.frame];
      return [];
    }
    case 'error':
      if (n.willRetry) return [];
      return [
        {
          kind: 'error',
          turnId: n.turnId,
          source: 'provider',
          message: n.message,
          ...(n.code ? { code: n.code } : {}),
          ...(CODEX_INCOMPLETE_RESPONSE_RE.test(n.message) || n.code === CODEX_MODEL_NOT_FOUND_ERROR_INFO
            ? { transient: false }
            : {}),
        },
      ];
    case 'turn.completed': {
      const stopReason = n.status === 'completed' ? 'end_turn' : n.status;
      return [{ kind: 'turn.ended', turnId: n.turnId, stopReason }];
    }
    default:
      return [];
  }
}

/**
 * 将已解码通知投影为无状态 CanonicalFrame[]（供 fixture 回放与 WireDecodeResult 契约使用，共用同一份解析逻辑）。
 */
export function decodeCodexWireNotificationToFrames(raw: unknown, ctx: CodexWireDecodeContext = {}): CanonicalFrame[] {
  const unwrapped = unwrapCodexWireNotification(raw);
  if (!unwrapped) return [];
  const turnId = ctx.turnId ?? 1;
  const outcome = decodeCodexInboundNotification(unwrapped.method, unwrapped.params, {
    turnId,
    parentThreadId: ctx.parentThreadId,
    emitSafeIgnoreIssue: false,
  });
  return codexOutcomeToFrames(outcome);
}

/**
 * 将单条或批量 Codex wire 记录解码为 `{ intents, issues }`（共用统一入站目录与帧分类）。
 */
export function decodeCodexWireNotificationResult(raw: unknown, ctx: CodexWireDecodeContext = {}): WireDecodeResult {
  if (Array.isArray(raw)) {
    return mergeDecodeResults(...raw.map((entry) => decodeCodexWireNotificationResult(entry, ctx)));
  }
  const unwrapped = unwrapCodexWireNotification(raw);
  if (!unwrapped) return decodeResult([]);
  const outcome = decodeCodexInboundNotification(unwrapped.method, unwrapped.params, {
    turnId: ctx.turnId ?? 1,
    parentThreadId: ctx.parentThreadId,
    emitSafeIgnoreIssue: ctx.emitSafeIgnoreIssue ?? true,
  });
  return decodeResult(codexOutcomeToFrames(outcome), outcome.result.issues);
}

export function diffSubagentUsageBreakdown(totalNow: UsageBreakdown, baseline: UsageBreakdown): UsageBreakdown {
  return diffBreakdown(totalNow, baseline);
}
