/** 编辑卡 +N −N 行数的主进程补算：omp / kimi / claude 适配器只透传 diff 片段
 *  （或全文 before/after），从不直给 additions/deletions；有这些 diff 数据却没
 *  行数时就地 LCS 补算填上，让卡面数字与展开内容同源同口径。
 *  引擎已显式上报 additions/deletions 的（opencode）不覆盖。 */

import type { ToolCallContent } from '@shared/types';

/** 单侧行数上限：LCS 计数 O(n·m)（滚动数组 O(m) 空间），超出放弃不填——
 *  宁可不显示行数，也不报伪造/超时数。 */
export const EDIT_COUNT_MAX_LINES = 5000;

/** oldText/newText 行级 LCS 推算增删行数。行尾归一化同 diffRows.splitLines
 *  （CRLF/CR/LF 全兼容，否则 Windows CRLF 全文误判为增删）。 */
export function countEditLines(oldText: string, newText: string): { adds: number; dels: number } | null {
  const a = oldText ? oldText.split(/\r\n|\n|\r/) : [];
  const b = newText ? newText.split(/\r\n|\n|\r/) : [];
  if (a.length > EDIT_COUNT_MAX_LINES || b.length > EDIT_COUNT_MAX_LINES) return null;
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

/** 有 diff 无行数时补算回填（原地修改）；已上报行数或无 diff 时不动。 */
export function fillEditCounts(c: ToolCallContent | undefined): void {
  if (!c || c.additions != null || c.deletions != null || !c.diff) return;
  const counts = countEditLines(c.diff.oldText ?? '', c.diff.newText ?? '');
  if (!counts) return;
  c.additions = counts.adds;
  c.deletions = counts.dels;
}
