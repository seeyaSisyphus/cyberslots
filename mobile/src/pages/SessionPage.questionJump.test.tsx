/**
 * @vitest-environment jsdom
 *
 * SessionPage 定位事务（jump lock）验收用例：点击吸顶提问胶囊回跳的 A–F 组。
 *
 * 为什么自带几何替身：jsdom 没有布局引擎（scrollHeight/clientHeight 恒 0、rect 全零），
 * 而本 bug 的机理**只在几何成立时才存在** ——
 *   ① 任何程序化 scrollTop 写入都会取消在途 smooth scroll（替身显式复刻：非动画自身的
 *      写入即取消在途动画）→ 症状「只滑一半」；
 *   ② 内容高度变化（图片回包 / 前插 / 折叠）会移动目标的内容坐标 → 旧的一次测量落空；
 *   ③ RO 贴底分支在内容瞬态不满一屏时抹掉粘性打断 → 随后内容增长即被拽回底部。
 * 替身按消息 id 维护高度表，推出内容坐标 / rect / offsetTop / offsetHeight /
 * scrollHeight / clientHeight，并把 scrollTop 写入钳到 [0, maxScroll]（与浏览器一致）；
 * DOM 顺序每片从 `.session-scroll [data-msg-id]` 重新采集（前插 / 换源自动跟上）。
 *
 * 加载策略：只挂**尾部 80 条**窗口（FIRST_PAINT_TAIL），900ms 自动前插链会把完整历史
 * 补进来 —— 这正是定位期间「目标坐标整体漂移数千 px」的真实场景。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from './SessionPage';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { RemoteMessage } from '../rpc/protocol';

const callMock = vi.spyOn(client, 'call');
const SID = 'sess-jump-1';
const CLIENT_H = 240;
const TAIL = 80; // = FIRST_PAINT_TAIL

type Smooth = { from: number; to: number; t: number; dur: number };
type Geom = {
  readonly order: string[];
  heights: Map<string, number>;
  readonly scrollTop: number;
  writes: number[];
  smooth: Smooth | null;
  scrollHeight: () => number;
  maxScroll: () => number;
  contentTop: (id: string) => number;
  readonly smoothCalls: number;
  /** 在途平滑动画被「非动画自身」的 scrollTop 写入腰斩的次数（本 bug 的直接指纹）。 */
  readonly cancelCount: number;
  /**
   * 其中**与定位事务无关**的腰斩次数（调用栈里没有 jump-lock 的帧：RO 贴底 / 视口锚定 /
   * 前插补偿等）。这正是「让位闸门」要压到 0 的量 —— 事务自己的重定向/终局校正不算。
   */
  readonly unrelatedCancel: number;
  setScrollTop: (v: number) => void;
  setOrder: (ids: string[]) => void;
  grow: (id: string, px: number) => void;
  /**
   * 内容收缩 + **浏览器自发钳位**：真实布局里内容变矮后，若 scrollTop 顶过新的
   * maxScroll，浏览器会把它钳到内容末尾并派发一次 scroll 事件 —— 这就是
   * 「内容回缩 → 视口被甩到内容末尾」的机理（夹具原先只在**应用写入**时钳位，
   * 复现不到「布局自己钳」这一形）。
   */
  shrink: (id: string, px: number) => void;
  advance: (ms: number) => void;
  fireResize: () => void;
  restore: () => void;
};

function buildConversation(turns: number): RemoteMessage[] {
  const out: RemoteMessage[] = [];
  for (let t = 0; t < turns; t += 1) {
    const base = t * 3;
    out.push({
      id: `m-${base}`,
      turnId: t,
      kind: 'user',
      text: `提问 ${t}`,
      createdAt: base,
      ...(t % 5 === 0 ? { imageCount: 1 } : {}),
    } as RemoteMessage);
    out.push({ id: `m-${base + 1}`, turnId: t, kind: 'thinking', text: `思考 ${t}`, streaming: false, createdAt: base + 1 } as RemoteMessage);
    out.push({ id: `m-${base + 2}`, turnId: t, kind: 'text', text: `回答 ${t}`, streaming: false, createdAt: base + 2 } as RemoteMessage);
  }
  return out;
}

const heightOf = (m: RemoteMessage): number =>
  m.kind === 'user' ? 60 + ((m as unknown as { imageCount?: number }).imageCount ? 200 : 0) : m.kind === 'thinking' ? 40 : 120;

/** 短会话（E 组）用的一屏以内基线：4 条短消息合计 200px < 视口 240px。 */
function buildShortConversation(): RemoteMessage[] {
  const short = (id: string, kind: RemoteMessage['kind'], text: string): RemoteMessage =>
    ({ id, turnId: 1, kind, text, streaming: false, createdAt: 1 }) as RemoteMessage;
  return [short('s-1', 'user', '短问 1'), short('s-2', 'text', '短答 1'), short('s-3', 'user', '短问 2'), short('s-4', 'text', '短答 2')];
}

let geom: Geom;
let allMessages: RemoteMessage[];
let renderedIds: string[];

function installGeometry(): Geom {
  const heights = new Map<string, number>();
  let order: string[] = [];
  let scrollTopValue = 120; // 起点：略偏中，首屏 pin 可见
  let smooth: Smooth | null = null;
  let smoothCalls = 0;
  let cancelCount = 0;
  let unrelatedCancel = 0;
  const writes: number[] = [];
  const roCbs = new Set<ResizeObserverCallback>();

  const scrollHeight = (): number => order.reduce((s, id) => s + (heights.get(id) ?? 0), 0);
  const maxScroll = (): number => Math.max(0, scrollHeight() - CLIENT_H);
  const contentTop = (id: string): number => {
    let y = 0;
    for (const k of order) {
      if (k === id) return y;
      y += heights.get(k) ?? 0;
    }
    return -1;
  };
  const scrollerNow = (): HTMLElement | null => document.querySelector('.session-scroll');
  const write = (v: number, internal: boolean): void => {
    if (!internal) {
      if (smooth) {
        cancelCount += 1; // 复刻「程序化写入腰斩平滑滚动」
        const stack = new Error().stack ?? '';
        if (!/retargetJump|snapJumpTo|jumpTick|beginJumpToMessage/.test(stack)) unrelatedCancel += 1;
      }
      smooth = null;
      writes.push(v);
    }
    const next = v > maxScroll() ? maxScroll() : Math.max(0, v);
    if (next === scrollTopValue) return;
    scrollTopValue = next;
    scrollerNow()?.dispatchEvent(new Event('scroll'));
  };

  const orig = {
    rect: Element.prototype.getBoundingClientRect,
    scrollTo: (Element.prototype as unknown as { scrollTo?: unknown }).scrollTo,
    offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight'),
    offsetTop: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetTop'),
    scrollHeight: Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight'),
    clientHeight: Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight'),
    scrollTop: Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop'),
    ro: globalThis.ResizeObserver,
  };
  const isScroller = (el: Element): boolean => el.classList.contains('session-scroll');
  const rectOf = (t: number, h: number): DOMRect =>
    ({ top: t, bottom: t + h, height: h, left: 0, right: 0, width: 0, x: 0, y: t, toJSON: () => ({}) }) as DOMRect;
  const nodeId = (el: HTMLElement): string | null => el.getAttribute('data-msg-id');

  Object.defineProperty(Element.prototype, 'scrollTop', {
    configurable: true,
    get(this: Element) {
      return isScroller(this) ? scrollTopValue : 0;
    },
    set(this: Element, v: number) {
      if (isScroller(this)) write(v, false);
    },
  });
  Object.defineProperty(Element.prototype, 'scrollHeight', {
    configurable: true,
    get(this: Element) {
      return isScroller(this) ? scrollHeight() : (orig.scrollHeight?.get?.call(this) ?? 0);
    },
  });
  Object.defineProperty(Element.prototype, 'clientHeight', {
    configurable: true,
    get(this: Element) {
      return isScroller(this) ? CLIENT_H : (orig.clientHeight?.get?.call(this) ?? 0);
    },
  });
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement): DOMRect {
    if (isScroller(this)) return rectOf(0, CLIENT_H);
    const id = nodeId(this);
    if (id == null) return orig.rect.call(this);
    return rectOf(contentTop(id) - scrollTopValue, heights.get(id) ?? 0);
  };
  Object.defineProperty(HTMLElement.prototype, 'offsetTop', {
    configurable: true,
    get(this: HTMLElement) {
      const id = nodeId(this);
      return id == null ? (orig.offsetTop?.get?.call(this) ?? 0) : contentTop(id);
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      const id = nodeId(this);
      return id == null ? (orig.offsetHeight?.get?.call(this) ?? 0) : (heights.get(id) ?? 0);
    },
  });
  (HTMLElement.prototype as unknown as { scrollTo: (o: ScrollToOptions | number) => void }).scrollTo = function (
    this: HTMLElement,
    opts: ScrollToOptions | number,
  ): void {
    if (!isScroller(this)) {
      if (typeof orig.scrollTo === 'function') (orig.scrollTo as (this: Element, o: unknown) => void).call(this, opts);
      return;
    }
    const top = typeof opts === 'number' ? opts : (opts.top ?? 0);
    const behavior = typeof opts === 'number' ? 'auto' : (opts.behavior ?? 'auto');
    if (behavior === 'smooth') {
      smoothCalls += 1;
      smooth = { from: scrollTopValue, to: Math.max(0, Math.min(top, maxScroll())), t: 0, dur: 400 };
      return;
    }
    write(top, false);
  };

  class MockRO {
    private readonly cb: ResizeObserverCallback;
    constructor(cb: ResizeObserverCallback) {
      this.cb = cb;
      roCbs.add(cb);
    }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {
      roCbs.delete(this.cb);
    }
  }
  globalThis.ResizeObserver = MockRO as unknown as typeof ResizeObserver;

  return {
    heights,
    writes,
    get order() {
      return order;
    },
    get scrollTop() {
      return scrollTopValue;
    },
    get smooth() {
      return smooth;
    },
    set smooth(v) {
      smooth = v;
    },
    scrollHeight,
    maxScroll,
    contentTop,
    get smoothCalls() {
      return smoothCalls;
    },
    get cancelCount() {
      return cancelCount;
    },
    get unrelatedCancel() {
      return unrelatedCancel;
    },
    setScrollTop: (v) => write(v, false),
    setOrder: (ids) => {
      order = ids;
    },
    grow: (id, px) => heights.set(id, (heights.get(id) ?? 0) + px),
    /** 收缩（内容变矮）+ 浏览器自发钳位：只在 scrollTop 顶过新 maxScroll 时才钳并派发
     *  scroll（与真浏览器一致 —— 没越界就不产生事件，也就不该惊动任何复挂判据）。 */
    shrink: (id, px) => {
      heights.set(id, Math.max(0, (heights.get(id) ?? 0) - px));
      const clamped = Math.min(scrollTopValue, maxScroll());
      if (clamped !== scrollTopValue) {
        scrollTopValue = clamped;
        scrollerNow()?.dispatchEvent(new Event('scroll'));
      }
    },
    advance: (ms) => {
      if (!smooth) return;
      smooth.t += ms;
      const p = Math.min(1, smooth.t / smooth.dur);
      write(smooth.from + (smooth.to - smooth.from) * p, true);
      if (p >= 1) smooth = null;
    },
    fireResize: () => {
      for (const cb of Array.from(roCbs)) cb([], {} as ResizeObserver);
    },
    restore: () => {
      Element.prototype.getBoundingClientRect = orig.rect;
      if (typeof orig.scrollTo === 'function') (Element.prototype as unknown as { scrollTo: unknown }).scrollTo = orig.scrollTo;
      if (orig.offsetHeight) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', orig.offsetHeight);
      if (orig.offsetTop) Object.defineProperty(HTMLElement.prototype, 'offsetTop', orig.offsetTop);
      if (orig.scrollHeight) Object.defineProperty(Element.prototype, 'scrollHeight', orig.scrollHeight);
      if (orig.clientHeight) Object.defineProperty(Element.prototype, 'clientHeight', orig.clientHeight);
      if (orig.scrollTop) Object.defineProperty(Element.prototype, 'scrollTop', orig.scrollTop);
      globalThis.ResizeObserver = orig.ro;
    },
  };
}

function syncOrderFromDom(): void {
  const ids: string[] = [];
  for (const n of Array.from(document.querySelectorAll('.session-scroll [data-msg-id]'))) {
    ids.push(n.getAttribute('data-msg-id')!);
  }
  renderedIds = ids;
  geom.setOrder(ids);
}

/**
 * 推进虚拟时间 + 推进几何动画 + 按需派发 RO（真机上由内容高度变化驱动）。
 *
 * **在途平滑动画期间必须逐帧推进**：本 bug 的机理正是「飞行中任何 scrollTop 写入
 * 都会腰斩 smooth scroll」——一次跳到动画终点会让这段窗口消失，测试就失去判别力
 * （实测：把动画一把快进到底时，连「退回旧实现」都能通过）。动画结束后可按大块推进。
 */
async function settle(ms: number): Promise<void> {
  let left = ms;
  while (left > 0) {
    const slice = Math.min(geom.smooth ? 16 : 120, left);
    left -= slice;
    await act(async () => {
      geom.advance(slice);
      await vi.advanceTimersByTimeAsync(slice);
      syncOrderFromDom();
      geom.fireResize();
    });
  }
}

/** 分段等待 + 每段一次 RO（真机上 RO 由内容高度变化驱动）。 */
async function pump(ms: number, every = 50): Promise<void> {
  let left = ms;
  while (left > 0) {
    const slice = Math.min(every, left);
    left -= slice;
    await settle(slice);
  }
}


async function mountPage(extraMs = 120): Promise<{ root: ReturnType<typeof createRoot>; host: HTMLDivElement }> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<SessionPage sessionId={SID} />);
  });
  await settle(extraMs);
  return { root, host };
}

/** 灌高度表 + 同步 DOM 顺序。 */
function seedHeights(overrides?: (m: RemoteMessage) => number): void {
  for (const m of allMessages) geom.heights.set(m.id, overrides ? overrides(m) : heightOf(m));
  syncOrderFromDom();
}

/** 指定消息节点相对滚动容器顶边的偏移（落位留白，验收口径 12±8px）。 */
function offsetOf(host: HTMLElement, id: string): number | null {
  const el = host.querySelector(`[data-msg-id="${id}"]`) as HTMLElement | null;
  if (!el) return null;
  const scroller = host.querySelector('.session-scroll') as HTMLElement;
  return el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
}

function flashId(host: HTMLElement): string | null {
  return (host.querySelector('.search-flash') as HTMLElement | null)?.getAttribute('data-msg-id') ?? null;
}

/**
 * 在**目标之上**制造内容高度增长（图片回包 / 前插的等价物）。
 *
 * 为什么必须是「目标之上」而不是「视口之上」：视口上方的增长会被视口锚定
 * （holdViewAnchor）等量补偿，目标与视口一起下移、相对偏移不变 —— 那样测不出
 * 「落点失效」；只有目标之上的增长会让目标的**内容坐标**整体漂移，而视口不动，
 * 于是必须由定位事务重新定向才能回到正确落点。这正是本 bug 「只滑一半 / 被挪走」的形态。
 */
function growAboveTarget(host: HTMLElement, targetId: string, px: number): void {
  const ids = renderedIds;
  const idx = ids.indexOf(targetId);
  const pick = idx > 0 ? ids[Math.min(idx - 1, ids.length - 1)] : ids[0];
  if (pick) geom.grow(pick, px);
}

/** 模拟「用户已向上翻到中部」：吸顶胶囊随之钉住中部提问（离底远，落点可判别）。 */
async function scrollToRatio(host: HTMLElement, ratio: number): Promise<void> {
  geom.setScrollTop(ratio * geom.maxScroll());
  await settle(60); // scroll 事件 + rAF 节流的胶囊重算
  syncOrderFromDom();
}

/** 模拟「用户回到底部」：真实回底一定伴随 scrollTop 位移（否则 onScroll 的 near 判据不成立）。 */
async function scrollToBottomForReal(host: HTMLElement): Promise<void> {
  geom.setScrollTop(geom.maxScroll());
  await settle(60);
  syncOrderFromDom();
}

/** 视口上方内容回缩（图片重排 / 折叠收口 / 历史加载行消失的等价物）。
 *  超过落点距底量时，夹具的 shrink 会复刻浏览器的**自发钳位**：scrollTop 被顶过新的
 *  maxScroll → 钳到内容末尾并派发一次 scroll —— 这正是「视口被甩到内容末尾」的机理。 */
function shrinkAbove(host: HTMLElement, px: number): void {
  const first = renderedIds[0];
  if (first) geom.shrink(first, px);
}

/** 当前距底距离（px）。 */
function distToBottom(): number {
  return geom.scrollHeight() - geom.scrollTop - CLIENT_H;
}

/** 等滚动容器 / 胶囊就绪（列表上屏与首屏定位是异步的）。 */
async function waitFor(host: HTMLElement, sel: string, ms = 3000): Promise<HTMLElement | null> {
  let left = ms;
  while (left > 0) {
    const hit = host.querySelector(sel) as HTMLElement | null;
    if (hit) return hit;
    left -= 50;
    await settle(50);
  }
  return host.querySelector(sel) as HTMLElement | null;
}

/** 吸顶胶囊：取最新一颗（底缘刚越过顶边的提问是最容易被点到的）。 */
function clickPin(host: HTMLElement): boolean {
  const btns = Array.from(host.querySelectorAll('button')).filter((b) => b.getAttribute('aria-label') === '回到这条提问');
  const btn = btns[btns.length - 1];
  if (!btn) return false;
  act(() => {
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  return true;
}

function backToBottom(host: HTMLElement): boolean {
  const btn = Array.from(host.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === '回到底部');
  if (!btn) return false;
  act(() => {
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  return true;
}


describe('SessionPage 定位事务（吸顶提问胶囊回跳）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useI18nStore.getState().setLocale('zh');
    allMessages = buildConversation(60); // 180 条：含图片（每 5 轮）与 thinking（几何量级足够复现漂移）
    geom = installGeometry();
    renderedIds = [];
    useRemoteStore.setState({
      connState: 'ready',
      deviceToken: 'token',
      sessionsLoaded: true,
      sessions: [
        {
          id: SID, engine: 'codex', title: '定位事务会话', cwd: '/test', status: 'idle', chatMode: 'work',
          modelId: 'gpt-5', permissionMode: 'default', planMode: false, pinned: false, updatedAt: Date.now(),
        } as never,
      ],
      runtimeBySession: {},
      digests: {}, approvals: [], notifications: [], races: [], queues: {}, messagesInvalidated: {},
      streamBySession: {}, dispatching: {}, searchHighlight: null,
    });
    callMock.mockImplementation((method: string, params?: unknown): Promise<unknown> => {
      const p = (params ?? {}) as { offset?: number; limit?: number };
      if (method === 'session.getMessagesTail') {
        const limit = Math.max(0, p.limit ?? 0);
        return Promise.resolve({ total: allMessages.length, items: allMessages.slice(Math.max(0, allMessages.length - limit)) });
      }
      if (method === 'session.getMessages') {
        const offset = Math.max(0, p.offset ?? 0);
        const limit = Math.max(0, p.limit ?? 0);
        return Promise.resolve({ total: allMessages.length, items: allMessages.slice(offset, offset + limit) });
      }
      if (method === 'session.getMeta') {
        return Promise.resolve({ id: SID, engine: 'codex', title: '定位事务会话', cwd: '/test', status: 'idle', createdAt: 0, updatedAt: 0 });
      }
      if (method === 'session.getQueued') return Promise.resolve({ sessionId: SID, items: [] });
      if (method === 'session.getUserImages') return Promise.resolve({});
      return Promise.resolve({});
    });
  });

  afterEach(() => {
    geom.restore();
    document.body.innerHTML = '';
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('A 基本定位：点胶囊平滑回跳，目标落在顶部 12±8px；连点 10 次结果一致', async () => {
    const { root, host } = await mountPage(1600); // 自动前插链已把完整历史补进来
    try {
      seedHeights();
      expect(geom.order.length).toBeGreaterThan(TAIL); // 400+ 条已上屏
      await scrollToRatio(host, 0.45); // 用户已翻到中部：吸顶胶囊钉住中部提问
      expect(await waitFor(host, 'button[aria-label="回到这条提问"]')).not.toBeNull();

      expect(clickPin(host)).toBe(true);
      const id = flashId(host);
      expect(id).not.toBeNull(); // 高亮与落点原子完成
      await settle(700);
      // 飞行途中注入内容高度变化（图片回包 / 折叠动画的真实形态）：RO 与视口锚定都会
      // 争着写 scrollTop —— 没有定位事务的让位闸门，在途平滑滚动会被就地腰斩并停在半程。
      growAboveTarget(host, id!, 800);
      geom.fireResize();
      await settle(200);
      // 根因指纹：飞行中的腰斩只允许来自事务自身的终局校正（≤ 1 次/次点击）；
      // 无关写入方（RO 贴底、视口锚定、前插补偿）在锁内必须完全让位。
      // 根因指纹（机制真值）：在途平滑动画只允许被「事务自己重新起动画」取代；
      // 无关写入方（RO 贴底、视口锚定、前插补偿）在锁内必须完全让位 ——
      // 实测摘掉闸门后 holdViewAnchor 会反复腰斩动画，本断言当场变红。
      expect(geom.unrelatedCancel).toBe(0); // 只有事务自己在动视口：无关写入方（RO 贴底 / 视口锚定 / 前插补偿）全部让位
      const first = offsetOf(host, id!);
      expect(first).not.toBeNull();
      expect(Math.abs((first as number) - 12)).toBeLessThanOrEqual(8);

      let lastId = id!;
      for (let i = 0; i < 10; i += 1) {
        expect(clickPin(host)).toBe(true);
        const eachId = flashId(host); // 逐次点击各自的目标（视口上移后钉住的是上一条提问）
        expect(eachId).not.toBeNull();
        lastId = eachId!;
        await settle(300);
        growAboveTarget(host, eachId!, 300); // 每次飞行途中，目标之上都有内容增长（前插等价）
        geom.fireResize();
        await settle(400);
        const off = offsetOf(host, lastId);
        expect(off).not.toBeNull();
        expect(Math.abs((off as number) - 12)).toBeLessThanOrEqual(8);
      }
      await pump(2600);
      expect(Math.abs((offsetOf(host, lastId) as number) - 12)).toBeLessThanOrEqual(8);
      expect(geom.scrollTop).not.toBe(geom.maxScroll()); // 释放后绝不回退贴底
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  }, 60_000);

  it('B 抗回底：定位后注入前插漂移 / refetch 合并 / 图片增长，仍保持落点', async () => {
    const { root, host } = await mountPage(1600);
    try {
      seedHeights();
      // 起点严格贴底（用户报障场景：滑到底部读最新回答时点胶囊回跳）：此时滚动
      // 已在底部停稳，onListScroll 的 120ms 近底落定链处于「已武装」状态 —— 事务若不清它，
      // 就会在动画起步窗口内复位贴底标志，随后 RO 直接把视口拽回底部。
      await scrollToBottomForReal(host);
      await settle(200); // 让近底落定定时器武装
      expect(geom.scrollTop).toBe(geom.maxScroll());
      expect(await waitFor(host, 'button[aria-label="回到这条提问"]')).not.toBeNull();
      expect(clickPin(host)).toBe(true);
      const id = flashId(host);
      expect(id).not.toBeNull();
      await settle(400);
      const topBefore = geom.contentTop(id!);
      const scrollBefore = geom.scrollTop;

      growAboveTarget(host, id!, 400); // ① 目标之上图片回包 → 目标内容坐标整体下移
      geom.fireResize();
      await settle(200);
      expect(geom.contentTop(id!)).toBeGreaterThan(topBefore);
      await act(async () => {
        useRemoteStore.getState().invalidateMessages(SID); // ② refetch 尾部合并
      });
      await settle(400);
      geom.grow(renderedIds[1], 260); // ③ 折叠动画 / 图片陆续回包
      geom.fireResize();
      await settle(200);
      geom.grow(renderedIds[0], 180); // ④ hold 结束后再抖一次
      geom.fireResize();
      await settle(2600);

      expect(geom.unrelatedCancel).toBe(0); // 只有事务自己在动视口：无关写入方（RO 贴底 / 视口锚定 / 前插补偿）全部让位
      const off = offsetOf(host, id!);
      expect(off).not.toBeNull();
      expect(Math.abs((off as number) - 12)).toBeLessThanOrEqual(8);
      expect(geom.scrollTop).not.toBe(geom.maxScroll()); // 绝不回退贴底
      expect(geom.scrollTop).toBeGreaterThan(scrollBefore - 1); // 落点随内容下移重新对齐
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  }, 45_000);

  it('C 抗半程：飞行中反复内容高度变化 + 视口锚定场景，终态命中同一区间', async () => {
    const { root, host } = await mountPage(1600);
    try {
      seedHeights();
      await scrollToRatio(host, 0.45);
      expect(await waitFor(host, 'button[aria-label="回到这条提问"]')).not.toBeNull();
      expect(clickPin(host)).toBe(true);
      const id = flashId(host);
      expect(id).not.toBeNull();
      for (let i = 0; i < 6; i += 1) {
        growAboveTarget(host, id!, 140); // 飞行窗口内连续 RO 高度变化（目标之上漂移源）
        geom.fireResize();
        await settle(120);
      }
      await settle(1800);

      expect(geom.unrelatedCancel).toBe(0); // 只有事务自己在动视口：无关写入方（RO 贴底 / 视口锚定 / 前插补偿）全部让位
      const off = offsetOf(host, id!);
      expect(off).not.toBeNull();
      expect(Math.abs((off as number) - 12)).toBeLessThanOrEqual(8);
      expect(Math.abs(geom.scrollTop - (geom.contentTop(id!) - 12))).toBeLessThanOrEqual(8); // 无永久半程停住
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  }, 45_000);

  it('D 让位与恢复：手势立即解锁且不再改写 scrollTop；回到底部恢复跟随；无定时器泄漏', async () => {
    const { root, host } = await mountPage(1600);
    try {
      seedHeights();
      const scroller = host.querySelector('.session-scroll') as HTMLElement;
      await scrollToRatio(host, 0.45);
      expect(await waitFor(host, 'button[aria-label="回到这条提问"]')).not.toBeNull();

      // ① 容器内 pointerdown：立即交还滚动权（不再起定位动画，也不再把视口拽回落点）
      expect(clickPin(host)).toBe(true);
      const idAtIntent = flashId(host);
      expect(idAtIntent).not.toBeNull();
      await settle(150);
      const callsAtIntent = geom.smoothCalls;
      act(() => {
        scroller.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      });
      geom.grow('m-30', 600); // 目标上方的内容增长：目标内容坐标被推远
      geom.fireResize();
      await pump(900);
      expect(geom.smoothCalls).toBe(callsAtIntent); // 未起新的定位动画
      expect(Math.abs(offsetOf(host, idAtIntent!) as number)).toBeGreaterThan(8); // 未把视口拖回旧落点

      // ② wheel：同样立即释放（第二次点按重新建事务）
      expect(clickPin(host)).toBe(true);
      await settle(150);
      const callsAtWheel = geom.smoothCalls;
      const idAtWheel = flashId(host);
      act(() => {
        scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
      });
      geom.grow('m-60', 600);
      geom.fireResize();
      await pump(900);
      expect(geom.smoothCalls).toBe(callsAtWheel);
      expect(Math.abs(offsetOf(host, idAtWheel!) as number)).toBeGreaterThan(8);

      // ③ 回到底部：能到底并恢复跟随（此后新内容继续贴底）
      expect(backToBottom(host)).toBe(true);
      await settle(900);
      expect(geom.scrollTop).toBe(geom.maxScroll());
      geom.grow(renderedIds[renderedIds.length - 1], 400);
      geom.fireResize();
      await pump(400);
      expect(geom.scrollTop).toBe(geom.maxScroll());

      await act(async () => root.unmount());
      expect(vi.getTimerCount()).toBe(0); // 定时器泄漏核对
    } finally {
      host.remove();
    }
  }, 45_000);

  it('E 短会话回归：短内容分支不抹掉粘性打断；用户向下手势后贴底跟随即恢复', async () => {
    allMessages = buildShortConversation(); // 高度表每条 50px → 合计 200px < 视口 240px
    const { root, host } = await mountPage(200);
    try {
      seedHeights(() => 50);
      const scroller = host.querySelector('.session-scroll') as HTMLElement;
      const lastId = renderedIds[renderedIds.length - 1];
      expect(geom.scrollHeight()).toBeLessThan(CLIENT_H); // 前提：内容不满一屏

      act(() => {
        scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); // 用户向上翻（粘性打断）
      });
      // 关键：内容仍是「不满一屏」时先派发一次 RO —— 折叠收缩/图片尚未回包的瞬态帧就是
      // 这个形态。旧实现在这一帧无条件清掉 userInterrupt（打断意图被抹），于是下一帧内容
      // 一增长就被贴底分支拽回底部。
      geom.fireResize();
      await settle(120);
      geom.grow(lastId, 900); // 内容增长越过一屏
      geom.fireResize();
      await settle(300);
      expect(geom.scrollTop).toBe(0); // 停在打断意图处：短内容分支不得抹掉 userInterrupt

      act(() => {
        scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 200, bubbles: true })); // 用户向下手势
      });
      await scrollToBottomForReal(host); // 手指回到底部（真实位移）
      expect(geom.scrollTop).toBe(geom.maxScroll()); // 贴底跟随恢复
      geom.grow(lastId, 300);
      geom.fireResize();
      await settle(400);
      expect(geom.scrollTop).toBe(geom.maxScroll());
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  }, 30_000);

  it('F stale pin：目标节点缺失时按帧重试并借一次有界 loadOlder 续命后落位，绝不回退贴底', async () => {
    const { root, host } = await mountPage(200);
    try {
      seedHeights();
      // 目标取「当前窗口上沿往上一格」：按构造一定不在 DOM 里，而一次 loadOlder 的页就能补上 ——
      // 正是方案边界规则描述的「目标节点缺失 → 按帧重试 → 约 300ms 后一次有界续命」场景。
      //
      // **派生目标 → 断言前提 → 派发定位必须落在同一个同步块内**：首屏补充（最多 3 页）、
      // 尾部刷新（REFRESH_TAIL=140）与 900ms 自动前插链都会持续把窗口撑大，中间只要夹一次
      // await，「前提：目标节点缺失」就会被稍晚落地的窗口吞掉（实测约 4% 概率误红）。
      const lowestId = host.querySelector('.session-scroll [data-msg-id]')?.getAttribute('data-msg-id') ?? '';
      const firstIdx = allMessages.findIndex((m) => m.id === lowestId);
      expect(firstIdx).toBeGreaterThan(0); // 窗口不是全量（否则「缺失」场景根本不成立）
      const targetId = allMessages[firstIdx - 1].id;
      expect(host.querySelector(`[data-msg-id="${targetId}"]`)).toBeNull(); // 同一 tick 内读取，必然成立
      useRemoteStore.getState().setSearchHighlight({ sessionId: SID, messageId: targetId, nonce: 1 });
      const olderCalls = (): number => callMock.mock.calls.filter((c) => c[0] === 'session.getMessages').length;
      // ① 续命必须由**定位事务**发出（自动前插链要 AUTO_LOAD_START_DELAY_MS=900ms 才启动；
      //    此处只推进到 ≈600ms，早于它，因此此刻出现的补页只可能来自事务「缺失持续约
      //    300ms」的一次有界续命 —— 摘掉续命即红，不会被他链救活）。
      await pump(600);
      const renewals = olderCalls();
      expect(renewals).toBeGreaterThan(0);
      expect(renewals).toBeLessThanOrEqual(2); // 有界：不是无节制重投

      // ② 走完事务生命周期（飞行上限 900ms + 抗漂移 hold 1500ms + 释放）：目标上屏。
      await pump(2200);
      expect(host.querySelector(`[data-msg-id="${targetId}"]`)).not.toBeNull();

      // ③ 退出验收（方案 F 组原文即析取：目标节点缺失时「最终落位，**或**退出时视口不归底」）。
      //    为什么不能硬要求 12±8px：本用例的目标取「当时窗口上沿往上一格」，它在续命前必然
      //    贴着 maxScroll，事务按方案边界规则把落点钳到当时的最大滚动量并接受为成功（不产生
      //    校正循环）；随后自动前插链继续补更早历史、坐标基准整体下移 —— 而本期约束 4 明令
      //    不得干预前插链。故这里只对**两条不同的失败模式**做真判据：要么落到 12±8px，
      //    要么至少「没有被拽回底部」。
      const offAtRelease = offsetOf(host, targetId);
      expect(offAtRelease).not.toBeNull();
      const landedOnTag = Math.abs((offAtRelease as number) - 12) <= 8;
      const notPulledToBottom = geom.scrollTop !== geom.maxScroll();
      expect(landedOnTag || notPulledToBottom).toBe(true);
      expect(notPulledToBottom).toBe(true); // 绝不回退贴底（F 组主判据）
      expect(geom.unrelatedCancel).toBe(0); // 全程无关写入方（RO 贴底 / 视口锚定）未腰斩过动画

      // ④ 释放后继续推进（自动前插链仍在补更早历史）：仍不得回退贴底、不得再补页。
      await pump(1800);
      expect(geom.scrollTop).not.toBe(geom.maxScroll());
      expect(olderCalls()).toBeLessThanOrEqual(renewals + 1);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  }, 45_000);

  it('G 高亮不泄漏：连续定位到不同提问后，各颗 search-flash 都由自己的定时器摘干净', async () => {
    const { root, host } = await mountPage(1600);
    try {
      seedHeights();
      await scrollToRatio(host, 0.45);
      expect(await waitFor(host, 'button[aria-label="回到这条提问"]')).not.toBeNull();

      // 连点 3 次（每次钉住的提问不同）。旧实现用**单个共享**高亮定时器句柄：新目标会把
      // 旧目标的摘除定时器 clearTimeout 顶掉，而旧节点上的 class 再无人摘 —— `.search-flash`
      // 是 2s ease-out（非 infinite），动画播完后视觉不可见，但 class 永久残留，也会让
      // 「按 class 取目标」的下游判据（flashId / 搜索结果高亮清理）取到多颗。
      const clicked: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        expect(clickPin(host)).toBe(true);
        const id = flashId(host);
        expect(id).not.toBeNull();
        clicked.push(id!);
        await settle(500); // 距下一次点击 < 2s：旧脉冲的 2s 窗口还没走完
      }
      expect(new Set(clicked).size).toBe(3); // 前提：三次钉住的是三条不同提问

      // 等过最后一颗的 2s 窗口：所有 class 都必须已被各自定时器摘掉（零残留）。
      await pump(2600);
      expect(Array.from(host.querySelectorAll('.search-flash')).map((n) => n.getAttribute('data-msg-id'))).toEqual([]);
      // 高亮定时器也必须结账干净（无泄漏的挂起计时器）。
      await act(async () => root.unmount());
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      host.remove();
    }
  }, 45_000);

  it('H1 收缩钳位：落点近底时内容回缩把 scrollTop 钳到底后不得复挂贴底（用户现场主形态）', async () => {
    const { root, host } = await mountPage(1600);
    try {
      // 几何前提（可推导，非假设）：胶囊只在提问底缘越过视口顶边时出现，故落点
      // target ≤ maxScroll 恒成立 —— 落点**不会**被钳到底；但落点距底可以很小：
      // 设提问高 h、其下内容 rest、视口 H，则 dist = h + rest − H + 12，且胶囊可见
      // 要求 rest > H − 4 ⇒ dist > h + 8。取 h=24（截图里那条 17 字短提问）、
      // rest 略大于 H ⇒ dist 落在 (32, 80) 的**近底区间**。这正是用户现场。
      seedHeights((m) => {
        const i = allMessages.indexOf(m);
        if (i === allMessages.length - 3) return 24; // 末轮提问（短）
        if (i > allMessages.length - 3) return 130; // 其下的 thinking / 正文
        return heightOf(m);
      });
      await scrollToBottomForReal(host);
      await settle(200);
      expect(await waitFor(host, 'button[aria-label="回到这条提问"]')).not.toBeNull();
      expect(clickPin(host)).toBe(true);
      const id = flashId(host);
      expect(id).not.toBeNull();
      await settle(3600); // 走完飞行 + 抗漂移 hold + 释放
      const landed = distToBottom();
      expect(landed).toBeLessThan(80); // 前提：落点落在近底区间
      expect(landed).toBeGreaterThan(12); // 且未真正到缘 —— 不是「用户回到底部」

      // 触发形：视口上方内容回缩（图片重排 / 折叠收口 / 历史加载行消失）。
      // scrollTop 被顶过新的 maxScroll → 浏览器**钳到内容末尾**（dist=0）并派发一次
      // scroll 事件。该事件带 atEdge，旧实现据此在 120ms 静止窗口 markAtBottom，
      // 把跟随重新武装 —— 下一次内容增长即被 RO 钉回底部（用户看到的图二）。
      act(() => {
        shrinkAbove(host, 900);
      });
      await settle(400);
      // 前提：确实被钳到了内容末尾。dist 能稳在 0 有两个原因：① 本用例的收缩全在视口上方，
      // 各渲染项的「内容坐标 − scrollTop」同步减少 ⇒ 视口坐标不变，holdViewAnchor 的 delta=0
      // 不会写回；② 本用例的钳位事件走「已打断」臂（userInterrupt 臂）早退，不经过带
      // cancelAnimationFrame 的拒收分支。故本用例的判定与锚点/取消采样无关。
      expect(distToBottom()).toBe(0);

      // 判别式：钳位后内容继续增长（流式正文/工具卡陆续上屏）。
      // 旧实现：已被复挂 → RO 逐帧钉底 → 距底恒 0。
      // 修复后：钳位不得复挂 → 视口留在原处，新内容出现在下方。
      const tailId = renderedIds[renderedIds.length - 1];
      geom.grow(tailId, 600);
      geom.fireResize();
      await pump(900);
      expect(distToBottom()).toBeGreaterThan(300); // 未被拽回底部
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  }, 45_000);

  it('J 跟随态不受钳位影响：贴底跟随时上方回缩把 scrollTop 钳到底，仍须继续跟随', async () => {
    const { root, host } = await mountPage(1600);
    try {
      seedHeights();
      await scrollToBottomForReal(host); // 入场默认贴底
      await settle(200);
      expect(distToBottom()).toBe(0);

      // 跟随态 + 上方内容回缩（折叠收口 / 图片重排）超过距底量 ⇒ scrollTop 被钳到新
      // maxScroll ⇒ 本轮的「收缩钳位」签名成立。但契约 201 明文：**贴底跟随态不进
      // 迟滞布局的兜底分支**（贴底是 RO 钉底分支的职责）—— 此时必须放行跟随。
      // 旧实现（无条件拒收）会在此把跟随写死为 false，跟随从此掉线。
      shrinkAbove(host, 300);
      await settle(300);
      expect(distToBottom()).toBe(0);
      expect(host.querySelector('button[aria-label="回到底部"]')).toBeNull(); // 未冒出按钮

      // 判别式：跟随必须仍然活着 —— 内容增长后视口继续贴底。
      const tailId = renderedIds[renderedIds.length - 1];
      geom.grow(tailId, 600);
      geom.fireResize();
      await pump(600);
      expect(distToBottom()).toBe(0);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  }, 45_000);

  it('I 真实回底通道保留：手指慢拖停在底缘仍复挂跟随（防过度修复）', async () => {
    const { root, host } = await mountPage(1600);
    try {
      seedHeights();
      await scrollToRatio(host, 0.5); // 先离底
      await settle(200);
      const scroller = host.querySelector('.session-scroll') as HTMLElement;
      // 真实触摸（touchActive）+ 真实位移到底缘 → 120ms 静止窗口补判复挂。
      // 这是契约 118 明确保留的合法通道，新闸门（非钳位 + 有用户证据）不得误伤。
      act(() => {
        scroller.dispatchEvent(new TouchEvent('touchstart', { bubbles: true }));
      });
      await scrollToBottomForReal(host);
      await settle(400);
      const tailId = renderedIds[renderedIds.length - 1];
      geom.grow(tailId, 400);
      geom.fireResize();
      await pump(600);
      expect(distToBottom()).toBe(0); // 慢拖回底后跟随恢复
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  }, 45_000);

});
