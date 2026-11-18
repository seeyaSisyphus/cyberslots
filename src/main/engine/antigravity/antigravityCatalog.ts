import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { antigravityCanonicalModelId, type AntigravityCatalogModelView } from '@shared/antigravity';

import { log } from '../../log/logger';
import { retainCorruptCopy, writeJsonAtomicSync } from '../../util/atomicFile';

export interface AntigravityCatalogSnapshot {
  models: AntigravityCatalogModelView[];
  revision: number;
  cliIdentity: string;
  cliVersion?: string;
}

const catalogs = new Map<string, AntigravityCatalogSnapshot>();
let authority: string | undefined;
let persistRootDir: string | undefined;

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function catalogCacheFile(rootDir: string): string {
  return join(rootDir, 'catalog-cache.json');
}

function sanitizeDiskModels(raw: unknown): AntigravityCatalogModelView[] {
  if (!Array.isArray(raw)) return [];
  const out: AntigravityCatalogModelView[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.slug !== 'string' || !item.slug.trim()) continue;
    const efforts = Array.isArray(item.efforts)
      ? item.efforts.filter((e): e is string => typeof e === 'string' && e.length > 0)
      : [];
    out.push({
      slug: item.slug,
      ...(typeof item.displayName === 'string' && item.displayName ? { displayName: item.displayName } : {}),
      ...(typeof item.description === 'string' && item.description ? { description: item.description } : {}),
      efforts,
      ...(typeof item.defaultEffort === 'string' && item.defaultEffort ? { defaultEffort: item.defaultEffort } : {}),
      ...(typeof item.contextWindow === 'number' && Number.isFinite(item.contextWindow)
        ? { contextWindow: item.contextWindow }
        : {}),
    });
  }
  return out;
}

/** 绑定持久化目录并恢复已缓存的模型目录（冷启动免去无谓的 ACP 空会话探测）。 */
export function configureAntigravityCatalogCache(rootDir: string | undefined): void {
  if (!rootDir || persistRootDir === rootDir) return;
  persistRootDir = rootDir;
  const file = catalogCacheFile(rootDir);
  if (!existsSync(file)) return;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.entries)) {
      throw new Error('unsupported antigravity catalog cache');
    }
    for (const [cliIdentity, entry] of Object.entries(parsed.entries)) {
      if (!cliIdentity || catalogs.has(cliIdentity) || !isRecord(entry)) continue;
      const models = sanitizeDiskModels(entry.models);
      if (models.length === 0) continue;
      catalogs.set(cliIdentity, {
        models,
        revision: 1,
        cliIdentity,
        ...(typeof entry.cliVersion === 'string' && entry.cliVersion ? { cliVersion: entry.cliVersion } : {}),
      });
    }
  } catch (error) {
    retainCorruptCopy(file);
    log.warn('engine.antigravity', 'catalog cache ignored', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function flushAntigravityCatalogCache(): void {
  if (!persistRootDir) return;
  const entries: Record<string, { cliVersion?: string; models: AntigravityCatalogModelView[] }> = {};
  for (const [key, snap] of catalogs) {
    if (snap.models.length === 0) continue;
    entries[key] = {
      ...(snap.cliVersion ? { cliVersion: snap.cliVersion } : {}),
      models: snap.models.map((m) => ({ ...m, efforts: [...m.efforts] })),
    };
  }
  try {
    mkdirSync(persistRootDir, { recursive: true, mode: 0o700 });
    writeJsonAtomicSync(catalogCacheFile(persistRootDir), { version: 1, entries });
  } catch (error) {
    log.warn('engine.antigravity', 'catalog cache write failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export function setAntigravityCatalogAuthority(cliIdentity: string): void {
  authority = cliIdentity;
}

export function rememberAntigravityCatalog(
  models: AntigravityCatalogModelView[],
  cliIdentity: string,
  cliVersion?: string,
): void {
  const previous = catalogs.get(cliIdentity);
  catalogs.set(cliIdentity, {
    models: models.map((model) => ({ ...model, efforts: [...model.efforts] })),
    revision: (previous?.revision ?? 0) + 1,
    cliIdentity,
    ...(cliVersion ? { cliVersion } : previous?.cliVersion ? { cliVersion: previous.cliVersion } : {}),
  });
  flushAntigravityCatalogCache();
}

export function getAntigravityCatalog(cliIdentity?: string, expectedCliVersion?: string): AntigravityCatalogSnapshot | undefined {
  const key = cliIdentity ?? authority;
  if (!key) return undefined;
  const hit = catalogs.get(key);
  if (!hit) return undefined;
  if (expectedCliVersion && hit.cliVersion && hit.cliVersion !== expectedCliVersion) return undefined;
  return hit;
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
