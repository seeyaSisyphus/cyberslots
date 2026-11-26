/**
 * screenDiff 纯函数单测：固定网格亮度采样（样本数/通道/stride/局部变化定位）
 * 与 diffPercent 平均绝对差百分比（边界：空样本、长度不一致、满量程反转）。
 */

import { describe, expect, it } from 'vitest';

import { diffPercent, hasVisualChange, isBlankSample, sampleBitmap } from './screenDiff';

/** 造一幅 channels 通道的纯色位图（bgr 按 BGR(A) 字节序，alpha 通道留 0）。 */
function solidBitmap(width: number, height: number, channels: number, bgr: [number, number, number]): Buffer {
  const bmp = Buffer.alloc(width * height * channels);
  for (let i = 0; i < width * height; i++) {
    bmp[i * channels] = bgr[0];
    bmp[i * channels + 1] = bgr[1];
    bmp[i * channels + 2] = bgr[2];
  }
  return bmp;
}

describe('sampleBitmap 网格亮度采样', () => {
  it('纯黑/纯白 BGRA → 全 0 / 全 255；样本数 = min(32,w) × min(32,h)', () => {
    const black = sampleBitmap(solidBitmap(100, 50, 4, [0, 0, 0]), 100, 50, 4);
    expect(black.length).toBe(32 * 32);
    expect([...black].every((v) => v === 0)).toBe(true);

    const white = sampleBitmap(solidBitmap(100, 50, 4, [255, 255, 255]), 100, 50, 4);
    expect([...white].every((v) => v === 255)).toBe(true);

    // 小于网格尺寸的图：样本数按实际边长收缩
    const tiny = sampleBitmap(solidBitmap(4, 2, 4, [255, 255, 255]), 4, 2, 4);
    expect(tiny.length).toBe(4 * 2);
    expect([...tiny].every((v) => v === 255)).toBe(true);
  });

  it('局部亮块只影响覆盖到的网格样本（非全亮也非全暗）', () => {
    const width = 64;
    const height = 64;
    const channels = 4;
    const bmp = solidBitmap(width, height, channels, [0, 0, 0]);
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        const off = (y * width + x) * channels;
        bmp[off] = 255;
        bmp[off + 1] = 255;
        bmp[off + 2] = 255;
      }
    }
    const s = sampleBitmap(bmp, width, height, channels);
    const lit = [...s].filter((v) => v === 255).length;
    expect(lit).toBeGreaterThan(0);
    expect(lit).toBeLessThan(s.length);
  });

  it('stride 大于 width*channels（行对齐填充）时按 stride 寻址', () => {
    const width = 40;
    const height = 4;
    const channels = 3;
    const stride = width * channels + 8; // 每行 8 字节填充（填充字节留 0 干扰）
    const bmp = Buffer.alloc(stride * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const off = y * stride + x * channels;
        bmp[off] = 255;
        bmp[off + 1] = 255;
        bmp[off + 2] = 255;
      }
    }
    const s = sampleBitmap(bmp, width, height, channels, stride);
    expect([...s].every((v) => v === 255)).toBe(true);
  });
});

describe('diffPercent 平均绝对差百分比', () => {
  it('完全一致 → 0；黑白满量程反转 → 100', () => {
    const a = new Uint8Array([0, 10, 20, 30]);
    expect(diffPercent(a, new Uint8Array([0, 10, 20, 30]))).toBe(0);
    expect(diffPercent(new Uint8Array([0, 0, 0, 0]), new Uint8Array([255, 255, 255, 255]))).toBe(100);
  });

  it('平均绝对差占 255 的百分比（对称、与样本顺序无关）', () => {
    const pct = diffPercent(new Uint8Array([0, 100]), new Uint8Array([100, 0]));
    expect(pct).toBeCloseTo((100 / 255) * 100, 5);
    // 与全帧反转 47.1% 对齐（写后验证阈值 2% 的量级见）
    const frame = (v: number) => new Uint8Array(16).fill(v);
    expect(diffPercent(frame(100), frame(220))).toBeCloseTo(47.1, 1);
    expect(diffPercent(frame(220), frame(221))).toBeCloseTo(0.4, 1);
  });

  it('长度不一致按较短者比对；空样本 → 0', () => {
    expect(diffPercent(new Uint8Array([0, 0, 0]), new Uint8Array([255]))).toBe(100);
    expect(diffPercent(new Uint8Array([]), new Uint8Array([255]))).toBe(0);
    expect(diffPercent(new Uint8Array([]), new Uint8Array([]))).toBe(0);
  });
});

describe('hasVisualChange 与 isBlankSample（局部交互灵敏度与瞬态全黑过滤）', () => {
  it('局部 2 个网格变动 ≥14（全局平均远低于 0.8%）仍判定为有变化', () => {
    const prev = new Uint8Array(1024).fill(120);
    const next = new Uint8Array(1024).fill(120);
    next[10] = 160;
    next[11] = 160;
    expect(diffPercent(prev, next)).toBeLessThan(0.1);
    expect(hasVisualChange(prev, next)).toBe(true);
  });

  it('单点微小噪声判定为无变化', () => {
    const prev = new Uint8Array(1024).fill(120);
    const next = new Uint8Array(1024).fill(120);
    next[10] = 123;
    expect(hasVisualChange(prev, next)).toBe(false);
  });

  it('isBlankSample 识别全黑瞬态毛刺帧而不误伤正常暗色界面', () => {
    expect(isBlankSample(new Uint8Array(64).fill(0))).toBe(true);
    expect(isBlankSample(new Uint8Array(64).fill(2))).toBe(true);
    const darkUi = new Uint8Array(64).fill(20);
    darkUi[0] = 180;
    expect(isBlankSample(darkUi)).toBe(false);
  });
});
