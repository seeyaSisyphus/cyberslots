/**
 * recordCrop — 录制裁图的落盘与「空白帧退化」（宿主无关的纯副作用集中点）。
 *
 * 背景：录制裁图是在**交付时刻**按采集时的 `box` 现场重裁的。下拉项、菜单项、弹窗按钮
 * 这些「点完就收起/关闭」的元素，到交付时原坐标只剩白底 —— 实测 6 步里 3 张纯白、2 张
 * 只剩一个下拉箭头（443×66 的 PNG 只有 308 字节，就是整块单色的特征）。
 *
 * 这类图对模型是**误导性信息**（看起来像「这里本来什么都没有」），比不附图更糟。
 * 退化顺序：空白帧 → 该步**采集时刻**的缩略图（≤200px，仍是当时那帧）；没有缩略图 →
 * 不附图。判定函数在 `recordFrame`（可单测），这里只做「判定 + 写盘」的编排。
 */

import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nativeImage } from 'electron';
import type { NativeImage } from 'electron';

import type { WebRecordingStep } from '../../shared/webBrowser';
import { looksBlankBitmap } from './recordFrame';

/** 落盘结果：`dir` 供调用方登记（丢弃/未交付时整目录回收），`path` 是附件路径。 */
export interface StoredCrop {
  path: string;
  dir: string;
}

export function storeRecordCrop(opts: {
  /** 中转根目录（未交付登记的裁图都在它下面）。 */
  root: string;
  /** 本次重裁结果；null = 截图链路失败（等同空白）。 */
  image: NativeImage | null;
  /** 该步采集时刻的缩略图（data URL）；空白帧时用它兜底。 */
  thumbDataUrl?: string;
}): StoredCrop | undefined {
  const blank = !opts.image || looksBlankBitmap(opts.image.toBitmap());
  const thumb = blank && opts.thumbDataUrl ? nativeImage.createFromDataURL(opts.thumbDataUrl) : null;
  const png = thumb && !thumb.isEmpty() ? thumb.toPNG() : blank ? null : opts.image!.toPNG();
  if (!png) return undefined;
  mkdirSync(opts.root, { recursive: true });
  const dir = mkdtempSync(join(opts.root, 'step-'));
  const path = join(dir, `step-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.png`);
  writeFileSync(path, png);
  return { path, dir };
}

/** 给选中步骤补图：已生成且文件仍在的复用，缺的现裁（截图失败不阻塞交付）。
 *
 *  `ids` 只决定补图范围；清单本身由调用方全量返回 —— 只回子集会让无 box 的步骤
 *  （navigate / document 级 press）在交付时整类消失。 */
export async function ensureStepCrops(
  steps: WebRecordingStep[],
  ids: Set<string>,
  crop: (step: WebRecordingStep) => Promise<string | undefined>,
): Promise<void> {
  for (const step of steps) {
    if (!ids.has(step.id) || !step.box) continue;
    if (step.attachmentPath && existsSync(step.attachmentPath)) continue;
    try {
      const p = await crop(step);
      if (p) step.attachmentPath = p;
    } catch { /* 截图失败不阻塞交付 */ }
  }
}
