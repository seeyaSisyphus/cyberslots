/**
 * opencodeWireDecoder —— opencode v2 (HTTP + SSE/WS) 协议纯无状态解码器。
 *
 * 设计约束（Stage 3）：
 *  · 纯函数模块：零 class、零 async/await、零 IO / logger / Registry / Controller 依赖；
 *  · 所有 `tool.upsert` 帧显式声明 `mode: 'patch' | 'snapshot'`（开卡/增量更新 `'patch'`，
 *    终态 `'completed' | 'failed' | 'canceled'` 一律 `'snapshot'`）；
 *  · 直接复用于 `OpencodeAdapter`、`OpencodeToolEvents`、`OpencodeCompactionUsage`、
 *    `OpencodeSubagents` 与 `opencodeWireDecoder.test.ts`。
 */

import type {
  PermissionMode,
  ToolCallContent,
  ToolCallStatus,
} from '@shared/types';
import {
  classifyInboundFrame,
  decodeResult,
  mergeDecodeResults,
  type CanonicalFrame,
  type CanonicalToolUpsertFrame,
  type PureWireDecoder,
  type ToolCardFrameMode,
  type WireDecodeResult,
} from '../ir';
import { normalizeErrorRaw, normalizeErrorStatus } from '@shared/errorDetail';
import { buildToolContent, syntheticCardId, type ToolCardFrame } from '../toolCard';
import { OPENCODE_SSE_CATALOG } from './dialect';
import { firstString, mapToolKind, tokensOf, toolInputContent, toolResultText } from './opencodeFrames';

type Json = Record<string, unknown>;

export interface OpencodeWireDecodeContext {
  turnId?: number;
  contextWindow?: number;
  toolTitles?: ReadonlyMap<string, string>;
  toolNames?: ReadonlyMap<string, string>;
  compactionCardId?: string;
  emitSafeIgnoreIssue?: boolean;
}

const OPENCODE_AVAILABLE_MODES: readonly PermissionMode[] = ['default', 'auto', 'yolo'];

function isTerminalToolStatus(status: ToolCallStatus | undefined): boolean {
  return status === 'completed' || status === 'failed' || status === 'canceled';
}

function asRecord(value: unknown): Json | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : undefined;
}

/** 将 `ToolCardFrame` 转为显式带 `mode` 的 `CanonicalToolUpsertFrame`。 */
export function decodeOpencodeToolUpsertFrame(
  frame: ToolCardFrame,
  mode?: ToolCardFrameMode,
): CanonicalToolUpsertFrame {
  const resolvedMode = mode ?? (isTerminalToolStatus(frame.status) ? 'snapshot' : 'patch');
  const { locations, ...rest } = frame;
  return {
    kind: 'tool.upsert',
    mode: resolvedMode,
    ...rest,
    ...(locations === undefined ? {} : { locations: [...locations] }),
  };
}

export function decodeOpencodeModesFrame(
  current: PermissionMode,
  planMode: boolean,
): CanonicalFrame {
  return {
    kind: 'modes.update',
    current,
    available: [...OPENCODE_AVAILABLE_MODES],
    planMode,
  };
}

export function decodeOpencodeModelsFrame(
  current: string,
  available: readonly string[],
): CanonicalFrame {
  return {
    kind: 'models.update',
    current,
    available: [...available],
  };
}

export function decodeOpencodePermissionFrame(
  d: Json,
  requestId: string,
  turnId: number,
  options: ReturnType<typeof defaultPermissionOptions>,
): CanonicalFrame {
  const resources = Array.isArray(d.resources) ? (d.resources as unknown[]).map((r) => String(r)) : [];
  return {
    kind: 'permission.request',
    turnId,
    requestId,
    isQuestion: false,
    title: String(d.action ?? 'Permission request'),
    ...(resources.length > 0 ? { body: resources.join('\n') } : {}),
    options,
  };
}

function defaultPermissionOptions() {
  return [
    { optionId: 'once', name: 'Allow once', kind: 'allow_once' as const },
    { optionId: 'always', name: 'Always allow in this session', kind: 'allow_always' as const },
    { optionId: 'reject', name: 'Reject', kind: 'reject_once' as const },
  ];
}

/**
 * 纯无状态解码单条 opencode v2 SSE/WS 事件对象（`{ type, data }`）为 `CanonicalFrame[]`。
 * 对纯传输元信息帧 / 需要跨帧状态的表单流返回空数组。
 */
export function decodeOpencodeWireFrame(
  frame: Json,
  ctx: OpencodeWireDecodeContext = {},
): CanonicalFrame[] {
  const type = typeof frame.type === 'string' ? frame.type : '';
  if (!type) return [];
  const d = asRecord(frame.data) ?? {};
  const turnId = ctx.turnId ?? 1;
  const contextWindow = ctx.contextWindow ?? 0;

  switch (type) {
    case 'session.execution.started':
      return [
        { kind: 'turn.started', turnId },
        { kind: 'session.status', status: 'running' },
      ];

    case 'session.execution.succeeded':
      return [
        { kind: 'turn.ended', turnId, stopReason: 'end_turn' },
        { kind: 'session.status', status: 'idle' },
      ];

    case 'session.execution.interrupted': {
      const reason = String(d.reason ?? 'user');
      return [
        { kind: 'turn.ended', turnId, stopReason: reason === 'user' ? 'cancelled' : 'error' },
        { kind: 'session.status', status: 'idle' },
      ];
    }

    case 'session.execution.failed': {
      const err = asRecord(d.error) ?? {};
      const resp = asRecord(err.response);
      const raw = normalizeErrorRaw(resp?.body);
      const status = normalizeErrorStatus(err.status);
      const code = firstString(err.type);
      return [
        {
          kind: 'error',
          turnId,
          source: 'provider',
          message: String(err.message ?? 'Unknown engine error'),
          ...(code !== undefined ? { code } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(raw !== undefined ? { raw } : {}),
        },
        { kind: 'turn.ended', turnId, stopReason: 'error' },
        { kind: 'session.status', status: 'idle' },
      ];
    }

    case 'session.text.delta': {
      const text = typeof d.delta === 'string' ? d.delta : '';
      return text ? [{ kind: 'text.delta', turnId, text }] : [];
    }

    case 'session.reasoning.delta': {
      const text = typeof d.delta === 'string' ? d.delta : '';
      return text ? [{ kind: 'thinking.delta', turnId, text }] : [];
    }

    case 'session.usage.updated': {
      const tokens = asRecord(d.tokens);
      if (!tokens) return [];
      const b = tokensOf(tokens);
      const used = b.input + b.output + b.reasoning + b.cacheRead + b.cacheWrite;
      const costUsd = typeof d.cost === 'number' && Number.isFinite(d.cost) ? d.cost : undefined;
      return [
        {
          kind: 'usage.update',
          used,
          size: contextWindow,
          ...(costUsd !== undefined ? { costUsd } : {}),
        },
      ];
    }

    case 'session.step.ended': {
      const tokens = asRecord(d.tokens);
      if (!tokens) return [];
      const b = tokensOf(tokens);
      const used = b.input + b.output + b.reasoning + b.cacheRead + b.cacheWrite;
      return [{ kind: 'usage.update', used, size: contextWindow }];
    }

    case 'session.renamed': {
      const title = firstString(d.title);
      return title ? [{ kind: 'session.meta', patch: { title } }] : [];
    }

    case 'session.moved': {
      const loc = asRecord(d.location);
      const dir = firstString(loc?.directory);
      return dir ? [{ kind: 'session.meta', patch: { cwd: dir, engineSessionCwd: dir } }] : [];
    }

    case 'session.tool.input.started': {
      const callId = typeof d.id === 'string' ? d.id : String(d.id ?? '');
      const name = firstString(d.name, ctx.toolNames?.get(callId));
      if (!callId || !name || name === 'todowrite') return [];
      return [
        decodeOpencodeToolUpsertFrame(
          {
            turnId,
            toolCallId: callId,
            title: ctx.toolTitles?.get(callId) ?? name,
            toolKind: mapToolKind(name),
            toolName: name,
            status: 'in_progress',
          },
          'patch',
        ),
      ];
    }

    case 'session.tool.called': {
      const callId = typeof d.id === 'string' ? d.id : String(d.id ?? '');
      const name = firstString(d.name, ctx.toolNames?.get(callId));
      if (!callId || !name || name === 'todowrite') return [];
      const input = asRecord(d.input) ?? {};
      const content = toolInputContent(name, input);
      const loc = firstString(input.path, input.filePath, input.file);
      const subjectRaw = firstString(input.description, input.command, input.pattern, input.path);
      const subject = subjectRaw && subjectRaw.trim() ? subjectRaw : name;
      return [
        decodeOpencodeToolUpsertFrame(
          {
            turnId,
            toolCallId: callId,
            title: subject,
            toolKind: mapToolKind(name),
            toolName: name,
            status: 'in_progress',
            ...(content !== undefined ? { content } : {}),
            ...(loc !== undefined ? { locations: [loc] } : {}),
          },
          'patch',
        ),
      ];
    }

    case 'session.tool.success':
    case 'session.tool.failed': {
      const failed = type === 'session.tool.failed';
      const callId = typeof d.id === 'string' ? d.id : String(d.id ?? '');
      const name = firstString(d.name, ctx.toolNames?.get(callId));
      if (!callId || !name || name === 'todowrite') return [];
      const output = toolResultText(d);
      const errObj = asRecord(d.error);
      const content: ToolCallContent | undefined = buildToolContent({
        text: failed ? String(errObj?.message ?? output) : output,
      });
      return [
        decodeOpencodeToolUpsertFrame(
          {
            turnId,
            toolCallId: callId,
            toolName: name,
            toolKind: mapToolKind(name),
            title: ctx.toolTitles?.get(callId) ?? name,
            status: failed ? 'failed' : 'completed',
            ...(content !== undefined ? { content } : {}),
          },
          'snapshot',
        ),
      ];
    }

    case 'session.compaction.started':
      return [
        decodeOpencodeToolUpsertFrame(
          {
            turnId,
            toolCallId: ctx.compactionCardId || syntheticCardId('compact'),
            title: 'Compacting context',
            toolKind: 'compact',
            status: 'in_progress',
          },
          'patch',
        ),
      ];

    case 'session.compaction.ended':
    case 'session.compaction.failed': {
      const ok = type === 'session.compaction.ended';
      const errObj = asRecord(d.error);
      const content = buildToolContent({
        text: ok ? 'Context compacted' : `Compaction failed: ${String(errObj?.message ?? '')}`,
      });
      return [
        decodeOpencodeToolUpsertFrame(
          {
            turnId,
            toolCallId: ctx.compactionCardId || syntheticCardId('compact'),
            title: ok ? 'Context compacted' : 'Compaction failed',
            toolKind: 'compact',
            status: ok ? 'completed' : 'failed',
            ...(content !== undefined ? { content } : {}),
          },
          'snapshot',
        ),
      ];
    }

    case 'permission.asked': {
      const requestId = firstString(d.id);
      if (!requestId) return [];
      return [decodeOpencodePermissionFrame(d, requestId, turnId, defaultPermissionOptions())];
    }

    default:
      return [];
  }
}

/** 解码 `wire.jsonl` 记录行（支持 `{ channel: 'ws', payload: { type, data } }` 与裸 SSE 帧）。 */
export function decodeOpencodeWireRecord(
  record: unknown,
  ctx: OpencodeWireDecodeContext = {},
): CanonicalFrame[] {
  const obj = asRecord(record);
  if (!obj) return [];
  if (obj.channel === 'ws') {
    const payload = asRecord(obj.payload);
    return payload ? decodeOpencodeWireFrame(payload, ctx) : [];
  }
  if (typeof obj.type === 'string') {
    return decodeOpencodeWireFrame(obj, ctx);
  }
  return [];
}

function decodeSingleOpencodeRecordResult(
  record: unknown,
  ctx: OpencodeWireDecodeContext = {},
): WireDecodeResult {
  const obj = asRecord(record);
  if (!obj) {
    return decodeResult([], [
      { kind: 'parse-fail', engine: 'opencode', detail: 'invalid-opencode-wire-record', raw: record, severity: 'error' },
    ]);
  }
  let payload = obj;
  if (obj.channel !== undefined) {
    if (obj.channel !== 'ws') return decodeResult([]);
    if (obj.direction !== undefined && obj.direction !== 'in') return decodeResult([]);
    const inner = asRecord(obj.payload);
    if (!inner) {
      return decodeResult([], [
        { kind: 'parse-fail', engine: 'opencode', detail: 'invalid-opencode-wire-record', raw: record, severity: 'error' },
      ]);
    }
    payload = inner;
  }
  if (typeof payload.type !== 'string') {
    return decodeResult([], [
      { kind: 'parse-fail', engine: 'opencode', detail: 'opencode-record:missing-type', raw: record, severity: 'error' },
    ]);
  }
  const sseClass = classifyInboundFrame(OPENCODE_SSE_CATALOG, payload.type, payload, {
    emitSafeIgnoreIssue: ctx.emitSafeIgnoreIssue ?? true,
    issueDetail: `sse:${payload.type}`,
  });
  return decodeResult(decodeOpencodeWireFrame(payload, ctx), sseClass.result.issues);
}

/** `PureWireDecoder` 契约入口：将单条或批量 SSE/WS 录制记录解码为 `{ intents, issues }`。 */
export const decodeOpencodeWireResult: PureWireDecoder<unknown, OpencodeWireDecodeContext> = (
  raw,
  ctx = {},
): WireDecodeResult => {
  if (Array.isArray(raw)) {
    return mergeDecodeResults(...raw.map((record) => decodeSingleOpencodeRecordResult(record, ctx)));
  }
  return decodeSingleOpencodeRecordResult(raw, ctx);
};

export {
  decodeOpencodeInboundSse,
  parseOpencodeFormFields,
  type OpencodeDecodedFormEvent,
  type OpencodeDecodedFormField,
  type OpencodeDecodedPermissionAsked,
  type OpencodeDecodedSseEvent,
  type OpencodeDecodedSyntheticPayload,
  type OpencodeDecodedToolEvent,
  type OpencodeInboundDecodeContext,
  type OpencodeInboundDecodeOutcome,
  type OpencodeTokenBucket,
} from './dialectInbound';
