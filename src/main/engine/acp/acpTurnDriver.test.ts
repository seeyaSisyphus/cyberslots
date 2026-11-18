import { describe, expect, it, vi } from 'vitest';
import type { EngineEvent } from '@shared/types';
import { CanonicalLifecycleKernel, TurnLifecycleKernel } from '../ir';
import { TurnWatchdog } from '../turnWatchdog';
import { AcpSessionCore } from './acpSessionCore';
import {
  AcpTurnDriver,
  type BackgroundCommandPlugin,
  type TranscriptSyncPlugin,
} from './acpTurnDriver';

describe('AcpTurnDriver + TranscriptSyncPlugin / BackgroundCommandPlugin', () => {
  it('驱动标准回合起止并按序触发生命周期与插件钩子', async () => {
    const events: EngineEvent[] = [];
    const calls: string[] = [];
    let clock = 1_000;

    const kernel = new TurnLifecycleKernel({
      sessionId: 'acp-driver-test',
      engine: 'antigravity',
      emit: (e) => events.push(e),
      toolCardOptions: { getCwd: () => '/repo', cleanTitle: 'execute-only', settledGuard: true },
    });
    const core = new AcpSessionCore({
      toolCards: kernel.toolCards,
      getCwd: () => '/repo',
    });
    const watchdog = new TurnWatchdog(
      () => 5,
      () => calls.push('watchdog:warn'),
      () => calls.push('watchdog:kill'),
    );

    const transcriptPlugin: TranscriptSyncPlugin = {
      name: 'transcript-sync',
      onTurnStart: (ctx) => calls.push(`ts:start:${ctx.turnId}`),
      onPromptDispatch: (ctx) => calls.push(`ts:dispatch:${ctx.turnId}`),
      onTurnEnd: (ctx) => calls.push(`ts:end:${ctx.turnId}:${ctx.stopReason}`),
      onDispose: () => calls.push('ts:dispose'),
    };
    const bgPlugin: BackgroundCommandPlugin = {
      name: 'background-command',
      onBeforeTurnStart: (opts) => calls.push(`bg:beforeStart:${String(opts.selfResumed)}`),
      onTurnStart: (ctx) => calls.push(`bg:start:${ctx.turnId}`),
      onBeforeTurnEnd: (ctx) => calls.push(`bg:beforeEnd:${ctx.turnId}`),
      onTurnEnd: (ctx) => calls.push(`bg:end:${ctx.turnId}`),
      onCancel: (ctx) => calls.push(`bg:cancel:${ctx.turnId}`),
      onDispose: () => calls.push('bg:dispose'),
    };

    const driver = new AcpTurnDriver({
      core,
      kernel,
      watchdog,
      plugins: [transcriptPlugin, bgPlugin],
      now: () => clock,
      onCancelPermissions: (reason) => calls.push(`perm:${reason}`),
    });

    const id = driver.startTurn();
    expect(id).toBe(1);
    expect(driver.turnActive).toBe(true);
    driver.markPromptDispatch();

    let resolved = false;
    const waitPromise = driver.waitTurnDone().then(() => {
      resolved = true;
    });
    expect(resolved).toBe(false);

    clock = 1_450;
    const endCtx = driver.finishTurn('end_turn');
    await waitPromise;
    expect(resolved).toBe(true);
    expect(endCtx).toMatchObject({
      turnId: 1,
      stopReason: 'end_turn',
      durationMs: 450,
    });
    expect(driver.turnActive).toBe(false);

    expect(events.map((e) => e.type)).toEqual([
      'turn.started',
      'session.status',
      'turn.ended',
      'session.status',
    ]);
    expect(events[3]).toEqual({ type: 'session.status', status: 'idle' });
    expect(calls).toEqual([
      'bg:beforeStart:false',
      'ts:start:1',
      'bg:start:1',
      'ts:dispatch:1',
      'bg:beforeEnd:1',
      'perm:turn-end',
      'ts:end:1:end_turn',
      'bg:end:1',
    ]);

    driver.dispose();
    expect(calls.slice(-3)).toEqual(['perm:dispose', 'ts:dispose', 'bg:dispose']);
  });

  it('支持自起接续回合、cancel 钩子与 dispose 自动结算未竟回合', () => {
    const events: EngineEvent[] = [];
    const cancelSpy = vi.fn();
    const core = new AcpSessionCore({
      emit: (e) => events.push(e),
      getCwd: () => '/repo',
    });
    const kernel = new CanonicalLifecycleKernel({
      emit: (e) => events.push(e),
      toolCards: core.toolCards,
    });
    const watchdog = new TurnWatchdog(
      () => 5,
      () => undefined,
      () => undefined,
    );
    const bgPlugin: BackgroundCommandPlugin = {
      name: 'background-command',
      onCancel: (ctx) => cancelSpy(ctx.turnId, ctx.selfResumed),
    };
    const adopted: Array<{ reason: string; turnId: number }> = [];

    const driver = new AcpTurnDriver({
      core,
      kernel,
      watchdog,
      plugins: [bgPlugin],
      onAdoptSelfResumed: (reason, turnId) => adopted.push({ reason, turnId }),
    });

    driver.startTurn({ selfResumed: true, adoptReason: 'bg-task-complete' });
    expect(adopted).toEqual([{ reason: 'bg-task-complete', turnId: 1 }]);
    expect(driver.selfResumed).toBe(true);

    driver.notifyCancel();
    expect(cancelSpy).toHaveBeenCalledWith(1, true);

    driver.dispose();
    expect(driver.turnActive).toBe(false);
    expect(events.some((e) => e.type === 'turn.ended' && e.stopReason === 'cancelled')).toBe(true);
  });

  it('dispose({ cancelActiveTurn: false })：活动回合仅清理状态与唤醒 waitTurnDone，不补发 turn.ended 或 idle', async () => {
    const events: EngineEvent[] = [];
    const core = new AcpSessionCore({
      emit: (e) => events.push(e),
      getCwd: () => '/repo',
    });
    const kernel = new CanonicalLifecycleKernel({
      emit: (e) => events.push(e),
      toolCards: core.toolCards,
    });
    const watchdog = new TurnWatchdog(
      () => 5,
      () => undefined,
      () => undefined,
    );
    const driver = new AcpTurnDriver({ core, kernel, watchdog });

    driver.startTurn();
    let waited = false;
    const waiting = driver.waitTurnDone().then(() => {
      waited = true;
    });

    driver.dispose({ cancelActiveTurn: false });
    await waiting;

    expect(waited).toBe(true);
    expect(driver.turnActive).toBe(false);
    expect(events.some((e) => e.type === 'turn.ended')).toBe(false);
    expect(events.some((e) => e.type === 'session.status' && e.status === 'idle')).toBe(false);
  });

  it('finishTurn/dispose 传 emitIdle:false 时只结算回合、不覆盖前置终态为 idle', () => {
    const events: EngineEvent[] = [];
    const kernel = new TurnLifecycleKernel({
      sessionId: 'acp-no-idle',
      engine: 'antigravity',
      emit: (e) => events.push(e),
      toolCardOptions: { getCwd: () => '/repo', cleanTitle: 'execute-only', settledGuard: true },
    });
    const driver = new AcpTurnDriver({
      core: new AcpSessionCore({ toolCards: kernel.toolCards, getCwd: () => '/repo' }),
      kernel,
      watchdog: new TurnWatchdog(() => 5, () => undefined, () => undefined),
      plugins: [],
    });

    driver.startTurn();
    driver.finishTurn('error', { emitIdle: false });
    expect(events.filter((e) => e.type === 'turn.ended')).toHaveLength(1);
    expect(events.some((e) => e.type === 'session.status' && e.status === 'idle')).toBe(false);

    driver.startTurn();
    events.length = 0;
    driver.dispose({ emitIdle: false });
    expect(driver.turnActive).toBe(false);
    expect(events.some((e) => e.type === 'session.status' && e.status === 'idle')).toBe(false);
  });
});
