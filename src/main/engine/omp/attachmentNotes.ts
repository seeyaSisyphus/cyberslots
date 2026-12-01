/**
 * OMP 附件分拣（叶子模块，契约 448/452）。
 *
 * OMP 的 `prompt` / `steer` RPC **只接受 `images`**（协议没有文件块）。非图片附件
 * 若不转成正文注记就会彻底消失：SessionManager 的文档文本提取只覆盖
 * `nativeExtensions` 之外的扩展名，命中 native 名单的文档仍以原路径下发，于是
 * `.txt/.md/.csv/.json/代码` 在 OMP 上对模型完全不可见；纯文档消息还会被
 * 「空消息」红线直接拒绝。
 *
 * 注记格式与 SessionManager 的 goal 通道（`[附件] ${p}`）、codex / opencode 的
 * 路径附注同构 —— 引擎可用自己的文件工具按路径读取，不依赖任何后端能力。
 * 读不出内联数据的图片（缺失 / 超大 / 损坏）同样降级为注记，而不是消失。
 *
 * 出站帧预算（契约 465 的延伸）：omp 传输层单帧上限 1MiB，`prompt` / `steer`
 * 的 images 是 base64 内联，手机端 2048/q90 截图 base64 可达 1.6MB。调用方把
 * 「帧上限 − 正文/JSON 开销」作为 `maxTotalBase64Chars` 传入，本模块按图片原始
 * 体积分配预算并逐张压到预算内；压不下的图片降级为路径注记（不丢附件）。
 *
 * 为什么单独成文件：`OmpAdapter.ts` 已远超通用体量预算（契约 452），新增逻辑
 * 一律外移；本模块无状态、无 IO 之外的依赖，可直接单测。
 */

import { statSync } from 'node:fs';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { inlineImageMime, type InlineImage } from '../attachments';
import { ENGINE_INLINE_MAX_SIDE, readInlineImageCapped } from '../imageCap';

export interface OmpImageBlock {
  type: 'image';
  data: string;
  mimeType: string;
}

export interface OmpAttachmentPartition {
  /** 可内联下发的图片块（协议 `images` 字段）。 */
  images: OmpImageBlock[];
  /** 非图片 / 读不出的附件 → 正文注记（`[附件] <path>`）。 */
  notes: string[];
  /** 因出站帧预算不足而降级为注记的图片路径（诊断用，不进入正文）。 */
  budgetSkipped: string[];
}

export interface OmpAttachmentOptions {
  /** 所有图片 base64 字符数合计上限；缺省 = 不设预算（旧口径）。 */
  maxTotalBase64Chars?: number;
}

interface AttachmentEntry {
  path: string;
  index: number;
  image: boolean;
  size: number;
}

function readSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

export function partitionOmpAttachments(
  paths: string[] | undefined,
  options: OmpAttachmentOptions = {},
): OmpAttachmentPartition {
  const maxTotal = options.maxTotalBase64Chars ?? Number.POSITIVE_INFINITY;
  const entries: AttachmentEntry[] = (paths ?? []).map((path, index) => {
    const image = inlineImageMime(path) !== undefined;
    return { path, index, image, size: image ? readSize(path) : 0 };
  });

  // 大图先分预算：按原始体积降序处理，避免「小图先吃掉份额、大图只剩零头」。
  const imageEntries = entries.filter((entry) => entry.image).sort((a, b) => b.size - a.size);
  const picked = new Map<number, InlineImage>();
  const budgetSkipped: string[] = [];
  let remaining = maxTotal;
  let remainingImages = imageEntries.length;
  for (const entry of imageEntries) {
    const perImage = Number.isFinite(remaining)
      ? Math.max(0, Math.floor(remaining / Math.max(1, remainingImages)))
      : undefined;
    const img = readInlineImageCapped(entry.path, ENGINE_INLINE_MAX_SIDE, perImage);
    if (img) {
      picked.set(entry.index, img);
      remaining -= img.data.length;
    } else if (Number.isFinite(maxTotal) && entry.size > 0) {
      budgetSkipped.push(entry.path);
    }
    remainingImages -= 1;
  }

  const images: OmpImageBlock[] = [];
  const notes: string[] = [];
  for (const entry of entries) {
    const img = picked.get(entry.index);
    if (img) images.push({ type: 'image', data: img.data, mimeType: img.mediaType });
    else notes.push(`${L('[附件]', '[Attachment]')} ${entry.path}`);
  }
  if (notes.length) {
    log.debug('engine.omp', 'attachments degraded to path notes', { count: notes.length, images: images.length });
  }
  if (budgetSkipped.length) {
    log.warn('engine.omp', 'image attachments degraded to path notes (outbound frame budget)', {
      count: budgetSkipped.length,
      maxTotalBase64Chars: Number.isFinite(maxTotal) ? maxTotal : null,
    });
  }
  return { images, notes, budgetSkipped };
}

/** 正文 + 注记：先诉求后路径；空正文时只留注记。 */
export function withAttachmentNotes(text: string, notes: readonly string[]): string {
  return notes.length ? [text, ...notes].filter(Boolean).join('\n') : text;
}
