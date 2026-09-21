/**
 * changeStats — 变更清单「+N / −N」统计块的**列宽计算**（纯函数，双端共用）。
 *
 * 为什么只下沉这一半：`DiffStat` 组件（inline-grid 双列 + U+2212 真减号 +
 * `invisible` 保列位）两端逐字相同，但它是 React 组件、受 R2 约束进不了 shared，
 * 故各端各留一份壳；列宽算法（`changeStatCh`）是「+N/−N 列宽对齐」的唯一口径，
 * 必须单源 —— 它决定 `gridTemplateColumns` 的 ch 值，两端算错一处就会出现
 * 「单数幽灵空格膨胀 / 三位数挤推列错位」（AGENTS.md 第 12/37 条实测收口过的坑）。
 *
 * 【严禁随意修改】本对齐口径（含 minCh 保底与符号位计入宽度）历经多次回归反复
 * 收口，除非用户主动提出排版变更要求，否则不要改动本文件与两端 DiffStat 的
 * 对齐结构。
 */

/** 统计列宽（ch 单位）：addsCh = 「+N」整串最大长度，delsCh = 「−N」同理。 */
export interface ChangeStatCh {
  addsCh: number;
  delsCh: number;
}

/**
 * 取 values（表头合计 + 全部 tracked 行）里「+N」「−N」整串的最大长度。
 * 符号位计入宽度；空清单保底「+0」「-0」的 2ch。
 */
export function changeStatCh(values: Array<{ adds: number; dels: number }>, minCh = 2): ChangeStatCh {
  let addsCh = minCh;
  let delsCh = minCh;
  for (const v of values) {
    addsCh = Math.max(addsCh, `+${v.adds}`.length);
    delsCh = Math.max(delsCh, `-${v.dels}`.length);
  }
  return { addsCh, delsCh };
}
