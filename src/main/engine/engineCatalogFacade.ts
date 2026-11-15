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
import type {
  AppSettings,
  EngineConfigsSnapshot,
  EngineId,
} from '@shared/types';
import { ENGINE_LABELS, OMP_BASE_EFFORTS } from '@shared/types';
import { engineAvailabilityFromSnapshot } from '@shared/engineAvailability';
import { collectProviderNames, hiddenModelSlugs } from '@shared/modelCatalog';
import { CLAUDE_EFFORTS, CODEX_FALLBACK_EFFORTS, claudeModelOptions, engineDefaultEfforts } from '@shared/engineModelCatalog';
import type {
  EngineInfo,
  RemoteEngineModelOption,
  RemoteEngineSettingsCatalog,
} from '@shared/remote';

import { readEngineConfigs } from '../config/engineConfigs';
import type { SettingsStore } from '../config/settings';
import { withTimeout } from '../util/async';
import { fetchOmpCatalogCached } from './ompShared/resolveOmp';
import { getPiCatalog } from './pi/piCatalog';
import { warmQoderCatalog, qoderCatalogSnapshotFromProbe } from './qoder/qoderCatalogProbe';
import type { OpencodeServerHost } from './opencode/OpencodeServerHost';
import type { DshCatalogService } from './dsh/DshCatalog';

const ENGINES_SNAP_FRESH_MS = 60_000;
const ENGINE_CATALOG_FRESH_MS = 60_000;

export const DSH_CATALOG_BUDGET_MS = 5_000;
export const OPENCODE_CATALOG_BUDGET_MS = 15_000;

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
  opencodeHost?: OpencodeServerHost;
  dshCatalog?: DshCatalogService;
  warmAntigravity?: WarmAntigravityFn;
  onOcProviderNames?: (names: Record<string, string>) => void;
}

let enginesCache: { at: number; snap: EngineConfigsSnapshot } | null = null;
let enginesLoading: Promise<EngineConfigsSnapshot> | null = null;

let engineCatalogCache: { at: number; data: RemoteEngineSettingsCatalog; hasAgy: boolean } | null = null;
let engineCatalogLoading: Promise<RemoteEngineSettingsCatalog> | null = null;
let engineCatalogGeneration = 0;
let engineCatalogLoadingGen = -1;
let engineCatalogLoadingHasAgy = false;
let engineCatalogLoadSeq = 0;

/** 作废聚合目录缓存并推进世代号：确保未落地的在途构建不再写回过期目录。 */
export function invalidateEngineSettingsCatalog(): void {
  engineCatalogGeneration += 1;
  engineCatalogCache = null;
}

export function settleSegment<T>(p: Promise<T>, budgetMs: number, label: string): Promise<T | null> {
  const settled = budgetMs > 0 ? withTimeout(p, budgetMs, `${label} 目录探测超预算`) : p;
  return settled.catch(() => null);
}

function startEngineSnapLoad(settings: SettingsStore): Promise<EngineConfigsSnapshot> {
  if (enginesLoading) return enginesLoading;
  const s = settings.get();
  const p = readEngineConfigs({
    claudeCliPath: s.claudeCliPath,
    dshCliPath: s.dshCliPath,
    dshSourceDir: s.dshSourceDir,
    piCliPath: s.piCliPath,
    qoderCliPath: s.qoderCliPath,
    antigravityCliPath: s.antigravityCliPath,
  }).then((snap) => {
    enginesCache = { at: Date.now(), snap };
    return snap;
  });
  const chained = p.finally(() => {
    enginesLoading = null;
  });
  enginesLoading = chained;
  return chained;
}

/** 读取引擎安装/配置快照（60s SWR 缓存 + 单飞合并；force=true 绕过缓存同步等待）。 */
export async function loadEngineConfigsSnap(
  force: boolean,
  settings: SettingsStore,
): Promise<EngineConfigsSnapshot> {
  if (force || !enginesCache) return startEngineSnapLoad(settings);
  if (Date.now() - enginesCache.at < ENGINES_SNAP_FRESH_MS) return enginesCache.snap;
  void startEngineSnapLoad(settings).catch(() => undefined);
  return enginesCache.snap;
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
type QoderCatalogData = ReturnType<typeof qoderCatalogSnapshotFromProbe>;
type AgyCatalogData = { models: ReadonlyArray<{ slug: string; displayName?: string; efforts?: string[] }>; error?: string };

interface BuildContext {
  snap: EngineConfigsSnapshot;
  settings: AppSettings;
  hiddenOc: Set<string>;
  hiddenOmp: Set<string>;
  ocCatalog: OcCatalogData | null;
  ompCatalog: OmpCatalogData | null;
  dshCatalog: DshCatalogData | null;
  qoderCatalog: QoderCatalogData | null;
  agyCatalog: AgyCatalogData | null;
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
    return {
      models: ocCatalog.models
        .filter((m) => !hiddenOc.has(m.slug))
        .map((m) => opt(m.slug, `${m.providerName ?? m.providerID} / ${m.displayName ?? m.modelID}`, m.efforts ?? [], m.providerID, m.providerName ?? m.providerID)),
      defaultEfforts: engineDefaultEfforts('opencode'),
      visibility: {
        rows: ocCatalog.models.map((m) => ({
          slug: m.slug,
          providerID: m.providerID,
          providerName: m.providerName ?? m.providerID,
          label: m.displayName ?? m.modelID,
          ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
        })),
      },
    };
  }],
  ['omp', ({ ompCatalog, hiddenOmp }) => {
    if (!ompCatalog || ompCatalog.error) return undefined;
    return {
      models: ompCatalog.models
        .filter((m) => !hiddenOmp.has(m.slug))
        .map((m) => opt(
          m.slug,
          `${m.provider} / ${m.displayName ?? m.modelID}`,
          m.reasoning === false ? [] : m.efforts?.length ? [...OMP_BASE_EFFORTS, ...m.efforts] : OMP_BASE_EFFORTS,
          m.provider,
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
  ['pi', () => {
    const piCatalog = getPiCatalog();
    if (!piCatalog) return undefined;
    return {
      models: piCatalog.models.map((m) => opt(m.slug, `${m.provider} / ${m.displayName ?? m.modelID}`, m.thinkingLevels, m.provider)),
      defaultEfforts: engineDefaultEfforts('pi'),
    };
  }],
  ['qoder', ({ qoderCatalog }) => {
    if (!qoderCatalog || qoderCatalog.error) return undefined;
    return {
      models: qoderCatalog.models.map((m) => opt(m.slug, m.displayName ?? m.slug, m.efforts ?? [], undefined)),
      defaultEfforts: engineDefaultEfforts('qoder'),
    };
  }],
  ['antigravity', ({ agyCatalog }) => {
    if (!agyCatalog || agyCatalog.error) return undefined;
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
): Promise<{ data: RemoteEngineSettingsCatalog; pending: Promise<SegmentCatalog | null>[] }> {
  const snap = await loadEngineConfigsSnap(force, deps.settings);
  const ocRaw = deps.opencodeHost ? deps.opencodeHost.getCatalog(force, refresh) : null;
  const ompRaw = fetchOmpCatalogCached(force);
  const dshRaw = deps.dshCatalog ? deps.dshCatalog.get(force) : null;
  const probeForce = force || refresh;
  const qoderRaw = warmQoderCatalog({
    explicitPath: deps.settings.get().qoderCliPath,
    force: probeForce,
  }).then((r) => qoderCatalogSnapshotFromProbe(r));
  const agy = deps.warmAntigravity
    ? deps.warmAntigravity(deps.settings.get().antigravityCliPath, probeForce, settleSegment)
    : { raw: null, settled: Promise.resolve(null) };

  const [ocCatalog, ompCatalog, dshCatalog, qoderCatalog, agyCatalog] = await Promise.all([
    ocRaw ? settleSegment(ocRaw, OPENCODE_CATALOG_BUDGET_MS, 'opencode') : Promise.resolve(null),
    settleSegment(ompRaw, 0, 'omp'),
    dshRaw ? settleSegment(dshRaw, DSH_CATALOG_BUDGET_MS, 'dsh') : Promise.resolve(null),
    settleSegment(qoderRaw, 15_000, 'qoder'),
    agy.settled as Promise<AgyCatalogData | null>,
  ]);

  const rawList: Array<Promise<SegmentCatalog> | null> = [ocRaw, dshRaw, qoderRaw, agy.raw];
  const pending = rawList
    .filter((_, idx) => [ocCatalog, dshCatalog, qoderCatalog, agyCatalog][idx] === null)
    .filter((raw): raw is Promise<SegmentCatalog> => raw !== null);

  const settings = deps.settings.get();
  const buildCtx: BuildContext = {
    snap,
    settings,
    hiddenOc: new Set(hiddenModelSlugs(settings, 'opencode')),
    hiddenOmp: new Set(hiddenModelSlugs(settings, 'omp')),
    ocCatalog,
    ompCatalog,
    dshCatalog,
    qoderCatalog,
    agyCatalog,
  };

  const out: RemoteEngineSettingsCatalog = {};
  for (const engine of Object.keys(ENGINE_LABELS) as EngineId[]) {
    const entry = SEGMENT_BUILDERS.get(engine)?.(buildCtx);
    if (entry) out[engine] = entry;
  }

  const ocProviderNames = collectProviderNames(ocCatalog?.models ?? []);
  if (Object.keys(ocProviderNames).length) deps.onOcProviderNames?.(ocProviderNames);
  return { data: out, pending };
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
  if (
    !force &&
    !refresh &&
    engineCatalogLoading &&
    engineCatalogLoadingGen === engineCatalogGeneration &&
    (!wantAgy || engineCatalogLoadingHasAgy)
  ) {
    opts.onDiag?.({ cache: 'coalesced' });
    return engineCatalogLoading;
  }

  const t0 = Date.now();
  const gen = engineCatalogGeneration;
  const loadSeq = ++engineCatalogLoadSeq;
  const load = buildCatalog(deps, force, refresh).then(({ data, pending }) => {
    if (gen !== engineCatalogGeneration) return data;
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
    }
    opts.onDiag?.({ cache: 'miss', force, refresh, buildMs: Date.now() - t0 });
  });
  engineCatalogLoading = tracked;
  engineCatalogLoadingGen = gen;
  engineCatalogLoadingHasAgy = wantAgy;
  return tracked;
}
