import { create } from 'zustand';

import type { XAgentParentSignal, XAgentTaskPublicView } from '@shared/xagent';
import { isXAgentTerminalStatus, summarizeXAgentParentSignal } from '@shared/xagentStateMachine';
import { rlog } from '../log/logger';

interface XAgentStoreState {
  askReturn: Record<string, XAgentTaskPublicView[]>;
  dispatching: Record<string, boolean>;
  /** 宿主会话名下 XAgent 子任务的排序冒泡与后台活跃信号（独立于子会话列表保留）。 */
  parentSignals: Record<string, XAgentParentSignal>;
  setAskReturn: (parentSessionId: string, tasks: XAgentTaskPublicView[]) => void;
  clearAskReturn: (parentSessionId: string) => void;
  syncTasks: (parentSessionId: string, tasks: XAgentTaskPublicView[]) => void;
  hydrateAskReturn: (parentSessionId: string, askMode?: boolean) => Promise<void>;
  dispatchReturn: (parentSessionId: string) => Promise<{ dispatched: boolean; count: number; reason?: string }>;
  cancelTask: (taskId: string, parentSessionId?: string) => Promise<boolean>;
}

const hydrateSeq = new Map<string, number>();
let activeUnsub: (() => void) | undefined;
let activeInitGen = 0;

function filterUnreturnedTerminal(tasks: XAgentTaskPublicView[]): XAgentTaskPublicView[] {
  return tasks.filter(
    (t) => isXAgentTerminalStatus(t.status) && !t.returnedToParent && t.closeReason !== 'parent_closed',
  );
}

/**
 * 渲染侧 XAgent UI 状态库：托管 `ask` 回归待投递提示队列，并封装手动投递与终止子任务的 IPC 动作。
 */
export const useXAgentStore = create<XAgentStoreState>((set, get) => ({
  askReturn: {},
  dispatching: {},
  parentSignals: {},

  setAskReturn: (parentSessionId, tasks) => {
    set((s) => {
      if (!tasks || tasks.length === 0) {
        if (!s.askReturn[parentSessionId]) return s;
        const next = { ...s.askReturn };
        delete next[parentSessionId];
        return { askReturn: next };
      }
      return { askReturn: { ...s.askReturn, [parentSessionId]: tasks } };
    });
  },

  clearAskReturn: (parentSessionId) => {
    set((s) => {
      if (!s.askReturn[parentSessionId]) return s;
      const next = { ...s.askReturn };
      delete next[parentSessionId];
      return { askReturn: next };
    });
  },

  syncTasks: (parentSessionId, tasks) => {
    const sig = summarizeXAgentParentSignal(tasks);
    set((s) => {
      if (!sig) {
        if (!(parentSessionId in s.parentSignals)) return s;
        const next = { ...s.parentSignals };
        delete next[parentSessionId];
        return { parentSignals: next };
      }
      const prev = s.parentSignals[parentSessionId];
      if (prev && prev.activeAt === sig.activeAt && prev.active === sig.active) return s;
      return { parentSignals: { ...s.parentSignals, [parentSessionId]: sig } };
    });
    const existing = get().askReturn[parentSessionId];
    if (!existing) return;
    const unreturned = filterUnreturnedTerminal(tasks);
    if (unreturned.length === 0) {
      get().clearAskReturn(parentSessionId);
      return;
    }
    get().setAskReturn(parentSessionId, unreturned);
  },

  hydrateAskReturn: async (parentSessionId, askMode = false) => {
    const existing = get().askReturn[parentSessionId];
    if (!askMode && !existing) return;
    const fn = typeof window !== 'undefined' ? window.cyberslots?.xagentTasks : undefined;
    if (typeof fn !== 'function') return;
    const seq = (hydrateSeq.get(parentSessionId) ?? 0) + 1;
    hydrateSeq.set(parentSessionId, seq);
    try {
      const tasks = await fn(parentSessionId);
      if (hydrateSeq.get(parentSessionId) !== seq) return;
      const unreturned = filterUnreturnedTerminal(tasks ?? []);
      if (unreturned.length === 0) {
        get().clearAskReturn(parentSessionId);
      } else if (askMode || get().askReturn[parentSessionId]) {
        get().setAskReturn(parentSessionId, unreturned);
      }
    } catch {
      // ignore transient hydration error
    }
  },

  dispatchReturn: async (parentSessionId) => {
    if (get().dispatching[parentSessionId]) {
      return {
        dispatched: false,
        count: get().askReturn[parentSessionId]?.length ?? 0,
        reason: 'in_flight',
      };
    }
    const fn = typeof window !== 'undefined' ? window.cyberslots?.xagentReturnDispatch : undefined;
    if (typeof fn !== 'function') {
      return { dispatched: false, count: 0, reason: 'unavailable' };
    }
    set((s) => ({ dispatching: { ...s.dispatching, [parentSessionId]: true } }));
    try {
      const res = await fn(parentSessionId);
      if (res?.dispatched || res?.reason === 'no_pending') {
        get().clearAskReturn(parentSessionId);
      }
      return res ?? { dispatched: false, count: 0 };
    } catch (err) {
      rlog.warn('xagent', 'xagentReturnDispatch failed', {
        parentSessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { dispatched: false, count: 0, reason: 'ipc_error' };
    } finally {
      set((s) => {
        if (!s.dispatching[parentSessionId]) return s;
        const next = { ...s.dispatching };
        delete next[parentSessionId];
        return { dispatching: next };
      });
    }
  },

  cancelTask: async (taskId, parentSessionId) => {
    const fn = typeof window !== 'undefined' ? window.cyberslots?.xagentCancel : undefined;
    if (typeof fn !== 'function') return false;
    try {
      const ok = await fn(taskId, parentSessionId);
      return Boolean(ok);
    } catch (err) {
      rlog.warn('xagent', 'xagentCancel failed', {
        taskId,
        parentSessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  },
}));

/** 供 chatStore 在用户主动发出新消息或删会话后顺带清理对应会话的 ask-return 待确认提示。 */
export function clearXAgentAskReturn(parentSessionId: string): void {
  useXAgentStore.getState().clearAskReturn(parentSessionId);
}

/** 供 chatStore 在会话切换/设置加载时水合尚待手动回传的 Ask 结果队列。 */
export function hydrateXAgentAskReturn(
  parentSessionId?: string | null,
  settings?: { xagent?: { defaultReturnMode?: string } | null } | null,
): void {
  if (!parentSessionId) return;
  void useXAgentStore.getState().hydrateAskReturn(parentSessionId, settings?.xagent?.defaultReturnMode === 'ask');
}

type XAgentWatchedSlice = {
  activeSessionId: string | null;
  settings: { xagent?: { defaultReturnMode?: string } | null } | null;
};

/** 绑定主进程 XAgent 任务集合变化与 ask 回归就绪推送，并监听会话切换/设置变更自动水合。 */
export function initXAgentSubscriptions(
  readState?: () => XAgentWatchedSlice,
  subscribeStore?: (listener: (state: XAgentWatchedSlice) => void) => () => void,
): () => void {
  activeUnsub?.();
  activeUnsub = undefined;
  if (typeof window === 'undefined' || !window.cyberslots) {
    return () => {};
  }
  const initial = readState?.();
  if (initial) hydrateXAgentAskReturn(initial.activeSessionId, initial.settings);
  let lastSid = initial?.activeSessionId ?? null;
  let lastMode = initial?.settings?.xagent?.defaultReturnMode;
  const unsubStore = subscribeStore?.((state) => {
    const sid = state.activeSessionId;
    const mode = state.settings?.xagent?.defaultReturnMode;
    if (sid !== lastSid || mode !== lastMode) {
      lastSid = sid;
      lastMode = mode;
      hydrateXAgentAskReturn(sid, state.settings);
    }
  });
  const api = window.cyberslots;
  const initGen = ++activeInitGen;
  const pushedDuringHydration = new Set<string>();
  const unsubAsk =
    typeof api.onXAgentAskReturnReady === 'function'
      ? api.onXAgentAskReturnReady((payload) => {
          if (!payload?.parentSessionId) return;
          useXAgentStore.getState().setAskReturn(payload.parentSessionId, payload.tasks ?? []);
        })
      : undefined;
  const unsubTasks =
    typeof api.onXAgentTasksChanged === 'function'
      ? api.onXAgentTasksChanged((payload) => {
          if (!payload?.parentSessionId) return;
          pushedDuringHydration.add(payload.parentSessionId);
          useXAgentStore.getState().syncTasks(payload.parentSessionId, payload.tasks ?? []);
        })
      : undefined;
  if (typeof api.xagentParentSignals === 'function') {
    void api
      .xagentParentSignals()
      .then((signals) => {
        if (initGen !== activeInitGen || !signals) return;
        useXAgentStore.setState((s) => {
          const merged: Record<string, XAgentParentSignal> = { ...signals };
          for (const sid of pushedDuringHydration) {
            const liveSig = s.parentSignals[sid];
            if (liveSig) merged[sid] = liveSig;
            else delete merged[sid];
          }
          return { parentSignals: merged };
        });
      })
      .catch(() => undefined);
  }
  const cleanup = (): void => {
    activeInitGen += 1;
    unsubStore?.();
    unsubAsk?.();
    unsubTasks?.();
    if (activeUnsub === cleanup) activeUnsub = undefined;
  };
  activeUnsub = cleanup;
  return cleanup;
}
