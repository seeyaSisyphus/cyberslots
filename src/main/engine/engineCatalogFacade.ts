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
import { antigravityAccountPoolSupported, type AntigravityAccountSlotId } from '@shared/antigravity';
import type { PiCatalogSnapshot } from '@shared/ipc';
import type {
  AppSettings,
  EngineConfigsSnapshot,
  EngineId,
  KimiCatalogModel,
  SessionMeta,
} from '@shared/types';
import { ENGINE_LABELS, OMP_BASE_EFFORTS } from '@shared/types';
import { engineAvailabilityFromSnapshot } from '@shared/engineAvailability';
import { collectProviderNames, hiddenModelSlugs, modelProviderLabel } from '@shared/modelCatalog';
import {
  CLAUDE_EFFORTS,
  CODEX_FALLBACK_EFFORTS,
  claudeModelOptions,
  engineDefaultEfforts,
  engineModelDefault,
  engineModelDefaultEffort,
  type EngineModelSource,
} from '@shared/engineModelCatalog';
import type {
  EngineInfo,
  RemoteEngineModelOption,
  RemoteEngineSettingsCatalog,
} from '@shared/remote';

import { readEngineConfigs } from '../config/engineConfigs';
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

export async function fetchKimiCatalog(kapHost: KapServerHost): Promise<KimiCatalogModel[]> {
  return kapHost.fetchModelCatalog();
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
  dshCatalog?: DshCatalogService;
  warmAntigravity?: WarmAntigravityFn;
  onOcProviderNames?: (names: Record<string, string>) => void;
}

let enginesCache: { at: number; snap: EngineConfigsSnapshot } | null = null;
let enginesLoading: Promise<EngineConfigsSnapshot> | null = null;
let enginesLoadingForce = false;
let enginesLoadingGen = -1;
let enginesSnapGen = 0;

let engineCatalogCache: { at: number; data: RemoteEngineSettingsCatalog; hasAgy: boolean } | null = null;
let engineCatalogLoading: Promise<RemoteEngineSettingsCatalog> | null = null;
let engineCatalogGeneration = 0;
let coldAgyCatalogVersion = 0;
let engineCatalogLoadingGen = -1;
let engineCatalogLoadingHasAgy = false;
let engineCatalogLoadingAgySettledVer: number | null = null;
let engineCatalogLoadSeq = 0;

/** 作废聚合目录与引擎快照缓存并推进世代号：确保未落地的在途构建不再写回过期结果，也不再被后续请求合流复用。
 *  `coldAntigravityPopulate` 用于冷槽首次探测落地：只清既有缓存并推进冷态版本，不打断正由本次构建自身驱动的 Antigravity 探针。 */
export function invalidateEngineSettingsCatalog(opts?: { coldAntigravityPopulate?: boolean }): void {
  engineCatalogCache = null;
  if (opts?.coldAntigravityPopulate) {
    coldAgyCatalogVersion += 1;
    return;
  }
  engineCatalogGeneration += 1;
  engineCatalogLoadingAgySettledVer = null;
  enginesSnapGen += 1;
  enginesCache = null;
  enginesLoading = null;
  enginesLoadingForce = false;
  enginesLoadingGen = -1;
}

export function settleSegment<T>(p: Promise<T>, budgetMs: number, label: string): Promise<T | null> {
  const settled = budgetMs > 0 ? withTimeout(p, budgetMs, `${label} 目录探测超预算`) : p;
  return settled.catch(() => null);
}

function startEngineSnapLoad(settings: SettingsStore, force = false): Promise<EngineConfigsSnapshot> {
  // 仅允许合流同一世代的在途读取；且 force 不得 join 在途非 force 读取，否则手机端/远控显式刷新或作废后的重拉会被旧读取吞掉。
  if (enginesLoading && enginesLoadingGen === enginesSnapGen && (!force || enginesLoadingForce)) return enginesLoading;
  if (force) {
    enginesSnapGen += 1;
    enginesCache = null;
  }
  const gen = enginesSnapGen;
  const s = settings.get();
  const p = readEngineConfigs({
    claudeCliPath: s.claudeCliPath,
    dshCliPath: s.dshCliPath,
    dshSourceDir: s.dshSourceDir,
    piCliPath: s.piCliPath,
    antigravityCliPath: s.antigravityCliPath,
    ...(force ? { force: true } : {}),
  }).then((snap) => {
    if (gen === enginesSnapGen) enginesCache = { at: Date.now(), snap };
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

/** 引擎可用性列表（顺序跟随 settings.engineOrder）。 */
export async function listAvailableEngines(
  force: boolean,
  settings: SettingsStore,
): Promise<EngineInfo[]> {
  const snap = await loadEngineConfigsSnap(force, settings);
  const avail = engineAvailabilityFromSnapshot(snap);
  const order = settings.get().engineOrder ?? (Object.keys(ENGINE_LABELS) as EngineId[]);
  return order.map((id) => ({ id, label: ENGINE_LABELS[id], available: avail[id] }));
}

type OcCatalogData = Awaited<ReturnType<OpencodeServerHost['getCatalog']>>;
type OmpCatalogData = Awaited<ReturnType<typeof fetchOmpCatalogCached>>;
type DshCatalogData = Awaited<ReturnType<DshCatalogService['get']>>;
type AgyCatalogData = { models: ReadonlyArray<{ slug: string; displayName?: string; efforts?: string[]; defaultEffort?: string }>; error?: string };

interface BuildContext {
  snap: EngineConfigsSnapshot;
  settings: AppSettings;
  hiddenOc: Set<string>;
  hiddenOmp: Set<string>;
  hiddenPi: Set<string>;
  ocCatalog: OcCatalogData | null;
  ompCatalog: OmpCatalogData | null;
  dshCatalog: DshCatalogData | null;
  agyCatalog: AgyCatalogData | null;
  piCatalog: PiCatalogSnapshot | null;
}

function opt(
  value: string,
  label: string,
  efforts: string[],
  provider?: string,
  providerLabel?: string,
): RemoteEngineModelOption {
  return { value, label, efforts, provider, providerLabel };
}

type SegmentEntry = NonNullable<RemoteEngineSettingsCatalog[EngineId]>;
type SegmentBuilder = (ctx: BuildContext) => SegmentEntry | undefined;

const SEGMENT_BUILDERS = new Map<EngineId, SegmentBuilder>([
  ['codex', ({ snap }) => ({
    models: (snap.codex.catalogModels ?? []).map((m) =>
      opt(m.slug, m.displayName ?? m.slug, m.efforts?.length ? m.efforts : CODEX_FALLBACK_EFFORTS),
    ),
    defaultEfforts: engineDefaultEfforts('codex'),
  })],
  ['kimi', ({ snap }) => {
    const providerOf = new Map<string, string>();
    for (const p of snap.kimi.providers ?? []) {
      for (const m of p.models) providerOf.set(m.alias, p.id);
    }
    const entries = (snap.kimi.providers ?? []).flatMap((p) => p.models);
    const aliases = [...new Set(entries.map((m) => m.alias))];
    return {
      models: aliases.map((a) => {
        const entry = entries.find((m) => m.alias === a);
        return opt(a, a, entry?.efforts && entry.efforts.length >= 2 ? entry.efforts : [], providerOf.get(a));
      }),
      defaultEfforts: engineDefaultEfforts('kimi'),
    };
  }],
  ['opencode', ({ ocCatalog, hiddenOc }) => {
    if (!ocCatalog || ocCatalog.error) return undefined;
    const providerNames = collectProviderNames(ocCatalog.models);
    return {
      models: ocCatalog.models
        .filter((m) => !hiddenOc.has(m.slug))
        .map((m) => {
          const providerLabel = providerNames[m.providerID] ?? m.providerName ?? m.providerID;
          return opt(m.slug, `${providerLabel} / ${m.displayName ?? m.modelID}`, m.efforts ?? [], m.providerID, providerLabel);
        }),
      defaultEfforts: engineDefaultEfforts('opencode'),
      visibility: {
        rows: ocCatalog.models.map((m) => ({
          slug: m.slug,
          providerID: m.providerID,
          providerName: providerNames[m.providerID] ?? m.providerName ?? m.providerID,
          label: m.displayName ?? m.modelID,
          ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
        })),
      },
    };
  }],
  ['omp', ({ ompCatalog, hiddenOmp }) => {
    if (!ompCatalog || ompCatalog.error) return undefined;
    const providerNames: Record<string, string> = {};
    for (const m of ompCatalog.models) {
      if (m.provider && m.providerName && !(m.provider in providerNames)) {
        providerNames[m.provider] = m.providerName;
      }
    }
    return {
      models: ompCatalog.models
        .filter((m) => !hiddenOmp.has(m.slug))
        .map((m) => opt(
          m.slug,
          `${m.provider} / ${m.displayName ?? m.modelID}`,
          m.reasoning === false ? [] : m.efforts?.length ? [...OMP_BASE_EFFORTS, ...m.efforts] : OMP_BASE_EFFORTS,
          m.provider,
          modelProviderLabel(m.provider, providerNames),
        )),
      defaultEfforts: engineDefaultEfforts('omp'),
      visibility: {
        rows: ompCatalog.models.map((m) => ({
          slug: m.slug,
          providerID: m.provider,
          providerName: m.providerName ?? m.provider,
          label: m.displayName ?? m.modelID,
          ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
        })),
      },
    };
  }],
  ['claude', ({ snap, settings }) => ({
    models: claudeModelOptions(snap.claude, settings.language).map((m) => opt(m.value, m.label, CLAUDE_EFFORTS)),
    defaultEfforts: engineDefaultEfforts('claude'),
    ...(snap.claude.modelLabels ? { modelLabels: snap.claude.modelLabels } : {}),
  })],
  ['pi', ({ piCatalog, hiddenPi }) => {
    if (!piCatalog || (piCatalog.error && piCatalog.models.length === 0)) return undefined;
    return {
      models: piCatalog.models
        .filter((m) => !hiddenPi.has(m.slug))
        .map((m) => opt(m.slug, `${m.provider} / ${m.displayName ?? m.modelID}`, m.efforts ?? [], m.provider)),
      defaultEfforts: engineDefaultEfforts('pi'),
      visibility: {
        rows: piCatalog.models.map((m) => ({
          slug: m.slug,
          providerID: m.provider,
          providerName: modelProviderLabel(m.provider),
          label: m.displayName ?? m.modelID,
          ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
        })),
      },
    };
  }],
  ['antigravity', ({ agyCatalog }) => {
    if (!agyCatalog || (agyCatalog.error && agyCatalog.models.length === 0)) return undefined;
    return {
      models: agyCatalog.models.map((m) => opt(m.slug, m.displayName ?? m.slug, m.efforts ?? [], undefined)),
      defaultEfforts: engineDefaultEfforts('antigravity'),
    };
  }],
  ['dsh', ({ dshCatalog }) => {
    if (!dshCatalog || (dshCatalog.error && !(dshCatalog.presets?.length > 0))) return undefined;
    return {
      models: (!dshCatalog.error ? dshCatalog.models : []).map((m) =>
        opt(m.slug, `${m.provider} / ${m.displayName ?? m.model}`, m.efforts ?? [], m.provider),
      ),
      defaultEfforts: engineDefaultEfforts('dsh'),
      presets: dshCatalog.presets.map((p) => ({
        id: p.id,
        ...(p.label ? { label: p.label } : {}),
        ...(p.description ? { description: p.description } : {}),
        ...(p.isDefault ? { isDefault: true as const } : {}),
      })),
      ...(dshCatalog.presetsDegraded ? { presetsDegraded: dshCatalog.presetsDegraded } : {}),
    };
  }],
]);

async function buildCatalog(
  deps: EngineCatalogDeps,
  force: boolean,
  refresh: boolean,
  onAgySettled?: (ver: number) => void,
): Promise<{
  data: RemoteEngineSettingsCatalog;
  pending: Promise<SegmentCatalog | null>[];
  agyColdVersionAfter: number;
}> {
  const probeForce = force || refresh;
  const snap = await loadEngineConfigsSnap(probeForce, deps.settings);
  const settings = deps.settings.get();
  const ocRaw = deps.opencodeHost && snap.opencode?.installed !== false ? deps.opencodeHost.getCatalog(force, refresh) : null;
  const ompRaw = snap.omp?.installed !== false ? fetchOmpCatalogCached(force) : null;
  const dshRaw = deps.dshCatalog && snap.dsh?.installed !== false ? deps.dshCatalog.get(force) : null;
  const agy =
    deps.warmAntigravity && snap.antigravity?.installed !== false
      ? deps.warmAntigravity(settings.antigravityCliPath, probeForce, settleSegment)
      : { raw: null, settled: Promise.resolve(null) };
  // Pi 目录需经一次性只读 RPC 探针（warmPiCatalog）获取，已缓存时零 spawn 直返；
  // 超预算则省略段并在后台完成可用目录后作废聚合缓存（自愈）。
  const piRaw = snap.pi?.installed
    ? warmPiCatalog({ explicitPath: settings.piCliPath, force: probeForce }).then(piCatalogSnapshotFromProbe)
    : null;

  const [ocCatalog, ompCatalog, dshCatalog, agySettledWithVersion, piCatalog] = await Promise.all([
    ocRaw ? settleSegment(ocRaw, OPENCODE_CATALOG_BUDGET_MS, 'opencode') : Promise.resolve(null),
    ompRaw ? settleSegment(ompRaw, 0, 'omp') : Promise.resolve(null),
    dshRaw ? settleSegment(dshRaw, DSH_CATALOG_BUDGET_MS, 'dsh') : Promise.resolve(null),
    (agy.settled as Promise<AgyCatalogData | null>).then((val) => {
      const ver = coldAgyCatalogVersion;
      onAgySettled?.(ver);
      return { val, ver };
    }),
    piRaw ? settleSegment(piRaw, PI_CATALOG_BUDGET_MS, 'pi') : Promise.resolve(null),
  ]);
  const agyCatalog = agySettledWithVersion.val;
  const agyColdVersionAfter = agySettledWithVersion.ver;

  const rawList: Array<Promise<SegmentCatalog> | null> = [ocRaw, dshRaw, agy.raw, piRaw];
  const pending = rawList
    .filter((_, idx) => [ocCatalog, dshCatalog, agyCatalog, piCatalog][idx] === null)
    .filter((raw): raw is Promise<SegmentCatalog> => raw !== null);

  const buildCtx: BuildContext = {
    snap,
    settings,
    hiddenOc: new Set(hiddenModelSlugs(settings, 'opencode')),
    hiddenOmp: new Set(hiddenModelSlugs(settings, 'omp')),
    hiddenPi: new Set(hiddenModelSlugs(settings, 'pi')),
    ocCatalog,
    ompCatalog,
    dshCatalog,
    agyCatalog,
    piCatalog,
  };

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
    })),
    settings,
    lang: settings.language,
  };

  const out: RemoteEngineSettingsCatalog = {};
  for (const engine of Object.keys(ENGINE_LABELS) as EngineId[]) {
    const entry = SEGMENT_BUILDERS.get(engine)?.(buildCtx);
    if (!entry) continue;
    const defaultModelId = engineModelDefault(engine, modelSource) || undefined;
    const defaultEffort = engineModelDefaultEffort(engine, defaultModelId ?? '', modelSource);
    out[engine] = {
      ...entry,
      models: entry.models.map((m) => {
        const mDef = engineModelDefaultEffort(engine, m.value, modelSource);
        return mDef ? { ...m, defaultEffort: mDef } : m;
      }),
      ...(defaultModelId ? { defaultModelId } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
    };
  }

  const ocProviderNames = collectProviderNames(ocCatalog?.models ?? []);
  if (Object.keys(ocProviderNames).length) deps.onOcProviderNames?.(ocProviderNames);
  return { data: out, pending, agyColdVersionAfter };
}

/** 获取跨引擎设置目录（带 60s 缓存、单飞合流、世代守卫与超时段自愈作废）。 */
export async function getEngineSettingsCatalog(
  deps: EngineCatalogDeps,
  opts: {
    force?: boolean;
    refresh?: boolean;
    onDiag?: (diag: Record<string, unknown>) => void;
  } = {},
): Promise<RemoteEngineSettingsCatalog> {
  const force = opts.force === true;
  const refresh = opts.refresh === true;
  const wantAgy = Boolean(deps.warmAntigravity);
  if (
    !force &&
    !refresh &&
    engineCatalogCache &&
    Date.now() - engineCatalogCache.at < ENGINE_CATALOG_FRESH_MS &&
    (!wantAgy || engineCatalogCache.hasAgy)
  ) {
    opts.onDiag?.({ cache: 'hit', ageMs: Date.now() - engineCatalogCache.at });
    return engineCatalogCache.data;
  }
  const agyInFlightStale =
    wantAgy &&
    engineCatalogLoadingAgySettledVer !== null &&
    engineCatalogLoadingAgySettledVer !== coldAgyCatalogVersion;
  if (
    !force &&
    !refresh &&
    engineCatalogLoading &&
    engineCatalogLoadingGen === engineCatalogGeneration &&
    (!wantAgy || engineCatalogLoadingHasAgy) &&
    !agyInFlightStale
  ) {
    opts.onDiag?.({ cache: 'coalesced' });
    return engineCatalogLoading;
  }

  const t0 = Date.now();
  const gen = engineCatalogGeneration;
  const loadSeq = ++engineCatalogLoadSeq;
  engineCatalogLoadingAgySettledVer = null;
  const load = buildCatalog(deps, force, refresh, (ver) => {
    if (loadSeq === engineCatalogLoadSeq) engineCatalogLoadingAgySettledVer = ver;
  }).then(({ data, pending, agyColdVersionAfter }) => {
    if (gen !== engineCatalogGeneration || agyColdVersionAfter !== coldAgyCatalogVersion) return data;
    if (loadSeq !== engineCatalogLoadSeq) return data;
    engineCatalogCache = { at: Date.now(), data, hasAgy: wantAgy };
    for (const p of pending) {
      void p.then(
        (seg) => {
          const usable = !!seg && !seg.error && seg.models.length > 0;
          if (usable && engineCatalogCache?.data === data) engineCatalogCache = null;
        },
        () => undefined,
      );
    }
    return data;
  });

  let tracked: Promise<RemoteEngineSettingsCatalog>;
  tracked = load.finally(() => {
    if (engineCatalogLoading === tracked) {
      engineCatalogLoading = null;
      engineCatalogLoadingGen = -1;
      engineCatalogLoadingHasAgy = false;
      engineCatalogLoadingAgySettledVer = null;
    }
    opts.onDiag?.({ cache: 'miss', force, refresh, buildMs: Date.now() - t0 });
  });
  engineCatalogLoading = tracked;
  engineCatalogLoadingGen = gen;
  engineCatalogLoadingHasAgy = wantAgy;
  return tracked;
}
