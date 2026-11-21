/**
 * worktreeMergeRail 单测（共享真源 src/shared/worktreeMergeRail.ts，双端合并）：
 * 覆盖全部出口 —— 空输入隐藏、待合流合计、已合入条目剔除、合并中优先、
 * 多仓库求和。口径必须与两端原手写实现逐位一致。
 */

import { describe, expect, it } from 'vitest';

import {
  deriveWorktreeMergeRail,
  hasDirtyWorktreeEntries,
  type WorktreeMergeEntryLike,
} from './worktreeMergeRail';

function entry(over: Partial<WorktreeMergeEntryLike> = {}): WorktreeMergeEntryLike {
  return { mergeInProgress: false, commitsAhead: 0, ...over };
}

describe('deriveWorktreeMergeRail', () => {
  it('null / undefined / 空数组 → null（无预检数据）', () => {
    expect(deriveWorktreeMergeRail(null)).toBeNull();
    expect(deriveWorktreeMergeRail(undefined)).toBeNull();
    expect(deriveWorktreeMergeRail([])).toBeNull();
  });

  it('仅 commitsAhead > 0 → 中性态 { mergeInProgress: false, totalAhead }', () => {
    expect(deriveWorktreeMergeRail([entry({ commitsAhead: 3 })])).toEqual({
      mergeInProgress: false,
      totalAhead: 3,
    });
  });

  it('commitsAhead 为 0 且无合并 → null（行条隐藏）', () => {
    expect(deriveWorktreeMergeRail([entry({ commitsAhead: 0 })])).toBeNull();
  });

  it('alreadyMerged 的条目不计入 totalAhead；全已合入 → null', () => {
    expect(
      deriveWorktreeMergeRail([
        entry({ commitsAhead: 5, alreadyMerged: true }),
        entry({ commitsAhead: 2 }),
      ]),
    ).toEqual({ mergeInProgress: false, totalAhead: 2 });
    expect(
      deriveWorktreeMergeRail([entry({ commitsAhead: 5, alreadyMerged: true })]),
    ).toBeNull();
  });

  it('mergeInProgress: true 即使 commitsAhead 为 0 仍返回冲突态', () => {
    expect(deriveWorktreeMergeRail([entry({ mergeInProgress: true, commitsAhead: 0 })])).toEqual({
      mergeInProgress: true,
      totalAhead: 0,
    });
  });

  it('mergeInProgress: true 且 alreadyMerged: true 仍返回冲突态（合并不计提交数）', () => {
    expect(
      deriveWorktreeMergeRail([
        entry({ mergeInProgress: true, commitsAhead: 4, alreadyMerged: true }),
      ]),
    ).toEqual({ mergeInProgress: true, totalAhead: 0 });
  });

  it('合并中优先于待合流计数：多条目求和但状态为合并中', () => {
    expect(
      deriveWorktreeMergeRail([
        entry({ commitsAhead: 3 }),
        entry({ mergeInProgress: true, commitsAhead: 1 }),
        entry({ commitsAhead: 2, alreadyMerged: true }),
      ]),
    ).toEqual({ mergeInProgress: true, totalAhead: 4 });
  });

  it('dirty 判定排除已外部合入的检出，只保留未合入的脏工作区', () => {
    expect(hasDirtyWorktreeEntries(null)).toBe(false);
    expect(hasDirtyWorktreeEntries([entry({ alreadyMerged: true, dirtyFiles: ['old.ts'] })])).toBe(false);
    expect(
      hasDirtyWorktreeEntries([
        entry({ alreadyMerged: true, dirtyFiles: ['old.ts'] }),
        entry({ dirtyFiles: ['new.ts'] }),
      ]),
    ).toBe(true);
  });

  it('多仓库求和（含 0 与已合入条目）', () => {
    expect(
      deriveWorktreeMergeRail([
        entry({ commitsAhead: 2 }),
        entry({ commitsAhead: 0 }),
        entry({ commitsAhead: 7, alreadyMerged: true }),
        entry({ commitsAhead: 5 }),
      ]),
    ).toEqual({ mergeInProgress: false, totalAhead: 7 });
  });
});
