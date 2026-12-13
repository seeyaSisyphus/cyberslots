/**
 * BrowserService 多会话浏览器活动投影与只读页面唤起（browserActivityProjection）单元测试：
 * 1. 空 PageRef 桶（含关闭页后重置桶）绝不误计数；非焦点页关闭也即时同步面板；
 * 2. 并发多会话实时投影（awaiting > acting > error > idle）、重试清 error 优先态；
 * 3. ActingLedger（跨会话并发起停）与 ApprovalBroker（挂起/应答）实时触发 pushState；
 * 4. 单会话多页签（tabs[] / tabCount）投影与 builtin 过滤无关 user 页签；
 * 5. revealSessionPage 绝不调用 setBuiltinActionPage / 修改 ref.page，严格校验 epoch+tabId 身份，区分 dock / popup / stale / unsupported。
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => mkdtempSync(join(tmpdir(), 'cyberslots-browser-proj-')) },
  nativeImage: { createFromBuffer: () => ({ getSize: () => ({ width: 1280, height: 800 }) }) },
}));

vi.mock('playwright-core', () => ({ chromium: { connectOverCDP: vi.fn() } }));

vi.mock('./BrowserHost', () => ({
  BrowserHost: class {
    mode = 'managed';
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
import { IPC } from '@shared/ipc';
import type { BrowserPanelState } from '@shared/types';
import { BrowserService } from './BrowserService';
import { BrowserActivityTracker, sessionActivitiesSignature } from './browserActivityProjection';
import { FakePage, fakeCdpSession } from './__fixtures__/fakePage';
import type { BuiltinAgentTabTarget, BuiltinBrowserHostLike } from './hostTypes';

function createManagedHarness() {
  const pages: FakePage[] = [];
  let seq = 0;
  const makeCtx = () => {
    const ctxPages: FakePage[] = [];
    const ctxObj = {
      pages: () => ctxPages.filter((p) => !p.closed),
      newPage: async () => {
        const p = new FakePage(`P${++seq}`, { goto: 'navigate', url: 'about:blank' });
        p.ctx = ctxObj as never;
        ctxPages.push(p);
        pages.push(p);
        return p;
      },
      newCDPSession: (page: FakePage) => fakeCdpSession(page),
      close: async () => undefined,
    };
    return ctxObj;
  };
  const ctx = makeCtx();
  const svc = new BrowserService({
    get: () => ({
      browserUse: {
        enabled: true,
        mode: 'managed',
        warmStart: false,
        navWhitelist: [],
        devtoolsWhitelist: [],
        agentTabs: true,
        devtoolsReadPolicy: 'ask',
      },
      fsGuard: {},
    }),
  } as never);
  const send = vi.fn();
  svc.attach({ isDestroyed: () => false, send } as never);
  svc.bindSessionResolver((() => ({ engine: 'codex', permissionMode: 'yolo' })) as never);
  const anySvc = svc as unknown as Record<string, unknown>;
  anySvc.status = 'running';
  anySvc.pwBrowser = {
    isConnected: () => true,
    contexts: () => [ctx],
    newContext: async () => makeCtx(),
    close: async () => undefined,
  };
  anySvc.ensure = vi.fn(async () => svc.getState());
  anySvc.mcp = { ensure: async () => undefined, close: async () => undefined, forgetSession: vi.fn() };
  return { svc, send, pages };
}

function pushedStates(send: ReturnType<typeof vi.fn>): BrowserPanelState[] {
  return send.mock.calls
    .filter((c) => c[0] === IPC.browserEvent)
    .map((c) => c[1] as BrowserPanelState);
}

function approvalRequests(send: ReturnType<typeof vi.fn>): Array<{ requestId: string; sessionId: string }> {
  return send.mock.calls
    .filter((c) => c[0] === IPC.engineEvent && (c[1] as { event?: { type?: string } }).event?.type === 'permission.request')
    .map((c) => ({
      sessionId: (c[1] as { sessionId: string }).sessionId,
      requestId: (c[1] as { event: { requestId: string } }).event.requestId,
    }));
}

describe('browserActivityProjection & BrowserService 多会话投影', () => {
  it('空 PageRef 桶不进入投影；页面关闭后非焦点会话也立即移除并推送', async () => {
    const { svc, send, pages } = createManagedHarness();
    // 只调用 refFor 不建页 → 应完全排除
    (svc as unknown as { refFor: (sid: string) => unknown }).refFor('s-empty');
    expect(svc.getState().sessions).toEqual([]);

    await svc.execute('s1', 'navigate_page', { url: 'https://one.test/' });
    await svc.execute('s2', 'navigate_page', { url: 'https://two.test/' });
    expect(svc.getState().focusSessionId).toBe('s2');
    expect(svc.getState().sessions?.map((s) => s.sessionId)).toEqual(['s1', 's2']);

    // 关闭非焦点会话 s1 的页面：必须清理且推送状态
    send.mockClear();
    pages[0]!.emitClose();
    expect(svc.getState().sessions?.map((s) => s.sessionId)).toEqual(['s2']);
    expect(pushedStates(send).at(-1)?.sessions?.map((s) => s.sessionId)).toEqual(['s2']);
  });

  it('并发三会话状态投影：awaiting > acting > error > idle，失败后立即重试切回 acting', async () => {
    const { svc, send } = createManagedHarness();
    svc.bindSessionResolver(((sid: string) => ({
      engine: 'codex',
      permissionMode: sid === 's2' ? 'default' : 'yolo',
    })) as never);

    // s1: 导航后处于 idle
    await svc.execute('s1', 'navigate_page', { url: 'https://idle.test/' });
    // s2: 先建页，后续 click 触发审批挂起
    await svc.execute('s2', 'snapshot', {});
    // s3: 执行失败操作进入 error
    const pagesMap = (svc as unknown as { pages: Map<string, { page: FakePage }> }).pages;
    const s3Nav = await svc.execute('s3', 'navigate_page', { url: 'https://err.test/' });
    expect(s3Nav.isError).toBeUndefined();
    const s3Page = pagesMap.get('s3')!.page;
    s3Page.goto = async () => {
      throw new Error('net::ERR_FAILED');
    };
    const navFail = await svc.execute('s3', 'navigate_page', { url: 'https://broken.test/' });
    expect(navFail.isError).toBe(true);
    expect(svc.getState().sessions?.find((s) => s.sessionId === 's3')?.state).toBe('error');

    // s2: 挂起浏览器审批（awaiting）
    send.mockClear();
    const pendingClick = svc.execute('s2', 'click', { uid: 9 });
    await vi.waitFor(() => expect(approvalRequests(send)).toHaveLength(1));
    // 审批挂起瞬间应立即推送 s2=awaiting（即便此时 acting 也持有计数，状态仍以 awaiting 为准）
    const snapAwaiting = svc.getState().sessions?.find((s) => s.sessionId === 's2');
    expect(snapAwaiting?.state).toBe('awaiting');
    expect(snapAwaiting?.pendingApproval?.summary).toContain('uid=9');
    expect(pushedStates(send).some((st) => st.sessions?.some((s) => s.sessionId === 's2' && s.state === 'awaiting'))).toBe(true);

    // 在 s2 仍等审批期间，s3 立即发起重试（acting）：必须覆盖之前的 error 态并触发 pushState
    let releaseRetry!: () => void;
    s3Page.goto = () => new Promise<void>((res) => { releaseRetry = res; });
    send.mockClear();
    const retryPromise = svc.execute('s3', 'navigate_page', { url: 'https://recovered.test/' });
    await vi.waitFor(() => expect(releaseRetry).toBeTypeOf('function'));
    const s3Acting = svc.getState().sessions?.find((s) => s.sessionId === 's3');
    expect(s3Acting?.state).toBe('acting');
    expect(s3Acting?.inFlight?.summary).toContain('recovered.test');
    expect(pushedStates(send).some((st) => st.sessions?.some((s) => s.sessionId === 's3' && s.state === 'acting'))).toBe(true);

    // 收尾
    releaseRetry();
    await retryPromise;
    expect(svc.getState().sessions?.find((s) => s.sessionId === 's3')?.state).toBe('idle');

    const s2ReqId = svc.getState().sessions?.find((s) => s.sessionId === 's2')?.pendingApproval?.requestId;
    expect(s2ReqId).toBeTruthy();
    svc.answerPermission(s2ReqId!, 'reject');
    await pendingClick;
    expect(svc.getState().sessions?.find((s) => s.sessionId === 's2')?.state).toBe('error');
  });

  it('并发执行：s1 执行期间 s2 启动与结束均实时触发 pushState', async () => {
    const { svc, send } = createManagedHarness();
    const pagesMap = (svc as unknown as { pages: Map<string, { page: FakePage }> }).pages;
    await svc.execute('s1', 'navigate_page', { url: 'https://s1.test/' });
    await svc.execute('s2', 'navigate_page', { url: 'https://s2.test/' });

    let releaseS1!: () => void;
    let releaseS2!: () => void;
    pagesMap.get('s1')!.page.goto = () => new Promise<void>((res) => { releaseS1 = res; });
    pagesMap.get('s2')!.page.goto = () => new Promise<void>((res) => { releaseS2 = res; });

    const p1 = svc.execute('s1', 'navigate_page', { url: 'https://s1.test/next' });
    await vi.waitFor(() => expect(releaseS1).toBeTypeOf('function'));
    send.mockClear();

    const p2 = svc.execute('s2', 'navigate_page', { url: 'https://s2.test/next' });
    await vi.waitFor(() => expect(releaseS2).toBeTypeOf('function'));
    // s1 仍在执行中（全局 acting 没发生 0→1），但 s2 开始必须推送一次 browserEvent
    expect(
      pushedStates(send).some((st) => st.sessions?.some((s) => s.sessionId === 's2' && s.state === 'acting')),
    ).toBe(true);

    send.mockClear();
    releaseS2();
    await p2;
    expect(
      pushedStates(send).some((st) => st.sessions?.some((s) => s.sessionId === 's2' && s.state === 'idle')),
    ).toBe(true);

    releaseS1();
    await p1;
  });

  it('单会话多页签投影：tabs[] 列全量页签（含非活动页标题）、当前焦点页置首、自行导航同步推送', async () => {
    const { svc, send, pages } = createManagedHarness();
    await svc.execute('s1', 'navigate_page', { url: 'https://tab1.test/' });
    await svc.execute('s1', 'new_page', { url: 'https://tab2.test/', isolatedContext: 'tab2' });

    const s1 = svc.getState().sessions?.find((s) => s.sessionId === 's1');
    expect(s1).toBeDefined();
    expect(s1!.tabCount).toBe(2);
    expect(s1!.tabs).toHaveLength(2);
    expect(s1!.tabs[0]!.active).toBe(true);
    expect(s1!.tabs[0]!.url).toBe('https://tab2.test/');
    expect(s1!.tabs[0]!.title).toBe('P2-title');
    expect(s1!.tabs[1]!.active).toBe(false);
    expect(s1!.tabs[1]!.url).toBe('https://tab1.test/');
    expect(s1!.tabs[1]!.title).toBe('P1-title');
    expect(s1!.canReveal).toBe(false); // managed 不允许内置查看
    expect(svc.revealSessionPage('s1')).toEqual({ ok: false, reason: 'unsupported' });

    // 活动页自行导航：watchPage 监听 framenavigated 并推送更新后的 URL
    send.mockClear();
    pages[1]!.emitNavigate('https://tab2.test/after-click');
    await vi.waitFor(() => {
      const pushed = pushedStates(send).at(-1)?.sessions?.find((s) => s.sessionId === 's1');
      expect(pushed?.pageUrl).toBe('https://tab2.test/after-click');
    });
  });

  it('builtin revealSessionPage：不改 Agent 绑定、校验 epoch+tabId、区分 dock/popup 与 stale', async () => {
    const pages: FakePage[] = [];
    const ctx = {
      pages: () => pages,
      newPage: async () => {
        const p = new FakePage('unused');
        pages.push(p);
        return p;
      },
    };
    const tabs: BuiltinAgentTabTarget[] = [
      { targetId: 'tgt-user', tabId: 'tab-u', epoch: 1, sessionId: 's1', webContentsId: 10, url: 'https://user.test/', title: 'User', owner: 'user', active: true, visible: true },
      { targetId: 'tgt-agent', tabId: 'tab-a', epoch: 1, sessionId: 's1', webContentsId: 11, url: 'https://agent.test/', title: 'Agent', owner: 'agent', active: false, visible: false },
    ];
    let popped = false;
    const agentActivateTab = vi.fn((_sid: string, _tabId: string) => ({ ok: true, visible: true, popped }));
    const userPage = new FakePage('u', { url: 'https://user.test/', evaluate: async () => true });
    const agentPage = new FakePage('a', { url: 'https://agent.test/', evaluate: async () => true });
    pages.push(userPage, agentPage);

    let targetsHook: (() => void) | null = null;
    const builtinHost: BuiltinBrowserHostLike & { setTargetsChangedHook: (fn: (() => void) | null) => void } = {
      mode: 'builtin' as const,
      running: true,
      setExitHook: vi.fn(),
      setTargetsChangedHook: vi.fn((fn) => {
        targetsHook = fn;
      }),
      ensure: async () => 9222,
      stop: vi.fn(),
      ensureAgentTab: async () => ({ targetId: 'tgt-user' }),
      agentListTabs: vi.fn((sid: string) => tabs.filter((t) => t.sessionId === sid)),
      agentNewTab: vi.fn(async () => ({ targetId: 'tgt-agent', tabId: 'tab-a' })),
      agentCloseTab: vi.fn(async () => true),
      closeAgentTabs: vi.fn(),
      agentMountZeroBounds: vi.fn(),
      agentSetBackgroundViewport: vi.fn(),
      agentActivateTab,
      agentViewReady: () => false,
      onAgentViewReady: () => () => undefined,
    };
    const fireTargets = (): void => {
      targetsHook?.();
    };

    const svc = new BrowserService({
      get: () => ({
        browserUse: {
          enabled: true,
          mode: 'builtin',
          warmStart: false,
          navWhitelist: [],
          devtoolsWhitelist: [],
          agentTabs: true,
          devtoolsReadPolicy: 'ask',
        },
        fsGuard: {},
      }),
    } as never);
    const send = vi.fn();
    svc.attach({ isDestroyed: () => false, send } as never);
    const anySvc = svc as unknown as {
      host: BuiltinBrowserHostLike;
      status: string;
      pwBrowser: unknown;
      mcp: unknown;
      pages: Map<string, { page?: unknown }>;
      ledger: {
        bind: (p: object, m: Record<string, unknown>) => { id: string };
        release: (p: object) => void;
      };
      onBuiltinTargetsChanged: (source: BuiltinBrowserHostLike) => void;
      installExitHook: (h: BuiltinBrowserHostLike) => void;
    };
    anySvc.host = builtinHost;
    anySvc.installExitHook(builtinHost);
    anySvc.status = 'running';
    anySvc.pwBrowser = { isConnected: () => true, contexts: () => [ctx], close: async () => undefined };
    anySvc.mcp = { ensure: async () => undefined, close: async () => undefined, forgetSession: vi.fn() };

    // 绑定 agent 页为当前动作页；同时把无关 user 页放入账本（验证过滤规则与 reveal 不篡改绑定）
    const ref = (svc as unknown as { refFor: (sid: string) => { page?: unknown; origin?: string; appPages: Set<unknown>; builtinPageMeta: Map<unknown, unknown> } }).refFor('s1');
    ref.origin = 'builtin';
    ref.appPages.add(userPage);
    ref.appPages.add(agentPage);
    ref.builtinPageMeta.set(userPage, { ...tabs[0]!, epoch: 1 });
    ref.builtinPageMeta.set(agentPage, { ...tabs[1]!, epoch: 1 });
    const userRec = anySvc.ledger.bind(userPage, { origin: 'builtin', ownsPage: false, owner: 's1', builtin: { epoch: 1, tabId: 'tab-u' } });
    const agentRec = anySvc.ledger.bind(agentPage, { origin: 'builtin', ownsPage: true, owner: 's1', builtin: { epoch: 1, tabId: 'tab-a' } });
    ref.page = agentPage;

    // 1. 投影中只含 Agent 页（当前绑定页），不含无关 user 页
    const s1 = svc.getState().sessions?.find((s) => s.sessionId === 's1');
    expect(s1?.canReveal).toBe(true);
    expect(s1?.tabCount).toBe(1);
    expect(s1?.pageId).toBe(agentRec.id);

    // 1b. dormant + 非活动页签标题变化也能打破 signature 去重并触发推送
    const extraAgent = new FakePage('a2', { url: 'https://agent2.test/', evaluate: async () => true });
    const extraTab: BuiltinAgentTabTarget = {
      targetId: 'tgt-agent2',
      tabId: 'tab-a2',
      epoch: 1,
      sessionId: 's1',
      webContentsId: 12,
      url: 'https://agent2.test/',
      title: 'Initial Background',
      owner: 'agent',
      active: false,
      visible: false,
      frozen: true,
    };
    tabs.push(extraTab);
    const extraRec = anySvc.ledger.bind(extraAgent, { origin: 'builtin', ownsPage: true, owner: 's1', builtin: { epoch: 1, tabId: 'tab-a2' } });
    anySvc.ledger.release(extraAgent); // 转成 dormant builtin
    send.mockClear();
    fireTargets();
    expect(pushedStates(send).at(-1)?.sessions?.find((s) => s.sessionId === 's1')?.tabCount).toBe(2);
    // 状态未变化时再次 fireTargets 不得重复推送（签名去重负例）
    send.mockClear();
    fireTargets();
    expect(pushedStates(send)).toHaveLength(0);

    extraTab.title = 'Renamed Background';
    send.mockClear();
    fireTargets();
    const updatedTab = pushedStates(send).at(-1)?.sessions?.find((s) => s.sessionId === 's1')?.tabs.find((t) => t.pageId === extraRec.id);
    expect(updatedTab?.title).toBe('Renamed Background');

    // 1c. dormant builtin 页签可直接只读唤起；宿主移出该 tab 后 fail-closed 返回 stale
    agentActivateTab.mockClear();
    expect(svc.revealSessionPage('s1', extraRec.id)).toEqual({
      ok: true,
      mode: 'dock',
      tabId: 'tab-a2',
      pageId: extraRec.id,
    });
    expect(agentActivateTab).toHaveBeenCalledWith('s1', 'tab-a2');
    expect(ref.page).toBe(agentPage);
    const removedTab = tabs.pop()!;
    agentActivateTab.mockClear();
    expect(svc.revealSessionPage('s1', extraRec.id)).toEqual({ ok: false, reason: 'stale' });
    expect(agentActivateTab).not.toHaveBeenCalled();
    tabs.push(removedTab);

    // 2. dock 模式只读激活：调 agentActivateTab('s1', 'tab-a') 且 ref.page 不变
    const dockRes = svc.revealSessionPage('s1', agentRec.id);
    expect(dockRes).toEqual({ ok: true, mode: 'dock', tabId: 'tab-a', pageId: agentRec.id });
    expect(agentActivateTab).toHaveBeenCalledWith('s1', 'tab-a');
    expect(ref.page).toBe(agentPage);

    // 3. popup 模式回传 mode: 'popup'，且传入显式 userRec.id 时精确返回并仍不改 ref.page
    popped = true;
    expect(svc.revealSessionPage('s1', agentRec.id)).toEqual({ ok: true, mode: 'popup', tabId: 'tab-a', pageId: agentRec.id });
    expect(svc.revealSessionPage('s1', userRec.id)).toEqual({ ok: true, mode: 'popup', tabId: 'tab-u', pageId: userRec.id });
    expect(ref.page).toBe(agentPage);

    // 4. 跨会话 / 未入账 ref.page / 换代（epoch 变）/ 找不到均 fail-closed 返回 stale 且绝不调用 agentActivateTab
    agentActivateTab.mockClear();
    expect(svc.revealSessionPage('s-other', agentRec.id)).toEqual({ ok: false, reason: 'stale' });
    const unboundPage = new FakePage('unbound', { url: 'https://unbound.test/' });
    ref.page = unboundPage as never;
    expect(svc.revealSessionPage('s1')).toEqual({ ok: false, reason: 'stale' });
    // 未入账 activePage 也不得伪造 pageId: "" 混入 tabs 投影
    const unboundTabs = svc.getState().sessions?.find((s) => s.sessionId === 's1')?.tabs ?? [];
    expect(unboundTabs.some((t) => t.pageId === '')).toBe(false);
    ref.page = agentPage;
    tabs[1]!.epoch = 2; // 组重建换代，旧 epoch=1 的 agentRec.id 必须失效
    expect(svc.revealSessionPage('s1', agentRec.id)).toEqual({ ok: false, reason: 'stale' });
    agentPage.emitClose();
    expect(svc.revealSessionPage('s1', agentRec.id)).toEqual({ ok: false, reason: 'stale' });
    expect(agentActivateTab).not.toHaveBeenCalled();
  });

  it('teardownMain 清掉 inFlight 不留幽灵 acting；notePageTitle 空标题清除旧缓存；签名包含 tabs 细节', async () => {
    const { svc, send } = createManagedHarness();
    const pagesMap = (svc as unknown as { pages: Map<string, { page: FakePage }> }).pages;
    await svc.execute('s1', 'navigate_page', { url: 'https://s1.test/' });
    let release!: () => void;
    pagesMap.get('s1')!.page.goto = () => new Promise<void>((res) => { release = res; });
    const pending = svc.execute('s1', 'navigate_page', { url: 'https://s1.test/slow' });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect(svc.getState().sessions?.find((s) => s.sessionId === 's1')?.state).toBe('acting');

    const trackerInst = (svc as unknown as { activityTracker: BrowserActivityTracker }).activityTracker;
    const clearSpy = vi.spyOn(trackerInst, 'clearInFlight');

    // 模拟断连清场：即便 inFlight 未正常走到 finally，也不得留无页幽灵 acting 会话
    send.mockClear();
    await (svc as unknown as { teardownMain: (r: string, b?: unknown) => Promise<void> }).teardownMain('断开', undefined);
    expect(clearSpy).toHaveBeenCalledWith('s1');
    expect(svc.getState().sessions).toEqual([]);
    expect(pushedStates(send).at(-1)?.sessions).toEqual([]);
    // 确认 inFlight 已真实删除：即使重新进入 acting 也不应残留旧的 inFlight 摘要
    const gen = (svc as unknown as { acting: { begin: (k: string) => number; end: (k: string, g: number) => void } }).acting.begin('s1');
    expect(svc.getState().sessions?.find((s) => s.sessionId === 's1')?.inFlight).toBeUndefined();
    (svc as unknown as { acting: { end: (k: string, g: number) => void } }).acting.end('s1', gen);
    release();
    await pending;

    const tracker = new BrowserActivityTracker();
    const pg = {};
    tracker.notePageTitle(pg, 'Old Title');
    tracker.notePageTitle(pg, '   ');
    const sig1 = sessionActivitiesSignature([
      {
        sessionId: 's1',
        order: 1,
        state: 'idle',
        tabCount: 2,
        tabs: [
          { pageId: 'p1', title: 'Main', url: 'https://a.test', active: true, canReveal: true },
          { pageId: 'p2', title: 'Old', url: 'https://b.test', active: false, canReveal: true },
        ],
        recentActions: [],
        canReveal: true,
      },
    ]);
    const sig2 = sessionActivitiesSignature([
      {
        sessionId: 's1',
        order: 1,
        state: 'idle',
        tabCount: 2,
        tabs: [
          { pageId: 'p1', title: 'Main', url: 'https://a.test', active: true, canReveal: true },
          { pageId: 'p2', title: 'Updated', url: 'https://b.test', active: false, canReveal: true },
        ],
        recentActions: [],
        canReveal: true,
      },
    ]);
    expect(sig2).not.toBe(sig1);
  });

  it('builtin stop() 清空目标钩子后，同宿主再次 ensure() 必须重装 targetsChangedHook', async () => {
    let targetsHook: (() => void) | null = null;
    let hostRunning = false;
    const tabs: BuiltinAgentTabTarget[] = [
      { targetId: 'tgt-1', tabId: 'tab-1', epoch: 1, sessionId: 's1', webContentsId: 10, url: 'https://a.test/', title: 'First', owner: 'agent', active: true, visible: true },
    ];
    const builtinHost: BuiltinBrowserHostLike & { setTargetsChangedHook: (fn: (() => void) | null) => void } = {
      mode: 'builtin' as const,
      get running() {
        return hostRunning;
      },
      setExitHook: vi.fn(),
      setTargetsChangedHook: vi.fn((fn) => {
        targetsHook = fn;
      }),
      ensure: vi.fn(async () => {
        hostRunning = true;
        return 9222;
      }),
      stop: vi.fn(() => {
        hostRunning = false;
        targetsHook = null;
      }),
      ensureAgentTab: async () => ({ targetId: 'tgt-1' }),
      agentListTabs: vi.fn((sid: string) => tabs.filter((t) => t.sessionId === sid)),
      agentNewTab: vi.fn(async () => ({ targetId: 'tgt-1', tabId: 'tab-1' })),
      agentCloseTab: vi.fn(async () => true),
      closeAgentTabs: vi.fn(),
      agentMountZeroBounds: vi.fn(),
      agentSetBackgroundViewport: vi.fn(),
      agentActivateTab: vi.fn(() => ({ ok: true, visible: true, popped: false })),
      agentViewReady: () => true,
      onAgentViewReady: () => () => undefined,
    };
    const ctx = { pages: () => [] };
    vi.mocked(chromium.connectOverCDP).mockResolvedValue({
      isConnected: () => true,
      contexts: () => [ctx],
      close: async () => undefined,
      on: vi.fn(),
    } as never);

    const svc = new BrowserService({
      get: () => ({
        browserUse: {
          enabled: true,
          mode: 'builtin',
          warmStart: false,
          navWhitelist: [],
          devtoolsWhitelist: [],
          agentTabs: true,
          devtoolsReadPolicy: 'ask',
        },
        fsGuard: {},
      }),
    } as never);
    const send = vi.fn();
    svc.attach({ isDestroyed: () => false, send } as never);
    const anySvc = svc as unknown as {
      host: BuiltinBrowserHostLike;
      mcp: unknown;
      installExitHook: (h: BuiltinBrowserHostLike) => void;
      refFor: (sid: string) => { page?: unknown; origin?: string; appPages: Set<unknown>; builtinPageMeta: Map<unknown, unknown> };
      ledger: { bind: (p: object, m: Record<string, unknown>) => { id: string } };
    };
    anySvc.host = builtinHost;
    anySvc.installExitHook(builtinHost);
    anySvc.mcp = { ensure: async () => undefined, close: async () => undefined, forgetSession: vi.fn() };

    await svc.ensure();
    await svc.stop();
    expect(targetsHook).toBeNull();

    // 同宿主再次 ensure：syncHost 会早退，doEnsure 必须重新安装 targetsChangedHook
    await svc.ensure();
    expect(typeof targetsHook).toBe('function');

    const page = new FakePage('p1', { url: 'https://a.test/' });
    const ref = anySvc.refFor('s1');
    ref.origin = 'builtin';
    ref.page = page;
    ref.appPages.add(page);
    ref.builtinPageMeta.set(page, tabs[0]!);
    anySvc.ledger.bind(page, { origin: 'builtin', ownsPage: true, owner: 's1', builtin: { epoch: 1, tabId: 'tab-1' } });

    send.mockClear();
    tabs[0]!.title = 'After Restart';
    (targetsHook as (() => void) | null)?.();
    const pushed = pushedStates(send).at(-1)?.sessions?.find((s) => s.sessionId === 's1');
    expect(pushed?.pageTitle).toBe('After Restart');
  });

  it('turnEnded 使旧回合失败态回落 idle，且被 turnEnded 中止的在途收口不把新状态染红', async () => {
    const { svc } = createManagedHarness();
    const pagesMap = (svc as unknown as { pages: Map<string, { page: FakePage }> }).pages;
    await svc.execute('s1', 'navigate_page', { url: 'https://ok.test/' });

    // 1. 回合内动作失败 -> error；turnEnded 后回落 idle（保留 lastAction 轨迹）
    pagesMap.get('s1')!.page.goto = async () => {
      throw new Error('net::ERR_FAILED');
    };
    const failRes = await svc.execute('s1', 'navigate_page', { url: 'https://fail.test/' });
    expect(failRes.isError).toBe(true);
    expect(svc.getState().sessions?.find((s) => s.sessionId === 's1')?.state).toBe('error');

    svc.turnEnded('s1');
    const afterEnd = svc.getState().sessions?.find((s) => s.sessionId === 's1');
    expect(afterEnd?.state).toBe('idle');
    expect(afterEnd?.lastAction?.ok).toBe(false);

    // 2. 在途动作被 turnEnded 中止后才落账 -> 绝不复活为 error
    let releaseSlow!: () => void;
    pagesMap.get('s1')!.page.goto = () => new Promise<void>((res) => { releaseSlow = res; });
    const inFlight = svc.execute('s1', 'navigate_page', { url: 'https://abort.test/' });
    await vi.waitFor(() => expect(releaseSlow).toBeTypeOf('function'));
    expect(svc.getState().sessions?.find((s) => s.sessionId === 's1')?.state).toBe('acting');

    svc.turnEnded('s1');
    releaseSlow();
    await inFlight;
    expect(svc.getState().sessions?.find((s) => s.sessionId === 's1')?.state).toBe('idle');

    // 3. 新回合发生真实错误 -> 正常进入 error
    pagesMap.get('s1')!.page.goto = async () => {
      throw new Error('new turn error');
    };
    await svc.execute('s1', 'navigate_page', { url: 'https://new-fail.test/' });
    expect(svc.getState().sessions?.find((s) => s.sessionId === 's1')?.state).toBe('error');
  });

  it('stale ok 不覆盖新回合错误、未使用会话 turnEnded 不分配 liveError，且非焦点页/后台 popup 导航与关闭均同步刷新并零泄漏', async () => {
    const { svc, send, pages } = createManagedHarness();
    const anySvc = svc as unknown as {
      pages: Map<string, { page: FakePage }>;
      activityTracker: {
        liveError: Map<string, boolean>;
        noteRecordedOutcome: (sid: string | undefined, ok: boolean, stale?: boolean) => void;
      };
      claimActionPopup: (sid: string, ref: unknown, popup: FakePage, activate: boolean) => void;
    };

    // 1. 从未使用浏览器的会话调用 turnEnded 不得污染 liveError Map
    svc.turnEnded('s-never-used');
    expect(anySvc.activityTracker.liveError.has('s-never-used')).toBe(false);
    expect(svc.getState().sessions?.some((s) => s.sessionId === 's-never-used')).toBe(false);

    // 2. 先开两页让 pages[0] 退居后台；再制造新错误后投递 stale ok，不得洗白新回合错误
    await svc.execute('s1', 'navigate_page', { url: 'https://tab1.test/' });
    await svc.execute('s1', 'new_page', { url: 'https://tab2.test/', isolatedContext: 'tab2' });
    const ref = anySvc.pages.get('s1')!;
    pages[0]!.goto = async () => {
      throw new Error('bg error not active');
    };
    pages[1]!.goto = async () => {
      throw new Error('fresh real error');
    };
    await svc.execute('s1', 'navigate_page', { url: 'https://fresh-fail.test/' });
    expect(svc.getState().sessions?.find((s) => s.sessionId === 's1')?.state).toBe('error');

    anySvc.activityTracker.noteRecordedOutcome('s1', true, true);
    expect(svc.getState().sessions?.find((s) => s.sessionId === 's1')?.state).toBe('error');

    // 3. 退居后台的原活动页 pages[0] 自行导航与关闭：刷新 tabs[] 并清空其监听，不影响当前焦点页 pages[1]
    svc.turnEnded('s1');
    send.mockClear();
    pages[0]!.emitNavigate('https://tab1.test/bg-nav');
    await vi.waitFor(() => {
      const s1 = pushedStates(send).at(-1)?.sessions?.find((s) => s.sessionId === 's1');
      expect(s1?.tabs.some((t) => t.url === 'https://tab1.test/bg-nav' && !t.active)).toBe(true);
      expect(s1?.pageUrl).toBe('https://tab2.test/');
    });

    send.mockClear();
    pages[0]!.emitClose();
    expect(pages[0]!.listenerCount('close')).toBe(0);
    expect(pages[0]!.listenerCount('framenavigated')).toBe(0);
    expect(pushedStates(send).at(-1)?.sessions?.find((s) => s.sessionId === 's1')?.tabCount).toBe(1);

    // 4. 非活动 popup（activate=false）主框导航与关闭：均触发 pushState 并摘净监听
    const bgPopup = new FakePage('BGPopup', { url: 'https://popup.test/', goto: 'navigate' });
    bgPopup.ctx = pages[1]!.ctx;
    send.mockClear();
    anySvc.claimActionPopup('s1', ref, bgPopup, false);
    await vi.waitFor(() => {
      expect(svc.getState().sessions?.find((s) => s.sessionId === 's1')?.tabCount).toBe(2);
    });

    send.mockClear();
    bgPopup.emitNavigate('https://popup.test/nav-next');
    await vi.waitFor(() => {
      const s1 = pushedStates(send).at(-1)?.sessions?.find((s) => s.sessionId === 's1');
      expect(s1?.tabs.some((t) => t.url === 'https://popup.test/nav-next' && !t.active)).toBe(true);
    });

    send.mockClear();
    bgPopup.emitClose();
    expect(bgPopup.listenerCount('close')).toBe(0);
    expect(bgPopup.listenerCount('framenavigated')).toBe(0);
    expect(pushedStates(send).at(-1)?.sessions?.find((s) => s.sessionId === 's1')?.tabCount).toBe(1);

    // 5. 未使用浏览器会话执行前置拒绝的 upload_file 与回收后迟到 outcome（含非 stale）均不重填 liveError
    const deniedUpload = await svc.execute('s-upload-denied', 'upload_file', { path: '/outside/forbidden.txt', uid: 1 });
    expect(deniedUpload.isError).toBe(true);
    expect(anySvc.activityTracker.liveError.has('s-upload-denied')).toBe(false);

    await svc.releaseSession('s1');
    anySvc.activityTracker.noteRecordedOutcome('s1', false, true);
    anySvc.activityTracker.noteRecordedOutcome('s1', false, false);
    expect(anySvc.activityTracker.liveError.has('s1')).toBe(false);
  });

  it('活动页关闭触发 resetRef 时，仍存活的后台 popup 继续同步导航/关闭并零监听泄漏', async () => {
    const { svc, send, pages } = createManagedHarness();
    const anySvc = svc as unknown as {
      pages: Map<string, { page?: FakePage }>;
      claimActionPopup: (sid: string, ref: unknown, popup: FakePage, activate: boolean) => void;
    };
    await svc.execute('s1', 'navigate_page', { url: 'https://main.test/' });
    const ref = anySvc.pages.get('s1')!;
    const bgPopup = new FakePage('BGAlive', { url: 'https://bg.test/', goto: 'navigate' });
    bgPopup.ctx = pages[0]!.ctx;
    anySvc.claimActionPopup('s1', ref, bgPopup, false);
    expect(svc.getState().sessions?.find((s) => s.sessionId === 's1')?.tabCount).toBe(2);

    // 关闭活动页触发 resetRef(..., true)：主活动页清空，后台 popup 仍存活（tabCount=1）且保持监听
    send.mockClear();
    pages[0]!.emitClose();
    expect(ref.page).toBeUndefined();
    expect(pages[0]!.listenerCount('close')).toBe(0);
    expect(pushedStates(send).at(-1)?.sessions?.find((s) => s.sessionId === 's1')?.tabCount).toBe(1);
    expect(bgPopup.listenerCount('close')).toBe(1);

    // 之后后台 popup 关闭仍能推进退出并清空全部监听
    send.mockClear();
    bgPopup.emitClose();
    expect(bgPopup.listenerCount('close')).toBe(0);
    expect(bgPopup.listenerCount('framenavigated')).toBe(0);
    expect(pushedStates(send).at(-1)?.sessions?.some((s) => s.sessionId === 's1')).toBe(false);
  });

  it('builtin 派生子会话：投影携带 hostSessionId/hostLabel，reveal 回传 hostSessionId，共享 user 页已被父占位时零等待转入独立 agent 页并在 releaseSession 摘净监听', async () => {
    const pages: FakePage[] = [];
    const ctx = {
      pages: () => pages.filter((p) => !p.closed),
      newPage: async () => {
        const p = new FakePage('unused');
        pages.push(p);
        return p;
      },
      newCDPSession: async (p: FakePage) => fakeCdpSession(p),
    };
    const userPage = new FakePage('tgt-u', { url: 'https://user.test/', goto: 'navigate', evaluate: () => true });
    userPage.ctx = ctx as never;
    const childAgentPage = new FakePage('tgt-ca', { url: 'about:blank', goto: 'navigate', evaluate: () => true });
    childAgentPage.ctx = ctx as never;
    pages.push(userPage);

    const tabs: Array<BuiltinAgentTabTarget & { ownerSessionId?: string }> = [
      { targetId: 'tgt-u', tabId: 'tab-u', epoch: 1, sessionId: 'parent-1', webContentsId: 10, url: 'https://user.test/', title: 'User', owner: 'user', active: true, visible: true },
    ];
    const agentActivateTab = vi.fn(() => ({ ok: true, visible: true, popped: false }));
    const agentNewTab = vi.fn(async (sid: string) => {
      if (!pages.includes(childAgentPage)) pages.push(childAgentPage);
      tabs.push({
        targetId: 'tgt-ca',
        tabId: 'tab-ca',
        epoch: 1,
        sessionId: 'parent-1',
        ownerSessionId: sid,
        webContentsId: 11,
        url: 'about:blank',
        title: 'Agent',
        owner: 'agent',
        active: false,
        visible: false,
      });
      return { targetId: 'tgt-ca', tabId: 'tab-ca' };
    });

    const builtinHost: BuiltinBrowserHostLike = {
      mode: 'builtin' as const,
      running: true,
      setExitHook: vi.fn(),
      setTargetsChangedHook: vi.fn(),
      ensure: async () => 9222,
      stop: vi.fn(),
      ensureAgentTab: async () => ({ targetId: 'tgt-u' }),
      agentListTabs: vi.fn((sid: string) =>
        tabs.filter((t) => t.owner === 'user' || (t.ownerSessionId ?? t.sessionId) === sid),
      ),
      agentNewTab,
      agentCloseTab: vi.fn(async () => true),
      closeAgentTabs: vi.fn((sid: string) => {
        for (let i = tabs.length - 1; i >= 0; i--) {
          if (tabs[i]!.owner === 'agent' && tabs[i]!.ownerSessionId === sid) tabs.splice(i, 1);
        }
      }),
      agentMountZeroBounds: vi.fn(),
      agentSetBackgroundViewport: vi.fn(),
      agentActivateTab,
      agentViewReady: () => true,
      onAgentViewReady: () => () => undefined,
    };

    const svc = new BrowserService({
      get: () => ({
        browserUse: {
          enabled: true,
          mode: 'builtin',
          warmStart: false,
          navWhitelist: [],
          devtoolsWhitelist: [],
          agentTabs: true,
          devtoolsReadPolicy: 'ask',
        },
        fsGuard: {},
      }),
    } as never);
    svc.attach({ isDestroyed: () => false, send: vi.fn() } as never);
    svc.bindSessionResolver(((sid: string) =>
      sid === 'child-1'
        ? { engine: 'codex', permissionMode: 'yolo', hostSessionId: 'parent-1', hostLabel: 'Codex · reviewer' }
        : { engine: 'claude', permissionMode: 'yolo' }) as never);

    const anySvc = svc as unknown as {
      host: BuiltinBrowserHostLike;
      status: string;
      pwBrowser: unknown;
      mcp: unknown;
      pages: Map<string, { page?: unknown }>;
    };
    anySvc.host = builtinHost;
    anySvc.status = 'running';
    anySvc.pwBrowser = { isConnected: () => true, contexts: () => [ctx], close: async () => undefined };
    anySvc.mcp = { ensure: async () => undefined, close: async () => undefined, forgetSession: vi.fn() };

    // 1) 父会话先读取/占坑 userPage；随后子代理 snapshot 必须零超时转建独立 agent tab 并带入 user.test URL
    await svc.execute('parent-1', 'snapshot', {});
    expect(anySvc.pages.get('parent-1')?.page).toBe(userPage);

    const childSnap = await svc.execute('child-1', 'snapshot', {});
    expect(childSnap.isError).toBeUndefined();
    expect(agentNewTab).toHaveBeenCalledTimes(1);
    expect(anySvc.pages.get('child-1')?.page).toBe(childAgentPage);
    expect(childAgentPage.url()).toBe('https://user.test/');

    // 2) 活动投影必须包含 hostSessionId / hostLabel，revealSessionPage 返回 hostSessionId 且不篡改绑定
    const childActivity = svc.getState().sessions?.find((s) => s.sessionId === 'child-1');
    expect(childActivity).toMatchObject({
      sessionId: 'child-1',
      hostSessionId: 'parent-1',
      hostLabel: 'Codex · reviewer',
      canReveal: true,
    });
    const revealRes = svc.revealSessionPage('child-1', childActivity?.pageId);
    expect(revealRes).toMatchObject({
      ok: true,
      mode: 'dock',
      tabId: 'tab-ca',
      hostSessionId: 'parent-1',
    });
    expect(anySvc.pages.get('child-1')?.page).toBe(childAgentPage);

    // 3) 若子代理独立认领并绑定共享 userPage 后释放会话，必须通过 appPageOff 摘净 close/crash 监听
    await svc.releaseSession('parent-1');
    await svc.releaseSession('child-1');
    expect(userPage.listenerCount('close')).toBe(0);
    expect(userPage.listenerCount('crash')).toBe(0);

    await svc.execute('child-1', 'snapshot', {});
    expect(anySvc.pages.get('child-1')?.page).toBe(userPage);
    expect(userPage.listenerCount('close')).toBeGreaterThan(0);
    await svc.releaseSession('child-1');
    expect(userPage.listenerCount('close')).toBe(0);
    expect(userPage.listenerCount('crash')).toBe(0);
  });
});
