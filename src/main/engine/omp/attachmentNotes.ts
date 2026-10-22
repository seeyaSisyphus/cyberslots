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
 * 为什么单独成文件：`OmpAdapter.ts` 已远超通用体量预算（契约 452），新增逻辑
 * 一律外移；本模块无状态、无 IO 之外的依赖，可直接单测。
 */

import { log } from '../../log/logger';
import { readInlineImageCapped } from '../imageCap';

export interface OmpAttachmentPartition {
  /** 可内联下发的图片块（协议 `images` 字段）。 */
  images: Array<{ type: 'image'; data: string; mimeType: string }>;
  /** 非图片 / 读不出的附件 → 正文注记（`[附件] <path>`）。 */
  notes: string[];
}

export function partitionOmpAttachments(paths: string[] | undefined): OmpAttachmentPartition {
  const images: Array<{ type: 'image'; data: string; mimeType: string }> = [];
  const notes: string[] = [];
  for (const path of paths ?? []) {
    const img = readInlineImageCapped(path);
    if (img) images.push({ type: 'image', data: img.data, mimeType: img.mediaType });
    else notes.push(`[附件] ${path}`);
  }
  if (notes.length) {
    log.debug('engine.omp', 'attachments degraded to path notes', { count: notes.length, images: images.length });
  }
  return { images, notes };
}

/** 正文 + 注记：先诉求后路径；空正文时只留注记。 */
export function withAttachmentNotes(text: string, notes: readonly string[]): string {
  return notes.length ? [text, ...notes].filter(Boolean).join('\n') : text;
}
