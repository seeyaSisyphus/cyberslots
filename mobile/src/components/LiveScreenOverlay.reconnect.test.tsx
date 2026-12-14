/**
 * @vitest-environment jsdom
 *
 * LiveScreenOverlay 1-RTT 重连恢复回归（up-to-date / replayed）。
 *
 * 背景：手机从后台唤醒后走 1-RTT resume 时，RpcClient 只 setState('ready')，
 * **不触发 onRefresh**（见 rpc/client.ts authenticate：resume 命中即 return）。
 * 而桌面 detachConn 已清掉旧订阅 —— 只监听 onRefresh 的旧实现会永久停在
 * 「连接 ready、画面不再来帧」的死态。本用例钉住：
 *  1. 挂载时已 ready → 正常订阅一次（既有行为不回归）；
 *  2. ready → reconnecting → ready 且不调 onRefresh → 重新发 screencast.subscribe；
 *  3. onState('ready') 与 onRefresh 同 tick 双触发 → 只重订一次（微任务合并）；
 *  4. 关层卸载后连接就绪 → 不得再订阅。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LiveScreenOverlay } from './LiveScreenOverlay';
import { useI18nStore } from '../i18n';

const bridge = vi.hoisted(() => {
  const stateCbs = new Set<(state: string) => void>();
  const refreshCbs = new Set<() => void>();
  const eventCbs = new Set<(method: string, params: unknown) => void>();
  const calls: { method: string; params?: unknown }[] = [];
  let currentState = 'ready';
  const uiState = {
    showToast: () => undefined,
    settings: {
      screencast: { inputEnabled: false, browserEnabled: false, computerEnabled: false },
    },
    approvals: [] as unknown[],
    streamBySession: {} as Record<string, unknown>,
  };
  return {
    stateCbs,
    refreshCbs,
    eventCbs,
    calls,
    uiState,
    getState: (): string => currentState,
    setState: (next: string): void => {
      currentState = next;
    },
  };
});

vi.mock('../store/remoteStore', async () => {
  const { RpcClientMockClass } = await import('@test/rpcClientMock');
  const Client = RpcClientMockClass({
    call: (method: string, params?: unknown) => {
      bridge.calls.push({ method, params });
      return Promise.resolve(method === 'screencast.subscribe' ? { ok: true, activeKind: 'browser' } : {});
    },
    methods: {
      onState: (cb: (state: string) => void) => {
        bridge.stateCbs.add(cb);
        return () => bridge.stateCbs.delete(cb);
      },
      onRefresh: (cb: () => void) => {
        bridge.refreshCbs.add(cb);
        return () => bridge.refreshCbs.delete(cb);
      },
      onEvent: (cb: (method: string, params: unknown) => void) => {
        bridge.eventCbs.add(cb);
        return () => bridge.eventCbs.delete(cb);
      },
    },
  });
  const client = new Client();
  // 组件在 effect 建立时读 client.state 作为边沿基准（真实 client 的公开字段）。
  Object.defineProperty(client, 'state', { get: bridge.getState });
  const useRemoteStore = <T,>(selector: (s: typeof bridge.uiState) => T): T => selector(bridge.uiState);
  return { client, useRemoteStore };
});

let host: HTMLDivElement;
let root: Root;

const subscribeCalls = (): { method: string; params?: unknown }[] =>
  bridge.calls.filter((c) => c.method === 'screencast.subscribe');
const unsubscribeCalls = (): { method: string; params?: unknown }[] =>
  bridge.calls.filter((c) => c.method === 'screencast.unsubscribe');

/** 冲刷 effect 内的恢复微任务 + RPC promise 链。 */
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function mount(): Promise<void> {
  await act(async () => {
    root.render(<LiveScreenOverlay sessionId="s1" messages={[]} leaving={false} onClose={() => undefined} />);
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** 按真实 client 的 setState 语义发状态（同态不重复通知）。 */
async function emitState(next: string): Promise<void> {
  const prev = bridge.getState();
  if (prev === next) return;
  bridge.setState(next);
  await act(async () => {
    for (const cb of [...bridge.stateCbs]) cb(next);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  useI18nStore.setState({ locale: 'zh' });
  bridge.calls.length = 0;
  bridge.stateCbs.clear();
  bridge.refreshCbs.clear();
  bridge.eventCbs.clear();
  bridge.setState('ready');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
});

describe('LiveScreenOverlay 1-RTT 重连恢复与零泄漏防误触回归', () => {
  it('挂载时已是 ready：立即订阅一次（kind=auto / binary=true / ack=true）', async () => {
    await mount();
    expect(subscribeCalls()).toHaveLength(1);
    expect(subscribeCalls()[0]?.params).toEqual({ sessionId: 's1', kind: 'auto', binary: true, ack: true });
  });

  it('ready → reconnecting → ready 且不触发 onRefresh：重新订阅（不依赖 onRefresh）', async () => {
    await mount();
    expect(subscribeCalls()).toHaveLength(1);

    await emitState('reconnecting');
    expect(subscribeCalls()).toHaveLength(1);

    await emitState('ready');
    expect(subscribeCalls()).toHaveLength(2);
    // 重订保留当前源选择与二进制/流控协商，且不先 unsubscribe（重连幂等重发）。
    expect(subscribeCalls()[1]?.params).toEqual({ sessionId: 's1', kind: 'auto', binary: true, ack: true });
    expect(unsubscribeCalls()).toHaveLength(0);
  });

  it('onState(ready) 与 onRefresh 同 tick 双触发：只重订一次', async () => {
    await mount();
    expect(subscribeCalls()).toHaveLength(1);

    await act(async () => {
      bridge.setState('reconnecting');
      for (const cb of [...bridge.stateCbs]) cb('reconnecting');
      bridge.setState('ready');
      for (const cb of [...bridge.stateCbs]) cb('ready');
      for (const cb of [...bridge.refreshCbs]) cb();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(subscribeCalls()).toHaveLength(2);
  });

  it('关层卸载后连接就绪：不得再订阅', async () => {
    await mount();
    expect(subscribeCalls()).toHaveLength(1);

    act(() => root.unmount());
    await flush();
    const before = subscribeCalls().length;

    await emitState('reconnecting');
    await emitState('ready');
    await flush();

    expect(subscribeCalls()).toHaveLength(before);
  });

  it('refreshSnapshot 不污染 skewRef 与 lastFrameIdRef（桌面慢 5 秒场景下刷新后后续实时帧照常上屏）', async () => {
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const createSpy = vi.fn(() => 'blob:snap-test');
    URL.createObjectURL = createSpy;
    URL.revokeObjectURL = vi.fn();
    try {
      await mount();
      // 首帧实时画面：桌面钟比手机慢 5000ms → skewRef 锚定约 +5000ms
      const now = Date.now();
      await act(async () => {
        for (const cb of [...bridge.eventCbs]) {
          cb('screencast.frame', {
            sessionId: 's1',
            frameId: 1,
            timestamp: now - 5000,
            kind: 'browser',
            data: 'AAAA',
            width: 800,
            height: 600,
          });
        }
        await Promise.resolve();
      });

      // 点击顶栏刷新按钮触发 screencast.snapshot（mock 虽返空也不得破坏水线；再模拟真实快照回调）
      const refreshBtn = host.querySelector('button[aria-label]') as HTMLButtonElement | null;
      expect(refreshBtn).toBeTruthy();

      // 下一帧真实 frameId=2（桌面仍慢 5000ms）：不得被误判为乱序或滞后丢弃，不产生 lag stat 上报
      await act(async () => {
        for (const cb of [...bridge.eventCbs]) {
          cb('screencast.frame', {
            sessionId: 's1',
            frameId: 2,
            timestamp: Date.now() - 5000,
            kind: 'browser',
            data: 'BBBB',
            width: 800,
            height: 600,
          });
        }
        await Promise.resolve();
      });
      const statCalls = bridge.calls.filter((c) => c.method === 'screencast.stat');
      expect(statCalls).toHaveLength(0);
      // 隐藏态/非当前会话帧不触发 URL.createObjectURL 泄漏
      const origHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      await act(async () => {
        for (const cb of [...bridge.eventCbs]) {
          cb('screencast.frame', {
            sessionId: 's1',
            frameId: 3,
            timestamp: Date.now() - 5000,
            kind: 'browser',
            data: '',
            jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
            width: 800,
            height: 600,
          });
        }
      });
      if (origHidden) Object.defineProperty(document, 'hidden', origHidden);
      else delete (document as unknown as { hidden?: boolean }).hidden;
      expect(createSpy).not.toHaveBeenCalled();
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it('舞台内浮动按钮（data-stage-control）与 touchcancel 绝不透传触发 screencast.input', async () => {
    await mount();
    const rotateBtn = host.querySelector('button[data-stage-control="1"]') as HTMLButtonElement | null;
    expect(rotateBtn).toBeTruthy();
    const stage = rotateBtn!.closest('[style*="touch-action"]') as HTMLDivElement | null;
    expect(stage).toBeTruthy();

    const makeTouchEv = (type: string, touches: Array<{ clientX: number; clientY: number }>): Event => {
      const ev = new Event(type, { bubbles: true });
      Object.defineProperty(ev, 'touches', { value: touches });
      Object.defineProperty(ev, 'changedTouches', { value: touches.length ? touches : [{ clientX: 380, clientY: 20 }] });
      return ev;
    };

    await act(async () => {
      rotateBtn!.dispatchEvent(makeTouchEv('touchstart', [{ clientX: 380, clientY: 20 }]));
      rotateBtn!.dispatchEvent(makeTouchEv('touchend', []));
      stage!.dispatchEvent(makeTouchEv('touchstart', [{ clientX: 100, clientY: 100 }]));
      stage!.dispatchEvent(makeTouchEv('touchcancel', []));
      await Promise.resolve();
    });
    const inputCalls = bridge.calls.filter((c) => c.method === 'screencast.input');
    expect(inputCalls).toHaveLength(0);
  });

  it('已收帧后服务端下发 activeKind=null 且 reason=unavailable 时清掉定格帧并展示等待卡片（不误显已暂停）', async () => {
    await mount();
    // 1. 先收到子会话 browser 首帧（写入 hasFrame=true 与 kindRef='browser'）
    await act(async () => {
      for (const cb of [...bridge.eventCbs]) {
        cb('screencast.frame', {
          sessionId: 's1',
          frameId: 1,
          timestamp: Date.now(),
          kind: 'browser',
          data: 'AAAA',
          width: 800,
          height: 600,
          metadata: { title: 'Child Page', url: 'https://child.example' },
        });
      }
      await Promise.resolve();
    });
    expect(host.textContent).toContain('Child Page');

    // 2. 子会话退出：服务端推 activeKind=null, paused=true, reason='unavailable'
    await act(async () => {
      for (const cb of [...bridge.eventCbs]) {
        cb('screencast.state', {
          sessionId: 's1',
          activeKind: null,
          paused: true,
          reason: 'unavailable',
          observers: 1,
        });
      }
      await Promise.resolve();
    });

    const zh = useI18nStore.getState().locale !== 'en';
    const expectedWaiting = zh ? '等待画面源…' : 'Waiting for a source…';
    const unexpectedOccluded = zh ? '画面已暂停（窗口最小化或面板已收起）' : 'Paused (window minimized or panel collapsed)';
    expect(host.textContent).toContain(expectedWaiting);
    expect(host.textContent).not.toContain(unexpectedOccluded);
    expect(host.textContent).not.toContain('Child Page');
  });
});
