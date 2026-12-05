import { describe, expect, it } from "vitest";
import type { Page } from "playwright-core";

import { FakePage } from "./__fixtures__/fakePage";
import {
  computeInlinePreviewSize,
  INLINE_PREVIEW_MAX_DIM,
  sampleBgraBitmap,
  waitForFiniteAnimations,
} from "./pixelSample";

describe("pixelSample (B-09 / B-13)", () => {
  it("computeInlinePreviewSize 将超限长边等比缩放到 1568px，未超限保持原样", () => {
    expect(INLINE_PREVIEW_MAX_DIM).toBe(1568);
    expect(computeInlinePreviewSize(1280, 720)).toEqual({
      width: 1280,
      height: 720,
      resized: false,
      scaleFactor: 1,
    });
    expect(computeInlinePreviewSize(3136, 1568)).toEqual({
      width: 1568,
      height: 784,
      resized: true,
      scaleFactor: 0.5,
    });
    expect(computeInlinePreviewSize(1000, 3136)).toEqual({
      width: 500,
      height: 1568,
      resized: true,
      scaleFactor: 0.5,
    });
    expect(computeInlinePreviewSize(0, 100)).toEqual({
      width: 0,
      height: 100,
      resized: false,
      scaleFactor: 1,
    });
  });

  it("sampleBgraBitmap 按 Electron BGRA [B,G,R,A] 通道序采样像素并校验边界", () => {
    // 2x2 bitmap:
    // (0,0) = B=0x10, G=0x40, R=0xc0, A=0xff -> #c04010
    // (1,0) = B=0xff, G=0x00, R=0x00, A=0x80 -> #0000ff (纯蓝，若错当 RGBA 会误报 #ff0000)
    // (0,1) = B=0x00, G=0xff, R=0x00, A=0xff -> #00ff00
    // (1,1) = B=0x00, G=0x00, R=0xff, A=0xff -> #ff0000
    const data = Uint8Array.from([
      0x10, 0x40, 0xc0, 0xff,
      0xff, 0x00, 0x00, 0x80,
      0x00, 0xff, 0x00, 0xff,
      0x00, 0x00, 0xff, 0xff,
    ]);

    const out = sampleBgraBitmap({ width: 2, height: 2, bitmap: data }, [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 0, y: 1 },
      { x: 1, y: 1 },
      { x: 2, y: 0 },
      { x: -1, y: 0 },
      { x: Number.NaN, y: 0 },
    ]);

    expect(out[0]).toEqual({
      x: 0,
      y: 0,
      inBounds: true,
      r: 0xc0,
      g: 0x40,
      b: 0x10,
      a: 0xff,
      hex: "#c04010",
      luma: Math.round((0.299 * 0xc0 + 0.587 * 0x40 + 0.114 * 0x10) * 100) / 100,
    });
    expect(out[1]).toMatchObject({ x: 1, y: 0, inBounds: true, r: 0, g: 0, b: 255, a: 0x80, hex: "#0000ff" });
    expect(out[2]).toMatchObject({ x: 0, y: 1, inBounds: true, hex: "#00ff00" });
    expect(out[3]).toMatchObject({ x: 1, y: 1, inBounds: true, r: 255, g: 0, b: 0, hex: "#ff0000" });
    expect(out[4]).toEqual({ x: 2, y: 0, inBounds: false });
    expect(out[5]).toEqual({ x: -1, y: 0, inBounds: false });
    expect(out[6]).toEqual({ x: Number.NaN, y: 0, inBounds: false });
  });

  it("waitForFiniteAnimations 等待有限动画收敛并跳过 Infinity 无限循环动画，不因未解决循环阻塞", async () => {
    const infiniteAnim = {
      playState: "running",
      effect: { getComputedTiming: () => ({ iterations: Infinity, duration: 1000 }) },
      finished: new Promise(() => undefined),
    };
    const finiteSettledAnim = {
      playState: "running",
      effect: { getComputedTiming: () => ({ iterations: 1, duration: 150 }) },
      finished: Promise.resolve(),
    };
    const pageSettled = new FakePage("anim-settled", {
      evaluate: (fn) => {
        if (typeof fn === "string" && fn.includes("getAnimations")) {
          const fakeDoc = { getAnimations: () => [infiniteAnim, finiteSettledAnim] };
          return new Function("document", `return (${fn});`)(fakeDoc);
        }
        return undefined;
      },
    });
    const res1 = await waitForFiniteAnimations(pageSettled as unknown as Page, 400);
    expect(res1).toMatchObject({
      settled: true,
      totalCount: 2,
      remainingFinite: 0,
      skippedInfinite: 1,
    });

    const stuckFiniteAnim = {
      playState: "running",
      effect: { getComputedTiming: () => ({ iterations: 2, duration: 1000 }) },
      finished: new Promise(() => undefined),
    };
    const pageTimeout = new FakePage("anim-timeout", {
      evaluate: (fn) => {
        if (typeof fn === "string" && fn.includes("getAnimations")) {
          const fakeDoc = { getAnimations: () => [infiniteAnim, stuckFiniteAnim] };
          return new Function("document", `return (${fn});`)(fakeDoc);
        }
        return undefined;
      },
    });
    const res2 = await waitForFiniteAnimations(pageTimeout as unknown as Page, 60);
    expect(res2).toMatchObject({
      settled: false,
      totalCount: 2,
      remainingFinite: 1,
      skippedInfinite: 1,
    });
  });
});
