/**
 * imageCap — 引擎直发图片的大小防护（omp RPC base64 内联等通道专用）。
 *
 * 与 attachments.ts 分离的原因：本模块依赖 Electron nativeImage（压缩/解码），
 * 而 attachments.ts 被 visionBridge 等纯逻辑模块及其 node 环境单测引用，
 * 必须保持零 Electron 依赖。
 *
 * 语义与 readInlineImage 一致（非白名单格式 / 读取失败返回 undefined，
 * 调用方退化路径引用）。两条收敛：
 *   · 最长边超过 maxSide 时等比压缩为 JPEG q80（与 VisionService 转写链路一致）；
 *   · 给定 maxBase64Chars（出站帧预算）时，按「先降质量、再降边长」的阶梯收敛，
 *     直到 base64 字符数落入预算；压不下则返回 undefined，由调用方按契约 465
 *     降级为 `[附件] path` 注记，绝不把超限帧交给传输层。
 * GIF/WebP 可能带动画帧，严禁转 JPEG：预算内原样返回，超预算返回 undefined。
 */

import { nativeImage } from 'electron';
import { readFileSync } from 'node:fs';

import { inlineImageMime, type InlineImage } from './attachments';

/** 引擎直发图片的最长边上限（对齐 VisionService 默认 maxSide）。 */
export const ENGINE_INLINE_MAX_SIDE = 2048;

/** 预算收敛时的 JPEG 质量阶梯（先降质量，尽量保住分辨率）。 */
const JPEG_QUALITY_LADDER = [80, 70, 60, 50] as const;
/** 质量降到底仍超预算时，继续收敛的最长边阶梯（静默下限 896，保住字形可读性）。 */
const SIDE_LADDER = [1568, 1280, 1024, 896] as const;

function uniqueSides(longest: number, maxSide: number): number[] {
  const first = Math.max(1, Math.min(longest, maxSide));
  const sides = [first, ...SIDE_LADDER.filter((side) => side < first)];
  return [...new Set(sides.map((side) => Math.max(1, Math.round(side))))];
}

/** 读图片文件为 base64。maxBase64Chars 为 undefined 时仅按 maxSide 收敛（旧口径）；
 *  给定预算时按质量/边长阶梯压到预算内，压不下返回 undefined。 */
export function readInlineImageCapped(
  path: string,
  maxSide: number = ENGINE_INLINE_MAX_SIDE,
  maxBase64Chars?: number,
): InlineImage | undefined {
  const mediaType = inlineImageMime(path);
  if (!mediaType) return undefined;
  if (maxBase64Chars !== undefined && maxBase64Chars <= 0) return undefined;
  try {
    const raw = readFileSync(path);
    const original = raw.toString('base64');
    const withinBudget = maxBase64Chars === undefined || original.length <= maxBase64Chars;

    // 动画格式不转 JPEG（会丢帧）；预算内原样内联，超预算交给调用方降级。
    if (mediaType === 'image/gif' || mediaType === 'image/webp') {
      return withinBudget ? { mediaType, data: original } : undefined;
    }

    const img = nativeImage.createFromBuffer(raw);
    if (img.isEmpty()) {
      return withinBudget ? { mediaType, data: original } : undefined;
    }
    const { width, height } = img.getSize();
    const longest = Math.max(width, height);
    if (longest <= 0) {
      return withinBudget ? { mediaType, data: original } : undefined;
    }
    if (longest <= maxSide && withinBudget) return { mediaType, data: original };

    for (const side of uniqueSides(longest, maxSide)) {
      const scale = Math.min(1, side / longest);
      const resized =
        scale < 1
          ? img.resize({
              width: Math.max(1, Math.round(width * scale)),
              height: Math.max(1, Math.round(height * scale)),
              quality: 'good',
            })
          : img;
      for (const quality of JPEG_QUALITY_LADDER) {
        const encoded = resized.toJPEG(quality).toString('base64');
        if (maxBase64Chars === undefined || encoded.length <= maxBase64Chars) {
          return { mediaType: 'image/jpeg', data: encoded };
        }
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}
