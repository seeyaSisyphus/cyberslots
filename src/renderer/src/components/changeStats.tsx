/**
 * changeStats — 变更清单「+N / −N」统计块与列宽计算（纯函数 + 组件）。
 * ChangesBar（输入框上方变更条）、WorkspacePanel 变更列表与 MessageItem 的 EditCard
 * 三处全局共用该对齐机制，保证全应用水平对齐口径 100% 绝对一致（0.00px 残差）。
 * 
 * 【严禁随意修改】：本对齐逻辑（包括 inline-grid 双列、gap-x-2 间距、minCh 保底、
 * 负号 top-[0.3px] 光学平齐及 hideZero invisible 占位）历经多次回归反复收口，
 * 专为解决「单数幽灵空格膨胀（13.2px）」与「三位数向左挤推列错位」问题。
 * 除非用户主动明确提出排版变更要求，否则严禁修改本文件及相关消费组件的对齐结构！
 */

import { changeStatCh, type ChangeStatCh } from '@shared/changeStats';

// 列宽算法与类型已下沉 @shared/changeStats（双端唯一口径）；此处 re-export 保持
// 既有导入点不变（ChangesBar / WorkspacePanel / MessageItem 等）。DiffStat 组件受
// R2 约束（React）留在各端，两端同构。
export { changeStatCh };
export type { ChangeStatCh };

/**
 * +N / −N 统计块：inline-grid 双列（列宽 ch 由 changeStatCh 算出）、每格 text-right、
 * tabular-nums 等宽数字（ch 列宽才精确，沿用表头既有惯例）。self-center：
 * 行容器多为 items-baseline，本块是非文本项，按行内混排规范居中（AGENTS.md）。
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
