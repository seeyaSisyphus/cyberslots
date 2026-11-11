/** @vitest-environment jsdom */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from './SessionPage';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { RemoteMessage, SessionRuntimeView, SessionSummary } from '../rpc/protocol';

const SID = 'sess-queue-sticky';
const roCallbacks = new Set<ResizeObserverCallback>();
let viewportHeight = 600;
let contentHeight = 1600;
let scrollTop = 0;
const originalScrollHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight');
const originalClientHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight');
const originalScrollTop = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
const originalRO = globalThis.ResizeObserver;

function geometry(): HTMLElement {
  return document.querySelector('[data-session-scroll]') as HTMLElement;
}

function fireScroll(): void {
  geometry().dispatchEvent(new Event('scroll'));
}

function fireResize(): void {
  for (const cb of Array.from(roCallbacks)) cb([], {} as ResizeObserver);
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  useI18nStore.getState().setLocale('zh');
  viewportHeight = 600;
  contentHeight = 1600;
  scrollTop = 0;
  Object.defineProperty(Element.prototype, 'scrollHeight', {
    configurable: true,
    get(this: Element) {
      return this.hasAttribute('data-session-scroll') ? contentHeight : (originalScrollHeight?.get?.call(this) ?? 0);
    },
  });
  Object.defineProperty(Element.prototype, 'clientHeight', {
    configurable: true,
    get(this: Element) {
      return this.hasAttribute('data-session-scroll') ? viewportHeight : (originalClientHeight?.get?.call(this) ?? 0);
    },
  });
  Object.defineProperty(Element.prototype, 'scrollTop', {
    configurable: true,
    get(this: Element) {
      return this.hasAttribute('data-session-scroll') ? scrollTop : (originalScrollTop?.get?.call(this) ?? 0);
    },
    set(this: Element, value: number) {
      if (this.hasAttribute('data-session-scroll')) {
        scrollTop = Math.max(0, Math.min(value, contentHeight - viewportHeight));
      } else {
        originalScrollTop?.set?.call(this, value);
      }
    },
  });
  globalThis.ResizeObserver = class {
    constructor(private cb: ResizeObserverCallback) { roCallbacks.add(cb); }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void { roCallbacks.delete(this.cb); }
  } as unknown as typeof ResizeObserver;
  useRemoteStore.setState({
    sessions: [{ id: SID, engine: 'kimi', title: '队列贴底测试', status: 'running', updatedAt: 1 } as unknown as SessionSummary],
    connState: 'ready',
    sessionsLoaded: true,
    crons: [],
    races: [],
    planDismissed: {},
    queues: { [SID]: [
      { id: 'q-1', text: '等待发送的第一条', createdAt: 1, synced: true },
      { id: 'q-2', text: '等待发送的第二条', createdAt: 2, synced: true },
    ] },
    runtimeBySession: { [SID]: {
      models: { current: 'kimi-k1', available: ['kimi-k1'] },
      modes: { current: 'default', available: ['default'], planMode: false },
    } as unknown as SessionRuntimeView },
  });
  vi.spyOn(client, 'call').mockImplementation(async (method: string): Promise<unknown> => {
    if (method === 'session.getMessages' || method === 'session.getMessagesTail') {
      const items = [
        { id: 'u-1', turnId: 1, kind: 'user', text: '提问', createdAt: 1 },
        { id: 'a-1', turnId: 1, kind: 'text', text: '回答', streaming: false, createdAt: 2 },
      ] as RemoteMessage[];
      return { total: items.length, items };
    }
    if (method === 'session.getRuntime') return useRemoteStore.getState().runtimeBySession[SID];
    if (method === 'session.getQueued') return { sessionId: SID, items: useRemoteStore.getState().queues[SID] ?? [] };
    return {};
  });
});

afterEach(() => {
  for (const descriptor of [
    ['scrollHeight', originalScrollHeight],
    ['clientHeight', originalClientHeight],
    ['scrollTop', originalScrollTop],
  ] as const) Object.defineProperty(Element.prototype, descriptor[0], descriptor[1] ?? { configurable: true, value: undefined });
  globalThis.ResizeObserver = originalRO;
  roCallbacks.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('贴底时展开等待队列仍跟随可见底部；主动上翻后展开不抢滚动', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root: Root = createRoot(host);
  try {
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
      await vi.advanceTimersByTimeAsync(120);
    });
    await act(async () => fireResize());
    expect(scrollTop).toBe(1000);

    // rail 展开先压缩消息视口，浏览器锚定补偿 scrollTop 后才投递 scroll。
    viewportHeight = 380;
    scrollTop = 940;
    await act(async () => fireScroll());
    expect(scrollTop).toBe(1220);
    await act(async () => fireResize());
    expect(scrollTop).toBe(1220);
    expect(host.querySelector('button[aria-label*="底部"]')).toBeNull();

    // 队首出列并开始新回合，继续跟随消息流。
    await act(async () => {
      useRemoteStore.getState().noteQueueConsumed(SID, { id: 'q-1', text: '等待发送的第一条' });
      useRemoteStore.setState({ queues: { [SID]: [{ id: 'q-2', text: '等待发送的第二条', createdAt: 2, synced: true }] } });
    });
    contentHeight = 1820;
    await act(async () => fireResize());
    expect(scrollTop).toBe(1440);

    await act(async () => {
      geometry().dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
      scrollTop = 800;
      fireScroll();
    });
    expect(host.querySelector('button[aria-label*="底部"]')).not.toBeNull();
    viewportHeight = 300;
    scrollTop = 760;
    await act(async () => fireScroll());
    await act(async () => fireResize());
    expect(scrollTop).toBe(760);
    contentHeight = 2000;
    await act(async () => fireResize());
    expect(scrollTop).toBe(760);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
