/**
 * starGlyphs — 两种 AI 星芒的 path 生成（双端唯一真源）。
 *
 * 仓库里有两个**不同字形**的星，历史上各自被抄了 3~4 份（`--dupes` 巡检里
 * `starPath` 一度是跨文件重复最多的符号之一）：
 *
 *  - `starPath(r)`        —— 品牌四角星芒 ✦（凹弧四瓣，三次贝塞尔，a=0.105r / b=0.34r）。
 *                            用于 BrandMark / BrandHero / BrandSpinner 与 brand.tsx。
 *  - `orbitStarPath(x,y,r)` —— 公转轨道上的小星（四段 Q 曲线，q=0.22r）。
 *                            用于引擎/子代理圆片的 `engine-orbit-ring` 与任务卡星环。
 *
 * 两者**不可互换**：曲线体不同，混用会让同一处的星变形。改字形只改这里，
 * 两端（含测试指纹 `glyphs.render.test.tsx`）一起跟随。
 */

/** 品牌四角星芒 ✦ path（中心 0,0，凹弧四瓣）。传入半径 r，返回以原点为中心的 path。 */
export function starPath(r: number): string {
  const a = 0.105 * r;
  const b = 0.34 * r;
  return (
    `M 0 ${-r} C ${a} ${-b} ${b} ${-a} ${r} 0 C ${b} ${a} ${a} ${b} 0 ${r} ` +
    `C ${-a} ${b} ${-b} ${a} ${-r} 0 C ${-b} ${-a} ${-a} ${-b} 0 ${-r} Z`
  );
}

/** 轨道小星 path（四段 Q 曲线，q = 0.22r）。传入圆心与半径，返回该圆心的 path。 */
export function orbitStarPath(cx: number, cy: number, r: number): string {
  const q = r * 0.22;
  return `M ${cx} ${cy - r} Q ${cx + q} ${cy - q} ${cx + r} ${cy} Q ${cx + q} ${cy + q} ${cx} ${cy + r} Q ${cx - q} ${cy + q} ${cx - r} ${cy} Q ${cx - q} ${cy - q} ${cx} ${cy - r} Z`;
}
