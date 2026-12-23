import type { DshCatalog, OpencodeCatalog } from '@shared/types';

export function preserveOpencodeCatalogResult(catalog: OpencodeCatalog, previous: OpencodeCatalog | null): OpencodeCatalog {
  if (!catalog.error) return catalog;
  return {
    ...catalog,
    models: previous?.models ?? catalog.models,
    defaults: previous?.defaults ?? catalog.defaults,
    defaultModel: previous?.defaultModel ?? catalog.defaultModel,
  };
}

export function opencodeCatalogFailure(message: string, previous: OpencodeCatalog | null): OpencodeCatalog {
  return {
    models: previous?.models ?? [],
    defaults: previous?.defaults ?? {},
    ...(previous?.defaultModel !== undefined ? { defaultModel: previous.defaultModel } : {}),
    error: message,
  };
}

export function preserveCatalogModelsOnError<T extends { models: M; error?: string }, M>(
  catalog: T,
  previousModels: M,
): T {
  if (!catalog.error) return catalog;
  return { ...catalog, models: previousModels };
}

export function catalogFailure<M>(message: string, previousModels: M): { models: M; error: string } {
  return { models: previousModels, error: message };
}

export function preserveDshCatalogResult(catalog: DshCatalog, previous: DshCatalog | null): DshCatalog {
  if (!catalog.error || !previous) return catalog;
  return {
    ...catalog,
    models: previous.models,
    presets: previous.presets,
    ...(previous.presetsDegraded !== undefined ? { presetsDegraded: previous.presetsDegraded } : {}),
    ...(previous.defaultSelection !== undefined ? { defaultSelection: previous.defaultSelection } : {}),
  };
}

export function dshCatalogFailure(message: string, previous: DshCatalog | null): DshCatalog {
  return preserveDshCatalogResult({
    models: [],
    presets: [{ id: 'standard' }, { id: 'minimal' }],
    error: message,
  }, previous);
}
