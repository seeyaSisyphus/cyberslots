/**
 * groupExpand — 双端「组内会话展开阶梯」单一真源（契约 202：公共判据禁止两端各写一份）。
 *
 * 用户口径（双端同构）：默认 7 条 → 第 1 次 +10（17）→ 第 2 次 +15（32）→ 再点全展。
 * 手机端 `SessionListRows` 按「树棵数」限流，桌面侧栏按「编排行数」限流，口径不同，
 * 但阶梯停靠点 MUST 共用本表 —— 否则两端同一组会点出不同节奏。
 */

/** 默认可见条数（组内首次展开的上限）。 */
export const GROUP_VISIBLE_DEFAULT = 7;

/** 阶梯累计停靠点：7 → 17（+10）→ 32（+15）；超出即全展。 */
export const GROUP_VISIBLE_STEPS = [7, 17, 32] as const;

/** 阶梯展开各阶段的规划步进值（方案 A 规约步进，锁定文案）：step 0 → 10（7→17），step 1 → 15（17→32）。 */
export const GROUP_STEP_INCREMENTS = [10, 15] as const;

/** 步序 → 本阶段规约步进值；最后一跳（超出阶梯表）返回 undefined。 */
export function groupStepIncrement(step: number): number | undefined {
  return GROUP_STEP_INCREMENTS[step];
}

/** 全展阶段的步序（= 阶梯表长度）：该步不限流。 */
export const GROUP_VISIBLE_ALL_STEP = GROUP_VISIBLE_STEPS.length;

/** 步序 → 允许展示条数；`undefined`（无阶段概念/平铺视图）或超出台阶表即全量。 */
export function groupVisibleLimitForStep(step: number | undefined): number {
  if (step === undefined) return Infinity;
  return GROUP_VISIBLE_STEPS[step] ?? Infinity;
}

/** 当前上限 → 下一次点「展开」应停靠的上限；没有更靠后的台阶即全量。 */
export function nextGroupVisibleLimit(current: number): number {
  return GROUP_VISIBLE_STEPS.find((v) => v > current) ?? Infinity;
}

/**
 * 尾部「展开」按钮的文案档位（双端同构）：
 *  - `none`：无需按钮（总数未越过默认档，或已全部可见）；
 *  - `steps`：中间档 —— 报本次增量 + 剩余总数（如「展开 10 条（剩余 33 条）」）；
 *  - `all`：最后一跳 —— 只报剩余（如「展开剩余 8 条」）。
 */
export function groupShowMoreCopyKind(total: number, visibleCount: number): 'none' | 'steps' | 'all' {
  if (total <= GROUP_VISIBLE_DEFAULT || visibleCount >= total) return 'none';
  const next = nextGroupVisibleLimit(visibleCount);
  return next === Infinity || next >= total ? 'all' : 'steps';
}
