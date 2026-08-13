import { describe, expect, it } from 'vitest';
import { dominantColor, hexToRgb, neighborhoodAverage, palette, pixelAt, rgbToHex, type RGB } from './color';

/** 构造 BGRA 位图（rows[y][x] = RGB，alpha 全 255）。 */
function makeBitmap(rows: RGB[][]): { bmp: Uint8Array; width: number; height: number; channels: number } {
  const height = rows.length;
  const width = rows[0]!.length;
  const channels = 4;
  const bmp = new Uint8Array(width * height * channels);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const { r, g, b } = rows[y]![x]!;
      const off = (y * width + x) * channels;
      bmp[off] = b; // B
      bmp[off + 1] = g; // G
      bmp[off + 2] = r; // R
      bmp[off + 3] = 255; // A
    }
  }
  return { bmp, width, height, channels };
}

/** 单色 W×H 图。 */
function solid(rgb: RGB, width = 4, height = 3): ReturnType<typeof makeBitmap> {
  return makeBitmap(Array.from({ length: height }, () => Array.from({ length: width }, () => rgb)));
}

describe('pixelAt 字节序（BGRA）', () => {
  it('读纯红像素返回精确 rgb', () => {
    const { bmp, width, height, channels } = solid({ r: 255, g: 0, b: 0 });
    expect(pixelAt(bmp, width, height, channels, 0, 0)).toEqual({ r: 255, g: 0, b: 0 });
  });

  it('读纯蓝像素返回精确 rgb', () => {
    const img = makeBitmap([
      [{ r: 0, g: 0, b: 255 }, { r: 0, g: 255, b: 0 }],
    ]);
    expect(pixelAt(img.bmp, img.width, img.height, img.channels, 1, 0)).toEqual({ r: 0, g: 255, b: 0 });
  });

  it('越界返回 null', () => {
    const img = solid({ r: 0, g: 0, b: 0 }, 2, 2);
    expect(pixelAt(img.bmp, img.width, img.height, img.channels, 2, 0)).toBeNull();
    expect(pixelAt(img.bmp, img.width, img.height, img.channels, -1, 0)).toBeNull();
    expect(pixelAt(img.bmp, img.width, img.height, img.channels, 0, 2)).toBeNull();
  });
});

describe('rgbToHex / hexToRgb', () => {
  it('黑白红', () => {
    expect(rgbToHex({ r: 0, g: 0, b: 0 })).toBe('#000000');
    expect(rgbToHex({ r: 255, g: 255, b: 255 })).toBe('#FFFFFF');
    expect(rgbToHex({ r: 255, g: 0, b: 0 })).toBe('#FF0000');
    expect(rgbToHex({ r: 59, g: 130, b: 246 })).toBe('#3B82F6');
  });

  it('hexToRgb 往返 + 非法', () => {
    expect(hexToRgb('#3B82F6')).toEqual({ r: 59, g: 130, b: 246 });
    expect(hexToRgb('3b82f6')).toEqual({ r: 59, g: 130, b: 246 });
    expect(hexToRgb('red')).toBeNull();
    expect(hexToRgb('#FFF')).toBeNull();
  });
});

describe('neighborhoodAverage', () => {
  it('纯色图邻域均值 = 原色', () => {
    const img = solid({ r: 100, g: 150, b: 200 });
    const avg = neighborhoodAverage(img.bmp, img.width, img.height, img.channels, 1, 1);
    expect(avg!.r).toBeCloseTo(100);
    expect(avg!.g).toBeCloseTo(150);
    expect(avg!.b).toBeCloseTo(200);
  });

  it('边缘邻域跳过越界像素仍返回均值', () => {
    const img = solid({ r: 10, g: 20, b: 30 }, 2, 2);
    const avg = neighborhoodAverage(img.bmp, img.width, img.height, img.channels, 0, 0);
    expect(avg).not.toBeNull();
    expect(avg!.r).toBeCloseTo(10);
  });
});

describe('dominantColor / palette', () => {
  it('纯色图主色 = 原色且 ratio≈1', () => {
    const img = solid({ r: 255, g: 0, b: 0 });
    const dom = dominantColor(img.bmp, img.width, img.height, img.channels);
    expect(dom).not.toBeNull();
    expect(dom!.hex).toBe('#FF0000');
    expect(dom!.ratio).toBeCloseTo(1, 5);
  });

  it('多色调色板按占比降序 + 封顶', () => {
    const img = makeBitmap([
      [{ r: 255, g: 0, b: 0 }, { r: 255, g: 0, b: 0 }],
      [{ r: 0, g: 0, b: 255 }, { r: 0, g: 255, b: 0 }],
    ]);
    const pal = palette(img.bmp, img.width, img.height, img.channels, undefined, 3);
    expect(pal.length).toBe(3);
    expect(pal[0]!.hex).toBe('#FF0000');
    expect(pal[0]!.ratio).toBeCloseTo(0.5, 5);
    expect(pal[1]!.ratio).toBeCloseTo(0.25, 5);
  });

  it('minRatio 丢噪声色', () => {
    const img = makeBitmap([
      [{ r: 255, g: 0, b: 0 }, { r: 255, g: 0, b: 0 }],
      [{ r: 255, g: 0, b: 0 }, { r: 0, g: 0, b: 255 }],
    ]);
    const pal = palette(img.bmp, img.width, img.height, img.channels, undefined, 6, 0.3);
    expect(pal.length).toBe(1); // 蓝色占比 0.25 < 0.3 被丢弃
    expect(pal[0]!.hex).toBe('#FF0000');
  });

  it('区域 rect 只统计指定范围', () => {
    const img = makeBitmap([
      [{ r: 255, g: 0, b: 0 }, { r: 0, g: 0, b: 255 }],
      [{ r: 0, g: 0, b: 255 }, { r: 0, g: 0, b: 255 }],
    ]);
    const dom = dominantColor(img.bmp, img.width, img.height, img.channels, { x: 1, y: 0, width: 1, height: 2 });
    expect(dom!.hex).toBe('#0000FF');
  });
});
