import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { engineHasStaticModelCatalog } from '@shared/engineModelCatalog';
import {
  resolveEngineTargetDefaults,
  type EngineResolvedTargetFields,
  type EngineTargetSelectionLike,
  type UnknownEffortPolicy,
} from '@shared/engineTargetDefaults';
import { modelDisplayLabel, modelOptionsFromWire, type ModelOption, type WireModelOption } from '@shared/modelCatalog';
import type { EngineDefaults } from '@shared/types';
import type { XAgentDispatchTarget } from '@shared/xagentDispatch';
import type { RemoteEngineSettingsCatalog } from '../rpc/protocol';

export type MobileEngineDefaultsMap = Readonly<
  Partial<Record<string, Pick<EngineDefaults, 'modelId' | 'effort' | 'agentPreset'>>>
>;

export interface EngineTargetModelInput {
  engine: string;
  target?: EngineTargetSelectionLike;
  catalog: RemoteEngineSettingsCatalog;
  engineDefaults?: MobileEngineDefaultsMap;
  locale: 'zh' | 'en';
  showAgentPreset?: boolean;
  effortLabel?: (effort: string) => string;
  unknownEffortPolicy?: UnknownEffortPolicy;
  fallbackToMaxEffort?: boolean;
}

export interface EngineTargetModelState {
  resolved: EngineResolvedTargetFields;
  models: ModelOption[];
  efforts: ModelOption[];
  effortDisabled: boolean;
  supportsPreset: boolean;
  modelShortText: string;
  catalogKnown: boolean;
  modelKnown: boolean;
}

/** 仅渲染用户在 XAgent 目标上显式覆盖的模型名；未覆盖返回空串，避免底栏胶囊误把引擎默认显示为覆盖。 */
export function xagentOverrideModelLabel(
  target: XAgentDispatchTarget,
  catalog: RemoteEngineSettingsCatalog,
  locale: 'zh' | 'en',
): string {
  if (!target.modelId?.trim()) return '';
  return deriveEngineTargetModel({
    engine: target.engine,
    target: { modelId: target.modelId },
    catalog,
    locale,
  }).modelShortText;
}

/** 移动端基于 wire catalog 与 `settings.engineDefaults` 的统一目标派生门面。 */
export function deriveEngineTargetModel({
  engine,
  target,
  catalog,
  engineDefaults,
  locale,
  showAgentPreset = false,
  effortLabel,
  unknownEffortPolicy,
  fallbackToMaxEffort,
}: EngineTargetModelInput): EngineTargetModelState {
  const seg = engine ? catalog[engine] : undefined;
  const modelEntries = seg?.models ?? [];
  const supportsPreset = Boolean(engine && engineSupportsAgentPreset(engine));
  const staticCatalog = engineHasStaticModelCatalog(engine);
  // 与桌面 engineModelCatalogKnown 对齐：除内置静态别名目录（claude）外，必须拿到非空模型列表才算目录就绪，
  // 防止 DSH 降级段（models: [] 但 presets 存活）或未拉到模型的空段被误判为已就绪并静默清空 effort。
  const catalogKnown = Boolean(seg && (modelEntries.length > 0 || staticCatalog));
  const isModelInCatalog = (id: string): boolean =>
    Boolean(catalogKnown && id && (staticCatalog || modelEntries.some((m) => m.value === id)));

  const resolved = resolveEngineTargetDefaults({
    target,
    engineDefaults: engine ? engineDefaults?.[engine] : undefined,
    catalogDefaultModelId: seg?.defaultModelId || modelEntries[0]?.value || '',
    effortsForModel: (id) => {
      const entry = id ? modelEntries.find((m) => m.value === id) : undefined;
      if (entry) return entry.efforts ?? [];
      return seg?.defaultEfforts?.length ? seg.defaultEfforts : undefined;
    },
    catalogDefaultEffortForModel: (id) => {
      const entry = id ? modelEntries.find((m) => m.value === id) : undefined;
      return entry?.defaultEffort ?? seg?.defaultEffort;
    },
    dshPresets: showAgentPreset && supportsPreset && seg?.presets?.length ? seg.presets : undefined,
    catalogKnown,
    modelEffortsKnown: isModelInCatalog,
    fallbackToMaxEffort,
    unknownEffortPolicy,
  });

  const claudeLabels = seg?.modelLabels;
  const claudeLabelOf = (modelValue: string): string =>
    modelDisplayLabel(modelValue, { claudeAliases: claudeLabels, lang: locale });
  const wireModels: WireModelOption[] = modelEntries.map((model) =>
    claudeLabels ? { ...model, label: claudeLabelOf(model.value) } : model,
  );
  const models = modelOptionsFromWire(wireModels, {
    current: resolved.effectiveModelId,
    labelFor: claudeLabels ? claudeLabelOf : undefined,
  });

  const efforts: ModelOption[] = resolved.efforts.map((value) => ({
    value,
    label: effortLabel?.(value) ?? value,
  }));
  if (resolved.effectiveEffort && !efforts.some((option) => option.value === resolved.effectiveEffort)) {
    efforts.push({
      value: resolved.effectiveEffort,
      label: effortLabel?.(resolved.effectiveEffort) ?? resolved.effectiveEffort,
    });
  }

  const effectiveModel = resolved.effectiveModelId;
  return {
    resolved,
    models,
    efforts,
    effortDisabled: efforts.length === 0,
    supportsPreset: Boolean(showAgentPreset && supportsPreset),
    modelShortText: effectiveModel
      ? (models.find((option) => option.value === effectiveModel)?.label ?? effectiveModel)
      : '',
    catalogKnown,
    modelKnown: isModelInCatalog(effectiveModel),
  };
}
