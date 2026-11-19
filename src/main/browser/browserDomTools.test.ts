/**
 * @vitest-environment node
 */
import { JSDOM } from "jsdom";
import type { Page } from "playwright-core";
import { afterEach, describe, expect, it } from "vitest";

import {
  buildBrowserSnapshot,
  fillBrowserSelector,
  maybeAppendBrowserSnapshot,
  parseUidKey,
  type BrowserDomHost,
} from "./browserDomTools";
import type { PageRef } from "./pageRef";
import { UidRegistry } from "./snapshot";

const STUBBED_GLOBALS = ["HTMLInputElement", "HTMLTextAreaElement", "InputEvent", "Event"] as const;
const savedGlobals = new Map<string, PropertyDescriptor | undefined>();

afterEach(() => {
  for (const key of STUBBED_GLOBALS) {
    if (!savedGlobals.has(key)) continue;
    const prev = savedGlobals.get(key);
    savedGlobals.delete(key);
    if (prev) Object.defineProperty(globalThis, key, prev);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

describe("fillBrowserSelector React 受控与 ARIA 开关兼容", () => {
  it("调用 HTMLInputElement.prototype 原生 setter 并派发输入事件", async () => {
    const dom = new JSDOM('<!doctype html><html><body><input id="name" value="" /></body></html>');
    const win = dom.window;
    const el = win.document.querySelector("#name") as unknown as {
      value: string;
      addEventListener: (ev: string, cb: () => void) => void;
    };
    const events: string[] = [];
    el.addEventListener("input", () => events.push("input"));
    el.addEventListener("change", () => events.push("change"));

    // 模拟 React 重写实例 value setter 的场景：直接赋值会被 React valueTracker 吞掉，原型 setter 才放行
    let nativeSetterCalled = false;
    const nativeDesc = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!;
    Object.defineProperty(win.HTMLInputElement.prototype, "value", {
      configurable: true,
      get: nativeDesc.get,
      set(val: string) {
        nativeSetterCalled = true;
        nativeDesc.set!.call(this, val);
      },
    });
    Object.defineProperty(el, "value", {
      configurable: true,
      get() {
        return nativeDesc.get!.call(this);
      },
      set(_val: string) {
        // React 实例拦截器空吞直接赋值
      },
    });

    // 在当前 Node/JSDOM 全局暴露原型以便 fn 内部访问 HTMLInputElement
    for (const key of STUBBED_GLOBALS) {
      savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, {
        configurable: true,
        writable: true,
        value: (win as unknown as Record<string, unknown>)[key],
      });
    }

    const fakePage = {
      $eval: async (sel: string, fn: (rawEl: unknown, v: string) => unknown, v: string) => {
        const target = win.document.querySelector(sel)!;
        return fn(target, v);
      },
    } as unknown as Page;

    const err = await fillBrowserSelector(fakePage, "#name", "alice");
    expect(err).toBeUndefined();
    expect(nativeSetterCalled).toBe(true);
    expect(el.value).toBe("alice");
    expect(events).toEqual(["input", "change"]);
  });

  it("支持 role=switch / checkbox 自定义 ARIA 控件按布尔意图点击切换", async () => {
    const dom = new JSDOM(
      '<!doctype html><html><body><button id="sw" role="switch" aria-checked="false">开关</button></body></html>',
    );
    const win = dom.window;
    for (const key of STUBBED_GLOBALS) {
      savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, {
        configurable: true,
        writable: true,
        value: (win as unknown as Record<string, unknown>)[key],
      });
    }
    const btn = win.document.querySelector("#sw") as unknown as {
      addEventListener: (ev: string, cb: () => void) => void;
      getAttribute: (name: string) => string | null;
      setAttribute: (name: string, val: string) => void;
    };
    let clicks = 0;
    btn.addEventListener("click", () => {
      clicks++;
      btn.setAttribute("aria-checked", btn.getAttribute("aria-checked") === "true" ? "false" : "true");
    });
    const fakePage = {
      $eval: async (sel: string, fn: (rawEl: unknown, v: string) => unknown, v: string) =>
        fn(win.document.querySelector(sel)!, v),
    } as unknown as Page;

    expect(await fillBrowserSelector(fakePage, "#sw", "true")).toBeUndefined();
    expect(clicks).toBe(1);
    expect(btn.getAttribute("aria-checked")).toBe("true");

    // 已经是 true 再填 true 不重复点击
    expect(await fillBrowserSelector(fakePage, "#sw", "checked")).toBeUndefined();
    expect(clicks).toBe(1);

    // 填 false 切换回 false
    expect(await fillBrowserSelector(fakePage, "#sw", "false")).toBeUndefined();
    expect(clicks).toBe(2);
    expect(btn.getAttribute("aria-checked")).toBe("false");
  });
});

describe("Snapshot v2 & includeSnapshot='diff'", () => {
  it("parseUidKey 支持主帧与跨帧 @ 前缀键", () => {
    expect(parseUidKey("L1_42")).toEqual({ loaderId: "L1", backendNodeId: 42 });
    expect(parseUidKey("F2@L2_99")).toEqual({ frameId: "F2", loaderId: "L2", backendNodeId: 99 });
  });

  it("单帧快照跳过 DOM.getDocument，按需对 textbox 调用 DOM.describeNode，并支持 boxes + diff", async () => {
    const cdpMethods: string[] = [];
    let btnLabel = "Save";
    const fakeCdp = {
      send: async (method: string, params?: Record<string, unknown>) => {
        cdpMethods.push(method);
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "F1", loaderId: "L1" } } };
        }
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "App" }, childIds: ["2", "3"], backendDOMNodeId: 10 },
              { nodeId: "2", role: { value: "textbox" }, name: { value: "Secret" }, value: { value: "pw-leak" }, backendDOMNodeId: 11 },
              { nodeId: "3", role: { value: "button" }, name: { value: btnLabel }, childIds: ["4"], backendDOMNodeId: 12 },
              { nodeId: "4", role: { value: "StaticText" }, name: { value: btnLabel }, backendDOMNodeId: 13 },
            ],
          };
        }
        if (method === "DOM.describeNode") {
          return { node: { nodeName: "INPUT", attributes: ["type", "password"] } };
        }
        if (method === "DOM.getBoxModel") {
          const bid = params?.backendNodeId;
          if (bid === 12) return { model: { content: [10, 20, 110, 20, 110, 60, 10, 60] } };
          return { model: { content: [0, 0, 200, 0, 200, 40, 0, 40] } };
        }
        return {};
      },
    };
    const host: BrowserDomHost = {
      getPageCdp: async () => fakeCdp as never,
      refreshPageInfo: async (ref, p) => {
        ref.pageUrl = p.url();
        ref.pageTitle = "App";
      },
    };
    const ref: PageRef = {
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
    };
    const page = {
      url: () => "https://a.example/",
      evaluate: async () => ({ w: 800, h: 600 }),
    } as unknown as Page;

    const snap1 = await buildBrowserSnapshot(host, ref, page, { boxes: true });
    expect(cdpMethods).not.toContain("DOM.getDocument");
    expect(cdpMethods.filter((m) => m === "DOM.describeNode")).toHaveLength(1);
    expect(snap1).not.toContain("pw-leak");
    expect(snap1).toContain('[box=10,20,100,40]');
    expect(ref.lastSnapshotBoxes?.size).toBeGreaterThan(0);

    btnLabel = "Saved!";
    const appended = await maybeAppendBrowserSnapshot(
      (r, p, a) => buildBrowserSnapshot(host, r, p, a),
      ref,
      page,
      "ok",
      { includeSnapshot: "diff" },
    );
    expect(appended).toContain("[diff]");
    expect(appended).toContain("Saved!");
  });
});
