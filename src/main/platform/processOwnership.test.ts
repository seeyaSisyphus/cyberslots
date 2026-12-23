import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const identityMock = vi.hoisted(() => vi.fn<() => Promise<string | undefined>>());
const spawnRegistryWatchdogMock = vi.hoisted(() => vi.fn());
vi.mock('./processIdentity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./processIdentity')>();
  return { ...actual, identity: identityMock };
});
vi.mock('./parentWatchdog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./parentWatchdog')>();
  return { ...actual, spawnDarwinRegistryWatchdog: spawnRegistryWatchdogMock };
});
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { log } from '../log/logger';
import {
  beginDarwinRegistryWatchdogShutdown,
  flushManagedChildRegistryForTest,
  getKnownManagedChildPids,
  getKnownManagedChildren,
  initManagedChildrenRegistry,
  managedChildPathHint,
  readDarwinProcessIdentitySync,
  readManagedChildRecords,
  registerDarwinManagedChild,
  resetDarwinRegistryWatchdogForTest,
  stopDarwinRegistryWatchdog,
  trackAppChildPid,
  untrackAppChildPid,
  stopDarwinRegistryWatchdogAsync,
  updateManagedChildRecordsSync,
} from './processOwnership';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cs-process-ownership-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const pid of getKnownManagedChildPids()) untrackAppChildPid(pid);
  identityMock.mockReset();
  spawnRegistryWatchdogMock.mockReset();
  initManagedChildrenRegistry(undefined);
  resetDarwinRegistryWatchdogForTest();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('processOwnership registry locking and identity retry', () => {
  it('拿不到活锁时绝不执行读改写事务，死锁则可核验后回收', () => {
    const dir = tempDir();
    const file = join(dir, 'children.json');
    writeFileSync(file, '[]', 'utf8');
    const lockDir = `${file}.lock`;
    mkdirSync(lockDir, { recursive: true });
    const selfIdentity = readDarwinProcessIdentitySync(process.pid);
    writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ token: 'other', pid: process.pid, identity: selfIdentity }), 'utf8');

    const updater = vi.fn((records) => records);
    updateManagedChildRecordsSync(updater, file);
    expect(updater).not.toHaveBeenCalled();
    expect(readFileSync(file, 'utf8')).toBe('[]');
    expect(existsSync(lockDir)).toBe(true);

    writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ token: 'dead', pid: 999_999_999 }), 'utf8');
    updateManagedChildRecordsSync((records) => {
      records.push({
        pid: 4242,
        ppid: 1,
        parentIdentity: 'ps:parent',
        childIdentity: 'ps:child',
        pathHint: 'opencode',
        kind: 'opencode-serve',
        createdAt: Date.now(),
      });
      return records;
    }, file);
    expect(readManagedChildRecords(file).map((r) => r.pid)).toEqual([4242]);

    rmSync(lockDir, { recursive: true, force: true });
    mkdirSync(lockDir, { recursive: true });
    const staleAt = new Date(Date.now() - 10_000);
    utimesSync(lockDir, staleAt, staleAt);
    updateManagedChildRecordsSync((records) => records, file);
    expect(existsSync(lockDir)).toBe(false);
  });

  it('超过旧 128 条上限也不会静默丢弃活记录', () => {
    const dir = tempDir();
    const file = join(dir, 'children.json');
    const records = Array.from({ length: 132 }, (_, index) => ({
      pid: index + 100,
      ppid: 1,
      parentIdentity: 'ps:parent',
      childIdentity: `ps:child-${index}`,
      pathHint: 'opencode',
      kind: 'opencode-serve',
      createdAt: index,
    }));
    updateManagedChildRecordsSync(() => records, file);
    expect(readManagedChildRecords(file)).toHaveLength(132);
  });

  it('登记身份瞬时不可读后重试一次，仍成功落盘', async () => {
    const dir = tempDir();
    const file = join(dir, 'children.json');
    identityMock
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce('ps:child-after-retry');
    registerDarwinManagedChild({
      pid: 4343,
      ppid: 1,
      parentIdentity: 'ps:parent',
      pathHint: 'opencode',
      kind: 'opencode-serve',
      filePath: file,
    });
    await flushManagedChildRegistryForTest();
    expect(identityMock).toHaveBeenCalledTimes(2);
    expect(readManagedChildRecords(file)[0]?.childIdentity).toBe('ps:child-after-retry');
  });

  it('内存态登记跨平台保留 PID + 启动身份，摘除时成对清理', async () => {
    const file = join(tempDir(), 'children.json');
    trackAppChildPid(7101, 'linux:12345');
    trackAppChildPid(7102);
    identityMock.mockResolvedValue('linux:67890');
    registerDarwinManagedChild({
      pid: 7103,
      ppid: 1,
      parentIdentity: 'ps:parent',
      pathHint: 'opencode',
      kind: 'opencode-serve',
      filePath: file,
    });
    await flushManagedChildRegistryForTest();
    expect(getKnownManagedChildren()).toEqual(
      expect.arrayContaining([
        { pid: 7101, identity: 'linux:12345' },
        { pid: 7102 },
        { pid: 7103, identity: 'linux:67890' },
      ]),
    );
    untrackAppChildPid(7101);
    expect(getKnownManagedChildren().some((item) => item.pid === 7101)).toBe(false);
    for (const pid of [7102, 7103]) untrackAppChildPid(pid);
    expect(getKnownManagedChildren()).toEqual([]);
  });

  it('managedChildPathHint 对解释器+脚本取入口文件基名，对直启二进制取自身基名', () => {
    expect(
      managedChildPathHint('/Users/u/.bun/bin/bun', ['/Users/u/.local/node/lib/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js', '--mode', 'rpc'], 'omp'),
    ).toBe('cli.js');
    expect(
      managedChildPathHint('/usr/local/bin/node', ['--import', 'tsx/esm', '/work/dsh/apps/cli/src/bin.ts', 'web'], 'dsh'),
    ).toBe('bin.ts');
    expect(managedChildPathHint('/custom/bin/my-claude-wrapper', ['-p'], 'claude')).toBe('my-claude-wrapper');
  });

  it('macOS 应用级看门狗：退避窗口内新增子进程登记不绕过退避与重试上限，正常退出发 retire-clean 并等待退出', async () => {
    const savedPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    vi.useFakeTimers();
    try {
      const dir = tempDir();
      initManagedChildrenRegistry(dir);
      const created: Array<
        EventEmitter & {
          exitCode: number | null;
          signalCode: NodeJS.Signals | null;
          stderr: EventEmitter;
          stdin: EventEmitter & { destroyed: boolean; writes: string[]; write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
        }
      > = [];
      spawnRegistryWatchdogMock.mockImplementation(() => {
        const writes: string[] = [];
        const stdin = Object.assign(new EventEmitter(), {
          destroyed: false,
          writes,
          write: vi.fn((chunk: string) => {
            writes.push(chunk);
            return true;
          }),
          end: vi.fn(),
        });
        const wd = Object.assign(new EventEmitter(), {
          exitCode: null as number | null,
          signalCode: null as NodeJS.Signals | null,
          stderr: new EventEmitter(),
          stdin,
        });
        created.push(wd);
        return wd;
      });
      identityMock.mockResolvedValue('ps:child-1');

      registerDarwinManagedChild({
        pid: 5101,
        ppid: process.pid,
        parentIdentity: 'ps:owner-1',
        childIdentity: 'ps:child-1',
        pathHint: 'claude',
        kind: 'claude',
      });
      await flushManagedChildRegistryForTest();
      expect(spawnRegistryWatchdogMock).toHaveBeenCalledTimes(1);

      // 首次退出进入 1s 退避窗口：窗口内再登记新子进程不得清掉退避或重置计数。
      created[0]!.emit('exit', 1, null);
      registerDarwinManagedChild({
        pid: 5102,
        ppid: process.pid,
        parentIdentity: 'ps:owner-1',
        childIdentity: 'ps:child-2',
        pathHint: 'omp',
        kind: 'omp',
      });
      await flushManagedChildRegistryForTest();
      expect(spawnRegistryWatchdogMock).toHaveBeenCalledTimes(1);

      // 走完 1s / 3s / 10s 三档退避：共 4 次 spawn（初启 + 3 次重试），再退出不再重建。
      await vi.advanceTimersByTimeAsync(1_000);
      expect(spawnRegistryWatchdogMock).toHaveBeenCalledTimes(2);
      created[1]!.emit('exit', 1, null);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(spawnRegistryWatchdogMock).toHaveBeenCalledTimes(3);
      created[2]!.emit('exit', 1, null);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(spawnRegistryWatchdogMock).toHaveBeenCalledTimes(4);

      const stopPromise = stopDarwinRegistryWatchdogAsync(150);
      expect(created[3]!.stdin.writes).toEqual(['retire-clean\n']);
      expect(created[3]!.stdin.end).toHaveBeenCalledTimes(1);
      // 模拟看门狗管道触发异步 EPIPE：必须被捕获且立即完成 promise，不抛出未捕获异常。
      expect(() => created[3]!.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).not.toThrow();
      await stopPromise;
      // 同步兜底 stopDarwinRegistryWatchdog 幂等无报错。
      expect(() => stopDarwinRegistryWatchdog()).not.toThrow();
    } finally {
      vi.useRealTimers();
      Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
    }
  });

  it('macOS 应用级看门狗：退出流标记后 SIGTERM 退出只记 debug 不排程重建，运行期 SIGTERM 仍 warn 并退避重试', async () => {
    const savedPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    vi.useFakeTimers();
    try {
      const dir = tempDir();
      initManagedChildrenRegistry(dir);
      const created: Array<
        EventEmitter & {
          exitCode: number | null;
          signalCode: NodeJS.Signals | null;
          stderr: EventEmitter;
          stdin: EventEmitter & { destroyed: boolean; writes: string[]; write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
        }
      > = [];
      spawnRegistryWatchdogMock.mockImplementation(() => {
        const writes: string[] = [];
        const stdin = Object.assign(new EventEmitter(), {
          destroyed: false,
          writes,
          write: vi.fn((chunk: string) => {
            writes.push(chunk);
            return true;
          }),
          end: vi.fn(),
        });
        const wd = Object.assign(new EventEmitter(), {
          exitCode: null as number | null,
          signalCode: null as NodeJS.Signals | null,
          stderr: new EventEmitter(),
          stdin,
        });
        created.push(wd);
        return wd;
      });
      identityMock.mockResolvedValue('ps:child-1');
      vi.mocked(log.debug).mockClear();
      vi.mocked(log.warn).mockClear();

      // 1) 运行期收到 SIGTERM：必须保留 warn 并按 1s 退避自愈重建
      registerDarwinManagedChild({
        pid: 6101,
        ppid: process.pid,
        parentIdentity: 'ps:owner-1',
        childIdentity: 'ps:child-1',
        pathHint: 'opencode',
        kind: 'opencode-serve',
      });
      await flushManagedChildRegistryForTest();
      expect(spawnRegistryWatchdogMock).toHaveBeenCalledTimes(1);

      created[0]!.emit('exit', null, 'SIGTERM');
      expect(log.warn).toHaveBeenCalledWith(
        'platform.ownership',
        'darwin registry watchdog exited unexpectedly',
        expect.objectContaining({ signal: 'SIGTERM', attempt: 1, willRetry: true }),
      );
      await vi.advanceTimersByTimeAsync(1_000);
      expect(spawnRegistryWatchdogMock).toHaveBeenCalledTimes(2);

      // 2) 进入不可逆退出流后收到 SIGTERM：只记 debug、不打 warn、不提前写 retire-clean、不排程重建
      vi.mocked(log.debug).mockClear();
      vi.mocked(log.warn).mockClear();
      beginDarwinRegistryWatchdogShutdown();
      expect(created[1]!.stdin.writes).toEqual([]);

      created[1]!.emit('exit', null, 'SIGTERM');
      expect(log.warn).not.toHaveBeenCalled();
      expect(log.debug).toHaveBeenCalledWith(
        'platform.ownership',
        'darwin registry watchdog exited during shutdown',
        expect.objectContaining({ signal: 'SIGTERM' }),
      );
      await vi.advanceTimersByTimeAsync(15_000);
      expect(spawnRegistryWatchdogMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
    }
  });
});
