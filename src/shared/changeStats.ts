/**
 * changeStats — 变更清单「+N / −N」统计块的**列宽计算**（纯函数，双端共用）。
 *
 * 为什么这里只有列宽算法：`DiffStat` 组件本身（inline-grid 双列 + U+2212 真减号 +
 * `invisible` 保列位）的实现已上收到 `src/shared-ui/components/DiffStat.tsx`
 * （跨端共享表现层；R2 仍只管 `src/shared` 的纯逻辑），两端 `changeStats.tsx`
 * 只留 re-export barrel；列宽算法（`changeStatCh`）仍是「+N/−N 列宽对齐」的唯一
 * 口径，必须单源 —— 它决定 `gridTemplateColumns` 的 ch 值，两端算错一处就会出现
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
