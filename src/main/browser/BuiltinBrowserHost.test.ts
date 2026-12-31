/**
 * BuiltinBrowserHost 宿主契约单测（S1-WC：builtin 稳定身份 epoch + 桥关停）。
 *
 * 为什么锁这里：`epoch` 是 builtin 页面 pageId 稳定身份键的一半
 * （`(epoch, tabId)`，供 PageLedger 的 byBuiltin 反查），宿主是它离开
 * WebBrowserService 后的唯一透传口；`stop()` 是桥终态结算的唯一宿主入口
 * （桥自身负责 flush 与代次防复活，宿主只负责「叫它」）。
 *
 * 变异点与预期红（契约 203）：
 * - `agentListTabs` 改成手工挑字段（漏 epoch）→ 用例 1 红（epoch undefined）。
 * - `stop()` 只置 `this.bridge = undefined`、不调 `bridge.stop()` → 用例 2 红。
 * - `stop()` 不摘目标监听（`setAgentTargetsListener(null)`）→ 用例 2 第二断言红。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const logMock = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../log/logger', () => ({
  log: logMock,
}));

/** 桥替身：校验生产零 TCP 进程内通道不调用 `bridge.start()`，且支持 `createInProcessTransport()` 与 stop 收口。 */
const bridgeMock = vi.hoisted(() => ({
  instances: [] as Array<{
    listeningPort: number;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    notifyTargetsChanged: ReturnType<typeof vi.fn>;
    createInProcessTransport: ReturnType<typeof vi.fn>;
  }>,
}));

vi.mock('./builtinCdpBridge', () => ({
  BuiltinCdpBridge: class {
    listeningPort = 0;
    start = vi.fn(async () => 50001);
    stop = vi.fn(async () => undefined);
    notifyTargetsChanged = vi.fn();
    createInProcessTransport = vi.fn(() => ({
      send: vi.fn(),
      close: vi.fn(),
      isClosed: () => false,
    }));
    constructor() {
      bridgeMock.instances.push(this);
    }
  },
}));

import { BuiltinBrowserHost } from './BuiltinBrowserHost';
import type { BuiltinAgentTabTarget } from './hostTypes';

/** 取第 n 个桥替身（noUncheckedIndexedAccess 下显式收窄，避免 `!` 掩盖真实缺失）。 */
function bridgeAt(index: number) {
  const bridge = bridgeMock.instances[index];
  if (!bridge) throw new Error(`bridge #${index} 未创建`);
  return bridge;
}

/** WebBrowserService 的最小公开面（宿主只经这些方法与内置浏览器内核交互）。 */
function fakeWebBrowser(targets: BuiltinAgentTabTarget[]) {
  return {
    agentListTabs: vi.fn((sessionId: string) => targets.filter((t) => t.sessionId === sessionId)),
    setAgentTargetsListener: vi.fn(),
  };
}

/** 显式标注类型：epoch 若从 BuiltinAgentTabTarget 移除，这里先编译期报红。 */
const target: BuiltinAgentTabTarget = {
  targetId: 'frame-1',
  tabId: 'tab-1',
  epoch: 7,
  sessionId: 's1',
  webContentsId: 42,
  url: 'https://a.example/',
  title: 'A',
  owner: 'agent',
  active: true,
};

describe('BuiltinBrowserHost · builtin 稳定身份与桥关停', () => {
  it('agentListTabs 原样透传 epoch（(epoch, tabId) 是 pageId 稳定身份键）', () => {
    const webBrowser = fakeWebBrowser([target]);
    const host = new BuiltinBrowserHost(webBrowser as never);

    expect(host.agentListTabs('s1')).toEqual([target]);
    // 会话隔离仍由 WebBrowserService 过滤：宿主不得二次筛选/改字段。
    expect(host.agentListTabs('s2')).toEqual([]);
  });

  it('agentAdvanceDocumentSeq 原样透传至 WebBrowserService（确保静态 {html} 连续注入推进 navigationId）', () => {
    const advanceSpy = vi.fn(() => 42);
    const webBrowser = { ...fakeWebBrowser([]), agentAdvanceDocumentSeq: advanceSpy };
    const host = new BuiltinBrowserHost(webBrowser as never);

    expect(host.agentAdvanceDocumentSeq('s1', 7, 'tab-1')).toBe(42);
    expect(advanceSpy).toHaveBeenCalledWith('s1', 7, 'tab-1');
  });

  it('stop() 调桥关停并摘目标监听（桥负责终态帧结算与代次防复活）', () => {
    const webBrowser = fakeWebBrowser([]);
    const host = new BuiltinBrowserHost(webBrowser as never);
    const bridge = { stop: vi.fn(async () => undefined) };
    (host as unknown as { bridge: typeof bridge }).bridge = bridge;

    host.stop();

    expect(bridge.stop).toHaveBeenCalledTimes(1);
    expect(webBrowser.setAgentTargetsListener).toHaveBeenCalledWith(null);
    expect(host.running).toBe(false);
    expect((host as unknown as { bridge?: unknown }).bridge).toBeUndefined();
  });
});

describe('BuiltinBrowserHost · 零 TCP 进程内 ensure/stop 代次（Channel F）', () => {
  beforeEach(() => {
    bridgeMock.instances.length = 0;
    logMock.info.mockClear();
  });

  it('ensure() 采用零 TCP 进程内传输（返回 0、永不调 bridge.start()、日志不含数值端口）并暴露 createInProcessTransport()', async () => {
    const webBrowser = fakeWebBrowser([]);
    const host = new BuiltinBrowserHost(webBrowser as never);

    expect(() => host.createInProcessTransport()).toThrow(/尚未就绪|not ready/i);

    await expect(host.ensure()).resolves.toBe(0);
    expect(host.running).toBe(true);
    expect(bridgeAt(0).start).not.toHaveBeenCalled();
    expect(bridgeAt(0).listeningPort).toBe(0);
    expect(logMock.info).toHaveBeenCalledWith('browser', 'builtin cdp bridge ready', {
      transport: 'in-process',
    });

    const transport = host.createInProcessTransport();
    expect(bridgeAt(0).createInProcessTransport).toHaveBeenCalledTimes(1);
    expect(transport.isClosed()).toBe(false);
  });

  it('ensure 期间 stop：桥被关停、不写 bridge、不注册目标监听', async () => {
    const webBrowser = fakeWebBrowser([]);
    const host = new BuiltinBrowserHost(webBrowser as never);

    const pending = host.ensure();
    const assertion = expect(pending).rejects.toThrow(/已停止/);
    expect(bridgeMock.instances).toHaveLength(1);

    host.stop();

    await assertion;
    expect(bridgeAt(0).start).not.toHaveBeenCalled();
    expect(bridgeAt(0).stop).toHaveBeenCalledTimes(1);
    expect(host.running).toBe(false);
    // 只有 stop 自己摘监听（null）；在途 ensure 不得把新一代 listener 挂回去。
    expect(webBrowser.setAgentTargetsListener).toHaveBeenCalledTimes(1);
    expect(webBrowser.setAgentTargetsListener).toHaveBeenCalledWith(null);
  });

  it('stop 后立即 ensure 建立新代，不复用已作废 promise，旧 finally 不清新代', async () => {
    const webBrowser = fakeWebBrowser([]);
    const host = new BuiltinBrowserHost(webBrowser as never);

    const p1 = host.ensure();
    const p1Assertion = expect(p1).rejects.toThrow(/已停止/);

    host.stop();
    const p2 = host.ensure();
    expect(p2).not.toBe(p1);
    // 新代确实新建了桥，而不是复用已作废的启动。
    expect(bridgeMock.instances).toHaveLength(2);
    // 旧代尚未落定时，重复 ensure 必须命中新代单飞 promise。
    expect(host.ensure()).toBe(p2);

    await p1Assertion;
    await expect(p2).resolves.toBe(0);
    expect(host.running).toBe(true);
    expect(bridgeAt(1).start).not.toHaveBeenCalled();
    // stop 摘监听（null）+ 新代注册一次 listener 函数；旧代不得注册。
    expect(webBrowser.setAgentTargetsListener).toHaveBeenCalledTimes(2);
    const calls = webBrowser.setAgentTargetsListener.mock.calls;
    const [detachArg] = calls[0] ?? [];
    const [attachArg] = calls[1] ?? [];
    expect(detachArg).toBeNull();
    expect(typeof attachArg).toBe('function');
  });

  it('ensure 装上的目标监听同时驱动 notifyTargetsChanged 与 targetsChangedHook，且 hook 抛错隔离、stop 后失效', async () => {
    const webBrowser = fakeWebBrowser([]);
    const host = new BuiltinBrowserHost(webBrowser as never);
    const hook = vi.fn();
    host.setTargetsChangedHook(hook);

    await host.ensure();
    const listener = webBrowser.setAgentTargetsListener.mock.calls[0]?.[0] as (() => void) | undefined;
    expect(typeof listener).toBe('function');

    listener?.();
    expect(bridgeAt(0).notifyTargetsChanged).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledTimes(1);

    // hook 抛错不得阻断监听或冒泡崩溃
    hook.mockImplementationOnce(() => {
      throw new Error('hook failed');
    });
    expect(() => listener?.()).not.toThrow();
    expect(bridgeAt(0).notifyTargetsChanged).toHaveBeenCalledTimes(2);

    // stop() 清空 hook：再次触发旧 listener 不再回调 hook
    host.stop();
    listener?.();
    expect(hook).toHaveBeenCalledTimes(2);
  });
});
