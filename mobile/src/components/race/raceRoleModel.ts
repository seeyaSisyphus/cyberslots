/**
 * raceRoleModel — 移动端赛马角色配置纯逻辑模型（零 React / DOM 依赖）。
 *
 * 单一真源收口三处消费面（设置默认 `RaceSettingsPanel`、发起赛马 `RaceFireSheet`、
 * 赛中调整 `RaceTuneSheet`）的：
 * 1. 引擎候选过滤（未安装引擎保留置灰，契约 488）；
 * 2. 模型目录归一（`@shared/modelCatalog` 短名剥前缀 + provider 分组 + Claude 网关槽位正名，契约 321）；
 * 3. 思考深度候选派生（未选模型时设置面回退引擎级 `defaultEfforts`）；
 * 4. 空值哨兵分流（设置面允许空串「跟随默认」，发令/调参面自动物化具体值）；
 * 5. DSH 会话模式附翼判定与切换重置策略（契约 261 / 311 / 450，全程走具名能力谓词，零引擎字面量）。
 */

import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { modelDisplayLabel, modelOptionsFromWire, type WireModelOption } from '@shared/modelCatalog';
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

export interface DeriveRaceRoleFieldInput {
  role: RemoteRaceRole;
  value: RaceRoleValue;
  engines: readonly EngineInfo[];
  catalog: RemoteEngineSettingsCatalog;
  locale: 'zh' | 'en';
  /** true = 设置默认面（注入空串哨兵，允许留空跟随引擎默认）；
   *  false = 发令 / 赛中调整面（物化具体模型与思考深度）。 */
  allowEmptyDefault: boolean;
  /** 是否展示 DSH 会话模式附翼（设置页 / 发令页 / 赛中调整都开启）。 */
  showAgentPreset: boolean;
  /** 执行者 dsh 模式是否还可改：会话未创建 = true；已创建 = false（转只读锁形）。 */
  builderPresetEditable?: boolean;
  followModelLabel: string;
  followEffortLabel: string;
}

export interface DerivedRaceRoleFieldState {
  selectableEngines: EngineInfo[];
  models: SelectOption[];
  efforts: SelectOption[];
  effortDisabled: boolean;
  engineShortText: string;
  modelShortText: string;
  effortText: string;
  presetWing: 'editable' | 'readonly' | 'none';
  effectivePreset: RaceBuilderAgentPreset;
}

export function deriveRaceRoleFieldState(input: DeriveRaceRoleFieldInput): DerivedRaceRoleFieldState {
  const {
    role,
    value,
    engines,
    catalog,
    locale,
    allowEmptyDefault,
    showAgentPreset,
    builderPresetEditable = true,
    followModelLabel,
    followEffortLabel,
  } = input;

  const selectableEngines = [...engines];

  const catalogEntry = catalog[value.engine];
  const modelEntries = catalogEntry?.models ?? [];
  // 判定是否需要 Claude 别名改写只看 wire 数据 `modelLabels`（契约 311 零引擎字面量）。
  const claudeLabels = catalogEntry?.modelLabels;
  const claudeLabelOf = (modelValue: string): string =>
    modelDisplayLabel(modelValue, { claudeAliases: claudeLabels, lang: locale });

  const wireModels: WireModelOption[] = modelEntries.map((m) =>
    claudeLabels ? { ...m, label: claudeLabelOf(m.value) } : m,
  );
  const normalizedModels = modelOptionsFromWire(wireModels, {
    current: value.modelId ?? '',
    ...(allowEmptyDefault ? { sentinelValue: '' } : {}),
    labelFor: claudeLabels ? claudeLabelOf : undefined,
  });

  const models: SelectOption[] = allowEmptyDefault
    ? [{ value: '', label: followModelLabel }, ...normalizedModels]
    : normalizedModels;

  const selectedModel = value.modelId
    ? modelEntries.find((m) => m.value === value.modelId)
    : undefined;
  const effortValues = value.modelId
    ? (selectedModel?.efforts ?? [])
    : allowEmptyDefault
      ? (catalogEntry?.defaultEfforts ?? [])
      : [];

  const efforts: SelectOption[] = effortValues.map((e) => ({ value: e, label: e }));
  if (value.effort && !efforts.some((o) => o.value === value.effort)) {
    efforts.push({ value: value.effort, label: value.effort });
  }
  if (allowEmptyDefault) {
    efforts.unshift({ value: '', label: followEffortLabel });
  }

  const effortDisabled = allowEmptyDefault ? efforts.length <= 1 : efforts.length === 0;

  const engineShortText = getEngineLabel(value.engine as SharedEngineId, { short: true });
  const modelShortText = value.modelId
    ? (normalizedModels.find((o) => o.value === value.modelId)?.label ?? value.modelId)
    : '';
  const effortText = value.effort || '';

  const supportsPreset = showAgentPreset && engineSupportsAgentPreset(value.engine);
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
  },
): Partial<RaceRoleValue> {
  const supportsPreset = engineSupportsAgentPreset(nextEngine);
  if (opts.allowEmptyDefault) {
    const patch: Partial<RaceRoleValue> = {
      engine: nextEngine,
      modelId: '',
      effort: '',
    };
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

  const models = catalog[nextEngine]?.models ?? [];
  const modelId = models[0]?.value ?? '';
  const effort = models[0]?.efforts?.[0] ?? '';
  return {
    engine: nextEngine,
    modelId,
    effort,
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
  opts: { allowEmptyDefault: boolean },
): Pick<RaceRoleValue, 'modelId' | 'effort'> {
  if (opts.allowEmptyDefault) {
    return { modelId: nextModelId, effort: '' };
  }
  const model = catalog[engine]?.models?.find((m) => m.value === nextModelId);
  return {
    modelId: nextModelId,
    effort: model?.efforts?.[0] ?? '',
  };
}

/** 目录到达后将空模型/空思考档物化为引擎首个可用项（供发令与调参抽屉共用，无变更返回原引用）。 */
export function materializeRoleCatalogDefaults<R extends string, V extends RaceRoleValue>(
  prev: Record<R, V>,
  catalog: RemoteEngineSettingsCatalog,
): Record<R, V>;
export function materializeRoleCatalogDefaults<R extends string, V extends RaceRoleValue>(
  prev: Partial<Record<R, V>>,
  catalog: RemoteEngineSettingsCatalog,
): Partial<Record<R, V>>;
export function materializeRoleCatalogDefaults<V extends RaceRoleValue>(
  prev: Record<string, V | undefined>,
  catalog: RemoteEngineSettingsCatalog,
): Record<string, V | undefined> {
  if (Object.keys(catalog).length === 0) return prev;
  let changed = false;
  const next: Record<string, V | undefined> = { ...prev };
  for (const [role, cfg] of Object.entries(prev)) {
    if (!cfg) continue;
    const models = catalog[cfg.engine]?.models ?? [];
    let updated: V = cfg;
    if (!updated.modelId && models[0]) {
      updated = { ...updated, modelId: models[0].value };
      changed = true;
    }
    const model = models.find((m) => m.value === updated.modelId);
    if (!updated.effort && model?.efforts?.[0]) {
      updated = { ...updated, effort: model.efforts[0] };
      changed = true;
    }
    next[role] = updated;
  }
  return changed ? next : prev;
}
