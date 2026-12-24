import type { CDPSession, Frame, Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";

import { clickBrowserUid } from "./browserDomTools";
import { waitForTextInFrames } from "./frameTools";
import { isPlainLeftSingleClick, normalizeClickOptions, validateClickButtonArg } from "./inputClickOptions";
import { normalizeAsciiWhitespace } from "./pageEval";
import type { PageRef } from "./pageRef";
import { toolDef, validateArgs } from "./policy";
import { UidRegistry } from "./snapshot";

function makeRef(): PageRef {
  return {
    page: undefined,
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
    mockRoutes: [],
    mockSeq: 0,
  } as unknown as PageRef;
}

describe("inputClickOptions & clickBrowserUid guards & waitForTextInFrames", () => {
  it("normalizes button/dblClick, validates enum, and preserves NBSP in ASCII whitespace normalization", () => {
    expect(validateClickButtonArg("click", { button: "right" })).toBeUndefined();
    expect(validateClickButtonArg("click", { button: "side" })).toBeDefined();
    expect(isPlainLeftSingleClick(normalizeClickOptions({ button: "left" }))).toBe(true);
    expect(isPlainLeftSingleClick(normalizeClickOptions({ button: "right" }))).toBe(false);
    expect(isPlainLeftSingleClick(normalizeClickOptions({ dblClick: true }))).toBe(false);

    expect(normalizeAsciiWhitespace("  a \t\n b  ")).toBe("a b");
    expect(normalizeAsciiWhitespace("\u00a0")).toBe("\u00a0");
    expect(validateArgs(toolDef("wait_for")!, { text: "   \t\n" })).toBeDefined();
    expect(validateArgs(toolDef("wait_for")!, { text: "\u00a0" })).toBeUndefined();
    expect(validateArgs(toolDef("wait_for")!, { text: "ok", state: "stable" })).toBeDefined();
    expect(validateArgs(toolDef("wait_for")!, { selector: "#ok", state: "stable" })).toBeUndefined();
  });

  it("sinks allowDomShortcut=false into callFunctionOn so <option> and zero-size force never mutate on right/double click", async () => {
    const ref = makeRef();
    const uid = ref.uidRegistry.getOrAssign("L1_7");
    let capturedDecl = "";
    let capturedArgs: Array<{ value: boolean }> = [];
    const cdp = {
      send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1", loaderId: "L1" } } };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-7" } };
        if (method === "Runtime.callFunctionOn") {
          capturedDecl = String(params?.functionDeclaration ?? "");
          capturedArgs = (params?.arguments as Array<{ value: boolean }>) ?? [];
          return { result: { value: { ok: false, reason: "non-left-or-multi-option" } } };
        }
        return {};
      }),
    } as unknown as CDPSession;
    const page = { mouse: { click: vi.fn(), dblclick: vi.fn(), move: vi.fn() } } as unknown as Page;

    const err = await clickBrowserUid({ getPageCdp: async () => cdp }, ref, page, uid, { button: "right", force: true });
    expect(capturedArgs).toEqual([{ value: true }, { value: false }]);
    expect(err).toContain("<option>");
    expect(err).not.toContain("已失效");

    // Directly run injected JS against fake <option> and zero-size node
    const injected = (0, eval)(`(${capturedDecl})`) as (this: unknown, force: boolean, allow: boolean) => { ok: boolean; reason?: string };
    const optionEl = { tagName: "OPTION", isConnected: true, selected: false, closest: () => ({ dispatchEvent: vi.fn() }) };
    expect(injected.call(optionEl, true, false)).toEqual({ ok: false, reason: "non-left-or-multi-option" });
    expect(optionEl.selected).toBe(false);

    const domClick = vi.fn();
    const zeroEl = {
      tagName: "BUTTON",
      isConnected: true,
      click: domClick,
      ownerDocument: { defaultView: { getComputedStyle: () => ({ display: "block", visibility: "visible" }), innerWidth: 800, innerHeight: 600 } },
      getBoundingClientRect: () => ({ width: 0, height: 0, left: 0, top: 0 }),
    };
    expect(injected.call(zeroEl, true, false)).toEqual({ ok: false, reason: "non-left-or-multi-dom-click" });
    expect(domClick).not.toHaveBeenCalled();
  });

  it("blocks click fail-closed when cross-origin frame offset chain cannot resolve", async () => {
    const ref = makeRef();
    const uid = ref.uidRegistry.getOrAssign("F_child@L1_9");
    const mouseClick = vi.fn();
    const cdp = {
      send: vi.fn(async (method: string) => {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "F_main", loaderId: "L1" },
              childFrames: [{ frame: { id: "F_child", loaderId: "L1" } }],
            },
          };
        }
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-9" } };
        if (method === "Runtime.callFunctionOn") {
          return { result: { value: { ok: true, mode: "mouse", x: 10, y: 20, needsCdp: true, sameOriginHops: 0 } } };
        }
        if (method === "DOM.getFrameOwner") throw new Error("missing owner");
        return {};
      }),
    } as unknown as CDPSession;
    const page = { mouse: { click: mouseClick, dblclick: vi.fn(), move: vi.fn() } } as unknown as Page;

    const err = await clickBrowserUid({ getPageCdp: async () => cdp }, ref, page, uid);
    expect(err).toContain("fail-closed");
    expect(mouseClick).not.toHaveBeenCalled();
  });

  it("waitForTextInFrames succeeds from fast main frame despite hung OOPIF and never fakes hidden on transient error", async () => {
    let mainCalls = 0;
    const mainFrame = {
      isDetached: () => false,
      evaluate: vi.fn(async () => {
        mainCalls += 1;
        return mainCalls >= 2;
      }),
    } as unknown as Frame;
    const hungFrame = {
      isDetached: () => false,
      evaluate: vi.fn(() => new Promise<boolean>(() => undefined)),
    } as unknown as Frame;
    const page = {
      isClosed: () => false,
      mainFrame: () => mainFrame,
      frames: () => [mainFrame, hungFrame],
    } as unknown as Page;

    await expect(waitForTextInFrames(page, "ready", "visible", 500)).resolves.toBe(true);
    // Hung frame only received 1 in-flight probe across multiple rounds (WeakMap dedupe)
    expect(hungFrame.evaluate).toHaveBeenCalledTimes(1);

    const transientMain = {
      isDetached: () => false,
      evaluate: vi.fn(async () => {
        throw new Error("Execution context was destroyed, most likely because of a navigation");
      }),
    } as unknown as Frame;
    const transientPage = {
      isClosed: () => false,
      mainFrame: () => transientMain,
      frames: () => [transientMain, transientMain],
    } as unknown as Page;
    await expect(waitForTextInFrames(transientPage, "gone", "hidden", 120)).rejects.toThrow(/last error: Execution context was destroyed/);
  });

  it("formats capitalized left summaries, guards waitForTextInFrames empty needle & sync throw, and fails closed in rectBrowserByUid", async () => {
    const { formatClickSummaryPrefix } = await import("./inputClickOptions");
    const { setMainLang } = await import("../i18n");
    const { rectBrowserByUid } = await import("./browserDomTools");
    setMainLang("en");
    try {
      expect(formatClickSummaryPrefix("click_at", { button: "left", dblClick: false })).toBe("Click at");
      expect(formatClickSummaryPrefix("click", { button: "left", dblClick: true })).toBe("Double-click");
    } finally {
      setMainLang("zh");
    }

    const page = { isClosed: () => false, mainFrame: () => ({ isDetached: () => false, evaluate: vi.fn() }), frames: () => [] } as unknown as Page;
    await expect(waitForTextInFrames(page, "   \t", "visible", 50)).rejects.toThrow();

    // Sync throw inside evaluate is classified cleanly so healthy main frame still wins
    let calls = 0;
    const syncThrowFrame = {
      isDetached: () => false,
      evaluate: () => {
        throw new Error("sync frame boom");
      },
    } as unknown as Frame;
    const healthyMain = {
      isDetached: () => false,
      evaluate: vi.fn(async () => ++calls >= 1),
    } as unknown as Frame;
    const racePage = {
      isClosed: () => false,
      mainFrame: () => healthyMain,
      frames: () => [syncThrowFrame, healthyMain],
    } as unknown as Page;
    await expect(waitForTextInFrames(racePage, "ok", "visible", 200)).resolves.toBe(true);

    // rectBrowserByUid returns undefined when cross-origin frame offset fails to resolve
    const ref = makeRef();
    const uid = ref.uidRegistry.getOrAssign("F_child@L1_12");
    const cdp = {
      send: vi.fn(async (method: string) => {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "F_main", loaderId: "L1" },
              childFrames: [{ frame: { id: "F_child", loaderId: "L1" } }],
            },
          };
        }
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-12" } };
        if (method === "Runtime.callFunctionOn") {
          return { result: { value: { x: 10, y: 20, width: 30, height: 40, needsCdp: true, sameOriginHops: 0 } } };
        }
        if (method === "DOM.getFrameOwner") throw new Error("no owner");
        return {};
      }),
    } as unknown as CDPSession;
    await expect(rectBrowserByUid({ getPageCdp: async () => cdp }, ref, page, uid)).resolves.toBeUndefined();

    // Verify clickBrowserUid returns structured OUTCOME_UNKNOWN JSON on exceptionDetails & dispatchTargetClick forwards button
    const { dispatchTargetClick } = await import("./inputClickOptions");
    const fakeClick = vi.fn(async () => undefined);
    const fakeDblClick = vi.fn(async () => undefined);
    await dispatchTargetClick({ click: fakeClick, dblclick: fakeDblClick } as never, "#btn", { button: "right", dblClick: true });
    expect(fakeClick).toHaveBeenCalledWith("#btn", { button: "right", clickCount: 2, force: undefined, timeout: undefined });

    const uidExc = ref.uidRegistry.getOrAssign("L1_15");
    const excCdp = {
      send: vi.fn(async (method: string) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1", loaderId: "L1" } } };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-15" } };
        if (method === "Runtime.callFunctionOn") return { exceptionDetails: { text: "boom" } };
        return {};
      }),
    } as unknown as CDPSession;
    const excErr = await clickBrowserUid({ getPageCdp: async () => excCdp }, ref, page, uidExc);
    expect(JSON.parse(excErr ?? "{}").errorCode).toBe("OUTCOME_UNKNOWN");
  });
});
