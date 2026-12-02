import type { EngineSwitchPlan, UnifiedMessage } from '@shared/types';
import { subagentTranscriptFileLayoutOf } from '@shared/engineCapabilities';
import { subagentCapability } from '@shared/subagentCapabilities';
import { fullHandoverBlocked } from '@shared/engineSwitch';
import { stripIpcError } from '@shared/ipcError';
import { usageSeedFromMessages } from '@shared/usageSeed';

import { translate } from '../i18n';
import { rlog } from '../log/logger';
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
  evictSessionHistories,
  finishHydrateRequest,
  finishModelSwitchError,
  finishModelSwitchSuccess,
  isLatestHydrateRequest,
  touchHistory,
} from './chatStoreRuntime';
import type { ChatGetFn, ChatSetFn, ChatState } from './chatStoreTypes';
import { clearOverflowDismissIfResolved, syncUsageContextWindow } from './modelContextWindow';
import { confirmPendingMessages } from './pendingMessages';
import { copyRightDockSessionWidth } from './rightDockLayoutStore';
import { extractSessionCardSummary, findPendingRequest } from './sessionCardSummary';
import { showToast } from './toastStore';
import { useTrustStore } from './trustStore';

export type ChatSessionActions = Pick<
  ChatState,
  | 'hydrateSession'
  | 'forkToEngine'
  | 'beginEngineSwitch'
  | 'setModel'
  | 'setSubagentModel'
  | 'switchAntigravityAccount'
>;

export function createChatSessionActions(set: ChatSetFn, get: ChatGetFn): ChatSessionActions {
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
          const commit = (list: UnifiedMessage[]): number => {
            const live = get().ui[id]?.messages ?? [];
            const { messages: merged, dropped } = mergeHydratedMessages(list, live);
            const persistedIds = new Set(list.map((m) => m.id));
            const cardSummary = extractSessionCardSummary(merged);
            const pendingRequest = findPendingRequest(merged);
            set((s) => ({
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
                },
              },
              efforts: seedEffortsFromMetas(s.efforts, s.sessions),
            }));
            return dropped;
          };
          const dropped = commit(messages);
          if (!get().ui[id]?.usage) {
            const seed = usageSeedFromMessages(
              get().ui[id]?.messages ?? [],
              liveMeta?.contextWindow,
              liveMeta?.branchSeedTokens,
            );
            if (seed && seed.size > 0) {
              mutateUi(set, id, (ui) => ({ ...ui, usage: { used: seed.used, size: seed.size } }));
              clearOverflowDismissIfResolved(set, get, id, seed);
            }
          }
          touchHistory(id);
          evictSessionHistories(set, get);
          if (dropped > 0) {
            void bridgeMessagesGet(id)
              .then((again) => {
                if (!isLatestHydrateRequest(id, seq)) return;
                if (!get().sessions.some((m) => m.id === id)) return;
                commit(again);
              })
              .catch(() => undefined);
          }
        })
        .catch((err) => {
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

    async forkToEngine(id, engine, opts) {
      if (get().engineSwitch || get().engineSwitchPlanning) return;
      set({ engineSwitch: { sessionId: id, engine } });
      const forkMeta = get().sessions.find((m) => m.id === id);
      const forkWs = forkMeta?.workspaceId
        ? get().settings?.workspaces.find((w) => w.id === forkMeta.workspaceId)
        : undefined;
      const forkCwd = forkWs?.folders[0] ?? forkMeta?.cwd ?? '';
      if (forkCwd && !get().settings?.workspaceAutoTrust) {
        const chk = await window.cyberslots.trustCheck({ engine, cwd: forkCwd }).catch(() => undefined);
        if (chk && !chk.trusted) {
          set({ engineSwitch: null });
          useTrustStore.getState().requestTrust({ engine, cwd: forkCwd, resume: () => get().forkToEngine(id, engine, opts) });
          return;
        }
      }
      set({ creating: true, creatingEngine: engine });
      try {
        const meta = await withIpcTimeout(window.cyberslots.sessionForkEngine(id, engine, opts), translate('opSwitchEngine'));
        const inPlace = meta.id === id;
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
          };
        });
        if (!inPlace) copyRightDockSessionWidth(id, meta.id);
        get().selectSession(meta.id);
        if (!inPlace) void get().loadCron();
      } catch (err) {
        rlog.error('chat', 'sessionForkEngine ipc failed', { sessionId: id, engine }, err);
        showToast({ message: translate('switchEngineFailed', { msg: stripIpcError(err) }), kind: 'warn' });
      } finally {
        set({ creating: false, creatingEngine: null, engineSwitch: null });
      }
    },

    async beginEngineSwitch(id, engine, opts) {
      if (get().engineSwitch || get().engineSwitchPlanning) return;
      set({ engineSwitchPlanning: { sessionId: id, engine } });
      let plan: EngineSwitchPlan | null = null;
      try {
        try {
          plan = await withIpcTimeout(window.cyberslots.sessionEngineSwitchPlan(id, engine, opts), translate('opEngineSwitchPrecheck'));
        } catch (err) {
          rlog.error('chat', 'sessionEngineSwitchPlan ipc failed', { sessionId: id, engine }, err);
          showToast({ message: `${translate('engineSwitchPrecheckFailed')}\n${stripIpcError(err)}`, kind: 'warn' });
        }
        if (plan?.targetModelIssue === 'not-in-catalog') {
          showToast({
            message: translate('engineSwitchTargetModelMissing', { model: plan.targetModelId }),
            kind: 'warn',
          });
          return;
        }
        if (fullHandoverBlocked(plan)) {
          if (!plan) return;
          set({ engineSwitchOver: { sessionId: id, engine, plan, opts } });
          return;
        }
      } finally {
        set({ engineSwitchPlanning: null });
      }
      await get().forkToEngine(id, engine, { ...opts, handover: { mode: 'full' } });
    },

    async setModel(modelId, targetSessionId) {
      const { activeSessionId } = get();
      const sessionId = targetSessionId ?? activeSessionId;
      if (!sessionId) return;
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
        await window.cyberslots.sessionSetModel(sessionId, modelId);
        if (finishModelSwitchSuccess(sessionId, seq, modelId)) {
          syncUsageContextWindow(get, set, sessionId, modelId);
        }
      } catch (err) {
        const res = finishModelSwitchError(sessionId, seq);
        if (!res.shouldRollback) return;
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
      }
    },

    async setSubagentModel(sessionId, slug, model) {
      const meta = get().sessions.find((m) => m.id === sessionId);
      if (!meta) return;
      const engine = meta.engine;
      if (subagentCapability(engine)?.scope === 'global') {
        showToast({ message: translate('subagentModelEngineLevel'), kind: 'warn' });
        return;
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
        await window.cyberslots.sessionSetSubagentModel(sessionId, engine, slug, model);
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
      }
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
  };
}
