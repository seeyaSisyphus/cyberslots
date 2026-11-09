// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { rlog } from '../log/logger';
import { applyEnvelope, useChatStore } from './chatStore';

const SID = 's-retry-queue';
const sendPromptTo = vi.fn();

function stubBridge(): void {
  const bridge = new Proxy({}, { get: () => vi.fn().mockResolvedValue(undefined) });
  (window as unknown as { cyberslots?: unknown }).cyberslots = bridge;
}

function seed(status: 'idle' | 'running' = 'idle'): void {
  useChatStore.setState({
    sessions: [{ id: SID, status, title: 't', engine: 'kimi' } as never],
    queues: { [SID]: [{ id: 'q1', text: '排队的问题', source: 'user' } as never] },
    ui: { [SID]: { messages: [], hydrated: true, modes: { planMode: false } } as never },
    turnRetry: {
      [SID]: { retryId: 'r1', turnId: 1, attempt: 1, maxAttempts: 3, phase: 'waiting', message: '503' },
    },
    sendPromptTo,
  });
}

function push(event: unknown): void {
  applyEnvelope(useChatStore.setState as never, useChatStore.getState as never, {
    sessionId: SID,
    event: event as never,
    ts: Date.now(),
  });
}

const queueLen = (): number => (useChatStore.getState().queues[SID] ?? []).length;

describe('自动重试恢复后的等待队列', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sendPromptTo.mockReset();
    vi.spyOn(rlog, 'info').mockImplementation(() => undefined);
    stubBridge();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('recovered 后空闲会话自动派发队首且仅一次', async () => {
    seed();
    push({ type: 'turn.retry.recovered', turnId: 1, retryId: 'r1', attempts: 1 });

    expect(useChatStore.getState().turnRetry[SID]).toBeUndefined();
    expect(queueLen()).toBe(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(sendPromptTo).toHaveBeenCalledTimes(1);
    expect(sendPromptTo).toHaveBeenCalledWith(SID, '排队的问题', undefined, undefined, undefined, undefined, 'user');

    await vi.advanceTimersByTimeAsync(1_000);
    expect(sendPromptTo).toHaveBeenCalledTimes(1);
  });

  it('recovered 时仍在运行则不抢发，回合收尾后再发', async () => {
    seed('running');
    push({ type: 'turn.retry.recovered', turnId: 1, retryId: 'r1', attempts: 1 });

    expect(queueLen()).toBe(1);
    expect(sendPromptTo).not.toHaveBeenCalled();

    push({ type: 'session.status', status: 'idle' });
    push({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    expect(queueLen()).toBe(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(sendPromptTo).toHaveBeenCalledTimes(1);
  });
});
