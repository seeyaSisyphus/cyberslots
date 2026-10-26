/** BrowserScreenshot 的视口映射与 freshness。 */

import type { Page } from "playwright-core";

import { describe, expect, it, vi } from "vitest";

import { FakePage } from "./__fixtures__/fakePage";
import type { PageRef } from "./pageRef";
import { BrowserScreenshot, type ScreenshotHost } from "./screenshot";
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
    expect(ref.shotScale).toEqual({ shotW: 100, shotH: 80, cssW: 50, cssH: 40 });
  });

  it("截图后已换页：返回图像但不写旧页几何（变异点：无 isCurrent 复核 → shotScale 被写入）", async () => {
    const { host, page, ref } = setup(() => false);
    const shot = new BrowserScreenshot(host);
    const data = await shot.captureJpeg(ref, page);
    expect(data).toBeDefined();
    expect(ref.shotScale).toBeUndefined();
  });
});
