/**
 * xagentRemoteActions — 手机端 XAgent（跨引擎子代理）状态与 RPC 动作。
 *
 * 与桌面 `xagentStore.ts` 对称，承接 `xagent.tasksChanged` / `xagent.askReturnReady`
 * 推送以及 `xagent.tasks` / `xagent.dispatchReturn` / `xagent.cancel` /
 * `xagent.composerPresence` 远程调用；独立成模块以控制 `remoteStore.ts` 体积。
 */

import { create } from 'zustand';
import type { RemoteSyncEnvelopeMeta } from '@shared/remoteSync';
import type { XAgentParentSignal, XAgentTaskPublicView } from '@shared/xagent';
import { isXAgentTerminalStatus, summarizeXAgentParentSignal } from '@shared/xagentStateMachine';
import type { SessionDigest } from '../rpc/protocol';
import { readRpcSync } from '../rpc/client';
import { bumpRuntimePushGen, registerRuntimeSnapshotListener } from './remoteRuntimePush';
import { remoteSyncGate } from './syncRequestGate';

export interface XAgentRpcTransport {
  call<T>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
}

let transport: XAgentRpcTransport | null = null;
const inflightHydrations = new Map<string, Promise<void>>();
const legacySignalInflight = new Map<string, Promise<void>>();
const livePushSeq = new Map<string, number>();
const askMutationSeq = new Map<string, number>();
/** 每次 `reset()` 递增，防止旧在途 `xagent.tasks` 回包在解绑/重置后复活状态。 */
let storeResetGen = 0;
/** `session.digests` 全量快照对账代次与在途实时推送 pin 集（防 RPC-RPC / push-RPC 竞态）。 */
let activeDigestSyncSeq = 0;
let activeDigestSyncPinned: Set<string> | null = null;

function bumpLivePushSeq(parentSessionId: string): void {
  livePushSeq.set(parentSessionId, (livePushSeq.get(parentSessionId) ?? 0) + 1);
}

function bumpAskMutationSeq(parentSessionId: string): void {
  askMutationSeq.set(parentSessionId, (askMutationSeq.get(parentSessionId) ?? 0) + 1);
}

function applySyncedTasksState(parentSessionId: string, tasks: readonly XAgentTaskPublicView[]): void {
  const sig = summarizeXAgentParentSignal(tasks);
  useMobileXAgentStore.setState((s) => {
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
  if (!useMobileXAgentStore.getState().askReturn[parentSessionId]) return;
  const unreturned = filterPendingAskReturnTasks(tasks);
  if (unreturned.length === 0) {
    useMobileXAgentStore.getState().clearAskReturn(parentSessionId, true);
  } else {
    useMobileXAgentStore.setState((s) => ({ askReturn: { ...s.askReturn, [parentSessionId]: unreturned } }));
  }
}

function sameParentSignalsMap(
  a: Readonly<Record<string, XAgentParentSignal>>,
  b: Readonly<Record<string, XAgentParentSignal>>,
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    const sa = a[k];
    const sb = b[k];
    if (!sb || sa!.activeAt !== sb.activeAt || sa!.active !== sb.active) return false;
  }
  return true;
}

function trackInflight(
  map: Map<string, Promise<void>>,
  key: string,
  fn: () => Promise<void>,
): Promise<void> {
  const existing = map.get(key);
  if (existing) return existing;
  let settled = false;
  let job: Promise<void> | undefined = undefined;
  job = (async () => {
    try {
      await fn();
    } finally {
      settled = true;
      if (job && map.get(key) === job) {
        map.delete(key);
      }
    }
  })();
  if (!settled) map.set(key, job);
  return job;
}

function reconcileLegacyParentSignal(parentSessionId: string): void {
  if (!parentSessionId || !transport || legacySignalInflight.has(parentSessionId)) return;
  const gen = storeResetGen;
  const pushAtStart = livePushSeq.get(parentSessionId) ?? 0;
  const token = remoteSyncGate.beginPull('xagent', parentSessionId);
  void trackInflight(legacySignalInflight, parentSessionId, async () => {
    try {
      const req = transport?.call<{ tasks?: XAgentTaskPublicView[] }>('xagent.tasks', {
        sessionId: parentSessionId,
      });
      if (!req) {
        remoteSyncGate.abortPull(token);
        return;
      }
      const res = await req;
      const sync = readRpcSync(req);
      if (gen !== storeResetGen) {
        remoteSyncGate.abortPull(token);
        return;
      }
      if (sync) {
        if (!remoteSyncGate.acceptScalarPull(token, sync).accept) return;
      } else {
        const scalar = remoteSyncGate.acceptScalarPull(token, undefined);
        if (!scalar.accept || (livePushSeq.get(parentSessionId) ?? 0) !== pushAtStart) return;
      }
      if (!res || !Array.isArray(res.tasks)) return;
      applySyncedTasksState(parentSessionId, res.tasks);
    } catch {
      remoteSyncGate.abortPull(token);
      // 老桌面不支持或断线期：保持既有实时信号，等待下轮推送，不制造假 idle
    }
  });
}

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
  /** 服务端权威清空时的 runtimePushGen 快照（防回落陈旧 `runtimeAskCount` 引起横幅残留/复活；随新 runtime 推送或新拉取自动复位）。 */
  askCleared: Record<string, number>;
  dispatching: Record<string, boolean>;
  /** 宿主会话名下 XAgent 实时冒泡与后台活跃信号（来自 `xagent.tasksChanged`）。 */
  parentSignals: Record<string, XAgentParentSignal>;
  setAskReturn: (parentSessionId: string, tasks: XAgentTaskPublicView[]) => void;
  clearAskReturn: (parentSessionId: string, authoritative?: boolean) => void;
  clearAskCleared: (parentSessionId: string) => void;
  syncTasks: (parentSessionId: string, tasks: XAgentTaskPublicView[]) => void;
  hydrateAskReturn: (parentSessionId: string, askModeActive: boolean) => Promise<void>;
  dispatchReturn: (parentSessionId: string) => Promise<boolean>;
  cancelTask: (parentSessionId: string, taskId: string) => Promise<boolean>;
  reset: () => void;
}

export const useMobileXAgentStore = create<MobileXAgentState>((set, get) => ({
  askReturn: {},
  askCleared: {},
  dispatching: {},
  parentSignals: {},

  setAskReturn: (parentSessionId, tasks) => {
    bumpLivePushSeq(parentSessionId);
    bumpAskMutationSeq(parentSessionId);
    const pending = filterPendingAskReturnTasks(tasks);
    if (pending.length === 0) {
      get().clearAskReturn(parentSessionId, true);
      return;
    }
    set((s) => {
      if (!(parentSessionId in s.askCleared)) {
        return { askReturn: { ...s.askReturn, [parentSessionId]: pending } };
      }
      const nextCleared = { ...s.askCleared };
      delete nextCleared[parentSessionId];
      return { askReturn: { ...s.askReturn, [parentSessionId]: pending }, askCleared: nextCleared };
    });
  },

  clearAskReturn: (parentSessionId, authoritative = false) => {
    bumpAskMutationSeq(parentSessionId);
    const clearedGen = authoritative ? bumpRuntimePushGen(parentSessionId) : undefined;
    set((s) => {
      const hadAsk = parentSessionId in s.askReturn;
      const needCleared = clearedGen !== undefined && s.askCleared[parentSessionId] !== clearedGen;
      if (!hadAsk && !needCleared) return s;
      const nextAsk = hadAsk ? { ...s.askReturn } : s.askReturn;
      if (hadAsk) delete nextAsk[parentSessionId];
      const nextCleared = needCleared ? { ...s.askCleared, [parentSessionId]: clearedGen! } : s.askCleared;
      return { askReturn: nextAsk, askCleared: nextCleared };
    });
  },

  clearAskCleared: (parentSessionId) => {
    set((s) => {
      if (!(parentSessionId in s.askCleared)) return s;
      const nextCleared = { ...s.askCleared };
      delete nextCleared[parentSessionId];
      return { askCleared: nextCleared };
    });
  },

  syncTasks: (parentSessionId, tasks) => {
    if (activeDigestSyncPinned !== null) activeDigestSyncPinned.add(parentSessionId);
    bumpLivePushSeq(parentSessionId);
    applySyncedTasksState(parentSessionId, tasks);
  },

  hydrateAskReturn: async (parentSessionId, askModeActive) => {
    if (!parentSessionId) return;
    if (!askModeActive) {
      if (get().askReturn[parentSessionId]) get().clearAskReturn(parentSessionId);
      return;
    }
    if (!transport) return;
    const gen = storeResetGen;
    const startPushSeq = livePushSeq.get(parentSessionId) ?? 0;
    const startMutationSeq = askMutationSeq.get(parentSessionId) ?? 0;
    const token = remoteSyncGate.beginPull('xagent', parentSessionId);
    return trackInflight(inflightHydrations, parentSessionId, async () => {
      try {
        const req = transport?.call<{ tasks?: XAgentTaskPublicView[]; askPendingCount?: number }>('xagent.tasks', {
          sessionId: parentSessionId,
        });
        if (!req) {
          remoteSyncGate.abortPull(token);
          return;
        }
        const res = await req;
        const sync = readRpcSync(req);
        if (gen !== storeResetGen) {
          remoteSyncGate.abortPull(token);
          return;
        }
        if ((askMutationSeq.get(parentSessionId) ?? 0) !== startMutationSeq) {
          remoteSyncGate.abortPull(token);
          return;
        }
        if (sync) {
          if (!remoteSyncGate.acceptScalarPull(token, sync).accept) return;
        } else {
          const scalar = remoteSyncGate.acceptScalarPull(token, undefined);
          if (!scalar.accept || (livePushSeq.get(parentSessionId) ?? 0) !== startPushSeq) return;
        }
        const tasks = Array.isArray(res?.tasks) ? res.tasks : [];
        const authoritativeZero = typeof res?.askPendingCount === 'number' && res.askPendingCount <= 0;
        const unreturned = authoritativeZero ? [] : filterPendingAskReturnTasks(tasks);
        if (unreturned.length > 0) {
          set((s) => {
            if (!(parentSessionId in s.askCleared)) {
              return { askReturn: { ...s.askReturn, [parentSessionId]: unreturned } };
            }
            const nextCleared = { ...s.askCleared };
            delete nextCleared[parentSessionId];
            return { askReturn: { ...s.askReturn, [parentSessionId]: unreturned }, askCleared: nextCleared };
          });
        } else if (get().askReturn[parentSessionId]) {
          set((s) => {
            if (!(parentSessionId in s.askReturn)) return s;
            const next = { ...s.askReturn };
            delete next[parentSessionId];
            return { askReturn: next };
          });
        }
      } catch {
        remoteSyncGate.abortPull(token);
        // 旧桌面不支持或断线窗口静默跳过，等下轮重连/推送再对账
      }
    });
  },

  dispatchReturn: async (parentSessionId) => {
    if (!parentSessionId || get().dispatching[parentSessionId] || !transport) return false;
    const gen = storeResetGen;
    set((s) => ({ dispatching: { ...s.dispatching, [parentSessionId]: true } }));
    try {
      const res = await transport.call<{ dispatched?: boolean; count?: number; reason?: string }>(
        'xagent.dispatchReturn',
        { sessionId: parentSessionId },
        60_000,
      );
      if (gen !== storeResetGen) return false;
      if (res?.dispatched || res?.reason === 'no_pending') {
        bumpLivePushSeq(parentSessionId);
        get().clearAskReturn(parentSessionId, true);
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
    storeResetGen += 1;
    activeDigestSyncSeq += 1;
    activeDigestSyncPinned = null;
    inflightHydrations.clear();
    legacySignalInflight.clear();
    livePushSeq.clear();
    askMutationSeq.clear();
    set({ askReturn: {}, askCleared: {}, dispatching: {}, parentSignals: {} });
  },
}));

/** 开启一轮 `session.digests` 快照同步，返回单调代次并建立在途 live push pin 集。 */
export function beginMobileXAgentDigestSync(): number {
  const seq = ++activeDigestSyncSeq;
  activeDigestSyncPinned = new Set();
  return seq;
}

/** 结束/作废 `session.digests` 在途 pin 集（不传 seq 时同时递增代次作废旧在途响应）。 */
export function finishMobileXAgentDigestSync(seq?: number): void {
  if (seq === undefined) {
    activeDigestSyncSeq += 1;
    activeDigestSyncPinned = null;
    return;
  }
  if (seq === activeDigestSyncSeq) {
    activeDigestSyncPinned = null;
  }
}

/**
 * 合并服务端 `session.digests` 快照与在途实时信号：
 * - 丢弃过期代次（防 RPC-RPC 乱序覆盖）；
 * - 在途期间收到 `xagent.tasksChanged` 的父会话保留实时信号（防 push-RPC 乱序覆盖）；
 * - 优先依据原子字段 `engineBgActive` 判定引擎后台活跃态（仅旧桌面缺省时回退 prevD 推导）；
 * - 含精确 `xagentActive` 布尔值的新桌面快照权威收敛 `parentSignals`；
 * - 缺 `xagentActive` 的老桌面保留实时态，并对仍标记 `active` 者走 `xagent.tasks` 补拉；
 * - 快照外且未 pinned 的归档/删除父会话同时裁剪 `parentSignals` 与 `askReturn`。
 */
export function commitMobileXAgentDigestSnapshot(
  seq: number,
  list: readonly SessionDigest[],
  prevDigests: Readonly<Record<string, SessionDigest>> = {},
  extraPinned?: ReadonlySet<string>,
): Record<string, SessionDigest> | null {
  if (seq !== activeDigestSyncSeq) return null;
  const pinned = new Set<string>(activeDigestSyncPinned ?? []);
  if (extraPinned) {
    for (const k of extraPinned) pinned.add(k);
  }
  activeDigestSyncPinned = null;

  const state = useMobileXAgentStore.getState();
  const prevSignals = state.parentSignals;
  const nextDigests: Record<string, SessionDigest> = {};
  const digestIds = new Set<string>();

  for (const d of list) {
    if (!d || typeof d.id !== 'string' || !d.id) continue;
    digestIds.add(d.id);
    if (!pinned.has(d.id)) {
      nextDigests[d.id] = d;
      continue;
    }
    const liveSig = prevSignals[d.id];
    const liveActive = Boolean(liveSig?.active);
    const prevD = prevDigests[d.id];
    const patched: SessionDigest = { ...d };
    if (liveActive) {
      patched.xagentActive = true;
      patched.bgActive = true;
      if (liveSig && liveSig.activeAt > (patched.xagentAt ?? 0)) patched.xagentAt = liveSig.activeAt;
    } else {
      if (typeof patched.xagentActive === 'boolean') patched.xagentActive = false;
      if (liveSig && liveSig.activeAt > (patched.xagentAt ?? 0)) patched.xagentAt = liveSig.activeAt;
      const hasEngineBg =
        d.engineBgActive === true ||
        (d.engineBgActive === undefined && Boolean(prevD?.bgActive && prevD.xagentActive === false));
      if (hasEngineBg) {
        patched.bgActive = true;
      } else if (d.xagentActive === true && patched.bgActive) {
        delete patched.bgActive;
      }
    }
    nextDigests[d.id] = patched;
  }

  const legacyToRefresh: string[] = [];
  const nextSignals: Record<string, XAgentParentSignal> = {};
  for (const [sid, d] of Object.entries(nextDigests)) {
    if (pinned.has(sid)) {
      if (prevSignals[sid]) nextSignals[sid] = prevSignals[sid]!;
      continue;
    }
    if (typeof d.xagentActive === 'boolean') {
      const activeAt = d.xagentAt && d.xagentAt > 0 ? d.xagentAt : 0;
      if (d.xagentActive || activeAt > 0) {
        nextSignals[sid] = { activeAt, active: d.xagentActive };
      }
      continue;
    }
    const prevSig = prevSignals[sid];
    if (prevSig) {
      nextSignals[sid] = prevSig;
      if (prevSig.active) legacyToRefresh.push(sid);
    }
  }
  for (const sid of pinned) {
    if (!digestIds.has(sid) && prevSignals[sid]) {
      nextSignals[sid] = prevSignals[sid]!;
    }
  }

  const curAskReturn = state.askReturn;
  let nextAskReturn: Record<string, XAgentTaskPublicView[]> | undefined;
  for (const sid of Object.keys(curAskReturn)) {
    if (!digestIds.has(sid) && !pinned.has(sid)) {
      if (!nextAskReturn) nextAskReturn = { ...curAskReturn };
      delete nextAskReturn[sid];
    }
  }
  const curAskCleared = state.askCleared;
  let nextAskCleared: Record<string, number> | undefined;
  for (const sid of Object.keys(curAskCleared)) {
    if (!digestIds.has(sid) && !pinned.has(sid)) {
      if (!nextAskCleared) nextAskCleared = { ...curAskCleared };
      delete nextAskCleared[sid];
    }
  }

  const signalsUnchanged = sameParentSignalsMap(prevSignals, nextSignals);
  if (!signalsUnchanged || nextAskReturn || nextAskCleared) {
    useMobileXAgentStore.setState({
      ...(signalsUnchanged ? {} : { parentSignals: nextSignals }),
      ...(nextAskReturn ? { askReturn: nextAskReturn } : {}),
      ...(nextAskCleared ? { askCleared: nextAskCleared } : {}),
    });
  }

  for (const sid of legacyToRefresh) {
    reconcileLegacyParentSignal(sid);
  }
  return nextDigests;
}

/** 合并服务端摘要 `digests` 投影与实时推送 `parentSignals`，供移动端排序与徽标使用。 */
export function mergeMobileXAgentSignals(
  digests: Readonly<Record<string, Pick<SessionDigest, 'xagentAt' | 'bgActive' | 'engineBgActive' | 'xagentActive'>>>,
  liveSignals: Readonly<Record<string, XAgentParentSignal>>,
): Record<string, XAgentParentSignal> {
  const out: Record<string, XAgentParentSignal> = {};
  for (const [sid, d] of Object.entries(digests)) {
    const xagentAt = d?.xagentAt ?? 0;
    const active = typeof d?.xagentActive === 'boolean' ? d.xagentActive : Boolean(d?.bgActive);
    if (xagentAt > 0 || active) {
      out[sid] = { activeAt: xagentAt, active };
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

/** 清空指定会话的全部 XAgent 状态（待回传横幅与实时冒泡信号，归档/删除后立即收敛）。 */
export function clearMobileXAgentSession(sessionId: string): void {
  if (!sessionId) return;
  useMobileXAgentStore.setState((s) => {
    const hasAsk = sessionId in s.askReturn;
    const hasCleared = sessionId in s.askCleared;
    const hasSig = sessionId in s.parentSignals;
    if (!hasAsk && !hasCleared && !hasSig) return s;
    const askReturn = hasAsk ? { ...s.askReturn } : s.askReturn;
    const askCleared = hasCleared ? { ...s.askCleared } : s.askCleared;
    const parentSignals = hasSig ? { ...s.parentSignals } : s.parentSignals;
    if (hasAsk) delete askReturn[sessionId];
    if (hasCleared) delete askCleared[sessionId];
    if (hasSig) delete parentSignals[sessionId];
    return { askReturn, askCleared, parentSignals };
  });
}

/** 断线重连/解绑时清空手机端 XAgent 状态。 */
export function resetMobileXAgentStore(): void {
  useMobileXAgentStore.getState().reset();
}

/** 分发来自桌面中继的 `xagent.*` 推送事件；已消费返回 true。 */
export function handleXAgentRemoteEvent(
  method: string,
  params: Record<string, unknown>,
  sync?: RemoteSyncEnvelopeMeta,
): boolean {
  switch (method) {
    case 'xagent.tasksChanged': {
      const sid = typeof params.parentSessionId === 'string' ? params.parentSessionId : '';
      if (!sid) return true;
      const gate = remoteSyncGate.acceptPush('xagent', sid, sync);
      if (!gate.accept) return true;
      const tasks = Array.isArray(params.tasks) ? (params.tasks as XAgentTaskPublicView[]) : [];
      useMobileXAgentStore.getState().syncTasks(sid, tasks);
      return true;
    }
    case 'xagent.askReturnReady': {
      const sid = typeof params.parentSessionId === 'string' ? params.parentSessionId : '';
      if (!sid) return true;
      const gate = remoteSyncGate.acceptPush('xagent', sid, sync);
      if (!gate.accept) return true;
      const tasks = Array.isArray(params.tasks) ? (params.tasks as XAgentTaskPublicView[]) : [];
      useMobileXAgentStore.getState().setAskReturn(sid, tasks);
      return true;
    }
    default:
      return false;
  }
}

// 与页面是否挂载解耦：无论用户切回首页还是断线重连跨越 1→0→1，只要收到归零推送、
// 新的全量 session.runtime 推送，或清空之后发起的 session.getRuntime 拉取，即自动复位 askCleared。
registerRuntimeSnapshotListener((sessionId, view, meta) => {
  const clearedGen = useMobileXAgentStore.getState().askCleared[sessionId];
  if (clearedGen === undefined) return;
  if (meta.observedPushGen < clearedGen) return;
  const count = typeof view.xagentAskReturnCount === 'number' ? view.xagentAskReturnCount : 0;
  if (count <= 0) {
    useMobileXAgentStore.getState().clearAskCleared(sessionId);
    return;
  }
  if (!meta.fullSnapshot) return;
  if (meta.source === 'push') {
    useMobileXAgentStore.getState().clearAskCleared(sessionId);
    return;
  }
  if (
    meta.expectedPushGen !== undefined &&
    meta.expectedPushGen >= clearedGen &&
    meta.cursorAdvanced !== false
  ) {
    useMobileXAgentStore.getState().clearAskCleared(sessionId);
  }
});
