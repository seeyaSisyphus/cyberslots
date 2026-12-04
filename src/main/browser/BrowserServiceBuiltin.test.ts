/**
 * BrowserService 内置浏览器模式单测（browserUseMode='builtin'，V2）：
 * - 会话页解析（静默后台优先）：面板可见 = 该会话活动 tab（宿主 ensureAgentTab），
 *   面板收起/窗口最小化 = 自动复用/新建 agent 后台 tab（不请求展开面板、不切会话），
 *   再经页面级 CDP 会话 Target.getTargetInfo 比对出 playwright Page（别的会话的 tab
 *   绝不认领）；
 * - 内置 tab 是用户资产：releaseSession 一律不关（ownsPage 恒 false）；
 * - select_page 拒绝（控制范围只到活动 tab）；list_pages 只列本会话 tab；
 * - policy 三档闸口与受管模式同约束：白名单外 navigate 强制审批（approve 通道），
 *   白名单内直通。
 * electron / playwright-core / hostFactory / logger 全部 mock，page 层用共享替身
 * （__fixtures__/fakePage.ts）。
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.useRealTimers();
});

vi.mock('electron', () => ({
  app: { getPath: () => mkdtempSync(join(tmpdir(), 'cyberslots-browser-builtin-test-')) },
}));

vi.mock('playwright-core', () => ({ chromium: { connectOverCDP: vi.fn() } }));

const ensureAgentTab = vi.fn<(sessionId: string, root: string) => Promise<{ targetId: string } | null>>();
const agentViewReady = vi.fn<(sessionId: string) => boolean>();
const onAgentViewReady = vi.fn<(sessionId: string, cb: () => void) => () => void>();
const agentListTabs = vi.fn<(sessionId: string) => Array<{ targetId: string; tabId: string; epoch: number; sessionId: string; webContentsId: number; url: string; title: string; owner: 'user' | 'agent'; active: boolean }>>();
const agentNewTab = vi.fn<(sessionId: string, root: string) => Promise<{ targetId: string; tabId: string } | null>>();
const agentCloseTab = vi.fn<(sessionId: string, tabId: string) => Promise<boolean>>();
const closeAgentTabs = vi.fn<(sessionId: string) => void>();
const agentMountZeroBounds = vi.fn<(sessionId: string, tabId: string) => void>();
const agentSetBackgroundViewport = vi.fn<(sessionId: string, tabId: string, width: number, height: number, opts?: Record<string, unknown>) => void>();
const agentClearBackgroundViewport = vi.fn<(sessionId: string, tabId: string) => boolean | void>();
const agentLastKnownViewport = vi.fn<(sessionId: string) => { width: number; height: number } | null>();
const agentActivateTab = vi.fn<(sessionId: string, tabId: string, opts?: { focus?: boolean }) => { ok: boolean; visible: boolean; popped: boolean }>();
const hostStop = vi.fn();
vi.mock('./hostFactory', () => ({
  createBrowserHost: vi.fn(() => ({
    mode: 'builtin',
    running: true,
    setExitHook: vi.fn(),
    ensure: async () => 0,
    stop: hostStop,
    ensureAgentTab,
    agentViewReady,
    onAgentViewReady,
    agentListTabs,
    agentNewTab,
    agentCloseTab,
    closeAgentTabs,
    agentMountZeroBounds,
    agentSetBackgroundViewport,
    agentClearBackgroundViewport,
    agentLastKnownViewport,
    agentActivateTab,
  })),
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { BrowserService } from './BrowserService';
import { createBrowserHost } from './hostFactory';
import { probeNavigatedDocument, reloadResolvingLostLifecycle } from './navProbe';
import { FakePage, fakeCdpSession } from './__fixtures__/fakePage';

type Send = ReturnType<typeof vi.fn>;

interface ToolResultWire {
  content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>;
  isError?: boolean;
}

// 共享 Page 替身（契约 204）：原手抄 FakePage/LostLifecyclePage 已收敛到
// __fixtures__/fakePage.ts。差异用 options 显式声明（evaluate / goto 语义）。

/** 内置宿主页面：evaluate 恒 true（isPageOperational 的页可用性探测）。 */
function builtinPage(tag: string, url = 'about:blank'): FakePage {
  return new FakePage(tag, { url, evaluate: () => true });
}

/** goto 永不 settle 的页面：模拟内置宿主跨域重定向链丢 Page.lifecycleEvent ——
 *  playwright 的 domcontentloaded 档位永远不满足（2026-08-22 sample-web 会话回归）。 */
function lostLifecyclePage(tag: string): FakePage {
  return new FakePage(tag, {
    url: 'https://slow.example/ui',
    goto: 'hang',
    evaluate: (pageFunction) =>
      typeof pageFunction === 'string' && pageFunction.includes('readyState')
        ? // 文档就绪探针：新文档已落在目标 host 且 complete
          { href: 'https://slow.example/ui/', rs: 'complete', ageMs: 0 }
        : true, // builtin 页可用性探测（isPageOperational）
  });
}

interface Harness {
  svc: BrowserService;
  send: Send;
  pages: FakePage[];
  ctx: { pages: () => FakePage[]; newPage: Send; newCDPSession: (p: FakePage) => Promise<unknown> };
}
function harness(opts: { agentTabs?: boolean } = {}): Harness {
  const store = { get: () => ({ browserUse: { enabled: true, mode: 'builtin', warmStart: true, navWhitelist: [], agentTabs: opts.agentTabs ?? true, devtoolsReadPolicy: 'ask' }, claudeMcpConfig: '' }) };
  const svc = new BrowserService(store as never, undefined);
  (svc as unknown as { status: string }).status = 'running';
  const pages: FakePage[] = [];
  const ctx = {
    pages: () => pages.filter((p) => !p.closed),
    newPage: vi.fn(async () => {
      throw new Error('builtin 模式绝不应 newPage（Target.createTarget 桥层恒拒）');
    }),
    newCDPSession: async (p: FakePage) => fakeCdpSession(p),
  };
  (svc as unknown as { pwBrowser: unknown }).pwBrowser = {
    isConnected: () => true,
    contexts: () => [ctx],
    close: async () => {},
  };
  const send = vi.fn();
  svc.attach({ send, isDestroyed: () => false } as never);
  // yolo 免审批档直通：页面解析/映射用例不挂审批（闸口本身由独立用例覆盖）
  svc.bindSessionResolver(((id: string) => ({ engine: 'kimi', permissionMode: 'yolo', root: `D:/root/${id}` })) as never);
  return { svc, send, pages, ctx };
}

function textOf(result: ToolResultWire): string {
  const c = result.content[0];
  return c && c.type === 'text' ? c.text : '';
}

/** 已发出的 permission.request 的 requestId 列表（按发送顺序）。 */
function approvalIds(send: Send): string[] {
  return send.mock.calls
    .map((c) => (c[1] as { event?: { type?: string; requestId?: string } })?.event)
    .filter((e) => e?.type === 'permission.request')
    .map((e) => e!.requestId!);
}

describe('内置浏览器模式（browserUseMode=builtin）', () => {
  beforeEach(() => {
    ensureAgentTab.mockReset();
    agentViewReady.mockReset();
    // 默认视图就绪（面板已展开）：视图等待语义由下方独立用例覆盖。
    agentViewReady.mockReturnValue(true);
    onAgentViewReady.mockReset();
    // 默认订阅即返退订（事件永不到达）：事件驱动唤醒语义由下方独立用例覆盖。
    onAgentViewReady.mockReturnValue(() => undefined);
      agentListTabs.mockReset();
      agentListTabs.mockReturnValue([]);
      agentNewTab.mockReset();
      agentCloseTab.mockReset();
      closeAgentTabs.mockReset();
      agentMountZeroBounds.mockReset();
      agentSetBackgroundViewport.mockReset();
      agentClearBackgroundViewport.mockReset();
      agentLastKnownViewport.mockReset();
      agentLastKnownViewport.mockReturnValue(null);
      agentActivateTab.mockReset();
      agentActivateTab.mockReturnValue({ ok: true, visible: true, popped: false });
    hostStop.mockReset();
  });

  it('getState 携带 builtin 模式（面板提示用）', () => {
    const { svc } = harness();
    expect(svc.getState().mode).toBe('builtin');
  });

  it('无 PageRef 的 inspect host 只读 agentListTabs metadata，不绑定或创建页面', async () => {
    const { svc, ctx } = harness();
    agentListTabs.mockReturnValue([
      { targetId: 'background', tabId: 'tab-a', epoch: 1, sessionId: 's1', webContentsId: 1, url: 'https://background.example/', title: '', owner: 'agent', active: false },
      { targetId: 'active', tabId: 'tab-b', epoch: 1, sessionId: 's1', webContentsId: 2, url: 'https://Active.Example/path', title: '', owner: 'user', active: true },
    ]);
    const syncBuiltinPage = vi.fn();
    (svc as unknown as { syncBuiltinPage: unknown }).syncBuiltinPage = syncBuiltinPage;

    const host = await (svc as unknown as {
      inspectContextHost: (id: string) => Promise<string>;
    }).inspectContextHost('s1');

    expect(host).toBe('active.example');
    expect(syncBuiltinPage).not.toHaveBeenCalled();
    expect(ensureAgentTab).not.toHaveBeenCalled();
    expect(ctx.newPage).not.toHaveBeenCalled();
    expect((svc as unknown as { pages: Map<string, unknown> }).pages.size).toBe(0);
  });

  it('面板不可见 → 静默改用 agent 后台 tab（不请求面板、不等待视图）', async () => {
    const { svc, pages } = harness();
    agentViewReady.mockReturnValue(false);
    agentListTabs.mockReturnValue([]);
    agentNewTab.mockImplementation(async (sessionId: string) => {
      const p = builtinPage(`builtin-agent-${sessionId}`, 'about:blank');
      pages.push(p);
      agentListTabs.mockReturnValue([
        {
          targetId: p.targetId,
          tabId: 'tab-agent',
          epoch: 1,
          sessionId,
          webContentsId: 31,
          url: 'about:blank',
          title: '',
          owner: 'agent',
          active: false,
        },
      ]);
      return { targetId: p.targetId, tabId: 'tab-agent' };
    });

    const res = await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });

    expect(res.isError).toBeUndefined();
    expect(onAgentViewReady).not.toHaveBeenCalled();
    expect(ensureAgentTab).not.toHaveBeenCalled();
    expect(agentNewTab).toHaveBeenCalledWith('s1', 'D:/root/s1');
    expect(agentSetBackgroundViewport).toHaveBeenCalledWith('s1', 'tab-agent', 1920, 1080);
    const page = pages.find((p) => p.targetId === 'builtin-agent-s1')!;
    expect(page.gotoCalls).toEqual(['https://a.example/']);
  });

  it('面板不可见且已有 agent 后台 tab → 复用，不新建、不碰用户活动 tab', async () => {
    const { svc, pages } = harness();
    agentViewReady.mockReturnValue(false);
    const agentPage = builtinPage('builtin-agent-s1', 'https://agent.example/');
    pages.push(agentPage);
    agentListTabs.mockReturnValue([
      {
        targetId: 'builtin-agent-s1',
        tabId: 'tab-agent',
        epoch: 1,
        sessionId: 's1',
        webContentsId: 11,
        url: 'https://agent.example/',
        title: 'agent page',
        owner: 'agent',
        active: false,
      },
    ]);

    const res = await svc.execute('s1', 'navigate_page', { url: 'https://b.example/' });

    expect(res.isError).toBeUndefined();
    expect(agentNewTab).not.toHaveBeenCalled();
    expect(ensureAgentTab).not.toHaveBeenCalled();
    expect(agentPage.gotoCalls).toEqual(['https://b.example/']);
  });

  it('后台页建立后重复工具调用复用同一页，不重复建页、不请求面板', async () => {
    const { svc, pages } = harness();
    agentViewReady.mockReturnValue(false);
    agentListTabs.mockReturnValue([]);
    agentNewTab.mockImplementation(async (sessionId: string) => {
      const p = builtinPage(`builtin-agent-${sessionId}`, 'about:blank');
      pages.push(p);
      agentListTabs.mockReturnValue([
        {
          targetId: p.targetId,
          tabId: 'tab-agent',
          epoch: 1,
          sessionId,
          webContentsId: 31,
          url: 'about:blank',
          title: '',
          owner: 'agent',
          active: false,
        },
      ]);
      return { targetId: p.targetId, tabId: 'tab-agent' };
    });

    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
    await svc.execute('s1', 'navigate_page', { url: 'https://b.example/' });

    expect(agentNewTab).toHaveBeenCalledTimes(1);
    expect(pages.find((p) => p.targetId === 'builtin-agent-s1')!.gotoCalls).toEqual([
      'https://a.example/',
      'https://b.example/',
    ]);
  });

  it('面板中途收起 → 用户活动页静默转 agent 后台页并携带原 URL', async () => {
    const { svc, pages } = harness();
    const userPage = builtinPage('builtin-user-s1', 'https://user.example/start');
    pages.push(userPage);
    const userTarget = {
      targetId: userPage.targetId,
      tabId: 'tab-user',
      epoch: 1,
      sessionId: 's1',
      webContentsId: 21,
      url: userPage.currentUrl,
      title: 'user page',
      owner: 'user' as const,
      active: true,
    };
    ensureAgentTab.mockImplementation(async () => ({ targetId: userPage.targetId }));
    agentListTabs.mockReturnValue([userTarget]);
    agentViewReady.mockReturnValue(true);
    await svc.execute('s1', 'snapshot', {});
    expect(userPage.gotoCalls).toEqual([]);

    // 面板收起：用户页转 0×0 不可继续 → 下一次动作静默转 agent 后台页
    agentViewReady.mockReturnValue(false);
    const agentPage = builtinPage('builtin-agent-s1', 'about:blank');
    agentNewTab.mockImplementation(async () => {
      pages.push(agentPage);
      agentListTabs.mockReturnValue([
        userTarget,
        {
          targetId: agentPage.targetId,
          tabId: 'tab-agent',
          epoch: 1,
          sessionId: 's1',
          webContentsId: 22,
          url: 'about:blank',
          title: '',
          owner: 'agent' as const,
          active: false,
        },
      ]);
      return { targetId: agentPage.targetId, tabId: 'tab-agent' };
    });

    await svc.execute('s1', 'navigate_page', { url: 'https://next.example/' });

    expect(agentNewTab).toHaveBeenCalledTimes(1);
    // 携带原 URL 续跑 + 本次工具导航
    expect(agentPage.gotoCalls).toEqual([
      'https://user.example/start',
      'https://next.example/',
    ]);
    // 用户自己的标签页不被二次触碰
    expect(userPage.gotoCalls).toEqual([]);
  });

  it('后台 agent 页的选择器点击走 force（rAF 停摆时跳过 stability 检查）', async () => {
    const { svc, pages } = harness();
    agentViewReady.mockReturnValue(false);
    agentListTabs.mockReturnValue([]);
    agentNewTab.mockImplementation(async (sessionId: string) => {
      const p = builtinPage(`builtin-agent-${sessionId}`, 'about:blank');
      pages.push(p);
      agentListTabs.mockReturnValue([
        {
          targetId: p.targetId,
          tabId: 'tab-agent',
          epoch: 1,
          sessionId,
          webContentsId: 41,
          url: 'about:blank',
          title: '',
          owner: 'agent',
          active: false,
        },
      ]);
      return { targetId: p.targetId, tabId: 'tab-agent' };
    });

    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
    const res = await svc.execute('s1', 'click', { selector: '#b' });

    expect(res.isError).toBeUndefined();
    const page = pages.find((p) => p.targetId === 'builtin-agent-s1')!;
    expect(page.clickCalls.at(-1)?.selector).toBe('#b');
    expect(page.clickCalls.at(-1)?.options?.force).toBe(true);
  });

  it('观测旁路（reuse）在无后台页时不静默建页、不请求面板', async () => {
    const { svc } = harness();
    agentViewReady.mockReturnValue(false);
    agentListTabs.mockReturnValue([]);

    await expect(svc.captureNow('s1')).rejects.toThrow('没有后台页面可观测');
    expect(agentNewTab).not.toHaveBeenCalled();
  });

  it('navigate（agentTabs=false）：无 view 经 ensureAgentTab 建组（带会话 root），工具落在该 tab 对应页面上', async () => {
    const { svc, pages } = harness({ agentTabs: false });
    // 桥把「s1 的活动 tab」暴露为 playwright 页面（ensureAgentTab 后出现）
    ensureAgentTab.mockImplementation(async (sessionId: string) => {
      const p = builtinPage(`builtin-wc-${sessionId}`, 'about:blank');
      pages.push(p);
      return { targetId: p.targetId };
    });

    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
    expect(ensureAgentTab).toHaveBeenCalledWith('s1', 'D:/root/s1');
    expect(agentNewTab).not.toHaveBeenCalled();
    const page = pages.find((p) => p.targetId === 'builtin-wc-s1')!;
    expect(page.gotoCalls).toEqual(['https://a.example/']);
  });

  it('映射只认桥 targetId（agentTabs=false）：别的会话的 tab 摆在一起也绝不认领；两会话各动各的', async () => {
    const { svc, pages } = harness({ agentTabs: false });
    ensureAgentTab.mockImplementation(async (sessionId: string) => ({ targetId: `builtin-wc-${sessionId}` }));
    // 两个会话的内置 tab 都已暴露（模拟另一会话先有工具活动）
    pages.push(builtinPage('builtin-wc-s1', 'about:blank'), builtinPage('builtin-wc-s2', 'about:blank'));

    await svc.execute('s1', 'navigate_page', { url: 'https://one.example/' });
    await svc.execute('s2', 'navigate_page', { url: 'https://two.example/' });

    const p1 = pages.find((p) => p.targetId === 'builtin-wc-s1')!;
    const p2 = pages.find((p) => p.targetId === 'builtin-wc-s2')!;
    expect(p1.gotoCalls).toEqual(['https://one.example/']);
    expect(p2.gotoCalls).toEqual(['https://two.example/']);
  });

  it('内置 tab 是用户资产（agentTabs=false）：releaseSession 不关页面（ownsPage 恒 false）', async () => {
    const { svc, pages } = harness({ agentTabs: false });
    ensureAgentTab.mockImplementation(async (sessionId: string) => ({ targetId: `builtin-wc-${sessionId}` }));
    pages.push(builtinPage('builtin-wc-s1', 'about:blank'));

    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
    await svc.releaseSession('s1');
      expect(closeAgentTabs).toHaveBeenCalledWith('s1');
    expect(pages[0]!.closed).toBe(false);
    expect(pages[0]!.closeCalls).toBe(0);
  });

    it('turnEnded（agentTabs=false）也关闭本会话 agent tabs（用户 tab 不触碰）', async () => {
      const { svc, pages } = harness({ agentTabs: false });
      const user = builtinPage('builtin-wc-user', 'about:blank');
      pages.push(user);
      ensureAgentTab.mockImplementation(async () => ({ targetId: 'builtin-wc-user' }));

      await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
      svc.turnEnded('s1');

      expect(closeAgentTabs).toHaveBeenCalledWith('s1');
      expect(user.closed).toBe(false);
      expect(user.closeCalls).toBe(0);
    });

    it('builtin.turn-ended-stale：turnEnded 后旧 agent pageId select → 已失效（用户 tab 不受影响）', async () => {
      const { svc, pages } = harness();
      const user = builtinPage('builtin-wc-user', 'about:blank');
      const agent = builtinPage('builtin-wc-agent', 'about:blank');
      pages.push(user, agent);
      ensureAgentTab.mockImplementation(async () => ({ targetId: 'builtin-wc-user' }));
      agentListTabs.mockReturnValue([
        { targetId: 'builtin-wc-agent', tabId: 'tab-agent', epoch: 1, sessionId: 's1', webContentsId: 2, url: 'about:blank', title: 'agent-tab', owner: 'agent', active: false },
        { targetId: 'builtin-wc-user', tabId: 'tab-user', epoch: 1, sessionId: 's1', webContentsId: 1, url: 'about:blank', title: 'user-tab', owner: 'user', active: true },
      ]);

      await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
      type Listed = { pageId?: string; tabId: string };
      const before = JSON.parse(textOf(await svc.execute('s1', 'list_pages', {}))) as Listed[];
      const agentId = before.find((e) => e.tabId === 'tab-agent')!.pageId!;

      svc.turnEnded('s1');
      expect(closeAgentTabs).toHaveBeenCalledWith('s1');

      const stale = await svc.execute('s1', 'select_page', { pageId: agentId });
      expect(stale.isError).toBe(true);
      expect(textOf(stale)).toContain('已失效');
      expect(user.closed).toBe(false);
    });


      it('select_page 只切 agent CDP 动作目标页；list_pages 列出 agent tabs + 用户活动 tab', async () => {
      const { svc, pages } = harness();
      const user = builtinPage('builtin-wc-user', 'about:blank');
      const agent = builtinPage('builtin-wc-agent', 'about:blank');
      pages.push(user, agent);
      ensureAgentTab.mockImplementation(async () => ({ targetId: 'builtin-wc-user' }));
      agentListTabs.mockReturnValue([
        { targetId: 'builtin-wc-agent', tabId: 'tab-agent', epoch: 1, sessionId: 's1', webContentsId: 2, url: 'about:blank', title: 'agent-tab', owner: 'agent', active: false },
        { targetId: 'builtin-wc-user', tabId: 'tab-user', epoch: 1, sessionId: 's1', webContentsId: 1, url: 'about:blank', title: 'user-tab', owner: 'user', active: true },
      ]);

      await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });

      type Listed = { pageId?: string; tabId: string; url: string; active: boolean; visible: boolean; owner: string; ready: boolean };
      const listed = JSON.parse(textOf(await svc.execute('s1', 'list_pages', {}))) as Listed[];
      const agentPageId = listed.find((e) => e.owner === 'agent')!.pageId!;
      expect(listed.every((e) => typeof e.pageId === 'string')).toBe(true);
      expect(listed.every((e) => e.ready)).toBe(true);

      const sel = await svc.execute('s1', 'select_page', { pageId: agentPageId });
      expect(sel.isError).toBeUndefined();
      expect(textOf(sel)).toContain('已切换动作目标');

      const list = textOf(await svc.execute('s1', 'list_pages', {}));
      expect(list).toContain('builtin-wc-agent-title');
      expect(list).toContain('builtin-wc-user-title');
      expect(list).toContain('"owner": "agent"');
      expect(list).toContain('"origin": "builtin"');
      });

    it('builtin.list-pure：list_pages 不 mount/不建页；未绑定目标 ready:false 且无 pageId', async () => {
      const { svc, pages } = harness();
      pages.push(builtinPage('builtin-wc-agent', 'about:blank')); // 页面存在但尚未绑定
      agentListTabs.mockReturnValue([
        { targetId: 'builtin-wc-agent', tabId: 'tab-agent', epoch: 1, sessionId: 's1', webContentsId: 2, url: 'https://a.example/', title: 'agent-tab', owner: 'agent', active: true },
      ]);

      type Listed = { pageId?: string; tabId: string; ready: boolean };
      const list = JSON.parse(textOf(await svc.execute('s1', 'list_pages', {}))) as Listed[];
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ tabId: 'tab-agent', ready: false });
      expect(list[0]!.pageId).toBeUndefined();
      expect(agentMountZeroBounds).not.toHaveBeenCalled();
    });

    it('单页模式（agentTabs=false）：select_page/close_page/new_page 明确拒绝', async () => {
      const { svc } = harness({ agentTabs: false });
      const sel = await svc.execute('s1', 'select_page', { pageId: 'p0000-1' });
      expect(sel.isError).toBe(true);
      expect(textOf(sel)).toContain('单页模式');
      const close = await svc.execute('s1', 'close_page', { pageId: 'p0000-1' });
      expect(close.isError).toBe(true);
      expect(textOf(close)).toContain('单页模式');
      const created = await svc.execute('s1', 'new_page', {});
      expect(created.isError).toBe(true);
      expect(textOf(created)).toContain('单页模式');
    });

    it('单页模式（agentTabs=false）list_pages：只列本会话活动 tab 一行，不建页/不 mount', async () => {
      // 变异点：runListPages 无条件走 runBuiltinListPages（旧实现）→ 把 agent+user
      // 全量目标列出（本用例行数/owner 断言红）。
      const { svc, pages } = harness({ agentTabs: false });
      const user = builtinPage('builtin-wc-user', 'https://user.example/');
      pages.push(user);
      ensureAgentTab.mockImplementation(async () => ({ targetId: 'builtin-wc-user' }));
      agentListTabs.mockReturnValue([
        { targetId: 'builtin-wc-agent', tabId: 'tab-agent', epoch: 1, sessionId: 's1', webContentsId: 2, url: 'https://agent.example/', title: 'agent-tab', owner: 'agent', active: false },
        { targetId: 'builtin-wc-user', tabId: 'tab-user', epoch: 1, sessionId: 's1', webContentsId: 1, url: 'https://user.example/', title: 'user-tab', owner: 'user', active: true },
      ]);

      await svc.execute('s1', 'navigate_page', { url: 'https://user.example/' });
      const mountBefore = agentMountZeroBounds.mock.calls.length;

      type Listed = { tabId: string; url: string; active: boolean; owner: string; ready: boolean; pageId?: string };
      const list = JSON.parse(textOf(await svc.execute('s1', 'list_pages', {}))) as Listed[];
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ tabId: 'tab-user', active: true, owner: 'user', ready: true });
      expect(list[0]!.pageId).toBeTruthy();
      // list 本身零 mount：导航可能已 mount 过一次，这里只断言 list 没有新增调用。
      expect(agentMountZeroBounds.mock.calls.length).toBe(mountBefore);
    });

    it('builtin.tab-recreate：同一 tab 的 Page 换代后 pageId 不变，select 可重解析', async () => {
      const { svc, pages } = harness();
      const user = builtinPage('builtin-wc-user', 'about:blank');
      const agent = builtinPage('builtin-wc-agent', 'about:blank');
      pages.push(user, agent);
      ensureAgentTab.mockImplementation(async () => ({ targetId: 'builtin-wc-user' }));
      agentListTabs.mockReturnValue([
        { targetId: 'builtin-wc-agent', tabId: 'tab-agent', epoch: 1, sessionId: 's1', webContentsId: 2, url: 'about:blank', title: 'agent-tab', owner: 'agent', active: false },
        { targetId: 'builtin-wc-user', tabId: 'tab-user', epoch: 1, sessionId: 's1', webContentsId: 1, url: 'about:blank', title: 'user-tab', owner: 'user', active: true },
      ]);

      await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
      type Listed = { pageId?: string; tabId: string; ready: boolean };
      const before = JSON.parse(textOf(await svc.execute('s1', 'list_pages', {}))) as Listed[];
      const agentId = before.find((e) => e.tabId === 'tab-agent')!.pageId!;

      // 跨进程导航：旧 Page 销毁、桥在同一 tab 上重建 Page（同 targetId/tabId）。
      agent.emitClose();
      const dormant = JSON.parse(textOf(await svc.execute('s1', 'list_pages', {}))) as Listed[];
      // Page 暂缺也必须保留 pageId：否则 agent 再也无法 select 这个仍存在的 tab。
      expect(dormant.find((e) => e.tabId === 'tab-agent')).toMatchObject({ pageId: agentId, ready: false });
      pages.push(builtinPage('builtin-wc-agent', 'about:blank'));

      const sel = await svc.execute('s1', 'select_page', { pageId: agentId });
      expect(sel.isError).toBeUndefined();
      expect(textOf(sel)).toContain(`pageId=${agentId}`);

      const after = JSON.parse(textOf(await svc.execute('s1', 'list_pages', {}))) as Listed[];
      expect(after.find((e) => e.tabId === 'tab-agent')).toMatchObject({ pageId: agentId, ready: true });
    });

    it('builtin.epoch-rebuild：组重建（epoch 递增）后同号 tabId 不复用旧 pageId；旧 id select/close 已失效', async () => {
      // 变异点：账本键用 per-session 常量而非宿主 epoch（或 list/resolve 只按 tabId 匹配）
      // → 组重建后新 Page 命中旧休眠键复用旧 pageId，且旧 id 仍可 select/close 到新 tab。
      const { svc, pages } = harness();
      const user = builtinPage('builtin-wc-user', 'about:blank');
      const agent = builtinPage('builtin-wc-agent', 'about:blank');
      pages.push(user, agent);
      ensureAgentTab.mockImplementation(async () => ({ targetId: 'builtin-wc-user' }));
      const targets = (epoch: number, agentTargetId = 'builtin-wc-agent') => [
        { targetId: agentTargetId, tabId: 'tab-agent', epoch, sessionId: 's1', webContentsId: 2, url: 'about:blank', title: 'agent-tab', owner: 'agent' as const, active: false },
        { targetId: 'builtin-wc-user', tabId: 'tab-user', epoch, sessionId: 's1', webContentsId: 1, url: 'about:blank', title: 'user-tab', owner: 'user' as const, active: true },
      ];
      agentListTabs.mockReturnValue(targets(1));

      await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
      type Listed = { pageId?: string; tabId: string; ready: boolean };
      const before = JSON.parse(textOf(await svc.execute('s1', 'list_pages', {}))) as Listed[];
      const oldAgentId = before.find((e) => e.tabId === 'tab-agent')!.pageId!;
      expect(oldAgentId).toBeTruthy();

      // 组换代但旧 Page 尚未销毁：list 不得把旧 pageId 挂到新组同号 tab 上。
      agentListTabs.mockReturnValue(targets(2, 'builtin-wc-agent-2'));
      const mismatch = JSON.parse(textOf(await svc.execute('s1', 'list_pages', {}))) as Listed[];
      expect(mismatch.find((e) => e.tabId === 'tab-agent')).toMatchObject({ ready: false });
      expect(mismatch.find((e) => e.tabId === 'tab-agent')!.pageId).toBeUndefined();

      // 旧 id 指向已作废的组：必须报已失效，绝不重解析到新组同号 tab。
      const staleSel = await svc.execute('s1', 'select_page', { pageId: oldAgentId });
      expect(staleSel.isError).toBe(true);
      expect(textOf(staleSel)).toContain('已失效');

      // 真实组重建：旧 Page 全部销毁，新组同 targetId/tabId 重新暴露。
      agent.emitClose();
      user.emitClose();
      pages.push(builtinPage('builtin-wc-agent-2', 'about:blank'), builtinPage('builtin-wc-user', 'about:blank'));
      agentNewTab.mockImplementation(async () => ({ targetId: 'builtin-wc-agent-2', tabId: 'tab-agent' }));
      agentCloseTab.mockResolvedValue(true);

      const created = await svc.execute('s1', 'new_page', {});
      expect(created.isError).toBeUndefined();
      const after = JSON.parse(textOf(await svc.execute('s1', 'list_pages', {}))) as Listed[];
      const newAgentId = after.find((e) => e.tabId === 'tab-agent')!.pageId!;
      expect(newAgentId).toBeTruthy();
      expect(newAgentId).not.toBe(oldAgentId);

      // 旧 id 的 close 也必须失效，绝不关掉新组同号 agent tab。
      const staleClose = await svc.execute('s1', 'close_page', { pageId: oldAgentId });
      expect(staleClose.isError).toBe(true);
      expect(textOf(staleClose)).toContain('已失效');
      expect(agentCloseTab).not.toHaveBeenCalled();
    });

    it('agentNewTab 在 turnEnded 后迟到：新建 agent tab 必须关闭，不留孤儿', async () => {
      const { svc } = harness();
      let resolveCreate!: (value: { targetId: string; tabId: string }) => void;
      agentNewTab.mockImplementation(() => new Promise((resolve) => {
        resolveCreate = resolve;
      }));
      agentCloseTab.mockResolvedValue(true);
      const pending = svc.execute('s1', 'new_page', {});
      await vi.waitFor(() => expect(agentNewTab).toHaveBeenCalledTimes(1));

      svc.turnEnded('s1');
      resolveCreate({ targetId: 'late-target', tabId: 'tab-late' });
      await vi.waitFor(() => expect(agentCloseTab).toHaveBeenCalledWith('s1', 'tab-late'));
      expect((await pending).isError).toBe(true);
    });

    it('agent tab 已创建但 CDP 绑定失败：回收新建 tab 后再报错', async () => {
      const { svc } = harness();
      agentNewTab.mockResolvedValue({ targetId: 'unbound-target', tabId: 'tab-unbound' });
      agentCloseTab.mockResolvedValue(true);
      (svc as unknown as { syncBuiltinPage: unknown }).syncBuiltinPage = vi.fn(async () => undefined);

      const result = await svc.execute('s1', 'new_page', {});
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('CDP 桥未暴露目标');
      expect(agentCloseTab).toHaveBeenCalledWith('s1', 'tab-unbound');
    });

    it('agentNewTab 超时后迟到结果也必须关闭，不能留孤儿 tab', async () => {
      vi.useFakeTimers();
      const { svc } = harness();
      let resolveCreate!: (value: { targetId: string; tabId: string }) => void;
      agentNewTab.mockImplementation(() => new Promise((resolve) => {
        resolveCreate = resolve;
      }));
      agentCloseTab.mockResolvedValue(true);
      const pending = svc.execute('s1', 'new_page', {});
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await pending).isError).toBe(true);

      resolveCreate({ targetId: 'late-timeout', tabId: 'tab-timeout' });
      await vi.waitFor(() => expect(agentCloseTab).toHaveBeenCalledWith('s1', 'tab-timeout'));
    });

    it('new_page 非法 URL 在创建前拒绝，不留下新 tab', async () => {
      const { svc } = harness();
      const result = await svc.execute('s1', 'new_page', { url: 'file:///tmp/a.txt' });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('仅允许 http(s)');
      expect(agentNewTab).not.toHaveBeenCalled();
    });

    it('new_page 创建后台 agent tab；close_page 只关 agent tab、用户 tab 受保护', async () => {
      const { svc, pages } = harness();
      const user = builtinPage('builtin-wc-user', 'about:blank');
      const agent = builtinPage('builtin-wc-agent', 'about:blank');
      pages.push(user, agent);
      ensureAgentTab.mockImplementation(async () => ({ targetId: 'builtin-wc-user' }));
      agentListTabs.mockReturnValue([
        { targetId: 'builtin-wc-agent', tabId: 'tab-agent', epoch: 1, sessionId: 's1', webContentsId: 2, url: 'about:blank', title: 'agent-tab', owner: 'agent', active: false },
        { targetId: 'builtin-wc-user', tabId: 'tab-user', epoch: 1, sessionId: 's1', webContentsId: 1, url: 'about:blank', title: 'user-tab', owner: 'user', active: true },
      ]);
      agentNewTab.mockImplementation(async () => ({ targetId: 'builtin-wc-agent', tabId: 'tab-agent' }));
      agentCloseTab.mockResolvedValue(true);

      await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
      type Listed = { pageId?: string; tabId: string; url: string; owner: string };
      const listed = JSON.parse(textOf(await svc.execute('s1', 'list_pages', {}))) as Listed[];
      const agentPageId = listed.find((e) => e.owner === 'agent')!.pageId!;
      const userPageId = listed.find((e) => e.owner === 'user')!.pageId!;

      const created = await svc.execute('s1', 'new_page', { url: 'https://agent.example/' });
      expect(created.isError).toBeUndefined();
      expect(textOf(created)).toContain('已新建后台 agent 标签页');
      expect(textOf(created)).toContain('pageId=');

      const closed = await svc.execute('s1', 'close_page', { pageId: agentPageId });
      expect(closed.isError).toBeUndefined();
      expect(agentCloseTab).toHaveBeenCalledWith('s1', 'tab-agent');
      expect(user.closed).toBe(false);

      // 用户 tab：close_page 必须报错保护。
      const protectedRes = await svc.execute('s1', 'close_page', { pageId: userPageId });
      expect(protectedRes.isError).toBe(true);
      expect(textOf(protectedRes)).toContain('仅允许关闭 agent 标签页');
    });

    it('policy 闸口照旧：白名单外 navigate 强制审批，批准后放行；白名单内直通', async () => {
      const store = { get: () => ({ browserUse: { enabled: true, mode: 'builtin', warmStart: true, navWhitelist: ['ok.example'], agentTabs: true, devtoolsReadPolicy: 'ask' }, claudeMcpConfig: '' }) };
      const svc = new BrowserService(store as never, undefined);
    (svc as unknown as { status: string }).status = 'running';
    const pages: FakePage[] = [];
    (svc as unknown as { pwBrowser: unknown }).pwBrowser = {
      isConnected: () => true,
      contexts: () => [
        {
          pages: () => pages.filter((p) => !p.closed),
          newPage: vi.fn(),
          newCDPSession: async (p: FakePage) => fakeCdpSession(p),
        },
      ],
      close: async () => {},
    };
    const send = vi.fn();
    svc.attach({ send, isDestroyed: () => false } as never);
    svc.bindSessionResolver((() => ({ engine: 'kimi', root: '' })) as never);
    agentNewTab.mockImplementation(async (sessionId: string) => {
      const p = builtinPage(`builtin-wc-${sessionId}`, 'about:blank');
      pages.push(p);
      agentListTabs.mockReturnValue([
        { targetId: p.targetId, tabId: 'tab-agent', epoch: 1, sessionId, webContentsId: 1, url: 'about:blank', title: 'agent-tab', owner: 'agent', active: false },
      ]);
      return { targetId: p.targetId, tabId: 'tab-agent' };
    });

    // 白名单外 → 审批卡发出；批准后导航执行
    const pending = svc.execute('s1', 'navigate_page', { url: 'https://evil.example/' });
    await vi.waitFor(() => expect(approvalIds(send)).toHaveLength(1));
    svc.answerPermission(approvalIds(send)[0]!, 'allow');
    const res = await pending;
    expect(res.isError).toBeUndefined();
    expect(pages[0]!.gotoCalls).toContain('https://evil.example/');

    // 白名单内 → 无审批直通
    const before = approvalIds(send).length;
    await svc.execute('s1', 'navigate_page', { url: 'https://ok.example/' });
    expect(approvalIds(send)).toHaveLength(before);
    expect(pages[0]!.gotoCalls).toContain('https://ok.example/');
  });

  it('navigate：生命周期事件丢失（goto 永不 settle）时经文档就绪探针收口为成功', async () => {
    const { svc, pages } = harness();
    agentNewTab.mockImplementation(async (sessionId: string) => {
      const p = lostLifecyclePage(`builtin-wc-${sessionId}`);
      pages.push(p); // 共享替身：无需 cast
      agentListTabs.mockReturnValue([
        { targetId: p.targetId, tabId: 'tab-agent', epoch: 1, sessionId, webContentsId: 1, url: 'https://slow.example/ui', title: 'slow', owner: 'agent', active: false },
      ]);
      return { targetId: p.targetId, tabId: 'tab-agent' };
    });

    const res = await svc.execute('s1', 'navigate_page', { url: 'https://slow.example/ui' });
    // 2026-08-22 sample-web 会话回归点：web.nav did-finish-load +1s、goto 却 30s 超时误报
    expect(res.isError).toBeUndefined();
    expect(textOf(res)).toContain('已导航到');
    expect(pages[0]!.gotoCalls).toEqual(['https://slow.example/ui']);
  });

  it('new_page：生命周期事件丢失（goto 永不 settle）时经文档就绪探针收口为成功', async () => {
    const { svc, pages } = harness();
    const p = lostLifecyclePage('builtin-wc-agent');
    pages.push(p);
    agentNewTab.mockImplementation(async () => ({ targetId: p.targetId, tabId: 'tab-agent' }));

    const res = await svc.execute('s1', 'new_page', { url: 'https://slow.example/ui' });

    // 2026-08-23 sample-web 会话回归点：新页 did-finish-load 已触发，new_page 仍 30s 超时误报
    expect(res.isError).toBeUndefined();
    expect(textOf(res)).toContain('已新建后台 agent 标签页');
    expect(p.gotoCalls).toEqual(['https://slow.example/ui']);
  });

  it('就绪探针三条件：异 host / 未就绪 / 旧文档 / 异形返回值一律不认', async () => {
    // 探针已下沉 navProbe.ts（C-4 减法）：直接测叶子函数，判据与内置导航同源。
    const probe = (payload: unknown, elapsedMs = 5_000) =>
      probeNavigatedDocument({ evaluate: async () => payload } as never, 'slow.example', elapsedMs);

    // 命中：目标 host + complete + 新文档（age 远小于 elapsed）
    expect(await probe({ href: 'https://slow.example/ui/', rs: 'complete', ageMs: 100 })).toBe(true);
    // 异 host（重定向中间跳 / 登录页）
    expect(await probe({ href: 'https://other.example/ui/', rs: 'complete', ageMs: 100 })).toBe(false);
    // 未就绪
    expect(await probe({ href: 'https://slow.example/ui/', rs: 'loading', ageMs: 100 })).toBe(false);
    // 旧文档：同 host 慢导航时旧页面也满足前两条，靠年龄挡住
    expect(await probe({ href: 'https://slow.example/ui/', rs: 'complete', ageMs: 4_900 })).toBe(false);
    // 形状不对（isPageOperational 的罐装 true 等）
    expect(await probe(true)).toBe(false);
  });

  it('action.builtin-swap：动作中途 Page 销毁（reject）→ 只报结果未知，不宣称已重建', async () => {
    // 变异点：builtinHost + pageClosed 返回 ok:true 或「已重建」→ isError/中性文案断言红。
    const { svc, pages } = harness();
    const user = builtinPage('builtin-wc-user', 'https://login.example/');
    pages.push(user);
    ensureAgentTab.mockImplementation(async () => ({ targetId: 'builtin-wc-user' }));
    agentListTabs.mockReturnValue([
      { targetId: 'builtin-wc-user', tabId: 'tab-user', epoch: 1, sessionId: 's1', webContentsId: 1, url: 'https://login.example/', title: 'user-tab', owner: 'user', active: true },
    ]);
    user.click = async () => {
      user.emitClose(); // 跨进程导航：旧 Page 销毁重建
      throw new Error('Target closed');
    };

    const res = await svc.execute('s1', 'click', { selector: '#login' });

    expect(res.isError).toBe(true);
    const text = textOf(res);
    expect(text).toContain('动作结果未知');
    expect(text).toContain('页面已关闭/崩溃');
    expect(text).not.toContain('已重建');
  });

  it('action.builtin-swap-resolve：动作返回成功但 Page 已销毁 → 结果未知且不宣称重建', async () => {
    // 变异点：pageClosed 返回 ok:true 或补「已重建」→ isError/notContain 断言红。
    const { svc, pages } = harness();
    const user = builtinPage('builtin-wc-user', 'https://login.example/');
    pages.push(user);
    ensureAgentTab.mockImplementation(async () => ({ targetId: 'builtin-wc-user' }));
    agentListTabs.mockReturnValue([
      { targetId: 'builtin-wc-user', tabId: 'tab-user', epoch: 1, sessionId: 's1', webContentsId: 1, url: 'https://login.example/', title: 'user-tab', owner: 'user', active: true },
    ]);
    user.click = async () => {
      user.emitClose();
    };

    const res = await svc.execute('s1', 'click', { selector: '#login' });

    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('动作结果未知');
    expect(textOf(res)).toContain('页面已关闭/崩溃');
    expect(textOf(res)).not.toContain('已重建');
  });

  it('new_page 支持自定义视口/foreground，导航后补设防丢失；show_page 激活标签并返回状态；set_viewport 下发 CDP Metrics Override（P0-1）', async () => {
    const { svc, pages, ctx } = harness();
    const p = new FakePage('builtin-agent-vp', {
      url: 'about:blank',
      goto: 'navigate',
      evaluate: async (fn) =>
        typeof fn === 'string' && fn.includes('innerWidth')
          ? { innerWidth: 1024, innerHeight: 768, devicePixelRatio: 2 }
          : true,
    });
    const cdpSession = fakeCdpSession(p);
    const cdpSend = vi.spyOn(cdpSession, 'send');
    p.ctx = { newCDPSession: async () => cdpSession };
    const origNewCdp = ctx.newCDPSession;
    ctx.newCDPSession = async (candidate: FakePage) => {
      if (candidate === p) return cdpSession;
      return origNewCdp(candidate);
    };
    pages.push(p);
    agentNewTab.mockImplementation(async (sessionId: string) => {
      agentListTabs.mockReturnValue([
        {
          targetId: p.targetId,
          tabId: 'tab-vp',
          epoch: 1,
          sessionId,
          webContentsId: 44,
          url: 'https://vp.example/',
          title: 'VP',
          owner: 'agent',
          active: false,
        },
      ]);
      return { targetId: p.targetId, tabId: 'tab-vp' };
    });

    const newRes = await svc.execute('s1', 'new_page', {
      url: 'https://vp.example/',
      foreground: true,
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    expect(newRes.isError).toBeUndefined();
    expect(textOf(newRes)).toContain('前台 agent 标签页');
    expect(agentActivateTab).toHaveBeenCalledWith('s1', 'tab-vp', { focus: false });
    expect(agentSetBackgroundViewport).toHaveBeenCalledTimes(2);
    expect(agentSetBackgroundViewport).toHaveBeenLastCalledWith('s1', 'tab-vp', 390, 844, {
      deviceScaleFactor: 2,
      mobile: true,
      pinned: true,
    });

    const pageIdMatch = /pageId=(\S+?)（/.exec(textOf(newRes));
    const pageId = pageIdMatch?.[1] ?? '';
    expect(pageId).toBeTruthy();

    agentActivateTab.mockClear();
    const showRes = await svc.execute('s1', 'show_page', { pageId });
    expect(showRes.isError).toBeUndefined();
    expect(agentActivateTab).toHaveBeenCalledWith('s1', 'tab-vp', { focus: false });
    const showParsed = JSON.parse(textOf(showRes)) as { activated: boolean; tabId: string; url: string; note?: string };
    expect(showParsed).toMatchObject({ activated: true, tabId: 'tab-vp', url: 'https://vp.example/' });

    // popped 且最小化/不可见时，note 必须准确反映独立弹出窗未强制恢复以防抢焦（而非误报面板未展开）
    agentActivateTab.mockReturnValueOnce({ ok: true, visible: false, popped: true });
    const showPoppedHidden = await svc.execute('s1', 'show_page', { pageId });
    expect(showPoppedHidden.isError).toBeUndefined();
    const showPoppedParsed = JSON.parse(textOf(showPoppedHidden)) as { visible: boolean; popped: boolean; note?: string };
    expect(showPoppedParsed).toMatchObject({ visible: false, popped: true });
    expect(showPoppedParsed.note).toMatch(/独立弹出窗口|popped-out browser window/);

    // new_page({ foreground: true }) 当 visible:false 时同步按 popped 区分 fgNote（F4）
    const pCollapsed = builtinPage('builtin-wc-fg-collapsed', 'https://collapsed.example/');
    pages.push(pCollapsed);
    agentNewTab.mockImplementationOnce(async () => ({ targetId: pCollapsed.targetId, tabId: 'tab-fg-collapsed' }));
    agentActivateTab.mockReturnValueOnce({ ok: true, visible: false, popped: false });
    const fgCollapsedRes = await svc.execute('s1', 'new_page', { url: 'https://collapsed.example/', foreground: true });
    expect(fgCollapsedRes.isError).toBeUndefined();
    expect(textOf(fgCollapsedRes)).toMatch(/内置浏览器面板当前未展开|built-in browser panel is collapsed/);

    const pPopped = builtinPage('builtin-wc-fg-popped', 'https://popped.example/');
    pages.push(pPopped);
    agentNewTab.mockImplementationOnce(async () => ({ targetId: pPopped.targetId, tabId: 'tab-fg-popped' }));
    agentActivateTab.mockReturnValueOnce({ ok: true, visible: false, popped: true });
    const fgPoppedRes = await svc.execute('s1', 'new_page', { url: 'https://popped.example/', foreground: true });
    expect(fgPoppedRes.isError).toBeUndefined();
    expect(textOf(fgPoppedRes)).toMatch(/独立弹出窗口|popped-out browser window/);

    const vpRes = await svc.execute('s1', 'set_viewport', {
      width: 1024,
      height: 768,
      deviceScaleFactor: 2,
      mobile: true,
    });
    expect(vpRes.isError).toBeUndefined();
    expect(cdpSend).toHaveBeenCalledWith('Emulation.setDeviceMetricsOverride', {
      width: 1024,
      height: 768,
      deviceScaleFactor: 2,
      mobile: true,
      screenWidth: 1024,
      screenHeight: 768,
    });
    const vpParsed = JSON.parse(textOf(vpRes)) as { width: number; height: number; innerWidth: number; innerHeight: number; appliedTo: string; visible: boolean; env: { innerWidth: number } };
    expect(vpParsed).toMatchObject({ width: 1024, height: 768, innerWidth: 1024, innerHeight: 768, appliedTo: "agent", visible: false, env: { innerWidth: 1024 } });
  });

  it('new_page({ isolatedContext }) 在 builtin 多页模式下透传隔离分区参数给 agentNewTab', async () => {
    const { svc, pages } = harness();
    agentNewTab.mockResolvedValueOnce({ targetId: 'builtin-wc-iso', tabId: 'tab-iso' });
    pages.push(builtinPage('builtin-wc-iso', 'about:blank'));

    const res = await svc.execute('s1', 'new_page', {
      url: 'https://iso.example/',
      isolatedContext: 'alice',
    });
    expect(res.isError).toBeUndefined();
    expect(agentNewTab).toHaveBeenCalledWith('s1', expect.any(String), { isolatedContext: 'alice' });
  });

  it('BrowserService.toolRunHost 接线 clearViewportOverride：emulate reset:["viewport"] 清空 pinned 与 CDP 覆写并恢复后台视口', async () => {
    const { svc, pages, ctx } = harness();
    agentViewReady.mockReturnValue(false);
    const p = builtinPage('builtin-emulate-reset', 'https://vp.example/');
    const cdpSession = fakeCdpSession(p);
    const cdpSend = vi.spyOn(cdpSession, 'send');
    p.ctx = { newCDPSession: async () => cdpSession };
    const origNewCdp = ctx.newCDPSession;
    ctx.newCDPSession = async (candidate: FakePage) => (candidate === p ? cdpSession : origNewCdp(candidate));
    pages.push(p);
    agentListTabs.mockReturnValue([
      {
        targetId: p.targetId,
        tabId: 'tab-emulate',
        epoch: 1,
        sessionId: 's1',
        webContentsId: 77,
        url: 'https://vp.example/',
        title: 'VP',
        owner: 'agent',
        active: false,
      },
    ]);

    const setRes = await svc.execute('s1', 'emulate', {
      viewport: { width: 390, height: 844, mobile: true },
    });
    expect(setRes.isError).toBeUndefined();
    expect(agentSetBackgroundViewport).toHaveBeenCalledWith('s1', 'tab-emulate', 390, 844, expect.objectContaining({ pinned: true }));

    cdpSend.mockClear();
    agentClearBackgroundViewport.mockClear();
    agentSetBackgroundViewport.mockClear();

    const resetRes = await svc.execute('s1', 'emulate', { reset: ['viewport'] });
    expect(resetRes.isError).toBeUndefined();
    expect(cdpSend).toHaveBeenCalledWith('Emulation.clearDeviceMetricsOverride');
    expect(agentClearBackgroundViewport).toHaveBeenCalledWith('s1', 'tab-emulate');
    expect(agentSetBackgroundViewport).toHaveBeenCalledWith('s1', 'tab-emulate', 1920, 1080);
  });

  it('list_pages 脱敏敏感 query 且 emulate({ viewport: null }) 真实透传 clearViewportOverride', async () => {
    const { svc, pages } = harness();
    agentViewReady.mockReturnValue(false);
    agentClearBackgroundViewport.mockReset();
    const p = builtinPage('builtin-agent-sec', 'https://auth.example/cb?token=SECRET_TOK&page=1');
    p.ctx = { newCDPSession: async () => fakeCdpSession(p) };
    pages.push(p);
    agentListTabs.mockReturnValue([
      {
        targetId: 'builtin-agent-sec',
        tabId: 'tab-sec',
        epoch: 1,
        sessionId: 's1',
        webContentsId: 99,
        url: 'https://auth.example/cb?token=SECRET_TOK&page=1',
        title: 'Auth',
        owner: 'agent',
        active: false,
      },
    ]);

    const listRes = await svc.execute('s1', 'list_pages', {});
    expect(textOf(listRes)).not.toContain('SECRET_TOK');
    expect(textOf(listRes)).toContain('page=1');

    const emRes = await svc.execute('s1', 'emulate', { viewport: null });
    expect(emRes.isError, textOf(emRes)).toBeUndefined();
    expect(agentClearBackgroundViewport).toHaveBeenCalledWith('s1', 'tab-sec');
  });

  it('显式 select_page 选中 user tab 后面板收起，就地应用 lastKnownViewport 不切走状态；list_pages 展示 frozen 标签', async () => {
    const { svc, pages } = harness();
    agentViewReady.mockReturnValue(true);
    agentLastKnownViewport.mockReturnValue({ width: 960, height: 640 });
    const pUser = builtinPage('builtin-user-stay', 'https://app.example/dashboard');
    pages.push(pUser);
    ensureAgentTab.mockResolvedValue({ targetId: 'builtin-user-stay' });
    agentListTabs.mockImplementation((_sid: string, opts?: { includeFrozen?: boolean }) => [
      {
        targetId: 'builtin-user-stay',
        tabId: 'tab-u',
        epoch: 1,
        sessionId: 's1',
        webContentsId: 50,
        url: 'https://app.example/dashboard',
        title: 'Dash',
        owner: 'user',
        active: true,
        visible: true,
      },
      ...(opts?.includeFrozen
        ? [
            {
              targetId: 'frozen:tab-f',
              tabId: 'tab-f',
              epoch: 1,
              sessionId: 's1',
              webContentsId: 0,
              url: 'https://frozen.example/',
              title: 'Frozen',
              owner: 'user' as const,
              active: false,
              visible: false,
              frozen: true,
              ready: false,
            },
          ]
        : []),
    ]);

    await svc.execute('s1', 'snapshot', {});
    const listRes = await svc.execute('s1', 'list_pages', {});
    const listJson = JSON.parse(textOf(listRes)) as Array<{ tabId: string; ready: boolean; frozen?: boolean; pageId?: string }>;
    const frozenRow = listJson.find((r) => r.tabId === 'tab-f');
    expect(frozenRow).toMatchObject({ tabId: 'tab-f', ready: false, frozen: true });

    const userPid = listJson.find((r) => r.tabId === 'tab-u')!.pageId!;
    const selRes = await svc.execute('s1', 'select_page', { pageId: userPid });
    expect(selRes.isError).toBeUndefined();

    // 面板中途收起：不得新建空白 agent tab 替换，而是把 user tab 就地切入 lastKnownViewport
    agentViewReady.mockReturnValue(false);
    agentNewTab.mockClear();
    agentSetBackgroundViewport.mockClear();
    const clickRes = await svc.execute('s1', 'click_at', { x: 10, y: 10, space: 'css' });
    expect(clickRes.isError).toBeUndefined();
    expect(agentNewTab).not.toHaveBeenCalled();
    expect(agentSetBackgroundViewport).toHaveBeenCalledWith('s1', 'tab-u', 960, 640, { pinned: true });
  });
});

describe('内置浏览器 1920x1080 默认视口与目标分流（B1/B2/B3）', () => {
  beforeEach(() => {
    ensureAgentTab.mockReset();
    agentViewReady.mockReset();
    agentViewReady.mockReturnValue(true);
    onAgentViewReady.mockReset();
    onAgentViewReady.mockReturnValue(() => undefined);
    agentListTabs.mockReset();
    agentListTabs.mockReturnValue([]);
    agentNewTab.mockReset();
    agentCloseTab.mockReset();
    closeAgentTabs.mockReset();
    agentMountZeroBounds.mockReset();
    agentSetBackgroundViewport.mockReset();
    agentClearBackgroundViewport.mockReset();
    agentLastKnownViewport.mockReset();
    agentLastKnownViewport.mockReturnValue(null);
    agentActivateTab.mockReset();
    agentActivateTab.mockReturnValue({ ok: true, visible: true, popped: false });
  });

  it('侧栏展开且用户页非空白时：navigate_page 独立建 1920x1080 agent tab，不抢用户页；后续 snapshot 粘滞在 agent tab', async () => {
    const { svc, pages } = harness();
    const user = builtinPage('builtin-user-1', 'https://docs.example/');
    const agent = builtinPage('builtin-agent-1', 'about:blank');
    pages.push(user, agent);
    const tabs: Array<{ targetId: string; tabId: string; epoch: number; sessionId: string; webContentsId: number; url: string; title: string; owner: 'user' | 'agent'; active: boolean }> = [
      { targetId: user.targetId, tabId: 'tab-user', epoch: 1, sessionId: 's1', webContentsId: 1, url: 'https://docs.example/', title: 'Docs', owner: 'user', active: true },
    ];
    agentListTabs.mockImplementation(() => tabs);
    agentNewTab.mockImplementation(async () => {
      tabs.push({ targetId: agent.targetId, tabId: 'tab-agent', epoch: 1, sessionId: 's1', webContentsId: 2, url: 'about:blank', title: 'Agent', owner: 'agent', active: false });
      return { targetId: agent.targetId, tabId: 'tab-agent' };
    });

    const nav = await svc.execute('s1', 'navigate_page', { url: 'https://preview.example/' });
    expect(nav.isError).toBeUndefined();
    expect(ensureAgentTab).not.toHaveBeenCalled();
    expect(agentNewTab).toHaveBeenCalledTimes(1);
    expect(agentSetBackgroundViewport).toHaveBeenCalledWith('s1', 'tab-agent', 1920, 1080);
    expect(user.gotoCalls).toEqual([]);
    expect(agent.gotoCalls).toEqual(['https://preview.example/']);

    // 粘滞不漂移：后续 snapshot 仍在 agent tab，不切回用户 tab
    (agent as unknown as { evaluate: unknown }).evaluate = () => ({ title: 'Preview', url: 'https://preview.example/', tree: [] });
    const snap = await svc.execute('s1', 'snapshot', {});
    expect(snap.isError).toBeUndefined();
    const activeRef = (svc as unknown as { pages: Map<string, { page?: unknown }> }).pages.get('s1');
    expect(activeRef?.page).toBe(agent);
  });

  it('侧栏展开时 snapshot 自动绑定活动 user tab；用户手动切到另一 tab 后重新规划不操作后台旧页', async () => {
    const { svc, pages } = harness();
    const u1 = builtinPage('builtin-u1', 'https://u1.example/');
    const u2 = builtinPage('builtin-u2', 'https://u2.example/');
    pages.push(u1, u2);
    let activeUser = 'u1';
    agentListTabs.mockImplementation(() =>
      activeUser === 'u1'
        ? [{ targetId: u1.targetId, tabId: 'tab-u1', epoch: 1, sessionId: 's1', webContentsId: 1, url: 'https://u1.example/', title: 'U1', owner: 'user' as const, active: true }]
        : [{ targetId: u2.targetId, tabId: 'tab-u2', epoch: 1, sessionId: 's1', webContentsId: 2, url: 'https://u2.example/', title: 'U2', owner: 'user' as const, active: true }],
    );

    const s1 = await svc.execute('s1', 'snapshot', {});
    expect(s1.isError).toBeUndefined();
    expect((svc as unknown as { pages: Map<string, { page?: unknown }> }).pages.get('s1')?.page).toBe(u1);

    // 用户切到 tab-u2：tab-u1 被移出活动用户 tab，自动绑定应重规划到 u2
    activeUser = 'u2';
    const s2 = await svc.execute('s1', 'snapshot', {});
    expect(s2.isError).toBeUndefined();
    expect((svc as unknown as { pages: Map<string, { page?: unknown }> }).pages.get('s1')?.page).toBe(u2);
  });

  it('verify_page(matrix) 从用户非空白页分流到 1920x1080 agent tab，单次 verify 返回 viewport 证据', async () => {
    const { svc, pages, ctx } = harness();
    const user = builtinPage('builtin-u', 'https://user.example/');
    const agent = new FakePage('builtin-agent-v', {
      url: 'https://user.example/',
      evaluate: (fn) => {
        if (typeof fn === 'string' && fn.includes('innerWidth')) {
          return { pageVisible: true, innerWidth: 1920, innerHeight: 1080, devicePixelRatio: 1, readyState: 'complete' };
        }
        return true;
      },
    });
    agent.ctx = { newCDPSession: async () => fakeCdpSession(agent) };
    const origCdp = ctx.newCDPSession;
    ctx.newCDPSession = async (candidate: FakePage) => (candidate === agent ? fakeCdpSession(agent) : origCdp(candidate));
    pages.push(user, agent);
    agentListTabs.mockReturnValue([
      { targetId: user.targetId, tabId: 'tab-u', epoch: 1, sessionId: 's1', webContentsId: 1, url: 'https://user.example/', title: 'U', owner: 'user', active: true },
      { targetId: agent.targetId, tabId: 'tab-a', epoch: 1, sessionId: 's1', webContentsId: 2, url: 'https://user.example/', title: 'A', owner: 'agent', active: false },
    ]);

    const matrixRes = await svc.execute('s1', 'verify_page', {
      timeoutMs: 0,
      checks: [{ kind: 'url_matches', pattern: 'user.example' }],
      matrix: [{ width: 390, height: 844 }],
    });
    expect(matrixRes.isError).toBeUndefined();
    expect((svc as unknown as { pages: Map<string, { page?: unknown }> }).pages.get('s1')?.page).toBe(agent);

    const singleRes = await svc.execute('s1', 'verify_page', {
      timeoutMs: 0,
      checks: [{ kind: 'url_matches', pattern: 'user.example' }],
    });
    const parsed = JSON.parse(textOf(singleRes)) as { passed: boolean; viewport?: { width: number; height: number } };
    expect(parsed.passed).toBe(true);
    expect(parsed.viewport).toEqual({ width: 1920, height: 1080, deviceScaleFactor: 1 });

    // set_viewport 自定义 1024x768 后再跑 verify_page(matrix) → finally 必须恢复 1024x768 而非重置回 1920x1080
    await svc.execute('s1', 'set_viewport', { width: 1024, height: 768 });
    agentSetBackgroundViewport.mockClear();
    const matrixAfterSetVp = await svc.execute('s1', 'verify_page', {
      timeoutMs: 0,
      checks: [{ kind: 'url_matches', pattern: 'user.example' }],
      matrix: [{ width: 390, height: 844 }],
    });
    expect(matrixAfterSetVp.isError).toBeUndefined();
    expect(agentSetBackgroundViewport).toHaveBeenLastCalledWith('s1', 'tab-a', 1024, 768, {
      deviceScaleFactor: 1,
      mobile: false,
      pinned: true,
    });
  });

  it('审批等待期间用户切走活动 tab（inspect / mock_route）必须 fail-closed 拒绝执行', async () => {
    const store = { get: () => ({ browserUse: { enabled: true, mode: 'builtin', warmStart: true, navWhitelist: [], agentTabs: true, devtoolsReadPolicy: 'ask' }, claudeMcpConfig: '' }) };
    const svc = new BrowserService(store as never, undefined);
    (svc as unknown as { status: string }).status = 'running';
    const u1 = builtinPage('builtin-u1', 'https://a.example/');
    const u2 = builtinPage('builtin-u2', 'https://b.example/');
    const pages = [u1, u2];
    (svc as unknown as { pwBrowser: unknown }).pwBrowser = {
      isConnected: () => true,
      contexts: () => [{ pages: () => pages, newPage: vi.fn(), newCDPSession: async (p: FakePage) => fakeCdpSession(p) }],
      close: async () => {},
    };
    const send = vi.fn();
    svc.attach({ send, isDestroyed: () => false } as never);
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'default', root: '' })) as never);

    let active: 'u1' | 'u2' = 'u1';
    agentListTabs.mockImplementation(() =>
      active === 'u1'
        ? [{ targetId: u1.targetId, tabId: 'tab-u1', epoch: 1, sessionId: 's1', webContentsId: 1, url: 'https://a.example/', title: 'A', owner: 'user', active: true }]
        : [{ targetId: u2.targetId, tabId: 'tab-u2', epoch: 1, sessionId: 's1', webContentsId: 2, url: 'https://b.example/', title: 'B', owner: 'user', active: true }],
    );

    const pendingInspect = svc.execute('s1', 'get_console', {});
    await vi.waitFor(() => expect(approvalIds(send)).toHaveLength(1));
    // 用户切走至 u2 后才批准 → 拒绝执行
    active = 'u2';
    svc.answerPermission(approvalIds(send)[0]!, 'allow');
    const inspectRes = await pendingInspect;
    expect(inspectRes.isError).toBe(true);
    expect(textOf(inspectRes)).toContain('已变化');

    // 先在 u1 完成首次只读绑定，再发起 mock_route；审批等待期间用户切走至 u2 → 同样必须 fail-closed 拒绝执行
    active = 'u1';
    (u1 as unknown as { evaluate: unknown }).evaluate = () => ({ title: 'A', url: 'https://a.example/', tree: [] });
    await svc.execute('s1', 'snapshot', {});
    const beforeMockCount = approvalIds(send).length;
    const pendingMock = svc.execute('s1', 'mock_route', { urlPattern: 'https://a.example/api', body: '{}' });
    await vi.waitFor(() => expect(approvalIds(send)).toHaveLength(beforeMockCount + 1));
    active = 'u2';
    svc.answerPermission(approvalIds(send).at(-1)!, 'allow');
    const mockRes = await pendingMock;
    expect(mockRes.isError).toBe(true);
    expect(textOf(mockRes)).toContain('已变化');
  });

  it('关闭当前 agent tab 或 turnEnded 后，下一写/读工具重建 agent tab，绝不静默接管旁观 user tab', async () => {
    const { svc, pages } = harness();
    const user = builtinPage('builtin-user', 'https://user.example/');
    const agent1 = builtinPage('builtin-agent-1', 'https://agent.example/');
    const agent2 = builtinPage('builtin-agent-2', 'https://agent2.example/');
    const agent3 = builtinPage('builtin-agent-3', 'https://agent3.example/');
    pages.push(user, agent1, agent2, agent3);
    const tabs = [
      { targetId: agent1.targetId, tabId: 'tab-agent-1', epoch: 1, sessionId: 's1', webContentsId: 2, url: 'https://agent.example/', title: 'A1', owner: 'agent' as const, active: false },
      { targetId: user.targetId, tabId: 'tab-user', epoch: 1, sessionId: 's1', webContentsId: 1, url: 'https://user.example/', title: 'U', owner: 'user' as const, active: true },
    ];
    agentListTabs.mockImplementation(() => tabs);
    agentCloseTab.mockImplementation(async (_sid, tabId) => {
      const idx = tabs.findIndex((t) => t.tabId === tabId);
      if (idx >= 0) tabs.splice(idx, 1);
      return true;
    });
    let seq = 1;
    agentNewTab.mockImplementation(async () => {
      seq++;
      const nextPage = seq === 2 ? agent2 : agent3;
      const nextTabId = `tab-agent-${seq}`;
      tabs.push({
        targetId: nextPage.targetId,
        tabId: nextTabId,
        epoch: 1,
        sessionId: 's1',
        webContentsId: seq + 1,
        url: nextPage.currentUrl,
        title: `A${seq}`,
        owner: 'agent',
        active: false,
      });
      return { targetId: nextPage.targetId, tabId: nextTabId };
    });
    closeAgentTabs.mockImplementation(() => {
      for (let i = tabs.length - 1; i >= 0; i--) {
        if (tabs[i]!.owner === 'agent') tabs.splice(i, 1);
      }
    });

    await svc.execute('s1', 'navigate_page', { url: 'https://agent.example/work' });
    const listed = JSON.parse(textOf(await svc.execute('s1', 'list_pages', {}))) as Array<{ pageId: string; owner: string }>;
    const agentPid = listed.find((e) => e.owner === 'agent')!.pageId;

    const closed = await svc.execute('s1', 'close_page', { pageId: agentPid });
    expect(closed.isError).toBeUndefined();
    const refAfter = (svc as unknown as { pages: Map<string, { page?: unknown }> }).pages.get('s1');
    expect(refAfter?.page).toBeUndefined();

    // 1) close_page 后立即调 click：必须新建 agent2，绝不点击旁观的 user tab
    const clickAfterClose = await svc.execute('s1', 'click', { selector: '#submit' });
    expect(clickAfterClose.isError).toBeUndefined();
    expect(user.clickCalls).toHaveLength(0);
    expect(agent2.clickCalls).toHaveLength(1);
    expect(refAfter?.page).toBe(agent2);

    // 2) turnEnded 回收全部 agent tabs 后，下一回合直接调 click：同样必须新建 agent3，绝不误点 user tab
    svc.turnEnded('s1');
    expect(refAfter?.page).toBeUndefined();
    const clickAfterTurn = await svc.execute('s1', 'click', { selector: '#after-turn' });
    expect(clickAfterTurn.isError).toBeUndefined();
    expect(user.clickCalls).toHaveLength(0);
    expect(agent3.clickCalls).toHaveLength(1);
    expect(refAfter?.page).toBe(agent3);
  });

  it('Windows 反馈 #1：close_page/单页 close 保留 scope:"session" Mock；休眠 pageId 经 turnEnded 报明确 stale 原因（跨会话仍不可用）；无活动页 reload 不再静默开 about:blank', async () => {
    const { svc, pages } = harness();
    const agent1 = builtinPage('builtin-a1', 'https://app.example/calendar');
    const agent2 = builtinPage('builtin-a2', 'https://app.example/detail');
    pages.push(agent1, agent2);
    const tabs: Array<{
      targetId: string;
      tabId: string;
      epoch: number;
      sessionId: string;
      webContentsId: number;
      url: string;
      title: string;
      owner: 'user' | 'agent';
      active: boolean;
    }> = [
      { targetId: agent1.targetId, tabId: 'tab-a1', epoch: 1, sessionId: 's1', webContentsId: 10, url: agent1.currentUrl, title: 'Cal', owner: 'agent', active: false },
    ];
    agentListTabs.mockImplementation(() => tabs);
    agentCloseTab.mockImplementation(async (_sid, tabId) => {
      const idx = tabs.findIndex((t) => t.tabId === tabId);
      if (idx >= 0) tabs.splice(idx, 1);
      return true;
    });
    closeAgentTabs.mockImplementation(() => {
      tabs.length = 0;
    });

    await svc.execute('s1', 'navigate_page', { url: 'https://app.example/calendar' });
    const listed = JSON.parse(textOf(await svc.execute('s1', 'list_pages', {}))) as Array<{ pageId: string; owner: string }>;
    const pid1 = listed.find((e) => e.owner === 'agent')!.pageId;

    // 1) 注册 scope:"session" 与 scope:"page" Mock，然后关闭唯一 agent tab
    const regSess = await svc.execute('s1', 'mock_route', {
      ruleId: 'sess-keep',
      urlPattern: '/api/calendar',
      scope: 'session',
      body: '{"ok":true}',
    });
    expect(regSess.isError).toBeUndefined();
    const regPage = await svc.execute('s1', 'mock_route', {
      ruleId: 'page-drop',
      urlPattern: '/api/page-only',
      scope: 'page',
      body: '{"ok":true}',
    });
    expect(regPage.isError).toBeUndefined();

    const closed = await svc.execute('s1', 'close_page', { pageId: pid1 });
    expect(closed.isError).toBeUndefined();
    const mocksAfterClose = JSON.parse(textOf(await svc.execute('s1', 'list_mocks', {}))) as {
      mocks: Array<{ ruleId: string }>;
    };
    expect(mocksAfterClose.mocks.map((m) => m.ruleId)).toEqual(['sess-keep']);

    // 2) 无活动页时调用 reload：必须报 PAGE_RESET 错误，绝不自动新建 about:blank 标签页
    agentNewTab.mockClear();
    const reloadEmpty = await svc.execute('s1', 'reload', {});
    expect(reloadEmpty.isError).toBe(true);
    expect(textOf(reloadEmpty)).toContain('PAGE_RESET');
    expect(agentNewTab).not.toHaveBeenCalled();

    // 3) 跨进程导航旧 Page 销毁（id 进入休眠）后遭遇 turnEnded：
    //    原会话 select_page(旧 pageId) 拿到明确 stale 原因，其他会话仍返回 unavailable（I7）
    tabs.push({
      targetId: agent2.targetId,
      tabId: 'tab-a2',
      epoch: 1,
      sessionId: 's1',
      webContentsId: 11,
      url: agent2.currentUrl,
      title: 'Detail',
      owner: 'agent',
      active: false,
    });
    await svc.execute('s1', 'navigate_page', { url: 'https://app.example/detail' });
    const list2 = JSON.parse(textOf(await svc.execute('s1', 'list_pages', {}))) as Array<{ pageId: string; owner: string }>;
    const pid2 = list2.find((e) => e.owner === 'agent')!.pageId;
    // 模拟跨进程换代：Page 触发 close（ledger.release → dormant），随后回合结束回收 agent tabs
    await agent2.close();
    svc.turnEnded('s1');

    const ownSelect = await svc.execute('s1', 'select_page', { pageId: pid2 });
    expect(ownSelect.isError).toBe(true);
    expect(textOf(ownSelect)).toContain('回合结束');
    expect(textOf(ownSelect)).not.toContain('不存在或不属于本会话');

    const otherSelect = await svc.execute('s2', 'select_page', { pageId: pid2 });
    expect(otherSelect.isError).toBe(true);
    expect(textOf(otherSelect)).toContain('不存在或不属于本会话');
  });

  it('managed 模式保留 BUDGET.viewport（1280x800），不受 builtin 1080p 影响', async () => {
    vi.mocked(createBrowserHost).mockReturnValueOnce({
      mode: 'managed',
      running: true,
      setExitHook: vi.fn(),
      ensure: async () => 0,
      stop: vi.fn(),
    } as never);
    const store = { get: () => ({ browserUse: { enabled: true, mode: 'managed', warmStart: true, navWhitelist: [] }, claudeMcpConfig: '' }) };
    const svc = new BrowserService(store as never, undefined);
    (svc as unknown as { status: string }).status = 'running';
    const p = builtinPage('managed-p', 'about:blank');
    const setViewportSize = vi.fn(async () => undefined);
    (p as unknown as { setViewportSize: unknown }).setViewportSize = setViewportSize;
    (svc as unknown as { pwBrowser: unknown }).pwBrowser = {
      isConnected: () => true,
      contexts: () => [{ pages: () => [p], newPage: vi.fn(), newCDPSession: async () => fakeCdpSession(p) }],
      close: async () => {},
    };
    svc.attach({ send: vi.fn(), isDestroyed: () => false } as never);
    svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo', root: '' })) as never);

    await svc.execute('s1', 'snapshot', {});
    expect(setViewportSize).toHaveBeenCalledWith({ width: 1280, height: 800 });
  });

  it('Review 回归：单页跨进程换代保留 builtinTabViewports 与 userTabExplicit；turnEnded 清空末页桶状态；可见 tab 清除视口不重复发 clearDeviceMetricsOverride；chrome-error reload 不提前返回', async () => {
    const { svc, pages, ctx } = harness();
    const cdpSent: Array<{ page: FakePage; method: string; idx: number }> = [];
    let seq = 0;
    ctx.newCDPSession = async (p: FakePage) => {
      const base = fakeCdpSession(p);
      const origSend = base.send.bind(base);
      base.send = (async (method: string, params?: Record<string, unknown>) => {
        cdpSent.push({ page: p, method, idx: ++seq });
        return origSend(method, params);
      }) as never;
      return base;
    };

    const agent1 = builtinPage('nav-a1', 'https://app.example/one');
    const agent2 = builtinPage('nav-a2', 'https://other.example/two');
    const user1 = builtinPage('nav-u1', 'https://user.example/one');
    const user2 = builtinPage('nav-u2', 'https://user.example/two');
    for (const p of [agent1, agent2, user1, user2]) {
      p.context = () => ctx as never;
    }
    pages.push(agent1, agent2, user1, user2);
    const tabs: Array<{
      targetId: string;
      tabId: string;
      epoch: number;
      sessionId: string;
      webContentsId: number;
      url: string;
      title: string;
      owner: 'user' | 'agent';
      active: boolean;
    }> = [
      { targetId: agent1.targetId, tabId: 'tab-a1', epoch: 1, sessionId: 's1', webContentsId: 10, url: agent1.currentUrl, title: 'One', owner: 'agent', active: true },
      { targetId: user1.targetId, tabId: 'tab-u1', epoch: 1, sessionId: 's1', webContentsId: 11, url: user1.currentUrl, title: 'User', owner: 'user', active: false },
    ];
    agentListTabs.mockImplementation(() => tabs);

    // 1) 为单一 agent tab 设置钉住视口，然后模拟跨进程导航旧 Page close（tab 仍存活）
    await svc.execute('s1', 'navigate_page', { url: 'https://app.example/one' });
    await svc.execute('s1', 'set_viewport', { width: 390, height: 844 });
    const ref = (svc as unknown as { refFor: (id: string) => {
      page?: FakePage;
      builtinTabViewports?: Map<string, unknown>;
      userTabExplicit?: boolean;
      emulation?: unknown;
      pageTitle?: string;
    } }).refFor('s1');
    expect(ref.builtinTabViewports?.has('1:tab-a1')).toBe(true);

    // 单 tab 仅关掉 agent1 的 Page（tab-a1 仍在 tabs 中 → stillLiveTab=true）
    agent1.closeCalls = 0;
    agent1.emitClose();
    expect(ref.builtinTabViewports?.has('1:tab-a1')).toBe(true);

    // 新 Page agent2 接替同一 tab-a1 → 必须重放保留的 390x844 钉住视口
    tabs[0] = { ...tabs[0]!, targetId: agent2.targetId, url: agent2.currentUrl };
    await svc.execute('s1', 'snapshot', {});
    expect(ref.page).toBe(agent2);
    expect(agentSetBackgroundViewport).toHaveBeenCalledWith(
      's1',
      'tab-a1',
      390,
      844,
      expect.objectContaining({ pinned: true }),
    );

    // 2) visible builtin tab 重置 viewport 时：clearViewportOverride 在 agentClearBackgroundViewport 返回 true 时不追加尾部 Emulation.clearDeviceMetricsOverride
    cdpSent.length = 0;
    agentClearBackgroundViewport.mockReturnValue(true);
    const clrIdxStart = seq;
    await svc.execute('s1', 'emulate', { reset: ['viewport'] });
    const clrMetricCalls = cdpSent.filter((c) => c.idx > clrIdxStart && c.method === 'Emulation.clearDeviceMetricsOverride');
    expect(clrMetricCalls).toHaveLength(1);
    agentClearBackgroundViewport.mockReset();

    // 3) turnEnded 清 ref.page 后 closeAgentTabs 关闭唯一 agent tab：onPageGone 必须清理 builtinTabViewports 桶与 emulation 状态
    await svc.execute('s1', 'set_viewport', { width: 412, height: 915 });
    await svc.execute('s1', 'emulate', { colorScheme: 'dark' });
    expect(ref.emulation).toBeDefined();
    tabs.splice(0, 1); // 移除 tab-a1
    closeAgentTabs.mockImplementationOnce(() => {
      void agent2.close();
    });
    svc.turnEnded('s1');
    await Promise.resolve();
    expect(ref.builtinTabViewports?.has('1:tab-a1')).toBe(false);
    expect(ref.emulation).toBeUndefined();

    // 4) 显式 select_page 选中 user tab 后跨进程换代：userTabExplicit 保持 true
    const listedUser = JSON.parse(textOf(await svc.execute('s1', 'list_pages', {}))) as Array<{ pageId: string; owner: string }>;
    const userPid = listedUser.find((e) => e.owner === 'user')!.pageId;
    await svc.execute('s1', 'select_page', { pageId: userPid });
    expect(ref.userTabExplicit).toBe(true);
    user1.emitClose();
    expect(ref.userTabExplicit).toBe(true);

    // 5) chrome-error:// 页面 reload 时 reloadResolvingLostLifecycle 不得凭旧 chrome-error 文档提前返回
    let reloadResolved = false;
    let resolveReload!: () => void;
    const errPage = new FakePage('chrome-err', {
      url: 'chrome-error://chromewebdata/',
      evaluate: () => ({ href: 'chrome-error://chromewebdata/', rs: 'complete', ageMs: 5_000 }),
    });
    errPage.reload = vi.fn(
      () =>
        new Promise<void>((r) => {
          resolveReload = () => {
            reloadResolved = true;
            r();
          };
        }),
    );
    const reloading = reloadResolvingLostLifecycle(errPage as never, 5_000, 'commit');
    await new Promise((r) => setTimeout(r, 150));
    expect(reloadResolved).toBe(false);
    resolveReload();
    await reloading;
    expect(reloadResolved).toBe(true);
  });

  it('select_page 解冻冻结 builtin 页签时传 { focus: false }，绝不抢占独立窗焦点', async () => {
    const { svc, pages } = harness();
    const user = builtinPage('builtin-u-live', 'https://u.example/');
    const frozenBefore = builtinPage('builtin-frozen-1', 'https://frozen.example/');
    const frozenThawed = builtinPage('builtin-frozen-2', 'https://frozen.example/');
    pages.push(user, frozenBefore);
    let frozen = false;
    let thawed = false;
    agentListTabs.mockImplementation((_sid?: string, opts?: { includeFrozen?: boolean }) => [
      {
        targetId: user.targetId,
        tabId: 'tab-u',
        epoch: 1,
        sessionId: 's1',
        webContentsId: 1,
        url: 'https://u.example/',
        title: 'User',
        owner: 'user' as const,
        active: true,
      },
      ...(!frozen
        ? [
            {
              targetId: thawed ? frozenThawed.targetId : frozenBefore.targetId,
              tabId: 'tab-frozen',
              epoch: 1,
              sessionId: 's1',
              webContentsId: 9,
              url: 'https://frozen.example/',
              title: 'Frozen',
              owner: 'user' as const,
              active: false,
            },
          ]
        : opts?.includeFrozen
          ? [
              {
                targetId: 'frozen:tab-frozen',
                tabId: 'tab-frozen',
                epoch: 1,
                sessionId: 's1',
                webContentsId: 0,
                url: 'https://frozen.example/',
                title: 'Frozen',
                owner: 'user' as const,
                active: false,
                frozen: true,
                ready: false,
              },
            ]
          : []),
    ]);

    await svc.execute('s1', 'snapshot', {});
    const listed = JSON.parse(textOf(await svc.execute('s1', 'list_pages', {}))) as Array<{ tabId?: string; pageId?: string }>;
    const frozenPageId = listed.find((t) => t.tabId === 'tab-frozen')?.pageId;
    expect(frozenPageId).toBeTruthy();

    // 模拟用户页签冻结：旧 view 销毁，但 (epoch=1, tabId='tab-frozen') 休眠 pageId 仍归本会话
    frozen = true;
    frozenBefore.emitClose();
    agentActivateTab.mockImplementationOnce(() => {
      frozen = false;
      thawed = true;
      pages.push(frozenThawed);
      return { ok: true, visible: false, popped: true };
    });

    agentActivateTab.mockClear();
    const res = await svc.execute('s1', 'select_page', { pageId: frozenPageId });
    expect(res.isError).toBeUndefined();
    expect(agentActivateTab).toHaveBeenCalledWith('s1', 'tab-frozen', { focus: false });
  });

  it('select_page 对仍在台账中但刚标记 frozen 的 builtin 页签解冻时同样传 { focus: false }', async () => {
    const { svc, pages } = harness();
    const live = builtinPage('builtin-live-freeze', 'https://live.example/');
    const thawed = builtinPage('builtin-live-thawed', 'https://live.example/');
    pages.push(live);
    let frozen = false;
    let swapped = false;
    agentListTabs.mockImplementation((_sid?: string, opts?: { includeFrozen?: boolean }) =>
      !frozen
        ? [
            {
              targetId: swapped ? thawed.targetId : live.targetId,
              tabId: 'tab-live-fr',
              epoch: 2,
              sessionId: 's1',
              webContentsId: 12,
              url: 'https://live.example/',
              title: 'Live',
              owner: 'user' as const,
              active: true,
            },
          ]
        : opts?.includeFrozen
          ? [
              {
                targetId: 'frozen:tab-live-fr',
                tabId: 'tab-live-fr',
                epoch: 2,
                sessionId: 's1',
                webContentsId: 0,
                url: 'https://live.example/',
                title: 'Live',
                owner: 'user' as const,
                active: false,
                frozen: true,
                ready: false,
              },
            ]
          : [],
    );

    await svc.execute('s1', 'snapshot', {});
    const listed = JSON.parse(textOf(await svc.execute('s1', 'list_pages', {}))) as Array<{ tabId?: string; pageId?: string }>;
    const pid = listed.find((t) => t.tabId === 'tab-live-fr')?.pageId;
    expect(pid).toBeTruthy();

    // 不触发 emitClose，直接标 frozen=true：命中 resolvePage 活跃台账解冻分支
    frozen = true;
    agentActivateTab.mockImplementationOnce(() => {
      frozen = false;
      swapped = true;
      pages.push(thawed);
      live.emitClose();
      return { ok: true, visible: true, popped: false };
    });

    agentActivateTab.mockClear();
    const res = await svc.execute('s1', 'select_page', { pageId: pid });
    expect(res.isError).toBeUndefined();
    expect(agentActivateTab).toHaveBeenCalledWith('s1', 'tab-live-fr', { focus: false });
  });
});
