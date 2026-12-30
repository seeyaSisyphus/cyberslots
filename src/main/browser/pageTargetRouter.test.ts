/**
 * Step 2.2 专项测试：
 * - 非粘性显式 `pageId` 权威路由（绝不改 `selectedPageId` / `activePage()` / UI 活动页签）
 * - 内置冻结页后台无抢焦解冻（`agentThawTab` + `[thawed=true]` + `initScript` 重放）
 * - `select_page({ pageId, keepAlive })` 真实增删 `SessionBucket.keepAliveTabs`
 * - `mockEarlyRouter` + `mock_route({ pageId, unmatchedPolicy })` + `mock_route({ pageId, batch })`
 * - `screencast_stop` / `performance_stop_trace` / `performance_analyze_insight` / `clear_console` 显式 `pageId` 路由与不匹配报错
 * - `downloads({ pageId })` 透传 `originTabKey` 及跨会话/失效 fail-closed
 */

import { describe, expect, it, vi } from "vitest";
import type { Page } from "playwright-core";

import type { SettingsStore } from "../config/settings";
import { BrowserService } from "./BrowserService";
import type { BuiltinAgentTabTarget, BuiltinBrowserHostLike } from "./hostTypes";
import { listMockRoutes, runMockTool } from "./mockTools";
import { routeEarlyMockTool } from "./mockEarlyRouter";
import { newPageLedger } from "./pageIdentity";
import { createSessionBucket, resolveEffectiveUnmatchedPolicy, type SessionBucket } from "./sessionBucket";

vi.mock("electron", () => ({
  app: { getPath: () => "/tmp" },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
}));

function makeSettings(): SettingsStore {
  const value = {
    browserUse: {
      enabled: true,
      mode: "builtin",
      agentTabs: true,
      navWhitelist: ["a.example", "b.example", "frozen.example"],
      devtoolsReadPolicy: "allow",
      devtoolsWhitelist: ["a.example", "b.example"],
    },
    fsGuard: [],
  };
  return {
    get: () => value,
    onChange: () => () => undefined,
  } as unknown as SettingsStore;
}

function textOf(res: { content: Array<{ type: string; text?: string }> }): string {
  const first = res.content[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

function createFakeCdpPage(targetId: string, initialUrl: string, title: string) {
  const base = {} as Page & {
    targetId: string;
    _title: string;
    _url: string;
    _closed: boolean;
    gotoCalls: string[];
    routeCalls: number;
    unrouteCalls: number;
    emitClose: () => void;
  };
  const closeHandlers = new Set<() => void>();
  base.targetId = targetId;
  base._title = title;
  base._url = initialUrl;
  base._closed = false;
  base.gotoCalls = [];
  base.routeCalls = 0;
  base.unrouteCalls = 0;
  base.url = () => base._url;
  base.title = async () => base._title;
  base.isClosed = () => base._closed;
  const fakeMainFrame = { url: () => base._url };
  base.mainFrame = (() => fakeMainFrame) as unknown as Page["mainFrame"];
  base.frames = (() => [fakeMainFrame]) as unknown as Page["frames"];
  base.goto = (async (u: string) => {
    base._url = u;
    base.gotoCalls.push(u);
    return null;
  }) as unknown as Page["goto"];
  base.evaluate = (async (expr: unknown) => (expr === "true" ? true : undefined)) as unknown as Page["evaluate"];
  base.route = (async () => {
    base.routeCalls += 1;
  }) as unknown as Page["route"];
  base.unroute = (async () => {
    base.unrouteCalls += 1;
  }) as unknown as Page["unroute"];
  (base as unknown as { on: (ev: string, fn: () => void) => unknown }).on = (ev: string, fn: () => void) => {
    if (ev === "close") closeHandlers.add(fn);
    return base;
  };
  (base as unknown as { off: (ev: string, fn: () => void) => unknown }).off = (ev: string, fn: () => void) => {
    if (ev === "close") closeHandlers.delete(fn);
    return base;
  };
  base.emitClose = () => {
    base._closed = true;
    for (const fn of [...closeHandlers]) fn();
  };
  const cdp = {
    send: vi.fn(async (method: string) => {
      if (method === "Target.getTargetInfo") return { targetInfo: { targetId } };
      if (method === "Page.addScriptToEvaluateOnNewDocument") return { identifier: `init-${targetId}` };
      if (method === "Accessibility.getFullAXTree") return { nodes: [] };
      return {};
    }),
    on: vi.fn(),
    off: vi.fn(),
    detach: vi.fn(async () => undefined),
  };
  (base as unknown as { context: () => unknown }).context = () => ({
    newCDPSession: async () => cdp,
  });
  return { page: base, cdp };
}

function builtinHarness() {
  const pageA = createFakeCdpPage("t-a", "https://a.example/", "Tab A");
  const pageB = createFakeCdpPage("t-b", "https://b.example/", "Tab B");
  const pageThawed = createFakeCdpPage("t-thawed", "https://frozen.example/", "Frozen Tab");
  const pages: Array<Page> = [pageA.page, pageB.page];
  let frozenTabIsFrozen = true;
  let uiActiveTabId = "tab-a";

  const agentActivateTab = vi.fn((_sid: string, tabId: string) => {
    uiActiveTabId = tabId;
    if (tabId === "tab-frozen" && frozenTabIsFrozen) {
      frozenTabIsFrozen = false;
      if (!pages.includes(pageThawed.page)) pages.push(pageThawed.page);
    }
    return { ok: true, visible: true, popped: false };
  });
  const agentThawTab = vi.fn((_sid: string, tabId: string) => {
    if (tabId === "tab-frozen" && frozenTabIsFrozen) {
      frozenTabIsFrozen = false;
      if (!pages.includes(pageThawed.page)) pages.push(pageThawed.page);
    }
    return true;
  });
  const agentSetTabKeepAlive = vi.fn(() => true);
  const agentDownloadSnapshot = vi.fn(async (_sid: string, originTabKey?: string) => {
    if (originTabKey === "1:tab-a") {
      return [
        {
          id: "dl-a",
          name: "a.pdf",
          state: "completed" as const,
          receivedBytes: 10,
          totalBytes: 10,
          startedAt: 1,
          endedAt: 2,
          landed: true,
          sizeBytes: 10,
          sizeMatch: true,
          redactedUrl: "https://a.example/a.pdf",
          host: "a.example",
        },
      ];
    }
    return [];
  });
  const agentDownloadVerify = vi.fn(async (_sid: string, id: string, originTabKey?: string) => {
    if (id === "dl-a" && originTabKey === "1:tab-a") {
      return { ok: true as const, id, sizeBytes: 10, sha256: "abc123", sizeMatch: true };
    }
    return { ok: false as const, id, reason: "not-found" as const };
  });

  const host: BuiltinBrowserHostLike = {
    mode: "builtin",
    running: true,
    setExitHook: () => undefined,
    ensure: async () => 9222,
    stop: () => undefined,
    ensureAgentTab: async () => ({ targetId: "t-a" }),
    agentListTabs: (_sid, opts) => {
      const live: BuiltinAgentTabTarget[] = [
        {
          targetId: "t-a",
          tabId: "tab-a",
          epoch: 1,
          sessionId: "s1",
          webContentsId: 101,
          url: pageA.page.url(),
          title: "Tab A",
          owner: "agent",
          active: uiActiveTabId === "tab-a",
          visible: true,
        },
        {
          targetId: "t-b",
          tabId: "tab-b",
          epoch: 1,
          sessionId: "s1",
          webContentsId: 102,
          url: pageB.page.url(),
          title: "Tab B",
          owner: "agent",
          active: uiActiveTabId === "tab-b",
          visible: false,
        },
      ];
      if (!frozenTabIsFrozen) {
        live.push({
          targetId: "t-thawed",
          tabId: "tab-frozen",
          epoch: 1,
          sessionId: "s1",
          webContentsId: 103,
          url: pageThawed.page.url(),
          title: "Frozen Tab",
          owner: "user",
          active: uiActiveTabId === "tab-frozen",
          visible: false,
        });
      } else if (opts?.includeFrozen) {
        live.push({
          targetId: "frozen:tab-frozen",
          tabId: "tab-frozen",
          epoch: 1,
          sessionId: "s1",
          webContentsId: 0,
          url: "https://frozen.example/",
          title: "Frozen Tab",
          owner: "user",
          active: false,
          visible: false,
          frozen: true,
          ready: false,
        });
      }
      return live;
    },
    agentNewTab: async () => null,
    agentCloseTab: async () => true,
    closeAgentTabs: () => undefined,
    agentMountZeroBounds: () => undefined,
    agentSetBackgroundViewport: () => undefined,
    agentActivateTab,
    agentThawTab,
    agentSetTabKeepAlive,
    agentDownloadSnapshot,
    agentDownloadVerify,
    agentViewReady: () => true,
    onAgentViewReady: () => () => undefined,
  };

  const ctx = {
    pages: () => pages,
    newCDPSession: async (p: Page) => (p as unknown as { context: () => { newCDPSession: () => Promise<unknown> } }).context().newCDPSession(),
  };
  const svc = new BrowserService(makeSettings());
  (svc as unknown as { host: BuiltinBrowserHostLike }).host = host;
  svc.bindSessionResolver((() => ({ engine: "kimi", permissionMode: "yolo" })) as never);
  (svc as unknown as { status: string }).status = "running";
  (svc as unknown as { pwBrowser: unknown }).pwBrowser = {
    isConnected: () => true,
    contexts: () => [ctx],
  };

  const syncTabs = async (): Promise<void> => {
    const ref = (svc as unknown as { refFor: (sid: string) => SessionBucket }).refFor("s1");
    const sync = (svc as unknown as {
      syncBuiltinPage: (sid: string, r: SessionBucket, targetId: string) => Promise<Page | undefined>;
    }).syncBuiltinPage.bind(svc);
    await sync("s1", ref, "t-a");
    await sync("s1", ref, "t-b");
  };

  return {
    svc,
    syncTabs,
    pageA,
    pageB,
    pageThawed,
    agentActivateTab,
    agentThawTab,
    agentSetTabKeepAlive,
    agentDownloadSnapshot,
    agentDownloadVerify,
    getUiActiveTabId: () => uiActiveTabId,
  };
}

describe("Step 2.2: 非粘性 pageId 路由、后台解冻、keepAlive、Mock 早分发与下载 originTabKey", () => {
  it("内置冻结页传显式 pageId 走后台 agentThawTab 解冻且不改 selectedPageId / UI 活动页签，并透出 thawed=true", async () => {
    const h = builtinHarness();
    await h.syncTabs();
    const listRes = await h.svc.execute("s1", "list_pages", {});
    const listed = JSON.parse(textOf(listRes)) as Array<{ tabId: string; pageId: string; frozen?: boolean }>;
    const tabAId = listed.find((t) => t.tabId === "tab-a")!.pageId;
    const frozenId = listed.find((t) => t.tabId === "tab-frozen")!.pageId;
    expect(tabAId).toBeTruthy();
    expect(frozenId).toBeTruthy();

    // 先选中 tab-a
    const sel = await h.svc.execute("s1", "select_page", { pageId: tabAId });
    expect(sel.isError).toBeUndefined();
    const bucket = (h.svc as unknown as { pages: Map<string, SessionBucket> }).pages.get("s1")!;
    expect(bucket.selectedPageId).toBe(tabAId);
    expect(h.getUiActiveTabId()).toBe("tab-a");

    // 显式 pageId 指向冻结页执行 navigate_page：必须用 agentThawTab（非 agentActivateTab），且不改 selectedPageId 与 UI activeTab
    const nav = await h.svc.execute("s1", "navigate_page", {
      pageId: frozenId,
      url: "https://frozen.example/reloaded",
    });
    expect(nav.isError).toBeUndefined();
    expect(h.agentThawTab).toHaveBeenCalledWith("s1", "tab-frozen");
    expect(h.agentActivateTab).not.toHaveBeenCalled();
    expect(h.getUiActiveTabId()).toBe("tab-a");
    expect(bucket.selectedPageId).toBe(tabAId);
    expect(bucket.activePage()).toBe(h.pageA.page);
    expect(textOf(nav)).toContain("thawed=true");
    expect(h.pageThawed.page.gotoCalls).toContain("https://frozen.example/reloaded");
  });

  it("select_page({ pageId, keepAlive }) 真实增删 SessionBucket.keepAliveTabs 并同步宿主", async () => {
    const h = builtinHarness();
    await h.syncTabs();
    const listRes = await h.svc.execute("s1", "list_pages", {});
    const listed = JSON.parse(textOf(listRes)) as Array<{ tabId: string; pageId: string }>;
    const tabBId = listed.find((t) => t.tabId === "tab-b")!.pageId;

    const enable = await h.svc.execute("s1", "select_page", { pageId: tabBId, keepAlive: true });
    expect(enable.isError).toBeUndefined();
    expect(textOf(enable)).toContain("[keepAlive=true]");
    const bucket = (h.svc as unknown as { pages: Map<string, SessionBucket> }).pages.get("s1")!;
    expect(bucket.keepAliveTabs?.has("1:tab-b")).toBe(true);
    expect(h.agentSetTabKeepAlive).toHaveBeenCalledWith("s1", "tab-b", true);

    const disable = await h.svc.execute("s1", "select_page", { pageId: tabBId, keepAlive: false });
    expect(disable.isError).toBeUndefined();
    expect(textOf(disable)).toContain("[keepAlive=false]");
    expect(bucket.keepAliveTabs?.has("1:tab-b")).toBe(false);
    expect(h.agentSetTabKeepAlive).toHaveBeenCalledWith("s1", "tab-b", false);
  });

  it("downloads({ pageId }) 按 PageLedger 校验并透传 originTabKey，无效或他会话 pageId fail-closed", async () => {
    const h = builtinHarness();
    await h.syncTabs();
    const listRes = await h.svc.execute("s1", "list_pages", {});
    const listed = JSON.parse(textOf(listRes)) as Array<{ tabId: string; pageId: string }>;
    const tabAId = listed.find((t) => t.tabId === "tab-a")!.pageId;
    const tabBId = listed.find((t) => t.tabId === "tab-b")!.pageId;

    const okList = await h.svc.execute("s1", "downloads", { action: "list", pageId: tabAId });
    expect(okList.isError).toBeUndefined();
    expect(h.agentDownloadSnapshot).toHaveBeenCalledWith("s1", "1:tab-a");
    expect(JSON.parse(textOf(okList))).toMatchObject({ ok: true, count: 1 });

    const bList = await h.svc.execute("s1", "downloads", { action: "list", pageId: tabBId });
    expect(bList.isError).toBeUndefined();
    expect(h.agentDownloadSnapshot).toHaveBeenCalledWith("s1", "1:tab-b");
    expect(JSON.parse(textOf(bList))).toMatchObject({ ok: true, count: 0 });

    const verifyMiss = await h.svc.execute("s1", "downloads", {
      action: "verify",
      id: "dl-a",
      pageId: tabBId,
    });
    expect(verifyMiss.isError).toBe(true);
    expect(h.agentDownloadVerify).toHaveBeenCalledWith("s1", "dl-a", "1:tab-b");

    // 伪造/他会话 pageId 在触达宿主下载接口前即 fail-closed 拦截
    h.agentDownloadSnapshot.mockClear();
    const invalid = await h.svc.execute("s1", "downloads", { action: "list", pageId: "p-unknown-999" });
    expect(invalid.isError).toBe(true);
    expect(JSON.parse(textOf(invalid))).toMatchObject({ errorCode: "PAGE_UNAVAILABLE" });
    expect(h.agentDownloadSnapshot).not.toHaveBeenCalled();
  });

  it("screencast_stop / performance_stop_trace / performance_analyze_insight 显式 pageId 失配报 PAGE_TARGET_MISMATCH 且不误停他页", async () => {
    const h = builtinHarness();
    await h.syncTabs();
    const listRes = await h.svc.execute("s1", "list_pages", {});
    const listed = JSON.parse(textOf(listRes)) as Array<{ tabId: string; pageId: string }>;
    const tabAId = listed.find((t) => t.tabId === "tab-a")!.pageId;
    const tabBId = listed.find((t) => t.tabId === "tab-b")!.pageId;
    await h.svc.execute("s1", "select_page", { pageId: tabAId });

    const bucket = (h.svc as unknown as { pages: Map<string, SessionBucket> }).pages.get("s1")!;
    const psA = bucket.ensurePageSession(h.pageA.page, tabAId);
    psA.recording = { cast: { stop: vi.fn() } } as never;
    psA.perfTrace = { startedAt: 1 } as never;
    psA.lastPerfReport = { summary: {} } as never;

    for (const tool of ["screencast_stop", "performance_stop_trace", "performance_analyze_insight"]) {
      const res = await h.svc.execute("s1", tool, { pageId: tabBId });
      expect(res.isError, `${tool} should reject mismatched pageId`).toBe(true);
      expect(JSON.parse(textOf(res))).toMatchObject({
        ok: false,
        errorCode: "PAGE_TARGET_MISMATCH",
        expectedPageId: tabBId,
        actualPageId: tabAId,
      });
    }
    // tab A 的状态完好无损
    expect(psA.recording).toBeDefined();
    expect(psA.perfTrace).toBeDefined();
    expect(psA.lastPerfReport).toBeDefined();
  });

  it("mock_route({ pageId, unmatchedPolicy }) 与 batch 顶层 pageId 仅作用于目标页，绝不触碰他页或修改活动页", async () => {
    const h = builtinHarness();
    await h.syncTabs();
    const listRes = await h.svc.execute("s1", "list_pages", {});
    const listed = JSON.parse(textOf(listRes)) as Array<{ tabId: string; pageId: string }>;
    const tabAId = listed.find((t) => t.tabId === "tab-a")!.pageId;
    const tabBId = listed.find((t) => t.tabId === "tab-b")!.pageId;
    await h.svc.execute("s1", "select_page", { pageId: tabAId });

    // 给 tab-b 设 policyOnly + pageId：仅影响 tab-b，绝不污染 tab-a 或 sessionUnmatchedPolicy
    const polRes = await h.svc.execute("s1", "mock_route", {
      pageId: tabBId,
      unmatchedPolicy: "block-api",
    });
    expect(polRes.isError).toBeUndefined();
    const bucket = (h.svc as unknown as { pages: Map<string, SessionBucket> }).pages.get("s1")!;
    const psA = bucket.ensurePageSession(h.pageA.page, tabAId);
    const psB = bucket.ensurePageSession(h.pageB.page, tabBId);
    expect(bucket.selectedPageId).toBe(tabAId);
    expect(bucket.sessionUnmatchedPolicy).toBeUndefined();
    expect(resolveEffectiveUnmatchedPolicy(bucket, psB)).toBe("block-api");
    expect(resolveEffectiveUnmatchedPolicy(bucket, psA)).toBe("passthrough");

    // 批量 mock_route({ pageId: tabBId, batch }) 绑定页级项到 tab-b，会话项进 sessionMocks
    const batchRes = await h.svc.execute("s1", "mock_route", {
      pageId: tabBId,
      batch: [
        { ruleId: "b-only", urlPattern: "/api/b", body: "b" },
        { ruleId: "s-all", urlPattern: "/api/s", body: "s", scope: "session" },
      ],
    });
    expect(batchRes.isError).toBeUndefined();
    expect(JSON.parse(textOf(batchRes))).toMatchObject({ pageId: tabBId, completed: 2 });
    expect(psB.pageMocks.map((e) => e.id)).toEqual(["b-only"]);
    expect(psA.pageMocks).toHaveLength(0);
    expect(bucket.sessionMocks.map((e) => e.id)).toEqual(["s-all"]);

    // 对 tab-a 执行 set_mock_enabled({ pageId: tabAId, ruleId: "b-only" }) → 跨页归属不匹配报 PAGE_TARGET_MISMATCH
    const mismatchSet = await h.svc.execute("s1", "set_mock_enabled", {
      pageId: tabAId,
      ruleId: "b-only",
      enabled: false,
    });
    expect(mismatchSet.isError).toBe(true);
    expect(JSON.parse(textOf(mismatchSet))).toMatchObject({
      errorCode: "PAGE_TARGET_MISMATCH",
      expectedPageId: tabAId,
      actualPageId: tabBId,
    });
    // b-only 仍为 enabled
    expect(psB.pageMocks[0]!.enabled).toBe(true);

    // clear_mocks({ pageId: tabBId }) 只清 tab-b，不误清 sessionMocks
    const clearB = await h.svc.execute("s1", "clear_mocks", { pageId: tabBId });
    expect(clearB.isError).toBeUndefined();
    expect(psB.pageMocks).toHaveLength(0);
    expect(bucket.sessionMocks.map((e) => e.id)).toEqual(["s-all"]);
    expect(bucket.selectedPageId).toBe(tabAId);
  });

  it("routeEarlyMockTool 绝不早退 mock_route，且对非法/他会话/错页 ruleId 均 fail-closed", async () => {
    const ledger = newPageLedger("test0000");
    const bucket = createSessionBucket();
    const p1 = createFakeCdpPage("t1", "https://a.example/", "P1").page;
    const p2 = createFakeCdpPage("t2", "https://b.example/", "P2").page;
    const r1 = ledger.bind(p1, { origin: "browser", ownsPage: true, owner: "s1" });
    const r2 = ledger.bind(p2, { origin: "browser", ownsPage: true, owner: "s1" });
    const pOther = createFakeCdpPage("t3", "https://c.example/", "P3").page;
    const rOther = ledger.bind(pOther, { origin: "browser", ownsPage: true, owner: "s2" });

    await runMockTool("s1", bucket, p1, "mock_route", { ruleId: "only-p1", urlPattern: "/api/1", body: "1" }, () => true, undefined, {
      targetPageId: r1.id,
      explicitPageTarget: true,
    });

    const routerHost = {
      host: { mode: "managed" as const, running: true, setExitHook: () => undefined, ensure: async () => 0, stop: () => undefined },
      ledger,
      pages: new Map([["s1", bucket]]),
    };

    // mock_route 绝不进早退路由
    expect(
      routeEarlyMockTool(routerHost, "s1", "mock_route", bucket, { pageId: r1.id, urlPattern: "/x" }, listMockRoutes),
    ).toBeUndefined();

    // 他会话 pageId 报 PAGE_UNAVAILABLE
    const otherRes = routeEarlyMockTool(routerHost, "s1", "list_mocks", bucket, { pageId: rOther.id }, listMockRoutes);
    expect(otherRes?.isError).toBe(true);
    expect(JSON.parse(textOf(otherRes!))).toMatchObject({ errorCode: "PAGE_UNAVAILABLE" });

    // list_mocks({ pageId: r2.id }) 不含 r1 的 page-scoped 规则
    const list2 = routeEarlyMockTool(routerHost, "s1", "list_mocks", bucket, { pageId: r2.id }, listMockRoutes);
    expect(list2?.isError).toBeUndefined();
    expect(JSON.parse(textOf(list2!)).mocks).toHaveLength(0);

    // clear_mocks({ pageId: r2.id, ruleId: "only-p1" }) 报 PAGE_TARGET_MISMATCH
    const badClear = routeEarlyMockTool(
      routerHost,
      "s1",
      "clear_mocks",
      bucket,
      { pageId: r2.id, ruleId: "only-p1" },
      listMockRoutes,
    );
    expect(badClear?.isError).toBe(true);
    expect(JSON.parse(textOf(badClear!))).toMatchObject({
      errorCode: "PAGE_TARGET_MISMATCH",
      expectedPageId: r2.id,
      actualPageId: r1.id,
    });
  });

  it("Wave 2 回归：clear_console 显式 pageId 仅清目标页；他会话真实 pageId 调 downloads(list/verify) 触达宿主前 fail-closed；screencast/performance 正向命中目标页", async () => {
    const h = builtinHarness();
    await h.syncTabs();
    const listRes = await h.svc.execute("s1", "list_pages", {});
    const listed = JSON.parse(textOf(listRes)) as Array<{ tabId: string; pageId: string }>;
    const tabAId = listed.find((t) => t.tabId === "tab-a")!.pageId;
    const tabBId = listed.find((t) => t.tabId === "tab-b")!.pageId;
    await h.svc.execute("s1", "select_page", { pageId: tabAId });

    // 1) clear_console({ pageId: tabBId, target: "console" }) 只清 tab-b，不改活动页 tab-a
    const clearSpy = vi.fn(() => true);
    const anySvc = h.svc as unknown as {
      ledger: ReturnType<typeof newPageLedger>;
      pages: Map<string, SessionBucket>;
      builtinWebBrowser: () => unknown;
    };
    anySvc.builtinWebBrowser = () => ({ agentClearDebug: clearSpy });
    const clrRes = await h.svc.execute("s1", "clear_console", { pageId: tabBId, target: "console" });
    expect(clrRes.isError).toBeUndefined();
    expect(clearSpy).toHaveBeenCalledWith("s1", "tab-b", "console");
    expect(anySvc.pages.get("s1")?.selectedPageId).toBe(tabAId);

    // 2) 真实归属 s2 的有效 pageId，在 s1 调 downloads(list/verify) 必须在触达宿主前 fail-closed
    const foreignPage = createFakeCdpPage("t-s2", "https://s2.example/", "S2").page;
    const foreignRec = anySvc.ledger.bind(foreignPage, {
      origin: "builtin",
      ownsPage: true,
      owner: "s2",
      builtin: { epoch: 2, tabId: "tab-s2" },
    });
    h.agentDownloadSnapshot.mockClear();
    h.agentDownloadVerify.mockClear();
    const dlList = await h.svc.execute("s1", "downloads", { action: "list", pageId: foreignRec.id });
    const dlVerify = await h.svc.execute("s1", "downloads", { action: "verify", id: "dl-a", pageId: foreignRec.id });
    expect(dlList.isError).toBe(true);
    expect(dlVerify.isError).toBe(true);
    expect(JSON.parse(textOf(dlList))).toMatchObject({ errorCode: "PAGE_UNAVAILABLE" });
    expect(JSON.parse(textOf(dlVerify))).toMatchObject({ errorCode: "PAGE_UNAVAILABLE" });
    expect(h.agentDownloadSnapshot).not.toHaveBeenCalled();
    expect(h.agentDownloadVerify).not.toHaveBeenCalled();

    // 3) screencast_stop / performance_analyze_insight 显式传 tabBId 正向命中 tab-b 持有状态（不触碰 tab-a）
    const bucket = anySvc.pages.get("s1")!;
    const psB = bucket.ensurePageSession(h.pageB.page, tabBId);
    psB.lastPerfReport = {
      traceId: "tr-b",
      url: "https://b.example/",
      cwv: { lcpMs: 50 },
    } as never;
    const perfRes = await h.svc.execute("s1", "performance_analyze_insight", { pageId: tabBId, section: "cwv" });
    expect(perfRes.isError).toBeUndefined();
    expect(textOf(perfRes)).toContain("tr-b");
  });

  it("PR-13：pageUnavailableText 与 pageStaleText 携带 category/recoverable/retryable/hint", async () => {
    const { pageStaleText, pageUnavailableText } = await import("./pageTargetRouter");
    expect(JSON.parse(pageUnavailableText("p-missing"))).toMatchObject({
      ok: false,
      errorCode: "PAGE_UNAVAILABLE",
      category: "stale",
      recoverable: false,
      retryable: false,
      lifecycleState: "unavailable",
      statePreserved: false,
    });
    expect(JSON.parse(pageStaleText("p-old", "closed"))).toMatchObject({
      ok: false,
      errorCode: "PAGE_STALE",
      category: "stale",
      recoverable: false,
      retryable: false,
      reason: "closed",
    });
  });
});
