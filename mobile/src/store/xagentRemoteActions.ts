/**
 * xagentRemoteActions — 手机端 XAgent（跨引擎子代理）状态与 RPC 动作。
 *
 * 与桌面 `xagentStore.ts` 对称，承接 `xagent.tasksChanged` / `xagent.askReturnReady`
 * 推送以及 `xagent.tasks` / `xagent.dispatchReturn` / `xagent.cancel` /
 * `xagent.composerPresence` 远程调用；独立成模块以控制 `remoteStore.ts` 体积。
 */

import { create } from 'zustand';
import type { XAgentParentSignal, XAgentTaskPublicView } from '@shared/xagent';
import { isXAgentTerminalStatus, summarizeXAgentParentSignal } from '@shared/xagentStateMachine';
import type { SessionDigest } from '../rpc/protocol';

export interface XAgentRpcTransport {
  call<T>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
}

let transport: XAgentRpcTransport | null = null;
const inflightHydrations = new Map<string, Promise<void>>();

/** 由 `remoteStore.ts` 在初始化 RpcClient 后注入，避免循环模块求值。 */
export function registerXAgentRpcTransport(next: XAgentRpcTransport | null): void {
  transport = next;
}

export function filterPendingAskReturnTasks(tasks: readonly XAgentTaskPublicView[]): XAgentTaskPublicView[] {
  return tasks.filter(
    (t) => isXAgentTerminalStatus(t.status) && !t.returnedToParent && t.closeReason !== 'parent_closed',
  );
}

interface MobileXAgentState {
  /** parentSessionId -> Wait-Ask 模式下待用户手动确认回传的终态子任务列表 */
  askReturn: Record<string, XAgentTaskPublicView[]>;
  dispatching: Record<string, boolean>;
  /** 宿主会话名下 XAgent 实时冒泡与后台活跃信号（来自 `xagent.tasksChanged`）。 */
  parentSignals: Record<string, XAgentParentSignal>;
  setAskReturn: (parentSessionId: string, tasks: XAgentTaskPublicView[]) => void;
  clearAskReturn: (parentSessionId: string) => void;
  syncTasks: (parentSessionId: string, tasks: XAgentTaskPublicView[]) => void;
  hydrateAskReturn: (parentSessionId: string, askModeActive: boolean) => Promise<void>;
  dispatchReturn: (parentSessionId: string) => Promise<boolean>;
  cancelTask: (parentSessionId: string, taskId: string) => Promise<boolean>;
  reset: () => void;
}

export const useMobileXAgentStore = create<MobileXAgentState>((set, get) => ({
  askReturn: {},
  dispatching: {},
  parentSignals: {},

  setAskReturn: (parentSessionId, tasks) => {
    const pending = filterPendingAskReturnTasks(tasks);
    if (pending.length === 0) return;
    set((s) => ({ askReturn: { ...s.askReturn, [parentSessionId]: pending } }));
  },

  clearAskReturn: (parentSessionId) => {
    set((s) => {
      if (!(parentSessionId in s.askReturn)) return s;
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
    if (!get().askReturn[parentSessionId]) return;
    const unreturned = filterPendingAskReturnTasks(tasks);
    if (unreturned.length === 0) {
      get().clearAskReturn(parentSessionId);
    } else {
      set((s) => ({ askReturn: { ...s.askReturn, [parentSessionId]: unreturned } }));
    }
  },

  hydrateAskReturn: async (parentSessionId, askModeActive) => {
    if (!parentSessionId) return;
    if (!askModeActive) {
      if (get().askReturn[parentSessionId]) get().clearAskReturn(parentSessionId);
      return;
    }
    if (!transport) return;
    const existing = inflightHydrations.get(parentSessionId);
    if (existing) return existing;
    const job = (async () => {
      try {
        const res = await transport?.call<{ tasks?: XAgentTaskPublicView[] }>('xagent.tasks', {
          sessionId: parentSessionId,
        });
        const tasks = Array.isArray(res?.tasks) ? res.tasks : [];
        const unreturned = filterPendingAskReturnTasks(tasks);
        if (unreturned.length > 0) {
          set((s) => ({ askReturn: { ...s.askReturn, [parentSessionId]: unreturned } }));
        } else if (get().askReturn[parentSessionId]) {
          get().clearAskReturn(parentSessionId);
        }
      } catch {
        // 旧桌面不支持或断线窗口静默跳过，等下轮重连/推送再对账
      } finally {
        inflightHydrations.delete(parentSessionId);
      }
    })();
    inflightHydrations.set(parentSessionId, job);
    return job;
  },

  dispatchReturn: async (parentSessionId) => {
    if (!parentSessionId || get().dispatching[parentSessionId] || !transport) return false;
    set((s) => ({ dispatching: { ...s.dispatching, [parentSessionId]: true } }));
    try {
      const res = await transport.call<{ dispatched?: boolean; count?: number; reason?: string }>(
        'xagent.dispatchReturn',
        { sessionId: parentSessionId },
        60_000,
      );
      if (res?.dispatched || res?.reason === 'no_pending') {
        get().clearAskReturn(parentSessionId);
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      set((s) => {
        const next = { ...s.dispatching };
        delete next[parentSessionId];
        return { dispatching: next };
      });
    }
  },

  cancelTask: async (parentSessionId, taskId) => {
    if (!parentSessionId || !taskId || !transport) return false;
    const stripped = taskId.startsWith('xagent:') ? taskId.slice('xagent:'.length) : taskId;
    try {
      const res = await transport.call<{ cancelled?: boolean }>(
        'xagent.cancel',
        { sessionId: parentSessionId, taskId: stripped },
        30_000,
      );
      return Boolean(res?.cancelled);
    } catch {
      return false;
    }
  },

  reset: () => {
    inflightHydrations.clear();
    set({ askReturn: {}, dispatching: {}, parentSignals: {} });
  },
}));

/** 合并服务端摘要 `digests` 投影与实时推送 `parentSignals`，供移动端排序与徽标使用。 */
export function mergeMobileXAgentSignals(
  digests: Readonly<Record<string, Pick<SessionDigest, 'xagentAt' | 'bgActive'>>>,
  liveSignals: Readonly<Record<string, XAgentParentSignal>>,
): Record<string, XAgentParentSignal> {
  const out: Record<string, XAgentParentSignal> = {};
  for (const [sid, d] of Object.entries(digests)) {
    const xagentAt = d?.xagentAt ?? 0;
    const bgActive = Boolean(d?.bgActive);
    if (xagentAt > 0 || bgActive) {
      out[sid] = { activeAt: xagentAt, active: bgActive };
    }
  }
  for (const [sid, sig] of Object.entries(liveSignals)) {
    const prev = out[sid];
    if (!prev) {
      out[sid] = sig;
    } else {
      out[sid] = {
        activeAt: Math.max(prev.activeAt, sig.activeAt),
        active: Boolean(prev.active || sig.active),
      };
    }
  }
  return out;
}

/** 上报手机端输入框草稿在位状态（供主进程 ReturnScheduler 在 always 模式下延后自动回传）。 */
export function sendMobileComposerPresence(sessionId: string, active: boolean): void {
  if (!sessionId || !transport) return;
  void transport.call('xagent.composerPresence', { sessionId, active }).catch(() => undefined);
}

/** 清空指定会话待回传横幅（归档/删除等场景）。 */
export function clearMobileXAgentAskReturn(sessionId: string): void {
  useMobileXAgentStore.getState().clearAskReturn(sessionId);
}

/** 断线重连/解绑时清空手机端 XAgent 状态。 */
export function resetMobileXAgentStore(): void {
  useMobileXAgentStore.getState().reset();
}

/** 分发来自桌面中继的 `xagent.*` 推送事件；已消费返回 true。 */
export function handleXAgentRemoteEvent(method: string, params: Record<string, unknown>): boolean {
  switch (method) {
    case 'xagent.tasksChanged': {
      const sid = typeof params.parentSessionId === 'string' ? params.parentSessionId : '';
      const tasks = Array.isArray(params.tasks) ? (params.tasks as XAgentTaskPublicView[]) : [];
      if (sid) useMobileXAgentStore.getState().syncTasks(sid, tasks);
      return true;
    }
    case 'xagent.askReturnReady': {
      const sid = typeof params.parentSessionId === 'string' ? params.parentSessionId : '';
      const tasks = Array.isArray(params.tasks) ? (params.tasks as XAgentTaskPublicView[]) : [];
      if (sid) useMobileXAgentStore.getState().setAskReturn(sid, tasks);
      return true;
    }
    default:
      return false;
  }
}
