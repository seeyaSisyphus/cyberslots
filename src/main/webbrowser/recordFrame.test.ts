/**
 * @vitest-environment node
 *
 * 交付裁图「空白帧」判定测试。
 *
 * 这条判据直接决定「6 张白图」还会不会交付给模型：判太松 → 有内容的帧被换成小缩略图
 * （信息降级）；判太紧 → 纯白照样发出去（误导性证据）。故两边都要钉住。
 */

import { describe, expect, it } from 'vitest';

import { looksBlankBitmap, shrinkToDataUrl } from './recordFrame';

/** 造一张纯色 BGRA 位图。 */
const solid = (w: number, h: number, rgba: [number, number, number, number]): Buffer => {
  const b = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) b.set(rgba, i * 4);
  return b;
};

/** 在纯色底上涂一块异色（模拟「白底 + 一个按钮/箭头」）。 */
const withPatch = (
  w: number, h: number,
  base: [number, number, number, number],
  patch: [number, number, number, number],
  patchW: number, patchH: number,
): Buffer => {
  const b = solid(w, h, base);
  for (let y = 0; y < patchH; y++) {
    for (let x = 0; x < patchW; x++) b.set(patch, (y * w + x) * 4);
  }
  return b;
};

describe('looksBlankBitmap', () => {
  it('纯白 / 纯灰底判为空白（实测 231~308 字节 PNG 的形态）', () => {
    expect(looksBlankBitmap(solid(120, 64, [255, 255, 255, 255]))).toBe(true);
    expect(looksBlankBitmap(solid(443, 66, [250, 250, 250, 255]))).toBe(true);
  });

  it('全透明帧也算空白（RGB 恒 0 没有内容）', () => {
    expect(looksBlankBitmap(solid(40, 40, [0, 0, 0, 0]))).toBe(true);
  });

  it('少量异色（抗锯齿边缘 / 光标残留 ≤2%）仍判空白', () => {
    // 60×60 里 1 列异色 ≈ 1.7%
    expect(looksBlankBitmap(withPatch(60, 60, [255, 255, 255, 255], [200, 200, 200, 255], 1, 60))).toBe(true);
  });

  it('负对照：有内容的帧不得判空白（白底 + 一块按钮 / 下拉箭头）', () => {
    expect(looksBlankBitmap(withPatch(60, 60, [255, 255, 255, 255], [120, 120, 120, 255], 20, 20))).toBe(false);
    // 三种以上颜色（文字 + 背景 + 边框）必然有内容
    const b = solid(40, 40, [255, 255, 255, 255]);
    b.set([10, 10, 10, 255], 0);
    b.set([90, 90, 90, 255], 400);
    expect(looksBlankBitmap(b)).toBe(false);
  });

  it('空缓冲 / 非法 bpp 不抛错（截图失败路径要能安全退化）', () => {
    expect(looksBlankBitmap(Buffer.alloc(0))).toBe(true);
    expect(looksBlankBitmap(Buffer.alloc(16), 0)).toBe(true);
  });

  it('大图按步长采样，成本恒定（不因尺寸线性恶化）', () => {
    const big = solid(2000, 1200, [255, 255, 255, 255]);
    expect(looksBlankBitmap(big)).toBe(true);
    // 抹一条横贯全宽的深色（≈0.1%）不应把它判成「有内容」？
    // —— 单行 1/1200 的主色占比 99.9%，仍属空白边缘噪声，判定保持 true
    for (let x = 0; x < 2000; x++) big.set([0, 0, 0, 255], x * 4);
    expect(looksBlankBitmap(big)).toBe(true);
  });
});

describe('shrinkToDataUrl', () => {
  const fake = (w: number, h: number) => {
    const calls: { width: number; height: number }[] = [];
    const img = {
      getSize: () => ({ width: w, height: h }),
      toDataURL: () => 'orig',
      resize: (o: { width: number; height: number }) => {
        calls.push(o);
        return { toDataURL: () => 'small' };
      },
    };
    return { img, calls };
  };

  it('超过长边上限才缩放，且按比例', () => {
    const { img, calls } = fake(400, 100);
    expect(shrinkToDataUrl(img as never, 200)).toBe('small');
    expect(calls[0]).toMatchObject({ width: 200, height: 50 });
  });

  it('已经更小则原样编码（不做无谓重采样）', () => {
    const { img, calls } = fake(120, 40);
    expect(shrinkToDataUrl(img as never, 200)).toBe('orig');
    expect(calls).toHaveLength(0);
  });
});
