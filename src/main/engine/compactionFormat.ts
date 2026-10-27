/**
 * 压缩卡标题的主进程单一入口（各引擎共用）。
 *
 * 纯 re-export 之外只多一条**标题定型策略** `compactionCardTitleText` —— 各引擎的
 * 「压缩前 / 压缩后」读数来路不同（claude/kimi/codex 的事件里成对自带，omp 的回执
 * 只有前值、后值要补读），但**卡面形态必须一致**：双端 `CompactionCardView` 靠
 * `parseCompaction` 认出 `before (pct) → after (pct) · 释放 X` 才出前后对比行。
 */

import { L } from '../i18n';
import { fmtTokensCompact, formatCompactionTitle } from '../../shared/compaction';

export {
  type CompactionParsed,
  fmtTokensCompact,
  formatCompactionTitle,
  isCompactionMsg,
  isCompactionTitle,
  parseCompaction,
} from '../../shared/compaction';

/**
 * 压缩卡标题文本（按**当前语言**定型，与各引擎写入时刻的口径一致）。
 *
 * - 前后值齐全 → 标准指标形态（与 `formatCompactionTitle` 逐字同源）；
 * - 后值缺席（引擎回执没有 / 补读失败）→ 只报前值，**绝不编造**释放量：
 *   编出来的「释放 X」是假收益，比不显示更坏（契约 349「不得冒认成功」同一纪律）；
 * - 前值缺席或是 0 → 纯标记。omp 失败回合的 `tokensBefore: 0` 是「未知」而非
 *   「压了 0」（28 号 §4 附注），拿它当前值会打出「0 → 7.5k」这种自相矛盾的对比。
 */
export function compactionCardTitleText(
  before: number | undefined,
  after: number | undefined,
  contextMax: number | undefined,
  isAuto: boolean,
): string {
  const safeBefore = before !== undefined && before > 0 ? before : undefined;
  if (safeBefore !== undefined && after !== undefined) {
    const t = formatCompactionTitle(safeBefore, after, contextMax, isAuto);
    return L(t.zh, t.en);
  }
  const label = isAuto ? L('已自动压缩上下文', 'Context auto-compacted') : L('已压缩上下文', 'Context compacted');
  if (safeBefore === undefined) return label;
  return `${label}（${L('压缩前', 'before')} ${fmtTokensCompact(safeBefore)} tokens）`;
}
