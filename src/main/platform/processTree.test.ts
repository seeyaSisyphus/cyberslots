/**
 * processTree 策略测试（契约 203：逐出口覆盖，且不真杀任何进程）。
 *
 * 所有端口都是注入的假件：spawn 返回可 emit('error') 的 EventEmitter，
 * signal 只记录 `(pid, signal)`，setTimeout 把回调与 unref 捕获下来由用例
 * 手动触发。覆盖 Windows taskkill / 启动失败回退 / 已退出短路 / POSIX 进程组
 * 整组升级 / signal 抛错回退 / 直接子进程升级 / 宽限计时器 unref。
 */
import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import {
  KILL_TREE_GRACE_MS,
  collectDarwinDescendantPids,
  killProcessTree,
  type ProcessTreePorts,
  type KillTreeTarget,
} from './processTree';

class FakeChild implements KillTreeTarget {
  pid: number | undefined;
  exitCode: number | null = null;
  killed = false;
  kill = vi.fn((_signal?: NodeJS.Signals | number): boolean => true);

  constructor(pid?: number) {
    this.pid = pid;
  }
}

interface FakeTimer {
  handler: () => void;
  ms: number;
  unref: ReturnType<typeof vi.fn>;
}

function makePorts(overrides: Partial<ProcessTreePorts> = {}): {
  ports: ProcessTreePorts;
  spawn: ReturnType<typeof vi.fn>;
  signal: ReturnType<typeof vi.fn>;
  timers: FakeTimer[];
  emitter: EventEmitter;
} {
  const timers: FakeTimer[] = [];
  const emitter = new EventEmitter();
  const spawn = vi.fn(() => emitter);
  const signal = vi.fn();
  const ports: ProcessTreePorts = {
    platform: 'linux',
    spawn,
    signal,
    setTimeout: (handler, ms) => {
      const unref = vi.fn();
      timers.push({ handler, ms, unref });
      return { unref };
    },
    graceMs: KILL_TREE_GRACE_MS,
    readIdentity: undefined,
    ...overrides,
  };
  return { ports, spawn, signal, timers, emitter };
}

describe('killProcessTree', () => {
  it('Windows：taskkill 参数逐元素正确，且不直接 kill 子进程', () => {
    const { ports, spawn } = makePorts({ platform: 'win32' });
    const child = new FakeChild(4321);

    killProcessTree(child, {}, ports);

    expect(spawn).toHaveBeenCalledWith('taskkill', ['/pid', '4321', '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('Windows：taskkill 启动失败回退 child.kill()', () => {
    const { ports, emitter } = makePorts({ platform: 'win32' });
    const child = new FakeChild(7);

    killProcessTree(child, {}, ports);
    expect(child.kill).not.toHaveBeenCalled();

    emitter.emit('error', new Error('spawn taskkill ENOENT'));
    expect(child.kill).toHaveBeenCalledWith();
  });

  it('已退出或已置 killed 的进程不再派单（不产生重复信号）', () => {
    const exited = makePorts({ platform: 'win32' });
    const exitedChild = new FakeChild(1);
    exitedChild.exitCode = 0;
    killProcessTree(exitedChild, {}, exited.ports);
    expect(exited.spawn).not.toHaveBeenCalled();
    expect(exitedChild.kill).not.toHaveBeenCalled();

    const killed = makePorts({ platform: 'win32' });
    const killedChild = new FakeChild(2);
    killedChild.killed = true;
    killProcessTree(killedChild, { group: true }, killed.ports);
    expect(killed.spawn).not.toHaveBeenCalled();
    expect(killed.signal).not.toHaveBeenCalled();
    expect(killedChild.kill).not.toHaveBeenCalled();
  });

  it('POSIX 进程组：先杀整组 SIGTERM，宽限到期仍存活再整组 SIGKILL', () => {
    const { ports, signal, timers } = makePorts();
    const child = new FakeChild(900);

    killProcessTree(child, { group: true }, ports);

    expect(signal).toHaveBeenNthCalledWith(1, -900, 'SIGTERM');
    expect(timers).toHaveLength(1);
    expect(timers[0]!.ms).toBe(KILL_TREE_GRACE_MS);
    expect(timers[0]!.unref).toHaveBeenCalled();

    timers[0]!.handler();
    expect(signal).toHaveBeenNthCalledWith(2, -900, 'SIGKILL');
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('POSIX 进程组：整组信号抛错回退 child.kill，SIGKILL 仍抛错时回退到子进程', () => {
    const { ports, signal, timers } = makePorts();
    signal.mockImplementation(() => {
      throw new Error('ESRCH');
    });
    const child = new FakeChild(901);

    killProcessTree(child, { group: true }, ports);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');

    timers[0]!.handler();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('POSIX 非 group：直接 child.kill()，宽限到期仍存活升级 SIGKILL', () => {
    const { ports, timers } = makePorts();
    const child = new FakeChild(902);

    killProcessTree(child, {}, ports);
    expect(child.kill).toHaveBeenCalledWith();

    timers[0]!.handler();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('直接子进程在宽限内退出：不再补 SIGKILL', () => {
    const { ports, timers } = makePorts();
    const child = new FakeChild(903);

    killProcessTree(child, {}, ports);
    child.exitCode = 0;
    timers[0]!.handler();

    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(child.kill).toHaveBeenCalledWith();
  });

  it('Windows 拿不到 pid 时退回直接子进程策略（不拼 taskkill）', () => {
    const { ports, spawn, timers } = makePorts({ platform: 'win32' });
    const child = new FakeChild(undefined);

    killProcessTree(child, {}, ports);
    expect(spawn).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledWith();
    expect(timers).toHaveLength(1);
  });

  it('使用注入的 graceMs（调用方/测试可缩短宽限）', () => {
    const { ports, timers } = makePorts({ graceMs: 25 });
    killProcessTree(new FakeChild(904), {}, ports);
    expect(timers[0]!.ms).toBe(25);
  });

  it('darwin 非 group 模式按 BFS 枚举后代并随父进程升级 SIGTERM → SIGKILL', () => {
    const psOut = ['  100 1', '  101 100', '  102 101', '  200 1'].join('\n');
    expect(collectDarwinDescendantPids(100, psOut)).toEqual([101, 102]);

    const { ports, signal, timers } = makePorts({
      platform: 'darwin',
      descendantPids: (pid) => collectDarwinDescendantPids(pid, psOut),
      readIdentity: (pid) => `ps:${pid}`,
    });
    const child = new FakeChild(100);
    killProcessTree(child, {}, ports);
    expect(child.kill).toHaveBeenCalledWith();
    expect(signal).toHaveBeenCalledWith(101, 'SIGTERM');
    expect(signal).toHaveBeenCalledWith(102, 'SIGTERM');

    timers[0]!.handler();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(signal).toHaveBeenCalledWith(101, 'SIGKILL');
    expect(signal).toHaveBeenCalledWith(102, 'SIGKILL');
  });

  it('darwin 直接子进程在宽限内退出时，后代进程与进程组仍必须收到 SIGKILL 升级', () => {
    const { ports: groupPorts, signal: groupSignal, timers: groupTimers } = makePorts({
      platform: 'darwin',
      groupPids: () => [500, 501],
      readIdentity: (pid) => `ps:${pid}`,
    });
    const groupChild = new FakeChild(500);
    killProcessTree(groupChild, { group: true }, groupPorts);
    expect(groupSignal).toHaveBeenCalledWith(501, 'SIGTERM');
    groupChild.exitCode = 0;
    groupTimers[0]!.handler();
    expect(groupSignal).toHaveBeenCalledWith(501, 'SIGKILL');
    expect(groupSignal).not.toHaveBeenCalledWith(-500, 'SIGKILL');
    expect(groupChild.kill).not.toHaveBeenCalledWith('SIGKILL');

    const { ports: treePorts, signal: treeSignal, timers: treeTimers } = makePorts({
      platform: 'darwin',
      descendantPids: () => [501, 502],
      readIdentity: (pid) => `ps:${pid}`,
    });
    const treeChild = new FakeChild(500);
    killProcessTree(treeChild, {}, treePorts);
    treeChild.exitCode = 0;
    treeTimers[0]!.handler();
    expect(treeChild.kill).toHaveBeenCalledTimes(1);
    expect(treeSignal).toHaveBeenCalledWith(501, 'SIGKILL');
    expect(treeSignal).toHaveBeenCalledWith(502, 'SIGKILL');
  });

  it('darwin group 模式合并组内与非同组后代，且升级阶段对直接子进程只发一次 SIGKILL', () => {
    const { ports, signal, timers } = makePorts({
      platform: 'darwin',
      groupPids: () => [800, 801],
      descendantPids: () => [802],
      readIdentity: (pid) => `ps:${pid}`,
    });
    const child = new FakeChild(800);
    killProcessTree(child, { group: true }, ports);
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(signal).toHaveBeenCalledWith(801, 'SIGTERM');
    expect(signal).toHaveBeenCalledWith(802, 'SIGTERM');

    timers[0]!.handler();
    expect(child.kill).toHaveBeenCalledTimes(2);
    expect(child.kill).toHaveBeenNthCalledWith(2, 'SIGKILL');
    expect(signal).toHaveBeenCalledWith(801, 'SIGKILL');
    expect(signal).toHaveBeenCalledWith(802, 'SIGKILL');
  });

  it('darwin 身份不可读的后代首轮与升级都 fail-closed，不用进程组盲杀替代', () => {
    const { ports, signal, timers } = makePorts({
      platform: 'darwin',
      groupPids: () => [700, 701],
      descendantPids: () => [701],
      readIdentity: (pid) => (pid === 700 ? 'ps:root-700' : undefined),
    });
    const child = new FakeChild(700);
    killProcessTree(child, { group: true }, ports);
    expect(signal).not.toHaveBeenCalledWith(701, 'SIGTERM');
    child.exitCode = 0;
    timers[0]!.handler();
    expect(signal).not.toHaveBeenCalledWith(701, 'SIGKILL');
    expect(signal).not.toHaveBeenCalledWith(-700, 'SIGKILL');
  });

  it('darwin ps 枚举失败不误当无后代阻塞主清扫，且 SIGKILL 升级前复核身份防 PID 复用误杀', () => {
    const { ports: failPorts } = makePorts({
      platform: 'darwin',
      descendantPids: () => {
        throw new Error('ps unavailable');
      },
    });
    const pChild = new FakeChild(600);
    expect(() => killProcessTree(pChild, {}, failPorts)).not.toThrow();
    expect(pChild.kill).toHaveBeenCalledWith();

    let idReads = 0;
    const { ports, signal, timers } = makePorts({
      platform: 'darwin',
      descendantPids: () => [601],
      readIdentity: (pid) => {
        if (pid === 600) return 'ps:root-600';
        if (pid === 601) {
          idReads += 1;
          return idReads === 1 ? 'ps:child-601' : 'ps:reused-other';
        }
        return undefined;
      },
    });
    const child = new FakeChild(600);
    killProcessTree(child, {}, ports);
    expect(signal).toHaveBeenCalledWith(601, 'SIGTERM');

    timers[0]!.handler();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(signal).not.toHaveBeenCalledWith(601, 'SIGKILL');
  });
});
