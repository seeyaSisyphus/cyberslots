/**
 * engineCatalogFacade — 跨引擎「可用性 + 模型/思考档/preset 目录」聚合门面（单一真源）。
 *
 * 从 `remote/rpcHandler` 抽离并收敛：手机端 `engine.settingsCatalog` 与跨引擎 Subagent
 * `XAgent` 模型选择共用同一套分段探测、独立超时预算、60s SWR 缓存、单飞合流、
 * 黑名单/世代防竞态作废与自愈语义（契约 202）。
 *
 * 依赖方向（D3 守卫）：位于 `src/main/engine`，不反向依赖 `src/main/remote/**`；
 * Antigravity 多槽预热函数由调用方经 {@link EngineCatalogDeps.warmAntigravity} 注入。
 */
import { BoundedLruCache } from '@shared/boundedCache';
import { antigravityAccountPoolSupported, antigravityCanonicalModelId, type AntigravityAccountSlotId } from '@shared/antigravity';
import { claudeModelLabel } from '@shared/claudeModelLabels';
import type { PiCatalogSnapshot } from '@shared/ipc';
import type {
  AppSettings,
  EngineConfigsSnapshot,
  EngineId,
  KimiCatalogModel,
  SessionMeta,
} from '@shared/types';
import { ENGINE_LABELS } from '@shared/types';
import { BUILT_IN_ENGINE_IDS, engineManifest, isCustomAcpEngine, kimiKapCatalogAvailable } from '@shared/engines';
import { mergeEngineAvailabilityFromSnapshot } from '@shared/engineAvailability';
import {
  collectProviderNames,
  hiddenModelSlugs,
  modelProviderLabel,
  modelVisibilitySpec,
  stripProviderPrefix,
  stripSlugPrefix,
} from '@shared/modelCatalog';
import {
  canonicalizeEngineModelIds,
  engineDefaultEfforts,
  engineModelDefault,
  engineModelDefaultEffort,
  enumerateEngineVisibilityRows,
  modelDisplayLabel,
  type EngineModelSource,
} from '@shared/engineModelCatalog';
import type {
  EngineInfo,
  RemoteEngineModelOption,
  RemoteEngineSettingsCatalog,
} from '@shared/remote';

import { readEngineConfigs } from '../config/engineConfigs';
import {
  engineConfigProbeKey,
  engineProbeStore,
  type EngineProbeCell,
  type EngineProbeLoadResult,
  type EngineProbeOpts,
} from '../config/engineProbeStore';
import { codexProviderCatalogsWithActiveProfile, peekCodexProviderCatalogModels } from '../config/codexProviders';
import type { SettingsStore } from '../config/settings';
import { L, mainLang } from '../i18n';
import { log } from '../log/logger';
import { withTimeout } from '../util/async';
import type { SessionAccountRecovery } from './engineAccountRecovery';
import { enginePlugin, type EffortProviderHosts, type EffortView } from './plugins';
import { fetchOmpCatalogCached, peekOmpCatalogCached } from './ompShared/resolveOmp';
import { getPiCatalog } from './pi/piCatalog';
import { piCatalogSnapshotFromProbe, warmPiCatalog } from './pi/piCatalogProbe';
import type { OpencodeServerHost } from './opencode/OpencodeServerHost';
import type { DshCatalogService } from './dsh/DshCatalog';
import type { KapServerHost } from './kimi/KapServerHost';

import {
  getAntigravityCatalog,
  peekAnyAntigravityCatalogDisplayName,
  type AntigravitySlotModelFallback,
} from './antigravity/antigravityCatalog';
export {
  antigravityCatalogKeyForSlot,
  antigravityCatalogViews,
  pickAntigravityFallbackModel,
  resolveAntigravitySlotModelFallback,
  type AntigravitySlotModelFallback,
} from './antigravity/antigravityCatalog';

export function formatAntigravityInvalidatedMigrationNotice(
  fromLabel: string,
  toLabel: string,
  reason: 'removed' | 'logged-out' | 'unusable',
  fallback: AntigravitySlotModelFallback | undefined,
): string {
  const reasonZh = reason === 'removed' ? '已移除' : reason === 'logged-out' ? '已退出登录' : '已不可用';
  const reasonEn = reason === 'removed' ? 'was removed' : reason === 'logged-out' ? 'was signed out' : 'became unavailable';
  return fallback
    ? L(
        `⚠ Antigravity ${fromLabel} ${reasonZh}，已自动将该会话迁移到 ${toLabel}；因原模型 ${fallback.fromModelId} 不可用，已自动回退为 ${fallback.toModelId}，并携带本地上下文继续。`,
        `⚠ Antigravity ${fromLabel} ${reasonEn}. Migrated this session to ${toLabel} and fell back from unsupported model ${fallback.fromModelId} to ${fallback.toModelId} with local context.`,
      )
    : L(
        `⚠ Antigravity ${fromLabel} ${reasonZh}，已自动将该会话迁移到 ${toLabel}，并携带本地上下文继续。`,
        `⚠ Antigravity ${fromLabel} ${reasonEn}. Automatically migrated this session to ${toLabel} with local context.`,
      );
}

export function formatAntigravityPreStartMigrationNotice(
  fromLabel: string,
  toLabel: string,
  fallback: AntigravitySlotModelFallback | undefined,
): string {
  return fallback
    ? L(
        `⚠ Antigravity ${fromLabel} 不可用或已被移除，已自动切换到 ${toLabel}，并因原模型 ${fallback.fromModelId} 在新账号不可用自动回退为 ${fallback.toModelId}。`,
        `⚠ Antigravity ${fromLabel} is unavailable or removed. Switched to ${toLabel} and fell back from unsupported model ${fallback.fromModelId} to ${fallback.toModelId}.`,
      )
    : L(
        `⚠ Antigravity ${fromLabel} 不可用或已被移除，已自动切换到 ${toLabel} 并交接上下文。`,
        `⚠ Antigravity ${fromLabel} is unavailable or removed. Automatically switched to ${toLabel} and handed over context.`,
      );
}
type AntigravityCommitRecovery = Partial<
  Pick<SessionAccountRecovery, 'hasRestrictedSlot' | 'isSlotUsable' | 'isSlotModelUnavailable' | 'isAutoSwitchExcluded'>
>;

export function isAntigravitySlotValidForCommit(
  recovery: AntigravityCommitRecovery | undefined,
  slot: AntigravityAccountSlotId,
  modelId?: string,
): boolean {
  if (!recovery) return true;
  if (recovery.hasRestrictedSlot?.()) return false;
  if (recovery.isSlotUsable && !recovery.isSlotUsable(slot)) return false;
  if (recovery.isAutoSwitchExcluded?.(slot)) return false;
  if (modelId && recovery.isSlotModelUnavailable?.(slot, modelId)) return false;
  return true;
}

export function assertAntigravitySlotValidForHandover(
  recovery: AntigravityCommitRecovery | undefined,
  slot: AntigravityAccountSlotId,
  allowSkip: boolean,
): boolean {
  if (isAntigravitySlotValidForCommit(recovery, slot)) return true;
  if (allowSkip) return false;
  if (
    recovery?.isAutoSwitchExcluded?.(slot) &&
    !recovery.hasRestrictedSlot?.() &&
    (!recovery.isSlotUsable || recovery.isSlotUsable(slot))
  ) {
    throw new Error(
      L(
        `Antigravity 账号槽 ${slot} 在交接期间已设为自动切号略过（仅手动）`,
        `Antigravity account slot ${slot} was marked manual-only during handover`,
      ),
    );
  }
  throw new Error(
    L(
      `Antigravity 账号槽 ${slot} 在交接期间已不可用或触发 403 熔断`,
      `Antigravity account slot ${slot} became unavailable or restricted during handover`,
    ),
  );
}

export function assertAntigravityPreStartSlotValid(
  recovery: AntigravityCommitRecovery | undefined,
  nextSlot: AntigravityAccountSlotId,
  fromLabel: string,
): boolean {
  if (recovery?.hasRestrictedSlot?.()) return false;
  if (isAntigravitySlotValidForCommit(recovery, nextSlot)) return true;
  throw new Error(
    L(
      `Antigravity ${fromLabel} 不可用或已被移除，且没有其他可用账号`,
      `Antigravity ${fromLabel} is unavailable or removed, and no other usable account is available`,
    ),
  );
}

export function tryActivateAntigravitySlot(
  activate: (slot: AntigravityAccountSlotId) => void,
  slot: AntigravityAccountSlotId,
  sessionId: string,
): void {
  try {
    activate(slot);
  } catch (error) {
    log.warn('session', 'antigravity activateSlot skipped after slot commit', {
      sessionId,
      slot,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export function isAntigravitySessionMigrationAborted<T>(params: {
  sessions: Map<string, T>;
  sessionId: string;
  expected: T;
  isShuttingDown: boolean;
  closingSessions: ReadonlySet<string>;
  undoingSessions?: ReadonlySet<string>;
}): boolean {
  return (
    params.sessions.get(params.sessionId) !== params.expected ||
    params.isShuttingDown ||
    params.closingSessions.has(params.sessionId) ||
    params.undoingSessions?.has(params.sessionId) === true
  );
}

/**
 * 将 `buildAdapter` 在隔离浅副本上解析出的 Antigravity 账号槽位与思考深度写回活 `meta`：
 * 仅在 `runtimeStartStillCurrent` 通过后调用，防止在途启动与 `close()` / 空会话切引擎竞态时污染活 `meta`。
 * 若在途期间用户并发修改了 `effort`，保留用户最新值并在已解析槽位目录内做合法收敛。
 */
export function commitBuiltAdapterAntigravityMeta(
  liveMeta: SessionMeta,
  builtMeta: Pick<SessionMeta, 'antigravityAccountSlot' | 'effort'>,
  prevSlot: SessionMeta['antigravityAccountSlot'],
  prevEffort: SessionMeta['effort'],
  clampEffort?: (
    slot: AntigravityAccountSlotId,
    modelId: string,
    effort: string | undefined,
  ) => string | undefined,
): Partial<SessionMeta> {
  if (!antigravityAccountPoolSupported(liveMeta.engine)) return {};
  const patch: Partial<SessionMeta> = {};
  if (
    builtMeta.antigravityAccountSlot !== undefined &&
    builtMeta.antigravityAccountSlot !== prevSlot &&
    liveMeta.antigravityAccountSlot === prevSlot
  ) {
    liveMeta.antigravityAccountSlot = builtMeta.antigravityAccountSlot;
    patch.antigravityAccountSlot = builtMeta.antigravityAccountSlot;
  }
  const slot = liveMeta.antigravityAccountSlot;
  if (liveMeta.effort === prevEffort) {
    if (builtMeta.effort !== prevEffort) {
      liveMeta.effort = builtMeta.effort;
      patch.effort = builtMeta.effort;
    }
  } else if (slot !== undefined && liveMeta.effort && liveMeta.modelId && clampEffort) {
    const clamped = clampEffort(slot, liveMeta.modelId, liveMeta.effort);
    if (clamped && clamped !== liveMeta.effort) {
      liveMeta.effort = clamped;
      patch.effort = clamped;
    }
  }
  return patch;
}

export { invalidateAntigravityCatalogProbe } from './antigravity/antigravityCatalogProbe';
export { cachedAntigravityVersion, invalidateAntigravityCliPresence } from './antigravity/resolveAntigravity';

export async function fetchKimiCatalog(kapHost: KapServerHost, force = false, throwOnError = false, allowStart = true): Promise<KimiCatalogModel[]> {
  return kapHost.fetchModelCatalog(force, throwOnError, allowStart);
}

export async function engineEffortsFor(
  engine: EngineId,
  modelId: string,
  hosts: EffortProviderHosts,
): Promise<EffortView | undefined> {
  if (!modelId) return undefined;
  try {
    return await enginePlugin(engine)?.effortsFor?.(modelId, hosts);
  } catch {
    return undefined;
  }
}

const ENGINES_SNAP_FRESH_MS = 60_000;
const ENGINE_CATALOG_FRESH_MS = 60_000;

export const DSH_CATALOG_BUDGET_MS = 5_000;
export const OPENCODE_CATALOG_BUDGET_MS = 15_000;
export const OMP_CATALOG_BUDGET_MS = 5_000;
export const PI_CATALOG_BUDGET_MS = 15_000;
export const KIMI_CATALOG_BUDGET_MS = 5_000;

export interface InvalidateEngineCatalogOptions {
  coldAntigravityPopulate?: boolean;
  engines?: readonly EngineId[];
  invalidateConfigSnap?: boolean;
}

export interface SegmentCatalog {
  models: ReadonlyArray<unknown>;
  error?: string;
}

export type SettleSegmentFn = <T>(
  p: Promise<T>,
  budgetMs: number,
  label: string,
) => Promise<T | null>;

export type WarmAntigravityFn = (
  cliPath: string | undefined,
  force: boolean,
  settle: SettleSegmentFn,
) => {
  raw: Promise<SegmentCatalog>;
  settled: Promise<SegmentCatalog | null>;
};

export interface EngineCatalogDeps {
  settings: SettingsStore;
  opencodeHost?: Pick<OpencodeServerHost, 'getCatalog'>;
  dshCatalog?: Pick<DshCatalogService, 'get'>;
  kimiCatalog?: (force?: boolean, allowStart?: boolean) => Promise<readonly KimiCatalogModel[]>;
  kimiCatalogSnapshot?: (force?: boolean, allowStart?: boolean) => Promise<{ models: readonly KimiCatalogModel[]; revision: number }>;
  kimiCatalogRevision?: () => number;
  warmAntigravity?: WarmAntigravityFn;
  onOcProviderNames?: (names: Record<string, string>) => void;
}

let fullSnapMemo: {
  readonly configKey: string;
  readonly revision: number;
  readonly snapGen: number;
  readonly snap: EngineConfigsSnapshot;
} | null = null;
let enginesSnapGen = 0;
let enginesLoadGeneration = 0;
let fullSnapLoadGen = 0;
let kimiConfigInvalidateGen = 0;

export interface SingleEngineConfigSnapResult {
  readonly snap: EngineConfigsSnapshot;
  readonly generation: number;
  readonly revision: number;
  /** 本次加载在落地前已被显式强刷/作废推进代次，调用方不得用其覆盖缓存或背书 revision。 */
  readonly invalidated?: boolean;
}

const singleEngineLoadSeq = new Map<EngineId, number>();
const singleEngineCommitSeq = new Map<EngineId, number>();
const singleEngineSnapLoading = new Map<
  EngineId,
  {
    promise: Promise<SingleEngineConfigSnapResult>;
    gen: number;
    engineGen: number;
    force: boolean;
    invalidateFull: boolean;
    configKey: string;
  }
>();
const UNKNOWN_PROBE_LOG_THROTTLE_MS = 30_000;
const SNAP_PROBE_MISS_LOG_THROTTLE_MS = 30_000;
let lastUnknownProbeLogAt = 0;
let lastSnapProbeMissLogAt = 0;

/** 当前引擎配置作废代次（单调递增，供远端目录水合守卫丢弃在途陈旧结果）。 */
export function engineConfigsGeneration(): number {
  return enginesSnapGen + engineProbeStore.generation();
}

/** 单引擎维度配置作废代次（全量或该引擎定向作废时递增，不连坐无关引擎）。 */
export function engineConfigGeneration(engine: EngineId): number {
  return enginesSnapGen + engineProbeStore.engineGeneration(engine);
}

/** 当前引擎配置快照修订号（作废或刷新落盘缓存时递增，供远端按需重刷 providerBaseUrls）。 */
export function engineConfigsRevision(): number {
  return engineProbeStore.revision();
}

function labelFromRemoteCatalog(
  catalog: RemoteEngineSettingsCatalog | undefined,
  engine: EngineId,
  modelId: string,
): string | undefined {
  const seg = catalog?.[engine];
  if (!seg) return undefined;
  const manifest = engineManifest(engine);
  if (manifest?.modelCatalogSource === 'claude-aliases') {
    const label = seg.modelLabels?.[modelId]?.trim();
    return label && label !== modelId ? label : undefined;
  }
  const canonicalId = manifest?.canonicalizesModelId
    ? antigravityCanonicalModelId(
        modelId,
        [...(seg.visibility?.rows ?? []).map((row) => row.slug), ...(seg.models ?? []).map((m) => m.value)],
      )
    : modelId;
  const vis = seg.visibility?.rows?.find((row) => row.slug === canonicalId)?.label?.trim();
  if (vis && vis !== canonicalId && vis !== modelId) return vis;
  const entry = seg.models?.find((m) => m.value === canonicalId);
  const rawLabel = entry?.label?.trim();
  if (!rawLabel) return undefined;
  const shortLabel = stripProviderPrefix(rawLabel, [entry?.providerLabel, entry?.provider]).trim();
  return shortLabel && shortLabel !== canonicalId && shortLabel !== modelId ? shortLabel : undefined;
}

function peekRemoteCatalogLabel(engine: EngineId, modelId: string): string | undefined {
  const fromFull = labelFromRemoteCatalog(engineCatalogCache?.data, engine, modelId);
  if (fromFull) return fromFull;
  for (const key of engineCatalogSegmentCache.keys()) {
    const fromSeg = labelFromRemoteCatalog(engineCatalogSegmentCache.peek(key)?.data, engine, modelId);
    if (fromSeg) return fromSeg;
  }
  return undefined;
}

export interface LiveModelLabelHosts {
  opencodeHost?: Pick<OpencodeServerHost, 'peekCatalog'>;
  dshCatalog?: Pick<DshCatalogService, 'peekCatalog'>;
  kapHost?: Pick<KapServerHost, 'catalogEntries'>;
  claudeLabels?: Record<string, string> | null;
  /** 接口预留：赛马目前尚未支持 custom-acp（`DEFAULT_ENGINE_ORDER` 不含 `acp` 且无 `customAcpEngineId`）。 */
  customAcpModelLabels?: Record<string, string>;
  lang?: 'zh' | 'en';
}

/** 统一从主进程内存热缓存复用共享 `modelDisplayLabel` 解析展示名（严格零 I/O / 零读盘 / 零 spawn）：
 *  按 `modelCatalogSource` 分派仅查询目标引擎缓存；只有活缓存确实未命中条目（也不在别名守卫中）时，
 *  才回落远端聚合目录热缓存，避免陈旧远端缓存覆盖最新活目录或绕过 Kimi `aliasGuard`。 */
export function peekCachedModelDisplayLabel(
  engine: EngineId | undefined,
  modelId: string | undefined,
  hosts?: LiveModelLabelHosts,
): string | undefined {
  if (!engine || !modelId) return undefined;
  const lang = hosts?.lang ?? mainLang();
  const source = engineManifest(engine)?.modelCatalogSource ?? 'codex-config';
  const strippedFallback = (): string | undefined => {
    const stripped = stripSlugPrefix(modelId);
    return stripped !== modelId ? stripped : undefined;
  };
  switch (source) {
    case 'claude-aliases': {
      if (hosts?.claudeLabels) {
        return claudeModelLabel(modelId, hosts.claudeLabels[modelId], lang, { short: true });
      }
      const remoteAlias = peekRemoteCatalogLabel(engine, modelId);
      if (remoteAlias) return claudeModelLabel(modelId, remoteAlias, lang, { short: true });
      return claudeModelLabel(modelId, undefined, lang, { short: true });
    }
    case 'codex-config': {
      const codexSnap =
        engineProbeStore.getCell('full', 'codex')?.value ??
        engineProbeStore.getCell('fast', 'codex')?.value;
      const codexCatalog = [
        ...(codexSnap?.catalogModels ?? []),
        ...peekCodexProviderCatalogModels(),
      ];
      if (codexCatalog.some((m) => m.slug === modelId && Boolean(m.displayName))) {
        return modelDisplayLabel(engine, modelId, { codexCatalog, lang, short: true });
      }
      const remote = peekRemoteCatalogLabel(engine, modelId);
      if (remote) return remote;
      const fromStatic = modelDisplayLabel(engine, modelId, { codexCatalog, lang, short: true });
      return fromStatic && fromStatic !== modelId ? fromStatic : undefined;
    }
    case 'kimi-catalog': {
      const kapEntries = hosts?.kapHost?.catalogEntries;
      if (kapEntries?.some((m) => m.model === modelId && Boolean(m.displayName))) {
        const kimiSnap =
          engineProbeStore.getCell('full', 'kimi')?.value ??
          engineProbeStore.getCell('fast', 'kimi')?.value;
        const kimiModels = kimiSnap?.providers?.flatMap((provider) => provider.models);
        // 命中活目录条目（含 Kimi aliasGuard 拦回 modelId）即直接返回，绝不回落陈旧远端缓存绕过守卫。
        return modelDisplayLabel(engine, modelId, {
          kimiCatalog: [...kapEntries],
          kimiModels,
          lang,
          short: true,
        });
      }
      return peekRemoteCatalogLabel(engine, modelId);
    }
    case 'opencode-catalog': {
      const opencodeCatalog = hosts?.opencodeHost?.peekCatalog();
      if (opencodeCatalog?.models.some((m) => m.slug === modelId && Boolean(m.displayName))) {
        return modelDisplayLabel(engine, modelId, { opencodeCatalog, lang, short: true });
      }
      return peekRemoteCatalogLabel(engine, modelId) ?? strippedFallback();
    }
    case 'omp-catalog': {
      const ompCatalog = peekOmpCatalogCached()?.data;
      if (ompCatalog?.models.some((m) => m.slug === modelId && Boolean(m.displayName))) {
        return modelDisplayLabel(engine, modelId, { ompCatalog, lang, short: true });
      }
      return peekRemoteCatalogLabel(engine, modelId) ?? strippedFallback();
    }
    case 'pi-probe': {
      const piHit = getPiCatalog()?.models.find((m) => m.slug === modelId && Boolean(m.displayName));
      if (piHit?.displayName) return piHit.displayName;
      return peekRemoteCatalogLabel(engine, modelId) ?? strippedFallback();
    }
    case 'dsh-catalog': {
      const dshCatalog = hosts?.dshCatalog?.peekCatalog();
      if (dshCatalog?.models.some((m) => m.slug === modelId && Boolean(m.displayName))) {
        return modelDisplayLabel(engine, modelId, { dshCatalog, lang, short: true });
      }
      return peekRemoteCatalogLabel(engine, modelId) ?? strippedFallback();
    }
    case 'antigravity-probe': {
      const authModels = getAntigravityCatalog()?.models;
      if (authModels?.length) {
        const canonical = antigravityCanonicalModelId(modelId, authModels.map((m) => m.slug));
        const hit = authModels.find((m) => m.slug === canonical && Boolean(m.displayName));
        if (hit?.displayName) return hit.displayName;
      }
      const anySlotHit = peekAnyAntigravityCatalogDisplayName(modelId);
      if (anySlotHit) return anySlotHit;
      return peekRemoteCatalogLabel(engine, modelId) ?? strippedFallback();
    }
    case 'acp-custom': {
      const customLabel = hosts?.customAcpModelLabels?.[modelId]?.trim();
      return customLabel || undefined;
    }
  }
}

let engineCatalogCache: { at: number; data: RemoteEngineSettingsCatalog; hasAgy: boolean; kimiRevision?: number; configGeneration: number } | null = null;
let engineCatalogLoading: Promise<RemoteEngineSettingsCatalog> | null = null;
let engineCatalogLoadingForce = false;
let engineCatalogLoadingKimiRevision: number | undefined;
let engineCatalogLoadingKimiConfigGen = -1;
let engineCatalogLoadingConfigGeneration = -1;
let engineCatalogGeneration = 0;
let coldAgyCatalogVersion = 0;
let engineCatalogLoadingGen = -1;
let engineCatalogLoadingHasAgy = false;
let engineCatalogLoadingStartedColdAgyVer = 0;
let engineCatalogLoadingAgySettledVer: number | null = null;
let engineCatalogLoadSeq = 0;

// 子集段缓存（BoundedLruCache 满足 perf-hygiene P7；按 segKey 独立 seq + 独立代数/冷 AGY 守卫防止并发段互踢）。
let segmentCacheGeneration = 0;
const segmentLoadSeqByKey = new Map<string, number>();
const agySegmentKeys = new Set<string>();
const engineCatalogSegmentCache = new BoundedLruCache<
  string,
  { at: number; data: RemoteEngineSettingsCatalog; hasAgy: boolean; coldAgyVer: number; gen: number; kimiRevision?: number; configGeneration: number }
>({
  maxEntries: 32,
  maxBytes: 256 * 1024,
  sizeOf: () => 4096,
});
const segmentLoadingMap = new Map<
  string,
  { promise: Promise<RemoteEngineSettingsCatalog>; gen: number; seq: number; coldAgyVer: number; hasAgy: boolean; force: boolean; kimiRevision?: number; kimiConfigGen: number; configGeneration: number }
>();

function catalogHasDegraded(data: RemoteEngineSettingsCatalog): boolean {
  return Object.values(data).some((entry) => entry?.modelsDegraded === true);
}

function segKeyContainsAny(segKey: string, targets: ReadonlySet<EngineId>): boolean {
  const parts = segKey.split('\0');
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (targets.has(parts[i] as EngineId)) return true;
  }
  return false;
}

function clearSegmentCaches(engines?: readonly EngineId[]): void {
  if (!engines) {
    engineCatalogSegmentCache.clear();
    agySegmentKeys.clear();
    segmentLoadingMap.clear();
    segmentCacheGeneration += 1;
    return;
  }
  const targetSet = new Set<EngineId>(engines);
  for (const key of engineCatalogSegmentCache.keys()) {
    if (segKeyContainsAny(key, targetSet)) {
      engineCatalogSegmentCache.delete(key);
      agySegmentKeys.delete(key);
    }
  }
  for (const key of segmentLoadingMap.keys()) {
    if (segKeyContainsAny(key, targetSet)) segmentLoadingMap.delete(key);
  }
  for (const key of segmentLoadSeqByKey.keys()) {
    if (segKeyContainsAny(key, targetSet)) {
      segmentLoadSeqByKey.set(key, (segmentLoadSeqByKey.get(key) ?? 0) + 1);
    }
  }
}

/** 作废聚合目录、子集段缓存与（可选的）引擎配置快照缓存并推进世代号。 */
export function invalidateEngineSettingsCatalog(opts?: InvalidateEngineCatalogOptions): void {
  engineCatalogCache = null;
  if (opts?.coldAntigravityPopulate) {
    coldAgyCatalogVersion += 1;
    // 仅清含 AGY 的子集段，既不误杀无关段（如 ['dsh']）也不自杀在途 ['antigravity'] 自身的写缓存门禁。
    for (const k of agySegmentKeys) engineCatalogSegmentCache.delete(k);
    agySegmentKeys.clear();
    for (const [k, v] of segmentLoadingMap.entries()) {
      if (v.hasAgy) segmentLoadingMap.delete(k);
    }
    return;
  }
  const targetEngines =
    opts?.engines !== undefined
      ? [...new Set(opts.engines.filter((id): id is EngineId => id in ENGINE_LABELS))]
      : undefined;
  if (targetEngines !== undefined && targetEngines.length === 0) return;

  clearSegmentCaches(targetEngines);
  engineCatalogGeneration += 1;
  engineCatalogLoading = null;
  engineCatalogLoadingAgySettledVer = null;
  engineCatalogLoadingForce = false;
  engineCatalogLoadingKimiRevision = undefined;
  engineCatalogLoadingKimiConfigGen = -1;

  if (opts?.invalidateConfigSnap === false) return;

  fullSnapMemo = null;
  if (targetEngines) {
    for (const engine of targetEngines) {
      engineProbeStore.invalidateEngine(engine);
      singleEngineSnapLoading.delete(engine);
      singleEngineLoadSeq.set(engine, (singleEngineLoadSeq.get(engine) ?? 0) + 1);
    }
    return;
  }

  enginesSnapGen += 1;
  enginesLoadGeneration += 1;
  fullSnapLoadGen += 1;
  engineProbeStore.invalidateTier('full');
  singleEngineSnapLoading.clear();
  singleEngineLoadSeq.clear();
  singleEngineCommitSeq.clear();
}

export function invalidateKimiCatalogCaches(opts?: { invalidateConfigSnap?: boolean }): void {
  engineCatalogCache = null;
  const kimiSet = new Set<EngineId>(['kimi']);
  for (const key of engineCatalogSegmentCache.keys()) {
    if (segKeyContainsAny(key, kimiSet)) {
      engineCatalogSegmentCache.delete(key);
      agySegmentKeys.delete(key);
    }
  }
  if (opts?.invalidateConfigSnap === false) return;
  fullSnapMemo = null;
  kimiConfigInvalidateGen += 1;
  engineProbeStore.invalidateEngine('kimi');
  singleEngineSnapLoading.delete('kimi');
  singleEngineLoadSeq.set('kimi', (singleEngineLoadSeq.get('kimi') ?? 0) + 1);
}

export function settleSegment<T>(p: Promise<T>, budgetMs: number, label: string): Promise<T | null> {
  const settled = budgetMs > 0 ? withTimeout(p, budgetMs, `${label} 目录探测超预算`) : p;
  return settled.catch(() => null);
}

function watchPendingSegments(pending: readonly Promise<SegmentCatalog | null>[], onSettled: () => void): void {
  for (const promise of pending) void promise.then(onSettled, onSettled);
}

function probeOptsFromSettings(s: AppSettings): EngineProbeOpts {
  return {
    claudeCliPath: s.claudeCliPath,
    dshCliPath: s.dshCliPath,
    dshSourceDir: s.dshSourceDir,
    piCliPath: s.piCliPath,
    antigravityCliPath: s.antigravityCliPath,
  };
}

function entryHasUnknownProbe(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const rec = entry as { probeState?: string; authProbeState?: string; catalogProbeState?: string };
  return rec.probeState === 'unknown' || rec.authProbeState === 'unknown' || rec.catalogProbeState === 'unknown';
}

const isHealthyProbeCell = (_engine: EngineId, value: unknown): boolean => !entryHasUnknownProbe(value);

function unknownEnginesInSnap(snap: EngineConfigsSnapshot, engines?: readonly EngineId[]): EngineId[] {
  const keys = engines ?? (BUILT_IN_ENGINE_IDS as readonly EngineId[]);
  const out: EngineId[] = [];
  for (const id of keys) {
    if (entryHasUnknownProbe(snap?.[id])) out.push(id);
  }
  return out;
}

function hasUnknownProbe(snap: EngineConfigsSnapshot, engines?: readonly EngineId[]): boolean {
  return unknownEnginesInSnap(snap, engines).length > 0;
}

function noteUnknownEngineProbes(unknown: readonly EngineId[], scope: 'full' | EngineId): void {
  if (unknown.length === 0) return;
  const now = Date.now();
  if (now - lastUnknownProbeLogAt < UNKNOWN_PROBE_LOG_THROTTLE_MS) return;
  lastUnknownProbeLogAt = now;
  log.debug('config', 'engine config probe unknown — skipped cache', {
    scope,
    unknownEngines: [...unknown],
  });
}

function noteSnapProbeMiss(reason: string, engines: readonly EngineId[]): void {
  const now = Date.now();
  if (now - lastSnapProbeMissLogAt < SNAP_PROBE_MISS_LOG_THROTTLE_MS) return;
  lastSnapProbeMissLogAt = now;
  log.info('config', 'engine snap probe miss', { reason, engines: [...engines] });
}

interface TierCellInspection {
  readonly present: Partial<Record<EngineId, EngineProbeCell>>;
  readonly missing: EngineId[];
  readonly oldestStoredAt: number;
  readonly maxRevision: number;
}

function inspectFullTierCells(
  configKey: string,
  engines: readonly EngineId[] = BUILT_IN_ENGINE_IDS,
): TierCellInspection {
  const present: Partial<Record<EngineId, EngineProbeCell>> = {};
  const missing: EngineId[] = [];
  let oldestStoredAt = Number.POSITIVE_INFINITY;
  let maxRevision = -1;
  for (const id of engines) {
    const cell = engineProbeStore.getCell('full', id);
    if (cell && cell.configKey === configKey) {
      present[id] = cell;
      if (cell.storedAt < oldestStoredAt) oldestStoredAt = cell.storedAt;
      if (cell.revision > maxRevision) maxRevision = cell.revision;
    } else {
      missing.push(id);
    }
  }
  return { present, missing, oldestStoredAt, maxRevision };
}

function assembleFullSnap(
  configKey: string,
  inspection: TierCellInspection,
  fallback?: EngineConfigsSnapshot,
  secondary?: Partial<Record<EngineId, EngineProbeCell>>,
  updateMemo = true,
): EngineConfigsSnapshot {
  if (
    inspection.missing.length === 0 &&
    fullSnapMemo &&
    fullSnapMemo.configKey === configKey &&
    fullSnapMemo.revision === inspection.maxRevision &&
    fullSnapMemo.snapGen === enginesSnapGen
  ) {
    return fullSnapMemo.snap;
  }
  const assembled = {} as Record<EngineId, EngineConfigsSnapshot[EngineId]>;
  for (const id of BUILT_IN_ENGINE_IDS) {
    const cell = inspection.present[id] ?? secondary?.[id];
    assembled[id] = cell ? cell.value : fallback?.[id]!;
  }
  const snap = assembled as unknown as EngineConfigsSnapshot;
  if (updateMemo && inspection.missing.length === 0) {
    fullSnapMemo = {
      configKey,
      revision: inspection.maxRevision,
      snapGen: enginesSnapGen,
      snap,
    };
  }
  return snap;
}

function runEngineConfigsProbe(
  opts: EngineProbeOpts,
  configKey: string,
  targetEngines: readonly EngineId[],
  options: {
    force: boolean;
    bypassInFlight?: boolean;
    background?: boolean;
    reason: string;
  },
): Promise<EngineProbeLoadResult> {
  const isAll = targetEngines.length === BUILT_IN_ENGINE_IDS.length;
  if (!options.background && !engineProbeStore.hasInFlight('full', configKey, targetEngines, { forceOnly: options.force })) {
    noteSnapProbeMiss(options.reason, targetEngines);
  }
  return engineProbeStore.load(
    {
      tier: 'full',
      configKey,
      engines: targetEngines,
      force: options.force,
      bypassInFlight: options.bypassInFlight,
      shouldCommitCell: isHealthyProbeCell,
      onSettled: ({ snap, currentEngines }) => {
        const unknown = unknownEnginesInSnap(snap, currentEngines);
        if (unknown.length > 0) noteUnknownEngineProbes(unknown, isAll ? 'full' : (targetEngines[0] ?? 'full'));
      },
    },
    () =>
      readEngineConfigs({
        claudeCliPath: opts.claudeCliPath,
        dshCliPath: opts.dshCliPath,
        dshSourceDir: opts.dshSourceDir,
        piCliPath: opts.piCliPath,
        antigravityCliPath: opts.antigravityCliPath,
        ...(options.force ? { force: true } : {}),
        ...(isAll ? {} : { engines: [...targetEngines] }),
      }),
  );
}

function hasActiveSingleLoad(engine: EngineId, configKey: string): boolean {
  const inflight = singleEngineSnapLoading.get(engine);
  return Boolean(
    inflight &&
      inflight.gen === enginesLoadGeneration &&
      inflight.engineGen === engineConfigGeneration(engine) &&
      inflight.configKey === configKey,
  );
}

/** 将缺失引擎拆分为在途单引擎读取与需落库探测子集，并行等待并合并为回退快照，避免抢占并发单引擎 LatestWinsToken 或丢弃单引擎结果。 */
async function probeMissingEngines(
  opts: EngineProbeOpts,
  configKey: string,
  missing: readonly EngineId[],
  reason: string,
): Promise<{
  storeRes: EngineProbeLoadResult | undefined;
  fallback: EngineConfigsSnapshot;
  storeEnginesCount: number;
}> {
  const activeSingles: Array<{ id: EngineId; promise: Promise<SingleEngineConfigSnapResult> }> = [];
  const storeEngines: EngineId[] = [];
  for (const id of missing) {
    if (hasActiveSingleLoad(id, configKey)) {
      activeSingles.push({ id, promise: singleEngineSnapLoading.get(id)!.promise });
    } else {
      storeEngines.push(id);
    }
  }
  const storePromise =
    storeEngines.length > 0
      ? runEngineConfigsProbe(opts, configKey, storeEngines, { force: false, reason })
      : Promise.resolve(undefined);
  const singlesPromise =
    activeSingles.length > 0
      ? Promise.all(activeSingles.map(({ promise }) => promise))
      : Promise.resolve<SingleEngineConfigSnapResult[]>([]);
  const [storeRes, singleResults] = await Promise.all([storePromise, singlesPromise]);
  if (activeSingles.length === 0 && storeRes) {
    return { storeRes, fallback: storeRes.snap, storeEnginesCount: storeEngines.length };
  }
  const fallback = {} as Record<EngineId, EngineConfigsSnapshot[EngineId]>;
  if (storeRes) {
    for (const id of storeEngines) fallback[id] = storeRes.snap[id];
  }
  for (let i = 0; i < activeSingles.length; i += 1) {
    const singleSnap = singleResults[i]?.snap;
    if (singleSnap) fallback[activeSingles[i]!.id] = singleSnap[activeSingles[i]!.id];
  }
  return {
    storeRes,
    fallback: fallback as unknown as EngineConfigsSnapshot,
    storeEnginesCount: storeEngines.length,
  };
}

/** 读取引擎安装/配置快照（接入 engineProbeStore full 槽位：60s SWR + 缺口补探 + 单飞合并；force=true 绕过缓存同步等待）。 */
export async function loadEngineConfigsSnap(
  force: boolean,
  settings: SettingsStore,
): Promise<EngineConfigsSnapshot> {
  const opts = probeOptsFromSettings(settings.get());
  const configKey = engineConfigProbeKey('full', opts);
  const now = Date.now();

  if (!force) {
    const before = inspectFullTierCells(configKey);
    if (before.missing.length === 0) {
      if (now - before.oldestStoredAt < ENGINES_SNAP_FRESH_MS) {
        return assembleFullSnap(configKey, before);
      }
      // 60s SWR：先返回陈旧全量快照（保留未受单引擎 SWR 清空的 fullSnapMemo），后台静默刷新过期槽位。
      const staleEngines = BUILT_IN_ENGINE_IDS.filter((id) => now - before.present[id]!.storedAt >= ENGINES_SNAP_FRESH_MS);
      const swrTargets = staleEngines.filter((id) => !hasActiveSingleLoad(id, configKey));
      if (swrTargets.length > 0) {
        void runEngineConfigsProbe(opts, configKey, swrTargets, {
          force: false,
          background: true,
          reason: 'swr',
        }).catch(() => undefined);
      }
      if (
        fullSnapMemo &&
        fullSnapMemo.configKey === configKey &&
        fullSnapMemo.revision === before.maxRevision &&
        fullSnapMemo.snapGen === enginesSnapGen
      ) {
        return fullSnapMemo.snap;
      }
      return assembleFullSnap(configKey, before, undefined, undefined, false);
    }

    // 缺口补探（gap-fill）：仅探测缺失引擎子集，复用在飞单引擎探测且绝不抢占其 latest-wins 令牌。
    const gen = enginesLoadGeneration;
    const fullGenAtStart = fullSnapLoadGen;
    const snapGenAtStart = enginesSnapGen;
    const { storeRes, fallback, storeEnginesCount } = await probeMissingEngines(
      opts,
      configKey,
      before.missing,
      before.missing.length === BUILT_IN_ENGINE_IDS.length ? 'cold' : 'gap-fill',
    );
    if (gen !== enginesLoadGeneration) {
      return storeEnginesCount === BUILT_IN_ENGINE_IDS.length && storeRes
        ? storeRes.snap
        : assembleFullSnap(configKey, inspectFullTierCells(configKey), fallback, before.present, false);
    }
    const isCleanFull =
      before.missing.length === BUILT_IN_ENGINE_IDS.length &&
      storeEnginesCount === BUILT_IN_ENGINE_IDS.length &&
      fullGenAtStart === fullSnapLoadGen &&
      storeRes !== undefined &&
      storeRes.currentEngines.length === BUILT_IN_ENGINE_IDS.length &&
      storeRes.committedEngines.length === BUILT_IN_ENGINE_IDS.length;
    if (isCleanFull) {
      fullSnapMemo = { configKey, revision: storeRes.revision, snapGen: snapGenAtStart, snap: storeRes.snap };
      return storeRes.snap;
    }
    const after = inspectFullTierCells(configKey);
    const assembled = assembleFullSnap(configKey, after, fallback, before.present, fullGenAtStart === fullSnapLoadGen);
    const staleOthers = BUILT_IN_ENGINE_IDS.filter((id) => {
      const c = after.present[id];
      return c && Date.now() - c.storedAt >= ENGINES_SNAP_FRESH_MS && !hasActiveSingleLoad(id, configKey);
    });
    if (staleOthers.length > 0) {
      void runEngineConfigsProbe(opts, configKey, staleOthers, {
        force: false,
        background: true,
        reason: 'swr',
      }).catch(() => undefined);
    }
    return assembled;
  }

  // force=true：若已有同 configKey 的在途 force 全量探测则合流，否则作废 full 槽位并推进代次。
  const hasForceInFlight = engineProbeStore.hasInFlight('full', configKey, BUILT_IN_ENGINE_IDS, { forceOnly: true });
  if (!hasForceInFlight) {
    enginesSnapGen += 1;
    enginesLoadGeneration += 1;
    fullSnapLoadGen += 1;
    fullSnapMemo = null;
    engineProbeStore.invalidateTier('full');
    singleEngineSnapLoading.clear();
    singleEngineLoadSeq.clear();
    singleEngineCommitSeq.clear();
  }
  const gen = enginesLoadGeneration;
  const fullGenAtStart = fullSnapLoadGen;
  const snapGenAtStart = enginesSnapGen;
  const res = await runEngineConfigsProbe(opts, configKey, BUILT_IN_ENGINE_IDS, {
    force: true,
    bypassInFlight: !hasForceInFlight,
    reason: 'force',
  });
  if (
    gen === enginesLoadGeneration &&
    fullGenAtStart === fullSnapLoadGen &&
    snapGenAtStart === enginesSnapGen &&
    res.currentEngines.length === BUILT_IN_ENGINE_IDS.length &&
    res.committedEngines.length === BUILT_IN_ENGINE_IDS.length
  ) {
    fullSnapMemo = { configKey, revision: res.revision, snapGen: snapGenAtStart, snap: res.snap };
    return res.snap;
  }
  if (gen === enginesLoadGeneration) {
    return assembleFullSnap(configKey, inspectFullTierCells(configKey), res.snap, undefined, fullGenAtStart === fullSnapLoadGen);
  }
  return res.snap;
}

async function loadEngineConfigsSubsetSnap(
  engines: readonly EngineId[],
  force: boolean,
  settings: SettingsStore,
): Promise<EngineConfigsSnapshot> {
  const opts = probeOptsFromSettings(settings.get());
  const configKey = engineConfigProbeKey('full', opts);
  const now = Date.now();
  if (!force) {
    const before = inspectFullTierCells(configKey, engines);
    if (before.missing.length === 0) {
      if (now - before.oldestStoredAt >= ENGINES_SNAP_FRESH_MS) {
        const stale = engines.filter((id) => now - before.present[id]!.storedAt >= ENGINES_SNAP_FRESH_MS && !hasActiveSingleLoad(id, configKey));
        if (stale.length > 0) {
          void runEngineConfigsProbe(opts, configKey, stale, { force: false, background: true, reason: 'subset-swr' }).catch(() => undefined);
        }
      }
      const assembled = {} as Record<EngineId, EngineConfigsSnapshot[EngineId]>;
      for (const id of engines) assembled[id] = before.present[id]!.value;
      return assembled as unknown as EngineConfigsSnapshot;
    }
    const { fallback } = await probeMissingEngines(opts, configKey, before.missing, 'subset-miss');
    const after = inspectFullTierCells(configKey, engines);
    const assembled = {} as Record<EngineId, EngineConfigsSnapshot[EngineId]>;
    for (const id of engines) {
      const cell = after.present[id] ?? before.present[id];
      assembled[id] = cell ? cell.value : fallback[id];
    }
    return assembled as unknown as EngineConfigsSnapshot;
  }
  const res = await runEngineConfigsProbe(opts, configKey, engines, {
    force: true,
    bypassInFlight: true,
    reason: 'subset-force',
  });
  return res.snap;
}

function singleSnapViewFromStore(
  engine: EngineId,
  cell: EngineProbeCell,
  configKey: string,
): EngineConfigsSnapshot {
  const inspection = inspectFullTierCells(configKey);
  if (inspection.missing.length === 0) {
    return assembleFullSnap(configKey, inspection, undefined, undefined, false);
  }
  const partial = {} as Record<EngineId, EngineConfigsSnapshot[EngineId]>;
  for (const id of BUILT_IN_ENGINE_IDS) {
    const c = inspection.present[id];
    if (c) partial[id] = c.value;
  }
  partial[engine] = cell.value;
  return partial as unknown as EngineConfigsSnapshot;
}

/**
 * 单引擎配置快照读取（返回同源 `{ snap, generation, revision }`，满足契约 872 禁止落盘后补读全局 revision）。
 * 优先复用 `engineProbeStore` 的 full 槽位；仅目标引擎本身 `unknown` 时跳过写缓存，不受其他引擎探针状态连坐。
 */
export async function loadSingleEngineConfigSnap(
  engine: EngineId,
  force: boolean,
  settings: SettingsStore,
  invalidateFull = true,
): Promise<SingleEngineConfigSnapResult> {
  const opts = probeOptsFromSettings(settings.get());
  const configKey = engineConfigProbeKey('full', opts);
  const now = Date.now();
  if (!force) {
    const cell = engineProbeStore.getCell('full', engine);
    if (cell && cell.configKey === configKey) {
      const snap = singleSnapViewFromStore(engine, cell, configKey);
      const genNow = engineConfigGeneration(engine);
      if (now - cell.storedAt < ENGINES_SNAP_FRESH_MS) {
        return { snap, generation: genNow, revision: cell.revision };
      }
      // SWR：先返已有单引擎快照，后台静默刷新该引擎（不清空全量 fullSnapMemo，避免 listAvailable 退回同步阻塞探测）。
      void loadSingleEngineConfigSnap(engine, true, settings, false).catch(() => undefined);
      return { snap, generation: genNow, revision: cell.revision };
    }
    if (hasActiveSingleLoad(engine, configKey)) {
      return singleEngineSnapLoading.get(engine)!.promise;
    }
  } else {
    const inflight = hasActiveSingleLoad(engine, configKey) ? singleEngineSnapLoading.get(engine) : undefined;
    if (inflight && inflight.force && (!invalidateFull || inflight.invalidateFull)) {
      return inflight.promise;
    }
    if (invalidateFull) {
      // 显式单引擎强刷只推进 fullSnapLoadGen、作废本引擎槽位与本引擎旧读取，
      // 并同步作废聚合目录缓存与相关段，不再连坐无关引擎的在途单引擎读取（契约 872）。
      fullSnapLoadGen += 1;
      fullSnapMemo = null;
      engineProbeStore.invalidateEngine(engine);
      singleEngineSnapLoading.delete(engine);
      engineCatalogCache = null;
      clearSegmentCaches([engine]);
      engineCatalogGeneration += 1;
      engineCatalogLoading = null;
      engineCatalogLoadingForce = false;
      engineCatalogLoadingAgySettledVer = null;
      engineCatalogLoadingKimiRevision = undefined;
      engineCatalogLoadingKimiConfigGen = -1;
    }
  }

  const gen = enginesLoadGeneration;
  const engineGenAtStart = engineConfigGeneration(engine);
  const engineSeq = (singleEngineLoadSeq.get(engine) ?? 0) + 1;
  singleEngineLoadSeq.set(engine, engineSeq);
  const isBackgroundSwr = force && !invalidateFull;
  const probeForce = !isBackgroundSwr && force;
  const load = runEngineConfigsProbe(opts, configKey, [engine], {
    force: probeForce,
    bypassInFlight: force,
    background: isBackgroundSwr,
    reason: isBackgroundSwr ? 'single-swr' : force ? 'single-force' : 'single-miss',
  }).then((res): SingleEngineConfigSnapResult => {
    const isCurrent =
      gen === enginesLoadGeneration &&
      singleEngineLoadSeq.get(engine) === engineSeq &&
      res.currentEngines.includes(engine);
    if (isCurrent) {
      const committed = res.committedEngines.includes(engine);
      if (committed) {
        singleEngineCommitSeq.set(engine, (singleEngineCommitSeq.get(engine) ?? 0) + 1);
      }
      return { snap: res.snap, generation: engineGenAtStart, revision: committed ? res.revision : -1 };
    }
    return { snap: res.snap, generation: engineGenAtStart, revision: res.revision, invalidated: true };
  });

  let tracked!: Promise<SingleEngineConfigSnapResult>;
  tracked = load.finally(() => {
    if (singleEngineSnapLoading.get(engine)?.promise === tracked) {
      singleEngineSnapLoading.delete(engine);
    }
  });
  singleEngineSnapLoading.set(engine, {
    promise: tracked,
    gen,
    engineGen: engineGenAtStart,
    force,
    invalidateFull,
    configKey,
  });
  return tracked;
}

export function refreshOmpCatalog(): ReturnType<typeof fetchOmpCatalogCached> {
  return fetchOmpCatalogCached(true);
}

/** 单引擎可用性查询（只探目标引擎，避免 `session.create` / `forkToEngine` 触发全 8 引擎探测）。 */
export async function isEngineAvailable(
  engine: EngineId,
  force: boolean,
  settings: SettingsStore,
): Promise<boolean> {
  if (isCustomAcpEngine(engine)) return false;
  let res = await loadSingleEngineConfigSnap(engine, force, settings);
  if (res.invalidated) res = await loadSingleEngineConfigSnap(engine, false, settings);
  return mergeEngineAvailabilityFromSnapshot(null, res.snap)[engine];
}

/** 引擎可用性列表（顺序跟随 settings.engineOrder；对 probeState==='unknown' 保守不折成不可用）。 */
export async function listAvailableEngines(
  force: boolean,
  settings: SettingsStore,
): Promise<EngineInfo[]> {
  const snap = await loadEngineConfigsSnap(force, settings);
  const avail = mergeEngineAvailabilityFromSnapshot(null, snap);
  const order = (settings.get().engineOrder ?? (Object.keys(ENGINE_LABELS) as EngineId[])).filter(
    (id) => !isCustomAcpEngine(id),
  );
  return order.map((id) => ({ id, label: ENGINE_LABELS[id], available: avail[id] }));
}

type OcCatalogData = Awaited<ReturnType<OpencodeServerHost['getCatalog']>>;
type OmpCatalogData = Awaited<ReturnType<typeof fetchOmpCatalogCached>>;
type DshCatalogData = Awaited<ReturnType<DshCatalogService['get']>>;
type AgyCatalogData = { models: ReadonlyArray<{ slug: string; displayName?: string; efforts?: string[]; defaultEffort?: string; contextWindow?: number }>; error?: string };

interface BuildContext {
  snap: EngineConfigsSnapshot;
  settings: AppSettings;
  source: EngineModelSource;
  kimiCatalogError?: string;
  ocCatalog: OcCatalogData | null;
  ompCatalog: OmpCatalogData | null;
  dshCatalog: DshCatalogData | null;
  agyCatalog: AgyCatalogData | null;
  piCatalog: PiCatalogSnapshot | null;
  /** 每引擎只枚举一次的完整目录行，选择面与管理面共用。 */
  visibilityRows?: import('@shared/modelCatalog').WireVisibilityRow[];
}

function opt(
  value: string,
  label: string,
  efforts: string[],
  provider?: string,
  providerLabel?: string,
  defaultEffort?: string,
): RemoteEngineModelOption {
  return { value, label, efforts, provider, providerLabel, ...(defaultEffort ? { defaultEffort } : {}) };
}

type SegmentEntry = NonNullable<RemoteEngineSettingsCatalog[EngineId]>;
type SegmentBuilder = (ctx: BuildContext) => SegmentEntry | undefined;

function buildWireModels(engine: EngineId, ctx: BuildContext): RemoteEngineModelOption[] {
  const rows = ctx.visibilityRows ?? enumerateEngineVisibilityRows(engine, ctx.source);
  return rows.map((row) => {
    const providerLabel = row.providerName || (row.providerID ? modelProviderLabel(row.providerID) : undefined);
    const label = providerLabel ? `${providerLabel} / ${row.label}` : row.label;
    return opt(
      row.slug,
      label,
      row.efforts ?? [],
      row.providerID || undefined,
      providerLabel,
      row.defaultEffort,
    );
  });
}

const SEGMENT_BUILDERS = new Map<EngineId, SegmentBuilder>([
  ['codex', (ctx) => {
    const { snap } = ctx;
    if (snap.codex.error || snap.codex.probeState === 'unknown' || snap.codex.catalogProbeState === 'unknown') return undefined;
    return { models: buildWireModels('codex', ctx), defaultEfforts: engineDefaultEfforts('codex') };
  }],
  ['kimi', (ctx) => {
    const { snap } = ctx;
    if (snap.kimi.error || snap.kimi.probeState === 'unknown') return undefined;
    return { models: buildWireModels('kimi', ctx), defaultEfforts: engineDefaultEfforts('kimi') };
  }],
  ['opencode', (ctx) => {
    if (!ctx.ocCatalog || ctx.ocCatalog.error) return undefined;
    return { models: buildWireModels('opencode', ctx), defaultEfforts: engineDefaultEfforts('opencode') };
  }],
  ['omp', (ctx) => {
    if (!ctx.ompCatalog || ctx.ompCatalog.error) return undefined;
    return { models: buildWireModels('omp', ctx), defaultEfforts: engineDefaultEfforts('omp') };
  }],
  ['claude', (ctx) => ({
    models: buildWireModels('claude', ctx),
    defaultEfforts: engineDefaultEfforts('claude'),
    ...(ctx.snap.claude.modelLabels ? { modelLabels: ctx.snap.claude.modelLabels } : {}),
  })],
  ['pi', (ctx) => {
    if (!ctx.piCatalog || (ctx.piCatalog.error && ctx.piCatalog.models.length === 0)) return undefined;
    return { models: buildWireModels('pi', ctx), defaultEfforts: engineDefaultEfforts('pi') };
  }],
  ['antigravity', (ctx) => {
    if (!ctx.agyCatalog || (ctx.agyCatalog.error && ctx.agyCatalog.models.length === 0)) return undefined;
    return { models: buildWireModels('antigravity', ctx), defaultEfforts: engineDefaultEfforts('antigravity') };
  }],
  ['dsh', (ctx) => {
    const { dshCatalog } = ctx;
    if (!dshCatalog || (dshCatalog.error && !(dshCatalog.presets?.length > 0))) return undefined;
    return {
      models: dshCatalog.error ? [] : buildWireModels('dsh', ctx),
      defaultEfforts: engineDefaultEfforts('dsh'),
      presets: (dshCatalog.presets ?? []).map((p) => ({
        id: p.id,
        ...(p.label ? { label: p.label } : {}),
        ...(p.description ? { description: p.description } : {}),
        ...(p.isDefault ? { isDefault: true as const } : {}),
      })),
      ...(dshCatalog.presetsDegraded ? { presetsDegraded: dshCatalog.presetsDegraded } : {}),
    };
  }],
]);

function normalizeRequestedEngines(raw?: readonly EngineId[]): { all: boolean; list: EngineId[]; key: string } {
  if (raw === undefined) return { all: true, list: [...BUILT_IN_ENGINE_IDS], key: '*' };
  const valid = new Set<string>(BUILT_IN_ENGINE_IDS);
  const unique = [...new Set(raw.filter((id): id is EngineId => typeof id === 'string' && valid.has(id)))].sort();
  return { all: false, list: unique, key: unique.join('\0') };
}

function projectCatalogSubset(
  full: RemoteEngineSettingsCatalog,
  engines: readonly EngineId[],
): RemoteEngineSettingsCatalog {
  const out: RemoteEngineSettingsCatalog = {};
  for (const id of engines) {
    if (full[id] !== undefined) out[id] = full[id];
  }
  return out;
}

async function buildCatalog(
  deps: EngineCatalogDeps,
  force: boolean,
  refresh: boolean,
  requestedEngines?: readonly EngineId[],
  onAgySettled?: (ver: number) => void,
  onKimiRevision?: (revision: number) => void,
): Promise<{
  data: RemoteEngineSettingsCatalog;
  pending: Promise<SegmentCatalog | null>[];
  agyColdVersionAfter: number;
  hasUnknown: boolean;
  degraded: boolean;
  kimiRevision?: number;
}> {
  const isSubset = requestedEngines !== undefined;
  const targetEngines = requestedEngines ?? (BUILT_IN_ENGINE_IDS as readonly EngineId[]);
  const wantedSet = isSubset ? new Set<EngineId>(requestedEngines) : undefined;
  const wants = (id: EngineId): boolean => !wantedSet || wantedSet.has(id);
  const settings = deps.settings.get();
  const kimiRevisionAtStart = deps.kimiCatalogRevision?.();
  // 契约 173：refresh 只绕过聚合缓存，严禁把 force 升级传播给底层探针（避免误杀进程/清冷却）。
  const snapLoading = isSubset
    ? loadEngineConfigsSubsetSnap(requestedEngines, force, deps.settings)
    : loadEngineConfigsSnap(force, deps.settings);
  const configGenerationAtStart = engineConfigsGeneration();
  const configGenByEngineAtStart = new Map(targetEngines.map((e) => [e, engineConfigGeneration(e)]));
  const snapshotGenerationAtStart = enginesLoadGeneration;
  const fullGenAtStart = fullSnapLoadGen;
  const kimiConfigGenAtStart = kimiConfigInvalidateGen;
  const singleCommitAtStart = new Map(singleEngineCommitSeq);
  const snap = await snapLoading;
  const ocRaw =
    wants('opencode') && deps.opencodeHost && snap.opencode?.installed !== false
      ? deps.opencodeHost.getCatalog(force, refresh)
      : null;
  const ompRaw = wants('omp') && snap.omp?.installed !== false ? fetchOmpCatalogCached(force) : null;
  const dshRaw =
    wants('dsh') && deps.dshCatalog && snap.dsh?.installed !== false ? deps.dshCatalog.get(force) : null;
  const kimiKapAvailable = kimiKapCatalogAvailable(snap.kimi?.kap);
  let kimiConfigGenAfterFetch: number | undefined;
  let kimiEngineGenAfterFetch: number | undefined;
  const kimiRaw: Promise<{ models: readonly KimiCatalogModel[]; error?: string; revision?: number }> | null =
    wants('kimi') && (deps.kimiCatalogSnapshot || deps.kimiCatalog) && kimiKapAvailable && !snap.kimi?.error && snap.kimi?.probeState !== 'unknown'
      ? (deps.kimiCatalogSnapshot
          ? deps.kimiCatalogSnapshot(force, false)
          : deps.kimiCatalog!(force, false).then((models): { models: readonly KimiCatalogModel[]; revision?: number } => ({ models })))
        .then((result) => {
          if (
            result.revision !== undefined &&
            result.revision !== kimiRevisionAtStart &&
            result.revision === deps.kimiCatalogRevision?.()
          ) {
            kimiConfigGenAfterFetch = kimiConfigInvalidateGen;
            kimiEngineGenAfterFetch = engineConfigGeneration('kimi');
            onKimiRevision?.(result.revision);
          }
          return result;
        })
        .catch((error: unknown) => ({ models: [], error: error instanceof Error ? error.message : String(error) }))
      : null;
  const agy =
    wants('antigravity') && deps.warmAntigravity && snap.antigravity?.installed !== false
      ? deps.warmAntigravity(settings.antigravityCliPath, force, settleSegment)
      : { raw: null, settled: Promise.resolve(null) };
  const piRaw =
    wants('pi') && snap.pi?.installed === true
      ? warmPiCatalog({ explicitPath: settings.piCliPath, force }).then(piCatalogSnapshotFromProbe)
      : null;

  const [ocCatalog, ompCatalog, dshCatalog, agySettledWithVersion, piCatalog, kimiCatalogResult] = await Promise.all([
    ocRaw ? settleSegment(ocRaw, OPENCODE_CATALOG_BUDGET_MS, 'opencode') : Promise.resolve(null),
    ompRaw ? settleSegment(ompRaw, OMP_CATALOG_BUDGET_MS, 'omp') : Promise.resolve(null),
    dshRaw ? settleSegment(dshRaw, DSH_CATALOG_BUDGET_MS, 'dsh') : Promise.resolve(null),
    (agy.settled as Promise<AgyCatalogData | null>).then((val) => {
      const ver = coldAgyCatalogVersion;
      onAgySettled?.(ver);
      return { val, ver };
    }),
    piRaw ? settleSegment(piRaw, PI_CATALOG_BUDGET_MS, 'pi') : Promise.resolve(null),
    kimiRaw ? settleSegment(kimiRaw, KIMI_CATALOG_BUDGET_MS, 'kimi') : Promise.resolve(null),
  ]);
  const agyCatalog = agySettledWithVersion.val;
  const agyColdVersionAfter = agySettledWithVersion.ver;
  const kimiCatalog = kimiCatalogResult?.models ?? [];
  const kimiCatalogError = kimiCatalogResult?.error ?? (kimiRaw && kimiCatalogResult === null ? 'kimi catalog unavailable' : undefined);

  const rawList: Array<Promise<SegmentCatalog> | null> = [ocRaw, ompRaw, dshRaw, agy.raw, piRaw, kimiRaw];
  const pending = rawList
    .filter((_, idx) => [ocCatalog, ompCatalog, dshCatalog, agyCatalog, piCatalog, kimiCatalogResult][idx] === null)
    .filter((raw): raw is Promise<SegmentCatalog> => raw !== null);

  const modelSource: EngineModelSource = {
    snap,
    ocCatalog,
    ompCatalog,
    dshCatalog,
    piModels: piCatalog?.models ?? [],
    antigravityModels: (agyCatalog?.models ?? []).map((m) => ({
      slug: m.slug,
      displayName: m.displayName,
      efforts: m.efforts ?? [],
      ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
      ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
    })),
    kimiCatalog,
    codexProviderCatalogs: snap.codex ? codexProviderCatalogsWithActiveProfile(snap.codex) : [],
    settings,
    lang: settings.language,
  };

  const buildCtx: BuildContext = {
    snap,
    settings,
    source: modelSource,
    kimiCatalogError,
    ocCatalog,
    ompCatalog,
    dshCatalog,
    agyCatalog,
    piCatalog,
  };

  const out: RemoteEngineSettingsCatalog = {};
  for (const engine of targetEngines) {
    const visibilityRows = enumerateEngineVisibilityRows(engine, modelSource);
    const entry = SEGMENT_BUILDERS.get(engine)?.({ ...buildCtx, visibilityRows });
    if (!entry) continue;
    const defaultModelId = engineModelDefault(engine, modelSource) || undefined;
    const defaultEffort = engineModelDefaultEffort(engine, defaultModelId ?? '', modelSource);
    const hidden = new Set(canonicalizeEngineModelIds(
      engine,
      hiddenModelSlugs(settings, engine),
      visibilityRows.map((row) => row.slug),
    ));
    const visibleModels = hidden.size > 0 ? entry.models.filter((m) => !hidden.has(m.value)) : entry.models;
    const catalogSource = engineManifest(engine)?.modelCatalogSource;
    const modelsDegraded = Boolean(
      (catalogSource === 'dsh-catalog' && buildCtx.dshCatalog?.error)
      || (catalogSource === 'kimi-catalog' && buildCtx.kimiCatalogError)
      || (catalogSource === 'pi-probe' && buildCtx.piCatalog?.error)
      || (catalogSource === 'antigravity-probe' && buildCtx.agyCatalog?.error),
    );
    out[engine] = {
      ...entry,
      models: visibleModels.map((m) => {
        if (m.defaultEffort) return m;
        const row = visibilityRows.find((candidate) => candidate.slug === m.value);
        const mDef = row ? row.defaultEffort : engineModelDefaultEffort(engine, m.value, modelSource);
        return mDef ? { ...m, defaultEffort: mDef } : m;
      }),
      ...(modelsDegraded ? { modelsDegraded: true as const } : {}),
      ...(modelVisibilitySpec(engine) && !modelsDegraded
        ? { visibility: { rows: visibilityRows } }
        : {}),
      ...(defaultModelId ? { defaultModelId } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
    };
  }

  const ocProviderNames = collectProviderNames(ocCatalog?.models ?? []);
  if (Object.keys(ocProviderNames).length) deps.onOcProviderNames?.(ocProviderNames);
  const currentKimiRevision = deps.kimiCatalogRevision?.();
  const staleKimi = Boolean(
    deps.kimiCatalogRevision &&
    wants('kimi') &&
    currentKimiRevision !== kimiRevisionAtStart &&
    kimiCatalogResult?.revision !== currentKimiRevision
  );
  if (staleKimi) delete out.kimi;
  const hasCurrentKimiSnapshot = Boolean(
    deps.kimiCatalogRevision && wants('kimi') &&
    kimiCatalogResult?.revision !== undefined &&
    kimiCatalogResult.revision === currentKimiRevision &&
    kimiConfigGenAfterFetch === kimiConfigInvalidateGen &&
    kimiEngineGenAfterFetch === engineConfigGeneration('kimi'),
  );
  const staleSingle = targetEngines.some(
    (engine) =>
      (singleEngineCommitSeq.get(engine) ?? 0) !== (singleCommitAtStart.get(engine) ?? 0) ||
      singleEngineSnapLoading.has(engine) ||
      (!(hasCurrentKimiSnapshot && engineManifest(engine)?.modelCatalogSource === 'kimi-catalog') &&
        engineConfigGeneration(engine) !== configGenByEngineAtStart.get(engine)),
  );
  const staleConfig = engineConfigsGeneration() !== configGenerationAtStart
    || fullSnapLoadGen !== fullGenAtStart
    || staleSingle
    || ((enginesLoadGeneration !== snapshotGenerationAtStart || (wants('kimi') && kimiConfigInvalidateGen !== kimiConfigGenAtStart)) && !hasCurrentKimiSnapshot);
  const degraded = staleKimi || staleConfig || [
    ocRaw && (!ocCatalog || ocCatalog.error),
    ompRaw && (!ompCatalog || ompCatalog.error),
    dshRaw && (!dshCatalog || dshCatalog.error),
    agy.raw && (!agyCatalog || agyCatalog.error),
    piRaw && (!piCatalog || piCatalog.error),
    kimiRaw && (!kimiCatalogResult || kimiCatalogResult.error),
  ].some(Boolean) || targetEngines.some((engine) => Boolean((snap[engine] as { error?: string } | undefined)?.error));
  return { data: out, pending, agyColdVersionAfter, hasUnknown: hasUnknownProbe(snap, requestedEngines), degraded, kimiRevision: kimiCatalogResult?.revision ?? kimiRevisionAtStart };
}

/** 获取跨引擎设置目录（带 60s 缓存、子集隔离段缓存、单飞合流、世代守卫与超时段自愈作废）。 */
export async function getEngineSettingsCatalog(
  deps: EngineCatalogDeps,
  opts: {
    force?: boolean;
    refresh?: boolean;
    engines?: readonly EngineId[];
    onDiag?: (diag: Record<string, unknown>) => void;
  } = {},
): Promise<RemoteEngineSettingsCatalog> {
  const force = opts.force === true;
  const refresh = opts.refresh === true;
  const norm = normalizeRequestedEngines(opts.engines);
  if (!norm.all && norm.list.length === 0) return {};
  const wantAgy = Boolean(deps.warmAntigravity) && (norm.all || norm.list.includes('antigravity'));
  const wantKimi = norm.all || norm.list.includes('kimi');

  // 1) 新鲜全量缓存直接服务全量或纯投影子集
  if (
    !force &&
    !refresh &&
    engineCatalogCache &&
    engineCatalogCache.kimiRevision === deps.kimiCatalogRevision?.() &&
    engineCatalogCache.configGeneration === engineConfigsGeneration() &&
    Date.now() - engineCatalogCache.at < ENGINE_CATALOG_FRESH_MS &&
    (!wantAgy || engineCatalogCache.hasAgy)
  ) {
    opts.onDiag?.({ cache: 'hit', ageMs: Date.now() - engineCatalogCache.at });
    return norm.all ? engineCatalogCache.data : projectCatalogSubset(engineCatalogCache.data, norm.list);
  }

  // 2) 全量在途可供全量或子集安全复用（补齐 coldAgyVersion 启动基线，修复 null 空洞）
  const agyInFlightStale =
    wantAgy &&
    ((engineCatalogLoadingAgySettledVer !== null && engineCatalogLoadingAgySettledVer !== coldAgyCatalogVersion) ||
      engineCatalogLoadingStartedColdAgyVer !== coldAgyCatalogVersion);
  if (
    (!force || engineCatalogLoadingForce) &&
    engineCatalogLoading &&
    engineCatalogLoadingKimiRevision === deps.kimiCatalogRevision?.() &&
    (!wantKimi || engineCatalogLoadingKimiConfigGen === kimiConfigInvalidateGen) &&
    engineCatalogLoadingConfigGeneration === engineConfigsGeneration() &&
    engineCatalogLoadingGen === engineCatalogGeneration &&
    (!wantAgy || engineCatalogLoadingHasAgy) &&
    !agyInFlightStale
  ) {
    opts.onDiag?.({ cache: 'coalesced' });
    const full = await engineCatalogLoading;
    return norm.all ? full : projectCatalogSubset(full, norm.list);
  }

  // 3) 子集请求走独立段缓存与独立代次守卫（绝不写回全量缓存、不被全量合流）
  if (!norm.all) {
    const segKey = `${norm.key}\0agy:${wantAgy ? 1 : 0}`;
    const segInFlight = segmentLoadingMap.get(segKey);
    if (!force || segInFlight?.force) {
      if (!force && !refresh) {
        const segHit = engineCatalogSegmentCache.get(segKey);
        if (
          segHit &&
          segHit.kimiRevision === deps.kimiCatalogRevision?.() &&
          segHit.configGeneration === engineConfigsGeneration() &&
          segHit.gen === segmentCacheGeneration &&
          (!wantAgy || segHit.coldAgyVer === coldAgyCatalogVersion) &&
          Date.now() - segHit.at < ENGINE_CATALOG_FRESH_MS
        ) {
          opts.onDiag?.({ cache: 'segment-hit', ageMs: Date.now() - segHit.at });
          return segHit.data;
        }
      }
      if (
        segInFlight &&
        segInFlight.kimiRevision === deps.kimiCatalogRevision?.() &&
        (!wantKimi || segInFlight.kimiConfigGen === kimiConfigInvalidateGen) &&
        segInFlight.configGeneration === engineConfigsGeneration() &&
        segInFlight.gen === segmentCacheGeneration &&
        (!wantAgy || segInFlight.coldAgyVer === coldAgyCatalogVersion) &&
        (!wantAgy || segInFlight.hasAgy)
      ) {
        opts.onDiag?.({ cache: 'segment-coalesced' });
        return segInFlight.promise;
      }
    }
    if (force) {
      // 显式子集强刷必须作废全量聚合缓存、重叠子集段、在途全量与目标引擎槽位，避免后续读回旧 full 缓存或并发全量回灌旧值。
      invalidateEngineSettingsCatalog({ engines: norm.list, invalidateConfigSnap: true });
    }
    const segGen = segmentCacheGeneration;
    const segSeq = (segmentLoadSeqByKey.get(segKey) ?? 0) + 1;
    segmentLoadSeqByKey.set(segKey, segSeq);
    const segColdAgy = coldAgyCatalogVersion;
    const segKimiConfigGen = kimiConfigInvalidateGen;
    const loadSeg = buildCatalog(deps, force, refresh, norm.list, undefined, (revision) => {
      const inflight = segmentLoadingMap.get(segKey);
      if (inflight?.gen === segGen && inflight.seq === segSeq) {
        inflight.kimiRevision = revision;
        inflight.kimiConfigGen = kimiConfigInvalidateGen;
      }
    }).then(({ data, pending, agyColdVersionAfter, hasUnknown, degraded, kimiRevision }) => {
      if (kimiRevision !== deps.kimiCatalogRevision?.()) return data;
      if (
        !hasUnknown &&
        !degraded &&
        !catalogHasDegraded(data) &&
        segGen === segmentCacheGeneration &&
        segSeq === segmentLoadSeqByKey.get(segKey) &&
        (!wantAgy || agyColdVersionAfter === coldAgyCatalogVersion)
      ) {
        engineCatalogSegmentCache.set(segKey, {
          at: Date.now(),
          data,
          hasAgy: wantAgy,
          coldAgyVer: agyColdVersionAfter,
          gen: segGen,
          kimiRevision,
          configGeneration: configGen,
        });
        if (wantAgy) agySegmentKeys.add(segKey);
      }
      watchPendingSegments(pending, () => {
        if (segGen !== segmentCacheGeneration || segSeq !== segmentLoadSeqByKey.get(segKey)) return;
        engineCatalogSegmentCache.delete(segKey);
      });
      return data;
    });
    const configGen = engineConfigsGeneration();
    const trackedSeg = loadSeg.finally(() => {
      if (segmentLoadingMap.get(segKey)?.promise === trackedSeg) segmentLoadingMap.delete(segKey);
    });
    segmentLoadingMap.set(segKey, {
      promise: trackedSeg,
      gen: segGen,
      seq: segSeq,
      coldAgyVer: segColdAgy,
      hasAgy: wantAgy,
      force,
      kimiRevision: deps.kimiCatalogRevision?.(),
      kimiConfigGen: segKimiConfigGen,
      configGeneration: configGen,
    });
    return trackedSeg;
  }

  const t0 = Date.now();
  const gen = engineCatalogGeneration;
  const loadSeq = ++engineCatalogLoadSeq;
  const kimiConfigGen = kimiConfigInvalidateGen;
  engineCatalogLoadingStartedColdAgyVer = coldAgyCatalogVersion;
  engineCatalogLoadingAgySettledVer = null;
  const load = buildCatalog(deps, force, refresh, undefined, (ver) => {
    if (loadSeq === engineCatalogLoadSeq) engineCatalogLoadingAgySettledVer = ver;
  }, (revision) => {
    if (loadSeq === engineCatalogLoadSeq) {
      engineCatalogLoadingKimiRevision = revision;
      engineCatalogLoadingKimiConfigGen = kimiConfigInvalidateGen;
    }
  }).then(({ data, pending, agyColdVersionAfter, hasUnknown, degraded, kimiRevision }) => {
    watchPendingSegments(pending, () => {
      if (gen === engineCatalogGeneration && loadSeq === engineCatalogLoadSeq) engineCatalogCache = null;
    });
    if (kimiRevision !== deps.kimiCatalogRevision?.()) return data;
    if (hasUnknown || degraded || catalogHasDegraded(data)) return data;
    if (gen !== engineCatalogGeneration || agyColdVersionAfter !== coldAgyCatalogVersion) return data;
    if (loadSeq !== engineCatalogLoadSeq) return data;
    engineCatalogCache = { at: Date.now(), data, hasAgy: wantAgy, kimiRevision, configGeneration: configGen };
    return data;
  });

  const configGen = engineConfigsGeneration();
  let tracked: Promise<RemoteEngineSettingsCatalog>;
  tracked = load.finally(() => {
    if (engineCatalogLoading === tracked) {
      engineCatalogLoading = null;
      engineCatalogLoadingForce = false;
      engineCatalogLoadingKimiRevision = undefined;
      engineCatalogLoadingKimiConfigGen = -1;
      engineCatalogLoadingConfigGeneration = -1;
      engineCatalogLoadingGen = -1;
      engineCatalogLoadingHasAgy = false;
      engineCatalogLoadingStartedColdAgyVer = 0;
      engineCatalogLoadingAgySettledVer = null;
    }
    opts.onDiag?.({ cache: 'miss', force, refresh, buildMs: Date.now() - t0 });
  });
  engineCatalogLoading = tracked;
  engineCatalogLoadingForce = force;
  engineCatalogLoadingKimiRevision = deps.kimiCatalogRevision?.();
  engineCatalogLoadingKimiConfigGen = kimiConfigGen;
  engineCatalogLoadingConfigGeneration = configGen;
  engineCatalogLoadingGen = gen;
  engineCatalogLoadingHasAgy = wantAgy;
  return tracked;
}
