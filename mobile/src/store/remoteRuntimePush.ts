/**
 * remoteRuntimePush — 手机端 `session.runtime` 推送的顺序守卫与半帧归并。
 *
 * 按会话维护 monotonic `(producerEpoch, runtimeSeq)` 游标，丢弃重连/乱序迟到旧帧，
 * 并在 `partial === true` 时增量合并到上一帧视图上。
 */

import { advanceEnvelopeCursor, type EnvelopeCursor } from '@shared/envelopeSequence';

import type { SessionRuntimeView } from '../rpc/protocol';

const runtimeCursors = new Map<string, EnvelopeCursor>();

/** 在切换 host / 重置配对 / 取消配对时清空移动端运行时推送游标。 */
export function resetMobileRuntimeCursors(): void {
  runtimeCursors.clear();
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
  const view = payload.runtime as SessionRuntimeView;
  // `partial`（会话销毁时的 retry 清除帧）只是**半帧**：整帧替换会把该会话
  // 缓存的 models / usage 抹空，直到下次懒唤醒才有完整投影。半帧一律合并，
  // 完整投影仍整帧替换（保持既有的「缺键即清空」语义）。
  const merged = payload.partial === true ? { ...(prevView ?? ({} as SessionRuntimeView)), ...view } : view;
  return { sessionId: sid, merged, usage: view.usage };
}

/** 归并独立的 `usage.update` 推送帧到当前会话的运行时视图；无已有视图时返回 undefined。 */
export function foldMobileUsagePush(
  payload: Record<string, unknown>,
  prevView: SessionRuntimeView | undefined,
): { sessionId: string; merged: SessionRuntimeView } | undefined {
  if (!prevView) return undefined;
  const sid = String(payload.sessionId);
  const used = Number(payload.used ?? 0);
  const size = Number(payload.size ?? 0);
  return { sessionId: sid, merged: { ...prevView, usage: { used, size } } };
}
