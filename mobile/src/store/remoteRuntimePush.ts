/**
 * remoteRuntimePush — 手机端 `session.runtime` 推送的顺序守卫与半帧归并。
 *
 * 按会话维护 monotonic `(producerEpoch, runtimeSeq)` 游标，丢弃重连/乱序迟到旧帧，
 * 并在 `partial === true` 时增量合并到上一帧视图上。
 */

import { advanceEnvelopeCursor, type EnvelopeCursor } from '@shared/envelopeSequence';
import { mergeRemoteRuntimeView } from '@shared/remoteRuntimePatch';

import type { SessionRuntimeView } from '../rpc/protocol';

const runtimeCursors = new Map<string, EnvelopeCursor>();

/** 在切换 host / 重置配对 / 取消配对时清空移动端运行时推送游标。 */
export function resetMobileRuntimeCursors(): void {
  runtimeCursors.clear();
  runtimePushGen.clear();
}

const runtimePushGen = new Map<string, number>();
const usageOnlyViews = new WeakSet<SessionRuntimeView>();

export type RuntimeSnapshotListener = (
  sessionId: string,
  view: SessionRuntimeView,
  meta: {
    source: 'push' | 'pull';
    fullSnapshot: boolean;
    observedPushGen: number;
    expectedPushGen?: number;
    cursorAdvanced?: boolean;
  },
) => void;

const runtimeSnapshotListeners = new Set<RuntimeSnapshotListener>();

/** 订阅运行时视图落地通知（微任务延后至调用方写完 runtimeBySession 后执行，防跨 store 撕裂读）。 */
export function registerRuntimeSnapshotListener(listener: RuntimeSnapshotListener): () => void {
  runtimeSnapshotListeners.add(listener);
  return () => {
    runtimeSnapshotListeners.delete(listener);
  };
}

function notifyRuntimeSnapshotListeners(
  sessionId: string,
  view: SessionRuntimeView,
  meta: {
    source: 'push' | 'pull';
    fullSnapshot: boolean;
    observedPushGen: number;
    expectedPushGen?: number;
    cursorAdvanced?: boolean;
  },
): void {
  if (runtimeSnapshotListeners.size === 0) return;
  queueMicrotask(() => {
    for (const listener of runtimeSnapshotListeners) {
      try {
        listener(sessionId, view, meta);
      } catch {
        // 观测监听器异常不得阻断 runtime 写入
      }
    }
  });
}

export function bumpRuntimePushGen(sessionId: string): number {
  const next = (runtimePushGen.get(sessionId) ?? 0) + 1;
  runtimePushGen.set(sessionId, next);
  return next;
}

export function getRuntimePushGen(sessionId: string): number {
  return runtimePushGen.get(sessionId) ?? 0;
}

/** 把桌面下发的相对剩余冷却毫秒数 `remainingMs` 重锚为手机本地 `nextAt` 并清掉 `remainingMs`（避免重挂载重算）。 */
export function normalizeMobileRuntimeRetry(view: SessionRuntimeView): SessionRuntimeView {
  if (view.retry?.phase === 'waiting' && typeof view.retry.remainingMs === 'number') {
    const { remainingMs, ...restRetry } = view.retry;
    return {
      ...view,
      retry: {
        ...restRetry,
        nextAt: Date.now() + Math.max(0, remainingMs),
      },
    };
  }
  return view;
}

/** 校验 `session.runtime` 推送单调性并产出合并后的最新运行时视图；乱序/过期返回 undefined。 */
export function foldMobileRuntimePush(
  payload: Record<string, unknown>,
  prevView: SessionRuntimeView | undefined,
): { sessionId: string; merged: SessionRuntimeView; usage: SessionRuntimeView['usage'] } | undefined {
  const sid = String(payload.sessionId);
  const producerEpoch = typeof payload.producerEpoch === 'number' ? payload.producerEpoch : undefined;
  const runtimeSeq = typeof payload.runtimeSeq === 'number' ? payload.runtimeSeq : undefined;
  if (!advanceEnvelopeCursor(runtimeCursors, sid, producerEpoch, runtimeSeq)) return undefined;
  const observedPushGen = bumpRuntimePushGen(sid);
  const view = payload.runtime as SessionRuntimeView;
  // `partial`（会话销毁时的 retry 清除帧）只是**半帧**：整帧替换会把该会话
  // 缓存的 models / usage 抹空，直到下次懒唤醒才有完整投影。半帧一律合并，
  // 完整投影仍整帧替换（保持既有的「缺键即清空」语义）。
  const rawMerged = mergeRemoteRuntimeView(prevView, view, payload.partial === true);
  // 若桌面下发了相对剩余等待毫秒 `remainingMs`，以手机收到帧的本机时刻重锚 `nextAt`（契约 44）。
  const normalized = normalizeMobileRuntimeRetry(rawMerged);
  const merged: SessionRuntimeView =
    producerEpoch !== undefined && runtimeSeq !== undefined
      ? { ...normalized, producerEpoch, runtimeSeq }
      : normalized;
  notifyRuntimeSnapshotListeners(sid, merged, {
    source: 'push',
    fullSnapshot: payload.partial !== true,
    observedPushGen,
  });
  return { sessionId: sid, merged, usage: view.usage };
}

/**
 * Gate async `session.getRuntime` snapshots so a slower RPC response cannot overwrite
 * newer state already applied by live `session.runtime` / `usage.update` pushes.
 */
export function acceptRuntimeSnapshot(
  sessionId: string,
  view: SessionRuntimeView,
  opts?: { expectedPushGen?: number },
): boolean {
  if (typeof view.producerEpoch === 'number' && typeof view.runtimeSeq === 'number') {
    const cur = runtimeCursors.get(sessionId);
    if (cur) {
      if (view.producerEpoch < cur.producerEpoch) return false;
      if (view.producerEpoch === cur.producerEpoch && view.runtimeSeq < cur.seq) return false;
    }
    const cursorAdvanced =
      !cur ||
      view.producerEpoch > cur.producerEpoch ||
      (view.producerEpoch === cur.producerEpoch && view.runtimeSeq > cur.seq);
    if (cursorAdvanced) {
      runtimeCursors.set(sessionId, { producerEpoch: view.producerEpoch, seq: view.runtimeSeq });
    }
    notifyRuntimeSnapshotListeners(sessionId, view, {
      source: 'pull',
      fullSnapshot: !usageOnlyViews.has(view),
      observedPushGen: getRuntimePushGen(sessionId),
      expectedPushGen: opts?.expectedPushGen,
      cursorAdvanced,
    });
    return true;
  }
  if (opts?.expectedPushGen !== undefined && getRuntimePushGen(sessionId) !== opts.expectedPushGen) {
    return false;
  }
  notifyRuntimeSnapshotListeners(sessionId, view, {
    source: 'pull',
    fullSnapshot: !usageOnlyViews.has(view),
    observedPushGen: getRuntimePushGen(sessionId),
    expectedPushGen: opts?.expectedPushGen,
  });
  return true;
}

/** 归并独立的 `usage.update` 推送帧到当前会话的运行时视图；无已有视图时返回 undefined。 */
export function foldMobileUsagePush(
  payload: Record<string, unknown>,
  prevView: SessionRuntimeView | undefined,
): { sessionId: string; merged: SessionRuntimeView } | undefined {
  if (!prevView) return undefined;
  const sid = String(payload.sessionId);
  const producerEpoch = typeof payload.producerEpoch === 'number' ? payload.producerEpoch : undefined;
  const runtimeSeq = typeof payload.runtimeSeq === 'number' ? payload.runtimeSeq : undefined;
  if (!advanceEnvelopeCursor(runtimeCursors, sid, producerEpoch, runtimeSeq)) return undefined;
  bumpRuntimePushGen(sid);
  const used = Number(payload.used ?? 0);
  const size = Number(payload.size ?? 0);
  const merged: SessionRuntimeView = {
    ...prevView,
    usage: { used, size },
    ...(producerEpoch !== undefined && runtimeSeq !== undefined ? { producerEpoch, runtimeSeq } : {}),
  };
  usageOnlyViews.add(merged);
  return { sessionId: sid, merged };
}

/** undo 回退时清除单会话的 Swarm 投影，避免旧成员/消息板状态残留。 */
export function clearRuntimeSwarmOnUndo(
  runtimeBySession: Record<string, SessionRuntimeView>,
  sid: string,
): Record<string, SessionRuntimeView> | undefined {
  const rt = runtimeBySession[sid];
  if (!rt) return undefined;
  return {
    ...runtimeBySession,
    [sid]: { ...rt, swarmSnapshot: undefined, swarmRunning: 0 },
  };
}

/** 判断单会话 Swarm 是否处于未初始化/清空态且仍留有隐藏签名，用于自动复位 dismiss。 */
export function shouldClearSwarmDismiss(
  view: SessionRuntimeView,
  dismissed: Record<string, string | undefined>,
  sid: string,
): boolean {
  return (!view.swarmSnapshot || view.swarmSnapshot.status === 'not-initialized') && sid in dismissed;
}
