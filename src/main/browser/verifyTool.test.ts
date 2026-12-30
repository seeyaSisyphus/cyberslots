import { afterEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import type { CDPSession, Page } from "playwright-core";

import { setMainLang } from "../i18n";

import type { BrowserActionRecord } from "@shared/types";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import { createTestPageSession } from "./pageSessionTestHelpers";
import {
  runVerifyPageTool,
  summarizeVerifyPageArgs,
  validateVerifyPageArgs,
  type VerifyToolHost,
} from "./verifyTool";
import { recentVerifyFailureContext, resolveDomSourceAttribution } from "./sourceAttribution";
import { normalizeSourcePath } from "@shared/domSourceAttribution";

function makeRef(page: Page, owner?: "user" | "agent"): PageRuntimeSession {
  const { bucket, session } = createTestPageSession(page, { origin: owner ? "builtin" : "browser" });
  bucket.appPages.add(page);
  if (owner) {
    bucket.builtinPageMeta.set(page, {
      tabId: "tab-1",
      targetId: "tgt-1",
      epoch: 1,
      owner,
      active: true,
      url: page.url(),
      title: "",
    });
  }
  return session;
}

function makeDomBackedPage(html: string, url = "https://example.com/checkout?token=secret"): {
  dom: JSDOM;
  page: Page;
} {
  const dom = new JSDOM(html, { runScripts: "outside-only" });
  const win = dom.window;
  const evalScript = async (fnOrSrc: unknown, arg?: unknown) => {
    if (typeof fnOrSrc === "function") return fnOrSrc(arg);
    const fn = win.eval(`(${String(fnOrSrc)})`);
    return typeof fn === "function" ? await fn(arg) : fn;
  };
  const page = {
    url: () => url,
    isClosed: () => false,
    viewportSize: () => ({ width: 1280, height: 800 }),
    evaluate: vi.fn(evalScript),
  } as unknown as Page;
  return { dom, page };
}

describe("verify_page 校验与摘要", () => {
  it("校验 13 类断言必填参数、未知字段、matrix 范围并脱敏摘要", () => {
    expect(validateVerifyPageArgs({ checks: [] })).toContain("checks");
    expect(validateVerifyPageArgs({ checks: [{ kind: "text_present", text: "ok" }], bad: 1 })).toContain("不支持参数");
    expect(validateVerifyPageArgs({ checks: [{ kind: "unknown_kind" }] })).toContain("非法");
    expect(validateVerifyPageArgs({ checks: [{ kind: "count_equals", selector: "li", count: -1 }] })).toContain("count");
    expect(validateVerifyPageArgs({ checks: [{ kind: "css_equals", selector: ".a", property: "color", value: "red" }] })).toBeUndefined();
    expect(
      validateVerifyPageArgs({
        checks: [{ kind: "no_horizontal_overflow", tolerancePx: 2 }],
        matrix: [{ width: 100, height: 700 }],
      }),
    ).toContain("width");

    const summary = summarizeVerifyPageArgs({
      checks: [
        { kind: "url_matches", pattern: "https://a.example/reset?token=supersecret" },
        { kind: "text_present", text: "Bearer my-token" },
      ],
      matrix: [{ width: 390, height: 844 }],
    });
    expect(summary).toContain("2 项");
    expect(summary).toContain("matrix=1");
    expect(summary).not.toContain("supersecret");
    expect(summary).not.toContain("my-token");
  });
});

describe("runVerifyPageTool 全量能力与守卫", () => {
  it("覆盖全部 13 类断言（DOM / URL / Console / Network）并通过 JSDOM 真脚本求值", async () => {
    const { dom, page } = makeDomBackedPage(`
      <html>
        <body>
          <h1 id="title" data-state="ready" style="color: rgb(255, 0, 0);">Order Confirmed</h1>
          <input id="email" value="alice@example.com" />
          <input id="agree" type="checkbox" checked />
          <div id="secret" style="display: none;">Hidden</div>
          <ul class="items"><li>A</li><li>B</li></ul>
        </body>
      </html>
    `);
    for (const el of dom.window.document.querySelectorAll("h1, #email, #agree, ul, li")) {
      Object.defineProperty(el, "getBoundingClientRect", {
        configurable: true,
        value: () => ({ left: 10, top: 10, right: 200, bottom: 50, width: 190, height: 40 }),
      });
    }
    Object.defineProperty(dom.window, "innerWidth", { configurable: true, value: 1280 });
    Object.defineProperty(dom.window, "innerHeight", { configurable: true, value: 800 });
    Object.defineProperty(dom.window.document.documentElement, "scrollWidth", { configurable: true, value: 1280 });

    const ref = makeRef(page);
    const host: VerifyToolHost = {
      cdpSession: vi.fn(async () => ({ send: vi.fn(async () => ({})) } as unknown as CDPSession)),
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => undefined,
      pwDebug: {
        consoleSnapshot: async () => ({ consoleErrors: 0, consoleErrorEntries: [], consoleMessages: [], navigationId: 1 }),
        networkSnapshot: async () => ({ netErrors: 0, netErrorEntries: [], requests: [], navigationId: 1 }),
      } as unknown as VerifyToolHost["pwDebug"],
      setPageViewport: vi.fn(async () => undefined),
    };

    const res = await runVerifyPageTool(host, "s1", ref, page, {
      timeoutMs: 0,
      checks: [
        { kind: "element_visible", selector: "#title" },
        { kind: "element_hidden", selector: "#secret" },
        { kind: "text_present", selector: "#title", text: "Order Confirmed" },
        { kind: "text_absent", text: "Fatal Crash" },
        { kind: "url_matches", pattern: "https://example.com/checkout*" },
        { kind: "value_equals", selector: "#email", value: "alice@example.com" },
        { kind: "value_equals", selector: "#agree", value: true },
        { kind: "attribute_equals", selector: "#title", attribute: "data-state", value: "ready" },
        { kind: "count_equals", selector: ".items li", count: 2 },
        { kind: "css_equals", selector: "#title", property: "color", value: "rgb(255, 0, 0)" },
        { kind: "box_in_viewport", selector: "#title" },
        { kind: "no_horizontal_overflow", tolerancePx: 1 },
        { kind: "console_clean" },
        { kind: "network_clean" },
      ],
    });

    expect(res.isError).toBeUndefined();
    const payload = JSON.parse(res.content[0]?.type === "text" ? res.content[0].text : "{}") as {
      passed: boolean;
      passedCount: number;
      failedCount: number;
      url: string;
    };
    expect(payload.passed).toBe(true);
    expect(payload.passedCount).toBe(14);
    expect(payload.failedCount).toBe(0);
    expect(payload.url).not.toContain("secret");
  });

  it("支持 pollMs 有界轮询等待状态收敛，并对 uid 失败附加源码归因与 recentActions", async () => {
    const { page } = makeDomBackedPage(`<button id="save">Save</button>`);
    const ref = makeRef(page);
    const uid = ref.uidRegistry.getOrAssign("L1_77");

    let resolvedCalls = 0;
    let liveLoader = "L1";
    const cdpSend = vi.fn(async (method: string) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "L1", loaderId: liveLoader } } };
      }
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-77" } };
      if (method === "Runtime.callFunctionOn") {
        resolvedCalls++;
        // 验证轮询与失败归因两条路径
        if (resolvedCalls === 1) return { result: { value: { passed: false, expected: true, actual: false } } };
        return { result: { value: { passed: false, expected: "Saved", actual: "Pending" } } };
      }
      return {};
    });

    const host: VerifyToolHost = {
      cdpSession: vi.fn(async () => ({ send: cdpSend } as unknown as CDPSession)),
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => undefined,
      pwDebug: {
        consoleSnapshot: async () => ({
          navigationId: 2,
          consoleErrors: 1,
          consoleErrorEntries: [{ timestamp: 1, level: "error", text: "Boom", navigationId: 2 }],
          consoleMessages: [],
        }),
        networkSnapshot: async () => ({ navigationId: 2, netErrors: 0, netErrorEntries: [], requests: [] }),
      } as unknown as VerifyToolHost["pwDebug"],
      setPageViewport: vi.fn(async () => undefined),
      resolveSourceAttribution: vi.fn(async () => ({
        componentName: "CheckoutForm > SaveButton",
        sourceFile: "src/components/SaveButton.tsx:42",
      })),
      recentFailureContext: () => [
        { tool: "click", tier: "write", summary: "点击 #save", durationMs: 25, ok: true },
      ],
    };

    const res = await runVerifyPageTool(host, "s1", ref, page, {
      timeoutMs: 80,
      pollMs: 50,
      checks: [
        { kind: "text_present", uid, text: "Saved" },
        { kind: "console_clean" },
      ],
    });

    expect(res.isError).toBeUndefined();
    expect(resolvedCalls).toBeGreaterThanOrEqual(2);
    const payload = JSON.parse(res.content[0]?.type === "text" ? res.content[0].text : "{}") as {
      passed: boolean;
      results: Array<{ kind: string; passed: boolean; componentName?: string; sourceFile?: string; target?: string }>;
      recentActions?: Array<{ tool: string }>;
    };
    expect(payload.passed).toBe(false);
    expect(payload.results[0]).toMatchObject({
      kind: "text_present",
      passed: false,
      target: `uid=${uid}`,
      componentName: "CheckoutForm > SaveButton",
      sourceFile: "src/components/SaveButton.tsx:42",
    });
    expect(payload.results[1]).toMatchObject({ kind: "console_clean", passed: false });
    expect(payload.recentActions?.[0]?.tool).toBe("click");
    expect(cdpSend).toHaveBeenCalledWith("Runtime.releaseObject", { objectId: "obj-77" });

    // LOC-02 反例（变异点：verify_page 直接 DOM.resolveNode → loader 过期仍执行断言并做源码归因，本断言红）。
    liveLoader = "L2";
    const callsBeforeStale = resolvedCalls;
    const attributionBeforeStale = vi.mocked(host.resolveSourceAttribution!).mock.calls.length;
    const staleRes = await runVerifyPageTool(host, "s1", ref, page, {
      timeoutMs: 0,
      checks: [{ kind: "element_hidden", uid }],
    });
    const stalePayload = JSON.parse(staleRes.content[0]?.type === "text" ? staleRes.content[0].text : "{}") as {
      results: Array<{ passed: boolean; errorCode?: string; reason?: string }>;
    };
    expect(stalePayload.results[0]).toMatchObject({ passed: false, errorCode: "SNAPSHOT_STALE" });
    expect(stalePayload.results[0]?.reason).toContain("SNAPSHOT_STALE");
    expect(resolvedCalls).toBe(callsBeforeStale);
    expect(vi.mocked(host.resolveSourceAttribution!).mock.calls).toHaveLength(attributionBeforeStale);
  });

  it("严格禁止在 builtin user tab (owner=user) 执行 matrix 响应式检查", async () => {
    const { page } = makeDomBackedPage(`<div>Hi</div>`);
    const ref = makeRef(page, "user");
    const setPageViewport = vi.fn(async () => undefined);
    const host: VerifyToolHost = {
      cdpSession: vi.fn(async () => ({ send: vi.fn(async () => ({})) } as unknown as CDPSession)),
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => "tab-1",
      setPageViewport,
    };

    const res = await runVerifyPageTool(host, "s1", ref, page, {
      checks: [{ kind: "text_present", text: "Hi" }],
      matrix: [{ width: 390, height: 844, mobile: true, name: "mobile" }],
    });

    expect(res.isError).toBe(true);
    expect(res.content[0]?.type === "text" ? res.content[0].text : "").toContain("FORBIDDEN_USER_TAB_MATRIX");
    expect(setPageViewport).not.toHaveBeenCalled();
  });

  it("agent tab 执行 matrix 依次切换视口并在 finally 恢复原仿真视口", async () => {
    const { page } = makeDomBackedPage(`<div>Responsive</div>`);
    const ref = makeRef(page, "agent");
    ref.emulation = { viewport: { width: 1024, height: 768, deviceScaleFactor: 1, mobile: false } };
    const setPageViewport = vi.fn(async () => undefined);
    const host: VerifyToolHost = {
      cdpSession: vi.fn(async () => ({ send: vi.fn(async () => ({})) } as unknown as CDPSession)),
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => "tab-1",
      setPageViewport,
    };

    const res = await runVerifyPageTool(host, "s1", ref, page, {
      timeoutMs: 0,
      checks: [{ kind: "no_horizontal_overflow" }],
      matrix: [
        { width: 390, height: 844, mobile: true, name: "mobile" },
        { width: 1440, height: 900, mobile: false, name: "desktop" },
      ],
    });

    expect(res.isError).toBeUndefined();
    expect(setPageViewport).toHaveBeenCalledTimes(3);
    expect(setPageViewport).toHaveBeenNthCalledWith(1, "s1", ref, page, { width: 390, height: 844, mobile: true });
    expect(setPageViewport).toHaveBeenNthCalledWith(2, "s1", ref, page, { width: 1440, height: 900, mobile: false });
    expect(setPageViewport).toHaveBeenNthCalledWith(3, "s1", ref, page, {
      width: 1024,
      height: 768,
      deviceScaleFactor: 1,
      mobile: false,
    });
  });

  it("非 matrix verify_page 附带当前视口证据，且 builtin agent matrix 无既有仿真时不清回窄窗口而是清覆写/按前后台恢复", async () => {
    const { dom, page } = makeDomBackedPage(`<div>Desktop</div>`);
    Object.defineProperty(dom.window, "innerWidth", { value: 1920, configurable: true });
    Object.defineProperty(dom.window, "innerHeight", { value: 1080, configurable: true });
    (page as unknown as { viewportSize: unknown }).viewportSize = () => ({ width: 1920, height: 1080 });
    const cdpSend = vi.fn(async () => ({}));
    const setPageViewport = vi.fn(async () => undefined);
    const clearViewportOverride = vi.fn();
    const applyBuiltinBackgroundViewport = vi.fn();
    const refBg = makeRef(page, "agent");
    const hostBg: VerifyToolHost = {
      cdpSession: vi.fn(async () => ({ send: cdpSend } as unknown as CDPSession)),
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => "tab-1",
      setPageViewport,
      clearViewportOverride,
      isBackgroundAgentPage: () => true,
      applyBuiltinBackgroundViewport,
    };

    const singleRes = await runVerifyPageTool(hostBg, "s1", refBg, page, {
      timeoutMs: 0,
      checks: [{ kind: "text_present", text: "Desktop" }],
    });
    const singleParsed = JSON.parse(singleRes.content[0]?.type === "text" ? singleRes.content[0].text : "{}") as {
      passed: boolean;
      viewport?: { width: number; height: number };
    };
    expect(singleParsed.passed).toBe(true);
    expect(singleParsed.viewport).toEqual({ width: 1920, height: 1080, deviceScaleFactor: 1 });

    // 前台未 pinned 的 builtin agent tab 执行 matrix → finally 只清覆写，绝不回写窄 prevPageSize
    const setPageViewportFg = vi.fn(async () => undefined);
    const clearViewportOverrideFg = vi.fn();
    const applyBuiltinBgFg = vi.fn();
    const cdpSendFg = vi.fn(async () => ({}));
    const hostFg: VerifyToolHost = {
      cdpSession: vi.fn(async () => ({ send: cdpSendFg } as unknown as CDPSession)),
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => "tab-1",
      setPageViewport: setPageViewportFg,
      clearViewportOverride: clearViewportOverrideFg,
      isBackgroundAgentPage: () => false,
      applyBuiltinBackgroundViewport: applyBuiltinBgFg,
    };
    await runVerifyPageTool(hostFg, "s1", makeRef(page, "agent"), page, {
      timeoutMs: 0,
      checks: [{ kind: "text_present", text: "Desktop" }],
      matrix: [{ width: 390, height: 844 }],
    });
    expect(setPageViewportFg).toHaveBeenCalledTimes(1);
    expect(clearViewportOverrideFg).toHaveBeenCalledTimes(1);
    expect(cdpSendFg).toHaveBeenCalledWith("Emulation.clearDeviceMetricsOverride");
    expect(applyBuiltinBgFg).not.toHaveBeenCalled();

    // 后台 builtin agent tab 执行 matrix → finally 清覆写后恢复 1920x1080 默认后台视口
    await runVerifyPageTool(hostBg, "s1", refBg, page, {
      timeoutMs: 0,
      checks: [{ kind: "text_present", text: "Desktop" }],
      matrix: [{ width: 390, height: 844 }],
    });
    expect(clearViewportOverride).toHaveBeenCalledTimes(1);
    expect(applyBuiltinBackgroundViewport).toHaveBeenCalledTimes(1);
  });
});

describe("sourceAttribution 与 recentVerifyFailureContext", () => {
  it("从 React Fiber 与 Vue 属性提取组件名并归一化工程相对路径", async () => {
    const { dom, page } = makeDomBackedPage(`<button id="btn">Pay</button>`);
    const btn = dom.window.document.getElementById("btn")!;
    Object.defineProperty(btn, "__reactFiber$test", {
      configurable: true,
      enumerable: true,
      value: {
        type: Object.assign(function PayButton() {}, { displayName: "PayButton" }),
        _debugSource: { fileName: "/repo/app/src/components/PayButton.tsx", lineNumber: 19 },
        return: {
          type: function CheckoutCard() {},
          return: null,
        },
      },
    });

    const attr = await resolveDomSourceAttribution({
      page,
      selector: "#btn",
      root: "/repo/app",
    });
    expect(attr).toEqual({
      componentName: "CheckoutCard > PayButton",
      sourceFile: "src/components/PayButton.tsx:19",
    });
    expect(normalizeSourcePath("webpack-internal:///./src/App.vue:8", "")).toBe("src/App.vue:8");

    const ref = makeRef(page);
    const uid = ref.uidRegistry.getOrAssign("L1_88");
    const cdp = {
      send: vi.fn(async (method: string) => {
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-88" } };
        if (method === "Runtime.callFunctionOn") {
          return { result: { value: { componentName: "App > Toolbar", sourceFile: "/repo/app/src/Toolbar.vue:12" } } };
        }
        return {};
      }),
    } as unknown as CDPSession;
    const uidAttr = await resolveDomSourceAttribution({
      page,
      uid,
      ref,
      cdpSession: async () => cdp,
      root: "/repo/app",
    });
    expect(uidAttr).toEqual({
      componentName: "App > Toolbar",
      sourceFile: "src/Toolbar.vue:12",
    });
  });

  it("recentVerifyFailureContext 按 sessionId 隔离且裁剪到 6 条摘要", () => {
    const records: BrowserActionRecord[] = [
      { id: "1", sessionId: "other", tool: "click", tier: "write", summary: "other", at: 1, durationMs: 5, ok: true },
      ...Array.from({ length: 8 }, (_, idx) => ({
        id: `a-${idx}`,
        sessionId: "s1",
        tool: "click",
        tier: "write" as const,
        summary: `act-${idx}`,
        at: idx + 2,
        durationMs: 10,
        ok: idx !== 0,
        ...(idx === 0 ? { error: "failed click" } : {}),
      })),
    ];
    const filtered = recentVerifyFailureContext(records, "s1", 6);
    expect(filtered).toHaveLength(6);
    expect(filtered.every((item) => item.summary.startsWith("act-"))).toBe(true);
    expect(filtered[0]?.error).toBe("failed click");
  });
});

describe("verifyTool (English localization)", () => {
  afterEach(() => {
    setMainLang("zh");
  });

  it("validateVerifyPageArgs returns English validation errors when mainLang is en", () => {
    setMainLang("en");
    expect(validateVerifyPageArgs({})).toBe("verify_page requires a non-empty checks array");
    expect(validateVerifyPageArgs({ checks: [{ kind: "invalid" }] })).toBe("verify_page checks[0].kind is invalid");
    expect(validateVerifyPageArgs({ checks: [{ kind: "count_equals", selector: ".item", count: -1 }] })).toBe(
      "verify_page checks[0] (count_equals) count must be a non-negative integer",
    );
    expect(validateVerifyPageArgs({ checks: [{ kind: "console_clean" }], matrix: [] })).toBe(
      "verify_page matrix must be a non-empty array",
    );
  });

  it("runVerifyPageTool localizes console_clean, network_clean, Not executed fallback, and FORBIDDEN_USER_TAB_MATRIX", async () => {
    setMainLang("en");
    const { page } = makeDomBackedPage(`<div>Ready</div>`);
    const ref = makeRef(page, "agent");
    const evalMock = vi.fn(async (arg: unknown) => {
      if (typeof arg === "string" || typeof arg === "function") {
        const res = await page.evaluate(arg as never);
        return res;
      }
      return [];
    });
    const fakeEvalPage = {
      url: () => "https://example.com/",
      evaluate: evalMock,
    } as unknown as Page;

    // Force selector DOM evaluation to return an empty array so outcomes fall back to "Not executed".
    evalMock.mockResolvedValueOnce([]);
    const host: VerifyToolHost = {
      cdpSession: vi.fn(async () => ({ send: vi.fn(async () => ({})) } as unknown as CDPSession)),
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => "tab-1",
      setPageViewport: vi.fn(async () => undefined),
      pwDebug: {
        consoleSnapshot: async () => ({
          navigationId: 1,
          consoleErrors: 2,
          consoleErrorEntries: [
            { timestamp: 1, level: "error", text: "Err 1", navigationId: 1 },
            { timestamp: 2, level: "error", text: "Err 2", navigationId: 1 },
          ],
          consoleMessages: [],
        }),
        networkSnapshot: async () => ({
          navigationId: 1,
          netErrors: 3,
          netErrorEntries: [
            { timestamp: 1, url: "https://example.com/1", status: 500, navigationId: 1 },
            { timestamp: 2, url: "https://example.com/2", status: 404, navigationId: 1 },
            { timestamp: 3, url: "https://example.com/3", errorText: "net::ERR_FAILED", navigationId: 1 },
          ],
          requests: [],
        }),
      } as unknown as VerifyToolHost["pwDebug"],
    };

    const res = await runVerifyPageTool(host, "s1", ref, fakeEvalPage, {
      timeoutMs: 0,
      checks: [
        { kind: "console_clean" },
        { kind: "network_clean" },
        { kind: "element_visible", selector: "#missing" },
      ],
    });
    expect(res.isError).toBeUndefined();
    const payload = JSON.parse(res.content[0]?.type === "text" ? res.content[0].text : "{}") as {
      passed: boolean;
      results: Array<{ kind: string; passed: boolean; reason?: string }>;
    };
    expect(payload.passed).toBe(false);
    expect(payload.results[0]?.reason).toBe("Current document has 2 console error(s)");
    expect(payload.results[1]?.reason).toBe("Current document has 3 4xx/5xx/failed network request(s)");
    expect(payload.results[2]?.reason).toBe("No DOM result collected");

    const userRef = makeRef(page, "user");
    const matrixRes = await runVerifyPageTool(host, "s1", userRef, page, {
      checks: [{ kind: "text_present", text: "Ready" }],
      matrix: [{ width: 390, height: 844 }],
    });
    expect(matrixRes.isError).toBe(true);
    const matrixText = matrixRes.content[0]?.type === "text" ? matrixRes.content[0].text : "";
    expect(matrixText).toContain("FORBIDDEN_USER_TAB_MATRIX");
    expect(matrixText).toContain("is forbidden on user tabs (owner=user)");
  });

  it("P1-1：count_equals 在 >500 行列表上严格计数，不再在 500 截断导致假通过", async () => {
    const rows = Array.from({ length: 600 }, (_, i) => `<li class="row">${i}</li>`).join("");
    const { page } = makeDomBackedPage(`<ul>${rows}</ul>`);
    const ref = makeRef(page);
    const host: VerifyToolHost = {
      cdpSession: vi.fn(async () => ({ send: vi.fn(async () => ({})) } as unknown as CDPSession)),
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => undefined,
      pwDebug: {
        consoleSnapshot: async () => ({ consoleErrors: 0, consoleErrorEntries: [], consoleMessages: [], navigationId: 1 }),
        networkSnapshot: async () => ({ netErrors: 0, netErrorEntries: [], requests: [], navigationId: 1 }),
      } as unknown as VerifyToolHost["pwDebug"],
      setPageViewport: vi.fn(async () => undefined),
    };
    const res = await runVerifyPageTool(host, "s1", ref, page, {
      timeoutMs: 0,
      checks: [
        { kind: "count_equals", selector: "li.row", count: 500 },
        { kind: "count_equals", selector: "li.row", count: 600 },
      ],
    });
    const payload = JSON.parse(res.content[0]?.type === "text" ? res.content[0].text : "{}") as {
      passed: boolean;
      results: Array<{ passed: boolean; expected: number; actual: number }>;
    };
    expect(payload.passed).toBe(false);
    expect(payload.results[0]).toMatchObject({ passed: false, expected: 500, actual: 600 });
    expect(payload.results[1]).toMatchObject({ passed: true, expected: 600, actual: 600 });
  });

  it("P1-5：非法选择器与不可用运行时证据一律 fail-closed 失败，不假通过", async () => {
    const { page } = makeDomBackedPage(`<div>ok</div>`);
    const ref = makeRef(page);
    const host: VerifyToolHost = {
      cdpSession: vi.fn(async () => ({ send: vi.fn(async () => ({})) } as unknown as CDPSession)),
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => undefined,
      pwDebug: {
        consoleSnapshot: async () => { throw new Error("collector down"); },
        networkSnapshot: async () => null,
      } as unknown as VerifyToolHost["pwDebug"],
      setPageViewport: vi.fn(async () => undefined),
    };
    const res = await runVerifyPageTool(host, "s1", ref, page, {
      timeoutMs: 0,
      checks: [
        { kind: "count_equals", selector: "[", count: 0 },
        { kind: "element_hidden", selector: "[" },
        { kind: "console_clean" },
        { kind: "network_clean" },
      ],
    });
    const payload = JSON.parse(res.content[0]?.type === "text" ? res.content[0].text : "{}") as {
      passed: boolean;
      results: Array<{ passed: boolean; reason?: string }>;
    };
    expect(payload.passed).toBe(false);
    expect(payload.results[0]?.reason).toContain("invalid_selector");
    expect(payload.results[1]?.reason).toContain("invalid_selector");
    expect(payload.results[2]?.reason).toContain("evidence_unavailable");
    expect(payload.results[3]?.reason).toContain("evidence_unavailable");
  });
});
