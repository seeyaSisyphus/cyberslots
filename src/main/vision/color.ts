/**
 * color — 视觉 MCP 确定性颜色采样纯函数。
 * 无 Electron / Node 依赖（接收裸 bitmap 字节），vitest 直测。
 *
 * bitmap 来自 Electron `nativeImage.toBitmap()`：Windows 下为 BGRA/BGR 字节序
 * （通道序：offset+0=B, +1=G, +2=R, +3=A（若 4 通道）），与
 * `computer/screenDiff.ts` 的 sampleBitmap 约定一致。
 *
 * 设计原则（感知/测量分离）：颜色是像素值，属于「测量」——由本模块确定性
 * 读取，绝不交给视觉模型「猜」。像素级 100% 精确、零幻觉、零 API 消耗。
 */

export interface RGB {
  r: number;
  g: number;
  b: number;
}

export interface DominantColor {
  rgb: RGB;
  hex: string;
  /** 该主色像素占有效像素的比例（0–1）。 */
  ratio: number;
}

export interface PaletteColor {
  rgb: RGB;
  hex: string;
  ratio: number;
}

/** 图像像素矩形（与 geometry 的像素 Rect 语义一致）。 */
export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 读取 (x,y) 处像素颜色（BGRA 字节序读取）。越界 / 通道不足返回 null。 */
export function pixelAt(
  bmp: Uint8Array,
  width: number,
  height: number,
  channels: number,
  x: number,
  y: number,
  stride: number = width * channels,
): RGB | null {
  if (!(width > 0) || !(height > 0) || channels < 3) return null;
  if (x < 0 || y < 0 || x >= width || y >= height) return null;
  const off = y * stride + x * channels;
  if (off + 2 >= bmp.length) return null;
  return { r: bmp[off + 2]!, g: bmp[off + 1]!, b: bmp[off]! };
}

/** RGB → 大写 '#RRGGBB'（分量 clamp 到 0–255 后四舍五入）。 */
export function rgbToHex(rgb: RGB): string {
  const h = (n: number): string =>
    Math.max(0, Math.min(255, Math.round(n)))
      .toString(16)
      .padStart(2, '0');
  return `#${h(rgb.r)}${h(rgb.g)}${h(rgb.b)}`.toUpperCase();
}

/** '#RRGGBB' 或 'RRGGBB' → RGB；非法返回 null。 */
export function hexToRgb(hex: string): RGB | null {
  const m = /^#?([0-9a-fA-F]{6})$/.exec((hex ?? '').trim());
  if (!m) return null;
  const v = parseInt(m[1]!, 16);
  return { r: (v >> 16) & 0xff, g: (v >> 8) & 0xff, b: v & 0xff };
}

/** (x,y) 周围 (2r+1)² 邻域均值（越界像素跳过；抗 JPEG 边缘/抗锯齿噪声）。
 *  默认 3×3（radius=1）。邻域全越界返回 null。 */
export function neighborhoodAverage(
  bmp: Uint8Array,
  width: number,
  height: number,
  channels: number,
  x: number,
  y: number,
  radius = 1,
): RGB | null {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      const p = pixelAt(bmp, width, height, channels, x + dx, y + dy);
      if (!p) continue;
      r += p.r;
      g += p.g;
      b += p.b;
      n++;
    }
  }
  if (!n) return null;
  return { r: r / n, g: g / n, b: b / n };
}

/** 把 rect clamp 到图像范围内（缺省为整图）。 */
function resolveRect(width: number, height: number, rect?: PixelRect): PixelRect {
  if (!rect) return { x: 0, y: 0, width, height };
  const x = Math.max(0, Math.min(width - 1, Math.round(rect.x)));
  const y = Math.max(0, Math.min(height - 1, Math.round(rect.y)));
  const right = Math.max(x + 1, Math.min(width, Math.round(rect.x + rect.width)));
  const bottom = Math.max(y + 1, Math.min(height, Math.round(rect.y + rect.height)));
  return { x, y, width: right - x, height: bottom - y };
}

interface Bucket {
  key: number;
  r: number;
  g: number;
  b: number;
  count: number;
}

/** 4-bit/通道直方图（16³ = 4096 桶）。channels ≥ 4 时跳过 alpha=0 的透明
 *  像素（透明区不污染主色统计）。返回桶列表与有效像素总数。 */
function buildHistogram(
  bmp: Uint8Array,
  width: number,
  height: number,
  channels: number,
  rect?: PixelRect,
): { buckets: Bucket[]; total: number } {
  const r = resolveRect(width, height, rect);
  const stride = width * channels;
  const map = new Map<number, Bucket>();
  let total = 0;
  for (let y = r.y; y < r.y + r.height; y++) {
    for (let x = r.x; x < r.x + r.width; x++) {
      const off = y * stride + x * channels;
      if (off + 2 >= bmp.length) continue;
      if (channels >= 4 && bmp[off + 3] === 0) continue; // 透明像素跳过
      const b = bmp[off]!;
      const g = bmp[off + 1]!;
      const rv = bmp[off + 2]!;
      const key = ((rv >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      let bucket = map.get(key);
      if (!bucket) {
        bucket = { key, r: 0, g: 0, b: 0, count: 0 };
        map.set(key, bucket);
      }
      bucket.r += rv;
      bucket.g += g;
      bucket.b += b;
      bucket.count++;
      total++;
    }
  }
  return { buckets: [...map.values()], total };
}

/** 区域主色：最高频桶内所有像素的平均 RGB（消除 4-bit 量化误差），附占比。
 *  空区域（或全透明）返回 null。 */
export function dominantColor(
  bmp: Uint8Array,
  width: number,
  height: number,
  channels: number,
  rect?: PixelRect,
): DominantColor | null {
  const { buckets, total } = buildHistogram(bmp, width, height, channels, rect);
  if (!total) return null;
  let best: Bucket | null = null;
  for (const bucket of buckets) {
    if (!best || bucket.count > best.count) best = bucket;
  }
  const rgb: RGB = {
    r: best!.r / best!.count,
    g: best!.g / best!.count,
    b: best!.b / best!.count,
  };
  return { rgb, hex: rgbToHex(rgb), ratio: best!.count / total };
}

/** 区域调色板：按占比降序取 top-N 桶（每桶平均 RGB 还原），低于 minRatio
 *  的噪声色丢弃。空区域返回空数组。 */
export function palette(
  bmp: Uint8Array,
  width: number,
  height: number,
  channels: number,
  rect?: PixelRect,
  maxColors = 6,
  minRatio = 0.01,
): PaletteColor[] {
  const { buckets, total } = buildHistogram(bmp, width, height, channels, rect);
  if (!total) return [];
  const sorted = buckets.sort((a, b) => b.count - a.count);
  const out: PaletteColor[] = [];
  for (const bucket of sorted) {
    if (out.length >= maxColors) break;
    const ratio = bucket.count / total;
    if (ratio < minRatio) break;
    const rgb: RGB = { r: bucket.r / bucket.count, g: bucket.g / bucket.count, b: bucket.b / bucket.count };
    out.push({ rgb, hex: rgbToHex(rgb), ratio });
  }
  return out;
}
