/**
 * opencode/dialectInbound — opencode v2 SSE 入站事件统一分类 + 普查计数 + 纯无状态解码。
 *
 * 将原始 SSE 载荷（`{ type, data }`）一次性转为强类型 `OpencodeDecodedSseEvent`，
 * 使 `OpencodeAdapter`、`OpencodeToolEvents`、`OpencodeCompactionUsage`、`OpencodeFormFlow`、
 * `OpencodeSubagents` 与 `EngineRetryTracker` 不再直接接触 raw wire 对象。
 */

import type { PlanEntry, ToolCallContent, ToolCallStatus } from '@shared/types';
import { asRecord } from '@shared/jsonNarrow';
import { normalizeErrorRaw, normalizeErrorStatus, type ErrorRawDetail } from '@shared/errorDetail';
import { L } from '../../i18n';
import { classifyInboundFrame, type DialectCensusTracker, type WireDecodeResult } from '../ir';
import { buildToolContent } from '../toolCard';
import { OPENCODE_CHILD_SSE_EXTRA_HANDLED, OPENCODE_SSE_CATALOG } from './dialect';
import {
  SUBAGENT_TOOL,
  firstString,
  mapToolKind,
  num,
  tokensOf,
  toolResultText,
} from './opencodeFrames';
import { TODO_TOOL, todoSnapshot, type TodoSnapshot } from './opencodeProtocol';
type Json = Record<string, unknown>;

export interface OpencodeTokenBucket {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

export type OpencodeFormFieldType = 'string' | 'multiselect' | 'boolean' | 'number' | 'integer' | 'external';

export interface OpencodeFormFieldCondition {
  key: string;
  op: 'eq' | 'neq';
  value: string | number | boolean;
}

export interface OpencodeDecodedFormField {
  key: string;
  fieldType?: OpencodeFormFieldType;
  url?: string;
  title?: string;
  description?: string;
  multiSelect: boolean;
  options: Array<{ value: string; label: string; description?: string }>;
  required: boolean;
  custom?: boolean;
  hidden?: boolean;
  defaultValue?: string | number | boolean | string[];
  when?: OpencodeFormFieldCondition[];
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  format?: 'email' | 'uri' | 'date' | 'date-time';
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
}

export type OpencodeDecodedFormEvent =
  | {
      readonly kind: 'form.created';
      readonly formId: string;
      readonly formTitle?: string;
      readonly formMessage?: string;
      readonly questions: OpencodeDecodedFormField[];
      readonly rawForAudit?: unknown;
    }
  | {
      readonly kind: 'form.replied';
      readonly formId: string;
      readonly answer: Record<string, unknown>;
    }
  | {
      readonly kind: 'form.cancelled';
      readonly formId: string;
    };

export type OpencodeDecodedToolEvent =
  | {
      readonly kind: 'session.tool.input.started';
      readonly callId: string;
      readonly rawName?: string;
    }
  | {
      readonly kind: 'session.tool.progress';
      readonly callId: string;
      readonly rawName?: string;
      readonly childSessionId?: string;
      readonly description?: string;
      readonly agent?: string;
    }
  | {
      readonly kind: 'session.tool.called';
      readonly callId: string;
      readonly rawName?: string;
      readonly prompt: unknown;
      readonly agentType?: string;
      readonly description?: string;
      readonly background: boolean;
      readonly loc?: string;
      readonly subject?: string;
      readonly inputCommand?: string;
      readonly inputText?: string;
      readonly inputMatches?: number;
      readonly serializedInput: string;
    }
  | {
      readonly kind: 'session.tool.success' | 'session.tool.failed';
      readonly callId: string;
      readonly rawName?: string;
      readonly failed: boolean;
      readonly sessionID: string;
      readonly output: string;
      readonly errorMessage?: string;
      readonly todoSnap?: TodoSnapshot;
      readonly subagentStatus: ToolCallStatus;
      readonly childSessionId?: string;
    };
export interface OpencodeDecodedSyntheticPayload {
  readonly text: string;
  readonly fromSubagentMeta: boolean;
  readonly childId?: string;
  readonly state?: string;
}

export interface OpencodeDecodedPermissionAsked {
  readonly id: string;
  readonly title: string;
  readonly body?: string;
}

export type OpencodeDecodedSseEvent =
  | { readonly kind: 'session.execution.succeeded' }
  | {
      readonly kind: 'session.execution.failed';
      readonly message: string;
      readonly code?: string;
      readonly status?: number;
      readonly raw?: ErrorRawDetail;
    }
  | { readonly kind: 'session.execution.interrupted'; readonly reason: string }
  | { readonly kind: 'session.idle'; readonly raw: unknown }
  | { readonly kind: 'session.text.delta'; readonly delta: string }
  | { readonly kind: 'session.reasoning.delta'; readonly delta: string }
  | { readonly kind: 'session.inbox.enqueued'; readonly synthetic?: OpencodeDecodedSyntheticPayload }
  | { readonly kind: 'session.inbox.delivered'; readonly inboxId?: string }
  | { readonly kind: 'session.inbox.cancelled'; readonly inboxId?: string }
  | { readonly kind: 'tool'; readonly event: OpencodeDecodedToolEvent }
  | { readonly kind: 'session.step.ended'; readonly tokens: OpencodeTokenBucket; readonly cost: number }
  | { readonly kind: 'session.usage.updated'; readonly tokens: OpencodeTokenBucket }
  | { readonly kind: 'session.compaction.started' }
  | { readonly kind: 'session.compaction.ended' }
  | { readonly kind: 'session.compaction.failed'; readonly errorMessage: string }
  | { readonly kind: 'permission.asked'; readonly permission: OpencodeDecodedPermissionAsked }
  | { readonly kind: 'form'; readonly event: OpencodeDecodedFormEvent }
  | { readonly kind: 'session.moved'; readonly directory?: string }
  | {
      readonly kind: 'session.created';
      readonly sessionId: string;
      readonly parentId: string;
      readonly agent?: string;
      readonly model?: string;
    }
  | { readonly kind: 'session.synthetic'; readonly synthetic: OpencodeDecodedSyntheticPayload }
  | {
      readonly kind: 'session.retry.scheduled';
      readonly attempt: number;
      readonly nextAt?: number;
      readonly message: string;
      readonly assistantMessageId?: string;
    }
  | { readonly kind: 'session.execution.started' }
  | { readonly kind: 'session.step.started'; readonly assistantMessageId?: string }
  | { readonly kind: 'session.model.selected'; readonly model?: string }
  | { readonly kind: 'ignored'; readonly type: string; readonly reason: string }
  | { readonly kind: 'unknown'; readonly type: string };

export interface OpencodeInboundDecodeContext {
  readonly census?: DialectCensusTracker;
  readonly isChild?: boolean;
  readonly emitSafeIgnoreIssue?: boolean;
}

export interface OpencodeInboundDecodeOutcome {
  readonly result: WireDecodeResult;
  readonly event: OpencodeDecodedSseEvent;
}

function parseWhenConditions(raw: unknown): OpencodeFormFieldCondition[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: OpencodeFormFieldCondition[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const key = firstString(rec.key);
    const op = rec.op === 'eq' || rec.op === 'neq' ? rec.op : undefined;
    const v = rec.value;
    if (!key || !op) continue;
    if (typeof v !== 'string' && typeof v !== 'boolean' && !(typeof v === 'number' && Number.isFinite(v))) continue;
    out.push({ key, op, value: v });
  }
  return out.length ? out : undefined;
}

function finiteNumberOr(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function nonNegIntOr(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined;
}

function parseFieldDefault(rawType: string | undefined, v: unknown): string | number | boolean | string[] | undefined {
  if (rawType === 'boolean') return typeof v === 'boolean' ? v : undefined;
  if (rawType === 'number' || rawType === 'integer') {
    if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
    return rawType === 'integer' && !Number.isInteger(v) ? undefined : v;
  }
  if (rawType === 'multiselect') {
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined;
  }
  return typeof v === 'string' ? v : undefined;
}

/** 解析 `Form.Info.fields[]` 为强类型字段列表（SSE 与 `/api/form/:id` HTTP 回查共用）。 */
export function parseOpencodeFormFields(rawFields: unknown): OpencodeDecodedFormField[] {
  const raw = Array.isArray(rawFields) ? rawFields : [];
  const questions: OpencodeDecodedFormField[] = [];
  for (const entry of raw) {
    const f = asRecord(entry);
    if (!f) continue;
    const key = firstString(f.key);
    if (!key) continue;
    const rawType = firstString(f.type);
    if (rawType === 'external') {
      questions.push({
        key,
        fieldType: 'external',
        url: firstString(f.url),
        title: firstString(f.title),
        description: firstString(f.description),
        multiSelect: false,
        options: [],
        required: true,
        custom: false,
      });
      continue;
    }
    const when = parseWhenConditions(f.when);
    const hidden = f.hidden === true;
    const defaultValue = parseFieldDefault(rawType, f.default);
    if (rawType === 'boolean') {
      questions.push({
        key,
        fieldType: 'boolean',
        title: firstString(f.title),
        description: firstString(f.description),
        multiSelect: false,
        options: [
          { value: 'true', label: L('是', 'Yes') },
          { value: 'false', label: L('否', 'No') },
        ],
        required: f.required === true,
        custom: false,
        ...(hidden ? { hidden: true } : {}),
        ...(defaultValue !== undefined ? { defaultValue } : {}),
        ...(when ? { when } : {}),
      });
      continue;
    }
    const fieldType: OpencodeFormFieldType | undefined =
      rawType === 'multiselect' || rawType === 'string' || rawType === 'number' || rawType === 'integer'
        ? rawType
        : undefined;
    const fmt =
      f.format === 'email' || f.format === 'uri' || f.format === 'date' || f.format === 'date-time'
        ? f.format
        : undefined;
    const minLength = nonNegIntOr(f.minLength);
    const maxLength = nonNegIntOr(f.maxLength);
    const pattern = firstString(f.pattern);
    const minimum = finiteNumberOr(f.minimum);
    const maximum = finiteNumberOr(f.maximum);
    const minItems = nonNegIntOr(f.minItems);
    const maxItems = nonNegIntOr(f.maxItems);
    const opts = Array.isArray(f.options) ? f.options : [];
    questions.push({
      key,
      ...(fieldType ? { fieldType } : {}),
      title: firstString(f.title),
      description: firstString(f.description),
      multiSelect: rawType === 'multiselect',
      options: opts
        .map(asRecord)
        .filter((o): o is Json => o !== undefined)
        .map((o) => {
          const value = firstString(o.value);
          return value ? { value, label: firstString(o.label) ?? value, description: firstString(o.description) } : undefined;
        })
        .filter((o): o is { value: string; label: string; description: string | undefined } => !!o),
      required: f.required === true,
      ...(typeof f.custom === 'boolean' ? { custom: f.custom } : {}),
      ...(hidden ? { hidden: true } : {}),
      ...(defaultValue !== undefined ? { defaultValue } : {}),
      ...(when ? { when } : {}),
      ...(minLength !== undefined ? { minLength } : {}),
      ...(maxLength !== undefined ? { maxLength } : {}),
      ...(pattern !== undefined ? { pattern } : {}),
      ...(fmt !== undefined ? { format: fmt } : {}),
      ...(minimum !== undefined ? { minimum } : {}),
      ...(maximum !== undefined ? { maximum } : {}),
      ...(minItems !== undefined ? { minItems } : {}),
      ...(maxItems !== undefined ? { maxItems } : {}),
    });
  }
  return questions;
}

/** 解码 `Form.Info`（标题 / metadata.message / 字段列表）供 SSE 与 HTTP 回查共用。 */
export function parseOpencodeFormInfo(raw: unknown): {
  formTitle?: string;
  formMessage?: string;
  questions: OpencodeDecodedFormField[];
} {
  const form = asRecord(raw);
  const meta = asRecord(form?.metadata);
  return {
    formTitle: firstString(form?.title),
    formMessage: firstString(meta?.message),
    questions: parseOpencodeFormFields(form?.fields),
  };
}

function decodeSyntheticPayload(d: Json): OpencodeDecodedSyntheticPayload {
  const text = String(d.text ?? '');
  const payloadMeta = asRecord(d.metadata);
  const fromSubagentMeta = payloadMeta?.source === 'subagent';
  const m = /<subagent sessionID="([^"]+)"[^>]*state="([^"]+)"/.exec(text);
  const childId = (fromSubagentMeta ? firstString(payloadMeta.childID, payloadMeta.childId) : undefined) ?? m?.[1];
  const state = (fromSubagentMeta ? firstString(payloadMeta.state) : undefined) ?? m?.[2];
  return { text, fromSubagentMeta, childId, state };
}

function decodeModelPair(m: Json | undefined): string | undefined {
  const pid = firstString(m?.providerID);
  const mid = firstString(m?.modelID, m?.id);
  return pid && mid ? `${pid}/${mid}` : undefined;
}

function decodeToolSse(type: OpencodeDecodedToolEvent['kind'], d: Json): OpencodeDecodedToolEvent {
  const callId = String(d.id ?? '');
  const rawName = firstString(d.name);
  switch (type) {
    case 'session.tool.input.started':
      return { kind: 'session.tool.input.started', callId, rawName };
    case 'session.tool.progress': {
      const meta = asRecord(d.metadata) ?? {};
      return {
        kind: 'session.tool.progress',
        callId,
        rawName,
        childSessionId: firstString(meta.sessionID, meta.sessionId),
        description: firstString(meta.description),
        agent: firstString(meta.agent),
      };
    }
    case 'session.tool.called': {
      const input = asRecord(d.input) ?? {};
      const subjectRaw = firstString(input.description, input.command, input.pattern, input.path);
      return {
        kind: 'session.tool.called',
        callId,
        rawName,
        prompt: input.prompt,
        agentType: firstString(input.agent, input.subagent_type),
        description: firstString(input.description),
        background: input.background === true,
        loc: firstString(input.path, input.filePath, input.file),
        subject: subjectRaw && subjectRaw.trim() ? subjectRaw : undefined,
        inputCommand: typeof input.command === 'string' ? input.command : undefined,
        inputText: typeof input.content === 'string' ? input.content : undefined,
        inputMatches: typeof input.matches === 'number' ? input.matches : undefined,
        serializedInput: JSON.stringify(input),
      };
    }
    case 'session.tool.success':
    case 'session.tool.failed': {
      const meta = asRecord(d.metadata) ?? {};
      const childSessionId = firstString(meta.sessionID, meta.sessionId);
      // opencode shell/execute 把非零退出/超时/信号终态仍记在 session.tool.success，失败标志落在结构化 metadata
      const failedByMeta =
        type === 'session.tool.success' &&
        childSessionId === undefined &&
        ((typeof meta.exit === 'number' && Number.isFinite(meta.exit) && meta.exit !== 0) ||
          meta.timeout === true ||
          meta.killed === true ||
          (typeof meta.signal === 'string' && meta.signal.trim().length > 0));
      const failed = type === 'session.tool.failed' || failedByMeta;
      const errObj = asRecord(d.error);
      const rawStatus = String(meta.status ?? (failed ? 'failed' : 'completed'));
      const subagentStatus: ToolCallStatus =
        rawStatus === 'running' || rawStatus === 'in_progress'
          ? 'in_progress'
          : rawStatus === 'failed' || rawStatus === 'error'
            ? 'failed'
            : rawStatus === 'canceled' || rawStatus === 'cancelled'
              ? 'canceled'
              : 'completed';
      return {
        kind: type,
        callId,
        rawName,
        failed,
        sessionID: String(d.sessionID ?? ''),
        output: toolResultText(d),
        errorMessage: errObj?.message == null ? undefined : String(errObj.message),
        todoSnap: !failed && (rawName === TODO_TOOL || !rawName) ? todoSnapshot(meta.todos) : undefined,
        subagentStatus,
        childSessionId,
      };
    }
  }
}

function numberValue(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Opencode v2 SSE 统一入站入口：执行目录分类、Census 计数、ProtocolIssue 产出，
 * 并把 raw SSE 事件对象解码为强类型 `OpencodeDecodedSseEvent`。
 */
export function decodeOpencodeInboundSse(
  evt: { type: string; data?: unknown },
  ctx: OpencodeInboundDecodeContext = {},
): OpencodeInboundDecodeOutcome {
  const sseClass = classifyInboundFrame(OPENCODE_SSE_CATALOG, evt.type, evt, {
    census: ctx.census,
    issueDetail: `sse:${evt.type}`,
    emitSafeIgnoreIssue: ctx.emitSafeIgnoreIssue ?? true,
    ...(ctx.isChild ? { extraHandled: OPENCODE_CHILD_SSE_EXTRA_HANDLED } : {}),
  });

  if (sseClass.status === 'ignored') {
    return {
      result: sseClass.result,
      event: { kind: 'ignored', type: evt.type, reason: sseClass.reason },
    };
  }
  if (sseClass.status === 'unknown') {
    return {
      result: sseClass.result,
      event: { kind: 'unknown', type: evt.type },
    };
  }

  const d = asRecord(evt.data) ?? {};
  let event: OpencodeDecodedSseEvent;

  switch (evt.type) {
    case 'session.execution.succeeded':
      event = { kind: 'session.execution.succeeded' };
      break;
    case 'session.execution.failed': {
      const err = asRecord(d.error) ?? {};
      const resp = asRecord(err.response);
      event = {
        kind: 'session.execution.failed',
        message: String(err.message ?? L('未知引擎错误', 'Unknown engine error')),
        code: firstString(err.type),
        status: normalizeErrorStatus(err.status),
        raw: normalizeErrorRaw(resp?.body),
      };
      break;
    }
    case 'session.execution.interrupted':
      event = { kind: 'session.execution.interrupted', reason: String(d.reason ?? 'user') };
      break;
    case 'session.idle':
      event = { kind: 'session.idle', raw: evt };
      break;
    case 'session.text.delta':
      event = { kind: 'session.text.delta', delta: String(d.delta ?? '') };
      break;
    case 'session.reasoning.delta':
      event = { kind: 'session.reasoning.delta', delta: String(d.delta ?? '') };
      break;
    case 'session.inbox.enqueued': {
      const item = asRecord(d.item);
      const payload = item?.type === 'synthetic' ? asRecord(item.payload) : undefined;
      event = {
        kind: 'session.inbox.enqueued',
        synthetic: payload ? decodeSyntheticPayload(payload) : undefined,
      };
      break;
    }
    case 'session.inbox.delivered':
      event = { kind: 'session.inbox.delivered', inboxId: firstString(d.inboxID) };
      break;
    case 'session.inbox.cancelled':
      event = { kind: 'session.inbox.cancelled', inboxId: firstString(d.inboxID) };
      break;
    case 'session.tool.input.started':
    case 'session.tool.called':
    case 'session.tool.progress':
    case 'session.tool.success':
    case 'session.tool.failed':
      event = { kind: 'tool', event: decodeToolSse(evt.type, d) };
      break;
    case 'session.step.ended':
      event = {
        kind: 'session.step.ended',
        tokens: tokensOf(asRecord(d.tokens) ?? {}),
        cost: num(d.cost),
      };
      break;
    case 'session.usage.updated':
      event = {
        kind: 'session.usage.updated',
        tokens: tokensOf(asRecord(d.tokens) ?? {}),
      };
      break;
    case 'session.compaction.started':
      event = { kind: 'session.compaction.started' };
      break;
    case 'session.compaction.ended':
      event = { kind: 'session.compaction.ended' };
      break;
    case 'session.compaction.failed': {
      const errObj = asRecord(d.error);
      event = { kind: 'session.compaction.failed', errorMessage: String(errObj?.message ?? '') };
      break;
    }
    case 'permission.asked': {
      const resources = Array.isArray(d.resources) ? (d.resources as unknown[]).map((r) => String(r)) : [];
      event = {
        kind: 'permission.asked',
        permission: {
          id: String(d.id ?? ''),
          title: String(d.action ?? L('权限请求', 'Permission request')),
          body: resources.length ? resources.join('\n') : undefined,
        },
      };
      break;
    }
    case 'form.created': {
      const form = asRecord(d.form) ?? d;
      const info = parseOpencodeFormInfo(form);
      event = {
        kind: 'form',
        event: {
          kind: 'form.created',
          formId: String(form.id ?? ''),
          ...(info.formTitle ? { formTitle: info.formTitle } : {}),
          ...(info.formMessage ? { formMessage: info.formMessage } : {}),
          questions: info.questions,
          rawForAudit: form,
        },
      };
      break;
    }
    case 'form.replied':
      event = {
        kind: 'form',
        event: {
          kind: 'form.replied',
          formId: String(d.id ?? ''),
          answer: asRecord(d.answer) ?? {},
        },
      };
      break;
    case 'form.cancelled':
      event = {
        kind: 'form',
        event: { kind: 'form.cancelled', formId: String(d.id ?? '') },
      };
      break;
    case 'session.moved': {
      const loc = asRecord(d.location);
      event = { kind: 'session.moved', directory: firstString(loc?.directory) };
      break;
    }
    case 'session.created':
      event = {
        kind: 'session.created',
        sessionId: String(d.sessionID ?? ''),
        parentId: String(d.parentID ?? ''),
        agent: firstString(d.agent),
        model: decodeModelPair(asRecord(d.model)),
      };
      break;
    case 'session.synthetic':
      event = { kind: 'session.synthetic', synthetic: decodeSyntheticPayload(d) };
      break;
    case 'session.retry.scheduled': {
      const at = numberValue(d.at);
      const err = asRecord(d.error);
      event = {
        kind: 'session.retry.scheduled',
        attempt: Math.max(1, Math.trunc(numberValue(d.attempt) ?? 1)),
        nextAt: at !== undefined && at > 0 ? at : undefined,
        message: String(err?.message ?? ''),
        assistantMessageId: firstString(d.assistantMessageID),
      };
      break;
    }
    case 'session.execution.started':
      event = { kind: 'session.execution.started' };
      break;
    case 'session.step.started':
      event = { kind: 'session.step.started', assistantMessageId: firstString(d.assistantMessageID) };
      break;
    case 'session.model.selected':
      event = { kind: 'session.model.selected', model: decodeModelPair(asRecord(d.model)) };
      break;
    default:
      event = { kind: 'unknown', type: evt.type };
      break;
  }

  return { result: sseClass.result, event };
}


/** 根据已解析的工具名与已解码参数生成开卡 `content`（避免 `session.tool.called` 省略 `name` 时丢失字段）。 */
export function calledToolContent(
  tool: string,
  evt: Pick<
    Extract<OpencodeDecodedToolEvent, { kind: 'session.tool.called' }>,
    'inputCommand' | 'inputText' | 'inputMatches'
  >,
): ToolCallContent | undefined {
  const c: ToolCallContent = {};
  if (evt.inputCommand !== undefined) c.text = evt.inputCommand;
  else if (evt.inputText !== undefined && /write/i.test(tool)) c.text = evt.inputText;
  if (evt.inputMatches !== undefined) c.matches = evt.inputMatches;
  return Object.keys(c).length ? c : undefined;
}
export { mapToolKind, SUBAGENT_TOOL, buildToolContent, type PlanEntry };
