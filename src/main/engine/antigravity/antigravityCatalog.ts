import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  antigravityCanonicalModelId,
  antigravityModelKey,
  type AntigravityAccountSlotId,
  type AntigravityCatalogModelView,
} from '@shared/antigravity';

import { log } from '../../log/logger';
import { retainCorruptCopy, writeJsonAtomicSync } from '../../util/atomicFile';
import { pickReplacementModel } from '../modelHeal';
import { antigravityCliIdentity } from './resolveAntigravity';
import { agyRecord, parseAgyJsonUnknown } from './dialect/wireParse';

export interface AntigravityCatalogSnapshot {
  models: AntigravityCatalogModelView[];
  revision: number;
  cliIdentity: string;
  cliVersion?: string;
}

const catalogs = new Map<string, AntigravityCatalogSnapshot>();
let authority: string | undefined;
let persistRootDir: string | undefined;

function catalogCacheFile(rootDir: string): string {
  return join(rootDir, 'catalog-cache.json');
}

function sanitizeDiskModels(raw: unknown): AntigravityCatalogModelView[] {
  if (!Array.isArray(raw)) return [];
  const out: AntigravityCatalogModelView[] = [];
  for (const item of raw) {
    const rec = agyRecord(item);
    if (!rec || typeof rec.slug !== 'string' || !rec.slug.trim()) continue;
    const efforts = Array.isArray(rec.efforts)
      ? rec.efforts.filter((e): e is string => typeof e === 'string' && e.length > 0)
      : [];
    out.push({
      slug: rec.slug,
      ...(typeof rec.displayName === 'string' && rec.displayName ? { displayName: rec.displayName } : {}),
      ...(typeof rec.description === 'string' && rec.description ? { description: rec.description } : {}),
      efforts,
      ...(typeof rec.defaultEffort === 'string' && rec.defaultEffort ? { defaultEffort: rec.defaultEffort } : {}),
      ...(typeof rec.contextWindow === 'number' && Number.isFinite(rec.contextWindow)
        ? { contextWindow: rec.contextWindow }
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
    const parsed = agyRecord(parseAgyJsonUnknown(readFileSync(file, 'utf8')));
    const entries = parsed?.version === 1 ? agyRecord(parsed.entries) : undefined;
    if (!entries) {
      throw new Error('unsupported antigravity catalog cache');
    }
    for (const [cliIdentity, rawEntry] of Object.entries(entries)) {
      const entry = agyRecord(rawEntry);
      if (!cliIdentity || catalogs.has(cliIdentity) || !entry) continue;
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

/** 返回指定 CLI 路径与账号槽位对应的目录缓存键。 */
export function antigravityCatalogKeyForSlot(
  cliPath: string | undefined,
  slot: AntigravityAccountSlotId,
): string {
  return `${antigravityCliIdentity(cliPath)}#account-${slot}`;
}

/** 移除指定账号槽位的目录缓存并落盘（槽位被删除时调用，避免残留过期模型清单）。 */
export function forgetAntigravityCatalog(cliIdentity: string): void {
  if (!catalogs.delete(cliIdentity)) return;
  flushAntigravityCatalogCache();
}

/** 清理已不在当前受管槽位清单里的账号目录缓存（历史删号遗留兜底）。 */
export function pruneAntigravityCatalogSlots(
  cliPath: string | undefined,
  validSlots: readonly AntigravityAccountSlotId[],
): void {
  const prefix = `${antigravityCliIdentity(cliPath)}#account-`;
  const valid = new Set<number>(validSlots);
  let removed = false;
  for (const key of [...catalogs.keys()]) {
    if (!key.startsWith(prefix)) continue;
    const slot = Number(key.slice(prefix.length));
    if (Number.isInteger(slot) && !valid.has(slot)) {
      if (catalogs.delete(key)) removed = true;
    }
  }
  if (removed) flushAntigravityCatalogCache();
}

/** 查询已缓存目录是否支持目标模型：无目录或模型 id 为空时返回 `'unknown'`。 */
export function antigravityCatalogSupportsModel(
  cliIdentity: string,
  modelId: string,
): 'yes' | 'no' | 'unknown' {
  const models = getAntigravityCatalog(cliIdentity)?.models;
  if (!models || models.length === 0) return 'unknown';
  const targetKey = antigravityModelKey(modelId);
  if (!targetKey) return 'unknown';
  return models.some((m) => antigravityModelKey(m.slug) === targetKey) ? 'yes' : 'no';
}

export interface AntigravityFallbackPick {
  modelId: string;
  effort?: string;
}

function modelTokens(modelId: string): string[] {
  return antigravityModelKey(modelId)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function modelSimilarityScore(target: string | undefined, candidate: string): number {
  if (!target) return 0;
  const a = modelTokens(target);
  const b = modelTokens(candidate);
  if (a.length === 0 || b.length === 0) return 0;
  let commonPrefix = 0;
  while (commonPrefix < a.length && commonPrefix < b.length && a[commonPrefix] === b[commonPrefix]) {
    commonPrefix += 1;
  }
  const bSet = new Set(b);
  let overlap = 0;
  for (const tok of a) {
    if (bSet.has(tok)) overlap += 1;
  }
  return commonPrefix * 10 + overlap;
}

function sameAntigravityModelFamily(a: string | undefined, b: string): boolean {
  const left = (a ?? '').toLowerCase();
  const right = b.toLowerCase();
  for (const family of ['claude', 'gemini', 'gpt']) {
    if (left.includes(family)) return right.includes(family);
  }
  return false;
}

/** 从指定目录中挑出可用的替代模型与兼容思考档；目录未知或无候选时返回 undefined。 */
export function pickAntigravityFallbackModel(options: {
  cliIdentity: string;
  currentModelId?: string;
  currentEffort?: string;
  preferredModelId?: string;
  isModelUnavailable?: (modelId: string) => boolean;
}): AntigravityFallbackPick | undefined {
  const models = getAntigravityCatalog(options.cliIdentity)?.models;
  if (!models || models.length === 0) return undefined;
  const currentKey = options.currentModelId ? antigravityModelKey(options.currentModelId) : '';
  const candidates = models.filter((m) => {
    const key = antigravityModelKey(m.slug);
    if (currentKey ? key === currentKey : m.slug === options.currentModelId) return false;
    if (options.isModelUnavailable?.(m.slug)) return false;
    return true;
  });
  if (candidates.length === 0) return undefined;

  const ordered = candidates
    .map((m, idx) => ({
      m,
      idx,
      family: sameAntigravityModelFamily(options.currentModelId, m.slug) ? 1 : 0,
      sim: modelSimilarityScore(options.currentModelId, m.slug),
    }))
    .sort((a, b) => b.family - a.family || b.sim - a.sim || a.idx - b.idx)
    .map((entry) => entry.m);
  const slugs = ordered.map((m) => m.slug);
  const preferredCanonical = options.preferredModelId
    ? antigravityCanonicalModelId(options.preferredModelId, slugs)
    : undefined;
  const preferredHit = preferredCanonical && slugs.includes(preferredCanonical) ? preferredCanonical : undefined;
  const pickedSlug = pickReplacementModel(options.currentModelId, preferredHit, slugs);
  if (!pickedSlug) return undefined;

  const pickedModel = ordered.find((m) => m.slug === pickedSlug);
  let effort = options.currentEffort;
  if (pickedModel && pickedModel.efforts.length > 0 && effort && !pickedModel.efforts.includes(effort)) {
    effort = pickedModel.defaultEffort && pickedModel.efforts.includes(pickedModel.defaultEffort)
      ? pickedModel.defaultEffort
      : pickedModel.efforts[0];
  }
  return { modelId: pickedSlug, ...(effort !== undefined ? { effort } : {}) };
}

export interface AntigravitySlotModelFallback {
  fromModelId: string;
  toModelId: string;
  toEffort?: string;
  available: string[];
}

/**
 * 判断目标账号槽位是否明确不支持原模型（目录明确不含或已被标记不可用）；
 * 是则从该槽位已知目录中挑选兼容替代模型。
 */
export function resolveAntigravitySlotModelFallback(options: {
  cliPath: string | undefined;
  targetSlot: AntigravityAccountSlotId;
  modelId: string;
  effort?: string;
  preferredModelId?: string;
  isSlotModelUnavailable?: (slot: AntigravityAccountSlotId, modelId: string) => boolean;
}): AntigravitySlotModelFallback | undefined {
  if (!options.modelId) return undefined;
  const key = antigravityCatalogKeyForSlot(options.cliPath, options.targetSlot);
  const support = antigravityCatalogSupportsModel(key, options.modelId);
  const blocked = options.isSlotModelUnavailable?.(options.targetSlot, options.modelId) === true;
  if (support !== 'no' && !blocked) return undefined;
  const pick = pickAntigravityFallbackModel({
    cliIdentity: key,
    currentModelId: options.modelId,
    currentEffort: options.effort,
    preferredModelId: options.preferredModelId,
    isModelUnavailable: options.isSlotModelUnavailable
      ? (slug) => options.isSlotModelUnavailable!(options.targetSlot, slug)
      : undefined,
  });
  if (!pick) return undefined;
  const available = antigravityCatalogViews(key).map((m) => m.slug);
  return {
    fromModelId: options.modelId,
    toModelId: pick.modelId,
    ...(pick.effort !== options.effort ? { toEffort: pick.effort } : {}),
    available,
  };
}
