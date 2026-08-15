import { describe, expect, it } from 'vitest';

import type { UnifiedMessage, UsageInfo } from './types';
import { normalizeTurnUsage, summarizeMessages } from './usageSummary';

describe('normalizeTurnUsage', () => {
  it('无 usage → calls 按 1 兜底并标 estimated', () => {
    expect(normalizeTurnUsage(undefined)).toMatchObject({ calls: 1, estimatedCalls: true });
  });

  it('无逐调用信号且带工具调用数 → calls = 1 + 工具调用数（存量回填口径）', () => {
    expect(normalizeTurnUsage(undefined, 3)).toMatchObject({ calls: 4, estimatedCalls: true });
    expect(normalizeTurnUsage({ inputTokens: 10, outputTokens: 5 }, 3)).toMatchObject({
      calls: 4,
      estimatedCalls: true,
    });
  });

  it('apiCalls 存在 → 按原值计入且不标 estimated', () => {
    const u: UsageInfo = { inputTokens: 10, outputTokens: 5, apiCalls: 4 };
    expect(normalizeTurnUsage(u)).toMatchObject({ calls: 4, estimatedCalls: false });
  });

  it('omp 工具循环估算（apiCallsEstimated）→ 按估算值计入并标 estimated', () => {
    const u: UsageInfo = { inputTokens: 10, outputTokens: 5, apiCalls: 3, apiCallsEstimated: true };
    expect(normalizeTurnUsage(u)).toMatchObject({ calls: 3, estimatedCalls: true });
  });

  it('approx 行（字符估算）剔除不入统计', () => {
    expect(normalizeTurnUsage({ outputTokens: 120, approx: true })).toBeNull();
  });
});

describe('summarizeMessages', () => {
  const toolCall = (turnId: number, id: string): UnifiedMessage =>
    ({
      kind: 'tool_call',
      id,
      turnId,
      toolCallId: id,
      title: 't',
      toolKind: 'other',
      status: 'completed',
      createdAt: 1_700_000_000_000 + turnId,
    }) as UnifiedMessage;
  const turnEnd = (usage: UsageInfo | undefined, turnId: number): UnifiedMessage =>
    ({
      kind: 'turn_end',
      id: `te-${turnId}`,
      turnId,
      stopReason: 'end_turn',
      usage,
      createdAt: 1_700_000_000_000 + turnId,
    }) as UnifiedMessage;

  it('估算行计入 calls 且 fallbackCallsTurns 计数', () => {
    const msgs: UnifiedMessage[] = [
      turnEnd({ inputTokens: 10, outputTokens: 5, apiCalls: 3, apiCallsEstimated: true }, 1),
      turnEnd({ inputTokens: 20, outputTokens: 8, apiCalls: 2 }, 2),
    ];
    const s = summarizeMessages(msgs);
    expect(s.turns).toBe(2);
    expect(s.countableTurns).toBe(2);
    expect(s.calls).toBe(5);
    expect(s.fallbackCallsTurns).toBe(1);
  });

  it('无逐调用信号的行按 1 + 回合内工具调用数回填', () => {
    const msgs: UnifiedMessage[] = [
      toolCall(1, 'tc-1'),
      toolCall(1, 'tc-2'),
      turnEnd({ inputTokens: 30, outputTokens: 6 }, 1),
      turnEnd({ inputTokens: 40, outputTokens: 8, apiCalls: 7 }, 2),
    ];
    const s = summarizeMessages(msgs);
    expect(s.calls).toBe(3 + 7);
    expect(s.fallbackCallsTurns).toBe(1);
  });
});
