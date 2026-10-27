import { describe, expect, it } from 'vitest';
import { parseCompaction } from '@shared/compaction';

import { compactionCardTitleText, fmtTokensCompact, formatCompactionTitle } from './compactionFormat';

describe('compactionFormat', () => {
  it('fmtTokensCompact 格式化数字', () => {
    expect(fmtTokensCompact(500)).toBe('500');
    expect(fmtTokensCompact(93537)).toBe('93.5k');
    expect(fmtTokensCompact(100696)).toBe('101k');
    expect(fmtTokensCompact(194233)).toBe('194k');
  });

  it('持有 contextMax 时输出对称百分比与释放量（含释放百分比）', () => {
    const res = formatCompactionTitle(194233, 93537, 200000, false);
    expect(res.zh).toBe('已压缩上下文：194k (97.1%) → 93.5k (46.8%) · 释放 101k (50.3%)');
    expect(res.en).toBe('Context compacted: 194k (97.1%) → 93.5k (46.8%) · Saved 101k (50.3%)');
  });

  it('自动压缩前缀切换为已自动压缩上下文', () => {
    const res = formatCompactionTitle(194233, 93537, 200000, true);
    expect(res.zh).toBe('已自动压缩上下文：194k (97.1%) → 93.5k (46.8%) · 释放 101k (50.3%)');
    expect(res.en).toBe('Context auto-compacted: 194k (97.1%) → 93.5k (46.8%) · Saved 101k (50.3%)');
  });

  it('缺失 contextMax 时回退纯 token 展示', () => {
    const res = formatCompactionTitle(194233, 93537, undefined, false);
    expect(res.zh).toBe('已压缩上下文：194k → 93.5k tokens · 释放 101k');
    expect(res.en).toBe('Context compacted: 194k → 93.5k tokens · Saved 101k');
  });

  it('极小百分比显示为 <0.1%', () => {
    const res = formatCompactionTitle(50, 10, 1000000, false);
    expect(res.zh).toBe('已压缩上下文：50 (<0.1%) → 10 (<0.1%) · 释放 40 (<0.1%)');
  });
});

/**
 * 压缩卡标题定型策略（omp 2026-10-26 报障的直接回归锚点）：
 * 引擎回执只带前值时，卡面必须仍是双端 `CompactionCardView` 认得的形态，
 * 且**缺后值时绝不编造释放量**（编出来的「释放 X」是假收益）。
 */
describe('compactionCardTitleText', () => {
  it('前后值齐全 → 标准指标形态（与 formatCompactionTitle 同源，百分比 + 释放量）', () => {
    expect(compactionCardTitleText(310_210, 41_893, 1_000_000, false)).toBe(
      '已压缩上下文：310k (31.0%) → 41.9k (4.2%) · 释放 268k (26.8%)',
    );
    expect(compactionCardTitleText(49_796, 6_733, 200_000, true)).toBe(
      '已自动压缩上下文：49.8k (24.9%) → 6.7k (3.4%) · 释放 43.1k (21.5%)',
    );
  });

  it('后值缺席 → 只报前值，parseCompaction 不得解析出 after/释放', () => {
    const title = compactionCardTitleText(310_210, undefined, 1_000_000, false);
    expect(title).toBe('已压缩上下文（压缩前 310k tokens）');
    const parsed = parseCompaction(title);
    expect(parsed?.status).toBe('completed');
    expect(parsed?.afterTokens).toBeUndefined();
    expect(parsed?.savedTokens).toBeUndefined();
  });

  it('前值缺席或为 0（失败回合 usage 全 0）→ 纯标记，绝不打「0 → N」', () => {
    expect(compactionCardTitleText(0, 7_531, 16_384, true)).toBe('已自动压缩上下文');
    expect(compactionCardTitleText(undefined, 7_531, 16_384, true)).toBe('已自动压缩上下文');
    expect(compactionCardTitleText(0, undefined, undefined, false)).toBe('已压缩上下文');
  });

  it('无窗口上限 → 纯 token 形态（不臆造百分比）', () => {
    expect(compactionCardTitleText(194_233, 93_537, undefined, false)).toBe(
      '已压缩上下文：194k → 93.5k tokens · 释放 101k',
    );
  });
});
