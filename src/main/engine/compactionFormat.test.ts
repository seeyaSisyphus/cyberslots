import { describe, expect, it } from 'vitest';
import { fmtTokensCompact, formatCompactionTitle } from './compactionFormat';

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
