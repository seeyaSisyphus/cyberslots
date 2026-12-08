import type { BrowserWindow } from 'electron';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { log } from '../log/logger';
import { sendToRenderer } from './ipcSend';

function fakeWindow() {
  const send = vi.fn();
  const win = {
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, send },
  } as unknown as BrowserWindow;
  return { win, send };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe('sendToRenderer', () => {
  it('ordered-stream sends every frame in call order without coalescing', () => {
    const { win, send } = fakeWindow();
    for (const value of ['a', 'b', 'c']) sendToRenderer(win, 'stream', value, { mode: 'ordered-stream' });
    expect(send.mock.calls.map((call) => call[1])).toEqual(['a', 'b', 'c']);
  });

  it('coalesce-latest keeps only the latest snapshot in one microtask, including undefined', async () => {
    const { win, send } = fakeWindow();
    sendToRenderer(win, 'metrics', { value: 1 }, { mode: 'coalesce-latest' });
    sendToRenderer(win, 'metrics', { value: 2 }, { mode: 'coalesce-latest' });
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('metrics', { value: 2 });

    sendToRenderer(win, 'metrics', undefined, { mode: 'coalesce-latest' });
    await Promise.resolve();
    expect(send).toHaveBeenLastCalledWith('metrics', undefined);
  });

  it('rejects mixing delivery semantics on one channel', () => {
    const { win } = fakeWindow();
    sendToRenderer(win, 'mixed', 1, { mode: 'ordered-stream' });
    expect(() => sendToRenderer(win, 'mixed', 2, { mode: 'coalesce-latest' })).toThrow('cannot mix');
  });

  it('strict mode reports a non-stream flood without an uncaught microtask rejection; production warns and sends', async () => {
    vi.stubEnv('CS_PERF_STRICT', '1');
    vi.stubEnv('NODE_ENV', 'development');
    const strict = fakeWindow();
    for (let index = 0; index <= 60; index += 1) {
      expect(sendToRenderer(strict.win, 'snapshot', index, { mode: 'coalesce-latest' })).toBe(true);
      await Promise.resolve();
    }
    expect(log.warn).toHaveBeenCalledWith('perf.ipc', 'perf.strict', expect.objectContaining({ channel: 'snapshot', detail: 'push flood' }));
    expect(strict.send).toHaveBeenCalledTimes(60);

    vi.stubEnv('CS_PERF_STRICT', '0');
    const production = fakeWindow();
    for (let index = 0; index <= 60; index += 1) {
      expect(sendToRenderer(production.win, 'snapshot', index, { mode: 'coalesce-latest' })).toBe(true);
      await Promise.resolve();
    }
    expect(production.send).toHaveBeenCalledTimes(61);
    expect(log.warn).toHaveBeenCalledWith('perf.ipc', 'push flood', expect.objectContaining({ channel: 'snapshot', frames: 61 }));
  });
});
