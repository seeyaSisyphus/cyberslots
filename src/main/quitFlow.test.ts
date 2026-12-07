import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  POSIX_TERMINATION_SIGNALS,
  QuitFlow,
  installPosixTerminationSignals,
  mainWindowCloseAction,
  type BeforeQuitEvent,
  type MainWindowCloseFacts,
  type PosixSignalTarget,
  type PosixTerminationSignal,
  type QuitFlowHooks,
} from './quitFlow';

function quitEvent(): BeforeQuitEvent & { prevented: number } {
  return {
    prevented: 0,
    preventDefault() { this.prevented++; },
  };
}

function fixture(overrides: {
  confirmation?: Promise<boolean> | null;
  hasSessions?: boolean;
  isDev?: boolean;
  osSessionEnding?: boolean;
  cleanupTimeoutMs?: number;
} = {}) {
  const confirm = vi.fn(() => overrides.confirmation === null ? undefined : overrides.confirmation ?? Promise.resolve(true));
  const cleanup = vi.fn();
  const detached = vi.fn(() => Promise.resolve());
  const awaited = vi.fn(() => Promise.resolve());
  const setQuitting = vi.fn();
  const disposeConfirmation = vi.fn();
  const requestQuit = vi.fn();
  const restoreWindow = vi.fn();
  const warn = vi.fn();
  const error = vi.fn();
  const hooks: QuitFlowHooks = {
    hasSessions: () => overrides.hasSessions ?? true,
    confirm,
    disposeConfirmation,
    setQuitting,
    cleanup: () => {
      cleanup();
      return { detached, awaited };
    },
    isDev: () => overrides.isDev ?? false,
    osSessionEnding: () => overrides.osSessionEnding ?? false,
    requestQuit,
    restoreWindow,
    warn,
    error,
    ...(overrides.cleanupTimeoutMs !== undefined ? { cleanupTimeoutMs: overrides.cleanupTimeoutMs } : {}),
  };
  return {
    flow: new QuitFlow(hooks),
    confirm,
    cleanup,
    detached,
    awaited,
    setQuitting,
    disposeConfirmation,
    requestQuit,
    restoreWindow,
    warn,
    error,
  };
}

describe('mainWindowCloseAction', () => {
  const base: MainWindowCloseFacts = {
    quitting: false,
    osSessionEnding: false,
    platform: 'linux',
    closeBehavior: 'quit',
  };

  it.each<[Partial<MainWindowCloseFacts>, ReturnType<typeof mainWindowCloseAction>]>([
    [{ quitting: true }, 'allow'],
    [{ osSessionEnding: true }, 'allow'],
    [{ platform: 'win32', closeBehavior: 'tray' }, 'hide-to-tray'],
    [{ platform: 'win32', closeBehavior: 'quit' }, 'request-quit'],
    [{ platform: 'linux', closeBehavior: 'quit' }, 'request-quit'],
    [{ platform: 'darwin', closeBehavior: 'tray' }, 'hide-window'],
    [{ platform: 'darwin', closeBehavior: 'quit' }, 'hide-window'],
    [{ platform: 'darwin', quitting: true, closeBehavior: 'tray' }, 'allow'],
    [{ platform: 'darwin', osSessionEnding: true, closeBehavior: 'tray' }, 'allow'],
  ])('maps %j to %s', (patch, expected) => {
    expect(mainWindowCloseAction({ ...base, ...patch })).toBe(expected);
  });
});

describe('QuitFlow', () => {
  it('runs first confirmation, approved cleanup, and final quit without duplicate disposal', async () => {
    const f = fixture({ confirmation: Promise.resolve(true) });
    const first = quitEvent();
    f.flow.beforeQuit(first);
    expect(first.prevented).toBe(1);
    await vi.waitFor(() => expect(f.requestQuit).toHaveBeenCalledTimes(1));
    expect(f.cleanup).not.toHaveBeenCalled();
    expect(f.restoreWindow).not.toHaveBeenCalled();

    const second = quitEvent();
    f.flow.beforeQuit(second);
    expect(second.prevented).toBe(1);
    expect(f.setQuitting).toHaveBeenCalledOnce();
    expect(f.disposeConfirmation).toHaveBeenCalledOnce();
    expect(f.cleanup).toHaveBeenCalledOnce();
    expect(f.awaited).toHaveBeenCalledOnce();
    expect(f.detached).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(f.requestQuit).toHaveBeenCalledTimes(2));

    const third = quitEvent();
    f.flow.beforeQuit(third);
    expect(third.prevented).toBe(0);
    expect(f.cleanup).toHaveBeenCalledOnce();
    expect(f.disposeConfirmation).toHaveBeenCalledOnce();
    expect(f.requestQuit).toHaveBeenCalledTimes(2);
  });

  it('cancels without cleanup, quitting, or a second quit request', async () => {
    const f = fixture({ confirmation: Promise.resolve(false) });
    const event = quitEvent();
    f.flow.beforeQuit(event);
    expect(event.prevented).toBe(1);
    await vi.waitFor(() => expect(f.restoreWindow).toHaveBeenCalledOnce());
    expect(f.requestQuit).not.toHaveBeenCalled();
    expect(f.cleanup).not.toHaveBeenCalled();
    expect(f.setQuitting).not.toHaveBeenCalled();
    expect(f.disposeConfirmation).not.toHaveBeenCalled();
  });

  it('uses detached cleanup in dev and does not block the approved quit event', async () => {
    const f = fixture({ confirmation: Promise.resolve(true), isDev: true });
    const first = quitEvent();
    f.flow.beforeQuit(first);
    await vi.waitFor(() => expect(f.requestQuit).toHaveBeenCalledTimes(1));

    const second = quitEvent();
    f.flow.beforeQuit(second);
    expect(second.prevented).toBe(0);
    expect(f.detached).toHaveBeenCalledOnce();
    expect(f.awaited).not.toHaveBeenCalled();
  });

  it('restart skips confirmation but still performs awaited cleanup', async () => {
    const f = fixture();
    f.flow.restart();
    expect(f.requestQuit).toHaveBeenCalledTimes(1);
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.cleanup).not.toHaveBeenCalled();

    const event = quitEvent();
    f.flow.beforeQuit(event);
    expect(event.prevented).toBe(1);
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.cleanup).toHaveBeenCalledOnce();
    expect(f.awaited).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(f.requestQuit).toHaveBeenCalledTimes(2));
  });

  it('bypasses confirmation for OS shutdown but still performs cleanup', () => {
    const f = fixture({ osSessionEnding: true });
    const event = quitEvent();
    f.flow.beforeQuit(event);
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.setQuitting).toHaveBeenCalledOnce();
    expect(f.cleanup).toHaveBeenCalledOnce();
    expect(f.awaited).toHaveBeenCalledOnce();
    expect(event.prevented).toBe(1);
  });

  it('preserves startup quit behavior before sessions exist', () => {
    const f = fixture({ hasSessions: false });
    const event = quitEvent();
    f.flow.beforeQuit(event);
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.setQuitting).toHaveBeenCalledOnce();
    expect(f.cleanup).not.toHaveBeenCalled();
    expect(event.prevented).toBe(0);
  });

  it('warns and proceeds if confirmation is unavailable', () => {
    const f = fixture({ confirmation: null });
    const event = quitEvent();
    f.flow.beforeQuit(event);
    expect(f.warn).toHaveBeenCalledWith('quit confirmation unavailable; proceeding without task inspection');
    expect(f.cleanup).toHaveBeenCalledOnce();
    expect(event.prevented).toBe(1);
  });

  it('keeps blocking re-entrant beforeQuit while async awaited cleanup is still in flight', async () => {
    let releaseCleanup!: () => void;
    const awaitedGate = new Promise<void>((r) => {
      releaseCleanup = r;
    });
    const f = fixture({ osSessionEnding: true });
    f.awaited.mockImplementation(() => awaitedGate);

    const first = quitEvent();
    f.flow.beforeQuit(first);
    expect(first.prevented).toBe(1);
    expect(f.cleanup).toHaveBeenCalledOnce();
    expect(f.requestQuit).not.toHaveBeenCalled();

    // 异步清理尚未完成期间再次触发 Cmd+Q，仍必须被 preventDefault 且不能重复 cleanup。
    const reentrant = quitEvent();
    f.flow.beforeQuit(reentrant);
    expect(reentrant.prevented).toBe(1);
    expect(f.cleanup).toHaveBeenCalledOnce();
    expect(f.requestQuit).not.toHaveBeenCalled();

    releaseCleanup();
    await vi.waitFor(() => expect(f.requestQuit).toHaveBeenCalledTimes(1));

    const finalEvent = quitEvent();
    f.flow.beforeQuit(finalEvent);
    expect(finalEvent.prevented).toBe(0);
  });

  it('finalizes quit after the cleanup wall-clock deadline even if disposal never settles', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture({ osSessionEnding: true, cleanupTimeoutMs: 25 });
      f.awaited.mockImplementation(() => new Promise<void>(() => undefined));
      const first = quitEvent();
      f.flow.beforeQuit(first);
      const reentrant = quitEvent();
      f.flow.beforeQuit(reentrant);
      expect(first.prevented).toBe(1);
      expect(reentrant.prevented).toBe(1);
      expect(f.requestQuit).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(26);
      expect(f.requestQuit).toHaveBeenCalledTimes(1);
      expect(f.warn).toHaveBeenCalledWith(expect.stringContaining('25ms'));
      const finalEvent = quitEvent();
      f.flow.beforeQuit(finalEvent);
      expect(finalEvent.prevented).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the application open and restores the window when confirmation rejects', async () => {
    const f = fixture({ confirmation: Promise.reject(new Error('dialog failed')) });
    const event = quitEvent();
    f.flow.beforeQuit(event);
    await vi.waitFor(() => expect(f.error).toHaveBeenCalledWith('quit confirmation failed', expect.any(Error)));
    expect(f.restoreWindow).toHaveBeenCalledOnce();
    expect(f.cleanup).not.toHaveBeenCalled();
    expect(f.requestQuit).not.toHaveBeenCalled();
  });

  it('bypasses an already-pending interactive confirmation when OS shutdown arrives mid-dialog', async () => {
    let resolveDialog!: (approved: boolean) => void;
    const dialogPending = new Promise<boolean>((resolve) => {
      resolveDialog = resolve;
    });
    let ending = false;
    const confirm = vi.fn(() => dialogPending);
    const cleanup = vi.fn();
    const awaited = vi.fn(() => Promise.resolve());
    const setQuitting = vi.fn();
    const disposeConfirmation = vi.fn();
    const requestQuit = vi.fn();
    const restoreWindow = vi.fn();
    const flow = new QuitFlow({
      hasSessions: () => true,
      confirm,
      disposeConfirmation,
      setQuitting,
      cleanup: () => {
        cleanup();
        return { detached: vi.fn(() => Promise.resolve()), awaited };
      },
      isDev: () => false,
      osSessionEnding: () => ending,
      requestQuit,
      restoreWindow,
      warn: vi.fn(),
      error: vi.fn(),
    });

    const interactiveEvent = quitEvent();
    flow.beforeQuit(interactiveEvent);
    expect(interactiveEvent.prevented).toBe(1);
    expect(confirm).toHaveBeenCalledOnce();
    expect(cleanup).not.toHaveBeenCalled();

    // 确认弹窗尚在等待时外部 SIGTERM 到达：置 osSessionEnding=true 后再次 beforeQuit，必须直接清理退出。
    ending = true;
    const termEvent = quitEvent();
    flow.beforeQuit(termEvent);
    expect(termEvent.prevented).toBe(1);
    expect(confirm).toHaveBeenCalledOnce();
    expect(disposeConfirmation).toHaveBeenCalledOnce();
    expect(setQuitting).toHaveBeenCalledOnce();
    expect(cleanup).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(requestQuit).toHaveBeenCalledTimes(1));

    // 迟到的弹窗取消回调绝不能把窗口拉回或触发二次清理。
    resolveDialog(false);
    await Promise.resolve();
    expect(restoreWindow).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledOnce();
    expect(requestQuit).toHaveBeenCalledTimes(1);

    const finalEvent = quitEvent();
    flow.beforeQuit(finalEvent);
    expect(finalEvent.prevented).toBe(0);
  });
});

describe('installPosixTerminationSignals', () => {
  it('is a no-op on win32 without registering process signal listeners', () => {
    const emitter = new EventEmitter();
    const onSpy = vi.spyOn(emitter, 'on');
    const onSignal = vi.fn();
    const handle = installPosixTerminationSignals({
      platform: 'win32',
      target: emitter as unknown as PosixSignalTarget,
      onSignal,
    });
    handle.rebindAfterReady();
    handle.dispose();
    expect(onSpy).not.toHaveBeenCalled();
    expect(onSignal).not.toHaveBeenCalled();
  });

  it('registers SIGTERM/SIGINT, keeps listeners attached to absorb duplicate signals during cleanup', () => {
    const emitter = new EventEmitter();
    const onSignal = vi.fn();
    const onDuplicate = vi.fn();
    const handle = installPosixTerminationSignals({
      platform: 'linux',
      target: emitter as unknown as PosixSignalTarget,
      onSignal,
      onDuplicate,
    });

    for (const sig of POSIX_TERMINATION_SIGNALS) {
      expect(emitter.listenerCount(sig)).toBe(1);
    }

    emitter.emit('SIGTERM');
    expect(onSignal).toHaveBeenCalledTimes(1);
    expect(onSignal).toHaveBeenCalledWith('SIGTERM');
    expect(onDuplicate).not.toHaveBeenCalled();
    // 持久监听未解绑：防止二次 SIGTERM 退回 SIG_DFL 强杀在途清理。
    expect(emitter.listenerCount('SIGTERM')).toBe(1);

    emitter.emit('SIGTERM');
    emitter.emit('SIGINT');
    expect(onSignal).toHaveBeenCalledTimes(1);
    expect(onDuplicate).toHaveBeenNthCalledWith(1, 'SIGTERM');
    expect(onDuplicate).toHaveBeenNthCalledWith(2, 'SIGINT');

    handle.dispose();
    for (const sig of POSIX_TERMINATION_SIGNALS) {
      expect(emitter.listenerCount(sig)).toBe(0);
    }
  });

  it('rebindAfterReady removes then re-adds each signal so libuv re-installs sigaction after Chromium', () => {
    const emitter = new EventEmitter();
    const ops: Array<{ op: 'on' | 'remove'; signal: PosixTerminationSignal; countAfter: number }> = [];
    const target: PosixSignalTarget = {
      on(signal, listener) {
        emitter.on(signal, listener);
        ops.push({ op: 'on', signal, countAfter: emitter.listenerCount(signal) });
      },
      removeListener(signal, listener) {
        emitter.removeListener(signal, listener);
        ops.push({ op: 'remove', signal, countAfter: emitter.listenerCount(signal) });
      },
    };
    const onSignal = vi.fn();
    const handle = installPosixTerminationSignals({
      platform: 'linux',
      target,
      onSignal,
    });

    ops.length = 0;
    handle.rebindAfterReady();

    // 关键不变式：每个信号必须先 remove 到 0（触发 uv_signal_stop）再 on 到 1（触发 uv_signal_start 重写 sigaction）。
    expect(ops).toEqual([
      { op: 'remove', signal: 'SIGTERM', countAfter: 0 },
      { op: 'on', signal: 'SIGTERM', countAfter: 1 },
      { op: 'remove', signal: 'SIGINT', countAfter: 0 },
      { op: 'on', signal: 'SIGINT', countAfter: 1 },
    ]);

    emitter.emit('SIGINT');
    expect(onSignal).toHaveBeenCalledTimes(1);
    expect(onSignal).toHaveBeenCalledWith('SIGINT');
    handle.dispose();
  });

  it('preserves triggered guard across rebindAfterReady and ignores events after dispose', () => {
    const emitter = new EventEmitter();
    const onSignal = vi.fn();
    const onDuplicate = vi.fn();
    const handle = installPosixTerminationSignals({
      platform: 'darwin',
      target: emitter as unknown as PosixSignalTarget,
      onSignal,
      onDuplicate,
    });

    emitter.emit('SIGTERM');
    handle.rebindAfterReady();
    emitter.emit('SIGTERM');
    expect(onSignal).toHaveBeenCalledTimes(1);
    expect(onDuplicate).toHaveBeenCalledTimes(1);

    handle.dispose();
    handle.rebindAfterReady();
    expect(emitter.listenerCount('SIGTERM')).toBe(0);
    expect(emitter.listenerCount('SIGINT')).toBe(0);
  });
});
