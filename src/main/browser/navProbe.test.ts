/**
 * navProbe 单测（Step 3.1）：验证 `toPlaywrightWaitUntil` 基础档映射、
 * 5 导航动作（goto / reload / goBack / goForward / runNavOrReloadAction + new_page）
 * 对 `waitUntil: "network-quiet"` 的全链处理：
 * - 绝不把 `"network-quiet"` 直接透传给 Playwright；
 * - 监听在导航动作发起前安装；
 * - 到达后等待静默窗并在超时时优雅降级 `partial: true`（不抛错）；
 * - `runNavOrReloadAction` 在 `waitUntil: "network-quiet"` 下不重复叠加 `settleDomQuiet`。
 */

import { EventEmitter } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { CDPSession, Page } from "playwright-core";

import {
  applyStaticHtmlHarness,
  gotoResolvingLostLifecycle,
  historyNavResolvingLostLifecycle,
  parseNavWaitUntil,
  reloadResolvingLostLifecycle,
  runNavOrReloadAction,
  toPlaywrightWaitUntil,
  type NavOrReloadHost,
} from "./navProbe";
import type { NetworkQuietResult } from "./networkQuietWait";
import { newPageLedger } from "./pageIdentity";
import { runNewPage, type PageToolHost } from "./pageTools";
import { createSessionBucket } from "./sessionBucket";

function makeReq(resourceType: string, url: string, method = "GET") {
  return {
    resourceType: () => resourceType,
    url: () => url,
    method: () => method,
  };
}

function makeFakeNavPage(initialUrl = "https://example.com/a") {
  const ev = new EventEmitter();
  let curUrl = initialUrl;
  const gotoCalls: Array<{ url: string; opts: unknown; listenersAtStart: number }> = [];
  const reloadCalls: Array<{ opts: unknown; listenersAtStart: number }> = [];
  const goBackCalls: Array<{ opts: unknown; listenersAtStart: number }> = [];
  const goForwardCalls: Array<{ opts: unknown; listenersAtStart: number }> = [];

  const page = {
    url: () => curUrl,
    isClosed: () => false,
    on: (name: string, fn: (...a: unknown[]) => void) => ev.on(name, fn),
    off: (name: string, fn: (...a: unknown[]) => void) => ev.off(name, fn),
    evaluate: vi.fn(async () => ({ href: curUrl, rs: "complete", ageMs: 10 })),
    goto: vi.fn(async (url: string, opts: unknown) => {
      gotoCalls.push({ url, opts, listenersAtStart: ev.listenerCount("request") });
      curUrl = url;
      const req = makeReq("fetch", "https://example.com/api/data");
      ev.emit("request", req);
      setTimeout(() => ev.emit("requestfinished", req), 5);
    }),
    reload: vi.fn(async (opts: unknown) => {
      reloadCalls.push({ opts, listenersAtStart: ev.listenerCount("request") });
      const req = makeReq("xhr", "https://example.com/api/reload");
      ev.emit("request", req);
      setTimeout(() => ev.emit("requestfinished", req), 5);
    }),
    goBack: vi.fn(async (opts: unknown) => {
      goBackCalls.push({ opts, listenersAtStart: ev.listenerCount("request") });
      curUrl = "https://example.com/prev";
    }),
    goForward: vi.fn(async (opts: unknown) => {
      goForwardCalls.push({ opts, listenersAtStart: ev.listenerCount("request") });
      curUrl = "https://example.com/next";
    }),
  } as unknown as Page;

  return { page, ev, gotoCalls, reloadCalls, goBackCalls, goForwardCalls };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("navProbe — waitUntil: 'network-quiet'", () => {
  it("parseNavWaitUntil 与 toPlaywrightWaitUntil 映射精确且绝不透传 network-quiet", () => {
    expect(parseNavWaitUntil("network-quiet")).toBe("network-quiet");
    expect(toPlaywrightWaitUntil("network-quiet")).toBe("domcontentloaded");
    expect(toPlaywrightWaitUntil(undefined)).toBe("domcontentloaded");
    expect(toPlaywrightWaitUntil("commit")).toBe("commit");
    expect(toPlaywrightWaitUntil("load")).toBe("load");
    expect(toPlaywrightWaitUntil("networkidle")).toBe("networkidle");
  });

  it("gotoResolvingLostLifecycle: 导航前装监听、传 domcontentloaded、追踪请求并等待静默", async () => {
    const { page, ev, gotoCalls } = makeFakeNavPage();
    let quietRes: NetworkQuietResult | undefined;
    await gotoResolvingLostLifecycle(page, "https://example.com/b", 5_000, "network-quiet", {
      networkQuietMs: 20,
      networkQuietTimeoutMs: 500,
      onNetworkQuiet: (r) => {
        quietRes = r;
      },
    });
    expect(gotoCalls).toHaveLength(1);
    expect(gotoCalls[0]!.listenersAtStart).toBe(1);
    expect((gotoCalls[0]!.opts as { waitUntil: string }).waitUntil).toBe("domcontentloaded");
    expect(quietRes).toMatchObject({ quiet: true, partial: false, trackedCount: 1, inFlightCount: 0 });
    expect(ev.listenerCount("request")).toBe(0);
  });

  it("reloadResolvingLostLifecycle: 传 domcontentloaded、导航前装监听并在结束后清理", async () => {
    const { page, ev, reloadCalls } = makeFakeNavPage();
    let quietRes: NetworkQuietResult | undefined;
    await reloadResolvingLostLifecycle(page, 5_000, "network-quiet", {
      networkQuietMs: 20,
      networkQuietTimeoutMs: 500,
      onNetworkQuiet: (r) => {
        quietRes = r;
      },
    });
    expect(reloadCalls).toHaveLength(1);
    expect(reloadCalls[0]!.listenersAtStart).toBe(1);
    expect((reloadCalls[0]!.opts as { waitUntil: string }).waitUntil).toBe("domcontentloaded");
    expect(quietRes).toMatchObject({ quiet: true, partial: false, trackedCount: 1 });
    expect(ev.listenerCount("request")).toBe(0);
  });

  it("historyNavResolvingLostLifecycle (back/forward): 传 domcontentloaded 且正确静默", async () => {
    const { page, ev, goBackCalls, goForwardCalls } = makeFakeNavPage();
    let backQuiet: NetworkQuietResult | undefined;
    await historyNavResolvingLostLifecycle(page, "back", 5_000, "network-quiet", {
      networkQuietMs: 15,
      networkQuietTimeoutMs: 500,
      onNetworkQuiet: (r) => {
        backQuiet = r;
      },
    });
    expect(goBackCalls).toHaveLength(1);
    expect(goBackCalls[0]!.listenersAtStart).toBe(1);
    expect((goBackCalls[0]!.opts as { waitUntil: string }).waitUntil).toBe("domcontentloaded");
    expect(backQuiet?.quiet).toBe(true);

    let fwdQuiet: NetworkQuietResult | undefined;
    await historyNavResolvingLostLifecycle(page, "forward", 5_000, "network-quiet", {
      networkQuietMs: 15,
      networkQuietTimeoutMs: 500,
      onNetworkQuiet: (r) => {
        fwdQuiet = r;
      },
    });
    expect(goForwardCalls).toHaveLength(1);
    expect((goForwardCalls[0]!.opts as { waitUntil: string }).waitUntil).toBe("domcontentloaded");
    expect(fwdQuiet?.quiet).toBe(true);
    expect(ev.listenerCount("request")).toBe(0);
  });

  it("runNavOrReloadAction: waitUntil='network-quiet' 跳过重复 settleDomQuiet，超时降级在回执带 partial 标记", async () => {
    vi.useFakeTimers();
    const { page, ev } = makeFakeNavPage();
    (page.goto as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      // 模拟一个永不结束的 fetch 触发 5s 降级
      ev.emit("request", makeReq("fetch", "https://example.com/api/slow?token=secret123", "POST"));
    });
    const settleDomQuiet = vi.fn(async () => undefined);
    const host: NavOrReloadHost = {
      pageId: "p1",
      scopedRun: async (fn) => fn(),
      withEnhancements: async (_m, fn) => fn(),
      settleDomQuiet,
      applyBuiltinBackgroundViewport: () => undefined,
      pinnedViewport: undefined,
      setPageViewport: async () => undefined,
      refreshPageInfo: async () => undefined,
      getPageTitle: () => "Slow App",
      outcomeSuffix: () => "",
      getCdp: async () => ({ send: vi.fn(async () => ({})) }) as unknown as CDPSession,
    };

    const pending = runNavOrReloadAction(host, page, {
      kind: "navigate",
      url: "https://example.com/slow",
      ignoreCache: false,
      waitUntil: "network-quiet",
      timeoutMs: 10_000,
    });
    await vi.advanceTimersByTimeAsync(5_100);
    const res = await pending;
    expect(res.isError).toBeUndefined();
    expect(settleDomQuiet).not.toHaveBeenCalled();
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(text).toContain("[networkQuiet=");
    expect(text).toContain('"partial":true');
    expect(text).toContain('"inFlightCount":1');
    expect(text).not.toContain("secret123");
    expect(ev.listenerCount("request")).toBe(0);
  });

  it("new_page (managed): waitUntil='network-quiet' 映射为 domcontentloaded 传给 page.goto 且跳过重复 settleDomQuiet", async () => {
    vi.useFakeTimers();
    const { page, ev, gotoCalls } = makeFakeNavPage("about:blank");
    (page as unknown as { setViewportSize: ReturnType<typeof vi.fn> }).setViewportSize = vi.fn(async () => undefined);
    (page.goto as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, opts: unknown) => {
      gotoCalls.push({ url, opts, listenersAtStart: ev.listenerCount("request") });
      const req = makeReq("fetch", "https://example.com/api/init");
      ev.emit("request", req);
      setTimeout(() => ev.emit("requestfinished", req), 10);
    });

    const ledger = newPageLedger();
    const bucket = createSessionBucket();
    const settleDomQuiet = vi.fn(async () => undefined);
    const host: PageToolHost = {
      ledger,
      host: { mode: "managed" } as never,
      pages: new Map([["s1", bucket]]),
      settings: { get: () => ({ browserUse: { agentTabs: true } }) },
      refFor: () => bucket,
      context: () => ({ pages: () => [page], newPage: async () => page }),
      bindRefPage: (sid, ref, p, owns) => {
        const rec = ledger.bind(p, { origin: "browser", ownsPage: owns, owner: sid });
        ref.setActivePage(p, rec.id);
        return rec;
      },
      resetRef: () => undefined,
      repointAppPage: () => undefined,
      clearBuiltinActionBinding: () => undefined,
      setBuiltinActionPage: () => undefined,
      syncBuiltinPage: async () => page,
      settleDomQuiet,
      pageActionPending: () => false,
      refreshPageInfo: async () => undefined,
      dropPageCdp: () => undefined,
      applyBuiltinBackgroundViewport: () => undefined,
      gotoResolvingLostLifecycle: (p, u, t, w, o) => gotoResolvingLostLifecycle(p, u, t, w, o),
    };

    const pending = runNewPage(
      host,
      "s1",
      { url: "https://example.com/new", waitUntil: "network-quiet" },
      10_000,
      { width: 1280, height: 800 },
      5_000,
    );
    await vi.advanceTimersByTimeAsync(600);
    const res = await pending;
    expect(res.isError).toBeUndefined();
    expect(gotoCalls).toHaveLength(1);
    expect(gotoCalls[0]!.listenersAtStart).toBe(1);
    expect((gotoCalls[0]!.opts as { waitUntil: string }).waitUntil).toBe("domcontentloaded");
    expect(settleDomQuiet).not.toHaveBeenCalled();
    expect(ev.listenerCount("request")).toBe(0);
  });

  it("O-03/O-04: applyStaticHtmlHarness commits doc seq in begin/commit order, emits html-inject://<hash>, and aborts on failure", async () => {
    const events: string[] = [];
    let shouldFail = false;
    const cdp = {
      send: vi.fn(async (method: string) => {
        events.push(`cdp:${method}`);
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame-1" } } };
        if (method === "Page.setDocumentContent" && shouldFail) {
          throw new Error("boom");
        }
        return {};
      }),
    } as unknown as CDPSession;
    const page = { url: () => "about:blank" } as unknown as Page;

    const id1 = await applyStaticHtmlHarness(async () => cdp, page, "<title>H1</title>", 5_000, {
      onBeforeSetContent: () => { events.push("seq:begin"); },
      onAfterSetContent: (id) => { events.push(`seq:commit:${id.documentUrl}`); },
      onAbortSetContent: () => { events.push("seq:abort"); },
    });
    expect(id1.documentUrl).toBe(`html-inject://${id1.contentHash}`);
    expect(id1.contentHash).toMatch(/^[0-9a-f]{12}$/);
    expect(events).toEqual([
      "cdp:Page.getFrameTree",
      "seq:begin",
      "cdp:Page.setDocumentContent",
      `seq:commit:${id1.documentUrl}`,
    ]);

    events.length = 0;
    shouldFail = true;
    await expect(
      applyStaticHtmlHarness(async () => cdp, page, "<title>H2</title>", 5_000, {
        onBeforeSetContent: () => { events.push("seq:begin"); },
        onAfterSetContent: () => { events.push("seq:commit"); },
        onAbortSetContent: () => { events.push("seq:abort"); },
      }),
    ).rejects.toThrow("boom");
    expect(events).toEqual([
      "cdp:Page.getFrameTree",
      "seq:begin",
      "cdp:Page.setDocumentContent",
      "seq:abort",
    ]);
  });
});
