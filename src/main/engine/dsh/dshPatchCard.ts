/**
 * dshPatchCard — `apply_patch` 结果帧的卡面映射（叶子件）。
 *
 * 上游 `apply_patch` 的官方 `presentationMeta` = `{diffs:[{path, oldText, newText}],
 * stopped}`。适配器把**首份** diff 交给卡面 diff 视图、把**全部**路径交给变更归因
 * （`locations` → `fileMutationRisk.mutationPathsForEvent`）。形状不符 / 旧版无
 * meta → 返回空对象（不猜、不造 diff）。
 */
import type { ToolCallContent } from '@shared/types';

import { isObj } from './protocol';

export interface DshPatchCardParts {
  /** 全部改动路径（去重由上游保证；顺序保持 diffs 顺序）。 */
  locations?: string[];
  /** 第一份文件的 diff（卡面 diff 视图只支持单文件；多文件时其余靠 locations）。 */
  diff?: NonNullable<ToolCallContent['diff']>;
}

/** `presentationMeta` → 卡面 locations + 首份 diff。 */
export function dshPatchCardParts(meta: unknown): DshPatchCardParts {
  if (!isObj(meta) || !Array.isArray(meta.diffs)) return {};
  const diffs = meta.diffs.filter(
    (d): d is Record<string, unknown> => isObj(d) && typeof d.path === 'string',
  );
  if (diffs.length === 0) return {};
  const first = diffs[0]!;
  return {
    locations: diffs.map((d) => d.path as string),
    diff: {
      path: first.path as string,
      ...(typeof first.oldText === 'string' ? { oldText: first.oldText } : {}),
      ...(typeof first.newText === 'string' ? { newText: first.newText } : {}),
    },
  };
}
