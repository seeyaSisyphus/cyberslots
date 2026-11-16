import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { EngineEvent } from '@shared/types';
import { isNoOpTurnEnd, settleEngineTurn, type TurnSettleResult } from './turnSettle';

function createHarness(opts?: {
  blockingStatus?: () => string | null | undefined;
  pendingRecovery?: () => Promise<'resumed' | 'cancelled' | 'failed'> | undefined;
  settleMs?: number;
  verifyMs?: number;
  busyMaxWaitMs?: number;
  bgDrainMaxWaitMs?: number;
}) {
  let listener: ((event: EngineEvent) => void) | undefined;
  const settled: TurnSettleResult[] = [];
  const off = settleEngineTurn({
    sessionId: 's-1',
    subscribe: (_sid, fn) => {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
    automatedPromptBlockingStatus: () => opts?.blockingStatus?.() ?? null,
    pendingAccountRecovery: opts?.pendingRecovery,
    settleMs: opts?.settleMs ?? 100,
    verifyMs: opts?.verifyMs ?? 500,
    busyMaxWaitMs: opts?.busyMaxWaitMs ?? 350,
    bgDrainMaxWaitMs: opts?.bgDrainMaxWaitMs ?? 400,
    logScope: 'xagent',
    onSettled: (res) => settled.push(res),
  });
  return {
    emit: (e: EngineEvent) => listener?.(e),
    settled,
    off,
  };
}

describe('turnSettle', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('folds multi-turn usage/resolvedModel and settles after quiet window, cancelling pending timer on turn.started', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.emit({
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 10, contextUsed: 500 },
      resolvedModel: 'm-1',
      durationMs: 1200,
    });
    await vi.advanceTimersByTimeAsync(60);
    expect(h.settled).toHaveLength(0);

    h.emit({ type: 'turn.started', turnId: 2 });
    await vi.advanceTimersByTimeAsync(120);
    expect(h.settled).toHaveLength(0);

    h.emit({
      type: 'turn.ended',
      turnId: 2,
      stopReason: 'end_turn',
      usage: { inputTokens: 200, outputTokens: 30, contextUsed: 900, approx: true },
      resolvedModel: 'm-2',
      durationMs: 1500,
    });
    await vi.advanceTimersByTimeAsync(110);
    expect(h.settled).toEqual([
      {
        stopReason: 'end_turn',
        usage: { inputTokens: 300, outputTokens: 50, cachedInputTokens: 10, approx: true },
        quotaExhausted: undefined,
        contextUsed: 900,
        resolvedModel: 'm-2',
      },
    ]);
    h.off();
  });

  it('extends quiet window for no-op replay turn.ended frames', async () => {
    vi.useFakeTimers();
    const h = createHarness({ settleMs: 100, verifyMs: 500 });
    expect(isNoOpTurnEnd(undefined, 25)).toBe(true);
    expect(isNoOpTurnEnd(undefined, undefined)).toBe(false);

    h.emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 25 });
    await vi.advanceTimersByTimeAsync(200);
    expect(h.settled).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(350);
    expect(h.settled).toHaveLength(1);
    h.off();
  });

  it('defers settlement while automatedPromptBlockingStatus is busy and settles at busyMaxWaitMs cap', async () => {
    vi.useFakeTimers();
    let busy = true;
    const h = createHarness({ blockingStatus: () => (busy ? 'awaiting' : null), settleMs: 100, busyMaxWaitMs: 350 });
    h.emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 1200 });
    await vi.advanceTimersByTimeAsync(250);
    expect(h.settled).toHaveLength(0);

    // Once cap is exceeded, forces settle even if still busy
    await vi.advanceTimersByTimeAsync(300);
    expect(h.settled).toHaveLength(1);
    busy = false;
    h.off();
  });

  it('withholds settlement while backgroundPending=true and settles after background drain or timeout', async () => {
    vi.useFakeTimers();
    const h = createHarness({ settleMs: 100, bgDrainMaxWaitMs: 400 });
    h.emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: true, durationMs: 1200 });
    await vi.advanceTimersByTimeAsync(300);
    expect(h.settled).toHaveLength(0);

    // Trigger background drain fallback timeout -> schedules quiet settle
    await vi.advanceTimersByTimeAsync(250);
    expect(h.settled).toHaveLength(1);
    h.off();
  });

  it('settles immediately on destroyed session and waits on pendingAccountRecovery before erroring', async () => {
    vi.useFakeTimers();
    let resolveRecovery!: (v: 'resumed' | 'cancelled' | 'failed') => void;
    const pending = new Promise<'resumed' | 'cancelled' | 'failed'>((r) => {
      resolveRecovery = r;
    });
    const h = createHarness({ pendingRecovery: () => pending });
    h.emit({ type: 'turn.ended', turnId: 1, stopReason: 'error', quotaExhausted: true });
    await Promise.resolve();
    expect(h.settled).toHaveLength(0);

    resolveRecovery('resumed');
    await Promise.resolve();
    await Promise.resolve();
    expect(h.settled).toHaveLength(0);

    h.emit({ type: 'session.status', status: 'closed', detail: 'destroyed' });
    expect(h.settled).toHaveLength(1);
    expect(h.settled[0]?.stopReason).toBe('cancelled');
    h.off();
  });

  it('ignores foreign command turn.started and turn.ended when expectedCommandId is provided', async () => {
    vi.useFakeTimers();
    let listener: ((event: EngineEvent) => void) | undefined;
    const settled: TurnSettleResult[] = [];
    const owners = new Map<number, string>([
      [1, 'cmd-other'],
      [2, 'cmd-race'],
    ]);
    const off = settleEngineTurn({
      sessionId: 's-1',
      subscribe: (_sid, fn) => {
        listener = fn;
        return () => {
          listener = undefined;
        };
      },
      automatedPromptBlockingStatus: () => null,
      expectedCommandId: 'cmd-race',
      commandIdForTurn: (turnId) => owners.get(turnId),
      settleMs: 100,
      onSettled: (res) => settled.push(res),
    });

    // Foreign command's turn completes -> ignored cleanly.
    listener?.({ type: 'turn.started', turnId: 1 });
    listener?.({
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      usage: { inputTokens: 999, outputTokens: 999 },
      durationMs: 1200,
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(settled).toHaveLength(0);

    // Expected command's turn completes -> settles with only its own usage.
    listener?.({ type: 'turn.started', turnId: 2 });
    listener?.({
      type: 'turn.ended',
      turnId: 2,
      stopReason: 'end_turn',
      usage: { inputTokens: 40, outputTokens: 10 },
      durationMs: 1200,
    });
    await vi.advanceTimersByTimeAsync(150);
    expect(settled).toHaveLength(1);
    expect(settled[0]?.usage).toEqual({ inputTokens: 40, outputTokens: 10, cachedInputTokens: 0 });
    off();
  });

  it('folds apiCalls, apiCallsEstimated, and byModel across multiple internal turns without losing single-turn compatibility', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    // Turn 1: explicit apiCalls + multi-model breakdown
    h.emit({
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      resolvedModel: 'kimi/k3.1-pro',
      usage: {
        inputTokens: 1000,
        outputTokens: 200,
        cachedInputTokens: 500,
        apiCalls: 4,
        byModel: [
          { model: 'kimi/k3.1-pro', inputTokens: 800, outputTokens: 150, cachedInputTokens: 500, calls: 3 },
          { model: 'kimi/k3.1-pro-highspeed', inputTokens: 200, outputTokens: 50, calls: 1 },
        ],
      },
    });
    h.emit({ type: 'turn.started', turnId: 2 });
    // Turn 2: plain usage without byModel / apiCalls -> folds into pending/resolvedModel segment and +1 call
    h.emit({
      type: 'turn.ended',
      turnId: 2,
      stopReason: 'end_turn',
      resolvedModel: 'kimi/k3.1-pro-highspeed',
      usage: {
        inputTokens: 300,
        outputTokens: 40,
        cachedInputTokens: 100,
        apiCalls: 2,
        apiCallsEstimated: true,
      },
    });
    await vi.advanceTimersByTimeAsync(120);
    expect(h.settled).toEqual([
      {
        stopReason: 'end_turn',
        usage: {
          inputTokens: 1300,
          outputTokens: 240,
          cachedInputTokens: 600,
          apiCalls: 6,
          apiCallsEstimated: true,
          byModel: [
            { model: 'kimi/k3.1-pro', inputTokens: 800, outputTokens: 150, cachedInputTokens: 500, calls: 3 },
            { model: 'kimi/k3.1-pro-highspeed', inputTokens: 500, outputTokens: 90, cachedInputTokens: 100, calls: 3 },
          ],
        },
        quotaExhausted: undefined,
        contextUsed: undefined,
        resolvedModel: 'kimi/k3.1-pro-highspeed',
      },
    ]);
    h.off();
  });

  it('backfills earlier non-byModel turn into byModel once a later turn emits byModel', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.emit({
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      resolvedModel: 'kimi/k3.1-pro',
      usage: { inputTokens: 500, outputTokens: 50 },
    });
    h.emit({ type: 'turn.started', turnId: 2 });
    h.emit({
      type: 'turn.ended',
      turnId: 2,
      stopReason: 'end_turn',
      resolvedModel: 'kimi/k3.1-pro-highspeed',
      usage: {
        inputTokens: 200,
        outputTokens: 30,
        apiCalls: 2,
        byModel: [{ model: 'kimi/k3.1-pro-highspeed', inputTokens: 200, outputTokens: 30, calls: 2 }],
      },
    });
    await vi.advanceTimersByTimeAsync(120);
    expect(h.settled).toHaveLength(1);
    expect(h.settled[0]?.usage.apiCalls).toBe(3);
    expect(h.settled[0]?.usage.apiCallsEstimated).toBe(true);
    expect(h.settled[0]?.usage.byModel).toEqual([
      { model: 'kimi/k3.1-pro', inputTokens: 500, outputTokens: 50, calls: 1 },
      { model: 'kimi/k3.1-pro-highspeed', inputTokens: 200, outputTokens: 30, calls: 2 },
    ]);
    h.off();
  });

  it('drops byModel when an earlier model-less turn prevents exact sum equality (Contract 213)', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.emit({
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      usage: { inputTokens: 400, outputTokens: 20 },
    });
    h.emit({ type: 'turn.started', turnId: 2 });
    h.emit({
      type: 'turn.ended',
      turnId: 2,
      stopReason: 'end_turn',
      resolvedModel: 'kimi/k3.1-pro',
      usage: {
        inputTokens: 200,
        outputTokens: 30,
        byModel: [{ model: 'kimi/k3.1-pro', inputTokens: 200, outputTokens: 30 }],
      },
    });
    await vi.advanceTimersByTimeAsync(120);
    expect(h.settled).toHaveLength(1);
    expect(h.settled[0]?.usage.inputTokens).toBe(600);
    expect(h.settled[0]?.usage.outputTokens).toBe(50);
    expect(h.settled[0]?.usage.byModel).toBeUndefined();
    h.off();
  });
});
