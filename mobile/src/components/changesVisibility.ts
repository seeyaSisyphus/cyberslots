/**
 * changesVisibility — 手机端输入框上方「N 个文件改动」行条的可见性判定（纯函数）。
 * 与桌面端 changesVisibility.ts 逻辑 100% 同构，SessionPage 与 ChangesStatusPill
 * 共用同一判定，避免出现「内容已隐藏、边框容器还在」的空壳条。
 */

import type { RemoteSessionChangeEntry } from '../rpc/protocol';

/** 变更清单签名：排序后 `path:adds:dels:tracked` 行拼接 —— 清单真更新
 *  （增删文件、行数变化、tracked 翻转）才变，顺序抖动不算。 */
export function changesSignature(entries: RemoteSessionChangeEntry[]): string {
  return entries
    .map((e) => `${e.path}:${e.adds}:${e.dels}:${e.tracked === false ? 0 : 1}`)
    .sort()
    .join('\n');
}

/**
 * 返回当前应展示的变更清单；不应展示时返回 null。规则：
 * - 空清单 → 隐藏。
 * - 手动关闭（dismissed === 内容签名）→ 保持隐藏，直至清单内容真更新。
 */
export function resolveVisibleChanges(entries: RemoteSessionChangeEntry[], dismissed: string | undefined): RemoteSessionChangeEntry[] | null {
  if (entries.length === 0) return null;
  if (dismissed === changesSignature(entries)) return null;
  return entries;
}
