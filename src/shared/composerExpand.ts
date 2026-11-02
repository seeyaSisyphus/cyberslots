/**
 * composerExpand — 双端会话输入框「原地上浮放大」与收缩态自适应尺寸的纯规则真源。
 *
 * 保持平台无关、零外部依赖与零多余分配（长文粘贴时不调用 `split('\n')` 产生万级子串数组）。
 */

/** 输入达到该行数（即超出 3 行）时，浮现快捷放大入口。 */
export const EXPAND_LINE_THRESHOLD = 4;

/** 移动端收缩态输入框最小高度（2 行黄金触控保底，契约 36）。 */
export const MOBILE_INPUT_MIN_HEIGHT = 52;

/** 移动端收缩态输入框最大高度（3.5 行封顶，露出第 4 行半截字头提示未完）。 */
export const MOBILE_INPUT_MAX_HEIGHT = 82;

/** 移动端 3 行完整内容高度阈值：软折行 `scrollHeight` 超出该值视作超出 3 行。 */
export const MOBILE_INPUT_THREE_LINE_HEIGHT = 72;

/** 桌面端收缩态 `ChipInput` 软折行高度阈值（超出 3 行视作可快捷放大）。 */
export const DESKTOP_INPUT_OVERFLOW_HEIGHT = 96;

export interface CaretRange {
  start: number;
  end: number;
}

/**
 * O(minLines) 扫描换行符判定是否达到指定行数，避免大段粘贴时 `split('\n')` 分配整组字符串。
 */
export function hasMinLines(text: string, minLines: number): boolean {
  if (minLines <= 1) return true;
  let lines = 1;
  let idx = text.indexOf('\n');
  while (idx !== -1) {
    lines += 1;
    if (lines >= minLines) return true;
    idx = text.indexOf('\n', idx + 1);
  }
  return false;
}

/**
 * 是否达到「快捷放大按钮」显现条件：硬换行超出 3 行（>= 4 行）或软折行实测高度超阈值。
 */
export function isOverExpandLineThreshold(text: string, scrollOverflow = false): boolean {
  return scrollOverflow || hasMinLines(text, EXPAND_LINE_THRESHOLD);
}

/**
 * 收缩态输入框高度夹紧（移动端 `scrollHeight` 动态撑高用）。
 */
export function computeCollapsedInputHeight(
  scrollHeight: number,
  minHeight = MOBILE_INPUT_MIN_HEIGHT,
  maxHeight = MOBILE_INPUT_MAX_HEIGHT,
): number {
  const safe = Number.isFinite(scrollHeight) ? scrollHeight : minHeight;
  return Math.min(maxHeight, Math.max(minHeight, safe));
}

/**
 * 从菜单触发放大并重新聚焦时的落点归一（契约 172）：
 * - 有历史用户落点：夹紧到 `[0, valueLength]`，且保证 `end >= start`；
 * - 无历史落点（如恢复草稿后首次从菜单展开）：落到文本末尾，绝不落回开头 0。
 */
export function resolveExpandedCaret(
  valueLength: number,
  hint: CaretRange | null | undefined,
): CaretRange {
  const max = Math.max(0, valueLength);
  if (!hint) return { start: max, end: max };
  const start = Math.min(Math.max(hint.start, 0), max);
  const end = Math.min(Math.max(hint.end, start), max);
  return { start, end };
}
