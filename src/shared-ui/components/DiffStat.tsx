/**
 * DiffStat — 变更清单「+N / −N」统计块（跨端唯一实现）。
 * ChangesBar（输入框上方变更条）、WorkspacePanel 变更列表与 MessageItem 的 EditCard
 * 三处全局共用该对齐机制，保证全应用水平对齐口径 100% 绝对一致（0.00px 残差）。
 *
 * 桌面与移动端的 `changeStats.tsx` 只保留 re-export barrel：列宽算法仍来自
 * `@shared/changeStats`（双端唯一口径），组件实现只此一份。
 *
 * 【严禁随意修改】：本对齐逻辑（包括 inline-grid 双列、gap-x-2 间距、minCh 保底、
 * 负号 top-[0.3px] 光学平齐及 hideZero invisible 占位）历经多次回归反复收口，
 * 专为解决「单数幽灵空格膨胀（13.2px）」与「三位数向左挤推列错位」问题。
 * 除非用户主动明确提出排版变更要求，否则严禁修改本文件及相关消费组件的对齐结构！
 *
 * 编辑卡专属的 `letterSlot`（2026-11-05 用户裁决：A/M/D 不再紧跟文件名，并入统计簇）
 * 在双列前追加 1ch 变更性质列；未上报 `changeKind` 时以 invisible 占位，保证
 * 三槽（letter / adds / dels）跨卡纵向对齐。不传 `letterSlot` 的消费方（ChangesBar /
 * WorkspacePanel）仍是原双列网格，列宽口径不变。
 */

import { changeStatCh, type ChangeStatCh } from '@shared/changeStats';

/** 变更性质字母（A/M/D）的唯一展示口径：add→A 绿 / modify→M 琥珀 / delete→D 红。 */
const CHANGE_LETTER = {
  add: ['A', 'text-ok'],
  modify: ['M', 'text-warn'],
  delete: ['D', 'text-err'],
} as const;

/**
 * +N / −N 统计块：inline-grid 双列（列宽 ch 由 changeStatCh 算出）、每格 text-right、
 * tabular-nums 等宽数字（ch 列宽才精确，沿用表头既有惯例）。self-center：
 * 行容器多为 items-baseline，本块是非文本项，按行内混排规范居中（AGENTS.md）。
 * 编辑卡开启 `letterSlot` 时前置 1ch 变更性质列，其余消费方保持原双列。
 */
export function DiffStat({
  adds,
  dels,
  ch,
  hideZero = false,
  className,
  changeKind,
  letterSlot = false,
}: {
  adds: number;
  dels: number;
  ch?: ChangeStatCh;
  hideZero?: boolean;
  className?: string;
  /** 变更性质（引擎显式上报才有）；仅 `letterSlot` 开启时参与渲染。 */
  changeKind?: 'add' | 'modify' | 'delete';
  /** 编辑卡专属：在 +N/−N 前保留 1ch 字母槽（未上报时 invisible 占位），保三槽列位对齐。 */
  letterSlot?: boolean;
}): JSX.Element {
  const colCh = ch ?? changeStatCh([{ adds, dels }], 4);
  const showAdds = !hideZero || adds > 0;
  const showDels = !hideZero || dels > 0;
  const letter = changeKind ? CHANGE_LETTER[changeKind] : null;
  return (
    <span
      className={`inline-grid shrink-0 items-baseline gap-x-2 font-mono text-[11px] leading-none tabular-nums ${className ?? ''}`}
      style={{ gridTemplateColumns: `${letterSlot ? '1ch ' : ''}${colCh.addsCh}ch ${colCh.delsCh}ch` }}
    >
      {letterSlot && (
        <span
          className={`text-center leading-none font-medium ${letter ? letter[1] : 'invisible'}`}
          aria-hidden={letter ? undefined : 'true'}
        >
          {letter ? letter[0] : 'M'}
        </span>
      )}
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
