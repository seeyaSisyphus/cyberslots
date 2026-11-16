import { describe, expect, it, vi } from 'vitest';
import { CommandCausalityTracker } from './commandCausality';

describe('CommandCausalityTracker', () => {
  it('binds queued/dispatched commands to turnKey, notifies listeners on settle, and retains bounded turnId lookup', async () => {
    const tracker = new CommandCausalityTracker(() => 1000, () => 'gen-1');
    const c1 = tracker.registerQueued('cmd-1', 's1', 'cron');
    expect(tracker.entryOf(c1)).toMatchObject({ status: 'queued', wasQueued: true, origin: 'cron' });

    tracker.registerDispatch(c1, 's1', 'cron');
    const bound = tracker.bindTurnStarted('s1', 1, 7, c1);
    expect(bound).toBe('cmd-1');
    expect(tracker.commandIdForTurn('s1', 1, 7)).toBe('cmd-1');

    const seen: Array<{ ok: boolean; reason: string; turnId?: number }> = [];
    tracker.onSettled(c1, (s) => seen.push({ ok: s.ok, reason: s.reason, turnId: s.turnId }));

    const settled = tracker.settleByTurn('s1', 1, 7, { ok: true, reason: 'completed' });
    expect(settled).toEqual({ primaryCommandId: 'cmd-1', settledCommandIds: ['cmd-1'] });
    expect(seen).toEqual([{ ok: true, reason: 'completed', turnId: 7 }]);

    // Bounded history keeps post-settlement turnId -> commandId resolution working for downstream observers.
    expect(tracker.commandIdForTurn('s1', 1, 7)).toBe('cmd-1');

    // Late subscriber replays settlement on next microtask.
    const late = vi.fn();
    tracker.onSettled(c1, late);
    await Promise.resolve();
    expect(late).toHaveBeenCalledWith(expect.objectContaining({ commandId: 'cmd-1', ok: true, reason: 'completed' }));
  });

  it('correlates multiple concurrent queued items strictly by commandId without cross-talk', () => {
    const tracker = new CommandCausalityTracker();
    tracker.registerQueued('cmd-user', 's1', 'user');
    tracker.registerQueued('cmd-cron', 's1', 'cron');

    const settled: string[] = [];
    tracker.onSettled('cmd-cron', (s) => settled.push(s.commandId));

    // User message runs first and completes turn 1 -> cron commandId MUST NOT settle yet!
    tracker.registerDispatch('cmd-user', 's1', 'user');
    tracker.bindTurnStarted('s1', 0, 1, 'cmd-user');
    tracker.settleByTurn('s1', 0, 1, { ok: true, reason: 'completed' });
    expect(settled).toEqual([]);

    // Now cron command runs in turn 2 -> cron listener fires cleanly.
    tracker.registerDispatch('cmd-cron', 's1', 'cron');
    tracker.bindTurnStarted('s1', 0, 2, 'cmd-cron');
    tracker.settleByTurn('s1', 0, 2, { ok: true, reason: 'completed' });
    expect(settled).toEqual(['cmd-cron']);
  });

  it('tracks steered commands on active turn, supports detach on cancel, and keeps command alive across auto-retry', () => {
    const tracker = new CommandCausalityTracker();
    tracker.registerDispatch('main-cmd', 's1', 'user');
    tracker.bindTurnStarted('s1', 2, 10, 'main-cmd');

    tracker.registerQueued('steer-a', 's1', 'steer');
    tracker.attachSteeredCommand('steer-a', 's1', 2, 10);
    tracker.registerQueued('steer-b', 's1', 'steer');
    tracker.attachSteeredCommand('steer-b', 's1', 2, 10);
    tracker.detachSteeredCommand('steer-b');
    expect(tracker.entryOf('steer-b')?.status).toBe('queued');

    // Simulate transient error triggering automatic retry: reopen turn keeps main-cmd alive!
    expect(tracker.reopenTurnForRetry('s1', 2, 10)).toBe('main-cmd');
    expect(tracker.entryOf('main-cmd')?.status).toBe('dispatched');
    const onMainSettled = vi.fn();
    tracker.onSettled('main-cmd', onMainSettled);
    expect(onMainSettled).not.toHaveBeenCalled();

    // Retry starts turn 11 and completes.
    tracker.bindTurnStarted('s1', 2, 11, 'main-cmd');
    const res = tracker.settleByTurn('s1', 2, 11, { ok: true, reason: 'completed' });
    expect(res.primaryCommandId).toBe('main-cmd');
    expect(onMainSettled).toHaveBeenCalledTimes(1);
  });

  it('settles all pending commands for a closed/deleted session and respects onlyInflight on cancel', () => {
    const tracker = new CommandCausalityTracker();
    tracker.registerQueued('q1', 's-close', 'cron');
    tracker.registerDispatch('d1', 's-close', 'user');
    tracker.registerQueued('other', 's-alive', 'cron');

    const qListener = vi.fn();
    const dListener = vi.fn();
    tracker.onSettled('q1', qListener);
    tracker.onSettled('d1', dListener);

    // Cancel with onlyInflight:true settles dispatched command d1 while preserving queued q1.
    tracker.cancelSessionCommands('s-close', 'cancelled', { onlyInflight: true });
    expect(dListener).toHaveBeenCalledWith(expect.objectContaining({ ok: false, reason: 'cancelled' }));
    expect(qListener).not.toHaveBeenCalled();

    // Session delete settles remaining queued commands too.
    tracker.cancelSessionCommands('s-close', 'deleted');
    expect(qListener).toHaveBeenCalledWith(expect.objectContaining({ ok: false, reason: 'deleted' }));
    expect(tracker.entryOf('other')?.status).toBe('queued');
  });
});
