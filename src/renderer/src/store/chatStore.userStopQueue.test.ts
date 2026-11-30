// @vitest-environment jsdom
/**
 * 用户中止 → 排队消息不得被自动派发（回归）。
 *
 * 实测缺陷：用户在「有排队消息」时点中止，排队的那条仍被自动发了出去。
 * 主进程 `SessionQueueCoordinator` 的单点持久闩锁（`userStopLatch`）覆盖全部派发
 * 入口，并在 `stopReason === 'cancelled' || 'interrupted'`（即使未带 `userStopped`）
 * 时同样锁住，直到下一次 `turn.started` 或用户主动重发才解除。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';

import { OutboxIpcTestDouble } from '../../../../test/helpers/outboxIpcTestDouble';
import { applyEnvelope, resetQueueDispatchForTest, useChatStore } from './chatStore';
import { bindOutboxSnapshotListener } from './outboxBridge';

const SID = 's-stop';

let dbl: OutboxIpcTestDouble;

function seedQueue(): void {
  const item = { id: 'q1', text: '排队的问题' };
  dbl.seed(SID, [item]);
  useChatStore.setState({
    sessions: [{ id: SID, status: 'idle', title: 't', engine: 'claude' } as never],
    queues: dbl.snapshot(),
    ui: { [SID]: { messages: [], hydrated: true, modes: { planMode: false } } as never },
    turnRetry: {},
    dispatching: {},
  });
}

const push = (event: EngineEvent): void => {
  applyEnvelope(useChatStore.setState as never, useChatStore.getState as never, {
    sessionId: SID,
    event,
    ts: Date.now(),
  });
  dbl.applyEngineEvent(SID, event);
};

const queueLen = (): number => (useChatStore.getState().queues[SID] ?? []).length;

describe('用户中止后排队消息的派发闸门', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetQueueDispatchForTest();
    dbl = new OutboxIpcTestDouble({
      readSessionGate: (sessionId) => {
        const st = useChatStore.getState();
        const m = st.sessions.find((s) => s.id === sessionId);
        if (!m) return { exists: false };
        return {
          exists: true,
          status: m.status,
          archived: m.archived === true,
          isDispatching: !!st.dispatching[sessionId],
        };
      },
    });
    dbl.installOnWindow();
    bindOutboxSnapshotListener(useChatStore.setState);
    seedQueue();
  });

  afterEach(() => {
    dbl.dispose();
    resetQueueDispatchForTest();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('turn.ended 带 userStopped 盖章 → 本事件内不派发（既有语义）', async () => {
    push({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', userStopped: true });
    await vi.advanceTimersByTimeAsync(600);
    expect(dbl.promptMock).not.toHaveBeenCalled();
    expect(queueLen()).toBe(1);
  });

  it('★ 其后的 session.dispatching 结束不得补派发，并保持 userStopLatch 锁定', async () => {
    push({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', userStopped: true });
    push({ type: 'session.dispatching', active: false });
    await vi.advanceTimersByTimeAsync(600);
    expect(dbl.isUserStopped(SID)).toBe(true);
    expect(dbl.promptMock).not.toHaveBeenCalled();
    expect(queueLen()).toBe(1);
  });

  it('引擎按 interrupted 收尾（无 userStopped 盖章）同样扣留', async () => {
    push({ type: 'turn.ended', turnId: 1, stopReason: 'interrupted' });
    push({ type: 'session.dispatching', active: false });
    await vi.advanceTimersByTimeAsync(600);
    expect(dbl.isUserStopped(SID)).toBe(true);
    expect(dbl.promptMock).not.toHaveBeenCalled();
    expect(queueLen()).toBe(1);
  });

  it('★ 引擎自起 turn.started 不解锁闩锁；仅用户显式新输入解除闩锁后才恢复派发（P0-1）', async () => {
    push({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', userStopped: true });
    push({ type: 'session.dispatching', active: false });
    await vi.advanceTimersByTimeAsync(600);
    expect(queueLen()).toBe(1);

    // 引擎自起新回合（未带 userInitiated）不得解除 userStopLatch
    push({ type: 'turn.started', turnId: 2 });
    push({ type: 'session.status', status: 'idle' });
    push({ type: 'session.dispatching', active: false });
    await vi.advanceTimersByTimeAsync(600);
    expect(dbl.isUserStopped(SID)).toBe(true);
    expect(dbl.promptMock).not.toHaveBeenCalled();
    expect(queueLen()).toBe(1);

    // 用户显式重新提交新输入（宿主受理）→ 闩锁解除，随后回到 idle + dispatching 结束放行出队
    dbl.onUserPromptDispatched(SID);
    push({ type: 'turn.started', turnId: 3 });
    push({ type: 'session.status', status: 'idle' });
    push({ type: 'session.dispatching', active: false });
    await vi.advanceTimersByTimeAsync(600);
    expect(dbl.isUserStopped(SID)).toBe(false);
    expect(dbl.promptMock).toHaveBeenCalledTimes(1);
    expect(queueLen()).toBe(0);
  });

  it('未中止过的会话不受影响（无闩锁即正常派发）', async () => {
    push({ type: 'session.dispatching', active: false });
    await vi.advanceTimersByTimeAsync(600);
    expect(dbl.promptMock).toHaveBeenCalledTimes(1);
    expect(queueLen()).toBe(0);
  });
});
