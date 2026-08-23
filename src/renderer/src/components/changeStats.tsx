/**
 * changeStats — 变更清单「+N / −N」统计块与列宽计算（纯函数 + 组件）。
 * ChangesBar（输入框上方变更条）与 WorkspacePanel 的 ChangesList 共用，
 * 保证两处口径一致：+N 一列、−N 一列，列内右对齐（个位数字边缘对齐成竖线），
 * 列宽按当前清单最长数字动态分配（− 数很长时 + 列整体左移让位）。
 * 表头合计与每一行用同一组件 + 同一组列宽（changeStatCh 一次算出），天然对齐。
 * tracked:false 行无统计，不参与列宽计算（调用方过滤后再传入）。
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
export function changeStatCh(values: Array<{ adds: number; dels: number }>): ChangeStatCh {
  let addsCh = 2;
  let delsCh = 2;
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
export function DiffStat({ adds, dels, ch }: { adds: number; dels: number; ch: ChangeStatCh }): JSX.Element {
  return (
    <span
      className="inline-grid shrink-0 self-center gap-x-2 font-mono text-[11px] tabular-nums"
      style={{ gridTemplateColumns: `${ch.addsCh}ch ${ch.delsCh}ch` }}
    >
      <span className="text-right text-ok">+{adds}</span>
      {/* 负号用 U+2212 真减号：U+002D 连字符墨迹质心比数字低 1px（+ 号则对齐），
          U+2212 与数字同中带（探针实测 Δ=−0.05px，scripts/_stat-align.cjs）；
          宽度同为 1ch / 1 字符，changeStatCh 列宽计算不受影响。 */}
      {/* 下移 0.3px 用 relative 而非 translate-y：分数 transform 会进合成层并按
          亚像素重采样（dpr=1 真发虚），relative 由文本栅格吸附、不产合成层。 */}
      <span className="relative top-[0.3px] text-right text-err">−{dels}</span>
    </span>
  );
}
