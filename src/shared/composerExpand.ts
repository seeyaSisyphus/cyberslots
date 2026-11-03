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

/** 输入框原地上浮四态状态机（覆盖展开中、已展开、收起中与半途反向打断）。 */
export type ComposerExpandPhase = 'collapsed' | 'expanding' | 'expanded' | 'collapsing';

/** 双端统一阻尼减速曲线（契约 139）。 */
export const COMPOSER_EXPAND_EASE = 'cubic-bezier(0.32, 0.72, 0, 1)';

/** 上浮展开基础与封顶时长（ms）：大跨度纵向生长留足可感知的优雅减速段。 */
export const COMPOSER_EXPAND_BASE_MS = 260;
export const COMPOSER_EXPAND_MAX_MS = 360;

/** 原位收起基础与封顶时长（ms）：回落略干脆，末端阻尼零回弹。 */
export const COMPOSER_COLLAPSE_BASE_MS = 240;
export const COMPOSER_COLLAPSE_MAX_MS = 340;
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

/**
 * 由目标布尔态 `expanded` 与当前视觉落定态 `visualPhase` 推导本帧生效相位：
 * - 同帧立即进入 `expanding` / `collapsing`，杜绝首帧闪烁或提前回流；
 * - 支持动画半途随时反向打断（`expanding -> collapsing` / `collapsing -> expanding`）。
 */
export function deriveComposerExpandPhase(
  expanded: boolean,
  visualPhase: ComposerExpandPhase,
): ComposerExpandPhase {
  if (expanded) {
    return visualPhase === 'expanded' ? 'expanded' : 'expanding';
  }
  return visualPhase === 'collapsed' ? 'collapsed' : 'collapsing';
}

/**
 * 按起止像素差计算平滑过渡时长：
 * - 无位移（`< 1px`，如无布局的测试环境或同高）返回 `0`（同步落定，不挂定时器）；
 * - 正常行程按 `deltaPx / 8` 温和补偿并夹紧在 `[baseMs, maxMs]`。
 */
export function computeComposerExpandDurationMs(
  deltaPx: number,
  expanding: boolean,
  baseMs = expanding ? COMPOSER_EXPAND_BASE_MS : COMPOSER_COLLAPSE_BASE_MS,
  maxMs = expanding ? COMPOSER_EXPAND_MAX_MS : COMPOSER_COLLAPSE_MAX_MS,
): number {
  if (!Number.isFinite(deltaPx) || Math.abs(deltaPx) < 1 || baseMs <= 4 || maxMs <= 4) {
    return 0;
  }
  const safeMax = Math.max(baseMs, maxMs);
  return Math.min(safeMax, Math.round(baseMs + Math.abs(deltaPx) / 8));
}
