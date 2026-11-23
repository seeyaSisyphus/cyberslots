import { normalizeEngineId, type EngineId } from './domain/engine';
import { engineSupportsAgentPreset } from './engineCapabilities';
import { sessionPolicyFor, type DerivedSessionKind } from './sessionPolicy';
import { cutText } from './text';
import { isCallerEngineSupportedForXAgent } from './xagentResolve';

export const XAGENT_DISPATCH_SPEC_VERSION = 1;
export const MAX_XAGENT_DISPATCH_TARGETS = 6;
export const XAGENT_DISPATCH_UNAVAILABLE = 'XAGENT_DISPATCH_UNAVAILABLE' as const;

export interface XAgentDispatchTarget {
  engine: EngineId;
  modelId?: string;
  effort?: string;
  agentPreset?: string;
}

export interface XAgentDispatchSpec {
  version?: 1;
  dispatchId?: string;
  targets: XAgentDispatchTarget[];
}

export interface XAgentSessionTriggerInput {
  engine?: EngineId;
  archived?: boolean;
  sidechat?: boolean;
  raceId?: string;
  derivedKind?: DerivedSessionKind;
  xagentEnabled?: boolean;
  hostDispatchVersion?: number;
}

export class XAgentDispatchUnavailableError extends Error {
  readonly code = XAGENT_DISPATCH_UNAVAILABLE;

  constructor(readonly reason: string) {
    super(`${XAGENT_DISPATCH_UNAVAILABLE}: ${reason}`);
    this.name = 'XAgentDispatchUnavailableError';
  }
}

export function isXAgentDispatchUnavailableError(error: unknown): error is XAgentDispatchUnavailableError {
  if (error instanceof XAgentDispatchUnavailableError) return true;
  if (typeof error === 'string') return /(?:^|[\s:])XAGENT_DISPATCH_UNAVAILABLE(?::|\s|$)/.test(error);
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { code?: unknown; message?: unknown };
  return candidate.code === XAGENT_DISPATCH_UNAVAILABLE ||
    (typeof candidate.message === 'string' && /(?:^|[\s:])XAGENT_DISPATCH_UNAVAILABLE(?::|\s|$)/.test(candidate.message));
}

export function canSessionTriggerXAgent(input: XAgentSessionTriggerInput): boolean {
  if (input.engine === undefined || input.archived === true || input.sidechat === true) return false;
  if (input.xagentEnabled === false || !isCallerEngineSupportedForXAgent(input.engine, 0)) return false;
  if (input.hostDispatchVersion !== undefined && input.hostDispatchVersion < XAGENT_DISPATCH_SPEC_VERSION) return false;
  const policy = sessionPolicyFor({
    raceId: input.raceId,
    sidechat: input.sidechat,
    derivedKind: input.derivedKind,
  });
  return !policy.hidden;
}

function optionalText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? cutText(trimmed, max) : undefined;
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(record, key);
}

export function sanitizeXAgentDispatch(
  raw: unknown,
  opts?: { availableEngines?: readonly EngineId[] },
): XAgentDispatchSpec | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  if (hasOwn(source, 'access') || hasOwn(source, 'worktree')) return undefined;
  if (source.version !== undefined && source.version !== XAGENT_DISPATCH_SPEC_VERSION) return undefined;
  if (!Array.isArray(source.targets)) return undefined;

  let dispatchId: string | undefined;
  if (source.dispatchId !== undefined) {
    if (typeof source.dispatchId !== 'string') return undefined;
    dispatchId = source.dispatchId.trim();
    if (!dispatchId || dispatchId.length > 64 || !/^[A-Za-z0-9_-]+$/.test(dispatchId)) return undefined;
  }
  const available = opts?.availableEngines ? new Set(opts.availableEngines) : undefined;
  const concrete: XAgentDispatchTarget[] = [];
  const seen = new Set<EngineId>();

  for (const entry of source.targets) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const target = entry as Record<string, unknown>;
    if (hasOwn(target, 'access') || hasOwn(target, 'worktree')) return undefined;
    if (!hasOwn(target, 'engine') || target.engine === undefined) continue;
    const rawEngine = optionalText(target.engine, 64);
    if (!rawEngine) return undefined;
    const engine = normalizeEngineId(rawEngine);
    if (!engine || (available && !available.has(engine)) || seen.has(engine)) continue;
    if (concrete.length >= MAX_XAGENT_DISPATCH_TARGETS) continue;
    seen.add(engine);
    const next: XAgentDispatchTarget = { engine };
    const modelId = optionalText(target.modelId, 160);
    const effort = optionalText(target.effort, 32);
    const agentPreset = optionalText(target.agentPreset, 64);
    if (modelId) next.modelId = modelId;
    if (effort) next.effort = effort;
    if (agentPreset && engineSupportsAgentPreset(engine)) next.agentPreset = agentPreset;
    concrete.push(next);
  }

  if (concrete.length === 0) return undefined;
  return {
    version: XAGENT_DISPATCH_SPEC_VERSION,
    ...(dispatchId ? { dispatchId } : {}),
    targets: concrete,
  };
}

function quoted(value: string): string {
  return JSON.stringify(value);
}

function targetInstruction(target: XAgentDispatchTarget, index: number, dispatchId?: string): string {
  const fields: string[] = [`engine: ${quoted(target.engine)}`];
  if (target.modelId) fields.push(`model: ${quoted(target.modelId)}`);
  if (target.effort) fields.push(`effort: ${quoted(target.effort)}`);
  if (target.agentPreset) fields.push(`agent: ${quoted(target.agentPreset)}`);
  if (!target.modelId) fields.push('OMIT "model"');
  if (!target.effort) fields.push('OMIT "effort"');
  if (!target.agentPreset) fields.push('OMIT "agent" unless the selected engine requires a preset');
  if (dispatchId) fields.push(`dispatch_id: ${quoted(dispatchId)}`);
  fields.push(`target_index: ${index}`);
  return `  ${index + 1}. ${fields.join(', ')}.`;
}

export function formatXAgentDispatchEnvelope(raw: XAgentDispatchSpec): string {
  const spec = sanitizeXAgentDispatch(raw);
  if (!spec) throw new XAgentDispatchUnavailableError('invalid_spec');
  const lines = [
    '[CyberSlots UI XAgent Delegation v1]',
    'The user explicitly requested cross-engine subagent delegation via the UI for this turn.',
    'Mandatory execution rules:',
    '- You MUST call `cyberslots-agents` MCP tools (`agent_spawn`, `agent_wait`, etc.), NOT your native subagent tool.',
    '- Distill all necessary context from the current conversation into each `agent_spawn.prompt`.',
    '- Always use `access: "shared"` (or omit `access`; NEVER pass `"worktree"`).',
    '- Dispatch targets (spawn in parallel if more than 1):',
    ...spec.targets.map((target, index) => targetInstruction(target, index, spec.dispatchId)),
    '- Wait for results (or rely on auto-return for long tasks) and synthesize them clearly for the user.',
  ];
  return lines.join('\n');
}

export function xagentDispatchSignature(raw: unknown): string {
  const spec = sanitizeXAgentDispatch(raw);
  return spec ? JSON.stringify(spec) : '';
}

export function withoutXAgentDispatchId(raw: unknown): XAgentDispatchSpec | undefined {
  const spec = sanitizeXAgentDispatch(raw);
  if (!spec) return undefined;
  const next = { ...spec, targets: spec.targets.map((target) => ({ ...target })) };
  delete next.dispatchId;
  return next;
}

export function formatXAgentDelegationLabel(
  raw: unknown,
  opts: {
    prefix: string;
    engineLabel?: (engine: EngineId) => string;
    modelLabel?: (target: XAgentDispatchTarget) => string | undefined;
  },
): string {
  const labels = summarizeXAgentDispatchTargets(raw, opts);
  return labels.length ? `${opts.prefix} · ${labels.join(' · ')}` : '';
}

export function summarizeXAgentDispatchTargets(
  raw: unknown,
  opts?: {
    engineLabel?: (engine: EngineId) => string;
    modelLabel?: (target: XAgentDispatchTarget) => string | undefined;
  },
): string[] {
  const spec = sanitizeXAgentDispatch(raw);
  if (!spec) return [];
  return spec.targets.map((target) => {
    const base = opts?.engineLabel?.(target.engine) ?? target.engine;
    const override = opts?.modelLabel?.(target) ?? [target.modelId, target.effort, target.agentPreset]
      .filter((value): value is string => typeof value === 'string' && value.length > 0)
      .join(' · ');
    return override ? `${base} (${override})` : base;
  });
}
