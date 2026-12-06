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

/** 假时钟下推进到条件成立：固定毫秒等待在 v8 覆盖率 / 满载 lane 下会提前断言，
 *  或空转整段窗口；这里按虚拟时间片轮询，条件一成立即停（断言口径不变）。 */
async function advanceUntil(
  check: () => boolean,
  opts: { budgetMs?: number; stepMs?: number } = {},
): Promise<void> {
  const budgetMs = opts.budgetMs ?? 10_000;
  const stepMs = opts.stepMs ?? 20;
  for (let elapsed = 0; elapsed < budgetMs; elapsed += stepMs) {
    if (check()) return;
    await advance(stepMs);
  }
}

/** 推进到「渲染条数与请求数在 quietMs 内都不再变化」：暖加载 / 尾窗刷新是链式定时
 *  任务，固定等待可能停在两页之间；以静默窗口判定终态，避免把中间态当封顶。 */
async function advanceUntilSettled(
  probe: () => { count: number; calls: number },
  opts: { quietMs?: number; budgetMs?: number; minElapsedMs?: number } = {},
): Promise<void> {
  const quietMs = opts.quietMs ?? 600;
  const budgetMs = opts.budgetMs ?? 12_000;
  // 暖加载起步定时器在 900ms：静默窗口不能从 0 起算，否则会在定时器触发前误判封顶。
  const minElapsedMs = opts.minElapsedMs ?? 1_500;
  let last = probe();
  let quiet = 0;
  for (let elapsed = 0; elapsed < budgetMs; elapsed += 20) {
    if (elapsed >= minElapsedMs && quiet >= quietMs) return;
    await advance(20);
    const next = probe();
    if (next.count === last.count && next.calls === last.calls) quiet += 20;
    else quiet = 0;
    last = next;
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

  it('超长单轮（420 条连续工具调用 + turn_end）：首屏有界补页秒开，点击一次加载更早消息直接穿透折叠块露出提问', async () => {
    const SID = 's-long-folded-turn';
    const prefix = conversation(180);
    const targetUser: RemoteMessage = {
      kind: 'user',
      id: 'u-long-turn',
      turnId: 200,
      text: '重构协调器架构',
      createdAt: 1_000,
    };
    const steps: RemoteMessage[] = Array.from({ length: 420 }, (_, i) =>
      i % 2 === 0
        ? ({
            kind: 'thinking',
            id: `th-${i}`,
            turnId: 200,
            text: `思考步骤 ${i}`,
            streaming: false,
            durationMs: 500,
            createdAt: 1_001 + i,
          } as RemoteMessage)
        : ({
            kind: 'tool_call',
            id: `tc-${i}`,
            turnId: 200,
            title: `Read file_${i}.ts`,
            toolKind: 'read',
            toolName: 'read',
            status: 'completed',
            createdAt: 1_001 + i,
          } as RemoteMessage),
    );
    const tailAnswer: RemoteMessage[] = [
      { kind: 'text', id: 'ans-long', turnId: 200, text: '已全部修复并通过门禁', streaming: false, createdAt: 2_000 },
      { kind: 'turn_end', id: 'te-long', turnId: 200, durationMs: 60_000, createdAt: 2_001 } as RemoteMessage,
    ];
    const messages: RemoteMessage[] = [...prefix, targetUser, ...steps, ...tailAnswer];
    seedStore(SID);
    client.latencyMs = 250;
    callMock.mockImplementation((method: string, params?: unknown) => {
      const p = (params ?? {}) as PageParams & { beforeId?: string };
      if (method === 'session.getMessagesTail') {
        const limit = Math.max(0, p.limit ?? 0);
        return Promise.resolve({ total: messages.length, items: messages.slice(Math.max(0, messages.length - limit)) });
      }
      if (method === 'session.getMessages') {
        const limit = Math.max(0, p.limit ?? 0);
        if (p.beforeId) {
          const idx = messages.findIndex((m) => m.id === p.beforeId);
          if (idx < 0) return Promise.resolve({ total: messages.length, anchorMissing: true, items: [] });
          const start = Math.max(0, idx - Math.max(0, limit - 1));
          return Promise.resolve({ total: messages.length, start, items: messages.slice(start, idx + 1) });
        }
        const offset = Math.max(0, p.offset ?? 0);
        return Promise.resolve({ total: messages.length, items: messages.slice(offset, offset + limit) });
      }
      if (method === 'session.getMeta') return Promise.resolve({ id: SID, engine: 'codex', status: 'idle' });
      return Promise.resolve({});
    });

    const { root, host } = await mount(SID);
    try {
      // 首屏不得把 420 条工具调用一路串行补回提问才渲染：最多补 3 页即刻上屏结论正文
      expect(host.querySelector('[data-msg-id="ans-long"]')).not.toBeNull();
      expect(host.querySelector('[data-msg-id="u-long-turn"]')).toBeNull();
      expect(requestsOf('session.getMessages').length).toBeLessThanOrEqual(3);

      // 跑完后台暖窗（封顶 240 条，仍未到 422 条前的 u-long-turn）
      await advance(2_200);
      expect(host.querySelector('[data-msg-id="u-long-turn"]')).toBeNull();

      // 用户点击一次「加载更早消息」：不得只吃进 Worked for 折叠行让画面零变化，必须自动穿透直至露出提问气泡
      const btn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('加载更早消息')) as HTMLButtonElement;
      expect(btn).toBeTruthy();
      await act(async () => { btn.click(); });
      await advance(120);
      expect(host.querySelector('[data-msg-id="u-long-turn"]')).not.toBeNull();
      expect(host.textContent).toContain('重构协调器架构');
    } finally {
      await unmount(root, host);
    }
  });

  it('服务端消息重排或压缩导致下标漂移 / 锚点失效时，点击加载更早消息自动通过 beforeId 与重拉尾窗自愈', async () => {
    const SID = 's-anchor-heal';
    let serverMessages = conversation(500);
    seedStore(SID);
    client.latencyMs = 250;
    callMock.mockImplementation((method: string, params?: unknown) => {
      const p = (params ?? {}) as PageParams & { beforeId?: string };
      if (method === 'session.getMessagesTail') {
        const limit = Math.max(0, p.limit ?? 0);
        return Promise.resolve({
          total: serverMessages.length,
          items: serverMessages.slice(Math.max(0, serverMessages.length - limit)),
        });
      }
      if (method === 'session.getMessages') {
        const limit = Math.max(0, p.limit ?? 0);
        if (p.beforeId) {
          const idx = serverMessages.findIndex((m) => m.id === p.beforeId);
          if (idx < 0) return Promise.resolve({ total: serverMessages.length, anchorMissing: true, items: [] });
          const start = Math.max(0, idx - Math.max(0, limit - 1));
          return Promise.resolve({ total: serverMessages.length, start, items: serverMessages.slice(start, idx + 1) });
        }
        const offset = Math.max(0, p.offset ?? 0);
        return Promise.resolve({ total: serverMessages.length, items: serverMessages.slice(offset, offset + limit) });
      }
      if (method === 'session.getMeta') return Promise.resolve({ id: SID, engine: 'codex', status: 'idle' });
      return Promise.resolve({});
    });

    const { root, host } = await mount(SID);
    try {
      await advance(2_200);
      // 场景 A：服务端在前段插入了 3 条系统消息（纯 offset 会错位 3 格），beforeId 仍一次命中前插
      serverMessages = [
        { kind: 'system', id: 'sys-shift-1', turnId: 0, text: 'notice 1', createdAt: 1 },
        { kind: 'system', id: 'sys-shift-2', turnId: 0, text: 'notice 2', createdAt: 2 },
        { kind: 'system', id: 'sys-shift-3', turnId: 0, text: 'notice 3', createdAt: 3 },
        ...serverMessages,
      ];
      const countBefore = host.querySelectorAll('[data-msg-id]').length;
      const btn1 = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('加载更早消息')) as HTMLButtonElement;
      expect(btn1).toBeTruthy();
      await act(async () => { btn1.click(); });
      await advance(80);
      expect(host.querySelectorAll('[data-msg-id]').length).toBeGreaterThan(countBefore);

      // 场景 B：会话被上下文压缩为全新 30 条（旧锚点在服务端消失 → anchorMissing → 自动重拉尾窗并收起按钮）
      serverMessages = Array.from({ length: 30 }, (_, i) => ({
        kind: i % 2 === 0 ? 'user' : 'text',
        id: `compact-${i}`,
        turnId: i + 1,
        text: `压缩后消息 ${i}`,
        streaming: false,
        createdAt: 5_000 + i,
      })) as RemoteMessage[];
      const btn2 = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('加载更早消息')) as HTMLButtonElement;
      expect(btn2).toBeTruthy();
      await act(async () => { btn2.click(); });
      await advance(120);
      expect(host.querySelector('[data-msg-id="compact-29"]')).not.toBeNull();
      expect(Array.from(host.querySelectorAll('button')).some((b) => b.textContent?.includes('加载更早消息'))).toBe(false);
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
  // 几何缓存：旧实现每个 rect 都重新 querySelectorAll 再从头累加，前插 N 条后的
  // 锚点采集会退化成 O(N²)（v8 覆盖率 lane 实测整例 70s 超时 → 14s）。缓存用
  // MutationObserver + takeRecords 同步失效，几何口径与逐次扫描完全一致。
  let scrollerEl: Element | null = null;
  let observed: Element | null = null;
  let dirty = true;
  let cachedSignature = '';
  let cachedIds: string[] = [];
  let cachedTops = new Map<string, number>();
  let cachedHeight = 0;
  const observer = new MutationObserver(() => { dirty = true; });
  const contentOf = (): Element | null => {
    if (!scrollerEl || !scrollerEl.isConnected) scrollerEl = document.querySelector('.session-scroll');
    const content = scrollerEl?.firstElementChild ?? null;
    if (content !== observed) {
      observer.disconnect();
      if (content) observer.observe(content, { childList: true, subtree: true });
      observed = content;
      dirty = true;
    }
    return content;
  };
  const signatureOf = (content: Element | null): string => {
    if (!content) return '';
    const first = content.firstElementChild as HTMLElement | null;
    const last = content.lastElementChild as HTMLElement | null;
    return `${content.childElementCount}:${first?.dataset.itemKey ?? ''}:${last?.dataset.itemKey ?? ''}`;
  };
  const refresh = (): void => {
    const content = contentOf();
    // React 的 DOM 变更发生在 layout effect 之前，MutationObserver 回调要等微任务；
    // takeRecords 同步取走未派发记录，保证同一次 commit 里的 rect 读到的就是新布局。
    if (observer.takeRecords().length > 0) dirty = true;
    const signature = signatureOf(content);
    if (!dirty && signature === cachedSignature) return;
    dirty = false;
    cachedSignature = signature;
    cachedIds = content
      ? Array.from(content.querySelectorAll('[data-msg-id]')).map((n) => n.getAttribute('data-msg-id')!)
      : [];
    cachedTops = new Map();
    let y = 0;
    for (const id of cachedIds) {
      cachedTops.set(id, y);
      y += heights.get(id) ?? 0;
    }
    cachedHeight = y;
  };
  const height = (): number => {
    refresh();
    return cachedHeight;
  };
  const top = (id: string): number => {
    refresh();
    if (!cachedTops.has(id)) {
      dirty = true;
      refresh();
    }
    return cachedTops.get(id) ?? -1;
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
    observer.disconnect();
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

  it('活跃会话尾部刷新改变 total 时，点击加载更早消息一次成功且按钮 DOM 不反复闪烁重挂', async () => {
    const SID = 's-active-tail-growth';
    const messages = conversation(2_000);
    for (const m of messages) heights.set(m.id, heightOf(m));
    seedStore(SID);
    useRemoteStore.setState({
      sessions: [
        { id: SID, title: '长运行对话', engine: 'codex', status: 'running', cwd: '/tmp/project', updatedAt: now, createdAt: now } as never,
      ],
    });
    client.latencyMs = 1_300;
    let holdOlder: Array<() => void> | null = null;
    callMock.mockImplementation((method: string, params?: unknown) => {
      const p = (params ?? {}) as PageParams;
      if (method === 'session.getMessagesTail') {
        const limit = Math.max(0, p.limit ?? 0);
        return Promise.resolve({ total: messages.length, items: messages.slice(Math.max(0, messages.length - limit)) });
      }
      if (method === 'session.getMessages') {
        const offset = Math.max(0, p.offset ?? 0);
        const limit = Math.max(0, p.limit ?? 0);
        const res = { total: messages.length, items: messages.slice(offset, offset + limit) };
        if (holdOlder) {
          const { promise, resolve } = Promise.withResolvers<typeof res>();
          holdOlder.push(() => resolve(res));
          return promise;
        }
        return Promise.resolve(res);
      }
      if (method === 'session.getMeta') return Promise.resolve({ id: SID, engine: 'codex', status: 'running' });
      if (method === 'session.getUserImages') return Promise.resolve({});
      return Promise.resolve({});
    });

    const { root, host } = await mount(SID);
    try {
      // 等暖加载真正封顶（条数与请求数静默）后停手，露出现场的「↑ 上滑或点击加载更早消息」按钮
      await advanceUntilSettled(() => ({
        count: host.querySelectorAll('[data-msg-id]').length,
        calls: requestsOf('session.getMessages').length,
      }));
      const countBeforeClick = host.querySelectorAll('[data-msg-id]').length;
      expect(countBeforeClick).toBeGreaterThanOrEqual(240);
      const btn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('加载更早消息')) as HTMLButtonElement;
      expect(btn).toBeTruthy();

      // 点击触发手动翻页（开启门控让请求停在半途），同时活跃会话收到 invalidate + refetch 推进 total
      holdOlder = [];
      await act(async () => { btn.click(); });
      await advanceUntil(() => holdOlder !== null && holdOlder.length === 1, { budgetMs: 2_000 });
      expect(btn.textContent).toContain('正在加载历史消息');
      expect(holdOlder.length).toBe(1);

      const newMsg = { kind: 'text', id: `m-${messages.length}`, turnId: 900, text: '新增尾部消息', streaming: false, createdAt: 9999 } as RemoteMessage;
      heights.set(newMsg.id, 60);
      messages.push(newMsg);
      act(() => {
        useRemoteStore.setState((s) => ({ messagesInvalidated: { ...s.messagesInvalidated, [SID]: (s.messagesInvalidated[SID] ?? 0) + 1 } }));
      });
      // 触发 refetch(300ms)，total 涨到 801：轮询到新尾部消息真正上屏，而不是等固定 400ms
      await advanceUntil(() => host.querySelector(`[data-msg-id="${newMsg.id}"]`) !== null, { budgetMs: 3_000 });

      // 放行在途历史请求：旧实现因 sameWindowShape 判 total 不一致直接弃置回退；新实现应成功合入且不重挂按钮 DOM
      const pending = holdOlder;
      holdOlder = null;
      await act(async () => { for (const resolve of pending) resolve(); });
      // 回包要等前插避让（最多 720ms）+ 提交渲染：轮询到条数真正增长后再断言
      await advanceUntil(
        () => host.querySelectorAll('[data-msg-id]').length > countBeforeClick + 1,
        { budgetMs: 8_000 },
      );
      expect(host.querySelectorAll('[data-msg-id]').length).toBeGreaterThan(countBeforeClick + 1);
      const btnAfter = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('加载更早消息')) as HTMLButtonElement | undefined;
      expect(btnAfter).toBe(btn);
    } finally {
      await unmount(root, host);
    }
  }, 120_000);

  it('在顶部连续失败时退避停手，不因微颤滚动陷入来回闪烁，手动点击立即绕过冷却重试', async () => {
    const SID = 's-fail-no-flicker';
    const messages = conversation(800);
    for (const m of messages) heights.set(m.id, heightOf(m));
    seedStore(SID);
    let failGetMessages = false;
    callMock.mockImplementation((method: string, params?: unknown) => {
      const p = (params ?? {}) as PageParams;
      if (method === 'session.getMessagesTail') {
        const limit = Math.max(0, p.limit ?? 0);
        return Promise.resolve({ total: messages.length, items: messages.slice(Math.max(0, messages.length - limit)) });
      }
      if (method === 'session.getMessages') {
        if (failGetMessages) return Promise.reject(new Error('network blip'));
        const offset = Math.max(0, p.offset ?? 0);
        const limit = Math.max(0, p.limit ?? 0);
        return Promise.resolve({ total: messages.length, items: messages.slice(offset, offset + limit) });
      }
      if (method === 'session.getMeta') return Promise.resolve({ id: SID, engine: 'codex', status: 'idle' });
      if (method === 'session.getUserImages') return Promise.resolve({});
      return Promise.resolve({});
    });

    const { root, host } = await mount(SID);
    try {
      // 先等暖加载停手（正常封顶 >= 240 条；不把固定 2600ms 当终态）
      await advanceUntilSettled(() => ({
        count: host.querySelectorAll('[data-msg-id]').length,
        calls: requestsOf('session.getMessages').length,
      }));
      const countWarm = host.querySelectorAll('[data-msg-id]').length;
      const scroller = host.querySelector('.session-scroll') as HTMLElement;
      const callsBeforeFail = requestsOf('session.getMessages').length;

      failGetMessages = true;
      act(() => { scroller.scrollTop = 10; }); // 触发第 1 次滚动加载（失败）
      await advanceUntil(
        () => requestsOf('session.getMessages').length - callsBeforeFail >= 1,
        { budgetMs: 2_000 },
      );
      expect(requestsOf('session.getMessages').length - callsBeforeFail).toBe(1);

      // 冷却期内即使顶部发生轻微 scroll 抖动，也不得反复拉起加载
      act(() => { scroller.scrollTop = 12; });
      await advance(80); // 负例：只能等过这段窗口确认「没有新请求」
      expect(requestsOf('session.getMessages').length - callsBeforeFail).toBe(1);

      // 900ms 仅允许有界补救重试 1 次（共 2 次），再失败后必须安静回落按钮态、不再每 900ms 闪烁
      await advance(4_000); // 这 4s 是被观察的退避窗口本身（不是等条件），固定推进覆盖后续潜在重试点
      const callsAfterBackoff = requestsOf('session.getMessages').length - callsBeforeFail;
      expect(callsAfterBackoff).toBe(2);

      // 恢复正常后，显式点击顶部按钮应立刻绕过冷却并成功前插更早历史
      failGetMessages = false;
      const btn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('加载更早消息')) as HTMLButtonElement;
      expect(btn).toBeTruthy();
      await act(async () => { btn.click(); });
      // 手动点击要绕过冷却并完成前插：轮询到条数真正超过暖窗基线后再断言
      await advanceUntil(
        () => host.querySelectorAll('[data-msg-id]').length > countWarm,
        { budgetMs: 8_000 },
      );
      expect(host.querySelectorAll('[data-msg-id]').length).toBeGreaterThan(countWarm);
    } finally {
      await unmount(root, host);
    }
  }, 120_000);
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
