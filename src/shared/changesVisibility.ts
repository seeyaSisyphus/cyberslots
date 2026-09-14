/**
 * changesVisibility — 输入框上方「N 个文件改动」行条的可见性判定（纯函数）。
 *
 * 唯一真源：桌面 ChangesBar / Composer 与手机端 ChangesStatusPill / SessionPage
 * 一律从这里 import，改一处即全端生效。桌面 SessionChangeEntry 与手机端
 * RemoteSessionChangeEntry 字段相同，故此处只声明两端共有的最小结构子集，
 * 不把任一端协议类型带进 shared。
 */

/** 变更条目最小结构（两端协议类型的共有字段子集）。 */
export interface ChangeEntryLike {
  path: string;
  adds: number;
  dels: number;
  /** 省略 = true；false = 引擎事件直报但影子 git 不可见（无行数、不提供 diff 与回退）。 */
  tracked?: boolean;
}

/** 变更清单签名：排序后 `path:adds:dels:tracked` 行拼接 —— 清单真更新
 *  （增删文件、行数变化、tracked 翻转）才变，顺序抖动不算。 */
export function changesSignature(entries: readonly ChangeEntryLike[]): string {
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
export function resolveVisibleChanges<T extends ChangeEntryLike>(
  entries: T[],
  dismissed: string | undefined,
): T[] | null {
  if (entries.length === 0) return null;
  if (dismissed === changesSignature(entries)) return null;
  return entries;
}
