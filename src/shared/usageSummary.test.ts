import { describe, expect, it } from 'vitest';

import type { UnifiedMessage, UsageInfo } from './types';
import { isInheritedTurnEnd, normalizeTurnUsage, summarizeMessages, summarizeTurnMetrics, type UsageSummarizableMessage } from './usageSummary';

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

  it('omp/antigravity 原始语义（inputTokens 不含缓存）→ input 归一为 raw + cached', () => {
    const u: UsageInfo = { inputTokens: 8669, outputTokens: 656, cachedInputTokens: 88320 };
    expect(normalizeTurnUsage(u)).toMatchObject({ input: 96989, cached: 88320, output: 656 });
  });

  it('codex 语义（inputTokens 已含缓存）→ 不重复累加', () => {
    const u: UsageInfo = { inputTokens: 1000, outputTokens: 120, cachedInputTokens: 300 };
    expect(normalizeTurnUsage(u)).toMatchObject({ input: 1000, cached: 300, output: 120 });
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

  it('apiCalls 有值但 token 全 0 的行仍计入请求次数（omp lastUsage fallback）', () => {
    const msgs: UnifiedMessage[] = [
      turnEnd({ inputTokens: 100, outputTokens: 50, apiCalls: 2 }, 1),
      // omp fallback：只有 contextUsed + apiCalls，无 token 数据
      turnEnd({ contextUsed: 80_000, apiCalls: 3, apiCallsEstimated: true }, 2),
      turnEnd({ inputTokens: 200, outputTokens: 80, apiCalls: 1 }, 3),
    ];
    const s = summarizeMessages(msgs);
    expect(s.turns).toBe(3);
    expect(s.countableTurns).toBe(3);
    expect(s.calls).toBe(2 + 3 + 1);
    // token 累计只含有数据的行
    expect(s.input).toBe(100 + 200);
    expect(s.output).toBe(50 + 80);
  });

  it('纯 contextUsed 快照行（无 apiCalls 无 token）不计入任何统计', () => {
    const msgs: UnifiedMessage[] = [
      turnEnd({ contextUsed: 50_000 }, 1),
      turnEnd({ inputTokens: 10, outputTokens: 5 }, 2),
    ];
    const s = summarizeMessages(msgs);
    expect(s.turns).toBe(2);
    expect(s.countableTurns).toBe(1);
    expect(s.calls).toBe(1);
  });
});

describe('summarizeMessages 耗时/性能口径', () => {
  const at = (turnId: number, second: number): UnifiedMessage =>
    ({
      kind: 'text',
      id: `t-${turnId}-${second}`,
      turnId,
      text: 'x',
      streaming: false,
      createdAt: 1_700_000_000_000 + turnId * 60_000 + second * 1000,
    }) as UnifiedMessage;
  const user = (turnId: number, second: number): UnifiedMessage =>
    ({
      kind: 'user',
      id: `u-${turnId}`,
      turnId,
      text: 'q',
      createdAt: 1_700_000_000_000 + turnId * 60_000 + second * 1000,
    }) as UnifiedMessage;
  const tool = (turnId: number, durationMs: number): UnifiedMessage =>
    ({
      kind: 'tool_call',
      id: `tc-${turnId}-${durationMs}`,
      turnId,
      toolCallId: `tcid-${turnId}-${durationMs}`,
      title: 'tool',
      toolKind: 'other',
      status: 'completed',
      durationMs,
      createdAt: 1_700_000_000_000 + turnId * 60_000,
    }) as UnifiedMessage;
  const end = (
    turnId: number,
    usage: UsageInfo,
    durationMs?: number,
    apiDurationMs?: number,
    outputDurationMs?: number,
  ): UnifiedMessage =>
    ({
      kind: 'turn_end',
      id: `te-${turnId}`,
      turnId,
      stopReason: 'end_turn',
      usage,
      durationMs,
      apiDurationMs,
      outputDurationMs,
      createdAt: 1_700_000_000_000 + turnId * 60_000 + 60_000,
    }) as UnifiedMessage;

  it('纯文本回合：墙钟即 LLM，tok/s 按输出/LLM 计算', () => {
    const s = summarizeMessages([user(1, 0), at(1, 5), end(1, { inputTokens: 10, outputTokens: 100 }, 50_000)]);
    expect(s.llmMs).toBe(50_000);
    expect(s.toolMs).toBe(0);
    expect(s.tokensPerSec).toBe(2);
    expect(s.firstTokenAvgMs).toBe(5_000);
  });

  it('有 outputDuration 时 tok/s 只按 LLM 输出流耗时计算', () => {
    const s = summarizeMessages([
      user(1, 0),
      at(1, 5),
      end(1, { inputTokens: 10, outputTokens: 100 }, 50_000, 40_000, 10_000),
    ]);
    expect(s.llmMs).toBe(40_000);
    expect(s.tokensPerSec).toBe(10);
  });

  it('工具卡耗时：LLM = 墙钟 − 工具耗时；tok/s 不把工具时间当分母', () => {
    const s = summarizeMessages([
      user(1, 0),
      at(1, 2),
      tool(1, 10_000),
      tool(1, 5_000),
      end(1, { inputTokens: 10, outputTokens: 90 }, 60_000),
    ]);
    expect(s.toolMs).toBe(15_000);
    expect(s.llmMs).toBe(45_000);
    expect(s.tokensPerSec).toBe(2);
    expect(s.firstTokenAvgMs).toBe(2_000);
  });

  it('有 apiDuration 时工具耗时按墙钟反推（并行工具不重复累计）', () => {
    const toolNoDuration = { ...tool(1, 0), durationMs: undefined };
    const s = summarizeMessages([
      toolNoDuration,
      end(1, { inputTokens: 10, outputTokens: 100 }, 100_000, 40_000),
    ]);
    expect(s.llmMs).toBe(40_000);
    expect(s.toolMs).toBe(60_000);

    const parallel = summarizeMessages([
      tool(1, 30_000),
      tool(1, 30_000),
      end(1, { inputTokens: 10, outputTokens: 100 }, 60_000, 40_000),
    ]);
    expect(parallel.toolMs).toBe(20_000);
  });

  it('老数据有工具调用但无 apiDuration/工具耗时 → 不把整段墙钟误算成 LLM', () => {
    const toolNoDuration = { ...tool(1, 0), durationMs: undefined };
    const s = summarizeMessages([toolNoDuration, end(1, { inputTokens: 10, outputTokens: 20 }, 80_000)]);
    expect(s.llmMs).toBe(0);
    expect(s.toolMs).toBe(0);
    expect(s.tokensPerSec).toBeUndefined();
  });

  it('同一回合只有部分工具卡有耗时时，不把未知工具时间算进 LLM', () => {
    const toolNoDuration = { ...tool(1, 0), id: 'tc-unknown', toolCallId: 'tcid-unknown', durationMs: undefined };
    const s = summarizeMessages([
      tool(1, 10_000),
      toolNoDuration,
      end(1, { inputTokens: 10, outputTokens: 20 }, 80_000),
    ]);
    expect(s.toolMs).toBe(10_000);
    expect(s.llmMs).toBe(0);
  });

  it('首 token 平均跨多回合，取每回合最早可见输出', () => {
    const s = summarizeMessages([
      user(1, 0),
      at(1, 3),
      at(1, 9),
      end(1, { inputTokens: 10, outputTokens: 10 }, 30_000),
      user(2, 0),
      at(2, 7),
      end(2, { inputTokens: 10, outputTokens: 10 }, 40_000),
    ]);
    expect(s.firstTokenAvgMs).toBe(5_000);
  });

  it('无工具绑定的审批等待从 LLM 中扣除', () => {
    const ask = {
      kind: 'ask_user',
      id: 'q1',
      turnId: 1,
      requestId: 'r1',
      question: '?',
      options: [],
      createdAt: 1_700_000_000_000 + 2_000,
      resolvedAt: 1_700_000_000_000 + 22_000,
    } as UnifiedMessage;
    const s = summarizeMessages([user(1, 0), at(1, 1), ask, at(1, 23), end(1, { inputTokens: 10, outputTokens: 10 }, 50_000)]);
    expect(s.llmMs).toBe(30_000);
    expect(s.firstTokenAvgMs).toBe(1_000);
  });
});

describe('summarizeTurnMetrics（单回合指标，双端回答信息 tip 共用）', () => {
  const tool = (turnId: number, id: string, durationMs?: number): UnifiedMessage =>
    ({
      kind: 'tool_call',
      id,
      turnId,
      toolCallId: id,
      title: 't',
      toolKind: 'other',
      status: 'completed',
      ...(durationMs !== undefined ? { durationMs } : {}),
      createdAt: 1_700_000_000_000 + turnId * 60_000 + id.length,
    }) as UnifiedMessage;
  const end = (
    turnId: number,
    id: string,
    usage: UsageInfo | undefined,
    opts: { durationMs?: number; apiDurationMs?: number } = {},
  ): UnifiedMessage =>
    ({
      kind: 'turn_end',
      id,
      turnId,
      stopReason: 'end_turn',
      usage,
      ...opts,
      createdAt: 1_700_000_000_000 + turnId * 60_000 + 60_000,
    }) as UnifiedMessage;

  it('每个非 approx 的 turn_end 都产出条目（仅 apiCalls 无 token 时 calls 照给、耗时留 undefined）', () => {
    const m = summarizeTurnMetrics([
      tool(1, 'tc1'),
      end(1, 'te1', { contextUsed: 80_000, apiCalls: 3, apiCallsEstimated: true }),
      end(2, 'te2', { approx: true, outputTokens: 99 }),
    ]);
    expect(m.size).toBe(1);
    expect(m.get('te1')).toEqual({ calls: 3, estimatedCalls: true, toolCalls: 1 });
  });

  it('apiDuration + 工具卡耗时 → llmMs 取 apiDuration、toolMs 按墙钟反推', () => {
    const m = summarizeTurnMetrics([
      tool(1, 'tc1', 30_000),
      tool(1, 'tc2', 30_000),
      end(1, 'te1', { inputTokens: 10, outputTokens: 100, apiCalls: 4 }, { durationMs: 60_000, apiDurationMs: 40_000 }),
    ]);
    expect(m.get('te1')).toEqual({ calls: 4, estimatedCalls: false, llmMs: 40_000, toolCalls: 2, toolMs: 20_000 });
  });

  it('无 apiDuration 且全部工具卡有耗时 → llmMs = 墙钟 − 工具卡耗时和，toolMs = 工具卡和', () => {
    const m = summarizeTurnMetrics([
      tool(1, 'tc1', 10_000),
      tool(1, 'tc2', 5_000),
      end(1, 'te1', { inputTokens: 10, outputTokens: 90 }, { durationMs: 60_000 }),
    ]);
    expect(m.get('te1')).toEqual({ calls: 3, estimatedCalls: true, llmMs: 45_000, toolCalls: 2, toolMs: 15_000 });
  });

  it('老数据有工具调用但无 apiDuration/工具耗时 → llmMs/toolMs 均 undefined（不把工具时间算进 LLM）', () => {
    const m = summarizeTurnMetrics([
      tool(1, 'tc1'),
      end(1, 'te1', { inputTokens: 10, outputTokens: 20 }, { durationMs: 80_000 }),
    ]);
    expect(m.get('te1')).toEqual({ calls: 2, estimatedCalls: true, toolCalls: 1 });
  });

  it('部分工具卡有耗时同样不可拆分 → 两栏均 undefined', () => {
    const m = summarizeTurnMetrics([
      tool(1, 'tc1', 10_000),
      tool(1, 'tc2'),
      end(1, 'te1', { inputTokens: 10, outputTokens: 20 }, { durationMs: 80_000 }),
    ]);
    expect(m.get('te1')).toEqual({ calls: 3, estimatedCalls: true, toolCalls: 2 });
  });

  it('纯文本回合：墙钟即 LLM', () => {
    const m = summarizeTurnMetrics([end(1, 'te1', { inputTokens: 10, outputTokens: 100 }, { durationMs: 50_000 })]);
    expect(m.get('te1')).toEqual({ calls: 1, estimatedCalls: true, llmMs: 50_000, toolCalls: 0, toolMs: 0 });
  });

  it('turnId 撞号按「代」切分：同号两代各归其 turn_end id，工具/耗时互不串代', () => {
    const m = summarizeTurnMetrics([
      tool(1, 'a1', 10_000),
      end(1, 'te-gen0', { inputTokens: 10, outputTokens: 10 }, { durationMs: 50_000 }),
      // 引擎重启/切引擎：turnId 从 1 重计
      tool(1, 'b1', 20_000),
      tool(1, 'b2', 20_000),
      end(1, 'te-gen1', { inputTokens: 20, outputTokens: 20, apiCalls: 5 }, { durationMs: 60_000, apiDurationMs: 10_000 }),
    ]);
    expect(m.size).toBe(2);
    expect(m.get('te-gen0')).toEqual({ calls: 2, estimatedCalls: true, llmMs: 40_000, toolCalls: 1, toolMs: 10_000 });
    expect(m.get('te-gen1')).toEqual({ calls: 5, estimatedCalls: false, llmMs: 10_000, toolCalls: 2, toolMs: 50_000 });
  });

  it('无工具绑定的审批等待从纯文本回合 LLM 中扣除（与 summarizeMessages 同口径）', () => {
    const ask = {
      kind: 'ask_user',
      id: 'q1',
      turnId: 1,
      requestId: 'r1',
      question: '?',
      options: [],
      createdAt: 1_700_000_000_000 + 2_000,
      resolvedAt: 1_700_000_000_000 + 22_000,
    } as UnifiedMessage;
    const m = summarizeTurnMetrics([
      { kind: 'user', id: 'u1', turnId: 1, text: 'q', createdAt: 1_700_000_000_000 } as UnifiedMessage,
      ask,
      end(1, 'te1', { inputTokens: 10, outputTokens: 10 }, { durationMs: 50_000 }),
    ]);
    expect(m.get('te1')?.llmMs).toBe(30_000);
  });

  it('与 summarizeMessages 同源：多回合场景逐项对齐（工具/审批/纯文本混合）', () => {
    const msgs: UnifiedMessage[] = [
      tool(1, 'tc1', 10_000),
      end(1, 'te1', { inputTokens: 10, outputTokens: 90 }, { durationMs: 60_000 }),
      end(2, 'te2', { inputTokens: 10, outputTokens: 100, apiCalls: 4 }, { durationMs: 60_000, apiDurationMs: 40_000 }),
    ];
    const s = summarizeMessages(msgs);
    const byTurn = summarizeTurnMetrics(msgs);
    const t1 = byTurn.get('te1')!;
    const t2 = byTurn.get('te2')!;
    expect(t1.llmMs! + t2.llmMs!).toBe(s.llmMs);
    expect(t1.toolMs! + t2.toolMs!).toBe(s.toolMs);
    expect(t1.calls + t2.calls).toBe(s.calls);
    expect(t1.toolCalls + t2.toolCalls).toBe(s.toolCallsCount);
  });
});

describe('isInheritedTurnEnd（fork/换引擎继承行）', () => {
  const turnEnd = (createdAt: number, input: number): UnifiedMessage =>
    ({
      kind: 'turn_end',
      id: `t${createdAt}`,
      turnId: 1,
      stopReason: 'end_turn',
      createdAt,
      usage: { inputTokens: input, outputTokens: 10 },
    }) as UnifiedMessage;

  it('★ 早于会话创建时刻的 turn_end = 继承行（fork 复制来的父会话历史）', () => {
    const created = 10_000;
    expect(isInheritedTurnEnd(turnEnd(9_000, 100), created)).toBe(true);
    expect(isInheritedTurnEnd(turnEnd(11_000, 100), created)).toBe(false);
  });

  it('缺省创建时刻（老数据 / 会话已删）不剔除：退回旧口径而非全部误杀', () => {
    expect(isInheritedTurnEnd(turnEnd(9_000, 100), undefined)).toBe(false);
    expect(isInheritedTurnEnd(turnEnd(9_000, 100), Number.NaN)).toBe(false);
  });

  it('非 turn_end 消息永不算继承（用户提问/工具卡不受影响）', () => {
    const user = { kind: 'user', id: 'u1', turnId: 1, text: 'hi', createdAt: 1 } as UnifiedMessage;
    expect(isInheritedTurnEnd(user, 10_000)).toBe(false);
  });

  it('递归成立：跨代 fork 只计一次（判据是本会话创建，不是父会话创建）', () => {
    // 祖 → 父 → 孙：孙复制了父的全部历史（含祖的），故孙里所有早于孙创建的行都剔除。
    const grandparentRows = [turnEnd(1_000, 500), turnEnd(2_000, 700)];
    const parentCreated = 3_000;
    const parentRows = [...grandparentRows, turnEnd(4_000, 900)];
    const childCreated = 5_000;
    const childRows = [...parentRows, turnEnd(6_000, 1_100)];
    const own = (rows: UnifiedMessage[], created: number): number =>
      rows.filter((m) => !isInheritedTurnEnd(m, created)).reduce((a, m) => a + ((m as { usage?: UsageInfo }).usage?.inputTokens ?? 0), 0);
    expect(own(grandparentRows, 0)).toBe(1_200); // 祖：全自有
    expect(own(parentRows, parentCreated)).toBe(900); // 父：只算自己的
    expect(own(childRows, childCreated)).toBe(1_100); // 孙：只算自己的
  });
});

describe('summarizeMessages toolCallsCount 与通用消息兼容', () => {
  it('正确统计工具调用总次数 toolCallsCount 并支持 RemoteMessage 最小结构', () => {
    const msgs: UsageSummarizableMessage[] = [
      { kind: 'user', turnId: 1, createdAt: 1000 },
      { kind: 'tool_call', turnId: 1, durationMs: 500, createdAt: 1100 },
      { kind: 'tool_call', turnId: 1, durationMs: 300, createdAt: 1200 },
      {
        kind: 'turn_end',
        turnId: 1,
        durationMs: 2000,
        outputDurationMs: 1000,
        usage: { inputTokens: 100, outputTokens: 50 },
        createdAt: 2000,
      },
    ];
    const s = summarizeMessages(msgs);
    expect(s.toolCallsCount).toBe(2);
    expect(s.toolMs).toBe(800);
    expect(s.tokensPerSec).toBe(50); // 50 tokens / 1s
  });
});
