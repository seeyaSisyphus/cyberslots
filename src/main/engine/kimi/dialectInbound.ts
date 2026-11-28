/**
 * kimi/dialectInbound — Kimi KAP 事件流统一首步分类 + 普查计数 + 纯无状态解码。
 *
 * 将原始 KAP 事件对象 (`type`, `p: Json`) 一次性转为强类型 `KapDecodedEvent`，
 * 使 `KapEventStream` 与 `KapWsClient` 不再绕过方言目录或直接拆解未经解码的 wire 载荷。
 */

import type { GoalInfo, ToolCallStatus } from '@shared/types';
import { asRecord } from '@shared/jsonNarrow';
import { classifyInboundFrame, type DialectCensusTracker, type WireDecodeResult } from '../ir';
import { KAP_EVENT_CATALOG, KAP_GLOBAL_EVENT_CATALOG, KAP_WS_ENVELOPE_CATALOG } from './dialect';
import { mapGoalInfo, mapKapPerm, stringifyOutputFull } from './kapCommon';
import type { KapToolView } from './kapToolView';

type Json = Record<string, unknown>;

function parseOptionalEngineTurnId(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function parseFiniteLocalTurn(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

export interface KapDecodedUsageBuckets {
  readonly inputOther: number;
  readonly inputCacheRead: number;
  readonly inputCacheCreation: number;
  readonly output: number;
}

export type KapDecodedEvent =
  | { readonly kind: 'turn.retry'; readonly raw: Json }
  | { readonly kind: 'permission.resolved'; readonly raw: Json }
  | { readonly kind: 'background.task.started' | 'background.task.terminated'; readonly raw: Json }
  | { readonly kind: 'subagent.lifecycle'; readonly type: string; readonly raw: Json }
  | {
      readonly kind: 'turn.started';
      readonly agentId?: string;
      readonly engineTurnId: number;
      readonly optionalEngineTurnId?: number;
      readonly enginePromptId?: string;
      readonly localTurn?: number;
      readonly rawEngineTurnId?: number;
    }
  | {
      readonly kind: 'turn.ended';
      readonly agentId?: string;
      readonly engineTurnId: number;
      readonly localTurn?: number;
      readonly reason: string;
      readonly durationMs?: number;
      readonly quotaExhausted?: boolean;
    }
  | { readonly kind: 'assistant.delta' | 'thinking.delta'; readonly agentId?: string; readonly raw: Json }
  | {
      readonly kind: 'tool.call.started';
      readonly agentId?: string;
      readonly toolCallId: string;
      readonly toolName?: string;
      readonly description?: string;
      readonly display?: Json;
      readonly displayKind?: string;
      readonly displayAgentName?: string;
      readonly args: unknown;
    }
  | { readonly kind: 'tool.progress'; readonly agentId?: string; readonly raw: Json }
  | {
      readonly kind: 'tool.result';
      readonly agentId?: string;
      readonly toolCallId: string;
      readonly isError: boolean;
      readonly output: unknown;
      readonly outputText: string;
    }
  | {
      readonly kind: 'turn.step.completed';
      readonly agentId?: string;
      readonly calls: number;
      readonly rawCalls: unknown;
      readonly usage?: KapDecodedUsageBuckets;
      readonly rawUsage?: Json;
    }
  | {
      readonly kind: 'prompt.steered' | 'turn.steer';
      readonly agentId?: string;
      readonly promptIds?: readonly string[];
      readonly messageId?: string;
      readonly turnId?: number;
    }
  | {
      readonly kind: 'agent.status.updated';
      readonly agentId?: string;
      readonly contextTokens: unknown;
      readonly maxContextTokens: unknown;
      readonly model: string;
      readonly perm?: ReturnType<typeof mapKapPerm>;
      readonly plan?: boolean;
      readonly swarmMode?: boolean;
      readonly towerMode?: boolean;
      readonly awaitingApproval: boolean;
    }
  | { readonly kind: 'event.session.work_changed'; readonly agentId?: string; readonly hasPendingInteraction: boolean }
  | { readonly kind: 'goal.updated'; readonly agentId?: string; readonly goal: GoalInfo | null }
  | { readonly kind: 'prompt.completed' | 'prompt.aborted'; readonly agentId?: string; readonly promptId: string; readonly reason: string }
  | { readonly kind: 'compaction.started'; readonly agentId?: string }
  | { readonly kind: 'compaction.completed'; readonly agentId?: string; readonly tokensBefore: number; readonly tokensAfter: number }
  | { readonly kind: 'compaction.blocked' | 'compaction.cancelled'; readonly agentId?: string; readonly fromReset: boolean }
  | { readonly kind: 'error'; readonly agentId?: string; readonly raw: Json }
  | { readonly kind: 'ignored' | 'unknown'; readonly agentId?: string; readonly type: string };

export interface KapInboundDecodeOutcome {
  readonly result: WireDecodeResult;
  readonly event: KapDecodedEvent;
  readonly agentId?: string;
  readonly rawEngineTurnId?: number;
  readonly rawPayload: Json;
}

const SUBAGENT_LIFECYCLE_SET = new Set([
  'subagent.spawned',
  'subagent.started',
  'subagent.suspended',
  'subagent.completed',
  'subagent.failed',
  'subagent.cancelled',
  'subagent.model.updated',
]);

const TURN_ACTIVITY_SET = new Set([
  'turn.step.started',
  'turn.step.completed',
  'tool.call.started',
  'tool.result',
  'tool.progress',
  'assistant.delta',
  'thinking.delta',
]);

export function decodeKapInboundEvent(
  type: string,
  p: Json,
  ctx: { census?: DialectCensusTracker; emitSafeIgnoreIssue?: boolean } = {},
): KapInboundDecodeOutcome {
  const cls = classifyInboundFrame(KAP_EVENT_CATALOG, type, p, {
    census: ctx.census,
    emitSafeIgnoreIssue: ctx.emitSafeIgnoreIssue,
    issueDetail: `kap:${type}`,
  });
  const agentId = p.agentId == null ? undefined : String(p.agentId);
  const rawEngineTurnId =
    TURN_ACTIVITY_SET.has(type) && p.turnId != null ? Number(p.turnId) : undefined;

  let event: KapDecodedEvent;
  if (type === 'turn.retry' || type === 'permission.resolved') {
    event = { kind: type, raw: p };
  } else if (type === 'background.task.started' || type === 'background.task.terminated') {
    event = { kind: type, raw: p };
  } else if (SUBAGENT_LIFECYCLE_SET.has(type)) {
    event = { kind: 'subagent.lifecycle', type, raw: p };
  } else {
    switch (type) {
      case 'turn.started':
        event = {
          kind: 'turn.started',
          agentId,
          engineTurnId: Number(p.turnId ?? -1),
          optionalEngineTurnId: parseOptionalEngineTurnId(p.turnId),
          enginePromptId: p.promptId == null ? undefined : String(p.promptId),
          localTurn: parseFiniteLocalTurn(p.localTurn),
          rawEngineTurnId,
        };
        break;
      case 'turn.ended':
        event = {
          kind: 'turn.ended',
          agentId,
          engineTurnId: Number(p.turnId ?? -2),
          localTurn: parseFiniteLocalTurn(p.localTurn),
          reason: String(p.reason ?? 'completed'),
          durationMs: p.durationMs == null ? undefined : Number(p.durationMs),
          ...(p.quotaExhausted === true ? { quotaExhausted: true } : {}),
        };
        break;
      case 'assistant.delta':
      case 'thinking.delta':
        event = { kind: type, agentId, raw: p };
        break;
      case 'tool.call.started': {
        const display = asRecord(p.display);
        event = {
          kind: 'tool.call.started',
          agentId,
          toolCallId: String(p.toolCallId ?? ''),
          toolName: p.name == null ? undefined : String(p.name),
          description: p.description == null ? undefined : String(p.description),
          display,
          displayKind: typeof display?.kind === 'string' ? display.kind : undefined,
          displayAgentName: display?.agent_name == null ? undefined : String(display.agent_name).trim(),
          args: p.args,
        };
        break;
      }
      case 'tool.progress':
        event = { kind: 'tool.progress', agentId, raw: p };
        break;
      case 'tool.result':
        event = {
          kind: 'tool.result',
          agentId,
          toolCallId: String(p.toolCallId ?? ''),
          isError: p.isError === true,
          output: p.output,
          outputText: stringifyOutputFull(p.output) ?? '',
        };
        break;
      case 'turn.step.completed': {
        const u = asRecord(p.usage);
        event = {
          kind: 'turn.step.completed',
          agentId,
          calls: Number(p.calls ?? 1),
          rawCalls: p.calls,
          rawUsage: u,
          usage: u
            ? {
                inputOther: Number(u.inputOther ?? 0),
                inputCacheRead: Number(u.inputCacheRead ?? 0),
                inputCacheCreation: Number(u.inputCacheCreation ?? 0),
                output: Number(u.output ?? 0),
              }
            : undefined,
        };
        break;
      }
      case 'prompt.steered':
      case 'turn.steer': {
        const rawPromptIds = p.promptIds ?? p.prompt_ids;
        const promptIds = Array.isArray(rawPromptIds)
          ? rawPromptIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
          : undefined;
        const rawTurnId = Number(p.turnId ?? p.turn_id);
        const messageId = p.messageId ?? p.message_id;
        event = {
          kind: type,
          agentId,
          ...(promptIds === undefined ? {} : { promptIds }),
          ...(typeof messageId === 'string' && messageId.length > 0 ? { messageId } : {}),
          ...(Number.isFinite(rawTurnId) ? { turnId: rawTurnId } : {}),
        };
        break;
      }
      case 'agent.status.updated': {
        const phase = asRecord(p.phase);
        event = {
          kind: 'agent.status.updated',
          agentId,
          contextTokens: p.contextTokens,
          maxContextTokens: p.maxContextTokens,
          model: p.model == null ? '' : String(p.model),
          perm: p.permission != null ? mapKapPerm(String(p.permission)) : undefined,
          plan: p.planMode != null ? p.planMode === true : undefined,
          swarmMode: p.swarmMode != null ? p.swarmMode === true : undefined,
          towerMode: p.towerMode != null ? p.towerMode === true : undefined,
          awaitingApproval: phase?.kind === 'awaiting_approval',
        };
        break;
      }
      case 'event.session.work_changed':
        event = {
          kind: 'event.session.work_changed',
          agentId,
          hasPendingInteraction: String(p.pending_interaction ?? 'none') !== 'none',
        };
        break;
      case 'goal.updated': {
        const snap = asRecord(p.snapshot);
        event = {
          kind: 'goal.updated',
          agentId,
          goal: snap ? mapGoalInfo(snap) : null,
        };
        break;
      }
      case 'prompt.completed':
      case 'prompt.aborted':
        event = {
          kind: type,
          agentId,
          promptId: p.promptId == null ? '' : String(p.promptId),
          reason: type === 'prompt.aborted' ? 'aborted' : String(p.reason ?? 'completed'),
        };
        break;
      case 'compaction.started':
        event = { kind: 'compaction.started', agentId };
        break;
      case 'compaction.completed': {
        const r = asRecord(p.result) ?? {};
        event = {
          kind: 'compaction.completed',
          agentId,
          tokensBefore: Number(r.tokensBefore ?? 0),
          tokensAfter: Number(r.tokensAfter ?? 0),
        };
        break;
      }
      case 'compaction.blocked':
      case 'compaction.cancelled':
        event = { kind: type, agentId, fromReset: p.cause === 'transcript-reset' };
        break;
      case 'error':
        event = { kind: 'error', agentId, raw: p };
        break;
      default:
        event = {
          kind: cls.status === 'ignored' ? 'ignored' : 'unknown',
          agentId,
          type,
        };
        break;
    }
  }

  return { result: cls.result, event, agentId, rawEngineTurnId, rawPayload: p };
}

export function classifyKapWsFrame(
  type: string,
  raw: Json,
  scope: 'ws' | 'global',
  census?: DialectCensusTracker,
): WireDecodeResult {
  const catalog = scope === 'global' ? KAP_GLOBAL_EVENT_CATALOG : KAP_WS_ENVELOPE_CATALOG;
  const cls = classifyInboundFrame(catalog, type, raw, { census });
  return cls.result;
}

export type { KapToolView, ToolCallStatus };
