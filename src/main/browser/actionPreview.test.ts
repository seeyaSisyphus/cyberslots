/** actionPreview 的动作页与截图缓存一致性。 */

import type { Page } from "playwright-core";

import { describe, expect, it, vi } from "vitest";

import { buildActionPreview, type ActionPreviewHost } from "./actionPreview";
import { FakePage } from "./__fixtures__/fakePage";
import type { PageRef } from "./pageRef";
import { BROWSER_TOOLS } from "./policy";
import { UidRegistry } from "./snapshot";

function ref(page: Page): PageRef {
  return {
    page,
    creating: undefined,
    pageUrl: undefined,
    pageTitle: undefined,
    screenshot: "data:image/jpeg;base64,old",
    screenshotAt: Date.now(),
    origin: "builtin",
    ownsPage: false,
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

describe("buildActionPreview", () => {
  it("绑定页与动作页不同：不复用也不覆盖旧缓存，只展示本次正确截图", async () => {
    const userPage = new FakePage("user") as unknown as Page;
    const agentPage = new FakePage("agent") as unknown as Page;
    const bucket = ref(userPage);
    const captureJpeg = vi.fn(async () => "fresh");
    const host: ActionPreviewHost = {
      pages: new Map([["s1", bucket]]),
      screencasts: new Map(),
      sessionInfo: undefined,
      resolveProbePage: async () => agentPage,
      probeActionSensitive: async () => false,
      captureJpeg,
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => undefined,
    };
    const def = BROWSER_TOOLS.find((tool) => tool.name === "click")!;

    const preview = await buildActionPreview(host, def, { uid: 1 }, "summary", "s1");
    expect(preview.previewImage).toBe("data:image/jpeg;base64,fresh");
    expect(bucket.screenshot).toBe("data:image/jpeg;base64,old");
    expect(captureJpeg).toHaveBeenCalledWith(bucket, agentPage);
  });

  it("目标解析失败退化为无截图，不阻断审批卡", async () => {
    const host: ActionPreviewHost = {
      pages: new Map(),
      screencasts: new Map(),
      sessionInfo: undefined,
      resolveProbePage: async () => {
        throw new Error("detached");
      },
      probeActionSensitive: async () => false,
      captureJpeg: vi.fn(),
      builtinWebBrowser: () => undefined,
      builtinTabIdForPage: async () => undefined,
    };
    const def = BROWSER_TOOLS.find((tool) => tool.name === "click")!;
    const preview = await buildActionPreview(host, def, { uid: 1 }, "summary", "s1");
    expect(preview.previewImage).toBeUndefined();
    expect(preview.outbound?.endpoint).toContain("模型端点");
  });
});
