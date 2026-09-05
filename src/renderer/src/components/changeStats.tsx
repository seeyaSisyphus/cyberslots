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
      className={`inline-grid shrink-0 self-center gap-x-2 font-mono text-[11px] tabular-nums ${className ?? ''}`}
      style={{ gridTemplateColumns: `${colCh.addsCh}ch ${colCh.delsCh}ch` }}
    >
      <span className={`text-right text-ok ${showAdds ? '' : 'invisible'}`} aria-hidden={showAdds ? undefined : 'true'}>
        +{adds}
      </span>
      {/* 负号用 U+2212 真减号：U+002D 连字符墨迹质心比数字低 1px（+ 号则对齐），
          U+2212 与数字同中带（探针实测 Δ=−0.05px，scripts/_stat-align.cjs）；
          宽度同为 1ch / 1 字符，changeStatCh 列宽计算不受影响。 */}
      {/* 下移 0.3px 用 relative 而非 translate-y：分数 transform 会进合成层并按
          亚像素重采样（dpr=1 真发虚），relative 由文本栅格吸附、不产合成层。 */}
      <span
        className={`relative top-[0.3px] text-right text-err ${showDels ? '' : 'invisible'}`}
        aria-hidden={showDels ? undefined : 'true'}
      >
        −{dels}
      </span>
    </span>
  );
}
