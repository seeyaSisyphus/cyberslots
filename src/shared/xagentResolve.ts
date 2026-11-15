/**
 * xagentResolve — 跨引擎子代理目标引擎/模型/权限/访问模式的纯解析。
 *
 * 严格遵循「单源消费」原则（契约 311 / 450）：不硬编码引擎列表或模型映射，
 * 全部经 `MCP_TOOL_SUPPORT`、`normalizeEngineId`、`inheritPermissionMode` 与引擎目录快照推导。
 */

import { inheritPermissionMode } from './permissionModes';
import { MCP_TOOL_SUPPORT, normalizeEngineId, type EngineDefaults, type EngineId, type PermissionMode } from './types';
import { XAGENT_MAX_DEPTH, type XAgentAccess } from './xagent';

export interface XAgentCatalogModelEntry {
  id: string;
  label?: string;
  alias?: string;
  efforts?: readonly string[];
}

export interface XAgentEngineSnapshot {
  id: EngineId;
  available: boolean;
  defaultModelId?: string;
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

function matchCatalogModel(requested: string, models: readonly XAgentCatalogModelEntry[] | undefined): string | undefined {
  if (!models || models.length === 0) return requested;
  const q = requested.trim().toLowerCase();
  const exact = models.find((m) => m.id.toLowerCase() === q);
  if (exact) return exact.id;
  const aliasOrLabel = models.find((m) => m.alias?.toLowerCase() === q || m.label?.toLowerCase() === q);
  if (aliasOrLabel) return aliasOrLabel.id;
  // Suffix match after '/' or ':' (e.g. "sonnet" or "gpt-5.4" matching provider-prefixed id)
  const suffix = models.find((m) => {
    const idLower = m.id.toLowerCase();
    return idLower.endsWith(`/${q}`) || idLower.endsWith(`:${q}`);
  });
  return suffix?.id;
}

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
  if (input.requestedModel !== undefined && input.requestedModel.trim() !== '') {
    const requested = input.requestedModel.trim();
    const matched = matchCatalogModel(requested, entry.models);
    if (!matched && entry.models && entry.models.length > 0) {
      // Allow explicit model strings that aren't obviously bogus when catalog is dynamic,
      // unless caller passed an empty/invalid token — keep exact requested fallback only if no strict mismatch?
      // Better: pass through unknown custom model IDs if user passed explicit full ID, but report clearly only if requested matches nothing?
      // Wait: if user/model specifies a custom gateway model like "wb/g:deepseek-flash", pass it through!
      modelId = requested;
    } else {
      modelId = matched ?? requested;
    }
  } else {
    modelId = defaults?.modelId ?? entry.defaultModelId;
  }

  const effort = input.requestedEffort?.trim() || defaults?.effort;
  const agentPreset = input.requestedAgentPreset?.trim() || defaults?.agentPreset;

  // 子代理权限严格 <= 父会话权限（globalDefault 兜底给 'default' 防止 pi->其他 意外提权）
  const permissionMode = inheritPermissionMode(input.parentEngine, input.parentPermissionMode, engine, 'default');

  return {
    ok: true,
    engine,
    ...(modelId ? { modelId } : {}),
    ...(effort ? { effort } : {}),
    ...(agentPreset ? { agentPreset } : {}),
    permissionMode,
    access,
  };
}
