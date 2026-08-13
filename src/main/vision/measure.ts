/**
 * measure — 视觉 MCP 几何测量纯函数：bbox 解析 / 坐标换算 / 距离 / 对齐 /
 * 尺寸 / 屏幕映射。无 Electron / Node 依赖，vitest 直测。
 *
 * 设计原则（感知/测量分离）：视觉模型只负责「元素识别 + 归一化 bbox 输出」
 * （感知），距离/对齐/尺寸等精确几何由本模块 deterministic 计算（测量），
 * 绝不靠自然语言猜坐标。
 */

/** 归一化 bbox（0–1000，OpenAI 惯例）。 */
export interface NormalizedBBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 图像像素矩形。 */
export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 解析出的元素：标签 + 归一化 bbox。 */
export interface ParsedElement {
  label: string;
  bbox: NormalizedBBox;
}

/** 距离结果：中心差 + 水平/垂直间隙（null = 重叠/相邻）+ 欧氏距离。 */
export interface DistanceResult {
  dx: number;
  dy: number;
  euclidean: number;
  horizontalGap: number | null;
  verticalGap: number | null;
}

/** 对齐结果：水平/垂直对齐类型 + 偏移（b 中心 − a 中心，像素）。 */
export interface AlignmentResult {
  h: 'left' | 'center' | 'right' | 'none';
  v: 'top' | 'middle' | 'bottom' | 'none';
  offsetH: number;
  offsetV: number;
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : NaN;
}

/** 把单个 bbox 值规范为 NormalizedBBox。
 *  数组按角点 [x0,y0,x1,y1]（OpenAI 惯例）；对象接受 {x,y,width,height} 或
 *  {x,y,w,h}。非法（非正宽高）返回 null。 */
function normalizeBbox(raw: unknown): NormalizedBBox | null {
  if (Array.isArray(raw)) {
    const [a, b, c, d] = (raw as unknown[]).map(num);
    if (![a, b, c, d].every(Number.isFinite)) return null;
    const x0 = Math.min(a!, c!);
    const y0 = Math.min(b!, d!);
    const w = Math.abs(c! - a!);
    const h = Math.abs(d! - b!);
    if (!(w > 0) || !(h > 0)) return null;
    return { x: x0, y: y0, w, h };
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const r = raw as Record<string, unknown>;
    const x = num(r.x);
    const y = num(r.y);
    const w = num(r.width ?? r.w);
    const h = num(r.height ?? r.h);
    if (![x, y, w, h].every(Number.isFinite) || !(w > 0) || !(h > 0)) return null;
    return { x, y, w, h };
  }
  return null;
}

/** clamp 归一化 bbox 到 [0,1000]（越界截断，不放大）。 */
function clampBbox(box: NormalizedBBox): NormalizedBBox {
  const x = Math.max(0, Math.min(1000, box.x));
  const y = Math.max(0, Math.min(1000, box.y));
  return {
    x,
    y,
    w: Math.max(1, Math.min(1000 - x, box.w)),
    h: Math.max(1, Math.min(1000 - y, box.h)),
  };
}

/** 定位首个 `{` 到与之匹配的 `}`（跳过字符串内花括号）。 */
function matchBrace(s: string, start: number): number {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i]!;
    if (inStr) {
      if (esc) {
        esc = false;
        continue;
      }
      if (ch === '\\') {
        esc = true;
        continue;
      }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === '{') {
      depth++;
      continue;
    }
    if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 容错解析视觉模型返回的 bbox JSON：剥离 markdown 围栏、定位首个 JSON
 *  对象、接受角点/宽高数组与 {x,y,width,height}/{x,y,w,h} 对象、自动检测
 *  0–1 归一化（坐标 ≤1 且存在 >0 则整体 ×1000）、越界 clamp、非法元素丢弃。
 *  无合法元素返回 null。 */
export function parseBboxJson(raw: string): ParsedElement[] | null {
  const text = (raw ?? '').trim();
  if (!text) return null;
  // 剥离 ```json ... ``` 围栏（只去首尾围栏行，保留中间 JSON）。
  let candidate = text.replace(/```(?:json)?/gi, '').trim();
  const start = candidate.indexOf('{');
  if (start < 0) return null;
  const end = matchBrace(candidate, start);
  if (end < 0) return null;
  candidate = candidate.slice(start, end + 1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  const rawElements: unknown[] = Array.isArray(obj.elements)
    ? obj.elements
    : Array.isArray(parsed)
      ? parsed
      : [];
  if (!rawElements.length) return null;

  const elements: ParsedElement[] = [];
  for (const el of rawElements) {
    if (!el || typeof el !== 'object' || Array.isArray(el)) continue;
    const rec = el as Record<string, unknown>;
    const bbox = normalizeBbox(rec.bbox ?? rec.box);
    if (!bbox) continue;
    const label =
      typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : `元素${elements.length + 1}`;
    elements.push({ label, bbox });
  }
  if (!elements.length) return null;

  // 0–1 系自动检测：所有坐标 ≤1 且存在 >0，则整体 ×1000。
  const allCoords = elements.flatMap((e) => [e.bbox.x, e.bbox.y, e.bbox.w, e.bbox.h]);
  const is01 = allCoords.every((v) => v <= 1) && allCoords.some((v) => v > 0);
  const out: ParsedElement[] = elements.map((e) => ({
    label: e.label,
    bbox: clampBbox(
      is01
        ? {
            x: Math.round(e.bbox.x * 1000),
            y: Math.round(e.bbox.y * 1000),
            w: Math.round(e.bbox.w * 1000),
            h: Math.round(e.bbox.h * 1000),
          }
        : e.bbox,
    ),
  }));
  return out;
}

/** 归一化 bbox（0–1000）→ 图像像素矩形（四舍五入 + clip 到图内）。 */
export function bboxToPixels(box: NormalizedBBox, imgW: number, imgH: number): PixelRect {
  const x = Math.round((box.x / 1000) * imgW);
  const y = Math.round((box.y / 1000) * imgH);
  const width = Math.max(1, Math.round((box.w / 1000) * imgW));
  const height = Math.max(1, Math.round((box.h / 1000) * imgH));
  return {
    x,
    y,
    width: Math.min(width, imgW - x),
    height: Math.min(height, imgH - y),
  };
}

/** 压缩图像素矩形 → 原始图像素矩形（等比缩放映射，保证与 sample_color
 *  同坐标系）。compW/compH 非法时原样返回。 */
export function mapCompressedToOriginal(
  rect: PixelRect,
  compW: number,
  compH: number,
  origW: number,
  origH: number,
): PixelRect {
  if (!(compW > 0) || !(compH > 0) || !(origW > 0) || !(origH > 0)) return rect;
  const sx = origW / compW;
  const sy = origH / compH;
  return {
    x: Math.round(rect.x * sx),
    y: Math.round(rect.y * sy),
    width: Math.round(rect.width * sx),
    height: Math.round(rect.height * sy),
  };
}

/** 两个矩形的距离：中心差（b − a）+ 欧氏距离 + 水平/垂直间隙（null = 重叠）。 */
export function distance(a: PixelRect, b: PixelRect): DistanceResult {
  const ax = a.x + a.width / 2;
  const ay = a.y + a.height / 2;
  const bx = b.x + b.width / 2;
  const by = b.y + b.height / 2;
  const dx = bx - ax;
  const dy = by - ay;
  const aRight = a.x + a.width;
  const bRight = b.x + b.width;
  const aBottom = a.y + a.height;
  const bBottom = b.y + b.height;
  const horizontalGap = aRight <= b.x ? b.x - aRight : bRight <= a.x ? a.x - bRight : null;
  const verticalGap = aBottom <= b.y ? b.y - aBottom : bBottom <= a.y ? a.y - bBottom : null;
  return { dx, dy, euclidean: Math.sqrt(dx * dx + dy * dy), horizontalGap, verticalGap };
}

/** 两个矩形的对齐关系：阈值内判定 center/left/right × middle/top/bottom，
 *  附偏移像素。tol 默认取两矩形较大宽度的 2%（至少 2px）。 */
export function alignment(a: PixelRect, b: PixelRect, tol?: number): AlignmentResult {
  const t = tol ?? Math.max(2, Math.round(0.02 * Math.max(a.width, b.width, 1)));
  const acx = a.x + a.width / 2;
  const acy = a.y + a.height / 2;
  const bcx = b.x + b.width / 2;
  const bcy = b.y + b.height / 2;
  const offsetH = bcx - acx;
  const offsetV = bcy - acy;
  let h: AlignmentResult['h'];
  if (Math.abs(offsetH) <= t) h = 'center';
  else if (Math.abs(b.x - a.x) <= t) h = 'left';
  else if (Math.abs(b.x + b.width - (a.x + a.width)) <= t) h = 'right';
  else h = 'none';
  let v: AlignmentResult['v'];
  if (Math.abs(offsetV) <= t) v = 'middle';
  else if (Math.abs(b.y - a.y) <= t) v = 'top';
  else if (Math.abs(b.y + b.height - (a.y + a.height)) <= t) v = 'bottom';
  else v = 'none';
  return { h, v, offsetH, offsetV };
}

/** 元素尺寸（宽高 + 相对整图占比 0–1）。 */
export function sizeOf(
  r: PixelRect,
  imgW: number,
  imgH: number,
): { width: number; height: number; wPct: number; hPct: number } {
  return {
    width: r.width,
    height: r.height,
    wPct: imgW > 0 ? r.width / imgW : 0,
    hPct: imgH > 0 ? r.height / imgH : 0,
  };
}

/** 压缩后尺寸：镜像 VisionService.maybeCompress 的等比压缩（超出 maxSide
 *  等比缩放，否则原样）。 */
export function compressedSize(origW: number, origH: number, maxSide: number): { w: number; h: number } {
  const longest = Math.max(origW, origH);
  if (!longest || longest <= maxSide) return { w: origW, h: origH };
  const scale = maxSide / longest;
  return { w: Math.max(1, Math.round(origW * scale)), h: Math.max(1, Math.round(origH * scale)) };
}

/** 图片尺寸 → 屏幕缩放系数。图片宽高比与屏幕匹配（容差 aspectTol，默认
 *  2%）返回 {scaleX, scaleY}，否则返回 null（图片非整屏截图，不可映射）。 */
export function imageToScreenScale(
  imgW: number,
  imgH: number,
  screenW: number,
  screenH: number,
  aspectTol = 0.02,
): { scaleX: number; scaleY: number } | null {
  if (!(imgW > 0) || !(imgH > 0) || !(screenW > 0) || !(screenH > 0)) return null;
  const imgAspect = imgW / imgH;
  const screenAspect = screenW / screenH;
  if (Math.abs(imgAspect - screenAspect) / screenAspect > aspectTol) return null;
  return { scaleX: screenW / imgW, scaleY: screenH / imgH };
}

/** 图片中心点 → 屏幕坐标（四舍五入）。 */
export function mapCenterToScreen(
  center: { x: number; y: number },
  scale: { scaleX: number; scaleY: number },
): { x: number; y: number } {
  return { x: Math.round(center.x * scale.scaleX), y: Math.round(center.y * scale.scaleY) };
}
