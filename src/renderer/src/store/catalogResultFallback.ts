import { createDshStaticPresetFallback } from '@shared/dshPresets';
import type { DshCatalog, OpencodeCatalog } from '@shared/types';

export function preserveOpencodeCatalogResult(catalog: OpencodeCatalog, previous: OpencodeCatalog | null): OpencodeCatalog {
  if (!catalog.error) return catalog;
  const keepModels = previous != null && Array.isArray(previous.models) && previous.models.length > 0;
  const { defaultModel: _catalogDefaultModel, ...rest } = catalog;
  const hasPrevDefaults = previous?.defaults != null && typeof previous.defaults === 'object';
  const defaults = keepModels
    ? (hasPrevDefaults ? previous.defaults : {})
    : (catalog.defaults != null && typeof catalog.defaults === 'object' ? catalog.defaults : {});
  const defaultModel = keepModels ? previous.defaultModel : catalog.defaultModel;
  return {
    ...rest,
    models: keepModels ? previous.models : (Array.isArray(catalog.models) ? catalog.models : []),
    defaults,
    ...(defaultModel !== undefined ? { defaultModel } : {}),
  };
}

export function opencodeCatalogFailure(message: string, previous: OpencodeCatalog | null): OpencodeCatalog {
  return preserveOpencodeCatalogResult({
    models: [],
    defaults: {},
    error: message,
  }, previous);
}

export function preserveCatalogModelsOnError<T extends { models: M; error?: string }, M>(
  catalog: T,
  previousModels: M,
): T {
  if (!catalog.error) return catalog;
  const keepPrevious = Array.isArray(previousModels) ? previousModels.length > 0 : previousModels != null;
  return keepPrevious ? { ...catalog, models: previousModels } : catalog;
}

export function catalogFailure<M>(message: string, previousModels: M): { models: M; error: string } {
  return { models: previousModels, error: message };
}

export function preserveDshCatalogResult(catalog: DshCatalog, previous: DshCatalog | null): DshCatalog {
  if (!catalog.error) return catalog;
  const prev = previous ?? null;
  const keepModels = prev != null && Array.isArray(prev.models) && prev.models.length > 0;
  const hasPrevPresets = prev != null && Array.isArray(prev.presets) && prev.presets.length > 0;
  const hasIncomingPresets = Array.isArray(catalog.presets) && catalog.presets.length > 0;
  // 仅当旧 presets 属弱态（降级或静态兜底）且新响应显式标注来自 agentPresets/list（live 且无降级）时，采纳新清单。
  const prevPresetsWeak = prev != null && (Boolean(prev.presetsDegraded) || prev.presetsSource === 'fallback');
  const incomingPresetsLive = hasIncomingPresets && !catalog.presetsDegraded && catalog.presetsSource === 'live';
  const keepPresets = hasPrevPresets && !(prevPresetsWeak && incomingPresetsLive);
  const useStaticFallback = !keepPresets && !hasIncomingPresets;
  const {
    presetsDegraded: _catalogPresetsDegraded,
    presetsSource: _catalogPresetsSource,
    defaultSelection: _catalogDefaultSelection,
    ...rest
  } = catalog;
  const presets = keepPresets
    ? prev.presets
    : (hasIncomingPresets ? catalog.presets : createDshStaticPresetFallback());
  const presetsDegraded = keepPresets ? prev.presetsDegraded : catalog.presetsDegraded;
  const presetsSource = keepPresets
    ? prev.presetsSource
    : (useStaticFallback ? 'fallback' : catalog.presetsSource);
  const defaultSelection = keepModels ? prev.defaultSelection : catalog.defaultSelection;
  return {
    ...rest,
    models: keepModels ? prev.models : (Array.isArray(catalog.models) ? catalog.models : []),
    presets,
    ...(presetsDegraded !== undefined ? { presetsDegraded } : {}),
    ...(presetsSource !== undefined ? { presetsSource } : {}),
    ...(defaultSelection !== undefined ? { defaultSelection } : {}),
  };
}

export function dshCatalogFailure(message: string, previous: DshCatalog | null): DshCatalog {
  return preserveDshCatalogResult({
    models: [],
    presets: createDshStaticPresetFallback(),
    presetsSource: 'fallback',
    error: message,
  }, previous);
}

/** 信号重拉推送（无 error）时保留既有健康 live presets，避免瞬态 fallback/降级广播冲掉已就绪清单。 */
export function mergeDshCatalogUpdate(catalog: DshCatalog, previous: DshCatalog | null): DshCatalog {
  const prevHasLivePresets =
    previous != null
    && Array.isArray(previous.presets)
    && previous.presets.length > 0
    && !previous.presetsDegraded
    && previous.presetsSource === 'live';
  const incomingPresetsWeak = catalog.presetsSource === 'fallback' || Boolean(catalog.presetsDegraded);
  if (!incomingPresetsWeak || !prevHasLivePresets) return catalog;
  const { presetsDegraded: _dropDegraded, ...rest } = catalog;
  return {
    ...rest,
    presets: previous.presets,
    presetsSource: 'live',
  };
}
