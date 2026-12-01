import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { SteerLifecycleCoordinator, type SteerLifecycleHost } from './steerLifecycleCoordinator';
import { TurnOrdering, type TurnOrderingHost } from './turnOrdering';

function makeTurnOrdering(opts?: { timeoutMs?: number }) {
  let open = false;
  const logs: Array<{ level: string; message: string; data: Record<string, unknown> }> = [];

  const steerHost: SteerLifecycleHost = {
    hasSession: () => true,
    engineOf: () => 'dsh',
    forward: () => undefined,
    observeHostEvent: () => undefined,
    recordAudit: () => undefined,
    policyOf: () => ({ ackMode: 'confirmable', turnTopology: 'in-turn' }),
    adapterEpoch: () => 0,
    onHandoffChanged: () => undefined,
    onSteerCancelled: () => undefined,
    toolCallExists: () => false,
    hasOpenToolCards: () => false,
    hasStreamingTail: () => false,
    log: () => undefined,
    timeoutMs: 10_000,
  };
  const steer = new SteerLifecycleCoordinator(steerHost);

  const orderingHost: TurnOrderingHost = {
    turnOpen: () => open,
    activeTurnId: () => (open ? 1 : 0),
    adapterEpoch: () => 0,
    toolCallExists: () => false,
    hasOpenToolCards: () => false,
    onCancelQuiescenceTimeout: () => undefined,
    log: (level, message, data) => logs.push({ level, message, data }),
  };

  const ordering = new TurnOrdering(orderingHost, steer, opts?.timeoutMs ?? 4_000);
  return {
    ordering,
    logs,
    setTurnOpen(v: boolean) {
      open = v;
    },
  };
}

const turnStarted = (turnId: number): Extract<EngineEvent, { type: 'turn.started' }> => ({
  type: 'turn.started',
  turnId,
});

const turnEnded = (turnId: number, stopReason = 'cancelled'): Extract<EngineEvent, { type: 'turn.ended' }> => ({
  type: 'turn.ended',
  turnId,
  stopReason,
  backgroundPending: false,
});

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('TurnOrdering · ended adapter prompt unwind barrier', () => {
  it('active (not ended) adapter prompt does not block waitCancelQuiescence', async () => {
    const { ordering, setTurnOpen } = makeTurnOrdering();
    const release = ordering.beginAdapterPrompt('s1');
    setTurnOpen(true);
    ordering.beforeEngineEvent('s1', turnStarted(1));

    let done = false;
    const waitP = ordering.waitCancelQuiescence('s1').then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(true);
    await waitP;
    release();
  });

  it('ended adapter prompt holds waitCancelQuiescence until finally releases it (including multiple concurrent waiters)', async () => {
    const { ordering, setTurnOpen } = makeTurnOrdering();
    const release = ordering.beginAdapterPrompt('s1');
    setTurnOpen(true);
    ordering.beforeEngineEvent('s1', turnStarted(1));

    // turn.ended arrives before adapter.prompt() unwinds its finally/dispatchingEnd
    ordering.beforeEngineEvent('s1', turnEnded(1, 'cancelled'));
    setTurnOpen(false);
    ordering.retireTurn('s1', 1);
    expect(ordering.hasUnwindingAdapterPrompt('s1')).toBe(true);

    let doneA = false;
    let doneB = false;
    const waitA = ordering.waitCancelQuiescence('s1').then(() => {
      doneA = true;
    });
    const waitB = ordering.waitCancelQuiescence('s1').then(() => {
      doneB = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(doneA).toBe(false);
    expect(doneB).toBe(false);

    release();
    await Promise.all([waitA, waitB]);
    expect(doneA).toBe(true);
    expect(doneB).toBe(true);
    expect(ordering.hasUnwindingAdapterPrompt('s1')).toBe(false);
  });

  it('turn.started firing while a waiter is already blocked wakes it immediately with zero timeout warning', async () => {
    const { ordering, setTurnOpen, logs } = makeTurnOrdering({ timeoutMs: 4_000 });
    const release = ordering.beginAdapterPrompt('s1');
    ordering.beforeEngineEvent('s1', turnStarted(1));
    ordering.beforeEngineEvent('s1', turnEnded(1, 'end_turn'));
    setTurnOpen(false);

    let done = false;
    const waitP = ordering.waitCancelQuiescence('s1').then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);

    // New turn opens before release() -> must wake immediately, not hang for 4000ms.
    setTurnOpen(true);
    ordering.beforeEngineEvent('s1', turnStarted(2));
    await waitP;
    expect(done).toBe(true);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(logs.some((l) => l.message.includes('unwind wait timed out'))).toBe(false);
    release();
  });

  it('preempted prior background turn.ended and overlapping spontaneous turn.started/ended do not hijack or falsely end foreground prompt', async () => {
    const { ordering, setTurnOpen } = makeTurnOrdering();
    const release = ordering.beginAdapterPrompt('s1');

    // Antigravity preemptSelfResumed() emits finishTurn('background') before turn.started of the new prompt.
    ordering.beforeEngineEvent('s1', turnEnded(9, 'background'));
    setTurnOpen(false);
    expect(ordering.hasUnwindingAdapterPrompt('s1')).toBe(false);

    // Once own turn starts (turnId=10), an overlapping spontaneous turn opening (turnId=11)
    // MUST NOT hijack turnId=10 (Contract 600).
    setTurnOpen(true);
    ordering.beforeEngineEvent('s1', turnStarted(10));
    ordering.beforeEngineEvent('s1', turnStarted(11));

    // Order A: spontaneous turnId=11 ends first -> foreground turnId=10 must NOT be marked unwinding.
    ordering.beforeEngineEvent('s1', turnEnded(11, 'end_turn'));
    setTurnOpen(false);
    expect(ordering.hasUnwindingAdapterPrompt('s1')).toBe(false);

    // Only own turnId=10 ending marks unwinding (and must NOT mark a concurrent unstarted prompt ended).
    const releaseConcurrentUnstarted = ordering.beginAdapterPrompt('s1');
    ordering.beforeEngineEvent('s1', turnEnded(10, 'cancelled'));
    expect(ordering.hasUnwindingAdapterPrompt('s1')).toBe(true);
    release();
    // Concurrent unstarted prompt was NOT falsely marked ended by turnId=10's exact match.
    expect(ordering.hasUnwindingAdapterPrompt('s1')).toBe(false);
    releaseConcurrentUnstarted();

    // Order B: foreground turnId=20 ends first while spontaneous turnId=21 is still open.
    const releaseB = ordering.beginAdapterPrompt('s2');
    setTurnOpen(true);
    ordering.beforeEngineEvent('s2', turnStarted(20));
    ordering.beforeEngineEvent('s2', turnStarted(21));
    ordering.beforeEngineEvent('s2', turnEnded(20, 'cancelled'));
    setTurnOpen(false);
    expect(ordering.hasUnwindingAdapterPrompt('s2')).toBe(true);
    releaseB();
  });

  it('overlapping beginAdapterPrompt entries are tracked independently without overwriting an unwinding predecessor', async () => {
    const { ordering, setTurnOpen } = makeTurnOrdering();
    const releaseFirst = ordering.beginAdapterPrompt('s1');
    ordering.beforeEngineEvent('s1', turnStarted(1));
    ordering.beforeEngineEvent('s1', turnEnded(1, 'cancelled'));
    setTurnOpen(false);

    // Second prompt enters before first releases and exits quickly; first must remain tracked.
    const releaseSecond = ordering.beginAdapterPrompt('s1');
    releaseSecond();

    let done = false;
    const waitP = ordering.waitCancelQuiescence('s1').then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);

    releaseFirst();
    await waitP;
    expect(done).toBe(true);
  });

  it('bounds unwind wait with cancelQuiescenceTimeoutMs when an adapter hangs after turn.ended', async () => {
    const { ordering, setTurnOpen, logs } = makeTurnOrdering({ timeoutMs: 250 });
    ordering.beginAdapterPrompt('s1');
    ordering.beforeEngineEvent('s1', turnEnded(1, 'cancelled'));
    setTurnOpen(false);

    let done = false;
    const waitP = ordering.waitCancelQuiescence('s1').then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(done).toBe(false);

    await vi.advanceTimersByTimeAsync(60);
    await waitP;
    expect(done).toBe(true);
    expect(logs.some((l) => l.level === 'warn' && l.message.includes('unwind wait timed out'))).toBe(true);
  });

  it('aborting waitCancelQuiescence via AbortSignal exits immediately and clears timeout without spurious warnings', async () => {
    const { ordering, setTurnOpen, logs } = makeTurnOrdering({ timeoutMs: 250 });
    ordering.beginAdapterPrompt('s1');
    ordering.beforeEngineEvent('s1', turnEnded(1, 'cancelled'));
    setTurnOpen(false);

    const ctrl = new AbortController();
    let done = false;
    const waitP = ordering.waitCancelQuiescence('s1', ctrl.signal).then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);

    ctrl.abort();
    await waitP;
    expect(done).toBe(true);

    await vi.advanceTimersByTimeAsync(500);
    expect(logs.some((l) => l.message.includes('unwind wait timed out'))).toBe(false);
  });

  it('bumpEpoch does NOT prematurely release an unwinding prompt before dispatchingEnd, while closeSession does', async () => {
    const { ordering, setTurnOpen } = makeTurnOrdering({ timeoutMs: 4_000 });
    const release = ordering.beginAdapterPrompt('s1');
    ordering.beforeEngineEvent('s1', turnStarted(1));
    ordering.beforeEngineEvent('s1', turnEnded(1, 'cancelled'));
    setTurnOpen(false);

    let done = false;
    const w1 = ordering.waitCancelQuiescence('s1').then(() => {
      done = true;
    });
    ordering.bumpEpoch('s1');
    await Promise.resolve();
    await Promise.resolve();
    expect(done).toBe(false);

    release();
    await w1;
    expect(done).toBe(true);

    ordering.beginAdapterPrompt('s2');
    ordering.beforeEngineEvent('s2', turnEnded(1, 'cancelled'));
    const w2 = ordering.waitCancelQuiescence('s2');
    ordering.closeSession('s2');
    await w2;
  });
});
