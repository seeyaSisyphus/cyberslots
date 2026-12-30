import { CUSTOM_ACP_CHAT_ONLY_CWD, resolveTrustTargetCwd } from '@shared/customAcp';
import { isCustomAcpEngine } from '@shared/engines';
import type { EngineSwitchPlan, PermissionMode, SessionMeta, UnifiedMessage } from '@shared/types';
import type { MessageHistoryIndex, MessagePageRequest, MessagePageResult, SessionSubagentModelResult } from '@shared/ipc';
import type { ModelSwitchEffect } from '@shared/modelSwitchEffect';
import { isConfirmRebuildError } from '@shared/codexProvider';
import { sidechatPromoteFingerprint } from '@shared/sidechatMessages';
import { subagentTranscriptFileLayoutOf } from '@shared/engineCapabilities';
import { subagentCapability } from '@shared/subagentCapabilities';
import { fullHandoverBlocked } from '@shared/engineSwitch';
import { stripIpcError } from '@shared/ipcError';
import { usageSeedFromMessages } from '@shared/usageSeed';

import { translate } from '../i18n';
import { rlog } from '../log/logger';
import { markSessionSwitchIpcSettled } from '../log/perfMonitor';
import { bumpFileToolTick } from './fileToolTick';
import {
  emptyUi,
  mergeHydratedMessages,
  mutateUi,
  seedEffortsFromMetas,
  seedMetaMode,
  withIpcTimeout,
} from './chatStoreHelpers';
import {
  beginHydrateRequest,
  beginModelSwitch,
  clearPromoteSidechatOpId,
  currentModelSwitchSeq,
  finishHydrateRequest,
  finishModelSwitchError,
  finishModelSwitchSuccess,
  hasInFlightModelSwitch,
  isLatestHydrateRequest,
  promoteSidechatOpIds,
  scheduleEvictSessionHistories,
  touchHistory,
} from './chatStoreRuntime';
import type { ChatGetFn, ChatSetFn, ChatState } from './chatStoreTypes';
import { useRaceStore } from './raceStore';
import { makeShellView } from './shellRoute';
import { clearOverflowDismissIfResolved, syncUsageContextWindow } from './modelContextWindow';
import { confirmPendingMessages } from './pendingMessages';
import { syncPlanVisibilityMap } from './chatStorePlanVisibility';
import { useSessionPageStore } from './chatStorePageState';
import { captureInteractionRequestTime } from './interactionStateStore';
import { inheritDerivedSessionMemory } from './sessionMemoryLifecycle';
import { markSessionMemoryLive } from './rightPanelMemoryStore';
import { extractSessionCardSummary, findPendingRequest } from './sessionCardSummary';
import { confirmAction } from './confirmStore';
import { showToast } from './toastStore';
import { useTrustStore } from './trustStore';

const CODEX_CATALOG_TTL_MS = 5 * 60_000;
const CODEX_CATALOG_FAIL_TTL_MS = 30_000;
const codexCatalogFetchedAt = new Map<string, number>();
const codexCatalogErrorAt = new Map<string, number>();
const codexCatalogSeq = new Map<string, number>();
const codexCatalogInFlight = new Map<
  string,
  { seq: number; promise: Promise<import('@shared/codexProvider').CodexProviderCatalog | null> }
>();

const promoteSidechatInFlight = new Map<string, Promise<SessionMeta | null>>();

export { clearPromoteSidechatOpId };

/** 测试用：重置 sidechat 转正模块级状态。 */
export function resetPromoteSidechatStateForTest(): void {
  promoteSidechatInFlight.clear();
  promoteSidechatOpIds.clear();
}

/** 测试用：重置 Codex Provider 目录加载器的模块级缓存与竞态状态。 */
export function resetCodexProviderCatalogLoaderForTest(): void {
  codexCatalogSeq.clear();
  codexCatalogInFlight.clear();
  codexCatalogFetchedAt.clear();
  codexCatalogErrorAt.clear();
}

export type ChatSessionActions = Pick<
  ChatState,
  | 'hydrateSession'
  | 'hydrateSessionPage'
  | 'loadHistoryIndex'
  | 'forkToEngine'
  | 'forkSession'
  | 'adoptBranchedSession'
  | 'openSidechat'
  | 'promoteSidechat'
  | 'beginEngineSwitch'
  | 'closeEngineSwitchOver'
  | 'confirmEngineSwitchKeepProse'
  | 'openShellView'
  | 'setModel'
  | 'setSubagentModel'
  | 'switchAntigravityAccount'
  | 'loadCodexProviderCatalog'
  | 'switchSessionProvider'
>;

export interface ModelSwitchOutcome {
  readonly ok: boolean;
  /** 当并发/失败回滚经 sessionList 对账收敛到不同于前置权威值的新模型时返回，供调用方联动收拢思考深度。 */
  readonly reconciledModel?: string;
  /** 主进程确认的当次实际生效时机；旧主进程未返回时由调用方走静态默认值。 */
  readonly effect?: ModelSwitchEffect;
}

async function fetchAuthoritativeSessionMeta(
  sessionId: string,
  isStillCurrent: () => boolean,
): Promise<ChatState['sessions'][number] | undefined> {
  if (!isStillCurrent()) return undefined;
  try {
    const list = await window.cyberslots.sessionList?.();
    if (!Array.isArray(list) || !isStillCurrent()) return undefined;
    return list.find((m) => m.id === sessionId);
  } catch {
    return undefined;
  }
}

async function reconcileSettledSessionModel(
  set: ChatSetFn,
  get: ChatGetFn,
  sessionId: string,
  expectedSeq: number,
  fallbackUiModel: string,
): Promise<string | undefined> {
  const isCurrent = (): boolean =>
    !hasInFlightModelSwitch(sessionId) && currentModelSwitchSeq(sessionId) === expectedSeq;
  const auth = await fetchAuthoritativeSessionMeta(sessionId, isCurrent);
  if (!auth || typeof auth.modelId !== 'string') return undefined;
  mutateUi(set, sessionId, (ui) => ({ ...ui, models: { ...ui.models, current: auth.modelId } }));
  set((s) => ({
    sessions: s.sessions.map((m) => (m.id === sessionId ? { ...m, modelId: auth.modelId } : m)),
  }));
  syncUsageContextWindow(get, set, sessionId, auth.modelId);
  return auth.modelId !== fallbackUiModel ? auth.modelId : undefined;
}

async function reconcileSettledSessionMode(
  set: ChatSetFn,
  sessionId: string,
  isCurrent?: () => boolean,
): Promise<void> {
  const auth = await fetchAuthoritativeSessionMeta(sessionId, () => !isCurrent || isCurrent());
  if (!auth || typeof auth.permissionMode !== 'string') return;
  const authMode = auth.permissionMode;
  set((s) => ({
    sessions: s.sessions.map((m) => (m.id === sessionId ? { ...m, permissionMode: authMode } : m)),
  }));
  mutateUi(set, sessionId, (ui) => ({ ...ui, modes: { ...ui.modes, current: authMode } }));
}

export async function applySessionModelSwitchDetailed(
  set: ChatSetFn,
  get: ChatGetFn,
  modelId: string,
  targetSessionId?: string,
): Promise<ModelSwitchOutcome> {
  const { activeSessionId } = get();
  const sessionId = targetSessionId ?? activeSessionId;
  if (!sessionId) return { ok: false };
  const curUiModel = get().ui[sessionId]?.models.current ?? '';
  const curMetaModel = get().sessions.find((m) => m.id === sessionId)?.modelId;
  const seq = beginModelSwitch(sessionId, curUiModel, curMetaModel);
  if (modelId !== curUiModel) {
    mutateUi(set, sessionId, (ui) => ({ ...ui, models: { ...ui.models, current: modelId } }));
  }
  if (modelId !== curMetaModel) {
    set((s) => ({
      sessions: s.sessions.map((m) => (m.id === sessionId ? { ...m, modelId } : m)),
    }));
  }
  try {
    const effect = await window.cyberslots.sessionSetModel(sessionId, modelId);
    if (finishModelSwitchSuccess(sessionId, seq, modelId)) {
      syncUsageContextWindow(get, set, sessionId, modelId);
      return { ok: true, ...(effect ? { effect } : {}) };
    }
    // 队列被超越后若此时已无其他在途请求，按 sessionList 对账主进程最终落盘模型。
    const settledBeforeReconcile = get().ui[sessionId]?.models.current ?? '';
    const reconciledModel = await reconcileSettledSessionModel(
      set,
      get,
      sessionId,
      currentModelSwitchSeq(sessionId),
      settledBeforeReconcile,
    );
    return { ok: false, ...(reconciledModel ? { reconciledModel } : {}) };
  } catch (err) {
    const res = finishModelSwitchError(sessionId, seq);
    if (!res.shouldRollback) return { ok: false };
    const st = get();
    const uiCur = st.ui[sessionId]?.models.current;
    const metaCur = st.sessions.find((m) => m.id === sessionId)?.modelId;
    if (uiCur === modelId) {
      mutateUi(set, sessionId, (ui) => ({ ...ui, models: { ...ui.models, current: res.uiModel } }));
    }
    if (metaCur === modelId) {
      set((s) => ({
        sessions: s.sessions.map((m) =>
          m.id === sessionId ? { ...m, modelId: res.metaModel ?? '' } : m,
        ),
      }));
    }
    showToast({ message: translate('switchModelFailed', { model: modelId, msg: stripIpcError(err) }), kind: 'warn' });
    // 三态竞态 A→B(成)→C(败) 时向主进程拉取权威 modelId 并同步 ui/meta（若 sessionList 未实现则保留 res 回滚）。
    const reconciledModel = await reconcileSettledSessionModel(
      set,
      get,
      sessionId,
      currentModelSwitchSeq(sessionId),
      res.uiModel,
    );
    return { ok: false, ...(reconciledModel ? { reconciledModel } : {}) };
  }
}

export async function applySessionModelSwitch(
  set: ChatSetFn,
  get: ChatGetFn,
  modelId: string,
  targetSessionId?: string,
): Promise<boolean> {
  const res = await applySessionModelSwitchDetailed(set, get, modelId, targetSessionId);
  return res.ok;
}

export async function applySessionModeSwitch(
  set: ChatSetFn,
  get: ChatGetFn,
  mode: PermissionMode,
  sessionId?: string,
  opts?: { readonly isCurrent?: () => boolean },
): Promise<{ ok: true; effective: PermissionMode; stale?: boolean } | { ok: false }> {
  const targetSessionId = sessionId ?? get().activeSessionId;
  if (!targetSessionId) return { ok: false };
  try {
    // Main returns the effective permission mode; sync meta and UI directly unless superseded.
    const effective = await window.cyberslots.sessionSetMode(targetSessionId, mode);
    if (opts?.isCurrent && !opts.isCurrent()) {
      return { ok: true, effective, stale: true };
    }
    set((s) => ({
      sessions: s.sessions.map((m) =>
        m.id === targetSessionId ? { ...m, permissionMode: effective } : m,
      ),
    }));
    mutateUi(set, targetSessionId, (ui) => ({ ...ui, modes: { ...ui.modes, current: effective } }));
    return { ok: true, effective };
  } catch (err) {
    if (opts?.isCurrent && !opts.isCurrent()) return { ok: false };
    // Same as setModel: surface failures without optimistic UI updates,
    // and reconcile meta/UI with main-process sessionList if an earlier write settled out-of-band.
    showToast({ message: translate('switchModeFailed', { msg: stripIpcError(err) }), kind: 'warn' });
    await reconcileSettledSessionMode(set, targetSessionId, opts?.isCurrent);
    return { ok: false };
  }
}

export async function applySessionSubagentSwitch(
  set: ChatSetFn,
  get: ChatGetFn,
  sessionId: string,
  slug: string,
  model: string,
): Promise<{ ok: boolean; result?: SessionSubagentModelResult; error?: unknown }> {
  const meta = get().sessions.find((m) => m.id === sessionId);
  if (!meta) return { ok: false, error: new Error('Session not found') };
  const engine = meta.engine;
  if (subagentCapability(engine)?.scope === 'global') {
    showToast({ message: translate('subagentModelEngineLevel'), kind: 'warn' });
    return { ok: false, error: new Error('Global subagent scope') };
  }
  const prev = meta.subagentOverrides?.[engine]?.[slug];
  const prevEngineOverrides = meta.subagentOverrides?.[engine] ?? {};
  set((s) => ({
    sessions: s.sessions.map((m) =>
      m.id === sessionId
        ? {
            ...m,
            subagentOverrides: {
              ...(m.subagentOverrides ?? {}),
              [engine]: { ...prevEngineOverrides, [slug]: model },
            },
          }
        : m,
    ),
    ui: {
      ...s.ui,
      [sessionId]: {
        ...(s.ui[sessionId] ?? emptyUi()),
        subagents: { ...(s.ui[sessionId]?.subagents ?? {}), pendingKey: 'pending' },
      },
    },
  }));
  try {
    const result = await window.cyberslots.sessionSetSubagentModel(sessionId, engine, slug, model);
    if (result?.applyStatus) {
      get().setSubagentApply(result.applyStatus);
    }
    if (result?.sessionPending === false) {
      mutateUi(set, sessionId, (ui) => ({
        ...ui,
        subagents: { ...(ui.subagents ?? {}), pendingKey: undefined },
      }));
    }
    return { ok: true, result };
  } catch (err) {
    const cur = get().sessions.find((m) => m.id === sessionId);
    if (cur?.subagentOverrides?.[engine]?.[slug] === model) {
      set((s) => ({
        sessions: s.sessions.map((m) =>
          m.id === sessionId
            ? {
                ...m,
                subagentOverrides: {
                  ...(m.subagentOverrides ?? {}),
                  [engine]: { ...(m.subagentOverrides?.[engine] ?? {}), [slug]: prev ?? 'inherit' },
                },
              }
            : m,
        ),
        ui: {
          ...s.ui,
          [sessionId]: {
            ...(s.ui[sessionId] ?? emptyUi()),
            subagents: { ...(s.ui[sessionId]?.subagents ?? {}), pendingKey: undefined },
          },
        },
      }));
    }
    showToast({ message: translate('setSubagentModelFailed', { slug, msg: stripIpcError(err) }), kind: 'warn' });
    return { ok: false, error: err };
  }
}

export function createChatSessionActions(set: ChatSetFn, get: ChatGetFn): ChatSessionActions {
  const historyIndexSeqBySession = new Map<string, number>();
/** 尾页回包落后于本地实时消息时记录待收敛的实时消息 ID 与当前重试轮次（跨代次保留，防拒绝或被 before 打断后永久丢失实时消息）。 */
const pendingTailCorrectionBySession = new Map<
  string,
  { ids: Set<string>; attempts: number; lastPageRev: number }
>();
  return {
    hydrateSession(id, opts) {
      const force = !!opts?.force;
      if (!force && get().ui[id]?.hydrated) return;
      const bridgeMessagesGet = window.cyberslots?.sessionMessagesGet;
      if (!bridgeMessagesGet) return;
      const seq = beginHydrateRequest(id, bridgeMessagesGet, force);
      if (seq === null) return;
      if (get().ui[id]?.hydrateError !== undefined) {
        mutateUi(set, id, (ui) => ({ ...ui, hydrateError: undefined }));
      }
      const meta = get().sessions.find((m) => m.id === id);
      void window.cyberslots
        ?.sessionShadowRefusal?.(id)
        ?.then((refusal) => {
          if (!get().sessions.some((m) => m.id === id)) return; // 会话已删：丢弃迟到结果
          mutateUi(set, id, (ui) => ({ ...ui, shadowRefusal: refusal ?? undefined }));
        })
        ?.catch(() => undefined);
      void window.cyberslots
        ?.sessionBackgroundTasks?.(id)
        ?.then((snapshot) => {
          if (!get().sessions.some((m) => m.id === id)) return;
          mutateUi(set, id, (ui) => {
            if (!snapshot) return ui.backgroundTasks ? { ...ui, backgroundTasks: undefined } : ui;
            const prev = ui.backgroundTasks;
            if (
              prev &&
              (prev.generation > snapshot.generation ||
                (prev.generation === snapshot.generation && prev.revision > snapshot.revision))
            ) {
              return ui;
            }
            return { ...ui, backgroundTasks: snapshot };
          });
        })
        ?.catch(() => undefined);
      if (meta?.capabilities?.tower) void get().refreshTower(id);
      if (meta && subagentTranscriptFileLayoutOf(meta.engine) === 'antigravity-brain') {
        void get().refreshSwarm(id);
      }
      void bridgeMessagesGet(id)
        .then((persisted) => {
          finishHydrateRequest(id, seq);
          if (!isLatestHydrateRequest(id, seq)) return;
          if (!get().sessions.some((m) => m.id === id)) return;
          const messages = persisted;
          const liveMeta = get().sessions.find((m) => m.id === id);
          if (liveMeta && !liveMeta.effort && !get().efforts[id] && (!liveMeta.parentId || !!liveMeta.raceId)) {
            for (let i = persisted.length - 1; i >= 0; i--) {
              const stampEffort = (persisted[i] as { effort?: string }).effort;
              if (stampEffort) {
                get().setSessionEffort(id, stampEffort);
                break;
              }
            }
          }
          const commit = (list: UnifiedMessage[]): { dropped: number; overflowSeed?: { used: number; size: number } } => {
            const prevUi = get().ui[id];
            const live = prevUi?.messages ?? [];
            const { messages: merged, dropped } = mergeHydratedMessages(list, live);
            const persistedIds = new Set(list.map((m) => m.id));
            const cardSummary = extractSessionCardSummary(merged);
            const pendingRequest = findPendingRequest(merged);
            let nextUsage = prevUi?.usage;
            let overflowSeed: { used: number; size: number } | undefined;
            if (!nextUsage) {
              const seed = usageSeedFromMessages(merged, liveMeta?.contextWindow, liveMeta?.branchSeedTokens);
              if (seed && seed.size > 0) {
                nextUsage = { used: seed.used, size: seed.size };
                overflowSeed = seed;
              }
            }
            set((s) => {
              const nextPlanVisibility = syncPlanVisibilityMap(
                s.planVisibilityBySession,
                id,
                s.ui[id]?.messages,
                merged,
              );
              return {
                ...confirmPendingMessages(s, id, persistedIds),
                ui: {
                  ...s.ui,
                  [id]: {
                    ...seedMetaMode(s.ui[id], meta),
                    messages: merged,
                    hydrated: true,
                    hydrateError: undefined,
                    planProgress: cardSummary.plan,
                    pendingRequest,
                    cardSummary,
                    ...(nextUsage ? { usage: nextUsage } : {}),
                  },
                },
                ...(nextPlanVisibility !== s.planVisibilityBySession
                  ? { planVisibilityBySession: nextPlanVisibility }
                  : {}),
                efforts: seedEffortsFromMetas(s.efforts, s.sessions),
              };
            });
            bumpFileToolTick(id);
            return { dropped, overflowSeed };
          };
          const { dropped, overflowSeed } = commit(messages);
          useSessionPageStore.getState().clearSession(id);
          if (overflowSeed) clearOverflowDismissIfResolved(set, get, id, overflowSeed);
          touchHistory(id);
          scheduleEvictSessionHistories(set, get);
          if (dropped > 0) {
            void bridgeMessagesGet(id)
              .then((again) => {
                if (!isLatestHydrateRequest(id, seq)) return;
                if (!get().sessions.some((m) => m.id === id)) return;
                const retry = commit(again);
                if (retry.overflowSeed) clearOverflowDismissIfResolved(set, get, id, retry.overflowSeed);
              })
              .catch(() => undefined);
          }
          markSessionSwitchIpcSettled(id);
        })
        .catch((err) => {
          markSessionSwitchIpcSettled(id);
          finishHydrateRequest(id, seq);
          if (!isLatestHydrateRequest(id, seq)) return;
          if (!get().sessions.some((m) => m.id === id)) return;
          rlog.error('chat', 'sessionMessagesGet ipc failed', { sessionId: id }, err);
          if (!get().ui[id]?.hydrated) {
            const detail = stripIpcError(err);
            const fallback =
              get().settings?.language === 'en' ? 'Failed to load messages' : '加载历史消息失败';
            mutateUi(set, id, (ui) => ({ ...ui, hydrateError: detail || fallback }));
          }
        });
    },

    async hydrateSessionPage(id: string, req?: MessagePageRequest): Promise<MessagePageResult | null> {
      const pageFn = window.cyberslots?.sessionMessagesPage;
      if (typeof pageFn !== 'function') {
        get().hydrateSession(id, { force: true });
        return null;
      }
      const seq = beginHydrateRequest(id, pageFn, true);
      if (seq === null) return null;
      const meta = get().sessions.find((m) => m.id === id);
      const direction = req?.direction ?? 'tail';
      try {
        const page = await pageFn(id, req);
        finishHydrateRequest(id, seq);
        if (!isLatestHydrateRequest(id, seq)) return null;
        if (!get().sessions.some((m) => m.id === id)) return null;

        const prevUi = get().ui[id];
        const prevMsgs = prevUi?.messages ?? [];
        const prevPage = useSessionPageStore.getState().pages[id];

        let nextMessages: UnifiedMessage[];
        let nextPageWindow: {
          startIndex: number;
          endIndex: number;
          totalCount: number;
          storeRev: number;
          hasBefore: boolean;
          hasAfter: boolean;
          tailId: string | null;
          omittedMessageIds?: readonly string[];
        };
        let preserveTailMetadata = false;
        let needsTailCorrection = false;

        if (direction === 'before' && prevPage && prevMsgs.length > 0) {
          const existingIds = new Set(prevMsgs.map((m) => m.id));
          const prefix = page.messages.filter((m) => !existingIds.has(m.id));
          nextMessages = [...prefix, ...prevMsgs];
          preserveTailMetadata = !prevPage.hasAfter;
          const tailMsg = nextMessages[nextMessages.length - 1];
          const mergedOmitted = [
            ...new Set([...(page.omittedMessageIds ?? []), ...(prevPage.omittedMessageIds ?? [])]),
          ];
          nextPageWindow = {
            startIndex: Math.min(page.startIndex, prevPage.startIndex),
            endIndex: Math.max(page.endIndex, prevPage.endIndex),
            totalCount: Math.max(page.totalCount, prevPage.totalCount),
            storeRev: Math.max(page.storeRev, prevPage.storeRev),
            hasBefore: page.hasBefore,
            hasAfter: prevPage.hasAfter,
            tailId: prevPage.hasAfter ? prevPage.tailId : (tailMsg?.id ?? null),
            ...(mergedOmitted.length > 0 ? { omittedMessageIds: mergedOmitted } : {}),
          };
          // 若此前有未完成的尾部实时消息对账被本次 before 翻页打断，继续排程尾部补拉（不丢实时消息）。
          if (pendingTailCorrectionBySession.has(id)) {
            needsTailCorrection = true;
          }
        } else if (direction === 'after' && prevPage && prevMsgs.length > 0) {
          const existingIds = new Set(prevMsgs.map((m) => m.id));
          const suffix = page.messages.filter((m) => !existingIds.has(m.id));
          nextMessages = [...prevMsgs, ...suffix];
          preserveTailMetadata = page.hasAfter;
          const tailMsg = nextMessages[nextMessages.length - 1];
          const mergedOmitted = [
            ...new Set([...(prevPage.omittedMessageIds ?? []), ...(page.omittedMessageIds ?? [])]),
          ];
          nextPageWindow = {
            startIndex: Math.min(prevPage.startIndex, page.startIndex),
            endIndex: Math.max(prevPage.endIndex, page.endIndex),
            totalCount: Math.max(prevPage.totalCount, page.totalCount),
            storeRev: Math.max(prevPage.storeRev, page.storeRev),
            hasBefore: prevPage.hasBefore,
            hasAfter: page.hasAfter,
            tailId: page.hasAfter ? null : (tailMsg?.id ?? null),
            ...(mergedOmitted.length > 0 ? { omittedMessageIds: mergedOmitted } : {}),
          };
        } else if (direction === 'tail' && prevMsgs.length > 0 && !page.hasAfter) {
          const { messages: merged } = mergeHydratedMessages(page.messages, prevMsgs);
          // 仅把落在页尾之后的非 -1 实时消息视作快照后新到达的候选（早于 page.startIndex 的旧翻页历史不计入）。
          const pageIds = new Set(page.messages.map((m) => m.id));
          let lastOverlapIdx = -1;
          for (let i = prevMsgs.length - 1; i >= 0; i -= 1) {
            if (pageIds.has(prevMsgs[i]!.id)) {
              lastOverlapIdx = i;
              break;
            }
          }
          const pageTail = page.messages[page.messages.length - 1];
          const postCandidates =
            lastOverlapIdx >= 0
              ? prevMsgs.slice(lastOverlapIdx + 1)
              : page.startIndex === 0
                ? prevMsgs
                : prevMsgs.filter(
                    (m) =>
                      !pageTail ||
                      m.createdAt >= pageTail.createdAt ||
                      m.turnId > pageTail.turnId,
                  );
          const droppedLive = postCandidates.filter((m) => m.turnId !== -1 && !pageIds.has(m.id));
          const pendingCorr = pendingTailCorrectionBySession.get(id);
          if (droppedLive.length > 0) {
            const sameAlreadyRetried =
              pendingCorr &&
              pendingCorr.attempts >= 1 &&
              page.storeRev >= pendingCorr.lastPageRev &&
              droppedLive.every((m) => pendingCorr.ids.has(m.id));
            if (sameAlreadyRetried) {
              // 纠偏重拉后服务端仍明确不含这些消息（例如跨端回退截断）：收敛到服务端权威尾页并清待纠偏态。
              pendingTailCorrectionBySession.delete(id);
              nextMessages = merged;
            } else {
              // 首次落后：先保留实时消息（绝不因后续重拉失败或被 before 抢占而永久丢消息），同时发起受控纠偏尾拉。
              const nextIds = new Set(droppedLive.map((m) => m.id));
              pendingTailCorrectionBySession.set(id, {
                ids: nextIds,
                attempts: (pendingCorr?.attempts ?? 0) + 1,
                lastPageRev: page.storeRev,
              });
              const mergedIds = new Set(merged.map((m) => m.id));
              nextMessages = [...merged, ...droppedLive.filter((m) => !mergedIds.has(m.id))];
              needsTailCorrection = true;
            }
          } else {
            pendingTailCorrectionBySession.delete(id);
            nextMessages = merged;
          }
          const tailMsg = nextMessages[nextMessages.length - 1];
          nextPageWindow = {
            startIndex: page.startIndex,
            endIndex: page.startIndex + nextMessages.length,
            totalCount: Math.max(page.totalCount, page.startIndex + nextMessages.length),
            storeRev: page.storeRev,
            hasBefore: page.hasBefore,
            hasAfter: false,
            tailId: tailMsg?.id ?? null,
            ...(page.omittedMessageIds?.length ? { omittedMessageIds: page.omittedMessageIds } : {}),
          };
        } else {
          if (direction === 'tail' && !page.hasAfter) {
            pendingTailCorrectionBySession.delete(id);
          }
          nextMessages = page.messages;
          preserveTailMetadata = page.hasAfter && Boolean(prevUi?.hydrated);
          const tailMsg = nextMessages[nextMessages.length - 1];
          nextPageWindow = {
            startIndex: page.startIndex,
            endIndex: page.endIndex,
            totalCount: page.totalCount,
            storeRev: page.storeRev,
            hasBefore: page.hasBefore,
            hasAfter: page.hasAfter,
            tailId: page.hasAfter ? null : (tailMsg?.id ?? null),
            ...(page.omittedMessageIds?.length ? { omittedMessageIds: page.omittedMessageIds } : {}),
          };
        }

        const cardSummary = preserveTailMetadata ? prevUi?.cardSummary : extractSessionCardSummary(nextMessages);
        const pendingRequest = preserveTailMetadata ? prevUi?.pendingRequest : findPendingRequest(nextMessages);
        const persistedIds = new Set(page.messages.map((m) => m.id));
        useSessionPageStore.getState().setPageWindow(id, nextPageWindow);
        set((s) => {
          const nextPlanVisibility = preserveTailMetadata
            ? s.planVisibilityBySession
            : syncPlanVisibilityMap(
                s.planVisibilityBySession,
                id,
                s.ui[id]?.messages,
                nextMessages,
              );
          return {
            ...confirmPendingMessages(s, id, persistedIds),
            ui: {
              ...s.ui,
              [id]: {
                ...seedMetaMode(s.ui[id], meta),
                messages: nextMessages,
                hydrated: true,
                hydrateError: undefined,
                planProgress: preserveTailMetadata ? prevUi?.planProgress : cardSummary?.plan,
                pendingRequest,
                cardSummary,
              },
            },
            ...(nextPlanVisibility !== s.planVisibilityBySession
              ? { planVisibilityBySession: nextPlanVisibility }
              : {}),
          };
        });
        bumpFileToolTick(id);
        touchHistory(id);
        scheduleEvictSessionHistories(set, get);
        if (needsTailCorrection && isLatestHydrateRequest(id, seq)) {
          queueMicrotask(() => {
            if (isLatestHydrateRequest(id, seq) && get().sessions.some((m) => m.id === id)) {
              void get()
                .hydrateSessionPage(id, { direction: 'tail', limit: req?.limit, maxBytes: req?.maxBytes })
                .catch(() => undefined);
            }
          });
        }
        return page;
      } catch (err) {
        finishHydrateRequest(id, seq);
        if (!isLatestHydrateRequest(id, seq)) return null;
        rlog.warn('chat', 'sessionMessagesPage ipc failed', { sessionId: id, err: stripIpcError(err) });
        throw err;
      }
    },

    async loadHistoryIndex(id: string): Promise<MessageHistoryIndex | null> {
      const idxFn = window.cyberslots?.sessionHistoryIndex;
      if (typeof idxFn !== 'function') return null;
      const reqSeq = (historyIndexSeqBySession.get(id) ?? 0) + 1;
      historyIndexSeqBySession.set(id, reqSeq);
      try {
        const index = await idxFn(id);
        if (historyIndexSeqBySession.get(id) !== reqSeq) return null;
        if (!get().sessions.some((m) => m.id === id)) return null;
        const existing = useSessionPageStore.getState().historyIndexes[id];
        if (existing && existing.storeRev > 0 && index.storeRev > 0 && index.storeRev < existing.storeRev) {
          return existing;
        }
        useSessionPageStore.getState().setHistoryIndex(id, index);
        return index;
      } catch (err) {
        rlog.warn('chat', 'sessionHistoryIndex ipc failed', { sessionId: id, err: stripIpcError(err) });
        return null;
      }
    },

    async forkToEngine(id, engine, opts) {
      if (get().engineSwitch || get().engineSwitchPlanning) return;
      const origin = {
        activeSessionId: get().activeSessionId,
        homeView: get().homeView,
        missionZoomSessionId: get().missionZoomSessionId,
        navigationEpoch: get().navigationEpoch,
        activeRaceId: useRaceStore.getState().activeRaceId,
      };
      const isForkStale = (): boolean =>
        get().activeSessionId !== origin.activeSessionId ||
        get().homeView !== origin.homeView ||
        get().missionZoomSessionId !== origin.missionZoomSessionId ||
        get().navigationEpoch !== origin.navigationEpoch ||
        useRaceStore.getState().activeRaceId !== origin.activeRaceId;
      set({ engineSwitch: { sessionId: id, engine } });
      const forkMeta = get().sessions.find((m) => m.id === id);
      const forkWs = forkMeta?.workspaceId
        ? get().settings?.workspaces.find((w) => w.id === forkMeta.workspaceId)
        : undefined;
      const targetIsCustomAcp = isCustomAcpEngine(engine);
      const targetProfileId = targetIsCustomAcp ? (opts?.customAcpEngineId ?? forkMeta?.customAcpEngineId) : undefined;
      const rawCandidates = forkMeta?.worktree
        ? [forkMeta.cwd, ...(forkMeta.workspaceRoots ?? [])]
        : forkWs
          ? [forkWs.folders[0] ?? '', ...(targetIsCustomAcp ? forkWs.folders.slice(1) : [])]
          : [forkMeta?.cwd ?? '', ...(targetIsCustomAcp ? (forkMeta?.workspaceRoots ?? []) : [])];
      const candidates = [...new Set(rawCandidates.map((r) => resolveTrustTargetCwd(engine, forkMeta?.chatMode, r)).filter(Boolean))];
      if (candidates.length === 0 && targetIsCustomAcp) candidates.push(CUSTOM_ACP_CHAT_ONLY_CWD);
      if (candidates.length > 0 && (targetIsCustomAcp || !get().settings?.workspaceAutoTrust)) {
        for (const forkCwd of candidates) {
          const chk = await window.cyberslots
            .trustCheck({ engine, cwd: forkCwd, ...(targetProfileId ? { profileId: targetProfileId } : {}) })
            .catch(() => undefined);
          if (isForkStale()) {
            set({ engineSwitch: null });
            return;
          }
          if (chk && !chk.trusted) {
            set({ engineSwitch: null });
            useTrustStore.getState().requestTrust({
              engine,
              cwd: forkCwd,
              ...(targetProfileId ? { profileId: targetProfileId } : {}),
              resume: () => get().forkToEngine(id, engine, opts),
            });
            return;
          }
        }
      }
      set({ creating: true, creatingEngine: engine });
      try {
        const meta = await withIpcTimeout(window.cyberslots.sessionForkEngine(id, engine, opts), translate('opSwitchEngine'));
        const inPlace = meta.id === id;
        const derived = inPlace
          ? {}
          : inheritDerivedSessionMemory({
              kind: 'fork-to-engine',
              sourceMeta: forkMeta,
              targetMeta: meta,
              state: get(),
            });
        set((s) => {
          const draft = s.drafts[id];
          const draftAttachments = s.draftAttachments[id];
          const draftSegments = s.draftSegments[id];
          const nextEfforts = { ...s.efforts };
          if (meta.effort) nextEfforts[meta.id] = meta.effort;
          else delete nextEfforts[meta.id];
          return {
            sessions: [meta, ...s.sessions.filter((x) => x.id !== meta.id)],
            ui: inPlace
              ? { ...s.ui, [id]: emptyUi(meta) }
              : { ...s.ui, [meta.id]: seedMetaMode(s.ui[meta.id], meta) },
            drafts: inPlace || draft === undefined ? s.drafts : { ...s.drafts, [meta.id]: draft },
            draftSegments: inPlace || !draftSegments ? s.draftSegments : { ...s.draftSegments, [meta.id]: draftSegments },
            draftAttachments:
              inPlace || draftAttachments === undefined
                ? s.draftAttachments
                : { ...s.draftAttachments, [meta.id]: draftAttachments },
            efforts: nextEfforts,
            ...(derived.rightPanel ? { rightPanels: { ...s.rightPanels, [meta.id]: derived.rightPanel } } : {}),
            ...(derived.dockFocus ? { dockFocusBySession: { ...s.dockFocusBySession, [meta.id]: true } } : {}),
            ...(derived.workspaceView ? { workspaceViews: { ...s.workspaceViews, [meta.id]: derived.workspaceView } } : {}),
            ...(derived.filePreviewViews ? { filePreviewViews: { ...s.filePreviewViews, [meta.id]: derived.filePreviewViews } } : {}),
          };
        });
        if (!isForkStale()) {
          get().selectSession(meta.id);
        }
        if (!inPlace) void get().loadCron();
      } catch (err) {
        rlog.error('chat', 'sessionForkEngine ipc failed', { sessionId: id, engine }, err);
        if (!isForkStale()) {
          showToast({ message: translate('switchEngineFailed', { msg: stripIpcError(err) }), kind: 'warn' });
        }
      } finally {
        set({ creating: false, creatingEngine: null, engineSwitch: null });
      }
    },

    async beginEngineSwitch(id, engine, opts) {
      if (get().engineSwitch || get().engineSwitchPlanning) return;
      const originActiveSessionId = get().activeSessionId;
      const originHomeView = get().homeView;
      const originMissionZoomSessionId = get().missionZoomSessionId;
      const originNavigationEpoch = get().navigationEpoch;
      const originRaceId = useRaceStore.getState().activeRaceId;
      const isStaleNavigation = (): boolean =>
        get().activeSessionId !== originActiveSessionId ||
        get().homeView !== originHomeView ||
        get().missionZoomSessionId !== originMissionZoomSessionId ||
        get().navigationEpoch !== originNavigationEpoch ||
        useRaceStore.getState().activeRaceId !== originRaceId;
      set({ engineSwitchPlanning: { sessionId: id, engine } });
      let plan: EngineSwitchPlan | null = null;
      try {
        try {
          plan = await withIpcTimeout(window.cyberslots.sessionEngineSwitchPlan(id, engine, opts), translate('opEngineSwitchPrecheck'));
        } catch (err) {
          rlog.error('chat', 'sessionEngineSwitchPlan ipc failed', { sessionId: id, engine }, err);
          if (!isStaleNavigation()) {
            showToast({ message: `${translate('engineSwitchPrecheckFailed')}\n${stripIpcError(err)}`, kind: 'warn' });
          }
        }
        if (plan?.targetModelIssue === 'not-in-catalog') {
          if (isStaleNavigation()) return;
          showToast({
            message: translate('engineSwitchTargetModelMissing', { model: plan.targetModelId }),
            kind: 'warn',
          });
          return;
        }
        if (fullHandoverBlocked(plan)) {
          if (!plan || isStaleNavigation()) return;
          set({ engineSwitchOver: { sessionId: id, engine, plan, opts } });
          return;
        }
      } finally {
        set({ engineSwitchPlanning: null });
      }
      if (isStaleNavigation()) return;
      await get().forkToEngine(id, engine, { ...opts, handover: { mode: 'full' } });
    },

    /** 统一壳层覆盖视图打开入口（归档 / 用量 / 定时任务 / 设置）：单次原子互斥清场并推进 navigationEpoch。 */
    openShellView(view) {
      if (view === 'settings') {
        get().openSettings();
        return;
      }
      get().closeNavigationOverlays(makeShellView(view));
    },

    /** 关闭「历史超出目标窗口」决策框（取消）：不 fork、不建会话，原会话不变。 */
    closeEngineSwitchOver() {
      if (get().engineSwitchOver) set({ engineSwitchOver: null });
    },

    /** 决策框选「正文全留」（唯一有损档）：清态放在 fork 之前，避免 fork 失败后
     *  Toast 已弹出而弹窗仍挂着；取舍由主进程按预检同一个 serializeHistoryFitted 算。 */
    async confirmEngineSwitchKeepProse() {
      const pending = get().engineSwitchOver;
      if (!pending) return;
      set({ engineSwitchOver: null });
      await get().forkToEngine(pending.sessionId, pending.engine, { ...pending.opts, handover: { mode: 'keep-prose' } });
    },

    async setModel(modelId, targetSessionId) {
      await applySessionModelSwitch(set, get, modelId, targetSessionId);
    },

    async setSubagentModel(sessionId, slug, model) {
      await applySessionSubagentSwitch(set, get, sessionId, slug, model);
    },

    async switchAntigravityAccount(sessionId, slot) {
      if ((get().antigravityAccountSwitching ?? {})[sessionId] !== undefined) return false;
      set((s) => ({
        antigravityAccountSwitching: { ...(s.antigravityAccountSwitching ?? {}), [sessionId]: slot },
      }));
      showToast({
        message: translate('antigravitySessionSwitchInProgress', { n: slot }),
        kind: 'loading',
        duration: 0,
      });
      try {
        const updated = await window.cyberslots.sessionSwitchAntigravityAccount(sessionId, slot);
        set((s) => {
          const prevUi = s.ui[sessionId];
          const nextSwitching = { ...(s.antigravityAccountSwitching ?? {}) };
          delete nextSwitching[sessionId];
          return {
            sessions: s.sessions.map((item) => (item.id === sessionId ? { ...item, ...updated } : item)),
            antigravityAccountSwitching: nextSwitching,
            ...(prevUi
              ? { ui: { ...s.ui, [sessionId]: { ...prevUi, models: { ...prevUi.models, available: [] }, thinking: undefined } } }
              : {}),
          };
        });
        void get().loadAntigravityCatalog?.(false, slot);
        showToast({ message: translate('antigravitySessionSwitchSwitched', { n: slot }), kind: 'info' });
        return true;
      } catch (err) {
        set((s) => {
          const nextSwitching = { ...(s.antigravityAccountSwitching ?? {}) };
          delete nextSwitching[sessionId];
          return { antigravityAccountSwitching: nextSwitching };
        });
        showToast({
          message: translate('antigravitySessionSwitchFailed', {
            err: stripIpcError(err),
          }),
          kind: 'warn',
        });
        return false;
      }
    },

    async loadCodexProviderCatalog(providerId, force = false) {
      const pid = providerId.trim();
      if (!pid) return null;
      const existing = get().codexProviderCatalogs?.[pid];
      const fetchedAt = codexCatalogFetchedAt.get(pid) ?? 0;
      const errAt = codexCatalogErrorAt.get(pid) ?? 0;
      const ttl = existing?.error || !existing?.models?.length ? CODEX_CATALOG_FAIL_TTL_MS : CODEX_CATALOG_TTL_MS;
      if (!force) {
        if (existing && Date.now() - fetchedAt < ttl) return existing;
        if (errAt > 0 && Date.now() - errAt < CODEX_CATALOG_FAIL_TTL_MS) return existing ?? null;
        const active = codexCatalogInFlight.get(pid);
        if (active) return active.promise;
      }
      const fn = window.cyberslots?.codexProviderCatalog;
      if (typeof fn !== 'function') return null;
      const seq = (codexCatalogSeq.get(pid) ?? 0) + 1;
      codexCatalogSeq.set(pid, seq);
      set((s) => ({
        codexProviderCatalogLoading: { ...(s.codexProviderCatalogLoading ?? {}), [pid]: true },
      }));
      const promise = (async (): Promise<import('@shared/codexProvider').CodexProviderCatalog | null> => {
        try {
          if (codexCatalogSeq.get(pid) !== seq) {
            return get().codexProviderCatalogs?.[pid] ?? existing ?? null;
          }
          const cat = await fn(pid, { force });
          if (codexCatalogSeq.get(pid) !== seq) {
            return get().codexProviderCatalogs?.[pid] ?? existing ?? null;
          }
          codexCatalogFetchedAt.set(pid, Date.now());
          codexCatalogErrorAt.delete(pid);
          set((s) => {
            const nextLoading = { ...(s.codexProviderCatalogLoading ?? {}) };
            delete nextLoading[pid];
            return {
              codexProviderCatalogs: { ...(s.codexProviderCatalogs ?? {}), [pid]: cat },
              codexProviderCatalogLoading: nextLoading,
            };
          });
          return cat;
        } catch {
          if (codexCatalogSeq.get(pid) !== seq) {
            return get().codexProviderCatalogs?.[pid] ?? existing ?? null;
          }
          codexCatalogErrorAt.set(pid, Date.now());
          return existing ?? null;
        }
      })();
      if (codexCatalogSeq.get(pid) === seq) {
        codexCatalogInFlight.set(pid, { seq, promise });
      }
      try {
        return await promise;
      } finally {
        if (codexCatalogInFlight.get(pid)?.seq === seq) codexCatalogInFlight.delete(pid);
        if (codexCatalogSeq.get(pid) === seq) {
          set((s) => {
            if (!s.codexProviderCatalogLoading?.[pid]) return {};
            const nextLoading = { ...(s.codexProviderCatalogLoading ?? {}) };
            delete nextLoading[pid];
            return { codexProviderCatalogLoading: nextLoading };
          });
        }
      }
    },

    async switchSessionProvider(req) {
      const { sessionId } = req;
      if ((get().codexProviderSwitching ?? {})[sessionId]) return false;
      const fn = window.cyberslots?.sessionSwitchProvider;
      if (typeof fn !== 'function') return false;
      set((s) => ({
        codexProviderSwitching: { ...(s.codexProviderSwitching ?? {}), [sessionId]: true },
      }));
      try {
        const result = await fn(req);
        set((s) => {
          const prevUi = s.ui[sessionId];
          const prevMeta = s.sessions.find((item) => item.id === sessionId);
          const providerChanged = result.rebuiltThread || (result.pinned !== false && prevMeta?.codexProviderId !== result.providerId);
          const nextSwitching = { ...(s.codexProviderSwitching ?? {}) };
          delete nextSwitching[sessionId];
          const nextEfforts = { ...s.efforts };
          if (result.effort) nextEfforts[sessionId] = result.effort;
          else delete nextEfforts[sessionId];
          return {
            sessions: s.sessions.map((item) =>
              item.id === sessionId
                ? {
                    ...item,
                    ...(result.pinned !== false ? { codexProviderId: result.providerId } : {}),
                    modelId: result.modelId,
                    effort: result.effort,
                    ...(providerChanged ? { engineSessionId: undefined, engineSessionCwd: undefined } : {}),
                  }
                : item,
            ),
            efforts: nextEfforts,
            codexProviderSwitching: nextSwitching,
            ...(prevUi
              ? {
                  ui: {
                    ...s.ui,
                    [sessionId]: {
                      ...prevUi,
                      models: {
                        ...prevUi.models,
                        current: result.modelId,
                        ...(providerChanged ? { available: [] } : {}),
                      },
                      ...(providerChanged ? { thinking: undefined } : {}),
                    },
                  },
                }
              : {}),
          };
        });
        showToast({
          message: translate('codexProviderSwitchedToast', {
            provider: result.providerLabel,
            model: result.modelId,
          }),
          kind: 'info',
        });
        return true;
      } catch (err) {
        set((s) => {
          const nextSwitching = { ...(s.codexProviderSwitching ?? {}) };
          delete nextSwitching[sessionId];
          return { codexProviderSwitching: nextSwitching };
        });
        if (!req.confirmRebuild && isConfirmRebuildError(err)) {
          const cachedCat = get().codexProviderCatalogs?.[req.providerId.trim()];
          const confirmed = await confirmAction({
            title: translate('codexProviderSwitchConfirmTitle'),
            message: translate('codexProviderSwitchConfirmBody', {
              provider: cachedCat?.providerLabel || req.providerId,
              model: req.modelId || cachedCat?.defaultModel || translate('model'),
            }),
            confirmLabel: translate('codexProviderSwitchConfirmAction'),
          });
          if (confirmed) {
            return get().switchSessionProvider({ ...req, confirmRebuild: true });
          }
          return false;
        }
        showToast({
          message: translate('codexProviderSwitchFailed', { msg: stripIpcError(err) }),
          kind: 'warn',
        });
        return false;
      }
    },

    async forkSession(id) {
      set({ creating: true, creatingEngine: get().sessions.find((s) => s.id === id)?.engine ?? null });
      try {
        const created = await withIpcTimeout(window.cyberslots.sessionFork(id), translate('opForkSession'));
        markSessionMemoryLive(created.id, captureInteractionRequestTime());
        const sourceMeta = get().sessions.find((m) => m.id === id);
        const derived = inheritDerivedSessionMemory({ kind: 'fork-session', sourceMeta, targetMeta: created, state: get() });
        set((s) => ({
          sessions: [created, ...s.sessions.filter((x) => x.id !== created.id)],
          ui: { ...s.ui, [created.id]: seedMetaMode(s.ui[created.id], created) },
          efforts: created.effort ? { ...s.efforts, [created.id]: created.effort } : s.efforts,
          ...(derived.rightPanel ? { rightPanels: { ...s.rightPanels, [created.id]: derived.rightPanel } } : {}),
          ...(derived.workspaceView ? { workspaceViews: { ...s.workspaceViews, [created.id]: derived.workspaceView } } : {}),
          ...(derived.filePreviewViews ? { filePreviewViews: { ...s.filePreviewViews, [created.id]: derived.filePreviewViews } } : {}),
        }));
        get().selectSession(created.id);
        void get().loadCron();
      } finally {
        set({ creating: false, creatingEngine: null });
      }
    },

    adoptBranchedSession(meta, opts) {
      markSessionMemoryLive(meta.id, captureInteractionRequestTime());
      const parentMeta = meta.parentId ? get().sessions.find((m) => m.id === meta.parentId) : undefined;
      const derived = meta.parentId
        ? inheritDerivedSessionMemory({ kind: 'adopt-branch', sourceMeta: parentMeta, targetMeta: meta, state: get() })
        : {};
      set((s) => ({
        sessions: [meta, ...s.sessions.filter((x) => x.id !== meta.id)],
        ui: { ...s.ui, [meta.id]: seedMetaMode(s.ui[meta.id], meta) },
        efforts: meta.effort ? { ...s.efforts, [meta.id]: meta.effort } : s.efforts,
        ...(derived.rightPanel ? { rightPanels: { ...s.rightPanels, [meta.id]: derived.rightPanel } } : {}),
      }));
      if (opts?.switchTo !== false) {
        get().selectSession(meta.id);
        get().requestSidebarReveal(meta.id);
      }
    },

    async openSidechat(parentId) {
      set({ creating: true, creatingEngine: get().sessions.find((s) => s.id === parentId)?.engine ?? null });
      try {
        const meta = await withIpcTimeout(window.cyberslots.sessionFork(parentId, { sidechat: true }), translate('opOpenSidechat'));
        markSessionMemoryLive(meta.id, captureInteractionRequestTime());
        set((s) => ({
          sessions: [meta, ...s.sessions.filter((x) => x.id !== meta.id)],
          ui: { ...s.ui, [meta.id]: seedMetaMode(s.ui[meta.id], meta) },
          sidechats: { ...s.sidechats, [parentId]: [...(s.sidechats[parentId] ?? []), meta.id] },
          efforts: meta.effort ? { ...s.efforts, [meta.id]: meta.effort } : s.efforts,
        }));
        get().hydrateSession(meta.id);
        void window.cyberslots.sessionWarmUp(meta.id);
        return meta.id;
      } finally {
        set({ creating: false, creatingEngine: null });
      }
    },

    async promoteSidechat(sidechatId) {
      const existing = promoteSidechatInFlight.get(sidechatId);
      if (existing) return existing;
      const srcMeta = get().sessions.find((m) => m.id === sidechatId);
      const seed = srcMeta?.forkSeedCount ?? 0;
      const rawMsgs = get().ui[sidechatId]?.messages ?? [];
      const fingerprint = sidechatPromoteFingerprint(seed > 0 ? rawMsgs.slice(seed) : rawMsgs);
      const cachedOp = promoteSidechatOpIds.get(sidechatId);
      let opId: string;
      if (cachedOp && cachedOp.fingerprint === fingerprint) {
        opId = cachedOp.opId;
      } else {
        opId = crypto.randomUUID();
        if (!promoteSidechatOpIds.has(sidechatId) && promoteSidechatOpIds.size >= 64) {
          const oldest = promoteSidechatOpIds.keys().next().value;
          if (oldest !== undefined) promoteSidechatOpIds.delete(oldest);
        }
        promoteSidechatOpIds.set(sidechatId, { opId, fingerprint });
      }
      const origin = {
        activeSessionId: get().activeSessionId,
        homeView: get().homeView,
        missionZoomSessionId: get().missionZoomSessionId,
        navigationEpoch: get().navigationEpoch,
        activeRaceId: useRaceStore.getState().activeRaceId,
      };
      const isPromoteNavStale = (): boolean =>
        get().activeSessionId !== origin.activeSessionId ||
        get().homeView !== origin.homeView ||
        get().missionZoomSessionId !== origin.missionZoomSessionId ||
        get().navigationEpoch !== origin.navigationEpoch ||
        useRaceStore.getState().activeRaceId !== origin.activeRaceId;
      set((s) => ({ promotingSidechats: { ...s.promotingSidechats, [sidechatId]: true } }));
      let task: Promise<SessionMeta | null>;
      task = (async (): Promise<SessionMeta | null> => {
        try {
          const created = await withIpcTimeout(
            window.cyberslots.sessionPromoteSidechat(sidechatId, opId),
            translate('opPromoteSidechat'),
          );
          if (promoteSidechatOpIds.get(sidechatId)?.opId === opId) {
            promoteSidechatOpIds.delete(sidechatId);
          }
          // 契约 812：标记新会话内存态存活。
          markSessionMemoryLive(created.id, captureInteractionRequestTime());
          // 继承来源必须是宿主父对话（而非 sidechat），且按产品决策强制收起新对话右侧面板。
          const hostParent = created.parentId
            ? get().sessions.find((m) => m.id === created.parentId)
            : undefined;
          const derived = hostParent
            ? inheritDerivedSessionMemory({ kind: 'adopt-branch', sourceMeta: hostParent, targetMeta: created, state: get() })
            : {};
          const nextRightPanel = {
            activeTab: derived.rightPanel?.activeTab ?? (created.chatMode === 'work' ? 'files' : 'web'),
            open: false,
          };
          set((s) => ({
            sessions: [created, ...s.sessions.filter((x) => x.id !== created.id)],
            ui: { ...s.ui, [created.id]: seedMetaMode(s.ui[created.id], created) },
            efforts: created.effort ? { ...s.efforts, [created.id]: created.effort } : s.efforts,
            rightPanels: { ...s.rightPanels, [created.id]: nextRightPanel },
            ...(derived.workspaceView ? { workspaceViews: { ...s.workspaceViews, [created.id]: derived.workspaceView } } : {}),
            ...(derived.filePreviewViews ? { filePreviewViews: { ...s.filePreviewViews, [created.id]: derived.filePreviewViews } } : {}),
          }));
          if (!isPromoteNavStale()) {
            // 契约 159：导航前先收起设置/归档/搜索等覆盖层。
            get().closeNavigationOverlays();
            // 直接选中新会话（严禁先选宿主，防 syncVisibleSidechatRead 误清 sidechat 未读，契约 788）。
            get().selectSession(created.id);
            get().requestSidebarReveal(created.id);
          }
          showToast(translate('sidechatPromoted'));
          return created;
        } catch (err) {
          // 仅在成功后清理 opId：任何超时/传输断连/中止重试都必须复用同一 opId 保幂等（主进程仅成功后写入 opResults）。
          showToast(translate('sidechatPromoteFailedDetail', { message: stripIpcError(err) }));
          return null;
        }
      })().finally(() => {
        if (promoteSidechatInFlight.get(sidechatId) === task) {
          promoteSidechatInFlight.delete(sidechatId);
          set((s) => {
            if (!s.promotingSidechats[sidechatId]) return s;
            const next = { ...s.promotingSidechats };
            delete next[sidechatId];
            return { promotingSidechats: next };
          });
        }
      });
      promoteSidechatInFlight.set(sidechatId, task);
      return task;
    },
  };
}
