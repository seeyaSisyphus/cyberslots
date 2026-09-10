/**
 * 上下文压缩结果文案格式化（全引擎统一口径）：
 * - 拥有窗口大小（对称百分比）：
 *   已压缩上下文：194k (97.1%) → 94k (46.8%) · 释放 101k
 *   Context compacted: 194k (97.1%) → 94k (46.8%) · Saved 101k
 * - 缺失窗口大小（纯 token 回退）：
 *   已压缩上下文：194k → 94k tokens · 释放 101k
 *   Context compacted: 194k → 94k tokens · Saved 101k
 */

export function fmtTokensCompact(n: number): string {
  if (n < 1000) return String(Math.round(n));
  const k = n / 1000;
  return `${k.toFixed(n >= 100_000 ? 0 : 1)}k`;
}

export function formatCompactionTitle(
  before: number,
  after: number,
  contextMax?: number,
  isAuto = false,
): { zh: string; en: string } {
  const safeBefore = Math.max(0, Math.round(before));
  const safeAfter = Math.max(0, Math.round(after));
  const saved = Math.max(0, safeBefore - safeAfter);
  const savedStr = fmtTokensCompact(saved);

  const prefixZh = isAuto ? '已自动压缩上下文' : '已压缩上下文';
  const prefixEn = isAuto ? 'Context auto-compacted' : 'Context compacted';

  if (contextMax != null && contextMax > 0) {
    const rawBeforePct = (safeBefore / contextMax) * 100;
    const rawAfterPct = (safeAfter / contextMax) * 100;
    const beforePct = rawBeforePct < 0.1 && rawBeforePct > 0 ? '<0.1%' : `${rawBeforePct.toFixed(1)}%`;
    const afterPct = rawAfterPct < 0.1 && rawAfterPct > 0 ? '<0.1%' : `${rawAfterPct.toFixed(1)}%`;
    return {
      zh: `${prefixZh}：${fmtTokensCompact(safeBefore)} (${beforePct}) → ${fmtTokensCompact(safeAfter)} (${afterPct}) · 释放 ${savedStr}`,
      en: `${prefixEn}: ${fmtTokensCompact(safeBefore)} (${beforePct}) → ${fmtTokensCompact(safeAfter)} (${afterPct}) · Saved ${savedStr}`,
    };
  }

  return {
    zh: `${prefixZh}：${fmtTokensCompact(safeBefore)} → ${fmtTokensCompact(safeAfter)} tokens · 释放 ${savedStr}`,
    en: `${prefixEn}: ${fmtTokensCompact(safeBefore)} → ${fmtTokensCompact(safeAfter)} tokens · Saved ${savedStr}`,
  };
}
