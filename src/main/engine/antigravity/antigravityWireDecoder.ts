/**
 * antigravityWireDecoder —— Antigravity ACP 协议纯无状态解码器（Wire / ACP Notification -> CanonicalFrame[]）。
 *
 * 设计约束（Stage 3）：
 *  · 纯函数模块：零 class、零 async/await、零 IO / logger / Registry / Controller 依赖；
 *  · 所有 `tool.upsert` 帧显式声明 `mode: 'patch' | 'snapshot'`（开卡/更新为 `'patch'`，终态为 `'snapshot'`）；
 *  · 直接复用于运行时 Adapter 与 `antigravityWireDecoder.test.ts` 的真实 `wire.jsonl` 回放验证。
 */

import type {
  PermissionMode,
  PermissionOptionView,
  ToolCallContent,
  ToolCallStatus,
  UsageInfo,
} from '@shared/types';
import { dispatchAcpSessionUpdate, acpSessionUpdateKind } from '../acp/acpSession';
import { isTerminal } from '../lifecycle/toolCardRegistry';
import {
  classifyInboundFrame,
  decodeResult,
  mergeDecodeResults,
  type CanonicalFrame,
  type CanonicalToolUpsertFrame,
  type ProtocolIssue,
  type PureWireDecoder,
  type WireDecodeResult,
} from '../ir';
import type { buildToolContent } from '../toolCard';
import { str } from './antigravityProtocol';
import { agyRecord, extractAcpPermissionBody } from './dialect/wireParse';
import { ANTIGRAVITY_ACP_METHOD_CATALOG, ANTIGRAVITY_SESSION_UPDATE_CATALOG } from './dialect';
import { buildAntigravityToolPatch, type ToolPatchInput, type ToolPatchResult } from './antigravityToolPatch';
import { buildAntigravityTurnEnd, type AntigravityTurnEndInput } from './antigravityTurnEnd';

type Json = Record<string, unknown>;
type ToolContentInput = Parameters<typeof buildToolContent>[0];

export interface DecodedAntigravityToolResult {
  toolFrame: CanonicalToolUpsertFrame;
  planDocument?: CanonicalFrame;
  built: ToolPatchResult;
}

/**
 * 纯函数封装 `buildAntigravityToolPatch` 并生成显式 `mode: 'patch' | 'snapshot'` 的 `CanonicalToolUpsertFrame`。
 */
export function decodeAntigravityToolFrame(input: {
  turnId: number;
  id: string;
  update: Json;
  isUpdate: boolean;
  hasExisting?: boolean;
  rawInput?: Json;
  existingTitle?: string;
  existingToolName?: string;
  existingToolKind?: CanonicalToolUpsertFrame['toolKind'];
  extraContent?: ToolContentInput;
  forcedStatus?: ToolCallStatus;
  subagentOf?: ToolPatchInput['subagentOf'];
  capturePlanDocument?: boolean;
}): DecodedAntigravityToolResult {
  const built = buildAntigravityToolPatch({
    id: input.id,
    update: input.update,
    isUpdate: input.isUpdate,
    ...(input.hasExisting === undefined ? {} : { hasExisting: input.hasExisting }),
    ...(input.existingToolName === undefined ? {} : { existingToolName: input.existingToolName }),
    ...(input.rawInput === undefined ? {} : { rawInput: input.rawInput }),
    ...(input.extraContent === undefined ? {} : { extraContent: input.extraContent }),
    ...(input.subagentOf === undefined ? {} : { subagentOf: input.subagentOf }),
  });

  const status = input.forcedStatus ?? built.status;
  const effectiveTitle = built.patch.title ?? input.existingTitle ?? built.title;
  const effectiveKind = (built.patch.toolKind ?? input.existingToolKind ?? built.kind) as CanonicalToolUpsertFrame['toolKind'];
  const mode: CanonicalToolUpsertFrame['mode'] = isTerminal(status) ? 'snapshot' : 'patch';

  const toolFrame: CanonicalToolUpsertFrame = {
    kind: 'tool.upsert',
    mode,
    turnId: input.turnId,
    toolCallId: input.id,
    ...(built.toolName === undefined ? {} : { toolName: built.toolName }),
    ...(effectiveTitle === undefined ? {} : { title: effectiveTitle }),
    ...(effectiveKind === undefined ? {} : { toolKind: effectiveKind }),
    ...(status === undefined ? {} : { status }),
    ...(built.content === undefined ? {} : { content: built.content as ToolCallContent }),
    ...(built.locations === undefined ? {} : { locations: built.locations }),
  };

  const planDocument: CanonicalFrame | undefined =
    input.capturePlanDocument && built.planText !== undefined
      ? { kind: 'plan.document', turnId: input.turnId, text: built.planText }
      : undefined;

  return {
    toolFrame,
    ...(planDocument === undefined ? {} : { planDocument }),
    built,
  };
}

/**
 * Antigravity 回合收尾结构（`buildAntigravityTurnEnd`）-> CanonicalFrame[]。
 * 顺序保持 `[error?, turn.ended, session.status(idle)]`。
 */
export function decodeAntigravityTurnEndFrames(
  input: Omit<AntigravityTurnEndInput, 'stopReason'> & { stopReason: string },
): CanonicalFrame[] {
  const { errorFrame, turnEndedFrame } = buildAntigravityTurnEnd(input);
  const frames: CanonicalFrame[] = [];
  if (errorFrame) frames.push(errorFrame);
  frames.push(turnEndedFrame);
  frames.push({ kind: 'session.status', status: 'idle' });
  return frames;
}

export function decodeAntigravityPermissionRequestFrame(input: {
  turnId: number;
  requestId: string;
  title: string;
  body?: string;
  planText?: string;
  toolCallId?: string;
  options: PermissionOptionView[];
}): CanonicalFrame {
  const body = input.planText ?? input.body;
  return {
    kind: 'permission.request',
    turnId: input.turnId,
    requestId: input.requestId,
    isQuestion: false,
    title: input.title,
    ...(body ? { body } : {}),
    toolCallId: input.toolCallId ?? input.requestId,
    ...(input.planText ? { planReview: true } : {}),
    options: input.options,
  };
}

export function decodeAntigravityModelsFrame(current: string, available: readonly string[]): CanonicalFrame {
  return {
    kind: 'models.update',
    current,
    available: available.length ? [...available] : current ? [current] : [],
  };
}

export function decodeAntigravityModesFrame(
  current: PermissionMode,
  hasModeConfig: boolean,
  planMode: boolean,
): CanonicalFrame {
  return {
    kind: 'modes.update',
    current,
    available: hasModeConfig ? ['default', 'auto', 'yolo'] : [],
    planMode,
  };
}

/**
 * 将单条 ACP `session/update` 载荷无状态投影为 `CanonicalFrame[]`（供回放测试与纯解析复用）。
 */
export function decodeAntigravitySessionUpdateFrames(
  update: Json,
  turnId: number,
): CanonicalFrame[] {
  const out: CanonicalFrame[] = [];
  dispatchAcpSessionUpdate(update, {
    planWithPriority: true,
    onAgentText: (text) => out.push({ kind: 'text.delta', turnId, text }),
    onAgentThought: (text) => out.push({ kind: 'thinking.delta', turnId, text }),
    onToolCall: (frame, isUpdate) => {
      const id = str(frame.toolCallId);
      if (!id) return;
      const rawInput = agyRecord(frame.rawInput);
      const decoded = decodeAntigravityToolFrame({
        turnId,
        id,
        update: frame,
        isUpdate,
        hasExisting: isUpdate,
        ...(rawInput === undefined ? {} : { rawInput }),
        capturePlanDocument: !isUpdate,
      });
      if (decoded.planDocument) out.push(decoded.planDocument);
      out.push(decoded.toolFrame);
    },
    onPlan: (entries) => {
      if (entries.length) out.push({ kind: 'plan.update', turnId, entries });
    },
    onPlanUpdate: (entries) => {
      if (entries.length) out.push({ kind: 'plan.update', turnId, entries });
    },
    onPlanRemoved: () => out.push({ kind: 'plan.update', turnId, entries: [] }),
    onCommands: (commands) => out.push({ kind: 'commands.update', commands }),
    onCurrentMode: () => undefined,
    onConfigOptions: () => undefined,
    onUsage: (usage) => out.push({ kind: 'usage.update', ...usage }),
    onSessionInfo: (title) => {
      if (title) out.push({ kind: 'session.meta', patch: { title } });
    },
    onUnknown: () => undefined,
  });
  return out;
}

/**
 * 顶层 Antigravity wire.jsonl 信封解码器（ACP RPC `session/update`、`session/request_permission`、`session/prompt` result -> CanonicalFrame[]）。
 */
export function decodeAntigravityWireEnvelope(
  rawEnvelopeInput: unknown,
  ctx: { turnId?: number } = {},
): CanonicalFrame[] {
  const rawEnvelope = agyRecord(rawEnvelopeInput);
  if (!rawEnvelope) return [];
  const msg =
    rawEnvelope.channel === 'proc' && rawEnvelope.direction === 'in'
      ? (agyRecord(rawEnvelope.payload) ?? rawEnvelope)
      : rawEnvelope;
  if (!agyRecord(msg)) return [];

  const turnId = ctx.turnId ?? 1;
  const method = str(msg.method);
  const msgParams = agyRecord(msg.params);

  if (method === 'session/update' && msgParams) {
    const update = agyRecord(msgParams.update);
    if (!update) return [];
    const kind = acpSessionUpdateKind(update);
    if (!kind) return [];
    return decodeAntigravitySessionUpdateFrames(update, turnId);
  }

  if (method === 'session/request_permission' && msgParams) {
    const toolCall = agyRecord(msgParams.toolCall) ?? {};
    const requestId = str(toolCall.toolCallId) ?? 'permission-1';
    const title = str(toolCall.title) ?? str(toolCall.name) ?? 'Permission required';
    const body = extractAcpPermissionBody(toolCall.rawInput, toolCall.content);
    const rawOpts = Array.isArray(msgParams.options) ? msgParams.options : [];
    const options: PermissionOptionView[] = rawOpts
      .map((o) => agyRecord(o))
      .filter((o): o is Json => o !== undefined)
      .map((o) => ({
        optionId: str(o.optionId) ?? str(o.id) ?? '',
        name: str(o.name) ?? str(o.label) ?? '',
        kind: (str(o.kind) as PermissionOptionView['kind'] | undefined) ?? 'allow_once',
      }))
      .filter((o) => o.optionId.length > 0);
    return [
      decodeAntigravityPermissionRequestFrame({
        turnId,
        requestId,
        title,
        ...(body === undefined ? {} : { body }),
        toolCallId: requestId,
        options,
      }),
    ];
  }

  const msgResult = agyRecord(msg.result);
  if (msgResult && typeof msgResult.stopReason === 'string') {
    const rawUsage = agyRecord(msgResult.usage);
    const usage: UsageInfo | undefined = rawUsage
      ? {
          inputTokens: Number(rawUsage.inputTokens ?? 0),
          outputTokens: Number(rawUsage.outputTokens ?? 0),
          ...(rawUsage.cachedReadTokens === undefined ? {} : { cachedReadTokens: Number(rawUsage.cachedReadTokens) }),
          ...(rawUsage.cachedWriteTokens === undefined ? {} : { cachedWriteTokens: Number(rawUsage.cachedWriteTokens) }),
        }
      : undefined;
    return [
      {
        kind: 'turn.ended',
        turnId,
        stopReason: msgResult.stopReason || 'end_turn',
        ...(usage === undefined ? {} : { usage }),
      },
    ];
  }

  return [];
}

export interface AntigravityWireDecodeContext {
  turnId?: number;
  emitSafeIgnoreIssue?: boolean;
}

function decodeAntigravitySessionUpdateResult(
  update: Json,
  turnId: number,
  emitSafeIgnoreIssue: boolean,
): WireDecodeResult {
  const issues: ProtocolIssue[] = [];
  const frames = decodeAntigravitySessionUpdateFrames(update, turnId);
  const kind = acpSessionUpdateKind(update);
  if (!ANTIGRAVITY_SESSION_UPDATE_CATALOG.isHandled(kind ?? '')) {
    const cls = classifyInboundFrame(ANTIGRAVITY_SESSION_UPDATE_CATALOG, kind, update, {
      emitSafeIgnoreIssue,
      issueDetail: `session-update:${kind ?? 'missing'}`,
    });
    for (const issue of cls.result.issues) issues.push(issue);
  }
  return decodeResult(frames, issues);
}

function decodeSingleAntigravityEnvelopeResult(
  rawEnvelopeInput: unknown,
  ctx: AntigravityWireDecodeContext = {},
): WireDecodeResult {
  const rawEnvelope = agyRecord(rawEnvelopeInput);
  if (!rawEnvelope) {
    return decodeResult([], [
      { kind: 'parse-fail', engine: 'antigravity', detail: 'invalid-antigravity-wire-envelope', raw: rawEnvelopeInput, severity: 'error' },
    ]);
  }
  const envelopePayload = agyRecord(rawEnvelope.payload);
  if (typeof rawEnvelope.channel === 'string' && 'payload' in rawEnvelope) {
    if (rawEnvelope.channel !== 'proc' || rawEnvelope.direction !== 'in') return decodeResult([]);
    if (!envelopePayload) {
      return decodeResult([], [
        { kind: 'parse-fail', engine: 'antigravity', detail: 'invalid-antigravity-wire-envelope', raw: rawEnvelope, severity: 'error' },
      ]);
    }
  }
  const msg =
    rawEnvelope.channel === 'proc' && rawEnvelope.direction === 'in' && envelopePayload
      ? envelopePayload
      : rawEnvelope;
  const turnId = ctx.turnId ?? 1;
  const emitSafeIgnoreIssue = ctx.emitSafeIgnoreIssue ?? true;
  const method = str(msg.method);
  const msgParams = agyRecord(msg.params);

  if (method === 'session/update' && msgParams) {
    const update = agyRecord(msgParams.update);
    if (!update) {
      return decodeResult([], [
        { kind: 'parse-fail', engine: 'antigravity', detail: 'session/update without update', raw: msg, severity: 'error' },
      ]);
    }
    return decodeAntigravitySessionUpdateResult(update, turnId, emitSafeIgnoreIssue);
  }

  const intents = decodeAntigravityWireEnvelope(rawEnvelope, ctx);
  if (method && !ANTIGRAVITY_ACP_METHOD_CATALOG.isHandled(method)) {
    const cls = classifyInboundFrame(ANTIGRAVITY_ACP_METHOD_CATALOG, method, msg, {
      emitSafeIgnoreIssue,
    });
    return decodeResult(intents, cls.result.issues);
  }
  return decodeResult(intents);
}

/** `PureWireDecoder` 契约入口：将单条或批量 ACP 录制载荷解码为 `{ intents, issues }`。 */
export const decodeAntigravityWireResult: PureWireDecoder<unknown, AntigravityWireDecodeContext> = (
  raw,
  ctx = {},
): WireDecodeResult => {
  if (Array.isArray(raw)) {
    return mergeDecodeResults(...raw.map((entry) => decodeSingleAntigravityEnvelopeResult(entry, ctx)));
  }
  return decodeSingleAntigravityEnvelopeResult(raw, ctx);
};
