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
  probeFrameForSelector,
  resolveSelectorPointInFrames,
  splitFrameSelector,
  waitForSelectorInFrames,
  withNavEnhancements,
} from "./frameTools";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import { createTestPageSession } from "./pageSessionTestHelpers";

function makeRef(page: Page): PageRuntimeSession {
  return createTestPageSession(page, { pageUrl: page.url(), pageTitle: "Test" }).session;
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

    // 纯空格 selector 在多帧页面下必须按空 selector（document.body）处理，不得走多帧探针或传空格进 querySelector
    childEval.mockClear();
    let seenWsExpr = "";
    const wsPage = new FakePage("ws-host", {
      url: "https://shop.example/",
      evaluate: (fn) => {
        seenWsExpr = String(fn);
        return seenWsExpr.trimEnd().endsWith('("")') ? "body text" : null;
      },
    });
    wsPage.addChildFrame(childFrame);
    const wsExtracted = await extractContentInFrames(wsPage as unknown as Page, "   ");
    expect(wsExtracted).toBe("body text");
    expect(seenWsExpr).not.toContain('"   "');
    expect(childEval).not.toHaveBeenCalled();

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

  it("SCR-02/契约766：Runtime.evaluate 轻量桩回退仍内联编译，绝不在页面内动态 eval", async () => {
    // 变异点：恢复 async (fnSrc, fnArgs) => (0, eval)(...) 兼容分支 → seen 含 eval(，本用例红。
    let seen = "";
    const page = new FakePage("no-page-eval-fallback", {
      evaluate: async (source: unknown) => {
        seen = String(source);
        return (0, eval)(seen);
      },
    });
    const ref = makeRef(page as unknown as Page);
    const cdp = fakeCdpSession(page);
    cdp.send = (async () => ({})) as never;
    const value = await evaluateWithArgs(
      async () => cdp as unknown as CDPSession,
      ref,
      page as unknown as Page,
      "(a, b) => a + b",
      [19, 23],
      2_000,
      "timeout",
    );
    expect(value).toBe(42);
    expect(seen).not.toContain("eval(");
    expect(seen).toContain("const __fn");
  });

  it("Round-2 K-P2-6：findMatchingFrame 对挂起子帧的单飞去重防止 2s 超时后叠压 frame.evaluate，落定后正常恢复探测", async () => {
    vi.useFakeTimers();
    try {
      const mainPage = new FakePage("dedup-main", {
        evaluate: () => ({ hit: false }),
      });
      let resolveFirst!: (val: { hit: boolean }) => void;
      let calls = 0;
      const childEval = vi.fn(() => {
        calls++;
        if (calls === 1) {
          return new Promise<{ hit: boolean }>((r) => {
            resolveFirst = r;
          });
        }
        return Promise.resolve({ hit: true });
      });
      const childFrame = {
        url: () => "https://wedged.example/child",
        evaluate: childEval,
      } as unknown as Frame;
      mainPage.frames = () => [mainPage as unknown as Frame, childFrame];

      // 第一次探测挂起并在 2s 后超时
      const p1 = probeFrameForSelector(mainPage as unknown as Page, "#slow-btn");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await p1).toEqual({ frame: undefined, leafSelector: "#slow-btn" });
      expect(childEval).toHaveBeenCalledTimes(1);

      // 在上次求值仍在途期间重复探测：复用单飞 Promise，不得追加第二次 evaluate
      const p2 = probeFrameForSelector(mainPage as unknown as Page, "#slow-btn");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await p2).toEqual({ frame: undefined, leafSelector: "#slow-btn" });
      expect(childEval).toHaveBeenCalledTimes(1);

      // 上次在途求值最终落定后，单飞登记被清除；下一次探测正常发起并命中子帧
      resolveFirst({ hit: false });
      await Promise.resolve();
      await Promise.resolve();
      const res3 = await probeFrameForSelector(mainPage as unknown as Page, "#slow-btn");
      expect(res3).toEqual({ frame: childFrame, leafSelector: "#slow-btn" });
      expect(childEval).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Round-3 回归（Kimi-P2 / R3-P3-4）：永不 settle 的探测过 10s 冷却窗后可自动恢复重试，且单帧不同选择器并发受上限保护", async () => {
    vi.useFakeTimers();
    try {
      const mainPage = new FakePage("cooldown-main", {
        evaluate: () => ({ hit: false }),
      });
      let slowCalls = 0;
      const childEval = vi.fn((expr: unknown) => {
        if (String(expr).includes("#never-settle")) {
          slowCalls++;
          if (slowCalls === 1) return new Promise<{ hit: boolean }>(() => {});
          return Promise.resolve({ hit: true });
        }
        return new Promise<{ hit: boolean }>(() => {});
      });
      const childFrame = {
        url: () => "https://recovered.example/child",
        evaluate: childEval,
      } as unknown as Frame;
      mainPage.frames = () => [mainPage as unknown as Frame, childFrame];

      // 首次探测永久挂起并 2s 超时
      const p1 = probeFrameForSelector(mainPage as unknown as Page, "#never-settle");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await p1).toEqual({ frame: undefined, leafSelector: "#never-settle" });
      expect(slowCalls).toBe(1);

      // 仍在 10s 冷却窗内：单飞去重不重发
      const p2 = probeFrameForSelector(mainPage as unknown as Page, "#never-settle");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await p2).toEqual({ frame: undefined, leafSelector: "#never-settle" });
      expect(slowCalls).toBe(1);

      // 跨过 10s 冷却窗（旧 Promise 仍未 settle）：淘汰陈旧槽位并恢复探测命中
      await vi.advanceTimersByTimeAsync(7_000);
      const p3 = await probeFrameForSelector(mainPage as unknown as Page, "#never-settle");
      expect(p3).toEqual({ frame: childFrame, leafSelector: "#never-settle" });
      expect(slowCalls).toBe(2);

      // 单帧不同选择器活跃上限（4 个）：第 5 个不同选择器立即退避，不叠加底层 evaluate
      childEval.mockClear();
      for (const s of ["#s1", "#s2", "#s3", "#s4"]) {
        const p = probeFrameForSelector(mainPage as unknown as Page, s);
        await vi.advanceTimersByTimeAsync(2_000);
        await p;
      }
      expect(childEval).toHaveBeenCalledTimes(4);
      const p5 = await probeFrameForSelector(mainPage as unknown as Page, "#s5");
      expect(p5).toEqual({ frame: undefined, leafSelector: "#s5" });
      expect(childEval).toHaveBeenCalledTimes(4);

      // Round-4 Kimi-P2: 跨多轮 10s 冷却窗的永不 settle 探测，真实未落定总数达到上限 8 后硬截断不再无限泄漏
      const eternalEval = vi.fn(() => new Promise<{ hit: boolean }>(() => {}));
      const eternalFrame = {
        url: () => "https://eternally-wedged.example/child",
        evaluate: eternalEval,
      } as unknown as Frame;
      mainPage.frames = () => [mainPage as unknown as Frame, eternalFrame];
      for (let i = 0; i < 10; i++) {
        const p = probeFrameForSelector(mainPage as unknown as Page, "#eternal");
        await vi.advanceTimersByTimeAsync(2_000);
        await p;
        await vi.advanceTimersByTimeAsync(10_000);
      }
      expect(eternalEval).toHaveBeenCalledTimes(8);
    } finally {
      vi.useRealTimers();
    }
  });

  it("P2-4：appendExtractContentFrameHint 仅在未指定 selector 且存在子帧时追加 iframe 提示", async () => {
    const { appendExtractContentFrameHint } = await import("./frameTools");
    const mainOnly = { frames: () => [{}] } as unknown as Page;
    expect(appendExtractContentFrameHint("HOST", mainOnly, "")).toBe("HOST");

    const withChild = { frames: () => [{}, {}] } as unknown as Page;
    expect(appendExtractContentFrameHint("HOST", withChild, "")).toContain("1 iframe(s)");
    expect(appendExtractContentFrameHint("INNER", withChild, "iframe[0] >>> body")).toBe("INNER");
  });
});
