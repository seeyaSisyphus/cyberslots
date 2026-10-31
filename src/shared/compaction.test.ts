import { describe, expect, it } from 'vitest';
import {
  COMPACT_TOO_SMALL_EN,
  COMPACT_TOO_SMALL_ZH,
  PI_COMPACT_TOO_SMALL_OFFICIAL,
  formatCompactionTitle,
  isCompactTooSmallMessage,
  isCompactionMsg,
  isCompactionNotice,
  isCompactionTitle,
  isOmpCompactCancelledError,
  isOmpCompactNoOpError,
  isPiCompactTooSmallError,
  parseCompaction,
} from './compaction';

describe('compaction parser and formatter', () => {
  it('formats symmetric percentage correctly', () => {
    const res = formatCompactionTitle(194233, 93537, 200000, false);
    expect(res.zh).toBe('已压缩上下文：194k (97.1%) → 93.5k (46.8%) · 释放 101k (50.3%)');
    expect(res.en).toBe('Context compacted: 194k (97.1%) → 93.5k (46.8%) · Saved 101k (50.3%)');
  });

  it('formats token-only fallback when contextMax missing', () => {
    const res = formatCompactionTitle(194233, 93537, undefined, false);
    expect(res.zh).toBe('已压缩上下文：194k → 93.5k tokens · 释放 101k');
    expect(res.en).toBe('Context compacted: 194k → 93.5k tokens · Saved 101k');
  });

  it('parses symmetric percentage format', () => {
    const text = '已压缩上下文：932k (93.2%) → 10.4k (1.0%) · 释放 922k';
    const parsed = parseCompaction(text);
    expect(parsed).toEqual({
      isCompaction: true,
      isAuto: false,
      status: 'completed',
      beforeTokens: '932k',
      beforePct: '93.2%',
      afterTokens: '10.4k',
      afterPct: '1.0%',
      savedTokens: '922k',
      savedPct: '92.2%',
      fallbackTitle: text,
    });
  });

  it('parses symmetric percentage format with explicit saved percentage', () => {
    const text = '已压缩上下文：932k (93.2%) → 10.4k (1.0%) · 释放 922k (92.2%)';
    const parsed = parseCompaction(text);
    expect(parsed).toEqual({
      isCompaction: true,
      isAuto: false,
      status: 'completed',
      beforeTokens: '932k',
      beforePct: '93.2%',
      afterTokens: '10.4k',
      afterPct: '1.0%',
      savedTokens: '922k',
      savedPct: '92.2%',
      fallbackTitle: text,
    });
  });

  it('parses legacy mixed text with in-progress leading line', () => {
    const text = '正在压缩上下文...\n\n已压缩上下文：932k (93.2%) → 10.4k (1.0%) · 释放 922k';
    const parsed = parseCompaction(text);
    expect(parsed).toMatchObject({
      isCompaction: true,
      status: 'completed',
      beforeTokens: '932k',
      afterTokens: '10.4k',
      savedTokens: '922k',
    });
  });

  it('parses auto-compaction and english text', () => {
    const en = 'Context auto-compacted: 194k (97.1%) → 93.5k (46.8%) · Saved 101k';
    const parsed = parseCompaction(en);
    expect(parsed).toEqual({
      isCompaction: true,
      isAuto: true,
      status: 'completed',
      beforeTokens: '194k',
      beforePct: '97.1%',
      afterTokens: '93.5k',
      afterPct: '46.8%',
      savedTokens: '101k',
      savedPct: '50.3%',
      fallbackTitle: en,
    });
  });

  it('parses token-only format', () => {
    const text = '已压缩上下文：194k → 93.5k tokens · 释放 101k';
    const parsed = parseCompaction(text);
    expect(parsed).toEqual({
      isCompaction: true,
      isAuto: false,
      status: 'completed',
      beforeTokens: '194k',
      afterTokens: '93.5k',
      savedTokens: '101k',
      fallbackTitle: text,
    });
  });

  it('parses in-progress status', () => {
    expect(parseCompaction('正在压缩上下文…')).toMatchObject({
      isCompaction: true,
      status: 'in_progress',
    });
    expect(parseCompaction('Compacting context…')).toMatchObject({
      isCompaction: true,
      status: 'in_progress',
    });
  });

  it('returns null for normal text', () => {
    expect(parseCompaction('你好，这是一段普通的回复。')).toBeNull();
    expect(parseCompaction(undefined)).toBeNull();
    expect(parseCompaction('')).toBeNull();
  });

  // ── 正文误判回归（2026-09-19 事故）─────────────────────────────────────────
  // 旧实现是裸子串包含：正文里出现「压缩上下文」四个字就被判成压缩卡片，
  // 4k 字符的总结正文被 CompactionCard 吞成一行无排版纯文本（`###`/`**`/围栏
  // 全裸露、换行被 HTML 空白折叠吃掉）。
  describe('正文引用压缩字样不得被劫持（isCompactionTitle / isCompactionNotice）', () => {
    /** 事故原文形状：markdown 总结正文，ASCII 示意图里画着「已压缩上下文」。 */
    const INCIDENT = [
      '### 一、释放处增加百分比',
      '',
      '已在双端（桌面端与移动端）`CompactionCard` 的释放胶囊及底层文案格式化中，**完整补齐释放百分比（占总窗口比例）**：',
      '',
      '```',
      '┌─────────────────────────────────────────────────┐',
      '│ ⤢ 已压缩上下文                [-922k (92.2%) 释放] │',
      '│                                                   │',
      '│   932k (93.2%)  ──→  10.4k (1.0%)                 │',
      '└─────────────────────────────────────────────────┘',
      '```',
      '',
      '1. **统一数学口径**：释放百分比 $\\text{savedPct}=...$',
      '',
      '---',
      '',
      '### 二、桌面端与移动端同步调整',
    ].join('\n');

    it('说明文档正文里画着压缩示意图 → 仍按正文渲染', () => {
      expect(isCompactionTitle(INCIDENT)).toBe(false);
      expect(isCompactionNotice(INCIDENT)).toBe(false);
      expect(isCompactionMsg({ kind: 'text', text: INCIDENT })).toBe(false);
    });

    it('以提示字样开头但后面接着大段正文 → 不当卡片（否则尾部正文会被吞）', () => {
      const trailing = '已压缩上下文：932k (93.2%) → 10.4k (1.0%) · 释放 922k\n\n补充说明：以上为压缩结果，后续还有三段结论……';
      expect(isCompactionTitle(trailing)).toBe(true); // 标题口径只看开头
      expect(isCompactionNotice(trailing)).toBe(false); // text 口径必须整串就是提示
      expect(isCompactionMsg({ kind: 'text', text: trailing })).toBe(false);
    });

    it('裸标题词不是压缩提示（避免「搜索结果标题」被吞）', () => {
      expect(isCompactionTitle('搜索正在压缩上下文')).toBe(false);
      expect(isCompactionTitle('全局搜索压缩上下文文本')).toBe(false);
      expect(isCompactionNotice('Searching for contextAutoCompacted or 已自动压缩上下文')).toBe(false);
    });

    it('真提示仍照常识别（锚定开头 + 指标吃到串尾）', () => {
      expect(isCompactionNotice('正在压缩上下文…')).toBe(true);
      expect(isCompactionNotice('Compacting context…')).toBe(true);
      expect(isCompactionNotice('已压缩上下文')).toBe(true);
      expect(isCompactionNotice('已自动压缩上下文')).toBe(true);
      expect(isCompactionNotice('已压缩上下文：932k (93.2%) → 10.4k (1.0%) · 释放 922k')).toBe(true);
      expect(isCompactionNotice('Context compacted: 194k (97.1%) → 93.5k (46.8%) · Saved 101k')).toBe(true);
      // 存量历史形态：进行中行 + 完成行合并（\n\n 与无分隔两种都出现过）
      expect(isCompactionNotice('正在压缩上下文…\n\n已压缩上下文：932k (93.2%) → 10.4k (1.0%) · 释放 922k')).toBe(true);
      expect(isCompactionNotice('正在压缩上下文…已压缩上下文')).toBe(true);
      expect(isCompactionMsg({ kind: 'text', text: '已压缩上下文：194k → 94k tokens · 释放 101k' })).toBe(true);
    });
  });

  it('identifies compaction message correctly via isCompactionMsg', () => {
    expect(isCompactionMsg({ kind: 'tool_call', toolKind: 'compact' })).toBe(true);
    expect(isCompactionMsg({ kind: 'tool_call', toolName: 'compact' })).toBe(true);
    expect(isCompactionMsg({ kind: 'tool_call', title: '已压缩上下文：194k → 94k tokens · 释放 101k' })).toBe(true);
    expect(isCompactionMsg({ kind: 'text', text: '已压缩上下文：194k → 94k tokens · 释放 101k' })).toBe(true);
    expect(isCompactionMsg({ kind: 'text', text: '普通文本' })).toBe(false);
  });

  /**
   * 红线反向锚点（2026-10-03 omp 事故）：**引擎的失败前缀绝不能并进 COMPACTION_MARKER_RE**。
   *
   * 为什么必须钉死：若把 `Compaction failed:` 纳入标记，`parseCompaction` 会落到第 4 条兜底
   * 分支并返回 `{ status: 'completed' }` —— 于是「标题不可解析」这个判据
   * （`parseCompaction(...) === null`）**立刻不可达**，双端 `CompactionCard` 拒绝冒认成功的
   * 守卫与主进程 `reconcilePersistedMessages` 的历史坏卡收敛**同时失效**，
   * 压缩失败会被原样伪装成「已压缩上下文」。失败识别归各引擎适配器，不归共享标记。
   */
  describe('红线：失败文案不得被识别为压缩提示', () => {
    const OMP_FAILURE = 'Compaction failed: Nothing to compact (session too small)';

    it('★ parseCompaction(失败原文) 必须为 null（守卫可达性的前提）', () => {
      expect(parseCompaction(OMP_FAILURE)).toBeNull();
      expect(isCompactionTitle(OMP_FAILURE)).toBe(false);
    });

    it('★ 失败原文不得被判成压缩提示（text 通道不得吞正文）', () => {
      expect(isCompactionNotice(OMP_FAILURE)).toBe(false);
      expect(isCompactionMsg({ kind: 'text', text: OMP_FAILURE })).toBe(false);
    });

    it('★ 但带失败原文的 **compact 工具卡**仍必须进卡片（toolKind 是唯一路由键）', () => {
      expect(isCompactionMsg({ kind: 'tool_call', toolKind: 'compact', title: OMP_FAILURE })).toBe(true);
    });
  });

  describe('Pi 小会话 noop 精确识别', () => {
    it('★ 只认官方整串；带前后缀/大小写变化都不算', () => {
      expect(isPiCompactTooSmallError(PI_COMPACT_TOO_SMALL_OFFICIAL)).toBe(true);
      expect(isPiCompactTooSmallError(`  ${PI_COMPACT_TOO_SMALL_OFFICIAL}\n`)).toBe(true);
      expect(isPiCompactTooSmallError(`${PI_COMPACT_TOO_SMALL_OFFICIAL} (extra)`)).toBe(false);
      expect(isPiCompactTooSmallError('nothing to compact (session too small)')).toBe(false);
      expect(isPiCompactTooSmallError(undefined)).toBe(false);
    });

    it('★ 中性提示文案双 locale 都能识别（renderer 降级 info toast 的判据）', () => {
      expect(isCompactTooSmallMessage(COMPACT_TOO_SMALL_ZH)).toBe(true);
      expect(isCompactTooSmallMessage(COMPACT_TOO_SMALL_EN)).toBe(true);
      expect(isCompactTooSmallMessage('Pi compaction failed')).toBe(false);
    });
  });

  describe('OMP 手动压缩 noop / 中止识别', () => {
    it('★ noop 前缀锚定：两个官方变体都命中，失败前缀不误吞', () => {
      // 引擎 `ManualCompactionNoOpError` 的两个已知构造点（常规 + 实验压缩路径）。
      expect(isOmpCompactNoOpError('Nothing to compact (session too small)')).toBe(true);
      expect(isOmpCompactNoOpError('Nothing to compact (session too small or already rolled over)')).toBe(true);
      expect(isOmpCompactNoOpError('  Nothing to compact (session too small)\n')).toBe(true);
      // 前缀位置挡住失败文案（红线：失败不得判成 noop）。
      expect(isOmpCompactNoOpError('Compaction failed: Nothing to compact (session too small)')).toBe(false);
      expect(isOmpCompactNoOpError(undefined)).toBe(false);
      expect(isOmpCompactNoOpError('')).toBe(false);
    });

    it('★ 中止只认官方整串默认文案；带附加说明的一律按失败走', () => {
      expect(isOmpCompactCancelledError('Compaction cancelled')).toBe(true);
      expect(isOmpCompactCancelledError('  Compaction cancelled\n')).toBe(true);
      expect(isOmpCompactCancelledError('Compaction cancelled (extra)')).toBe(false);
      expect(isOmpCompactCancelledError('compaction cancelled')).toBe(false);
      expect(isOmpCompactCancelledError(undefined)).toBe(false);
    });
  });
});
