/**
 * 统一 Token 数量紧凑格式化纯函数（跨端共享，禁止使用千分位逗号展示 token 数量）：
 * - 0 / 空值 / 负数 / 非法数：'0'
 * - < 1,000：原样整数（如 '500', '999'）
 * - 1,000 ~ 999,999：使用 k（如 '9k', '44.5k', '619.3k'），保留 1 位小数，末尾为 .0 时自动消除
 * - >= 1,000,000：使用 M（如 '5.39M', '6.01M'），保留 2 位小数，末尾为多余 0 时自动消除
 */
export function fmtTokens(n: number | undefined | null): string {
  if (n == null || !Number.isFinite(n) || n <= 0) return '0';
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) {
    const k = (n / 1000).toFixed(1).replace(/\.0$/, '');
    return `${k}k`;
  }
  const m = (n / 1_000_000).toFixed(2).replace(/\.00$/, '').replace(/(\.[1-9])0$/, '$1');
  return `${m}M`;
}
