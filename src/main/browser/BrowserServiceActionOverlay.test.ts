/**
 * BrowserService × ActionOverlay 接线（spec §8.3 I32–I39）。
 *
 * harness 照 `BrowserServiceActionScope.test.ts`：mock electron / playwright-core /
 * BrowserHost / logger；真实 BrowserService + 共享 FakePage（契约 204）；把 fake cast
 * 注入私有 `screencasts` Map（不拉真 Chrome），只断言调用与顺序。fill 的注入由叶子
 * 阶段门挡在敏感检查之后（W2 未提交阶段调用，W3 才 committed；见 actionOverlay.test
 * I16b），本文件钉住两处调用的阶段与顺序。
 *
 * 每条用例注释写变异点与预期红（契约 203）。
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { getPath: () => mkdtempSync(join(tmpdir(), "cyberslots-browser-overlay-test-")) },
}));

vi.mock("playwright-core", () => ({ chromium: { connectOverCDP: vi.fn() } }));

vi.mock("./BrowserHost", () => ({
  BrowserHost: class {
    running = true;
    exitHook: (() => void) | undefined;
    setExitHook(fn: () => void): void {
      this.exitHook = fn;
    }
    async ensure(): Promise<number> {
      return 0;
    }
    stop(): void {}
  },
}));

vi.mock("../log/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// 只替换 cast 构造器：startScreencast 的 deps（W1）与 W0 的 stopCasts 需要真接线，
// 但不拉真 Chrome。jpegSize 等其余导出保持真实。
const castCtor = vi.hoisted(() => ({
  calls: [] as unknown[][],
  startError: null as Error | null,
}));
afterEach(() => {
  castCtor.startError = null;
});
vi.mock("./browserScreencast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./browserScreencast")>();
  return {
    ...actual,
    BrowserScreencast: class {
      constructor(...args: unknown[]) {
        castCtor.calls.push(args);
      }
      async start(): Promise<void> {
        if (castCtor.startError) throw castCtor.startError;
      }
      async stop(): Promise<void> {}
      async annotate(): Promise<void> {}
      async hideOverlay(): Promise<void> {}
    },
  };
});

import { BrowserService } from "./BrowserService";
import { OVERLAY_HOST_ID } from "./actionOverlay";
import { FakePage } from "./__fixtures__/fakePage";
import { BROWSER_TOOLS } from "./policy";

type ToolResultWire = {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  isError?: boolean;
};

function okResult(text = "ok"): ToolResultWire {
  return { content: [{ type: "text", text }] };
}

interface FakeCast {
  annotate: ReturnType<typeof vi.fn>;
  hideOverlay: ReturnType<typeof vi.fn>;
}

interface Harness {
  svc: BrowserService;
  anySvc: Record<string, any>;
  page: FakePage;
  cast: FakeCast;
}

function harness(): Harness {
  const store = {
    get: () => ({
      browserUse: {
        enabled: true,
        mode: "managed",
        warmStart: true,
        navWhitelist: [],
        agentTabs: true,
        devtoolsReadPolicy: "ask",
      },
      claudeMcpConfig: "",
    }),
  };
  const svc = new BrowserService(store as never);
  const anySvc = svc as unknown as Record<string, any>;
  (svc as unknown as { status: string }).status = "running";
  // execute() 的 CDP 活性检查：测试不拉真实浏览器，假装连接健康。
  anySvc.pwBrowser = { isConnected: () => true, contexts: () => [] };
  svc.bindSessionResolver((() => ({ engine: "kimi", permissionMode: "yolo" })) as never);
  svc.attach({ send: vi.fn(), isDestroyed: () => false } as never);
  const page = new FakePage("a", { url: "https://a.example/" });
  anySvc.sessionPage = vi.fn(async () => page);
  anySvc.maybeAppendSnapshot = vi.fn(async (_ref: unknown, _page: unknown, base: string) => base);
  const cast: FakeCast = { annotate: vi.fn(async () => undefined), hideOverlay: vi.fn(async () => undefined) };
  return { svc, anySvc, page, cast };
}

function installCast(anySvc: Record<string, any>, cast: FakeCast): void {
  (anySvc.screencasts as Map<string, FakeCast>).set("s1", cast);
}

/** 页面里是否出现了 overlay 注入（W2 无 cast / 非注入工具都必须 0 次）。 */
function overlayEvaluates(page: FakePage): number {
  return page.evaluateCalls.filter((c) => String(c.pageFunction).includes(OVERLAY_HOST_ID)).length;
}

describe("BrowserService × ActionOverlay 接线", () => {
  it("I32 无 cast → run 正常完成，页面无 overlay 注入", async () => {
    // 变异点：把可选链改成非空断言 → 本用例抛 TypeError（run 直接失败）。
    const { svc, anySvc, page } = harness();
    anySvc.clickByUid = vi.fn(async () => undefined);

    const r = await svc.execute("s1", "click", { uid: 1 });

    expect(r.isError).toBeUndefined();
    expect(overlayEvaluates(page)).toBe(0);
  });

  it("I33 有 cast + click → annotate 先于动作，且恰好一次", async () => {
    // 变异点：删 W2 → annotate 0 次；把 W2 移到 clickByUid 之后 → order 断言红。
    const { svc, anySvc, page, cast } = harness();
    installCast(anySvc, cast);
    const order: string[] = [];
    cast.annotate.mockImplementation(async () => {
      order.push("annotate");
    });
    anySvc.clickByUid = vi.fn(async () => {
      order.push("click");
      return undefined;
    });

    const r = await svc.execute("s1", "click", { uid: 1 });

    expect(r.isError).toBeUndefined();
    expect(cast.annotate).toHaveBeenCalledTimes(1);
    expect(cast.annotate).toHaveBeenCalledWith(page, "click", { uid: 1 });
    expect(order).toEqual(["annotate", "click"]);
    expect(cast.hideOverlay).not.toHaveBeenCalled();
  });

  it.each(["list_pages", "select_page", "close_page", "new_page"] as const)(
    "I34 %s 在取页前 return → annotate 0 次",
    async (tool) => {
      // 变异点：把 W2 提到 page 身份分流之前 → 这四个工具各 annotate 1 次（本用例红）。
      const { svc, anySvc, cast } = harness();
      installCast(anySvc, cast);
      anySvc.runListPages = vi.fn(async () => okResult());
      anySvc.runSelectPage = vi.fn(async () => okResult());
      anySvc.runClosePage = vi.fn(async () => okResult());
      anySvc.runNewPageScoped = vi.fn(async () => okResult());

      const r = await svc.execute("s1", tool, { pageId: "pdeadbeef-1", url: "https://b.example/" });

      expect(r.isError).toBeUndefined();
      expect(cast.annotate).not.toHaveBeenCalled();
    },
  );

  it("I35 敏感 fill：审批前只有未提交阶段调用（叶子不注入），批准后 committed 恰好一次", async () => {
    // 变异点：把 W3 提到 sensitiveBlocked 之前 → 审批前就出现 committed 调用（幽灵标注）；
    // 删 W3 → 批准后 0 次。W2 的未提交调用由叶子阶段门挡下（actionOverlay.test I16b）。
    const { svc, anySvc, page, cast } = harness();
    installCast(anySvc, cast);
    const ref = (anySvc.refFor as (sid: string) => { origin?: string; setActivePage: (p: unknown) => void }).call(svc, "s1");
    ref.setActivePage(page);
    ref.origin = "browser";
    anySvc.probeActionSensitive = vi.fn(async () => false);
    (page as unknown as { $eval: unknown }).$eval = async () => ({ type: "password", name: "pwd" });
    // 不注入任何 URL 键 shim：生产 `probeSensitiveSelector` 把审批前页面 URL 记在
    // `Symbol.for("cs_probe_url")` 上，`retryPageCurrent` 必须读同一个符号键；读错
    // 键（历史用字符串键）会让 execute 在 requestApproval 之前直接判「页面已变化」，
    // 下面的 order 里就永远不会出现 approve / committed（本用例红）。
    const order: string[] = [];
    anySvc.fillBySelector = vi.fn(async () => {
      order.push("fill");
      return undefined;
    });
    cast.annotate.mockImplementation(async (_page: unknown, _name: string, _args: unknown, phase?: string) => {
      order.push(`annotate:${phase ?? "none"}`);
    });
    anySvc.requestApproval = vi.fn(async () => {
      expect(order.filter((o) => o === "annotate:committed")).toEqual([]);
      order.push("approve");
      return { approved: true };
    });

    const r = await svc.execute("s1", "fill", { selector: "#pwd", value: "secret" });

    expect(r.isError).toBeUndefined();
    // 两次 run 的 W2 都以未提交阶段调用（叶子阶段门 → 0 次页面注入）；
    // 只有敏感复核通过后的 W3 以 committed 调用一次。
    expect(order).toEqual(["annotate:none", "approve", "annotate:none", "annotate:committed", "fill"]);
    expect(cast.annotate.mock.calls.filter((c) => c[3] === "committed").length).toBe(1);
    expect(cast.annotate.mock.calls.filter((c) => c[3] === undefined).length).toBe(2);
    expect(cast.annotate).toHaveBeenCalledWith(page, "fill", { selector: "#pwd", value: "secret" }, "committed");
    // 写读同源：真实 probe 把审批前 URL 记在 Symbol.for("cs_probe_url")，重试闸门读同一键。
    expect(
      (page as unknown as Record<symbol, unknown>)[Symbol.for("cs_probe_url")],
    ).toBe(page.url());
  });

  it("I36 take_screenshot → hideOverlay 完成前不得 captureJpeg", async () => {
    // 变异点：把 W4 改成 void hideOverlay / 放到 capture 之后 → 本用例在 hide 未完成时看到 capture，红。
    const { svc, anySvc, cast } = harness();
    installCast(anySvc, cast);
    const order: string[] = [];
    let releaseHide!: () => void;
    cast.hideOverlay.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          order.push("hide-start");
          releaseHide = () => {
            order.push("hide-end");
            resolve();
          };
        }),
    );
    anySvc.captureJpeg = vi.fn(async () => {
      order.push("capture");
      return "jpeg-base64";
    });

    const pending = svc.execute("s1", "take_screenshot", {});
    await vi.waitFor(() => expect(cast.hideOverlay).toHaveBeenCalledTimes(1));
    expect(order).toEqual(["hide-start"]);
    expect(anySvc.captureJpeg).not.toHaveBeenCalled();
    releaseHide();
    const r = await pending;

    expect(r.isError).toBeUndefined();
    expect(order).toEqual(["hide-start", "hide-end", "capture"]);
  });

  it("I39 startScreencast 传入 overlay deps（W1）并复用 stopCasts 的 2s cap（W0）", async () => {
    // 变异点：删 deps.overlay → overlay 永远拿不到 origin/几何；把 W0 改回
    // `await this.stopScreencast(sessionId)` → stopCasts 0 次，旧 cast 的 CDP stop
    // 可无界挂住（本用例两处断言红）。
    const { svc, anySvc, page } = harness();
    castCtor.calls.length = 0;
    const ref = (anySvc.refFor as (sid: string) => {
      origin?: string;
      setActivePage: (p: unknown) => { pageUrl?: string; pageTitle?: string };
    }).call(svc, "s1");
    ref.origin = "browser";
    const ps = ref.setActivePage(page);
    ps.pageUrl = page.url();
    ps.pageTitle = "t";
    anySvc.ensure = vi.fn(async () => undefined);
    const stopCasts = vi.fn(async () => undefined);
    anySvc.stopCasts = stopCasts;
    const rectByUid = vi.fn(async () => ({ x: 1, y: 2, width: 3, height: 4 }));
    const pointerCoords = vi.fn(() => ({ x: 5, y: 6 }));
    anySvc.rectByUid = rectByUid;
    anySvc.pointerCoords = pointerCoords;

    const handle = await svc.startScreencast(
      "s1",
      { intervalMs: 400, quality: 80, maxWidth: 1280, maxHeight: 800 },
      { onFrame: vi.fn(), onState: vi.fn() },
    );

    expect(stopCasts).toHaveBeenCalledWith(["s1"]);
    expect(castCtor.calls.length).toBe(1);
    const deps = castCtor.calls[0]![0] as {
      overlay: {
        origin: string;
        uidBox: (p: unknown, uid: number) => Promise<unknown>;
        point: (a: Record<string, unknown>) => unknown;
      };
    };
    expect(deps.overlay.origin).toBe("browser");
    await expect(deps.overlay.uidBox(page, 7)).resolves.toEqual({ x: 1, y: 2, width: 3, height: 4 });
    expect(rectByUid).toHaveBeenCalledWith(ps, page, 7);
    expect(deps.overlay.point({ x: 1, y: 2 })).toEqual({ x: 5, y: 6 });
    expect(pointerCoords).toHaveBeenCalledWith(ps, { x: 1, y: 2 });
    await handle.stop();
  });

  it("I37 buildPreview → hideOverlay 完成前不得现截；复用路径同样先 hide", async () => {
    // 变异点：删 W5 或把 hide 改成 void → 本用例在 hide 未完成时看到 capture/复用，红。
    const { svc, anySvc, page, cast } = harness();
    installCast(anySvc, cast);
    const ref = (anySvc.refFor as (sid: string) => {
      origin?: string;
      setActivePage: (p: unknown) => { screenshot?: string; screenshotAt?: number };
    }).call(svc, "s1");
    const ps = ref.setActivePage(page);
    ref.origin = "browser";
    anySvc.probeActionSensitive = vi.fn(async () => false);
    const order: string[] = [];
    const deferHide = (): (() => void) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      cast.hideOverlay.mockImplementationOnce(async () => {
        order.push("hide-start");
        await gate;
        order.push("hide-end");
      });
      return release;
    };
    anySvc.captureJpeg = vi.fn(async () => {
      order.push("capture");
      return "fresh-jpeg";
    });
    const def = BROWSER_TOOLS.find((t) => t.name === "click")!;
    const build = (): Promise<{ previewImage?: string }> =>
      (svc as unknown as {
        buildPreview: (d: unknown, a: unknown, s: string, sid: string) => Promise<{ previewImage?: string }>;
      }).buildPreview(def, { uid: 1 }, "summary", "s1");

    let release = deferHide();
    const freshPending = build();
    await vi.waitFor(() => expect(cast.hideOverlay).toHaveBeenCalledTimes(1));
    expect(order).toEqual(["hide-start"]);
    expect(anySvc.captureJpeg).not.toHaveBeenCalled();
    release();
    const fresh = await freshPending;
    expect(order).toEqual(["hide-start", "hide-end", "capture"]);
    expect(fresh.previewImage).toBe("data:image/jpeg;base64,fresh-jpeg");

    // 2.5s 复用分支：仍然必须先等 hide 完成（capture 不再调用）。
    ps.screenshot = "data:image/jpeg;base64,cached";
    ps.screenshotAt = Date.now();
    order.length = 0;
    release = deferHide();
    const reusedPending = build();
    await vi.waitFor(() => expect(cast.hideOverlay).toHaveBeenCalledTimes(2));
    expect(order).toEqual(["hide-start"]);
    release();
    const reused = await reusedPending;
    expect(order).toEqual(["hide-start", "hide-end"]);
    expect(reused.previewImage).toBe("data:image/jpeg;base64,cached");
  });

  it("startScreencast 启动失败：transition 内清理不自等，随后可重试", async () => {
    // 变异点：catch 改回 registry.stop()（内层 transition）→ 首个 reject 永久 pending。
    const { svc, anySvc } = harness();
    castCtor.startError = new Error("cdp down");
    await expect(
      svc.startScreencast("s1", { intervalMs: 400, quality: 80, maxWidth: 1280, maxHeight: 800 }, { onFrame: vi.fn(), onState: vi.fn() }),
    ).rejects.toThrow("cdp down");
    expect(anySvc.screencasts.has("s1")).toBe(false);
    await svc.stopScreencast("s1");

    castCtor.startError = null;
    await expect(
      svc.startScreencast("s1", { intervalMs: 400, quality: 80, maxWidth: 1280, maxHeight: 800 }, { onFrame: vi.fn(), onState: vi.fn() }),
    ).resolves.toBeDefined();
  });

  it("I38 captureNow 不 hideOverlay（手机手动单帧保留标注）且仍截图", async () => {
    // 变异点：给 captureNow 加 hideOverlay → 手机手动单帧看不到标注（hide 次数断言红）。
    const { svc, anySvc, cast } = harness();
    installCast(anySvc, cast);
    anySvc.captureJpeg = vi.fn(async () => "jpeg-base64");

    const r = await svc.captureNow("s1");

    expect(r).toEqual({ data: "jpeg-base64", width: 0, height: 0 });
    expect(anySvc.captureJpeg).toHaveBeenCalledTimes(1);
    expect(cast.hideOverlay).not.toHaveBeenCalled();
  });
});
