import { isFrozenEngine } from './engineCapabilities';
import { RACE_ROLES, type RaceAdoptStrategy, type RacePreJudgeMode, type RaceRole } from './race';
import { normalizeEngineId, type RaceRoleDefaultSetting, type RaceSettings } from './types';

export const RACE_DEFAULT_ROLES: readonly RaceRole[] = [...RACE_ROLES, 'preJudge'];
export const RACE_PRE_JUDGE_MODES: readonly RacePreJudgeMode[] = ['off', 'suggest', 'auto', 'designate'];
export const RACE_ADOPT_STRATEGIES: readonly RaceAdoptStrategy[] = ['adoptA', 'adoptB', 'adoptC', 'preferA', 'preferB', 'preferC'];

export interface RaceSettingsPatch {
  enableRacerC?: boolean;
  defaultPreJudgeMode?: RacePreJudgeMode;
  defaultDesignateStrategy?: RaceAdoptStrategy | null;
  roles?: Partial<Record<RaceRole, Partial<RaceRoleDefaultSetting>>>;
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
  if (raw.roles === undefined) return next;
  if (!isRecord(raw.roles)) return null;
  if (Object.keys(raw.roles).some((role) => !RACE_DEFAULT_ROLES.includes(role as RaceRole))) return null;

  for (const role of RACE_DEFAULT_ROLES) {
    const value = raw.roles[role];
    if (value === undefined) continue;
    if (!isRecord(value)) return null;
    const previous = next.roles[role] ?? { engine: 'codex', modelId: '', effort: '' };
    const engine = value.engine === undefined ? previous.engine : normalizeEngineId(value.engine);
    if (!engine || isFrozenEngine(engine)) return null;
    const roleNext: RaceRoleDefaultSetting = { ...previous, engine };
    if (!mergeRoleString(roleNext, 'modelId', value.modelId, 200)) return null;
    if (!mergeRoleString(roleNext, 'effort', value.effort, 64)) return null;
    next.roles[role] = roleNext;
  }
  return next;
}
