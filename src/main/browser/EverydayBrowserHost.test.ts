/**
 * EverydayBrowserHost（日常浏览器宿主）ensure/stop 代次契约单测。
 *
 * 为什么锁这里：attach/launch 都在 await（DevToolsActivePort 探活 / findFreePort /
 * 就绪轮询）之间可能被 `stop()` 打断。日常宿主 stop 只断开、不 kill 用户浏览器，
 * 所以「不写 debugPort」是唯一防线 —— 一旦回写，agent 侧会把一条已停的连接当成
 * 可用端口，工具调用永久超时；旧 ensure 的回写还会踩掉新一代刚附加的端口。
 *
 * 变异点与预期红（契约 203）：
 * - attach 探活后不复核代次 → 用例 1 红（debugPort 被写、running=true）。
 * - launch 就绪后不复核代次 → 用例 2 红（debugPort 被写）。
 * - `stop()` 不作废 `starting` / finally 不按身份清理 → 用例 3 红。
 * - ensure 的端口探活不复核代次 → 用例 4 红（旧探活把新代端口回写 0）。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const h = vi.hoisted(() => ({
  findFreePort: vi.fn(),
  isCdpReady: vi.fn(),
  isLoopbackPortOpen: vi.fn(),
  parseDevToolsActivePort: vi.fn(),
  spawn: vi.fn(),
  killEngineTree: vi.fn(),
  sleep: vi.fn(async () => undefined),
  hasActivePort: false,
  activePortContent: '9222\n/devtools/browser/abc\n',
  targets: [{ label: 'Chrome', exe: '/fake/chrome', profileDir: '/fake/profile', kind: 'chrome' as const }],
}));

vi.mock('./browserHostUtils', () => ({
  findFreePort: h.findFreePort,
  isCdpReady: h.isCdpReady,
  isLoopbackPortOpen: h.isLoopbackPortOpen,
  parseDevToolsActivePort: h.parseDevToolsActivePort,
}));
vi.mock('./chromePaths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./chromePaths')>();
  return {
    ...actual,
    everydayBrowserTargets: () => h.targets,
    profileMtimeMs: () => 0,
  };
});
vi.mock('node:fs', () => ({
  existsSync: () => h.hasActivePort,
  readFileSync: () => h.activePortContent,
}));
vi.mock('node:child_process', () => ({ spawn: h.spawn }));
vi.mock('../engine/killTree', () => ({ killEngineTree: h.killEngineTree }));
vi.mock('../util/async', () => ({ sleep: h.sleep }));

import { BrowserExecutableNotFoundError } from './chromePaths';
import { EverydayBrowserHost } from './EverydayBrowserHost';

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
    pid: 4343,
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
  h.hasActivePort = false;
  h.findFreePort.mockResolvedValue(47000);
  h.isCdpReady.mockResolvedValue(false);
  h.isLoopbackPortOpen.mockResolvedValue(false);
});

describe('EverydayBrowserHost · ensure/stop 代次', () => {
  it('attach 探活期间 stop：不得写 debugPort、不 spawn、不留新连接', async () => {
    h.hasActivePort = true;
    h.parseDevToolsActivePort.mockReturnValue({ port: 9222 });
    const probe = deferred<boolean>();
    h.isCdpReady.mockReturnValue(probe.promise);

    const host = new EverydayBrowserHost();
    const pending = host.ensure();
    const assertion = expect(pending).rejects.toThrow(/已停止/);
    await vi.waitFor(() => expect(h.isCdpReady).toHaveBeenCalledTimes(1));

    host.stop();
    probe.resolve(true);

    await assertion;
    expect(host.running).toBe(false);
    expect(host.port).toBe(0);
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it('launch 就绪等待期间 stop：不得写 debugPort，且不 kill 用户浏览器', async () => {
    h.findFreePort.mockResolvedValue(47001);
    const ready = deferred<boolean>();
    h.isCdpReady.mockReturnValue(ready.promise);
    const child = fakeChild();
    h.spawn.mockReturnValue(child);

    const host = new EverydayBrowserHost();
    const pending = host.ensure();
    const assertion = expect(pending).rejects.toThrow(/已停止/);
    await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(1));

    host.stop();
    ready.resolve(true);

    await assertion;
    expect(host.running).toBe(false);
    expect(host.port).toBe(0);
    // 日常宿主 stop 只断开：即使浏览器是本类拉起的也留给用户继续用。
    expect(h.killEngineTree).not.toHaveBeenCalled();
  });

  it('stop 后立即 ensure 建立新代，不复用旧 promise、旧 finally 不清新代', async () => {
    const firstPort = deferred<number>();
    const secondReady = deferred<boolean>();
    h.findFreePort.mockReturnValueOnce(firstPort.promise).mockResolvedValueOnce(47002);
    h.isCdpReady.mockReturnValueOnce(secondReady.promise);
    h.spawn.mockReturnValue(fakeChild());

    const host = new EverydayBrowserHost();
    const first = host.ensure();
    const firstAssertion = expect(first).rejects.toThrow(/已停止/);
    // 先让第一代真正进入 findFreePort（attach 探测是另一个 await），再 stop。
    await vi.waitFor(() => expect(h.findFreePort).toHaveBeenCalledTimes(1));

    host.stop();
    const second = host.ensure();
    expect(second).not.toBe(first);
    expect(h.spawn).not.toHaveBeenCalled();

    firstPort.resolve(47003);
    await firstAssertion;
    await vi.waitFor(() => expect(h.spawn).toHaveBeenCalledTimes(1));

    // 旧代 finally 已执行：新代 starting 必须还在，否则再次 ensure 会重复 spawn。
    expect(host.ensure()).toBe(second);

    secondReady.resolve(true);
    await expect(second).resolves.toBe(47002);
    expect(host.running).toBe(true);
    expect(host.port).toBe(47002);
  });

  it('已附加端口的探活期间 stop：旧探活不得回写 0 踩掉新代端口', async () => {
    const probe = deferred<boolean>();
    h.isCdpReady.mockReturnValueOnce(probe.promise);

    const host = new EverydayBrowserHost();
    (host as unknown as { debugPort: number }).debugPort = 47010;

    const pending = host.ensure();
    const assertion = expect(pending).rejects.toThrow(/已停止/);

    host.stop();
    // 新一代已附加到新端口（直接写内部态，模拟新代 ensure 完成）。
    (host as unknown as { debugPort: number }).debugPort = 47011;
    probe.resolve(true);

    await assertion;
    expect(host.port).toBe(47011);
  });

  it('无可用日常浏览器时抛出 BrowserExecutableNotFoundError 与引导文案', async () => {
    const prevTargets = h.targets;
    h.targets = [];
    try {
      const host = new EverydayBrowserHost();
      const pending = host.ensure();
      await expect(pending).rejects.toBeInstanceOf(BrowserExecutableNotFoundError);
      await expect(pending).rejects.toMatchObject({
        name: 'BrowserExecutableNotFoundError',
        message: expect.stringMatching(/日常浏览器|everyday browser/iu),
      });
    } finally {
      h.targets = prevTargets;
    }
  });

  it('Chrome 144+/147+ 带合法 wsPath 时走 TCP 探活直连，不调 /json/version 也不跌进 launch，stop 关闭在途 socket', async () => {
    h.hasActivePort = true;
    h.parseDevToolsActivePort.mockReturnValue({ port: 9222, wsPath: '/devtools/browser/uuid-1' });
    h.isLoopbackPortOpen.mockResolvedValue(true);

    const host = new EverydayBrowserHost();
    await expect(host.ensure()).resolves.toBe(9222);
    expect(h.isCdpReady).not.toHaveBeenCalled();
    expect(h.spawn).not.toHaveBeenCalled();
    expect(host.getAttachCandidate()).toMatchObject({ port: 9222, wsPath: '/devtools/browser/uuid-1' });

    // 二次 ensure 仍用 TCP 探活
    await expect(host.ensure()).resolves.toBe(9222);
    expect(h.isCdpReady).not.toHaveBeenCalled();

    const sock = { close: vi.fn(), terminate: vi.fn() };
    host.registerActiveSocket(sock);
    host.stop();
    expect(sock.terminate).toHaveBeenCalledTimes(1);
    expect(host.getAttachCandidate()).toBeUndefined();
  });

  it('cancelPendingAttach 仅中止未 OPEN 的握手 socket，保留已 OPEN 连接供 stop() 收口', () => {
    const host = new EverydayBrowserHost();
    const pendingSock = { readyState: 0, close: vi.fn(), terminate: vi.fn() };
    const openSock = { readyState: 1, close: vi.fn(), terminate: vi.fn() };
    host.registerActiveSocket(pendingSock);
    host.registerActiveSocket(openSock);
    host.cancelPendingAttach();
    expect(pendingSock.terminate).toHaveBeenCalledTimes(1);
    expect(openSock.terminate).not.toHaveBeenCalled();
    host.stop();
    expect(openSock.terminate).toHaveBeenCalledTimes(1);
  });

  it('并发 ensure() 探活旧端口失效后，后到者不得覆盖新代已附加端口', async () => {
    h.hasActivePort = true;
    h.parseDevToolsActivePort
      .mockReturnValueOnce({ port: 9222, wsPath: '/devtools/browser/old' })
      .mockReturnValue({ port: 9333, wsPath: '/devtools/browser/new' });
    const host = new EverydayBrowserHost();
    h.isLoopbackPortOpen.mockResolvedValueOnce(true);
    await expect(host.ensure()).resolves.toBe(9222);

    const probeA = deferred<boolean>();
    const probeB = deferred<boolean>();
    h.isLoopbackPortOpen
      .mockImplementationOnce(() => probeA.promise)
      .mockImplementationOnce(() => probeB.promise)
      .mockResolvedValue(true);

    const reqA = host.ensure();
    const reqB = host.ensure();
    probeA.resolve(false);
    await expect(reqA).resolves.toBe(9333);

    // Late stale probe for 9222 must re-check against current port 9333, NOT wipe 9333 or re-read DevToolsActivePort!
    probeB.resolve(false);
    await expect(reqB).resolves.toBe(9333);
    expect(host.port).toBe(9333);
    expect(host.getAttachCandidate()?.port).toBe(9333);
    expect(h.parseDevToolsActivePort).toHaveBeenCalledTimes(2);
  });
});
