/**
 * imageCap — 引擎直发图片的大小防护（omp ACP base64 内联等通道专用）。
 *
 * 与 attachments.ts 分离的原因：本模块依赖 Electron nativeImage（压缩/解码），
 * 而 attachments.ts 被 visionBridge 等纯逻辑模块及其 node 环境单测引用，
 * 必须保持零 Electron 依赖。
 *
 * 语义与 readInlineImage 一致（非白名单格式 / 读取失败返回 undefined，
 * 调用方退化路径引用），仅多一条：最长边超过 maxSide 时等比压缩为 JPEG q80
 *（与 VisionService 转写链路的压缩规格一致）—— 4K 截图原图 base64 可达
 * 数十 MB，单帧 ndjson/JSON body 有撑爆管道与服务端 body 上限的风险。
 */

import { nativeImage } from 'electron';
import { readFileSync } from 'node:fs';

import { inlineImageMime, type InlineImage } from './attachments';

/** 引擎直发图片的最长边上限（对齐 VisionService 默认 maxSide）。 */
export const ENGINE_INLINE_MAX_SIDE = 2048;

/** 读图片文件为 base64，超长边先等比压缩（JPEG q80）；非白名单格式、
 *  读取失败返回 undefined。解码失败（损坏文件等）按原始字节原样返回。 */
export function readInlineImageCapped(path: string, maxSide: number = ENGINE_INLINE_MAX_SIDE): InlineImage | undefined {
  const mediaType = inlineImageMime(path);
  if (!mediaType) return undefined;
  try {
    const raw = readFileSync(path);
    const img = nativeImage.createFromBuffer(raw);
    if (img.isEmpty()) return { mediaType, data: raw.toString('base64') };
    const { width, height } = img.getSize();
    const longest = Math.max(width, height);
    if (longest <= maxSide || longest <= 0) return { mediaType, data: raw.toString('base64') };
    const scale = maxSide / longest;
    const resized = img.resize({
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
      quality: 'good',
    });
    return { mediaType: 'image/jpeg', data: resized.toJPEG(80).toString('base64') };
  } catch {
    return undefined;
  }
}
