import { describe, expect, it } from "vitest";

import {
  compareVisualImages,
  VISUAL_COMPARE_MAX_PIXELS,
  type BitmapImage,
  type SnapshotBoxEntry,
} from "./visualDiffEngine";

function blankImage(width: number, height: number, bgra: readonly [number, number, number, number]): BitmapImage {
  const buf = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const pos = i * 4;
    buf[pos] = bgra[0];
    buf[pos + 1] = bgra[1];
    buf[pos + 2] = bgra[2];
    buf[pos + 3] = bgra[3];
  }
  return { width, height, bitmap: buf };
}

function setPixel(img: BitmapImage, x: number, y: number, bgra: readonly [number, number, number, number]): void {
  const pos = (y * img.width + x) * 4;
  img.bitmap[pos] = bgra[0];
  img.bitmap[pos + 1] = bgra[1];
  img.bitmap[pos + 2] = bgra[2];
  img.bitmap[pos + 3] = bgra[3];
}

describe("visualDiffEngine", () => {
  it("区分 match / different / dimension-mismatch 并包含透明通道差异", () => {
    const base: BitmapImage = {
      width: 2,
      height: 1,
      bitmap: Buffer.from([10, 20, 30, 255, 255, 255, 255, 255]),
    };
    const same: BitmapImage = {
      width: 2,
      height: 1,
      bitmap: Buffer.from([10, 20, 30, 255, 255, 255, 255, 255]),
    };
    expect(compareVisualImages(base, same, 0)).toMatchObject({
      status: "match",
      matched: true,
      diffPixels: 0,
      diffRatio: 0,
    });

    const alphaChanged: BitmapImage = {
      width: 2,
      height: 1,
      bitmap: Buffer.from([10, 20, 30, 255, 255, 255, 255, 0]),
    };
    const res = compareVisualImages(base, alphaChanged, 0.1);
    expect(res.status).toBe("different");
    expect(res.diffPixels).toBe(1);
    expect([...res.diff!.bitmap.slice(4, 8)]).toEqual([0, 0, 255, 255]);

    expect(compareVisualImages(base, { width: 1, height: 1, bitmap: Buffer.from([10, 20, 30, 255]) }, 0)).toMatchObject({
      status: "dimension-mismatch",
      matched: false,
      totalPixels: 0,
    });
  });

  it("在 3x3 邻域抗锯齿过滤开关下区分锯齿过渡像素与硬差像素", () => {
    // 构造 6x6 图：左侧 (x<=2) 纯黑，右侧 (x>=4) 纯白，中间 x=3,y=2 模拟抗锯齿灰度像素变化。
    const base = blankImage(6, 6, [0, 0, 0, 255]);
    const cur = blankImage(6, 6, [0, 0, 0, 255]);
    for (let y = 0; y < 6; y++) {
      for (let x = 3; x < 6; x++) {
        setPixel(base, x, y, [255, 255, 255, 255]);
        setPixel(cur, x, y, [255, 255, 255, 255]);
      }
    }
    // 在边沿 (2,2) 设置灰度过渡变化：一侧有大量黑 sibling、另一侧有大量白 sibling。
    setPixel(base, 2, 2, [80, 80, 80, 255]);
    setPixel(cur, 2, 2, [200, 200, 200, 255]);

    const filtered = compareVisualImages(base, cur, { threshold: 0.05, ignoreAntialiasing: true });
    expect(filtered.matched).toBe(true);
    expect(filtered.diffPixels).toBe(0);
    expect(filtered.aaPixels).toBe(1);

    const unfiltered = compareVisualImages(base, cur, { threshold: 0.05, ignoreAntialiasing: false });
    expect(unfiltered.matched).toBe(false);
    expect(unfiltered.diffPixels).toBe(1);
    expect(unfiltered.aaPixels).toBeUndefined();
  });

  it("mask 区域排除差异像素，Top-5 diffRegions 按面积排序并归因到 snapshotBoxes", () => {
    const base = blankImage(80, 40, [240, 240, 240, 255]);
    const cur = blankImage(80, 40, [240, 240, 240, 255]);

    // 区域 A (masked): x=2..5, y=2..5 (应被 mask 忽略)
    for (let y = 2; y <= 5; y++) {
      for (let x = 2; x <= 5; x++) setPixel(cur, x, y, [0, 0, 255, 255]);
    }
    // 区域 B (大差异): x=40..44, y=20..24 (25 px)
    for (let y = 20; y <= 24; y++) {
      for (let x = 40; x <= 44; x++) setPixel(cur, x, y, [255, 0, 0, 255]);
    }
    // 区域 C (小差异): x=20..21, y=5..6 (4 px)
    for (let y = 5; y <= 6; y++) {
      for (let x = 20; x <= 21; x++) setPixel(cur, x, y, [255, 0, 0, 255]);
    }
    // 额外 4 个相距较远的孤立差异块测试 Top-5 截断
    for (const [bx, by] of [
      [0, 35],
      [25, 35],
      [60, 35],
      [75, 5],
    ] as const) {
      setPixel(cur, bx, by, [0, 255, 0, 255]);
    }

    const boxes = new Map<number, SnapshotBoxEntry>([
      [1, { x: 0, y: 0, width: 100, height: 100, role: "generic", name: "root" }],
      [7, { x: 18, y: 8, width: 12, height: 10, role: "button", name: "Submit" }],
    ]);

    const res = compareVisualImages(base, cur, {
      threshold: 0.05,
      mask: [{ x: 2, y: 2, width: 4, height: 4 }],
      snapshotBoxes: boxes,
      clipOffset: { x: 0, y: 0 },
      scaleX: 2,
      scaleY: 2,
    });

    expect(res.matched).toBe(false);
    expect(res.maskedPixels).toBe(16);
    expect(res.diffPixels).toBe(25 + 4 + 4);
    expect(res.diffRegions).toHaveLength(5);
    expect(res.diffRegions![0]).toMatchObject({ x: 40, y: 20, width: 5, height: 5, diffPixels: 25 });
    // Pixel (40,20,5x5) at scale 2x2 => CSS (20,10,2.5x2.5) overlaps uid=7 (Submit) completely!
    expect(res.diffRegions![0]!.elements?.[0]).toMatchObject({
      uid: 7,
      role: "button",
      name: "Submit",
      overlapRatio: 1,
    });
  });

  it("像素或缓冲区超限抛出显式错误", () => {
    expect(() =>
      compareVisualImages(
        { width: VISUAL_COMPARE_MAX_PIXELS + 1, height: 1, bitmap: Buffer.alloc(0) },
        { width: VISUAL_COMPARE_MAX_PIXELS + 1, height: 1, bitmap: Buffer.alloc(0) },
      ),
    ).toThrow("IMAGE_TOO_LARGE");

    expect(() =>
      compareVisualImages(
        { width: 2, height: 2, bitmap: Buffer.alloc(4) },
        { width: 2, height: 2, bitmap: Buffer.alloc(16) },
      ),
    ).toThrow("IMAGE_DECODE_FAILED");
  });
});


describe("visualDiffEngine (English localization)", () => {
  it("formats decode mismatch errors in English without CJK when opts.lang is en", () => {
    try {
      compareVisualImages(
        { width: 2, height: 2, bitmap: Buffer.alloc(4) },
        { width: 2, height: 2, bitmap: Buffer.alloc(16) },
        { lang: "en" },
      );
      throw new Error("expected error");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).toContain("IMAGE_DECODE_FAILED");
      expect(msg).not.toMatch(/[\u4e00-\u9fff]/);
    }
  });
});
