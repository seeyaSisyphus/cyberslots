/**
 * geometry — 视觉转写分块（模拟视觉塔 patch 感知）与区域放大（region）的
 * 纯几何逻辑。无 Electron / Node 依赖，可单测。
 *
 * 设计：
 *  - blockGrid：把超阈值大图切成 cols×rows 网格，按两轴独立取块数，使每块
 *    最长边尽量 ≤ maxBlockSide（避免长截图被迫切正方形块浪费调用）。
 *  - parseRegion：解析视障追问的相对坐标 "x%,y%,w%,h%"（百分比 0–100，可省
 *    %），坐标基于「实际发送给视觉模型的图」（已压缩后），保证所见即所得。
 */

export interface BlockGrid {
  cols: number;
  rows: number;
}

/** 单图最大分块数（超过则等比例放大块尺寸归并），防止超长截屏打爆调用数。 */
export const MAX_BLOCK_CELLS = 9;

/** 分块网格：两轴独立 ceil(w/maxBlockSide)。1×1 返回 null（无需分块）。 */
export function blockGrid(w: number, h: number, maxBlockSide: number): BlockGrid | null {
  if (!(w > 0) || !(h > 0) || !(maxBlockSide > 0)) return null;
  let cols = Math.max(1, Math.ceil(w / maxBlockSide));
  let rows = Math.max(1, Math.ceil(h / maxBlockSide));
  let cells = cols * rows;
  if (cells > MAX_BLOCK_CELLS) {
    // 封顶：按长边比例合并，优先让块接近正方形以保持每块内容完整。
    while (cells > MAX_BLOCK_CELLS && cols > 1 && rows > 1) {
      if (cols >= rows * 1.5) cols = Math.ceil(cols / 2);
      else if (rows >= cols * 1.5) rows = Math.ceil(rows / 2);
      else rows = Math.ceil(rows / 2);
      cells = cols * rows;
    }
    while (cells > MAX_BLOCK_CELLS && cols > 1) {
      cols = Math.ceil(cols / 2);
      cells = cols * rows;
    }
    while (cells > MAX_BLOCK_CELLS && rows > 1) {
      rows = Math.ceil(rows / 2);
      cells = cols * rows;
    }
  }
  if (cols === 1 && rows === 1) return null;
  return { cols, rows };
}

/** 相对行/列位置（跨列）的二维位置名：左上/上中/…/右下。 */
export function blockPositionName(
  col: number,
  row: number,
  cols: number,
  rows: number,
): string {
  const vertical =
    rows <= 1 ? '' : row === 0 ? '上' : row === rows - 1 ? '下' : '中';
  const horizontal =
    cols <= 1 ? '' : col === 0 ? '左' : col === cols - 1 ? '右' : '中';
  if (vertical && horizontal) return horizontal + vertical; // 左+上 → 左上
  return vertical || horizontal || '全图';
}

/** 第 n 块（0-based）的分块标注，作为块转写 prompt 的前缀。 */
export function blockPromptPrefix(index: number, cols: number, rows: number): string {
  const col = index % cols;
  const row = Math.floor(index / cols);
  const pos = blockPositionName(col, row, cols, rows);
  const total = cols * rows;
  const coordinate = `行${row + 1}/${rows}，列${col + 1}/${cols}`;
  return `（这是整图切块的 第 ${index + 1}/${total} 片，位于原图${pos}，${coordinate}。只描述本片内容，坐标/布局相对于本片自身。）\n`;
}

/** 归一化的相对区域（百分比 0–100）。 */
export interface ImageRegion {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 解析 region 字符串："x,y,w,h" 或 "x%,y%,w%,h%"，0–100。
 *  缺省或非法返回 null；值越界截断（不放大），非正尺寸返回 null。 */
export function parseRegion(raw: string): ImageRegion | null {
  const s = (raw ?? '').trim().replace(/%/g, '').toLowerCase();
  if (!s) return null;
  const parts = s.split(/[,，\s]+/).map((p) => Number.parseFloat(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  const [x, y, w, h] = parts as [number, number, number, number];
  if (!(w > 0) || !(h > 0)) return null;
  return {
    x: Math.max(0, Math.min(100, x)),
    y: Math.max(0, Math.min(100, y)),
    w: Math.max(0, Math.min(100 - Math.max(0, Math.min(100, x)), w)),
    h: Math.max(0, Math.min(100 - Math.max(0, Math.min(100, y)), h)),
  };
}

/** 相对百分比 → 像素 Rect（clip 到图内）。 */
export function regionToPixels(
  reg: ImageRegion,
  w: number,
  h: number,
): { x: number; y: number; width: number; height: number } {
  const x = Math.round((reg.x / 100) * w);
  const y = Math.round((reg.y / 100) * h);
  const width = Math.round((reg.w / 100) * w);
  const height = Math.round((reg.h / 100) * h);
  return {
    x,
    y,
    width: Math.min(Math.max(1, width), w - x),
    height: Math.min(Math.max(1, height), h - y),
  };
}
