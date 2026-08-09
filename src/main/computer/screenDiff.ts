/**
 * 写后自动验证（screen diff）—— 纯函数、无 electron 依赖（vitest 直测）。
 *
 * 思路：每次写动作成功后复用截图路径取最新帧，nativeImage.toBitmap() 原始
 * 像素按固定网格采样亮度（32×32 = 1024 个样本，比对成本可忽略），与上一帧
 * 采样求平均绝对差占 255 的百分比 —— 量化「这一动作到底改变了屏幕没有」。
 * 几乎无变化（<2%）时提示动作可能未生效（点错窗口/被锁屏丢弃等）。
 *
 * 采样数据只存内存最后一帧（ComputerService 字段），不落盘。
 */

/** 采样网格每边点数上限（实际点数 = min(GRID, 边长)）。 */
const GRID = 32;

/**
 * 按固定网格采样位图亮度（BGR/BGRA 字节序 —— nativeImage.toBitmap 的格式；
 * 通道序只影响 R/B 权重互换，对差值比对无实质影响）。
 * @param bmp 原始像素缓冲。
 * @param width 图像宽（px）。
 * @param height 图像高（px）。
 * @param channels 每像素通道数（≥3）。
 * @param stride 每行字节数（缺省 width*channels，紧凑排列）。
 * @returns 亮度样本数组（0-255），长度 = min(GRID,width) × min(GRID,height)。
 */
export function sampleBitmap(
  bmp: Buffer,
  width: number,
  height: number,
  channels: number,
  stride: number = width * channels,
): Uint8Array {
  const cols = Math.max(1, Math.min(GRID, Math.floor(width)));
  const rows = Math.max(1, Math.min(GRID, Math.floor(height)));
  const out = new Uint8Array(cols * rows);
  let i = 0;
  for (let gy = 0; gy < rows; gy++) {
    // 取每个网格单元的中心像素（均匀覆盖整幅画面）。
    const y = Math.min(height - 1, Math.floor(((gy + 0.5) * height) / rows));
    for (let gx = 0; gx < cols; gx++) {
      const x = Math.min(width - 1, Math.floor(((gx + 0.5) * width) / cols));
      const off = y * stride + x * channels;
      const b = bmp[off] ?? 0;
      const g = bmp[off + 1] ?? 0;
      const r = bmp[off + 2] ?? 0;
      out[i++] = Math.round(0.114 * b + 0.587 * g + 0.299 * r);
    }
  }
  return out;
}

/**
 * 两次采样的平均绝对亮度差，占满量程 255 的百分比（0 = 完全一致，
 * 100 = 每样本反转）。长度不一致时按较短者比对；空样本返回 0。
 */
export function diffPercent(prev: Uint8Array, next: Uint8Array): number {
  const n = Math.min(prev.length, next.length);
  if (n === 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += Math.abs(prev[i]! - next[i]!);
  return (sum / n / 255) * 100;
}
