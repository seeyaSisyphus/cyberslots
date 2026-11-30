/**
 * xagentResolve — 跨引擎子代理目标引擎/模型/权限/访问模式的纯解析。
 *
 * 严格遵循「单源消费」原则（契约 311 / 450）：不硬编码引擎列表或模型映射，
 * 全部经 `MCP_TOOL_SUPPORT`、`normalizeEngineId`、`inheritPermissionMode` 与引擎目录快照推导。
 */

import {
  clampEffortToSupported,
  matchCatalogModelEntry,
  resolveEngineTargetDefaults,
} from './engineTargetDefaults';
import { inheritPermissionMode } from './permissionModes';
import { MCP_TOOL_SUPPORT, normalizeEngineId, type EngineDefaults, type EngineId, type PermissionMode } from './types';
import { XAGENT_MAX_DEPTH, type XAgentAccess } from './xagent';

export interface XAgentCatalogModelEntry {
  id: string;
  label?: string;
  alias?: string;
  efforts?: readonly string[];
  defaultEffort?: string;
}

export interface XAgentEngineSnapshot {
  id: EngineId;
  available: boolean;
  defaultModelId?: string;
  defaultEffort?: string;
  models?: readonly XAgentCatalogModelEntry[];
}

export interface XAgentResolveInput {
  parentEngine: EngineId;
  parentPermissionMode: PermissionMode;
  requestedEngine?: string;
  requestedModel?: string;
  requestedEffort?: string;
  requestedAgentPreset?: string;
  requestedAccess?: string;
  catalog: readonly XAgentEngineSnapshot[];
  engineDefaults?: Readonly<Partial<Record<string, EngineDefaults>>>;
}

export type XAgentResolveResult =
  | {
      ok: true;
      engine: EngineId;
      modelId?: string;
      effort?: string;
      agentPreset?: string;
      permissionMode: PermissionMode;
      access: XAgentAccess;
    }
  | {
      ok: false;
      code: 'unknown_engine' | 'engine_unavailable' | 'invalid_access' | 'model_not_found';
      message: string;
    };

export function isCallerEngineSupportedForXAgent(engine: EngineId, callerDepth = 0): boolean {
  if (callerDepth >= XAGENT_MAX_DEPTH) return false;
  return MCP_TOOL_SUPPORT[engine] === 'supported';
}

export { clampEffortToSupported };

export function resolveXAgentTarget(input: XAgentResolveInput): XAgentResolveResult {
  let access: XAgentAccess = 'shared';
  if (input.requestedAccess !== undefined) {
    if (input.requestedAccess !== 'shared' && input.requestedAccess !== 'worktree') {
      return {
        ok: false,
        code: 'invalid_access',
        message: `Unsupported access mode "${input.requestedAccess}". Expected "shared" or "worktree".`,
      };
    }
    access = input.requestedAccess;
  }

  let engine: EngineId = input.parentEngine;
  if (input.requestedEngine !== undefined && input.requestedEngine.trim() !== '') {
    const norm = normalizeEngineId(input.requestedEngine.trim());
    if (!norm) {
      return {
        ok: false,
        code: 'unknown_engine',
        message: `Unknown engine "${input.requestedEngine}". Available engines: ${input.catalog.filter((e) => e.available).map((e) => e.id).join(', ') || 'none'}.`,
      };
    }
    engine = norm;
  }

  const entry = input.catalog.find((e) => e.id === engine);
  if (!entry || !entry.available) {
    const availableIds = input.catalog.filter((e) => e.available).map((e) => e.id);
    return {
      ok: false,
      code: 'engine_unavailable',
      message: `Engine "${engine}" is not currently available/configured. Available engines: ${availableIds.join(', ') || 'none'}.`,
    };
  }

  const defaults = input.engineDefaults?.[engine];
  let modelId: string | undefined;
  let matchedEntry: XAgentCatalogModelEntry | undefined;
  if (input.requestedModel !== undefined && input.requestedModel.trim() !== '') {
    const requested = input.requestedModel.trim();
    matchedEntry = matchCatalogModelEntry(requested, entry.models);
    modelId = matchedEntry?.id ?? requested;
  } else {
    modelId = defaults?.modelId?.trim() || entry.defaultModelId;
    if (modelId) matchedEntry = matchCatalogModelEntry(modelId, entry.models);
  }

  const lookupModel = (id: string): XAgentCatalogModelEntry | undefined =>
    id === modelId ? matchedEntry : matchCatalogModelEntry(id, entry.models);
  const matchedKnownEfforts = Array.isArray(matchedEntry?.efforts);

  const resolved = resolveEngineTargetDefaults({
    target: {
      modelId,
      effort: input.requestedEffort,
      agentPreset: input.requestedAgentPreset,
    },
    engineDefaults: defaults,
    catalogDefaultModelId: entry.defaultModelId,
    effortsForModel: (id) => lookupModel(id)?.efforts,
    catalogDefaultEffortForModel: (id) => {
      const matched = lookupModel(id);
      if (matched) {
        return matched.defaultEffort ?? (matched.efforts?.length === 0 ? undefined : entry.defaultEffort);
      }
      return entry.defaultEffort;
    },
    catalogKnown: matchedKnownEfforts,
    modelEffortsKnown: (id) => Array.isArray(lookupModel(id)?.efforts),
    fallbackToMaxEffort: false,
    unknownEffortPolicy:
      matchedKnownEfforts && matchedEntry!.efforts!.length === 0
        ? 'fallback'
        : 'fallback-when-supported',
  });

  // 子代理权限严格 <= 父会话权限（globalDefault 兜底给 'default' 防止 pi->其他 意外提权）
  const permissionMode = inheritPermissionMode(input.parentEngine, input.parentPermissionMode, engine, 'default');

  return {
    ok: true,
    engine,
    ...(resolved.effectiveModelId ? { modelId: resolved.effectiveModelId } : {}),
    ...(resolved.effectiveEffort ? { effort: resolved.effectiveEffort } : {}),
    ...(resolved.effectiveAgentPreset ? { agentPreset: resolved.effectiveAgentPreset } : {}),
    permissionMode,
    access,
  };
}
