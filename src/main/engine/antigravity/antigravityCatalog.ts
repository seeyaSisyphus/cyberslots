import { antigravityCanonicalModelId, type AntigravityCatalogModelView } from '@shared/antigravity';

export interface AntigravityCatalogSnapshot {
  models: AntigravityCatalogModelView[];
  revision: number;
  cliIdentity: string;
}

const catalogs = new Map<string, AntigravityCatalogSnapshot>();
let authority: string | undefined;

export function setAntigravityCatalogAuthority(cliIdentity: string): void {
  authority = cliIdentity;
}

export function rememberAntigravityCatalog(models: AntigravityCatalogModelView[], cliIdentity: string): void {
  const previous = catalogs.get(cliIdentity);
  catalogs.set(cliIdentity, {
    models: models.map((model) => ({ ...model, efforts: [...model.efforts] })),
    revision: (previous?.revision ?? 0) + 1,
    cliIdentity,
  });
}

export function getAntigravityCatalog(cliIdentity?: string): AntigravityCatalogSnapshot | undefined {
  const key = cliIdentity ?? authority;
  return key ? catalogs.get(key) : undefined;
}

export function antigravityCatalogViews(cliIdentity?: string): AntigravityCatalogModelView[] {
  return (getAntigravityCatalog(cliIdentity)?.models ?? []).map((model) => ({ ...model, efforts: [...model.efforts] }));
}

function findCatalogModel(modelId: string, cliIdentity?: string): AntigravityCatalogModelView | undefined {
  const models = getAntigravityCatalog(cliIdentity)?.models;
  if (!models) return undefined;
  const canonical = antigravityCanonicalModelId(modelId, models.map((item) => item.slug));
  return models.find((item) => item.slug === canonical);
}

export function antigravityEffortsForModel(modelId: string, cliIdentity?: string): string[] {
  const model = findCatalogModel(modelId, cliIdentity);
  return model ? [...model.efforts] : [];
}

export function antigravityEffortViewForModel(modelId: string, cliIdentity?: string): { efforts: string[]; defaultEffort?: string } | undefined {
  const model = findCatalogModel(modelId, cliIdentity);
  if (!model || model.efforts.length === 0) return undefined;
  return { efforts: [...model.efforts], ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}) };
}

export function antigravityDefaultModel(cliIdentity?: string): string {
  return getAntigravityCatalog(cliIdentity)?.models[0]?.slug ?? '';
}
