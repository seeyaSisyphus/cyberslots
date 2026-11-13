/**
 * qoderWireDecoder —— Qoder ACP 协议纯无状态解码器（Wire / ACP Notification -> CanonicalFrame[]）。
 *
 * 设计约束（Stage 3）：
 *  · 纯函数模块：零 class、零 async/await、零 IO / logger / Registry / Controller 依赖；
 *  · 所有 `tool.upsert` 帧显式声明 `mode: 'snapshot'`（保留 Qoder `openMode='full'` + `terminalMode='full'`
 *    的完整卡片发帧契约，由 ToolCardRegistry 逐键保留开卡结构）；
 *  · 直接复用于 `QoderAdapter` 与 `qoderWireDecoder.test.ts` 的真实 `wire.jsonl` 回放验证。
 */

import type {
  PermissionMode,
  PermissionOptionView,
  ToolCallContent,
  ToolCallStatus,
  UsageInfo,
} from '@shared/types';
import { acpSessionUpdateKind, dispatchAcpSessionUpdate } from '../acp/acpSession';
import {
  acpPermissionOptions,
  acpPlanEntries as planEntries,
  acpToolLocations as toolLocations,
  acpToolStatus as toolStatus,
} from '../acp/acpWire';
import type { CanonicalFrame, CanonicalToolUpsertFrame } from '../ir';
import { buildToolContent } from '../toolCard';
import {
  isRecord,
  str,
  toolContent,
  toolKind,
  toolSubject,
  turnUsage,
} from './qoderProtocol';
import { buildQoderToolPatch } from './qoderToolPatch';
import { buildQoderErrorEvent, type QoderTurnErrorDetail } from './qoderTurnError';

type Json = Record<string, unknown>;

export interface DecodedQoderToolResult {
  toolFrame: CanonicalToolUpsertFrame;
  planDocument?: CanonicalFrame;
  planUpdate?: CanonicalFrame;
  status: ToolCallStatus | undefined;
  terminal: boolean;
}

export function decodeQoderSubagentView(
  rawInput: Json | undefined,
  status: string | undefined,
): NonNullable<ToolCallContent['subagent']> | undefined {
  if (!rawInput) return undefined;
  // 只认 Task/Agent 形态：subagent_type，或「prompt + description」同时在场；
  // 后台 Bash 也有 run_in_background，不得误判成子代理卡。
  const isTask =
    rawInput.subagent_type !== undefined ||
    (typeof rawInput.prompt === 'string' && typeof rawInput.description === 'string');
  if (!isTask) return undefined;
  const agentType = str(rawInput.subagent_type);
  return {
    ...(agentType ? { agentType } : {}),
    ...(status === 'in_progress' || status === 'pending' ? { ids: [] } : {}),
  };
}

/**
 * 纯函数解码 Qoder ACP 工具帧（`tool_call` / `tool_call_update`），生成显式 `mode: 'snapshot'` 的 `CanonicalToolUpsertFrame`。
 */
export function decodeQoderToolFrame(input: {
  turnId: number;
  id: string;
  update: Json;
  isUpdate: boolean;
  hasExisting?: boolean;
  rawInput?: Json;
  existingTitle?: string;
  existingToolKind?: string;
  capturePlanDocument?: boolean;
}): DecodedQoderToolResult {
  const status = toolStatus(input.update.status) ?? (input.isUpdate ? undefined : 'in_progress');
  const toolName = str(input.update.name) ?? str(input.update.title);
  // Qoder 的 ACP `kind` 实测恒为 `other`；工具类型在 `name` 前缀里（`Edit <path>`）。
  const kind = toolKind(input.update.kind, toolName);
  const explicitTitle = str(input.update.title) ?? str(input.update.name) ?? toolSubject(undefined, input.rawInput);
  const contentInput = toolContent(input.update, input.rawInput);
  let content = buildToolContent(contentInput);
  const subagent = decodeQoderSubagentView(input.rawInput, status);
  if (subagent) content = { ...(content ?? {}), subagent };

  const planText = input.rawInput ? str(input.rawInput.plan) ?? str(input.rawInput.planText) : undefined;
  const planDocument: CanonicalFrame | undefined =
    input.capturePlanDocument && planText
      ? { kind: 'plan.document', turnId: input.turnId, text: planText }
      : undefined;

  let planUpdate: CanonicalFrame | undefined;
  if (input.rawInput && Array.isArray(input.rawInput.todos)) {
    const entries = planEntries(
      input.rawInput.todos.map((td) => {
        const r = isRecord(td) ? td : {};
        return { content: str(r.content) ?? str(r.activeForm) ?? '', status: r.status };
      }),
    );
    if (entries.length) {
      planUpdate = { kind: 'plan.update', turnId: input.turnId, entries };
    }
  }

  const locations = toolLocations(input.update);
  const nextKind = subagent ? 'task' : kind;
  const { patch, terminal } = buildQoderToolPatch({
    id: input.id,
    isUpdate: input.isUpdate,
    hasExisting: input.hasExisting ?? false,
    explicitTitle,
    ...(toolName === undefined ? {} : { toolName }),
    nextKind,
    ...(status === undefined ? {} : { status }),
    ...(content === undefined ? {} : { content }),
    ...(locations === undefined ? {} : { locations }),
  });

  const effectiveTitle = patch.title ?? input.existingTitle;
  const effectiveKind = patch.toolKind ?? input.existingToolKind ?? nextKind;

  const toolFrame: CanonicalToolUpsertFrame = {
    kind: 'tool.upsert',
    mode: 'snapshot',
    turnId: input.turnId,
    toolCallId: input.id,
    ...(patch.toolName === undefined ? {} : { toolName: patch.toolName }),
    ...(effectiveTitle === undefined ? {} : { title: effectiveTitle }),
    ...(effectiveKind === undefined ? {} : { toolKind: effectiveKind }),
    ...(patch.status === undefined ? {} : { status: patch.status }),
    ...(patch.content === undefined ? {} : { content: patch.content }),
    ...(patch.locations === undefined ? {} : { locations: [...patch.locations] }),
  };

  return {
    toolFrame,
    ...(planDocument === undefined ? {} : { planDocument }),
    ...(planUpdate === undefined ? {} : { planUpdate }),
    status,
    terminal,
  };
}

export function decodeQoderTurnEndFrames(input: {
  turnId: number;
  stopReason: string;
  recoveredFromRetry?: boolean;
  error?: QoderTurnErrorDetail;
  usage?: UsageInfo;
  durationMs?: number;
  localize: (zh: string, en: string) => string;
}): CanonicalFrame[] {
  const frames: CanonicalFrame[] = [];
  if (input.stopReason === 'end_turn' && input.recoveredFromRetry) {
    frames.push({
      kind: 'system.notice',
      turnId: input.turnId,
      text: input.localize(
        '上游已恢复，自动重试成功',
        'Upstream recovered; the automatic retry succeeded.',
      ),
    });
  }
  if (input.error) {
    const { turnId: _tid, ...errorRest } = buildQoderErrorEvent(
      input.turnId,
      input.error,
      input.localize,
    );
    frames.push({
      kind: 'error',
      turnId: input.turnId,
      ...errorRest,
    });
  }
  frames.push({
    kind: 'turn.ended',
    turnId: input.turnId,
    stopReason: input.stopReason,
    ...(input.error?.quotaExhausted ? { quotaExhausted: true } : {}),
    ...(input.usage === undefined ? {} : { usage: input.usage }),
    ...(input.durationMs === undefined ? {} : { durationMs: input.durationMs }),
  });
  frames.push({ kind: 'session.status', status: 'idle' });
  return frames;
}

export function decodeQoderPermissionRequestFrame(input: {
  turnId: number;
  requestId: string;
  title: string;
  body?: string;
  toolCallId?: string;
  planReview?: boolean;
  options: readonly PermissionOptionView[];
}): CanonicalFrame {
  return {
    kind: 'permission.request',
    turnId: input.turnId,
    requestId: input.requestId,
    isQuestion: false,
    title: input.title,
    ...(input.body === undefined ? {} : { body: input.body }),
    ...(input.toolCallId === undefined ? {} : { toolCallId: input.toolCallId }),
    ...(input.planReview ? { planReview: true } : {}),
    options: [...input.options],
  };
}

export function decodeQoderModelsFrame(current: string, available: readonly string[]): CanonicalFrame {
  return {
    kind: 'models.update',
    current,
    available: available.length ? [...available] : current ? [current] : [],
  };
}

export function decodeQoderModesFrame(
  current: PermissionMode,
  available: readonly PermissionMode[],
  planMode: boolean,
): CanonicalFrame {
  return {
    kind: 'modes.update',
    current,
    available: available.length ? [...available] : [current],
    planMode,
  };
}

export function decodeQoderThinkingFrame(input: {
  current: string;
  available: readonly string[];
  model?: string;
}): CanonicalFrame {
  return {
    kind: 'thinking.update',
    current: input.current,
    available: [...input.available],
    ...(input.model ? { model: input.model } : {}),
  };
}

export function decodeQoderUsageFrame(snapshot: {
  used: number;
  size: number;
  costUsd?: number;
}): CanonicalFrame {
  return {
    kind: 'usage.update',
    used: Math.max(0, snapshot.used),
    size: Math.max(0, snapshot.size),
    ...(snapshot.costUsd !== undefined && snapshot.costUsd > 0 ? { costUsd: snapshot.costUsd } : {}),
  };
}

/**
 * 纯无状态解码单条 ACP `session/update` 负载（用于单帧验证与 wire 回放测试）。
 */
export function decodeQoderSessionUpdateFrames(
  update: Json,
  turnId: number,
  options: { defaultContextWindow?: number } = {},
): CanonicalFrame[] {
  const frames: CanonicalFrame[] = [];
  dispatchAcpSessionUpdate(update, {
    textOnlyBlocks: true,
    onAgentText: (text) => {
      frames.push({ kind: 'text.delta', turnId, text });
    },
    onAgentThought: (text) => {
      frames.push({ kind: 'thinking.delta', turnId, text });
    },
    onToolCall: (frame, isUpdate) => {
      const id = str(frame.toolCallId);
      if (!id || !id.trim()) return;
      const rawInput = isRecord(frame.rawInput) ? frame.rawInput : undefined;
      const decoded = decodeQoderToolFrame({
        turnId,
        id,
        update: frame,
        isUpdate,
        ...(rawInput === undefined ? {} : { rawInput }),
        capturePlanDocument: !isUpdate,
      });
      if (decoded.planDocument) frames.push(decoded.planDocument);
      if (decoded.planUpdate) frames.push(decoded.planUpdate);
      frames.push(decoded.toolFrame);
    },
    onPlan: (entries) => {
      if (entries.length) {
        frames.push({ kind: 'plan.update', turnId, entries });
      }
    },
    onCommands: (commands) => {
      frames.push({ kind: 'commands.update', commands });
    },
    onUsage: (usage) => {
      frames.push(
        decodeQoderUsageFrame({
          used: usage.used,
          size: usage.size > 0 ? usage.size : (options.defaultContextWindow ?? 0),
          ...(usage.costUsd === undefined ? {} : { costUsd: usage.costUsd }),
        }),
      );
    },
    onCurrentMode: () => undefined,
    onConfigOptions: () => undefined,
    onSessionInfo: () => undefined,
    onUnknown: () => undefined,
  });
  // `acpSessionUpdateKind` is imported cleanly for future diagnostics without breaking tree-shaking
  void acpSessionUpdateKind;
  return frames;
}

/**
 * 纯无状态解码单条 `wire.jsonl` 记录为经过契约校验前的 CanonicalFrame 数组。
 */
export function decodeQoderWireEnvelope(raw: unknown, turnId = 1): CanonicalFrame[] {
  if (!isRecord(raw)) return [];
  const envelope = isRecord(raw.payload) ? raw : { direction: 'in', payload: raw };
  if (envelope.direction === 'out') return [];
  const payload = isRecord(envelope.payload) ? envelope.payload : undefined;
  if (!payload) return [];

  if (payload.method === 'session/update' && isRecord(payload.params) && isRecord(payload.params.update)) {
    return decodeQoderSessionUpdateFrames(payload.params.update, turnId);
  }

  if (payload.method === 'session/request_permission' && isRecord(payload.params)) {
    const toolCall = isRecord(payload.params.toolCall) ? payload.params.toolCall : {};
    const rawOptions = acpPermissionOptions(payload.params.options);
    const reqId = payload.id !== undefined ? String(payload.id) : 'wire-perm';
    const title = str(toolCall.title) ?? str(toolCall.name) ?? 'Permission required';
    const toolCallId = str(toolCall.toolCallId);
    const rawInput = isRecord(toolCall.rawInput) ? toolCall.rawInput : undefined;
    const body =
      (rawInput ? str(rawInput.command) ?? str(rawInput.description) : undefined) ??
      str(toolCall.contentText);
    return [
      decodeQoderPermissionRequestFrame({
        turnId,
        requestId: reqId || 'wire-perm',
        title,
        ...(body === undefined ? {} : { body }),
        ...(toolCallId && toolCallId.trim() ? { toolCallId } : {}),
        options: rawOptions.map((o, i) => ({
          optionId: o.optionId || `opt-${i}`,
          name: o.name || o.optionId || `Option ${i + 1}`,
          kind: o.kind ?? 'allow_once',
        })),
      }),
    ];
  }

  if (payload.method === 'session/prompt' && isRecord(payload.result)) {
    const usage = turnUsage(payload.result);
    const stopReason = str(payload.result.stopReason) ?? 'end_turn';
    return decodeQoderTurnEndFrames({
      turnId,
      stopReason,
      ...(usage === undefined ? {} : { usage }),
      localize: (_zh, en) => en,
    });
  }

  return [];
}
