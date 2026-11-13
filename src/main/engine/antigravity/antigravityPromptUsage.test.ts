/**
 * antigravityPromptUsage 单测 —— 回合结束时的用量归一（P3 第十五刀）。
 *
 * 事故口径：ACP `PromptResponse.usage` 是**逐回合**值（同进程三轮实测 7009 → 12153 → 12235），
 * 每轮整份入账；差分会把第 2 轮起重复携带的上下文系统性漏记。
 * 另外 agy 不报调用次数 → `apiCalls = 1 + 去重工具调用数` 且 `apiCallsEstimated = true`。
 */
import { describe, expect, it } from 'vitest';

import { buildPromptTurnUsage } from './antigravityPromptUsage';

describe('buildPromptTurnUsage', () => {
  it('无 usage → 两项都为空', () => {
    expect(buildPromptTurnUsage({}, 0)).toEqual({});
    expect(buildPromptTurnUsage({ usage: undefined }, 3)).toEqual({});
  });

  it('★ inputTokens 作本回合上下文占用（四舍五入），不是累计差分', () => {
    expect(buildPromptTurnUsage({ usage: { inputTokens: 7009 } }, 0).contextUsed).toBe(7009);
    expect(buildPromptTurnUsage({ usage: { inputTokens: 12152.6 } }, 0).contextUsed).toBe(12153);
    // 0 / 0.4（四舍五入后归零）/ 负数 / 非数（含布尔）→ 不写占用（窗口上限未知，不伪造）
    expect(buildPromptTurnUsage({ usage: { inputTokens: 0 } }, 0).contextUsed).toBeUndefined();
    expect(buildPromptTurnUsage({ usage: { inputTokens: 0.4 } }, 0).contextUsed).toBeUndefined();
    expect(buildPromptTurnUsage({ usage: { inputTokens: -5 } }, 0).contextUsed).toBeUndefined();
    expect(buildPromptTurnUsage({ usage: { inputTokens: 'x' } }, 0).contextUsed).toBeUndefined();
    expect(buildPromptTurnUsage({ usage: { inputTokens: true } }, 0).contextUsed).toBeUndefined();
  });

  it('usage 五桶归一 + apiCalls 估算（1 + 去重工具调用数，标记 estimated）', () => {
    const out = buildPromptTurnUsage(
      { usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 7, cachedWriteTokens: 3 } },
      4,
    );
    // 共享归一语义：缓存桶并入**计费上行**（100 + 7 + 3 = 110），cached 子集仍单列。
    expect(out.usage).toMatchObject({
      inputTokens: 110,
      outputTokens: 20,
      cachedInputTokens: 7,
      totalTokens: 130,
      apiCalls: 5,
      apiCallsEstimated: true,
    });
  });

  it('只有 outputTokens 也能出用量（input 缺省 0）', () => {
    const out = buildPromptTurnUsage({ usage: { outputTokens: 12 } }, 0);
    expect(out.usage).toMatchObject({ inputTokens: 0, outputTokens: 12, apiCalls: 1 });
    expect(out.contextUsed).toBeUndefined();
  });
});
