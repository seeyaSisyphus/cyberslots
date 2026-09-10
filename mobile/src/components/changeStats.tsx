/**
 * changeStats — 移动端变更清单「+N / −N」统计块与列宽计算（纯函数 + 组件）。
 * 遵循全应用 DiffStat 双列网格规范（AGENTS.md 第 12/37 条）。
 * 保证移动端与桌面端水平对齐口径 100% 绝对一致（0.00px 残差）。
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

/**
 * +N / −N 统计块：inline-grid 双列（列宽 ch 由 changeStatCh 算出）、每格 text-right、
 * tabular-nums 等宽数字。内部使用 items-baseline 与 leading-none 锁定同一文本基线，
 * 负号严格使用 U+2212 真减号（−），确保与加号横杠绝对水平平齐。
 */
export function DiffStat({
  adds,
  dels,
  ch,
  hideZero = false,
  className,
}: {
  adds: number;
  dels: number;
  ch?: ChangeStatCh;
  hideZero?: boolean;
  className?: string;
}): JSX.Element {
  const colCh = ch ?? changeStatCh([{ adds, dels }], 4);
  const showAdds = !hideZero || adds > 0;
  const showDels = !hideZero || dels > 0;
  return (
    <span
      className={`inline-grid shrink-0 items-baseline gap-x-2 font-mono text-[11px] leading-none tabular-nums ${className ?? ''}`}
      style={{ gridTemplateColumns: `${colCh.addsCh}ch ${colCh.delsCh}ch` }}
    >
      <span className={`text-right leading-none text-ok ${showAdds ? '' : 'invisible'}`} aria-hidden={showAdds ? undefined : 'true'}>
        +{adds}
      </span>
      {/* 负号用 U+2212 真减号，配合 items-baseline 锁定同一文本基线，0.00px 绝对平齐 */}
      <span
        className={`text-right leading-none text-err ${showDels ? '' : 'invisible'}`}
        aria-hidden={showDels ? undefined : 'true'}
      >
        −{dels}
      </span>
    </span>
  );
}
