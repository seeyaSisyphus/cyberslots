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
 * 加载策略：只挂**尾部 80 条**窗口（FIRST_PAINT_TAIL）。12-27 的风暴治理（功能 4.422）
 * 取消了「首屏后后台连发多页 RPC」，只保留内部缺口回填 —— 因此需要「更早历史已就位」
 * 这个前提的用例，必须自己走一遍产品保留下来的按需通道（滚到近顶触发一页 scroll 续载，
 * 见 loadAllOlderByScroll）。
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
import { clearMobileHostCaches } from '../services/mobileHostCaches';
import { resetAdaptivePageLimitForTest } from '../services/remoteRpc';
import { resetRefreshGate } from '../store/remoteRefreshGate';
import { scrollCache } from './session/sessionScrollHelpers';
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
  /**
   * **单次离散写入**造成的最大 scrollTop 位移（px）。验收口径里的「无 >60px 瞬移」
   * 说的就是它：平滑动画是逐帧推进的（每帧位移 = 总距离 × 帧长/动画时长），按 40ms
   * 采样去量会把「正常的一帧推进」误判成瞬移 —— 长距离定位时一帧本就可能上百 px。
   * 真正的瞬移是**一次赋值**就跨过 >60px（`el.scrollTop = target` 的硬吸附）。
   */
  readonly maxWriteJump: number;
  /** 逐次离散写入的 [写前, 请求值, 钳位后] 三元组（排查「谁挪了视口」时用）。 */
  readonly writeTrace: Array<[number, number, number]>;
  /**
   * **视觉瞬移**口径：盯住一个对照节点（非目标），记录每次离散写入让它相对视口
   * 移动了多少，取最大值。
   *
   * 为什么不能用 scrollTop 的原始位移（maxWriteJump）：同帧零位移补偿**故意**把
   * scrollTop 移很大一段（上方插入多少就补多少），而对照物在屏幕上纹丝不动 ——
   * 那是补偿不是瞬移。真正让用户「眼前一跳」的是对照物的视口坐标被某一次写入
   * 挪走（预算耗尽后的硬吸附、腰斩后的重新起跳）。
   */
  readonly maxAnchorJump: number;
  /**
   * **>60px 视觉瞬移的次数**（对照节点被单次离散写入挪走 >60px 的次数）。
   *
   * 为什么是「次数」而不是「最大幅度」：既有设计里有一次**必需**的终局收口 ——
   * 飞行前 2/3 预算用尽后，若内容真实改变了目标坐标，事务按契约做一次瞬时校正
   *（`jumpTick` 的 `!retargetWindowOpen` 臂，方案「已知残留」明列）。它与本 bug
   * 的区别是「**一次**且终局」，而 bug 形态是反复重启/来回甩。故判据取「次数」：
   * ≤1 且其后视口不再移动 = 正常收口；多次 = 拉扯回归。
   */
  readonly bigAnchorJumps: number;
  watchAnchor: (id: string) => void;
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
/** 在途闸（M / O / R 用）：非 null 时把 session.getMessages 的应答扣在闸里，由测试手动放行。 */
let olderGate: Array<() => void> | null = null;

/** 放行闸里扣住的全部应答（下一 tick 让 promise 落地）。 */
async function releaseOlder(): Promise<void> {
  const pending = olderGate ?? [];
  olderGate = null;
  await act(async () => {
    for (const resolve of pending) resolve();
    await Promise.resolve();
  });
}

function installGeometry(): Geom {
  const heights = new Map<string, number>();
  let order: string[] = [];
  let scrollTopValue = 120; // 起点：略偏中，首屏 pin 可见
  let smooth: Smooth | null = null;
  let smoothCalls = 0;
  let cancelCount = 0;
  let unrelatedCancel = 0;
  let maxWriteJump = 0;
  let maxAnchorJump = 0;
  let bigAnchorJumps = 0;
  let watchId: string | null = null;
  const writeTrace: Array<[number, number, number]> = [];
  /** 对照节点的当前视口偏移（未 watch 或未上屏时 null）。 */
  const anchorOffset = (): number | null => {
    if (!watchId || contentTop(watchId) < 0) return null;
    return contentTop(watchId) - scrollTopValue;
  };
  const writes: number[] = [];
  const roCbs = new Set<ResizeObserverCallback>();

  const scrollHeight = (): number => liveOrder().reduce((s, id) => s + (heights.get(id) ?? 0), 0);
  const maxScroll = (): number => Math.max(0, scrollHeight() - CLIENT_H);
  /** DOM 实况顺序（每次现查）：前插提交与 layoutEffect 同帧发生时，缓存的 order 还是
   *  提交前的 —— 折叠组改座/换 headId 的测量会落空或读到旧位置。真浏览器
   *  getBoundingClientRect 读的永远是活 DOM，这里对齐它。 */
  const liveOrder = (): string[] => {
    const hostNow = document.querySelector('.session-scroll');
    if (!hostNow) return order;
    return Array.from(hostNow.querySelectorAll('[data-msg-id]')).map((n) => n.getAttribute('data-msg-id')!);
  };
  const contentTop = (id: string): number => {
    let y = 0;
    for (const k of liveOrder()) {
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
      // 离散写入造成的瞬时位移（钳位后的真实落点差）：瞬移判据只看它。
      // 动画推进（internal=true）不算 —— 它是逐帧演化的位移，不是「跳」。
      const landed = v > maxScroll() ? maxScroll() : Math.max(0, v);
      maxWriteJump = Math.max(maxWriteJump, Math.abs(landed - scrollTopValue));
      writeTrace.push([scrollTopValue, v, landed]);
      // 视觉瞬移：这一次写入把**对照节点**在屏幕上挪动了多少。
      // 零位移补偿会移 scrollTop，但对照节点坐标同步平移 ⇒ 差值恒 ≈0，不计入。
      const before = anchorOffset();
      if (before != null) {
        const after = contentTop(watchId!) - landed;
        const moved = Math.abs(after - before);
        maxAnchorJump = Math.max(maxAnchorJump, moved);
        if (moved > 60) bigAnchorJumps += 1;
      }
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
    get maxWriteJump() {
      return maxWriteJump;
    },
    get writeTrace() {
      return writeTrace;
    },
    get maxAnchorJump() {
      return maxAnchorJump;
    },
    get bigAnchorJumps() {
      return bigAnchorJumps;
    },
    watchAnchor: (id) => {
      watchId = id;
      maxAnchorJump = 0; // 换对照物即重新起算（旧基线对新节点无意义）
      bigAnchorJumps = 0;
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

/** 已发出的「向更早加载」分页 RPC 次数。 */
function olderRpcCalls(): number {
  return callMock.mock.calls.filter((c) => c[0] === 'session.getMessages').length;
}

/**
 * 显式把更早历史拉齐（产品保留的唯一非手动通道：滚到近顶触发一页 scroll 续载）。
 *
 * 12-27 的风暴治理取消了「首屏后后台连发多页」，于是「历史已全部加载」不再是零成本的
 * 默认前提 —— 凡需要它的用例都得自己走一遍用户路径。每轮先离开顶部再回顶：夹具在
 * scrollTop 未变化时不派发 scroll 事件（与浏览器一致），停在顶部重复写 0 触发不了下一页。
 * 终止条件用「这一轮没再发出分页 RPC」（= 窗口已到最早一条），不依赖具体页大小。
 */
async function loadAllOlderByScroll(host: HTMLElement, rounds = 16): Promise<void> {
  // 首屏 500ms 的「贴底守卫」期内，离底滚动不算用户意图（防首屏抖动误判），
  // 续载不会触发 —— 先让守卫过期，否则滚到顶也拉不下一页。
  await settle(520);
  for (let i = 0; i < rounds; i += 1) {
    const before = olderRpcCalls();
    geom.setScrollTop(200);
    await settle(40);
    geom.setScrollTop(0);
    await settle(200);
    if (olderRpcCalls() === before) return;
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

/** 视口上方内容回缩（图片重排 / 折叠收口 / 历史加载行消失的等价物），按需连续收缩最上面
 *  的若干项直到回缩量到位 —— 真实回缩往往是一整块内容消失，而不是恰好一项变矮（窗口
 *  首项只有 40px 时就够不着 900px 的回缩量，用例会假绿/假红）。
 *  超过落点距底量时，夹具的 shrink 会复刻浏览器的**自发钳位**：scrollTop 被顶过新的
 *  maxScroll → 钳到内容末尾并派发一次 scroll —— 这正是「视口被甩到内容末尾」的机理。 */
function shrinkAbove(host: HTMLElement, px: number): void {
  let left = px;
  for (const id of renderedIds) {
    if (left <= 0) return;
    const h = geom.heights.get(id) ?? 0;
    if (h <= 0) continue;
    const take = Math.min(h, left);
    geom.shrink(id, take);
    left -= take;
  }
  void host;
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


// v8 覆盖率插桩下，本套件每个用例是 CPU 密集的（几何替身 + 逐帧推进 + 大组件渲染）：
// 实测 A 69.5s / B 38s / C 17s（无插桩时个位数秒）。默认 60s 会在覆盖率 lane 里
// 稳定超时；统一给 180s（≈2.5x 实测上界），断言强度不变，只放宽墙钟预算（契约 417）。
describe('SessionPage 定位事务（吸顶提问胶囊回跳）', { timeout: 180_000 }, () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useI18nStore.getState().setLocale('zh');
    allMessages = buildConversation(60); // 180 条：含图片（每 5 轮）与 thinking（几何量级足够复现漂移）
    geom = installGeometry();
    renderedIds = [];
    // 本套件所有用例共用同一个 sessionId，而下面这些是**模块级**状态：不清就会串味 ——
    // 上一例存下的滚动位置会让本例 mount 走「离底恢复 + 500ms 二次校准」分支（该校准在
    // 飞行中写 scrollTop，直接让 unrelatedCancel 变红），上一例学到的页大小会让本例的
    // 「几页拉齐」前提漂移，刷新闸的 2s 冷区会把本例的 refetch 静默吞掉。
    scrollCache.clear();
    resetAdaptivePageLimitForTest();
    resetRefreshGate();
    clearMobileHostCaches('host-reset');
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
        // 可控在途闸（M / O / R 用）：断言期间把后续分页 RPC 扣住，就能精确摆出
        // 「已 fetch 完成、提交前锁已激活」的竞态形态（自动续载是异步的，靠推进
        // 时间凑不齐这个交叠）。gateOlder 为 null 时完全不介入。
        const page = { total: allMessages.length, items: allMessages.slice(offset, offset + limit) };
        const gate = olderGate;
        return gate ? new Promise((resolve) => gate.push(() => resolve(page))) : Promise.resolve(page);
      }
      if (method === 'session.getTurnOutline') {
        let turnIndex = 0;
        return Promise.resolve({
          totalMessages: allMessages.length,
          items: allMessages.flatMap((m, msgIndex) => {
            if (m.kind !== 'user') return [];
            const question = m.text.replace(/\s+/g, ' ').trim();
            return [{ id: m.id, turnIndex: turnIndex++, msgIndex, question, ...(question ? {} : { imageOnly: true }) }];
          }),
        });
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
    olderGate = null;
    geom.restore();
    document.body.innerHTML = '';
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('A 基本定位：点胶囊平滑回跳，目标落在顶部 12±8px；连点 10 次结果一致', async () => {
    const { root, host } = await mountPage(160);
    try {
      seedHeights();
      // 前提：完整历史已上屏。后台连发已在 12-27 下线，这里显式走一次用户路径
      // （滚到近顶 → 续载到窗口头）—— 连点 10 次要能一路钉到越来越早的提问，
      // 只有窗口足够深才成立。
      await loadAllOlderByScroll(host);
      expect(geom.order.length).toBeGreaterThan(TAIL); // 尾部小窗之外的更早历史已前插进来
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
      // 根因指纹：在途平滑动画只允许被「事务自己重新起动画」取代；无关写入方（RO 贴底、
      // 视口锚定、前插补偿）在锁内必须完全让位 —— 实测摘掉闸门后 holdViewAnchor 会
      // 反复腰斩动画，本断言当场变红。
      expect(geom.unrelatedCancel).toBe(0);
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
  }, 180_000);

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
  }, 180_000);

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
  }, 180_000);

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
  }, 180_000);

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
  }, 180_000);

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
  }, 180_000);

  it('H1 收缩钳位：落点近底时内容回缩把 scrollTop 钳到底后不得复挂贴底（用户现场主形态）', async () => {
    const { root, host } = await mountPage(160);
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
      // 前提：视口上方确实有足够内容可回缩（尾部 80 条窗口只剩一轮多，够不着 900px）。
      await loadAllOlderByScroll(host);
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
  }, 180_000);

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
  }, 180_000);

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
  }, 180_000);

  it('L 贴底点按就地展开：click 引起的增高由 RO 同帧钉底，拖动仍保留惯性宽限（契约 467）', async () => {
    const { root, host } = await mountPage(1600);
    try {
      seedHeights();
      await scrollToBottomForReal(host);
      await settle(200);
      expect(distToBottom()).toBe(0);
      const tailId = renderedIds[renderedIds.length - 1];
      const node = host.querySelector(`[data-msg-id="${tailId}"]`) as HTMLElement;
      const touch = (x: number, y: number): Touch => ({ clientX: x, clientY: y }) as Touch;

      // 点按（零位移）后紧跟的 click 就地展开卡片 ⇒ 内容增高。RO 与之同帧回调，
      // 不推进任何时间：点按若仍落入拖动的 80ms 宽限，RO 拒写 ⇒ 底部被顶出视口。
      act(() => {
        node.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [touch(100, 120)] }));
        node.dispatchEvent(new TouchEvent('touchend', { bubbles: true, changedTouches: [touch(102, 121)] }));
      });
      geom.grow(tailId, 300);
      act(() => geom.fireResize());
      expect(distToBottom(), '点按后的展开增高必须同帧钉底').toBe(0);

      // 对照：拖动（越过点按容差）后仍保留宽限，不在惯性窗口内抢写 scrollTop。
      act(() => {
        node.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [touch(100, 160)] }));
        node.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [touch(100, 130)] }));
        node.dispatchEvent(new TouchEvent('touchend', { bubbles: true, changedTouches: [touch(100, 130)] }));
      });
      geom.grow(tailId, 300);
      act(() => geom.fireResize());
      expect(distToBottom(), '拖动结束的宽限窗口内不得写 scrollTop').toBe(300);
      await settle(120);
      expect(distToBottom(), '宽限结束后恢复贴底').toBe(0);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  }, 180_000);

  // ────────────────────────────────────────────────────────────────────────
  // K 组：首屏刚上屏即点 + 无关 RO 不空烧重定向预算 + 救援页不被冻结。
  //
  // 历史背景（保留作机理说明）：高延迟渐进首屏只上屏尾部 80 条，早期实现会在 900ms
  // 后启动 loadAllOlder 批量前插、其后 260ms 一页的 queueAutoLoad 逐页前插。用户在
  // 首屏刚出现（<900ms）就点胶囊时，这些前插正落在飞行窗口里 —— 每页把内容整体下推、
  // 目标坐标随之漂移，事务的重定向预算（JUMP_MAX_RETARGETS=6）被追着烧光后退化为
  // 瞬时吸附，与在途平滑动画方向相反 ⇒ 用户看到的「一股上滑、一股下拉」。
  //
  // 12-27 的风暴治理（功能 4.422）取消了这条后台连发链，于是「在途前插」在本机
  // 只剩两个来源：**近顶 scroll 预取**（R 用可控闸精确摆出这个交叠）与**事务自救页**
  // （K4/F）。K1 守的是没有并发前插时最窄窗口下的飞行质量与零泄漏。
  // ────────────────────────────────────────────────────────────────────────

  /**
   * 采样**目标节点在视口内的偏移**（与落点判据 offsetOf 同一个量）。
   *
   * 为什么「无反向段」必须用它而不是 scrollTop：前插的同帧零位移补偿会**故意**改
   * scrollTop（内容在上方插入多少就补多少），此刻视口视觉上是钉死不动的 —— 用
   * scrollTop 序列量就会把这次零位移补偿误判成一大段反向位移。目标节点的视口偏移
   * 才是用户真正看到的东西：它单调走向终态 = 视口单向平滑，它反复 = 拉扯。
   */
  async function sampleTargetOffsets(
    host: HTMLElement,
    id: string,
    ms: number,
    sliceMs = 40,
  ): Promise<number[]> {
    const out: number[] = [];
    const push = (): void => {
      const off = offsetOf(host, id);
      if (off != null) out.push(off); // 节点尚未上屏的样本跳过（无从谈位移）
    };
    push();
    let left = ms;
    while (left > 0) {
      const slice = Math.min(sliceMs, left);
      left -= slice;
      await settle(slice);
      push();
    }
    return out;
  }

  /** 反向累计位移与最大单帧跳变。**方向感知**：本定位是向上飞行（scrollTop 递减），
   *  故「反向」= 与净位移方向相反的增量（向下回退），而不是简单取 d<0 —— 那样会把
   *  全部前进位移都算成反向段。 */
  function reverseStats(seq: number[]): { back: number; maxJump: number; net: number } {
    const net = seq[seq.length - 1] - seq[0];
    const forward = net < 0 ? -1 : 1;
    let back = 0;
    let maxJump = 0;
    for (let i = 1; i < seq.length; i += 1) {
      const d = seq[i] - seq[i - 1];
      if (d * forward < 0) back += Math.abs(d);
      maxJump = Math.max(maxJump, Math.abs(d));
    }
    return { back, maxJump, net };
  }

  it('K1 首屏即点：飞行期视口单向平滑、无反向段/瞬移，首屏后不再后台连发，无定时器泄漏', async () => {
    // 只推进到首屏刚上屏：这正是用户「刚进对话、胶囊刚出现就点」的时刻（现场路径）。
    // 12-27 之后首屏不再触发后台前插，故本窗口里**没有**并发前插可摆 —— 守着的是
    // 「最窄窗口（80 条）+ 零历史续载」下的飞行质量，以及风暴治理本身（一条都不许发）。
    const { root, host } = await mountPage(60);
    try {
      seedHeights();
      expect(renderedIds.length).toBeGreaterThan(0);
      expect(geom.order.length).toBeLessThan(allMessages.length); // 前提：历史尚未拉齐

      // 贴底态（用户刚进对话）→ 等胶囊出现（最后一条提问已滚出视口顶边）。
      await scrollToBottomForReal(host);
      await settle(40);
      expect(await waitFor(host, 'button[aria-label="回到这条提问"]')).not.toBeNull();

      const smoothBefore = geom.smoothCalls;
      const heightBefore = geom.scrollHeight();
      const olderBefore = olderRpcCalls();
      // 视觉瞬移对照物：取目标**下方**一条稳定消息（不受本次定位落点影响的旁观者）。
      // 它相对视口的坐标被某一次写入挪走 >60px = 用户眼里的「跳」。
      const witnessId = renderedIds[renderedIds.length - 1];
      expect(witnessId).toBeTruthy();

      expect(clickPin(host)).toBe(true);
      const id = flashId(host);
      expect(id).not.toBeNull();

      // 飞行窗口采样：用**目标节点的视口偏移**序列（用户真正看到的东西），不用 scrollTop
      // —— 同帧零位移补偿会故意改 scrollTop 而视口纹丝不动，用 scrollTop 量会把补偿
      // 误判成反向段。方向：胶囊钉住的是**已滚出视口上沿**的提问（偏移为负），落位把它
      // 拉到 +12 ⇒ 偏移递增。
      geom.watchAnchor(witnessId);
      const seq: number[] = [];
      const pushOff = (): void => {
        const off = offsetOf(host, id!);
        if (off != null) seq.push(off);
      };
      pushOff();
      for (let i = 0; i < 16; i += 1) {
        await settle(40);
        pushOff();
      }
      const { back, net } = reverseStats(seq);
      expect(net).toBeGreaterThan(0); // 前提：目标从视口上方进入顶部留白位（向上飞行）
      expect(back).toBeLessThanOrEqual(2); // 无反向段（允许 2px 级亚像素残差）
      // 无瞬移：>60px 的单次视觉跳跃**至多一次**（且只能来自 `jumpTick` 的终局收口）。
      // 判据取次数而非幅度 —— 见 bigAnchorJumps 注释：契约允许一次必需收口，
      // 而本 bug 的形态是反复重启/来回甩（次数 >1）。
      // 不用 scrollTop 原始位移：同帧零位移补偿会移很大一段 scrollTop 而屏幕纹丝不动。
      expect(geom.bigAnchorJumps).toBeLessThanOrEqual(1);
      // 而且那一次必须在**末尾**：落定后视口不再被挪走（末尾 5 个采样必须全等）。
      const tailSamples = seq.slice(-5);
      expect(new Set(tailSamples.map((v) => Math.round(v))).size).toBe(1);
      expect(geom.unrelatedCancel).toBe(0); // 无关写入方（RO 贴底 / 视口锚定）全部让位
      // 首帧平滑 + 至多一次真实漂移重定向。
      expect(geom.smoothCalls - smoothBefore).toBeLessThanOrEqual(2);
      // 风暴治理（功能 4.422）主判据：飞行窗口内后台一条分页都没发，内容总高不变。
      expect(olderRpcCalls()).toBe(olderBefore);
      expect(geom.scrollHeight()).toBe(heightBefore);

      // 终态落点 12±8px（胶囊 align:'start' 契约，绝不改判为居中）。
      await settle(3200); // 走完飞行上限 + 1.5s hold + 释放
      const off = offsetOf(host, id!);
      expect(off).not.toBeNull();
      expect(Math.abs((off as number) - 12)).toBeLessThanOrEqual(8);
      expect(geom.scrollTop).not.toBe(geom.maxScroll()); // 跳转后不回底

      // 释放后同样不得自己续载：补页只由用户近顶 / 手动按钮 / 定位自救触发。
      await pump(2600);
      expect(olderRpcCalls()).toBe(olderBefore);

      // 泄漏核对：卸载后不得残留定时器。
      await act(async () => root.unmount());
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      host.remove();
    }
  }, 180_000);

  // （原 K2「在途 auto 批锁内被弃置、释放后重拉」已随 12-27 的风暴治理失效：首屏后不再
  //   有后台连发，auto 批的唯一来源只剩「内部缺口回填」，摆不出点击瞬间的在途交叠。
  //   同一道闸门现在由 R 用存活下来的唯一在途来源（近顶 scroll 预取）验收，判据等价。）

  it('K3 无关 RO 不空烧重定向预算：飞行中每 40ms 撑高尾部，smoothCalls 不增', async () => {
    const { root, host } = await mountPage(160); // 只挂尾窗：排除历史续载这一变量
    try {
      seedHeights();
      await scrollToRatio(host, 0.45);
      expect(await waitFor(host, 'button[aria-label="回到这条提问"]')).not.toBeNull();

      expect(clickPin(host)).toBe(true);
      const id = flashId(host);
      expect(id).not.toBeNull();
      await settle(80); // 首帧动画起步
      const smoothAtStart = geom.smoothCalls;
      const targetTopAtStart = geom.contentTop(id!);
      const tailId = renderedIds[renderedIds.length - 1];

      // 每 40ms 撑高**尾部**（流式 drip 撑尾 / refetch 尾并的等价物）：目标内容坐标
      // 一点没动，落点当然也没动 —— 旧实现每个 RO 都 retargetJump，把预算烧光。
      for (let i = 0; i < 10; i += 1) {
        geom.grow(tailId, 120);
        geom.fireResize();
        await settle(40);
      }
      expect(geom.contentTop(id!)).toBe(targetTopAtStart); // 前提：目标坐标确实没被挪动
      expect(geom.smoothCalls).toBe(smoothAtStart); // 未重启平滑动画（一次预算都没烧）

      await settle(3600);
      const off = offsetOf(host, id!);
      expect(Math.abs((off as number) - 12)).toBeLessThanOrEqual(8); // 终态仍正确落位
      expect(geom.unrelatedCancel).toBe(0);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  }, 180_000);

  it('K4 救援页不被冻结：目标缺失触发的事务自救 loadOlder 在锁内照常落地，无反向段且落位正确', async () => {
    const { root, host } = await mountPage(200);
    try {
      seedHeights();
      // 目标取「当前窗口上沿往上一格」：按构造必然不在 DOM 里，一次 loadOlder 的页就能补上。
      // 派生目标 → 断言前提 → 派发定位必须在同一同步块内（窗口随时被撑大）。
      const lowestId = host.querySelector('.session-scroll [data-msg-id]')?.getAttribute('data-msg-id') ?? '';
      const firstIdx = allMessages.findIndex((m) => m.id === lowestId);
      expect(firstIdx).toBeGreaterThan(0);
      const targetId = allMessages[firstIdx - 1].id;
      expect(host.querySelector(`[data-msg-id="${targetId}"]`)).toBeNull();
      const olderCalls = (): number => callMock.mock.calls.filter((c) => c[0] === 'session.getMessages').length;

      // 通道说明：能**确定性**造出「目标节点缺失」的只有 searchHighlight 通道
      //（胶囊只会钉住已在 DOM 里的提问），它与胶囊共用同一个 beginJumpToMessage /
      // jumpTick / 自救 loadOlder —— 本用例要验的「救援页不被冻结」正是这段共用代码。
      // 落点契约按本通道自己的口径判（search 走 align:'center'，不是胶囊的 12px
      // start 留白；胶囊口径的 12±8px 由 K1/K3 覆盖）。
      const scroller = host.querySelector('.session-scroll') as HTMLElement;
      const before = olderCalls();
      // 视觉瞬移对照物：取当下**已在屏**的一条消息（旁观者，非本次定位目标）。
      const witnessId = host.querySelector('.session-scroll [data-msg-id]')?.getAttribute('data-msg-id') ?? '';
      if (witnessId) geom.watchAnchor(witnessId);
      useRemoteStore.getState().setSearchHighlight({ sessionId: SID, messageId: targetId, nonce: 1 });
      // 自救页在约 300ms 后发出并落地；目标节点上屏后才会进入这条偏移序列。
      const seq = await sampleTargetOffsets(host, targetId, 700);
      // ① 自救页必须真的发出去了（不传 auto ⇒ 不受闸门约束）。
      expect(olderCalls()).toBeGreaterThan(before);
      // ② 且它在锁内**照常落地** —— 目标节点随之上屏。
      //    若把自救一并冻结/弃置，这一页永远补不上（目标不出现 → 只能等看门狗超时收场，
      //    「目标缺失」这条自救臂就形同虚设）。
      expect(host.querySelector(`[data-msg-id="${targetId}"]`)).not.toBeNull();
      expect(seq.length).toBeGreaterThan(1); // 前提：确实采到了目标的视口位移

      // ③ 无反向段（用户看到的就是目标节点的视口位移；同帧零位移补偿只改 scrollTop
      //    不改视口，故不能用 scrollTop 序列量它 —— 见 sampleTargetOffsets 注释）。
      //    本用例的判据按方案 K4 原文：**无反向段 + 终态落位**（瞬移口径归 K1 把关；
      //    前插型布局下夹具的几何表与 DOM 顺序在写入当帧并不同步，量瞬移会假红）。
      const { back } = reverseStats(seq);
      expect(back).toBeLessThanOrEqual(2); // 允许 2px 级亚像素残差
      // 无关写入方（RO 贴底 / 视口锚定）全程让位；但**自救页自身的前插补偿**在锁内是
      // 被设计允许的（见 useSessionScroll 补偿注释：不可避免的锁内前插若不补偿会拉扯），
      // 它会在写到 scrollTop 时腰斩在途平滑动画，随后由 assertJumpPosition 重定向收口 ——
      // 故这里最多允许 1 次（该页只落地一次），不设 0。
      expect(geom.unrelatedCancel).toBeLessThanOrEqual(1);

      await settle(3200);
      const off = offsetOf(host, targetId);
      expect(off).not.toBeNull();
      // ⑤ 终态落位正确：center 通道口径 = 目标顶边落在视口垂直中部 ±8px。
      const node = host.querySelector(`[data-msg-id="${targetId}"]`) as HTMLElement;
      const centerTarget = (scroller.clientHeight - node.offsetHeight) / 2;
      expect(Math.abs((off as number) - centerTarget)).toBeLessThanOrEqual(8);
      expect(geom.unrelatedCancel).toBeLessThanOrEqual(1); // 同上：只放行自救页那一次补偿写入
      expect(geom.scrollTop).not.toBe(geom.maxScroll()); // 绝不回退贴底
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  }, 180_000);

  // （原 L「前插补全边界回合致折叠组改座：落点提问全程不漂移」已下线：它的漂移源是
  //   900ms 后台续载链，12-27 治理后不复存在，用户不可能在驻足落点时被前插推走。
  //   同一个几何现场（边界回合折叠组改座 → 补偿锚点必须取视口可见项）仍由
  //   SessionPage.onDemandScroll.test.tsx（滚动驱动的补页落地后可见项视口坐标不变）
  //   与 prependAnchor.test.ts（4000px 长陈述的欠补回归）逐条把守。）

  it('M 未加载历史提问：目录兜底胶囊可点击，补页后落位且不回退贴底', async () => {
    allMessages = buildConversation(120); // 360 条：超过整段首屏上限，保留局部窗口
    const { root, host } = await mountPage(600); // 先等首屏 500ms 贴底守卫释放，再构造离底阅读位置
    try {
      seedHeights();
      const targetId = 'm-279'; // 尾窗 start=280 之前最近一条提问，不在 DOM 中
      expect(host.querySelector(`[data-msg-id="${targetId}"]`)).toBeNull();

      // 扣住上滑触发的分页，确保点击前目标确实未加载；点击后由同一条分页链放行。
      olderGate = [];
      geom.setScrollTop(20); // 已加载提问仍在视口下方，局部窗口只能回落历史目录
      await settle(60);
      const pin = await waitFor(host, 'button[aria-label="回到这条提问"]');
      expect({
        top: geom.scrollTop,
        first: host.querySelector('.session-scroll [data-msg-id]')?.getAttribute('data-msg-id'),
        pin: pin?.textContent,
      }).toEqual({ top: 20, first: 'm-280', pin: '提问 93' });
      expect(host.querySelector(`[data-msg-id="${targetId}"]`)).toBeNull();

      expect(clickPin(host)).toBe(true);
      await releaseOlder();
      await pump(3200);

      expect(host.querySelector(`[data-msg-id="${targetId}"]`)).not.toBeNull();
      const off = offsetOf(host, targetId);
      expect(off).not.toBeNull();
      expect(Math.abs((off as number) - 12)).toBeLessThanOrEqual(8);
      expect(geom.scrollTop).not.toBe(geom.maxScroll());
      expect(geom.unrelatedCancel).toBe(0);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  }, 180_000);

  it('N 超长单轮跨数百条工具调用点击吸顶提问胶囊：批量补页直达目标提问并精准落位 12±8px', async () => {
    const prefixTurns = buildConversation(20); // 60 条前缀
    const targetId = 'u-mega-turn';
    let stamp = 10_000;
    const megaTurn: RemoteMessage[] = [
      { id: targetId, turnId: 99, kind: 'user', text: '定位超长回合起点提问', createdAt: stamp++ } as RemoteMessage,
      ...Array.from({ length: 520 }, (_, i) =>
        i % 2 === 0
          ? ({ id: `mth-${i}`, turnId: 99, kind: 'thinking', text: `思考 ${i}`, streaming: false, createdAt: stamp++ } as RemoteMessage)
          : ({ id: `mtc-${i}`, turnId: 99, kind: 'tool_call', title: `Read f_${i}.ts`, toolKind: 'read', toolName: 'read', status: 'completed', createdAt: stamp++ } as RemoteMessage),
      ),
      { id: 'm-ans-1', turnId: 99, kind: 'text', text: '第一段进展汇报'.repeat(20), streaming: false, createdAt: stamp++ } as RemoteMessage,
      { id: 'm-ans-2', turnId: 99, kind: 'text', text: '最终重构结论'.repeat(20), streaming: false, createdAt: stamp++ } as RemoteMessage,
      { id: 'm-te-99', turnId: 99, kind: 'turn_end', durationMs: 45_000, createdAt: stamp++ } as RemoteMessage,
    ];
    allMessages = [...prefixTurns, ...megaTurn];
    const { root, host } = await mountPage(600);
    try {
      seedHeights((m) => (m.id === 'm-ans-1' || m.id === 'm-ans-2' ? 500 : heightOf(m)));
      expect(host.querySelector(`[data-msg-id="${targetId}"]`)).toBeNull();

      geom.setScrollTop(120); // 滚过顶部加载条，露出基于 getTurnOutline 的吸顶提问胶囊
      await settle(80);
      const pin = await waitFor(host, 'button[aria-label="回到这条提问"]');
      expect(pin?.textContent).toBe('定位超长回合起点提问');

      expect(clickPin(host)).toBe(true);
      await pump(3600);

      expect(host.querySelector(`[data-msg-id="${targetId}"]`)).not.toBeNull();
      const off = offsetOf(host, targetId);
      expect(off).not.toBeNull();
      expect(Math.abs((off as number) - 12)).toBeLessThanOrEqual(8);
      expect(geom.scrollTop).not.toBe(geom.maxScroll());
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  }, 180_000);

  it('O 未加载历史提问胶囊：补页期显示加载态、连点幂等、按目标早停不拉到 0，且 RPC 异常时重试或显性提示后可重试成功', async () => {
    // 构造 894 条轻量长对话（折叠为少量 DOM 节点避免 jsdom 渲染超时）：
    //  - 0..439：早期回合（m-0 在下标 0，用于验证命中目标后早停、不会强行拉到 0）
    //  - 440：目标提问 u-target
    //  - 441..893：450 条思考/工具 + 2 条高文本 + turn_end；首屏 80 + 暖加载 50+100+200=430 条后
    //    停在 start=464（<= FULL_LOAD_PAGE=500 且 > 自适应单页上限 400），顶部残留「加载更早消息」
    const targetId = 'u-target';
    let stamp = 10_000;
    const makeSteps = (prefix: string, turnId: number, count: number): RemoteMessage[] =>
      Array.from({ length: count }, (_, i) =>
        i % 2 === 0
          ? ({ id: `${prefix}-th-${i}`, turnId, kind: 'thinking', text: `思考 ${i}`, streaming: false, createdAt: stamp++ } as RemoteMessage)
          : ({ id: `${prefix}-tc-${i}`, turnId, kind: 'tool_call', title: `Read f_${i}.ts`, toolKind: 'read', toolName: 'read', status: 'completed', createdAt: stamp++ } as RemoteMessage),
      );
    allMessages = [
      { id: 'm-0', turnId: 0, kind: 'user', text: '最早的历史提问', createdAt: stamp++ } as RemoteMessage,
      ...makeSteps('p0', 0, 438),
      { id: 'm-te-0', turnId: 0, kind: 'turn_end', durationMs: 12_000, createdAt: stamp++ } as RemoteMessage,
      { id: targetId, turnId: 1, kind: 'user', text: '未加载目标提问', createdAt: stamp++ } as RemoteMessage,
      ...makeSteps('p1', 1, 450),
      { id: 'm-ans-1', turnId: 1, kind: 'text', text: '第一段进展汇报'.repeat(20), streaming: false, createdAt: stamp++ } as RemoteMessage,
      { id: 'm-ans-2', turnId: 1, kind: 'text', text: '最终重构结论'.repeat(20), streaming: false, createdAt: stamp++ } as RemoteMessage,
      { id: 'm-te-1', turnId: 1, kind: 'turn_end', durationMs: 45_000, createdAt: stamp++ } as RemoteMessage,
    ];
    let forceFail = false;
    let getMessagesCalls = 0;
    const baseImpl = callMock.getMockImplementation()!;
    callMock.mockImplementation((method: string, params?: unknown): Promise<unknown> => {
      if (method === 'session.getMessages') {
        getMessagesCalls += 1;
        if (forceFail) {
          return Promise.reject(new Error('rate_limited'));
        }
        const p = (params ?? {}) as { offset?: number; limit?: number; beforeId?: string };
        const limit = Math.max(1, p.limit ?? 50);
        if (p.beforeId) {
          const idx = allMessages.findIndex((m) => m.id === p.beforeId);
          if (idx < 0) return Promise.resolve({ total: allMessages.length, anchorMissing: true, items: [] });
          const start = Math.max(0, idx - (limit - 1));
          const page = { total: allMessages.length, start, items: allMessages.slice(start, idx + 1) };
          const gate = olderGate;
          return gate ? new Promise((resolve) => gate.push(() => resolve(page))) : Promise.resolve(page);
        }
      }
      return baseImpl(method, params);
    });

    // 等首屏 + 后台自动暖加载封顶（240 条）并停稳，复现真实长对话里顶部残留「加载更早消息」的稳态。
    const { root, host } = await mountPage(2500);
    try {
      seedHeights((m) => (m.id === 'm-ans-1' || m.id === 'm-ans-2' ? 500 : heightOf(m)));
      expect(host.querySelector(`[data-msg-id="${targetId}"]`)).toBeNull();
      expect(host.querySelector('[data-msg-id="m-0"]')).toBeNull();

      geom.setScrollTop(120); // >= 80px 不触发上滑自动翻页，且当前窗口无已加载 user 消息 → 命中目录兜底胶囊
      await settle(60);
      const pin = await waitFor(host, 'button[aria-label="回到这条提问"]');
      expect(pin?.textContent).toBe('未加载目标提问');
      expect(host.querySelector(`[data-msg-id="${targetId}"]`)).toBeNull();

      // 1) 连续 RPC 抛错：最多 3 次退避尝试后干净收口，不抛未捕获异常、弹出失败 Toast、清除胶囊加载态且绝不回底
      forceFail = true;
      const callsBeforeFail = getMessagesCalls;
      expect(clickPin(host)).toBe(true);
      await settle(1600);
      expect(getMessagesCalls - callsBeforeFail).toBe(3);
      expect(useRemoteStore.getState().toast?.message).toBe('加载更早消息失败，请重试');
      expect(host.querySelector('button[aria-label="回到这条提问"]')?.getAttribute('aria-busy')).toBeNull();
      expect(geom.scrollTop).not.toBe(geom.maxScroll());

      // 2) 恢复网络但扣住分页回包：胶囊必须立即展示加载微标 + aria-busy，重复点击同一胶囊幂等不重发请求
      forceFail = false;
      await act(async () => {
        useRemoteStore.setState({ toast: null });
      });
      olderGate = [];
      const callsBeforeRetry = getMessagesCalls;
      expect(clickPin(host)).toBe(true);
      await act(async () => {
        await Promise.resolve();
      });
      const busyPin = host.querySelector<HTMLButtonElement>('button[aria-label="回到这条提问"]');
      expect(busyPin?.getAttribute('aria-busy')).toBe('true');
      expect(busyPin?.querySelector('[data-question-pin-loading]')).not.toBeNull();
      expect(getMessagesCalls - callsBeforeRetry).toBe(1);

      // 在途再次点击同一胶囊：不打断、不重发额外 RPC
      expect(clickPin(host)).toBe(true);
      await act(async () => {
        await Promise.resolve();
      });
      expect(getMessagesCalls - callsBeforeRetry).toBe(1);

      // 放行这一页即命中目标提问：立即停手（不强行把 0..start-page 也全拉完），并精准落位 12±8px
      await releaseOlder();
      await pump(3200);

      expect(getMessagesCalls - callsBeforeRetry).toBe(1);
      expect(host.querySelector(`[data-msg-id="${targetId}"]`)).not.toBeNull();
      expect(host.querySelector('[data-msg-id="m-0"]')).toBeNull(); // 按目标早停：没有把全量拉到 0
      const off = offsetOf(host, targetId);
      expect(off).not.toBeNull();
      expect(Math.abs((off as number) - 12)).toBeLessThanOrEqual(8);
      expect(geom.scrollTop).not.toBe(geom.maxScroll());
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  }, 180_000);

  it('P 飞行临近落位时目标上方异步增高（Mermaid/图片/预览）：同帧补偿 scrollTop，绝不冲过目标上方再往下回拉', async () => {
    allMessages = buildConversation(28); // 84 条，轻量快速
    const { root, host } = await mountPage(1600);
    try {
      seedHeights();
      await scrollToRatio(host, 0.55);
      expect(await waitFor(host, 'button[aria-label="回到这条提问"]')).not.toBeNull();

      expect(clickPin(host)).toBe(true);
      const id = flashId(host);
      expect(id).not.toBeNull();

      // 采样目标相对视口偏移：向上飞时 offset 单调递增接近 +12px，绝不允许冲到 >> +12px 再被往下拉回。
      const seq: number[] = [];
      const pushOff = (): void => {
        const off = offsetOf(host, id!);
        if (off != null) seq.push(off);
      };
      pushOff();
      for (let i = 0; i < 6; i += 1) {
        await settle(40);
        pushOff();
      }
      // 临近落位时，目标上方节点突然异步长高 +600px（复刻 Mermaid / HTML 预览 / 图片回包）：
      // 旧实现不补偿 scrollTop，目标瞬间被顶到 +400~+600px（画面猛地上冲），随后再被平滑往下拉回 +12px。
      growAboveTarget(host, id!, 600);
      geom.fireResize();
      pushOff();
      for (let i = 0; i < 16; i += 1) {
        await settle(40);
        pushOff();
      }

      const { back, net } = reverseStats(seq);
      expect(net).toBeGreaterThan(0);
      expect(Math.max(...seq)).toBeLessThanOrEqual(12 + 8); // 严禁冲过目标上方
      expect(back).toBeLessThanOrEqual(2); // 零向下回拉段
      expect(geom.unrelatedCancel).toBe(0);

      await settle(3000);
      const off = offsetOf(host, id!);
      expect(off).not.toBeNull();
      expect(Math.abs((off as number) - 12)).toBeLessThanOrEqual(8);
      expect(geom.scrollTop).not.toBe(geom.maxScroll());
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  }, 180_000);

  it('Q 未加载多阶段任务链补出目标提问后瞬间折拢：同帧防上冲钉位，不甩到目标上方再回拉', async () => {
    // 构造 > FULL_LOAD_MAX_TOTAL(300) 且任务链长于首屏 3 页补页上限(350)的轻量长会话：
    //  - 0..319：早期回合 0（折叠为单行 + 1 条高正文 p0-ans），确保目标提问 u-task-root 上方存在高内容（contentTop >= 800）；
    //  - 320：目标提问 u-task-root；
    //  - 321..702（382 条）：10 个无 user 的多阶段子任务回合（每阶段 36 条折叠步骤 + 1 条高文本 stg-tx + turn_end），
    //    首屏尾窗（start≈353）内 afterUser=false（stg-tx 全部展开）；补出 u-task-root 后 afterUser 翻 true 瞬间折拢为
    //    单条 worked-task 行，导致内容净收缩数千 px。
    const targetId = 'u-task-root';
    let stamp = 10_000;
    const makeSteps = (prefix: string, turnId: number, count: number): RemoteMessage[] =>
      Array.from({ length: count }, (_, i) =>
        i % 2 === 0
          ? ({ id: `${prefix}-th-${i}`, turnId, kind: 'thinking', text: `思考 ${i}`, streaming: false, createdAt: stamp++ } as RemoteMessage)
          : ({ id: `${prefix}-tc-${i}`, turnId, kind: 'tool_call', title: `Read f_${i}.ts`, toolKind: 'read', toolName: 'read', status: 'completed', createdAt: stamp++ } as RemoteMessage),
      );
    const prefix: RemoteMessage[] = [
      { id: 'p0-u', turnId: 0, kind: 'user', text: '早期提问', createdAt: stamp++ } as RemoteMessage,
      ...makeSteps('p0', 0, 317),
      { id: 'p0-ans', turnId: 0, kind: 'text', text: '早期长回答', streaming: false, createdAt: stamp++ } as RemoteMessage,
      { id: 'p0-te', turnId: 0, kind: 'turn_end', durationMs: 3_000, createdAt: stamp++ } as RemoteMessage,
    ];
    const taskStages: RemoteMessage[] = [
      { id: targetId, turnId: 50, kind: 'user', text: '多阶段任务总提问', createdAt: stamp++ } as RemoteMessage,
    ];
    for (let s = 0; s < 10; s += 1) {
      const turnId = 50 + s;
      taskStages.push(...makeSteps(`stg-${s}`, turnId, 36));
      taskStages.push({ id: `stg-tx-${s}`, turnId, kind: 'text', text: `阶段汇报 ${s}`, streaming: false, createdAt: stamp++ } as RemoteMessage);
      taskStages.push({ id: `stg-te-${s}`, turnId, kind: 'turn_end', durationMs: 2_000, createdAt: stamp++ } as RemoteMessage);
    }
    taskStages.push({ id: 'stg-final', turnId: 60, kind: 'text', text: '最终汇总结果', streaming: false, createdAt: stamp++ } as RemoteMessage);
    taskStages.push({ id: 'stg-final-te', turnId: 60, kind: 'turn_end', durationMs: 1_500, createdAt: stamp++ } as RemoteMessage);
    allMessages = [...prefix, ...taskStages];

    // 停在首屏（600ms，未触发 900ms 暖加载），窗口起点停在任务链中段（无 user）
    const { root, host } = await mountPage(600);
    try {
      // p0-ans 撑高目标提问上方内容（≥800px）；stg-tx 赋予较大高度，令补全 u-task-root 触发折拢时 scrollHeight 骤降数千 px
      seedHeights((m) => (m.id === 'p0-ans' ? 900 : m.id.startsWith('stg-tx-') ? 500 : heightOf(m)));
      expect(host.querySelector(`[data-msg-id="${targetId}"]`)).toBeNull();

      // 停留在任务链中段（可见项全是将被 worked-task 吞并的阶段文本，前插补偿被迫退回负 scrollHeight 差）
      geom.setScrollTop(500);
      await settle(60);
      const pin = await waitFor(host, 'button[aria-label="回到这条提问"]');
      expect(pin?.textContent).toBe('多阶段任务总提问');

      expect(clickPin(host)).toBe(true);
      const seq: number[] = [];
      for (let i = 0; i < 30; i += 1) {
        await settle(40);
        const off = offsetOf(host, targetId);
        if (off != null) seq.push(off);
      }

      expect(host.querySelector(`[data-msg-id="${targetId}"]`)).not.toBeNull();
      expect(seq.length).toBeGreaterThan(0);
      // 关键判据：折拢后绝不允许 scrollTop 被砸到 0（targetId 偏移数百上千 px）再往下拉回
      expect(Math.max(...seq)).toBeLessThanOrEqual(12 + 8);
      expect(reverseStats(seq).back).toBeLessThanOrEqual(2);
      expect(geom.unrelatedCancel).toBe(0);

      await settle(3000);
      const off = offsetOf(host, targetId);
      expect(off).not.toBeNull();
      expect(Math.abs((off as number) - 12)).toBeLessThanOrEqual(8);
      expect(geom.scrollTop).not.toBe(geom.maxScroll());
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  }, 180_000);

  it('R 已加载目标飞行中闸停在途 scroll 预取：锁内不落地打断平滑滚动，释放且近顶时自动续载', async () => {
    // 797 条轻量长对话：0..721 为早期大回合（即使自适应单页上限拉满 499，暖加载封顶后 start≈218，m-0 仍未加载），722..796 为 25 轮已加载问答
    let stamp = 10_000;
    const earlySteps: RemoteMessage[] = Array.from({ length: 720 }, (_, i) =>
      i % 2 === 0
        ? ({ id: `e-th-${i}`, turnId: 0, kind: 'thinking', text: `早思考 ${i}`, streaming: false, createdAt: stamp++ } as RemoteMessage)
        : ({ id: `e-tc-${i}`, turnId: 0, kind: 'tool_call', title: `Read e_${i}.ts`, toolKind: 'read', toolName: 'read', status: 'completed', createdAt: stamp++ } as RemoteMessage),
    );
    const loadedTurns: RemoteMessage[] = [];
    for (let t = 1; t <= 25; t += 1) {
      loadedTurns.push({ id: `lu-${t}`, turnId: t, kind: 'user', text: `已加载提问 ${t}`, createdAt: stamp++ } as RemoteMessage);
      loadedTurns.push({ id: `lth-${t}`, turnId: t, kind: 'thinking', text: `思考 ${t}`, streaming: false, createdAt: stamp++ } as RemoteMessage);
      loadedTurns.push({ id: `ltx-${t}`, turnId: t, kind: 'text', text: `回答 ${t}`, streaming: false, createdAt: stamp++ } as RemoteMessage);
    }
    allMessages = [
      { id: 'm-0', turnId: 0, kind: 'user', text: '最早提问', createdAt: stamp++ } as RemoteMessage,
      ...earlySteps,
      { id: 'e-ans', turnId: 0, kind: 'text', text: '早期收口', streaming: false, createdAt: stamp++ } as RemoteMessage,
      { id: 'e-te', turnId: 0, kind: 'turn_end', durationMs: 5_000, createdAt: stamp++ } as RemoteMessage,
      ...loadedTurns,
    ];
    const { root, host } = await mountPage(2600);
    try {
      seedHeights((m) => (m.id.startsWith('e-') ? 1 : m.id === 'lu-1' ? 20 : heightOf(m)));
      expect(host.querySelector('[data-msg-id="m-0"]')).toBeNull(); // 暖加载封顶后顶部仍有更早历史未加载
      expect(host.querySelector('[data-msg-id="lu-1"]')).not.toBeNull(); // lu-1 已在 DOM
      expect(geom.contentTop('lu-1')).toBeLessThanOrEqual(20); // lu-1 贴近窗口顶部，scrollTop=75 时完全滚出顶缘

      // 先停在 260，再扣闸滚入 < 80 阈值触发在途 trigger='scroll'；同时 lu-1 已完全滚出顶缘且距目标 ≥ 48px
      geom.setScrollTop(260);
      await settle(60);
      olderGate = [];
      geom.setScrollTop(75);
      await settle(40);
      expect(olderGate.length).toBeGreaterThan(0); // 前提：确有一批 trigger='scroll' 已在途

      const pin = await waitFor(host, 'button[aria-label="回到这条提问"]');
      expect(pin?.textContent).toBe('已加载提问 1');
      const heightBefore = geom.scrollHeight();

      expect(clickPin(host)).toBe(true);
      const jumpedId = flashId(host);
      expect(jumpedId).toBe('lu-1');

      // 在飞行中放行在途 scroll 预取：必须被闸停，不得落地改写 scrollHeight 或打断平滑飞行
      await releaseOlder();
      const seq: number[] = [];
      for (let i = 0; i < 12; i += 1) {
        await settle(40);
        const off = offsetOf(host, 'lu-1');
        if (off != null) seq.push(off);
      }
      expect(geom.scrollHeight()).toBe(heightBefore);
      expect(reverseStats(seq).back).toBeLessThanOrEqual(2);
      expect(geom.unrelatedCancel).toBe(0);

      // 落位完成且释放锁后（落点 scrollTop=0 < 80），被闸停的 scroll 预取自动恢复补页
      await settle(3200);
      const off = offsetOf(host, 'lu-1');
      expect(off).not.toBeNull();
      expect(Math.abs((off as number) - 12)).toBeLessThanOrEqual(12); // 目标位于顶部 0，钳制到 scrollTop=0 时 offset=0
      await pump(1000);
      expect(geom.scrollHeight()).toBeGreaterThan(heightBefore);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  }, 180_000);

});
