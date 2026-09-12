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
 * electron / playwright-core / hostFactory / logger 全部 mock，page 层用轻量 fake。
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => mkdtempSync(join(tmpdir(), 'cyberslots-browser-builtin-test-')) },
}));

vi.mock('playwright-core', () => ({ chromium: { connectOverCDP: vi.fn() } }));

const ensureAgentTab = vi.fn<(sessionId: string, root: string) => Promise<{ targetId: string } | null>>();
const agentViewReady = vi.fn<(sessionId: string) => boolean>();
const onAgentViewReady = vi.fn<(sessionId: string, cb: () => void) => () => void>();
const agentListTabs = vi.fn<(sessionId: string) => Array<{ targetId: string; tabId: string; sessionId: string; webContentsId: number; url: string; title: string; owner: 'user' | 'agent'; active: boolean }>>();
const agentNewTab = vi.fn<(sessionId: string, root: string) => Promise<{ targetId: string; tabId: string } | null>>();
const agentCloseTab = vi.fn<(sessionId: string, tabId: string) => Promise<boolean>>();
const closeAgentTabs = vi.fn<(sessionId: string) => void>();
const agentMountZeroBounds = vi.fn<(sessionId: string, tabId: string) => void>();
const agentSetBackgroundViewport = vi.fn<(sessionId: string, tabId: string, width: number, height: number) => void>();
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
  })),
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { BrowserService } from './BrowserService';
import { log } from '../log/logger';

type Send = ReturnType<typeof vi.fn>;

interface ToolResultWire {
  content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>;
  isError?: boolean;
}

class FakePage {
  closed = false;
  readonly gotoCalls: string[] = [];
  readonly clickCalls: Array<{ selector?: string; options?: { force?: boolean } }> = [];
  closeCalls = 0;
  private readonly handlers = new Map<string, () => void>();

  constructor(
    readonly targetId: string,
    readonly currentUrl: string,
  ) {}

  isClosed(): boolean {
    return this.closed;
  }
  url(): string {
    return this.currentUrl;
  }
  async title(): Promise<string> {
    return `${this.targetId}-title`;
  }
  on(ev: string, cb: () => void): void {
    this.handlers.set(ev, cb);
  }
  off(): void {}
  async goto(url: string): Promise<void> {
    this.gotoCalls.push(url);
  }
  async setViewportSize(): Promise<void> {}
  async screenshot(): Promise<Buffer> {
    return Buffer.from('jpeg-bytes');
  }
  async evaluate(): Promise<unknown> {
    return true; // builtin 页可用性探测（isPageOperational）
  }
  waitForNavigation(): Promise<never> {
    return new Promise(() => {});
  }
  readonly mouse = { wheel: async (): Promise<void> => {} };
  async click(selector?: string, options?: { force?: boolean }): Promise<void> {
    this.clickCalls.push({ selector, options });
  }
  async fill(): Promise<void> {}
  async $eval(): Promise<null> {
    return null;
  }
  async close(): Promise<void> {
    this.closeCalls++;
    this.closed = true;
    this.handlers.get('close')?.();
  }
}

/** goto 永不 settle 的页面：模拟内置宿主跨域重定向链丢 Page.lifecycleEvent ——
 *  playwright 的 domcontentloaded 档位永远不满足（2026-08-22 sample-web 会话回归）。 */
class LostLifecyclePage extends FakePage {
  constructor(targetId: string) {
    super(targetId, 'https://slow.example/ui');
  }
  override goto(url: string): Promise<void> {
    this.gotoCalls.push(url);
    return new Promise<void>(() => {}); // 永不 settle：domcontentloaded 档位永远不满足
  }
  override async evaluate(script?: string): Promise<unknown> {
    if (typeof script === 'string' && script.includes('readyState')) {
      // 文档就绪探针：新文档已落在目标 host 且 complete
      return { href: 'https://slow.example/ui/', rs: 'complete', ageMs: 0 };
    }
    return true; // builtin 页可用性探测（isPageOperational）
  }
}

interface Harness {
  svc: BrowserService;
  send: Send;
  pages: FakePage[];
  ctx: { pages: () => FakePage[]; newPage: Send; newCDPSession: (p: FakePage) => Promise<unknown> };
}
/** 页面级 CDP 会话 fake：Target.getTargetInfo 回读该页的桥 targetId（映射唯一通道）。 */
function fakeCdpFor(page: FakePage): { send: (m: string) => Promise<unknown>; detach: () => Promise<void> } {
  return {
    send: async (m: string) => (m === 'Target.getTargetInfo' ? { targetInfo: { targetId: page.targetId } } : {}),
    detach: async () => {},
  };
}

function harness(): Harness {
  const store = { get: () => ({ browserUse: { enabled: true, mode: 'builtin', warmStart: true, navWhitelist: [], agentTabs: true, devtoolsReadPolicy: 'ask' }, claudeMcpConfig: '' }) };
  const svc = new BrowserService(store as never, undefined);
  (svc as unknown as { status: string }).status = 'running';
  const pages: FakePage[] = [];
  const ctx = {
    pages: () => pages.filter((p) => !p.closed),
    newPage: vi.fn(async () => {
      throw new Error('builtin 模式绝不应 newPage（Target.createTarget 桥层恒拒）');
    }),
    newCDPSession: async (p: FakePage) => fakeCdpFor(p),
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
    hostStop.mockReset();
  });

  it('getState 携带 builtin 模式（面板提示用）', () => {
    const { svc } = harness();
    expect(svc.getState().mode).toBe('builtin');
  });

  it('面板不可见 → 静默改用 agent 后台 tab（不请求面板、不等待视图）', async () => {
    const { svc, pages } = harness();
    agentViewReady.mockReturnValue(false);
    agentListTabs.mockReturnValue([]);
    agentNewTab.mockImplementation(async (sessionId: string) => {
      const p = new FakePage(`builtin-agent-${sessionId}`, 'about:blank');
      pages.push(p);
      agentListTabs.mockReturnValue([
        {
          targetId: p.targetId,
          tabId: 'tab-agent',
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
    expect(agentSetBackgroundViewport).toHaveBeenCalledWith('s1', 'tab-agent', 1280, 800);
    const page = pages.find((p) => p.targetId === 'builtin-agent-s1')!;
    expect(page.gotoCalls).toEqual(['https://a.example/']);
  });

  it('面板不可见且已有 agent 后台 tab → 复用，不新建、不碰用户活动 tab', async () => {
    const { svc, pages } = harness();
    agentViewReady.mockReturnValue(false);
    const agentPage = new FakePage('builtin-agent-s1', 'https://agent.example/');
    pages.push(agentPage);
    agentListTabs.mockReturnValue([
      {
        targetId: 'builtin-agent-s1',
        tabId: 'tab-agent',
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
      const p = new FakePage(`builtin-agent-${sessionId}`, 'about:blank');
      pages.push(p);
      agentListTabs.mockReturnValue([
        {
          targetId: p.targetId,
          tabId: 'tab-agent',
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
    const userPage = new FakePage('builtin-user-s1', 'https://user.example/start');
    pages.push(userPage);
    const userTarget = {
      targetId: userPage.targetId,
      tabId: 'tab-user',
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
    await svc.execute('s1', 'navigate_page', { url: 'https://first.example/' });
    expect(userPage.gotoCalls).toEqual(['https://first.example/']);

    // 面板收起：用户页转 0×0 不可继续 → 下一次动作静默转 agent 后台页
    agentViewReady.mockReturnValue(false);
    const agentPage = new FakePage('builtin-agent-s1', 'about:blank');
    agentNewTab.mockImplementation(async () => {
      pages.push(agentPage);
      agentListTabs.mockReturnValue([
        userTarget,
        {
          targetId: agentPage.targetId,
          tabId: 'tab-agent',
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
    expect(userPage.gotoCalls).toEqual(['https://first.example/']);
  });

  it('后台 agent 页的选择器点击走 force（rAF 停摆时跳过 stability 检查）', async () => {
    const { svc, pages } = harness();
    agentViewReady.mockReturnValue(false);
    agentListTabs.mockReturnValue([]);
    agentNewTab.mockImplementation(async (sessionId: string) => {
      const p = new FakePage(`builtin-agent-${sessionId}`, 'about:blank');
      pages.push(p);
      agentListTabs.mockReturnValue([
        {
          targetId: p.targetId,
          tabId: 'tab-agent',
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

  it('navigate：无 view 经 ensureAgentTab 建组（带会话 root），工具落在该 tab 对应页面上', async () => {
    const { svc, pages } = harness();
    // 桥把「s1 的活动 tab」暴露为 playwright 页面（ensureAgentTab 后出现）
    ensureAgentTab.mockImplementation(async (sessionId: string) => {
      const p = new FakePage(`builtin-wc-${sessionId}`, 'about:blank');
      pages.push(p);
      return { targetId: p.targetId };
    });

    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
    expect(ensureAgentTab).toHaveBeenCalledWith('s1', 'D:/root/s1');
    expect(agentNewTab).not.toHaveBeenCalled();
    const page = pages.find((p) => p.targetId === 'builtin-wc-s1')!;
    expect(page.gotoCalls).toEqual(['https://a.example/']);
  });

  it('映射只认桥 targetId：别的会话的 tab 摆在一起也绝不认领；两会话各动各的', async () => {
    const { svc, pages } = harness();
    ensureAgentTab.mockImplementation(async (sessionId: string) => ({ targetId: `builtin-wc-${sessionId}` }));
    // 两个会话的内置 tab 都已暴露（模拟另一会话先有工具活动）
    pages.push(new FakePage('builtin-wc-s1', 'about:blank'), new FakePage('builtin-wc-s2', 'about:blank'));

    await svc.execute('s1', 'navigate_page', { url: 'https://one.example/' });
    await svc.execute('s2', 'navigate_page', { url: 'https://two.example/' });

    const p1 = pages.find((p) => p.targetId === 'builtin-wc-s1')!;
    const p2 = pages.find((p) => p.targetId === 'builtin-wc-s2')!;
    expect(p1.gotoCalls).toEqual(['https://one.example/']);
    expect(p2.gotoCalls).toEqual(['https://two.example/']);
  });

  it('内置 tab 是用户资产：releaseSession 不关页面（ownsPage 恒 false）', async () => {
    const { svc, pages } = harness();
    ensureAgentTab.mockImplementation(async (sessionId: string) => ({ targetId: `builtin-wc-${sessionId}` }));
    pages.push(new FakePage('builtin-wc-s1', 'about:blank'));

    await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
    await svc.releaseSession('s1');
      expect(closeAgentTabs).toHaveBeenCalledWith('s1');
    expect(pages[0]!.closed).toBe(false);
    expect(pages[0]!.closeCalls).toBe(0);
  });

    it('turnEnded 也关闭本会话 agent tabs（用户 tab 不触碰）', async () => {
      const { svc, pages } = harness();
      const user = new FakePage('builtin-wc-user', 'about:blank');
      pages.push(user);
      ensureAgentTab.mockImplementation(async () => ({ targetId: 'builtin-wc-user' }));

      await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
      svc.turnEnded('s1');

      expect(closeAgentTabs).toHaveBeenCalledWith('s1');
      expect(user.closed).toBe(false);
      expect(user.closeCalls).toBe(0);
    });


      it('select_page 只切 agent CDP 动作目标页；list_pages 列出 agent tabs + 用户活动 tab', async () => {
      const { svc, pages } = harness();
      const user = new FakePage('builtin-wc-user', 'about:blank');
      const agent = new FakePage('builtin-wc-agent', 'about:blank');
      pages.push(user, agent);
      ensureAgentTab.mockImplementation(async () => ({ targetId: 'builtin-wc-user' }));
      agentListTabs.mockReturnValue([
        { targetId: 'builtin-wc-agent', tabId: 'tab-agent', sessionId: 's1', webContentsId: 2, url: 'about:blank', title: 'agent-tab', owner: 'agent', active: false },
        { targetId: 'builtin-wc-user', tabId: 'tab-user', sessionId: 's1', webContentsId: 1, url: 'about:blank', title: 'user-tab', owner: 'user', active: true },
      ]);

      await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });

      const sel = await svc.execute('s1', 'select_page', { index: 0 });
      expect(sel.isError).toBeUndefined();
      expect(textOf(sel)).toContain('已切换动作目标');

      const list = textOf(await svc.execute('s1', 'list_pages', {}));
      expect(list).toContain('builtin-wc-agent-title');
      expect(list).toContain('builtin-wc-user-title');
      expect(list).toContain('"owner": "agent"');
      expect(list).toContain('"origin": "builtin"');
      });

    it('new_page 创建后台 agent tab；close_page 只关 agent tab、用户 tab 受保护', async () => {
      const { svc, pages } = harness();
      const user = new FakePage('builtin-wc-user', 'about:blank');
      const agent = new FakePage('builtin-wc-agent', 'about:blank');
      pages.push(user, agent);
      ensureAgentTab.mockImplementation(async () => ({ targetId: 'builtin-wc-user' }));
      agentListTabs.mockReturnValue([
        { targetId: 'builtin-wc-agent', tabId: 'tab-agent', sessionId: 's1', webContentsId: 2, url: 'about:blank', title: 'agent-tab', owner: 'agent', active: false },
        { targetId: 'builtin-wc-user', tabId: 'tab-user', sessionId: 's1', webContentsId: 1, url: 'about:blank', title: 'user-tab', owner: 'user', active: true },
      ]);
      agentNewTab.mockImplementation(async () => ({ targetId: 'builtin-wc-agent', tabId: 'tab-agent' }));
      agentCloseTab.mockResolvedValue(true);

      await svc.execute('s1', 'navigate_page', { url: 'https://a.example/' });
      const created = await svc.execute('s1', 'new_page', { url: 'https://agent.example/' });
      expect(created.isError).toBeUndefined();
      expect(textOf(created)).toContain('已新建后台 agent 标签页');

      const closed = await svc.execute('s1', 'close_page', { index: 0 });
      expect(closed.isError).toBeUndefined();
      expect(agentCloseTab).toHaveBeenCalledWith('s1', 'tab-agent');
      expect(user.closed).toBe(false);

      // 用户 tab index=1：close_page 必须报错保护。
      const protectedRes = await svc.execute('s1', 'close_page', { index: 1 });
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
          newCDPSession: async (p: FakePage) => fakeCdpFor(p),
        },
      ],
      close: async () => {},
    };
    const send = vi.fn();
    svc.attach({ send, isDestroyed: () => false } as never);
    svc.bindSessionResolver(((id: string) => ({ engine: 'kimi', root: '' })) as never);
    ensureAgentTab.mockImplementation(async (sessionId: string) => {
      const p = new FakePage(`builtin-wc-${sessionId}`, 'about:blank');
      pages.push(p);
      return { targetId: p.targetId };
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
    ensureAgentTab.mockImplementation(async (sessionId: string) => {
      const p = new LostLifecyclePage(`builtin-wc-${sessionId}`);
      pages.push(p); // LostLifecyclePage extends FakePage，无需 cast
      return { targetId: p.targetId };
    });

    const res = await svc.execute('s1', 'navigate_page', { url: 'https://slow.example/ui' });
    // 2026-08-22 sample-web 会话回归点：web.nav did-finish-load +1s、goto 却 30s 超时误报
    expect(res.isError).toBeUndefined();
    expect(textOf(res)).toContain('已导航到');
    expect(pages[0]!.gotoCalls).toEqual(['https://slow.example/ui']);
  });

  it('new_page：生命周期事件丢失（goto 永不 settle）时经文档就绪探针收口为成功', async () => {
    const { svc, pages } = harness();
    const p = new LostLifecyclePage('builtin-wc-agent');
    pages.push(p);
    agentNewTab.mockImplementation(async () => ({ targetId: p.targetId, tabId: 'tab-agent' }));

    const res = await svc.execute('s1', 'new_page', { url: 'https://slow.example/ui' });

    // 2026-08-23 sample-web 会话回归点：新页 did-finish-load 已触发，new_page 仍 30s 超时误报
    expect(res.isError).toBeUndefined();
    expect(textOf(res)).toContain('已新建后台 agent 标签页');
    expect(p.gotoCalls).toEqual(['https://slow.example/ui']);
  });

  it('就绪探针三条件：异 host / 未就绪 / 旧文档 / 异形返回值一律不认', async () => {
    const { svc } = harness();
    // 私有探针的测试缝（结构受本文件与实现共同控制，非外部输入）
    const internals = svc as unknown as {
      probeNavigatedDocument: (page: unknown, host: string, elapsedMs: number) => Promise<boolean>;
    };
    const probe = (payload: unknown, elapsedMs = 5_000) =>
      internals.probeNavigatedDocument({ evaluate: async () => payload }, 'slow.example', elapsedMs);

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
});
