import { describe, expect, it, vi } from "vitest";
import type { BrowserWindow, WebContentsView } from "electron";

import type { WebGroup, WebTab } from "./webBrowserTypes";
import { OFF } from "./webBrowserTypes";
import {
  activateTabImpl,
  evictLruImpl,
  mountTabImpl,
  thawTabForNavigationImpl,
  type WebTabLifecycleHost,
} from "./webTabLifecycle";

function fakeView(wcId: number) {
  const setBounds = vi.fn();
  const setBackgroundThrottling = vi.fn();
  const view = {
    setBounds,
    webContents: {
      id: wcId,
      isDestroyed: () => false,
      getURL: () => "https://example.com",
      setBackgroundThrottling,
    },
  } as unknown as WebContentsView;
  return { view, setBounds, setBackgroundThrottling };
}

function fakeTab(id: string, owner: "user" | "agent", wcId: number): {
  tab: WebTab;
  setBounds: ReturnType<typeof vi.fn>;
  setBackgroundThrottling: ReturnType<typeof vi.fn>;
} {
  const { view, setBounds, setBackgroundThrottling } = fakeView(wcId);
  return {
    setBounds,
    setBackgroundThrottling,
    tab: {
      id,
      owner,
      sessionId: "s1",
      view,
      frozen: false,
      keepAlive: owner === "agent",
      zeroMounted: false,
      status: "ready",
      url: "https://example.com",
      title: id,
      errorText: "",
      ownership: "local",
      annotating: false,
      recording: false,
      recordPaused: false,
      recordSteps: [],
      recordStartedAt: 0,
      recordPausedAt: 0,
      recordPausedMs: 0,
      recordDrainUntil: 0,
      recordSignals: [],
      recordCropDirs: new Set(),
      agentInputUntil: 0,
      consoleErrors: [],
      netErrors: [],
      consoleLog: [],
      consoleSeq: 0,
      netLog: [],
      netMime: new Map(),
      netExtra: new Map(),
      netSessions: new Map(),
      netDisabledSessions: new Set(),
      netFinished: new Set(),
      netHop: new Map(),
      netBodyBytes: 0,
      netNavPending: false,
      blankNavIndexes: [],
      debugWatch: false,
      debugPreserve: false,
      debugPending: { console: [], network: [] },
      debugFlushTimer: null,
      captureReady: false,
      frameReady: false,
      layerReady: false,
      initPromise: null,
      captureEpoch: 0,
      captureWarmup: null,
      navSeq: 0,
      dead: false,
      devtoolsOpen: false,
      lastActiveAt: Date.now(),
      dbg: null,
      debuggerDeferred: false,
      mainFrameId: null,
      isoContextId: null,
      layerContexts: new Map(),
    },
  };
}

function makeHost(g: WebGroup) {
  const addChildView = vi.fn();
  const removeChildView = vi.fn();
  const mainWin = {
    isDestroyed: () => false,
    contentView: { addChildView, removeChildView },
  } as unknown as BrowserWindow;

  const applyViewport = vi.fn();
  const reapplyTabAgentViewport = vi.fn();
  const host: WebTabLifecycleHost = {
    groups: new Map([[g.sessionId, g]]),
    getWin: () => mainWin,
    cfg: () => ({
      urlOpenPreference: "internal",
      partitionScope: "project",
      ownershipRules: [],
      trustedCerts: [],
      tabLimit: 8,
      viewLruLimit: 4,
      viewportDefault: "adaptive",
      devtoolsMode: "detach",
      annotateDefaultAction: "send",
      envAnnotateConfirm: true,
      passwordManager: true,
      pageNotifications: true,
      permissions: {
        geolocation: "ask",
        notifications: "ask",
        media: "ask",
        clipboardRead: "ask",
        midi: "ask",
        openExternal: "ask",
      },
      ntlmWhitelist: "",
      popupBounds: null,
    }),
    activeTab: (grp) => grp.tabs.find((t) => t.id === grp.activeTabId) ?? grp.tabs[0]!,
    pushState: vi.fn(),
    pushOff: vi.fn(),
    sessionFor: vi.fn() as unknown as WebTabLifecycleHost["sessionFor"],
    buildView: vi.fn() as unknown as WebTabLifecycleHost["buildView"],
    loadTabUrl: vi.fn(),
    applyViewport,
    reapplyTabAgentViewport,
    fitPopup: vi.fn(),
    ensureDebugger: vi.fn(async () => ({} as Electron.Debugger)),
    captureFlags: () => ({ dbgAttached: false, captureReady: false, frameReady: false, layerReady: false, mainFrameId: null }),
    applyRecordState: vi.fn(async () => undefined),
    evalInLayer: vi.fn(async () => undefined),
    sweepRecordCrops: vi.fn(),
    clearCdpSub: vi.fn(),
    clearViewReadySubs: vi.fn(),
    clearDownloadCountsCache: vi.fn(),
    maybeEmitAgentViewReady: vi.fn(),
    closeSession: vi.fn(),
    settlePermPendingIfGroup: vi.fn(),
  };
  return { host, addChildView, removeChildView, applyViewport, reapplyTabAgentViewport };
}

function makeGroup(tabs: WebTab[], activeTabId: string): WebGroup {
  return {
    sessionId: "s1",
    root: "D:/root/s1",
    epoch: 1,
    tabs,
    activeTabId,
    tabSeq: tabs.length,
    dockRect: { x: 100, y: 0, width: 700, height: 800 },
    dockCssRect: { x: 100, y: 0, width: 700, height: 800 },
    lastKnownDockCssRect: { x: 100, y: 0, width: 700, height: 800 },
    popped: false,
    popup: null,
    popupGuests: new Set(),
    popupOverlayOpen: false,
    visible: true,
    narrowViewport: true,
    viewportPreset: "adaptive",
    permDecisions: new Map(),
    debugWatchWanted: false,
    partition: "persist:browser-test",
  };
}

describe("webTabLifecycle", () => {
  it("switching away from active agent tab keeps it zero-mounted without throttling and restores agent viewport", () => {
    const agent = fakeTab("agent-1", "agent", 1);
    const user = fakeTab("user-1", "user", 2);
    const group = makeGroup([user.tab, agent.tab], "agent-1");
    const { host, addChildView, applyViewport, reapplyTabAgentViewport } = makeHost(group);

    activateTabImpl(host, "s1", "user-1");

    expect(group.activeTabId).toBe("user-1");
    expect(agent.tab.zeroMounted).toBe(true);
    expect(addChildView).toHaveBeenCalledWith(agent.tab.view);
    expect(agent.setBounds).toHaveBeenCalledWith(OFF);
    expect(agent.setBackgroundThrottling).toHaveBeenCalledWith(false);
    expect(reapplyTabAgentViewport).toHaveBeenCalledWith(group, agent.tab);
    expect(applyViewport).toHaveBeenCalledWith(group);
  });

  it("mounting an agent tab disables background throttling even if keepAlive is false", () => {
    const agent = fakeTab("agent-1", "agent", 1);
    agent.tab.keepAlive = false;
    const user = fakeTab("user-1", "user", 2);
    user.tab.keepAlive = false;
    const group = makeGroup([user.tab, agent.tab], "agent-1");
    const { host } = makeHost(group);

    mountTabImpl(host, group, agent.tab);
    expect(agent.setBackgroundThrottling).toHaveBeenCalledWith(false);

    mountTabImpl(host, group, user.tab);
    expect(user.setBackgroundThrottling).toHaveBeenCalledWith(true);
  });

  it("thawTabForNavigationImpl 唤醒冻结页签并挂载视图但不触发旧 URL 加载", () => {
    const frozenTab = fakeTab("user-1", "user", 1).tab;
    frozenTab.frozen = true;
    frozenTab.keepAlive = false;
    frozenTab.view = null;
    const rebuilt = fakeView(99).view;
    const group = makeGroup([frozenTab], "user-1");
    const { host } = makeHost(group);
    (host.buildView as ReturnType<typeof vi.fn>).mockReturnValue(rebuilt);

    thawTabForNavigationImpl(host, group, frozenTab);

    expect(frozenTab.frozen).toBe(false);
    expect(frozenTab.keepAlive).toBe(true);
    expect(frozenTab.view).toBe(rebuilt);
    expect(host.buildView).toHaveBeenCalledWith(group, frozenTab, true);
    expect(host.loadTabUrl).not.toHaveBeenCalled();
    expect(host.pushState).toHaveBeenCalledWith(group);
  });

  it("evictLruImpl 不计入也不淘汰全冻结占位组（零视图组不受 viewLruLimit 误杀）", () => {
    const frozenTab = fakeTab("f-1", "user", 1).tab;
    frozenTab.frozen = true;
    frozenTab.keepAlive = false;
    frozenTab.view = null;
    const restoredGroup = makeGroup([frozenTab], "f-1");
    restoredGroup.sessionId = "s-restored";

    const liveOld = fakeTab("u-old", "user", 2).tab;
    liveOld.keepAlive = false;
    const liveGroupOld = makeGroup([liveOld], "u-old");
    liveGroupOld.sessionId = "s-old";

    const liveKeep = fakeTab("u-keep", "user", 3).tab;
    liveKeep.keepAlive = true;
    const liveGroupKeep = makeGroup([liveKeep], "u-keep");
    liveGroupKeep.sessionId = "s-keep";

    const { host } = makeHost(liveGroupKeep);
    const baseCfg = host.cfg();
    host.cfg = () => ({ ...baseCfg, viewLruLimit: 1 });
    host.groups.clear();
    host.groups.set("s-restored", restoredGroup);
    host.groups.set("s-old", liveGroupOld);
    host.groups.set("s-keep", liveGroupKeep);

    evictLruImpl(host, "s-keep");

    // 2 个存活组 > limit 1 → 淘汰可回收的存活组 s-old；全冻结的 s-restored 毫发无损
    expect(host.groups.has("s-restored")).toBe(true);
    expect(host.groups.has("s-old")).toBe(false);
    expect(host.groups.has("s-keep")).toBe(true);
    expect(host.pushOff).toHaveBeenCalledWith("s-old");
    expect(host.pushOff).not.toHaveBeenCalledWith("s-restored");
  });

  it("同窗切换 keepAlive 页签不调用 removeChildView（主窗 dock 与弹出窗 popup 均保留合成树挂载）", () => {
    const t1 = fakeTab("user-1", "user", 1);
    const t2 = fakeTab("user-2", "user", 2);
    t1.tab.keepAlive = true;
    t2.tab.keepAlive = true;
    const group = makeGroup([t1.tab, t2.tab], "user-1");
    const { host } = makeHost(group);

    const mainChildren: unknown[] = [t1.tab.view];
    const mainRemove = vi.fn((v: unknown) => {
      const idx = mainChildren.indexOf(v);
      if (idx >= 0) mainChildren.splice(idx, 1);
    });
    const mainAdd = vi.fn((v: unknown) => {
      const idx = mainChildren.indexOf(v);
      if (idx >= 0) mainChildren.splice(idx, 1);
      mainChildren.push(v);
    });
    const mainWin = {
      isDestroyed: () => false,
      contentView: { children: mainChildren, addChildView: mainAdd, removeChildView: mainRemove },
    } as unknown as BrowserWindow;
    host.getWin = () => mainWin;

    // 1) 主窗 dock 来回切页签：绝不触发 removeChildView
    activateTabImpl(host, "s1", "user-2");
    activateTabImpl(host, "s1", "user-1");
    expect(mainRemove).not.toHaveBeenCalled();
    expect(t2.setBounds).toHaveBeenLastCalledWith(OFF);
    expect(t1.setBounds).toHaveBeenLastCalledWith(group.dockRect);
    expect(mainChildren).toContain(t1.tab.view);
    expect(mainChildren).toContain(t2.tab.view);

    // 2) 弹出窗同窗切换（t1 在 popup，t3 也在 popup）：同样绝不触发 popup.removeChildView
    const t3 = fakeTab("user-3", "user", 3);
    t3.tab.keepAlive = true;
    group.tabs.push(t3.tab);
    const popupChildren: unknown[] = [t3.tab.view, t1.tab.view];
    mainRemove(t1.tab.view); // 模拟 popOut 已从 mainWin 摘离 t1
    mainRemove.mockClear();
    const popupRemove = vi.fn((v: unknown) => {
      const idx = popupChildren.indexOf(v);
      if (idx >= 0) popupChildren.splice(idx, 1);
    });
    const popupAdd = vi.fn((v: unknown) => {
      const idx = popupChildren.indexOf(v);
      if (idx >= 0) popupChildren.splice(idx, 1);
      popupChildren.push(v);
    });
    group.popped = true;
    group.popup = {
      isDestroyed: () => false,
      contentView: { children: popupChildren, addChildView: popupAdd, removeChildView: popupRemove },
    } as unknown as BrowserWindow;

    activateTabImpl(host, "s1", "user-3");
    activateTabImpl(host, "s1", "user-1");
    expect(popupRemove).not.toHaveBeenCalled();
    expect(popupChildren).toEqual([t3.tab.view, t1.tab.view]);

    // 3) 在弹出窗内切到仍滞留 mainWin 的后台页签 t2：只从 mainWin 摘离并迁入 popup
    activateTabImpl(host, "s1", "user-2");
    expect(mainRemove).toHaveBeenCalledWith(t2.tab.view);
    expect(popupRemove).not.toHaveBeenCalled();
    expect(popupChildren).toContain(t2.tab.view);
    expect(popupChildren).toContain(t1.tab.view);
    expect(t1.tab.zeroMounted).toBe(true);
    expect(t2.tab.zeroMounted).toBe(false);
    expect(t1.setBounds).toHaveBeenLastCalledWith(OFF);
    expect(host.fitPopup).toHaveBeenCalled();
  });
});
