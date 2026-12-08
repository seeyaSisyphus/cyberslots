import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { log } from '../log/logger';
import { ManagedRuntime } from './managedRuntime';

function fakeChild(pid: number): ChildProcess & { kill: ReturnType<typeof vi.fn> } {
  const emitter = new EventEmitter();
  return Object.assign(emitter, { pid, kill: vi.fn() }) as unknown as ChildProcess & { kill: ReturnType<typeof vi.fn> };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe('ManagedRuntime intervals', () => {
  it('rejects unexplained high-frequency polling and cleans up on stop/dispose', () => {
    vi.useFakeTimers();
    const runtime = new ManagedRuntime();
    expect(() => runtime.registerInterval('test', 999, vi.fn())).toThrow('explicit reason');
    const handle = runtime.registerInterval('test', 1000, vi.fn());
    const explained = runtime.registerInterval('test:fast', 100, vi.fn(), { reason: 'latency probe' });
    expect(runtime.stats()).toMatchObject({ intervals: 2, intervalsByOwner: { test: 1, 'test:fast': 1 } });
    handle.stop();
    expect(handle.active).toBe(false);
    expect(runtime.stats().intervals).toBe(1);
    runtime.dispose();
    expect(runtime.stats().intervals).toBe(0);
    expect(explained.active).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not re-enter an async tick while the previous tick is still running', async () => {
    vi.useFakeTimers();
    const runtime = new ManagedRuntime();
    let release: (() => void) | undefined;
    const fn = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    runtime.registerInterval('single-flight', 1000, fn);
    await vi.advanceTimersByTimeAsync(3000);
    expect(fn).toHaveBeenCalledTimes(1);
    release!();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fn).toHaveBeenCalledTimes(2);
    runtime.dispose();
  });
});

describe('ManagedRuntime child processes', () => {
  it('tracks ownership and scope, emits only metadata quota warnings and cleans up', () => {
    vi.stubEnv('CS_PERF_LOG', '1');
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const runtime = new ManagedRuntime();
    const first = fakeChild(101);
    const second = fakeChild(102);
    const third = fakeChild(103);
    runtime.registerChild('feature', 'session', first, { scopeId: 's1' });
    runtime.registerChild('feature', 'session', second, { scopeId: 's2' });
    runtime.registerChild('feature', 'session', third, { scopeId: 's3' });
    expect(runtime.stats()).toMatchObject({ childProcesses: 3, childrenByOwner: { 'session:feature': 3 } });
    expect(log.warn).not.toHaveBeenCalled();
    runtime.registerChild('feature', 'session', fakeChild(104), { scopeId: 's3' });
    expect(log.warn).not.toHaveBeenCalled();
    runtime.registerChild('feature', 'session', fakeChild(105), { scopeId: 's3' });
    expect(log.warn).toHaveBeenCalledWith('perf.main', 'managed child soft quota exceeded', expect.objectContaining({ count: 3, softQuota: 2 }));
    expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain('argv');

    third.emit('exit', 0);
    expect(runtime.stats().childProcesses).toBe(4);
    runtime.disposeChildren('session', 's1');
    expect(first.kill).toHaveBeenCalledTimes(1);
    expect(second.kill).not.toHaveBeenCalled();
    runtime.dispose();
    expect(second.kill).toHaveBeenCalledTimes(1);
    expect(runtime.stats().childProcesses).toBe(0);
  });
});
