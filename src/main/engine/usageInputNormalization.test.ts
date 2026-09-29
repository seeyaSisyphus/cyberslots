/**
 * usageInputNormalization 单测：历史 turn_end 的上行口径归一修复。
 *
 * 每条断言都针对**真实形态**（判据与数值取自 2026-09-25 全库审计的实测样本），
 * 且对「未修复」的实现必须变红 —— 否则是假绿。
 */
import { describe, expect, it } from 'vitest';

import type { UnifiedMessage } from '@shared/types';
import { needsUsageInputRepair, repairUsageInputNormalization } from './usageInputNormalization';

function turnEnd(usage: Record<string, unknown>, engine?: string): UnifiedMessage {
  return { kind: 'turn_end', id: 't1', turnId: 1, stopReason: 'end_turn', usage, engine, createdAt: 1 } as UnifiedMessage;
}

describe('needsUsageInputRepair 判据', () => {
  it('A 类（omp 未归一透传）：total = input + cached + output 且 cached <= input → 命中', () => {
    // 实测样本（1a89acde turn32）
    expect(needsUsageInputRepair(turnEnd({ inputTokens: 73562, outputTokens: 608, cachedInputTokens: 18352, totalTokens: 92522 }, 'omp') as never)).toBe(true);
  });

  it('B 类（claude 修复行 total 陈旧）：cached > input 且 total = input + output → 命中', () => {
    // 实测样本（6a59f208 turn37）
    expect(needsUsageInputRepair(turnEnd({ inputTokens: 364755, outputTokens: 0, cachedInputTokens: 511104, totalTokens: 364755 }, 'claude') as never)).toBe(true);
  });

  it('今日 omp 行（已归一：total = input + output）→ 不命中', () => {
    expect(needsUsageInputRepair(turnEnd({ inputTokens: 34428183, outputTokens: 72616, cachedInputTokens: 31735040, totalTokens: 34500799 }, 'omp') as never)).toBe(false);
  });

  it('引擎限定：同样的形态换引擎不命中（防越界改写）', () => {
    // A 类形态 + claude
    expect(needsUsageInputRepair(turnEnd({ inputTokens: 73562, outputTokens: 608, cachedInputTokens: 18352, totalTokens: 92522 }, 'claude') as never)).toBe(false);
    // B 类形态 + omp
    expect(needsUsageInputRepair(turnEnd({ inputTokens: 364755, outputTokens: 0, cachedInputTokens: 511104, totalTokens: 364755 }, 'omp') as never)).toBe(false);
  });

  it('无缓存 / total 缺失 / input 缺失 → 一律不命中（那是「未上报」不是「口径错」）', () => {
    expect(needsUsageInputRepair(turnEnd({ inputTokens: 100, outputTokens: 5, totalTokens: 105 }, 'omp') as never)).toBe(false);
    expect(needsUsageInputRepair(turnEnd({ inputTokens: 100, outputTokens: 5, cachedInputTokens: 30 }, 'omp') as never)).toBe(false);
    expect(needsUsageInputRepair(turnEnd({ outputTokens: 5, totalTokens: 5 }, 'omp') as never)).toBe(false);
    expect(needsUsageInputRepair(turnEnd({}, 'omp') as never)).toBe(false);
  });

  it('A 类判据取严格恒等式：total 再高一份（隐含 cacheWrite）不命中', () => {
    // 已知边界（全库实测 0 行）：宁可少改，不可改错
    expect(needsUsageInputRepair(turnEnd({ inputTokens: 100, outputTokens: 5, cachedInputTokens: 30, totalTokens: 140 }, 'omp') as never)).toBe(false);
  });
});

describe('repairUsageInputNormalization', () => {
  it('A 类改写：input += cached 且 total 重算为 input + output（真值与原 total 全等）', () => {
    const before = turnEnd({ inputTokens: 73562, outputTokens: 608, cachedInputTokens: 18352, totalTokens: 92522 }, 'omp');
    const out = repairUsageInputNormalization([before]);
    const u = (out[0] as Extract<UnifiedMessage, { kind: 'turn_end' }>).usage!;
    expect(u.inputTokens).toBe(91914); // 73562 + 18352
    expect(u.totalTokens).toBe(92522); // 与原 total 全等 —— 实测 1001/1001 全等
    expect((out[0] as { usageInputRepaired?: true }).usageInputRepaired).toBe(true);
  });

  it('B 类改写：input += cached 且 total 重算', () => {
    const before = turnEnd({ inputTokens: 364755, outputTokens: 0, cachedInputTokens: 511104, totalTokens: 364755 }, 'claude');
    const out = repairUsageInputNormalization([before]);
    const u = (out[0] as Extract<UnifiedMessage, { kind: 'turn_end' }>).usage!;
    expect(u.inputTokens).toBe(875859);
    expect(u.totalTokens).toBe(875859);
  });

  it('幂等：已标记的行重放不改（值不可区分，标记是唯一自证）', () => {
    const once = repairUsageInputNormalization([turnEnd({ inputTokens: 73562, outputTokens: 608, cachedInputTokens: 18352, totalTokens: 92522 }, 'omp')]);
    const twice = repairUsageInputNormalization(once);
    expect(twice).toBe(once); // 第二次连数组引用都不变
    const u = (twice[0] as Extract<UnifiedMessage, { kind: 'turn_end' }>).usage!;
    expect(u.inputTokens).toBe(91914); // 没有被再加一次 cached
  });

  it('无命中时返回原数组引用（调用方据此免标脏）', () => {
    const msgs = [turnEnd({ inputTokens: 100, outputTokens: 5, totalTokens: 105 }, 'omp')];
    expect(repairUsageInputNormalization(msgs)).toBe(msgs);
  });

  it('非 turn_end 与无 usage 的行原样保留（不误伤）', () => {
    const other = { kind: 'user', id: 'u1', turnId: 1, text: 'hi', createdAt: 1 } as UnifiedMessage;
    const out = repairUsageInputNormalization([other, turnEnd({}, 'omp')]);
    expect(out[0]).toBe(other);
    expect((out[1] as { usageInputRepaired?: true }).usageInputRepaired).toBeUndefined();
  });

  it('byModel 段不参与改写（段的 input 是引擎原始口径，段级消费点自行归一）', () => {
    const before = turnEnd(
      { inputTokens: 364755, outputTokens: 0, cachedInputTokens: 511104, totalTokens: 364755, byModel: [{ model: 'm', inputTokens: 364755, outputTokens: 0, cachedInputTokens: 511104 }] },
      'claude',
    );
    const out = repairUsageInputNormalization([before]);
    const u = (out[0] as Extract<UnifiedMessage, { kind: 'turn_end' }>).usage!;
    expect(u.byModel).toEqual([{ model: 'm', inputTokens: 364755, outputTokens: 0, cachedInputTokens: 511104 }]);
  });

  it('多行混合：只改命中的那些，其余引用不变', () => {
    const a = turnEnd({ inputTokens: 73562, outputTokens: 608, cachedInputTokens: 18352, totalTokens: 92522 }, 'omp');
    const b = turnEnd({ inputTokens: 100, outputTokens: 5, totalTokens: 105 }, 'omp');
    const c = turnEnd({ inputTokens: 364755, outputTokens: 0, cachedInputTokens: 511104, totalTokens: 364755 }, 'claude');
    const out = repairUsageInputNormalization([a, b, c]);
    expect((out[0] as { usageInputRepaired?: true }).usageInputRepaired).toBe(true);
    expect(out[1]).toBe(b);
    expect((out[2] as { usageInputRepaired?: true }).usageInputRepaired).toBe(true);
  });
});