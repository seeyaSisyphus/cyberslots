/**
 * BVT Round 3 端到端回归测试（B-01 至 B-19 全量闭环验证）。
 *
 * 严格遵循 `__fixtures__/fakePage.ts`（契约 204）与真实修复变异点设计（契约 203），
 * 并使用 `vi.hoisted(...)` 管理临时目录，避免 Electron `userData` 污染源码树。
 */

import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CDPSession, Page } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  tempDirs: [] as string[],
  userDataDir: "",
  shotSize: { width: 600, height: 300 },
  shotBitmap: Uint8Array.from({ length: 600 * 300 * 4 }),
}));

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  hoisted.tempDirs.push(dir);
  return dir;
}

vi.mock("electron", () => ({
  app: {
    getPath: () => {
      if (!hoisted.userDataDir) {
        hoisted.userDataDir = makeTmpDir("cs-bvt-r3-ud-");
      }
      return hoisted.userDataDir;
    },
  },
  nativeImage: {
    createFromBuffer: () => ({
      getSize: () => ({ ...hoisted.shotSize }),
      toBitmap: () => Buffer.from(hoisted.shotBitmap),
      toPNG: () => Buffer.from("png"),
      toJPEG: () => Buffer.from("jpeg"),
      resize: (opts: { width: number; height: number }) => ({
        getSize: () => ({ width: opts.width, height: opts.height }),
        toPNG: () => Buffer.from(`png-${opts.width}x${opts.height}`),
        toJPEG: () => Buffer.from(`jpeg-${opts.width}x${opts.height}`),
      }),
    }),
  },
}));

vi.mock("playwright-core", () => ({ chromium: { connectOverCDP: vi.fn() } }));

const ensureAgentTab = vi.fn();
const agentViewReady = vi.fn(() => false);
const onAgentViewReady = vi.fn(() => () => undefined);
const agentListTabs = vi.fn();
const agentNewTab = vi.fn();
const agentCloseTab = vi.fn(async () => true);
const closeAgentTabs = vi.fn();
const agentMountZeroBounds = vi.fn();
const agentSetBackgroundViewport = vi.fn();
const agentActivateTab = vi.fn();
const agentTabQuota = vi.fn();

vi.mock("./hostFactory", () => ({
  createBrowserHost: vi.fn(() => ({
    mode: "builtin",
    running: true,
    setExitHook: vi.fn(),
    ensure: async () => 0,
    stop: vi.fn(),
    ensureAgentTab,
    agentViewReady,
    onAgentViewReady,
    agentListTabs,
    agentNewTab,
    agentCloseTab,
    closeAgentTabs,
    agentMountZeroBounds,
    agentSetBackgroundViewport,
    agentActivateTab,
    agentTabQuota,
  })),
}));

vi.mock("../log/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { MCP_SCRIPT_TIMEOUT_MS } from "../infra/mcpServerScript";
import { BrowserService } from "./BrowserService";
import { FakePage, fakeCdpSession } from "./__fixtures__/fakePage";
import { rpcTimeoutMs } from "./builtinCdpBridge";
import { runConsoleTool, type ConsoleToolHost } from "./consoleTool";
import {
  harvestCoverageBeforeSwap,
  resumePendingCoverageIfSameOrigin,
} from "./coverageMigration";
import { runCodeCoverageTool, type CoverageToolHost } from "./coverageTool";
import { runTrustedTextFill, trySelectCustomDropdown } from "./fillTrusted";
import { shouldBlockUnmatchedRequest } from "./mockSafety";
import { runNavOrReloadAction } from "./navProbe";
import { runNetworkTool, type NetworkToolHost } from "./networkTool";
import { createTestPageSession } from "./pageSessionTestHelpers";
import { payloadDirOf } from "./payloadSpill";
import { PwDebugCollector } from "./pwDebugCollector";

function textOf(res: { content: Array<{ type: string; text?: string }> }): string {
  const first = res.content.find((c) => c.type === "text");
  return first?.type === "text" ? (first.text ?? "") : "";
}

function createBuiltinService(opts?: {
  wsRoot?: string;
  permissionMode?: "ask" | "auto" | "yolo";
  devtoolsReadPolicy?: "ask" | "off";
  cdpOverride?: (
    page: FakePage,
    method: string,
    params?: unknown,
  ) => Promise<unknown> | unknown | undefined;
}) {
  const wsRoot = opts?.wsRoot ?? "";
  const store = {
    get: () => ({
      browserUse: {
        enabled: true,
        mode: "builtin",
        warmStart: true,
        navWhitelist: ["localhost", "app.example"],
        agentTabs: true,
        devtoolsReadPolicy: opts?.devtoolsReadPolicy ?? "ask",
      },
      claudeMcpConfig: "",
    }),
  };
  const svc = new BrowserService(store as never, undefined);
  (svc as unknown as { status: string }).status = "running";
  const pages: FakePage[] = [];
  const cdpSent: Array<{ tag: string; method: string; params: unknown }> = [];
  const cdpSessions = new Map<FakePage, ReturnType<typeof fakeCdpSession>>();

  const ctx = {
    pages: () => pages.filter((p) => !p.closed),
    newPage: vi.fn(async () => {
      throw new Error("builtin should not call ctx.newPage");
    }),
    newCDPSession: async (p: FakePage) => {
      const base = cdpSessions.get(p) ?? fakeCdpSession(p);
      cdpSessions.set(p, base);
      return {
        send: async (method: string, params?: unknown) => {
          cdpSent.push({ tag: p.tag, method, params });
          if (opts?.cdpOverride) {
            const custom = await opts.cdpOverride(p, method, params);
            if (custom !== undefined) return custom;
          }
          if (method === "Page.addScriptToEvaluateOnNewDocument") {
            return { identifier: "init-r3-1" };
          }
          return base.send(method, params);
        },
        detach: () => base.detach(),
        on: (ev: string, cb: (...a: unknown[]) => void) => base.on(ev, cb),
        off: (ev: string, cb: (...a: unknown[]) => void) => base.off(ev, cb),
        once: (ev: string, cb: (...a: unknown[]) => void) => base.once(ev, cb),
      };
    },
  };
  const addPage = (p: FakePage): FakePage => {
    p.ctx = ctx as never;
    pages.push(p);
    return p;
  };
  (svc as unknown as { pwBrowser: unknown }).pwBrowser = {
    isConnected: () => true,
    contexts: () => [ctx],
    close: async () => undefined,
  };
  const permRequests: Array<{ requestId: string; title?: string; browserAction?: { tool?: string; summary?: string }; options: Array<{ optionId: string; name: string }> }> = [];
  svc.attach({
    send: (_ch: string, payload: unknown) => {
      const ev = (payload as { event?: (typeof permRequests)[number] & { type?: string } } | null)?.event;
      if (ev?.requestId && ev.type === "permission.request") permRequests.push(ev);
    },
    isDestroyed: () => false,
  } as never);
  svc.bindSessionResolver(
    (() => ({
      engine: "kimi",
      permissionMode: opts?.permissionMode ?? "yolo",
      root: wsRoot,
    })) as never,
  );
  return { svc, addPage, cdpSent, cdpSessions, permRequests };
}

beforeEach(() => {
  vi.clearAllMocks();
  agentViewReady.mockReturnValue(false);
  agentActivateTab.mockReturnValue({ ok: true, visible: false, popped: false });
  hoisted.shotSize = { width: 600, height: 300 };
  hoisted.shotBitmap = Uint8Array.from({ length: 600 * 300 * 4 });
});

afterEach(() => {
  hoisted.userDataDir = "";
  while (hoisted.tempDirs.length) {
    rmSync(hoisted.tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("BVT Round 3 端到端回归（B-01 ~ B-19）", () => {
  it("B-01/B-02：mock_route unmatchedPolicy 拦截规则与 navigate_page({ initScriptPath }) 授权读取及越界拦截", async () => {
    expect(shouldBlockUnmatchedRequest("block-writes", "POST", "xhr")).toBe(true);
    expect(shouldBlockUnmatchedRequest("block-writes", "OPTIONS", "xhr")).toBe(false);
    expect(shouldBlockUnmatchedRequest("block-writes", "GET", "fetch")).toBe(false);
    expect(shouldBlockUnmatchedRequest("block-api", "GET", "fetch")).toBe(true);
    expect(shouldBlockUnmatchedRequest("block-api", "GET", "image")).toBe(false);

    const wsRoot = makeTmpDir("cs-r3-ws-");
    const outsideDir = makeTmpDir("cs-r3-out-");
    const initFile = join(wsRoot, "init.js");
    const evilFile = join(outsideDir, "secret-outside.js");
    writeFileSync(initFile, "window.__mockSeed = 42;", "utf8");
    writeFileSync(evilFile, "window.__evil = 1;", "utf8");

    const { svc, addPage, cdpSent } = createBuiltinService({ wsRoot });
    const page = addPage(new FakePage("target-1", { url: "http://localhost:5173/a", goto: "navigate", evaluate: () => true }));
    agentListTabs.mockReturnValue([
      { targetId: "target-1", tabId: "tab-1", epoch: 1, sessionId: "s1", webContentsId: 101, url: page.currentUrl, title: "A", owner: "agent", active: true, visible: false },
    ]);
    agentNewTab.mockResolvedValue({ targetId: "target-1", tabId: "tab-1" });

    const navOk = await svc.execute("s1", "navigate_page", {
      url: "http://localhost:5173/home",
      initScriptPath: initFile,
    });
    expect(navOk.isError).toBeUndefined();
    const addedInit = cdpSent.find((c) => c.method === "Page.addScriptToEvaluateOnNewDocument");
    expect((addedInit?.params as { source?: string })?.source).toContain("window.__mockSeed = 42;");

    const navDenied = await svc.execute("s1", "navigate_page", {
      url: "http://localhost:5173/home",
      initScriptPath: evilFile,
    });
    expect(navDenied.isError).toBe(true);
    expect(textOf(navDenied)).not.toContain(outsideDir);
  });

  it("B-03/B-04：pageId 直接绑定真实目标，自动切回后仍追加 [target pageId=... url=... title=...] 回显", async () => {
    const { svc, addPage } = createBuiltinService();
    const pageA = addPage(new FakePage("target-a", { url: "http://localhost:5173/page-a", title: "Page A", evaluate: () => true }));
    const pageB = addPage(new FakePage("target-b", { url: "http://localhost:5173/page-b", title: "Page B", evaluate: () => true }));
    const clickSpyA = vi.spyOn(pageA.mouse, "click");
    const clickSpyB = vi.spyOn(pageB.mouse, "click");
    const moveSpyA = vi.spyOn(pageA.mouse, "move");

    agentNewTab.mockResolvedValue({ targetId: "target-a", tabId: "tab-a" });
    agentListTabs.mockReturnValue([
      { targetId: "target-a", tabId: "tab-a", epoch: 1, sessionId: "s1", webContentsId: 111, url: pageA.currentUrl, title: "Page A", owner: "agent", active: true, visible: false },
      { targetId: "target-b", tabId: "tab-b", epoch: 1, sessionId: "s1", webContentsId: 112, url: pageB.currentUrl, title: "Page B", owner: "agent", active: false, visible: false },
    ]);

    await svc.execute("s1", "snapshot", {});
    const pagesList = JSON.parse(textOf(await svc.execute("s1", "list_pages", {}))) as Array<{ pageId: string; url: string }>;
    const pageIdA = pagesList.find((p) => p.url.includes("/page-a"))!.pageId;
    const pageIdB = pagesList.find((p) => p.url.includes("/page-b"))!.pageId;

    const targeted = await svc.execute("s1", "click_at", { x: 25, y: 35, pageId: pageIdB });
    expect(targeted.isError).toBeUndefined();
    expect(clickSpyB).toHaveBeenCalledWith(25, 35);
    expect(clickSpyA).not.toHaveBeenCalled();
    expect(textOf(targeted)).toContain(`pageId=${pageIdB}`);

    const okHover = await svc.execute("s1", "hover", { x: 40, y: 50, pageId: pageIdA });
    expect(okHover.isError).toBeUndefined();
    expect(moveSpyA).toHaveBeenCalledWith(40, 50);
    expect(textOf(okHover)).toContain(`[target pageId=${pageIdA} url=http://localhost:5173/page-a title="Page A"]`);
  });

  it("B-05：fill 拒绝只读/非可填节点、trusted 走真实键盘输入、自定义 .el-select 选中与校验，hover 支持 waitMs 与 includeSnapshot", async () => {
    const dispatchedEvents: string[] = [];
    const makeDomNode = (spec: {
      tagName: string;
      id?: string;
      className?: string;
      readOnly?: boolean;
      value?: string;
      textContent?: string;
      rect: { left: number; top: number; width: number; height: number };
      attrs?: Record<string, string>;
    }) => {
      const attrs = new Map<string, string>(Object.entries(spec.attrs ?? {}));
      const node: Record<string, unknown> = {
        nodeType: 1,
        tagName: spec.tagName,
        id: spec.id ?? "",
        className: spec.className ?? "",
        readOnly: Boolean(spec.readOnly),
        disabled: false,
        isConnected: true,
        isContentEditable: false,
        value: spec.value ?? "",
        textContent: spec.textContent ?? "",
        ownerDocument: null as unknown,
        parentElement: null as unknown,
        hasAttribute: (k: string) => attrs.has(k),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getBoundingClientRect: () => ({
          ...spec.rect,
          right: spec.rect.left + spec.rect.width,
          bottom: spec.rect.top + spec.rect.height,
        }),
        scrollIntoView: vi.fn(),
        focus: () => {
          fakeDoc.activeElement = node;
        },
        closest: (sel: string) => {
          const toks = sel.split(",").map((s) => s.trim());
          for (const t of toks) {
            if (t.startsWith(".") && String(node.className).split(/\s+/).includes(t.slice(1))) return node;
            if (t === '[role="combobox"]' && attrs.get("role") === "combobox") return node;
          }
          return null;
        },
        querySelector: () => null as unknown,
        dispatchEvent: (ev: { type?: string }) => {
          dispatchedEvents.push(ev?.type ?? "unknown");
          return true;
        },
      };
      return node;
    };

    const elRo = makeDomNode({
      tagName: "INPUT",
      readOnly: true,
      rect: { left: 10, top: 10, width: 80, height: 24 },
      attrs: { "aria-label": "RO", readonly: "" },
    });
    const elDiv = makeDomNode({
      tagName: "DIV",
      rect: { left: 10, top: 40, width: 80, height: 24 },
      textContent: "DivBox",
      attrs: { "aria-label": "DivBox" },
    });
    const elName = makeDomNode({
      tagName: "INPUT",
      value: "Old",
      rect: { left: 40, top: 25, width: 40, height: 30 },
      attrs: { "aria-label": "Name" },
    });
    const elCitySelectedSpan = makeDomNode({
      tagName: "SPAN",
      className: "el-select__selected-item",
      textContent: "",
      rect: { left: 100, top: 75, width: 40, height: 30 },
    });
    const elCity = makeDomNode({
      tagName: "DIV",
      className: "el-select",
      textContent: "Pick city",
      rect: { left: 100, top: 75, width: 40, height: 30 },
      attrs: { "aria-label": "City", "aria-controls": "city-menu", "aria-expanded": "false", role: "combobox" },
    });
    elCity.querySelector = (sel: string) => (sel.includes(".el-select__selected-item") ? elCitySelectedSpan : null);
    const elActionBtn = makeDomNode({
      tagName: "BUTTON",
      textContent: "Save",
      rect: { left: 10, top: 120, width: 60, height: 28 },
    });
    const optBeijing = makeDomNode({
      tagName: "LI",
      className: "el-select-dropdown__item",
      textContent: "Beijing",
      rect: { left: 110, top: 165, width: 70, height: 24 },
    });
    const optShanghai = makeDomNode({
      tagName: "LI",
      className: "el-select-dropdown__item",
      textContent: "Shanghai",
      rect: { left: 110, top: 198, width: 70, height: 24 },
    });
    let dropdownVisible = false;
    let applyDropdownSelection = true;
    const cityPop = makeDomNode({
      tagName: "DIV",
      id: "city-menu",
      className: "el-select-dropdown",
      rect: { left: 100, top: 160, width: 100, height: 80 },
    });
    cityPop.querySelectorAll = (sel: string) => (sel.includes("el-select-dropdown__item") ? [optBeijing, optShanghai] : []);
    cityPop.querySelector = (sel: string) =>
      sel.includes("is-selected") && elCitySelectedSpan.textContent ? optShanghai : null;
    optBeijing.parentElement = cityPop;
    optShanghai.parentElement = cityPop;
    elCity.parentElement = { isConnected: true };

    const domByBackendId = new Map<number, Record<string, unknown>>([
      [501, elRo],
      [502, elDiv],
      [503, elName],
      [504, elCity],
      [505, elActionBtn],
    ]);

    const fakeDoc = {
      activeElement: null as Record<string, unknown> | null,
      defaultView: {
        innerWidth: 1280,
        innerHeight: 800,
        frameElement: null,
        getComputedStyle: (el: Record<string, unknown>) => ({
          display: el === cityPop && !dropdownVisible ? "none" : "block",
          visibility: "visible",
        }),
      },
      getElementById: (id: string) => (id === "city-menu" ? cityPop : null),
      querySelectorAll: (sel: string) => {
        if (sel.includes("el-select-dropdown__item")) return [optBeijing, optShanghai];
        if (sel.includes("el-select-dropdown")) return [cityPop];
        return [];
      },
      elementFromPoint: (px: number, py: number) => {
        if (px >= 40 && px <= 80 && py >= 25 && py <= 55) return elName;
        if (px >= 100 && px <= 140 && py >= 75 && py <= 105) return elCity;
        if (dropdownVisible && px >= 110 && px <= 180 && py >= 198 && py <= 222) return optShanghai;
        return null;
      },
    };
    for (const node of [elRo, elDiv, elName, elCity, elCitySelectedSpan, elActionBtn, cityPop, optBeijing, optShanghai]) {
      node.ownerDocument = fakeDoc;
    }

    let liveFormCallCount = 0;
    let simulateCdpFingerprintError = false;
    const { svc, addPage } = createBuiltinService({
      cdpOverride: (p, method, params) => {
        if (method === "DOM.resolveNode") {
          return { object: { objectId: `obj-${(params as { backendNodeId?: number })?.backendNodeId}` } };
        }
        if (method === "Runtime.callFunctionOn") {
          const objId = (params as { objectId?: string })?.objectId ?? "";
          const bid = Number(objId.replace("obj-", ""));
          const el = domByBackendId.get(bid);
          const decl = String((params as { functionDeclaration?: string })?.functionDeclaration ?? "");
          if (decl.includes("kind: 'cs-live-form'")) {
            liveFormCallCount++;
            return { result: { value: el ? new Function(`return (${decl})`).call(el) : null } };
          }
          if (decl.includes("kind: 'cs-uid-fp'") && simulateCdpFingerprintError) {
            return { exceptionDetails: { text: "cdp fp error" } };
          }
          if (!el) return undefined;
          const callArgs = ((params as { arguments?: Array<{ value?: unknown }> })?.arguments ?? []).map((a) => a.value);
          const fn = new Function(
            "document",
            "window",
            "HTMLInputElement",
            "HTMLTextAreaElement",
            "Event",
            `return (${decl})`,
          )(
            fakeDoc,
            fakeDoc.defaultView,
            function HTMLInputElement() {},
            function HTMLTextAreaElement() {},
            class FakeEvent {
              type: string;
              constructor(t: string) { this.type = t; }
            },
          ) as (...a: unknown[]) => unknown;
          return { result: { value: fn.apply(el, callArgs) } };
        }
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              { nodeId: "1", role: { value: "RootWebArea" }, childIds: ["2", "3", "4", "5", "6"] },
              { nodeId: "2", role: { value: "textbox" }, name: { value: "RO" }, backendDOMNodeId: 501 },
              { nodeId: "3", role: { value: "region" }, name: { value: "DivBox" }, backendDOMNodeId: 502 },
              { nodeId: "4", role: { value: "textbox" }, name: { value: "Name" }, backendDOMNodeId: 503 },
              { nodeId: "5", role: { value: "combobox" }, name: { value: "City" }, backendDOMNodeId: 504 },
              { nodeId: "6", role: { value: "button" }, name: { value: "Save" }, backendDOMNodeId: 505 },
            ],
          };
        }
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "F1", loaderId: "L-b5", url: p.currentUrl }, childFrames: [] } };
        }
        return undefined;
      },
    });

    const optionClicks: Array<{ x: number; y: number }> = [];
    const insertedTexts: string[] = [];
    const page = addPage(
      new FakePage("target-b5", {
        url: "http://localhost:5173/form",
        evaluate: (fn) => {
          const src = String(fn);
          if (src === "true") return true;
          return new Function(
            "document",
            "window",
            "getComputedStyle",
            `return (${src});`,
          )(fakeDoc, fakeDoc.defaultView, fakeDoc.defaultView.getComputedStyle);
        },
      }),
    );
    let stealFocusOnInsert = false;
    page.mouse.click = async (x, y) => {
      const cx = Number(x);
      const cy = Number(y);
      optionClicks.push({ x: cx, y: cy });
      if (cx === 60 && cy === 40) fakeDoc.activeElement = elName;
      if (cx === 120 && cy === 90) {
        dropdownVisible = true;
        (elCity.setAttribute as (k: string, v: string) => void)("aria-expanded", "true");
      }
      if (dropdownVisible && cx >= 110 && cx <= 180 && cy >= 198 && cy <= 222) {
        dropdownVisible = false;
        (elCity.setAttribute as (k: string, v: string) => void)("aria-expanded", "false");
        if (applyDropdownSelection) {
          elCitySelectedSpan.textContent = "Shanghai";
          elCity.textContent = "Shanghai";
        }
      }
    };
    page.keyboard.press = async (keys: string) => {
      if (keys === "Backspace" && fakeDoc.activeElement === elName) {
        elName.value = "";
      }
    };
    page.keyboard.insertText = async (text: string) => {
      insertedTexts.push(text);
      if (stealFocusOnInsert) {
        fakeDoc.activeElement = elDiv;
        return;
      }
      if (fakeDoc.activeElement === elName) elName.value = text;
    };
    agentListTabs.mockReturnValue([
      { targetId: "target-b5", tabId: "tab-b5", epoch: 1, sessionId: "s1", webContentsId: 121, url: page.currentUrl, title: "Form", owner: "agent", active: true, visible: false },
    ]);
    agentNewTab.mockResolvedValue({ targetId: "target-b5", tabId: "tab-b5" });

    // Major #3: 默认 snapshot({}) 不得发起实时表单探测；includeValues=true 时按需开启
    const snap = await svc.execute("s1", "snapshot", {});
    expect(liveFormCallCount).toBe(0);
    const snapWithVals = await svc.execute("s1", "snapshot", { includeValues: true });
    expect(liveFormCallCount).toBeGreaterThan(0);
    const snapText = textOf(snapWithVals.isError ? snap : snapWithVals);
    const uidOf = (label: string): number => {
      const m = new RegExp(`uid=(\\d+)[^\\n]*${label}`).exec(snapText);
      return Number(m?.[1] ?? 0);
    };

    const roErr = await svc.execute("s1", "fill", { uid: uidOf("RO"), value: "x" });
    expect(roErr.isError).toBe(true);
    expect(textOf(roErr)).toMatch(/readonly|只读/);

    const divErr = await svc.execute("s1", "fill", { uid: uidOf("DivBox"), value: "x" });
    expect(divErr.isError).toBe(true);
    expect(textOf(divErr)).toMatch(/fillable|可填写/);

    const trustedFill = await svc.execute("s1", "fill", { uid: uidOf("Name"), value: "Alice", trusted: true });
    expect(trustedFill.isError).toBeUndefined();
    expect(insertedTexts).toContain("Alice");
    expect(elName.value).toBe("Alice");

    // Major #4: 焦点丢失 / 值未写入时 trusted fill 必须报错而非静默成功
    stealFocusOnInsert = true;
    const lostFocusFill = await svc.execute("s1", "fill", { uid: uidOf("Name"), value: "Bob", trusted: true });
    expect(lostFocusFill.isError).toBe(true);
    stealFocusOnInsert = false;

    const customFill = await svc.execute("s1", "fill", { uid: uidOf("City"), value: "Shanghai" });
    expect(customFill.isError).toBeUndefined();
    expect(optionClicks).toContainEqual({ x: 120, y: 90 });
    expect(optionClicks).toContainEqual({ x: 145, y: 210 });

    // Major #4: 下拉点击未真正选中选项时（即使收起）必须失败，不得静默成功
    elCitySelectedSpan.textContent = "";
    elCity.textContent = "Pick city";
    applyDropdownSelection = false;
    const failedCustom = await svc.execute("s1", "fill", { uid: uidOf("City"), value: "Shanghai" });
    expect(failedCustom.isError).toBe(true);
    applyDropdownSelection = true;

    // Major #2: 同 tag+role 但可访问名替换（Save -> Delete）及 CDP 指纹异常必须 fail-closed SNAPSHOT_STALE
    elActionBtn.textContent = "Delete";
    const renamedStale = await svc.execute("s1", "click", { uid: uidOf("Save") });
    expect(renamedStale.isError).toBe(true);
    expect(textOf(renamedStale)).toContain("SNAPSHOT_STALE");

    elActionBtn.textContent = "Save";
    simulateCdpFingerprintError = true;
    const errStale = await svc.execute("s1", "click", { uid: uidOf("Save") });
    expect(errStale.isError).toBe(true);
    expect(textOf(errStale)).toContain("SNAPSHOT_STALE");
    simulateCdpFingerprintError = false;

    const hoverSnap = await svc.execute("s1", "hover", { x: 80, y: 90, waitMs: 5, includeSnapshot: true });
    expect(hoverSnap.isError).toBeUndefined();
    expect(textOf(hoverSnap)).toContain("Name");
  });

  it("B-06：drag 对 draggable='true' 且 DOM 无变化时（无论是否 dragIntercepted）报错 DRAG_NO_EFFECT；DOM 变更且拦截 dragstart 后成功", async () => {
    let dragStage: "noop" | "noop-intercepted" | "moved" = "noop";
    let probeCallCount = 0;

    const { svc, addPage, cdpSent, cdpSessions } = createBuiltinService({
      cdpOverride: (_p, method) => {
        if (method === "Input.setInterceptDrags") return {};
        if (method === "Input.dispatchDragEvent") return {};
        return undefined;
      },
    });
    const page = addPage(
      new FakePage("target-b6", {
        url: "http://localhost:5173/board",
        evaluate: (fn) => {
          const src = String(fn);
          if (src === "true") return true;
          if (src.includes("#card")) return { x: 20, y: 30, width: 80, height: 30 };
          if (src.includes("#drop-zone")) return { x: 220, y: 40, width: 120, height: 120 };
          if (src.includes("innerWidth")) return { innerWidth: 1280, innerHeight: 800 };
          if (src.includes("cs-drag-probe")) {
            probeCallCount++;
            if (dragStage === "noop" || dragStage === "noop-intercepted") {
              return {
                kind: "cs-drag-probe",
                srcFound: true,
                dstFound: true,
                isDraggable: true,
                srcParentChildCount: 2,
                dstChildCount: 0,
                srcRect: { x: 10, y: 20, width: 80, height: 30 },
                dstRect: { x: 200, y: 20, width: 140, height: 140 },
              };
            }
            const isAfter = probeCallCount % 2 === 0;
            return {
              kind: "cs-drag-probe",
              srcFound: true,
              dstFound: true,
              isDraggable: true,
              srcParentChildCount: isAfter ? 1 : 2,
              dstChildCount: isAfter ? 1 : 0,
              srcRect: { x: isAfter ? 210 : 10, y: 20, width: 80, height: 30 },
              dstRect: { x: 200, y: 20, width: 140, height: 140 },
            };
          }
          return undefined;
        },
      }),
    );
    const origMove = page.mouse.move.bind(page.mouse);
    let moves = 0;
    page.mouse.move = async (x, y, o) => {
      await origMove(x, y, o);
      moves++;
      if ((dragStage === "moved" || dragStage === "noop-intercepted") && moves === 2) {
        cdpSessions.get(page)?.emit("Input.dragIntercepted", { data: { items: [] } });
      }
    };
    agentListTabs.mockReturnValue([
      { targetId: "target-b6", tabId: "tab-b6", epoch: 1, sessionId: "s1", webContentsId: 131, url: page.currentUrl, title: "Board", owner: "agent", active: true, visible: false },
    ]);
    agentNewTab.mockResolvedValue({ targetId: "target-b6", tabId: "tab-b6" });

    dragStage = "noop";
    probeCallCount = 0;
    moves = 0;
    const noEffect = await svc.execute("s1", "drag", { from_selector: "#card", toX: 220, toY: 40 });
    expect(textOf(noEffect)).toContain("DRAG_NO_EFFECT");
    expect(noEffect.isError).toBe(true);

    // Major #5: dragIntercepted=true 但落点 DOM 仍无变化时，一样报 DRAG_NO_EFFECT
    dragStage = "noop-intercepted";
    probeCallCount = 0;
    moves = 0;
    const noEffectIntercepted = await svc.execute("s1", "drag", { from_selector: "#card", toX: 220, toY: 40 });
    expect(noEffectIntercepted.isError).toBe(true);
    expect(JSON.parse(textOf(noEffectIntercepted))).toMatchObject({
      ok: false,
      errorCode: "DRAG_NO_EFFECT",
      dragIntercepted: true,
    });

    dragStage = "moved";
    probeCallCount = 0;
    moves = 0;
    cdpSent.length = 0;
    const movedOk = await svc.execute("s1", "drag", { from_selector: "#card", toX: 220, toY: 40 });
    expect(movedOk.isError).toBeUndefined();
    expect(cdpSent.some((c) => c.method === "Input.dispatchDragEvent" && (c.params as { type?: string })?.type === "drop")).toBe(true);
    expect(cdpSent.some((c) => c.method === "Input.setInterceptDrags" && (c.params as { enabled?: boolean })?.enabled === false)).toBe(true);
  });

  it("B-07/B-08：文档 loaderId 切换后 uid 报 SNAPSHOT_STALE；includeValues 保留空 value=\"\"；click_at({ expectSelector }) 遮挡拦截零点击", async () => {
    let liveLoader = "L-doc-1";
    const { svc, addPage } = createBuiltinService({
      cdpOverride: (p, method, params) => {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "F1", loaderId: liveLoader, url: p.currentUrl }, childFrames: [] } };
        }
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              { nodeId: "1", role: { value: "RootWebArea" }, childIds: ["2", "3"] },
              { nodeId: "2", role: { value: "textbox" }, name: { value: "Email" }, backendDOMNodeId: 601 },
              { nodeId: "3", role: { value: "textbox" }, name: { value: "Secret" }, value: { value: "TOP_SECRET_AX_VAL" }, backendDOMNodeId: 602 },
            ],
          };
        }
        if (method === "DOM.resolveNode") {
          return { object: { objectId: `obj-${(params as { backendNodeId?: number })?.backendNodeId}` } };
        }
        if (method === "Runtime.callFunctionOn") {
          const decl = String((params as { functionDeclaration?: string })?.functionDeclaration ?? "");
          const objId = (params as { objectId?: string })?.objectId ?? "";
          if (decl.includes("cs-live-form")) {
            if (objId === "obj-602") return { result: { value: { kind: "cs-live-form", isPassword: true } } };
            return { result: { value: { kind: "cs-live-form", value: "", isPassword: false } } };
          }
        }
        return undefined;
      },
    });
    const backdrop = {
      tagName: "DIV",
      id: "backdrop",
      className: "overlay",
      innerText: "",
      getAttribute: () => null,
      matches: () => false,
      closest: () => null,
    };
    const page = addPage(
      new FakePage("target-b7", {
        url: "http://localhost:5173/edit",
        evaluate: (fn) => {
          const src = String(fn);
          if (src === "true") return true;
          if (src.includes("elementFromPoint")) {
            const fakeDoc = { elementFromPoint: () => backdrop, querySelector: () => null };
            return new Function("document", `return (${src});`)(fakeDoc);
          }
          return undefined;
        },
      }),
    );
    const clickSpy = vi.spyOn(page.mouse, "click");
    agentListTabs.mockReturnValue([
      { targetId: "target-b7", tabId: "tab-b7", epoch: 1, sessionId: "s1", webContentsId: 141, url: page.currentUrl, title: "Edit", owner: "agent", active: true, visible: false },
    ]);
    agentNewTab.mockResolvedValue({ targetId: "target-b7", tabId: "tab-b7" });

    const snap = await svc.execute("s1", "snapshot", { includeValues: true });
    expect(snap.isError).toBeUndefined();
    expect(textOf(snap)).toContain('value=""');
    expect(textOf(snap)).not.toContain("TOP_SECRET_AX_VAL");
    const uid = Number(/uid=(\d+)/.exec(textOf(snap))![1]);

    liveLoader = "L-doc-2";
    const staleClick = await svc.execute("s1", "click", { uid });
    expect(staleClick.isError).toBe(true);
    expect(textOf(staleClick)).toContain("SNAPSHOT_STALE");

    const mismatch = await svc.execute("s1", "click_at", {
      x: 100,
      y: 80,
      expectSelector: "#submit-btn",
    });
    expect(mismatch.isError).toBe(true);
    expect(clickSpy).not.toHaveBeenCalled();
    expect(JSON.parse(textOf(mismatch))).toMatchObject({
      ok: false,
      errorCode: "CLICK_TARGET_MISMATCH",
      expectedSelector: "#submit-btn",
    });
  });

  it("B-09/B-13/B-19：内联截图超 1568px 自动等比缩放并同步 shotScale、BGRA 采点、动画等待，以及 NO_SURFACE fromSurface=false 明确提示", async () => {
    hoisted.shotSize = { width: 2560, height: 1600 };
    const bmp = new Uint8Array(2560 * 1600 * 4);
    const off = (20 * 2560 + 10) * 4;
    bmp[off] = 0x05; // B
    bmp[off + 1] = 0x22; // G
    bmp[off + 2] = 0xcc; // R
    bmp[off + 3] = 0xff; // A
    hoisted.shotBitmap = bmp;

    let failNoSurface = false;
    const { svc, addPage } = createBuiltinService({
      cdpOverride: (_p, method) => {
        if (method === "Page.captureScreenshot" && failNoSurface) {
          throw new Error("NO_SURFACE: frame unavailable");
        }
        return undefined;
      },
    });
    const page = addPage(
      new FakePage("target-b9", {
        url: "http://localhost:5173/canvas",
        evaluate: (fn) => {
          const src = String(fn);
          if (src === "true") return true;
          if (src.includes("getAnimations")) {
            const fakeDoc = {
              getAnimations: () => [
                {
                  playState: "running",
                  effect: { getComputedTiming: () => ({ iterations: Infinity, duration: 1000 }) },
                  finished: new Promise(() => undefined),
                },
                {
                  playState: "running",
                  effect: { getComputedTiming: () => ({ iterations: 1, duration: 100 }) },
                  finished: Promise.resolve(),
                },
              ],
            };
            return new Function("document", `return (${src});`)(fakeDoc);
          }
          if (src.includes("data-cs-visual-stabilize")) return true;
          if (src.includes("innerWidth") || src.includes("readyState")) {
            return {
              pageVisible: true,
              readyState: "complete",
              innerWidth: 1280,
              innerHeight: 640,
              devicePixelRatio: 2,
              w: 1280,
              h: 640,
              vw: 1280,
              vh: 640,
            };
          }
          return undefined;
        },
      }),
    );
    const clickSpy = vi.spyOn(page.mouse, "click");
    agentListTabs.mockReturnValue([
      { targetId: "target-b9", tabId: "tab-b9", epoch: 1, sessionId: "s1", webContentsId: 151, url: page.currentUrl, title: "Canvas", owner: "agent", active: true, visible: false },
    ]);
    agentNewTab.mockResolvedValue({ targetId: "target-b9", tabId: "tab-b9" });

    const shot = await svc.execute("s1", "take_screenshot", {
      waitForAnimations: true,
      stabilize: true,
      samplePoints: [{ x: 10, y: 20 }],
    });
    expect(shot.isError).toBeUndefined();
    const shotText = textOf(shot);
    expect(shotText).toContain("[dimensions]");
    expect(shotText).toContain("1568x980");
    expect(shotText).toContain("native 2560x1600");
    expect(shotText).toContain("[animations]");
    expect(shotText).toContain("[pixelSamples]");
    expect(shotText).toContain("#cc2205");

    // 图像被从 2560x1600 缩为 1568x980（CSS 1280x800）后，screenshot 坐标 (784, 490) 应自动映回 CSS (640, 400)
    await svc.execute("s1", "click_at", { x: 784, y: 490 });
    expect(clickSpy).toHaveBeenCalledWith(640, 400);

    failNoSurface = true;
    const errShot = await svc.execute("s1", "take_screenshot", { fromSurface: false });
    expect(errShot.isError).toBe(true);
    const parsedErr = JSON.parse(textOf(errShot)) as { reason?: string; hint?: string };
    expect(parsedErr.reason).toBe("HIDDEN_TAB_FROM_SURFACE_FALSE");
    expect(parsedErr.hint).toContain("fromSurface");
  });

  it("B-10/B-11/B-12/B-15：超时上调、JSON 落盘分片读取、scriptPath 校验、dom-probe formState/overlays 与 afterNavigate='wait'", async () => {
    expect(rpcTimeoutMs("Runtime.evaluate")).toBe(125_000);
    expect(rpcTimeoutMs("Runtime.callFunctionOn")).toBe(125_000);
    expect(MCP_SCRIPT_TIMEOUT_MS).toBe(270_000);

    const wsRoot = makeTmpDir("cs-r3-eval-ws-");
    const outside = makeTmpDir("cs-r3-eval-out-");
    const okScript = join(wsRoot, "probe.js");
    const outScript = join(outside, "bad.js");
    writeFileSync(okScript, "(() => ({ ok: true, fromFile: 1 }))()", "utf8");
    writeFileSync(outScript, "1", "utf8");

    const bigObj = { items: Array.from({ length: 160 }, (_, i) => `item-${i}-${"z".repeat(25)}`) };
    let mode: "big" | "dom" | "nav" | "file" = "big";
    const { svc, addPage } = createBuiltinService({ wsRoot });
    const page = addPage(
      new FakePage("target-b11", {
        url: "http://localhost:5173/eval",
        evaluate: async (fn) => {
          const src = String(fn);
          if (src === "true") return true;
          if (src.includes("__cyberslotsDomQuiet")) return undefined;
          if (mode === "big") return bigObj;
          if (mode === "file") return { ok: true, fromFile: 1 };
          if (mode === "nav") {
            setTimeout(() => page.emitNavigate("http://localhost:5173/after-eval"), 80);
            throw new Error("Execution context was destroyed");
          }
          if (mode === "dom" && src.includes("maxElements")) {
            return {
              kind: "cs-dom-probe",
              url: page.currentUrl,
              viewport: { width: 1280, height: 800 },
              elements: [
                {
                  tag: "input",
                  type: "password",
                  formState: { masked: true, length: 6 },
                },
              ],
              overlays: [{ tag: "div", className: "modal-mask", zIndex: 2000 }],
            };
          }
          return undefined;
        },
      }),
    );
    agentListTabs.mockReturnValue([
      { targetId: "target-b11", tabId: "tab-b11", epoch: 1, sessionId: "s1", webContentsId: 161, url: page.currentUrl, title: "Eval", owner: "agent", active: true, visible: false },
    ]);
    agentNewTab.mockResolvedValue({ targetId: "target-b11", tabId: "tab-b11" });

    mode = "big";
    const spilled = JSON.parse(textOf(await svc.execute("s1", "evaluate_script", { script: "window.__big()" }))) as {
      truncated: boolean;
      filePath: string;
      totalChars: number;
    };
    expect(spilled.truncated).toBe(true);
    expect(spilled.filePath.endsWith(".json")).toBe(true);
    const fullDisk = readFileSync(spilled.filePath, "utf8");
    expect(fullDisk.length).toBe(spilled.totalChars);

    const sliced = JSON.parse(
      textOf(await svc.execute("s1", "evaluate_script", { script: "window.__big()", resultOffset: 20, resultLimit: 90 })),
    ) as { offset: number; slice: string };
    expect(sliced.offset).toBe(20);
    expect(sliced.slice).toBe(fullDisk.slice(20, 110));

    mode = "file";
    const fileRes = await svc.execute("s1", "evaluate_script", { scriptPath: okScript });
    expect(fileRes.isError).toBeUndefined();
    expect(JSON.parse(textOf(fileRes))).toEqual({ ok: true, fromFile: 1 });

    const outDenied = await svc.execute("s1", "evaluate_script", { scriptPath: outScript });
    expect(outDenied.isError).toBe(true);
    expect(textOf(outDenied)).not.toContain(outside);

    mode = "dom";
    const probeRes = await svc.execute("s1", "evaluate_script", { mode: "dom-probe" });
    expect(probeRes.isError).toBeUndefined();
    expect(JSON.parse(textOf(probeRes))).toMatchObject({
      elements: [{ formState: { masked: true } }],
      overlays: [{ className: "modal-mask" }],
    });

    mode = "nav";
    const navWaitRes = await svc.execute("s1", "evaluate_script", { script: "go()", afterNavigate: "wait" });
    expect(navWaitRes.isError).toBeUndefined();
    expect(JSON.parse(textOf(navWaitRes))).toMatchObject({
      navigated: true,
      url: "http://localhost:5173/after-eval",
    });
  });

  it("B-14：get_network({ includeShape: true }) 免审批返回脱敏结构；responseFilePath 触发域级审批并原子写文件", async () => {
    const wsRoot = makeTmpDir("cs-r3-net-ws-");
    const { svc, addPage, permRequests } = createBuiltinService({
      wsRoot,
      permissionMode: "auto",
      devtoolsReadPolicy: "ask",
    });
    const page = addPage(new FakePage("target-b14", { url: "http://app.example/dash", evaluate: () => true }));
    agentListTabs.mockReturnValue([
      { targetId: "target-b14", tabId: "tab-b14", epoch: 1, sessionId: "s1", webContentsId: 171, url: page.currentUrl, title: "Dash", owner: "agent", active: true, visible: false },
    ]);
    agentNewTab.mockResolvedValue({ targetId: "target-b14", tabId: "tab-b14" });

    // 先激活页面并在无 webBrowser mock 时通过首次只读 get_network 触发 pwDebugCollector 挂载
    await svc.execute("s1", "navigate_page", { url: "http://app.example/dash" });
    await svc.execute("s1", "get_network", {});
    expect(page.listenerCount("request")).toBe(1);

    const req = {
      url: () => "http://app.example/api/orders",
      method: () => "POST",
      type: () => "fetch",
      resourceType: () => "fetch",
      headers: () => ({ "content-type": "application/json" }),
      postData: () => '{"customer":"VAL_REQ_99","amount":99}',
      failure: () => null,
      frame: () => page.mainFrame(),
    };
    page.emitTestEvent("request", req);
    page.emitTestEvent("response", {
      request: () => req,
      url: () => req.url(),
      status: () => 200,
      headers: () => ({ "content-type": "application/json" }),
      body: async () => Buffer.from('{"token":"SECRET_BODY_XYZ","ok":true,"count":2}'),
    });

    // 1) includeShape 不触发审批且响应体零原始字段值泄漏
    const shapeRes = await svc.execute("s1", "get_network", { includeShape: true });
    expect(shapeRes.isError).toBeUndefined();
    expect(permRequests).toHaveLength(0);
    const shapeText = textOf(shapeRes);
    expect(shapeText).toContain("reqShape");
    expect(shapeText).toContain("resShape");
    expect(shapeText).not.toContain("SECRET_BODY_XYZ");
    expect(shapeText).not.toContain("VAL_REQ_99");

    const parsedShape = JSON.parse(shapeText) as {
      entries: Array<{ id: string; body?: string; postData?: string; reqShape?: string; resShape?: string }>;
    };
    expect(parsedShape.entries[0]?.body).toBeUndefined();
    expect(parsedShape.entries[0]?.postData).toBeUndefined();
    expect(parsedShape.entries[0]?.reqShape).toBe("{customer: string, amount: number}");
    expect(parsedShape.entries[0]?.resShape).toBe("{token: string, ok: boolean, count: number}");
    const reqId = parsedShape.entries[0]!.id;
    const outFile = join(wsRoot, "net-body.json");

    // 2) 工作区新建 responseFilePath 首次提供按域+目录的 allow_session（且标题标注 [写入工作区]），选择 allow_session 后同目录新建文件免审批
    const pendingExec = svc.execute("s1", "get_network", {
      requestId: reqId,
      responseFilePath: outFile,
    });
    await vi.waitFor(() => expect(permRequests).toHaveLength(1));
    expect(permRequests[0]!.options.map((o) => o.optionId)).toEqual([
      "allow",
      "allow_session",
      "reject",
      "allow_session_all",
    ]);
    expect(permRequests[0]!.title).toContain("[写入工作区]");
    svc.answerPermission(permRequests[0]!.requestId, "allow_session");

    const bodyFileRes = await pendingExec;
    expect(bodyFileRes.isError).toBeUndefined();
    const meta = JSON.parse(textOf(bodyFileRes)) as {
      ok?: boolean;
      responseFilePath?: string;
      requestId?: string;
      bytes?: number;
    };
    expect(meta.ok).toBe(true);
    expect(meta.requestId).toBe(reqId);
    expect(textOf(bodyFileRes)).toContain("net-body.json");
    expect(existsSync(outFile)).toBe(true);
    const writtenBody = readFileSync(outFile, "utf8");
    expect(writtenBody).toContain('"ok":true');
    expect(writtenBody).not.toContain("SECRET_BODY_XYZ");

    // 2b) 同目录第二个新建工作区文件命中本会话记忆免审批
    const outFile2 = join(wsRoot, "net-body-2.json");
    const ws2Res = await svc.execute("s1", "get_network", {
      requestId: reqId,
      responseFilePath: outFile2,
    });
    expect(ws2Res.isError).toBeUndefined();
    expect(existsSync(outFile2)).toBe(true);
    expect(permRequests).toHaveLength(1);

    // 2c) 覆写已存在的 outFile 仍恒逐次审批（仅 allow/reject，且标题标注 [覆盖已有文件]）
    const pendingOverwrite = svc.execute("s1", "get_network", {
      requestId: reqId,
      responseFilePath: outFile,
    });
    await vi.waitFor(() => expect(permRequests).toHaveLength(2));
    expect(permRequests[1]!.options.map((o) => o.optionId)).toEqual(["allow", "reject"]);
    expect(permRequests[1]!.title).toContain("[覆盖已有文件]");
    svc.answerPermission(permRequests[1]!.requestId, "allow");
    expect((await pendingOverwrite).isError).toBeUndefined();

    // 3) 隔离目录 <payloadDir> 非覆写 responseFilePath 首次提供 allow_session，第二次免审批
    const isoFile1 = join(payloadDirOf("s1"), "iso-net-body-1.json");
    const isoFile2 = join(payloadDirOf("s1"), "iso-net-body-2.json");
    const pendingIso1 = svc.execute("s1", "get_network", {
      requestId: reqId,
      responseFilePath: isoFile1,
    });
    await vi.waitFor(() => expect(permRequests).toHaveLength(3));
    expect(permRequests[2]!.options.some((o) => o.optionId === "allow_session")).toBe(true);
    svc.answerPermission(permRequests[2]!.requestId, "allow_session");
    expect((await pendingIso1).isError).toBeUndefined();
    expect(existsSync(isoFile1)).toBe(true);

    const iso2Res = await svc.execute("s1", "get_network", {
      requestId: reqId,
      responseFilePath: isoFile2,
    });
    expect(iso2Res.isError).toBeUndefined();
    expect(permRequests).toHaveLength(3);
    expect(existsSync(isoFile2)).toBe(true);

    // 4) 纯 includeBody: true 仍保留「本会话允许该域 network 正文」域级记忆
    const pendingBody = svc.execute("s1", "get_network", {
      requestId: reqId,
      includeBody: true,
    });
    await vi.waitFor(() => expect(permRequests).toHaveLength(4));
    expect(permRequests[3]!.options.some((o) => o.name.includes("本会话允许该域 network 正文"))).toBe(true);
    svc.answerPermission(permRequests[3]!.requestId, "allow_session");
    expect((await pendingBody).isError).toBeUndefined();

    const body2 = await svc.execute("s1", "get_network", {
      requestId: reqId,
      includeBody: true,
    });
    expect(body2.isError).toBeUndefined();
    expect(permRequests).toHaveLength(4);
  });

  it("B-16：code_coverage 同源导航跨页面重建保留并合并分段，跨源导航 fail-closed 报 COVERAGE_LOST", async () => {
    const cdp = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
    let navPhase = 1;
    cdp.send = vi.fn(async (method: string) => {
      if (method === "Profiler.takePreciseCoverage") {
        return {
          result: [
            {
              scriptId: `s-${navPhase}`,
              url: `https://cov.example/p${navPhase}.js`,
              functions: [{ ranges: [{ startOffset: 0, endOffset: 100 * navPhase, count: 1 }] }],
            },
          ],
        };
      }
      if (method === "CSS.stopRuleUsageTracking") return { ruleUsage: [] };
      return {};
    });

    const page1 = { url: () => "https://cov.example/page1", isClosed: () => false } as unknown as Page;
    const page2 = { url: () => "https://cov.example/page2", isClosed: () => false } as unknown as Page;
    const pageCross = { url: () => "https://other.example/login", isClosed: () => false } as unknown as Page;
    const host: CoverageToolHost = {
      cdpSession: async () => cdp as unknown as CDPSession,
      refreshPageInfo: vi.fn(async () => {}),
    };
    const { bucket: refBucket, session: ref } = createTestPageSession(page1, {
      origin: "builtin",
      pageUrl: "https://cov.example/page1",
      pageTitle: "P1",
    });

    const startRes = await runCodeCoverageTool(host, ref, page1, { action: "start", css: false }, 5000);
    expect(startRes.isError).toBeUndefined();

    expect(await harvestCoverageBeforeSwap(ref, { tabKey: "1:t1" })).toBe(true);
    navPhase = 2;
    refBucket.rebindPageSession(page1, page2);
    const resumed = await resumePendingCoverageIfSameOrigin(host, ref, page2, { tabKey: "1:t1" });
    expect(resumed).toEqual({ resumed: true });

    const stopped = JSON.parse(
      textOf(await runCodeCoverageTool(host, ref, page2, { action: "stop" }, 5000)),
    ) as {
      resumedAfterNavigation?: boolean;
      navigationSegments?: number;
      resources: Array<{ url: string }>;
    };
    expect(stopped.resumedAfterNavigation).toBe(true);
    expect(stopped.navigationSegments).toBeGreaterThanOrEqual(2);
    expect(stopped.resources.some((r) => r.url.includes("p1.js"))).toBe(true);
    expect(stopped.resources.some((r) => r.url.includes("p2.js"))).toBe(true);

    // 跨源切换 -> fail-closed 记录 COVERAGE_LOST，随后 stop 明确报错
    await runCodeCoverageTool(host, ref, page2, { action: "start", css: false }, 5000);
    await harvestCoverageBeforeSwap(ref, { tabKey: "1:t1" });
    const cross = await resumePendingCoverageIfSameOrigin(host, ref, pageCross, { tabKey: "1:t1" });
    expect(cross.resumed).toBe(false);
    expect(cross.lost?.errorCode).toBe("COVERAGE_LOST");
    expect(cross.lost?.reason).toBe("cross-origin-navigation");

    // Minor #5: 不再手工重写 recordCoverageLost，直接验证 resume 写入的 lastCoverageLost 驱动 stop 报错
    const lostStop = await runCodeCoverageTool(host, ref, pageCross, { action: "stop" }, 5000);
    expect(lostStop.isError).toBe(true);
    expect(textOf(lostStop)).toContain("COVERAGE_LOST");
    expect(textOf(lostStop)).toContain("cross-origin-navigation");

    // Major #9: 切页替换活动页后，原在进行中的 coverage 不静默蒸发，stop 报 page-switched
    const { svc: covSvc, addPage: addCovPage } = createBuiltinService({
      cdpOverride: (_p, method) => {
        if (method === "Profiler.takePreciseCoverage") return { result: [] };
        if (method === "CSS.stopRuleUsageTracking") return { ruleUsage: [] };
        return undefined;
      },
    });
    const covTab1 = addCovPage(new FakePage("cov-tab-1", { url: "http://app.example/c1", evaluate: () => true }));
    const covTab2 = addCovPage(new FakePage("cov-tab-2", { url: "http://app.example/c2", evaluate: () => true }));
    let activeCovId = "cov-tab-1";
    agentListTabs.mockImplementation(() => [
      { targetId: "cov-tab-1", tabId: "tab-c1", epoch: 1, sessionId: "s-cov-switch", webContentsId: 191, url: covTab1.currentUrl, title: "C1", owner: "agent", active: activeCovId === "cov-tab-1", visible: false },
      { targetId: "cov-tab-2", tabId: "tab-c2", epoch: 1, sessionId: "s-cov-switch", webContentsId: 192, url: covTab2.currentUrl, title: "C2", owner: "agent", active: activeCovId === "cov-tab-2", visible: false },
    ]);
    agentActivateTab.mockImplementation((_sid: string, targetIdOrTab: string) => {
      if (targetIdOrTab === "tab-c2" || targetIdOrTab === "cov-tab-2") activeCovId = "cov-tab-2";
      return { ok: true, visible: false, popped: false };
    });
    agentNewTab.mockResolvedValue({ targetId: "cov-tab-1", tabId: "tab-c1" });
    const startCovRes = await covSvc.execute("s-cov-switch", "code_coverage", { action: "start", css: false });
    expect(startCovRes.isError).toBeUndefined();
    const covPages = JSON.parse(textOf(await covSvc.execute("s-cov-switch", "list_pages", {}))) as Array<{ pageId: string; url: string }>;
    const c2PageId = covPages.find((p) => p.url.includes("/c2"))!.pageId;
    const selCovRes = await covSvc.execute("s-cov-switch", "select_page", { pageId: c2PageId });
    expect(selCovRes.isError).toBeUndefined();
    const switchedStop = await covSvc.execute("s-cov-switch", "code_coverage", { action: "stop" });
    expect(switchedStop.isError).toBe(true);
    expect(textOf(switchedStop)).toContain("COVERAGE_LOST");
    expect(textOf(switchedStop)).toContain("page-switched");
  });

  it("B-17/B-18：get_console/get_network 返回 sourceSummary 与 source 过滤；upload_file 支持 inline base64 与 clear", async () => {
    const collector = new PwDebugCollector();
    const page = new FakePage("b17-b18", { url: "https://localhost:5173/app" });
    collector.ensureAttached(page as unknown as Page);

    page.emitTestEvent("console", { type: () => "log", text: () => "from-eval", location: () => ({ url: "cyberslots-eval.js", lineNumber: 1, columnNumber: 0 }) });
    page.emitTestEvent("console", { type: () => "log", text: () => "from-page", location: () => ({ url: "https://localhost:5173/app.js", lineNumber: 4, columnNumber: 2 }) });
    page.emitTestEvent("console", { type: () => "warn", text: () => "from-ext", location: () => ({ url: "chrome-extension://ext1/content.js", lineNumber: 0, columnNumber: 0 }) });

    const reqPage = {
      url: () => "https://localhost:5173/api/ping",
      method: () => "GET",
      resourceType: () => "fetch",
      headers: () => ({}),
      postData: () => null,
      failure: () => null,
      frame: () => page.mainFrame(),
      isNavigationRequest: () => false,
    };
    page.emitTestEvent("request", reqPage);

    const { session: ref } = createTestPageSession(page as unknown as Page, {
      origin: "browser",
      pageUrl: page.url(),
      pageTitle: "App",
    });
    const toolHost: ConsoleToolHost & NetworkToolHost = {
      payloadSpill: { spillPayloadResult: () => null } as never,
      pwDebug: collector,
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => undefined,
    };

    const allCon = JSON.parse(textOf(await runConsoleTool(toolHost, "s-b17", ref, page as unknown as Page, {}))) as {
      count: number;
      sourceSummary: Record<string, number>;
    };
    expect(allCon.count).toBe(3);
    expect(allCon.sourceSummary).toEqual({ eval: 1, page: 1, extension: 1 });

    const evalOnly = JSON.parse(
      textOf(await runConsoleTool(toolHost, "s-b17", ref, page as unknown as Page, { source: "eval" })),
    ) as { count: number; entries: Array<{ text: string; sourceKind: string }> };
    expect(evalOnly.count).toBe(1);
    expect(evalOnly.entries[0]).toMatchObject({ text: "from-eval", sourceKind: "eval" });

    const netAll = JSON.parse(textOf(await runNetworkTool(toolHost, "s-b17", ref, page as unknown as Page, {}))) as {
      count: number;
      sourceSummary: Record<string, number>;
    };
    expect(netAll.count).toBe(1);
    expect(netAll.sourceSummary).toEqual({ unknown: 1 });

    // B-18 inline base64 upload_file + clear:true via BrowserService
    const stagedCalls: Array<{ files?: string[] }> = [];
    const { svc, addPage } = createBuiltinService({
      cdpOverride: (p, method, params) => {
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              { nodeId: "1", role: { value: "RootWebArea" }, childIds: ["2"] },
              { nodeId: "2", role: { value: "button" }, name: { value: "Choose File" }, backendDOMNodeId: 701 },
            ],
          };
        }
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "F1", loaderId: "L-b18", url: p.currentUrl }, childFrames: [] } };
        }
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-701" } };
        if (method === "DOM.describeNode") return { node: { nodeName: "INPUT", attributes: ["type", "file"] } };
        if (method === "Runtime.callFunctionOn") {
          const decl = String((params as { functionDeclaration?: string })?.functionDeclaration ?? "");
          if (decl.includes('"file"')) return { result: { value: true } };
          return { result: { value: { kind: "cs-uid-fp", connected: true, tagName: "input", inputType: "file", role: "button", name: "Choose File" } } };
        }
        if (method === "DOM.setFileInputFiles") {
          stagedCalls.push({ files: (params as { files?: string[] }).files });
          return {};
        }
        return undefined;
      },
    });
    const upPage = addPage(new FakePage("target-b18", { url: "http://localhost:5173/upload", evaluate: () => true }));
    agentListTabs.mockReturnValue([
      { targetId: "target-b18", tabId: "tab-b18", epoch: 1, sessionId: "s-b18", webContentsId: 181, url: upPage.currentUrl, title: "Up", owner: "agent", active: true, visible: false },
    ]);
    agentNewTab.mockResolvedValue({ targetId: "target-b18", tabId: "tab-b18" });

    const snap = await svc.execute("s-b18", "snapshot", {});
    const upUid = Number(/uid=(\d+)/.exec(textOf(snap))![1]);
    const payload = Buffer.from("hello-inline-upload");
    const inlineRes = await svc.execute("s-b18", "upload_file", {
      uid: upUid,
      contentBase64: payload.toString("base64"),
      fileName: "hello.txt",
    });
    expect(inlineRes.isError).toBeUndefined();
    expect(stagedCalls[0]?.files).toHaveLength(1);
    expect(readFileSync(stagedCalls[0]!.files![0]!, "utf8")).toBe("hello-inline-upload");

    const clearRes = await svc.execute("s-b18", "upload_file", { uid: upUid, clear: true });
    expect(clearRes.isError).toBeUndefined();
    expect(stagedCalls[1]?.files).toEqual([]);
    expect(existsSync(stagedCalls[0]!.files![0]!)).toBe(false);
  });

  it("Major #7 + Minor #2：审批拒绝零落盘且不预读脚本，执行失败立即清理，审批后才读取最新脚本", async () => {
    // Major #7 + Minor #2: 审批拒绝 -> 零落盘且不预先读取 scriptPath；执行失败 -> 立即清零残留；批准前变更 scriptPath -> 审批后才读取新版
    const wsAsk = makeTmpDir("cs-b18-ask-ws-");
    const askScript = join(wsAsk, "ask-probe.js");
    writeFileSync(askScript, "(() => ({ version: 'before-approval' }))()", "utf8");
    let failNextUpload = false;
    const evalSeen: string[] = [];
    const { svc: askSvc, addPage: addAskPage, permRequests: askPerms } = createBuiltinService({
      wsRoot: wsAsk,
      permissionMode: "ask",
      cdpOverride: (p, method, params) => {
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              { nodeId: "1", role: { value: "RootWebArea" }, childIds: ["2"] },
              { nodeId: "2", role: { value: "button" }, name: { value: "Choose" }, backendDOMNodeId: 702 },
            ],
          };
        }
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "F1", loaderId: "L-ask", url: p.currentUrl }, childFrames: [] } };
        }
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-702" } };
        if (method === "Runtime.callFunctionOn") {
          const decl = String((params as { functionDeclaration?: string })?.functionDeclaration ?? "");
          if (decl.includes('"file"')) return { result: { value: true } };
          return { result: { value: { kind: "cs-uid-fp", connected: true, tagName: "input", inputType: "file", role: "button", name: "Choose" } } };
        }
        if (method === "DOM.setFileInputFiles") {
          if (failNextUpload) throw new Error("Simulated DOM.setFileInputFiles failure");
          return {};
        }
        return undefined;
      },
    });
    const askPage = addAskPage(
      new FakePage("target-ask", {
        url: "http://app.example/form",
        evaluate: (fn) => {
          const s = String(fn);
          if (s === "true") return true;
          evalSeen.push(s);
          if (s.includes("after-approval")) return { version: "after-approval" };
          return { version: "other" };
        },
      }),
    );
    agentListTabs.mockReturnValue([
      { targetId: "target-ask", tabId: "tab-ask", epoch: 1, sessionId: "s-ask-up", webContentsId: 201, url: askPage.currentUrl, title: "Ask", owner: "agent", active: true, visible: false },
    ]);
    agentNewTab.mockResolvedValue({ targetId: "target-ask", tabId: "tab-ask" });
    await askSvc.execute("s-ask-up", "snapshot", {});
    const askSnapText = textOf(await askSvc.execute("s-ask-up", "snapshot", {}));
    const askUid = Number(/uid=(\d+)/.exec(askSnapText)![1]);

    const deniedUpload = askSvc.execute("s-ask-up", "upload_file", {
      uid: askUid,
      contentBase64: Buffer.from("deny-payload").toString("base64"),
      fileName: "deny.txt",
    });
    await vi.waitFor(() => expect(askPerms).toHaveLength(1));
    expect(existsSync(join(payloadDirOf("s-ask-up"), "uploads"))).toBe(false);
    askSvc.answerPermission(askPerms[0]!.requestId, "reject");
    const deniedRes = await deniedUpload;
    expect(deniedRes.isError).toBe(true);
    expect(existsSync(join(payloadDirOf("s-ask-up"), "uploads"))).toBe(false);

    failNextUpload = true;
    const failedUpload = askSvc.execute("s-ask-up", "upload_file", {
      uid: askUid,
      contentBase64: Buffer.from("fail-payload").toString("base64"),
      fileName: "fail.txt",
    });
    await vi.waitFor(() => expect(askPerms).toHaveLength(2));
    askSvc.answerPermission(askPerms[1]!.requestId, "allow");
    const failedUploadRes = await failedUpload;
    expect(failedUploadRes.isError).toBe(true);
    const uploadsRoot = join(payloadDirOf("s-ask-up"), "uploads");
    const leftoverEntries = existsSync(uploadsRoot) ? readdirSync(uploadsRoot) : [];
    expect(leftoverEntries).toEqual([]);

    const scriptEval = askSvc.execute("s-ask-up", "evaluate_script", { scriptPath: askScript });
    await vi.waitFor(() => expect(askPerms).toHaveLength(3));
    writeFileSync(askScript, "(() => ({ version: 'after-approval' }))()", "utf8");
    askSvc.answerPermission(askPerms[2]!.requestId, "allow");
    const scriptEvalRes = await scriptEval;
    expect(scriptEvalRes.isError).toBeUndefined();
    expect(JSON.parse(textOf(scriptEvalRes))).toEqual({ version: "after-approval" });
    expect(evalSeen.some((s) => s.includes("before-approval"))).toBe(false);
  });

  it("Major #2 + Major #3 (复核)：custom dropdown 禁全局兜底、trigger 缺失/验证异常禁报成功，trusted fill 要求精确值、非空 activeElement 与目标身份校验", async () => {
    const makeEl = (spec: {
      tagName: string;
      id?: string;
      className?: string;
      value?: string;
      textContent?: string;
      rect: { left: number; top: number; width: number; height: number };
      attrs?: Record<string, string>;
    }) => {
      const attrs = new Map<string, string>(Object.entries(spec.attrs ?? {}));
      const el: Record<string, unknown> = {
        nodeType: 1,
        tagName: spec.tagName,
        id: spec.id ?? "",
        className: spec.className ?? "",
        isConnected: true,
        isContentEditable: false,
        value: spec.value ?? "",
        textContent: spec.textContent ?? "",
        parentElement: null as unknown,
        hasAttribute: (k: string) => attrs.has(k),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getBoundingClientRect: () => ({
          ...spec.rect,
          right: spec.rect.left + spec.rect.width,
          bottom: spec.rect.top + spec.rect.height,
        }),
        scrollIntoView: vi.fn(),
        closest: (sel: string) => {
          const toks = sel.split(",").map((s) => s.trim());
          for (const t of toks) {
            if (t.startsWith(".") && String(el.className).split(/\s+/).includes(t.slice(1))) return el;
            if (t === '[role="combobox"]' && attrs.get("role") === "combobox") return el;
            if ((t === "[aria-controls]" || t === "[aria-owns]") && attrs.has(t.slice(1, -1))) return el;
          }
          return null;
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        contains: (other: unknown) => other === el,
      };
      return el;
    };

    // 1) 两个可见下拉：city-menu 仅有 Beijing，另一处 country-menu 有 Shanghai；禁全局回落点击 country-menu
    const cityTrig = makeEl({
      tagName: "DIV",
      id: "city-select",
      className: "el-select",
      textContent: "Pick city",
      rect: { left: 10, top: 10, width: 80, height: 30 },
      attrs: { "aria-controls": "city-menu", role: "combobox" },
    });
    const noIdTrig = makeEl({
      tagName: "DIV",
      className: "el-select",
      textContent: "Pick city",
      rect: { left: 10, top: 10, width: 80, height: 30 },
      attrs: { "aria-controls": "city-menu", role: "combobox" },
    });
    const noIdReplacedTrig = makeEl({
      tagName: "DIV",
      className: "el-select",
      textContent: "Beijing",
      rect: { left: 10, top: 10, width: 80, height: 30 },
      attrs: { "aria-controls": "city-menu", role: "combobox" },
    });
    const fakeBodyHit = makeEl({
      tagName: "BODY",
      textContent: "Page contains Beijing and Shanghai",
      rect: { left: 0, top: 0, width: 800, height: 600 },
    });
    const replacedOtherSelect = makeEl({
      tagName: "DIV",
      id: "other-select",
      className: "el-select",
      textContent: "Beijing",
      rect: { left: 10, top: 10, width: 80, height: 30 },
      attrs: { role: "combobox" },
    });
    const optBeijing = makeEl({
      tagName: "LI",
      className: "el-select-dropdown__item",
      textContent: "Beijing",
      rect: { left: 10, top: 50, width: 80, height: 24 },
    });
    const optOtherShanghai = makeEl({
      tagName: "LI",
      className: "el-select-dropdown__item",
      textContent: "Shanghai",
      rect: { left: 300, top: 50, width: 80, height: 24 },
    });
    const cityPop = makeEl({
      tagName: "DIV",
      id: "city-menu",
      className: "el-select-dropdown",
      rect: { left: 10, top: 45, width: 100, height: 60 },
    });
    cityPop.querySelectorAll = () => [optBeijing];
    const countryPop = makeEl({
      tagName: "DIV",
      id: "country-menu",
      className: "el-select-dropdown",
      rect: { left: 300, top: 45, width: 100, height: 60 },
    });
    countryPop.querySelectorAll = () => [optOtherShanghai];

    let mode:
      | "aria-scoped"
      | "popper-nearest"
      | "remove-owner"
      | "body-fallback"
      | "swapped-owner"
      | "noid-swapped-owner"
      | "probe-missing-owner"
      | "verify-throw"
      | "ok-beijing" = "aria-scoped";
    let triggerRemoved = false;
    let verifyThrows = false;
    const clickedPts: Array<{ x: number; y: number }> = [];

    const doc: Record<string, unknown> = {
      body: fakeBodyHit,
      activeElement: null as unknown,
      getElementById: (id: string) => {
        if (mode === "popper-nearest") return null;
        if (id === "city-menu") return cityPop;
        if (id === "country-menu") return countryPop;
        return null;
      },
      querySelectorAll: (sel: string) => {
        if (sel.includes(".el-select-dropdown") && !sel.includes("__item")) {
          return [cityPop, countryPop];
        }
        return [optBeijing, optOtherShanghai];
      },
      elementFromPoint: (px: number, py: number) => {
        if (px >= 10 && px <= 90 && py >= 10 && py <= 40) {
          if (mode === "probe-missing-owner") return triggerRemoved ? noIdReplacedTrig : null;
          if (mode === "noid-swapped-owner") return triggerRemoved ? noIdReplacedTrig : noIdTrig;
          if (triggerRemoved) {
            if (mode === "body-fallback") return fakeBodyHit;
            if (mode === "swapped-owner") return replacedOtherSelect;
            return null;
          }
          return cityTrig;
        }
        if (px >= 10 && px <= 90 && py >= 50 && py <= 74) return optBeijing;
        if (px >= 300 && px <= 380 && py >= 50 && py <= 74) return optOtherShanghai;
        return null;
      },
    };
    const evalScript = (fn: unknown) => {
      const src = String(fn);
      return new Function(
        "document",
        "getComputedStyle",
        `return (${src});`,
      )(doc, () => ({ display: "block", visibility: "visible" }));
    };
    const fakePage = {
      mouse: {
        move: async () => undefined,
        click: async (x: number, y: number) => {
          clickedPts.push({ x, y });
          if (
            (mode === "remove-owner" ||
              mode === "body-fallback" ||
              mode === "swapped-owner" ||
              mode === "noid-swapped-owner" ||
              mode === "probe-missing-owner") &&
            y >= 50
          ) {
            triggerRemoved = true;
          }
          if (mode === "verify-throw" && y >= 50) {
            verifyThrows = true;
          }
          if (mode === "ok-beijing" && y >= 50) {
            cityTrig.textContent = "Beijing";
          }
        },
      },
      keyboard: {
        press: async () => undefined,
        insertText: async () => undefined,
      },
      waitForFunction: async (fn: unknown) => {
        const ok = evalScript(fn);
        if (!ok) throw new Error("timeout");
        return ok;
      },
      evaluate: async (fn: unknown) => {
        if (verifyThrows && String(fn).includes("cs-fill-verify")) {
          throw new Error("eval failed");
        }
        return evalScript(fn);
      },
    } as unknown as Page;

    // A) aria-controls 限定作用域：找不到 Shanghai 时不能点击全局/另一弹窗中的 Shanghai
    const ariaScopedFail = await trySelectCustomDropdown(fakePage, { x: 50, y: 25 }, "Shanghai");
    expect(ariaScopedFail.ok).toBe(false);
    if (!ariaScopedFail.ok) expect(ariaScopedFail.error).toMatch(/No matching dropdown|未找到匹配/);
    expect(clickedPts.some((p) => p.x >= 300)).toBe(false);

    // B) 无 aria-controls 时仅检查最近 popper (cityPop)，不回落到远端 countryPop
    mode = "popper-nearest";
    const noCtrlTrig = makeEl({
      tagName: "DIV",
      className: "el-select",
      textContent: "Pick",
      rect: { left: 10, top: 10, width: 80, height: 30 },
    });
    const origElFromPoint = doc.elementFromPoint;
    doc.elementFromPoint = (px: number, py: number) => {
      if (px >= 10 && px <= 90 && py >= 10 && py <= 40) return triggerRemoved ? null : noCtrlTrig;
      if (px >= 10 && px <= 90 && py >= 50 && py <= 74) return optBeijing;
      if (px >= 300 && px <= 380 && py >= 50 && py <= 74) return optOtherShanghai;
      return null;
    };
    clickedPts.length = 0;
    const nearestOnlyFail = await trySelectCustomDropdown(fakePage, { x: 50, y: 25 }, "Shanghai");
    expect(nearestOnlyFail.ok).toBe(false);
    if (!nearestOnlyFail.ok) expect(nearestOnlyFail.error).toMatch(/No matching dropdown|未找到匹配/);
    expect(clickedPts.some((p) => p.x >= 300)).toBe(false);
    doc.elementFromPoint = origElFromPoint;

    // C) trigger 在点击选项后消失（!owner）-> 必须 fail-closed 报错
    mode = "remove-owner";
    triggerRemoved = false;
    const ownerGoneFail = await trySelectCustomDropdown(fakePage, { x: 50, y: 25 }, "Beijing");
    expect(ownerGoneFail.ok).toBe(false);
    if (!ownerGoneFail.ok) expect(ownerGoneFail.error).toMatch(/re-located|重新定位/);
    triggerRemoved = false;

    // C2) trigger 消失后命中包含目标文本的 <body> -> 绝不能把 <body> 当成 owner 假成功
    mode = "body-fallback";
    triggerRemoved = false;
    const bodyFallbackFail = await trySelectCustomDropdown(fakePage, { x: 50, y: 25 }, "Beijing");
    expect(bodyFallbackFail.ok).toBe(false);
    if (!bodyFallbackFail.ok) expect(bodyFallbackFail.error).toMatch(/re-located|重新定位/);
    triggerRemoved = false;

    // C3) trigger 被替换为另一 id 的 .el-select -> 身份不符必须报 missing-owner
    mode = "swapped-owner";
    triggerRemoved = false;
    const swappedOwnerFail = await trySelectCustomDropdown(fakePage, { x: 50, y: 25 }, "Beijing");
    expect(swappedOwnerFail.ok).toBe(false);
    if (!swappedOwnerFail.ok) expect(swappedOwnerFail.error).toMatch(/re-located|重新定位/);
    triggerRemoved = false;

    // C4) 原控件与替换控件均无 id，但对象引用已变（同 tag/class/role 且含目标文本）-> 令牌不匹配必须报 missing-owner
    mode = "noid-swapped-owner";
    triggerRemoved = false;
    const noIdSwappedFail = await trySelectCustomDropdown(fakePage, { x: 50, y: 25 }, "Beijing");
    expect(noIdSwappedFail.ok).toBe(false);
    if (!noIdSwappedFail.ok) expect(noIdSwappedFail.error).toMatch(/re-located|重新定位/);
    triggerRemoved = false;

    // C5) 探测阶段 ownerBefore === null（即使点击后出现合法新控件）-> 必须直接在探测阶段中止且零选项点击
    mode = "probe-missing-owner";
    triggerRemoved = false;
    clickedPts.length = 0;
    const probeMissingOwnerFail = await trySelectCustomDropdown(fakePage, { x: 50, y: 25 }, "Beijing");
    expect(probeMissingOwnerFail.ok).toBe(false);
    if (!probeMissingOwnerFail.ok) expect(probeMissingOwnerFail.error).toMatch(/owner 缺失|trigger owner/);
    expect(clickedPts.some((p) => p.y >= 50)).toBe(false);
    triggerRemoved = false;

    // D) VERIFY_CUSTOM_SELECT_FN 抛错返回 null -> 必须 fail-closed 报错
    mode = "verify-throw";
    verifyThrows = false;
    const verifyThrowFail = await trySelectCustomDropdown(fakePage, { x: 50, y: 25 }, "Beijing");
    expect(verifyThrowFail.ok).toBe(false);
    if (!verifyThrowFail.ok) expect(verifyThrowFail.error).toMatch(/outcome unknown|结果未知/);
    verifyThrows = false;

    // E) 对照正例：同套 fakePage 正常选中 Beijing 成功
    mode = "ok-beijing";
    doc.elementFromPoint = (px: number, py: number) => {
      if (px >= 10 && px <= 90 && py >= 10 && py <= 40) return cityTrig;
      if (px >= 10 && px <= 90 && py >= 50 && py <= 74) return optBeijing;
      return null;
    };
    const customOk = await trySelectCustomDropdown(fakePage, { x: 50, y: 25 }, "Beijing");
    expect(customOk).toEqual({ ok: true, selectedText: "Beijing" });

    // 2) trusted text & toggle: 仅部分匹配 / activeElement === null / 焦点落入其他输入框 / toggle 免点路径仍校验 / 验证抛错 均必须失败
    const targetInput = makeEl({
      tagName: "INPUT",
      value: "",
      rect: { left: 20, top: 100, width: 120, height: 28 },
    });
    const otherInput = makeEl({
      tagName: "INPUT",
      value: "Alice",
      rect: { left: 20, top: 160, width: 120, height: 28 },
    });
    const toggleSwitch = makeEl({
      tagName: "BUTTON",
      rect: { left: 20, top: 200, width: 60, height: 24 },
      attrs: { role: "switch", "aria-checked": "false" },
    });
    doc.elementFromPoint = (px: number, py: number) => {
      if (px >= 20 && px <= 140 && py >= 100 && py <= 128) return targetInput;
      if (px >= 20 && px <= 80 && py >= 200 && py <= 224) return toggleSwitch;
      return null;
    };

    // 2a) 部分值 ("Ali" !== "Alice") 必须失败
    targetInput.value = "";
    fakePage.mouse.click = async () => { doc.activeElement = targetInput; };
    fakePage.keyboard.insertText = async () => { targetInput.value = "Ali"; };
    const partialRes = await runTrustedTextFill(fakePage, { x: 60, y: 114 }, "Alice", "text");
    expect(partialRes.ok).toBe(false);
    if (!partialRes.ok) expect(partialRes.error).toMatch(/match target|一致/);

    // 2b) document.activeElement === null 必须失败
    fakePage.mouse.click = async () => { doc.activeElement = null; };
    fakePage.keyboard.insertText = async (t: string) => { targetInput.value = t; };
    const nullActiveRes = await runTrustedTextFill(fakePage, { x: 60, y: 114 }, "Alice", "text");
    expect(nullActiveRes.ok).toBe(false);
    if (!nullActiveRes.ok) expect(nullActiveRes.error).toMatch(/focus|聚焦/);

    // 2c) activeElement 被抢到另一个恰好值为 "Alice" 的输入框 -> 目标身份不匹配必须失败
    targetInput.value = "";
    fakePage.mouse.click = async () => { doc.activeElement = otherInput; };
    fakePage.keyboard.insertText = async () => undefined;
    const wrongTargetRes = await runTrustedTextFill(fakePage, { x: 60, y: 114 }, "Alice", "text");
    expect(wrongTargetRes.ok).toBe(false);
    if (!wrongTargetRes.ok) expect(wrongTargetRes.error).toMatch(/focus|聚焦/);

    // 2d) VERIFY_POINT_CONTROL_FN 抛错（返回 null）必须失败
    fakePage.mouse.click = async () => { doc.activeElement = targetInput; };
    fakePage.keyboard.insertText = async (t: string) => { targetInput.value = t; };
    verifyThrows = true;
    const textVerifyThrowRes = await runTrustedTextFill(fakePage, { x: 60, y: 114 }, "Alice", "text");
    expect(textVerifyThrowRes.ok).toBe(false);
    if (!textVerifyThrowRes.ok) expect(textVerifyThrowRes.error).toMatch(/outcome unknown|结果未知/);
    const toggleVerifyThrowRes = await runTrustedTextFill(fakePage, { x: 60, y: 114 }, "true", "toggle", true, false);
    expect(toggleVerifyThrowRes.ok).toBe(false);
    if (!toggleVerifyThrowRes.ok) expect(toggleVerifyThrowRes.error).toMatch(/outcome unknown|结果未知/);
    verifyThrows = false;

    // 2e) toggle 当 currentChecked === wantChecked 时仍必须验证真实 DOM 状态，状态不符时不得假成功
    const staleToggleRes = await runTrustedTextFill(fakePage, { x: 40, y: 212 }, "true", "toggle", true, true);
    expect(staleToggleRes.ok).toBe(false);
    (toggleSwitch.setAttribute as (k: string, v: string) => void)("aria-checked", "true");
    const realToggleOkRes = await runTrustedTextFill(fakePage, { x: 40, y: 212 }, "true", "toggle", true, true);
    expect(realToggleOkRes).toEqual({ ok: true });

    // 2f) 精确值且目标和焦点一致 -> 成功
    const exactOkRes = await runTrustedTextFill(fakePage, { x: 60, y: 114 }, "Alice", "text");
    expect(exactOkRes).toEqual({ ok: true });
  });

  it("Major #7 (复核)：同源 hash 导航若任一侧 getFrameTree/loaderId 未知必须清缓存，仅两边已知且相等才保留 UID", async () => {
    const makeNavHost = (getLoaderMode: "fail-post" | "missing-post" | "fail-pre" | "same" | "changed") => {
      let currentUrl = "https://hash.example/docs";
      let calls = 0;
      const clearSnapshotCaches = vi.fn();
      const cdp = {
        send: vi.fn(async (method: string) => {
          if (method === "Page.getFrameTree") {
            calls++;
            const isPre = calls === 1;
            if (getLoaderMode === "fail-pre" && isPre) throw new Error("pre fail");
            if (getLoaderMode === "fail-post" && !isPre) throw new Error("post fail");
            if (getLoaderMode === "missing-post" && !isPre) return { frameTree: { frame: { id: "F1" } } };
            if (getLoaderMode === "changed") {
              return { frameTree: { frame: { id: "F1", loaderId: isPre ? "L-1" : "L-2" } } };
            }
            return { frameTree: { frame: { id: "F1", loaderId: "L-1" } } };
          }
          return {};
        }),
      } as unknown as CDPSession;
      const page = {
        url: () => currentUrl,
        goto: vi.fn(async (target: string) => {
          currentUrl = target;
        }),
        evaluate: vi.fn(async () => ({ readyState: "complete", href: currentUrl, ageMs: 100 })),
      } as unknown as Page;
      const host = {
        pageId: "p-hash",
        getCdp: async () => cdp,
        scopedRun: async <T>(fn: () => Promise<T>) => await fn(),
        withEnhancements: async <T>(_m: unknown, fn: () => Promise<T>) => await fn(),
        settleDomQuiet: async () => undefined,
        applyBuiltinBackgroundViewport: () => undefined,
        pinnedViewport: undefined,
        setPageViewport: async () => undefined,
        refreshPageInfo: async () => undefined,
        getPageTitle: () => "Docs",
        outcomeSuffix: () => "",
        clearSnapshotCaches,
      };
      return { host, page, clearSnapshotCaches };
    };

    for (const badMode of ["fail-post", "missing-post", "fail-pre", "changed"] as const) {
      const { host, page, clearSnapshotCaches } = makeNavHost(badMode);
      const res = await runNavOrReloadAction(host, page, {
        kind: "navigate",
        url: "https://hash.example/docs#sec2",
        ignoreCache: false,
        waitUntil: "domcontentloaded",
        timeoutMs: 5_000,
      });
      expect(res.isError).toBeUndefined();
      expect(clearSnapshotCaches, `mode=${badMode} should clear caches`).toHaveBeenCalledTimes(1);
    }

    const same = makeNavHost("same");
    const sameRes = await runNavOrReloadAction(same.host, same.page, {
      kind: "navigate",
      url: "https://hash.example/docs#sec2",
      ignoreCache: false,
      waitUntil: "domcontentloaded",
      timeoutMs: 5_000,
    });
    expect(sameRes.isError).toBeUndefined();
    expect(same.clearSnapshotCaches).not.toHaveBeenCalled();
  });
});
