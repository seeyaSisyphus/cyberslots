/**
 * claude/dialectInbound — Claude Code (`stream-json`) 入站单行统一分类 + 普查计数 + 纯无状态解码。
 *
 * 将原始 JSON 行一次性转为强类型 `ClaudeDecodedEvent`，使 `ClaudeAdapter`、
 * `ClaudeSystemRouter`、`ClaudeMessageRouter`、`ClaudeResultRouter`、`ClaudeControlPlane`、
 * `ClaudeWorkflows`、`ClaudeAgentInit` 与 `ClaudeGoalRuntime` 不再直接接触 raw wire 对象。
 */

import type { PlanEntry, ToolCallContent } from '@shared/types';
import { asRecord } from '@shared/jsonNarrow';
import { captureTaskPrompt as defaultCaptureTaskPrompt } from '@shared/subagentTranscript';
import {
  classifyInboundFrame,
  mergeDecodeResults,
  type DialectCensusTracker,
  type WireDecodeResult,
} from '../ir';
import {
  CLAUDE_CAPABILITY_CATALOG,
  CLAUDE_CONTROL_REQUEST_CATALOG,
  CLAUDE_SYSTEM_SUBTYPE_CATALOG,
  CLAUDE_TERMINAL_REASON_CATALOG,
  CLAUDE_TOOL_CATALOG,
  CLAUDE_TOP_LEVEL_CATALOG,
  CLAUDE_USER_DIALOG_CATALOG,
} from './dialect';
import {
  backgroundTaskTitle,
  extractAgentOutputMeta,
  extractMessageText,
  extractMonitorEventLines,
  isGoalProposalTool,
  isSkillProposalTool,
  isSubagentTool,
  mapToolKind,
  normalizeTodoStatus,
  num,
  pickTranscriptDir,
  readCompactTokens,
  str,
  summarizeProposalInput,
  toolInputContent,
  toolSubject,
} from './claudeWire';
import { extractResultText } from './resultText';
import type { ModelUsageMap } from './resultUsage';

type Json = Record<string, unknown>;

export interface ClaudeDecodedCommandLifecycle {
  readonly kind: 'command_lifecycle';
  readonly sessionId?: string;
  readonly commandUuid?: string;
  readonly state: string;
}

export interface ClaudeDecodedActiveGoal {
  readonly kind: 'active_goal';
  readonly sessionId?: string;
  readonly hasValue: boolean;
  readonly valueKind: 'null' | 'bad' | 'object';
  readonly condition?: string;
  readonly iterations?: number;
  readonly lastReason?: string;
  readonly auditRaw?: Json;
}

export interface ClaudeDecodedWorkflowAgentEntry {
  readonly agentId?: string;
  readonly phaseIndex?: number;
  readonly phaseTitle?: string;
  readonly label?: string;
  readonly isolation?: string;
  readonly state?: string;
  readonly model?: string;
  readonly attempt?: number;
  readonly lastToolName?: string;
  readonly lastToolSummary?: string;
  readonly promptPreview?: string;
  readonly resultPreview?: string;
  readonly tokens?: number;
  readonly toolCalls?: number;
  readonly durationMs?: number;
  readonly agentType?: string;
  readonly startedAt?: number;
  readonly lastProgressAt?: number;
  readonly cached?: boolean;
  readonly error?: string;
  readonly blocked?: boolean;
}

export type ClaudeDecodedWorkflowProgressItem =
  | { readonly kind: 'phase'; readonly title?: string; readonly index?: number }
  | { readonly kind: 'agent'; readonly agent: ClaudeDecodedWorkflowAgentEntry };

export interface ClaudeDecodedMonitorNotification {
  readonly taskId?: string;
  readonly toolUseId?: string;
  readonly status?: string;
  readonly summary?: string;
}

export type ClaudeDecodedSystemEvent =
  | { readonly subtype: 'command_lifecycle'; readonly payload: ClaudeDecodedCommandLifecycle }
  | { readonly subtype: 'active_goal'; readonly payload: ClaudeDecodedActiveGoal }
  | {
      readonly subtype: 'api_retry' | 'api_error';
      readonly attempt?: number;
      readonly maxRetries?: number;
      readonly retryDelayMs?: number;
      readonly errorStatus?: number;
      readonly errorText: string;
    }
  | {
      readonly subtype: 'turn_preempted';
      readonly reason: string;
      readonly preemptedBy: string;
      readonly preemptedCount: number;
    }
  | {
      readonly subtype: 'status';
      readonly status?: string;
      readonly compactResult?: string;
      readonly compactError?: string;
    }
  | {
      readonly subtype: 'init';
      readonly capabilities: readonly string[];
      readonly tools: readonly string[];
      readonly permissionMode?: string;
      readonly cwd?: string;
      readonly model?: string;
      readonly mcpFailedServers: readonly string[];
      readonly mcpInvalidErrors: readonly string[];
      readonly slashCommands: readonly string[];
      readonly skills: readonly string[];
      readonly userMessageUuids?: readonly string[];
    }
  | {
      readonly subtype: 'compact_boundary' | 'compact_result';
      readonly preTokens?: number;
      readonly postTokens?: number;
    }
  | {
      readonly subtype: 'task_started';
      readonly toolUseId?: string;
      readonly taskId?: string;
      readonly parentTaskId?: string;
      readonly workflowName?: string;
      readonly taskType?: string;
      readonly shellKind?: string;
      readonly isBackgrounded?: boolean;
      readonly description?: string;
    }
  | {
      readonly subtype: 'task_progress';
      readonly taskId?: string;
      readonly totalTokens: number;
      readonly toolUses: number;
      readonly durationMs: number;
      readonly workflowProgress: readonly ClaudeDecodedWorkflowProgressItem[];
    }
  | {
      readonly subtype: 'task_notification';
      readonly taskId?: string;
      readonly toolUseId?: string;
      readonly status?: string;
      readonly summary?: string;
      readonly totalTokens?: number;
      readonly toolUses?: number;
      readonly durationMs?: number;
    }
  | { readonly subtype: 'notification'; readonly key?: string }
  | { readonly subtype: 'other' };

export type ClaudeDecodedMessageBlock =
  | {
      readonly kind: 'tool_use';
      readonly id: string;
      readonly name: string;
      readonly toolKind: string;
      readonly subject?: string;
      readonly bgTitle?: string;
      readonly isRunInBackground: boolean;
      readonly isMonitor: boolean;
      readonly isSubagent: boolean;
      readonly subagentType?: string;
      readonly exitPlanText?: string;
      readonly todoEntries?: readonly PlanEntry[];
      readonly taskToolAction?:
        | { readonly op: 'TaskCreate'; readonly subject: string; readonly description?: string }
        | { readonly op: 'TaskUpdate'; readonly taskId?: string; readonly status?: string; readonly subject?: string }
        | { readonly op: 'TaskGet' | 'TaskList' };
      readonly workflowInput?: { readonly name: string; readonly description?: string };
      readonly cardContent?: ToolCallContent;
      readonly subagentSerializedInput: string;
    }
  | {
      readonly kind: 'tool_result';
      readonly toolUseId: string;
      readonly isError: boolean;
      readonly text?: string;
      readonly agentMeta?: ReturnType<typeof extractAgentOutputMeta>;
      readonly structuredSyncResult: boolean;
      readonly structuredAsyncLaunched: boolean;
      readonly transcriptDir?: string;
      readonly monitorResult?: {
        readonly taskId?: string;
        readonly timeoutMs?: number;
        readonly exitCode?: number;
        readonly timedOut: boolean;
      };
    }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'thinking'; readonly thinking: string };

export interface ClaudeDecodedMonitorUserEvent {
  readonly matched: boolean;
  readonly watchId?: string;
  readonly lines: readonly string[];
  readonly auditRaw?: Json;
}

export interface ClaudeDecodedQuestionItem {
  readonly question: string;
  readonly header?: string;
  readonly multiSelect: boolean;
  readonly options: ReadonlyArray<{ readonly label: string; readonly description?: string }>;
}

export interface ClaudeDecodedControlRequest {
  readonly kind: 'control_request';
  readonly sessionId?: string;
  readonly requestId: string;
  readonly subtype: string;
  readonly malformed?: Json;
  readonly canUseTool?: {
    readonly toolName: string;
    readonly rawInput: unknown;
    readonly isExitPlan: boolean;
    readonly isSkillProposal: boolean;
    readonly isGoalProposal: boolean;
    readonly goalCondition?: string;
    readonly planText?: string;
    readonly proposalSummary?: Json;
    readonly questions?: readonly ClaudeDecodedQuestionItem[];
  };
  readonly userDialog?: {
    readonly dialogKind: string;
    readonly handled: boolean;
    readonly condition?: string;
    readonly auditRaw?: Json;
  };
}

export interface ClaudeDecodedResult {
  readonly kind: 'result';
  readonly sessionId?: string;
  readonly isError: boolean;
  readonly subtype: string;
  readonly localCommand?: string;
  readonly resultText?: string;
  readonly errorText?: string;
  readonly terminalReason?: string;
  readonly numTurns: number;
  readonly durationMs?: number;
  readonly totalCostUsd?: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly totalInputTokens: number;
  readonly hasUsage: boolean;
  readonly modelUsage: ModelUsageMap;
  readonly hasUsageDelta: boolean;
  readonly usageDelta: ModelUsageMap;
}

export type ClaudeDecodedEvent =
  | { readonly kind: 'system'; readonly sessionId?: string; readonly system: ClaudeDecodedSystemEvent }
  | ClaudeDecodedCommandLifecycle
  | ClaudeDecodedActiveGoal
  | { readonly kind: 'workflow_agent'; readonly sessionId?: string; readonly entry: ClaudeDecodedWorkflowAgentEntry }
  | {
      readonly kind: 'tool_progress';
      readonly sessionId?: string;
      readonly toolUseId?: string;
      readonly parentId?: string;
      readonly elapsedSec?: number;
      readonly retry?: { readonly attempt: number; readonly maxRetries: number; readonly delayMs?: number };
    }
  | {
      readonly kind: 'tool_use_summary';
      readonly sessionId?: string;
      readonly summary?: string;
      readonly precedingIds: readonly string[];
    }
  | {
      readonly kind: 'stream_event';
      readonly sessionId?: string;
      readonly subagentId?: string;
      readonly apiInputTokens?: number;
      readonly deltaKind?: 'text' | 'thinking';
      readonly deltaText?: string;
    }
  | {
      readonly kind: 'assistant' | 'user';
      readonly sessionId?: string;
      readonly subagentId?: string;
      readonly monitorUser?: ClaudeDecodedMonitorUserEvent;
      readonly messageId?: string;
      readonly frameModel?: string;
      readonly apiUsage?: {
        readonly input: number;
        readonly cacheRead: number;
        readonly cacheCreate: number;
        readonly output: number;
      };
      readonly blocks: readonly ClaudeDecodedMessageBlock[];
    }
  | {
      readonly kind: 'control_cancel_request';
      readonly sessionId?: string;
      readonly requestId: string;
      readonly auditRaw?: Json;
    }
  | {
      readonly kind: 'conversation_reset';
      readonly sessionId?: string;
      readonly newConversationId?: string;
      readonly trigger?: string;
      readonly timestamp?: string;
      readonly auditRaw?: Json;
    }
  | ClaudeDecodedControlRequest
  | {
      readonly kind: 'control_response';
      readonly sessionId?: string;
      readonly requestId: string;
      readonly subtype?: string;
      readonly error?: string;
      readonly cancelled?: boolean;
      readonly stillQueued: readonly string[];
      readonly cancelledList: readonly string[];
      readonly contextUsage?: { readonly totalTokens?: number; readonly maxTokens?: number };
      readonly auditRaw?: Json;
    }
  | ClaudeDecodedResult
  | { readonly kind: 'ignored' | 'unknown'; readonly sessionId?: string; readonly type: string };

export interface ClaudeInboundDecodeContext {
  readonly census?: DialectCensusTracker;
  readonly cwd?: string;
  readonly captureTaskPrompt?: typeof defaultCaptureTaskPrompt;
  readonly emitSafeIgnoreIssue?: boolean;
}

export interface ClaudeInboundDecodeOutcome {
  readonly result: WireDecodeResult;
  readonly event: ClaudeDecodedEvent;
}

function decodeActiveGoalPayload(ev: Json): ClaudeDecodedActiveGoal {
  const sessionId = str(ev.session_id);
  if (!('value' in ev)) {
    return { kind: 'active_goal', sessionId, hasValue: false, valueKind: 'bad', auditRaw: ev };
  }
  const raw = ev.value;
  if (raw == null) {
    return { kind: 'active_goal', sessionId, hasValue: true, valueKind: 'null' };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { kind: 'active_goal', sessionId, hasValue: true, valueKind: 'bad', auditRaw: ev };
  }
  const value = raw as Json;
  return {
    kind: 'active_goal',
    sessionId,
    hasValue: true,
    valueKind: 'object',
    condition: str(value.condition)?.trim(),
    iterations: num(value.iterations),
    lastReason: str(value.last_reason)?.trim() || undefined,
    auditRaw: ev,
  };
}

function decodeWorkflowAgentEntry(ev: Json): ClaudeDecodedWorkflowAgentEntry {
  return {
    agentId: str(ev.agentId) ?? str(ev.agent_id),
    phaseIndex: num(ev.phaseIndex),
    phaseTitle: str(ev.phaseTitle),
    label: str(ev.label),
    isolation: str(ev.isolation),
    state: str(ev.state),
    model: str(ev.model),
    attempt: num(ev.attempt),
    lastToolName: str(ev.lastToolName),
    lastToolSummary: str(ev.lastToolSummary),
    promptPreview: str(ev.promptPreview),
    resultPreview: str(ev.resultPreview),
    tokens: num(ev.tokens),
    toolCalls: num(ev.toolCalls),
    durationMs: num(ev.durationMs),
    agentType: str(ev.agentType),
    startedAt: num(ev.startedAt),
    lastProgressAt: num(ev.lastProgressAt),
    cached: ev.cached === true,
    error: str(ev.error),
    blocked: ev.blocked === true,
  };
}

function decodeSystemEvent(
  ev: Json,
  ctx: ClaudeInboundDecodeContext,
  extraResults: WireDecodeResult[],
): ClaudeDecodedSystemEvent {
  const subtype = String(ev.subtype ?? '');
  if (subtype) {
    const subClass = classifyInboundFrame(CLAUDE_SYSTEM_SUBTYPE_CATALOG, subtype, ev, {
      census: ctx.census,
      emitSafeIgnoreIssue: ctx.emitSafeIgnoreIssue,
    });
    extraResults.push(subClass.result);
  }
  switch (subtype) {
    case 'command_lifecycle':
      return {
        subtype: 'command_lifecycle',
        payload: {
          kind: 'command_lifecycle',
          sessionId: str(ev.session_id),
          commandUuid: str(ev.command_uuid),
          state: String(ev.state ?? ''),
        },
      };
    case 'active_goal':
      return { subtype: 'active_goal', payload: decodeActiveGoalPayload(ev) };
    case 'api_retry':
    case 'api_error': {
      const rawErr = ev.error;
      const errRec = asRecord(rawErr);
      const errorText =
        typeof rawErr === 'string'
          ? rawErr
          : errRec
            ? String(errRec.message ?? JSON.stringify(rawErr))
            : String(ev.message ?? '');
      return {
        subtype,
        attempt: num(ev.attempt),
        maxRetries: num(ev.max_retries),
        retryDelayMs: num(ev.retry_delay_ms),
        errorStatus: num(ev.error_status),
        errorText,
      };
    }
    case 'turn_preempted':
      return {
        subtype: 'turn_preempted',
        reason: String(ev.reason ?? ''),
        preemptedBy: String(ev.preempted_by_uuid ?? ''),
        preemptedCount: Array.isArray(ev.preempted_message_uuids) ? ev.preempted_message_uuids.length : 0,
      };
    case 'init': {
      const caps = (Array.isArray(ev.capabilities) ? ev.capabilities : []).map((c) => String(c ?? '')).filter(Boolean);
      const tools: string[] = [];
      for (const raw of Array.isArray(ev.tools) ? ev.tools : []) {
        const name = typeof raw === 'string' ? raw : raw && typeof raw === 'object' && 'name' in raw ? str((raw as Json).name) : undefined;
        if (name) tools.push(name);
      }
      const mcpFailedServers = (Array.isArray(ev.mcp_servers) ? ev.mcp_servers : [])
        .filter((s): s is Json => !!s && typeof s === 'object' && 'status' in s && String((s as Json).status ?? '') === 'failed')
        .map((s) => String(s.name ?? '?'));
      const mcpInvalidErrors = (Array.isArray(ev.mcp_server_errors) ? ev.mcp_server_errors : [])
        .filter((e): e is Json => !!e && typeof e === 'object')
        .map((e) => String(e.name ?? '?'));
      const userMessageUuids = (Array.isArray(ev.user_message_uuids) ? ev.user_message_uuids : [])
        .map((u) => str(u))
        .filter((u): u is string => Boolean(u));
      return {
        subtype: 'init',
        capabilities: caps,
        tools,
        permissionMode: str(ev.permissionMode),
        cwd: str(ev.cwd),
        model: str(ev.model),
        mcpFailedServers,
        mcpInvalidErrors,
        slashCommands: (Array.isArray(ev.slash_commands) ? ev.slash_commands : []).map((c) => String(c)),
        skills: (Array.isArray(ev.skills) ? ev.skills : []).map((c) => String(c)),
        ...(userMessageUuids.length > 0 ? { userMessageUuids } : {}),
      };
    }
    case 'status':
      return {
        subtype: 'status',
        status: str(ev.status),
        compactResult: str(ev.compact_result),
        compactError: ev.compact_error == null ? undefined : String(ev.compact_error),
      };
    case 'compact_boundary':
    case 'compact_result': {
      const { pre, post } = readCompactTokens(ev);
      return { subtype, preTokens: pre, postTokens: post };
    }
    case 'task_started':
      return {
        subtype: 'task_started',
        toolUseId: str(ev.tool_use_id),
        taskId: str(ev.task_id),
        parentTaskId: str(ev.parent_task_id),
        workflowName: str(ev.workflow_name),
        taskType: str(ev.task_type),
        shellKind: str(ev.shell_kind),
        isBackgrounded: typeof ev.is_backgrounded === 'boolean' ? ev.is_backgrounded : undefined,
        description: str(ev.description),
      };
    case 'task_progress': {
      const usage = asRecord(ev.usage) ?? {};
      const workflowProgress: ClaudeDecodedWorkflowProgressItem[] = [];
      if (Array.isArray(ev.workflow_progress)) {
        for (const raw of ev.workflow_progress) {
          const entry = asRecord(raw);
          if (!entry) continue;
          const t = str(entry.type);
          if (t === 'workflow_phase') {
            workflowProgress.push({
              kind: 'phase',
              title: str(entry.title) || str(entry.phaseTitle),
              index: num(entry.index) ?? num(entry.phaseIndex),
            });
          } else if (t === 'workflow_agent') {
            workflowProgress.push({ kind: 'agent', agent: decodeWorkflowAgentEntry(entry) });
          }
        }
      }
      return {
        subtype: 'task_progress',
        taskId: str(ev.task_id),
        totalTokens: num(usage.total_tokens) ?? 0,
        toolUses: num(usage.tool_uses) ?? 0,
        durationMs: num(usage.duration_ms) ?? 0,
        workflowProgress,
      };
    }
    case 'task_notification': {
      const usage = asRecord(ev.usage);
      return {
        subtype: 'task_notification',
        taskId: str(ev.task_id),
        toolUseId: str(ev.tool_use_id),
        status: str(ev.status),
        summary: str(ev.summary),
        totalTokens: usage ? num(usage.total_tokens) : undefined,
        toolUses: usage ? num(usage.tool_uses) : undefined,
        durationMs: usage ? num(usage.duration_ms) : undefined,
      };
    }
    case 'notification':
      return { subtype: 'notification', key: str(ev.key) };
    default:
      return { subtype: 'other' };
  }
}

function decodeMessageBlocks(
  role: 'assistant' | 'user',
  message: Json | undefined,
  structuredToolUseResult: unknown,
  ctx: ClaudeInboundDecodeContext,
): ClaudeDecodedMessageBlock[] {
  const content = message?.content;
  if (!Array.isArray(content)) return [];
  const blocks: ClaudeDecodedMessageBlock[] = [];
  const capturePrompt = ctx.captureTaskPrompt ?? defaultCaptureTaskPrompt;
  for (const rawBlock of content) {
    const block = asRecord(rawBlock);
    if (!block) continue;
    const btype = String(block.type ?? '');
    if (btype === 'tool_use') {
      const id = String(block.id ?? '');
      const name = String(block.name ?? '');
      const input = asRecord(block.input) ?? {};
      const toolKind = mapToolKind(name);
      const subject = toolSubject(name, input);
      const isMonitor = name.toLowerCase() === 'monitor';
      const isSubagent = isSubagentTool(name);
      const isRunInBackground = input.run_in_background === true;
      const baseTitle = subject ?? name;
      const bgTitle =
        isSubagent || isRunInBackground || isMonitor
          ? (backgroundTaskTitle(name, input, ctx.cwd) ?? baseTitle)
          : undefined;
      let todoEntries: PlanEntry[] | undefined;
      if ((name === 'TodoWrite' || name === 'todo_write') && Array.isArray(input.todos)) {
        const entries: PlanEntry[] = [];
        for (const rawTodo of input.todos) {
          const td = asRecord(rawTodo);
          if (!td) continue;
          entries.push({
            content: String(td.content ?? td.activeForm ?? ''),
            status: normalizeTodoStatus(String(td.status ?? 'pending')),
          });
        }
        if (entries.length) todoEntries = entries;
      }
      const exitPlanText =
        name === 'ExitPlanMode' || name === 'exit_plan_mode'
          ? String(input.plan ?? input.planText ?? '') || undefined
          : undefined;
      let taskToolAction: Extract<ClaudeDecodedMessageBlock, { kind: 'tool_use' }>['taskToolAction'];
      if (name === 'TaskCreate') {
        taskToolAction = { op: 'TaskCreate', subject: String(input.subject ?? ''), description: str(input.description) };
      } else if (name === 'TaskUpdate') {
        taskToolAction = { op: 'TaskUpdate', taskId: str(input.taskId), status: str(input.status), subject: str(input.subject) };
      } else if (name === 'TaskGet' || name === 'TaskList') {
        taskToolAction = { op: name };
      }
      blocks.push({
        kind: 'tool_use',
        id,
        name,
        toolKind,
        subject,
        bgTitle,
        isRunInBackground,
        isMonitor,
        isSubagent,
        subagentType: str(input.subagent_type),
        exitPlanText,
        todoEntries,
        taskToolAction,
        workflowInput: { name: str(input.name) || 'Workflow', description: str(input.description) },
        cardContent: toolInputContent(name, input, capturePrompt),
        subagentSerializedInput: JSON.stringify(input),
      });
    } else if (btype === 'tool_result') {
      const toolUseId = String(block.tool_use_id ?? '');
      const isError = block.is_error === true;
      const text = extractResultText(block.content);
      const structured = asRecord(structuredToolUseResult) ?? {};
      const structuredStatus = typeof structured.status === 'string' ? structured.status : '';
      const structuredAsyncLaunched = structured.isAsync === true || structuredStatus === 'async_launched';
      const structuredSyncResult =
        !structuredAsyncLaunched &&
        (structuredStatus === 'completed' ||
          structuredStatus === 'failed' ||
          Object.prototype.hasOwnProperty.call(structured, 'agentId'));
      const taskId = str(structured.taskId) ?? str(structured.task_id) ?? /Monitor started \(task ([^,)]+)/.exec(text ?? '')?.[1];
      const timeoutMs = num(structured.timeoutMs) ?? num(structured.timeout_ms);
      const exitCode = num(structured.exitCode) ?? num(structured.exit_code);
      const timedOut =
        structured.timedOut === true ||
        structured.timed_out === true ||
        /timed?\s*out|timeout/i.test(text ?? '');
      blocks.push({
        kind: 'tool_result',
        toolUseId,
        isError,
        text,
        agentMeta: extractAgentOutputMeta(block, structuredToolUseResult),
        structuredSyncResult,
        structuredAsyncLaunched,
        transcriptDir: pickTranscriptDir(structuredToolUseResult),
        monitorResult: { taskId, timeoutMs, exitCode, timedOut },
      });
    } else if (btype === 'text' && role === 'assistant') {
      blocks.push({ kind: 'text', text: String(block.text ?? '') });
      break;
    } else if (btype === 'thinking') {
      blocks.push({ kind: 'thinking', thinking: String(block.thinking ?? '') });
      break;
    }
  }
  return blocks;
}

function decodeMonitorUserEvent(ev: Json): ClaudeDecodedMonitorUserEvent | undefined {
  const message = asRecord(ev.message);
  const valueRaw = ev.value ?? message?.value;
  const value = asRecord(valueRaw);
  const structuredRaw = ev.monitorEvent ?? message?.monitorEvent ?? value?.monitorEvent;
  const structured = asRecord(structuredRaw);
  const contentText = extractMessageText(message?.content);
  const bodyText = str(value?.body) ?? '';
  const summaryText = str(value?.summary) ?? '';
  if (!structured && !/Monitor event:|<event\b/i.test(`${contentText}\n${bodyText}\n${summaryText}`)) {
    return undefined;
  }
  const watchId =
    str(structured?.watchId) ??
    str(structured?.watch_id) ??
    str(structured?.taskId) ??
    str(structured?.task_id) ??
    str(value?.taskId) ??
    str(value?.task_id);
  let lines: string[] = [];
  for (const candidate of [bodyText, contentText, summaryText]) {
    lines = extractMonitorEventLines(candidate);
    if (lines.length) break;
  }
  return { matched: true, watchId, lines, auditRaw: ev };
}

function decodeControlRequest(
  ev: Json,
  ctx: ClaudeInboundDecodeContext,
  extraResults: WireDecodeResult[],
): ClaudeDecodedControlRequest {
  const sessionId = str(ev.session_id);
  const requestId = String(ev.request_id ?? '');
  const request = asRecord(ev.request);
  if (!request) {
    extraResults.push({
      intents: [],
      issues: [{ kind: 'unknown', engine: 'claude', detail: 'control_request:?', raw: ev }],
    });
    return { kind: 'control_request', sessionId, requestId, subtype: '', malformed: ev };
  }
  const subtype = String(request.subtype ?? '');
  const subtypeClass = classifyInboundFrame(CLAUDE_CONTROL_REQUEST_CATALOG, subtype, ev, {
    census: ctx.census,
    issueDetail: `control_request:${subtype || '?'}`,
    emitSafeIgnoreIssue: ctx.emitSafeIgnoreIssue,
  });
  extraResults.push(subtypeClass.result);
  if (subtype === 'request_user_dialog') {
    const dialogKind = String(request.dialog_kind ?? '');
    const payload = asRecord(request.payload);
    const dialogClass = classifyInboundFrame(CLAUDE_USER_DIALOG_CATALOG, dialogKind, request, {
      census: ctx.census,
      issueDetail: `control_request:dialog:${dialogKind || '?'}`,
      emitSafeIgnoreIssue: ctx.emitSafeIgnoreIssue,
    });
    extraResults.push(dialogClass.result);
    return {
      kind: 'control_request',
      sessionId,
      requestId,
      subtype,
      userDialog: {
        dialogKind,
        handled: dialogClass.status === 'handled',
        condition: str(payload?.condition)?.trim(),
        auditRaw: request,
      },
    };
  }
  if (subtype !== 'can_use_tool') {
    return { kind: 'control_request', sessionId, requestId, subtype };
  }
  const toolName = String(request.tool_name ?? '');
  const rawInput = request.input;
  const inputRec = asRecord(rawInput);
  const isExitPlan = /^exit_?plan_?mode$/i.test(toolName);
  let questions: ClaudeDecodedQuestionItem[] | undefined;
  if (toolName === 'AskUserQuestion') {
    const parsed: ClaudeDecodedQuestionItem[] = [];
    for (const item of (Array.isArray(inputRec?.questions) ? inputRec.questions : []).slice(0, 4)) {
      const q = asRecord(item);
      if (!q) continue;
      const options = (Array.isArray(q.options) ? q.options : [])
        .slice(0, 4)
        .map((o) => {
          const opt = asRecord(o);
          return { label: String(opt?.label ?? ''), description: opt?.description == null ? undefined : String(opt.description) };
        })
        .filter((o) => !!o.label);
      const question = String(q.question ?? '');
      if (question && options.length >= 2) {
        parsed.push({
          question,
          header: q.header == null ? undefined : String(q.header),
          multiSelect: q.multiSelect === true,
          options,
        });
      }
    }
    questions = parsed;
  }
  return {
    kind: 'control_request',
    sessionId,
    requestId,
    subtype,
    canUseTool: {
      toolName,
      rawInput,
      isExitPlan,
      isSkillProposal: isSkillProposalTool(toolName),
      isGoalProposal: isGoalProposalTool(toolName),
      goalCondition: inputRec ? str(inputRec.condition)?.trim() : undefined,
      planText: inputRec ? (str(inputRec.plan) ?? str(inputRec.planText)) : undefined,
      proposalSummary: isSkillProposalTool(toolName) ? summarizeProposalInput(rawInput) : undefined,
      questions,
    },
  };
}

/** 将已解析 JSON 对象（`type: string`）一次性分类、普查并解码为强类型 `ClaudeDecodedEvent`。 */
export function decodeClaudeInboundObject(
  ev: Json,
  ctx: ClaudeInboundDecodeContext = {},
): ClaudeInboundDecodeOutcome {
  const type = String(ev.type ?? '');
  const sessionId = str(ev.session_id);
  const topClass = classifyInboundFrame(CLAUDE_TOP_LEVEL_CATALOG, type, ev, {
    census: ctx.census,
    issueDetail: `type:${type}`,
    emitSafeIgnoreIssue: ctx.emitSafeIgnoreIssue,
  });
  const extraResults: WireDecodeResult[] = [topClass.result];

  let event: ClaudeDecodedEvent;
  switch (type) {
    case 'system':
      event = { kind: 'system', sessionId, system: decodeSystemEvent(ev, ctx, extraResults) };
      break;
    case 'command_lifecycle':
      event = {
        kind: 'command_lifecycle',
        sessionId,
        commandUuid: str(ev.command_uuid),
        state: String(ev.state ?? ''),
      };
      break;
    case 'active_goal':
      event = decodeActiveGoalPayload(ev);
      break;
    case 'workflow_agent':
      event = { kind: 'workflow_agent', sessionId, entry: decodeWorkflowAgentEntry(ev) };
      break;
    case 'tool_progress': {
      const retryRaw = asRecord(ev.subagent_retry);
      const retry = retryRaw
        ? {
            attempt: num(retryRaw.attempt) ?? 0,
            maxRetries: num(retryRaw.max_retries) ?? 0,
            ...(num(retryRaw.retry_delay_ms) !== undefined ? { delayMs: num(retryRaw.retry_delay_ms) } : {}),
          }
        : undefined;
      const seconds = num(ev.elapsed_time_seconds);
      const elapsedSec =
        seconds != null && Number.isFinite(seconds) && seconds >= 0 && seconds <= 86_400
          ? Math.floor(seconds)
          : undefined;
      event = {
        kind: 'tool_progress',
        sessionId,
        toolUseId: str(ev.tool_use_id),
        parentId: str(ev.parent_tool_use_id),
        elapsedSec,
        retry,
      };
      break;
    }
    case 'tool_use_summary': {
      const rawIds = ev.preceding_tool_use_ids;
      event = {
        kind: 'tool_use_summary',
        sessionId,
        summary: str(ev.summary)?.trim(),
        precedingIds: Array.isArray(rawIds) ? rawIds.map((v) => String(v)) : [],
      };
      break;
    }
    case 'stream_event': {
      const inner = asRecord(ev.event);
      const subagentId = str(ev.parent_tool_use_id) || undefined;
      const etype = String(inner?.type ?? '');
      let apiInputTokens: number | undefined;
      if (!subagentId && (etype === 'message_start' || etype === 'message_delta')) {
        const msg = etype === 'message_start' ? asRecord(inner?.message) : undefined;
        const su = asRecord(msg ? msg.usage : inner?.usage);
        const sum =
          (num(su?.input_tokens) ?? 0) +
          (num(su?.cache_read_input_tokens) ?? 0) +
          (num(su?.cache_creation_input_tokens) ?? 0);
        if (sum > 0) apiInputTokens = sum;
      }
      let deltaKind: 'text' | 'thinking' | undefined;
      let deltaText: string | undefined;
      if (etype === 'content_block_delta') {
        const delta = asRecord(inner?.delta);
        const dtype = String(delta?.type ?? '');
        if (dtype === 'text_delta') {
          deltaKind = 'text';
          deltaText = String(delta?.text ?? '');
        } else if (dtype === 'thinking_delta') {
          deltaKind = 'thinking';
          deltaText = String(delta?.thinking ?? '');
        }
      }
      event = { kind: 'stream_event', sessionId, subagentId, apiInputTokens, deltaKind, deltaText };
      break;
    }
    case 'assistant':
    case 'user': {
      const message = asRecord(ev.message);
      const subagentId = str(ev.parent_tool_use_id);
      const monitorUser = type === 'user' ? decodeMonitorUserEvent(ev) : undefined;
      let apiUsage: Extract<ClaudeDecodedEvent, { kind: 'assistant' | 'user' }>['apiUsage'];
      if (type === 'assistant' && message) {
        const mu = asRecord(message.usage) ?? {};
        apiUsage = {
          input: num(mu.input_tokens) ?? 0,
          cacheRead: num(mu.cache_read_input_tokens) ?? 0,
          cacheCreate: num(mu.cache_creation_input_tokens) ?? 0,
          output: num(mu.output_tokens) ?? 0,
        };
      }
      event = {
        kind: type,
        sessionId,
        subagentId,
        monitorUser,
        messageId: str(message?.id),
        frameModel: str(message?.model),
        apiUsage,
        blocks: decodeMessageBlocks(type, message, ev.tool_use_result, ctx),
      };
      break;
    }
    case 'control_cancel_request':
      event = { kind: 'control_cancel_request', sessionId, requestId: String(ev.request_id ?? ''), auditRaw: ev };
      break;
    case 'conversation_reset':
      event = {
        kind: 'conversation_reset',
        sessionId,
        newConversationId: str(ev.new_conversation_id),
        trigger: str(ev.trigger),
        timestamp: str(ev.timestamp),
        auditRaw: ev,
      };
      break;
    case 'control_request':
      event = decodeControlRequest(ev, ctx, extraResults);
      break;
    case 'control_response': {
      const response = asRecord(ev.response);
      const requestId = String(response?.request_id ?? ev.request_id ?? '');
      const payload = asRecord(response?.response);
      const rawCancelled = payload?.cancelled ?? response?.cancelled;
      const stillQueued = Array.isArray(payload?.still_queued) ? payload.still_queued.map(String) : [];
      const cancelledList = Array.isArray(payload?.cancelled) ? payload.cancelled.map(String) : [];
      event = {
        kind: 'control_response',
        sessionId,
        requestId,
        subtype: response?.subtype == null ? undefined : String(response.subtype),
        error: response?.error == null ? undefined : String(response.error),
        cancelled: typeof rawCancelled === 'boolean' ? rawCancelled : undefined,
        stillQueued,
        cancelledList,
        contextUsage: payload
          ? { totalTokens: num(payload.totalTokens), maxTokens: num(payload.maxTokens) ?? num(payload.rawMaxTokens) }
          : undefined,
        auditRaw: response,
      };
      break;
    }
    case 'result': {
      const terminalReason = str(ev.terminal_reason);
      if (terminalReason) {
        const reasonClass = classifyInboundFrame(CLAUDE_TERMINAL_REASON_CATALOG, terminalReason, ev, {
          census: ctx.census,
          emitSafeIgnoreIssue: ctx.emitSafeIgnoreIssue,
        });
        extraResults.push(reasonClass.result);
      }
      const u = asRecord(ev.usage) ?? {};
      const inputTokens = num(u.input_tokens) ?? 0;
      const cacheReadTokens = num(u.cache_read_input_tokens) ?? 0;
      const cacheCreationTokens = num(u.cache_creation_input_tokens) ?? 0;
      const outputTokens = num(u.output_tokens) ?? 0;
      const hasUsageDelta = 'model_usage_since_last_result' in ev;
      event = {
        kind: 'result',
        sessionId,
        isError: ev.is_error === true,
        subtype: String(ev.subtype ?? ''),
        localCommand: str(ev.local_command),
        resultText: ev.result == null ? undefined : String(ev.result),
        errorText: ev.error == null ? undefined : String(ev.error),
        terminalReason,
        numTurns: num(ev.num_turns) || 0,
        durationMs: num(ev.duration_ms),
        totalCostUsd: typeof ev.total_cost_usd === 'number' ? ev.total_cost_usd : undefined,
        inputTokens,
        cacheReadTokens,
        cacheCreationTokens,
        outputTokens,
        totalInputTokens: inputTokens + cacheReadTokens + cacheCreationTokens,
        hasUsage: inputTokens + cacheReadTokens + cacheCreationTokens + outputTokens > 0,
        modelUsage: (asRecord(ev.modelUsage) ?? {}) as ModelUsageMap,
        hasUsageDelta,
        usageDelta: (hasUsageDelta ? (asRecord(ev.model_usage_since_last_result) ?? {}) : {}) as ModelUsageMap,
      };
      break;
    }
    default:
      event = {
        kind: topClass.status === 'ignored' ? 'ignored' : 'unknown',
        sessionId,
        type,
      };
      break;
  }

  return { result: mergeDecodeResults(...extraResults), event };
}

export { CLAUDE_CAPABILITY_CATALOG, CLAUDE_TOOL_CATALOG };
