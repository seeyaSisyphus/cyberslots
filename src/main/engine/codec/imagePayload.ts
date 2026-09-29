/**
 * codec/imagePayload — 原生图片载荷（omp 的 blob 实体 / dsh 的内容寻址附件）的
 * **单一读盘、类型嗅探、尺寸解析与预算夹取实现**。
 *
 * 为什么单独成一层：claude / codex 只要 base64（`codec/inlineImages` 的策略），而
 * omp / dsh 的历史图片是**引擎自己的实体**，我们还必须拿到三样别的东西：
 *   · `sha256(原始字节)` —— omp 的 blob 名 / dsh 的 attachmentId 都取它（**不**作用在
 *     base64 文本上，实测逐字节核验过）；
 *   · `width/height` —— dsh 的引用里**必须逐项精确**（不符则整条会话砖化，见下）；
 *   · **真实类型**（从字节嗅探，不信扩展名）—— 两个引擎都不嗅探：omp 声明错 mime
 *     的图**静默不送达**（模型答 "undecodable"），dsh 的准入会直接拒或砖化。
 * 读盘与闸门顺序**不另起一套**：单条附件的判定仍调 `inlineImages`（同一实现，见
 * `collectNativeImages`），本层只在它之上追加像素预算与载荷派生。
 *
 * 格式事实来源（逐条实测/源码，别重新探）：
 *   · omp 18.1.18：探针 `.dev/probe-omp-image.mjs`（六臂全 PASS）+ 判定留痕
 *     `.dev/_omp-image-verdict.log`。blob 实体 = `<agentdir>/blobs/<sha256-hex>`（无扩展名，
 *     读取只用规范名；sha256 作用在**原始字节**上）；图片块恒三键
 *     `{type,data:'blob:sha256:<hex>',mimeType}`（**无** width/height/detail/path）；
 *     mimeType 必须与字节一致（反例实测：声明 jpeg/gif 的 PNG 未送达，声明 svg 的被
 *     明说 undecodable）。
 *   · dsh 0.1.6-alpha.1：探针 `.dev/_img-accept-dsh.mjs` + 源码
 *     `packages/attachment/attachment-local/src/store.ts`（`normalizedImagePath` =
 *     `<DSH_HOME>/attachments/v1/objects/<sha[:2]>/<sha>`；`publishImmutableObject` 走
 *     「暂存 → 落位 → 摘要校验的 EEXIST 去重」并把对象置为只读）；引用形状由
 *     `packages/session/session-format-v0-to-v1/src/payload-validation.ts:440-475`
 *     逐字约束：块键集**恰好** `{type,attachment}`；attachment 键集恰好
 *     `{attachmentId,mediaType,bytes,width,height}`（+ 可选 `name`/`originalDimensions`），
 *     mediaType ∈ {png,jpeg,webp,gif}，bytes 非负计数、width/height 正整数。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';

import { inlineImages } from './inlineImages';

/** 一张栅格图的**真实**类型与内在尺寸（类型从字节嗅探，非扩展名）。 */
export interface RasterImageInfo {
  mediaType: string;
  width: number;
  height: number;
}

/** 读盘成功且通过全部预算闸的一张图片，可直接派生成 omp 的 blob 引用 / dsh 的附件引用。 */
export interface NativeImagePayload {
  /** 真实 MIME（嗅探所得，保证与 `bytes` 一致）。 */
  mediaType: string;
  /** 原始图片字节（sha256 与实体落盘都作用在它上面）。 */
  bytes: Buffer;
  /** `sha256(原始字节)` 的小写 hex。 */
  sha256: string;
  width: number;
  height: number;
  /** 原文件名（去路径；dsh 的 `attachment.name` 显示名用，不参与任何路径解析）。 */
  name: string;
}

/** 一次夹取的预算（张数 / 单张字节 / 单张像素）。 */
export interface NativeImageBudget {
  /** 张数上限（**整份产物**的全局预算，跨消息累计）。 */
  maxImages: number;
  /** 单张字节上限（超限退化为路径文本并计数 —— 不写引擎会重编码/拒收的图）。 */
  maxImageBytes: number;
  /** 单张总像素上限；缺省不判（omp 侧引擎自己会降采样，不需要我们挡）。 */
  maxImagePixels?: number;
  /** 单边长上限；缺省不判。 */
  maxImageDimension?: number;
}

export interface NativeImageCollectResult {
  /** 通过全部闸门的图片（保持入参顺序）。 */
  images: NativeImagePayload[];
  /** **未内联**的附件路径（非图片格式 / 超张数 / 超字节 / 超像素 / 坏字节 / 读盘失败）
   *  —— 调用方退化为路径文本（信息不丢），绝不允许静默蒸发。 */
  plain: string[];
  /** `plain` 里**本来该内联却没能内联**的图片张数（非图片格式的附件不计入，
   *  口径与 `inlineImages.skippedImages` 逐字一致）。 */
  skippedImages: number;
}

// ─────────────────────────── 栅格图头部解析（手写，无 sharp） ───────────────────────────

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 尺寸必须是正整数（dsh 的引用校验要求 `positiveIntegerValue`，且 0 尺寸的图无意义）。 */
function raster(mediaType: string, width: number, height: number): RasterImageInfo | undefined {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return undefined;
  return { mediaType, width, height };
}

/** PNG：8 字节签名 + 首块必须是 IHDR（宽高各 4 字节大端，偏移 16/20）。 */
function pngSize(bytes: Buffer): RasterImageInfo | undefined {
  if (bytes.length < 24) return undefined;
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return undefined;
  if (bytes.toString('latin1', 12, 16) !== 'IHDR') return undefined;
  return raster('image/png', bytes.readUInt32BE(16), bytes.readUInt32BE(20));
}

/** GIF：`GIF87a`/`GIF89a` + 逻辑屏宽高（小端 u16，偏移 6/8）。 */
function gifSize(bytes: Buffer): RasterImageInfo | undefined {
  if (bytes.length < 10) return undefined;
  const sig = bytes.toString('latin1', 0, 6);
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return undefined;
  return raster('image/gif', bytes.readUInt16LE(6), bytes.readUInt16LE(8));
}

/**
 * JPEG：从 SOI 起逐段跳过，找到 SOF 段读尺寸（段内偏移 5 = 高、7 = 宽，各大端 u16）。
 *
 * `0xc4`(DHT) / `0xc8`(JPG) / `0xcc`(DAC) 落在 `0xc0..0xcf` 区间但**不是** SOF，必须排除；
 * 段长含自身 2 字节；`0xd0..0xd7`(RST) 与 `0x01`(TEM) 无长度字段。
 */
function jpegSize(bytes: Buffer): RasterImageInfo | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let off = 2;
  while (off + 4 <= bytes.length) {
    if (bytes[off] !== 0xff) return undefined; // 段外必须落在标记边界上，否则结构不可信
    const marker = bytes[off + 1]!;
    if (marker === 0xff) {
      off += 1; // 填充字节（标记前的连续 0xFF）
      continue;
    }
    if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
      off += 2; // 无长度字段的独立标记
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) {
      // EOI / SOS：走到这里说明 SOF 从未出现（SOS 的扫描数据必然在 SOF 之后）
      return undefined;
    }
    const length = bytes.readUInt16BE(off + 2);
    if (length < 2) return undefined;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (off + 9 > bytes.length) return undefined;
      return raster('image/jpeg', bytes.readUInt16BE(off + 7), bytes.readUInt16BE(off + 5));
    }
    off += 2 + length;
  }
  return undefined;
}

/**
 * WebP：`RIFF....WEBP` + 逐块找尺寸。三种块各有各的读法（实测真样本覆盖前两种，
 * 第三种无真实样本、按规范实现）：
 *   · `VP8X`（扩展）：flags(1) + reserved(3) 后是 24 位画布宽-1 / 高-1（小端）；
 *   · `VP8 `（有损）：帧标记(3) + 起始码 `9d 01 2a`(3) 后是 14 位宽 / 14 位高（小端 u16 取低 14 位）；
 *   · `VP8L`（无损）：签名 `2f` + 4 字节里 14 位宽-1 + 14 位高-1（小端位序）。
 */
function webpSize(bytes: Buffer): RasterImageInfo | undefined {
  if (bytes.length < 16) return undefined;
  if (bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WEBP') return undefined;
  let off = 12;
  while (off + 8 <= bytes.length) {
    const fourcc = bytes.toString('latin1', off, off + 4);
    const size = bytes.readUInt32LE(off + 4);
    const payload = off + 8;
    if (fourcc === 'VP8X') {
      if (payload + 10 > bytes.length) return undefined;
      return raster('image/webp', bytes.readUIntLE(payload + 4, 3) + 1, bytes.readUIntLE(payload + 7, 3) + 1);
    }
    if (fourcc === 'VP8 ') {
      if (payload + 10 > bytes.length) return undefined;
      return raster('image/webp', bytes.readUInt16LE(payload + 6) & 0x3fff, bytes.readUInt16LE(payload + 8) & 0x3fff);
    }
    if (fourcc === 'VP8L') {
      if (payload + 5 > bytes.length) return undefined;
      if (bytes[payload] !== 0x2f) return undefined;
      const bits = bytes.readUInt32LE(payload + 1);
      return raster('image/webp', (bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    if (size < 2) return undefined; // 未知块且长度不可信：不猜，直接判不支持
    off = payload + size + (size % 2); // RIFF 块按偶数字节对齐
  }
  return undefined;
}

/**
 * 从**原始字节**判定图片类型与内在尺寸；不在白名单四型（png/jpeg/webp/gif）内或
 * 头部损坏/不完整 → undefined（调用方据此跳过并计数，**绝不**写一个类型与字节不符的引用）。
 */
export function parseRasterImage(bytes: Buffer): RasterImageInfo | undefined {
  return pngSize(bytes) ?? gifSize(bytes) ?? webpSize(bytes) ?? jpegSize(bytes);
}

// ─────────────────────────── 预算夹取 ───────────────────────────

/** 在给定预算内读盘并派生出可落实体的图片载荷（见文件头）。 */
export function collectNativeImages(
  paths: readonly string[],
  opts: NativeImageBudget & {
    /** 此前消息**已经**内联掉的张数（跨消息累计的已用额度）。 */
    used: number;
  },
): NativeImageCollectResult {
  const images: NativeImagePayload[] = [];
  const plain: string[] = [];
  let skippedImages = 0;
  for (const path of paths) {
    // 单条附件的判定走共享策略的**同一实现**（`inlineImages` 的闸门顺序在此不重抄）：
    // 非图片格式 → plain（不计跳过）；超单张字节 / 读盘失败 → 该内联却没内联（计跳过）。
    // 每次只喂一条（maxImages:1 / used:0），张数预算由本层按跨消息的 `used` 另判。
    const one = inlineImages([path], { maxImages: 1, maxImageBytes: opts.maxImageBytes, used: 0 });
    const hit = one.images[0];
    if (!hit) {
      plain.push(path);
      skippedImages += one.skippedImages;
      continue;
    }
    if (opts.used + images.length >= opts.maxImages) {
      plain.push(path);
      skippedImages++;
      continue;
    }
    const bytes = Buffer.from(hit.data, 'base64');
    const info = parseRasterImage(bytes);
    // 类型与尺寸都以**字节**为准（扩展名只用来决定「要不要按图片处理」）：
    // 解析不出（坏字节 / bmp/avif 之类不支持的栅格 / 截断）→ 跳过并计数。声明一个
    // 与字节不符的 mime 比不内联更糟：omp 会静默不送达、dsh 会砖化整条会话。
    if (!info) {
      plain.push(path);
      skippedImages++;
      continue;
    }
    if (opts.maxImagePixels !== undefined && info.width * info.height > opts.maxImagePixels) {
      plain.push(path);
      skippedImages++;
      continue;
    }
    if (
      opts.maxImageDimension !== undefined &&
      (info.width > opts.maxImageDimension || info.height > opts.maxImageDimension)
    ) {
      plain.push(path);
      skippedImages++;
      continue;
    }
    images.push({
      mediaType: info.mediaType,
      bytes,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      width: info.width,
      height: info.height,
      name: basename(path),
    });
  }
  return { images, plain, skippedImages };
}

// ─────────────────────────── 内容寻址实体落盘 ───────────────────────────

/**
 * 把一个**内容寻址**实体写到位（omp 的 blob / dsh 的附件对象共用这一条写盘契约；两者
 * 的目录布局不同，但「原子 + 幂等 + 绝不覆盖」这条必须逐字一致）：
 *
 *   · **目标已存在 → 校验摘要后直接返回**（内容寻址 ⇒ 摘要即身份）。既有实体可能是
 *     别的会话正在用的、也可能是引擎自己写的，**一个字节都不动**；摘要不符（撞哈希 /
 *     被外部篡改）→ 抛错让调用方回落文本种子并记账（**不静默**），绝不覆盖。
 *   · 目标不存在 → 先写 `<target>.tmp-<pid>` 再 rename（同目录原子替换）。半个实体
 *     比不写更糟：dsh 侧缺实体会让整条会话**此后每回合都失败**（见 dshCodec 的引用硬约束）。
 *   · 失败清掉临时文件再抛（调用方回落）。**边界如实说明**：进程被杀在 write 与 rename
 *     之间会留下 `.tmp-<pid>` 残骸 —— 两个引擎都能容忍它（omp 的 blob 目录无索引、
 *     dsh 的 `objects/` 不参与 `session/list`），且下次同 hash 重试会正常落位。
 *
 * （与引擎自己的写法对齐：dsh 走 `publishImmutableObject` 的「暂存 → 落位 → 摘要校验的
 *  EEXIST 去重」，omp 的 blob-store 亦为内容寻址；我们只是用最朴素的 temp+rename 复刻
 *  这条语义，不引入硬链接 —— 硬链接会多出一个 inode 名，收益仅是「OS 打开器可读」。）
 *
 * 两处**如实标注的差异**（都不是正确性差异，但别以为我们逐字节复刻了引擎的写盘）：
 *   · dsh 会把对象置为只读 0400，我们保留默认权限 —— 引擎只**读**这些对象，
 *     而 Windows 上的只读位会给清理/重试带来额外失败面（收益不抵风险）；
 *   · dsh 会 fsync（含目录项），我们不做 fsync —— 掉电窗口内可能丢一个刚落的实体，
 *     后果是「这张图解析不到」而不是「会话文件坏了」（下一次交接重试会补上）。
 */
export function publishContentAddressedFile(target: string, bytes: Buffer, sha256: string): void {
  if (existsSync(target)) {
    const existing = readFileSync(target);
    if (createHash('sha256').update(existing).digest('hex') !== sha256) {
      throw new Error(`content-addressed entity does not match its digest: ${target}`);
    }
    return;
  }
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, bytes);
    renameSync(tmp, target);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* 清理尽力而为：原错才是要抛的那个 */
    }
    throw err;
  }
}
