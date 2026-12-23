/**
 * linuxChildIsolation.test.ts —— Linux 子进程独立 cgroup scope 隔离与内存封顶单测。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import { log } from '../log/logger';
import {
  ENGINE_SLICE_NAME,
  buildChildScopeUnitName,
  buildStartTransientScopeArgs,
  computeChildMemoryCaps,
  createLinuxChildIsolator,
  resolveEngineSliceName,
  type LinuxChildIsolationDeps,
} from './linuxChildIsolation';

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

beforeEach(() => {
  Object.defineProperty(process, 'defaultApp', { value: true, configurable: true, writable: true });
});

afterEach(() => {
  Reflect.deleteProperty(process, 'defaultApp');
});

describe('computeChildMemoryCaps', () => {
  it('scales caps proportionally on a 16 GiB host and reserves headroom via parent slice', () => {
    const total = 16 * GIB;
    const session = computeChildMemoryCaps('engine-session', total, {});
    const host = computeChildMemoryCaps('engine-host', total, {});
    const sidecar = computeChildMemoryCaps('sidecar', total, {});

    expect(session.memoryMaxBytes).toBe(Math.floor(total * 0.35));
    expect(session.memorySwapMaxBytes).toBe(Math.floor(total * 0.08));
    expect(session.sliceMemoryMaxBytes).toBe(Math.floor(total * 0.70));
    expect(session.sliceMemorySwapMaxBytes).toBe(Math.floor(total * 0.15));
    expect(session.oomScoreAdj).toBe(200);

    expect(host.memoryMaxBytes).toBe(Math.floor(total * 0.45));
    expect(host.oomScoreAdj).toBe(150);
    expect(sidecar.memoryMaxBytes).toBe(Math.floor(total * 0.20));
    expect(host.memoryMaxBytes!).toBeGreaterThan(session.memoryMaxBytes!);
    expect(session.sliceMemoryMaxBytes!).toBeGreaterThan(host.memoryMaxBytes!);
  });

  it('clamps caps sensibly on very small (512 MiB) and very large (128 GiB) hosts', () => {
    const tiny = computeChildMemoryCaps('engine-session', 512 * MIB, {});
    expect(tiny.memoryMaxBytes).toBeGreaterThanOrEqual(128 * MIB);
    expect(tiny.memoryMaxBytes!).toBeLessThan(512 * MIB);
    expect(tiny.sliceMemoryMaxBytes!).toBeLessThan(512 * MIB);

    const huge = computeChildMemoryCaps('engine-session', 128 * GIB, {});
    expect(huge.memoryMaxBytes).toBe(24 * GIB);
    expect(huge.memorySwapMaxBytes).toBe(2 * GIB);
    expect(huge.sliceMemoryMaxBytes).toBe(48 * GIB);
    expect(huge.sliceMemorySwapMaxBytes).toBe(3 * GIB);
  });

  it('respects CS_ENGINE_MEMORY_MAX_MB=0/off to disable caps while keeping scope isolation', () => {
    for (const val of ['0', 'off', 'unlimited', 'FALSE']) {
      const caps = computeChildMemoryCaps('engine-session', 16 * GIB, { CS_ENGINE_MEMORY_MAX_MB: val });
      expect(caps.memoryMaxBytes).toBeNull();
      expect(caps.memorySwapMaxBytes).toBeNull();
      expect(caps.sliceMemoryMaxBytes).toBeNull();
      expect(caps.sliceMemorySwapMaxBytes).toBeNull();
      expect(caps.oomScoreAdj).toBe(200);
    }
  });

  it('respects positive CS_ENGINE_MEMORY_MAX_MB override and raises slice floor when needed', () => {
    const caps = computeChildMemoryCaps('engine-session', 16 * GIB, { CS_ENGINE_MEMORY_MAX_MB: '14000' });
    expect(caps.memoryMaxBytes).toBe(14_000 * MIB);
    expect(caps.sliceMemoryMaxBytes).toBeGreaterThanOrEqual(14_000 * MIB);
  });

  it('returns null memory limits on invalid host totalMemBytes', () => {
    const caps = computeChildMemoryCaps('engine-session', 0, {});
    expect(caps.memoryMaxBytes).toBeNull();
    expect(caps.sliceMemoryMaxBytes).toBeNull();
  });
});

describe('buildChildScopeUnitName and buildStartTransientScopeArgs', () => {
  it('sanitizes tags and emits OOMPolicy=continue, Slice, MemoryAccounting, MemoryMax, MemorySwapMax', () => {
    const unitName = buildChildScopeUnitName('engine-session', 4242, 7, 'omp:v2/../bad');
    expect(unitName).toBe('app-cyberslots-engine-ompv2bad-4242-7.scope');

    const caps = computeChildMemoryCaps('engine-session', 16 * GIB, {});
    const args = buildStartTransientScopeArgs(unitName, 4242, caps, 'omp');
    expect(args.slice(0, 7)).toEqual([
      '--user',
      'call',
      'org.freedesktop.systemd1',
      '/org/freedesktop/systemd1',
      'org.freedesktop.systemd1.Manager',
      'StartTransientUnit',
      'ssa(sv)a(sa(sv))',
    ]);
    expect(args).toContain(ENGINE_SLICE_NAME);
    expect(args).toContain('continue');
    expect(args).toContain('inactive-or-failed');
    expect(args).toContain('MemoryAccounting');
    expect(args).toContain('MemoryMax');
    expect(args).toContain(String(caps.memoryMaxBytes));
    expect(args).toContain('MemorySwapMax');
    expect(args).toContain(String(caps.memorySwapMaxBytes));
  });

  it('Harness uses a per-profile, per-boot slice and never the production slice', () => {
    const env = { CS_TEST_HARNESS: '1', CS_HARNESS_PROFILE_DIR: '/tmp/harness-profile' };
    const slice = resolveEngineSliceName(env);
    expect(slice).toMatch(/^app-cyberslots-dev-[0-9a-f]{12}-\d+\.slice$/);
    expect(slice).not.toBe(ENGINE_SLICE_NAME);
    expect(resolveEngineSliceName(env)).toBe(slice);
    expect(resolveEngineSliceName({})).toBe(ENGINE_SLICE_NAME);
    expect(resolveEngineSliceName({ CS_TEST_HARNESS: '1' })).toMatch(/^app-cyberslots-dev-[0-9a-f]{12}-\d+\.slice$/);
    const caps = computeChildMemoryCaps('engine-session', 16 * GIB, {});
    expect(buildStartTransientScopeArgs('unit.scope', 42, caps, 'kimi', slice)).toContain(slice);
    expect(buildStartTransientScopeArgs('unit.scope', 42, caps, 'kimi', slice)).not.toContain(ENGINE_SLICE_NAME);
  });

  it('omits MemoryMax and MemorySwapMax when caps are null', () => {
    const caps = computeChildMemoryCaps('engine-session', 16 * GIB, { CS_ENGINE_MEMORY_MAX_MB: '0' });
    const args = buildStartTransientScopeArgs('app-cyberslots-engine-omp-10-1.scope', 10, caps, 'omp');
    expect(args).not.toContain('MemoryMax');
    expect(args).not.toContain('MemorySwapMax');
    expect(args).toContain('OOMPolicy');
    expect(args).toContain('continue');
  });
});

describe('createLinuxChildIsolator', () => {
  function makeIsolator(overrides: Partial<LinuxChildIsolationDeps> = {}) {
    let seq = 0;
    const execCommand = vi.fn<LinuxChildIsolationDeps['execCommand']>(
      overrides.execCommand ?? (async () => ({ ok: true, stderr: '' })),
    );
    const writeOomScoreAdj = vi.fn<LinuxChildIsolationDeps['writeOomScoreAdj']>(
      overrides.writeOomScoreAdj ?? (async () => {}),
    );
    const isolator = createLinuxChildIsolator({
      platform: 'linux',
      isTestEnv: false,
      totalMemBytes: 16 * GIB,
      env: {},
      ...overrides,
      execCommand,
      writeOomScoreAdj,
      nextSeq: () => {
        seq += 1;
        return seq;
      },
    });
    return { isolator, execCommand, writeOomScoreAdj };
  }

  beforeEach(() => {
    vi.mocked(log.info).mockClear();
    vi.mocked(log.warn).mockClear();
    vi.mocked(log.debug).mockClear();
  });

  it('skips non-linux, test-env, and invalid pids without executing external commands', async () => {
    const win = makeIsolator({ platform: 'win32' });
    expect(await win.isolator.isolate({ pid: 2000, kind: 'engine-session', tag: 'omp' })).toEqual({
      status: 'skipped',
      reason: 'non-linux',
    });
    expect(win.execCommand).not.toHaveBeenCalled();

    const testEnv = makeIsolator({ isTestEnv: true });
    expect(await testEnv.isolator.isolate({ pid: 2000, kind: 'engine-session', tag: 'omp' })).toEqual({
      status: 'skipped',
      reason: 'test-env',
    });
    expect(testEnv.execCommand).not.toHaveBeenCalled();

    const badPid = makeIsolator();
    expect(await badPid.isolator.isolate({ pid: undefined, kind: 'engine-session' })).toEqual({
      status: 'skipped',
      reason: 'invalid-pid',
    });
    expect(await badPid.isolator.isolate({ pid: 1, kind: 'engine-session' })).toEqual({
      status: 'skipped',
      reason: 'invalid-pid',
    });
    expect(badPid.execCommand).not.toHaveBeenCalled();
  });

  it('configures parent slice once across concurrent spawns and isolates each child via busctl', async () => {
    const { isolator, execCommand, writeOomScoreAdj } = makeIsolator();

    const [r1, r2] = await Promise.all([
      isolator.isolate({ pid: 1111, kind: 'engine-session', tag: 'omp' }),
      isolator.isolate({ pid: 2222, kind: 'engine-host', tag: 'opencode' }),
    ]);

    expect(r1).toMatchObject({ status: 'isolated', unitName: 'app-cyberslots-engine-omp-1111-1.scope' });
    expect(r2).toMatchObject({ status: 'isolated', unitName: 'app-cyberslots-engine-opencode-2222-2.scope' });
    expect(writeOomScoreAdj).toHaveBeenCalledWith(1111, 200);
    expect(writeOomScoreAdj).toHaveBeenCalledWith(2222, 150);

    const systemctlCalls = execCommand.mock.calls.filter(([file]) => file === 'systemctl');
    const busctlCalls = execCommand.mock.calls.filter(([file]) => file === 'busctl');
    expect(systemctlCalls).toHaveLength(1);
    expect(systemctlCalls[0]?.[1]).toEqual(
      expect.arrayContaining(['--user', 'set-property', '--runtime', ENGINE_SLICE_NAME]),
    );
    expect(busctlCalls).toHaveLength(2);
  });

  it('does not latch systemdUnavailable when a short-lived child exited before StartTransientUnit', async () => {
    let call = 0;
    const { isolator, execCommand } = makeIsolator({
      execCommand: vi.fn(async (file) => {
        if (file === 'systemctl') return { ok: true, stderr: '' };
        call += 1;
        if (call === 1) return { ok: false, stderr: 'No such process' };
        return { ok: true, stderr: '' };
      }),
    });

    const first = await isolator.isolate({ pid: 3333, kind: 'engine-session', tag: 'claude' });
    expect(first).toEqual({
      status: 'failed',
      unitName: 'app-cyberslots-engine-claude-3333-1.scope',
      reason: 'child-exited',
    });

    const second = await isolator.isolate({ pid: 4444, kind: 'engine-session', tag: 'claude' });
    expect(second).toMatchObject({ status: 'isolated' });
    expect(execCommand.mock.calls.filter(([f]) => f === 'busctl')).toHaveLength(2);
  });

  it('Harness slice 上限配置失败必须 degraded，不能伪报 isolated', async () => {
    const { isolator, execCommand } = makeIsolator({
      env: { CS_TEST_HARNESS: '1', CS_HARNESS_PROFILE_DIR: '/tmp/harness-profile' },
      execCommand: async (file) => file === 'systemctl' ? { ok: false, stderr: 'permission denied' } : { ok: true, stderr: '' },
    });
    const result = await isolator.isolate({ pid: 3333, kind: 'engine-session', tag: 'omp' });
    expect(result).toMatchObject({ status: 'degraded', reason: 'slice-caps-failed' });
    const busctl = execCommand.mock.calls.find(([file]) => file === 'busctl');
    expect(busctl?.[1].join(' ')).toContain('app-cyberslots-dev-');
    expect(busctl?.[1].join(' ')).not.toContain(ENGINE_SLICE_NAME);
  });

  it('latches systemdUnavailable once when busctl/user bus is missing so later spawns have zero overhead', async () => {
    const { isolator, execCommand } = makeIsolator({
      execCommand: vi.fn(async () => ({ ok: false, stderr: 'Failed to connect to user scope bus', code: 'ENOENT' })),
    });

    const first = await isolator.isolate({ pid: 5555, kind: 'engine-session', tag: 'codex' });
    expect(first).toEqual({ status: 'skipped', reason: 'systemd-unavailable' });

    const callsAfterFirst = execCommand.mock.calls.length;
    const second = await isolator.isolate({ pid: 6666, kind: 'engine-session', tag: 'codex' });
    expect(second).toEqual({ status: 'skipped', reason: 'systemd-unavailable' });
    expect(execCommand.mock.calls.length).toBe(callsAfterFirst);
    expect(log.info).toHaveBeenCalledTimes(1);
  });
});
