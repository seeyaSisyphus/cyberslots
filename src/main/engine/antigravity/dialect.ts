import type { SessionNotification } from '@agentclientprotocol/sdk';
import type { PlanEntry, SlashCommandInfo } from '@shared/types';
import { acpSessionUpdateKind, dispatchAcpSessionUpdate } from '../acp/acpSession';
import { acpCumulativeBreakdown, acpStr, isAcpRecord, sessionUpdateOf } from '../acp/acpWire';
import type { UsageBreakdown } from '../turnUsage';
import { extractAntigravityTurnUsageRaw } from './dialect/wireParse';
import {
  classifyInboundFrame,
  decodeResult,
  defineDialectCatalog,
  mergeDecodeResults,
  type DialectCensusTracker,
  type WireDecodeResult,
} from '../ir';

/**
 * Antigravity ACP `session/update.sessionUpdate` 入站帧目录（唯一真值表）。
 */
export const ANTIGRAVITY_SESSION_UPDATE_CATALOG = defineDialectCatalog({
  engine: 'antigravity',
  detailPrefix: 'session-update:',
  handled: {
    agent_message_chunk: 'streams assistant text chunk',
    agent_thought_chunk: 'streams reasoning chunk',
    user_message_chunk: 'routes injected system/subagent/task control messages',
    tool_call: 'opens tool call or subagent card',
    tool_call_update: 'patches or settles tool call or subagent card',
    plan: 'replaces full turn plan entry list',
    plan_update: 'updates turn plan entry list',
    plan_removed: 'clears active turn plan entry list',
    available_commands_update: 'updates slash command catalog',
    current_mode_update: 'reconciles current mode state',
    config_option_update: 'reconciles model, thinking effort, and permission mode options',
    usage_update: 'updates cumulative context token usage',
    session_info_update: 'updates engine-assigned session title',
  },
  ignored: {
    usage_info: 'auxiliary usage metadata covered by usage_update and PromptResponse',
  },
});

/**
 * Antigravity ACP 通知与服务端请求方法目录。
 */
export const ANTIGRAVITY_ACP_METHOD_CATALOG = defineDialectCatalog({
  engine: 'antigravity',
  detailPrefix: 'acp-method:',
  handled: {
    'session/update': 'routes ACP session/update notifications',
    'session/request_permission': 'enqueues tool approval prompt',
    'elicitation/create': 'handles structured elicitation form request',
  },
  ignored: {
    'session/cancel': 'outbound/echo cancellation notice',
  },
});

/**
 * Antigravity `PromptResponse.stopReason` 已知停止原因目录。
 */
export const ANTIGRAVITY_STOP_REASON_CATALOG = defineDialectCatalog({
  engine: 'antigravity',
  detailPrefix: 'stop-reason:',
  handled: ['end_turn', 'cancelled', 'max_tokens', 'max_turn_requests', 'refusal'],
});

export type AntigravityDecodedSessionUpdate =
  | { readonly kind: 'agent_message_chunk'; readonly text?: string }
  | { readonly kind: 'agent_thought_chunk'; readonly text?: string }
  | { readonly kind: 'user_message_chunk'; readonly text?: string }
  | {
      readonly kind: 'tool_call';
      readonly isUpdate: false;
      readonly toolCallId?: string;
      readonly update: Record<string, unknown>;
    }
  | {
      readonly kind: 'tool_call_update';
      readonly isUpdate: true;
      readonly toolCallId?: string;
      readonly update: Record<string, unknown>;
    }
  | { readonly kind: 'plan'; readonly entries: PlanEntry[] }
  | { readonly kind: 'plan_update'; readonly entries: PlanEntry[] }
  | { readonly kind: 'plan_removed' }
  | { readonly kind: 'available_commands_update'; readonly commands: SlashCommandInfo[] }
  | { readonly kind: 'current_mode_update' }
  | { readonly kind: 'config_option_update'; readonly rawConfigOptions: unknown }
  | {
      readonly kind: 'usage_update';
      readonly usage?: { used: number; size: number; costUsd?: number; turnUsage?: UsageBreakdown };
    }
  | { readonly kind: 'session_info_update'; readonly title?: string }
  | { readonly kind: 'ignored'; readonly updateKind: string; readonly reason: string }
  | { readonly kind: 'unknown'; readonly updateKind?: string }
  | { readonly kind: 'invalid' };

export interface AntigravityInboundUpdateOutcome {
  readonly result: WireDecodeResult;
  readonly updateKind?: string;
  readonly toolCallId?: string;
  readonly textPreview?: string;
  readonly decoded: AntigravityDecodedSessionUpdate;
}

/** Antigravity `session/update` 统一入站解码 + 目录分类 + Census 计数。 */
export function decodeAntigravityInboundUpdate(
  params: unknown,
  census?: DialectCensusTracker,
): AntigravityInboundUpdateOutcome {
  const methodCls = classifyInboundFrame(ANTIGRAVITY_ACP_METHOD_CATALOG, 'session/update', params, {
    census,
    emitSafeIgnoreIssue: true,
  });
  const update = isAcpRecord(params) ? sessionUpdateOf(params as unknown as SessionNotification) : undefined;
  if (!update) {
    return {
      result: mergeDecodeResults(
        methodCls.result,
        decodeResult([], [
          { kind: 'parse-fail', engine: 'antigravity', detail: 'session/update without update', raw: params, severity: 'error' },
        ]),
      ),
      decoded: { kind: 'invalid' },
    };
  }
  const updateKind = acpSessionUpdateKind(update);
  const toolCallId = acpStr(update.toolCallId);
  const kindCls = classifyInboundFrame(ANTIGRAVITY_SESSION_UPDATE_CATALOG, updateKind, update, {
    census,
    issueDetail: `session-update:${updateKind ?? 'missing'}`,
    emitSafeIgnoreIssue: true,
  });
  const combined = mergeDecodeResults(methodCls.result, kindCls.result);

  if (kindCls.status === 'ignored') {
    return {
      result: combined,
      updateKind,
      toolCallId,
      decoded: { kind: 'ignored', updateKind: kindCls.type, reason: kindCls.reason },
    };
  }

  let decoded: AntigravityDecodedSessionUpdate = { kind: 'unknown', updateKind };
  let textPreview: string | undefined;

  dispatchAcpSessionUpdate(update, {
    planWithPriority: true,
    onAgentText: (text) => {
      textPreview = text;
      decoded = { kind: 'agent_message_chunk', text };
    },
    onAgentThought: (text) => {
      decoded = { kind: 'agent_thought_chunk', text };
    },
    onUserText: (text) => {
      textPreview = text;
      decoded = { kind: 'user_message_chunk', text };
    },
    onToolCall: (frame, isUpdate) => {
      decoded = isUpdate
        ? { kind: 'tool_call_update', isUpdate: true, toolCallId, update: frame }
        : { kind: 'tool_call', isUpdate: false, toolCallId, update: frame };
    },
    onPlan: (entries) => {
      decoded = { kind: 'plan', entries };
    },
    onPlanUpdate: (entries) => {
      decoded = { kind: 'plan_update', entries };
    },
    onPlanRemoved: () => {
      decoded = { kind: 'plan_removed' };
    },
    onCommands: (commands) => {
      decoded = { kind: 'available_commands_update', commands };
    },
    onCurrentMode: () => {
      decoded = { kind: 'current_mode_update' };
    },
    onConfigOptions: (rawConfigOptions) => {
      decoded = { kind: 'config_option_update', rawConfigOptions };
    },
    onUsage: (usage) => {
      const rawTurnUsage = updateKind === 'usage_update' ? extractAntigravityTurnUsageRaw(update) : undefined;
      const turnUsage = rawTurnUsage ? acpCumulativeBreakdown({ usage: rawTurnUsage }) : undefined;
      decoded = { kind: 'usage_update', usage: turnUsage ? { ...usage, turnUsage } : usage };
    },
    onSessionInfo: (title) => {
      decoded = { kind: 'session_info_update', title };
    },
    onUnknown: (uk) => {
      decoded = { kind: 'unknown', updateKind: uk };
    },
  });

  // 内容块为空的 chunk 仍需保留其具体 kind，供 self-resume/suppression 判据识别。
  if (decoded.kind === 'unknown' && kindCls.status === 'handled') {
    if (updateKind === 'agent_message_chunk') decoded = { kind: 'agent_message_chunk' };
    else if (updateKind === 'agent_thought_chunk') decoded = { kind: 'agent_thought_chunk' };
    else if (updateKind === 'user_message_chunk') decoded = { kind: 'user_message_chunk' };
    else if (updateKind === 'usage_update') decoded = { kind: 'usage_update' };
  }

  return {
    result: combined,
    updateKind,
    toolCallId,
    textPreview,
    decoded,
  };
}

/** 对 ACP 服务端请求方法执行统一分类与 Census 计数。 */
export function classifyAntigravityAcpMethod(
  method: string,
  raw: unknown,
  census?: DialectCensusTracker,
): WireDecodeResult {
  return classifyInboundFrame(ANTIGRAVITY_ACP_METHOD_CATALOG, method, raw, {
    census,
    emitSafeIgnoreIssue: true,
  }).result;
}

/** 对 `PromptResponse.stopReason` 执行目录分类与 Census 计数。 */
export function classifyAntigravityStopReason(
  stopReason: string,
  raw: unknown,
  census?: DialectCensusTracker,
): WireDecodeResult {
  return classifyInboundFrame(ANTIGRAVITY_STOP_REASON_CATALOG, stopReason, raw, {
    census,
    issueDetail: 'unknown prompt stopReason',
    emitSafeIgnoreIssue: true,
  }).result;
}

/** 将未知 `session/update` 分类并经由统一解码入口（pipeline）记账。 */
export function emitAntigravityUnknownSessionUpdate(
  unknownKind: string | undefined,
  raw: unknown,
  applyDecodeResult: (result: WireDecodeResult) => void,
  census?: DialectCensusTracker,
): void {
  const cls = classifyInboundFrame(ANTIGRAVITY_SESSION_UPDATE_CATALOG, unknownKind, raw, {
    census,
    issueDetail: `session-update:${unknownKind ?? 'missing'}`,
  });
  applyDecodeResult(cls.result);
}

/** 将未知 `PromptResponse.stopReason` 经由统一解码入口（pipeline）记账。 */
export function emitAntigravityUnknownStopReason(
  stopReason: string,
  applyDecodeResult: (result: WireDecodeResult) => void,
  census?: DialectCensusTracker,
): void {
  applyDecodeResult(classifyAntigravityStopReason(stopReason, stopReason, census));
}

export interface AntigravityDecodedUpdateHandlers {
  onAgentText: (text: string) => void;
  onAgentThought: (text: string) => void;
  onUserText: (text: string) => void;
  onToolCall: (update: Record<string, unknown>, isUpdate: boolean) => void;
  onPlanEntries: (entries: PlanEntry[]) => void;
  onCommands: (commands: SlashCommandInfo[]) => void;
  onCurrentMode: () => void;
  onConfigOptions: (rawConfigOptions: unknown) => void;
  onUsage: (usage: { used: number; size: number; costUsd?: number; turnUsage?: UsageBreakdown }) => void;
  onSessionInfo: (title: string) => void;
}

/** 把已解码的 ACP session/update 事件分派到适配器回调（适配器本体不再接触 switch 分支）。 */
export function dispatchAntigravityDecodedUpdate(
  d: AntigravityDecodedSessionUpdate,
  h: AntigravityDecodedUpdateHandlers,
): void {
  switch (d.kind) {
    case 'agent_message_chunk':
      if (d.text) h.onAgentText(d.text);
      return;
    case 'agent_thought_chunk':
      if (d.text) h.onAgentThought(d.text);
      return;
    case 'user_message_chunk':
      if (d.text) h.onUserText(d.text);
      return;
    case 'tool_call':
    case 'tool_call_update':
      h.onToolCall(d.update, d.isUpdate);
      return;
    case 'plan':
    case 'plan_update':
      if (d.entries.length) h.onPlanEntries(d.entries);
      return;
    case 'plan_removed':
      h.onPlanEntries([]);
      return;
    case 'available_commands_update':
      h.onCommands(d.commands);
      return;
    case 'current_mode_update':
      h.onCurrentMode();
      return;
    case 'config_option_update':
      h.onConfigOptions(d.rawConfigOptions);
      return;
    case 'usage_update':
      if (d.usage) h.onUsage(d.usage);
      return;
    case 'session_info_update':
      if (d.title) h.onSessionInfo(d.title);
      return;
    case 'ignored':
    case 'unknown':
    case 'invalid':
      return;
  }
}

export type SwarmControlToolName = 'swarm' | 'read_board' | 'post_message' | 'swarm_wait';

const CANONICAL_SWARM_TOOL_NAMES = new Set<SwarmControlToolName>([
  'swarm',
  'read_board',
  'post_message',
  'swarm_wait',
]);

/** 识别 Antigravity 原生 Swarm 控制工具名（兼容可选的 `Run ` 前缀与大小写变体）。 */
export function canonicalSwarmToolName(raw: string | undefined): SwarmControlToolName | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().replace(/^run\s+/i, '').toLowerCase();
  return CANONICAL_SWARM_TOOL_NAMES.has(normalized as SwarmControlToolName)
    ? (normalized as SwarmControlToolName)
    : undefined;
}

/** 大小写不敏感读取 ACP 记录字段（优先精确键匹配，再按小写回退）。 */
export function acpRecordProp(rec: Record<string, unknown> | undefined, ...keys: string[]): unknown {
  if (!rec) return undefined;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(rec, key) && rec[key] !== undefined) return rec[key];
  }
  let lowerKeys: Map<string, string> | undefined;
  for (const key of keys) {
    lowerKeys ??= new Map(Object.keys(rec).map((k) => [k.toLowerCase(), k]));
    const actualKey = lowerKeys.get(key.toLowerCase());
    if (actualKey !== undefined && rec[actualKey] !== undefined) return rec[actualKey];
  }
  return undefined;
}

/** 剥除 ACP 入参外层成对单/双引号并修剪空白。 */
export function stripOuterQuotes(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    const unwrapped = trimmed.slice(1, -1).trim();
    return unwrapped.length > 0 ? unwrapped : undefined;
  }
  return trimmed.length > 0 ? trimmed : undefined;
}

export interface DecodedSwarmTasks {
  readonly signature: string;
  readonly lines: string[];
  readonly firstWorkerName?: string;
  readonly workerNames?: string[];
}

/** 解码 Antigravity `swarm{action:"add", tasks:[...]}` 入站参数（兼容字符串数组与结构化分片项）。 */
export function decodeAntigravitySwarmTasks(rawTasks: unknown): DecodedSwarmTasks | undefined {
  if (!Array.isArray(rawTasks) || rawTasks.length === 0) return undefined;
  let firstWorkerName: string | undefined;
  const workerNames: string[] = [];
  const lines = rawTasks.map((item, idx) => {
    if (typeof item === 'string') return `${idx + 1}. ${item}`;
    if (isAcpRecord(item)) {
      const itemName = stripOuterQuotes(acpStr(acpRecordProp(item, 'name')));
      if (itemName && itemName.toLowerCase() !== 'swarm') {
        firstWorkerName ??= itemName;
        workerNames.push(itemName);
      }
      const itemBrief =
        stripOuterQuotes(acpStr(acpRecordProp(item, 'brief', 'task'))) ?? JSON.stringify(item);
      return `${idx + 1}. ${itemName ? `[${itemName}] ` : ''}${itemBrief}`;
    }
    return `${idx + 1}. ${JSON.stringify(item)}`;
  });
  return {
    signature: JSON.stringify(rawTasks),
    lines,
    ...(firstWorkerName ? { firstWorkerName } : {}),
    ...(workerNames.length > 0 ? { workerNames } : {}),
  };
}
