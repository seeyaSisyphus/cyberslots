import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Page } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { PageRef } from "./pageRef";
import { UidRegistry } from "./snapshot";
import { compareVisualImages, runVisualCompareTool, validateVisualCompareArgs, VISUAL_COMPARE_MAX_PIXELS, type BitmapImage, type VisualCompareHost } from "./visualCompareTool";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function image(width: number, height: number, bgra: readonly number[]): BitmapImage {
  return { width, height, bitmap: Buffer.from(bgra) };
}

function encoded(image: BitmapImage): Buffer {
  return Buffer.from(JSON.stringify({ width: image.width, height: image.height, bitmap: image.bitmap.toString("base64") }));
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
    expect(compareVisualImages(base, image(2, 1, [10, 20, 30, 255, 10, 20, 30, 255]), 0)).toMatchObject({ status: "match", matched: true, diffPixels: 0, diffRatio: 0 });
    const changed = compareVisualImages(base, image(2, 1, [10, 20, 30, 255, 200, 20, 30, 255]), 0.1);
    expect(changed).toMatchObject({ status: "different", matched: false, diffPixels: 1, diffRatio: 0.5 });
    expect([...changed.diff!.bitmap.slice(0, 8)]).toEqual([22, 22, 22, 255, 0, 0, 255, 255]);
    expect(compareVisualImages(base, image(1, 1, [10, 20, 30, 255]), 0)).toMatchObject({ status: "dimension-mismatch", matched: false, totalPixels: 0 });
  });

  it("容差内 match 不生成 diff，并在分配位图前拒绝超像素上限", () => {
    const matched = compareVisualImages(image(1, 1, [10, 20, 30, 255]), image(1, 1, [30, 20, 30, 255]), 0.1, 1);
    expect(matched.matched).toBe(true);
    expect(matched.diff).toBeUndefined();
    expect(() => compareVisualImages(
      { width: VISUAL_COMPARE_MAX_PIXELS + 1, height: 1, bitmap: Buffer.alloc(0) },
      { width: VISUAL_COMPARE_MAX_PIXELS + 1, height: 1, bitmap: Buffer.alloc(0) },
    )).toThrow("IMAGE_TOO_LARGE");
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
      admitReadPath: (_sid, candidate) => candidate === baselinePath ? { ok: true, realPath: candidate } : { ok: false, reason: "outside-roots" },
      maxInlineChars: 100_000,
    };
    const result = await runVisualCompareTool(host, "s1", ref(page), page, { baselinePath }, diffPath);
    expect(result.isError).toBeUndefined();
    const text = result.content.find((item) => item.type === "text");
    const payload = JSON.parse(text?.type === "text" ? text.text : "{}") as { status: string; diffPixels: number; diffPath: string; surface: string; env: { pageVisible: boolean } };
    expect(payload).toMatchObject({ status: "different", diffPixels: 1, diffPath, surface: "page", env: { pageVisible: false } });
    expect(decoded(readFileSync(diffPath)).bitmap).toEqual(Buffer.from([0, 0, 255, 255]));
    expect(validateVisualCompareArgs({ baselinePath, filePath: "diff.jpg" })).toContain(".png");
    expect(validateVisualCompareArgs({ baselinePath, threshold: 2 })).toContain("0-1");
  });

  it("拒绝 filePath 覆盖 baseline、拒绝 uid，match 时不写旧 diff", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cs-visual-same-"));
    dirs.push(dir);
    const baselinePath = join(dir, "baseline.fake");
    const same = encoded(image(1, 1, [10, 20, 30, 255]));
    writeFileSync(baselinePath, same);
    const page = {
      url: () => "https://a.example/",
      isClosed: () => false,
      evaluate: vi.fn(async () => ({ pageVisible: true, innerWidth: 100, innerHeight: 100, readyState: "complete" })),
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
    expect(validateVisualCompareArgs({ baselinePath, uid: 1 })).toContain("不支持参数");

    const matched = await runVisualCompareTool(host, "s1", ref(page), page, { baselinePath }, join(dir, "diff.png"));
    expect(matched.isError).toBeUndefined();
    const text = matched.content.find((item) => item.type === "text");
    expect(text?.type === "text" ? text.text : "").toContain("diffPathSkipped");
    expect(encodePng).not.toHaveBeenCalled();
    expect(existsSync(join(dir, "diff.png"))).toBe(false);
  });
});
