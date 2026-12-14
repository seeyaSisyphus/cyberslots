import { antigravityAccountPoolSupported } from '@shared/antigravity';
import { antigravityPoolCatalogSignature } from '@shared/antigravityPoolCache';
import { engineAvailabilityFromSnapshot } from '@shared/engineAvailability';
import { engineSharesOmpRuntimeCatalog } from '@shared/engineModelCatalog';
import { mergeSessionListTitles } from '@shared/remote';
import { normalizeSubagentApplyStatus } from '@shared/subagentApply';
import type { QueuedMessage } from '@shared/types';

import { translate } from '../i18n';
import { rlog } from '../log/logger';
import { invalidateLiveTail, patchLiveTailPlanImplemented, patchLiveTailRaceResult } from './chatStoreLiveTail';
import {
  invalidateAntigravityCatalog,
  listInflightAntigravityCatalogTargets,
  loadAntigravityCatalogAction,
} from './antigravityCatalogLoader';
import {
  applyRaceResultPatched,
  applySessionMessagesTruncated,
  mutateUi,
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
let activateUnsubscribe: (() => void) | undefined;
let opencodeCatalogUnsubscribe: (() => void) | undefined;
let opencodeIntegrationsUnsubscribe: (() => void) | undefined;
let opencodeIntegrationsSeq = 0;
let dshCatalogUnsubscribe: (() => void) | undefined;
let loginEnvUnsubscribe: (() => void) | undefined;
let metasUnsubscribe: (() => void) | undefined;
let cronChangedUnsubscribe: (() => void) | undefined;
let cronRunsChangedUnsubscribe: (() => void) | undefined;
let settingsChangedUnsubscribe: (() => void) | undefined;
let subagentApplyUnsubscribe: (() => void) | undefined;
let truncatedUnsubscribe: (() => void) | undefined;
let planImplementedUnsubscribe: (() => void) | undefined;
let raceResultPatchedUnsubscribe: (() => void) | undefined;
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
  | 'loadDshCatalog'
  | 'loadPiCatalog'
  | 'loadAntigravityCatalog'
  | 'refreshEngineConfigsTracked'
  | 'refreshEngineConfigs'
  | 'maybeRefreshEngineConfigs'
  | 'init'
>;

export function createChatCatalogInitActions(
  set: ChatSetFn,
  get: ChatGetFn,
  subscribe: ChatSubscribeFn,
): ChatCatalogInitActions {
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
      if (!force && (ready || chatRuntimeFlags.opencodeCatalogLoading)) return;
      chatRuntimeFlags.opencodeCatalogLoading = true;
      try {
        const catalog = await window.cyberslots.opencodeCatalogGet(force);
        set({ opencodeCatalog: catalog });
        if (!catalog.error && typeof get().loadOpencodeIntegrations === 'function') {
          void get().loadOpencodeIntegrations(Boolean(force));
        }
      } catch (err) {
        set({ opencodeCatalog: { models: [], defaults: {}, error: err instanceof Error ? err.message : String(err) } });
      } finally {
        chatRuntimeFlags.opencodeCatalogLoading = false;
      }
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
      if (!force && (get().ompCatalog || chatRuntimeFlags.ompCatalogLoading)) return;
      chatRuntimeFlags.ompCatalogLoading = true;
      try {
        const catalog = await window.cyberslots.ompCatalogGet(force);
        set({ ompCatalog: catalog });
        // 自愈：catalog 里缺运行时扩展 → 强制重试一次 full 路径（不阻塞 UI）
        const activeEngine = (get().sessions ?? []).find((s) => s.id === get().activeSessionId)?.engine;
        // omp 共用同一份 omp 模型目录 / `ompCatalogGet` 端点，运行时扩展 provider
        // 自愈（codebuddy 等）对它同样适用，故一并触发。
        if (
          !force
          && !catalog.error
          && engineSharesOmpRuntimeCatalog(activeEngine)
          && !catalog.models.some((m) => (m.provider || '').toLowerCase() === 'codebuddy')
        ) {
          chatRuntimeFlags.ompCatalogLoading = false;
          void get().loadOmpCatalog(true);
          return;
        }
      } catch (err) {
        set({ ompCatalog: { models: [], error: err instanceof Error ? err.message : String(err) } });
      } finally {
        chatRuntimeFlags.ompCatalogLoading = false;
      }
    },

    /** 懒加载 dsh 模型目录（in-flight 去重）。失败/空目录不短路下次调用 —— 撞上
     *  dsh web 启动窗口（源码树形态冷启动十几秒）会拿到 error/空结果，必须允许
     *  后续调用重试自愈，否则本窗口内目录永久为空（设置页下拉只剩「跟随默认」）。 */
    async loadDshCatalog(force) {
      const cur = get().dshCatalog;
      // 就绪判据必须**同时**覆盖 models 与 presets：presets 是本轮新增字段，
      // 只看 models.length 会让「改动前已缓存过目录」的进程永不重拉 → 模式下拉恒空。
      const ready = cur != null && !cur.error && cur.models.length > 0 && cur.presets.length > 0;
      if (!force && (ready || get().dshCatalogLoading)) return;
      set({ dshCatalogLoading: true });
      try {
        const catalog = await window.cyberslots.dshCatalogGet(force);
        set({ dshCatalog: catalog });
      } catch (err) {
        // dsh 宿主拉取失败（最常见成因：源码树形态未构建 —— dsh web 子进程启动即退出）。
        // **仍给静态兜底清单**：主进程侧 DshCatalog.ts 已有同一份兜底，但只覆盖
        // 「server 还没起」分支；此处若不补，UI 会连模式胶囊都不渲染，用户只看到
        // 「某个控件莫名其妙不见了」这种无从排查的症状。
        const message = err instanceof Error ? err.message : String(err);
        set({
          dshCatalog: {
            models: [],
            presets: [
              // 不带 label：展示名走 @shared/dshPresets 按 id 解析，与动态清单同口径
              //（硬写 'Standard' 会让中文界面在兜底路径显示英文，见 DshCatalog 同处注释）。
              { id: 'standard' },
              { id: 'minimal' },
            ],
            error: message,
          },
        });
      } finally {
        set({ dshCatalogLoading: false });
      }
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


    /** 配置文件是磁盘上的活物（主进程带短 TTL 缓存现读）— 这里是渲染层唯一的重读入口。 */
    async refreshEngineConfigsTracked(force) {
      return refreshEngineConfigsTrackedAction({
        force,
        getSnap: () => window.cyberslots.engineConfigsGet(!!force),
        apply: (snap, piModelsPatch) => {
          set({
            codexCatalog: snap.codex.catalogModels ?? [],
            codexDefaultEffort: snap.codex.reasoningEffort,
            codexDefaultModel:
              snap.codex.model || snap.codex.catalogModels?.find((m) => m.isDefault)?.slug,
            codexMultiAgentV2: snap.codex.multiAgentV2,
            codexMultiAgentCollab: snap.codex.multiAgent,
            codexAgentsEnabled: snap.codex.agentsEnabled,
            kimiModels: (snap.kimi.providers ?? []).flatMap((p) => p.models),
            claudeModelLabels: snap.claude.modelLabels ?? null,
            // Pi 目录由活会话/懒探针写入；空 Pi 段不得清空已成功目录。
            ...piModelsPatch,
            engineAvailability: engineAvailabilityFromSnapshot(snap),
          });
        },
      });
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
      // 启动首拉待合流汇总表：侧栏分支图标默认高亮的数据源（后续靠回合收尾/
      // 合流面板动作/筛选开关事件驱动增量刷新，无轮询）。
      void get().refreshWorktreePending();
      rlog.info('app', 'store initialized', { sessions: sessions.length, language: settings.language });
      // 模型目录预加载 — codex/kimi 随 refreshEngineConfigs 读取；omp / opencode /
      // dsh 仅在检测到已安装时预加载，避免为从不使用或未安装的引擎白起进程/重复探测。
      // claude 是静态模型列表，无需目录。预加载后进入任何已装引擎的对话，
      // 模型选择器都无需再等首拉。
      void get()
        .refreshEngineConfigs()
        .then(() => {
          if (get().engineAvailability?.omp) void get().loadOmpCatalog();
          if (get().engineAvailability?.opencode) void get().loadOpencodeCatalog();
          // dsh 目录走主进程 server 代理（懒启动；预热后设置页/选择器免等首拉），
          // 装好才预热，避免为未安装引擎白起 server。
          if (get().engineAvailability?.dsh) void get().loadDshCatalog();
        })
        .catch(() => undefined);
      // 「外部打开」程序可用性 — 启动后探测一次，菜单据此隐藏未安装项。
      void window.cyberslots.openersDetect().then((a) => set({ openerAvailability: a })).catch(() => undefined);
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
          // 权威会话列表广播时校准 ui.models.current，避免无在途 setModel 时选择器仍停留在旧乐观值。
          for (const m of next) {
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
          ? window.cyberslots.onOpencodeCatalogUpdated((catalog) => set({ opencodeCatalog: catalog }))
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
      dshCatalogUnsubscribe = window.cyberslots.onDshCatalogUpdated((catalog) => set({ dshCatalog: catalog }));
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
      if (typeof window.cyberslots.engineCliVersionsGet === 'function') {
        let cliVersionsGen = 0;
        const refreshVersions = (force = false): void => {
          const gen = ++cliVersionsGen;
          void window.cyberslots.engineCliVersionsGet(force)
            .then((snap) => {
              if (gen === cliVersionsGen) set({ cliVersions: snap });
            })
            .catch(() => undefined);
        };
        refreshVersions(false);
        loginEnvUnsubscribe?.();
        loginEnvUnsubscribe = window.cyberslots.onDarwinLoginEnvReady((result) => {
          if (!result.applied) return;
          const reloadAntigravity = resetAllAntigravityCatalogs(get, set);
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
          // 弹出/回嵌联动右侧面板：弹出时收起，回嵌后重新展开（仅 web tab）。
          if (panel?.activeTab === 'web' && prev?.popped !== state.popped) {
            if (state.popped && panel.open) {
              rightPanels = { ...rightPanels, [state.sessionId]: { ...panel, open: false } };
            } else if (!state.popped && !panel.open && state.status !== 'off') {
              rightPanels = { ...rightPanels, [state.sessionId]: { ...panel, open: true } };
            }
          }
          const clearAnns = state.status === 'off' && (s.webAnnotations[state.sessionId]?.length ?? 0) > 0;
          return {
            webViews: { ...s.webViews, [state.sessionId]: state },
            rightPanels,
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
          set((s) => ({
            rightPanels: {
              ...s.rightPanels,
              [e.sessionId]: {
                ...(s.rightPanels[e.sessionId] ?? { open: false, activeTab: 'files' as const }),
                open: true,
                activeTab: 'web',
              },
            },
          }));
          return;
        }
        // 「发送报错给 Agent」：与调试/下载同款分工——复核层只住主窗「网页」面板，
        // 弹出态面板可能未挂载，故登记请求并展开面板，由面板消费后弹出复核层。
        if (e.key === 'weberrorreport') {
          if (get().activeSessionId !== e.sessionId) {
            get().closeNavigationOverlays();
            get().selectSession(e.sessionId, { restoreRace: false });
          }
          set((s) => ({
            webErrorReportRequests: {
              ...s.webErrorReportRequests,
              [e.sessionId]: (s.webErrorReportRequests[e.sessionId] ?? 0) + 1,
            },
            rightPanels: {
              ...s.rightPanels,
              [e.sessionId]: {
                ...(s.rightPanels[e.sessionId] ?? { open: false, activeTab: 'files' as const }),
                open: true,
                activeTab: 'web',
              },
            },
          }));
          return;
        }
        // 「调试数据」同理：弹出态面板已收起、WebBrowserPanel 未挂载，等组件消费会落空。
        // 网页不回嵌——登记抽屉请求并展开右侧「网页」面板，面板重挂后消费打开调试抽屉。
        if (e.key === 'debugdrawer' && get().webViews[e.sessionId]?.popped) {
          // 主窗停在别的会话时先切过去（不恢复停驻的赛马页），否则面板开了用户也看不见。
          if (get().activeSessionId !== e.sessionId) {
            // 跨窗入口同导航口径：设置页等覆盖层盖着时切过去也看不见。
            get().closeNavigationOverlays();
            get().selectSession(e.sessionId, { restoreRace: false });
          }
          set((s) => ({
            webDebugDrawerRequests: {
              ...s.webDebugDrawerRequests,
              [e.sessionId]: (s.webDebugDrawerRequests[e.sessionId] ?? 0) + 1,
            },
            // 无论当前 rightPanels 记录停在哪个 tab，都确保「网页」面板展开，
            // WebBrowserPanel 才有机会挂载并消费上面的抽屉请求。
            rightPanels: {
              ...s.rightPanels,
              [e.sessionId]: {
                ...(s.rightPanels[e.sessionId] ?? { open: false, activeTab: 'files' as const }),
                open: true,
                activeTab: 'web',
              },
            },
          }));
          return;
        }
        // 「下载」：与调试数据同款分工 —— 抽屉只住主窗「网页」面板。弹出态面板已收起，
        // 登记抽屉请求并展开面板，面板重挂后消费（非弹出态面板已挂载，转发给组件即可）。
        if (e.key === 'downloaddrawer' && get().webViews[e.sessionId]?.popped) {
          if (get().activeSessionId !== e.sessionId) {
            get().closeNavigationOverlays();
            get().selectSession(e.sessionId, { restoreRace: false });
          }
          set((s) => ({
            webDownloadDrawerRequests: {
              ...s.webDownloadDrawerRequests,
              [e.sessionId]: (s.webDownloadDrawerRequests[e.sessionId] ?? 0) + 1,
            },
            rightPanels: {
              ...s.rightPanels,
              [e.sessionId]: {
                ...(s.rightPanels[e.sessionId] ?? { open: false, activeTab: 'files' as const }),
                open: true,
                activeTab: 'web',
              },
            },
          }));
          return;
        }
        // 「复核录制」：停录未交付时按快捷键 = 打开复核弹层（主进程在起录前分流）。
        // 面板可能收起：展开右侧「网页」面板并把信号转发给组件；面板已挂载时由
        // 组件直接消费（挂载瞬间的存量 nonce 会被跳过，靠待交付清单自动弹出兜底）。
        if (e.key === 'record-review') {
          if (get().activeSessionId !== e.sessionId) {
            get().closeNavigationOverlays();
            get().selectSession(e.sessionId, { restoreRace: false });
          }
          set((s) => ({
            rightPanels: {
              ...s.rightPanels,
              [e.sessionId]: {
                ...(s.rightPanels[e.sessionId] ?? { open: false, activeTab: 'files' as const }),
                open: true,
                activeTab: 'web',
              },
            },
          }));
          set({ webShortcut: { ...e, nonce: Date.now() } });
          return;
        }
        set({ webShortcut: { ...e, nonce: Date.now() } });
      });
      // 密码管理器（V2）：主进程「保存密码？」确认推送 → webPasswordStore 确认闸。
      webPasswordAskUnsubscribe?.();
      webPasswordAskUnsubscribe = window.cyberslots.onWebPasswordSaveAsk((ask) => {
        useWebPasswordStore.getState().setPending(ask);
      });
      // 网页权限统一闸：主进程拦截权限请求推送 → webPermissionStore 自绘确认闸。
      webPermissionAskUnsubscribe?.();
      webPermissionAskUnsubscribe = window.cyberslots.onWebPermissionAsk((ask) => {
        useWebPermissionStore.getState().setPending(ask);
      });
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
          if (cliMissing) return;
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
        });
      }
    },
  };
}
