/**
 * BrowserService 连接代次与清场单测（S3-WA，spec §5.4 / §7.2 conn.*）。
 *
 * 覆盖：并发冷启动单飞、建连中 stop（迟到连接丢弃）、旧宿主迟到退出身份隔离、
 * disconnected 立即清场（pageId stale + 动作作用域 abort）、execute catch 不再按
 * 错误文案清场、running 热路径零宿主探活、syncHost 关旧连接并重装 exitHook、
 * 断连审批固定文案（不含「用户拒绝」）、app 会话在主连接清场时不受误伤、
 * turnEnded 只 abort 本会话作用域。
 *
 * electron / playwright-core / hostFactory / logger 全部 mock；页面走共享替身
 * （__fixtures__/fakePage.ts）。每条用例注释写「变异点 + 预期红」（契约 203）；
 * 本片没有「到点才返回」的等待类断言（超时全部由 promise 闸门控制），故不引入
 * 假时钟 —— 假时钟会与真实 Promise 微任务混用，反而测不准（契约 203/322）。
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => mkdtempSync(join(tmpdir(), 'cyberslots-browser-conn-')) },
  nativeImage: { createFromBuffer: () => ({ getSize: () => ({ width: 1280, height: 800 }) }) },
}));

vi.mock('playwright-core', () => ({ chromium: { connectOverCDP: vi.fn() } }));

/** 宿主工厂替身：mode 跟随 settings（syncHost 的换代判据），exitHook 可回放。 */
const env = vi.hoisted(() => ({ hosts: [] as Array<Record<string, unknown>> }));
vi.mock('./hostFactory', () => ({
  createBrowserHost: (store: {
    get: () => { browserUse: { mode: string } };
  }) => {
    const host: Record<string, unknown> = {
      mode: store.get().browserUse.mode,
      running: true,
      exitHook: undefined,
      ensure: vi.fn(async () => 9222),
      stop: vi.fn(),
    };
    host.setExitHook = (fn: () => void): void => {
      host.exitHook = fn;
    };
    env.hosts.push(host);
    return host;
  },
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { chromium } from 'playwright-core';

import { BrowserService } from './BrowserService';
import { FakePage, fakeCdpSession } from './__fixtures__/fakePage';

type Send = ReturnType<typeof vi.fn>;
type Mock = ReturnType<typeof vi.fn>;

const connectOverCDP = chromium.connectOverCDP as unknown as Mock;

interface ToolResultWire {
  content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>;
  isError?: boolean;
}

interface PermRequest {
  requestId: string;
}

// ------------------------------------------------------------ fake 层

interface FakeCtx {
  pages: () => FakePage[];
  newPage: () => Promise<FakePage>;
  newCDPSession: (page: FakePage) => unknown;
  on: (ev: string, cb: (page: FakePage) => void) => void;
  off: (ev: string, cb: (page: FakePage) => void) => void;
}

/** 受管连接：page 惰性创建（goto='navigate' 与 Sessions/CdpApp 用例同口径）。 */
function managedCtx(): { ctx: FakeCtx; pages: FakePage[] } {
  const pages: FakePage[] = [];
  const ctx: FakeCtx = {
    pages: () => pages.filter((p) => !p.closed),
    newPage: async () => {
      const p = new FakePage(`P${pages.length + 1}`, { goto: 'navigate' });
      p.ctx = ctx as never;
      pages.push(p);
      return p;
    },
    newCDPSession: (p: FakePage) => fakeCdpSession(p),
    on: () => {},
    off: () => {},
  };
  return { ctx, pages };
}

/** 接管连接：页面由应用提供，context 的 page 监听可回放（app 新开窗口）。 */
function appCtx(pages: FakePage[]): {
  ctx: FakeCtx;
  handlers: Array<(p: FakePage) => void>;
} {
  const handlers: Array<(p: FakePage) => void> = [];
  const ctx: FakeCtx = {
    pages: () => pages.filter((p) => !p.closed),
    newPage: async () => {
      throw new Error('app 连接不提供 newPage');
    },
    newCDPSession: (p: FakePage) => fakeCdpSession(p),
    on: (_ev, cb) => {
      handlers.push(cb);
    },
    off: (_ev, cb) => {
      const i = handlers.indexOf(cb);
      if (i >= 0) handlers.splice(i, 1);
    },
  };
  for (const p of pages) p.ctx = ctx as never;
  return { ctx, handlers };
}

class FakeBrowser {
  connected = true;
  closeCalls = 0;
  readonly handlers = new Map<string, () => void>();
  constructor(private readonly ctx: FakeCtx) {}
  isConnected(): boolean {
    return this.connected;
  }
  contexts(): FakeCtx[] {
    return [this.ctx];
  }
  on(ev: string, cb: () => void): void {
    this.handlers.set(ev, cb);
  }
  /** playwright close：拆 WebSocket（会触发 disconnected 事件）。 */
  async close(): Promise<void> {
    this.closeCalls++;
    this.emitDisconnected();
  }
  /** 模拟对端断开（用户手关 Chrome / 宿主退出）。 */
  emitDisconnected(): void {
    this.connected = false;
    this.handlers.get('disconnected')?.();
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

// ------------------------------------------------------------ 服务装配

interface Setup {
  svc: BrowserService;
  send: Send;
  ctl: { mode: 'managed' | 'everyday'; permission: 'yolo' | 'default' };
}

function setup(
  opts: { mode?: 'managed' | 'everyday'; permission?: 'yolo' | 'default' } = {},
): Setup {
  const ctl = {
    mode: opts.mode ?? 'managed',
    permission: opts.permission ?? 'yolo',
  } as Setup['ctl'];
  const store = {
    get: () => ({
      browserUse: {
        enabled: true,
        mode: ctl.mode,
        warmStart: false,
        navWhitelist: [],
        agentTabs: true,
        devtoolsReadPolicy: 'ask',
      },
      claudeMcpConfig: '',
    }),
  };
  const svc = new BrowserService(store as never);
  const send = vi.fn();
  svc.attach({ send, isDestroyed: () => false } as never);
  svc.bindSessionResolver(
    ((id: string) => ({
      engine: 'kimi',
      permissionMode: ctl.permission,
      root: `/w/${id}`,
    })) as never,
  );
  // MCP loopback 是真实 HTTP 服务 + 落盘物化：本片只测连接生命周期，隔离外部 I/O。
  const mcp = (svc as unknown as {
    mcp: { ensure: () => Promise<void>; close: () => Promise<void> };
  }).mcp;
  mcp.ensure = vi.fn(async () => undefined);
  mcp.close = vi.fn(async () => undefined);
  return { svc, send, ctl };
}

/** 服务内部态（测试探针；只读断言，不构造状态）。 */
function internals(svc: BrowserService): {
  pwBrowser?: FakeBrowser;
  connectedPort: number;
  pages: Map<string, { page?: FakePage; origin?: string }>;
  ledger: {
    idOf: (page: object) => string | undefined;
    staleReason: (id: string) => string | undefined;
  };
  actionScopes: {
    get: (sid: string) => ReadonlySet<{ signal: AbortSignal }> | undefined;
  };
  broker: { pendingCount: number };
  cdpApps: Map<number, unknown>;
  locks: Map<string, Promise<void>>;
} {
  return svc as unknown as ReturnType<typeof internals>;
}

function textOf(result: ToolResultWire): string {
  const c = result.content[0];
  return c && c.type === 'text' ? c.text : '';
}

function requests(send: Send): PermRequest[] {
  return send.mock.calls
    .map((c) => (c[1] as { event?: { type?: string } }).event)
    .filter((e) => e?.type === 'permission.request') as unknown as PermRequest[];
}

async function waitRequests(send: Send, count: number): Promise<void> {
  await vi.waitFor(() => expect(requests(send).length).toBe(count));
}

/** 等到该会话的动作作用域已登记（监听先于动作装好，spec I1）。 */
async function waitScope(
  svc: BrowserService,
  sessionId: string,
): Promise<{ signal: AbortSignal }> {
  await vi.waitFor(() =>
    expect(internals(svc).actionScopes.get(sessionId)?.size).toBe(1),
  );
  return [...internals(svc).actionScopes.get(sessionId)!][0]!;
}

beforeEach(() => {
  env.hosts.length = 0;
  connectOverCDP.mockReset();
  connectOverCDP.mockImplementation(
    async () => new FakeBrowser(managedCtx().ctx),
  );
});

// ------------------------------------------------------------ 建连代次

describe('连接代次（spec §5.4 ensure/ensurePw）', () => {
  it('conn.ensure-concurrent：并发冷启动共享一次建连，两个调用都收敛到 running', async () => {
    // 变异点：删掉 ensurePromise 单飞（或恢复旧 status==='starting' 等待分支）→
    // connectOverCDP 被调 2 次 / 第二个调用拿到 starting → 红。
    const { svc } = setup();
    const gate = deferred<FakeBrowser>();
    connectOverCDP.mockImplementation(() => gate.promise);

    const a = svc.ensure();
    const b = svc.ensure();
    gate.resolve(new FakeBrowser(managedCtx().ctx));
    const [sa, sb] = await Promise.all([a, b]);

    expect(connectOverCDP).toHaveBeenCalledTimes(1);
    expect(sa.status).toBe('running');
    expect(sb.status).toBe('running');
    expect(internals(svc).pwBrowser?.isConnected()).toBe(true);
    await svc.stop();
  });

  it('conn.stop-in-flight：建连中 stop → 迟到连接被关闭、状态 off、不复活', async () => {
    // 变异点：ensurePw 不复读 epoch/宿主身份（spec §5.0 纪律 1）→ 迟到连接被赋成
    // 当前连接、status 回 running → 三条断言红。
    const { svc } = setup();
    const gate = deferred<FakeBrowser>();
    connectOverCDP.mockImplementation(() => gate.promise);

    const pending = svc.ensure();
    await vi.waitFor(() => expect(connectOverCDP).toHaveBeenCalledTimes(1));
    await svc.stop();

    const late = new FakeBrowser(managedCtx().ctx);
    gate.resolve(late);
    await pending;

    expect(late.closeCalls).toBe(1); // 迟到连接被丢弃并关闭
    expect(svc.getState().status).toBe('off');
    expect(internals(svc).pwBrowser).toBeUndefined();
  });

  it('conn.stop-before-first-await：ensure();stop() 紧接执行时旧调用不得在 stop 后领取新 epoch/复活 running，stop 后全新 ensure 仍可启动', async () => {
    // 变异点：ensure 在首个 await 之后才取代次（旧实现）→ stop 的 connEpoch++ 被
    // 旧调用随后的 ++connEpoch 覆盖，迟到建连被当成当前代 → connectOverCDP 被调用
    // 且 status 回 running；三条断言同时红。
    const { svc } = setup();
    const gate = deferred<FakeBrowser>();
    connectOverCDP.mockImplementation(() => gate.promise);

    const pending = svc.ensure();
    await svc.stop();

    const late = new FakeBrowser(managedCtx().ctx);
    gate.resolve(late);
    await pending;

    expect(connectOverCDP).not.toHaveBeenCalled(); // 旧调用已作废，不得再建连
    expect(svc.getState().status).toBe('off');
    expect(internals(svc).pwBrowser).toBeUndefined();
    expect(late.closeCalls).toBe(0); // 从未被使用/赋值

    // stop 后全新 ensure：新生命周期照常建连并 running。
    const fresh = new FakeBrowser(managedCtx().ctx);
    connectOverCDP.mockResolvedValue(fresh);
    await svc.ensure();
    expect(svc.getState().status).toBe('running');
    expect(internals(svc).pwBrowser).toBe(fresh);
    expect(connectOverCDP).toHaveBeenCalledTimes(1);
    await svc.stop();
  });

  it('conn.stop-then-ensure：stop 后立即 ensure 必须新建 attempt，不复用已作废的旧 promise', async () => {
    // 变异点：ensurePromise 不绑定 epoch（旧实现）→ stop 后 ensure 返回旧 promise，
    // 第二次 connectOverCDP 不发起；本用例「调用次数 2 / 新连接 running」两处红。
    const { svc } = setup();
    const firstGate = deferred<FakeBrowser>();
    connectOverCDP.mockImplementationOnce(() => firstGate.promise);
    const first = svc.ensure();
    await vi.waitFor(() => expect(connectOverCDP).toHaveBeenCalledTimes(1));
    await svc.stop();

    const secondGate = deferred<FakeBrowser>();
    connectOverCDP.mockImplementationOnce(() => secondGate.promise);
    const second = svc.ensure();
    await vi.waitFor(() => expect(connectOverCDP).toHaveBeenCalledTimes(2));
    const fresh = new FakeBrowser(managedCtx().ctx);
    secondGate.resolve(fresh);
    await second;
    expect(svc.getState().status).toBe('running');
    expect(internals(svc).pwBrowser).toBe(fresh);

    firstGate.resolve(new FakeBrowser(managedCtx().ctx));
    await first;
    await svc.stop();
  });

  it('conn.syncHost-singleflight：并发换宿主只 stop/重建一次', async () => {
    const { svc, ctl } = setup();
    await svc.ensure();
    const oldHost = env.hosts[0] as { stop: Mock };
    ctl.mode = 'everyday';

    await Promise.all([svc.ensure(), svc.ensure()]);
    expect(env.hosts).toHaveLength(2);
    expect(oldHost.stop).toHaveBeenCalledTimes(1);
    expect(svc.getState().status).toBe('running');
    await svc.stop();
  });

  it('conn.old-host-exit：旧宿主迟到退出不影响新宿主的新连接', async () => {
    // 变异点：exitHook 不绑定宿主身份（或 onChromeGone 不校验 sourceHost）→
    // 旧钩子触发 teardown，把新连接清成 off → 红。
    const { svc, ctl } = setup();
    await svc.ensure();
    const oldHost = env.hosts[0] as { exitHook?: () => void };
    const oldHook = oldHost.exitHook;
    expect(oldHook).toBeTypeOf('function');

    ctl.mode = 'everyday'; // 切模式 = 宿主换代
    await svc.ensure();
    expect(env.hosts).toHaveLength(2);
    const current = internals(svc).pwBrowser;
    expect(current).toBeDefined();

    oldHook!(); // 旧代宿主的迟到退出
    await Promise.resolve();
    expect(svc.getState().status).toBe('running');
    expect(internals(svc).pwBrowser).toBe(current);
    await svc.stop();
  });

  it('conn.syncHost-close-old：换宿主关闭旧连接、停旧宿主并给新宿主重装 exitHook', async () => {
    // 变异点：syncHost 只换 host 不关旧 pwBrowser / 不重装 exitHook（现状漏装）→
    // closeCalls=0 或新宿主 exitHook=undefined → 红。
    const { svc, ctl } = setup();
    await svc.ensure();
    const oldBrowser = internals(svc).pwBrowser!;
    const oldHost = env.hosts[0] as { stop: Mock; exitHook?: () => void };

    ctl.mode = 'everyday';
    await svc.ensure();

    expect(oldBrowser.closeCalls).toBe(1);
    expect(oldHost.stop).toHaveBeenCalledTimes(1);
    expect(env.hosts).toHaveLength(2);
    expect((env.hosts[1] as { exitHook?: () => void }).exitHook).toBeTypeOf(
      'function',
    );
    expect(internals(svc).pwBrowser).not.toBe(oldBrowser);
    await svc.stop();
  });
});

// ------------------------------------------------------------ 断连清场

describe('断连清场（spec §5.4 teardownMain / 全出口）', () => {
  it('conn.disconnect-immediate：disconnected 立即 off + pageId stale + 动作作用域 abort', async () => {
    // 变异点：不装 disconnected 监听（只靠 execute 的 isConnected 轮询）→ status 仍
    // running；或清场落在异步段落（await 之后）→ 同步断言红。
    const { svc } = setup();
    const { ctx, pages } = managedCtx();
    const browser = new FakeBrowser(ctx);
    connectOverCDP.mockResolvedValue(browser);
    await svc.ensure();
    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
    const pageId = internals(svc).ledger.idOf(pages[0]!)!;
    expect(pageId).toBeTruthy();

    let release!: () => void;
    (svc as unknown as { clickByUid: Mock }).clickByUid = vi.fn(
      () =>
        new Promise<string | undefined>((res) => {
          release = () => res(undefined);
        }),
    );
    const pending = svc.execute('s1', 'click', { uid: 1 });
    const scope = await waitScope(svc, 's1');

    browser.emitDisconnected();

    // 同步段落：钩子返回时面板已是 off、桶已清、pageId 已失效、作用域已 abort。
    expect(svc.getState().status).toBe('off');
    expect(internals(svc).pwBrowser).toBeUndefined();
    expect(internals(svc).ledger.staleReason(pageId)).toBeDefined();
    expect(internals(svc).pages.has('s1')).toBe(false);
    expect(scope.signal.aborted).toBe(true);

    release();
    await pending;
  });

  it('conn.execute-catch-no-clobber：旧 attempt 的 closed 错误不再清新连接/新桶', async () => {
    // 变异点：恢复 execute catch 的 /closed|disconnected|crash/i 正则清场 → 新连接
    // 仍活时 ref 被 resetRef（page/uid 清空）→ 后两条断言红。
    const { svc } = setup();
    const { ctx, pages } = managedCtx();
    connectOverCDP.mockResolvedValue(new FakeBrowser(ctx));
    await svc.ensure();
    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
    const pageId = internals(svc).ledger.idOf(pages[0]!)!;
    const browserBefore = internals(svc).pwBrowser;

    (svc as unknown as { run: Mock }).run = vi.fn(async () => {
      throw new Error('Target closed');
    });
    const r = await svc.execute('s1', 'snapshot', {});

    expect(r.isError).toBe(true);
    expect(internals(svc).pwBrowser).toBe(browserBefore);
    expect(internals(svc).pages.get('s1')?.page).toBe(pages[0]);
    expect(internals(svc).ledger.idOf(pages[0]!)).toBe(pageId);
    await svc.stop();
  });

  it('conn.no-host-probe-hotpath：running 时热路径不调 host.ensure（零 RTT）', async () => {
    // 变异点：running 早退改成 await host.ensure() 探活 → captureNow 触发一次探活，
    // ensure 调用数 1 → 红。
    const { svc } = setup();
    connectOverCDP.mockResolvedValue(new FakeBrowser(managedCtx().ctx));
    await svc.ensure();
    const hostEnsure = (env.hosts[0] as { ensure: Mock }).ensure;
    hostEnsure.mockClear();

    await svc.captureNow('s1');

    expect(hostEnsure).not.toHaveBeenCalled();
    await svc.stop();
  });

  it('conn.disconnect-approval-text：断连结算的审批结果不含「用户拒绝」', async () => {
    // 变异点：deniedByApproval 不判连接活性（沿用固定「用户拒绝或审批超时」）→
    // 回执含「用户拒绝」→ 红；审批卡还必须被 rejectSession 收尾（不悬置）。
    const { svc, send } = setup({ permission: 'default' });
    connectOverCDP.mockResolvedValue(new FakeBrowser(managedCtx().ctx));
    await svc.ensure();

    const pending = svc.execute('s1', 'click', { uid: 1 });
    await waitRequests(send, 1);
    internals(svc).pwBrowser!.emitDisconnected();

    const r = await pending;
    const text = textOf(r);
    expect(r.isError).toBe(true);
    expect(text).toContain('浏览器连接已断开，审批未作答');
    expect(text).not.toContain('用户拒绝');
    expect(internals(svc).broker.pendingCount).toBe(0);
  });

  it('conn.app-survives-main-teardown：主连接清场不动 app 桶/CDP 连接/挂起审批', async () => {
    // 变异点：teardown 用 rejectAll/acting.clear 或按全局页数清场 → app 桶被删、
    // app 连接被关、审批被拒 → 三条断言红（spec I9 / Δ6）。
    const { svc, send } = setup({ permission: 'default' });
    const mainBrowser = new FakeBrowser(managedCtx().ctx);
    const appPage = new FakePage('APP', {
      url: 'file:///app/index.html',
      goto: 'navigate',
    });
    const { ctx: aCtx } = appCtx([appPage]);
    const appBrowser = new FakeBrowser(aCtx);
    connectOverCDP.mockImplementation(async (url: string) =>
      url.includes(':9333') ? appBrowser : mainBrowser,
    );
    await svc.ensure();
    expect(
      await svc.attachCdpApp({
        port: 9333,
        label: 'App',
        sessionId: 's1',
      }),
    ).toEqual({ ok: true });

    const pending = svc.execute('s1', 'click', { uid: 1 });
    await waitRequests(send, 1);

    mainBrowser.emitDisconnected();
    await Promise.resolve();

    expect(svc.getState().status).toBe('off');
    expect(internals(svc).pages.get('s1')?.origin).toBe('app');
    expect(internals(svc).pages.get('s1')?.page).toBe(appPage);
    expect(internals(svc).cdpApps.size).toBe(1);
    expect(appBrowser.closeCalls).toBe(0);
    expect(internals(svc).broker.pendingCount).toBe(1); // app 审批未被误结算

    svc.answerPermission(requests(send)[0]!.requestId, 'reject');
    await pending;
  });
});

// ------------------------------------------------------------ 会话级 abort

describe('动作作用域 abort（spec Δ7）', () => {
  it('conn.turn-ended-aborts-scope：turnEnded 只 abort 本会话作用域', async () => {
    // 变异点：turnEnded 不调 abortActionScopes → 本会话 signal 仍活、动作必须等
    // 自身结束；或全局 abort 把所有会话一起收口 → 第二会话断言红。
    const { svc } = setup();
    connectOverCDP.mockResolvedValue(new FakeBrowser(managedCtx().ctx));
    await svc.ensure();
    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
    await svc.execute('s2', 'navigate_page', { url: 'https://b.example/' });

    const releases = new Map<number, () => void>();
    (svc as unknown as { clickByUid: Mock }).clickByUid = vi.fn(
      (_ref: unknown, _page: unknown, uid: number) =>
        new Promise<string | undefined>((res) => {
          releases.set(uid, () => res(undefined));
        }),
    );
    const p1 = svc.execute('s1', 'click', { uid: 1 });
    const p2 = svc.execute('s2', 'click', { uid: 2 });
    const s1Scope = await waitScope(svc, 's1');
    const s2Scope = await waitScope(svc, 's2');

    svc.turnEnded('s1');

    expect(s1Scope.signal.aborted).toBe(true);
    expect(s2Scope.signal.aborted).toBe(false);

    // 动作体本身卡在 clickByUid（未 release）：turnEnded 的 abort 竞速必须让 p1
    // 立即返回错误并释放会话锁，而不是等动作自然结束。
    const r1 = await p1;
    expect(r1.isError).toBe(true);
    expect(textOf(r1)).toContain('动作已被中断');
    await vi.waitFor(() => expect(internals(svc).locks.has('s1')).toBe(false));

    releases.get(1)!();
    releases.get(2)!();
    await p2;
    await svc.stop();
  });
});
