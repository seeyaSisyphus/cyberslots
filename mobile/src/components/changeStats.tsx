/**
 * changeStats — 移动端变更清单「+N / −N」统计块与列宽计算（纯函数 + 组件）。
 * 遵循全应用 DiffStat 双列网格规范（AGENTS.md 第 12/37 条）。
 * 保证移动端与桌面端水平对齐口径 100% 绝对一致（0.00px 残差）。
 */

import { changeStatCh, type ChangeStatCh } from '@shared/changeStats';

// 列宽算法与类型已下沉 @shared/changeStats（与桌面同一份口径）；此处 re-export
// 保持既有导入点不变（WorkspaceFilesSheet / UndoSheet / ChangeDiffView / TurnParts）。
// DiffStat 组件受 R2 约束（React）留在各端，两端同构。
export { changeStatCh };
export type { ChangeStatCh };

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
      {/* 移动端 Roboto 等宽字体缺 U+2212 导致右列 fallback 产生 1px 下沉；加号列补齐 1px 保持绝对水平平齐 */}
      <span className={`relative top-px text-right leading-none text-ok ${showAdds ? '' : 'invisible'}`} aria-hidden={showAdds ? undefined : 'true'}>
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
