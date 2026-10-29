/**
 * 双端共用「组内展开阶梯」单一真源回归（契约 202）。
 * 口径：默认 7 → +10（17）→ +15（32）→ 全展；下一次停靠点必须严格递增。
 */
import { describe, expect, it } from 'vitest';
import {
  GROUP_STEP_INCREMENTS,
  GROUP_VISIBLE_ALL_STEP,
  GROUP_VISIBLE_DEFAULT,
  GROUP_VISIBLE_STEPS,
  groupShowMoreCopyKind,
  groupStepIncrement,
  groupVisibleLimitForStep,
  nextGroupVisibleLimit,
} from './groupExpand';

describe('groupExpand 阶梯口径', () => {
  it('默认 7、累计 7/17/32、步进 +10 与 +15', () => {
    expect(GROUP_VISIBLE_DEFAULT).toBe(7);
    expect([...GROUP_VISIBLE_STEPS]).toEqual([7, 17, 32]);
    expect(GROUP_VISIBLE_STEPS[1]! - GROUP_VISIBLE_STEPS[0]!).toBe(10);
    expect(GROUP_VISIBLE_STEPS[2]! - GROUP_VISIBLE_STEPS[1]!).toBe(15);
    expect([...GROUP_STEP_INCREMENTS]).toEqual([10, 15]);
    expect(groupStepIncrement(0)).toBe(10);
    expect(groupStepIncrement(1)).toBe(15);
    expect(groupStepIncrement(2)).toBeUndefined();
    expect(GROUP_VISIBLE_ALL_STEP).toBe(3);
  });
  it('步序 → 上限：0/1/2 取台阶，3 与越界一律全量', () => {
    expect(groupVisibleLimitForStep(0)).toBe(7);
    expect(groupVisibleLimitForStep(1)).toBe(17);
    expect(groupVisibleLimitForStep(2)).toBe(32);
    expect(groupVisibleLimitForStep(GROUP_VISIBLE_ALL_STEP)).toBe(Infinity);
    expect(groupVisibleLimitForStep(99)).toBe(Infinity);
  });

  it('当前上限 → 下一停靠点：7→17→32→全量，任意非台阶值也不回退', () => {
    expect(nextGroupVisibleLimit(7)).toBe(17);
    expect(nextGroupVisibleLimit(17)).toBe(32);
    expect(nextGroupVisibleLimit(32)).toBe(Infinity);
    // 定位事务会把上限放大到任意行号（如 12）：下一跳仍向前取更大台阶。
    expect(nextGroupVisibleLimit(12)).toBe(17);
    expect(nextGroupVisibleLimit(40)).toBe(Infinity);
  });

  it('文案档位：中间档报增量，最后一跳才报剩余；无更多或已全展不出按钮', () => {
    // 40 条：7 → steps（本次 +10）、17 → steps（本次 +15）、32 → all（剩余 8）
    expect(groupShowMoreCopyKind(40, 7)).toBe('steps');
    expect(groupShowMoreCopyKind(40, 17)).toBe('steps');
    expect(groupShowMoreCopyKind(40, 32)).toBe('all');
    expect(groupShowMoreCopyKind(40, 40)).toBe('none');
    // 12 条：默认 7 条时下一跳（17）已覆盖全部 → 直接走剩余口径
    expect(groupShowMoreCopyKind(12, 7)).toBe('all');
    // 总数未越过默认档：不出按钮
    expect(groupShowMoreCopyKind(7, 7)).toBe('none');
  });
});
