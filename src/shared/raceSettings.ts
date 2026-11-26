import { engineSupportsAgentPreset } from './engineCapabilities';
import {
  RACE_ADOPT_STRATEGIES,
  RACE_MAX_REPAIR_OPTIONS,
  RACE_ROLES,
  type RaceAdoptStrategy,
  type RaceMaxRepairRounds,
  type RacePreJudgeMode,
  type RaceRole,
} from './race';
import { LEGACY_ENGINE_ID_OMP_RPC, normalizeEngineId, type RaceRoleDefaultSetting, type RaceSettings } from './types';

export const RACE_DEFAULT_ROLES: readonly RaceRole[] = [...RACE_ROLES, 'preJudge'];
export const RACE_PRE_JUDGE_MODES: readonly RacePreJudgeMode[] = ['off', 'suggest', 'auto', 'designate'];
export { RACE_ADOPT_STRATEGIES };
export const RACE_BUILDER_AGENT_PRESETS = ['standard', 'minimal'] as const;
export type RaceBuilderAgentPreset = (typeof RACE_BUILDER_AGENT_PRESETS)[number];

/** 归一赛马角色默认 agentPreset：仅 builder 且引擎支持 preset 时保留合法枚举，其余一律清零。 */
export function sanitizeRaceRoleAgentPreset(
  role: string,
  engine: string | undefined,
  raw: unknown,
): RaceBuilderAgentPreset | undefined {
  if (role !== 'builder' || !engineSupportsAgentPreset(engine)) return undefined;
  if (raw === 'minimal') return 'minimal';
  if (raw === 'standard') return 'standard';
  return undefined;
}

export interface SanitizePersistedRaceRolesHooks {
  onInvalidRole?: (role: string) => void;
  onLegacyMigrated?: (role: string) => void;
  onUnknownEngine?: (role: string, rawEngine: string, fallback: RaceRoleDefaultSetting['engine']) => void;
}

/** 落盘/迁移期赛马角色表消毒（legacy 引擎 id 归一、未知引擎回退、builder preset 白名单）。 */
export function sanitizePersistedRaceRoles(
  rawRoles: unknown,
  defaultRoles: Readonly<Record<string, RaceRoleDefaultSetting>>,
  defaultFallbackEngine: RaceRoleDefaultSetting['engine'],
  hooks?: SanitizePersistedRaceRolesHooks,
): Record<string, RaceRoleDefaultSetting> {
  const out: Record<string, RaceRoleDefaultSetting> = {};
  if (!isRecord(rawRoles)) return out;
  for (const [role, raw] of Object.entries(rawRoles)) {
    if (!isRecord(raw)) {
      hooks?.onInvalidRole?.(role);
      continue;
    }
    const fallback = defaultRoles[role]?.engine ?? defaultFallbackEngine;
    const normalized = normalizeEngineId(raw.engine);
    let engine: RaceRoleDefaultSetting['engine'];
    let engineFellBack = false;
    if (normalized) {
      engine = normalized;
      if (raw.engine === LEGACY_ENGINE_ID_OMP_RPC) hooks?.onLegacyMigrated?.(role);
    } else {
      engine = fallback;
      engineFellBack = true;
      hooks?.onUnknownEngine?.(role, typeof raw.engine === 'string' ? raw.engine : typeof raw.engine, fallback);
    }
    const agentPreset = sanitizeRaceRoleAgentPreset(role, engine, raw.agentPreset);
    out[role] = {
      engine,
      // 引擎已回退时旧 slug 在目标引擎目录里不存在：与 sessions 迁移同口径清空，
      // 否则 codex 会带 gemini-* 启动并报 modelNotFound。
      modelId: engineFellBack ? '' : typeof raw.modelId === 'string' ? raw.modelId : '',
      ...(engineFellBack ? {} : typeof raw.effort === 'string' ? { effort: raw.effort } : {}),
      ...(agentPreset ? { agentPreset } : {}),
    };
  }
  return out;
}

export interface RaceRoleDefaultPatch {
  engine?: RaceRoleDefaultSetting['engine'];
  modelId?: string;
  effort?: string;
  agentPreset?: string | null;
}

export interface RaceSettingsPatch {
  enableRacerC?: boolean;
  defaultPreJudgeMode?: RacePreJudgeMode;
  defaultDesignateStrategy?: RaceAdoptStrategy | null;
  defaultMaxRepairRounds?: RaceMaxRepairRounds;
  roles?: Partial<Record<RaceRole, RaceRoleDefaultPatch>>;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function mergeRoleString(
  target: RaceRoleDefaultSetting,
  field: 'modelId' | 'effort',
  value: unknown,
  max: number,
): boolean {
  if (value === undefined) return true;
  if (typeof value !== 'string') return false;
  target[field] = value.trim().slice(0, max);
  return true;
}

export function mergeRaceSettingsPatch(current: RaceSettings, raw: unknown): RaceSettings | null {
  if (!isRecord(raw)) return null;
  const next: RaceSettings = { ...current, roles: { ...current.roles } };

  if (raw.enableRacerC !== undefined) {
    if (typeof raw.enableRacerC !== 'boolean') return null;
    next.enableRacerC = raw.enableRacerC;
  }
  if (raw.defaultPreJudgeMode !== undefined) {
    if (!RACE_PRE_JUDGE_MODES.includes(raw.defaultPreJudgeMode as RacePreJudgeMode)) return null;
    next.defaultPreJudgeMode = raw.defaultPreJudgeMode as RacePreJudgeMode;
  }
  if (raw.defaultDesignateStrategy !== undefined) {
    if (raw.defaultDesignateStrategy === null || raw.defaultDesignateStrategy === '') {
      delete next.defaultDesignateStrategy;
    } else {
      if (!RACE_ADOPT_STRATEGIES.includes(raw.defaultDesignateStrategy as RaceAdoptStrategy)) return null;
      next.defaultDesignateStrategy = raw.defaultDesignateStrategy as RaceAdoptStrategy;
    }
  }
  if (raw.defaultMaxRepairRounds !== undefined) {
    if (
      typeof raw.defaultMaxRepairRounds !== 'number' ||
      !(RACE_MAX_REPAIR_OPTIONS as readonly number[]).includes(raw.defaultMaxRepairRounds)
    ) {
      return null;
    }
    next.defaultMaxRepairRounds = raw.defaultMaxRepairRounds as RaceMaxRepairRounds;
  }
  if (raw.roles === undefined) return next;
  if (!isRecord(raw.roles)) return null;
  if (Object.keys(raw.roles).some((role) => !RACE_DEFAULT_ROLES.includes(role as RaceRole))) return null;

  for (const role of RACE_DEFAULT_ROLES) {
    const value = raw.roles[role];
    if (value === undefined) continue;
    if (!isRecord(value)) return null;
    const previous = next.roles[role] ?? { engine: 'codex', modelId: '', effort: '' };
    const engine = value.engine === undefined ? previous.engine : normalizeEngineId(value.engine);
    if (!engine) return null;
    const roleNext: RaceRoleDefaultSetting = { ...previous, engine };
    if (!mergeRoleString(roleNext, 'modelId', value.modelId, 200)) return null;
    if (!mergeRoleString(roleNext, 'effort', value.effort, 64)) return null;
    if (value.agentPreset !== undefined) {
      if (value.agentPreset === null || value.agentPreset === '') {
        delete roleNext.agentPreset;
      } else if (typeof value.agentPreset !== 'string') {
        return null;
      } else {
        const trimmed = value.agentPreset.trim();
        if (!(RACE_BUILDER_AGENT_PRESETS as readonly string[]).includes(trimmed)) return null;
        roleNext.agentPreset = trimmed;
      }
    }
    const normalizedPreset = sanitizeRaceRoleAgentPreset(role, engine, roleNext.agentPreset);
    if (normalizedPreset) roleNext.agentPreset = normalizedPreset;
    else delete roleNext.agentPreset;
    next.roles[role] = roleNext;
  }
  return next;
}
