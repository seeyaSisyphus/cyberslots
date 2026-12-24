import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

const dshSpawnMocks = vi.hoisted(() => ({
  spawnOverride: undefined as ((...args: unknown[]) => unknown) | undefined,
  mockResolve: false,
  mockShell: false,
  mockInstallType: undefined as string | undefined,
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
        ? {
            command: 'dsh',
            args,
            cwd: '.',
            label: 'dsh',
            requiresNodeCheck: false,
            ...(dshSpawnMocks.mockShell ? { shell: true } : {}),
            ...(dshSpawnMocks.mockInstallType ? { installType: dshSpawnMocks.mockInstallType } : {}),
          }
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
// Windows 下 killEngineTree 走 spawn('taskkill', ...)，不 mock 会被上面的 spawnOverride 吞掉：
// 既虚增 spawnCount，又让 fake child 永远收不到 kill()/exit 触发 10s awaitRetirement 超时。
vi.mock('../killTree', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../killTree')>();
  const { mockKillEngineTree } = await import('../../../../test/helpers/killTreeMock');
  return {
    ...actual,
    killEngineTree: mockKillEngineTree,
  };
});

import { MemoryChildProcess } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
import { compatAudit } from '../compatAudit';
import { EngineStartError, attributeStartupError } from '../engineError';
import { DshCatalogService } from './DshCatalog';
import { DshHostRegistry } from './dshHostRegistry';
import { DshServerHost, formatDshStderrTail, type DshServerInfo } from './DshServerHost';
import { dshResolveInput } from './resolveDsh';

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

  it('同一份 dshResolveInput 重复 ensure 不触发换代；漏 presetPatchDir 的漂移输入才会 stop', async () => {
    const input = dshResolveInput({ dshCliPath: '/opt/dsh', dshSourceDir: '/src/dsh' }, '/data/user');
    expect(input.presetPatchDir).toBe(join('/data/user', 'dsh'));

    const host = new DshServerHost(input, undefined, { warmProbe: false });
    const info: DshServerInfo = { origin: 'http://127.0.0.1:1', gen: 1 };
    const stop = vi.fn();
    Object.assign(host, { info, child: {} as ChildProcess, stop });

    await expect(
      host.ensure(dshResolveInput({ dshCliPath: '/opt/dsh', dshSourceDir: '/src/dsh' }, '/data/user')),
    ).resolves.toBe(info);
    expect(stop).not.toHaveBeenCalled();

    await host.ensure({ cliPath: '/opt/dsh', sourceDir: '/src/dsh' });
    expect(stop).toHaveBeenCalledTimes(1);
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
      queueMicrotask(() => {
        fakeChild.emit('exit', 1, null);
        fakeChild.emit('close', 1, null);
      });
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

describe('DSH MCP 桥接 overlay 降级链、health 握手与 onHostRetired', () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.useRealTimers();
    dshSpawnMocks.mockResolve = false;
    dshSpawnMocks.mockShell = false;
    dshSpawnMocks.mockInstallType = undefined;
    dshSpawnMocks.spawnOverride = undefined;
    vi.unstubAllGlobals();
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  function makeLiveChild(onSpawn: (child: EventEmitter & { exitCode: number | null; stdout: PassThrough; stderr: PassThrough }) => void) {
    const child = Object.assign(new EventEmitter(), {
      pid: 9901,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      killed: false,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => {
        child.exitCode = 0;
        queueMicrotask(() => {
          child.emit('exit', 0, null);
          child.emit('close', 0, null);
        });
        return true;
      }),
    });
    queueMicrotask(() => onSpawn(child));
    return child;
  }

  it.each([false, true])('非 overlay 提前退出直接透出错误，不重试且不写兼容降级记录（MCP=%s）', async (withMcp) => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-dsh-host-launch-fail-'));
    dirs.push(dir);
    dshSpawnMocks.mockResolve = true;
    let spawnCount = 0;
    dshSpawnMocks.spawnOverride = () => {
      spawnCount += 1;
      return makeLiveChild((c) => {
        c.emit('exit', 1, null);
        c.stderr.once('end', () => c.emit('close', 1, null));
        c.stderr.end("'E:\\AITools\\DeepSeek' is not recognized as an internal or external command\n    at Object.<anonymous> (E:\\overlay\\dsh.js:1:1)\n");
      });
    };
    const auditEvents: string[] = [];
    const unsubscribe = compatAudit.subscribe((entry) => {
      if (entry.engine === 'dsh' && entry.kind === 'rejected-method') auditEvents.push(entry.detail);
    });
    const host = new DshServerHost({ presetPatchDir: dir }, undefined, { warmProbe: false });
    if (withMcp) host.setMcpBridgeProvider(async () => true);
    try {
      await expect(host.ensure()).rejects.toThrow(/not recognized/);
      expect(spawnCount).toBe(1);
      expect(auditEvents).toEqual([]);
    } finally {
      host.stop();
      unsubscribe();
    }
  });

  it('Windows shell 启动在 DSH host 边界完成转义', async () => {
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    dshSpawnMocks.mockResolve = true;
    dshSpawnMocks.mockShell = true;
    let command = '';
    let args: string[] = [];
    let shell = false;
    dshSpawnMocks.spawnOverride = (cmd: unknown, spawnArgs: unknown, opts: unknown) => {
      command = String(cmd);
      args = spawnArgs as string[];
      shell = (opts as { shell?: boolean }).shell === true;
      return makeLiveChild((c) => c.stdout.write('dsh web: http://127.0.0.1:3080/?token=ok\n'));
    };
    vi.stubGlobal('fetch', async () => new Response(null, { status: 303, headers: { 'set-cookie': 'dsh-auth-1=abc; Path=/' } }));
    const host = new DshServerHost({}, undefined, { warmProbe: false });
    try {
      await host.ensure();
      expect(command).toMatch(/^dsh \^"web\^" \^"--port\^" \^"\d+\^" \^"--no-open\^"$/);
      expect(args).toEqual([]);
      expect(shell).toBe(true);
    } finally {
      host.stop();
      platformSpy.mockRestore();
    }
  });

  it('身份注册等待期间已 close 的进程仍按提前退出立即结算', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-dsh-host-register-race-'));
    dirs.push(dir);
    dshSpawnMocks.mockResolve = true;
    const registry = new DshHostRegistry(join(dir, 'hosts'));
    let registerStarted!: () => void;
    const registerStartedP = new Promise<void>((resolve) => {
      registerStarted = resolve;
    });
    let releaseRegister!: () => void;
    const registerGate = new Promise<void>((resolve) => {
      releaseRegister = resolve;
    });
    vi.spyOn(registry, 'register').mockImplementation(async () => {
      registerStarted();
      await registerGate;
      return () => undefined;
    });
    let spawned!: ReturnType<typeof makeLiveChild>;
    let spawnCount = 0;
    dshSpawnMocks.spawnOverride = () => {
      spawnCount += 1;
      spawned = makeLiveChild(() => undefined);
      return spawned;
    };
    const host = new DshServerHost({ presetPatchDir: dir }, registry, { warmProbe: false });
    try {
      const pending = host.ensure();
      await registerStartedP;
      spawned.exitCode = 1;
      spawned.emit('exit', 1, null);
      spawned.stderr.once('end', () => spawned.emit('close', 1, null));
      spawned.stderr.end('command not found\n');
      releaseRegister();
      await expect(pending).rejects.toThrow(/exited early|提前退出/);
      expect(spawnCount).toBe(1);
    } finally {
      releaseRegister();
      host.stop();
    }
  });

  it.each([
    { label: 'overlay 解析', errorLine: 'Error: dsh: failed to parse overlay /tmp/cs-presets.patch.yml: bad yaml' },
    { label: '补丁文件', errorLine: "Error: ENOENT: no such file or directory, open '/tmp/cs-presets.patch.yml'" },
  ])('exit 后才排空 $label 错误时仍识别并降级', async ({ errorLine }) => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-dsh-host-overlay-'));
    dirs.push(dir);
    dshSpawnMocks.mockResolve = true;
    const spawnArgs: string[][] = [];
    dshSpawnMocks.spawnOverride = (_cmd: unknown, args: unknown) => {
      const argList = args as string[];
      spawnArgs.push(argList);
      if (spawnArgs.length === 1) {
        return makeLiveChild((c) => {
          c.emit('exit', 1, null);
          c.stderr.once('end', () => c.emit('close', 1, null));
          const splitAt = Math.floor(errorLine.length / 2);
          const stack = Array.from({ length: 50 }, (_, index) => `    at frame${index} (/tmp/dsh.js:${index + 1}:1)`).join('\n');
          c.stderr.write(errorLine.slice(0, splitAt));
          c.stderr.end(`${errorLine.slice(splitAt)}\n${stack}\n`);
        });
      }
      const portIdx = argList.indexOf('--port');
      const port = portIdx >= 0 ? argList[portIdx + 1] : '3080';
      return makeLiveChild((c) => c.stdout.write(`dsh web: http://127.0.0.1:${port}/?token=ok\n`));
    };
    vi.stubGlobal('fetch', async () => new Response(null, { status: 303, headers: { 'set-cookie': 'dsh-auth-1=abc; Path=/' } }));
    const auditEvents: string[] = [];
    const unsubscribe = compatAudit.subscribe((entry) => {
      if (entry.engine === 'dsh' && entry.kind === 'rejected-method') auditEvents.push(entry.detail);
    });
    const host = new DshServerHost({ presetPatchDir: dir }, undefined, { warmProbe: false });
    try {
      await expect(host.ensure()).resolves.toMatchObject({ gen: 1 });
      expect(spawnArgs).toHaveLength(2);
      expect(spawnArgs[0]!.filter((arg) => arg === '--patch')).toHaveLength(1);
      expect(spawnArgs[1]!.includes('--patch')).toBe(false);
      expect(auditEvents).toEqual(['preset-patch-overlay']);
    } finally {
      host.stop();
      unsubscribe();
    }
  });

  it.each(['return-false', 'throw'] as const)('MCP provider %s 时仅摘除 MCP，不阻断 DSH 启动', async (mode) => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-dsh-host-mcp-unavailable-'));
    dirs.push(dir);
    dshSpawnMocks.mockResolve = true;
    const spawnArgs: string[][] = [];
    dshSpawnMocks.spawnOverride = (_cmd: unknown, args: unknown) => {
      const argList = args as string[];
      spawnArgs.push(argList);
      const portIdx = argList.indexOf('--port');
      const port = portIdx >= 0 ? argList[portIdx + 1] : '3080';
      return makeLiveChild((c) => c.stdout.write(`dsh web: http://127.0.0.1:${port}/?token=ok\n`));
    };
    vi.stubGlobal('fetch', async () => new Response(null, { status: 303, headers: { 'set-cookie': 'dsh-auth-1=abc; Path=/' } }));
    const auditEvents: string[] = [];
    const unsubscribe = compatAudit.subscribe((entry) => {
      if (entry.engine === 'dsh' && entry.kind === 'rejected-method') auditEvents.push(entry.detail);
    });
    const host = new DshServerHost({ presetPatchDir: dir }, undefined, { warmProbe: false });
    host.setMcpBridgeProvider(async () => {
      if (mode === 'throw') throw new Error('gateway unavailable');
      return false;
    });
    try {
      await expect(host.ensure()).resolves.toMatchObject({ gen: 1 });
      expect(spawnArgs).toHaveLength(1);
      expect(spawnArgs[0]!.filter((arg) => arg === '--patch')).toHaveLength(1);
      expect(spawnArgs[0]!.some((arg) => arg.endsWith('cs-presets.patch.yml'))).toBe(true);
      expect(host.isMcpBridgeReady()).toBe(false);
      expect(auditEvents).toEqual([]);
    } finally {
      host.stop();
      unsubscribe();
    }
  });

  it('双 --patch 失败先摘除 preset 保 MCP overlay，且 csMcp/health 握手成功后置 isMcpBridgeReady=true；reset 广播 retiredGen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-dsh-host-mcp-'));
    dirs.push(dir);
    dshSpawnMocks.mockResolve = true;

    const spawnCalls: Array<{ args: string[]; hostGenEnv?: string }> = [];
    const preparedGens: number[] = [];
    dshSpawnMocks.spawnOverride = (_cmd: unknown, args: unknown, opts: unknown) => {
      const argList = args as string[];
      const env = (opts as { env?: Record<string, string> })?.env;
      spawnCalls.push({ args: argList, hostGenEnv: env?.CS_DSH_MCP_HOST_GEN });
      // 第 1 次双 patch 明确被引擎拒绝，第 2 次仅 MCP patch 成功
      if (spawnCalls.length === 1) {
        return makeLiveChild((c) => {
          c.emit('exit', 1, null);
          c.stderr.once('end', () => c.emit('close', 1, null));
          c.stderr.end("Error: unknown option '--patch'\n");
        });
      }
      const portIdx = argList.indexOf('--port');
      const port = portIdx >= 0 ? argList[portIdx + 1] : '3080';
      return makeLiveChild((c) => {
        c.stdout.write(`dsh web: http://127.0.0.1:${port}/?token=test-tok\n`);
      });
    };

    const healthGens: number[] = [];
    vi.stubGlobal('fetch', async (url: unknown, init?: { body?: unknown }) => {
      const s = String(url);
      if (s.includes('/?token=')) {
        return new Response(null, { status: 303, headers: { 'set-cookie': 'dsh-auth-1=abc; Path=/' } });
      }
      const req = JSON.parse(String(init?.body)) as { rpcId: string; method: string; payload: { args: { hostGen: number } } };
      if (req.method === 'csMcp/health') {
        healthGens.push(req.payload.args.hostGen);
        return new Response(
          JSON.stringify({
            type: 'server-response',
            rpcId: req.rpcId,
            result: { ok: true, value: { ok: true, bridgeVersion: 1, hostGen: req.payload.args.hostGen, matched: true } },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ type: 'server-response', rpcId: req.rpcId, result: { ok: true, value: {} } }), { status: 200 });
    });

    const host = new DshServerHost({ presetPatchDir: dir }, undefined, { warmProbe: false });
    host.setMcpBridgeProvider(async (upcomingGen) => {
      preparedGens.push(upcomingGen);
      return true;
    });
    const retired: number[] = [];
    host.onHostRetired((gen) => retired.push(gen));

    const info = await host.ensure();
    expect(spawnCalls).toHaveLength(2);
    // 第 1 次带双 --patch（preset + mcp），第 2 次只带 mcp（不静默丢 MCP）
    expect(spawnCalls[0]!.args.filter((a) => a === '--patch')).toHaveLength(2);
    expect(spawnCalls[1]!.args.filter((a) => a === '--patch')).toHaveLength(1);
    expect(spawnCalls[1]!.args.some((a) => a.endsWith('cs-mcp.patch.yml'))).toBe(true);
    // 第 2 次 spawn 传入的 CS_DSH_MCP_HOST_GEN 与最终 info.gen 及 csMcp/health 严格一致
    expect(spawnCalls[1]!.hostGenEnv).toBe(String(info.gen));
    expect(preparedGens.at(-1)).toBe(info.gen);
    expect(healthGens).toEqual([info.gen]);
    expect(host.isMcpBridgeReady()).toBe(true);

    host.stop();
    expect(host.isMcpBridgeReady()).toBe(false);
    expect(retired).toContain(info.gen);
  });

  it('csMcp/health 握手失败时 isMcpBridgeReady 保持 false（不伪称可用）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-dsh-host-mcp-fail-'));
    dirs.push(dir);
    dshSpawnMocks.mockResolve = true;

    dshSpawnMocks.spawnOverride = (_cmd: unknown, args: unknown) => {
      const argList = args as string[];
      const portIdx = argList.indexOf('--port');
      const port = portIdx >= 0 ? argList[portIdx + 1] : '3080';
      return makeLiveChild((c) => {
        c.stdout.write(`dsh web: http://127.0.0.1:${port}/?token=test-tok\n`);
      });
    };

    vi.stubGlobal('fetch', async (url: unknown, init?: { body?: unknown }) => {
      const s = String(url);
      if (s.includes('/?token=')) {
        return new Response(null, { status: 303, headers: { 'set-cookie': 'dsh-auth-1=abc; Path=/' } });
      }
      const req = JSON.parse(String(init?.body)) as { rpcId: string; method: string };
      if (req.method === 'csMcp/health') {
        return new Response(
          JSON.stringify({
            type: 'server-response',
            rpcId: req.rpcId,
            result: { ok: false, error: { code: 'gateway/invocation-unavailable', message: 'not loaded' } },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ type: 'server-response', rpcId: req.rpcId, result: { ok: true, value: {} } }), { status: 200 });
    });

    const host = new DshServerHost({ presetPatchDir: dir }, undefined, { warmProbe: false });
    host.setMcpBridgeProvider(async () => true);
    await host.ensure();
    expect(host.isMcpBridgeReady()).toBe(false);
    host.stop();
  });

  it('csMcp/health 握手期间并发 stop()：不写回过期 mcpBridgeReady/info、不触发冗余 fallback spawn、且退役未提交 attemptGen token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-dsh-host-mcp-race-'));
    dirs.push(dir);
    dshSpawnMocks.mockResolve = true;

    let spawnCount = 0;
    dshSpawnMocks.spawnOverride = (_cmd: unknown, args: unknown) => {
      spawnCount += 1;
      const argList = args as string[];
      const portIdx = argList.indexOf('--port');
      const port = portIdx >= 0 ? argList[portIdx + 1] : '3080';
      return makeLiveChild((c) => {
        c.stdout.write(`dsh web: http://127.0.0.1:${port}/?token=test-tok\n`);
      });
    };

    let healthStarted!: () => void;
    const healthStartedP = new Promise<void>((r) => {
      healthStarted = r;
    });
    let releaseHealth!: () => void;
    const healthReleaseP = new Promise<void>((r) => {
      releaseHealth = r;
    });
    const healthGens: number[] = [];

    vi.stubGlobal('fetch', async (url: unknown, init?: { body?: unknown }) => {
      const s = String(url);
      if (s.includes('/?token=')) {
        return new Response(null, { status: 303, headers: { 'set-cookie': 'dsh-auth-1=abc; Path=/' } });
      }
      const req = JSON.parse(String(init?.body)) as { rpcId: string; method: string; payload: { args: { hostGen: number } } };
      if (req.method === 'csMcp/health') {
        healthGens.push(req.payload.args.hostGen);
        healthStarted();
        await healthReleaseP;
        return new Response(
          JSON.stringify({
            type: 'server-response',
            rpcId: req.rpcId,
            result: { ok: true, value: { ok: true, bridgeVersion: 1, hostGen: req.payload.args.hostGen, matched: true } },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ type: 'server-response', rpcId: req.rpcId, result: { ok: true, value: {} } }), { status: 200 });
    });

    const host = new DshServerHost({ presetPatchDir: dir }, undefined, { warmProbe: false });
    const preparedGens: number[] = [];
    const retiredGens: number[] = [];
    host.setMcpBridgeProvider(async (upcomingGen) => {
      preparedGens.push(upcomingGen);
      return true;
    });
    host.onHostRetired((gen) => retiredGens.push(gen));

    const ensurePromise = host.ensure();
    await healthStartedP;
    host.stop();
    releaseHealth();

    await expect(ensurePromise).rejects.toThrow(/stopped|superseded/i);
    expect(spawnCount).toBe(1);
    expect(preparedGens).toEqual([1]);
    expect(healthGens).toEqual([1]);
    expect(host.isMcpBridgeReady()).toBe(false);
    expect(host.running).toBe(false);
    expect(host.conn()).toBeUndefined();
    expect(retiredGens).toContain(1);
  });

  it('区分「子进程崩溃退出」与「显式 stop()」：exchangeCookie 途中退出不走 overlay 降级；waitReadyLine 途中 stop() 绝不拉起多余进程；ensure(newInput) 重启并返回新 Promise', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-dsh-host-mcp-exit-'));
    dirs.push(dir);
    dshSpawnMocks.mockResolve = true;

    // 1) 子进程在 exchangeCookie 期间自发退出 → overlay 已加载，直接报认证握手失败且不重试
    let spawnCount = 0;
    let firstChildExit!: () => void;
    let cookieStarted!: () => void;
    const cookieStartedP = new Promise<void>((r) => {
      cookieStarted = r;
    });
    let releaseFirstCookie!: () => void;
    const firstCookieGate = new Promise<void>((r) => {
      releaseFirstCookie = r;
    });
    dshSpawnMocks.spawnOverride = (_cmd: unknown, args: unknown) => {
      spawnCount += 1;
      const argList = args as string[];
      const portIdx = argList.indexOf('--port');
      const port = portIdx >= 0 ? argList[portIdx + 1] : '3080';
      return makeLiveChild((c) => {
        c.stdout.write(`dsh web: http://127.0.0.1:${port}/?token=test-tok\n`);
        if (spawnCount === 1) {
          firstChildExit = () => {
            c.emit('exit', 1, null);
            c.emit('close', 1, null);
          };
        }
      });
    };
    let tokenCalls = 0;
    vi.stubGlobal('fetch', async (url: unknown, init?: { body?: unknown }) => {
      const s = String(url);
      if (s.includes('/?token=')) {
        tokenCalls += 1;
        if (tokenCalls === 1) {
          cookieStarted();
          await firstCookieGate;
        }
        return new Response(null, { status: 303, headers: { 'set-cookie': 'dsh-auth-1=abc; Path=/' } });
      }
      const req = JSON.parse(String(init?.body)) as { rpcId: string; method: string; payload: { args: { hostGen: number } } };
      if (req.method === 'csMcp/health') {
        return new Response(
          JSON.stringify({
            type: 'server-response',
            rpcId: req.rpcId,
            result: { ok: true, value: { ok: true, bridgeVersion: 1, hostGen: req.payload.args.hostGen, matched: true } },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ type: 'server-response', rpcId: req.rpcId, result: { ok: true, value: {} } }), { status: 200 });
    });

    const host = new DshServerHost({ presetPatchDir: dir }, undefined, { warmProbe: false });
    const exitSpy = vi.fn();
    host.onExit(exitSpy);
    host.setMcpBridgeProvider(async () => true);
    const infoP = host.ensure();
    await cookieStartedP;
    firstChildExit();
    releaseFirstCookie();
    await expect(infoP).rejects.toThrow(/auth (?:exchange aborted|handshake)/);
    expect(spawnCount).toBe(1);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(host.isMcpBridgeReady()).toBe(false);
    host.stop();

    // 2) waitReadyLine 途中调用 stop() → 只 spawn 1 次，退役 token，随后同输入 ensure() 必须重新启动而非加入报废 Promise
    spawnCount = 0;
    let readyWaitSpawned!: () => void;
    const readyWaitSpawnedP = new Promise<void>((r) => {
      readyWaitSpawned = r;
    });
    let firstStopChild!: { kill: ReturnType<typeof vi.fn> };
    dshSpawnMocks.spawnOverride = (_cmd: unknown, args: unknown) => {
      spawnCount += 1;
      const argList = args as string[];
      const portIdx = argList.indexOf('--port');
      const port = portIdx >= 0 ? argList[portIdx + 1] : '3080';
      if (spawnCount === 1) {
        const c = makeLiveChild(() => {
          readyWaitSpawned();
        });
        firstStopChild = c;
        return c;
      }
      return makeLiveChild((c) => c.stdout.write(`dsh web: http://127.0.0.1:${port}/?token=ok\n`));
    };
    const host2 = new DshServerHost({ presetPatchDir: dir }, undefined, { warmProbe: false });
    const retired2: number[] = [];
    host2.onHostRetired((g) => retired2.push(g));
    host2.setMcpBridgeProvider(async () => true);
    const p2 = host2.ensure();
    await readyWaitSpawnedP;
    host2.stop();
    const p2Restart = host2.ensure();
    await expect(p2).rejects.toThrow(/stopped|superseded/i);
    const restartedInfo = await p2Restart;
    expect(restartedInfo.origin).toMatch(/^http:\/\/127\.0\.0\.1:/);
    expect(firstStopChild.kill).toHaveBeenCalled();
    expect(retired2).toContain(1);
    expect(spawnCount).toBe(2);
    host2.stop();

    // 3) ensure(newInput) 在启动中切换输入 → 不返回即将 reject 的旧 Promise，而是等旧启动结束并用 newInput 重启成功
    let s3Count = 0;
    const s3Cmds: string[] = [];
    let firstStarted!: () => void;
    const firstStartedP = new Promise<void>((r) => {
      firstStarted = r;
    });
    dshSpawnMocks.spawnOverride = (_cmd: unknown, args: unknown) => {
      s3Count += 1;
      const argList = args as string[];
      s3Cmds.push(argList.join(' '));
      const portIdx = argList.indexOf('--port');
      const port = portIdx >= 0 ? argList[portIdx + 1] : '3080';
      if (s3Count === 1) {
        return makeLiveChild(() => firstStarted());
      }
      return makeLiveChild((c) => c.stdout.write(`dsh web: http://127.0.0.1:${port}/?token=ok\n`));
    };
    const host3 = new DshServerHost({ cliPath: '/old/dsh' }, undefined, { warmProbe: false });
    const oldP = host3.ensure({ cliPath: '/old/dsh' });
    await firstStartedP;
    const newP = host3.ensure({ cliPath: '/new/dsh', presetPatchDir: dir });
    await expect(oldP).rejects.toThrow(/stopped|superseded/i);
    const newInfo = await newP;
    expect(newInfo.origin).toMatch(/^http:\/\/127\.0\.0\.1:/);
    expect(s3Count).toBe(2);
    expect(s3Cmds[1]).toContain(dir);
    host3.stop();

    // 4) start() 异步前段（reclaimOrphanedServers）期间并发 ensure(B)：绝不双拉起两个 dsh web
    let sweepStarted!: () => void;
    const sweepStartedP = new Promise<void>((r) => {
      sweepStarted = r;
    });
    let releaseSweep!: () => void;
    const sweepGate = new Promise<void>((r) => {
      releaseSweep = r;
    });
    let sweepCalls = 0;
    let s4Count = 0;
    dshSpawnMocks.spawnOverride = (_cmd: unknown, args: unknown) => {
      s4Count += 1;
      const argList = args as string[];
      const portIdx = argList.indexOf('--port');
      const port = portIdx >= 0 ? argList[portIdx + 1] : '3080';
      return makeLiveChild((c) => c.stdout.write(`dsh web: http://127.0.0.1:${port}/?token=ok\n`));
    };
    class StubHostRegistry extends DshHostRegistry {
      constructor() {
        super(dir);
      }
      override async sweep() {
        sweepCalls += 1;
        if (sweepCalls === 1) {
          sweepStarted();
          await sweepGate;
        }
        return { reclaimed: 0, failed: 0, blocked: 0 };
      }
      override async register(): Promise<() => void> {
        return () => undefined;
      }
    }
    const host4 = new DshServerHost(
      { cliPath: '/a/dsh' },
      new StubHostRegistry(),
      { warmProbe: false },
    );
    const p4A = host4.ensure({ cliPath: '/a/dsh' });
    await sweepStartedP;
    const p4B = host4.ensure({ cliPath: '/b/dsh', presetPatchDir: dir });
    releaseSweep();
    await expect(p4A).rejects.toThrow(/stopped|superseded/i);
    await p4B;
    expect(s4Count).toBe(1);
    host4.stop();
  });

  it('P2-3: remote mux close 日志记录 code、脱敏/去控/截断 reason，主动 closeWs() 不误记重连', async () => {
    const { log } = await import('../../log/logger');
    const warnSpy = vi.spyOn(log, 'warn');
    const { WebSocketServer } = await import('ws');
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((r) => wss.once('listening', () => r()));
    const wssPort = (wss.address() as { port: number }).port;
    const dir = mkdtempSync(join(tmpdir(), 'cs-dsh-host-mux-close-'));
    dirs.push(dir);
    dshSpawnMocks.mockResolve = true;
    dshSpawnMocks.spawnOverride = () =>
      makeLiveChild((c) => c.stdout.write(`dsh web: http://127.0.0.1:${wssPort}/?token=ok\n`));
    vi.stubGlobal('fetch', async (url: unknown) => {
      if (String(url).includes('/?token=')) {
        return new Response(null, { status: 303, headers: { 'set-cookie': 'dsh-auth-1=abc; Path=/' } });
      }
      return new Response(JSON.stringify({ type: 'server-response', rpcId: 'x', result: { ok: true, value: {} } }), { status: 200 });
    });

    const host = new DshServerHost({ presetPatchDir: dir }, undefined, { warmProbe: false });
    await host.ensure();
    const unsub = host.onCatalogSignal(() => undefined);
    const readWs = (): EventEmitter | undefined => Reflect.get(host, 'ws') as EventEmitter | undefined;
    const callCloseWs = (): void => {
      const fn = Reflect.get(host, 'closeWs') as () => void;
      Reflect.apply(fn, host, []);
    };
    try {
      // 等真实 openWs() 连上 wss，再通过真实 WS close 监听器触发带凭据/控制符/超长 reason 的断线
      await vi.waitFor(() => expect(readWs()).toBeDefined());
      const dirty = `Authorization: Bearer supersecret99\r\nhttps://h.example/a?token=tok999\x1b[31m\u009b31m\u009d0;evil\x07 ${'Z'.repeat(260)}`;
      readWs()!.emit('close', 1008, Buffer.from(dirty));
      const call = warnSpy.mock.calls.find((c) => c[0] === 'dsh.host' && c[1] === 'remote mux closed; reconnecting');
      expect(call).toBeDefined();
      const data = call![2] as { code?: number; reason?: string };
      expect(data.code).toBe(1008);
      expect(data.reason).toBeDefined();
      expect(data.reason!.length).toBeLessThanOrEqual(200);
      expect(data.reason).not.toContain('supersecret99');
      expect(data.reason).not.toContain('tok999');
      expect(data.reason).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);

      // 主动 closeWs() 不应记 reconnect 警告
      warnSpy.mockClear();
      const activeWs = readWs();
      callCloseWs();
      activeWs?.emit('close', 1000, Buffer.from('bye'));
      expect(warnSpy.mock.calls.some((c) => c[1] === 'remote mux closed; reconnecting')).toBe(false);
    } finally {
      unsub();
      host.stop();
      wss.close();
      warnSpy.mockRestore();
    }
  });

  it('Windows Desktop 内置运行时（bundled）空闲后自动释放，hold 租约与 follow 订阅期间保持运行，bundled→standalone 与提前退出正确清理状态', async () => {
    const { WebSocketServer } = await import('ws');
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((r) => wss.once('listening', () => r()));
    const wssPort = (wss.address() as { port: number }).port;
    const dir = mkdtempSync(join(tmpdir(), 'dsh-idle-'));
    dirs.push(dir);
    dshSpawnMocks.mockResolve = true;
    dshSpawnMocks.mockInstallType = 'bundled';
    const spawnedChildren: Array<ReturnType<typeof makeLiveChild>> = [];
    let failBeforeReady = false;
    dshSpawnMocks.spawnOverride = () => {
      const child = makeLiveChild((c) => {
        if (failBeforeReady) {
          c.exitCode = 1;
          c.emit('exit', 1, null);
          c.emit('close', 1, null);
          return;
        }
        c.stdout.write(`dsh web: http://127.0.0.1:${wssPort}/?token=ok\n`);
      });
      spawnedChildren.push(child);
      return child;
    };
    vi.stubGlobal('fetch', async () => new Response(null, { status: 303, headers: { 'set-cookie': 'dsh-auth-1=abc; Path=/' } }));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const host = new DshServerHost({ presetPatchDir: dir }, undefined, {
      warmProbe: false,
      desktopIdleReleaseMs: 1_000,
    });
    const exited: number[] = [];
    const retired: number[] = [];
    host.onExit(() => exited.push(host.gen));
    host.onHostRetired((gen) => retired.push(gen));
    const unsubSignal = host.onCatalogSignal(() => undefined);
    let unsubSession: (() => void) | undefined;
    try {
      // 1) 仅 onCatalogSignal（无 follow / 无 hold）：到点自动释放，触发 kill / onExit / onHostRetired
      const info1 = await host.ensure();
      expect(host.running).toBe(true);
      await vi.advanceTimersByTimeAsync(999);
      expect(host.running).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(host.running).toBe(false);
      expect(spawnedChildren[0]?.kill).toHaveBeenCalledTimes(1);
      expect(retired).toEqual([info1.gen]);
      expect(exited).toHaveLength(1);

      // 2) acquireDesktopHold 引用计数与幂等释放：hold 期间不得停机，归零后到点释放；重开后 gen 递增
      const releaseA = host.acquireDesktopHold();
      const releaseB = host.acquireDesktopHold();
      const info2 = await host.ensure();
      expect(info2.gen).toBeGreaterThan(info1.gen);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(host.running).toBe(true);
      releaseA();
      releaseA(); // 重复释放不得误减 B
      await vi.advanceTimersByTimeAsync(2_000);
      expect(host.running).toBe(true);
      releaseB();
      await vi.advanceTimersByTimeAsync(999);
      expect(host.running).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(host.running).toBe(false);

      // 3) 有 follow 订阅者（连本地 wss，无噪声报错）：保持运行，退订后到点释放
      await host.ensure();
      unsubSession = host.subscribeSession('ses-idle', () => undefined);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(host.running).toBe(true);
      unsubSession();
      unsubSession = undefined;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(host.running).toBe(false);

      // 4) 同实例 bundled → standalone：不再触发桌面空闲释放
      dshSpawnMocks.mockInstallType = undefined;
      await host.ensure();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(host.running).toBe(true);
      host.stop();

      // 5) bundled 子进程在 info 就绪前提前退出时，必须清空 holdsDesktopInstallation
      dshSpawnMocks.mockInstallType = 'bundled';
      failBeforeReady = true;
      await expect(host.ensure()).rejects.toThrow();
      expect(Reflect.get(host, 'holdsDesktopInstallation')).toBe(false);

      // 6) cookie 交换失败（子进程仍存活未 emit exit）时，spawnOnce catch 仍清空 holdsDesktopInstallation 并 retire
      failBeforeReady = false;
      vi.stubGlobal('fetch', async () => new Response('boom', { status: 500 }));
      let cookieSettled = false;
      const beforeSpawn = spawnedChildren.length;
      const cookieErrP = host.ensure().then(
        () => {
          cookieSettled = true;
          return undefined;
        },
        (err: unknown) => {
          cookieSettled = true;
          return err;
        },
      );
      // 先等待真实异步 I/O（写 patch + findFreePort）真正 spawn，避免在 Windows 负载下固定迭代次数耗尽；
      const spawnDeadline = Date.now() + 10_000;
      while (spawnedChildren.length === beforeSpawn && !cookieSettled && Date.now() < spawnDeadline) {
        await new Promise<void>((r) => setImmediate(r));
      }
      expect(spawnedChildren.length).toBeGreaterThan(beforeSpawn);
      // 再分步推进假时钟，覆盖 exchangeCookie 的 3×300ms 退避重试。
      for (let i = 0; i < 20 && !cookieSettled; i++) {
        await new Promise<void>((r) => setImmediate(r));
        await vi.advanceTimersByTimeAsync(350);
      }
      expect(cookieSettled).toBe(true);
      expect(await cookieErrP).toBeInstanceOf(Error);
      expect(spawnedChildren.at(-1)!.kill).toHaveBeenCalled();
      expect(Reflect.get(host, 'holdsDesktopInstallation')).toBe(false);
      expect(host.running).toBe(false);
      vi.stubGlobal('fetch', async () => new Response(null, { status: 303, headers: { 'set-cookie': 'dsh-auth-1=abc; Path=/' } }));

      // 7) 计时器已武装期间：再次 ensure() 重置倒计时；acquireDesktopHold() 取消倒计时
      await host.ensure();
      await vi.advanceTimersByTimeAsync(700);
      await host.ensure();
      await vi.advanceTimersByTimeAsync(700);
      expect(host.running).toBe(true);
      const releaseDuringArm = host.acquireDesktopHold();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(host.running).toBe(true);
      releaseDuringArm();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(host.running).toBe(false);

      // 8) stop() 的 listener 同步抛错时仍必须执行 retire(child) 且后续 ensure() 不被永久卡死
      await host.ensure();
      const childBeforeThrow = spawnedChildren.at(-1)!;
      const killBefore = childBeforeThrow.kill.mock.calls.length;
      const unsubThrow = host.onExit(() => {
        throw new Error('listener-boom');
      });
      try {
        expect(() => host.stop()).toThrow('listener-boom');
      } finally {
        unsubThrow();
      }
      expect(childBeforeThrow.kill.mock.calls.length).toBeGreaterThan(killBefore);
      await expect(host.ensure()).resolves.toBeDefined();
      expect(Reflect.get(host, 'retiring')).toBeUndefined();
    } finally {
      unsubSession?.();
      unsubSignal();
      host.stop();
      wss.close();
    }
  });
});
