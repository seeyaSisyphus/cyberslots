/** BrowserScreenshot 的视口映射与 freshness。 */

import type { Page } from "playwright-core";

import { describe, expect, it, vi } from "vitest";

import { FakePage } from "./__fixtures__/fakePage";
import { BUDGET } from "./budget";
import type { PageRef } from "./pageRef";
import { BrowserScreenshot, classifyScreenshotError, type ScreenshotHost } from "./screenshot";
import { UidRegistry } from "./snapshot";

function ref(page: Page): PageRef {
  return {
    page,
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
}

function setup(current: () => boolean): { host: ScreenshotHost; page: Page; ref: PageRef } {
  const page = new FakePage("a", { url: "https://a.example/" }) as unknown as Page;
  (page as unknown as { screenshot: unknown }).screenshot = async () => Buffer.from("jpeg");
  (page as unknown as { viewportSize: unknown }).viewportSize = () => ({ width: 50, height: 40 });
  const bucket = ref(page);
  return {
    page,
    ref: bucket,
    host: {
      getPageCdp: vi.fn(async () => {
        throw new Error("normal screenshot should not use CDP");
      }),
      readImageSize: () => ({ width: 100, height: 80 }),
      isCurrent: current,
    },
  };
}

describe("BrowserScreenshot", () => {
  it("当前页写入截图像素到 CSS 视口映射", async () => {
    const { host, page, ref } = setup(() => true);
    const shot = new BrowserScreenshot(host);
    const data = await shot.captureJpeg(ref, page);
    expect(data).toBe(Buffer.from("jpeg").toString("base64"));
    expect(ref.lastScreenshotSurface).toBe("unknown");
    expect(ref.shotScale).toEqual({ shotW: 100, shotH: 80, cssW: 50, cssH: 40 });
  });

  it("截图后已换页：返回图像但不写旧页几何（变异点：无 isCurrent 复核 → shotScale 被写入）", async () => {
    const { host, page, ref } = setup(() => false);
    const shot = new BrowserScreenshot(host);
    const data = await shot.captureJpeg(ref, page);
    expect(data).toBeDefined();
    expect(ref.shotScale).toBeUndefined();
  });

  it("显式 fromSurface 回执真实 page/offscreen，截图期间 URL 变化则丢弃证据", async () => {
    const page = new FakePage("surface", { url: "https://a.example/" }) as unknown as Page;
    const cdpSend = vi.fn(async () => ({ data: Buffer.from("cdp-shot").toString("base64") }));
    const bucket = ref(page);
    const host: ScreenshotHost = {
      getPageCdp: vi.fn(async () => ({ send: cdpSend }) as never),
      readImageSize: () => ({ width: 100, height: 80 }),
      isCurrent: () => true,
    };
    const shot = new BrowserScreenshot(host);
    await expect(shot.captureImage(bucket, page, { fromSurface: true })).resolves.toMatchObject({ surface: "page" });
    await expect(shot.captureImage(bucket, page, { fromSurface: false })).resolves.toMatchObject({ surface: "offscreen" });

    const navigating = new FakePage("nav", { url: "https://a.example/old" }) as unknown as Page;
    (navigating as unknown as { screenshot: unknown }).screenshot = async () => {
      (navigating as unknown as FakePage).emitNavigate("https://a.example/new");
      return Buffer.from("jpeg");
    };
    const navigatingHost: ScreenshotHost = {
      getPageCdp: vi.fn(async () => { throw new Error("CDP unavailable"); }),
      readImageSize: () => ({ width: 100, height: 80 }),
      isCurrent: () => true,
    };
    await expect(new BrowserScreenshot(navigatingHost).captureImage(ref(navigating), navigating)).rejects.toThrow("SCREENSHOT_DOCUMENT_CHANGED");
  });

  it("clip / captureBeyondViewport 走 CDP 参数且不覆盖全屏坐标映射（P0-2）", async () => {
    const page = new FakePage("b", { url: "https://b.example/" }) as unknown as Page;
    const cdpSend = vi.fn(async () => ({ data: Buffer.from("cdp-shot").toString("base64") }));
    const bucket = ref(page);
    const host: ScreenshotHost = {
      getPageCdp: vi.fn(async () => ({ send: cdpSend }) as never),
      readImageSize: () => ({ width: 200, height: 100 }),
      isCurrent: () => true,
    };
    const shot = new BrowserScreenshot(host);
    const data = await shot.captureJpeg(bucket, page, {
      clip: { x: 10, y: 20, width: 200, height: 100 },
      captureBeyondViewport: true,
    });
    expect(data).toBe(Buffer.from("cdp-shot").toString("base64"));
    expect(cdpSend).toHaveBeenCalledWith("Page.captureScreenshot", {
      format: "jpeg",
      quality: 50,
      fromSurface: true,
      clip: { x: 10, y: 20, width: 200, height: 100, scale: 1 },
      captureBeyondViewport: true,
    });
    expect(bucket.shotScale).toBeUndefined();
  });

  it("全屏后执行 clip 截图清除旧 shotScale，防止后续 space='shot' 错算；第一次结构化错误不被吞（P0-2）", async () => {
    const { host, page, ref: bucket } = setup(() => true);
    const shot = new BrowserScreenshot(host);
    await shot.captureJpeg(bucket, page);
    expect(bucket.shotScale).toEqual({ shotW: 100, shotH: 80, cssW: 50, cssH: 40 });

    const cdpSend = vi.fn(async () => ({ data: Buffer.from("clip-shot").toString("base64") }));
    host.getPageCdp = vi.fn(async () => ({ send: cdpSend }) as never);
    await shot.captureJpeg(bucket, page, {
      clip: { x: 0, y: 0, width: 20, height: 20, scale: 1 },
    });
    expect(bucket.shotScale).toBeUndefined();

    // forceCdp 首试 NO_SURFACE + 次试泛型 Command failed：必须保留首条结构化 NO_SURFACE
    const errSend = vi
      .fn()
      .mockRejectedValueOnce(new Error("NO_SURFACE: renderer 0x0"))
      .mockRejectedValueOnce(new Error("Command failed"));
    host.getPageCdp = vi.fn(async () => ({ send: errSend }) as never);
    await expect(shot.captureJpeg(bucket, page, { captureBeyondViewport: true })).rejects.toThrow("NO_SURFACE");
  });

  it("classifyScreenshotError 提取结构化错误码（含防误归类）（P0-2）", () => {
    expect(classifyScreenshotError(new Error("INVALID_CLIP: bad rect")).code).toBe("INVALID_CLIP");
    expect(classifyScreenshotError(new Error("NO_SURFACE: renderer surface missing")).code).toBe("NO_SURFACE");
    expect(classifyScreenshotError(new Error("ZERO_VIEWPORT: 0x0")).code).toBe("ZERO_VIEWPORT");
    expect(classifyScreenshotError(new Error("page.screenshot: Timeout 8000ms exceeded.")).code).toBe("CAPTURE_TIMEOUT");
    expect(classifyScreenshotError(new Error("empty state from user code")).code).toBe("SCREENSHOT_FAILED");
    expect(classifyScreenshotError(new Error("generic failure")).code).toBe("SCREENSHOT_FAILED");
  });

  it("captureImage 支持 webp/fullPage（主路径透传 + 离屏 CDP 回落查 getLayoutMetrics 且清 shotScale）", async () => {
    const { host, page, ref: bucket } = setup(() => true);
    const shotCalls: Array<Record<string, unknown>> = [];
    (page as unknown as { screenshot: (o?: Record<string, unknown>) => Promise<Buffer> }).screenshot = async (
      o = {},
    ) => {
      shotCalls.push(o);
      return Buffer.from("webp-bytes");
    };
    const shot = new BrowserScreenshot(host);
    const img = await shot.captureImage(bucket, page, {
      format: "webp",
      quality: 75,
      fullPage: true,
    });
    expect(img.format).toBe("webp");
    expect(img.mimeType).toBe("image/webp");
    expect(shotCalls[0]).toMatchObject({ type: "webp", quality: 75, fullPage: true });
    expect(bucket.shotScale).toBeUndefined();

    // 离屏 CDP fullPage：通过 Page.getLayoutMetrics 取整页尺寸并附带 captureBeyondViewport
    const cdpSend = vi.fn(async (method: string) => {
      if (method === "Page.getLayoutMetrics") {
        return { cssContentSize: { width: 1200, height: 2400 } };
      }
      return { data: Buffer.from("offscreen-png").toString("base64") };
    });
    host.getPageCdp = vi.fn(async () => ({ send: cdpSend }) as never);
    const offImg = await shot.captureImage(bucket, page, {
      format: "png",
      fullPage: true,
      fromSurface: false,
    });
    expect(offImg.format).toBe("png");
    expect(offImg.surface).toBe("offscreen");
    expect(cdpSend).toHaveBeenCalledWith("Page.captureScreenshot", {
      format: "png",
      fromSurface: false,
      clip: { x: 0, y: 0, width: 1200, height: 2400, scale: 1 },
      captureBeyondViewport: true,
    });
  });

  it("BVT #1/#14：builtin 页默认走 CDP fromSurface:true 并回传 provenance=cdp-surface（绝不回fallback到 false 或污染 preferOffscreen）；clip 截图建立 shotClipMap 供 pointerCoordsImpl 精确反算", async () => {
    const { pointerCoordsImpl } = await import("./browserDomTools");
    const page = new FakePage("builtin-bg", { url: "https://spa.example/ui/" }) as unknown as Page;
    const pageShotSpy = vi.fn(async () => Buffer.from("host-desktop"));
    (page as unknown as { screenshot: unknown }).screenshot = pageShotSpy;
    const cdpParams: Array<Record<string, unknown>> = [];
    const cdpSend = vi.fn(async (_method: string, params: Record<string, unknown>) => {
      cdpParams.push(params);
      return { data: Buffer.from("target-surface").toString("base64") };
    });
    const bucket = ref(page);
    bucket.origin = "builtin";
    bucket.builtinPageMeta.set(page, {
      targetId: "builtin-bg",
      tabId: "tab-agent",
      epoch: 1,
      url: "https://spa.example/ui/",
      title: "SPA",
      owner: "agent",
      active: false,
      visible: false,
    });
    const host: ScreenshotHost = {
      getPageCdp: vi.fn(async () => ({ send: cdpSend }) as never),
      readImageSize: () => ({ width: 600, height: 300 }),
      isCurrent: () => true,
    };
    const shot = new BrowserScreenshot(host);
    // 即便受管模式把 preferOffscreen 翻成 true，builtin 也绝不受污染
    (shot as unknown as { preferOffscreen: boolean }).preferOffscreen = true;
    const hiddenImg = await shot.captureImage(bucket, page);
    expect(pageShotSpy).not.toHaveBeenCalled();
    expect(hiddenImg.surface).toBe("page");
    expect(hiddenImg.requestedFromSurface).toBe(true);
    expect(hiddenImg.provenance).toBe("cdp-surface");
    expect(bucket.lastScreenshotSurface).toBe("page");
    expect(bucket.lastScreenshotProvenance).toBe("cdp-surface");
    expect(cdpParams[0]?.fromSurface).toBe(true);

    // builtin 下 fromSurface:true 失败时，绝不静默降级尝试 fromSurface:false
    cdpSend.mockRejectedValueOnce(new Error("CAPTURE_TIMEOUT: stalled"));
    await expect(shot.captureImage(bucket, page)).rejects.toThrow("CAPTURE_TIMEOUT");
    expect(cdpSend).toHaveBeenCalledTimes(2); // 第 1 次成功 + 第 2 次失败（无第 3 次 fromSurface:false）

    // clip 截图：shotScale 保持 undefined，但 shotClipMap 可把截图内 (100, 50) 反算到 CSS (120 + 50, 240 + 25) = (170, 265)
    await shot.captureImage(bucket, page, {
      clip: { x: 120, y: 240, width: 300, height: 150 },
    });
    expect(bucket.shotScale).toBeUndefined();
    expect(bucket.shotClipMap).toEqual({
      shotW: 600,
      shotH: 300,
      originX: 120,
      originY: 240,
      cssW: 300,
      cssH: 150,
    });
    expect(pointerCoordsImpl(bucket, { x: 100, y: 50 })).toEqual({ x: 170, y: 265 });
  });

  it("captureJpeg 在默认 JPEG 超出 inline 预算时逐级降 quality [35, 25]，仍超或显式指定 quality 则丢弃", async () => {
    const page = new FakePage("big", { url: "https://big.example/" }) as unknown as Page;
    const bucket = ref(page);
    const qualities: Array<number | undefined> = [];
    const huge = Buffer.alloc(BUDGET.screenshotDataUrlMaxChars + 100);
    const small = Buffer.from("fit-under-budget");
    (page as unknown as { screenshot: unknown }).screenshot = async (opts?: { quality?: number }) => {
      qualities.push(opts?.quality);
      return opts?.quality === 35 ? small : huge;
    };
    const shot = new BrowserScreenshot({
      getPageCdp: vi.fn(async () => { throw new Error("no cdp"); }),
      readImageSize: () => ({ width: 1920, height: 1080 }),
      isCurrent: () => true,
    });

    const compressed = await shot.captureJpeg(bucket, page);
    expect(compressed).toBe(small.toString("base64"));
    expect(qualities).toEqual([BUDGET.screenshotQuality, 35]);

    // 若已显式传 quality，不再自动降档，直接超出丢弃
    qualities.length = 0;
    const explicit = await shot.captureJpeg(bucket, page, { quality: 80 });
    expect(explicit).toBeUndefined();
    expect(qualities).toEqual([80]);

    // 若连 quality=25 仍超预算，返回 undefined（上层走 SCREENSHOT_TOO_LARGE）
    qualities.length = 0;
    (page as unknown as { screenshot: unknown }).screenshot = async (opts?: { quality?: number }) => {
      qualities.push(opts?.quality);
      return huge;
    };
    const stillTooBig = await shot.captureJpeg(bucket, page);
    expect(stillTooBig).toBeUndefined();
    expect(qualities).toEqual([BUDGET.screenshotQuality, 35, 25]);

    // 首张超预算后、降质重试前页面发生跨文档导航 → 必须拒绝 SCREENSHOT_DOCUMENT_CHANGED，绝不返回新页面图像
    const navBetweenRetries = new FakePage("nav-retry", { url: "https://big.example/page-a" }) as unknown as Page;
    const navBucket = ref(navBetweenRetries);
    let callCount = 0;
    (navBetweenRetries as unknown as { screenshot: unknown }).screenshot = async () => {
      callCount++;
      if (callCount === 1) {
        queueMicrotask(() => (navBetweenRetries as unknown as FakePage).emitNavigate("https://big.example/page-b"));
        return huge;
      }
      return small;
    };
    await expect(shot.captureJpeg(navBucket, navBetweenRetries)).rejects.toThrow("SCREENSHOT_DOCUMENT_CHANGED");
  });
});
