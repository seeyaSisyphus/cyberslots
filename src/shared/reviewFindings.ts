/**
 * reviewFindings — 代码评审结论（claude `ReportFindings`）的跨端展示原语。
 *
 * 双端（桌面 ReviewCard / 移动端 ReviewCard）必须用同一份坐标格式与处置词表：
 * 各写一份会让「file:line」在两端出现不同分隔符、outcome 文案键漂移。
 */

import type { ReviewFinding } from './types';

/** 评审条目的展示坐标：有行号时 `file:line`，否则只有路径。 */
export function findingLine(f: ReviewFinding): string {
  return f.line ? `${f.file}:${f.line}` : f.file;
}

/** 处置结果 → i18n 键（静态枚举，用 Record 而非分支链）。 */
export const REVIEW_OUTCOME_LABEL_KEY: Record<
  NonNullable<ReviewFinding['outcome']>,
  'reviewOutcomeFixed' | 'reviewOutcomeSkipped' | 'reviewOutcomeNoChange'
> = {
  fixed: 'reviewOutcomeFixed',
  skipped: 'reviewOutcomeSkipped',
  no_change_needed: 'reviewOutcomeNoChange',
};
