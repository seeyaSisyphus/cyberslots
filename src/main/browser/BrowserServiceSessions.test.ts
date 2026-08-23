/**
 * BrowserService 多会话隔离单测：每会话独立标签页（PageRef 分桶）、uid 注册表
 * 与快照底稿按会话隔离、focusSessionId 焦点、标签页关闭事件清桶、会话串行锁
 * （同会话排队/跨会话并发/审批等待不持锁）、releaseSession 资源清理、stop 清场。
 * electron / playwright-core / BrowserHost / logger 全部 mock，page 层用 fake
 * （goto/url/title/screenshot/evaluate/waitForNavigation/CDP send 罐装数据）。
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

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

import { BrowserService } from './BrowserService';
import type { GrantMemory } from './policy';

type Send = ReturnType<typeof vi.fn>;

interface ToolResultWire {
  content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>;
  isError?: boolean;
}

interface PermRequest {
  requestId: string;
}

/** 服务内部态（测试探针：桶表/锁表/授权记忆）。 */
function internals(svc: BrowserService): {
  pages: Map<string, { page: unknown; uidRegistry: { size: number } }>;
  locks: Map<string, Promise<void>>;
  grants: GrantMemory;
} {
  return svc as unknown as ReturnType<typeof internals>;
}

// ------------------------------------------------------------ fake page 层

/** 罐装 AX/DOM/FrameTree：每个 fake page 一个 tag（loaderId=L-<tag>、按钮名 <tag>-btn），
 *  两页产生的 uid 键天然不同，便于断言分桶互不串扰。 */
class FakePage {
  currentUrl = 'about:blank';
  closed = false;
  readonly gotoCalls: string[] = [];
  closeCalls = 0;
  /** 归属连接的上下文（实现的 snapshot/uid 回指经 page.context() 取 newCDPSession）。 */
  ctx: { newCDPSession: (page: FakePage) => { send: Send; detach: Send } } | undefined;
  private readonly handlers = new Map<string, () => void>();

  constructor(readonly tag: string) {}

  isClosed(): boolean {
    return this.closed;
  }
  /** page.context()：归属 playwright 连接的 context。 */
  context(): { newCDPSession: (page: FakePage) => { send: Send; detach: Send } } {
    return this.ctx!;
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
  async screenshot(): Promise<Buffer> {
    return Buffer.from('jpeg-bytes');
  }
  async evaluate(): Promise<unknown> {
    return undefined;
  }
  /** 永不导航：waitAfterAction 的 100ms 监听窗口自然超时放行。 */
  waitForNavigation(): Promise<never> {
    return new Promise(() => {});
  }
  readonly mouse = { wheel: async (): Promise<void> => {} };
  async click(): Promise<void> {}
  async fill(): Promise<void> {}
  async $eval(): Promise<null> {
    return null;
  }
  async close(): Promise<void> {
    this.closeCalls++;
    this.emitClose();
  }
  /** 模拟用户手关标签页/渲染进程崩溃。 */
  emitClose(): void {
    this.closed = true;
    this.handlers.get('close')?.();
  }
}

function fakeCdp(page: FakePage): { send: Send; detach: Send } {
  return {
    send: vi.fn(async (method: string) => {
      switch (method) {
        case 'Accessibility.getFullAXTree':
          return {
            nodes: [
              {
                nodeId: '1',
                role: { value: 'RootWebArea' },
                name: { value: '' },
                childIds: ['2'],
                backendDOMNodeId: 10,
              },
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
        case 'Page.captureScreenshot':
          // captureJpeg 离屏兜底通道（fromSurface:false）。
          return { data: Buffer.from('cdp-jpeg-bytes').toString('base64') };
        case 'DOM.resolveNode':
          return { object: { objectId: `obj-${page.tag}` } };
        default:
          return {};
      }
    }),
    detach: vi.fn(async () => {}),
  };
}

interface Harness {
  svc: BrowserService;
  send: Send;
  pages: FakePage[];
  newPage: Send;
}

/** yolo 免审批直通（需要审批的用例自行 bindSessionResolver 覆盖为 default）。 */
function harness(): Harness {
  const store = { get: () => ({ browserUse: { enabled: true, mode: 'managed', warmStart: true, navWhitelist: [], agentTabs: true, devtoolsReadPolicy: 'ask' }, claudeMcpConfig: '' }) };
  const svc = new BrowserService(store as never);
  (svc as unknown as { status: string }).status = 'running';
  const pages: FakePage[] = [];
  const newPage = vi.fn(async () => {
    const p = new FakePage(`P${pages.length + 1}`);
    p.ctx = ctx;
    pages.push(p);
    return p;
  });
  const ctx = {
    pages: () => pages.filter((p) => !p.closed),
    newPage,
    newCDPSession: (page: FakePage) => fakeCdp(page),
  };
  (svc as unknown as { pwBrowser: unknown }).pwBrowser = {
    isConnected: () => true,
    contexts: () => [ctx],
    close: async () => {},
  };
  const send = vi.fn();
  svc.attach({ send, isDestroyed: () => false } as never);
  svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
  return { svc, send, pages, newPage };
}

function requests(send: Send): PermRequest[] {
  return send.mock.calls
    .map((c) => (c[1] as { event?: { type?: string } }).event)
    .filter((e) => e?.type === 'permission.request') as unknown as PermRequest[];
}

async function waitRequests(send: Send, count: number): Promise<void> {
  await vi.waitFor(() => expect(requests(send).length).toBe(count));
}

function textOf(result: ToolResultWire): string {
  const c = result.content[0];
  return c && c.type === 'text' ? c.text : '';
}

// ------------------------------------------------------------ 每会话独立标签页 + 分桶

describe('每会话独立标签页（PageRef 分桶）', () => {
  it('两个会话各自开独立标签页，A navigate 不拽走 B 的页面', async () => {
    const { svc, pages, newPage } = harness();
    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/1' });
    await svc.execute('s2', 'navigate_page', { url: 'https://b.example/2' });
    expect(newPage).toHaveBeenCalledTimes(2);
    const [p1, p2] = pages as [FakePage, FakePage];
    expect(p1.gotoCalls).toEqual(['https://a.example/1']);
    expect(p2.gotoCalls).toEqual(['https://b.example/2']);

    // A 再导航：只动自己的标签页，B 的页面与导航历史不变
    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/3' });
    expect(p1.gotoCalls).toEqual(['https://a.example/1', 'https://a.example/3']);
    expect(p2.gotoCalls).toEqual(['https://b.example/2']);
    expect(p2.closed).toBe(false);
  });

  it('uid 注册表按会话隔离：B 用 A 的 uid 直接报错，A 活动不影响 B 的 uid', async () => {
    const { svc } = harness();
    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
    const snap1 = textOf(await svc.execute('s1', 'snapshot', {}));
    const uidA = Number(/uid=(\d+) button "P1-btn"/.exec(snap1)?.[1]);
    expect(uidA).toBeGreaterThan(0);

    // B 未 snapshot 就套用 A 的 uid → 桶隔离：按失效引导报错
    const cross = await svc.execute('s2', 'click', { uid: uidA });
    expect(cross.isError).toBe(true);
    expect(textOf(cross)).toContain('重新调用 snapshot');

    // B 自己 snapshot 拿到自己桶里的 uid
    const snap2 = textOf(await svc.execute('s2', 'snapshot', {}));
    const uidB = Number(/uid=(\d+) button "P2-btn"/.exec(snap2)?.[1]);
    expect(uidB).toBeGreaterThan(0);

    // A 再活动（导航 + 快照）→ 只动 A 的桶；B 的 uid 依旧可点
    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/again' });
    await svc.execute('s1', 'snapshot', {});
    expect((await svc.execute('s2', 'click', { uid: uidB })).isError).toBeUndefined();
    // A 的 uid 经同桶重快照后仍可解析（loaderId 罐装不变 → prune 保留）
    expect((await svc.execute('s1', 'click', { uid: uidA })).isError).toBeUndefined();
  });

  it('find 读各会话自己的最近快照底稿', async () => {
    const { svc } = harness();
    await svc.execute('s1', 'snapshot', {});
    await svc.execute('s2', 'snapshot', {});
    expect(textOf(await svc.execute('s1', 'find', { query: 'P1-btn' }))).toContain('P1-btn');
    // B 的底稿里没有 A 的按钮文本
    expect(textOf(await svc.execute('s2', 'find', { query: 'P1-btn' }))).toContain('无匹配行');
  });

  it('getState 页面信息取最近一次活动会话的桶（focusSessionId）', async () => {
    const { svc } = harness();
    expect(svc.getState().focusSessionId).toBeUndefined();
    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
    let st = svc.getState();
    expect(st.focusSessionId).toBe('s1');
    expect(st.pageUrl).toBe('https://a.example/');
    expect(st.pageTitle).toBe('P1-title');

    await svc.execute('s2', 'navigate_page', { url: 'https://b.example/' });
    st = svc.getState();
    expect(st.focusSessionId).toBe('s2');
    expect(st.pageUrl).toBe('https://b.example/');
  });

  it('标签页被关/崩溃：只清该会话桶（uid 失效、页面信息清空），其他会话不受影响', async () => {
    const { svc, pages, newPage } = harness();
    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
    const snap1 = textOf(await svc.execute('s1', 'snapshot', {}));
    const uidA = Number(/uid=(\d+) button "P1-btn"/.exec(snap1)?.[1]);
    await svc.execute('s2', 'navigate_page', { url: 'https://b.example/' });

    pages[0]!.emitClose();
    expect(internals(svc).pages.get('s1')?.page).toBeUndefined();
    expect(internals(svc).pages.get('s2')?.page).toBe(pages[1]);

    // A 的旧 uid 已失效；调用惰性重建新标签页后按引导报错
    const r = await svc.execute('s1', 'click', { uid: uidA });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('重新调用 snapshot');
    expect(newPage).toHaveBeenCalledTimes(3);
    // B 的桶完好
    expect(internals(svc).pages.get('s2')?.page).toBe(pages[1]);
    expect(pages[1]!.closed).toBe(false);
  });
});

// ------------------------------------------------------------ 会话串行锁

interface LockHarness extends Harness {
  order: string[];
  gates: Array<() => void>;
}

/** run 打桩为手动闸门：start 即记录，gates[i]() 收尾 —— 精确观测执行段交错。 */
function lockHarness(): LockHarness {
  const h = harness();
  const order: string[] = [];
  const gates: Array<() => void> = [];
  (h.svc as unknown as { run: unknown }).run = vi.fn(
    (sessionId: string, def: { name: string }) =>
      new Promise((resolve) => {
        order.push(`start:${sessionId}:${def.name}`);
        gates.push(() => {
          order.push(`end:${sessionId}:${def.name}`);
          resolve({ content: [{ type: 'text', text: 'ok' }] });
        });
      }),
  );
  return { ...h, order, gates };
}

describe('会话串行锁（执行段持锁，审批等待不持锁）', () => {
  it('同会话执行段整串排队：第二个调用等第一个收尾才进', async () => {
    const { svc, order, gates } = lockHarness();
    const p1 = svc.execute('s1', 'snapshot', {});
    const p2 = svc.execute('s1', 'snapshot', {});
    await vi.waitFor(() => expect(order).toEqual(['start:s1:snapshot']));
    gates[0]!();
    await vi.waitFor(() =>
      expect(order).toEqual(['start:s1:snapshot', 'end:s1:snapshot', 'start:s1:snapshot']),
    );
    gates[1]!();
    await p1;
    await p2;
    expect(order).toEqual(['start:s1:snapshot', 'end:s1:snapshot', 'start:s1:snapshot', 'end:s1:snapshot']);
    // 链尾自愈：无排队会话不留锁残留
    await vi.waitFor(() => expect(internals(svc).locks.size).toBe(0));
  });

  it('跨会话并发放行：两会话执行段互不等待', async () => {
    const { svc, order, gates } = lockHarness();
    const p1 = svc.execute('s1', 'snapshot', {});
    const p2 = svc.execute('s2', 'snapshot', {});
    await vi.waitFor(() => expect(order.length).toBe(2));
    expect(order).toContain('start:s1:snapshot');
    expect(order).toContain('start:s2:snapshot');
    gates.forEach((g) => g());
    await p1;
    await p2;
  });

  it('审批等待不持锁：同会话读调用不被等审批的写调用饿死，写批后仍排队执行', async () => {
    const { svc, send, order, gates } = lockHarness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'default' })) as never);
    const p1 = svc.execute('s1', 'click', { uid: 1 }); // write → 挂起等审批
    await waitRequests(send, 1);

    // 写调用还在等审批，同会话 read 直接进执行段（不被饿死）
    const p2 = svc.execute('s1', 'snapshot', {});
    await vi.waitFor(() => expect(order).toEqual(['start:s1:snapshot']));
    gates[0]!();
    await p2;

    // 批准写调用 → 进执行段收尾
    svc.answerPermission(requests(send)[0]!.requestId, 'allow');
    await vi.waitFor(() => expect(order).toContain('start:s1:click'));
    gates[1]!();
    expect((await p1).isError).toBeUndefined();
  });
});

// ------------------------------------------------------------ releaseSession / stop

describe('releaseSession 会话回收', () => {
  it('关标签页 + 清桶 + 按前缀清授权记忆 + 焦点让位，其他会话不受影响', async () => {
    const { svc, pages } = harness();
    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
    await svc.execute('s2', 'navigate_page', { url: 'https://b.example/' });
    internals(svc).grants.add('s1|tool:click');
    internals(svc).grants.add('s2|tool:click');
    // 焦点先移到 s1
    await svc.execute('s1', 'snapshot', {});
    expect(svc.getState().focusSessionId).toBe('s1');

    await svc.releaseSession('s1');

    expect(pages[0]!.closed).toBe(true); // 标签页被关
    expect(internals(svc).pages.has('s1')).toBe(false); // 桶清掉
    expect(internals(svc).pages.has('s2')).toBe(true);
    expect(internals(svc).grants.has('s1|tool:click')).toBe(false); // 记忆按前缀清
    expect(internals(svc).grants.has('s2|tool:click')).toBe(true);
    expect(svc.getState().focusSessionId).toBeUndefined(); // 焦点让位
    expect(svc.getState().pageUrl).toBeUndefined();
    // B 的页面与桶完好，照常工作
    expect(pages[1]!.closed).toBe(false);
    expect((await svc.execute('s2', 'snapshot', {})).isError).toBeUndefined();
  });

  it('挂起审批按拒绝收尾；串行锁在途段收尾后清残留', async () => {
    const { svc, send, order, gates } = lockHarness();
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'default' })) as never);
    const p1 = svc.execute('s1', 'click', { uid: 1 }); // 挂起等审批
    await waitRequests(send, 1);
    const p2 = svc.execute('s1', 'snapshot', {}); // 读调用直接进执行段（审批不持锁）
    await vi.waitFor(() => expect(order).toEqual(['start:s1:snapshot']));

    let released = false;
    const rel = svc.releaseSession('s1').then(() => {
      released = true;
    });
    expect((await p1).isError).toBe(true); // 挂起审批被按拒绝收尾
    // 在途执行段未收尾前 releaseSession 不返回
    await new Promise((r) => setTimeout(r, 20));
    expect(released).toBe(false);
    gates[0]!();
    await rel;
    expect(released).toBe(true);
    expect(internals(svc).locks.has('s1')).toBe(false); // 锁残留清掉
    await p2;
  });

  it('幂等：重复 release 不抛错；空 sessionId 直接返回', async () => {
    const { svc } = harness();
    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
    await svc.releaseSession('s1');
    await expect(svc.releaseSession('s1')).resolves.toBeUndefined();
    await expect(svc.releaseSession('')).resolves.toBeUndefined();
  });
});

describe('stop 全部清理', () => {
  it('全部会话桶/焦点/锁/授权记忆清场', async () => {
    const { svc } = harness();
    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
    await svc.execute('s2', 'navigate_page', { url: 'https://b.example/' });
    internals(svc).grants.add('s1|tool:click');
    expect(internals(svc).pages.size).toBe(2);

    await svc.stop();
    expect(internals(svc).pages.size).toBe(0);
    expect(internals(svc).locks.size).toBe(0);
    expect(internals(svc).grants.size).toBe(0);
    expect(svc.getState().focusSessionId).toBeUndefined();
    expect(svc.getState().status).toBe('off');
  });
});

describe('take_screenshot 离屏兜底（窗口最小化主路径挂起，2026-08-13 线上实测）', () => {
  it('主路径超时 → fromSurface:false CDP 兜底成功；其后离屏优先不再白等 8s', async () => {
    const { svc, pages } = harness();
    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
    const p = pages[0]!;
    let shotCalls = 0;
    p.screenshot = async (): Promise<Buffer> => {
      shotCalls++;
      throw new Error('page.screenshot: Timeout 8000ms exceeded.');
    };
    const res = await svc.execute('s1', 'take_screenshot', {});
    const c = res.content[0];
    expect(c && c.type === 'image' ? c.mimeType : '').toBe('image/jpeg');
    expect(shotCalls).toBe(1);

    const res2 = await svc.execute('s1', 'take_screenshot', {});
    expect(res2.content[0]?.type).toBe('image');
    expect(shotCalls).toBe(1); // 离屏优先：主路径未再被白调
  });

  it('主路径与离屏兜底都失败 → 原始错误如实上报', async () => {
    const { svc, pages } = harness();
    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
    const p = pages[0]!;
    p.screenshot = async (): Promise<Buffer> => {
      throw new Error('page.screenshot: Timeout 8000ms exceeded.');
    };
    p.ctx = {
      newCDPSession: () => ({
        send: vi.fn(async () => {
          throw new Error('cdp gone');
        }),
        detach: vi.fn(async () => {}),
      }),
    };
    const res = await svc.execute('s1', 'take_screenshot', {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('Timeout 8000ms');
  });
});
