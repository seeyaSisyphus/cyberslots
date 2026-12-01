/**
 * 纯跨平台视觉像素比对核心（YIQ 感知色差 + 3x3 抗锯齿过滤 + 遮罩区域 + 差异聚类与元素归因）。
 * 零 Node / Electron / Playwright 依赖，输入位图为 BGRA 字节序 Uint8Array。
 */

export const VISUAL_COMPARE_MAX_IMAGE_BYTES = 32 * 1024 * 1024;
export const VISUAL_COMPARE_MAX_PIXELS = 4_194_304;

export interface BitmapImageLike {
  width: number;
  height: number;
  bitmap: Uint8Array;
}

export interface VisualMaskRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SnapshotBoxEntry {
  x: number;
  y: number;
  width: number;
  height: number;
  role?: string;
  name?: string;
}

export interface DiffRegionAttribution {
  uid: number;
  role?: string;
  name?: string;
  overlapRatio: number;
}

export interface VisualDiffRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  diffPixels: number;
  elements?: DiffRegionAttribution[];
}

export interface VisualCompareOptions {
  threshold?: number;
  maxDiffRatio?: number;
  ignoreAntialiasing?: boolean;
  mask?: readonly VisualMaskRect[];
  snapshotBoxes?: ReadonlyMap<number, SnapshotBoxEntry>;
  clipOffset?: { x: number; y: number };
  scaleX?: number;
  scaleY?: number;
  lang?: "zh" | "en";
}

export interface VisualComparisonCore {
  status: "match" | "different" | "dimension-mismatch";
  matched: boolean;
  width: number;
  height: number;
  totalPixels: number;
  diffPixels: number;
  aaPixels?: number;
  maskedPixels?: number;
  diffRatio: number;
  diffRegions?: VisualDiffRegion[];
  diff?: BitmapImageLike;
}

const REGION_CELL_SIZE = 8;
const MAX_DIFF_REGIONS = 5;
const MAX_ATTRIBUTIONS_PER_REGION = 3;

function blendOverWhite(channel: number, alpha01: number): number {
  return 255 + (channel - 255) * alpha01;
}

/**
 * YIQ 感知色差平方值（适配 pixelmatch 模型，输入为 BGRA 字节序）。
 * 若仅通道值相等而 alpha 不同，仍会产生非零亮度差（经白底预乘）。
 */
function yiqColorDeltaBGRA(
  buf1: Uint8Array,
  buf2: Uint8Array,
  offset: number,
  yOnly: boolean,
): number {
  const b1 = buf1[offset]!;
  const g1 = buf1[offset + 1]!;
  const r1 = buf1[offset + 2]!;
  const a1 = buf1[offset + 3]!;
  const b2 = buf2[offset]!;
  const g2 = buf2[offset + 1]!;
  const r2 = buf2[offset + 2]!;
  const a2 = buf2[offset + 3]!;
  if (r1 === r2 && g1 === g2 && b1 === b2 && a1 === a2) return 0;

  let dr: number;
  let dg: number;
  let db: number;
  if (a1 === a2 && a1 === 255) {
    dr = r1 - r2;
    dg = g1 - g2;
    db = b1 - b2;
  } else {
    const al1 = a1 / 255;
    const al2 = a2 / 255;
    dr = blendOverWhite(r1, al1) - blendOverWhite(r2, al2);
    dg = blendOverWhite(g1, al1) - blendOverWhite(g2, al2);
    db = blendOverWhite(b1, al1) - blendOverWhite(b2, al2);
    if (dr === 0 && dg === 0 && db === 0) {
      const da = a1 - a2;
      return yOnly ? da : 0.5053 * da * da;
    }
  }

  const y = dr * 0.29889531 + dg * 0.58662247 + db * 0.11448223;
  if (yOnly) return y;
  const i = dr * 0.59597799 - dg * 0.2741761 - db * 0.32180189;
  const q = dr * 0.21147017 - dg * 0.52261711 + db * 0.31114694;
  const delta = 0.5053 * y * y + 0.299 * i * i + 0.1957 * q * q;
  return y > 0 ? -delta : delta;
}

function yiqNeighborYDeltaBGRA(buf: Uint8Array, pos1: number, pos2: number): number {
  const b1 = buf[pos1]!;
  const g1 = buf[pos1 + 1]!;
  const r1 = buf[pos1 + 2]!;
  const a1 = buf[pos1 + 3]!;
  const b2 = buf[pos2]!;
  const g2 = buf[pos2 + 1]!;
  const r2 = buf[pos2 + 2]!;
  const a2 = buf[pos2 + 3]!;
  if (r1 === r2 && g1 === g2 && b1 === b2 && a1 === a2) return 0;
  const al1 = a1 / 255;
  const al2 = a2 / 255;
  const dr = blendOverWhite(r1, al1) - blendOverWhite(r2, al2);
  const dg = blendOverWhite(g1, al1) - blendOverWhite(g2, al2);
  const db = blendOverWhite(b1, al1) - blendOverWhite(b2, al2);
  return dr * 0.29889531 + dg * 0.58662247 + db * 0.11448223;
}

function hasManySiblings(
  buf: Uint8Array,
  x1: number,
  y1: number,
  width: number,
  height: number,
): boolean {
  const x0 = Math.max(0, x1 - 1);
  const y0 = Math.max(0, y1 - 1);
  const x2 = Math.min(width - 1, x1 + 1);
  const y2 = Math.min(height - 1, y1 + 1);
  const pos = (y1 * width + x1) * 4;
  let zeroes = x1 === x0 || x1 === x2 || y1 === y0 || y1 === y2 ? 1 : 0;
  for (let x = x0; x <= x2; x++) {
    for (let y = y0; y <= y2; y++) {
      if (x === x1 && y === y1) continue;
      const pos2 = (y * width + x) * 4;
      if (
        buf[pos] === buf[pos2] &&
        buf[pos + 1] === buf[pos2 + 1] &&
        buf[pos + 2] === buf[pos2 + 2] &&
        buf[pos + 3] === buf[pos2 + 3]
      ) {
        zeroes++;
        if (zeroes > 2) return true;
      }
    }
  }
  return false;
}

function isAntialiasedBGRA(
  img: Uint8Array,
  x1: number,
  y1: number,
  width: number,
  height: number,
  img2: Uint8Array,
): boolean {
  const x0 = Math.max(0, x1 - 1);
  const y0 = Math.max(0, y1 - 1);
  const x2 = Math.min(width - 1, x1 + 1);
  const y2 = Math.min(height - 1, y1 + 1);
  const pos = (y1 * width + x1) * 4;
  let zeroes = x1 === x0 || x1 === x2 || y1 === y0 || y1 === y2 ? 1 : 0;
  let min = 0;
  let max = 0;
  let minX = 0;
  let minY = 0;
  let maxX = 0;
  let maxY = 0;

  for (let x = x0; x <= x2; x++) {
    for (let y = y0; y <= y2; y++) {
      if (x === x1 && y === y1) continue;
      const nPos = (y * width + x) * 4;
      const nbDelta = yiqNeighborYDeltaBGRA(img, pos, nPos);
      if (nbDelta === 0) {
        zeroes++;
        if (zeroes > 2) return false;
      } else if (nbDelta < min) {
        min = nbDelta;
        minX = x;
        minY = y;
      } else if (nbDelta > max) {
        max = nbDelta;
        maxX = x;
        maxY = y;
      }
    }
  }
  if (min === 0 || max === 0) return false;
  return (
    (hasManySiblings(img, minX, minY, width, height) &&
      hasManySiblings(img2, minX, minY, width, height)) ||
    (hasManySiblings(img, maxX, maxY, width, height) &&
      hasManySiblings(img2, maxX, maxY, width, height))
  );
}

function buildMaskSet(
  width: number,
  height: number,
  masks: readonly VisualMaskRect[] | undefined,
): { maskMap?: Uint8Array; maskedPixels: number } {
  if (!masks?.length) return { maskedPixels: 0 };
  const maskMap = new Uint8Array(width * height);
  let maskedPixels = 0;
  for (const rect of masks) {
    const xStart = Math.max(0, Math.floor(rect.x));
    const yStart = Math.max(0, Math.floor(rect.y));
    const xEnd = Math.min(width, Math.ceil(rect.x + rect.width));
    const yEnd = Math.min(height, Math.ceil(rect.y + rect.height));
    if (xEnd <= xStart || yEnd <= yStart) continue;
    for (let y = yStart; y < yEnd; y++) {
      const rowOffset = y * width;
      for (let x = xStart; x < xEnd; x++) {
        const idx = rowOffset + x;
        if (maskMap[idx] === 0) {
          maskMap[idx] = 1;
          maskedPixels++;
        }
      }
    }
  }
  return maskedPixels > 0 ? { maskMap, maskedPixels } : { maskedPixels: 0 };
}

interface GridCellStats {
  count: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function attributeRegionToBoxes(
  region: VisualDiffRegion,
  boxes: ReadonlyMap<number, SnapshotBoxEntry>,
  offsetX: number,
  offsetY: number,
  scaleX: number,
  scaleY: number,
): DiffRegionAttribution[] | undefined {
  if (boxes.size === 0 || region.width <= 0 || region.height <= 0) return undefined;
  const cssX1 = offsetX + region.x / scaleX;
  const cssY1 = offsetY + region.y / scaleY;
  const cssX2 = offsetX + (region.x + region.width) / scaleX;
  const cssY2 = offsetY + (region.y + region.height) / scaleY;
  const regionArea = (cssX2 - cssX1) * (cssY2 - cssY1);
  if (regionArea <= 0) return undefined;

  const hits: Array<{ item: DiffRegionAttribution; boxArea: number }> = [];
  for (const [uid, box] of boxes.entries()) {
    if (box.width <= 0 || box.height <= 0) continue;
    const ix1 = Math.max(cssX1, box.x);
    const iy1 = Math.max(cssY1, box.y);
    const ix2 = Math.min(cssX2, box.x + box.width);
    const iy2 = Math.min(cssY2, box.y + box.height);
    if (ix2 <= ix1 || iy2 <= iy1) continue;
    const interArea = (ix2 - ix1) * (iy2 - iy1);
    const overlapRatio = Number((interArea / regionArea).toFixed(4));
    if (overlapRatio <= 0) continue;
    hits.push({
      item: {
        uid,
        ...(box.role ? { role: box.role } : {}),
        ...(box.name ? { name: box.name } : {}),
        overlapRatio,
      },
      boxArea: box.width * box.height,
    });
  }
  if (hits.length === 0) return undefined;
  hits.sort((a, b) => b.item.overlapRatio - a.item.overlapRatio || a.boxArea - b.boxArea);
  return hits.slice(0, MAX_ATTRIBUTIONS_PER_REGION).map((h) => h.item);
}

function extractTopDiffRegions(
  width: number,
  height: number,
  pixelMask: Uint8Array,
  options: VisualCompareOptions,
): VisualDiffRegion[] | undefined {
  const cols = Math.ceil(width / REGION_CELL_SIZE);
  const rows = Math.ceil(height / REGION_CELL_SIZE);
  const cells: Array<GridCellStats | undefined> = new Array(cols * rows);
  let hasDiff = false;

  for (let y = 0; y < height; y++) {
    const cy = Math.floor(y / REGION_CELL_SIZE);
    const rowIdx = y * width;
    const cellRow = cy * cols;
    for (let x = 0; x < width; x++) {
      if (pixelMask[rowIdx + x] !== 1) continue;
      hasDiff = true;
      const cellIdx = cellRow + Math.floor(x / REGION_CELL_SIZE);
      const cell = cells[cellIdx];
      if (!cell) {
        cells[cellIdx] = { count: 1, minX: x, minY: y, maxX: x, maxY: y };
      } else {
        cell.count++;
        if (x < cell.minX) cell.minX = x;
        if (y < cell.minY) cell.minY = y;
        if (x > cell.maxX) cell.maxX = x;
        if (y > cell.maxY) cell.maxY = y;
      }
    }
  }
  if (!hasDiff) return undefined;

  const visited = new Uint8Array(cols * rows);
  const regions: VisualDiffRegion[] = [];
  const scaleX = options.scaleX && options.scaleX > 0 ? options.scaleX : 1;
  const scaleY = options.scaleY && options.scaleY > 0 ? options.scaleY : 1;
  const offsetX = options.clipOffset?.x ?? 0;
  const offsetY = options.clipOffset?.y ?? 0;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const startIdx = r * cols + c;
      if (!cells[startIdx] || visited[startIdx]) continue;
      visited[startIdx] = 1;
      const queue = [startIdx];
      let head = 0;
      let minX = width;
      let minY = height;
      let maxX = -1;
      let maxY = -1;
      let diffPixels = 0;

      while (head < queue.length) {
        const idx = queue[head++]!;
        const cell = cells[idx]!;
        diffPixels += cell.count;
        if (cell.minX < minX) minX = cell.minX;
        if (cell.minY < minY) minY = cell.minY;
        if (cell.maxX > maxX) maxX = cell.maxX;
        if (cell.maxY > maxY) maxY = cell.maxY;

        const cr = Math.floor(idx / cols);
        const cc = idx % cols;
        for (let dr = -1; dr <= 1; dr++) {
          const nr = cr + dr;
          if (nr < 0 || nr >= rows) continue;
          for (let dc = -1; dc <= 1; dc++) {
            const nc = cc + dc;
            if (nc < 0 || nc >= cols) continue;
            const nIdx = nr * cols + nc;
            if (cells[nIdx] && !visited[nIdx]) {
              visited[nIdx] = 1;
              queue.push(nIdx);
            }
          }
        }
      }

      const region: VisualDiffRegion = {
        x: minX,
        y: minY,
        width: maxX - minX + 1,
        height: maxY - minY + 1,
        diffPixels,
      };
      if (options.snapshotBoxes) {
        const elements = attributeRegionToBoxes(
          region,
          options.snapshotBoxes,
          offsetX,
          offsetY,
          scaleX,
          scaleY,
        );
        if (elements) region.elements = elements;
      }
      regions.push(region);
    }
  }

  regions.sort((a, b) => b.diffPixels - a.diffPixels || a.y - b.y || a.x - b.x);
  return regions.slice(0, MAX_DIFF_REGIONS);
}

/** 比对两帧 BGRA 位图（纯计算，无宿主依赖）。 */
export function compareVisualBitmaps(
  baseline: BitmapImageLike,
  current: BitmapImageLike,
  opts: VisualCompareOptions = {},
): VisualComparisonCore {
  const threshold = Math.max(0, Math.min(1, opts.threshold ?? 0.1));
  const maxDiffRatio = Math.max(0, Math.min(1, opts.maxDiffRatio ?? 0));
  const ignoreAntialiasing = opts.ignoreAntialiasing ?? true;

  if (baseline.width !== current.width || baseline.height !== current.height) {
    return {
      status: "dimension-mismatch",
      matched: false,
      width: current.width,
      height: current.height,
      totalPixels: 0,
      diffPixels: 0,
      diffRatio: 1,
    };
  }

  const width = baseline.width;
  const height = baseline.height;
  const totalPixels = width * height;
  if (!Number.isSafeInteger(totalPixels) || totalPixels <= 0 || totalPixels > VISUAL_COMPARE_MAX_PIXELS) {
    throw new Error(
      opts.lang === "en"
        ? `IMAGE_TOO_LARGE: Image pixels (${totalPixels}) exceed ${VISUAL_COMPARE_MAX_PIXELS} limit`
        : `IMAGE_TOO_LARGE: 图片像素 ${totalPixels} 超出 ${VISUAL_COMPARE_MAX_PIXELS} 上限`,
    );
  }
  if (baseline.bitmap.length < totalPixels * 4 || current.bitmap.length < totalPixels * 4) {
    throw new Error(
      opts.lang === "en"
        ? "IMAGE_DECODE_FAILED: Bitmap length does not match image dimensions"
        : "IMAGE_DECODE_FAILED: 位图长度与图片尺寸不一致",
    );
  }

  const { maskMap, maskedPixels } = buildMaskSet(width, height, opts.mask);
  const maxDelta = 35215 * threshold * threshold;
  const pixelStatus = new Uint8Array(totalPixels);

  let diffPixels = 0;
  let aaPixels = 0;

  for (let y = 0; y < height; y++) {
    const rowOffset = y * width;
    for (let x = 0; x < width; x++) {
      const idx = rowOffset + x;
      if (maskMap && maskMap[idx] === 1) {
        pixelStatus[idx] = 3;
        continue;
      }
      const pos = idx * 4;
      const delta = yiqColorDeltaBGRA(baseline.bitmap, current.bitmap, pos, false);
      const exceeded = threshold === 0 ? delta !== 0 : Math.abs(delta) > maxDelta;
      if (!exceeded) continue;

      if (
        ignoreAntialiasing &&
        (isAntialiasedBGRA(baseline.bitmap, x, y, width, height, current.bitmap) ||
          isAntialiasedBGRA(current.bitmap, x, y, width, height, baseline.bitmap))
      ) {
        pixelStatus[idx] = 2;
        aaPixels++;
      } else {
        pixelStatus[idx] = 1;
        diffPixels++;
      }
    }
  }

  const activePixels = totalPixels - maskedPixels;
  const diffRatio = activePixels > 0 ? diffPixels / activePixels : 0;
  const matched = diffRatio <= maxDiffRatio;

  if (matched) {
    return {
      status: "match",
      matched: true,
      width,
      height,
      totalPixels,
      diffPixels,
      ...(aaPixels > 0 ? { aaPixels } : {}),
      ...(maskedPixels > 0 ? { maskedPixels } : {}),
      diffRatio,
    };
  }

  const diffBitmap = new Uint8Array(totalPixels * 4);
  for (let idx = 0; idx < totalPixels; idx++) {
    const pos = idx * 4;
    const status = pixelStatus[idx]!;
    if (status === 1) {
      diffBitmap[pos] = 0;
      diffBitmap[pos + 1] = 0;
      diffBitmap[pos + 2] = 255;
      diffBitmap[pos + 3] = 255;
    } else if (status === 2) {
      diffBitmap[pos] = 0;
      diffBitmap[pos + 1] = 200;
      diffBitmap[pos + 2] = 255;
      diffBitmap[pos + 3] = 255;
    } else if (status === 3) {
      const gray = Math.round(
        (current.bitmap[pos]! * 0.114 +
          current.bitmap[pos + 1]! * 0.587 +
          current.bitmap[pos + 2]! * 0.299) *
          0.45,
      );
      diffBitmap[pos] = Math.min(255, gray + 25);
      diffBitmap[pos + 1] = gray;
      diffBitmap[pos + 2] = gray;
      diffBitmap[pos + 3] = current.bitmap[pos + 3]!;
    } else {
      const gray = Math.round(
        current.bitmap[pos]! * 0.114 +
          current.bitmap[pos + 1]! * 0.587 +
          current.bitmap[pos + 2]! * 0.299,
      );
      diffBitmap[pos] = gray;
      diffBitmap[pos + 1] = gray;
      diffBitmap[pos + 2] = gray;
      diffBitmap[pos + 3] = current.bitmap[pos + 3]!;
    }
  }

  const diffRegions = extractTopDiffRegions(width, height, pixelStatus, opts);

  return {
    status: "different",
    matched: false,
    width,
    height,
    totalPixels,
    diffPixels,
    ...(aaPixels > 0 ? { aaPixels } : {}),
    ...(maskedPixels > 0 ? { maskedPixels } : {}),
    diffRatio,
    ...(diffRegions ? { diffRegions } : {}),
    diff: { width, height, bitmap: diffBitmap },
  };
}
