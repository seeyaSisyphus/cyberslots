import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { modelDisplayLabel, modelOptionsFromWire, type ModelOption, type WireModelOption } from '@shared/modelCatalog';
import type { RemoteEngineSettingsCatalog } from '../rpc/protocol';
import type { XAgentDispatchTarget } from '@shared/xagentDispatch';

export interface EngineTargetModelInput {
  engine: string;
  modelId?: string;
  effort?: string;
  catalog: RemoteEngineSettingsCatalog;
  locale: 'zh' | 'en';
  allowEmptyDefault: boolean;
  showAgentPreset: boolean;
  followModelLabel: string;
  followEffortLabel: string;
  effortLabel?: (effort: string) => string;
}

export interface EngineTargetModelState {
  models: ModelOption[];
  efforts: ModelOption[];
  effortDisabled: boolean;
  supportsPreset: boolean;
  modelShortText: string;
}

export function xagentModelLabel(
  target: XAgentDispatchTarget,
  catalog: RemoteEngineSettingsCatalog,
  locale: 'zh' | 'en',
  followModelLabel: string,
  followEffortLabel: string,
): string {
  return deriveEngineTargetModel({
    engine: target.engine,
    modelId: target.modelId,
    effort: target.effort,
    catalog,
    locale,
    allowEmptyDefault: true,
    showAgentPreset: true,
    followModelLabel,
    followEffortLabel,
  }).modelShortText;
}

export function deriveEngineTargetModel({
  engine,
  modelId,
  effort,
  catalog,
  locale,
  allowEmptyDefault,
  showAgentPreset,
  followModelLabel,
  followEffortLabel,
  effortLabel,
}: EngineTargetModelInput): EngineTargetModelState {
  const catalogEntry = catalog[engine];
  const modelEntries = catalogEntry?.models ?? [];
  const claudeLabels = catalogEntry?.modelLabels;
  const claudeLabelOf = (modelValue: string): string =>
    modelDisplayLabel(modelValue, { claudeAliases: claudeLabels, lang: locale });
  const wireModels: WireModelOption[] = modelEntries.map((model) =>
    claudeLabels ? { ...model, label: claudeLabelOf(model.value) } : model,
  );
  const normalizedModels = modelOptionsFromWire(wireModels, {
    current: modelId ?? '',
    ...(allowEmptyDefault ? { sentinelValue: '' } : {}),
    labelFor: claudeLabels ? claudeLabelOf : undefined,
  });
  const models: ModelOption[] = allowEmptyDefault
    ? [{ value: '', label: followModelLabel }, ...normalizedModels]
    : normalizedModels;
  const selectedModel = modelId ? modelEntries.find((model) => model.value === modelId) : undefined;
  const effortValues = modelId
    ? (selectedModel?.efforts ?? [])
    : allowEmptyDefault
      ? (catalogEntry?.defaultEfforts ?? [])
      : [];
  const efforts: ModelOption[] = effortValues.map((value) => ({ value, label: effortLabel?.(value) ?? value }));
  if (effort && !efforts.some((option) => option.value === effort)) {
    efforts.push({ value: effort, label: effortLabel?.(effort) ?? effort });
  }
  if (allowEmptyDefault) efforts.unshift({ value: '', label: followEffortLabel });
  return {
    models,
    efforts,
    effortDisabled: allowEmptyDefault ? efforts.length <= 1 : efforts.length === 0,
    supportsPreset: showAgentPreset && engineSupportsAgentPreset(engine),
    modelShortText: modelId
      ? (normalizedModels.find((option) => option.value === modelId)?.label ?? modelId)
      : '',
  };
}
