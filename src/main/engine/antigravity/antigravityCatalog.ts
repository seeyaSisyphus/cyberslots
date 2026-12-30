import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  antigravityCanonicalModelId,
  antigravityModelKey,
  isAntigravityAccountSlot,
  type AntigravityAccountSlotId,
  type AntigravityAccountTierInfo,
  type AntigravityCatalogModelView,
} from '@shared/antigravity';

import { log } from '../../log/logger';
import { retainCorruptCopy, writeJsonAtomicSync } from '../../util/atomicFile';
import { pickReplacementModel } from '../modelHeal';
import { antigravityCliIdentity, cachedAntigravityVersion } from './resolveAntigravity';
import { agyRecord, parseAgyJsonUnknown } from './dialect/wireParse';

export interface AntigravityCatalogSnapshot {
  models: AntigravityCatalogModelView[];
  revision: number;
  cliIdentity: string;
  cliVersion?: string;
  /** 官方 ACP `session/new` 返回的 `_meta.antigravity.tier`（如 `g1-pro-tier` / `g1-ultra-tier` / `free-tier`）。 */
  tier?: AntigravityAccountTierInfo;
}

interface StandaloneTierEntry {
  tier: AntigravityAccountTierInfo;
  cliVersion?: string;
}

export interface AntigravityCatalogChangeEvent {
  kind: 'updated' | 'forgotten' | 'pruned';
  cliIdentity?: string;
  slot?: AntigravityAccountSlotId;
  hadPrevious: boolean;
}

export interface AntigravityCatalogForgetEvent {
  cliIdentity?: string;
  slot?: AntigravityAccountSlotId;
  cliPrefix?: string;
  validSlots?: ReadonlySet<number>;
}

const catalogs = new Map<string, AntigravityCatalogSnapshot>();
/** 独立轻量的官方 `tier` 缓存：支持在尚无完整目录（如 `session/load` 缺矩阵或刚失效目录）时仍保留官方档位，且随 CLI 版本失效。 */
const standaloneTiers = new Map<string, StandaloneTierEntry>();
const catalogChangeListeners = new Set<(event: AntigravityCatalogChangeEvent) => void>();
const catalogForgetListeners = new Set<(event: AntigravityCatalogForgetEvent) => void>();
let authority: string | undefined;
let persistRootDir: string | undefined;

function slotFromCatalogKey(cliIdentity: string | undefined): AntigravityAccountSlotId | undefined {
  if (!cliIdentity) return undefined;
  const idx = cliIdentity.lastIndexOf('#account-');
  if (idx < 0) return undefined;
  const slot = Number(cliIdentity.slice(idx + '#account-'.length));
  return isAntigravityAccountSlot(slot) ? slot : undefined;
}

/** 订阅 Antigravity 任意槽位目录缓存变化（用于及时作废跨引擎聚合目录与远端单槽缓存）。 */
export function onAntigravityCatalogChanged(
  listener: (event: AntigravityCatalogChangeEvent) => void,
): () => void {
  catalogChangeListeners.add(listener);
  return () => {
    catalogChangeListeners.delete(listener);
  };
}

/** 订阅槽位目录失效/修剪通知（即使此前尚未落盘缓存也会触发，供探针层及时作废在途请求与失败冷却）。 */
export function onAntigravityCatalogForgotten(
  listener: (event: AntigravityCatalogForgetEvent) => void,
): () => void {
  catalogForgetListeners.add(listener);
  return () => {
    catalogForgetListeners.delete(listener);
  };
}

function notifyAntigravityCatalogChanged(event: AntigravityCatalogChangeEvent): void {
  for (const listener of [...catalogChangeListeners]) {
    try {
      listener(event);
    } catch (error) {
      log.warn('engine.antigravity', 'catalog change listener failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

function notifyAntigravityCatalogForgotten(event: AntigravityCatalogForgetEvent): void {
  for (const listener of [...catalogForgetListeners]) {
    try {
      listener(event);
    } catch (error) {
      log.warn('engine.antigravity', 'catalog forget listener failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

function catalogCacheFile(rootDir: string): string {
  return join(rootDir, 'catalog-cache.json');
}

function sanitizeDiskTier(raw: unknown): AntigravityAccountTierInfo | undefined {
  const rec = agyRecord(raw);
  if (!rec) return undefined;
  const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : undefined;
  const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : undefined;
  if (!id && !name) return undefined;
  return {
    ...(id ? { id } : {}),
    ...(name ? { name } : {}),
  };
}

function sameTier(a: AntigravityAccountTierInfo | undefined, b: AntigravityAccountTierInfo | undefined): boolean {
  return a?.id === b?.id && a?.name === b?.name;
}

function sameModelKeySet(
  a: readonly Pick<AntigravityCatalogModelView, 'slug'>[],
  b: readonly Pick<AntigravityCatalogModelView, 'slug'>[],
): boolean {
  const setA = new Set(a.map((m) => antigravityModelKey(m.slug)).filter(Boolean));
  const setB = new Set(b.map((m) => antigravityModelKey(m.slug)).filter(Boolean));
  if (setA.size !== setB.size) return false;
  for (const key of setA) {
    if (!setB.has(key)) return false;
  }
  return true;
}

function sameCatalogModels(
  a: readonly AntigravityCatalogModelView[],
  b: readonly AntigravityCatalogModelView[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.slug !== right.slug ||
      left.displayName !== right.displayName ||
      left.description !== right.description ||
      left.defaultEffort !== right.defaultEffort ||
      left.contextWindow !== right.contextWindow ||
      left.efforts.length !== right.efforts.length
    ) {
      return false;
    }
    for (let j = 0; j < left.efforts.length; j += 1) {
      if (left.efforts[j] !== right.efforts[j]) return false;
    }
  }
  return true;
}

function cloneSnapshot(snap: AntigravityCatalogSnapshot): AntigravityCatalogSnapshot {
  return {
    ...snap,
    models: snap.models.map((m) => ({ ...m, efforts: [...m.efforts] })),
    ...(snap.tier ? { tier: { ...snap.tier } } : {}),
  };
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
      const tier = sanitizeDiskTier(entry.tier);
      const entryCliVersion = typeof entry.cliVersion === 'string' && entry.cliVersion ? entry.cliVersion : undefined;
      catalogs.set(cliIdentity, {
        models,
        revision: 1,
        cliIdentity,
        ...(entryCliVersion ? { cliVersion: entryCliVersion } : {}),
        ...(tier ? { tier } : {}),
      });
      if (tier && !standaloneTiers.has(cliIdentity)) {
        standaloneTiers.set(cliIdentity, {
          tier: { ...tier },
          ...(entryCliVersion ? { cliVersion: entryCliVersion } : {}),
        });
      }
    }
    const rawTiers = agyRecord(parsed?.tiers);
    if (rawTiers) {
      for (const [cliIdentity, rawTier] of Object.entries(rawTiers)) {
        if (!cliIdentity || standaloneTiers.has(cliIdentity)) continue;
        const rec = agyRecord(rawTier);
        const tier = sanitizeDiskTier(rec);
        const tierCliVersion =
          rec && typeof rec.cliVersion === 'string' && rec.cliVersion.trim() ? rec.cliVersion.trim() : undefined;
        if (tier) {
          standaloneTiers.set(cliIdentity, {
            tier,
            ...(tierCliVersion ? { cliVersion: tierCliVersion } : {}),
          });
        }
      }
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
  const entries: Record<
    string,
    { cliVersion?: string; tier?: AntigravityAccountTierInfo; models: AntigravityCatalogModelView[] }
  > = {};
  for (const [key, snap] of catalogs) {
    if (snap.models.length === 0) continue;
    entries[key] = {
      ...(snap.cliVersion ? { cliVersion: snap.cliVersion } : {}),
      ...(snap.tier ? { tier: { ...snap.tier } } : {}),
      models: snap.models.map((m) => ({ ...m, efforts: [...m.efforts] })),
    };
  }
  const extraTiers: Record<string, AntigravityAccountTierInfo & { cliVersion?: string }> = {};
  for (const [key, entry] of standaloneTiers) {
    if (!entries[key]) {
      extraTiers[key] = {
        ...entry.tier,
        ...(entry.cliVersion ? { cliVersion: entry.cliVersion } : {}),
      };
    }
  }
  try {
    mkdirSync(persistRootDir, { recursive: true, mode: 0o700 });
    writeJsonAtomicSync(catalogCacheFile(persistRootDir), {
      version: 1,
      entries,
      ...(Object.keys(extraTiers).length > 0 ? { tiers: extraTiers } : {}),
    });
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
  tier?: AntigravityAccountTierInfo,
  options?: { skipIfUnchanged?: boolean },
): void {
  const previous = catalogs.get(cliIdentity);
  const versionChanged = Boolean(cliVersion && previous?.cliVersion && previous.cliVersion !== cliVersion);
  const prevByKey = new Map<string, AntigravityCatalogModelView>();
  if (!versionChanged) {
    for (const prevModel of previous?.models ?? []) {
      const key = antigravityModelKey(prevModel.slug);
      if (key) prevByKey.set(key, prevModel);
    }
  }
  // 混合矩阵下非初始非 variant 模型在普通 session/new 中可能返回 efforts: []；
  // 合并既有同模型的 efforts / defaultEffort / contextWindow / displayName / description，避免被动同步把已有能力信息抹空。
  const nextModels: AntigravityCatalogModelView[] = models.map((model) => {
    const prev = prevByKey.get(antigravityModelKey(model.slug));
    const efforts =
      model.efforts.length > 0
        ? [...model.efforts]
        : prev && prev.efforts.length > 0
          ? [...prev.efforts]
          : [];
    const defaultEffort =
      model.defaultEffort ??
      (prev?.defaultEffort && (efforts.length === 0 || efforts.includes(prev.defaultEffort))
        ? prev.defaultEffort
        : undefined);
    const displayName = model.displayName ?? prev?.displayName;
    const description = model.description ?? prev?.description;
    const contextWindow = model.contextWindow ?? prev?.contextWindow;
    return {
      slug: model.slug,
      ...(displayName ? { displayName } : {}),
      ...(description ? { description } : {}),
      efforts,
      ...(defaultEffort ? { defaultEffort } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    };
  });
  const nextCliVersion = cliVersion || previous?.cliVersion;
  const standalone = standaloneTiers.get(cliIdentity);
  const standaloneVersionMismatch = Boolean(
    cliVersion && standalone?.cliVersion && standalone.cliVersion !== cliVersion,
  );
  const fallbackTier = versionChanged
    ? undefined
    : previous
      ? previous.tier && sameModelKeySet(previous.models, nextModels)
        ? { ...previous.tier }
        : undefined
      : standalone && !standaloneVersionMismatch
        ? { ...standalone.tier }
        : undefined;
  const nextTier = sanitizeDiskTier(tier) ?? fallbackTier;

  if (
    options?.skipIfUnchanged &&
    previous &&
    sameCatalogModels(previous.models, nextModels) &&
    previous.cliVersion === nextCliVersion &&
    sameTier(previous.tier, nextTier)
  ) {
    return;
  }

  if (nextTier) {
    standaloneTiers.set(cliIdentity, {
      tier: { ...nextTier },
      ...(nextCliVersion ? { cliVersion: nextCliVersion } : {}),
    });
  } else {
    standaloneTiers.delete(cliIdentity);
  }

  catalogs.set(cliIdentity, {
    models: nextModels,
    revision: (previous?.revision ?? 0) + 1,
    cliIdentity,
    ...(nextCliVersion ? { cliVersion: nextCliVersion } : {}),
    ...(nextTier ? { tier: nextTier } : {}),
  });
  flushAntigravityCatalogCache();
  notifyAntigravityCatalogChanged({
    kind: 'updated',
    cliIdentity,
    slot: slotFromCatalogKey(cliIdentity),
    hadPrevious: previous !== undefined,
  });
}

/** 仅刷新官方 `tier` 元数据（供 `session/resume`/`session/load` 等未重拉完整矩阵的场景被动回填，无既有目录时也保活在独立表）。 */
export function rememberAntigravityCatalogTier(
  cliIdentity: string,
  tier: AntigravityAccountTierInfo | undefined,
  cliVersion?: string,
): void {
  const clean = sanitizeDiskTier(tier);
  if (!clean) return;
  const previous = catalogs.get(cliIdentity);
  const prevStandalone = standaloneTiers.get(cliIdentity);
  const nextCliVersion = cliVersion || previous?.cliVersion || prevStandalone?.cliVersion;
  const prevTier = previous?.tier ?? prevStandalone?.tier;
  if (sameTier(prevTier, clean) && (!nextCliVersion || prevStandalone?.cliVersion === nextCliVersion)) return;
  standaloneTiers.set(cliIdentity, {
    tier: { ...clean },
    ...(nextCliVersion ? { cliVersion: nextCliVersion } : {}),
  });
  if (previous && (!cliVersion || !previous.cliVersion || previous.cliVersion === cliVersion)) {
    catalogs.set(cliIdentity, {
      ...previous,
      revision: previous.revision + 1,
      tier: { ...clean },
    });
  }
  flushAntigravityCatalogCache();
}

export function getAntigravityCatalogTier(
  cliIdentity?: string,
  expectedCliVersion?: string,
): AntigravityAccountTierInfo | undefined {
  const key = cliIdentity ?? authority;
  if (!key) return undefined;
  const hit = catalogs.get(key);
  if (expectedCliVersion && hit?.cliVersion && hit.cliVersion !== expectedCliVersion) return undefined;
  if (hit?.tier) return { ...hit.tier };
  const standalone = standaloneTiers.get(key);
  if (!standalone) return undefined;
  if (expectedCliVersion && standalone.cliVersion && standalone.cliVersion !== expectedCliVersion) return undefined;
  return { ...standalone.tier };
}

export function getAntigravityCatalog(cliIdentity?: string, expectedCliVersion?: string): AntigravityCatalogSnapshot | undefined {
  const key = cliIdentity ?? authority;
  if (!key) return undefined;
  const hit = catalogs.get(key);
  if (!hit) return undefined;
  if (expectedCliVersion && hit.cliVersion && hit.cliVersion !== expectedCliVersion) return undefined;
  return cloneSnapshot(hit);
}

export function antigravityCatalogViews(cliIdentity?: string, expectedCliVersion?: string): AntigravityCatalogModelView[] {
  return (getAntigravityCatalog(cliIdentity, expectedCliVersion)?.models ?? []).map((model) => ({
    ...model,
    efforts: [...model.efforts],
  }));
}

function findCatalogModel(
  modelId: string,
  cliIdentity?: string,
  expectedCliVersion?: string,
): AntigravityCatalogModelView | undefined {
  const models = getAntigravityCatalog(cliIdentity, expectedCliVersion)?.models;
  if (!models) return undefined;
  const canonical = antigravityCanonicalModelId(modelId, models.map((item) => item.slug));
  const exact = models.find((item) => item.slug === canonical);
  if (exact) return exact;
  const key = antigravityModelKey(modelId);
  return key ? models.find((item) => antigravityModelKey(item.slug) === key) : undefined;
}

export function antigravityEffortsForModel(
  modelId: string,
  cliIdentity?: string,
  expectedCliVersion?: string,
): string[] {
  const model = findCatalogModel(modelId, cliIdentity, expectedCliVersion);
  return model ? [...model.efforts] : [];
}

export function antigravityEffortViewForModel(
  modelId: string,
  cliIdentity?: string,
  expectedCliVersion?: string,
): { efforts: string[]; defaultEffort?: string } | undefined {
  const model = findCatalogModel(modelId, cliIdentity, expectedCliVersion);
  if (!model || model.efforts.length === 0) return undefined;
  return { efforts: [...model.efforts], ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}) };
}

export function antigravityDefaultModel(cliIdentity?: string, expectedCliVersion?: string): string {
  return getAntigravityCatalog(cliIdentity, expectedCliVersion)?.models[0]?.slug ?? '';
}

/** 返回指定 CLI 路径与账号槽位对应的目录缓存键。 */
export function antigravityCatalogKeyForSlot(
  cliPath: string | undefined,
  slot: AntigravityAccountSlotId,
): string {
  return `${antigravityCliIdentity(cliPath)}#account-${slot}`;
}

/** 移除指定账号槽位的目录与独立档位缓存并落盘（槽位被删除/重登/权益变更时调用）。 */
export function forgetAntigravityCatalog(cliIdentity: string): void {
  const slot = slotFromCatalogKey(cliIdentity);
  notifyAntigravityCatalogForgotten({ cliIdentity, ...(slot !== undefined ? { slot } : {}) });
  const removedCatalog = catalogs.delete(cliIdentity);
  const removedTier = standaloneTiers.delete(cliIdentity);
  if (!removedCatalog && !removedTier) return;
  flushAntigravityCatalogCache();
  notifyAntigravityCatalogChanged({
    kind: 'forgotten',
    cliIdentity,
    slot,
    hadPrevious: true,
  });
}

/** 清理已不在当前受管槽位清单里的账号目录与独立档位缓存（历史删号遗留兜底）。 */
export function pruneAntigravityCatalogSlots(
  cliPath: string | undefined,
  validSlots: readonly AntigravityAccountSlotId[],
): void {
  const prefix = `${antigravityCliIdentity(cliPath)}#account-`;
  const valid = new Set<number>(validSlots);
  notifyAntigravityCatalogForgotten({ cliPrefix: prefix, validSlots: valid });
  let removed = false;
  for (const key of new Set([...catalogs.keys(), ...standaloneTiers.keys()])) {
    if (!key.startsWith(prefix)) continue;
    const slot = Number(key.slice(prefix.length));
    if (Number.isInteger(slot) && !valid.has(slot)) {
      if (catalogs.delete(key)) removed = true;
      if (standaloneTiers.delete(key)) removed = true;
    }
  }
  if (removed) {
    flushAntigravityCatalogCache();
    notifyAntigravityCatalogChanged({ kind: 'pruned', hadPrevious: true });
  }
}

/** 查询已缓存目录是否支持目标模型：无目录、CLI 版本失配或模型 id 为空时返回 `'unknown'`。 */
export function antigravityCatalogSupportsModel(
  cliIdentity: string,
  modelId: string,
  expectedCliVersion?: string,
): 'yes' | 'no' | 'unknown' {
  const models = getAntigravityCatalog(cliIdentity, expectedCliVersion)?.models;
  if (!models || models.length === 0) return 'unknown';
  const targetKey = antigravityModelKey(modelId);
  if (!targetKey) return 'unknown';
  return models.some((m) => antigravityModelKey(m.slug) === targetKey) ? 'yes' : 'no';
}

/** 纯内存跨槽位查找模型展示名（零磁盘探测 / 零 PATH 解析，供热路径无 authority 或仅槽 2+ 时兜底）。 */
export function peekAnyAntigravityCatalogDisplayName(modelId: string | undefined): string | undefined {
  if (!modelId) return undefined;
  const targetKey = antigravityModelKey(modelId);
  if (!targetKey) return undefined;
  for (const snap of catalogs.values()) {
    for (const model of snap.models) {
      if (antigravityModelKey(model.slug) === targetKey && model.displayName) {
        return model.displayName;
      }
    }
  }
  return undefined;
}

/** 从同 CLI 任意已缓存账号目录中查找模型展示名（供跨槽 `/usage` 模型清单匹配，如 `Orchestrator (Carbon)`）。 */
export function findAntigravityCatalogDisplayName(
  cliPath: string | undefined,
  modelId: string | undefined,
  expectedCliVersion?: string,
): string | undefined {
  if (!modelId) return undefined;
  const targetKey = antigravityModelKey(modelId);
  if (!targetKey) return undefined;
  const prefix = `${antigravityCliIdentity(cliPath)}#account-`;
  for (const [key, snap] of catalogs) {
    if (!key.startsWith(prefix)) continue;
    if (expectedCliVersion && snap.cliVersion && snap.cliVersion !== expectedCliVersion) continue;
    for (const model of snap.models) {
      if (antigravityModelKey(model.slug) === targetKey && model.displayName) {
        return model.displayName;
      }
    }
  }
  return undefined;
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
  expectedCliVersion?: string;
  isModelUnavailable?: (modelId: string) => boolean;
}): AntigravityFallbackPick | undefined {
  const models = getAntigravityCatalog(options.cliIdentity, options.expectedCliVersion)?.models;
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
  expectedCliVersion?: string;
  isSlotModelUnavailable?: (slot: AntigravityAccountSlotId, modelId: string) => boolean;
}): AntigravitySlotModelFallback | undefined {
  if (!options.modelId) return undefined;
  const expectedCliVersion = options.expectedCliVersion ?? cachedAntigravityVersion(options.cliPath);
  const key = antigravityCatalogKeyForSlot(options.cliPath, options.targetSlot);
  const support = antigravityCatalogSupportsModel(key, options.modelId, expectedCliVersion);
  const blocked = options.isSlotModelUnavailable?.(options.targetSlot, options.modelId) === true;
  if (support !== 'no' && !blocked) return undefined;
  const pick = pickAntigravityFallbackModel({
    cliIdentity: key,
    currentModelId: options.modelId,
    currentEffort: options.effort,
    preferredModelId: options.preferredModelId,
    expectedCliVersion,
    isModelUnavailable: options.isSlotModelUnavailable
      ? (slug) => options.isSlotModelUnavailable!(options.targetSlot, slug)
      : undefined,
  });
  if (!pick) return undefined;
  const available = antigravityCatalogViews(key, expectedCliVersion).map((m) => m.slug);
  return {
    fromModelId: options.modelId,
    toModelId: pick.modelId,
    ...(pick.effort !== options.effort ? { toEffort: pick.effort } : {}),
    available,
  };
}
