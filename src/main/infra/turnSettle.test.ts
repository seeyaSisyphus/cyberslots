import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { EngineEvent } from '@shared/types';
import { isNoOpTurnEnd, settleEngineTurn, type TurnSettleResult } from './turnSettle';

function createHarness(opts?: {
  blockingStatus?: () => string | null | undefined;
  isBackgroundActive?: () => boolean;
  pendingRecovery?: () => Promise<'resumed' | 'cancelled' | 'failed'> | undefined;
  onMarkBgDrain?: (sessionId: string, onTimeout: () => void, onCancel?: () => void) => void;
  onUnmarkBgDrain?: (sessionId: string) => boolean;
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
    isBackgroundActive: opts?.isBackgroundActive,
    pendingAccountRecovery: opts?.pendingRecovery,
    onMarkBgDrain: opts?.onMarkBgDrain,
    onUnmarkBgDrain: opts?.onUnmarkBgDrain,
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
        usage: {
          inputTokens: 300,
          outputTokens: 50,
          cachedInputTokens: 10,
          approx: true,
          untimedOutputTokens: 50,
        },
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

  it('defers settlement while automatedPromptBlockingStatus is awaiting and settles as interrupted at busyMaxWaitMs cap', async () => {
    vi.useFakeTimers();
    let busy = true;
    const h = createHarness({ blockingStatus: () => (busy ? 'awaiting' : null), settleMs: 100, busyMaxWaitMs: 350 });
    h.emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 1200 });
    await vi.advanceTimersByTimeAsync(250);
    expect(h.settled).toHaveLength(0);

    // Once awaiting cap is exceeded, settles as interrupted (never falsely advances as end_turn)
    await vi.advanceTimersByTimeAsync(300);
    expect(h.settled).toHaveLength(1);
    expect(h.settled[0]?.stopReason).toBe('interrupted');
    busy = false;
    h.off();
  });

  it('never force-settles an actively running/starting session at busyMaxWaitMs cap, settling normally after it finishes', async () => {
    vi.useFakeTimers();
    let status: string | null = 'running';
    const h = createHarness({ blockingStatus: () => status, settleMs: 100, busyMaxWaitMs: 350 });
    h.emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 1200 });
    // Even far past busyMaxWaitMs (e.g. 3x), running turn is never falsely settled
    await vi.advanceTimersByTimeAsync(1100);
    expect(h.settled).toHaveLength(0);

    // Once engine finishes and becomes unblocked, quiet poll settles cleanly with end_turn
    status = null;
    await vi.advanceTimersByTimeAsync(150);
    expect(h.settled).toHaveLength(1);
    expect(h.settled[0]?.stopReason).toBe('end_turn');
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

  it('clears armed bgDrain timer when continuation turn.started arrives so long continuation turns do not falsely settle', async () => {
    vi.useFakeTimers();
    const h = createHarness({ settleMs: 100, bgDrainMaxWaitMs: 400 });
    h.emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: true, durationMs: 1200 });
    await vi.advanceTimersByTimeAsync(100);
    // Continuation turn starts before bgDrain timeout
    h.emit({ type: 'turn.started', turnId: 2 });
    // Advance well beyond original bgDrainMaxWaitMs — turn is still in flight, must NOT settle!
    await vi.advanceTimersByTimeAsync(800);
    expect(h.settled).toHaveLength(0);

    // Continuation turn ends cleanly -> settles once
    h.emit({
      type: 'turn.ended',
      turnId: 2,
      stopReason: 'end_turn',
      usage: { inputTokens: 50, outputTokens: 10 },
      durationMs: 1200,
    });
    await vi.advanceTimersByTimeAsync(150);
    expect(h.settled).toHaveLength(1);
    expect(h.settled[0]?.stopReason).toBe('end_turn');
    h.off();
  });

  it('invokes external onUnmarkBgDrain on turn.started and skips bgDrain timeout settle if session is running', async () => {
    vi.useFakeTimers();
    let capturedTimeout: (() => void) | undefined;
    let unmarkCalls = 0;
    let blocking: string | null = null;
    const h = createHarness({
      blockingStatus: () => blocking,
      settleMs: 100,
      bgDrainMaxWaitMs: 400,
      onMarkBgDrain: (_sid, cb) => {
        capturedTimeout = cb;
      },
      onUnmarkBgDrain: () => {
        unmarkCalls += 1;
        return true;
      },
    });
    h.emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: true, durationMs: 1200 });
    expect(capturedTimeout).toBeTypeOf('function');

    // Non-foreign turn.started clears external bgDrain ledger immediately
    h.emit({ type: 'turn.started', turnId: 2 });
    expect(unmarkCalls).toBe(1);

    // Even if an external timeout callback fires while blocking==='running', it does not start settleAfter
    blocking = 'running';
    capturedTimeout?.();
    blocking = null;
    await vi.advanceTimersByTimeAsync(300);
    expect(h.settled).toHaveLength(0);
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
    expect(settled[0]?.usage).toEqual({
      inputTokens: 40,
      outputTokens: 10,
      cachedInputTokens: 0,
      untimedOutputTokens: 10,
    });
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
          untimedOutputTokens: 240,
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

  it('preserves residual byModel when earlier or same-turn main-agent tokens lack resolvedModel (Contract 216)', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    // 场景 1（Kimi / Codex / OpenCode / DSH 典型路径）：首回合主代理纯开销无 resolvedModel，
    // 续跑回合带子代理 byModel 且主代理自身用量留在残差（ΣbyModel < 总量）。
    h.emit({
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      backgroundPending: true,
      usage: { inputTokens: 400, outputTokens: 20, cachedInputTokens: 100, apiCalls: 2 },
    });
    h.emit({ type: 'turn.started', turnId: 2 });
    h.emit({
      type: 'turn.ended',
      turnId: 2,
      stopReason: 'end_turn',
      usage: {
        inputTokens: 1_000,
        outputTokens: 80,
        cachedInputTokens: 700,
        apiCalls: 10,
        byModel: [{ model: 'deepseek-flash', inputTokens: 800, outputTokens: 60, cachedInputTokens: 600, calls: 8 }],
      },
    });
    await vi.advanceTimersByTimeAsync(120);
    expect(h.settled).toHaveLength(1);
    expect(h.settled[0]?.usage).toEqual({
      inputTokens: 1_400,
      outputTokens: 100,
      cachedInputTokens: 800,
      untimedOutputTokens: 100,
      apiCalls: 12,
      byModel: [{ model: 'deepseek-flash', inputTokens: 800, outputTokens: 60, cachedInputTokens: 600, calls: 8 }],
    });
    h.off();
  });

  it('materializes turn-local residual into turn resolvedModel so later model switch does not misattribute it', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.emit({
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      resolvedModel: 'kimi/k3.1-pro',
      usage: {
        inputTokens: 1_000,
        outputTokens: 100,
        cachedInputTokens: 700,
        apiCalls: 6,
        byModel: [{ model: 'deepseek-flash', inputTokens: 800, outputTokens: 80, cachedInputTokens: 600, calls: 4 }],
      },
    });
    h.emit({ type: 'turn.started', turnId: 2 });
    h.emit({
      type: 'turn.ended',
      turnId: 2,
      stopReason: 'end_turn',
      resolvedModel: 'kimi/k3.1-pro-highspeed',
      usage: { inputTokens: 300, outputTokens: 30, cachedInputTokens: 100, apiCalls: 2 },
    });
    await vi.advanceTimersByTimeAsync(120);
    expect(h.settled).toHaveLength(1);
    expect(h.settled[0]?.usage.byModel).toEqual([
      { model: 'deepseek-flash', inputTokens: 800, outputTokens: 80, cachedInputTokens: 600, calls: 4 },
      { model: 'kimi/k3.1-pro', inputTokens: 200, outputTokens: 20, cachedInputTokens: 100, calls: 2 },
      { model: 'kimi/k3.1-pro-highspeed', inputTokens: 300, outputTokens: 30, cachedInputTokens: 100, calls: 2 },
    ]);
    h.off();
  });

  it('drops byModel when segment totals overflow turn usage (ΣbyModel > total)', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.emit({
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        byModel: [{ model: 'deepseek-flash', inputTokens: 150, outputTokens: 20 }],
      },
    });
    h.emit({ type: 'turn.started', turnId: 2 });
    h.emit({
      type: 'turn.ended',
      turnId: 2,
      stopReason: 'end_turn',
      usage: { inputTokens: 200, outputTokens: 30 },
    });
    await vi.advanceTimersByTimeAsync(120);
    expect(h.settled).toHaveLength(1);
    expect(h.settled[0]?.usage.inputTokens).toBe(300);
    expect(h.settled[0]?.usage.outputTokens).toBe(50);
    expect(h.settled[0]?.usage.byModel).toBeUndefined();
    h.off();
  });

  it('settles via settleAfter when active bgDrain timeout fires without intervening turn.started (even if blocking was temporarily running)', async () => {
    vi.useFakeTimers();
    let capturedTimeout: (() => void) | undefined;
    let blocking: string | null = 'running';
    const h = createHarness({
      blockingStatus: () => blocking,
      settleMs: 100,
      bgDrainMaxWaitMs: 400,
      onMarkBgDrain: (_sid, cb) => {
        capturedTimeout = cb;
      },
      onUnmarkBgDrain: () => true,
    });
    h.emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: true, durationMs: 1200 });
    // Repeating backgroundPending must not invalidate the first timeout token
    h.emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: true, durationMs: 1200 });

    // Timeout fires while blocking==='running' -> enters settleAfter polling rather than hanging forever
    capturedTimeout?.();
    await vi.advanceTimersByTimeAsync(250);
    expect(h.settled).toHaveLength(0);

    // Once foreign/running block clears, settleAfter finishes cleanly
    blocking = null;
    await vi.advanceTimersByTimeAsync(150);
    expect(h.settled).toHaveLength(1);
    expect(h.settled[0]?.stopReason).toBe('end_turn');
    h.off();
  });

  it('invokes bgDrain onCancel to settle as cancelled and caps wedged running session at runningMaxWaitMs', async () => {
    vi.useFakeTimers();
    let capturedCancel: (() => void) | undefined;
    const h1 = createHarness({
      blockingStatus: () => null,
      settleMs: 100,
      onMarkBgDrain: (_sid, _to, cancel) => {
        capturedCancel = cancel;
      },
      onUnmarkBgDrain: () => true,
    });
    h1.emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: true, durationMs: 1200 });
    capturedCancel?.();
    expect(h1.settled).toHaveLength(1);
    expect(h1.settled[0]?.stopReason).toBe('cancelled');
    h1.off();

    // Stuck running session past runningMaxWaitMs (default 8 * busyMaxWaitMs = 2800ms) hits hard cap
    let elapsed = 0;
    const settled2: TurnSettleResult[] = [];
    let listener2: ((e: EngineEvent) => void) | undefined;
    const off2 = settleEngineTurn({
      sessionId: 's-stuck',
      subscribe: (_sid, fn) => {
        listener2 = fn;
        return () => {
          listener2 = undefined;
        };
      },
      automatedPromptBlockingStatus: () => 'running',
      settleMs: 100,
      busyMaxWaitMs: 350,
      now: () => elapsed,
      onSettled: (r) => settled2.push(r),
    });
    listener2?.({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 1200 });
    for (let i = 0; i < 31 && settled2.length === 0; i++) {
      elapsed += 100;
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(settled2).toHaveLength(1);
    expect(settled2[0]?.stopReason).toBe('interrupted');
    off2();
  });

  it('settles as interrupted (never end_turn) when bgDrain timeout expires while background work is still active', async () => {
    vi.useFakeTimers();
    // Case 1: foreground is idle, background still active at bgDrainMaxWaitMs -> interrupted
    const h1 = createHarness({
      blockingStatus: () => null,
      isBackgroundActive: () => true,
      settleMs: 100,
      bgDrainMaxWaitMs: 400,
    });
    h1.emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: true, durationMs: 1200 });
    await vi.advanceTimersByTimeAsync(450);
    expect(h1.settled).toHaveLength(1);
    expect(h1.settled[0]?.stopReason).toBe('interrupted');
    h1.off();

    // Case 2: foreground was running at timeout, enters settleAfter, then turns idle while background is still active -> interrupted
    let blocking: string | null = 'running';
    const h2 = createHarness({
      blockingStatus: () => blocking,
      isBackgroundActive: () => true,
      settleMs: 100,
      bgDrainMaxWaitMs: 400,
    });
    h2.emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: true, durationMs: 1200 });
    await vi.advanceTimersByTimeAsync(450);
    expect(h2.settled).toHaveLength(0);
    blocking = null;
    await vi.advanceTimersByTimeAsync(150);
    expect(h2.settled).toHaveLength(1);
    expect(h2.settled[0]?.stopReason).toBe('interrupted');
    h2.off();

    // Case 3: normal turn.ended(backgroundPending=false) does NOT trip on bgDrainTimedOut guard -> end_turn
    const h3 = createHarness({
      blockingStatus: () => null,
      isBackgroundActive: () => true,
      settleMs: 100,
      bgDrainMaxWaitMs: 400,
    });
    h3.emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: false, durationMs: 1200 });
    await vi.advanceTimersByTimeAsync(150);
    expect(h3.settled).toHaveLength(1);
    expect(h3.settled[0]?.stopReason).toBe('end_turn');
    h3.off();
  });

  it('sums multi-turn GenTiming fields and computes rateMs/rateOutput excluding untimedOutputTokens', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.emit({
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      durationMs: 2_000,
      apiDurationMs: 1_200,
      subagentDurationMs: 300,
      usage: {
        inputTokens: 500,
        outputTokens: 120,
        genMs: 1_500,
        mainGenMs: 1_200,
        subagentGenMs: 300,
        untimedOutputTokens: 20,
        untimedSubagentOutputTokens: 20,
      },
    });
    h.emit({ type: 'turn.started', turnId: 2 });
    h.emit({
      type: 'turn.ended',
      turnId: 2,
      stopReason: 'end_turn',
      durationMs: 3_000,
      usage: {
        inputTokens: 400,
        outputTokens: 80,
        untimedOutputTokens: 80,
      },
    });
    await vi.advanceTimersByTimeAsync(150);
    expect(h.settled).toHaveLength(1);
    expect(h.settled[0]?.usage).toMatchObject({
      inputTokens: 900,
      outputTokens: 200,
      genMs: 1_500,
      mainGenMs: 1_200,
      subagentGenMs: 300,
      untimedOutputTokens: 100,
      untimedSubagentOutputTokens: 20,
    });
    expect(h.settled[0]).toMatchObject({
      genMs: 1_500,
      rateMs: 1_500,
      rateOutput: 100,
    });
    h.off();
  });

  it('marks full output of a 0-genMs folded turn as untimed even when another turn emits zero-output genMs', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.emit({
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      durationMs: 1_500,
      apiDurationMs: 800,
      usage: { inputTokens: 100, outputTokens: 0, apiCalls: 1 },
    });
    h.emit({ type: 'turn.started', turnId: 2 });
    h.emit({
      type: 'turn.ended',
      turnId: 2,
      stopReason: 'end_turn',
      durationMs: 2_000,
      // No apiDurationMs / genMs on turn 2 -> output=90 must become untimedOutputTokens
      usage: { inputTokens: 200, outputTokens: 90, apiCalls: 1 },
    });
    await vi.advanceTimersByTimeAsync(150);
    expect(h.settled).toHaveLength(1);
    expect(h.settled[0]?.usage.untimedOutputTokens).toBe(90);
    expect(h.settled[0]?.genMs).toBe(800);
    expect(h.settled[0]?.rateMs).toBeUndefined();
    expect(h.settled[0]?.rateOutput).toBeUndefined();
    h.off();
  });
});
