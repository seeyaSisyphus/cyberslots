import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CDPSession, Page } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { PageRef } from "./pageRef";
import { UidRegistry } from "./snapshot";
import {
  compareVisualImages,
  runVisualCompareTool,
  validateVisualCompareArgs,
  VISUAL_COMPARE_MAX_PIXELS,
  type BitmapImage,
  type VisualCompareHost,
} from "./visualCompareTool";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function image(width: number, height: number, bgra: readonly number[]): BitmapImage {
  return { width, height, bitmap: Buffer.from(bgra) };
}

function encoded(img: BitmapImage): Buffer {
  return Buffer.from(JSON.stringify({ width: img.width, height: img.height, bitmap: img.bitmap.toString("base64") }));
}

function decoded(buffer: Buffer): BitmapImage {
  const raw = JSON.parse(buffer.toString("utf8")) as { width: number; height: number; bitmap: string };
  return { width: raw.width, height: raw.height, bitmap: Buffer.from(raw.bitmap, "base64") };
}

function ref(page: Page): PageRef {
  return {
    page,
    creating: undefined,
    pageUrl: page.url(),
    pageTitle: "visual",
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

describe("compareVisualImages", () => {
  it("区分 match/different/dimension-mismatch，并只把超阈值像素标红", () => {
    const base = image(2, 1, [10, 20, 30, 255, 10, 20, 30, 255]);
    expect(compareVisualImages(base, image(2, 1, [10, 20, 30, 255, 10, 20, 30, 255]), 0)).toMatchObject({
      status: "match",
      matched: true,
      diffPixels: 0,
      diffRatio: 0,
    });
    const changed = compareVisualImages(base, image(2, 1, [10, 20, 30, 255, 200, 20, 30, 255]), 0.1);
    expect(changed).toMatchObject({ status: "different", matched: false, diffPixels: 1, diffRatio: 0.5 });
    expect([...changed.diff!.bitmap.slice(0, 8)]).toEqual([22, 22, 22, 255, 0, 0, 255, 255]);
    expect(compareVisualImages(base, image(1, 1, [10, 20, 30, 255]), 0)).toMatchObject({
      status: "dimension-mismatch",
      matched: false,
      totalPixels: 0,
    });
  });

  it("容差内 match 不生成 diff，并在分配位图前拒绝超像素上限", () => {
    const matched = compareVisualImages(image(1, 1, [10, 20, 30, 255]), image(1, 1, [30, 20, 30, 255]), 0.1, 1);
    expect(matched.matched).toBe(true);
    expect(matched.diff).toBeUndefined();
    expect(() =>
      compareVisualImages(
        { width: VISUAL_COMPARE_MAX_PIXELS + 1, height: 1, bitmap: Buffer.alloc(0) },
        { width: VISUAL_COMPARE_MAX_PIXELS + 1, height: 1, bitmap: Buffer.alloc(0) },
      ),
    ).toThrow("IMAGE_TOO_LARGE");
  });
});

describe("validateVisualCompareArgs", () => {
  it("接受 uid/selector/ignoreAntialiasing/mask/stabilize，并拒绝互斥或非法组合", () => {
    expect(validateVisualCompareArgs({ baselinePath: "b.png", uid: 4, stabilize: true, ignoreAntialiasing: false })).toBeUndefined();
    expect(validateVisualCompareArgs({ baselinePath: "b.png", selector: ".hero", mask: [{ clip: { x: 0, y: 0, width: 10, height: 10 } }] })).toBeUndefined();
    expect(validateVisualCompareArgs({ baselinePath: "b.png", filePath: "diff.jpg" })).toContain(".png");
    expect(validateVisualCompareArgs({ baselinePath: "b.png", threshold: 2 })).toContain("0-1");
    expect(validateVisualCompareArgs({ baselinePath: "b.png", selector: ".a", uid: 1 })).toContain("不能同时使用");
    expect(validateVisualCompareArgs({ baselinePath: "b.png", selector: ".a", fullPage: true })).toContain("不能同时使用");
    expect(validateVisualCompareArgs({ baselinePath: "b.png", uid: 1, clip: { x: 0, y: 0, width: 10, height: 10 } })).toContain("不能同时使用");
    expect(validateVisualCompareArgs({ baselinePath: "b.png", mask: [{ uid: 1, selector: ".x" }] })).toContain("仅需指定");
    expect(validateVisualCompareArgs({ baselinePath: "b.png", nope: true })).toContain("不支持参数");
  });
});

describe("runVisualCompareTool", () => {
  it("读取授权基线、输出差异指标和可查看 diff 图，不回退尺寸拉伸", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cs-visual-"));
    dirs.push(dir);
    const baselinePath = join(dir, "baseline.fake");
    const diffPath = join(dir, "diff.png");
    writeFileSync(baselinePath, encoded(image(1, 1, [10, 20, 30, 255])));
    const current = encoded(image(1, 1, [200, 20, 30, 255]));
    const page = {
      url: () => "https://a.example/",
      isClosed: () => false,
      evaluate: vi.fn(async () => ({ pageVisible: false, innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1, readyState: "complete" })),
    } as unknown as Page;
    const host: VisualCompareHost = {
      captureImage: vi.fn(async () => ({ buffer: current, base64: current.toString("base64"), format: "png" as const, mimeType: "image/png", surface: "page" as const })),
      decodeImage: decoded,
      encodePng: encoded,
      admitReadPath: (_sid, candidate) => (candidate === baselinePath ? { ok: true, realPath: candidate } : { ok: false, reason: "outside-roots" }),
      maxInlineChars: 100_000,
    };
    const result = await runVisualCompareTool(host, "s1", ref(page), page, { baselinePath }, diffPath);
    expect(result.isError).toBeUndefined();
    const text = result.content.find((item) => item.type === "text");
    const payload = JSON.parse(text?.type === "text" ? text.text : "{}") as { status: string; diffPixels: number; diffPath: string; surface: string; env: { pageVisible: boolean }; diffRegions?: Array<{ diffPixels: number }> };
    expect(payload).toMatchObject({ status: "different", diffPixels: 1, diffPath, surface: "page", env: { pageVisible: false } });
    expect(payload.diffRegions?.[0]?.diffPixels).toBe(1);
    expect(decoded(readFileSync(diffPath)).bitmap).toEqual(Buffer.from([0, 0, 255, 255]));
  });

  it("拒绝 filePath 覆盖 baseline，match 时不写旧 diff", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cs-visual-same-"));
    dirs.push(dir);
    const baselinePath = join(dir, "baseline.fake");
    const same = encoded(image(1, 1, [10, 20, 30, 255]));
    writeFileSync(baselinePath, same);
    const page = {
      url: () => "https://a.example/",
      isClosed: () => false,
      evaluate: vi.fn(async () => ({ pageVisible: true, innerWidth: 100, innerHeight: 100, devicePixelRatio: 1, readyState: "complete" })),
    } as unknown as Page;
    const encodePng = vi.fn(encoded);
    const host: VisualCompareHost = {
      captureImage: vi.fn(async () => ({ buffer: same, base64: same.toString("base64"), format: "png" as const, mimeType: "image/png", surface: "page" as const })),
      decodeImage: decoded,
      encodePng,
      admitReadPath: () => ({ ok: true, realPath: baselinePath }),
      maxInlineChars: 100_000,
    };
    const rejected = await runVisualCompareTool(host, "s1", ref(page), page, { baselinePath }, baselinePath);
    expect(rejected.isError).toBe(true);

    const matched = await runVisualCompareTool(host, "s1", ref(page), page, { baselinePath }, join(dir, "diff.png"));
    expect(matched.isError).toBeUndefined();
    const text = matched.content.find((item) => item.type === "text");
    expect(text?.type === "text" ? text.text : "").toContain("diffPathSkipped");
    expect(encodePng).not.toHaveBeenCalled();
    expect(existsSync(join(dir, "diff.png"))).toBe(false);
  });

  it("支持 selector 裁剪与 mask 遮罩、diffRegions 元素归因，以及 stabilize finally 清理且不暂停 VirtualTime", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cs-visual-elem-"));
    dirs.push(dir);
    const baselinePath = join(dir, "card.fake");
    const baseImg = image(4, 2, [
      10, 10, 10, 255, 10, 10, 10, 255, 10, 10, 10, 255, 10, 10, 10, 255,
      10, 10, 10, 255, 10, 10, 10, 255, 10, 10, 10, 255, 10, 10, 10, 255,
    ]);
    const curImg = image(4, 2, [
      10, 10, 10, 255, 220, 10, 10, 255, 10, 10, 10, 255, 220, 10, 10, 255,
      10, 10, 10, 255, 10, 10, 10, 255, 10, 10, 10, 255, 10, 10, 10, 255,
    ]);
    writeFileSync(baselinePath, encoded(baseImg));

    let evalCalls = 0;
    const evaluateMock = vi.fn(async () => {
      evalCalls++;
      if (evalCalls === 1) {
        // resolveSelectorElementClip(".card")
        return { ok: true, beyondViewport: false, clip: { x: 100, y: 50, width: 4, height: 2 } };
      }
      if (evalCalls === 2) {
        // readScrollOffset
        return { scrollX: 0, scrollY: 0 };
      }
      if (evalCalls === 3) {
        // applyStabilizeStyle
        return true;
      }
      // removeStabilizeStyle & probePageEnvironment
      return { pageVisible: true, innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1, readyState: "complete" };
    });

    const page = {
      url: () => "https://a.example/",
      isClosed: () => false,
      evaluate: evaluateMock,
    } as unknown as Page;
    const r = ref(page);
    r.lastSnapshotBoxes = new Map([
      [12, { x: 101, y: 50, width: 2, height: 2, role: "button", name: "Price" }],
    ]);
    const cdpSend = vi.fn(async () => ({}));
    const host: VisualCompareHost = {
      captureImage: vi.fn(async () => ({
        buffer: encoded(curImg),
        base64: "",
        format: "png" as const,
        mimeType: "image/png",
        surface: "page" as const,
      })),
      decodeImage: decoded,
      encodePng: encoded,
      admitReadPath: () => ({ ok: true, realPath: baselinePath }),
      cdpSession: vi.fn(async () => ({ send: cdpSend } as unknown as CDPSession)),
      maxInlineChars: 100_000,
    };

    const res = await runVisualCompareTool(host, "s1", r, page, {
      baselinePath,
      selector: ".card",
      mask: [{ clip: { x: 103, y: 50, width: 1, height: 1 } }],
      stabilize: true,
    });
    expect(res.isError).toBeUndefined();
    const payload = JSON.parse(
      (res.content.find((c) => c.type === "text") as { type: "text"; text: string }).text,
    ) as {
      diffPixels: number;
      maskedPixels: number;
      stabilized: boolean;
      elementClip: { x: number; y: number; width: number; height: number };
      diffRegions: Array<{ elements?: Array<{ uid: number }> }>;
    };
    expect(payload.elementClip).toEqual({ x: 100, y: 50, width: 4, height: 2 });
    expect(payload.maskedPixels).toBe(1);
    expect(payload.diffPixels).toBe(1); // x=103 masked; only x=101 differs
    expect(payload.stabilized).toBe(true);
    expect(payload.diffRegions[0]?.elements?.[0]?.uid).toBe(12);
    expect(cdpSend).not.toHaveBeenCalledWith("Emulation.setVirtualTimePolicy", expect.anything());
    // removeStabilizeStyle 应被调用
    expect(evaluateMock.mock.calls.length).toBeGreaterThanOrEqual(4);
  });
});
