/**
 * 视觉像素比对引擎（BrowserService / visualCompareTool 使用的 Buffer 适配薄壳；
 * 核心 YIQ/抗锯齿/聚类实现统一落在 `@shared/visualDiffCore` 供 browser 与 webbrowser 共享）。
 */

import {
  compareVisualBitmaps,
  VISUAL_COMPARE_MAX_IMAGE_BYTES,
  VISUAL_COMPARE_MAX_PIXELS,
  type DiffRegionAttribution,
  type SnapshotBoxEntry,
  type VisualCompareOptions,
  type VisualComparisonCore,
  type VisualDiffRegion,
  type VisualMaskRect,
} from "@shared/visualDiffCore";

export {
  VISUAL_COMPARE_MAX_IMAGE_BYTES,
  VISUAL_COMPARE_MAX_PIXELS,
  type DiffRegionAttribution,
  type SnapshotBoxEntry,
  type VisualCompareOptions,
  type VisualDiffRegion,
  type VisualMaskRect,
};

export interface BitmapImage {
  width: number;
  height: number;
  bitmap: Buffer;
}

export interface VisualComparison extends Omit<VisualComparisonCore, "diff"> {
  diff?: BitmapImage;
}

export function compareVisualImages(
  baseline: BitmapImage,
  current: BitmapImage,
  thresholdOrOptions: number | VisualCompareOptions = 0.1,
  maxDiffRatioArg = 0,
  extraOptions?: VisualCompareOptions,
): VisualComparison {
  const opts: VisualCompareOptions =
    typeof thresholdOrOptions === "object"
      ? thresholdOrOptions
      : { ...extraOptions, threshold: thresholdOrOptions, maxDiffRatio: maxDiffRatioArg };
  const core = compareVisualBitmaps(baseline, current, opts);
  if (!core.diff) {
    const { diff: _omit, ...rest } = core;
    return rest;
  }
  return {
    ...core,
    diff: {
      width: core.diff.width,
      height: core.diff.height,
      bitmap: Buffer.from(core.diff.bitmap.buffer, core.diff.bitmap.byteOffset, core.diff.bitmap.byteLength),
    },
  };
}
