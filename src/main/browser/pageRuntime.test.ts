/** pageRuntime 的异步 freshness：真实 SessionGate/PageLedger + 共享 FakePage。 */

import type { CDPSession, Page } from "playwright-core";

import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.useRealTimers();
});

import { FakePage } from "./__fixtures__/fakePage";
import { newPageLedger } from "./pageIdentity";
import type { PageRef } from "./pageRef";
import {
  dropPageCdp,
  getPageCdp,
  refreshPageInfo,
  refreshPageInfoAsync,
  type PageRuntimeHost,
} from "./pageRuntime";
import { SessionGate } from "./sessionGate";
import { UidRegistry } from "./snapshot";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeRef(page?: Page): PageRef {
  return {
    page,
    creating: undefined,
    pageUrl: undefined,
    pageTitle: undefined,
    screenshot: undefined,
    screenshotAt: 0,
    origin: "browser",
    ownsPage: true,
    appLabel: undefined,
    appConnId: undefined,
    appPages: new Set(),
    builtinPageMeta: new Map(),
    uidRegistry: new UidRegistry(),
    snapPage: undefined,
    lastSnapshotText: undefined,
    sensitiveUids: new Set(),
  };
}

function hostFor(ref: PageRef): PageRuntimeHost {
  return {
    pages: new Map([["s1", ref]]),
    ledger: newPageLedger("test"),
    sessionGate: new SessionGate(),
    focusSessionId: "s1",
    pushState: vi.fn(),
  };
}

function boundPage(host: PageRuntimeHost, ref: PageRef, tag: string): Page {
  const page = new FakePage(tag, { url: `https://${tag}.example/` }) as unknown as Page;
  ref.page = page;
  host.ledger.bind(page, { origin: "browser", ownsPage: true, owner: "s1" });
  return page;
}

describe("pageRuntime CDP freshness", () => {
  it("正常创建后按 Page 复用同一 CDPSession", async () => {
    const ref = makeRef();
    const host = hostFor(ref);
    const page = boundPage(host, ref, "a");
    const cdp = { detach: vi.fn(async () => undefined) } as unknown as CDPSession;
    const create = vi.fn(async () => cdp);
    (page as unknown as FakePage).ctx = { newCDPSession: create } as never;

    await expect(getPageCdp(host, ref, page)).resolves.toBe(cdp);
    await expect(getPageCdp(host, ref, page)).resolves.toBe(cdp);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("代次变化后迟到 session 立即 detach 且不覆盖缓存（变异点：删 await 后 current 复核 → ref.cdp 被写入且不 detach）", async () => {
    const ref = makeRef();
    const host = hostFor(ref);
    const page = boundPage(host, ref, "a");
    const gate = deferred<CDPSession>();
    const create = vi.fn(() => gate.promise);
    (page as unknown as FakePage).ctx = { newCDPSession: create } as never;
    const pending = getPageCdp(host, ref, page);
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));

    host.sessionGate.abort("s1");
    const late = { detach: vi.fn(async () => undefined) } as unknown as CDPSession;
    gate.resolve(late);

    await expect(pending).rejects.toThrow("已丢弃");
    expect(late.detach).toHaveBeenCalledTimes(1);
    expect(ref.cdp).toBeUndefined();
    expect(ref.cdpForPage).toBeUndefined();
  });

  it("title 等待期间换页：旧 URL/标题不回写新页面（变异点：await 前直接写或 await 后不复核 → 两条断言红）", async () => {
    const ref = makeRef();
    const host = hostFor(ref);
    const oldPage = boundPage(host, ref, "old");
    const title = deferred<string>();
    (oldPage as unknown as FakePage).title = () => title.promise;
    ref.pageUrl = "keep-url";
    ref.pageTitle = "keep-title";

    const pending = refreshPageInfo(host, ref, oldPage);
    boundPage(host, ref, "new");
    title.resolve("old-title");
    await pending;

    expect(ref.pageUrl).toBe("keep-url");
    expect(ref.pageTitle).toBe("keep-title");
  });

  it("非活动纳管页（appPages / popup）刷新只缓存标题并触发 pushState，不篡改当前活动页 ref.pageUrl/pageTitle", async () => {
    const ref = makeRef();
    const notePageTitle = vi.fn(() => true);
    const host: PageRuntimeHost = { ...hostFor(ref), notePageTitle };
    const activePage = boundPage(host, ref, "active");
    ref.pageUrl = "https://active.example/";
    ref.pageTitle = "Active";

    const bgPage = new FakePage("bg", { url: "https://bg.example/", title: "BG Popup" }) as unknown as Page;
    ref.appPages.add(bgPage);
    host.ledger.bind(bgPage, { origin: "app", ownsPage: false, owner: "s1" });

    await refreshPageInfo(host, ref, bgPage);

    expect(ref.page).toBe(activePage);
    expect(ref.pageUrl).toBe("https://active.example/");
    expect(ref.pageTitle).toBe("Active");
    expect(notePageTitle).toHaveBeenCalledWith(bgPage, "BG Popup");
    expect(host.pushState).toHaveBeenCalledTimes(1);
  });

  it("并发创建共享同一 newCDPSession，两个调用方都拿到同一会话", async () => {
    const ref = makeRef();
    const host = hostFor(ref);
    const page = boundPage(host, ref, "a");
    const gate = deferred<CDPSession>();
    const create = vi.fn(() => gate.promise);
    (page as unknown as FakePage).ctx = { newCDPSession: create } as never;

    const first = getPageCdp(host, ref, page);
    const second = getPageCdp(host, ref, page);
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    const cdp = { detach: vi.fn(async () => undefined) } as unknown as CDPSession;
    gate.resolve(cdp);

    await expect(first).resolves.toBe(cdp);
    await expect(second).resolves.toBe(cdp);
    expect(create).toHaveBeenCalledTimes(1);
    expect(ref.cdp).toBe(cdp);
  });

  it("换页时 detach 旧 CDP 再创建新会话", async () => {
    const ref = makeRef();
    const host = hostFor(ref);
    const oldPage = boundPage(host, ref, "old");
    const oldCdp = { detach: vi.fn(async () => undefined) } as unknown as CDPSession;
    ref.cdp = oldCdp;
    ref.cdpForPage = oldPage;
    const newPage = boundPage(host, ref, "new");
    const newCdp = { detach: vi.fn(async () => undefined) } as unknown as CDPSession;
    (newPage as unknown as FakePage).ctx = { newCDPSession: async () => newCdp } as never;

    await expect(getPageCdp(host, ref, newPage)).resolves.toBe(newCdp);
    expect(oldCdp.detach).toHaveBeenCalledTimes(1);
    expect(ref.cdp).toBe(newCdp);
  });

  it("create 前 stale 与 closed page 都在发 newCDPSession 前拒绝", async () => {
    const ref = makeRef();
    const host = hostFor(ref);
    const page = boundPage(host, ref, "a");
    const create = vi.fn();
    (page as unknown as FakePage).ctx = { newCDPSession: create } as never;

    ref.page = undefined;
    await expect(getPageCdp(host, ref, page)).rejects.toThrow("已丢弃");
    ref.page = page;
    (page as unknown as FakePage).emitClose();
    await expect(getPageCdp(host, ref, page)).rejects.toThrow("已丢弃");
    expect(create).not.toHaveBeenCalled();
  });

  it("title 失败回落空串；refreshPageInfoAsync 同步 URL、异步标题并推一次状态", async () => {
    const ref = makeRef();
    const host = hostFor(ref);
    const page = boundPage(host, ref, "a");
    (page as unknown as FakePage).title = () => Promise.reject(new Error("closed"));
    await refreshPageInfo(host, ref, page);
    expect(ref.pageTitle).toBe("");

    const title = deferred<string>();
    (page as unknown as FakePage).title = () => title.promise;
    refreshPageInfoAsync(host, ref, page, "s1");
    expect(ref.pageUrl).toBe(page.url());
    title.resolve("async-title");
    await vi.waitFor(() => expect(ref.pageTitle).toBe("async-title"));
    expect(host.pushState).toHaveBeenCalledTimes(1);
    await dropPageCdp(ref);
  });

  it("detach 悬挂也有 3s 上限并清缓存（变异点：直接 await detach → 用例无法收尾）", async () => {
    vi.useFakeTimers();
    const ref = makeRef();
    ref.cdp = { detach: vi.fn(() => new Promise<void>(() => undefined)) } as unknown as PageRef["cdp"];
    ref.cdpForPage = new FakePage("a") as unknown as Page;
    const pending = dropPageCdp(ref);
    await vi.advanceTimersByTimeAsync(3000);
    await pending;
    expect(ref.cdp).toBeUndefined();
    expect(ref.cdpForPage).toBeUndefined();
  });
});
