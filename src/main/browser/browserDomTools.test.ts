/**
 * @vitest-environment node
 */
import { JSDOM } from "jsdom";
import type { CDPSession, Page } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildBrowserSnapshot,
  fillBrowserSelector,
  maybeAppendBrowserSnapshot,
  parseUidKey,
  rectBrowserByUid,
  resolveUidObjectId,
  SnapshotTargetStaleError,
  type BrowserDomHost,
} from "./browserDomTools";
import { createTestPageSession } from "./pageSessionTestHelpers";
import type { SnapNode } from "./snapshot";
import { enrichLiveFormStates, verifyResolvedNodeFingerprint } from "./snapshotStateEnrich";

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
    const page = {
      url: () => "https://a.example/",
      evaluate: async () => ({ w: 800, h: 600 }),
    } as unknown as Page;
    const { session: ref } = createTestPageSession(page);

    const snap1 = await buildBrowserSnapshot(host, ref, page, { boxes: true });
    expect(cdpMethods).not.toContain("DOM.getDocument");
    expect(cdpMethods.filter((m) => m === "DOM.describeNode")).toHaveLength(1);
    expect(snap1).not.toContain("pw-leak");
    expect(snap1).toContain('[box=10,20,100,40]');
    expect(ref.lastSnapshotBoxes?.size).toBeGreaterThan(0);

    // boxes: true 不是默认全量形态，紧随的 includeSnapshot:"diff" 不得将其作为 diff 基线
    const fullAfterBoxes = await maybeAppendBrowserSnapshot(
      (r, p, a) => buildBrowserSnapshot(host, r, p, a),
      ref,
      page,
      "ok",
      { includeSnapshot: "diff" },
    );
    expect(fullAfterBoxes).not.toContain("[diff]");

    // 建立默认全量快照基线后，再次变更并请求 diff 应正常输出增量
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

  it("Windows 反馈 #4：大型 650 复选项弹窗 snapshot 支持 offset 分页与可调 maxChars，且 ref.lastSnapshotFullText 保留完整搜索索引", async () => {
    const checkboxes = Array.from({ length: 650 }, (_, i) => ({
      nodeId: String(i + 2),
      role: { value: "checkbox" },
      name: { value: `参会人-${String(i).padStart(3, "0")}-${"x".repeat(45)}` },
      backendDOMNodeId: 100 + i,
    }));
    const fakeCdp = {
      send: async (method: string) => {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "F1", loaderId: "L1" }, childFrames: [] } };
        }
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              {
                nodeId: "1",
                role: { value: "RootWebArea" },
                name: { value: "新增日程" },
                childIds: checkboxes.map((c) => c.nodeId),
                backendDOMNodeId: 1,
              },
              ...checkboxes,
            ],
          };
        }
        return {};
      },
    };
    const host: BrowserDomHost = {
      getPageCdp: async () => fakeCdp as never,
      refreshPageInfo: async (r, p) => {
        r.pageUrl = p.url();
        r.pageTitle = "新增日程";
      },
    };
    const page = { url: () => "https://cal.example/new" } as unknown as Page;
    const { session: ref } = createTestPageSession(page);

    // 1) 默认 40KB 预算截断：输出带 # lines: 0-N/651 (nextOffset=N)，且 lastSnapshotFullText 包含第 649 项
    const defaultSnap = await buildBrowserSnapshot(host, ref, page, {});
    expect(defaultSnap).toContain("# lines: 0-");
    expect(defaultSnap).toContain("nextOffset=");
    expect(defaultSnap).not.toContain("参会人-649");
    expect(ref.lastSnapshotFullText).toContain("参会人-649");

    // 2) 使用 nextOffset 分页续读可拿到剩余复选项
    const nextMatch = /nextOffset=(\d+)/.exec(defaultSnap);
    expect(nextMatch).not.toBeNull();
    const page2 = await buildBrowserSnapshot(host, ref, page, { offset: Number(nextMatch![1]) });
    expect(page2).toContain(`# lines: ${nextMatch![1]}-651/651`);
    expect(page2).toContain("参会人-649");

    // 3) 调大 maxChars（上限 120000）可一次拿全 651 行
    const fullSnap = await buildBrowserSnapshot(host, ref, page, { maxChars: 100_000 });
    expect(fullSnap).not.toContain("nextOffset=");
    expect(fullSnap).toContain("参会人-000");
    expect(fullSnap).toContain("参会人-649");
  });
});

describe("snapshotStateEnrich & resolveUidObjectId fail-closed (Major #1 / Minor #1 / Minor #3)", () => {
  it("Major #1 + Minor #1：空指纹、错误 kind、缺少 role/tagName/inputType、strict role 前缀换名一律判 stale；缺少 FrameTree loaderId 一律抛 SNAPSHOT_STALE", async () => {
    const mockFpCdp = (val: unknown) =>
      ({
        send: vi.fn(async () => ({ result: { value: val } })),
      }) as unknown as CDPSession;

    // 1) 空结果 / 错误 kind / disconnected / 缺 tagName / 缺 role / 缺 inputType 全部 fail-closed
    expect(await verifyResolvedNodeFingerprint(mockFpCdp(undefined), "o1", { role: "button", name: "Save" })).toMatchObject({ ok: false });
    expect(await verifyResolvedNodeFingerprint(mockFpCdp(null), "o1", { role: "button", name: "Save" })).toMatchObject({ ok: false });
    expect(await verifyResolvedNodeFingerprint(mockFpCdp({ kind: "wrong-kind", connected: true, tagName: "button", role: "button", name: "Save" }), "o1", { role: "button", name: "Save" })).toMatchObject({ ok: false });
    expect(await verifyResolvedNodeFingerprint(mockFpCdp({ kind: "cs-uid-fp", connected: true, role: "button", name: "Save" }), "o1", { role: "button", tagName: "button", name: "Save" })).toMatchObject({ ok: false });
    expect(await verifyResolvedNodeFingerprint(mockFpCdp({ kind: "cs-uid-fp", connected: true, tagName: "div", role: "", name: "Save" }), "o1", { role: "button", name: "Save" })).toMatchObject({ ok: false });
    expect(await verifyResolvedNodeFingerprint(mockFpCdp({ kind: "cs-uid-fp", connected: true, tagName: "input", role: "textbox", name: "Email" }), "o1", { role: "textbox", tagName: "input", inputType: "email", name: "Email" })).toMatchObject({ ok: false });

    // 2) Minor #1：严格名称角色禁止双向前缀放行（Save -> Save draft / Delete -> Delete all 均拒）
    expect(
      await verifyResolvedNodeFingerprint(
        mockFpCdp({ kind: "cs-uid-fp", connected: true, tagName: "button", role: "button", name: "Save draft" }),
        "o1",
        { role: "button", tagName: "button", name: "Save" },
      ),
    ).toMatchObject({ ok: false });
    expect(
      await verifyResolvedNodeFingerprint(
        mockFpCdp({ kind: "cs-uid-fp", connected: true, tagName: "button", role: "button", name: "Delete all" }),
        "o1",
        { role: "button", tagName: "button", name: "Delete" },
      ),
    ).toMatchObject({ ok: false });
    expect(
      await verifyResolvedNodeFingerprint(
        mockFpCdp({ kind: "cs-uid-fp", connected: true, tagName: "button", role: "button", name: "  Save  " }),
        "o1",
        { role: "button", tagName: "button", name: "Save" },
      ),
    ).toEqual({ ok: true });

    // 3) FrameTree 缺少 loaderId 时，resolveUidObjectId 必须抛 SNAPSHOT_STALE 且不调用 DOM.resolveNode
    const { session: ref } = createTestPageSession();
    const uid = ref.uidRegistry.getOrAssign("L1_99");
    let resolveCalled = false;
    const brokenTreeCdp = {
      send: vi.fn(async (method: string) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1" } } };
        if (method === "DOM.resolveNode") resolveCalled = true;
        return {};
      }),
    } as unknown as CDPSession;
    await expect(resolveUidObjectId(ref, brokenTreeCdp, uid)).rejects.toBeInstanceOf(SnapshotTargetStaleError);
    expect(resolveCalled).toBe(false);
  });

  it("Minor #3：enrichLiveFormStates 超时后禁止迟到 CDP 回调发起 callFunctionOn 或修改节点值，且仍释放 objectId", async () => {
    const { session: ref } = createTestPageSession();
    const key1 = "L1_10";
    const key2 = "L1_11";
    ref.uidRegistry.getOrAssign(key1);
    ref.uidRegistry.getOrAssign(key2);
    const node1: SnapNode = { key: key1, role: "textbox", name: "A", attrs: {}, children: [] };
    const node2: SnapNode = { key: key2, role: "checkbox", name: "B", attrs: {}, children: [] };

    let callFnCalls = 0;
    const released: string[] = [];
    let releaseResolveNode!: () => void;
    let releaseCallFn!: () => void;
    const cdp = {
      send: vi.fn((method: string, params?: Record<string, unknown>) => {
        if (method === "DOM.resolveNode") {
          const bid = (params as { backendNodeId?: number })?.backendNodeId;
          if (bid === 10) {
            return new Promise((resolve) => {
              releaseResolveNode = () => resolve({ object: { objectId: "late-obj-10" } });
            });
          }
          return Promise.resolve({ object: { objectId: "late-obj-11" } });
        }
        if (method === "Runtime.callFunctionOn") {
          callFnCalls++;
          return new Promise((resolve) => {
            releaseCallFn = () => resolve({ result: { value: { kind: "cs-live-form", checked: true } } });
          });
        }
        if (method === "Runtime.releaseObject") {
          released.push(String(params?.objectId));
          return Promise.resolve({});
        }
        return Promise.resolve({});
      }),
    } as unknown as CDPSession;

    await enrichLiveFormStates(cdp, ref, [node1, node2], true, 25);
    expect(node1.value).toBeUndefined();
    expect(node2.attrs.checked).toBeUndefined();
    expect(callFnCalls).toBe(1);

    // 模拟挂起 CDP 在超时之后才返回：不得触发新的 callFunctionOn，不得回写 node，但必须释放 objectId
    releaseResolveNode();
    releaseCallFn();
    await new Promise((r) => setTimeout(r, 20));
    expect(callFnCalls).toBe(1);
    expect(node1.value).toBeUndefined();
    expect(node2.attrs.checked).toBeUndefined();
    expect(released).toContain("late-obj-10");
    expect(released).toContain("late-obj-11");
  });

  it("rectBrowserByUid 向上抛出 SnapshotTargetStaleError 而不再静默吞成 undefined", async () => {
    const page = { url: () => "https://a.example/" } as unknown as Page;
    const { session: ref } = createTestPageSession(page, { pageUrl: "https://a.example/", pageTitle: "A" });
    const uid = ref.uidRegistry.getOrAssign("L-old_77");
    const cdp = {
      send: vi.fn(async (method: string) => {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "F1", loaderId: "L-new" }, childFrames: [] } };
        }
        return {};
      }),
    } as unknown as CDPSession;

    await expect(
      rectBrowserByUid({ getPageCdp: async () => cdp }, ref, page, uid),
    ).rejects.toThrow(SnapshotTargetStaleError);
  });

  it("P2-4 / PR-13：formatFrameTreeSummaryHeader 汇总子帧提示，formatSnapshotTargetErrorJson 含统一字段", async () => {
    const { formatFrameTreeSummaryHeader, formatSnapshotTargetErrorJson } = await import("./snapshotSelector");
    const noChild = formatFrameTreeSummaryHeader(
      { frame: { id: "F1", loaderId: "L1", url: "https://a.example/" }, childFrames: [] } as Parameters<typeof formatFrameTreeSummaryHeader>[0],
      "https://a.example/",
      (u) => u,
    );
    expect(noChild).toBe("");

    const withChild = formatFrameTreeSummaryHeader(
      {
        frame: { id: "F1", loaderId: "L1", url: "https://a.example/" },
        childFrames: [
          { frame: { id: "F2", loaderId: "L2", name: "pay", url: "https://b.example/frame?token=secret" } },
          { frame: { id: "F3", loaderId: "L3", name: "sbx", url: "data:text/html,hi" } },
        ],
      },
      "https://a.example/",
      (u) => u.split("?")[0] ?? u,
      { frameOrigins: new Map([["F1", "https://a.example"], ["F2", "https://b.example"], ["F3", "null"]]), mainFrameId: "F1" },
    );
    expect(withChild).toContain("# frames: 2");
    expect(withChild).toContain('iframe[name="pay"]');
    expect(withChild).toContain('iframe[name="sbx"] (data:text/html,hi, cross-origin)');
    expect(withChild).toContain("cross-origin");
    expect(withChild).not.toContain("secret");

    expect(
      JSON.parse(formatSnapshotTargetErrorJson({ requestedUid: 2, pageId: "p1", url: "https://a.example/", message: "stale" })),
    ).toMatchObject({ ok: false, errorCode: "SNAPSHOT_STALE", category: "stale", recoverable: true, retryable: true, stale: true });
    expect(
      JSON.parse(
        formatSnapshotTargetErrorJson({ requestedUid: 0, requestedSelector: "#x", pageId: "p1", url: "https://a.example/", message: "missing" }),
      ),
    ).toMatchObject({ ok: false, errorCode: "SELECTOR_NOT_FOUND", category: "arg", recoverable: true, retryable: false });
  });
});
