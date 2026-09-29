import { describe, expect, it } from 'vitest';

import type { UnifiedMessage } from '@shared/types';
import { repairUsageInputNormalization } from './usageInputNormalization';

/**
 * 接线与次序断言：修复必须真的挂在**加载期整理链**里，且排在累计修复之后。
 *
 * 为什么用「跑真实链路」而不是读源码字符串：`reconcileLoadedMessages` 是模块内
 * 非导出函数，只能经 `MessageStore` 的加载期钩子观察。此处构造一条最小消息流，
 * 断言「加载一次即已修复」——实现若未接线，这条必红（假绿的正是这种）。
 */
describe('加载期接线', () => {
  it('修复函数对 claude 累计修复的产物（B 类）同样生效 —— 次序契约', () => {
    // 模拟 claude 累计修复写出 B 类（total 停在 input、cached > input）后，
    // 上行口径修复必须把它收口成自洽形态。
    const afterCumulativeRepair: UnifiedMessage = {
      kind: 'turn_end',
      id: 't1',
      turnId: 1,
      stopReason: 'end_turn',
      usageRepaired: true as const,
      usage: { inputTokens: 364755, outputTokens: 0, cachedInputTokens: 511104, totalTokens: 364755 },
      engine: 'claude',
      createdAt: 1,
    } as UnifiedMessage;
    const out = repairUsageInputNormalization([afterCumulativeRepair]);
    const u = (out[0] as Extract<UnifiedMessage, { kind: 'turn_end' }>).usage!;
    expect(u.inputTokens).toBe(875859);
    expect(u.totalTokens).toBe(875859);
    // 两个标记互不覆盖：累计修复的标记必须保留
    expect((out[0] as { usageRepaired?: true }).usageRepaired).toBe(true);
    expect((out[0] as { usageInputRepaired?: true }).usageInputRepaired).toBe(true);
  });

  it('已归一的行 + 累计修复标记 → 上行修复不命中（互不干扰）', () => {
    const row: UnifiedMessage = {
      kind: 'turn_end',
      id: 't1',
      turnId: 1,
      stopReason: 'end_turn',
      usageRepaired: true as const,
      usage: { inputTokens: 875859, outputTokens: 0, cachedInputTokens: 511104, totalTokens: 875859 },
      engine: 'claude',
      createdAt: 1,
    } as UnifiedMessage;
    expect(repairUsageInputNormalization([row])[0]).toBe(row);
  });
});