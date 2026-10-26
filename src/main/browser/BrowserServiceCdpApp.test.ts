/**
 * BrowserService CDP 应用接管单测（computer launch cdp:true 委托 attachCdpApp）：
 * 端口归一桶幂等（含并发去重）、页面等待重试与固定失败文案、多 page 全量入桶
 * （首个 page 为活动页）、context page 事件后开 popup 自动入桶、page close 出桶
 * 与活动页落位（uid/快照随换页重置）、disconnected 清场（page 监听摘除）、
 * onChromeGone 只清受管桶、releaseSession/stop 断开连接但不关应用窗口、
 * list_pages 的 origin 标注、app 页面上 snapshot 走页面自己的连接上下文。
 * electron / playwright-core / BrowserHost / logger 全部 mock，chromium.connectOverCDP
 * 按用例返回 fake app browser（CDP 罐装数据与 Sessions 用例同源：__fixtures__/fakePage.ts 的
 * fakeCdpSession）。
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
import { FakePage, fakeCdpSession } from './__fixtures__/fakePage';
import type { FakeCdp } from './__fixtures__/fakePage';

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
      screenshot: string | undefined;
      screenshotAt: number;
      snapPage: unknown;
      lastSnapshotText: string | undefined;
      domInfo: unknown;
      domInfoLoaders: string | undefined;
      sensitiveUids: Set<number>;
      builtinPageMeta: Map<unknown, unknown>;
      uidRegistry: { size: number };
    }
  >;
  cdpApps: Map<
    number,
    {
      sessionId: string;
      port: number;
      pid: number | undefined;
      browser: { isConnected(): boolean };
    }
  >;
} {
  return svc as unknown as ReturnType<typeof internals>;
}

// ------------------------------------------------------------ fake 层

interface FakeContext {
  pages: () => FakePage[];
  newPage: () => Promise<FakePage>;
  newCDPSession: (page: FakePage) => FakeCdp;
  on: (ev: string, cb: (page: FakePage) => void) => void;
  off: (ev: string, cb: (page: FakePage) => void) => void;
}

// 共享 Page 替身 + CDP 罐装（契约 204）：原手抄 FakePage/fakeCdp 已收敛到
// __fixtures__/fakePage.ts。goto='navigate' 保留原手抄件语义（goto 同步更新 currentUrl）。
function fakePage(tag: string, url = 'about:blank'): FakePage {
  return new FakePage(tag, { url, goto: 'navigate' });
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
      newCDPSession: (page: FakePage) => fakeCdpSession(page),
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
      const p = fakePage(`M${managedPages.length + 1}`);
      p.ctx = managedCtx;
      managedPages.push(p);
      return p;
    },
    newCDPSession: (page: FakePage) => fakeCdpSession(page),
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
  const appPage = fakePage('APP', 'file:///myapp/index.html');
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

type ListedPage = { pageId: string; url: string; title: string; active: boolean; origin: string; label?: string };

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
    const main = fakePage('MAIN', 'file:///myapp/index.html');
    const aux = fakePage('AUX', 'file:///myapp/aux.html');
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

    const popup = fakePage('POP', 'file:///myapp/pop.html');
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
    const page2 = fakePage('B2');
    connectOverCDP.mockResolvedValue(new FakeAppBrowser(() => [page2]).own(page2));
    expect(await svc.attachCdpApp({ port: 9933, label: 'Other', sessionId: 's2' })).toEqual({ ok: true });
    expect(internals(svc).cdpApps.size).toBe(2);
  });

  it('同端口并发 attach 共享同一次连接建立', async () => {
    const { svc } = harness();
    const appPage = fakePage('A1');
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
    const appPage = fakePage('LATE');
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

  it('CDP 连接失败：返回端口错误且不建桶/不登记连接', async () => {
    const { svc } = harness();
    connectOverCDP.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const res = await svc.attachCdpApp({ port: 9922, label: 'bad', sessionId: 's1' });
    expect(res.ok).toBe(false);
    expect((res as { error: string }).error).toContain('9922');
    expect(internals(svc).cdpApps.size).toBe(0);
    expect(internals(svc).pages.has('s1')).toBe(false);
  });

  it('app 页面上 read 工具直接工作：snapshot 走页面自己的连接上下文', async () => {
    const { svc } = harness();
    await attached(svc);
    const text = textOf(await svc.execute('s1', 'snapshot', {}));
    expect(text).toContain('# url: file:///myapp/index.html');
    expect(text).toContain('APP-btn');
  });

  it('app.attach-clears-old：接管前旧桶 UID/快照/DOM/敏感/截图/appPages 全清', async () => {
    // 变异点：只覆写 ref.page（旧实现）→ 旧 uid/快照/截图/旧 appPages 残留；
    // 下面各条 toBe(0)/toBeUndefined 断言同时红，旧 uid 还会在 app 页误解析。
    const { svc } = harness();
    await svc.execute('s1', 'navigate_page', { url: 'https://managed.example/' });
    await svc.execute('s1', 'snapshot', {});

    const oldAppPage = fakePage('OLDAPP', 'file:///old/index.html');
    connectOverCDP.mockResolvedValueOnce(new FakeAppBrowser(() => [oldAppPage]).own(oldAppPage));
    expect(await svc.attachCdpApp({ port: 9911, label: 'OldApp', sessionId: 's1' })).toEqual({ ok: true });

    // 旧 app 桶产生 UID/快照后再接管另一个应用：这些状态必须全部作废。
    const snap = textOf(await svc.execute('s1', 'snapshot', {}));
    const uid = Number(/uid=(\d+)/.exec(snap)?.[1]);
    expect(uid).toBeGreaterThan(0);
    let ref = internals(svc).pages.get('s1')!;
    expect(ref.uidRegistry.size).toBeGreaterThan(0);
    expect(ref.lastSnapshotText).toBeDefined();
    ref.screenshot = 'data:image/jpeg;base64,OLD';
    ref.screenshotAt = Date.now();
    ref.sensitiveUids.add(uid);

    const newAppPage = fakePage('NEWAPP', 'file:///new/index.html');
    connectOverCDP.mockResolvedValueOnce(new FakeAppBrowser(() => [newAppPage]).own(newAppPage));
    expect(await svc.attachCdpApp({ port: 9922, label: 'NewApp', sessionId: 's1' })).toEqual({ ok: true });

    ref = internals(svc).pages.get('s1')!;
    expect(ref.origin).toBe('app');
    expect(oldAppPage.listenerCount('close')).toBe(0); // 换 app 必须摘旧页监听，反复 attach 不累积
    expect([...ref.appPages]).toEqual([newAppPage]); // 旧 appPages 不混入
    expect(ref.uidRegistry.size).toBe(0);
    expect(ref.snapPage).toBeUndefined();
    expect(ref.lastSnapshotText).toBeUndefined();
    expect(ref.domInfo).toBeUndefined();
    expect(ref.domInfoLoaders).toBeUndefined();
    expect(ref.sensitiveUids.size).toBe(0);
    expect(ref.screenshot).toBeUndefined();
    expect(ref.screenshotAt).toBe(0);

    // 旧 uid 不得在 app 页上误解析（backendNodeId 空间按文档独立）。
    const click = await svc.execute('s1', 'click', { uid });
    expect(click.isError).toBe(true);
    expect(textOf(click)).toContain('重新调用 snapshot');
  });

  it('list_pages 只列本会话 app 页（不暴露其他会话受管页），pageId 稳定', async () => {
    const { svc } = harness();
    await attached(svc);
    await svc.execute('s2', 'navigate_page', { url: 'https://a.example/' }); // 另一会话开受管标签页

    const list = await listPages(svc, 's1');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ url: 'file:///myapp/index.html', active: true, origin: 'app', label: 'MyApp.exe' });
    expect(list[0]!.pageId).toMatch(/^p[0-9a-f]{32}-\d+$/);
  });

  it('app.new-page-reject：app 接管会话 new_page 明确拒绝，origin 不变', async () => {
    const { svc } = harness();
    await attached(svc);
    const res = await svc.execute('s1', 'new_page', {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('不支持 new_page');
    expect(internals(svc).pages.get('s1')?.origin).toBe('app');
    expect(internals(svc).pages.get('s1')?.page).toBeTruthy();
  });

  it('app.select-close-reject：app 接管会话 select_page/close_page 明确拒绝，不关应用窗口', async () => {
    const { svc } = harness();
    const { appPage } = await attached(svc);
    const id = (await listPages(svc, 's1'))[0]!.pageId;
    const sel = await svc.execute('s1', 'select_page', { pageId: id });
    expect(sel.isError).toBe(true);
    expect(textOf(sel)).toContain('不支持切换/关闭页面');
    const close = await svc.execute('s1', 'close_page', { pageId: id });
    expect(close.isError).toBe(true);
    expect(textOf(close)).toContain('不支持切换/关闭页面');
    expect(appPage.closeCalls).toBe(0);
  });
});

// ------------------------------------------------------------ 生命周期

describe('CDP 接管生命周期', () => {
  it('disconnected：清连接与 app 桶（全部 page）、摘除 page 监听、面板推送；下次调用回落受管标签页', async () => {
    const { svc, send } = harness();
    const { appPage, appBrowser } = await attached(svc);
    const popup = fakePage('POP', 'file:///myapp/pop.html');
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

    // 桶已重置：纯 list 不建页，app 条目为零（不允许用空数组 every 恒真代替判据）。
    const list = await listPages(svc, 's1');
    expect(list).toEqual([]);
  });

  it('app.stale-disconnect-race：旧连接迟到 disconnected 不删同端口新接管', async () => {
    // 变异点：onCdpAppGone 只按 port 查表（不校验 browser 身份）→ 旧事件把新 appRef
    // 删掉并 resetRef：cdpApps 空、桶 origin 丢失、UID 清空，三条断言同时红。
    const { svc } = harness();
    const oldPage = fakePage('OLD', 'file:///old/index.html');
    const oldBrowser = new FakeAppBrowser(() => [oldPage]).own(oldPage);
    connectOverCDP.mockResolvedValueOnce(oldBrowser);
    expect(await svc.attachCdpApp({ port: 9922, label: 'Old', sessionId: 's1' })).toEqual({ ok: true });

    // 旧连接已断但 disconnected 事件尚未投递：同端口允许重新接管。
    oldBrowser.connected = false;
    const newPage = fakePage('NEW', 'file:///new/index.html');
    const newBrowser = new FakeAppBrowser(() => [newPage]).own(newPage);
    connectOverCDP.mockResolvedValueOnce(newBrowser);
    expect(await svc.attachCdpApp({ port: 9922, label: 'New', sessionId: 's1' })).toEqual({ ok: true });

    // 新桶产生 UID 后，旧连接的迟到 disconnected 不得清场。
    await svc.execute('s1', 'snapshot', {});
    const uidSize = internals(svc).pages.get('s1')!.uidRegistry.size;
    expect(uidSize).toBeGreaterThan(0);

    oldBrowser.emitDisconnected();

    expect(internals(svc).cdpApps.get(9922)?.browser).toBe(newBrowser);
    const ref = internals(svc).pages.get('s1')!;
    expect(ref.origin).toBe('app');
    expect(ref.page).toBe(newPage);
    expect([...ref.appPages]).toEqual([newPage]);
    expect(ref.uidRegistry.size).toBe(uidSize);
  });

  it('app.attach-late-stop：stop 后迟到 attach 不得建桶/注册连接/返回 ok，迟到连接只清理自身', async () => {
    // 变异点：doAttachCdpApp 在 connect/等窗口后不复核生命周期（旧实现）→ stop 后
    // 迟到连接仍建桶、注册 cdpApps、返回 ok；四条断言同时红。
    const { svc } = harness();
    const appPage = fakePage('LATE', 'file:///late/index.html');
    const appBrowser = new FakeAppBrowser(() => [appPage]).own(appPage);
    let resolveConnect!: (b: FakeAppBrowser) => void;
    connectOverCDP.mockImplementation(
      () =>
        new Promise<FakeAppBrowser>((resolve) => {
          resolveConnect = resolve;
        }),
    );

    const pending = svc.attachCdpApp({
      port: 9922,
      label: 'Late',
      sessionId: 's1',
    });
    await vi.waitFor(() => expect(connectOverCDP).toHaveBeenCalledTimes(1));
    await svc.stop();
    resolveConnect(appBrowser);
    const res = await pending;

    expect(res.ok).toBe(false);
    expect(appBrowser.closeCalls).toBe(1); // 只清理本次 attempt 自己的连接
    expect(appBrowser.pageListenerCount()).toBe(0);
    expect(internals(svc).cdpApps.size).toBe(0);
    expect(internals(svc).pages.has('s1')).toBe(false);
  });

  it('app.attach-late-release：releaseSession 后迟到 attach 不得建桶/注册连接/返回 ok', async () => {
    // 变异点：只按服务 stop 判代次、不判会话代次 → release 后迟到 attach 仍返回 ok。
    const { svc } = harness();
    const appPage = fakePage('LATE2', 'file:///late2/index.html');
    const appBrowser = new FakeAppBrowser(() => [appPage]).own(appPage);
    let resolveConnect!: (b: FakeAppBrowser) => void;
    connectOverCDP.mockImplementation(
      () =>
        new Promise<FakeAppBrowser>((resolve) => {
          resolveConnect = resolve;
        }),
    );

    const pending = svc.attachCdpApp({
      port: 9922,
      label: 'Late2',
      sessionId: 's1',
    });
    await vi.waitFor(() => expect(connectOverCDP).toHaveBeenCalledTimes(1));
    await svc.releaseSession('s1');
    resolveConnect(appBrowser);
    const res = await pending;

    expect(res.ok).toBe(false);
    expect(appBrowser.closeCalls).toBe(1);
    expect(appBrowser.pageListenerCount()).toBe(0);
    expect(internals(svc).cdpApps.size).toBe(0);
    expect(internals(svc).pages.has('s1')).toBe(false);
  });

  it('app.cross-port-old-disconnect：异端口 OldApp 的迟到 disconnected 不清同会话 NewApp 桶', async () => {
    // 变异点：onCdpAppGone 只按 port 查表、不校验连接身份/会话桶归属（旧实现）→
    // 旧连接断开把新桶 resetRef、清 app 账本、abort 新会话；四条断言红。
    const { svc } = harness();
    const oldPage = fakePage('OLD', 'file:///old/index.html');
    const oldBrowser = new FakeAppBrowser(() => [oldPage]).own(oldPage);
    connectOverCDP.mockResolvedValueOnce(oldBrowser);
    expect(
      await svc.attachCdpApp({
        port: 9922,
        label: 'Old',
        sessionId: 's1',
      }),
    ).toEqual({ ok: true });

    const newPage = fakePage('NEW', 'file:///new/index.html');
    const newBrowser = new FakeAppBrowser(() => [newPage]).own(newPage);
    connectOverCDP.mockResolvedValueOnce(newBrowser);
    expect(
      await svc.attachCdpApp({
        port: 9933,
        label: 'New',
        sessionId: 's1',
      }),
    ).toEqual({ ok: true });

    // 同会话换 app：先摘旧连接监听并关闭旧连接（不关应用窗口），只保留新连接。
    expect(oldBrowser.pageListenerCount()).toBe(0);
    expect(oldBrowser.closeCalls).toBe(1);
    expect(oldPage.closeCalls).toBe(0);
    expect(internals(svc).cdpApps.size).toBe(1);
    expect(internals(svc).cdpApps.get(9933)?.browser).toBe(newBrowser);

    await svc.execute('s1', 'snapshot', {});
    const uidSize = internals(svc).pages.get('s1')!.uidRegistry.size;
    expect(uidSize).toBeGreaterThan(0);

    oldBrowser.emitDisconnected();

    expect(internals(svc).cdpApps.get(9933)?.browser).toBe(newBrowser);
    const ref = internals(svc).pages.get('s1')!;
    expect(ref.origin).toBe('app');
    expect(ref.page).toBe(newPage);
    expect([...ref.appPages]).toEqual([newPage]);
    expect(ref.uidRegistry.size).toBe(uidSize); // 新桶的 uid 不被旧连接清掉
  });

  it('app.old-popup-after-replace：旧连接迟到 popup 绝不入同会话新桶', async () => {
    // 变异点：换 app 只 resetRef 不摘旧 context 'page' 监听（旧实现）→ 旧连接 popup
    // 被 adoptAppPage 收进新桶（origin=app 且同会话）；appPages 断言红。
    const { svc } = harness();
    const oldPage = fakePage('OLD', 'file:///old/index.html');
    const oldBrowser = new FakeAppBrowser(() => [oldPage]).own(oldPage);
    connectOverCDP.mockResolvedValueOnce(oldBrowser);
    expect(
      await svc.attachCdpApp({ port: 9922, label: 'Old', sessionId: 's1' }),
    ).toEqual({ ok: true });

    const newPage = fakePage('NEW', 'file:///new/index.html');
    const newBrowser = new FakeAppBrowser(() => [newPage]).own(newPage);
    connectOverCDP.mockResolvedValueOnce(newBrowser);
    expect(
      await svc.attachCdpApp({ port: 9933, label: 'New', sessionId: 's1' }),
    ).toEqual({ ok: true });

    const stalePopup = fakePage('STALE', 'file:///old/pop.html');
    oldBrowser.emitPage(stalePopup);

    const ref = internals(svc).pages.get('s1')!;
    expect(ref.page).toBe(newPage);
    expect([...ref.appPages]).toEqual([newPage]); // 旧连接 popup 不入新桶
    expect(stalePopup.closeCalls).toBe(0);
  });

  it('page close 出桶：非活动页只出桶；活动页被关落位剩余页（uid/快照随换页重置）；桶空整桶重置', async () => {
    const { svc } = harness();
    const main = fakePage('MAIN', 'file:///myapp/index.html');
    const aux = fakePage('AUX', 'file:///myapp/aux.html');
    const pop = fakePage('POP', 'file:///myapp/pop.html');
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

    const oldCdp = (ref as unknown as { cdp?: { detachCalls: number } }).cdp;
    expect(oldCdp).toBeDefined();
    // 活动页被关：落位桶内剩余页，uid/快照底稿随换页清空，旧 CDP 必须 detach。
    main.emitClose();
    expect(oldCdp!.detachCalls).toBe(1);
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
    const popup = fakePage('POP', 'file:///myapp/pop.html');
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
    const popup = fakePage('POP', 'file:///myapp/pop.html');
    appBrowser.emitPage(popup);
    await svc.stop();
    expect(appBrowser.closeCalls).toBe(1);
    expect(appBrowser.pageListenerCount()).toBe(0);
    expect(appPage.closeCalls).toBe(0);
    expect(popup.closeCalls).toBe(0);
    expect(internals(svc).cdpApps.size).toBe(0);
    expect(internals(svc).pages.size).toBe(0);
  });

  it('同端口已被其他会话接管：不得对当前会话返回 ok 或建错桶', async () => {
    const { svc } = harness();
    await attached(svc);
    const res = await svc.attachCdpApp({ port: 9922, label: 'Other', sessionId: 's2' });
    expect(res.ok).toBe(false);
    expect((res as { error: string }).error).toContain('其他会话');
    expect(internals(svc).pages.has('s2')).toBe(false);
  });

  it('同端口在途 attach 也不跨会话共享 task', async () => {
    const { svc } = harness();
    const appPage = fakePage('INFLIGHT');
    const appBrowser = new FakeAppBrowser(() => [appPage]).own(appPage);
    let resolveConnect!: (browser: FakeAppBrowser) => void;
    connectOverCDP.mockImplementation(() => new Promise<FakeAppBrowser>((resolve) => {
      resolveConnect = resolve;
    }));
    const first = svc.attachCdpApp({ port: 9922, label: 'A', sessionId: 's1' });
    const second = await svc.attachCdpApp({ port: 9922, label: 'B', sessionId: 's2' });
    expect(second.ok).toBe(false);
    resolveConnect(appBrowser);
    expect(await first).toEqual({ ok: true });
    expect(internals(svc).pages.has('s2')).toBe(false);
  });

  it('attach 提交前重读活页：title 等待期间的新窗口也入桶', async () => {
    const { svc } = harness();
    const main = fakePage('MAIN-LATE');
    const late = fakePage('POP-LATE');
    const live = [main];
    const appBrowser = new FakeAppBrowser(() => live).own(main).own(late);
    const title = vi.fn(() => new Promise<string>((resolve) => {
      (main as unknown as { __resolveTitle?: (title: string) => void }).__resolveTitle = resolve;
    }));
    (main as unknown as { title: unknown }).title = title;
    connectOverCDP.mockResolvedValue(appBrowser);
    const pending = svc.attachCdpApp({ port: 9922, label: 'App', sessionId: 's1' });
    await vi.waitFor(() => expect(title).toHaveBeenCalledTimes(1));

    live.push(late);
    (main as unknown as { __resolveTitle?: (title: string) => void }).__resolveTitle?.('main-title');
    expect(await pending).toEqual({ ok: true });
    const ref = internals(svc).pages.get('s1');
    expect(ref?.page).toBe(main);
    expect([...(ref?.appPages ?? [])]).toEqual([main, late]);
  });

  it('attach 等待期间断线：不得提交死连接或返回 ok', async () => {
    const { svc } = harness();
    const main = fakePage('DEAD');
    const appBrowser = new FakeAppBrowser(() => [main]).own(main);
    let resolveTitle!: (title: string) => void;
    (main as unknown as { title: unknown }).title = () => new Promise<string>((resolve) => {
      resolveTitle = resolve;
    });
    connectOverCDP.mockResolvedValue(appBrowser);
    const pending = svc.attachCdpApp({ port: 9922, label: 'Dead', sessionId: 's1' });
    await vi.waitFor(() => expect(resolveTitle).toBeTypeOf('function'));

    appBrowser.emitDisconnected();
    resolveTitle('dead-title');
    const res = await pending;
    expect(res.ok).toBe(false);
    expect(internals(svc).cdpApps.size).toBe(0);
    expect(internals(svc).pages.has('s1')).toBe(false);
  });

  it('新 attach 期间旧 app 断开：只清旧连接，不取消新 attempt', async () => {
    const { svc } = harness();
    const oldPage = fakePage('OLD-APP');
    const oldBrowser = new FakeAppBrowser(() => [oldPage]).own(oldPage);
    connectOverCDP.mockResolvedValueOnce(oldBrowser);
    expect(await svc.attachCdpApp({ port: 9911, label: 'Old', sessionId: 's1' })).toEqual({ ok: true });

    const newPage = fakePage('NEW-APP');
    const newBrowser = new FakeAppBrowser(() => [newPage]).own(newPage);
    let resolveTitle!: (title: string) => void;
    (newPage as unknown as { title: unknown }).title = () => new Promise<string>((resolve) => {
      resolveTitle = resolve;
    });
    connectOverCDP.mockResolvedValueOnce(newBrowser);
    const pending = svc.attachCdpApp({ port: 9922, label: 'New', sessionId: 's1' });
    await vi.waitFor(() => expect(resolveTitle).toBeTypeOf('function'));
    const epoch = (svc as unknown as { sessionGate: { epochOf: (id: string) => number } }).sessionGate.epochOf('s1');

    oldBrowser.emitDisconnected();
    expect((svc as unknown as { sessionGate: { epochOf: (id: string) => number } }).sessionGate.epochOf('s1')).toBe(epoch);
    resolveTitle('new-title');
    expect(await pending).toEqual({ ok: true });
    expect(internals(svc).pages.get('s1')?.page).toBe(newPage);
    expect(internals(svc).cdpApps.get(9922)).toBeDefined();
  });
});
