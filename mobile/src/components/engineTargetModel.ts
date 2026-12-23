import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { canonicalizeEngineModelId, engineHasStaticModelCatalog, wireModelEffortMeta } from '@shared/engineModelCatalog';
import {
  resolveEngineTargetDefaults,
  type EngineResolvedTargetFields,
  type EngineTargetSelectionLike,
  type UnknownEffortPolicy,
} from '@shared/engineTargetDefaults';
import { resolveWireModelGroup } from '@shared/engineModelCatalog';
import {
  formatSelectedModelLabel,
  modelDisplayLabel,
  modelOptionsFromWire,
  resolveModelDisplayParts,
  summarizeModelProviders,
  type ModelDisplayParts,
  type ModelOption,
  type WireModelOption,
} from '@shared/modelCatalog';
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
  selectedModelParts?: ModelDisplayParts;
  isMultiProvider: boolean;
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
  const visibilityRows = seg?.visibility?.rows;
  const supportsPreset = Boolean(engine && engineSupportsAgentPreset(engine));
  const staticCatalog = engineHasStaticModelCatalog(engine);
  // 与桌面 engineModelCatalogKnown 对齐：除内置静态别名目录（claude）外，必须拿到非空模型列表才算目录就绪，
  // 防止 DSH 降级段（models: [] 但 presets 存活）或未拉到模型的空段被误判为已就绪并静默清空 effort。
  // 段存在且未降级时，模型非空或管理行键存在（哪怕 rows: []）都算目录就绪；
  // 仅 presets 存活、无 visibility 的降级段不得误判为就绪。
  const catalogKnown = Boolean(
    seg && (staticCatalog || (seg.modelsDegraded !== true && (modelEntries.length > 0 || visibilityRows !== undefined))),
  );
  // 与桌面 `engineModelKnown` 同口径：隐藏模型虽从 `models` 被滤掉，但仍是「未知能力」，
  // 以保留已存档位；元数据本身仍可从 `visibility.rows` 读取。
  const canonicalModelIds = visibilityRows?.map((row) => row.slug) ?? modelEntries.map((model) => model.value);
  const canonicalId = (id: string): string => canonicalizeEngineModelId(engine, id, canonicalModelIds);
  const isModelInCatalog = (id: string): boolean =>
    Boolean(catalogKnown && id && (staticCatalog || modelEntries.some((model) => model.value === canonicalId(id))));

  const resolved = resolveEngineTargetDefaults({
    target,
    engineDefaults: engine ? engineDefaults?.[engine] : undefined,
    catalogDefaultModelId: seg?.defaultModelId || modelEntries[0]?.value || '',
    canonicalizeModelId: canonicalId,
    effortsForModel: (id) => {
      const meta = wireModelEffortMeta(canonicalId(id), modelEntries, visibilityRows);
      if (meta.known) return meta.efforts ?? [];
      return seg?.defaultEfforts?.length ? seg.defaultEfforts : undefined;
    },
    catalogDefaultEffortForModel: (id) => {
      const meta = wireModelEffortMeta(canonicalId(id), modelEntries, visibilityRows);
      if (meta.known) return meta.defaultEffort;
      return seg?.defaultEffort;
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
  const canonicalEffectiveModel = resolved.effectiveModelId ? canonicalId(resolved.effectiveModelId) : '';
  const models = modelOptionsFromWire(wireModels, {
    current: canonicalEffectiveModel,
    visibilityRows: seg?.visibility?.rows,
    resolveGroup: (value) => resolveWireModelGroup(engine, value),
    labelFor: claudeLabels ? claudeLabelOf : undefined,
  });
  const isMultiProvider = summarizeModelProviders(models).isMultiProvider;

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
  const selectedOpt = canonicalEffectiveModel ? models.find((option) => option.value === canonicalEffectiveModel) : undefined;
  const selectedModelParts = effectiveModel
    ? resolveModelDisplayParts(
        selectedOpt?.label ?? effectiveModel,
        selectedOpt?.group,
        selectedOpt?.groupLabel,
        isMultiProvider,
      )
    : undefined;
  return {
    resolved,
    models,
    efforts,
    effortDisabled: efforts.length === 0,
    supportsPreset: Boolean(showAgentPreset && supportsPreset),
    modelShortText: effectiveModel
      ? formatSelectedModelLabel(models, canonicalEffectiveModel, isMultiProvider, effectiveModel)
      : '',
    ...(selectedModelParts ? { selectedModelParts } : {}),
    isMultiProvider,
    catalogKnown,
    modelKnown: isModelInCatalog(canonicalEffectiveModel),
  };
}
