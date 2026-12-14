/**
 * BrowserService 多会话隔离单测：每会话独立标签页（PageRef 分桶）、uid 注册表
 * 与快照底稿按会话隔离、focusSessionId 焦点、标签页关闭事件清桶、会话串行锁
 * （同会话排队/跨会话并发/审批等待不持锁）、releaseSession 资源清理、stop 清场。
 * electron / playwright-core / BrowserHost / logger 全部 mock，page 层用共享替身
 * （__fixtures__/fakePage.ts：goto/url/title/screenshot/evaluate/waitForNavigation + CDP 罐装数据）。
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => mkdtempSync(join(tmpdir(), 'cyberslots-browser-test-')) },
  nativeImage: { createFromBuffer: () => ({ getSize: () => ({ width: 1280, height: 800 }) }) },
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
// 共享 Page 替身 + CDP 罐装（契约 204）：原手抄 FakePage/fakeCdp 已收敛到 __fixtures__/fakePage.ts。
import { FakePage, fakeCdpSession } from './__fixtures__/fakePage';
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

// ------------------------------------------------------------ fake page 层（共享替身）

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
    // goto='navigate'：原手抄件语义（goto 同步更新 currentUrl，getState/list_pages 依赖它）。
    const p = new FakePage(`P${pages.length + 1}`, { goto: 'navigate' });
    p.ctx = ctx;
    pages.push(p);
    return p;
  });
  const ctx = {
    pages: () => pages.filter((p) => !p.closed),
    newPage,
    newCDPSession: (page: FakePage) => {
      const cdp = fakeCdpSession(page);
      const origSend = cdp.send.bind(cdp);
      cdp.send = async (method: string, params?: unknown) => {
        if (method === 'Runtime.callFunctionOn') {
          const decl = String((params as { functionDeclaration?: string } | undefined)?.functionDeclaration ?? '');
          if (decl.includes('cs-uid-fp')) return origSend(method, params);
          return { result: { value: { ok: true, mode: 'mouse', x: 10, y: 10 } } };
        }
        return origSend(method, params);
      };
      return cdp;
    },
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

    // A 再活动（导航清缓存 + 重快照）→ 只动 A 的桶；B 的 uid 依旧可点
    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/again' });
    // B-02/B-07：显式导航清本桶旧 uid，防跨文档误点复用 backendNodeId；不影响 B 桶
    expect((await svc.execute('s2', 'click', { uid: uidB })).isError).toBeUndefined();
    expect((await svc.execute('s1', 'click', { uid: uidA })).isError).toBe(true);

    const snap1After = textOf(await svc.execute('s1', 'snapshot', {}));
    const uidA2 = Number(/uid=(\d+) button "P1-btn"/.exec(snap1After)?.[1]);
    expect(uidA2).toBeGreaterThan(uidA);
    // 同文档重快照后（未导航），prune 保留 uidA2 依旧可解析
    await svc.execute('s1', 'snapshot', {});
    expect((await svc.execute('s1', 'click', { uid: uidA2 })).isError).toBeUndefined();

    // Minor #3: 同文档 #hash 导航保留既有 uidA2 仍可点（loaderId 未变且仅 hash 变化）
    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/again#section-2' });
    expect((await svc.execute('s1', 'click', { uid: uidA2 })).isError).toBeUndefined();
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

  it('pageClosed + reject 后 snapshot/list_pages 只消费本次执行事实', async () => {
    // 变异点：恢复会话级 lastOutcome → 新页 snapshot 被前次 pageClosed 改写成结果未知。
    const { svc, pages, newPage } = harness();
    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
    const oldPage = pages[0]!;
    oldPage.click = async () => {
      oldPage.emitClose();
      throw new Error('Target closed');
    };
    const failed = await svc.execute('s1', 'click', { selector: '#gone' });
    expect(failed.isError).toBe(true);
    expect(textOf(failed)).toContain('结果未知');

    const snapshot = await svc.execute('s1', 'snapshot', {});
    expect(snapshot.isError).toBeUndefined();
    expect(textOf(snapshot)).toContain('P2-btn');
    expect(textOf(snapshot)).not.toContain('结果未知');
    const listed = JSON.parse(textOf(await svc.execute('s1', 'list_pages', {}))) as Array<{ url: string }>;
    expect(listed).toHaveLength(1);
    expect(listed[0]?.url).toBe('about:blank');
    expect(newPage).toHaveBeenCalledTimes(2);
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

  it('pageid.release-owned-popups：click 开 popup 后 releaseSession 关 opener+popup（managed）', async () => {
    // 变异点：releaseSession 只关 ref.page（popup）→ opener 漏关、成为无人认领页；
    // 本用例 opener.closed 断言红。
    const { svc, pages } = harness();
    // managed 桶：popup 认领按 host.mode 判 ownsPage（mock 宿主未带 mode，显式补齐）。
    (svc as unknown as { host: { mode: string } }).host.mode = 'managed';
    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
    const opener = pages[0]!;
    const popup = new FakePage('POP', { goto: 'navigate', url: 'https://popup.example/' });
    pages.push(popup);
    opener.click = async () => {
      opener.emitPopup(popup);
    };

    const clicked = await svc.execute('s1', 'click', { selector: '#open' });
    expect(clicked.isError).toBeUndefined();
    expect(internals(svc).pages.get('s1')?.page).toBe(popup);

    await svc.releaseSession('s1');

    expect(opener.closed).toBe(true);
    expect(popup.closed).toBe(true);
    expect(internals(svc).pages.has('s1')).toBe(false);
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
    // 新语义：releaseSession 不再无限等待在途执行段；快照调用被会话代次中止并
    // 立即返回错误，锁尾随 run 释放（旧实现会一直等 gates[0]）。
    await vi.waitFor(() => expect(released).toBe(true));
    // p2 的 run 是测试桩（不响应 ActionScope）：放行桩后锁尾自然清理。
    gates[0]!();
    await p2;
    await rel;
    await vi.waitFor(() => expect(internals(svc).locks.has('s1')).toBe(false));
  });

  it('在途 newPage 期间 releaseSession：收尾页被关闭，不留无人认领页（await 前取 ownsPage 即红）', async () => {
    // 变异点：refOwns/owned 在 `await ref.creating` 之前取值（旧实现）→ 新页只被
    // 标 stale/release 而不 close，成为其他会话 list 可见的无人认领页。
    const { svc, pages, newPage } = harness();
    let resolveNew!: (p: FakePage) => void;
    newPage.mockImplementationOnce(
      () => new Promise<FakePage>((resolve) => { resolveNew = resolve; }),
    );

    const pending = svc.execute('s1', 'navigate_page', { url: 'https://late.example/' });
    await vi.waitFor(() => expect(newPage).toHaveBeenCalledTimes(1));

    const rel = svc.releaseSession('s1');
    const late = new FakePage('LATE', { goto: 'navigate' });
    pages.push(late);
    resolveNew(late);
    await rel;
    await pending.catch(() => undefined);

    expect(late.closed).toBe(true);
    expect(late.closeCalls).toBe(1);
    expect(internals(svc).pages.has('s1')).toBe(false);

    // 其他会话 list 不到该页（若漏关，listBrowserPages 会把它当未认领页列出）。
    const list = textOf(await svc.execute('s2', 'list_pages', {}));
    expect(list).not.toContain('late.example');
  });

  it('幂等：重复 release 不抛错；空 sessionId 直接返回', async () => {
    const { svc } = harness();
    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
    await svc.releaseSession('s1');
    await expect(svc.releaseSession('s1')).resolves.toBeUndefined();
    await expect(svc.releaseSession('')).resolves.toBeUndefined();
  });
});

describe('迟到页面与执行守卫（release/stop 在 await 窗口内发生）', () => {
  it('sessionPage.viewport-race：newPage 返回后 viewport 期间 stop → 迟到页安全关闭、不入桶、不导航', async () => {
    // 变异点：viewport 之后再 bind/claim 或不做代次复核（旧实现）→ 迟到页留在
    // 已清场的会话桶里继续导航；closed/gotoCalls/pages.size 三处红。
    const { svc, pages, newPage } = harness();
    let releaseViewport!: () => void;
    const viewportGate = new Promise<void>((resolve) => {
      releaseViewport = resolve;
    });
    newPage.mockImplementationOnce(async () => {
      const p = new FakePage('LATE', { goto: 'navigate' });
      p.setViewportSize = () => viewportGate;
      pages.push(p);
      return p;
    });

    const pending = svc.execute('s1', 'navigate_page', {
      url: 'https://late.example/',
    });
    await vi.waitFor(() => expect(newPage).toHaveBeenCalledTimes(1));
    // bindRefPage 已把迟到页写进桶（viewport 前完成）—— 证明复核点在 viewport 之后。
    await vi.waitFor(() =>
      expect(internals(svc).pages.get('s1')?.page).toBe(pages[0]),
    );
    const late = pages[0]!;

    const stopping = svc.stop();
    releaseViewport();
    await stopping;
    const result = await pending;

    await vi.waitFor(() => expect(late.closed).toBe(true));
    expect(result.isError).toBe(true);
    // 调用方可能先收到 abort 竞速回执（stop 中止在途执行），两者都表示未执行。
    expect(textOf(result)).toMatch(/动作已被中断|会话已回收或回合已结束/);
    expect(late.closeCalls).toBe(1); // 只关一次（不重复关/不漏关）
    expect(late.gotoCalls).toEqual([]); // 绝不导航
    expect(internals(svc).pages.size).toBe(0); // 不入账
  });

  it('pageTools.new-page-release-race：new_page 在途 release 后迟到页被安全丢弃，不留已释放会话页面', async () => {
    // 变异点：runNewPage 在 newPage 返回后不复核执行上下文（旧实现）→ 迟到页被
    // bind 进已释放会话、继续 goto，其他会话 list 也能看到它；三处红。
    const { svc, pages, newPage } = harness();
    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
    let resolveNew!: (p: FakePage) => void;
    newPage.mockImplementationOnce(
      () =>
        new Promise<FakePage>((resolve) => {
          resolveNew = resolve;
        }),
    );

    const pending = svc.execute('s1', 'new_page', {
      url: 'https://late.example/',
    });
    await vi.waitFor(() => expect(newPage).toHaveBeenCalledTimes(2));
    const rel = svc.releaseSession('s1');
    const late = new FakePage('LATE2', { goto: 'navigate' });
    pages.push(late);
    resolveNew(late);

    await rel;
    const result = await pending;
    await vi.waitFor(() => expect(late.closed).toBe(true));

    expect(result.isError).toBe(true);
    expect(late.closeCalls).toBe(1);
    expect(late.gotoCalls).toEqual([]); // 已释放会话的迟到页绝不导航
    expect(internals(svc).pages.has('s1')).toBe(false);
    const list = textOf(await svc.execute('s2', 'list_pages', {}));
    expect(list).not.toContain('late.example');
  });

  it('pageTools.new-page-twice：连续两次 new_page 仍都成功（守卫不误杀同回合第二次建页）', async () => {
    const { svc, pages } = harness();
    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
    const first = await svc.execute('s1', 'new_page', {});
    const second = await svc.execute('s1', 'new_page', {});
    expect(first.isError).toBeUndefined();
    expect(second.isError).toBeUndefined();
    expect(internals(svc).pages.get('s1')?.page).toBe(pages[2]);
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
    p.ctx = {
      newCDPSession: () => ({
        send: vi.fn(async (_method: string, params: unknown) => {
          if ((params as { fromSurface?: boolean } | undefined)?.fromSurface === true) throw new Error('surface capture timed out');
          return { data: Buffer.from('offscreen-jpeg').toString('base64') };
        }),
        detach: vi.fn(async () => {}),
      }),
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

describe('BrowserService.sessionPage("reuse") in managed mode', () => {
  it('会话无可用页面时 startScreencast / remoteInput 拒绝且绝不调用 newPage() 静默建空白页，captureNow 返回 undefined', async () => {
    const { svc, newPage, pages } = harness();

    await expect(
      svc.startScreencast(
        's1',
        { maxWidth: 800, maxHeight: 600, quality: 70, intervalMs: 400 },
        { onFrame: vi.fn(), onState: vi.fn() },
      ),
    ).rejects.toThrow(/没有可观测的浏览器页面|No active browser page/);
    await expect(svc.remoteInput('s1', { kind: 'click', x: 10, y: 10 })).rejects.toThrow(
      /没有可观测的浏览器页面|No active browser page/,
    );
    await expect(svc.captureNow('s1')).resolves.toBeUndefined();
    expect(newPage).not.toHaveBeenCalled();
    expect(pages).toHaveLength(0);
  });

  it('ctx 中已有他会话页或未认领空白页时，s1 的 "reuse" 仍拒绝（不冒领），仅当 ledger 保有 s1 自有活页时复原绑定', async () => {
    const { svc, newPage, pages } = harness();
    // s2 拥有一页 + 注入一页无人认领页面
    await svc.execute('s2', 'navigate_page', { url: 'https://s2.example/' });
    const unclaimed = new FakePage('UNCLAIMED', { goto: 'navigate' });
    pages.push(unclaimed);
    const countBefore = pages.length;

    await expect(
      svc.startScreencast(
        's1',
        { maxWidth: 800, maxHeight: 600, quality: 70, intervalMs: 400 },
        { onFrame: vi.fn(), onState: vi.fn() },
      ),
    ).rejects.toThrow(/没有可观测的浏览器页面|No active browser page/);
    await expect(svc.captureNow('s1')).resolves.toBeUndefined();
    expect(internals(svc).pages.get('s1')?.page).toBeUndefined();
    expect(pages).toHaveLength(countBefore);

    // s1 自己建页后即使桶上 ref.page 被临时清空，只要 ledger.liveRecords() 仍有 s1 活页，reuse 应成功复原绑定且不新建页
    await svc.execute('s1', 'navigate_page', { url: 'https://s1.example/' });
    const s1Page = internals(svc).pages.get('s1')!.page;
    expect(s1Page).toBeDefined();
    (internals(svc).pages.get('s1') as { page?: unknown }).page = undefined;
    const callsAfterS1 = newPage.mock.calls.length;

    await svc.captureNow('s1');
    expect(internals(svc).pages.get('s1')?.page).toBe(s1Page);
    expect(newPage).toHaveBeenCalledTimes(callsAfterS1);
  });
});
