/**
 * codec/inlineImages — 历史图片内联的**夹取策略单一实现**（claude / codex 共用）。
 *
 * 为什么单独抽出来：两个引擎的原生会话格式**块形状不同**
 * （claude `{type:'image',source:{type:'base64',media_type,data}}` /
 *  codex `{type:'input_image',image_url:'data:<mime>;base64,<data>',detail}`），
 * 但「哪些图片该内联、哪些退化为路径文本」这条**策略**必须逐字一致 —— 抄两份
 * 迟早分叉（一处改了张数上限、另一处没改，用户看到的历史完整度就不一样了）。
 * 本模块只管策略与读盘，块形状由各 codec 自己拼。
 */

import { statSync } from 'node:fs';

import { inlineImageMime, readInlineImage } from '../attachments';

/** 内联图片张数上限（缺省）：全量历史可能有几十张图，base64 后单张可达数 MB，
 *  整份产物与引擎读取开销都会失控 —— 夹到 8 张（最近的历史图片优先保不住的
 *  那部分只留路径文本，信息不丢）。 */
export const DEFAULT_MAX_IMAGES = 8;
/** 单张图片字节上限（缺省 4MB）：超过则**不内联**（只留路径文本并计数）——
 *  一张 4K 截图 PNG 原图常有 8–20MB，base64 再膨胀 1/3，撑爆产物与首条请求的
 *  body。 */
export const DEFAULT_MAX_IMAGE_BYTES = 4 * 1024 * 1024;

/** 一次读取成功的图片附件（调用方按自己的块形状包成引擎原生图片块）。 */
export interface InlineImageData {
  /** `image/png` / `image/jpeg` …（来自扩展名映射，非嗅探）。 */
  mediaType: string;
  /** base64 编码的图片字节（无 data URL 前缀）。 */
  data: string;
}

export interface InlineImagesResult {
  /** 内联成功的图片（保持入参顺序）。 */
  images: InlineImageData[];
  /** **未内联**的附件路径（非图片格式 / 超张数 / 超单张字节 / 读盘失败）——
   *  调用方退化为路径文本（信息不丢），绝不允许静默蒸发。 */
  plain: string[];
  /** `plain` 里**本来该内联却没能内联**的图片张数（超张数 / 超字节 / 读盘失败）。
   *  **非图片格式的附件不计入**：它本来就不该内联，把它算成「跳过」会让披露
   *  数字虚高（「3 张图片未内联」里混进一个 PDF 是撒谎）。 */
  skippedImages: number;
}

export interface InlineImagesOpts {
  /** 内联张数上限（含此前消息已用掉的额度 —— 这是**整份产物**的全局预算）。 */
  maxImages: number;
  /** 单张图片字节上限。 */
  maxImageBytes: number;
  /** 此前消息**已经**内联掉的张数（跨消息累计的已用额度）。 */
  used: number;
}

/**
 * 按「非图片格式 → 张数上限 → 单张字节上限 → 读盘」四道闸筛一遍附件路径。
 *
 * 四道闸的**判定顺序即优先级**（与历史行为逐字一致）：任何一道拦下都退化为
 * 路径文本并进 `plain`，读盘失败（文件被删 / 无权限）与「超限」同样处理。
 */
export function inlineImages(paths: readonly string[], opts: InlineImagesOpts): InlineImagesResult {
  const images: InlineImageData[] = [];
  const plain: string[] = [];
  let skippedImages = 0;
  for (const path of paths) {
    const mime = inlineImageMime(path);
    if (!mime) {
      // 非图片附件（含 bmp/avif 等 provider 不接受内联的格式）：只留路径文本。
      plain.push(path);
      continue;
    }
    if (opts.used + images.length >= opts.maxImages) {
      plain.push(path);
      skippedImages++;
      continue;
    }
    let tooBig = false;
    try {
      tooBig = statSync(path).size > opts.maxImageBytes;
    } catch {
      tooBig = true; // 文件被删/无权限：与「超限」同样处理（路径文本兜底）
    }
    const img = tooBig ? undefined : readInlineImage(path);
    if (!img) {
      plain.push(path);
      skippedImages++;
      continue;
    }
    images.push({ mediaType: img.mediaType, data: img.data });
  }
  return { images, plain, skippedImages };
}
