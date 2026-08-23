/**
 * BrowserService CDP 应用接管单测（computer launch cdp:true 委托 attachCdpApp）：
 * 端口归一桶幂等（含并发去重）、页面等待重试与固定失败文案、多 page 全量入桶
 * （首个 page 为活动页）、context page 事件后开 popup 自动入桶、page close 出桶
 * 与活动页落位（uid/快照随换页重置）、disconnected 清场（page 监听摘除）、
 * onChromeGone 只清受管桶、releaseSession/stop 断开连接但不关应用窗口、
 * list_pages 的 origin 标注、app 页面上 snapshot 走页面自己的连接上下文。
 * electron / playwright-core / BrowserHost / logger 全部 mock，chromium.connectOverCDP
 * 按用例返回 fake app browser（fakeCdp 罐装数据风格对齐 BrowserServiceSessions.test.ts）。
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => mkdtempSync(join(tmpdir(), 'cyberslots-browser-test-')) },
}));

vi.mock('playwright-core', () => ({ chromium: { connectOverCDP: vi.fn() } }));

vi.mock('./BrowserHost', () => ({
  BrowserHost: class {
    running = true;
    exitHook: (() => void) | undefined;
    setExitHook(fn: () => void): void {
      this.exitHook = fn;
    }
    async ensure(): Promise<number> {
      return 0;
    }
    stop(): void {}
  },
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { chromium } from 'playwright-core';

import { BrowserService } from './BrowserService';

type Send = ReturnType<typeof vi.fn>;

const connectOverCDP = chromium.connectOverCDP as unknown as Send;

interface ToolResultWire {
  content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>;
  isError?: boolean;
}

/** 服务内部态（测试探针：会话桶 / CDP 接管连接桶）。 */
function internals(svc: BrowserService): {
  pages: Map<
    string,
    {
      page: unknown;
      origin: string | undefined;
      appLabel: string | undefined;
      appPages: Set<unknown>;
      pageUrl: string | undefined;
      uidRegistry: { size: number };
    }
  >;
  cdpApps: Map<number, { sessionId: string; port: number; pid: number | undefined }>;
} {
  return svc as unknown as ReturnType<typeof internals>;
}

// ------------------------------------------------------------ fake 层

interface FakeContext {
  pages: () => FakePage[];
  newPage: () => Promise<FakePage>;
  newCDPSession: (page: FakePage) => { send: Send; detach: Send };
  on: (ev: string, cb: (page: FakePage) => void) => void;
  off: (ev: string, cb: (page: FakePage) => void) => void;
}

class FakePage {
  currentUrl: string;
  closed = false;
  readonly gotoCalls: string[] = [];
  closeCalls = 0;
  ctx: FakeContext | undefined;
  private readonly handlers = new Map<string, () => void>();

  constructor(
    readonly tag: string,
    url = 'about:blank',
  ) {
    this.currentUrl = url;
  }

  isClosed(): boolean {
    return this.closed;
  }
  async setViewportSize(): Promise<void> {}
  on(ev: string, cb: () => void): void {
    this.handlers.set(ev, cb);
  }
  async goto(url: string): Promise<void> {
    this.gotoCalls.push(url);
    this.currentUrl = url;
  }
  url(): string {
    return this.currentUrl;
  }
  async title(): Promise<string> {
    return `${this.tag}-title`;
  }
  /** 归属连接的上下文（snapshot/uid 回指的 newCDPSession 走这里，而非受管 context）。 */
  context(): FakeContext {
    return this.ctx!;
  }
  async screenshot(): Promise<Buffer> {
    return Buffer.from('jpeg-bytes');
  }
  async evaluate(): Promise<unknown> {
    return undefined;
  }
  waitForNavigation(): Promise<never> {
    return new Promise(() => {});
  }
  readonly mouse = { wheel: async (): Promise<void> => {} };
  async close(): Promise<void> {
    this.closeCalls++;
    this.emitClose();
  }
  /** 模拟用户手关应用窗口/渲染进程崩溃（不经 playwright close 调用）。 */
  emitClose(): void {
    this.closed = true;
    this.handlers.get('close')?.();
  }
}

/** 罐装 AX/DOM/FrameTree（tag 派生 loaderId/按钮名，断言互不串扰）。 */
function fakeCdp(page: FakePage): { send: Send; detach: Send } {
  return {
    send: vi.fn(async (method: string) => {
      switch (method) {
        case 'Accessibility.getFullAXTree':
          return {
            nodes: [
              { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: '' }, childIds: ['2'], backendDOMNodeId: 10 },
              { nodeId: '2', role: { value: 'button' }, name: { value: `${page.tag}-btn` }, backendDOMNodeId: 11 },
            ],
          };
        case 'DOM.getDocument':
          return {
            root: {
              nodeName: '#document',
              backendNodeId: 1,
              frameId: 'F1',
              children: [{ nodeName: 'HTML', backendNodeId: 10, children: [{ nodeName: 'BUTTON', backendNodeId: 11 }] }],
            },
          };
        case 'Page.getFrameTree':
          return { frameTree: { frame: { id: 'F1', loaderId: `L-${page.tag}` } } };
        default:
          return {};
      }
    }),
    detach: vi.fn(async () => {}),
  };
}

/** fake CDP 接管连接（connectOverCDP 的返回物）：pagesProvider 支持页面晚到场景。 */
class FakeAppBrowser {
  connected = true;
  closeCalls = 0;
  readonly ctx: FakeContext;
  private readonly handlers = new Map<string, () => void>();
  private readonly ctxHandlers = new Map<string, Array<(page: FakePage) => void>>();

  constructor(pagesProvider: () => FakePage[]) {
    this.ctx = {
      pages: pagesProvider,
      newPage: async () => {
        throw new Error('app 连接不提供 newPage');
      },
      newCDPSession: (page: FakePage) => fakeCdp(page),
      on: (ev: string, cb: (page: FakePage) => void) => {
        const list = this.ctxHandlers.get(ev) ?? [];
        list.push(cb);
        this.ctxHandlers.set(ev, list);
      },
      off: (ev: string, cb: (page: FakePage) => void) => {
        const list = this.ctxHandlers.get(ev) ?? [];
        this.ctxHandlers.set(
          ev,
          list.filter((f) => f !== cb),
        );
      },
    };
  }

  /** 页面归属回填（attach 前调用，模拟 page.context() 指回连接自己的 context）。 */
  own(page: FakePage): this {
    page.ctx = this.ctx;
    return this;
  }
  isConnected(): boolean {
    return this.connected;
  }
  contexts(): FakeContext[] {
    return [this.ctx];
  }
  on(ev: string, cb: () => void): void {
    this.handlers.set(ev, cb);
  }
  /** playwright close：只拆 WebSocket 连接，不杀目标应用进程。 */
  async close(): Promise<void> {
    this.closeCalls++;
    this.connected = false;
    this.handlers.get('disconnected')?.();
  }
  /** 模拟目标应用退出/调试端口被关。 */
  emitDisconnected(): void {
    this.connected = false;
    this.handlers.get('disconnected')?.();
  }
  /** 模拟应用新开窗口/popup：context 'page' 事件（页面归属一并回填）。 */
  emitPage(page: FakePage): void {
    page.ctx = this.ctx;
    for (const cb of this.ctxHandlers.get('page') ?? []) cb(page);
  }
  /** 当前挂载的 context 'page' 监听数（断开/回收时摘除断言用）。 */
  pageListenerCount(): number {
    return this.ctxHandlers.get('page')?.length ?? 0;
  }
}

interface Harness {
  svc: BrowserService;
  send: Send;
  managedCtx: FakeContext;
}

/** yolo 免审批直通；受管 Chrome 侧以一个空 context 占位（isConnected=true）。 */
function harness(): Harness {
  const store = { get: () => ({ browserUse: { enabled: true, mode: 'managed', warmStart: true, navWhitelist: [], agentTabs: true, devtoolsReadPolicy: 'ask' }, claudeMcpConfig: '' }) };
  const svc = new BrowserService(store as never);
  (svc as unknown as { status: string }).status = 'running';
  const managedPages: FakePage[] = [];
  const managedCtx: FakeContext = {
    pages: () => managedPages.filter((p) => !p.closed),
    newPage: async () => {
      const p = new FakePage(`M${managedPages.length + 1}`);
      p.ctx = managedCtx;
      managedPages.push(p);
      return p;
    },
    newCDPSession: (page: FakePage) => fakeCdp(page),
    on: () => {}, // 受管 context 不挂 page 监听（only app 连接用），占位满足接口
    off: () => {},
  };
  (svc as unknown as { pwBrowser: unknown }).pwBrowser = {
    isConnected: () => true,
    contexts: () => [managedCtx],
    close: async () => {},
  };
  const send = vi.fn();
  svc.attach({ send, isDestroyed: () => false } as never);
  svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
  return { svc, send, managedCtx };
}

/** 预置一次成功接管（port=9922、sessionId=s1、APP 页 file:// 链接）。 */
async function attached(svc: BrowserService): Promise<{ appPage: FakePage; appBrowser: FakeAppBrowser }> {
  const appPage = new FakePage('APP', 'file:///myapp/index.html');
  const appBrowser = new FakeAppBrowser(() => [appPage]).own(appPage);
  connectOverCDP.mockResolvedValue(appBrowser);
  const res = await svc.attachCdpApp({ port: 9922, label: 'MyApp.exe', pid: 4242, sessionId: 's1' });
  expect(res).toEqual({ ok: true });
  return { appPage, appBrowser };
}

function textOf(result: ToolResultWire): string {
  const c = result.content[0];
  return c && c.type === 'text' ? c.text : '';
}

type ListedPage = { index: number; url: string; title: string; active: boolean; origin: string; label?: string };

async function listPages(svc: BrowserService, sessionId: string): Promise<ListedPage[]> {
  return JSON.parse(textOf(await svc.execute(sessionId, 'list_pages', {}))) as ListedPage[];
}

beforeEach(() => {
  connectOverCDP.mockReset();
});

// ------------------------------------------------------------ attachCdpApp 接管

describe('attachCdpApp 接管', () => {
  it('接管成功：注册会话桶（origin=app）+ list_pages 标注桌面应用 + 焦点/面板推送', async () => {
    const { svc, send } = harness();
    send.mockClear();
    const { appPage } = await attached(svc);
    expect(connectOverCDP).toHaveBeenCalledWith('http://127.0.0.1:9922');

    const ref = internals(svc).pages.get('s1');
    expect(ref?.origin).toBe('app');
    expect(ref?.appLabel).toBe('MyApp.exe');
    expect(ref?.page).toBe(appPage);
    expect([...(ref?.appPages ?? [])]).toEqual([appPage]); // 单页应用：桶内仅此一页
    expect(internals(svc).cdpApps.get(9922)).toMatchObject({ sessionId: 's1', pid: 4242 });
    expect(svc.getState().focusSessionId).toBe('s1');
    expect(send).toHaveBeenCalled(); // pushState 同步面板

    const list = await listPages(svc, 's1');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      url: 'file:///myapp/index.html',
      title: 'APP-title',
      active: true,
      origin: 'app',
      label: 'MyApp.exe',
    });
  });

  it('多窗口应用：attach 时 context 全部 page 入桶（首个为活动页），list_pages 全列出', async () => {
    const { svc } = harness();
    const main = new FakePage('MAIN', 'file:///myapp/index.html');
    const aux = new FakePage('AUX', 'file:///myapp/aux.html');
    connectOverCDP.mockResolvedValue(new FakeAppBrowser(() => [main, aux]).own(main).own(aux));
    expect(await svc.attachCdpApp({ port: 9922, label: 'MyApp.exe', pid: 4242, sessionId: 's1' })).toEqual({ ok: true });

    const ref = internals(svc).pages.get('s1');
    expect(ref?.origin).toBe('app');
    expect(ref?.page).toBe(main); // 首个 page 保持主 page（活动页）语义
    expect([...(ref?.appPages ?? [])]).toEqual([main, aux]); // 其余 page 同桶同 origin

    const list = await listPages(svc, 's1');
    const appEntries = list.filter((e) => e.origin === 'app');
    expect(appEntries).toHaveLength(2);
    expect(appEntries.find((e) => e.url === 'file:///myapp/index.html')).toMatchObject({ active: true, label: 'MyApp.exe' });
    expect(appEntries.find((e) => e.url === 'file:///myapp/aux.html')).toMatchObject({ active: false, label: 'MyApp.exe' });
  });

  it('attach 后应用新开 popup：context page 事件自动入桶（不抢活动页），close 同样出桶', async () => {
    const { svc } = harness();
    const { appPage, appBrowser } = await attached(svc);
    expect(appBrowser.pageListenerCount()).toBe(1); // context 'page' 监听已挂

    const popup = new FakePage('POP', 'file:///myapp/pop.html');
    appBrowser.emitPage(popup);

    const ref = internals(svc).pages.get('s1');
    expect([...(ref?.appPages ?? [])]).toEqual([appPage, popup]);
    expect(ref?.page).toBe(appPage); // 新页不抢活动页

    const list = await listPages(svc, 's1');
    const appEntries = list.filter((e) => e.origin === 'app');
    expect(appEntries).toHaveLength(2);
    expect(appEntries.find((e) => e.url === 'file:///myapp/pop.html')).toMatchObject({ active: false });

    // 后开的 popup 同样挂了 close 出桶监听
    popup.emitClose();
    expect([...(internals(svc).pages.get('s1')?.appPages ?? [])]).toEqual([appPage]);
    expect(internals(svc).pages.get('s1')?.page).toBe(appPage);
  });

  it('幂等：同端口重复 attach 直接 ok、不重复建连；异端口可并存', async () => {
    const { svc } = harness();
    (svc as unknown as { appAttachWaitMs: number }).appAttachWaitMs = 0; // 空页面分支秒失败，不真等 5s
    await attached(svc);
    expect(await svc.attachCdpApp({ port: 9922, label: 'MyApp.exe', pid: 4242, sessionId: 's1' })).toEqual({ ok: true });
    expect(connectOverCDP).toHaveBeenCalledTimes(1);

    const other = new FakeAppBrowser(() => []);
    connectOverCDP.mockResolvedValue(other);
    expect(await svc.attachCdpApp({ port: 9933, label: 'Other', sessionId: 's2' })).toEqual({ ok: false, error: '未找到可接管页面' });
    const page2 = new FakePage('B2');
    connectOverCDP.mockResolvedValue(new FakeAppBrowser(() => [page2]).own(page2));
    expect(await svc.attachCdpApp({ port: 9933, label: 'Other', sessionId: 's2' })).toEqual({ ok: true });
    expect(internals(svc).cdpApps.size).toBe(2);
  });

  it('同端口并发 attach 共享同一次连接建立', async () => {
    const { svc } = harness();
    const appPage = new FakePage('A1');
    const appBrowser = new FakeAppBrowser(() => [appPage]).own(appPage);
    connectOverCDP.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 30));
      return appBrowser;
    });
    const [r1, r2] = await Promise.all([
      svc.attachCdpApp({ port: 9922, label: 'a', sessionId: 's1' }),
      svc.attachCdpApp({ port: 9922, label: 'a', sessionId: 's1' }),
    ]);
    expect(r1).toEqual({ ok: true });
    expect(r2).toEqual({ ok: true });
    expect(connectOverCDP).toHaveBeenCalledTimes(1);
    expect(internals(svc).cdpApps.size).toBe(1);
  });

  it('无 page 重试后失败：固定文案「未找到可接管页面」且连接被清理', async () => {
    const { svc } = harness();
    (svc as unknown as { appAttachWaitMs: number }).appAttachWaitMs = 0;
    const appBrowser = new FakeAppBrowser(() => []);
    connectOverCDP.mockResolvedValue(appBrowser);

    const res = await svc.attachCdpApp({ port: 9922, label: 'a', sessionId: 's1' });
    expect(res).toEqual({ ok: false, error: '未找到可接管页面' });
    expect(appBrowser.closeCalls).toBe(1); // 失败路径顺手断开连接
    expect(internals(svc).cdpApps.size).toBe(0);
    expect(internals(svc).pages.has('s1')).toBe(false); // 未建桶
  });

  it('窗口晚到：重试期间 page 出现则接管成功', async () => {
    const { svc } = harness();
    (svc as unknown as { appAttachWaitMs: number }).appAttachWaitMs = 2_000;
    const appPage = new FakePage('LATE');
    let polls = 0;
    connectOverCDP.mockResolvedValue(new FakeAppBrowser(() => (++polls >= 3 ? [appPage] : [])).own(appPage));

    expect(await svc.attachCdpApp({ port: 9922, label: 'a', sessionId: 's1' })).toEqual({ ok: true });
    expect(polls).toBeGreaterThanOrEqual(3);
    expect(internals(svc).pages.get('s1')?.origin).toBe('app');
  }, 10_000);

  it('前置校验：缺 sessionId 直接失败；browserUse 关闭时拒绝并给引导文案', async () => {
    const { svc } = harness();
    expect(await svc.attachCdpApp({ port: 9922, label: 'a', sessionId: '' })).toMatchObject({ ok: false });
    expect(connectOverCDP).not.toHaveBeenCalled();

    const offSvc = new BrowserService({ get: () => ({ browserUse: { enabled: false, mode: 'managed', warmStart: true, navWhitelist: [], agentTabs: true, devtoolsReadPolicy: 'ask' } }) } as never);
    const res = await offSvc.attachCdpApp({ port: 9922, label: 'a', sessionId: 's1' });
    expect(res).toMatchObject({ ok: false });
    expect((res as { error: string }).error).toContain('browser use 未开启');
    expect(connectOverCDP).not.toHaveBeenCalled();
  });

  it('app 页面上 read 工具直接工作：snapshot 走页面自己的连接上下文', async () => {
    const { svc } = harness();
    await attached(svc);
    const text = textOf(await svc.execute('s1', 'snapshot', {}));
    expect(text).toContain('# url: file:///myapp/index.html');
    expect(text).toContain('APP-btn');
  });

  it('list_pages 混合展示：受管标签页 origin=browser + app 页 origin=app（active 在 app 页）', async () => {
    const { svc } = harness();
    await attached(svc);
    await svc.execute('s2', 'navigate_page', { url: 'https://a.example/' }); // 另一会话开受管标签页

    const list = await listPages(svc, 's1');
    expect(list).toHaveLength(2);
    expect(list.find((e) => e.origin === 'browser')).toMatchObject({ url: 'https://a.example/', active: false });
    expect(list.find((e) => e.origin === 'app')).toMatchObject({ url: 'file:///myapp/index.html', active: true, label: 'MyApp.exe' });
  });
});

// ------------------------------------------------------------ 生命周期

describe('CDP 接管生命周期', () => {
  it('disconnected：清连接与 app 桶（全部 page）、摘除 page 监听、面板推送；下次调用回落受管标签页', async () => {
    const { svc, send } = harness();
    const { appPage, appBrowser } = await attached(svc);
    const popup = new FakePage('POP', 'file:///myapp/pop.html');
    appBrowser.emitPage(popup);
    expect(internals(svc).pages.get('s1')?.appPages.size).toBe(2);
    expect(appBrowser.pageListenerCount()).toBe(1);
    send.mockClear();

    appBrowser.emitDisconnected();
    expect(internals(svc).cdpApps.size).toBe(0);
    expect(appBrowser.pageListenerCount()).toBe(0); // context 'page' 监听摘除，不泄漏
    const ref = internals(svc).pages.get('s1');
    expect(ref?.page).toBeUndefined();
    expect(ref?.origin).toBeUndefined();
    expect(ref?.appPages.size).toBe(0); // 全部 app 页清场
    expect(appPage.closeCalls).toBe(0); // 应用窗口不被关闭
    expect(popup.closeCalls).toBe(0);
    expect(send).toHaveBeenCalled();

    // 桶已重置：list_pages 不再含 app 条目，惰性重建为受管标签页
    const list = await listPages(svc, 's1');
    expect(list.every((e) => e.origin === 'browser')).toBe(true);
  });

  it('page close 出桶：非活动页只出桶；活动页被关落位剩余页（uid/快照随换页重置）；桶空整桶重置', async () => {
    const { svc } = harness();
    const main = new FakePage('MAIN', 'file:///myapp/index.html');
    const aux = new FakePage('AUX', 'file:///myapp/aux.html');
    const pop = new FakePage('POP', 'file:///myapp/pop.html');
    connectOverCDP.mockResolvedValue(new FakeAppBrowser(() => [main, aux, pop]).own(main).own(aux).own(pop));
    expect(await svc.attachCdpApp({ port: 9922, label: 'MyApp.exe', sessionId: 's1' })).toEqual({ ok: true });

    // 活动页（main）快照 → uid 注册表有内容
    const snap = textOf(await svc.execute('s1', 'snapshot', {}));
    expect(snap).toContain('MAIN-btn');
    expect(internals(svc).pages.get('s1')?.uidRegistry.size).toBeGreaterThan(0);

    // 非活动页关闭：只出桶，活动页/uid/快照底稿不动
    aux.emitClose();
    let ref = internals(svc).pages.get('s1');
    expect([...(ref?.appPages ?? [])]).toEqual([main, pop]);
    expect(ref?.page).toBe(main);
    expect(ref?.uidRegistry.size).toBeGreaterThan(0);
    expect(textOf(await svc.execute('s1', 'find', { query: 'MAIN-btn' }))).toContain('MAIN-btn');

    // 活动页被关：落位桶内剩余页，uid/快照底稿随换页清空，面板信息换到新页
    main.emitClose();
    ref = internals(svc).pages.get('s1');
    expect([...(ref?.appPages ?? [])]).toEqual([pop]);
    expect(ref?.page).toBe(pop);
    expect(ref?.uidRegistry.size).toBe(0);
    expect(svc.getState().pageUrl).toBe('file:///myapp/pop.html'); // s1 为焦点桶
    await vi.waitFor(() => expect(svc.getState().pageTitle).toBe('POP-title'));
    const list = await listPages(svc, 's1');
    expect(list.filter((e) => e.origin === 'app')).toHaveLength(1);
    expect(list.find((e) => e.origin === 'app')).toMatchObject({ url: 'file:///myapp/pop.html', active: true });

    // 最后一页被关：整桶重置（语义同单页 —— 下次调用回落受管标签页）
    pop.emitClose();
    ref = internals(svc).pages.get('s1');
    expect(ref?.page).toBeUndefined();
    expect(ref?.origin).toBeUndefined();
    expect(ref?.appPages.size).toBe(0);
  });

  it('onChromeGone 只清受管桶：app 桶与 CDP 连接不受影响', async () => {
    const { svc } = harness();
    const { appPage } = await attached(svc);
    await svc.execute('s2', 'navigate_page', { url: 'https://a.example/' });
    expect(internals(svc).pages.has('s2')).toBe(true);

    (svc as unknown as { host: { exitHook?: () => void } }).host.exitHook?.();
    expect(internals(svc).pages.has('s2')).toBe(false); // 受管桶清掉
    expect(internals(svc).pages.get('s1')?.origin).toBe('app'); // app 桶保留
    expect(internals(svc).pages.get('s1')?.page).toBe(appPage);
    expect(internals(svc).cdpApps.size).toBe(1);
  });

  it('releaseSession：断开 CDP 连接但不关应用窗口（不杀目标进程），全部 app 页清场', async () => {
    const { svc } = harness();
    const { appPage, appBrowser } = await attached(svc);
    const popup = new FakePage('POP', 'file:///myapp/pop.html');
    appBrowser.emitPage(popup);
    await svc.releaseSession('s1');
    expect(appBrowser.closeCalls).toBe(1); // CDP 连接断开
    expect(appBrowser.pageListenerCount()).toBe(0); // context 'page' 监听摘除
    expect(appPage.closeCalls).toBe(0); // 应用窗口不被关闭
    expect(popup.closeCalls).toBe(0);
    expect(internals(svc).cdpApps.size).toBe(0);
    expect(internals(svc).pages.has('s1')).toBe(false);
  });

  it('stop：断开全部 CDP 接管连接（page 监听摘除，不关应用窗口）', async () => {
    const { svc } = harness();
    const { appPage, appBrowser } = await attached(svc);
    const popup = new FakePage('POP', 'file:///myapp/pop.html');
    appBrowser.emitPage(popup);
    await svc.stop();
    expect(appBrowser.closeCalls).toBe(1);
    expect(appBrowser.pageListenerCount()).toBe(0);
    expect(appPage.closeCalls).toBe(0);
    expect(popup.closeCalls).toBe(0);
    expect(internals(svc).cdpApps.size).toBe(0);
    expect(internals(svc).pages.size).toBe(0);
  });
});
