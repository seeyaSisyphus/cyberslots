// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';

import { OutboxIpcTestDouble } from '../../../../test/helpers/outboxIpcTestDouble';
import { applyEnvelope, resetQueueDispatchForTest, useChatStore } from './chatStore';
import { bindOutboxSnapshotListener } from './outboxBridge';

const SID = 's-retry-queue';
const sendPromptTo = vi.fn();

let dbl: OutboxIpcTestDouble;

function seed(status: 'idle' | 'running' = 'idle', queueCount = 1): void {
  const items = Array.from({ length: queueCount }, (_, i) => ({
    id: `q${i + 1}`,
    text: i === 0 ? '排队的问题' : `排队的问题${i + 1}`,
  }));
  dbl.seed(SID, items);
  useChatStore.setState({
    sessions: [{ id: SID, status, title: 't', engine: 'kimi' } as never],
    queues: dbl.snapshot(),
    ui: { [SID]: { messages: [], hydrated: true, modes: { planMode: false } } as never },
    turnRetry: {
      [SID]: { retryId: 'r1', turnId: 1, attempt: 1, maxAttempts: 3, phase: 'waiting', message: '503' },
    },
    sendPromptTo,
  });
}

function push(event: EngineEvent): void {
  applyEnvelope(useChatStore.setState as never, useChatStore.getState as never, {
    sessionId: SID,
    event,
    ts: Date.now(),
  });
  dbl.applyEngineEvent(SID, event);
}

const queueLen = (): number => (useChatStore.getState().queues[SID] ?? []).length;

describe('自动重试恢复后的等待队列', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetQueueDispatchForTest();
    sendPromptTo.mockReset();
    dbl = new OutboxIpcTestDouble({
      readSessionGate: (sessionId) => {
        const st = useChatStore.getState();
        const m = st.sessions.find((s) => s.id === sessionId);
        if (!m) return { exists: false };
        return {
          exists: true,
          status: m.status,
          archived: m.archived === true,
          hasActiveTurnRetry: !!st.turnRetry[sessionId],
          activeRetryId: st.turnRetry[sessionId]?.retryId,
        };
      },
    });
    dbl.installOnWindow();
    bindOutboxSnapshotListener(useChatStore.setState);
  });

  afterEach(() => {
    dbl.dispose();
    resetQueueDispatchForTest();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('recovered 后空闲会话自动派发队首且仅一次', async () => {
    seed();
    push({ type: 'turn.retry.recovered', turnId: 1, retryId: 'r1', attempts: 1 });

    expect(useChatStore.getState().turnRetry[SID]).toBeUndefined();
    await vi.advanceTimersByTimeAsync(500);
    expect(dbl.promptMock).toHaveBeenCalledTimes(1);
    expect(dbl.promptMock.mock.calls[0]![1]).toBe('排队的问题');
    expect(dbl.promptMock.mock.calls[0]![5]).toBe('user');
    expect(queueLen()).toBe(0);
    expect(sendPromptTo).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(dbl.promptMock).toHaveBeenCalledTimes(1);
  });

  it('recovered 时仍在运行则不抢发，回合收尾后再发', async () => {
    seed('running');
    push({ type: 'turn.retry.recovered', turnId: 1, retryId: 'r1', attempts: 1 });

    expect(queueLen()).toBe(1);
    expect(dbl.promptMock).not.toHaveBeenCalled();

    push({ type: 'session.status', status: 'idle' });
    push({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    await vi.advanceTimersByTimeAsync(500);
    expect(dbl.promptMock).toHaveBeenCalledTimes(1);
    expect(queueLen()).toBe(0);
  });

  it('同一次收尾连来两条 recovered 只发一条：出队到发送的窗口内不得再摘队列', async () => {
    seed('idle', 2);
    // 主进程一次回合收尾可能补发多条重试结算（陈旧链），不得逐条再摘一条排队消息。
    push({ type: 'turn.retry.recovered', turnId: 1, retryId: 'r1', attempts: 1 });
    push({ type: 'turn.retry.recovered', turnId: 1, retryId: 'r1', attempts: 1 });

    await vi.advanceTimersByTimeAsync(600);
    expect(dbl.promptMock).toHaveBeenCalledTimes(1);
    expect(queueLen()).toBe(1);
  });

  it('回合中止（turn.retry.cancelled）清后同样续发队首', async () => {
    seed();
    push({ type: 'turn.retry.cancelled', turnId: 1, retryId: 'r1' });

    expect(useChatStore.getState().turnRetry[SID]).toBeUndefined();
    await vi.advanceTimersByTimeAsync(500);
    expect(dbl.promptMock).toHaveBeenCalledTimes(1);
    expect(dbl.promptMock.mock.calls[0]![1]).toBe('排队的问题');
    expect(dbl.promptMock.mock.calls[0]![5]).toBe('user');
    expect(queueLen()).toBe(0);
  });

  it('陈旧链的 recovered（retryId 不匹配）不得清掉更新中的条目、也不派发', async () => {
    seed();
    push({ type: 'turn.retry.recovered', turnId: 1, retryId: 'r0', attempts: 1 });

    expect(useChatStore.getState().turnRetry[SID]?.retryId).toBe('r1');
    expect(queueLen()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(dbl.promptMock).not.toHaveBeenCalled();
  });
});
