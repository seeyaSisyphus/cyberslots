/**
 * BrowserHost（受管宿主）ensure/stop 代次契约单测。
 *
 * 为什么锁这里：`start()` 在 `findFreePort` / `waitForDevtools` 两处 await，期间
 * 用户切模式/关浏览器都会 `stop()`。若返回后不复核代次，就会 spawn 出一个 stop
 * 再也杀不到的孤儿 Chrome，或把 `debugPort` 写回一个已停的端口（agent 侧
 * `running=true` 但工具调用永久超时）。
 *
 * 变异点与预期红（契约 203）：
 * - 去掉 `findFreePort` 后的代次复核 → 用例 1 红（spawn 被调用）。
 * - 去掉就绪后的代次复核 / 不 kill 已 spawn 子进程 → 用例 2 红。
 * - `stop()` 不作废 `starting`，或 finally 不按身份清理 → 用例 3 红（复用旧 promise /
 *   新代 starting 被旧 finally 清掉）。
 * - exitHook 移出子进程身份判断 → 用例 4 红（旧代迟到 exit 触发钩子）。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/cyberslots-browser-host-test' } }));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const h = vi.hoisted(() => ({
  findFreePort: vi.fn(),
  waitForDevtools: vi.fn(),
  spawn: vi.fn(),
  killEngineTree: vi.fn(),
  isolate: vi.fn(async () => ({ status: 'skipped' as const, reason: 'test-env' as const })),
}));

vi.mock('./browserHostUtils', () => ({
  findFreePort: h.findFreePort,
  waitForDevtools: h.waitForDevtools,
}));
vi.mock('./chromePaths', () => ({ resolveChromePath: () => '/fake/chrome' }));
vi.mock('node:child_process', () => ({ spawn: h.spawn }));
vi.mock('../engine/killTree', () => ({ killEngineTree: h.killEngineTree }));
vi.mock('../platform/linuxChildIsolation', () => ({
  isolateLinuxChildProcess: h.isolate,
}));

import { BrowserHost } from './BrowserHost';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 最小 ChildProcess 替身：只提供宿主真正用到的面（stderr / once / pid / exitCode）。 */
function fakeChild() {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const child = {
    pid: 4242,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stderr: { setEncoding: vi.fn(), on: vi.fn() },
    once: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
      const list = listeners.get(event) ?? [];
      list.push(cb);
      listeners.set(event, list);
      return child;
    }),
    emit(event: string, ...args: unknown[]) {
      for (const cb of listeners.get(event) ?? []) cb(...args);
    },
  };
  return child;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.findFreePort.mockResolvedValue(46000);
  h.waitForDevtools.mockResolvedValue(undefined);
  // 默认给一个替身：改坏代次守卫时用例应红在「spawn 被调用 / 不该 resolve」，
  // 而不是红在替身缺失导致的 TypeError（那会掩盖真正变异点）。
  h.spawn.mockReturnValue(fakeChild());
});

describe('BrowserHost · ensure/stop 代次', () => {
  it('findFreePort 期间 stop：返回后不得 spawn 孤儿 Chrome', async () => {
    const port = deferred<number>();
    h.findFreePort.mockReturnValue(port.promise);

    const host = new BrowserHost();
    const pending = host.ensure();
    const assertion = expect(pending).rejects.toThrow(/已停止/);

    host.stop();
    port.resolve(46001);

    await assertion;
    expect(h.spawn).not.toHaveBeenCalled();
    expect(host.running).toBe(false);
    expect(host.port).toBe(0);
  });

  it('就绪等待期间 stop：已 spawn 的子进程必须 kill，且不得写 debugPort', async () => {
    h.findFreePort.mockResolvedValue(46002);
    const ready = deferred<void>();
    h.waitForDevtools.mockReturnValue(ready.promise);
    const child = fakeChild();
    h.spawn.mockReturnValue(child);

    const host = new BrowserHost();
    const pending = host.ensure();
    const assertion = expect(pending).rejects.toThrow(/已停止/);
    await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(1));

    host.stop();
    // stop() 自己也会杀当前子进程；清掉计数以证明 start 的 stale 分支独立兜底。
    h.killEngineTree.mockClear();
    ready.resolve();

    await assertion;
    expect(h.killEngineTree).toHaveBeenCalledWith(child);
    expect(host.running).toBe(false);
    expect(host.port).toBe(0);
  });

  it('stop 后立即 ensure 建立新代，旧 finally 不得清新代 starting', async () => {
    const firstPort = deferred<number>();
    const secondReady = deferred<void>();
    h.findFreePort.mockReturnValueOnce(firstPort.promise).mockResolvedValueOnce(46003);
    h.waitForDevtools.mockReturnValueOnce(secondReady.promise);
    const secondChild = fakeChild();
    h.spawn.mockReturnValue(secondChild);

    const host = new BrowserHost();
    const first = host.ensure();
    const firstAssertion = expect(first).rejects.toThrow(/已停止/);

    host.stop();
    const second = host.ensure();
    expect(second).not.toBe(first);
    expect(h.spawn).not.toHaveBeenCalled();

    firstPort.resolve(46004);
    await firstAssertion;
    await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(1));

    // 旧代 finally 已执行：新代 starting 必须还在，否则再次 ensure 会重复 spawn。
    expect(host.ensure()).toBe(second);

    secondReady.resolve();
    await expect(second).resolves.toBe(46003);
    expect(host.running).toBe(true);
    expect(host.port).toBe(46003);
  });

  it('旧代子进程迟到 exit 不清新代、不触发 exitHook', async () => {
    const host = new BrowserHost();
    const hook = vi.fn();
    host.setExitHook(hook);

    const firstChild = fakeChild();
    h.isolate.mockClear();
    h.findFreePort.mockResolvedValueOnce(46005);
    h.waitForDevtools.mockResolvedValueOnce(undefined);
    h.spawn.mockReturnValueOnce(firstChild);
    await expect(host.ensure()).resolves.toBe(46005);
    expect(h.isolate).toHaveBeenCalledWith({
      pid: 4242,
      kind: 'browser',
      tag: 'browser',
    });

    const secondChild = fakeChild();
    h.findFreePort.mockResolvedValueOnce(46006);
    h.waitForDevtools.mockResolvedValueOnce(undefined);
    h.spawn.mockReturnValueOnce(secondChild);
    host.stop();
    await expect(host.ensure()).resolves.toBe(46006);

    firstChild.emit('exit', 1);
    expect(hook).not.toHaveBeenCalled();
    expect(host.port).toBe(46006);
    expect(host.running).toBe(true);

    secondChild.emit('exit', 0);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(host.running).toBe(false);
  });
});
