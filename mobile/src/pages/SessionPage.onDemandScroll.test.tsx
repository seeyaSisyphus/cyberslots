/**
 * @vitest-environment jsdom
 *
 * 长对话按需加载与前插零跳变回归：
 *  - 低延迟 RTT 也不得让超长会话首屏串行整拉；冷启动探活不得挡住尾窗；
 *  - 首屏慢请求期间韧性补拉不得重入；后台暖窗封顶后仍保留手动按需分页；
 *  - 分页回包时手指仍在拖拽，不得立即改 DOM / scrollTop；松手后同帧锚点归位；
 *  - 多候选锚点在边界折叠组消失时不得退回错误的单锚点 / 高度差补偿。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

// Vitest 的模块替身必须在测试模块求值前安装，故此处例外使用动态 import。
vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from './SessionPage';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { RemoteMessage } from '../rpc/protocol';
import {
  applyPrependCompensation,
  capturePrependSnapshot,
  isPrependScrollBusy,
  waitForPrependIdle,
} from './prependAnchor';

const callMock = vi.spyOn(client, 'call');
const probeMock = vi.spyOn(client, 'probeAlive');
const now = 1_700_000_000_000;
let clock = 0;
let perfMock: MockInstance<() => number>;

function conversation(count: number): RemoteMessage[] {
  return Array.from({ length: count }, (_, i) =>
    i === count - 1
      ? ({ kind: 'user', id: `m-${i}`, turnId: i + 1, text: '最后一问', createdAt: i } as RemoteMessage)
      : i % 3 === 0
        ? ({ kind: 'user', id: `m-${i}`, turnId: i + 1, text: `提问 ${i}`, createdAt: i } as RemoteMessage)
        : i % 3 === 1
          ? ({ kind: 'thinking', id: `m-${i}`, turnId: i + 1, text: `思考 ${i}`, streaming: false, createdAt: i } as RemoteMessage)
          : ({ kind: 'text', id: `m-${i}`, turnId: i + 1, text: `回答 ${i}`, streaming: false, createdAt: i } as RemoteMessage),
  );
}

type PageParams = { sessionId: string; offset?: number; limit?: number };
const requestsOf = (method: string): PageParams[] =>
  callMock.mock.calls.filter((c) => c[0] === method).map((c) => c[1] as PageParams);

function seedStore(sessionId: string): void {
  useRemoteStore.setState({
    connState: 'ready',
    deviceToken: 'token',
    sessionsLoaded: true,
    sessions: [
      { id: sessionId, title: '长对话', engine: 'codex', status: 'idle', cwd: '/tmp/project', updatedAt: now, createdAt: now } as never,
    ],
    digests: {}, approvals: [], notifications: [], races: [], settings: undefined, toast: null,
    queues: {}, messagesInvalidated: {}, streamBySession: {}, dispatching: {}, runtimeBySession: {},
    archivedLoaded: true, archivedSessions: [], searchHighlight: null,
  });
  callMock.mockClear();
  probeMock.mockClear();
}

async function advance(ms: number): Promise<void> {
  let left = ms;
  while (left > 0) {
    const slice = Math.min(20, left);
    left -= slice;
    clock += slice;
    await act(async () => { await vi.advanceTimersByTimeAsync(slice); });
  }
}

async function mount(sessionId: string): Promise<{ root: Root; host: HTMLDivElement }> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(<SessionPage sessionId={sessionId} />); });
  await advance(60);
  return { root, host };
}

async function unmount(root: Root, host: HTMLDivElement): Promise<void> {
  await act(async () => { root.unmount(); });
  host.remove();
}

describe('长对话首屏与后台暖窗', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clock = 1_000;
    perfMock = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    useI18nStore.getState().setLocale('zh');
  });

  afterEach(() => {
    document.body.innerHTML = '';
    vi.clearAllTimers();
    vi.useRealTimers();
    perfMock.mockRestore();
    client.latencyMs = null;
    probeMock.mockImplementation(() => Promise.resolve(true));
  });

  it('低延迟 + 探活未回包：2000 条也先上 80 条尾窗，暖窗封顶且不读最早历史，手动仍可续载', async () => {
    const SID = 's-long-tail';
    const messages = conversation(2_000);
    seedStore(SID);
    client.latencyMs = 0;
    probeMock.mockImplementation(() => new Promise<boolean>(() => undefined)); // 永不回包：不得卡住首屏
    callMock.mockImplementation((method: string, params?: unknown) => {
      const p = (params ?? {}) as PageParams;
      if (method === 'session.getMessagesTail') {
        const limit = Math.max(0, p.limit ?? 0);
        return Promise.resolve({ total: messages.length, items: messages.slice(Math.max(0, messages.length - limit)) });
      }
      if (method === 'session.getMessages') {
        const offset = Math.max(0, p.offset ?? 0);
        const limit = Math.max(0, p.limit ?? 0);
        return Promise.resolve({ total: messages.length, items: messages.slice(offset, offset + limit) });
      }
      if (method === 'session.getMeta') return Promise.resolve({ id: SID, engine: 'codex', status: 'idle' });
      return Promise.resolve({});
    });

    const { root, host } = await mount(SID);
    try {
      // 旧实现低延迟会先在首屏前 fetchOlderRange 整拉；本断言在那个实现上必红。
      expect(requestsOf('session.getMessagesTail').map((p) => p.limit)).toEqual([80]);
      expect(requestsOf('session.getMessages')).toHaveLength(0);
      expect(host.querySelector('[data-msg-id="m-1999"]')).not.toBeNull();

      await advance(2_600); // 900ms 起步 + 260ms 分页链
      const warmCalls = requestsOf('session.getMessages').length;
      const loaded = host.querySelectorAll('[data-msg-id]').length;
      expect(warmCalls).toBeGreaterThan(0);
      expect(loaded).toBeGreaterThan(80);
      expect(loaded).toBeLessThan(500); // 不得一路整拉到 2000 条
      expect(requestsOf('session.getMessages').some((p) => p.offset === 0)).toBe(false);
      await advance(1_200);
      expect(requestsOf('session.getMessages')).toHaveLength(warmCalls); // 暖窗封顶，链真正停手

      const older = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('加载更早消息'));
      expect(older).toBeTruthy(); // 更早历史仍明确可按需取，不是被裁掉
      await act(async () => { (older as HTMLButtonElement).click(); });
      await advance(60);
      expect(requestsOf('session.getMessages').length).toBeGreaterThan(warmCalls);
    } finally {
      await unmount(root, host);
    }
  });

  it('首个尾窗请求未回包时，2.5s 韧性补拉不并发重入', async () => {
    const SID = 's-initial-single-flight';
    const messages = conversation(80);
    seedStore(SID);
    client.latencyMs = null;
    probeMock.mockImplementation(() => new Promise<boolean>(() => undefined));
    let releaseTail: ((value: { total: number; items: RemoteMessage[] }) => void) | null = null;
    callMock.mockImplementation((method: string) => {
      if (method === 'session.getMessagesTail') {
        return new Promise<{ total: number; items: RemoteMessage[] }>((resolve) => { releaseTail = resolve; });
      }
      return Promise.resolve({});
    });
    const { root, host } = await mount(SID);
    try {
      expect(requestsOf('session.getMessagesTail')).toHaveLength(1);
      await advance(7_000); // 快档补拉已触发多次，但同代首屏单飞仍只有这一个请求
      expect(requestsOf('session.getMessagesTail')).toHaveLength(1);
      await act(async () => { releaseTail?.({ total: messages.length, items: messages }); });
      await advance(60);
      expect(host.querySelector('[data-msg-id="m-79"]')).not.toBeNull();
    } finally {
      await unmount(root, host);
    }
  });
});

// ── 几何替身：只服务「回包发生在触摸拖拽中」的真实 SessionPage 集成用例 ──
const CLIENT_H = 640;
let heights = new Map<string, number>();
let scrollTopValue = 0;
let roCallbacks = new Set<ResizeObserverCallback>();
let restoreGeometry: () => void = () => undefined;

function heightOf(m: RemoteMessage): number {
  return m.kind === 'user' ? 60 : m.kind === 'thinking' ? 40 : 120;
}

function installGeometry(): void {
  heights = new Map();
  scrollTopValue = 0;
  roCallbacks = new Set();
  const orig = {
    rect: HTMLElement.prototype.getBoundingClientRect,
    scrollTop: Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop'),
    scrollHeight: Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight'),
    clientHeight: Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight'),
    ro: globalThis.ResizeObserver,
  };
  const isScroller = (el: Element): boolean => el.classList.contains('session-scroll');
  const ids = (): string[] => Array.from(document.querySelectorAll('.session-scroll [data-msg-id]')).map((n) => n.getAttribute('data-msg-id')!);
  const height = (): number => ids().reduce((sum, id) => sum + (heights.get(id) ?? 0), 0);
  const top = (id: string): number => {
    let y = 0;
    for (const current of ids()) {
      if (current === id) return y;
      y += heights.get(current) ?? 0;
    }
    return -1;
  };
  const rect = (y: number, h: number): DOMRect => ({ top: y, bottom: y + h, height: h, left: 0, right: 0, width: 0, x: 0, y, toJSON: () => ({}) }) as DOMRect;
  Object.defineProperty(Element.prototype, 'scrollTop', {
    configurable: true,
    get(this: Element) { return isScroller(this) ? scrollTopValue : 0; },
    set(this: Element, value: number) {
      if (!isScroller(this)) return;
      scrollTopValue = Math.max(0, Math.min(value, Math.max(0, height() - CLIENT_H)));
      this.dispatchEvent(new Event('scroll'));
    },
  });
  Object.defineProperty(Element.prototype, 'scrollHeight', {
    configurable: true,
    get(this: Element) { return isScroller(this) ? height() : (orig.scrollHeight?.get?.call(this) ?? 0); },
  });
  Object.defineProperty(Element.prototype, 'clientHeight', {
    configurable: true,
    get(this: Element) { return isScroller(this) ? CLIENT_H : (orig.clientHeight?.get?.call(this) ?? 0); },
  });
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement): DOMRect {
    if (isScroller(this)) return rect(0, CLIENT_H);
    const id = this.getAttribute('data-msg-id');
    return id == null ? orig.rect.call(this) : rect(top(id) - scrollTopValue, heights.get(id) ?? 0);
  };
  class MockRO {
    private readonly cb: ResizeObserverCallback;
    constructor(cb: ResizeObserverCallback) { this.cb = cb; roCallbacks.add(cb); }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void { roCallbacks.delete(this.cb); }
  }
  globalThis.ResizeObserver = MockRO as unknown as typeof ResizeObserver;
  restoreGeometry = () => {
    HTMLElement.prototype.getBoundingClientRect = orig.rect;
    if (orig.scrollTop) Object.defineProperty(Element.prototype, 'scrollTop', orig.scrollTop);
    if (orig.scrollHeight) Object.defineProperty(Element.prototype, 'scrollHeight', orig.scrollHeight);
    if (orig.clientHeight) Object.defineProperty(Element.prototype, 'clientHeight', orig.clientHeight);
    globalThis.ResizeObserver = orig.ro;
  };
}

function fireResize(): void {
  for (const cb of Array.from(roCallbacks)) cb([], {} as ResizeObserver);
}

function touch(type: string, target: HTMLElement | Window, y: number): void {
  const e = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(e, 'touches', { value: type === 'touchend' ? [] : [{ clientX: 80, clientY: y }] });
  Object.defineProperty(e, 'changedTouches', { value: [{ clientX: 80, clientY: y }] });
  target.dispatchEvent(e);
}

describe('分页回包与用户滑动竞态', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clock = 5_000;
    perfMock = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    useI18nStore.getState().setLocale('zh');
    installGeometry();
  });

  afterEach(() => {
    restoreGeometry();
    document.body.innerHTML = '';
    vi.clearAllTimers();
    vi.useRealTimers();
    perfMock.mockRestore();
    client.latencyMs = null;
    probeMock.mockImplementation(() => Promise.resolve(true));
  });

  it('回包时手指仍拖动：不前插不写滚动；松手后落地，屏上见证消息视口坐标不变', async () => {
    const SID = 's-touch-prepend';
    const messages = conversation(240);
    for (const m of messages) heights.set(m.id, heightOf(m));
    seedStore(SID);
    client.latencyMs = null;
    probeMock.mockImplementation(() => Promise.resolve(true));
    let gated: Array<() => void> | null = null;
    callMock.mockImplementation((method: string, params?: unknown) => {
      const p = (params ?? {}) as PageParams;
      if (method === 'session.getMessagesTail') {
        const limit = Math.max(0, p.limit ?? 0);
        return Promise.resolve({ total: messages.length, items: messages.slice(Math.max(0, messages.length - limit)) });
      }
      if (method === 'session.getMessages') {
        const offset = Math.max(0, p.offset ?? 0);
        const limit = Math.max(0, p.limit ?? 0);
        const result = { total: messages.length, items: messages.slice(offset, offset + limit) };
        const gate = gated;
        if (gate) {
          const { promise, resolve } = Promise.withResolvers<typeof result>();
          gate.push(() => resolve(result));
          return promise;
        }
        return Promise.resolve(result);
      }
      if (method === 'session.getMeta') return Promise.resolve({ id: SID, engine: 'codex', status: 'idle' });
      if (method === 'session.getUserImages') return Promise.resolve({});
      return Promise.resolve({});
    });
    const { root, host } = await mount(SID);
    try {
      const scroller = host.querySelector('.session-scroll') as HTMLElement;
      expect(scroller).toBeTruthy();
      act(() => { scroller.scrollTop = 120; });
      const beforeCount = host.querySelectorAll('[data-msg-id]').length;
      expect(beforeCount).toBe(80);
      const witness = Array.from(scroller.querySelectorAll<HTMLElement>('[data-msg-id]')).find((n) => n.getBoundingClientRect().bottom > 0)!;
      const witnessId = witness.getAttribute('data-msg-id')!;

      gated = [];
      act(() => { touch('touchstart', scroller, 400); });
      act(() => {
        touch('touchmove', window, 460);
        scroller.scrollTop = 100; // 向上滚动近顶，分页请求已发出，但手指尚未离开
      });
      await advance(40);
      expect(gated.length).toBeGreaterThan(0);
      const scrollBeforeReply = scroller.scrollTop;
      const pending = gated;
      gated = null;
      await act(async () => { for (const resolve of pending) resolve(); });
      await advance(400);
      expect(host.querySelectorAll('[data-msg-id]')).toHaveLength(beforeCount); // 旧实现回包即前插，此处必红
      expect(scroller.scrollTop).toBe(scrollBeforeReply); // 不得掐断本次拖拽

      const topBefore = host.querySelector(`[data-msg-id="${witnessId}"]`)!.getBoundingClientRect().top;
      act(() => { touch('touchend', window, 460); });
      await advance(180); // 松手宽限 + 前插等待节拍
      fireResize();
      const topAfter = host.querySelector(`[data-msg-id="${witnessId}"]`)!.getBoundingClientRect().top;
      expect(host.querySelectorAll('[data-msg-id]').length).toBeGreaterThan(beforeCount);
      expect(Math.abs(topAfter - topBefore)).toBeLessThanOrEqual(1);
    } finally {
      await unmount(root, host);
    }
  });
});

describe('前插锚点与惯性等待纯函数', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('首选边界折叠组消失后使用后续候选，见证项保持原视口位置', () => {
    const scroller = document.createElement('div');
    const content = document.createElement('div');
    const wrapper = document.createElement('div');
    content.appendChild(wrapper);
    const nodes = ['worked-turn', 'm-visible', 'm-next'].map((key) => {
      const node = document.createElement('div');
      node.dataset.itemKey = key;
      wrapper.appendChild(node);
      return node;
    });
    scroller.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2_000 });
    scroller.scrollTop = 300;
    let positions = [-50, 10, 100];
    nodes.forEach((node, i) => { node.getBoundingClientRect = () => ({ top: positions[i], bottom: positions[i] + 40 }) as DOMRect; });
    const snap = capturePrependSnapshot(scroller, content)!;
    expect(snap.anchors.map((a) => a.key)).toEqual(['m-visible', 'm-next']);

    // 前插 500px；首选候选也被整段 Worked for 吞并，必须落到 m-next，而非高度差猜测。
    nodes[0].remove();
    nodes[1].remove();
    positions = [0, 0, 900]; // 前插前内容坐标 400；上方插入 500px 后为 900。
    scroller.scrollTop = 300;
    // 与真实布局一致：rect.top = 存活项内容坐标 - 当前 scrollTop。
    nodes[2].getBoundingClientRect = () => ({ top: positions[2] - scroller.scrollTop, bottom: positions[2] + 40 - scroller.scrollTop }) as DOMRect;
    const applied = applyPrependCompensation(scroller, content, snap);
    expect(applied.appliedDelta).toBe(500);
    expect(scroller.scrollTop).toBe(800);
    expect(nodes[2].getBoundingClientRect().top).toBe(100);
  });

  it('触摸中 / 中段惯性为 busy，顶壁不等待；松手前等待不结束，中止立即退出', async () => {
    const scroller = document.createElement('div');
    Object.defineProperties(scroller, {
      scrollHeight: { value: 2_000 },
      clientHeight: { value: 400 },
    });
    scroller.scrollTop = 100;
    let touching = true;
    let abort = false;
    let lastScroll = performance.now();
    const opts = {
      getScroller: () => scroller,
      isTouchActive: () => touching,
      getLastUserScrollAt: () => lastScroll,
      shouldAbort: () => abort,
    };
    expect(isPrependScrollBusy(opts)).toBe(true);
    const waiting = waitForPrependIdle(opts);
    await new Promise((r) => setTimeout(r, 50));
    touching = false;
    lastScroll = 0;
    await expect(waiting).resolves.toBe(true);
    expect(isPrependScrollBusy(opts)).toBe(false);

    lastScroll = performance.now();
    expect(isPrependScrollBusy(opts)).toBe(true); // 离手中段惯性
    scroller.scrollTop = 0;
    expect(isPrependScrollBusy(opts)).toBe(false); // 已到顶壁：直接落地加载，不能卡分页
    abort = true;
    await expect(waitForPrependIdle(opts)).resolves.toBe(false);
  });
});
