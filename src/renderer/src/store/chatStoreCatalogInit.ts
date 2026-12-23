import { antigravityAccountPoolSupported } from '@shared/antigravity';
import { antigravityPoolCatalogSignature } from '@shared/antigravityPoolCache';
import { mergeEngineAvailabilityFromSnapshot } from '@shared/engineAvailability';
import { engineSharesOmpRuntimeCatalog } from '@shared/engineModelCatalog';
import { mergeSessionListTitles } from '@shared/remote';
import { normalizeSubagentApplyStatus } from '@shared/subagentApply';
import type { QueuedMessage } from '@shared/types';

import { translate } from '../i18n';
import { rlog } from '../log/logger';
import { invalidateLiveTail, patchLiveTailPlanImplemented, patchLiveTailRaceResult } from './chatStoreLiveTail';
import {
  clearIdleAntigravityCatalogLoading,
  invalidateAntigravityCatalog,
  listInflightAntigravityCatalogTargets,
  loadAntigravityCatalogAction,
} from './antigravityCatalogLoader';
import {
  applyRaceResultPatched,
  applySessionMessagesTruncated,
  clearDispatchAckRecord,
  clearPromptDispatchEpoch,
  mutateUi,
  resolveDockFocusSidebarPatch,
  seedEffortsFromMetas,
  sessionMetasEqual,
} from './chatStoreHelpers';
import {
  applyEnvelopeBatch,
  chatRuntimeFlags,
  flushDeferredEvictSessionHistories,
  hasInFlightModelSwitch,
} from './chatStoreRuntime';
import type { ChatGetFn, ChatSetFn, ChatState, ChatSubscribeFn } from './chatStoreTypes';
import { notifyNewCompatAudit, seedCompatAuditBaseline } from './compatAlertBridge';
import { refreshEngineConfigsTrackedAction } from './engineConfigsRefresh';
import {
  catalogFailure,
  dshCatalogFailure,
  mergeDshCatalogUpdate,
  opencodeCatalogFailure,
  preserveCatalogModelsOnError,
  preserveDshCatalogResult,
  preserveOpencodeCatalogResult,
} from './catalogResultFallback';
import { isKimiCatalogWriteCurrent, kimiRuntimeCatalogRevision } from './kimiCatalogSync';
import { hydrateBootstrapDisplayCache, refreshBootstrapDisplayCache } from './bootstrapDisplayClient';
import { loadPiCatalogAction } from './piCatalogLoader';
import { bindOutboxSnapshotListener } from './outboxBridge';
import { useWebNotifyStore } from './webNotifyStore';
import { useWebPasswordStore } from './webPasswordStore';
import {
  useWebPermissionStore
} from './webPermissionStore';
import { initXAgentSubscriptions } from './xagentStore';
import { initSessionLinkSubscriptions } from './sessionLinkStore';
import { captureInteractionRequestTime } from './interactionStateStore';
import { attachWebMainActionBridge } from './webActionMainHandler';
import {
  buildStorePatchForRemovedSessions,
  disposeRemovedSessionsEffects,
  reconcileLiveSessionMemories,
} from './sessionMemoryLifecycle';
import { pruneStaleWebEpochs } from './rightPanelMemoryStore';
import { pathKey, sessionProjectKey } from '../workspaceContext';

/** 选择器展开触发的懒刷新节流 — 展开重读的意图是「改完 catalog 无需重启
 *  即可看到新模型」，60s 节流足够新，又不至于每次展开都卡主进程。 */
const ENGINE_CONFIGS_LAZY_TTL = 60_000;

/** 清理受 Antigravity 同槽重登/降级/CLI 变更影响的桌面端会话运行时模型与思考档，防止旧 Pro 列表覆盖新目录。 */
function clearAntigravitySessionUiRuntime(
  state: ChatState,
  opts: { all?: boolean; slots?: ReadonlySet<number>; active?: boolean },
): ChatState['ui'] | undefined {
  let nextUi: ChatState['ui'] | undefined;
  for (const meta of state.sessions) {
    if (!antigravityAccountPoolSupported(meta.engine)) continue;
    const bound = meta.antigravityAccountSlot;
    const match =
      opts.all === true ||
      (bound === undefined ? opts.active === true : opts.slots?.has(bound) === true);
    if (!match) continue;
    const prevUi = state.ui[meta.id];
    if (!prevUi || (prevUi.models.available.length === 0 && prevUi.thinking === undefined)) continue;
    if (!nextUi) nextUi = { ...state.ui };
    nextUi[meta.id] = {
      ...prevUi,
      models: { ...prevUi.models, available: [] },
      thinking: undefined,
    };
  }
  return nextUi;
}

/** 全量清理 Antigravity 目录缓存与会话运行时模型，并返回按在途/既有/当前会话重拉的收口函数。 */
function resetAllAntigravityCatalogs(get: ChatGetFn, set: ChatSetFn): () => void {
  const inflightBefore = listInflightAntigravityCatalogTargets();
  const prev = get();
  const shouldReloadPool = prev.antigravityModels.length > 0 || inflightBefore.pool;
  const clearedUi = clearAntigravitySessionUiRuntime(prev, { all: true });
  invalidateAntigravityCatalog({ pool: true, active: true, allSlots: true });
  set({
    antigravityModels: [],
    antigravityCatalogError: undefined,
    antigravitySlotModels: {},
    antigravityActiveSlotModels: [],
    ...(clearedUi ? { ui: clearedUi } : {}),
  });
  return () => {
    const st = get();
    if (shouldReloadPool) void st.loadAntigravityCatalog(false);
    let activeTarget: number | 'active' | undefined;
    const activeMeta = st.activeSessionId
      ? st.sessions.find((m) => m.id === st.activeSessionId)
      : undefined;
    if (activeMeta && antigravityAccountPoolSupported(activeMeta.engine)) {
      activeTarget = activeMeta.antigravityAccountSlot ?? 'active';
      void st.loadAntigravityCatalog(false, activeTarget);
    }
    if (inflightBefore.active && activeTarget !== 'active') {
      void st.loadAntigravityCatalog(false, 'active');
    }
    for (const slot of inflightBefore.slots) {
      if (slot !== activeTarget) void st.loadAntigravityCatalog(false, slot);
    }
    clearIdleAntigravityCatalogLoading(set);
  };
}

let lastHandledAgyCliPath: string | undefined;

/** 去重处理 `antigravityCliPath` 变更（`onSettingsChanged` 与 `saveSettings` 谁先到谁执行一次，防止双重作废自取消）。 */
export function syncAntigravityCliPathChanged(
  nextCliPath: string | undefined,
  get: ChatGetFn,
  set: ChatSetFn,
): void {
  const normalized = nextCliPath ?? '';
  if (lastHandledAgyCliPath !== undefined && lastHandledAgyCliPath === normalized) return;
  lastHandledAgyCliPath = normalized;
  const reload = resetAllAntigravityCatalogs(get, set);
  reload();
}

let unsubscribe: (() => void) | undefined;
let unsubscribeCompat: (() => void) | undefined;
let unsubscribeCliUpdateDoneCompat: (() => void) | undefined;
let browserUnsubscribe: (() => void) | undefined;
let computerUnsubscribe: (() => void) | undefined;
let webEventUnsubscribe: (() => void) | undefined;
let webAnnotationUnsubscribe: (() => void) | undefined;
let webAnnotationsSyncUnsubscribe: (() => void) | undefined;
let webRecordingUnsubscribe: (() => void) | undefined;
let webShortcutUnsubscribe: (() => void) | undefined;
let webDownloadUnsubscribe: (() => void) | undefined;
let webNotifyUnsubscribe: (() => void) | undefined;
let webPasswordAskUnsubscribe: (() => void) | undefined;
let webPermissionAskUnsubscribe: (() => void) | undefined;
let webMainActionBridgeUnsubscribe: (() => void) | undefined;
let activateUnsubscribe: (() => void) | undefined;
interface CatalogLoadSlot {
  seq: number;
  inFlight: { seq: number; promise: Promise<void> } | null;
}

function resetCatalogSlot(slot: CatalogLoadSlot): void {
  slot.seq = 0;
  slot.inFlight = null;
}

function supersedeCatalogSlot(slot: CatalogLoadSlot): void {
  slot.seq += 1;
  slot.inFlight = null;
}

/** 统一目录加载代次/在途/先置 loading 保护：同步抛错与重入 force 均不污染 inFlight 或残留 loading。 */
async function runCatalogSlot(
  slot: CatalogLoadSlot,
  force: boolean | undefined,
  set: (patch: Partial<ChatState>) => void,
  startPatch: Partial<ChatState>,
  donePatch: Partial<ChatState>,
  work: (isCurrent: () => boolean) => Promise<void>,
): Promise<void> {
  if (!force && slot.inFlight) return slot.inFlight.promise;
  const seq = ++slot.seq;
  const isCurrent = (): boolean => slot.seq === seq;
  set(startPatch);
  const promise = (async () => {
    if (!isCurrent()) return;
    await work(isCurrent);
  })();
  if (isCurrent()) slot.inFlight = { seq, promise };
  try {
    await promise;
  } finally {
    if (slot.inFlight?.seq === seq) slot.inFlight = null;
    if (isCurrent()) set(donePatch);
  }
}

let opencodeCatalogUnsubscribe: (() => void) | undefined;
const opencodeCatalogSlot: CatalogLoadSlot = { seq: 0, inFlight: null };
let opencodeIntegrationsUnsubscribe: (() => void) | undefined;
let opencodeIntegrationsSeq = 0;
let ompCatalogSeq = 0;
let ompCatalogInFlight: { seq: number; promise: Promise<void> } | null = null;
let ompSelfHealAttempted = false;

/** 测试用：重置 OpenCode 目录加载器的模块级竞态状态。 */
export function resetOpencodeCatalogLoaderForTest(): void {
  resetCatalogSlot(opencodeCatalogSlot);
}

/** 测试用：重置 OMP 目录加载器的模块级竞态与自愈标记。 */
export function resetOmpCatalogLoaderForTest(): void {
  ompCatalogSeq = 0;
  ompCatalogInFlight = null;
  ompSelfHealAttempted = false;
}
const kimiCatalogSlot: CatalogLoadSlot = { seq: 0, inFlight: null };
let dshCatalogUnsubscribe: (() => void) | undefined;
const dshCatalogSlot: CatalogLoadSlot = { seq: 0, inFlight: null };

/** 测试用：重置 DSH 目录加载器的模块级竞态状态。 */
export function resetDshCatalogLoaderForTest(): void {
  resetCatalogSlot(dshCatalogSlot);
}
let loginEnvUnsubscribe: (() => void) | undefined;
let metasUnsubscribe: (() => void) | undefined;
let cronChangedUnsubscribe: (() => void) | undefined;
let cronRunsChangedUnsubscribe: (() => void) | undefined;
let settingsChangedUnsubscribe: (() => void) | undefined;
let subagentApplyUnsubscribe: (() => void) | undefined;
let truncatedUnsubscribe: (() => void) | undefined;
let planImplementedUnsubscribe: (() => void) | undefined;
let raceResultPatchedUnsubscribe: (() => void) | undefined;
let sessionChangesInvalidatedUnsubscribe: (() => void) | undefined;
let antigravityAccountsUnsubscribe: (() => void) | undefined;
let lastAgyPoolSig = '';
let lastAgyActiveSlot: number | undefined;
let lastAgySlotSigs = new Map<number, string>();
let lastAgySlotEmails = new Map<number, string>();
let lastAgySlotTiers = new Map<number, string>();
let lastAgySlotModels = new Map<number, readonly string[]>();

export type ChatCatalogInitActions = Pick<
  ChatState,
  | 'loadOpencodeCatalog'
  | 'loadOpencodeIntegrations'
  | 'loadOmpCatalog'
  | 'loadKimiCatalog'
  | 'loadDshCatalog'
  | 'loadPiCatalog'
  | 'loadAntigravityCatalog'
  | 'refreshEngineConfigsTracked'
  | 'refreshEngineConfigs'
  | 'maybeRefreshEngineConfigs'
  | 'init'
>;

let openersDetectSetter: ((avail: NonNullable<ChatState['openerAvailability']>) => void) | null = null;
let openersDetectInFlight: Promise<void> | null = null;
let openersDetectGen = 0;

/** 按需单飞探测「外部打开」程序可用性（菜单首次打开触发；失败不缓存假结论）。 */
export function ensureOpenersDetected(): Promise<void> {
  if (!openersDetectSetter) return Promise.resolve();
  if (openersDetectInFlight) return openersDetectInFlight;
  if (typeof window.cyberslots?.openersDetect !== 'function') return Promise.resolve();
  const gen = ++openersDetectGen;
  const setter = openersDetectSetter;
  const p = window.cyberslots
    .openersDetect()
    .then((a) => {
      if (gen === openersDetectGen && a) setter(a);
    })
    .catch(() => undefined)
    .finally(() => {
      if (openersDetectInFlight === p) openersDetectInFlight = null;
    });
  openersDetectInFlight = p;
  return p;
}

export function createChatCatalogInitActions(
  set: ChatSetFn,
  get: ChatGetFn,
  subscribe: ChatSubscribeFn,
): ChatCatalogInitActions {
  openersDetectSetter = (avail) => set({ openerAvailability: avail });
  let bootWorktreeTimer: ReturnType<typeof setTimeout> | undefined;
  let lastBootWorktreeAt = 0;
  const applyEngineConfigsSnap = (
    snap: Parameters<Parameters<typeof refreshEngineConfigsTrackedAction>[0]['apply']>[0],
    piModelsPatch: Parameters<Parameters<typeof refreshEngineConfigsTrackedAction>[0]['apply']>[1],
  ): void => {
    set((prev) => {
      const codexUnknown = snap.codex.probeState === 'unknown';
      const codexCatalogUnknown = codexUnknown || snap.codex.catalogProbeState === 'unknown';
      const kimiUnknown = snap.kimi.probeState === 'unknown';
      const claudeLabelsUnknown =
        snap.claude.probeState === 'unknown' || (snap.claude.authProbeState === 'unknown' && !snap.claude.modelLabels);
      return {
        codexCatalog:
          codexCatalogUnknown && !snap.codex.catalogModels?.length
            ? prev.codexCatalog
            : (snap.codex.catalogModels ?? []),
        codexDefaultEffort: codexUnknown ? prev.codexDefaultEffort : snap.codex.reasoningEffort,
        codexDefaultModel: codexUnknown
          ? prev.codexDefaultModel
          : (snap.codex.model ||
              snap.codex.catalogModels?.find((m) => m.isDefault)?.slug ||
              (codexCatalogUnknown ? prev.codexDefaultModel : undefined)),
        codexMultiAgentV2: codexUnknown ? prev.codexMultiAgentV2 : snap.codex.multiAgentV2,
        codexMultiAgentCollab: codexUnknown ? prev.codexMultiAgentCollab : snap.codex.multiAgent,
        codexAgentsEnabled: codexUnknown ? prev.codexAgentsEnabled : snap.codex.agentsEnabled,
        kimiModels: kimiUnknown ? prev.kimiModels : (snap.kimi.providers ?? []).flatMap((p) => p.models),
        claudeModelLabels: claudeLabelsUnknown ? prev.claudeModelLabels : (snap.claude.modelLabels ?? null),
        // Pi 目录由活会话/懒探针写入；空 Pi 段不得清空已成功目录。
        ...piModelsPatch,
        engineAvailability: mergeEngineAvailabilityFromSnapshot(prev.engineAvailability, snap),
      };
    });
  };
  return {
    /** 懒加载 opencode 模型目录（in-flight 去重；失败结果也缓存，避免风暴重试）。
     *
     *  **就绪判据（契约 173）**：失败 / 空 / **未就绪**（`settled === false`）的目录
     *  一律**不得**作为可用缓存短路后续拉取。opencode 的 provider 注册分两阶段
     *  （内置 models.dev 在 `pre`、用户配置的 provider 在 `post`），`/api/model` 会先给
     *  只有内置 provider 的残缺集 —— 若把它当就绪缓存，用户自加模型的思考深度档位
     *  （`effort.ts` 按目录条目取 `efforts`）会**整块消失**且**永不恢复**
     *  （2026-10-07 用户报障）。主进程侧同判据见 `OpencodeServerHost.getCatalog`，
     *  两处配合：主进程负责不自锁，渲染层负责不把残缺副本钉死。 */
    async loadOpencodeCatalog(force) {
      const cur = get().opencodeCatalog;
      const ready = cur != null && !cur.error && cur.models.length > 0 && cur.settled !== false;
      if (!force && ready) return;
      const fn = window.cyberslots?.opencodeCatalogGet;
      if (typeof fn !== 'function') return;
      await runCatalogSlot(
        opencodeCatalogSlot,
        force,
        (patch) => set(patch),
        { opencodeCatalogLoading: true },
        { opencodeCatalogLoading: false },
        async (isCurrent) => {
          try {
            const catalog = await fn(force);
            if (!isCurrent()) return;
            set({ opencodeCatalog: preserveOpencodeCatalogResult(catalog, get().opencodeCatalog) });
            if (!catalog.error && typeof get().loadOpencodeIntegrations === 'function') {
              void get().loadOpencodeIntegrations(Boolean(force));
            }
          } catch (err) {
            if (!isCurrent()) return;
            set({
              opencodeCatalog: opencodeCatalogFailure(err instanceof Error ? err.message : String(err), get().opencodeCatalog),
            });
          }
        },
      );
    },

    async loadOpencodeIntegrations(refresh) {
      if (typeof window.cyberslots?.opencodeIntegrationsGet !== 'function') return;
      const seq = ++opencodeIntegrationsSeq;
      try {
        const snap = await window.cyberslots.opencodeIntegrationsGet(refresh);
        if (seq !== opencodeIntegrationsSeq) return;
        set({ opencodeIntegrations: snap });
      } catch (err) {
        if (seq !== opencodeIntegrationsSeq) return;
        const prev = get().opencodeIntegrations;
        set({
          opencodeIntegrations: {
            integrations: prev?.integrations ?? [],
            ...(prev?.credentialsStale ? { credentialsStale: true } : {}),
            ...(prev?.serverStopped ? { serverStopped: true } : {}),
            error: err instanceof Error ? err.message : String(err),
          },
        });
      }
    },

    /** 懒加载 omp 模型目录（in-flight 去重；失败结果也缓存，避免风暴重试）。
     *  若 catalog 不含当前 active session 的引擎 provider（如 codebuddy 引擎但
     *  catalog 里没有 codebuddy 模型 — 典型场景：fast --no-extensions 回退
     *  路径），自动 force=true 重拉 full 路径，确保运行时扩展模型可见。 */
    async loadOmpCatalog(force) {
      const cur = get().ompCatalog;
      // 契约 173：失败或空目录不得作为可用缓存短路后续拉取。
      const ready = cur != null && !cur.error && cur.models.length > 0;
      if (!force && ready) return;
      if (!force && ompCatalogInFlight) return ompCatalogInFlight.promise;
      const fn = window.cyberslots?.ompCatalogGet;
      if (typeof fn !== 'function') return;
      if (force) ompSelfHealAttempted = false;

      const run = (isForce: boolean, allowSelfHeal: boolean): Promise<void> => {
        const seq = ++ompCatalogSeq;
        let handoff: Promise<void> | undefined;
        set({ ompCatalogLoading: true });
        const promise = (async () => {
          try {
            if (seq !== ompCatalogSeq) return;
            const catalog = await fn(isForce);
            if (seq !== ompCatalogSeq) return;
            const hasCodebuddy = catalog.models.some((m) => (m.provider || '').toLowerCase() === 'codebuddy');
            if (hasCodebuddy) ompSelfHealAttempted = false;
            const activeEngine = (get().sessions ?? []).find((s) => s.id === get().activeSessionId)?.engine;
            const willSelfHeal =
              allowSelfHeal
              && !isForce
              && !ompSelfHealAttempted
              && !catalog.error
              && catalog.models.length > 0
              && engineSharesOmpRuntimeCatalog(activeEngine)
              && !hasCodebuddy;
            if (willSelfHeal) {
              ompSelfHealAttempted = true;
              handoff = run(true, false);
              return;
            }
            set({ ompCatalog: preserveCatalogModelsOnError(catalog, get().ompCatalog?.models ?? catalog.models) });
          } catch (err) {
            if (seq !== ompCatalogSeq) return;
            set({ ompCatalog: catalogFailure(err instanceof Error ? err.message : String(err), get().ompCatalog?.models ?? []) });
          }
        })();
        const wrapped = (async () => {
          try {
            await promise;
          } finally {
            if (ompCatalogInFlight?.seq === seq) ompCatalogInFlight = null;
            if (!handoff && seq === ompCatalogSeq) set({ ompCatalogLoading: false });
          }
          if (handoff) await handoff;
        })();
        // 存外层 wrapped 而非内层 promise：自愈 handoff 期间提前合流的调用方也必须等 full 结束。
        if (seq === ompCatalogSeq) ompCatalogInFlight = { seq, promise: wrapped };
        return wrapped;
      };

      return run(Boolean(force), true);
    },

    async loadKimiCatalog(force) {
      const cached = get().kimiCatalog ?? [];
      // 非 force 已有非空缓存直接复用；但若上次刷新失败留下错误态，则重新尝试自愈，
      // 避免重新进入设置页时旧错误横幅长期残留。
      if (!force && cached.length > 0 && !get().kimiCatalogError) return;
      const fn = window.cyberslots?.kimiCatalogGet;
      if (typeof fn !== 'function') return;
      const runtimeRevision = kimiRuntimeCatalogRevision();
      await runCatalogSlot(
        kimiCatalogSlot,
        force,
        (patch) => set(patch),
        { kimiCatalogLoading: true, kimiCatalogError: undefined },
        { kimiCatalogLoading: false },
        async (isCurrent) => {
          try {
            const kimiCatalog = await fn(force);
            if (isKimiCatalogWriteCurrent(isCurrent, runtimeRevision)) set({ kimiCatalog });
          } catch (err) {
            if (isKimiCatalogWriteCurrent(isCurrent, runtimeRevision)) {
              set({ kimiCatalogError: err instanceof Error ? err.message : String(err) });
            }
          }
        },
      );
    },

    /** 懒加载 dsh 模型目录（in-flight 去重）。失败/空目录不短路下次调用 —— 撞上
     *  dsh web 启动窗口（源码树形态冷启动十几秒）会拿到 error/空结果，必须允许
     *  后续调用重试自愈，否则本窗口内目录永久为空（设置页下拉只剩「跟随默认」）。 */
    async loadDshCatalog(force) {
      const cur = get().dshCatalog;
      // 就绪判据必须**同时**覆盖 models 与 presets：presets 是本轮新增字段，
      // 只看 models.length 会让「改动前已缓存过目录」的进程永不重拉 → 模式下拉恒空。
      const ready =
        cur != null
        && !cur.error
        && Array.isArray(cur.models)
        && cur.models.length > 0
        && Array.isArray(cur.presets)
        && cur.presets.length > 0;
      if (!force && ready) return;
      const fn = window.cyberslots?.dshCatalogGet;
      if (typeof fn !== 'function') return;
      await runCatalogSlot(
        dshCatalogSlot,
        force,
        (patch) => set(patch),
        { dshCatalogLoading: true },
        { dshCatalogLoading: false },
        async (isCurrent) => {
          try {
            const catalog = await fn(force);
            if (!catalog) throw new Error('empty dsh catalog');
            if (!isCurrent()) return;
            set({ dshCatalog: preserveDshCatalogResult(catalog, get().dshCatalog) });
          } catch (err) {
            if (!isCurrent()) return;
            // dsh 宿主拉取失败（最常见成因：源码树形态未构建 —— dsh web 子进程启动即退出）。
            // **仍给静态兜底清单**：主进程侧 DshCatalog.ts 已有同一份兜底，但只覆盖
            // 「server 还没起」分支；此处若不补，UI 会连模式胶囊都不渲染，用户只看到
            // 「某个控件莫名其妙不见了」这种无从排查的症状。
            const message = err instanceof Error ? err.message : String(err);
            set({
              dshCatalog: dshCatalogFailure(message, get().dshCatalog),
            });
          }
        },
      );
    },

    async loadPiCatalog(force) {
      return loadPiCatalogAction({
        get: () => get(),
        set: (patch) => set(patch),
        force,
      });
    },

    async loadAntigravityCatalog(force, slot) {
      return loadAntigravityCatalogAction({
        get: () => get(),
        set: (patch) => set(patch),
        force,
        slot,
      });
    },


    /** 配置文件是磁盘上的活物（主进程带短 TTL 分槽缓存现读）— 渲染层唯一受代次守卫与快照单槽保护的重读入口。 */
    async refreshEngineConfigsTracked(force) {
      const res = await refreshEngineConfigsTrackedAction({
        force,
        tier: 'full',
        // 默认 full 不传第 2 参，严守 SettingsPi.test.tsx:304 单参断言。
        getSnap: () => window.cyberslots.engineConfigsGet(!!force),
        apply: applyEngineConfigsSnap,
      });
      if (!res.stale && res.snap) void refreshBootstrapDisplayCache();
      return res;
    },

    async refreshEngineConfigs(force) {
      const { snap } = await get().refreshEngineConfigsTracked(force);
      return snap;
    },

    /** 选择器展开等非显式场景的懒刷新：TTL 内直接复用现有缓存（不发 IPC）。 */
    async maybeRefreshEngineConfigs() {
      const now = Date.now();
      if (now - chatRuntimeFlags.engineConfigsLazyAt < ENGINE_CONFIGS_LAZY_TTL) return;
      chatRuntimeFlags.engineConfigsLazyAt = now;
      try {
        await get().refreshEngineConfigs();
      } catch {
        // 失败同样进节流窗口，防止主进程忙/异常时每次展开都触发同步重读。
      }
    },

    async init() {
      let sessions: Awaited<ReturnType<typeof window.cyberslots.sessionList>>;
      let settings: Awaited<ReturnType<typeof window.cyberslots.settingsGet>>;
      let outbox: Record<string, QueuedMessage[]> = {};
      const sessionsRequestedAt = captureInteractionRequestTime();
      try {
        [sessions, settings, outbox] = await Promise.all([
          window.cyberslots.sessionList(),
          window.cyberslots.settingsGet(),
          window.cyberslots.outboxLoad(),
        ]);
      } catch (err) {
        rlog.error('app', 'store init failed (sessionList/settingsGet)', undefined, err);
        throw err;
      }
      // 会话级思考深度随 sessions.json 恢复：meta.effort → efforts 内存态，
      // 否则重启后 picker 会回落到引擎默认档（codex 线程档不跨进程保留）。
      const restoredEfforts: Record<string, string> = {};
      for (const m of sessions) if (m.effort) restoredEfforts[m.id] = m.effort;
      // 恢复排队队列（outbox）：由主进程 OutboxStore 清理瞬态 steering 并推送权威快照。
      bindOutboxSnapshotListener(set);
      const restoredQueues: Record<string, QueuedMessage[]> = {};
      for (const [sid, items] of Object.entries(outbox)) {
        if (items?.length) restoredQueues[sid] = items;
      }
      set((s) => ({
        sessions,
        settings,
        efforts: restoredEfforts,
        queues: { ...restoredQueues, ...s.queues },
      }));
      reconcileLiveSessionMemories(sessions, sessionsRequestedAt);
      const externalTarget = get().externalProjectTarget;
      if (externalTarget) {
        const matched = sessions.find(
          (meta) => !meta.archived && meta.chatMode === 'work' && pathKey(sessionProjectKey(meta)) === pathKey(externalTarget.cwd),
        );
        if (matched) get().requestSidebarReveal(matched.id);
      }
      // 启动延迟首拉待合流汇总表（+800ms + 15s 短 TTL），避免争抢首屏冷启动 I/O（事件驱动刷新不受影响）。
      if (bootWorktreeTimer) clearTimeout(bootWorktreeTimer);
      if (Date.now() - lastBootWorktreeAt >= 15_000) {
        bootWorktreeTimer = setTimeout(() => {
          bootWorktreeTimer = undefined;
          lastBootWorktreeAt = Date.now();
          void get().refreshWorktreePending();
        }, 800);
      }
      rlog.info('app', 'store initialized', { sessions: sessions.length, language: settings.language });
      // 同步水合 Display-Only 展示兜底表（隔离 store，零污染权威模型列表）。
      void hydrateBootstrapDisplayCache();
      // 启动轻量配置首拉统一经 refreshEngineConfigsTrackedAction（带代次守卫 + Pi 补丁 + 快照单槽，绝不覆盖先落定的 full）。
      void refreshEngineConfigsTrackedAction({
        force: false,
        tier: 'fast',
        getSnap: () => window.cyberslots.engineConfigsGet(false, { tier: 'fast' }),
        apply: applyEngineConfigsSnap,
      }).catch(() => undefined);
      unsubscribe?.();
      unsubscribe = window.cyberslots.onEngineEvent((payload) => {
        // 主进程 16ms 合批后一次可能送来多个 envelope（兼容旧单条路径）。
        // 先按原始信封完成 (producerEpoch, seq) 连续性检查与乱序排空，再对已确认有序的
        // 连续 text/thinking delta 合批归约 —— 避免合批吞掉中间 seq 引发虚假 gap 重水合。
        const envelopes = Array.isArray(payload) ? payload : [payload];
        applyEnvelopeBatch(set, get, envelopes);
      });
      // 系统通知点击 → 定位到对应会话（主进程 session:activate 推送）。
      activateUnsubscribe?.();
      activateUnsubscribe = window.cyberslots.onSessionActivate((sessionId) => {
        void get().activateSessionFromNotification(sessionId);
      });
      // 主进程会话台账变更（手机远程新建/归档、cron 无头会话等）→ 直接应用
      // 随事件带来的全量列表。此前渲染层只在 init 拉一次，远程新建的对话要
      // 重启才出现在侧栏；后续版本改成防抖回拉，但隐藏到托盘时渲染层定时器
      // 会被后台节流，手机新建的会话仍可能很久才出现在桌面侧栏。
      metasUnsubscribe?.();
      metasUnsubscribe = window.cyberslots.onSessionMetasChanged((list) => {
        if (!list) return;
        const prevSessions = get().sessions;
        const next = mergeSessionListTitles(prevSessions, list);
        // 内容未变不触发订阅者重渲染（每回合状态落盘都会推一次）。判据必须逐字段：
        // 改名/归档/置顶等展示态变更不刷 updatedAt，只比时间戳会把标题广播整表丢掉
        //（手机端自动命名的标题在桌面永远不生效，直到下一次无关活动）。
        if (sessionMetasEqual(prevSessions, next)) return;
        // 远端删除或主进程自动回收（如临时 XAgent/赛马子会话）时同步回收模块级游标与孤儿 ui/rightPanel 内存。
        const nextIds = new Set(next.map((m) => m.id));
        reconcileLiveSessionMemories(next, captureInteractionRequestTime());
        const removedIds: string[] = [];
        for (const m of prevSessions) {
          if (!nextIds.has(m.id)) removedIds.push(m.id);
        }
        const snapshotBefore = { terminals: get().terminals, draftAttachments: get().draftAttachments };
        if (removedIds.length > 0) {
          disposeRemovedSessionsEffects(removedIds, snapshotBefore, nextIds);
        }
        set((s) => {
          const cleanupPatch =
            removedIds.length > 0 ? buildStorePatchForRemovedSessions(s, removedIds, next) : {};
          const ui = { ...(cleanupPatch.ui ?? s.ui) };
          let uiChanged = cleanupPatch.ui !== undefined;
          let nextDispatchAcked = cleanupPatch.dispatchAcked ?? s.dispatchAcked;
          // 权威会话列表广播时校准 ui.models.current，避免无在途 setModel 时选择器仍停留在旧乐观值。
          for (const m of next) {
            if (m.status !== 'idle' && m.status !== 'starting') {
              clearPromptDispatchEpoch(m.id);
              nextDispatchAcked = clearDispatchAckRecord(nextDispatchAcked, m.id);
            }
            const curUi = ui[m.id];
            if (!curUi || !m.modelId || hasInFlightModelSwitch(m.id)) continue;
            if (curUi.models.current !== m.modelId) {
              uiChanged = true;
              ui[m.id] = { ...curUi, models: { ...curUi.models, current: m.modelId } };
            }
          }
          return {
            ...cleanupPatch,
            sessions: next,
            efforts: seedEffortsFromMetas(s.efforts, next),
            ...(nextDispatchAcked !== s.dispatchAcked ? { dispatchAcked: nextDispatchAcked } : {}),
            ...(uiChanged ? { ui } : {}),
          };
        });
        flushDeferredEvictSessionHistories(set, get);
      });
      // 定时任务列表变更推送（主进程侧触发消耗：一次性任务自动停用/删除、
      // lastRunAt/lastResult 回写；手机远程编辑等）→ 直接应用全量列表。
      // 此前渲染层只在总控台/定时任务面板挂载时拉一次，任务执行完后总控台
      // cron 条会一直显示陈旧的「下次 即将触发」。
      cronChangedUnsubscribe?.();
      cronChangedUnsubscribe = window.cyberslots.onCronChanged((list) => {
        if (!Array.isArray(list)) return;
        set({ cronTasks: list });
      });
      // 多目标任务运行记录推送（run 创建/条目状态流转/温和取消）→ 直接应用全量
      // 列表（主进程按任务封顶 50 条）。启动首拉在下方 loadCronRuns。
      cronRunsChangedUnsubscribe?.();
      cronRunsChangedUnsubscribe =
        typeof window.cyberslots.onCronRunsChanged === 'function'
          ? window.cyberslots.onCronRunsChanged((runs) => {
              if (!Array.isArray(runs)) return;
              set({ cronRuns: runs });
            })
          : undefined;
      void get().loadCronRuns().catch(() => undefined);
      // 主进程侧设置变更（手机端 settings.update、主进程直写等非渲染层来源）→ 直接
      // 应用随事件带来的全量设置。此前渲染层只在初始化 / 自身写入时刷新，桌面拿着
      // 旧快照下次写设置（如引擎默认卡片）会把手机端刚改的 engineDefaults 覆盖回去。
      settingsChangedUnsubscribe?.();
      lastHandledAgyCliPath = settings.antigravityCliPath ?? '';
      settingsChangedUnsubscribe = window.cyberslots.onSettingsChanged((next) => {
        if (!next) return;
        const prevCliPath = get().settings?.antigravityCliPath;
        if (lastHandledAgyCliPath === undefined && prevCliPath !== undefined) {
          lastHandledAgyCliPath = prevCliPath;
        }
        set({ settings: next });
        if (lastHandledAgyCliPath !== undefined && lastHandledAgyCliPath !== (next.antigravityCliPath ?? '')) {
          syncAntigravityCliPathChanged(next.antigravityCliPath, get, set);
        }
      });
      // 子代理配置生效进度（主进程：codex 挂起引擎、opencode/kimi 重启 server）。
      subagentApplyUnsubscribe?.();
      subagentApplyUnsubscribe =
        typeof window.cyberslots.onSubagentApplyStatus === 'function'
          ? window.cyberslots.onSubagentApplyStatus((status) => {
              // 载荷消毒走 @shared（与手机端同一份）：字段漂移时不把脏数据写进 store。
              const clean = normalizeSubagentApplyStatus(status);
              if (clean) get().setSubagentApply(clean);
            })
          : undefined;
      // 主进程侧回退完成（手机远程回退等不经渲染层的入口）→ 截断内存消息视图。
      // 磁盘由主进程权威库承载（回退即主进程截断），渲染层只同步视图、不再落盘；
      // 桌面本地回退已自行截断，这里按 messageId 找不到即幂等跳过。
      truncatedUnsubscribe?.();
      truncatedUnsubscribe = window.cyberslots.onSessionMessagesTruncated((payload) => {
        invalidateLiveTail(payload.sessionId);
        applySessionMessagesTruncated(set, get, payload);
      });
      // 手机端标记计划「已实施」（主进程直写磁盘后推送）→ 同步内存视图。
      // 桌面本地路径（markPlanImplemented action 经 IPC 落库后同样收此回声）幂等兼容。
      planImplementedUnsubscribe?.();
      planImplementedUnsubscribe = window.cyberslots.onSessionPlanImplemented(({ sessionId, messageId }) => {
        patchLiveTailPlanImplemented(sessionId, messageId);
        const ui = get().ui[sessionId];
        if (!ui?.hydrated) return;
        if (!ui.messages.some((m) => m.kind === 'text' && m.id === messageId && !m.planImplemented)) return;
        mutateUi(set, sessionId, (u) => ({
          ...u,
          messages: u.messages.map((m) => (m.kind === 'text' && m.id === messageId ? { ...m, planImplemented: true } : m)),
        }));
      });
      // 变更台账可见变化（含赛马/XAgent/后台子代理归并）→ 走既有单一入口 refreshSessionChanges 重拉。
      sessionChangesInvalidatedUnsubscribe?.();
      sessionChangesInvalidatedUnsubscribe =
        typeof window.cyberslots.onSessionChangesInvalidated === 'function'
          ? window.cyberslots.onSessionChangesInvalidated(({ sessionId }) => {
              get().refreshSessionChanges(sessionId);
            })
          : undefined;
      // 主进程已就地改写赛马结果卡（人工放行的交付态翻案）→ 同步内存视图：
      // 按 id 原位替换该卡、按 removedIds 删除被去重的旧卡。**未水合的视图是
      // no-op**（照上面 planImplemented 的范式）：视图里只有乐观残片，凭空插入
      // 会让卡片落在错误位置；后续水合自然带上权威版本。
      // 为什么必须有这条：视图若停留在旧交付态，下一次 turn.ended 的 digest 对账
      //（messagesDigest 含 text.length）会判定分叉并强制重水合，把卡片翻回旧态。
      raceResultPatchedUnsubscribe?.();
      raceResultPatchedUnsubscribe = window.cyberslots.onSessionRaceResultPatched((payload) => {
        patchLiveTailRaceResult(payload);
        applyRaceResultPatched(set, get, payload);
      });
      // opencode 目录与集成状态推送（异步 provider 发现 / 外部凭据同步重启后同步更新内存快照）。
      opencodeCatalogUnsubscribe?.();
      opencodeCatalogUnsubscribe =
        typeof window.cyberslots.onOpencodeCatalogUpdated === 'function'
          ? window.cyberslots.onOpencodeCatalogUpdated((catalog) => {
              if (!catalog || catalog.error || !catalog.models?.length || catalog.settled === false) return;
              supersedeCatalogSlot(opencodeCatalogSlot);
              set({ opencodeCatalog: catalog, opencodeCatalogLoading: false });
            })
          : undefined;
      opencodeIntegrationsUnsubscribe?.();
      opencodeIntegrationsUnsubscribe =
        typeof window.cyberslots.onOpencodeIntegrationsUpdated === 'function'
          ? window.cyberslots.onOpencodeIntegrationsUpdated((snap) => {
              opencodeIntegrationsSeq += 1;
              set({ opencodeIntegrations: snap });
            })
          : undefined;
      // dsh 目录失效重拉后的全量推送（provider 注册落位 / 用户改 dsh 配置）——
      // 直接覆盖内存目录，设置页下拉与选择器无需重开即补全。
      dshCatalogUnsubscribe?.();
      dshCatalogUnsubscribe =
        typeof window.cyberslots.onDshCatalogUpdated === 'function'
          ? window.cyberslots.onDshCatalogUpdated((catalog) => {
              if (!catalog || catalog.error || !catalog.models?.length || !catalog.presets?.length) return;
              supersedeCatalogSlot(dshCatalogSlot);
              set({ dshCatalog: mergeDshCatalogUpdate(catalog, get().dshCatalog), dshCatalogLoading: false });
            })
          : undefined;
      // 兼容性审计：启动时拉一次存量（主进程内存态），后续增量走推送并触发即时非阻塞提示。
      void window.cyberslots.compatAuditGet().then((snap) => {
        seedCompatAuditBaseline(snap);
        set({ compatAudit: snap });
      }).catch(() => undefined);
      unsubscribeCompat?.();
      unsubscribeCompat = window.cyberslots.onCompatAudit((snap) => {
        const prev = get().compatAudit;
        const activeId = get().activeSessionId;
        const activeEngine = activeId ? get().sessions.find((s) => s.id === activeId)?.engine : undefined;
        set({ compatAudit: snap });
        notifyNewCompatAudit(prev, snap, activeEngine, (engine, detail) =>
          translate('engineCompatAlertToast', { engine, detail }),
        );
      });
      // 启动期移除 eager refreshVersions(false)，但提升 refreshVersions 并完整保留两个订阅与 cliVersionsGen 守卫（契约 336）。
      let cliVersionsGen = 0;
      const refreshVersions = (force = false): void => {
        if (typeof window.cyberslots.engineCliVersionsGet !== 'function') return;
        const gen = ++cliVersionsGen;
        void window.cyberslots.engineCliVersionsGet(force)
          .then((snap) => {
            if (gen === cliVersionsGen) set({ cliVersions: snap });
          })
          .catch(() => undefined);
      };
      if (typeof window.cyberslots.engineCliVersionsGet === 'function' && typeof window.cyberslots.onDarwinLoginEnvReady === 'function') {
        loginEnvUnsubscribe?.();
        loginEnvUnsubscribe = window.cyberslots.onDarwinLoginEnvReady((result) => {
          if (!result.applied) return;
          const reloadAntigravity = resetAllAntigravityCatalogs(get, set);
          clearIdleAntigravityCatalogLoading(set);
          void get().refreshEngineConfigs(true).then(() => {
            if (get().engineAvailability?.omp) void get().loadOmpCatalog();
            if (get().engineAvailability?.opencode) void get().loadOpencodeCatalog();
            if (get().engineAvailability?.dsh) void get().loadDshCatalog();
            if (get().engineAvailability?.antigravity) reloadAntigravity();
          }).catch(() => undefined);
          refreshVersions(true);
        });
        unsubscribeCliUpdateDoneCompat?.();
        if (typeof window.cyberslots.onEngineCliUpdateDone === 'function') {
          unsubscribeCliUpdateDoneCompat = window.cyberslots.onEngineCliUpdateDone((result) => {
            refreshVersions(true);
            if (!result || antigravityAccountPoolSupported(result.engine)) {
              const reloadAntigravity = resetAllAntigravityCatalogs(get, set);
              reloadAntigravity();
            }
          });
        }
      }
      // 受管浏览器：订阅主进程全量推送；开关开着时补拉一次初始快照。
      browserUnsubscribe?.();
      browserUnsubscribe = window.cyberslots.onBrowserEvent((state) => set({ browser: state }));
      if (settings.browserUse.enabled) {
        void window.cyberslots.browserGetState().then((state) => set({ browser: state })).catch(() => undefined);
      }
      // 受管桌面：同 browser 模式 — computerEvent 全量推送 + 开关开着时补拉快照。
      computerUnsubscribe?.();
      computerUnsubscribe = window.cyberslots.onComputerEvent((state) => set({ computer: state }));
      if (settings.computerUse) {
        void window.cyberslots.computerGetState().then((state) => set({ computer: state })).catch(() => undefined);
      }
      initXAgentSubscriptions(get, subscribe);
      initSessionLinkSubscriptions();
      // 内置浏览器：视图状态分桶推送 + 批注提交 + view 内白名单快捷键。
      webEventUnsubscribe?.();
      webEventUnsubscribe = window.cyberslots.onWebEvent((state) => {
        const incomingEpoch = state.epoch ?? 0;
        const curPrev = get().webViews[state.sessionId];
        const prevEpoch = curPrev?.epoch ?? 0;
        // 拒绝旧代次（如异步关组前遗留回调或乱序帧）回滚当前有效视图组状态
        if (
          curPrev &&
          curPrev.status !== 'off' &&
          state.status !== 'off' &&
          incomingEpoch > 0 &&
          prevEpoch > 0 &&
          incomingEpoch < prevEpoch
        ) {
          return;
        }
        if (state.status === 'off') {
          pruneStaleWebEpochs(state.sessionId, 0);
        } else if (incomingEpoch > 0) {
          pruneStaleWebEpochs(state.sessionId, incomingEpoch);
        }
        set((s) => {
          const prev = s.webViews[state.sessionId];
          if (
            prev &&
            prev.status !== 'off' &&
            state.status !== 'off' &&
            incomingEpoch > 0 &&
            (prev.epoch ?? 0) > incomingEpoch
          ) {
            return {};
          }
          const panel = s.rightPanels[state.sessionId];
          let rightPanels = s.rightPanels;
          let autoOpenedWeb = false;
          // 弹出/回嵌联动右侧面板：弹出时收起，回嵌后重新展开（仅 web tab；若挂起密码保存提示则直接展开 web tab）。
          const hasPendingPw = useWebPasswordStore.getState().pending?.sessionId === state.sessionId;
          if (!state.popped && prev?.popped && state.status !== 'off' && hasPendingPw) {
            rightPanels = {
              ...rightPanels,
              [state.sessionId]: { ...(panel ?? { open: false, activeTab: 'files' as const }), open: true, activeTab: 'web' },
            };
          } else if (panel?.activeTab === 'web' && prev?.popped !== state.popped) {
            if (state.popped && panel.open) {
              rightPanels = { ...rightPanels, [state.sessionId]: { ...panel, open: false } };
            } else if (!state.popped && !panel.open && state.status !== 'off') {
              rightPanels = { ...rightPanels, [state.sessionId]: { ...panel, open: true } };
            }
          }
          // 内嵌态（!popped）发生新的「用户主动停录」且有步骤：展开右栏并切到 web tab（不依赖面板已挂载）。
          if (
            !state.popped &&
            prev &&
            prev.status !== 'off' &&
            state.status !== 'off' &&
            !state.recording.active &&
            state.recording.stopReason === 'user' &&
            (state.recording.stepCount ?? 0) > 0 &&
            (state.recording.stopSeq ?? 0) > 0
          ) {
            const stopKey = `${state.epoch ?? 0}:${state.recording.stoppedTabId ?? state.activeTabId}:${state.recording.stopSeq}`;
            const prevKey = `${prev.epoch ?? 0}:${prev.recording?.stoppedTabId ?? prev.activeTabId}:${prev.recording?.stopSeq ?? 0}`;
            if (stopKey !== prevKey && (!panel?.open || panel.activeTab !== 'web')) {
              rightPanels = {
                ...rightPanels,
                [state.sessionId]: {
                  ...(panel ?? { open: false, activeTab: 'files' as const }),
                  open: true,
                  activeTab: 'web',
                },
              };
              autoOpenedWeb = true;
            }
          }
          const clearAnns = state.status === 'off' && (s.webAnnotations[state.sessionId]?.length ?? 0) > 0;
          return {
            webViews: { ...s.webViews, [state.sessionId]: state },
            rightPanels,
            ...(autoOpenedWeb
              ? resolveDockFocusSidebarPatch(s, {
                  activeSessionId: s.activeSessionId,
                  dockFocusBySession: s.dockFocusBySession,
                  rightPanels,
                })
              : {}),
            ...(clearAnns ? { webAnnotations: { ...s.webAnnotations, [state.sessionId]: [] } } : {}),
          };
        });
      });
      webAnnotationUnsubscribe?.();
      webAnnotationUnsubscribe = window.cyberslots.onWebAnnotation((evt) => {
        get().onWebAnnotationEvent(evt);
      });
      webAnnotationsSyncUnsubscribe?.();
      webAnnotationsSyncUnsubscribe = typeof window.cyberslots.onWebAnnotationsSync === 'function'
        ? window.cyberslots.onWebAnnotationsSync((evt) => {
            get().syncWebAnnotations(evt.sessionId, evt.items);
          })
        : undefined;
      webRecordingUnsubscribe?.();
      webRecordingUnsubscribe = window.cyberslots.onWebRecordingEvent((evt) => {
        // 录制步骤**归属各自 `(epoch, tabId)`**：切走瞬间或旧组销毁前的收口步绝不混入新组/新 tab。
        const view = get().webViews[evt.sessionId];
        if (!view || view.status === 'off') return;
        const curEpoch = view.epoch && view.epoch > 0 ? view.epoch : 1;
        if (evt.epoch !== undefined && evt.epoch > 0 && evt.epoch !== curEpoch) return;
        const activeTabId = view.activeTabId;
        if (activeTabId && evt.tabId && evt.tabId !== activeTabId) return;
        get().appendWebRecordingStep(evt.sessionId, evt.step, evt.index);
      });
      webDownloadUnsubscribe?.();
      webDownloadUnsubscribe = window.cyberslots.onWebDownloadEvent((evt) => {
        get().upsertWebDownload(evt);
      });
      // 网页通知（页面 Notification 经主世界注入层回传）：独立通道，**不进通知中心**。
      webNotifyUnsubscribe?.();
      webNotifyUnsubscribe = window.cyberslots.onWebNotify((evt) => {
        useWebNotifyStore.getState().push(evt);
      });
      webShortcutUnsubscribe?.();
      webShortcutUnsubscribe = window.cyberslots.onWebShortcut((e) => {
        if (e.key === 'annotate-send-all') {
          void get().sendWebAnnotations(e.sessionId);
          return;
        }
        if (e.key === 'annotate-list') {
          if (get().activeSessionId !== e.sessionId) {
            get().closeNavigationOverlays();
            get().selectSession(e.sessionId, { restoreRace: false });
          }
          set((s) => {
            const rightPanels = {
              ...s.rightPanels,
              [e.sessionId]: {
                ...(s.rightPanels[e.sessionId] ?? { open: false, activeTab: 'files' as const }),
                open: true,
                activeTab: 'web',
              },
            };
            return {
              rightPanels,
              ...resolveDockFocusSidebarPatch(s, {
                activeSessionId: s.activeSessionId,
                dockFocusBySession: s.dockFocusBySession,
                rightPanels,
              }),
            };
          });
          return;
        }
        // 弹出态下录制复核、报错反馈、调试与下载抽屉已全部由弹出窗工作台自行承接，
        // 绝不能再切回并打开主窗停靠面板或累加过期请求计数。
        if (e.key === 'weberrorreport') {
          if (get().webViews[e.sessionId]?.popped) return;
          if (get().activeSessionId !== e.sessionId) {
            get().closeNavigationOverlays();
            get().selectSession(e.sessionId, { restoreRace: false });
          }
          set((s) => {
            const rightPanels = {
              ...s.rightPanels,
              [e.sessionId]: {
                ...(s.rightPanels[e.sessionId] ?? { open: false, activeTab: 'files' as const }),
                open: true,
                activeTab: 'web',
              },
            };
            return {
              webErrorReportRequests: {
                ...s.webErrorReportRequests,
                [e.sessionId]: (s.webErrorReportRequests[e.sessionId] ?? 0) + 1,
              },
              rightPanels,
              ...resolveDockFocusSidebarPatch(s, {
                activeSessionId: s.activeSessionId,
                dockFocusBySession: s.dockFocusBySession,
                rightPanels,
              }),
            };
          });
          return;
        }
        if (e.key === 'debugdrawer' && get().webViews[e.sessionId]?.popped) {
          return;
        }
        if (e.key === 'downloaddrawer' && get().webViews[e.sessionId]?.popped) {
          return;
        }
        if (e.key === 'record-review') {
          if (get().webViews[e.sessionId]?.popped) return;
          if (get().activeSessionId !== e.sessionId) {
            get().closeNavigationOverlays();
            get().selectSession(e.sessionId, { restoreRace: false });
          }
          set((s) => {
            const rightPanels = {
              ...s.rightPanels,
              [e.sessionId]: {
                ...(s.rightPanels[e.sessionId] ?? { open: false, activeTab: 'files' as const }),
                open: true,
                activeTab: 'web',
              },
            };
            return {
              rightPanels,
              ...resolveDockFocusSidebarPatch(s, {
                activeSessionId: s.activeSessionId,
                dockFocusBySession: s.dockFocusBySession,
                rightPanels,
              }),
            };
          });
          set({ webShortcut: { ...e, nonce: Date.now() } });
          return;
        }
        set({ webShortcut: { ...e, nonce: Date.now() } });
      });
      // 密码管理器（V2）：主进程「保存密码？」确认推送 → webPasswordStore 确认闸。
      webPasswordAskUnsubscribe?.();
      webPasswordAskUnsubscribe = window.cyberslots.onWebPasswordSaveAsk((ask) => {
        useWebPasswordStore.getState().setPending(ask);
        if (ask?.sessionId) {
          const st = get();
          const view = st.webViews[ask.sessionId];
          const panel = st.rightPanels[ask.sessionId];
          if (view && !view.popped && view.status !== 'off' && (!panel?.open || panel.activeTab !== 'web')) {
            set({
              rightPanels: {
                ...st.rightPanels,
                [ask.sessionId]: { ...(panel ?? { open: false, activeTab: 'files' as const }), open: true, activeTab: 'web' },
              },
            });
          }
        }
      });
      // 网页权限统一闸：主进程拦截权限请求推送 → webPermissionStore 自绘确认闸。
      webPermissionAskUnsubscribe?.();
      webPermissionAskUnsubscribe = window.cyberslots.onWebPermissionAsk((ask) => {
        useWebPermissionStore.getState().setPending(ask);
      });
      webMainActionBridgeUnsubscribe?.();
      webMainActionBridgeUnsubscribe = attachWebMainActionBridge(get);
      // Antigravity 账号池全局更新监听：切默认槽/删槽/登出/重登/权益变化时按代次失效对应单槽与池级总集，
      // 避免设置页未挂载或手机端改号时桌面端残留陈旧目录。
      antigravityAccountsUnsubscribe?.();
      lastAgyPoolSig = '';
      lastAgyActiveSlot = undefined;
      lastAgySlotSigs = new Map();
      lastAgySlotEmails = new Map();
      lastAgySlotTiers = new Map();
      lastAgySlotModels = new Map();
      if (typeof window.cyberslots.onAntigravityAccountsUpdated === 'function') {
        antigravityAccountsUnsubscribe = window.cyberslots.onAntigravityAccountsUpdated((snapshot) => {
          const isHealthyAccount = (
            acc: (typeof snapshot.accounts)[number] | undefined,
          ): boolean =>
            Boolean(
              acc &&
              acc.configured !== false &&
              acc.status !== 'auth-required' &&
              acc.status !== 'restricted' &&
              acc.status !== 'unverified',
            );
          const nextPoolSig = antigravityPoolCatalogSignature(snapshot);
          const accountBySlot = new Map(snapshot.accounts.map((acc) => [acc.slot, acc]));
          const nextSlotSigs = new Map<number, string>();
          const nextSlotEmails = new Map<number, string>();
          const nextSlotTiers = new Map<number, string>();
          const nextSlotModels = new Map<number, readonly string[]>();
          for (const acc of snapshot.accounts) {
            const health = acc.status === 'unknown' || acc.status === 'ready' ? 'ok' : acc.status;
            nextSlotSigs.set(
              acc.slot,
              `${acc.configured ? 1 : 0}:${health}:${acc.email ?? ''}:${acc.tier?.id ?? ''}:${(acc.catalogModels ?? []).join(',')}`,
            );
            if (acc.email) nextSlotEmails.set(acc.slot, acc.email);
            if (acc.tier?.id) nextSlotTiers.set(acc.slot, acc.tier.id);
            if (acc.catalogModels?.length) nextSlotModels.set(acc.slot, acc.catalogModels);
          }
          const isFirst = lastAgyPoolSig === '';
          const poolSigChanged = !isFirst && lastAgyPoolSig !== nextPoolSig;
          const activeChanged = !isFirst && lastAgyActiveSlot !== snapshot.activeSlot;
          const changedSlots: number[] = [];
          const staleContentSlots = new Set<number>();
          const invalidatedAll = snapshot.invalidatedCatalogScopes === 'all';
          const explicitInvalidatedSlots = new Set<number>();
          let explicitActiveInvalidated = false;
          if (Array.isArray(snapshot.invalidatedCatalogScopes)) {
            for (const scope of snapshot.invalidatedCatalogScopes) {
              if (scope === 'active') {
                explicitActiveInvalidated = true;
              } else {
                explicitInvalidatedSlots.add(scope);
                staleContentSlots.add(scope);
                if (scope === snapshot.activeSlot) explicitActiveInvalidated = true;
              }
            }
          }
          const hasAuthoritativeInvalidation =
            invalidatedAll || explicitActiveInvalidated || explicitInvalidatedSlots.size > 0;
          if (!isFirst) {
            for (const slot of new Set([...lastAgySlotSigs.keys(), ...nextSlotSigs.keys()])) {
              if (lastAgySlotSigs.get(slot) !== nextSlotSigs.get(slot)) changedSlots.push(slot);
            }
            for (const slot of new Set([...lastAgySlotEmails.keys(), ...nextSlotEmails.keys()])) {
              const prevEmail = lastAgySlotEmails.get(slot);
              const nextEmail = nextSlotEmails.get(slot);
              if (prevEmail && nextEmail !== prevEmail) staleContentSlots.add(slot);
            }
            for (const slot of new Set([...lastAgySlotTiers.keys(), ...nextSlotTiers.keys()])) {
              const prevTier = lastAgySlotTiers.get(slot);
              const nextTier = nextSlotTiers.get(slot);
              if (prevTier && nextTier !== prevTier) staleContentSlots.add(slot);
            }
            for (const [slot, prevModels] of lastAgySlotModels) {
              const nextModels = nextSlotModels.get(slot);
              if (
                !nextModels ||
                prevModels.length !== nextModels.length ||
                prevModels.some((slug, idx) => nextModels[idx] !== slug)
              ) {
                staleContentSlots.add(slot);
              }
            }
          }
          lastAgyPoolSig = nextPoolSig;
          lastAgyActiveSlot = snapshot.activeSlot;
          lastAgySlotSigs = nextSlotSigs;
          lastAgySlotEmails = nextSlotEmails;
          lastAgySlotTiers = nextSlotTiers;
          lastAgySlotModels = nextSlotModels;

          const before = get();
          const cliMissing = snapshot.cliMissing === true;
          const activeAcc = accountBySlot.get(snapshot.activeSlot);
          const clearActive =
            cliMissing ||
            invalidatedAll ||
            activeChanged ||
            explicitActiveInvalidated ||
            !isHealthyAccount(activeAcc) ||
            staleContentSlots.has(snapshot.activeSlot);
          const invalidatedUiSlots = new Set<number>(staleContentSlots);
          for (const meta of before.sessions) {
            if (!antigravityAccountPoolSupported(meta.engine) || meta.antigravityAccountSlot === undefined) continue;
            if (!isHealthyAccount(accountBySlot.get(meta.antigravityAccountSlot))) {
              invalidatedUiSlots.add(meta.antigravityAccountSlot);
            }
          }
          const clearedUi = clearAntigravitySessionUiRuntime(
            before,
            cliMissing || invalidatedAll ? { all: true } : { slots: invalidatedUiSlots, active: clearActive },
          );
          const hadCachedCatalog =
            before.antigravityModels.length > 0 ||
            before.antigravityActiveSlotModels.length > 0 ||
            Object.keys(before.antigravitySlotModels).length > 0;
          if (isFirst && !hadCachedCatalog && !clearedUi && !hasAuthoritativeInvalidation) return;
          if (!isFirst && !poolSigChanged && !clearedUi && !hasAuthoritativeInvalidation) return;

          const inflightBefore = listInflightAntigravityCatalogTargets();
          // 立即清理 CLI 缺失 / 全局作废 / 全池无健康槽 / 登出 / 受限 / 换人 / 降级槽在 Zustand 与会话运行时中的残留模型
          const hasAnyHealthy = !cliMissing && snapshot.accounts.some(isHealthyAccount);
          const clearPool = (!hasAnyHealthy || invalidatedAll) && before.antigravityModels.length > 0;
          const prunedSlotModels = { ...before.antigravitySlotModels };
          let slotModelsChanged = false;
          for (const rawKey of Object.keys(prunedSlotModels)) {
            const slotNum = Number(rawKey);
            const acc = accountBySlot.get(slotNum);
            if (cliMissing || invalidatedAll || !isHealthyAccount(acc) || staleContentSlots.has(slotNum)) {
              delete prunedSlotModels[slotNum];
              slotModelsChanged = true;
            }
          }
          if (
            clearPool ||
            slotModelsChanged ||
            (clearActive && before.antigravityActiveSlotModels.length > 0) ||
            clearedUi
          ) {
            set({
              ...(clearPool ? { antigravityModels: [] } : {}),
              ...(slotModelsChanged ? { antigravitySlotModels: prunedSlotModels } : {}),
              ...(clearActive && before.antigravityActiveSlotModels.length > 0
                ? { antigravityActiveSlotModels: [] }
                : {}),
              ...(clearedUi ? { ui: clearedUi } : {}),
            });
          }

          const affectedSlots = new Set<number>([...changedSlots, ...explicitInvalidatedSlots]);
          const invalidatedActive =
            isFirst ||
            cliMissing ||
            invalidatedAll ||
            activeChanged ||
            explicitActiveInvalidated ||
            affectedSlots.has(snapshot.activeSlot);
          if (isFirst || cliMissing || invalidatedAll) {
            invalidateAntigravityCatalog({ pool: true, active: true, allSlots: true });
          } else {
            invalidateAntigravityCatalog({
              pool: true,
              active: invalidatedActive,
              slots: [...affectedSlots],
            });
          }

          // 若当前活跃会话或此前有在途加载的目标仍健康且刚被失效，立即重拉（冷探测落地会秒命主进程内存缓存，避免自取消卡空）
          if (cliMissing) {
            clearIdleAntigravityCatalogLoading(set);
            return;
          }
          const st = get();
          if (
            hasAnyHealthy &&
            (inflightBefore.pool ||
              (before.antigravityModels.length > 0 && (isFirst || poolSigChanged || hasAuthoritativeInvalidation)))
          ) {
            void st.loadAntigravityCatalog(false);
          }
          let reloadedTarget: number | 'active' | undefined;
          const activeMeta = st.activeSessionId
            ? st.sessions.find((m) => m.id === st.activeSessionId)
            : undefined;
          if (activeMeta && antigravityAccountPoolSupported(activeMeta.engine)) {
            const slot = activeMeta.antigravityAccountSlot;
            const targetAcc = accountBySlot.get(slot ?? snapshot.activeSlot);
            const shouldRefresh =
              isHealthyAccount(targetAcc) &&
              (isFirst ||
                invalidatedAll ||
                (slot !== undefined ? affectedSlots.has(slot) : invalidatedActive));
            if (shouldRefresh) {
              reloadedTarget = slot ?? 'active';
              void st.loadAntigravityCatalog(false, reloadedTarget);
            }
          }
          if (
            inflightBefore.active &&
            invalidatedActive &&
            reloadedTarget !== 'active' &&
            isHealthyAccount(activeAcc)
          ) {
            void st.loadAntigravityCatalog(false, 'active');
          }
          for (const slot of inflightBefore.slots) {
            if (slot === reloadedTarget) continue;
            if (!isFirst && !invalidatedAll && !affectedSlots.has(slot)) continue;
            if (isHealthyAccount(accountBySlot.get(slot))) {
              void st.loadAntigravityCatalog(false, slot);
            }
          }
          clearIdleAntigravityCatalogLoading(set);
        });
      }
    },
  };
}
