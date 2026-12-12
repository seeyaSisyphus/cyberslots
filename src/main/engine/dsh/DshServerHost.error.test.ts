import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

const dshSpawnMocks = vi.hoisted(() => ({
  spawnOverride: undefined as ((...args: unknown[]) => unknown) | undefined,
  mockResolve: false,
  isolate: vi.fn(async () => ({ status: 'skipped' as const, reason: 'test-env' as const })),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (...args: unknown[]) =>
      dshSpawnMocks.spawnOverride
        ? dshSpawnMocks.spawnOverride(...args)
        : (actual.spawn as (...a: unknown[]) => unknown)(...args),
  };
});
vi.mock('./resolveDsh', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./resolveDsh')>();
  return {
    ...actual,
    isDshLaunchAvailable: async (input: unknown) =>
      dshSpawnMocks.mockResolve ? true : actual.isDshLaunchAvailable(input as Parameters<typeof actual.isDshLaunchAvailable>[0]),
    assertDshProtocolVersion: async (input: unknown) =>
      dshSpawnMocks.mockResolve ? undefined : actual.assertDshProtocolVersion(input as Parameters<typeof actual.assertDshProtocolVersion>[0]),
    resolveDshLaunch: (input: unknown, args: string[]) =>
      dshSpawnMocks.mockResolve
        ? { command: 'dsh', args, cwd: '.', label: 'dsh', requiresNodeCheck: false }
        : actual.resolveDshLaunch(input as Parameters<typeof actual.resolveDshLaunch>[0], args),
  };
});
vi.mock('../../platform/parentWatchdog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../platform/parentWatchdog')>();
  return {
    ...actual,
    spawnParentWatchdog: (...args: unknown[]) =>
      dshSpawnMocks.mockResolve
        ? Object.assign(new EventEmitter(), {
            pid: 8899,
            stdin: new PassThrough(),
            stderr: new PassThrough(),
            kill: vi.fn(),
          })
        : (actual.spawnParentWatchdog as (...a: unknown[]) => unknown)(...args),
  };
});
vi.mock('../../platform/linuxChildIsolation', () => ({
  isolateLinuxChildProcess: dshSpawnMocks.isolate,
}));

import { MemoryChildProcess } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
import { EngineStartError, attributeStartupError } from '../engineError';
import { DshCatalogService } from './DshCatalog';
import { DshServerHost, formatDshStderrTail, type DshServerInfo } from './DshServerHost';

describe('DSH stderr 首尾保留', () => {
  it('长 Node stack 必须保留根因首行，而不是只剩栈尾', () => {
    const lines = [
      'node:internal/process/esm_loader:40',
      "Error: dsh: failed to parse overlay /tmp/x/cordis.patch.yml: YAMLException: unexpected end of the stream within a flow collection (2:1)",
      '    at parsePatchList (file:///app-boot/index.js:3564:9)',
      '    at loadOverlayPatches (file:///app-boot/index.js:3534:17)',
      '    at collectConfigDumpLayers (file:///dsh/dump-config.js:56:14)',
      '    at runDumpConfig (file:///dsh/dump-config.js:26:17)',
      '    at runCli (file:///dsh/bin.js:241:4)',
      '    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)',
      'Node.js v24.20.0',
    ];
    const out = formatDshStderrTail(lines);
    expect(out).toContain('failed to parse overlay');
    expect(out).toContain('YAMLException');
    expect(out).toContain('Node.js v24.20.0');
  });

  it('插件诊断的缩进 Error 根因不得被末 6 行吞掉', () => {
    const root = '    Error: atomic-write: timed out waiting for the writer lock at /home/user/.dsh/.credentials.yaml.lock';
    const out = formatDshStderrTail([
      'Failed plugins (1):',
      '  connection (required)',
      root,
      '        at withFileLock (file:///dsh-atomic-write/lib/index.js:208:37)',
      'Plugins waiting for services (6):',
      '  session-log-download  connection',
      '  open-in-app           connection',
      '  directory-picker      connection',
      '  session-controller    fileUploads',
      '  file-upload           connection',
      '  ui-deliverables       connection, sessionController',
    ]);
    expect(out.split('\n')[0]).toBe(root);
    expect(out).toContain('ui-deliverables');
  });

  it('没有根因行时退化为末 6 行', () => {
    const out = formatDshStderrTail(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    expect(out.split('\n')).toEqual(['b', 'c', 'd', 'e', 'f', 'g']);
  });
});

describe('DSH 启动错误归因', () => {
  it('就绪前退出即使发生在 build 阶段也归 engine/ready，并保留 stderr 根因', async () => {
    const host = Object.create(DshServerHost.prototype) as DshServerHost;
    Object.assign(host, {
      stderrTail: ['    Error: atomic-write: timed out waiting for the writer lock'],
    });
    const waitReadyLine = Reflect.get(host, 'waitReadyLine');
    if (typeof waitReadyLine !== 'function') throw new Error('waitReadyLine 不可调用');
    const child = new MemoryChildProcess('dsh');
    const pending: Promise<string> = waitReadyLine.call(host, child);
    child.emitExit(1);
    const error = await pending.then(
      () => { throw new Error('提前退出不应就绪'); },
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(EngineStartError);
    if (!(error instanceof EngineStartError)) return;
    const attribution = attributeStartupError(error, 'build');
    expect(attribution.detail).toMatchObject({
      source: 'engine',
      cause: 'engine',
      phase: 'ready',
      code: 'engine.startup',
    });
    expect(attribution.fullMessage).toContain('atomic-write: timed out waiting for the writer lock');
  });
});

describe('DSH 宿主换代', () => {
  function hostWithRetiring(child: ChildProcess): { host: DshServerHost; starts: () => number } {
    const host = Object.create(DshServerHost.prototype) as DshServerHost;
    let starts = 0;
    Object.assign(host, {
      info: undefined,
      child: undefined,
      starting: undefined,
      retiring: child,
      start: async (): Promise<DshServerInfo> => {
        starts++;
        return { origin: 'http://127.0.0.1:1', gen: 2 };
      },
    });
    return { host, starts: () => starts };
  }

  it('旧进程实际退出前 ensure 不得启动新宿主', async () => {
    const child = new MemoryChildProcess('dsh');
    const { host, starts } = hostWithRetiring(child);

    const pending = host.ensure();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(starts()).toBe(0);

    child.emitExit(0, null);
    await expect(pending).resolves.toEqual({ origin: 'http://127.0.0.1:1', gen: 2 });
    expect(starts()).toBe(1);
  });

  it('旧进程超时未退出则拒绝换代，绝不双宿主并行', async () => {
    vi.useFakeTimers();
    try {
      const child = new MemoryChildProcess('dsh');
      const { host, starts } = hostWithRetiring(child);

      const outcome = host.ensure().then(
        () => ({ kind: 'resolved' as const }),
        (error: unknown) => ({ kind: 'rejected' as const, error }),
      );
      await vi.advanceTimersByTimeAsync(10_000);
      const settled = await outcome;
      expect(settled.kind).toBe('rejected');
      if (settled.kind === 'rejected') expect(String(settled.error)).toMatch(/尚未退出|still running/);
      expect(starts()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('DSH 跨重启回收生命周期', () => {
  it('已识别孤儿回收失败时，严格模式阻止新宿主接管', async () => {
    const host = Object.create(DshServerHost.prototype) as DshServerHost;
    Object.assign(host, {
      registry: { sweep: async () => ({ reclaimed: 0, failed: 1, blocked: 1 }) },
    });

    await expect(host.reclaimOrphanedServers(true)).rejects.toThrow(/未能安全回收|could not be reclaimed/);
    await expect(host.reclaimOrphanedServers()).resolves.toBe(0);
  });

  it('stop 的 reset 不提前注销台账，退出事件才可删除', () => {
    const host = Object.create(DshServerHost.prototype) as DshServerHost;
    const unregister = vi.fn();
    Object.assign(host, {
      unregisterRegistry: unregister,
      stopWatchdog: () => undefined,
      closeWs: () => undefined,
      exitListeners: new Set(),
      generation: 0,
    });

    // 私有 reset 只用 Reflect 触发，避免新增 `as unknown as` 旁路身份。
    const reset = Reflect.get(host, 'reset');
    if (typeof reset !== 'function') throw new Error('reset 不可调用');
    reset.call(host);
    expect(unregister).not.toHaveBeenCalled();
  });

  it('closeWs 在 WebSocket CONNECTING 阶段终止连接且吞掉关闭期 error，不触发 uncaughtException', () => {
    const host = Object.create(DshServerHost.prototype) as DshServerHost;
    class FakeConnectingWs extends EventEmitter {
      readyState = WebSocket.CONNECTING;
      terminated = false;
      closed = false;
      terminate(): void {
        this.terminated = true;
        // 复现 ws 库在 CONNECTING 期间关闭时触发的错误事件：若未挂 error 监听会直接抛异常。
        this.emit('error', new Error('WebSocket was closed before the connection was established'));
      }
      close(): void {
        this.closed = true;
        this.emit('error', new Error('WebSocket was closed before the connection was established'));
      }
    }
    const fakeWs = new FakeConnectingWs();
    fakeWs.on('error', () => undefined);
    Object.assign(host, {
      ws: fakeWs,
      wsRetry: undefined,
      wsGen: 1,
      eventsClientId: 'c1',
      followStreams: new Map(),
      waterfallSessions: new Map(),
    });

    const closeWs = Reflect.get(host, 'closeWs');
    if (typeof closeWs !== 'function') throw new Error('closeWs 不可调用');
    expect(() => closeWs.call(host)).not.toThrow();
    expect(fakeWs.terminated).toBe(true);
    expect(fakeWs.closed).toBe(false);
  });

  it('未安装 dsh CLI 时 ensure 直接报 cli.not-found 不 spawn 子进程，DshCatalogService 返回降级目录不抛错', async () => {
    const missingCli = `/nonexistent-cyberslots-dsh-${Date.now()}/bin/dsh`;
    const host = new DshServerHost({ cliPath: missingCli }, undefined, { warmProbe: false });

    const error = await host.ensure().then(
      () => { throw new Error('未安装 dsh 不应就绪'); },
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(EngineStartError);
    if (error instanceof EngineStartError) {
      expect(error.detail).toMatchObject({
        source: 'client',
        cause: 'environment',
        phase: 'spawn',
        code: 'cli.not-found',
      });
    }
    expect(Reflect.get(host, 'child')).toBeUndefined();

    const catalogService = new DshCatalogService(host, () => ({ cliPath: missingCli }));
    const catalog = await catalogService.get();
    expect(catalog.models).toEqual([]);
    expect(catalog.presets.length).toBeGreaterThan(0);
    expect(catalog.error).toBeTruthy();
  });

  it('spawn 后触发 Linux 子进程 cgroup 隔离（engine-host / dsh）', async () => {
    dshSpawnMocks.mockResolve = true;
    dshSpawnMocks.isolate.mockClear();
    const fakeChild = Object.assign(new EventEmitter(), {
      pid: 8801,
      exitCode: null as number | null,
      killed: false,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => true),
    });
    dshSpawnMocks.spawnOverride = () => {
      queueMicrotask(() => fakeChild.emit('exit', 1, null));
      return fakeChild;
    };
    const host = new DshServerHost({}, undefined, { warmProbe: false });
    try {
      await host.ensure().catch(() => undefined);
      expect(dshSpawnMocks.isolate).toHaveBeenCalledWith({
        pid: 8801,
        kind: 'engine-host',
        tag: 'dsh',
      });
    } finally {
      dshSpawnMocks.mockResolve = false;
      dshSpawnMocks.spawnOverride = undefined;
      host.stop();
    }
  });
});
