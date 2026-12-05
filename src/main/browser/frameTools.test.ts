import { describe, expect, it, vi } from "vitest";
import type { CDPSession, Frame, Page } from "playwright-core";

import { FakePage, fakeCdpSession } from "./__fixtures__/fakePage";
import { clickBrowserUid, rectBrowserByUid } from "./browserDomTools";
import {
  clickInFrames,
  evaluateWithArgs,
  extractContentInFrames,
  fillInFrames,
  hoverInFrames,
  resolveSelectorPointInFrames,
  splitFrameSelector,
  waitForSelectorInFrames,
  withNavEnhancements,
} from "./frameTools";
import type { PageRef } from "./pageRef";
import { UidRegistry } from "./snapshot";

function makeRef(page: Page): PageRef {
  return {
    page,
    creating: undefined,
    pageUrl: page.url(),
    pageTitle: "Test",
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
  };
}

describe("frameTools — iframe 穿透 / evaluate_script args / 导航增强（Deliverable 6）", () => {
  it("splitFrameSelector 仅拆分引号和属性方括号外的 >> / >>> 链", () => {
    expect(splitFrameSelector("button.plain")).toEqual(["button.plain"]);
    expect(splitFrameSelector('iframe[data-title="a >> b"] >> .submit')).toEqual([
      'iframe[data-title="a >> b"]',
      ".submit",
    ]);
    expect(splitFrameSelector("iframe#outer >>> iframe.inner >> input")).toEqual([
      "iframe#outer",
      "iframe.inner",
      "input",
    ]);
    expect(() => splitFrameSelector("iframe#a >> ")).toThrow("缺少目标叶子");
  });

  it("显式 >> 链与多帧自动兜底正确路由 click / fill / hover / extract_content / wait_for / click_at", async () => {
    const page = new FakePage("host", { url: "https://shop.example/" });
    const childClick = vi.fn(async () => {});
    const childHover = vi.fn(async () => {});
    const childEval = vi.fn(async (fnOrExpr: unknown) => {
      const expr = String(fnOrExpr);
      if (expr.includes("#inside-anchor") || expr.includes("\".inside-btn\"") && expr.includes("ox, oy")) {
        return { localX: 15, localY: 25, relX: 5, relY: 5, width: 20, height: 10, matched: 1 };
      }
      if (expr.includes("\".receipt\"") && expr.includes("cloneNode")) {
        return "frame receipt text";
      }
      return expr.includes("\".inside-btn\"");
    });
    const childWait = vi.fn(async () => null);
    const childEval$ = vi.fn(async (_sel: string, _fn: unknown, _val: string) => ({ ok: true }));

    const childFrame = {
      name: () => "pay-frame",
      url: () => "https://pay.example/form",
      parentFrame: () => page.mainFrame(),
      childFrames: () => [],
      $: vi.fn(async (sel: string) =>
        sel === "#inside-anchor"
          ? {
              boundingBox: async () => ({ x: 100, y: 200, width: 20, height: 10 }),
              dispose: async () => {},
            }
          : null,
      ),
      click: childClick,
      dblclick: vi.fn(async () => {}),
      hover: childHover,
      $eval: childEval$,
      evaluate: childEval,
      waitForSelector: childWait,
      setInputFiles: vi.fn(async () => {}),
    } as unknown as Frame;

    // 主 frame 的 $ 对 'iframe#pay' 返回 contentFrame() === childFrame，evaluate 找不到 '.inside-btn'
    const mainFrame = page.mainFrame() as unknown as Record<string, unknown>;
    mainFrame.$ = vi.fn(async (sel: string) =>
      sel === "iframe#pay"
        ? { contentFrame: async () => childFrame, dispose: async () => {} }
        : null,
    );
    mainFrame.evaluate = vi.fn(async () => false);
    page.addChildFrame(childFrame);

    // 1. 显式链式语法 >>
    await clickInFrames(page as unknown as Page, "iframe#pay >> .inside-btn", { timeout: 5_000 });
    expect(childClick).toHaveBeenCalledWith(".inside-btn", { timeout: 5_000, force: undefined });

    // 2. 自动子帧兜底：未写 >> 也自动穿入包含 '.inside-btn' 的子 iframe
    await hoverInFrames(page as unknown as Page, ".inside-btn", { force: true, timeout: 3_000 });
    expect(childHover).toHaveBeenCalledWith(".inside-btn", { force: true, timeout: 3_000 });

    const fillErr = await fillInFrames(page as unknown as Page, ".inside-btn", "secret");
    expect(fillErr).toBeUndefined();
    expect(childEval$).toHaveBeenCalledTimes(1);

    const extracted = await extractContentInFrames(page as unknown as Page, "iframe#pay >> .receipt");
    expect(extracted).toBe("frame receipt text");

    // 3. click_at({ selector }) 子 iframe 偏移（boundingBox().x=100 + relX=5）
    const pt = await resolveSelectorPointInFrames(page as unknown as Page, "iframe#pay >> #inside-anchor");
    expect(pt).toEqual({ x: 105, y: 205, width: 20, height: 10 });

    // 4. wait_for 穿入 childFrame
    const waited = await waitForSelectorInFrames(
      page as unknown as Page,
      "iframe#pay >> .inside-btn",
      "visible",
      1_000,
      () => {},
    );
    expect(waited).toEqual({ ok: true });
    expect(childWait).toHaveBeenCalledWith(".inside-btn", expect.objectContaining({ state: "visible" }));
  });

  it("clickBrowserUid / rectBrowserByUid 包含同源 frameElement 偏移累加代码", async () => {
    const page = new FakePage("uidframe");
    const ref = makeRef(page as unknown as Page);
    ref.uidRegistry.getOrAssign("L1_42");
    const cdp = fakeCdpSession(page);
    const fnDecls: string[] = [];
    cdp.send = (async (method: string, params?: Record<string, unknown>) => {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1", loaderId: "L1" } } };
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-42" } };
      if (method === "Runtime.callFunctionOn") {
        fnDecls.push(String(params?.functionDeclaration ?? ""));
        return { result: { value: { ok: true, mode: "mouse", x: 250, y: 360, width: 20, height: 10 } } };
      }
      return {};
    }) as never;

    const rect = await rectBrowserByUid(
      { getPageCdp: async () => cdp as unknown as CDPSession },
      ref,
      page as unknown as Page,
      1,
    );
    expect(rect).toEqual({ x: 250, y: 360, width: 20, height: 10 });
    const clickErr = await clickBrowserUid(
      { getPageCdp: async () => cdp as unknown as CDPSession },
      ref,
      page as unknown as Page,
      1,
    );
    expect(clickErr).toBeUndefined();
    expect(fnDecls.every((src) => src.includes("frameElement") && src.includes("scrollAndFrameOffset"))).toBe(true);

    // 直接执行注入的 rect JS 函数，验证同源嵌套 iframe 的 border+padding+rect 累加精确度
    const evalRectFn = (0, eval)(`(${fnDecls[0]})`) as (this: unknown) => { x: number; y: number; width: number; height: number; needsCdp: boolean };
    const scrolled: string[] = [];
    const frameEl = {
      scrollIntoView: () => {
        scrolled.push("iframe");
      },
      getBoundingClientRect: () => ({ left: 200, top: 300 }),
    };
    const topWin = {
      getComputedStyle: () => ({
        borderLeftWidth: "2px",
        paddingLeft: "8px",
        borderTopWidth: "1px",
        paddingTop: "4px",
      }),
    } as Record<string, unknown>;
    topWin.parent = topWin;
    const childWin = { parent: topWin, frameElement: frameEl };
    const el = {
      ownerDocument: { defaultView: childWin },
      scrollIntoView: () => {
        scrolled.push("el");
      },
      getBoundingClientRect: () => ({ x: 10, y: 20, width: 30, height: 12 }),
    };
    const computed = evalRectFn.call(el);
    expect(scrolled).toEqual(["iframe", "el"]);
    expect(computed).toEqual({ x: 220, y: 325, width: 30, height: 12, needsCdp: false });
  });

  it("evaluateWithArgs 仅把 { uid } 解析为 Element 句柄传入 callFunctionOn 并总在 finally 释放 objectId", async () => {
    const page = new FakePage("evalargs");
    const ref = makeRef(page as unknown as Page);
    ref.uidRegistry.getOrAssign("L1_77");
    const cdp = fakeCdpSession(page);
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    cdp.send = (async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1", loaderId: "L1" } } };
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-77" } };
      if (method === "Runtime.callFunctionOn") return { result: { value: "el-prefix:hello" } };
      return {};
    }) as never;

    const val = await evaluateWithArgs(
      async () => cdp as unknown as CDPSession,
      ref,
      page as unknown as Page,
      "(el, num, flag) => `${el.textContent}:${num}:${flag}`",
      [{ uid: 1 }, 42, true],
      5_000,
      "timeout",
    );
    expect(val).toBe("el-prefix:hello");
    const resolveCall = calls.find((c) => c.method === "DOM.resolveNode");
    expect(resolveCall?.params).toEqual({ backendNodeId: 77 });
    const callFn = calls.find((c) => c.method === "Runtime.callFunctionOn");
    expect(callFn?.params?.arguments).toEqual([
      { objectId: "obj-77" },
      { value: 42 },
      { value: true },
    ]);
    expect(calls.some((c) => c.method === "Runtime.releaseObject" && c.params?.objectId === "obj-77")).toBe(true);

    // 异常场景：Runtime.callFunctionOn 报错时仍释放 objectId
    const cdpFail = fakeCdpSession(page);
    const released: string[] = [];
    cdpFail.send = (async (method: string, params?: Record<string, unknown>) => {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1", loaderId: "L1" } } };
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-77" } };
      if (method === "Runtime.callFunctionOn") return { exceptionDetails: { text: "Boom" } };
      if (method === "Runtime.releaseObject") released.push(String(params?.objectId));
      return {};
    }) as never;

    await expect(
      evaluateWithArgs(
        async () => cdpFail as unknown as CDPSession,
        ref,
        page as unknown as Page,
        "(el) => el.x()",
        [{ uid: 1 }],
        5_000,
        "timeout",
      ),
    ).rejects.toThrow("Boom");
    expect(released).toEqual(["obj-77"]);
  });

  it("withNavEnhancements 在成功与失败场景都严格还原 cacheDisabled 与 initScript", async () => {
    const page = new FakePage("nav");
    const ref = makeRef(page as unknown as Page);
    const cdp = fakeCdpSession(page);
    const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
    cdp.send = (async (method: string, params?: Record<string, unknown>) => {
      sent.push({ method, params });
      if (method === "Page.addScriptToEvaluateOnNewDocument") return { identifier: "scr-99" };
      return {};
    }) as never;

    await expect(
      withNavEnhancements(
        async () => cdp as unknown as CDPSession,
        ref,
        page as unknown as Page,
        { ignoreCache: true, initScript: "window.__patched = 1;" },
        async () => {
          throw new Error("nav failed");
        },
      ),
    ).rejects.toThrow("nav failed");

    expect(sent.map((c) => [c.method, c.params])).toEqual([
      ["Network.enable", undefined],
      ["Network.setCacheDisabled", { cacheDisabled: true }],
      ["Page.enable", undefined],
      ["Page.addScriptToEvaluateOnNewDocument", { source: "window.__patched = 1;" }],
      ["Page.removeScriptToEvaluateOnNewDocument", { identifier: "scr-99" }],
      ["Network.setCacheDisabled", { cacheDisabled: false }],
    ]);
  });

  it("Review 回归：多帧 waitForSelectorInFrames 对尚未挂载的 Playwright 选择器不误判 invalidCss，evaluateWithArgs 安全序列化函数/undefined", async () => {
    const mainPage = new FakePage("wait-main", {
      evaluate: () => ({ syntaxError: true }),
    });
    (mainPage as unknown as { $: (sel: string) => Promise<unknown> }).$ = vi.fn(async () => null);
    let childTicks = 0;
    const dispose = vi.fn(async () => undefined);
    const childFrame = {
      url: () => "https://child.example/panel",
      evaluate: vi.fn(async () => ({ syntaxError: true })),
      $: vi.fn(async () => {
        childTicks++;
        return childTicks >= 2 ? { dispose } : null;
      }),
      waitForSelector: vi.fn(async () => ({ dispose })),
    } as unknown as Frame;
    mainPage.frames = () => [mainPage as unknown as Frame, childFrame];
    const ref = makeRef(mainPage as unknown as Page);
    const matched = await waitForSelectorInFrames(
      mainPage as unknown as Page,
      "text=Submit",
      "attached",
      1_500,
      () => undefined,
    );
    expect(matched).toEqual({ ok: true });
    expect(childTicks).toBeGreaterThanOrEqual(2);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect((childFrame.waitForSelector as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);

    // serializePageFnArgs 复用：传不可 JSON 化函数值不抛 TypeError，安全落回 undefined
    const argCdp = fakeCdpSession(mainPage);
    let expr = "";
    argCdp.send = (async (method: string, params?: Record<string, unknown>) => {
      if (method === "Runtime.evaluate") {
        expr = String(params?.expression ?? "");
        return { result: { value: "ok" } };
      }
      return {};
    }) as never;
    const evalOut = await evaluateWithArgs(
      async () => argCdp as unknown as CDPSession,
      ref,
      mainPage as unknown as Page,
      "(a, b) => [typeof a, typeof b]",
      [() => 1, undefined],
      2_000,
      "timeout",
    );
    expect(evalOut).toBe("ok");
    expect(expr).toContain("(undefined,undefined)");
  });
});
