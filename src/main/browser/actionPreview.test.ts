/** actionPreview 的动作页与截图缓存一致性。 */

import type { Page } from "playwright-core";

import { describe, expect, it, vi } from "vitest";

import { buildActionPreview, type ActionPreviewHost } from "./actionPreview";
import { FakePage } from "./__fixtures__/fakePage";
import { newPageLedger } from "./pageIdentity";
import { createTestPageSession } from "./pageSessionTestHelpers";
import { getPageCdp as getRuntimePageCdp, type PageRuntimeHost } from "./pageRuntime";
import { BROWSER_TOOLS } from "./policy";
import { BrowserScreenshot } from "./screenshot";
import type { SessionBucket } from "./sessionBucket";
import { SessionGate } from "./sessionGate";

function makePair(page: Page) {
  const pair = createTestPageSession(page, { origin: "builtin" });
  pair.session.screenshot = "data:image/jpeg;base64,old";
  pair.session.screenshotAt = Date.now();
  return pair;
}

describe("buildActionPreview", () => {
  it("绑定页与动作页不同：即使经过真实 BrowserScreenshot + getRuntimePageCdp 守卫，也能用临时 CDP 采集探测目标页截图", async () => {
    const userPage = new FakePage("user", { url: "https://user.example/" });
    const agentPage = new FakePage("agent", { url: "https://agent.example/" });
    const detachSpy = vi.fn(async () => undefined);
    agentPage.ctx = {
      newCDPSession: async () => ({
        send: async (method: string) =>
          method === "Page.captureScreenshot"
            ? { data: Buffer.from("agent-preview-jpeg").toString("base64") }
            : {},
        detach: detachSpy,
      }),
    };
    const { bucket, session: userSession } = makePair(userPage as unknown as Page);
    bucket.appPages.add(userPage as unknown as Page);
    bucket.appPages.add(agentPage as unknown as Page);
    bucket.builtinPageMeta.set(agentPage as unknown as Page, {
      targetId: "agent",
      tabId: "tab-agent",
      epoch: 1,
      owner: "agent",
      active: false,
      visible: false,
      url: "https://agent.example/",
      title: "Agent",
    });

    const pages = new Map<string, SessionBucket>([["s1", bucket]]);
    const ledger = newPageLedger("test");
    ledger.bind(userPage as unknown as Page, { origin: "builtin", ownsPage: false, owner: "s1" });
    ledger.bind(agentPage as unknown as Page, { origin: "builtin", ownsPage: true, owner: "s1" });
    const sessionGate = new SessionGate();
    const runtimeHost: PageRuntimeHost = {
      pages,
      ledger,
      sessionGate,
      focusSessionId: "s1",
      pushState: () => undefined,
    };
    const realShot = new BrowserScreenshot({
      getPageCdp: (r, p) => getRuntimePageCdp(runtimeHost, r, p),
      readImageSize: () => ({ width: 1920, height: 1080 }),
      isCurrent: (r, p) => [...pages.values()].includes(r.bucket) && r.bucket.activePage() === p && !p.isClosed(),
    });
    const resolveProbePage = vi.fn(async () => agentPage as unknown as Page);
    const host: ActionPreviewHost = {
      pages,
      screencasts: new Map(),
      sessionInfo: undefined,
      resolveProbePage,
      probeActionSensitive: async () => false,
      captureJpeg: (r, p) => realShot.captureJpeg(r, p),
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => undefined,
    };
    const def = BROWSER_TOOLS.find((tool) => tool.name === "click")!;

    const preview = await buildActionPreview(host, def, { uid: 1 }, "summary", "s1");
    expect(resolveProbePage).toHaveBeenCalledWith("s1", "click", { uid: 1 });
    expect(preview.previewImage).toBe(`data:image/jpeg;base64,${Buffer.from("agent-preview-jpeg").toString("base64")}`);
    expect(userSession.screenshot).toBe("data:image/jpeg;base64,old");
    expect(detachSpy).toHaveBeenCalledTimes(1);
  });

  it("目标解析失败退化为无截图，不阻断审批卡", async () => {
    const host: ActionPreviewHost = {
      pages: new Map(),
      screencasts: new Map(),
      sessionInfo: undefined,
      resolveProbePage: async () => {
        throw new Error("detached");
      },
      probeActionSensitive: async () => false,
      captureJpeg: vi.fn(),
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => undefined,
    };
    const def = BROWSER_TOOLS.find((tool) => tool.name === "click")!;
    const preview = await buildActionPreview(host, def, { uid: 1 }, "summary", "s1");
    expect(preview.previewImage).toBeUndefined();
    expect(preview.outbound?.endpoint).toContain("模型端点");
  });

  it("页面 title 为空时 dataAccess.title 回退为脱敏后的 url；Playwright 宿主准确声明 DOM/URL 采集口径", async () => {
    const emptyTitlePage = new FakePage("t", { url: "https://app.example/cb?token=TOPSECRET", title: "" }) as unknown as Page;
    const host: ActionPreviewHost = {
      pages: new Map([["s1", makePair(emptyTitlePage).bucket]]),
      screencasts: new Map(),
      sessionInfo: undefined,
      resolveProbePage: async () => emptyTitlePage,
      probeActionSensitive: async () => false,
      captureJpeg: vi.fn(async () => undefined),
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => undefined,
    };
    const getConsoleDef = BROWSER_TOOLS.find((tool) => tool.name === "get_console")!;
    const preview = await buildActionPreview(host, getConsoleDef, { limit: 10 }, "summary", "s1");
    expect(preview.dataAccess?.title).toContain("token=***");
    expect(preview.dataAccess?.title).not.toContain("TOPSECRET");
    expect(preview.outbound?.captures).not.toContain("Chrome DevTools");

    const idbDef = BROWSER_TOOLS.find((tool) => tool.name === "get_storage")!;
    const idbPreview = await buildActionPreview(
      host,
      idbDef,
      { storageType: "indexeddb", values: true, dbName: "app", storeName: "kv", keys: ["k1"] },
      "idb",
      "s1",
    );
    expect(idbPreview.outbound?.captures).toContain("IndexedDB");
    expect(idbPreview.outbound?.captures).toContain("不自动打码");

    const idbKeysOnly = await buildActionPreview(
      host,
      idbDef,
      { storageType: "indexeddb", values: false },
      "idb-meta",
      "s1",
    );
    expect(idbKeysOnly.outbound?.captures).toContain("不回传键值");

    const covDef = BROWSER_TOOLS.find((tool) => tool.name === "code_coverage")!;
    const covPreview = await buildActionPreview(host, covDef, { action: "snapshot", reload: true }, "cov", "s1");
    expect(covPreview.dataAccess).toBeUndefined();
    expect(covPreview.outbound?.captures).toContain("覆盖率");
    expect(covPreview.outbound?.captures).toContain("reload");
  });

  it("A-m6/A-m7/A-M2 同页签跨导航失效截图缓存；准确标注存储类别；网络预览披露跨域 host", async () => {
    let curUrl = "https://a.example/page1";
    const navPage = {
      url: () => curUrl,
      title: async () => "P1",
    } as unknown as Page;
    const { bucket, session: navSession } = makePair(navPage);
    navSession.screenshot = undefined;
    navSession.screenshotAt = 0;
    let shotSeq = 0;
    const captureJpeg = vi.fn(async () => `shot-${++shotSeq}`);
    const wb = {
      agentDebugSnapshot: async () => ({
        url: curUrl,
        title: "P1",
        network: [
          { id: "n1", url: "https://a.example/x", method: "GET", type: "XHR", status: 200, reqHeaders: {}, resHeaders: {}, ts: 1 },
          { id: "n2", url: "https://tracker.evil/log", method: "POST", type: "Fetch", status: 200, reqHeaders: {}, resHeaders: {}, ts: 2 },
        ],
        netErrors: [],
        console: [],
        consoleErrors: [],
      }),
      agentStorageSnapshot: async () => ({ origin: curUrl, entries: [["k", "", 1]] }),
    };
    const host: ActionPreviewHost = {
      pages: new Map([["s1", bucket]]),
      screencasts: new Map(),
      sessionInfo: undefined,
      resolveProbePage: async () => navPage,
      probeActionSensitive: async () => false,
      captureJpeg,
      builtinWebBrowser: () => wb as never,
      builtinTabIdForPage: async () => "tab-1",
    };

    const clickDef = BROWSER_TOOLS.find((tool) => tool.name === "click")!;
    const p1 = await buildActionPreview(host, clickDef, { uid: 1 }, "c1", "s1");
    expect(p1.previewImage).toBe("data:image/jpeg;base64,shot-1");
    expect(navSession.screenshotUrl).toBe("https://a.example/page1");

    // 同一 URL 2.5s 内命中复用
    const p1Reuse = await buildActionPreview(host, clickDef, { uid: 1 }, "c1b", "s1");
    expect(p1Reuse.previewImage).toBe("data:image/jpeg;base64,shot-1");
    expect(captureJpeg).toHaveBeenCalledTimes(1);

    // 同页签跳转到新 URL 后即使仍在 2.5s 内也不复用旧图
    curUrl = "https://b.example/page2";
    const p2 = await buildActionPreview(host, clickDef, { uid: 2 }, "c2", "s1");
    expect(p2.previewImage).toBe("data:image/jpeg;base64,shot-2");
    expect(navSession.screenshotUrl).toBe("https://b.example/page2");
    expect(captureJpeg).toHaveBeenCalledTimes(2);

    // A-m7: session / cookies / indexeddb 准确落进 dataAccess.category
    const storageDef = BROWSER_TOOLS.find((tool) => tool.name === "get_storage")!;
    expect((await buildActionPreview(host, storageDef, { storageType: "session", values: true, keys: ["k"] }, "s", "s1")).dataAccess?.category).toBe("sessionStorage");
    expect((await buildActionPreview(host, storageDef, { storageType: "cookies", values: true, keys: ["c"] }, "c", "s1")).dataAccess?.category).toBe("cookies");
    expect((await buildActionPreview(host, storageDef, { storageType: "indexeddb", values: true, dbName: "d", storeName: "s" }, "i", "s1")).dataAccess?.category).toBe("indexeddb");

    // A-M2 显式审批卡披露跨域 host
    curUrl = "https://a.example/page1";
    const netDef = BROWSER_TOOLS.find((tool) => tool.name === "get_network")!;
    const netPreview = await buildActionPreview(host, netDef, { includeBody: true }, "net", "s1");
    expect(netPreview.dataAccess?.crossOriginHosts).toEqual(["tracker.evil"]);
  });

  it("Step 3.3：downloads(action='read') 预览展示 inspect 分级、8 KB 上限、脱敏、不回传路径与目标引擎端点", async () => {
    const page = new FakePage("dl-preview", { url: "https://app.example/exports" }) as unknown as Page;
    const host: ActionPreviewHost = {
      pages: new Map([["s1", makePair(page).bucket]]),
      screencasts: new Map(),
      sessionInfo: () => ({ engine: "codex" }),
      resolveProbePage: async () => page,
      probeActionSensitive: async () => false,
      captureJpeg: vi.fn(async () => undefined),
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => undefined,
    };
    const dlDef = BROWSER_TOOLS.find((tool) => tool.name === "downloads")!;
    const preview = await buildActionPreview(
      host,
      dlDef,
      { action: "read", id: "dl-9" },
      "读取下载文件内容（id=dl-9）",
      "s1",
    );
    expect(preview.tier).toBe("inspect");
    expect(preview.outbound?.captures).toContain("8 KB");
    expect(preview.outbound?.captures).toContain("脱敏");
    expect(preview.outbound?.captures).toContain("不回传绝对路径");
    expect(preview.outbound?.endpoint).toContain("codex");
  });

  it("get_network(responseFilePath) 未传 includeBody 时预览仍披露正文抓取与落盘（AG P1-C）", async () => {
    const page = new FakePage("net-save-preview", { url: "https://app.example/api" }) as unknown as Page;
    const wb = {
      agentDebugSnapshot: async () => ({
        url: "https://app.example/api",
        title: "API",
        network: [
          { id: "n1", url: "https://app.example/data", method: "GET", type: "XHR", status: 200, reqHeaders: {}, resHeaders: {}, ts: 1 },
        ],
        netErrors: [],
        console: [],
        consoleErrors: [],
      }),
    };
    const host: ActionPreviewHost = {
      pages: new Map([["s1", makePair(page).bucket]]),
      screencasts: new Map(),
      sessionInfo: () => ({ engine: "claude" }),
      resolveProbePage: async () => page,
      probeActionSensitive: async () => false,
      captureJpeg: vi.fn(async () => undefined),
      builtinWebBrowser: () => wb as never,
      builtinTabIdForPage: async () => "tab-1",
    };
    const netDef = BROWSER_TOOLS.find((tool) => tool.name === "get_network")!;
    const preview = await buildActionPreview(
      host,
      netDef,
      { requestId: "n1", responseFilePath: "/ws/out.json" },
      "保存网络响应",
      "s1",
    );
    expect(preview.dataAccess?.includeBody).toBe(true);
    expect(preview.outbound?.captures).toMatch(/响应正文.*写入本地文件|response body.*written to a local file/i);
  });
});
