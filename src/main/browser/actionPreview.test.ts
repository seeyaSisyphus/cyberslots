/** actionPreview 的动作页与截图缓存一致性。 */

import type { Page } from "playwright-core";

import { describe, expect, it, vi } from "vitest";

import { buildActionPreview, type ActionPreviewHost } from "./actionPreview";
import { FakePage } from "./__fixtures__/fakePage";
import type { PageRef } from "./pageRef";
import { BROWSER_TOOLS } from "./policy";
import { UidRegistry } from "./snapshot";

function ref(page: Page): PageRef {
  return {
    page,
    creating: undefined,
    pageUrl: undefined,
    pageTitle: undefined,
    screenshot: "data:image/jpeg;base64,old",
    screenshotAt: Date.now(),
    origin: "builtin",
    ownsPage: false,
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

describe("buildActionPreview", () => {
  it("绑定页与动作页不同：不复用也不覆盖旧缓存，只展示本次正确截图", async () => {
    const userPage = new FakePage("user") as unknown as Page;
    const agentPage = new FakePage("agent") as unknown as Page;
    const bucket = ref(userPage);
    const captureJpeg = vi.fn(async () => "fresh");
    const host: ActionPreviewHost = {
      pages: new Map([["s1", bucket]]),
      screencasts: new Map(),
      sessionInfo: undefined,
      resolveProbePage: async () => agentPage,
      probeActionSensitive: async () => false,
      captureJpeg,
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => undefined,
    };
    const def = BROWSER_TOOLS.find((tool) => tool.name === "click")!;

    const preview = await buildActionPreview(host, def, { uid: 1 }, "summary", "s1");
    expect(preview.previewImage).toBe("data:image/jpeg;base64,fresh");
    expect(bucket.screenshot).toBe("data:image/jpeg;base64,old");
    expect(captureJpeg).toHaveBeenCalledWith(bucket, agentPage);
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
      pages: new Map([["s1", ref(emptyTitlePage)]]),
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
    const bucket = ref(navPage);
    bucket.screenshot = undefined;
    bucket.screenshotAt = 0;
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
    expect(bucket.screenshotUrl).toBe("https://a.example/page1");

    // 同一 URL 2.5s 内命中复用
    const p1Reuse = await buildActionPreview(host, clickDef, { uid: 1 }, "c1b", "s1");
    expect(p1Reuse.previewImage).toBe("data:image/jpeg;base64,shot-1");
    expect(captureJpeg).toHaveBeenCalledTimes(1);

    // 同页签跳转到新 URL 后即使仍在 2.5s 内也不复用旧图
    curUrl = "https://b.example/page2";
    const p2 = await buildActionPreview(host, clickDef, { uid: 2 }, "c2", "s1");
    expect(p2.previewImage).toBe("data:image/jpeg;base64,shot-2");
    expect(bucket.screenshotUrl).toBe("https://b.example/page2");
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
});
