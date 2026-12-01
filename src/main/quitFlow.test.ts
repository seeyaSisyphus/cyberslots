import { describe, expect, it, vi } from 'vitest';
import { QuitFlow, mainWindowCloseAction, type BeforeQuitEvent, type MainWindowCloseFacts, type QuitFlowHooks } from './quitFlow';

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
});
