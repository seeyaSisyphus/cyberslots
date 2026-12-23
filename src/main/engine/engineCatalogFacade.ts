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
import { antigravityAccountPoolSupported, type AntigravityAccountSlotId } from '@shared/antigravity';
import type { PiCatalogSnapshot } from '@shared/ipc';
import type {
  AppSettings,
  EngineConfigsSnapshot,
  EngineId,
  KimiCatalogModel,
  SessionMeta,
} from '@shared/types';
import { ENGINE_LABELS } from '@shared/types';
import { engineManifest, kimiKapCatalogAvailable } from '@shared/engines';
import { mergeEngineAvailabilityFromSnapshot } from '@shared/engineAvailability';
import { collectProviderNames, hiddenModelSlugs, modelProviderLabel, modelVisibilitySpec } from '@shared/modelCatalog';
import {
  canonicalizeEngineModelIds,
  engineDefaultEfforts,
  engineModelDefault,
  engineModelDefaultEffort,
  enumerateEngineVisibilityRows,
  type EngineModelSource,
} from '@shared/engineModelCatalog';
import type {
  EngineInfo,
  RemoteEngineModelOption,
  RemoteEngineSettingsCatalog,
} from '@shared/remote';

import { readEngineConfigs } from '../config/engineConfigs';
import { codexProviderCatalogsWithActiveProfile } from '../config/codexProviders';
import type { SettingsStore } from '../config/settings';
import { L } from '../i18n';
import { log } from '../log/logger';
import { withTimeout } from '../util/async';
import type { SessionAccountRecovery } from './engineAccountRecovery';
import { enginePlugin, type EffortProviderHosts, type EffortView } from './plugins';
import { fetchOmpCatalogCached } from './ompShared/resolveOmp';
import { piCatalogSnapshotFromProbe, warmPiCatalog } from './pi/piCatalogProbe';
import type { OpencodeServerHost } from './opencode/OpencodeServerHost';
import type { DshCatalogService } from './dsh/DshCatalog';
import type { KapServerHost } from './kimi/KapServerHost';

import type { AntigravitySlotModelFallback } from './antigravity/antigravityCatalog';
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
  Pick<SessionAccountRecovery, 'hasRestrictedSlot' | 'isSlotUsable' | 'isSlotModelUnavailable'>
>;

export function isAntigravitySlotValidForCommit(
  recovery: AntigravityCommitRecovery | undefined,
  slot: AntigravityAccountSlotId,
  modelId?: string,
): boolean {
  if (!recovery) return true;
  if (recovery.hasRestrictedSlot?.()) return false;
  if (recovery.isSlotUsable && !recovery.isSlotUsable(slot)) return false;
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
export const PI_CATALOG_BUDGET_MS = 15_000;
export const KIMI_CATALOG_BUDGET_MS = 5_000;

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

let enginesCache: { at: number; snap: EngineConfigsSnapshot } | null = null;
let enginesLoading: Promise<EngineConfigsSnapshot> | null = null;
let enginesLoadingForce = false;
let enginesLoadingGen = -1;
let enginesSnapGen = 0;
let enginesLoadGeneration = 0;
let enginesSnapRevision = 0;

/** 当前引擎配置作废代次（单调递增，供远端目录水合守卫丢弃在途陈旧结果）。 */
export function engineConfigsGeneration(): number {
  return enginesSnapGen;
}

/** 当前引擎配置快照修订号（作废或刷新落盘缓存时递增，供远端按需重刷 providerBaseUrls）。 */
export function engineConfigsRevision(): number {
  return enginesSnapRevision;
}

let engineCatalogCache: { at: number; data: RemoteEngineSettingsCatalog; hasAgy: boolean; kimiRevision?: number; configGeneration: number } | null = null;
let engineCatalogLoading: Promise<RemoteEngineSettingsCatalog> | null = null;
let engineCatalogLoadingForce = false;
let engineCatalogLoadingKimiRevision: number | undefined;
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
  { promise: Promise<RemoteEngineSettingsCatalog>; gen: number; seq: number; coldAgyVer: number; hasAgy: boolean; force: boolean; kimiRevision?: number; configGeneration: number }
>();

function catalogHasDegraded(data: RemoteEngineSettingsCatalog): boolean {
  return Object.values(data).some((entry) => entry?.modelsDegraded === true);
}

/** 作废聚合目录、子集段缓存与引擎快照缓存并推进世代号。 */
export function invalidateEngineSettingsCatalog(opts?: { coldAntigravityPopulate?: boolean }): void {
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
  engineCatalogSegmentCache.clear();
  agySegmentKeys.clear();
  segmentLoadingMap.clear();
  engineCatalogGeneration += 1;
  segmentCacheGeneration += 1;
  engineCatalogLoadingAgySettledVer = null;
  enginesSnapGen += 1;
  enginesLoadGeneration += 1;
  enginesSnapRevision += 1;
  enginesCache = null;
  enginesLoading = null;
  enginesLoadingForce = false;
  enginesLoadingGen = -1;
  engineCatalogLoadingForce = false;
  engineCatalogLoadingKimiRevision = undefined;
}

export function invalidateKimiCatalogCaches(): void {
  engineCatalogCache = null;
  engineCatalogSegmentCache.clear();
  enginesCache = null;
  enginesLoadGeneration += 1;
  enginesLoading = null;
  enginesLoadingForce = false;
  enginesLoadingGen = -1;
}

export function settleSegment<T>(p: Promise<T>, budgetMs: number, label: string): Promise<T | null> {
  const settled = budgetMs > 0 ? withTimeout(p, budgetMs, `${label} 目录探测超预算`) : p;
  return settled.catch(() => null);
}

function watchPendingSegments(pending: readonly Promise<SegmentCatalog | null>[], onSettled: () => void): void {
  for (const promise of pending) void promise.then(onSettled, onSettled);
}

function hasUnknownProbe(snap: EngineConfigsSnapshot, engines?: readonly EngineId[]): boolean {
  const keys = engines ?? (Object.keys(ENGINE_LABELS) as EngineId[]);
  for (const id of keys) {
    const entry = snap?.[id] as { probeState?: string; authProbeState?: string; catalogProbeState?: string } | undefined;
    if (entry?.probeState === 'unknown' || entry?.authProbeState === 'unknown' || entry?.catalogProbeState === 'unknown') {
      return true;
    }
  }
  return false;
}

function startEngineSnapLoad(settings: SettingsStore, force = false): Promise<EngineConfigsSnapshot> {
  // 仅允许合流同一世代的在途读取；且 force 不得 join 在途非 force 读取，否则手机端/远控显式刷新或作废后的重拉会被旧读取吞掉。
  if (enginesLoading && enginesLoadingGen === enginesLoadGeneration && (!force || enginesLoadingForce)) return enginesLoading;
  if (force) {
    enginesSnapGen += 1;
    enginesLoadGeneration += 1;
    enginesSnapRevision += 1;
    enginesCache = null;
  }
  const gen = enginesLoadGeneration;
  const s = settings.get();
  const p = readEngineConfigs({
    claudeCliPath: s.claudeCliPath,
    dshCliPath: s.dshCliPath,
    dshSourceDir: s.dshSourceDir,
    piCliPath: s.piCliPath,
    antigravityCliPath: s.antigravityCliPath,
    ...(force ? { force: true } : {}),
  }).then((snap) => {
    if (gen === enginesLoadGeneration) {
      // 含 unknown 探针结果的快照绝不写进 60s SWR 缓存，确保下次读取立即自愈。
      if (!hasUnknownProbe(snap)) enginesCache = { at: Date.now(), snap };
      enginesSnapRevision += 1;
    }
    return snap;
  });
  const chained = p.finally(() => {
    if (enginesLoading === chained) {
      enginesLoading = null;
      enginesLoadingForce = false;
      enginesLoadingGen = -1;
    }
  });
  enginesLoading = chained;
  enginesLoadingForce = force;
  enginesLoadingGen = gen;
  return chained;
}

/** 读取引擎安装/配置快照（60s SWR 缓存 + 单飞合并；force=true 绕过缓存同步等待）。 */
export async function loadEngineConfigsSnap(
  force: boolean,
  settings: SettingsStore,
): Promise<EngineConfigsSnapshot> {
  if (force || !enginesCache) return startEngineSnapLoad(settings, force);
  if (Date.now() - enginesCache.at < ENGINES_SNAP_FRESH_MS) return enginesCache.snap;
  void startEngineSnapLoad(settings).catch(() => undefined);
  return enginesCache.snap;
}

export function refreshOmpCatalog(): ReturnType<typeof fetchOmpCatalogCached> {
  return fetchOmpCatalogCached(true);
}

/** 引擎可用性列表（顺序跟随 settings.engineOrder；对 probeState==='unknown' 保守不折成不可用）。 */
export async function listAvailableEngines(
  force: boolean,
  settings: SettingsStore,
): Promise<EngineInfo[]> {
  const snap = await loadEngineConfigsSnap(force, settings);
  const avail = mergeEngineAvailabilityFromSnapshot(null, snap);
  const order = settings.get().engineOrder ?? (Object.keys(ENGINE_LABELS) as EngineId[]);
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
  if (raw === undefined) return { all: true, list: Object.keys(ENGINE_LABELS) as EngineId[], key: '*' };
  const valid = new Set<string>(Object.keys(ENGINE_LABELS));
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
  const wantedSet = isSubset ? new Set<EngineId>(requestedEngines) : undefined;
  const wants = (id: EngineId): boolean => !wantedSet || wantedSet.has(id);
  const settings = deps.settings.get();
  const kimiRevisionAtStart = deps.kimiCatalogRevision?.();
  // 契约 173：refresh 只绕过聚合缓存，严禁把 force 升级传播给底层探针（避免误杀进程/清冷却）。
  const snapLoading = isSubset
    ? readEngineConfigs({
        claudeCliPath: settings.claudeCliPath,
        dshCliPath: settings.dshCliPath,
        dshSourceDir: settings.dshSourceDir,
        piCliPath: settings.piCliPath,
        antigravityCliPath: settings.antigravityCliPath,
        ...(force ? { force: true } : {}),
        engines: requestedEngines,
      })
    : loadEngineConfigsSnap(force, deps.settings);
  const configGenerationAtStart = engineConfigsGeneration();
  const snapshotGenerationAtStart = enginesLoadGeneration;
  const snap = await snapLoading;
  const ocRaw =
    wants('opencode') && deps.opencodeHost && snap.opencode?.installed !== false
      ? deps.opencodeHost.getCatalog(force, refresh)
      : null;
  const ompRaw = wants('omp') && snap.omp?.installed !== false ? fetchOmpCatalogCached(force) : null;
  const dshRaw =
    wants('dsh') && deps.dshCatalog && snap.dsh?.installed !== false ? deps.dshCatalog.get(force) : null;
  const kimiKapAvailable = kimiKapCatalogAvailable(snap.kimi?.kap);
  const kimiRaw: Promise<{ models: readonly KimiCatalogModel[]; error?: string; revision?: number }> | null =
    wants('kimi') && (deps.kimiCatalogSnapshot || deps.kimiCatalog) && kimiKapAvailable && !snap.kimi?.error && snap.kimi?.probeState !== 'unknown'
      ? (deps.kimiCatalogSnapshot
          ? deps.kimiCatalogSnapshot(force, false)
          : deps.kimiCatalog!(force, false).then((models): { models: readonly KimiCatalogModel[]; revision?: number } => ({ models })))
        .then((result) => {
          if (result.revision !== undefined && result.revision === deps.kimiCatalogRevision?.()) {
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
    ompRaw ? settleSegment(ompRaw, 0, 'omp') : Promise.resolve(null),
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

  const rawList: Array<Promise<SegmentCatalog> | null> = [ocRaw, dshRaw, agy.raw, piRaw, kimiRaw];
  const pending = rawList
    .filter((_, idx) => [ocCatalog, dshCatalog, agyCatalog, piCatalog, kimiCatalogResult][idx] === null)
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
    codexProviderCatalogs: codexProviderCatalogsWithActiveProfile(snap.codex),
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
  const targetEngines = requestedEngines ?? (Object.keys(ENGINE_LABELS) as EngineId[]);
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
    kimiCatalogResult.revision === currentKimiRevision,
  );
  const staleConfig = engineConfigsGeneration() !== configGenerationAtStart
    || (enginesLoadGeneration !== snapshotGenerationAtStart && !hasCurrentKimiSnapshot);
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
        segInFlight.configGeneration === engineConfigsGeneration() &&
        segInFlight.gen === segmentCacheGeneration &&
        (!wantAgy || segInFlight.coldAgyVer === coldAgyCatalogVersion) &&
        (!wantAgy || segInFlight.hasAgy)
      ) {
        opts.onDiag?.({ cache: 'segment-coalesced' });
        return segInFlight.promise;
      }
    }
    const segGen = segmentCacheGeneration;
    const segSeq = (segmentLoadSeqByKey.get(segKey) ?? 0) + 1;
    segmentLoadSeqByKey.set(segKey, segSeq);
    const segColdAgy = coldAgyCatalogVersion;
    const loadSeg = buildCatalog(deps, force, refresh, norm.list, undefined, (revision) => {
      const inflight = segmentLoadingMap.get(segKey);
      if (inflight?.gen === segGen && inflight.seq === segSeq) inflight.kimiRevision = revision;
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
      configGeneration: configGen,
    });
    return trackedSeg;
  }

  const t0 = Date.now();
  const gen = engineCatalogGeneration;
  const loadSeq = ++engineCatalogLoadSeq;
  engineCatalogLoadingStartedColdAgyVer = coldAgyCatalogVersion;
  engineCatalogLoadingAgySettledVer = null;
  const load = buildCatalog(deps, force, refresh, undefined, (ver) => {
    if (loadSeq === engineCatalogLoadSeq) engineCatalogLoadingAgySettledVer = ver;
  }, (revision) => {
    if (loadSeq === engineCatalogLoadSeq) engineCatalogLoadingKimiRevision = revision;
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
  engineCatalogLoadingConfigGeneration = configGen;
  engineCatalogLoadingGen = gen;
  engineCatalogLoadingHasAgy = wantAgy;
  return tracked;
}
