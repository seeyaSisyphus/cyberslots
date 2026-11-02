/**
 * 测试用几何解算：Tailwind 间距 token → px（唯一来源）。
 *
 * 背景：`ChatColumnAlign.test.tsx` 与 `EditCard.align.test.tsx` 各自抄了一份
 * `SPACING_PX` / `tokenPx` / `spacePx`。轴契约测试要断言的是「两个盒子的左缘相等」，
 * 这类断言会越来越多（行条、卡片、浮层），解析器必须只有一份 —— 否则一处补了
 * `pl-[19px]` 另一处不认，几何断言就会静默算成 0 而「假绿」。
 *
 * 约定：未知 token **抛错**而不是返回 0；`gap-x-*` / `gap-y-*` 是单轴间距，按前缀
 * 读取水平间距时跳过。
 */

/** Tailwind 默认间距刻度（只列本仓实际用到的档位；新增档位在这里补）。 */
export const SPACING_PX: Record<string, number> = {
  '0': 0,
  '0.5': 2,
  '1': 4,
  '1.5': 6,
  '2': 8,
  '2.5': 10,
  '3': 12,
  '3.5': 14,
  '4': 16,
  '5': 20,
  '6': 24,
  '7': 28,
  '8': 32,
  '9': 36,
};

/**
 * 解析单个间距值（`3` / `[19px]` / `[3.25rem]`）。
 * @param val 类名里 `pl-` / `gap-` 之后的部分。
 * @returns 像素值。
 */
export function tokenPx(val: string): number {
  const arb = /^\[(\d+(?:\.\d+)?)px\]$/.exec(val);
  if (arb) return Number(arb[1]);
  const rem = /^\[(\d+(?:\.\d+)?)rem\]$/.exec(val);
  if (rem) return Number(rem[1]) * 16;
  if (val in SPACING_PX) return SPACING_PX[val]!;
  throw new Error(`Unhandled spacing token: ${val}`);
}

/**
 * 读取 className 上某一水平间距的 px 值（同一前缀出现多次时取最后一个，与 CSS 后者胜一致）。
 * @param className 元素的 className。
 * @param prefix 间距前缀（`pl` / `pr` / `gap` / `mx` / `px`）。
 * @returns 像素值；未出现该前缀时返回 0。
 */
export function spacePx(className: string, prefix: 'pl' | 'pr' | 'gap' | 'mx' | 'px'): number {
  let found = 0;
  for (const token of className.split(/\s+/)) {
    if (!token.startsWith(`${prefix}-`)) continue;
    const value = token.slice(prefix.length + 1);
    // gap-x-* / gap-y-* 是单轴间距，不属于水平总间距。
    if (prefix === 'gap' && /^[xy]-/.test(value)) continue;
    found = tokenPx(value);
  }
  return found;
}

/**
 * 读取 className 上首个 `w-*` 宽度（`w-3.5` / `w-5` / `w-[18px]`）。
 * `w-full` / `w-auto` 等非固定值返回 0（几何断言不应依赖它们）。
 * @param className 元素的 className。
 * @returns 像素值。
 */
export function widthPx(className: string): number {
  for (const token of className.split(/\s+/)) {
    const m = /^w-(.+)$/.exec(token);
    if (!m) continue;
    const value = m[1]!;
    if (/^\[.+\]$/.test(value) || /^\d/.test(value)) return tokenPx(value);
  }
  return 0;
}
