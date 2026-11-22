import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock('node:child_process', () => ({ spawn: h.spawn }));
vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => '/app' },
}));

import { ManagedRelayProcess, parseRelayExitDetail, type ManagedRelayLaunchOptions } from './managedRelayProcess';

class FakeChild extends EventEmitter {
  readonly stderr = new EventEmitter();
  readonly kill = vi.fn();
}

function launchOptions(overrides: Partial<ManagedRelayLaunchOptions> = {}): ManagedRelayLaunchOptions {
  return {
    port: 9191,
    secret: 'test-secret',
    shouldRestart: () => false,
    onSpawned: vi.fn(),
    onSpawnError: vi.fn(),
    onExit: vi.fn(),
    onRestartTick: vi.fn(),
    ...overrides,
  };
}

describe('ManagedRelayProcess', () => {
  it('spawn error 后没有 exit 事件时也由 close 收口，不停留在假运行态', () => {
    const child = new FakeChild();
    h.spawn.mockReturnValue(child);
    const opts = launchOptions();
    const proc = new ManagedRelayProcess();
    proc.start(opts);

    child.emit('error', new Error('spawn ENOENT'));
    child.emit('close', null, null);

    expect(opts.onSpawnError).toHaveBeenCalledTimes(1);
    expect(opts.onExit).toHaveBeenCalledWith(
      expect.objectContaining({ code: null, signal: null, exhausted: false }),
    );
    expect(proc.isRunning()).toBe(false);
    proc.stop();
  });

  it('stderr 尾部与退出摘要均不劈开 UTF-16 代理对', () => {
    expect(parseRelayExitDetail(`Error: ${'a'.repeat(112)}😀`)).toBe(`Error: ${'a'.repeat(112)}`);
    expect(parseRelayExitDetail('URIError: URI malformed\nNode.js v24.0.0')).toBe('URIError: URI malformed');

    const child = new FakeChild();
    h.spawn.mockReturnValue(child);
    const opts = launchOptions();
    const proc = new ManagedRelayProcess();
    proc.start(opts);
    child.stderr.emit('data', Buffer.from(`😀${'x'.repeat(2047)}`, 'utf8'));
    child.emit('close', 1, null);

    const info = (opts.onExit as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as { stderrTail: string };
    expect(info.stderrTail.length).toBeLessThanOrEqual(2048);
    const firstUnit = info.stderrTail.charCodeAt(0);
    expect(firstUnit >= 0xdc00 && firstUnit <= 0xdfff).toBe(false);
    expect(info.stderrTail).toBe('x'.repeat(2047));
    proc.stop();
  });
});
