/**
 * raceRoleModel — 移动端赛马角色配置纯逻辑模型（零 React / DOM 依赖）。
 *
 * 单一真源收口三处消费面（设置默认 `RaceSettingsPanel`、发起赛马 `RaceFireSheet`、
 * 赛中调整 `RaceTuneSheet`）的：
 * 1. 引擎候选过滤（未安装引擎保留置灰，契约 488）；
 * 2. 模型目录归一（`@shared/modelCatalog` 短名剥前缀 + provider 分组 + Claude 网关槽位正名，契约 321）；
 * 3. 思考深度候选派生（未选模型时回退引擎级 `defaultEfforts`）；
 * 4. 默认值回显与联动归一化（设置面选回默认归一为空串，发令/调参面自动物化具体值）；
 * 5. DSH 会话模式附翼判定与切换重置策略（契约 261 / 311 / 450，全程走具名能力谓词，零引擎字面量）。
 */

import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { effortLabel } from '@shared/format';
import {
  materializeTargetOverride,
  normalizeLinkedOverride,
  type EngineResolvedTargetFields,
  type UnknownEffortPolicy,
} from '@shared/engineTargetDefaults';
import { deriveEngineTargetModel } from '../engineTargetModel';
import type { RaceBuilderAgentPreset } from '@shared/raceSettings';
import { engineLabel as getEngineLabel, type EngineId as SharedEngineId } from '@shared/types';
import type { SelectOption } from '../SelectSheet';
import type {
  EngineInfo,
  RemoteEngineSettingsCatalog,
  RemoteRaceRole,
} from '../../rpc/protocol';

export interface RaceRoleValue {
  engine: string;
  modelId?: string;
  effort?: string;
  agentPreset?: string;
}

export type RaceEngineDefaultsMap = Readonly<
  Partial<Record<string, { readonly modelId?: string; readonly effort?: string; readonly agentPreset?: string }>>
>;

export interface DeriveRaceRoleFieldInput {
  role: RemoteRaceRole;
  value: RaceRoleValue;
  engines: readonly EngineInfo[];
  catalog: RemoteEngineSettingsCatalog;
  engineDefaults?: RaceEngineDefaultsMap;
  locale: 'zh' | 'en';
  /** 是否展示 DSH 会话模式附翼（设置页 / 发令页 / 赛中调整都开启）。 */
  showAgentPreset: boolean;
  /** 执行者 dsh 模式是否还可改：会话未创建 = true；已创建 = false（转只读锁形）。 */
  builderPresetEditable?: boolean;
}

export interface DerivedRaceRoleFieldState {
  selectableEngines: EngineInfo[];
  models: SelectOption[];
  efforts: SelectOption[];
  effortDisabled: boolean;
  engineShortText: string;
  modelShortText: string;
  effortText: string;
  defaultModelId: string;
  effectiveModelId: string;
  defaultEffort?: string;
  effectiveEffort?: string;
  presetWing: 'editable' | 'readonly' | 'none';
  effectivePreset: RaceBuilderAgentPreset;
}

function resolveRaceTarget(
  engine: string,
  value: Pick<RaceRoleValue, 'modelId' | 'effort' | 'agentPreset'>,
  catalog: RemoteEngineSettingsCatalog,
  engineDefaults: RaceEngineDefaultsMap | undefined,
  unknownEffortPolicy: UnknownEffortPolicy,
): EngineResolvedTargetFields {
  return deriveEngineTargetModel({
    engine,
    target: value,
    catalog,
    engineDefaults,
    locale: 'zh',
    unknownEffortPolicy,
  }).resolved;
}

export function deriveRaceRoleFieldState(input: DeriveRaceRoleFieldInput): DerivedRaceRoleFieldState {
  const {
    role,
    value,
    engines,
    catalog,
    engineDefaults,
    locale,
    showAgentPreset,
    builderPresetEditable = true,
  } = input;

  const selectableEngines = [...engines];
  const derived = deriveEngineTargetModel({
    engine: value.engine,
    target: value,
    catalog,
    engineDefaults,
    locale,
    showAgentPreset,
    effortLabel,
    unknownEffortPolicy: 'clear-when-no-efforts',
  });
  const { resolved, models, efforts, effortDisabled, modelShortText, supportsPreset } = derived;

  const engineShortText = getEngineLabel(value.engine as SharedEngineId, { short: true });
  const effortText = resolved.effectiveEffort ? effortLabel(resolved.effectiveEffort) : '';
  // 执行者的 preset 只在建会话前可改；会话建好后转只读（与桌面 RoleTuneDialog 同口径）。
  const presetWing: 'editable' | 'readonly' | 'none' = !supportsPreset
    ? 'none'
    : role === 'builder'
      ? builderPresetEditable
        ? 'editable'
        : 'readonly'
      : 'readonly';
  const effectivePreset: RaceBuilderAgentPreset =
    role === 'builder' && value.agentPreset === 'minimal' ? 'minimal' : 'standard';

  return {
    selectableEngines,
    models,
    efforts,
    effortDisabled,
    engineShortText,
    modelShortText,
    effortText,
    defaultModelId: resolved.defaultModelId,
    effectiveModelId: resolved.effectiveModelId,
    ...(resolved.defaultEffort ? { defaultEffort: resolved.defaultEffort } : {}),
    ...(resolved.effectiveEffort ? { effectiveEffort: resolved.effectiveEffort } : {}),
    presetWing,
    effectivePreset,
  };
}

/** 切换角色引擎时的字段重置/物化补丁。 */
export function buildRoleEngineSwitchPatch(
  role: RemoteRaceRole,
  nextEngine: string,
  catalog: RemoteEngineSettingsCatalog,
  opts: {
    allowEmptyDefault: boolean;
    showAgentPreset: boolean;
    prevPreset?: string;
    engineDefaults?: RaceEngineDefaultsMap;
  },
): Partial<RaceRoleValue> {
  const supportsPreset = engineSupportsAgentPreset(nextEngine);
  if (opts.allowEmptyDefault) {
    const patch: Partial<RaceRoleValue> = normalizeLinkedOverride(
      { engine: nextEngine, modelId: '', effort: '' },
      { modelId: '', effort: '' },
      'empty-string',
    );
    if (opts.showAgentPreset && role === 'builder') {
      if (supportsPreset) {
        if (opts.prevPreset === 'minimal' || opts.prevPreset === 'standard') {
          patch.agentPreset = opts.prevPreset;
        }
      } else {
        // 显式空串通知本地乐观合并与服务端 mergeRaceSettingsPatch 清除旧 agentPreset
        patch.agentPreset = '';
      }
    }
    return patch;
  }

  const snap = materializeTargetOverride(
    resolveRaceTarget(nextEngine, {}, catalog, opts.engineDefaults, 'fallback'),
  );
  return {
    engine: nextEngine,
    modelId: snap.modelId ?? '',
    effort: snap.effort ?? '',
    ...(opts.showAgentPreset && role === 'builder'
      ? {
          agentPreset: supportsPreset
            ? opts.prevPreset === 'minimal'
              ? 'minimal'
              : 'standard'
            : undefined,
        }
      : {}),
  };
}

/** 切换角色模型时的思考深度联动补丁。 */
export function buildRoleModelSwitchPatch(
  engine: string,
  nextModelId: string,
  catalog: RemoteEngineSettingsCatalog,
  opts: {
    allowEmptyDefault: boolean;
    engineDefaults?: RaceEngineDefaultsMap;
    prevEffort?: string;
  },
): Pick<RaceRoleValue, 'modelId' | 'effort'> {
  if (opts.allowEmptyDefault) {
    const resolved = resolveRaceTarget(engine, {}, catalog, opts.engineDefaults, 'keep');
    const normalizedModel =
      resolved.defaultModelId && nextModelId === resolved.defaultModelId ? '' : nextModelId;
    return normalizeLinkedOverride(
      { modelId: '', effort: '' },
      { modelId: normalizedModel },
      'empty-string',
    );
  }
  const nextEfforts = resolveRaceTarget(
    engine,
    { modelId: nextModelId },
    catalog,
    opts.engineDefaults,
    'fallback',
  ).efforts;
  const keepEffort = opts.prevEffort && nextEfforts.includes(opts.prevEffort) ? opts.prevEffort : undefined;
  const snap = materializeTargetOverride(
    resolveRaceTarget(engine, { modelId: nextModelId, effort: keepEffort }, catalog, opts.engineDefaults, 'fallback'),
  );
  return {
    modelId: nextModelId,
    effort: snap.effort ?? '',
  };
}

/** 目录或引擎默认到达后将空模型/空思考档物化为引擎设置或目录默认项（供发令与调参抽屉共用，无变更返回原引用）。 */
export function materializeRoleCatalogDefaults<R extends string, V extends RaceRoleValue>(
  prev: Record<R, V>,
  catalog: RemoteEngineSettingsCatalog,
  engineDefaults?: RaceEngineDefaultsMap,
): Record<R, V>;
export function materializeRoleCatalogDefaults<R extends string, V extends RaceRoleValue>(
  prev: Partial<Record<R, V>>,
  catalog: RemoteEngineSettingsCatalog,
  engineDefaults?: RaceEngineDefaultsMap,
): Partial<Record<R, V>>;
export function materializeRoleCatalogDefaults<V extends RaceRoleValue>(
  prev: Record<string, V | undefined>,
  catalog: RemoteEngineSettingsCatalog,
  engineDefaults?: RaceEngineDefaultsMap,
): Record<string, V | undefined> {
  if (
    Object.keys(catalog).length === 0 &&
    (!engineDefaults || Object.keys(engineDefaults).length === 0)
  ) {
    return prev;
  }
  let changed = false;
  const next: Record<string, V | undefined> = { ...prev };
  for (const [role, cfg] of Object.entries(prev)) {
    if (!cfg) continue;
    const snap = materializeTargetOverride(
      resolveRaceTarget(cfg.engine, cfg, catalog, engineDefaults, 'fallback'),
    );
    const modelId = cfg.modelId || snap.modelId || '';
    const effort = snap.effort ?? '';
    if (modelId !== (cfg.modelId ?? '') || effort !== (cfg.effort ?? '')) {
      next[role] = { ...cfg, modelId, effort };
      changed = true;
    }
  }
  return changed ? next : prev;
}
