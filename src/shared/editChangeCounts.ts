/**
 * editChangeCounts — 编辑卡（EditCard）新增/删除行数统计单一真源（契约 24）。
 *
 * 桌面 `EditCard` 与移动端 `ToolLeafCards.EditCard` 此前各复制了一份完全相同的
 * `changeCounts` + `countLineDiff`（DP LCS 行 diff）。统一抽到 `@shared/` 后，
 * 优先读适配器直接上报的 `additions` / `deletions`，其次解析 unified `patch`，
 * 最后按 `diff.oldText / newText` 做滚动数组 LCS（超过 2000 行返回 null 以防 O(N²) 卡顿）。
 */

export interface EditChangeCountSource {
  additions?: number;
  deletions?: number;
  patch?: string;
  diff?: {
    oldText?: string;
    newText?: string;
  };
}

export interface EditChangeCounts {
  adds: number;
  dels: number;
}

const MAX_LCS_LINES = 2000;

/** 对两段文本做行级 LCS，计算纯新增/删除行数；超大规模返回 null（界面降级不卡主线程）。 */
export function countLineDiff(oldText: string, newText: string): EditChangeCounts | null {
  const a = oldText ? oldText.split('\n') : [];
  const b = newText ? newText.split('\n') : [];
  if (a.length > MAX_LCS_LINES || b.length > MAX_LCS_LINES) return null;
  let prev = new Array<number>(b.length + 1).fill(0);
  let curr = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      curr[j] = a[i - 1] === b[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, curr[j - 1]!);
    }
    [prev, curr] = [curr, prev.fill(0)];
  }
  const lcs = prev[b.length]!;
  return { adds: b.length - lcs, dels: a.length - lcs };
}

/** 从编辑工具的内容/字段派生 `{ adds, dels }`；无法计算时返回 `null`。 */
export function editChangeCounts(src: EditChangeCountSource | undefined): EditChangeCounts | null {
  if (!src) return null;
  if (src.additions != null || src.deletions != null) {
    return { adds: src.additions ?? 0, dels: src.deletions ?? 0 };
  }
  if (src.patch) {
    let adds = 0;
    let dels = 0;
    for (const l of src.patch.split('\n')) {
      if (l.startsWith('+++') || l.startsWith('---')) continue;
      if (l.startsWith('+')) adds++;
      else if (l.startsWith('-')) dels++;
    }
    return { adds, dels };
  }
  if (src.diff && (src.diff.oldText != null || src.diff.newText != null)) {
    return countLineDiff(src.diff.oldText ?? '', src.diff.newText ?? '');
  }
  return null;
}
