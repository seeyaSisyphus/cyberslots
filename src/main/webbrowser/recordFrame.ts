/**
 * recordFrame — 录制帧的判定与缩放（空白帧判定 + 缩略图缩放）。
 *
 * 为什么需要：录制裁图是在**交付时刻**按采集时的 `box` 现场重裁的。下拉项、菜单项、
 * 弹窗按钮这些「点完就收起/关闭」的元素，到交付时原坐标只剩白底 —— 实测 6 步里 3 张
 * 纯白、2 张只剩一个下拉箭头（443×66 的 PNG 只有 308 字节，就是整块单色的特征）。
 *
 * 这类图对模型是**误导性信息**（看起来像「这里本来什么都没有」），比不附图更糟。
 * 判定放在这里是为了可单测：主进程只负责「判到空白就退回采集时刻的缩略图 / 不附图」。
 *
 * 缩放同在此处：`recordThumb` 原来把 resize 的 4 条语句写在 service 里，属于纯图像处理、
 * 与宿主无关 —— 搬出来既省 service 的体量棘轮，也让「≤N px 长边」的口径可测。
 */

import type { NativeImage } from 'electron';

/** 判定为空白时允许的「主色占比」下限：98%（留 2% 给抗锯齿边缘/光标残留）。 */
const BLANK_DOMINANCE = 0.98;
/** 最多采样多少个像素（大图按步长抽，成本恒定）。 */
const MAX_SAMPLES = 4096;
/** 颜色量化位数：每通道右移 4 位（16 级），把压缩噪声并在同一格。 */
const QUANT_SHIFT = 4;

/**
 * BGRA/RGBA 位图是否「基本单色」（空白帧）。
 *
 * 判据：量化后不同颜色 ≤ 2 种，且主色占比 ≥ 98%。
 * - 纯白/纯灰底 → 1 种颜色 → 空白；
 * - 「左白 + 右灰块 + 下拉箭头」这类仍有内容的帧 → 主色占比低于阈值 → **不算空白**
 *   （它确实有信息，不该被丢掉）。
 *
 * @param bitmap `NativeImage.toBitmap()` 的原始 BGRA 缓冲（Electron 恒 4 字节/像素）
 * @param bpp    每像素字节数（默认 4；24 位 BMP 场景可传 3）
 */
export function looksBlankBitmap(bitmap: Buffer | Uint8Array, bpp = 4): boolean {
  const step = bpp <= 0 ? 4 : bpp;
  const pixels = Math.floor(bitmap.length / step);
  if (pixels <= 0) return true;
  const stride = Math.max(1, Math.floor(pixels / MAX_SAMPLES));
  const counts = new Map<number, number>();
  let sampled = 0;
  for (let i = 0; i < pixels; i += stride) {
    const o = i * step;
    // 通道顺序无关（只做「是否同色」统计），但 alpha 必须排除：全透明图的 RGB 恒 0
    const key = ((bitmap[o]! >> QUANT_SHIFT) << 8) | ((bitmap[o + 1]! >> QUANT_SHIFT) << 4) | (bitmap[o + 2]! >> QUANT_SHIFT);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    sampled++;
  }
  if (sampled === 0) return true;
  if (counts.size === 1) return true;
  if (counts.size > 2) return false;
  let top = 0;
  for (const n of counts.values()) if (n > top) top = n;
  return top / sampled >= BLANK_DOMINANCE;
}

/** 长边缩到 `maxEdge` 之内的 data URL（已经更小则原样编码）。 */
export function shrinkToDataUrl(img: NativeImage, maxEdge: number): string {
  const size = img.getSize();
  const scale = maxEdge / Math.max(size.width, size.height, 1);
  if (scale >= 1) return img.toDataURL();
  return img.resize({
    width: Math.max(1, Math.round(size.width * scale)),
    height: Math.max(1, Math.round(size.height * scale)),
    quality: 'good',
  }).toDataURL();
}
