import type { UsageInfo, UsageModelSegment } from '@shared/types';
import type { CheckpointSource, LedgerEngineId, UsageRow } from '../../usage/usageLedger';
import type { InFlightUsageSnapshot } from '../EngineAdapter';

function finiteNonNeg(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export function makeCheckpointRowBase(args: {
  turnId: number | undefined;
  model: string;
  calls: number;
  input: number;
  output: number;
  cached: number;
  contextUsed: number | undefined;
  ts: number;
  engine?: LedgerEngineId;
  tagsUsageRepaired?: boolean;
  byModel?: UsageModelSegment[];
  genMs?: number;
  untimedOutput?: number;
  wallMs?: number;
  toolCalls?: number;
  checkpointSource?: CheckpointSource;
}): UsageRow {
  const genMs = finiteNonNeg(args.genMs);
  const untimedOutput = finiteNonNeg(args.untimedOutput);
  const wallMs = finiteNonNeg(args.wallMs);
  return {
    ts: args.ts,
    turnId: args.turnId,
    calls: args.calls,
    input: args.input,
    output: args.output,
    cached: args.cached,
    contextUsed: args.contextUsed,
    model: args.model,
    engine: args.engine,
    questions: 0,
    ...(args.tagsUsageRepaired ? { usageRepaired: true as const } : {}),
    ...(args.byModel?.length ? { byModel: args.byModel.map((s) => ({ ...s })) } : {}),
    ...(genMs > 0 ? { genMs } : {}),
    ...(untimedOutput > 0 ? { untimedOutput } : {}),
    ...(wallMs > 0 ? { wallMs } : {}),
    ...(args.toolCalls !== undefined && args.toolCalls > 0 ? { toolCalls: args.toolCalls } : {}),
    ...(args.checkpointSource ? { checkpointSource: args.checkpointSource } : {}),
  };
}

/** 从在途快照构造统一检查点台账行（S3 具名入口 1/2）。 */
export function buildCheckpointRowFromSnapshot(args: {
  turnId?: number;
  model: string;
  engine?: LedgerEngineId;
  tagsUsageRepaired?: boolean;
  source: CheckpointSource;
  snap: InFlightUsageSnapshot;
  startedAt?: number;
  ts?: number;
}): UsageRow {
  const ts = args.ts ?? Date.now();
  const out = args.snap.outputTokens;
  const genMs = (args.snap.mainGenMs ?? 0) + (args.snap.subagentGenMs ?? 0);
  const untimedOutput =
    genMs > 0
      ? Math.min(out, args.snap.untimedOutputTokens ?? 0)
      : Math.min(out, args.snap.untimedOutputTokens ?? out);
  const wallMs = args.startedAt !== undefined ? Math.max(0, ts - args.startedAt) : undefined;
  return makeCheckpointRowBase({
    turnId: args.turnId,
    model: args.model,
    calls: args.snap.apiCalls || 1,
    input: args.snap.inputTokens,
    output: out,
    cached: args.snap.cachedInputTokens,
    contextUsed: args.snap.contextUsed,
    ts,
    engine: args.engine,
    tagsUsageRepaired: args.tagsUsageRepaired,
    byModel: args.snap.byModel,
    genMs,
    untimedOutput,
    wallMs,
    toolCalls: args.snap.toolCalls,
    checkpointSource: args.source,
  });
}

/** 从回合结算/携带池用量构造统一检查点台账行（S3 具名入口 2/2）。 */
export function buildCheckpointRowFromUsage(args: {
  turnId?: number;
  model: string;
  engine?: LedgerEngineId;
  tagsUsageRepaired?: boolean;
  source: CheckpointSource;
  usage: UsageInfo;
  apiDurationMs?: number;
  subagentDurationMs?: number;
  durationMs?: number;
  startedAt?: number;
  ts?: number;
}): UsageRow {
  const ts = args.ts ?? Date.now();
  const input = args.usage.inputTokens ?? 0;
  const output = args.usage.outputTokens ?? 0;
  const cached = args.usage.cachedInputTokens ?? 0;
  const calls = args.usage.apiCalls ?? (input + output + cached > 0 ? 1 : 0);
  const mainGen = finiteNonNeg(args.usage.mainGenMs) || finiteNonNeg(args.apiDurationMs);
  const subGen = finiteNonNeg(args.usage.subagentGenMs) || finiteNonNeg(args.subagentDurationMs);
  const explicitGen = finiteNonNeg(args.usage.genMs);
  const genMs = Math.max(explicitGen, mainGen + subGen);
  const hasApiDuration = args.usage.mainGenMs === undefined && finiteNonNeg(args.apiDurationMs) > 0;
  const untimedCandidate = hasApiDuration
    ? (args.usage.untimedSubagentOutputTokens ?? 0)
    : args.usage.untimedOutputTokens !== undefined
      ? args.usage.untimedOutputTokens
      : genMs > 0
        ? 0
        : output;
  const untimedOutput = Math.min(output, Math.max(0, untimedCandidate));
  const wallMs =
    args.durationMs !== undefined
      ? args.durationMs
      : args.startedAt !== undefined
        ? Math.max(0, ts - args.startedAt)
        : undefined;
  return makeCheckpointRowBase({
    turnId: args.turnId,
    model: args.model,
    calls,
    input,
    output,
    cached,
    contextUsed: args.usage.contextUsed,
    ts,
    engine: args.engine,
    tagsUsageRepaired: args.tagsUsageRepaired,
    byModel: args.usage.byModel,
    genMs,
    untimedOutput,
    wallMs,
    toolCalls: args.usage.toolCalls,
    checkpointSource: args.source,
  });
}
