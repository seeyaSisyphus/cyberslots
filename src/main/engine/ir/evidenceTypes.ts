import type { PermissionOptionView, SubagentTranscriptEntry, TurnOrigin, UsageInfo } from '@shared/types';
import type { RawTokenBuckets, UsageBreakdown } from './usageKernel';

/**
 * Evidence IR — 适配器向共享语义内核提交的「引擎观察到的事实」。
 *
 * 硬规则 R2：适配器只提交 Evidence（发生了什么信号），由共享语义内核推导出
 * 结论级 EngineEvent；时钟统一通过 `atMs` 注入，保证性质测试与影子对比可重放。
 */

export interface EvidenceQuestionItem {
  readonly id?: string;
  readonly header?: string;
  readonly question: string;
  readonly multiSelect?: boolean;
  readonly options: ReadonlyArray<{ readonly id: string; readonly label: string; readonly description?: string }>;
}

export type BackgroundEvidence = {
  readonly kind: 'bg.evidence';
  readonly action:
    | 'dispatched'
    | 'completed'
    | 'failed'
    | 'canceled'
    | 'revoked'
    | 'continuation-claimed'
    | 'epoch-reset'
    | 'ttl-sweep'
    | 'snapshot-sync';
  readonly key?: string;
  readonly taskKind?: string;
  readonly title?: string;
  readonly exitCode?: number;
  readonly error?: string;
  readonly expectContinuation?: boolean;
  readonly underflowPolicy?: 'compensate' | 'ignore';
  readonly atMs?: number;
};

export type TurnSignalEvidence = {
  readonly kind: 'turn.signal';
  readonly phase:
    | 'prompt-dispatched'
    | 'stream-started'
    | 'activity'
    | 'turn-finished'
    | 'spontaneous-started'
    | 'cancel-requested'
    | 'watchdog-fired'
    | 'watchdog-killed'
    | 'account-recovered'
    | 'disposed';
  readonly turnId?: number;
  readonly origin?: TurnOrigin;
  readonly stopReason?: string;
  readonly errorMessage?: string;
  readonly durationMs?: number;
  readonly apiDurationMs?: number;
  readonly outputDurationMs?: number;
  readonly subagentDurationMs?: number;
  readonly hasOpenTools?: boolean;
  readonly usage?: UsageInfo;
  readonly resolvedModel?: string;
  readonly quotaExhausted?: boolean;
  readonly userStopped?: boolean;
  readonly atMs?: number;
};

export type GenTiming =
  | { readonly genMs: number }
  | { readonly untimed: 'engine-no-signal' | 'lost' | 'n/a' };

export interface SubagentBatchSample {
  readonly breakdown?: UsageBreakdown;
  readonly raw?: RawTokenBuckets;
  readonly calls?: number;
  readonly callsEstimated?: boolean;
  readonly model?: string;
}

type MainBillingUsageSample<L extends 'main-step' | 'main-cumulative' | 'background-pool'> = {
  readonly kind: 'usage.sample';
  readonly lane: L;
  readonly timing: GenTiming;
  readonly raw?: RawTokenBuckets;
  readonly breakdown?: UsageBreakdown;
  readonly used?: number;
  readonly size?: number;
  readonly costUsd?: number;
  readonly calls?: number;
  readonly model?: string;
  readonly origin?: 'model-switch' | 'resume-seed' | 'compaction';
  readonly turnId?: number;
  readonly atMs?: number;
};

export type UsageSampleEvidence =
  | MainBillingUsageSample<'main-step'>
  | MainBillingUsageSample<'main-cumulative'>
  | MainBillingUsageSample<'background-pool'>
  | {
      readonly kind: 'usage.sample';
      readonly lane: 'subagent';
      readonly timing: GenTiming;
      readonly raw?: RawTokenBuckets;
      readonly breakdown?: UsageBreakdown;
      readonly samples?: readonly SubagentBatchSample[];
      readonly calls?: number;
      readonly model?: string;
      readonly turnId?: number;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'usage.sample';
      readonly lane: 'context-pressure';
      readonly used?: number;
      readonly size?: number;
      readonly costUsd?: number;
      readonly origin?: 'model-switch' | 'resume-seed' | 'compaction';
      readonly turnId?: number;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'usage.sample';
      readonly lane: 'approx-chars';
      readonly chars?: number;
      readonly dedupToolCalls?: number;
      readonly turnId?: number;
      readonly atMs?: number;
    };

export type CompactionSignalEvidence = {
  readonly kind: 'compaction.signal';
  readonly phase: 'requested' | 'started' | 'completed' | 'failed' | 'canceled' | 'noop';
  readonly compactionId?: string;
  readonly isAuto?: boolean;
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
  readonly contextMax?: number;
  readonly reason?: string;
  readonly turnId?: number;
  readonly atMs?: number;
};

export type RetrySignalEvidence = {
  readonly kind: 'retry.signal';
  readonly phase: 'scheduled' | 'attempt-started' | 'recovered' | 'exhausted' | 'cancelled';
  readonly retryId?: string;
  readonly attempt?: number;
  readonly maxAttempts?: number;
  readonly delayMs?: number;
  readonly nextAt?: number;
  readonly message?: string;
  readonly source?: 'client' | 'engine' | 'provider';
  readonly retryable?: boolean;
  readonly turnId?: number;
  readonly atMs?: number;
};

export type QuestionSignalEvidence = {
  readonly kind: 'question.signal';
  readonly phase: 'requested' | 'answered' | 'step-back' | 'skipped' | 'cancelled' | 'engine-settled';
  readonly flowId?: string;
  readonly requestId?: string;
  readonly turnId?: number;
  readonly questions?: readonly EvidenceQuestionItem[];
  readonly options?: readonly PermissionOptionView[];
  readonly optionId?: string | string[];
  readonly note?: string;
  readonly atMs?: number;
};

export type SubagentSignalEvidence = {
  readonly kind: 'subagent.signal';
  readonly phase: 'opened' | 'meta' | 'progress' | 'settled' | 'cancelled';
  readonly toolCallId: string;
  readonly turnId?: number;
  readonly subagentId?: string;
  readonly title?: string;
  readonly toolName?: string;
  readonly agentType?: string;
  readonly model?: string;
  readonly modelsUsed?: readonly string[];
  readonly taskPrompt?: string;
  readonly summary?: string;
  readonly status?: 'in_progress' | 'completed' | 'failed' | 'canceled';
  readonly transcript?: readonly SubagentTranscriptEntry[];
  readonly stats?: { totalTokens?: number; totalDurationMs?: number; totalToolUseCount?: number };
  readonly isBackground?: boolean;
  readonly atMs?: number;
};

export type EvidenceFrame =
  | BackgroundEvidence
  | TurnSignalEvidence
  | UsageSampleEvidence
  | CompactionSignalEvidence
  | RetrySignalEvidence
  | QuestionSignalEvidence
  | SubagentSignalEvidence;

export type EvidenceKind = EvidenceFrame['kind'];

export const EVIDENCE_FRAME_KINDS: readonly EvidenceKind[] = [
  'bg.evidence',
  'turn.signal',
  'usage.sample',
  'compaction.signal',
  'retry.signal',
  'question.signal',
  'subagent.signal',
] as const;

export const EVIDENCE_FRAME_KIND_SET: ReadonlySet<string> = new Set<string>(EVIDENCE_FRAME_KINDS);

export type EvidenceValidationResult = { readonly ok: true } | { readonly ok: false; readonly errors: readonly string[] };

const BILLING_USAGE_LANES = new Set(['main-step', 'main-cumulative', 'subagent', 'background-pool']);
const NON_BILLING_USAGE_LANES = new Set(['context-pressure', 'approx-chars']);
const UNTIMED_REASONS = new Set(['engine-no-signal', 'lost', 'n/a']);

function isValidGenTiming(value: unknown): value is GenTiming {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  const hasGen = 'genMs' in rec && rec.genMs !== undefined;
  const hasUntimed = 'untimed' in rec && rec.untimed !== undefined;
  if (hasGen === hasUntimed) return false;
  if (hasGen) {
    return typeof rec.genMs === 'number' && Number.isFinite(rec.genMs) && rec.genMs >= 0;
  }
  return typeof rec.untimed === 'string' && UNTIMED_REASONS.has(rec.untimed);
}

export function validateEvidenceFrame(frame: unknown): EvidenceValidationResult {
  if (typeof frame !== 'object' || frame === null || Array.isArray(frame)) {
    return { ok: false, errors: ['EvidenceFrame must be a non-null plain object'] };
  }
  const f = frame as Partial<EvidenceFrame>;
  if (typeof f.kind !== 'string' || !EVIDENCE_FRAME_KIND_SET.has(f.kind)) {
    return { ok: false, errors: [`Unknown EvidenceFrame.kind: ${String(f.kind)}`] };
  }
  const errors: string[] = [];
  if (f.atMs !== undefined && (typeof f.atMs !== 'number' || !Number.isFinite(f.atMs))) {
    errors.push(`${f.kind}.atMs must be a finite number`);
  }
  if (f.kind === 'subagent.signal' && (typeof f.toolCallId !== 'string' || f.toolCallId.trim().length === 0)) {
    errors.push('subagent.signal requires non-empty toolCallId');
  }
  if (f.kind === 'usage.sample') {
    const raw = frame as Record<string, unknown>;
    const lane = raw.lane;
    if (typeof lane !== 'string' || (!BILLING_USAGE_LANES.has(lane) && !NON_BILLING_USAGE_LANES.has(lane))) {
      errors.push(`usage.sample.lane invalid: ${String(lane)}`);
    } else if (BILLING_USAGE_LANES.has(lane)) {
      if (!isValidGenTiming(raw.timing)) {
        errors.push(`usage.sample(${lane}) requires valid GenTiming timing`);
      }
      if (lane === 'subagent' && raw.samples !== undefined && !Array.isArray(raw.samples)) {
        errors.push('usage.sample(subagent).samples must be an array');
      }
    } else if (raw.timing !== undefined) {
      errors.push(`usage.sample(${lane}) must not specify timing`);
    }
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}
