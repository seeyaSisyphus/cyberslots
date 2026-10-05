/** 搜索意图判定：输入框现值 vs 已提交搜索词 → 回车该干什么。
 * 单一真源，供桌面 GlobalSearchDialog 与移动端 SearchSheet 共享，
 * 确保两端提交口径锁步，符合契约 24（跨端纯逻辑单实现）。 */

/** 当前显示的结果是否属于旧搜索词（需要变暗 + 提示）。 */
export function isStaleSearch(input: string, committed: string): boolean {
  const q = input.trim();
  return q.length > 0 && q !== committed;
}

/** 输入框现值 vs 已提交搜索词 → 回车该干什么。 */
export function searchEnterIntent(input: string, committed: string): 'run' | 'open' {
  return input.trim() === committed ? 'open' : 'run';
}