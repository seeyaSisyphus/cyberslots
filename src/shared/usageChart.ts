/**
 * usageChart — 用量折线图的几何与配色真源（纯函数/常量，零平台依赖）。
 *
 * 桌面 UsageView 与手机端 UsageStatsTab 的图表壳（SVG 结构、Tailwind 类名、
 * 交互事件）刻意留在各端，这里只收敛两端逐字重复的**纯几何/纯数值**部分。
 *
 * 说明：计划书提到的 `buildPoints` / `pick` 在实现里是各自图表组件内部的闭包
 * （依赖组件级 PAD/H 布局常量与 hover 状态），不是可独立下沉的纯函数，
 * 强行抽取会把布局耦合搬进 shared —— 故不抽，组件壳保持端内。
 */

/** 四条曲线的品牌配色（两端逐字一致，手机端/桌面端同图同色）。 */
export const COLOR_INPUT = '#3b82f6';
export const COLOR_OUTPUT = '#22c55e';
export const COLOR_CACHE = '#a855f7';
export const COLOR_REQ = '#f97316';

/** 轴刻度上限取整到 1/2/5×10^k，避免顶格贴边。 */
export function niceCeil(v: number): number {
  if (v <= 0) return 1;
  const k = Math.floor(Math.log10(v));
  // 负指数走 1/10^-k：IEEE 除法正确舍入，与 1e-k 字面量逐位一致。
  // 直写 10 ** -k 的舍入随 V8 版本漂移（Node 22 上低于字面量 1 ulp，会把恰好
  // 1/2/5×10^k 的值误判进档；Node 24 已修正），除法形式在两个引擎上都稳定。
  const p = k >= 0 ? 10 ** k : 1 / 10 ** -k;
  const m = v / p;
  const mm = m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10;
  return mm * p;
}

/** 轴刻度文字：≥1e6 一位小数 M，≥1000 一位小数 k，否则取整原值。 */
export function fmtAxis(v: number): string {
  if (v >= 1_000_000) return `${Math.round(v / 100_000) / 10}M`;
  if (v >= 1000) return `${Math.round(v / 100) / 10}k`;
  return String(Math.round(v));
}

/** 相邻点间用对称三次贝塞尔平滑（控制点取中点，纵向不越界）。 */
export function smoothPath(pts: Array<{ x: number; y: number }>): string {
  const head = pts[0];
  if (!head) return '';
  let d = `M${head.x},${head.y}`;
  let prev = head;
  for (const p of pts.slice(1)) {
    const mx = (prev.x + p.x) / 2;
    d += ` C${mx},${prev.y} ${mx},${p.y} ${p.x},${p.y}`;
    prev = p;
  }
  return d;
}
