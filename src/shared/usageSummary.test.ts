import { describe, expect, it } from 'vitest';

import type { EngineEvent, UnifiedMessage, UsageInfo } from './types';
import { foldMessages } from './messageFold';
import {
  isInheritedTurnEnd,
  mergeSessionUsageTotals,
  normalizeTurnUsage,
  resolveTurnTiming,
  splitTurnDurations,
  summarizeMessages,
  summarizeTurnMetrics,
  type UsageSummarizableMessage,
} from './usageSummary';
import { TurnOutputDurationTracker } from '../main/engine/outputDuration';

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

  it('omp 原始语义（inputTokens 不含缓存）→ input 归一为 raw + cached', () => {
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
  const tool = (turnId: number, durationMs: number, startSecond = 0): UnifiedMessage =>
    ({
      kind: 'tool_call',
      id: `tc-${turnId}-${durationMs}-${startSecond}`,
      turnId,
      toolCallId: `tcid-${turnId}-${durationMs}-${startSecond}`,
      title: 'tool',
      toolKind: 'other',
      status: 'completed',
      durationMs,
      createdAt: 1_700_000_000_000 + turnId * 60_000 + startSecond * 1000,
    }) as UnifiedMessage;
  const end = (
    turnId: number,
    usage: UsageInfo,
    durationMs?: number,
    apiDurationMs?: number,
    outputDurationMs?: number,
    subagentDurationMs?: number,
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
      subagentDurationMs,
      createdAt: 1_700_000_000_000 + turnId * 60_000 + 60_000,
    }) as UnifiedMessage;

  it('纯文本回合：墙钟即 LLM，tok/s 按 output/genMs 计算', () => {
    const s = summarizeMessages([user(1, 0), at(1, 5), end(1, { inputTokens: 10, outputTokens: 100 }, 50_000)]);
    expect(s.llmMs).toBe(50_000);
    expect(s.toolMs).toBe(0);
    expect(s.tokensPerSec).toBe(2);
    expect(s.firstTokenAvgMs).toBe(5_000);
  });

  it('速率分母 = genMs，outputDurationMs 只是单回合 tip 字段', () => {
    const s = summarizeMessages([
      user(1, 0),
      at(1, 5),
      end(1, { inputTokens: 10, outputTokens: 100 }, 50_000, 40_000, 10_000),
    ]);
    expect(s.llmMs).toBe(40_000);
    expect(s.subagentMs).toBe(0);
    expect(s.genMs).toBe(40_000);
    expect(s.rateMs).toBe(40_000);
    expect(s.rateOutput).toBe(100);
    expect(s.tokensPerSec).toBe(2.5);
  });

  it('面板速率按 output/genMs，原始 outputDurationMs 不改变该口径', () => {
    const s = summarizeMessages([
      end(1, { inputTokens: 10, outputTokens: 9_000 }, 20_000, 20_000, 0),
      end(2, { inputTokens: 10, outputTokens: 200 }, 20_000, 20_000, 4_000),
    ]);
    expect(s.output).toBe(9_200);
    expect(s.genMs).toBe(40_000);
    expect(s.rateMs).toBe(40_000);
    expect(s.rateOutput).toBe(9_200);
    expect(s.tokensPerSec).toBe(230);
  });

  it('★ 1620 t/s 事故锚点：派生流时长必须随 token 同批进入 genMs', () => {
    const s = summarizeMessages([
      end(1, { inputTokens: 10, outputTokens: 2_465_000 }, 1_600_000, 1_521_000, undefined, 30_000_000),
    ]);
    expect(s.llmMs).toBe(1_521_000);
    expect(s.subagentMs).toBe(30_000_000);
    expect(s.genMs).toBe(31_521_000);
    expect(s.tokensPerSec).toBeCloseTo(2_465_000 / 31_521, 6);
    expect(s.tokensPerSec!).toBeLessThan(100);
    expect(s.tokensPerSec! * (s.genMs / 1000)).toBeCloseTo(s.rateOutput, 6);
  });

  it('父级拆分不可靠（llmMs=0）但派生流时长在 → 该回合凭 genMs 进入速率（子代理生成也是生成）', () => {
    const toolNoDuration = { ...tool(1, 0), durationMs: undefined };
    const s = summarizeMessages([
      toolNoDuration,
      end(1, { inputTokens: 10, outputTokens: 1_000 }, 20_000, undefined, undefined, 8_000),
    ]);
    expect(s.llmMs).toBe(0); // 老数据父级拆分不可靠照旧不折算
    expect(s.subagentMs).toBe(8_000);
    expect(s.genMs).toBe(8_000);
    expect(s.tokensPerSec).toBe(125); // 1000 / 8s
  });

  it('无 token 入账的回合不累计派生流时长（时长与 token 同批次同集合）', () => {
    const s = summarizeMessages([
      end(1, { contextUsed: 80_000, apiCalls: 2 }, 20_000, 10_000, undefined, 5_000),
    ]);
    expect(s.calls).toBe(2);
    expect(s.subagentMs).toBe(0);
    expect(s.genMs).toBe(0);
    expect(s.tokensPerSec).toBeUndefined();
  });

  it('工具卡耗时：LLM = 墙钟 − 工具耗时；tok/s 不把工具时间当分母', () => {
    const s = summarizeMessages([
      user(1, 0),
      at(1, 2),
      tool(1, 10_000, 0),
      tool(1, 5_000, 10),
      end(1, { inputTokens: 10, outputTokens: 90 }, 60_000),
    ]);
    expect(s.toolMs).toBe(15_000);
    expect(s.llmMs).toBe(45_000);
    expect(s.tokensPerSec).toBe(2);
    expect(s.firstTokenAvgMs).toBe(2_000);
  });

  it('有 apiDuration 时仍取实测工具区间并集（禁止 wall - llm 反推），残差归 otherMs', () => {
    const toolNoDuration = { ...tool(1, 0), durationMs: undefined };
    const s = summarizeMessages([
      toolNoDuration,
      end(1, { inputTokens: 10, outputTokens: 100 }, 100_000, 40_000),
    ]);
    expect(s.llmMs).toBe(40_000);
    expect(s.toolMs).toBe(0); // 缺工具卡耗时不再用 wallMs - llmMs 填 60s

    const parallel = summarizeMessages([
      tool(1, 30_000, 0),
      tool(1, 30_000, 0),
      end(1, { inputTokens: 10, outputTokens: 100 }, 60_000, 40_000),
    ]);
    expect(parallel.toolMs).toBe(30_000); // 并行工具并集 30s，不反推成 20s

    const split = splitTurnDurations({
      wallMs: 70_000,
      turnEndAt: 70_000,
      apiDurationMs: 20_000,
      toolIntervals: [{ start: 10_000, end: 40_000 }],
      toolCalls: 1,
      toolDurationKnown: 1,
      standaloneWaitMs: 5_000,
    });
    expect(split).toEqual({ llmMs: 20_000, toolMs: 30_000, otherMs: 15_000, unreliable: false });
    expect(split.llmMs + split.toolMs + 5_000 + split.otherMs).toBe(70_000);
  });

  it('无 apiDuration 且全部工具耗时已知时扣除 standaloneWaitMs（ask_user + 工具并行）', () => {
    const T = 1_700_000_000_000;
    const ask = {
      kind: 'ask_user',
      id: 'q-with-tool',
      turnId: 1,
      requestId: 'rq-1',
      question: '?',
      options: [],
      createdAt: T + 72_000,
      resolvedAt: T + 87_000,
    } as UnifiedMessage;
    const s = summarizeMessages([
      { kind: 'tool_call', id: 'tc1', turnId: 1, toolCallId: 'tc1', title: 't', toolKind: 'other', status: 'completed', durationMs: 10_000, createdAt: T + 60_000 } as UnifiedMessage,
      ask,
      end(1, { inputTokens: 10, outputTokens: 100 }, 60_000),
    ]);
    expect(s.toolMs).toBe(10_000);
    expect(s.llmMs).toBe(35_000); // 60s - 10s tool - 15s ask_user
  });

  it('老数据有工具调用但无 apiDuration/工具耗时 → 不把整段墙钟误算成 LLM', () => {
    const toolNoDuration = { ...tool(1, 0), durationMs: undefined };
    const s = summarizeMessages([toolNoDuration, end(1, { inputTokens: 10, outputTokens: 20 }, 80_000)]);
    expect(s.llmMs).toBe(0);
    expect(s.toolMs).toBe(0);
    expect(s.tokensPerSec).toBeUndefined();
  });

  it('同一回合只有部分工具卡有耗时时，不把未知工具时间算进 LLM', () => {
    const toolNoDuration = { ...tool(1, 0, 20), id: 'tc-unknown', toolCallId: 'tcid-unknown', durationMs: undefined };
    const s = summarizeMessages([
      tool(1, 10_000, 0),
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
  const T = 1_700_000_000_000;
  /** 工具卡：`at` = 首见时刻（绝对 ms）；区间 = [at, at + durationMs]。 */
  const tool = (turnId: number, id: string, at: number, durationMs?: number): UnifiedMessage =>
    ({
      kind: 'tool_call',
      id,
      turnId,
      toolCallId: id,
      title: 't',
      toolKind: 'other',
      status: 'completed',
      ...(durationMs !== undefined ? { durationMs } : {}),
      createdAt: at,
    }) as UnifiedMessage;
  const end = (
    turnId: number,
    id: string,
    usage: UsageInfo | undefined,
    opts: { durationMs?: number; apiDurationMs?: number; at?: number } = {},
  ): UnifiedMessage =>
    ({
      kind: 'turn_end',
      id,
      turnId,
      stopReason: 'end_turn',
      usage,
      ...(opts.durationMs !== undefined ? { durationMs: opts.durationMs } : {}),
      ...(opts.apiDurationMs !== undefined ? { apiDurationMs: opts.apiDurationMs } : {}),
      createdAt: opts.at ?? T + turnId * 60_000 + 60_000,
    }) as UnifiedMessage;

  it('每个非 approx 的 turn_end 都产出条目（仅 apiCalls 无 token 时 calls 照给、耗时留 undefined）', () => {
    const m = summarizeTurnMetrics([
      tool(1, 'tc1', T + 60_000),
      end(1, 'te1', { contextUsed: 80_000, apiCalls: 3, apiCallsEstimated: true }),
      end(2, 'te2', { approx: true, outputTokens: 99 }),
    ]);
    expect(m.size).toBe(1);
    expect(m.get('te1')).toEqual({ calls: 3, estimatedCalls: true, toolCalls: 1 });
  });

  it('apiDuration + 工具卡耗时 → llmMs 取 apiDuration、toolMs 恒取工具区间并集', () => {
    const m = summarizeTurnMetrics([
      tool(1, 'tc1', T + 60_000, 30_000),
      tool(1, 'tc2', T + 60_000, 30_000),
      end(1, 'te1', { inputTokens: 10, outputTokens: 100, apiCalls: 4 }, { durationMs: 60_000, apiDurationMs: 40_000 }),
    ]);
    expect(m.get('te1')).toEqual({
      calls: 4,
      estimatedCalls: false,
      llmMs: 40_000,
      toolCalls: 2,
      toolMs: 30_000,
      wallMs: 60_000,
    });
  });

  it('无 apiDuration 且全部工具卡有耗时 → llmMs = 墙钟 − 工具区间并集，toolMs = 并集', () => {
    const m = summarizeTurnMetrics([
      tool(1, 'tc1', T + 60_000, 10_000),
      tool(1, 'tc2', T + 70_000, 5_000),
      end(1, 'te1', { inputTokens: 10, outputTokens: 90 }, { durationMs: 60_000 }),
    ]);
    expect(m.get('te1')).toEqual({
      calls: 3,
      estimatedCalls: true,
      llmMs: 45_000,
      toolCalls: 2,
      toolMs: 15_000,
      wallMs: 60_000,
    });
  });

  it('老数据有工具调用但无 apiDuration/工具耗时 → llmMs/toolMs 均 undefined（不把工具时间算进 LLM）', () => {
    const m = summarizeTurnMetrics([
      tool(1, 'tc1', T + 60_000),
      end(1, 'te1', { inputTokens: 10, outputTokens: 20 }, { durationMs: 80_000 }),
    ]);
    expect(m.get('te1')).toEqual({ calls: 2, estimatedCalls: true, toolCalls: 1, wallMs: 80_000 });
  });

  it('部分工具卡有耗时同样不可拆分 → 两栏均 undefined', () => {
    const m = summarizeTurnMetrics([
      tool(1, 'tc1', T + 60_000, 10_000),
      tool(1, 'tc2', T + 80_000),
      end(1, 'te1', { inputTokens: 10, outputTokens: 20 }, { durationMs: 80_000 }),
    ]);
    expect(m.get('te1')).toEqual({ calls: 3, estimatedCalls: true, toolCalls: 2, wallMs: 80_000 });
  });

  it('纯文本回合：墙钟即 LLM', () => {
    const m = summarizeTurnMetrics([end(1, 'te1', { inputTokens: 10, outputTokens: 100 }, { durationMs: 50_000 })]);
    expect(m.get('te1')).toEqual({
      calls: 1,
      estimatedCalls: true,
      llmMs: 50_000,
      toolCalls: 0,
      toolMs: 0,
      wallMs: 50_000,
    });
  });

  it('turnId 撞号按「代」切分：同号两代各归其 turn_end id，工具/耗时互不串代', () => {
    const m = summarizeTurnMetrics([
      tool(1, 'a1', T + 70_000, 10_000),
      end(1, 'te-gen0', { inputTokens: 10, outputTokens: 10 }, { durationMs: 50_000, at: T + 120_000 }),
      // 引擎重启/切引擎：turnId 从 1 重计
      tool(1, 'b1', T + 121_000, 20_000),
      tool(1, 'b2', T + 121_000, 20_000),
      end(1, 'te-gen1', { inputTokens: 20, outputTokens: 20, apiCalls: 5 }, { durationMs: 60_000, apiDurationMs: 10_000, at: T + 180_000 }),
    ]);
    expect(m.size).toBe(2);
    expect(m.get('te-gen0')).toEqual({
      calls: 2,
      estimatedCalls: true,
      llmMs: 40_000,
      toolCalls: 1,
      toolMs: 10_000,
      wallMs: 50_000,
    });
    expect(m.get('te-gen1')).toEqual({
      calls: 5,
      estimatedCalls: false,
      llmMs: 10_000,
      toolCalls: 2,
      toolMs: 20_000,
      wallMs: 60_000,
    });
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
      tool(1, 'tc1', T + 60_000, 10_000),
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
      { kind: 'tool_call', turnId: 1, durationMs: 500, createdAt: 200 },
      { kind: 'tool_call', turnId: 1, durationMs: 300, createdAt: 700 },
      {
        kind: 'turn_end',
        turnId: 1,
        durationMs: 1800,
        outputDurationMs: 1,
        usage: { inputTokens: 100, outputTokens: 50 },
        createdAt: 2000,
      },
    ];
    const s = summarizeMessages(msgs);
    expect(s.toolCallsCount).toBe(2);
    expect(s.toolMs).toBe(800);
    expect(s.tokensPerSec).toBe(50); // 50 / ((1800 − 800) / 1000)，不是 50 / 0.001
  });
});

/**
 * M3 回归（用户原话「llm时间, 工具调用时间, 生成速率这三个数据感觉不太对呢?」）：
 * 逐条对应 M2 survey 的合成复现 A/C/D/F1/F2/F3 —— 每条在旧实现下都会红。
 */
describe('M3 计时口径回归（工具区间并集 / 代级 totals / 首 token 样本 / 速率同 scope）', () => {
  const T = 1_700_000_000_000;
  const user = (turnId: number, at: number): UnifiedMessage =>
    ({ kind: 'user', id: `u-${turnId}-${at}`, turnId, text: 'q', createdAt: at }) as UnifiedMessage;
  const text = (turnId: number, at: number): UnifiedMessage =>
    ({ kind: 'text', id: `t-${turnId}-${at}`, turnId, text: 'x', streaming: false, createdAt: at }) as UnifiedMessage;
  const tool = (turnId: number, id: string, at: number, durationMs?: number): UnifiedMessage =>
    ({
      kind: 'tool_call',
      id,
      turnId,
      toolCallId: id,
      title: 'tool',
      toolKind: 'other',
      status: 'completed',
      ...(durationMs !== undefined ? { durationMs } : {}),
      createdAt: at,
    }) as UnifiedMessage;
  const end = (
    turnId: number,
    id: string,
    at: number,
    opts: { usage?: UsageInfo; durationMs?: number; apiDurationMs?: number; outputDurationMs?: number } = {},
  ): UnifiedMessage =>
    ({
      kind: 'turn_end',
      id,
      turnId,
      stopReason: 'end_turn',
      usage: opts.usage ?? { inputTokens: 10, outputTokens: 100 },
      ...(opts.durationMs !== undefined ? { durationMs: opts.durationMs } : {}),
      ...(opts.apiDurationMs !== undefined ? { apiDurationMs: opts.apiDurationMs } : {}),
      ...(opts.outputDurationMs !== undefined ? { outputDurationMs: opts.outputDurationMs } : {}),
      createdAt: at,
    }) as UnifiedMessage;

  it('复现 A：5×20s 并行工具 / 墙钟 60s / 无 apiDuration → 工具耗时取区间并集（旧实现 toolMs=100000 红）', () => {
    const msgs: UnifiedMessage[] = [
      user(1, T),
      text(1, T + 1_000),
      ...Array.from({ length: 5 }, (_, i) => tool(1, `tc-${i}`, T + 1_000, 20_000)),
      end(1, 'te-1', T + 60_000, { durationMs: 60_000 }),
    ];
    const s = summarizeMessages(msgs);
    expect(s.toolMs).toBe(20_000); // 并集：5 张并行卡只算一次 20s
    expect(s.llmMs).toBe(40_000); // 墙钟 − 并集（旧实现被夹成 0，LLM 栏被并行卡吃掉）
    expect(s.llmMs + s.toolMs).toBeLessThanOrEqual(s.wallMs);
  });

  it('顺序工具卡仍逐段相加：并集只吃掉重叠部分', () => {
    const msgs: UnifiedMessage[] = [
      user(1, T),
      text(1, T + 1_000),
      tool(1, 'a', T + 1_000, 10_000),
      tool(1, 'b', T + 11_000, 5_000),
      end(1, 'te-1', T + 60_000, { durationMs: 60_000 }),
    ];
    expect(summarizeMessages(msgs).toolMs).toBe(15_000);
  });

  it('复现 D（面板路径）：继承代的两张 100s 卡不并进本代 20s 墙钟，只计窗口内重叠部分', () => {
    const msgs: UnifiedMessage[] = [
      // 父代（fork/切引擎复制来的历史）：turn_end 已被 isInheritedTurnEnd 过滤掉，
      // 但工具卡消息还在（面板只过滤 turn_end 行）。
      user(1, T - 300_000),
      text(1, T - 299_000),
      tool(1, 'parent-1', T - 300_000, 100_000),
      tool(1, 'parent-2', T - 299_000, 100_000),
      // 本代：turnId 撞号从 1 重计，1 张 10s 卡 + 墙钟 20s
      user(1, T),
      tool(1, 'mine', T + 2_000, 10_000),
      end(1, 'te-mine', T + 20_000, { durationMs: 20_000 }),
    ];
    const s = summarizeMessages(msgs);
    expect(s.toolMs).toBe(10_000); // 父代两张卡落在本代窗口之外 → 计 0
    expect(s.llmMs).toBe(10_000); // 旧实现 0（被 210s 工具和吃掉）
    const tip = summarizeTurnMetrics(msgs).get('te-mine')!;
    expect({ llmMs: tip.llmMs, toolMs: tip.toolMs }).toEqual({ llmMs: s.llmMs, toolMs: s.toolMs });
  });

  it('复现 D（函数路径）：代撞号时 totals 与单回合 tip 同源（旧实现 totals 0/210000 vs tip 10000/10000 红）', () => {
    const msgs: UnifiedMessage[] = [
      user(1, T - 400_000),
      text(1, T - 399_000),
      tool(1, 'parent-1', T - 400_000, 100_000),
      tool(1, 'parent-2', T - 399_000, 100_000),
      end(1, 'te-parent', T - 300_000, { durationMs: 200_000 }),
      user(1, T),
      tool(1, 'mine', T + 2_000, 10_000),
      end(1, 'te-mine', T + 20_000, { durationMs: 20_000, usage: { inputTokens: 20, outputTokens: 50, apiCalls: 3 } }),
    ];
    const s = summarizeMessages(msgs);
    const tip = summarizeTurnMetrics(msgs);
    const parent = tip.get('te-parent')!;
    const mine = tip.get('te-mine')!;
    expect({ llmMs: parent.llmMs, toolMs: parent.toolMs }).toEqual({ llmMs: 100_000, toolMs: 100_000 });
    expect({ llmMs: mine.llmMs, toolMs: mine.toolMs }).toEqual({ llmMs: 10_000, toolMs: 10_000 });
    // totals = 逐回合（代级）求和，与 tip 同源同值
    expect({ llmMs: s.llmMs, toolMs: s.toolMs }).toEqual({
      llmMs: parent.llmMs! + mine.llmMs!,
      toolMs: parent.toolMs! + mine.toolMs!,
    });
  });

  it('复现 F1：工具先行回合的首 token 从工具收终态之后起算（旧实现 610000ms 红）', () => {
    const msgs: UnifiedMessage[] = [
      user(1, T),
      tool(1, 'tc', T + 1_000, 600_000),
      text(1, T + 611_000),
      end(1, 'te-1', T + 620_000, { durationMs: 620_000 }),
    ];
    expect(summarizeMessages(msgs).firstTokenAvgMs).toBe(10_000);
  });

  it('复现 F2：代撞号回合的首 token 用本代提问锚点（旧实现取到上一代提问，10805000ms 红）', () => {
    // 本用例由两道独立修复共同兜住：①代级中间态（totals 不再跨代合并）
    // ②首 token 起点取「首个输出之前最近的一次提问」而非最早提问 —— 单独回退
    // 任一条它仍可能绿，故红检需同时回退两条（M3 已实测）。
    const msgs: UnifiedMessage[] = [
      user(1, T - 10_805_000), // 上一代同号提问（该代无正文）
      end(1, 'te-parent', T - 10_000_000, { durationMs: 1_000, usage: { inputTokens: 10, outputTokens: 10 } }),
      user(1, T),
      text(1, T + 5_000),
      end(1, 'te-mine', T + 6_000, { durationMs: 6_000, usage: { inputTokens: 10, outputTokens: 10 } }),
    ];
    expect(summarizeMessages(msgs).firstTokenAvgMs).toBe(5_000);
  });

  it('复现 F3：纯工具回合不产首 token 样本（均值只覆盖有正文的回合）', () => {
    const msgs: UnifiedMessage[] = [
      user(1, T),
      tool(1, 'tc-1', T + 1_000, 5_000),
      end(1, 'te-1', T + 10_000, { durationMs: 10_000, usage: { inputTokens: 10, outputTokens: 10 } }),
      user(2, T + 60_000),
      text(2, T + 63_000),
      end(2, 'te-2', T + 70_000, { durationMs: 10_000, usage: { inputTokens: 10, outputTokens: 10 } }),
    ];
    expect(summarizeMessages(msgs).firstTokenAvgMs).toBe(3_000);
  });

  it('复现 C：合并样本统一使用 output/genMs，原始计时字段不另起速率口径', () => {
    const msgs: UnifiedMessage[] = [
      end(1, 'te-1', T + 20_000, {
        durationMs: 20_000,
        apiDurationMs: 20_000,
        outputDurationMs: 0,
        usage: { inputTokens: 10, outputTokens: 1_000 },
      }),
      end(2, 'te-2', T + 40_000, {
        durationMs: 20_000,
        apiDurationMs: 20_000,
        usage: { inputTokens: 10, outputTokens: 1_000 },
      }),
    ];
    const s = summarizeMessages(msgs);
    expect(s.rateMs).toBe(40_000);
    expect(s.rateOutput).toBe(2_000);
    expect(s.tokensPerSec).toBe(50);
  });

  it('速率分子分母同 scope：无 LLM 耗时的回合不进分子也不进分母', () => {
    const msgs: UnifiedMessage[] = [
      end(1, 'te-1', T + 20_000, {
        durationMs: 20_000,
        apiDurationMs: 20_000,
        usage: { inputTokens: 10, outputTokens: 1_000 },
      }),
      // 老数据：有工具调用但既无 apiDuration 也无工具卡耗时 → 拆分不可靠（llmMs=0）
      tool(2, 'tc-x', T + 21_000),
      end(2, 'te-2', T + 40_000, { durationMs: 20_000, usage: { inputTokens: 10, outputTokens: 9_000 } }),
    ];
    const s = summarizeMessages(msgs);
    expect(s.output).toBe(10_000);
    expect(s.tokensPerSec).toBe(50); // 分子只含第 1 回合的 1000，分母 20s
  });

  it('暴露每回合墙钟（TurnMetrics.wallMs）与合计（SessionUsageSummary.wallMs）', () => {
    const msgs: UnifiedMessage[] = [
      end(1, 'te-1', T + 20_000, { durationMs: 20_000, usage: { inputTokens: 10, outputTokens: 10 } }),
      end(2, 'te-2', T + 60_000, { durationMs: 30_000, usage: { inputTokens: 10, outputTokens: 10 } }),
    ];
    const s = summarizeMessages(msgs);
    expect(s.wallMs).toBe(50_000);
    const tip = summarizeTurnMetrics(msgs);
    expect(tip.get('te-1')?.wallMs).toBe(20_000);
    expect(tip.get('te-2')?.wallMs).toBe(30_000);
  });
});

describe('mergeSessionUsageTotals（面板三源合并：本会话 + 台账兜底 + 赛马归并）', () => {
  const T = 1_700_000_000_000;
  const user = (turnId: number, at: number): UnifiedMessage =>
    ({ kind: 'user', id: `u-${turnId}-${at}`, turnId, text: 'q', createdAt: at }) as UnifiedMessage;
  const text = (turnId: number, at: number): UnifiedMessage =>
    ({ kind: 'text', id: `t-${turnId}-${at}`, turnId, text: 'x', streaming: false, createdAt: at }) as UnifiedMessage;
  const tool = (turnId: number, id: string, at: number): UnifiedMessage =>
    ({
      kind: 'tool_call',
      id,
      turnId,
      toolCallId: id,
      title: 'tool',
      toolKind: 'other',
      status: 'completed',
      createdAt: at,
    }) as UnifiedMessage;
  const end = (
    turnId: number,
    id: string,
    at: number,
    opts: { usage?: UsageInfo; durationMs?: number; apiDurationMs?: number } = {},
  ): UnifiedMessage =>
    ({
      kind: 'turn_end',
      id,
      turnId,
      stopReason: 'end_turn',
      usage: opts.usage ?? { inputTokens: 10, outputTokens: 100 },
      ...(opts.durationMs !== undefined ? { durationMs: opts.durationMs } : {}),
      ...(opts.apiDurationMs !== undefined ? { apiDurationMs: opts.apiDurationMs } : {}),
      createdAt: at,
    }) as UnifiedMessage;

  /** 本会话自有回合：1 请求 / ↑1000（含缓存 400）/ ↓500 / 墙钟 20s / LLM 10s。 */
  const ownSummary = (): ReturnType<typeof summarizeMessages> =>
    summarizeMessages([
      user(1, T),
      text(1, T + 1_000),
      end(1, 'te-1', T + 20_000, {
        durationMs: 20_000,
        apiDurationMs: 10_000,
        usage: { inputTokens: 1_000, outputTokens: 500, cachedInputTokens: 400 },
      }),
    ]);
  const ledgerOf = (
    o: Partial<{
      calls: number;
      input: number;
      output: number;
      cached: number;
      genMs: number;
      toolCalls: number;
      rateMs: number;
      rateOutput: number;
      wallMs: number;
    }> = {},
  ) => ({
    calls: 0,
    input: 0,
    output: 0,
    cached: 0,
    genMs: 0,
    toolCalls: 0,
    ...o,
  });
  const raceOf = (o: Partial<{ sessions: number; calls: number; input: number; output: number; cached: number; genMs: number; rateMs: number; rateOutput: number }> = {}) => ({
    sessions: 1,
    calls: 1,
    input: 50,
    output: 25,
    cached: 0,
    costUsd: 0,
    costPartial: false,
    genMs: 0,
    ...o,
  });

  it('三源逐项合并：calls / input / output / cached / total / fresh', () => {
    const t = mergeSessionUsageTotals(ownSummary(), {
      ledger: ledgerOf({ calls: 2, input: 300, output: 100 }),
      race: raceOf(),
    });
    expect(t.calls).toBe(4); // 1 + 2 + 1
    expect(t.input).toBe(1_350); // 1000 + 300 + 50
    expect(t.output).toBe(625); // 500 + 100 + 25
    expect(t.cached).toBe(400); // 400 + 0 + 0
    expect(t.total).toBe(1_975);
    expect(t.fresh).toBe(950); // 1350 − 400
  });

  it('工具调用次数：回合行 usage.toolCalls（子会话补读）+ 台账段逐项相加', () => {
    // 反例锚点（2026-10-22）：子会话工具调用次数此前从未进面板 —— dsh 会话显示
    // 「工具调用 171 次」（只有父级），实际子代理另有 2000+ 次。
    const s = summarizeMessages([
      user(1, T),
      text(1, T + 1),
      end(1, 'te-tc', T + 2_000, { usage: { inputTokens: 10, outputTokens: 5, toolCalls: 9 } }),
    ]);
    expect(s.toolCallsCount).toBe(9);
    const t = mergeSessionUsageTotals(s, { ledger: ledgerOf({ toolCalls: 7 }) });
    expect(t.toolCalls).toBe(16);
  });

  it('缓存超过上行时 fresh 夹到 0（不回负数）', () => {
    const t = mergeSessionUsageTotals(ownSummary(), { ledger: ledgerOf({ input: 10, cached: 900 }) });
    expect(t.fresh).toBe(0);
  });

  it('合并速率仅在已计时样本子集上计算：无 genMs 的台账/赛马下行不抬高 tok/s', () => {
    const s = ownSummary();
    expect(s.tokensPerSec).toBe(50);
    const t = mergeSessionUsageTotals(s, {
      ledger: ledgerOf({ calls: 2, input: 300, output: 100 }),
      race: raceOf(),
    });
    expect(t.output).toBe(625);
    expect(t.rateMs).toBe(10_000);
    expect(t.rateOutput).toBe(500); // 500 / 625 = 80% >= 50%
    expect(t.tokensPerSec).toBe(50); // 未计时下行 125 不拉高 500 / 10s
  });

  it('统一三元组 (genMs, rateMs, rateOutput) 合并：仅已计时样本进速率分子分母', () => {
    const t = mergeSessionUsageTotals(ownSummary(), {
      ledger: ledgerOf({ output: 100, genMs: 1_000, rateMs: 1_000, rateOutput: 80 }),
      race: raceOf({ output: 25, genMs: 500, rateMs: 500, rateOutput: 25 }),
    });
    expect(t.output).toBe(625);
    expect(t.genMs).toBe(11_500);
    expect(t.rateMs).toBe(11_500);
    expect(t.rateOutput).toBe(605);
    expect(t.tokensPerSec).toBeCloseTo(605 / 11.5, 6);
  });

  it('显式 rateMs=0 / rateOutput=0 的分量只贡献 genMs/output，不扭曲速率', () => {
    const t = mergeSessionUsageTotals(ownSummary(), {
      race: raceOf({ genMs: 1_000, rateMs: 0, rateOutput: 0 }),
    });
    expect(t.output).toBe(525);
    expect(t.genMs).toBe(11_000);
    expect(t.rateMs).toBe(10_000);
    expect(t.rateOutput).toBe(500);
    expect(t.tokensPerSec).toBe(50);
  });

  it('台账判据：只有下行/缓存的台账行也算「有量」（旧手机端判据 calls>0||input>0 判无 → 红）', () => {
    expect(mergeSessionUsageTotals(ownSummary(), { ledger: ledgerOf({ output: 5 }) }).ledgerActive).toBe(true);
    expect(mergeSessionUsageTotals(ownSummary(), { ledger: ledgerOf({ cached: 5 }) }).ledgerActive).toBe(true);
    expect(mergeSessionUsageTotals(ownSummary(), { ledger: ledgerOf() }).ledgerActive).toBe(false);
    expect(mergeSessionUsageTotals(ownSummary(), { ledger: null }).ledgerActive).toBe(false);
    expect(mergeSessionUsageTotals(ownSummary()).ledgerActive).toBe(false);
  });

  it('赛马判据按角色会话数：空归并（sessions=0）不算有量', () => {
    expect(mergeSessionUsageTotals(ownSummary(), { race: raceOf() }).raceActive).toBe(true);
    expect(mergeSessionUsageTotals(ownSummary(), { race: raceOf({ sessions: 0 }) }).raceActive).toBe(false);
    expect(mergeSessionUsageTotals(ownSummary(), { race: null }).raceActive).toBe(false);
  });

  it('wallMs 合并台账段（ledger.wallMs）；genMs 与 rateMs/rateOutput 按三源相加', () => {
    const s = ownSummary();
    const t = mergeSessionUsageTotals(s, {
      ledger: ledgerOf({ calls: 2, input: 300, output: 100, genMs: 2_000, rateMs: 2_000, rateOutput: 100, wallMs: 3_500 }),
      race: raceOf({ genMs: 500, rateMs: 500, rateOutput: 25 }),
    });
    expect(t.wallMs).toBe(s.wallMs + 3_500);
    expect(t.llmMs).toBe(s.llmMs);
    expect(t.toolMs).toBe(s.toolMs);
    expect(t.genMs).toBe(12_500);
    expect(t.rateMs).toBe(12_500);
    expect(t.rateOutput).toBe(625);
    expect(t.tokensPerSec).toBe(50);
    expect(t.output).toBe(625);
  });

  it('有效计时覆盖率 < 50% 时隐藏 tokensPerSec；>= 50% 时正常展示', () => {
    const s = ownSummary(); // rateOutput = 500, rateMs = 10_000
    const belowHalf = mergeSessionUsageTotals(s, {
      ledger: ledgerOf({ output: 501, genMs: 0, rateMs: 0, rateOutput: 0 }),
    });
    // 500 / 1001 < 0.5
    expect(belowHalf.tokensPerSec).toBeUndefined();

    const atHalf = mergeSessionUsageTotals(s, {
      ledger: ledgerOf({ output: 500, genMs: 0, rateMs: 0, rateOutput: 0 }),
    });
    // 500 / 1000 === 0.5
    expect(atHalf.tokensPerSec).toBe(50);
  });

  it('resolveTurnTiming & untimedOutputTokens / untimedSubagentOutputTokens 口径', () => {
    // 1) per-call 引擎（apiDurationMs > 0）：扣全部 untimedOutputTokens
    const perCallMsgs: UnifiedMessage[] = [
      end(1, 'te-percall', T + 10_000, {
        durationMs: 10_000,
        apiDurationMs: 4_000,
        usage: { inputTokens: 10, outputTokens: 1_200, untimedOutputTokens: 1_000, untimedSubagentOutputTokens: 200 },
      }),
    ];
    const perCallSummary = summarizeMessages(perCallMsgs);
    expect(perCallSummary.rateMs).toBe(4_000);
    expect(perCallSummary.rateOutput).toBe(200);
    expect(perCallSummary.tokensPerSec).toBe(50);

    // 2) none 主线引擎（无 apiDurationMs，wall - toolUnion > 0）：只扣 untimedSubagentOutputTokens
    const wallTimedSummary = summarizeMessages([
      end(1, 'te-wall', T + 10_000, {
        durationMs: 10_000,
        usage: { inputTokens: 10, outputTokens: 1_200, untimedOutputTokens: 1_200, untimedSubagentOutputTokens: 200 },
      }),
    ]);
    expect(wallTimedSummary.rateMs).toBe(10_000);
    expect(wallTimedSummary.rateOutput).toBe(1_000); // 仅子代理 200 未计时，主线 1000 已被墙钟补测
    expect(wallTimedSummary.tokensPerSec).toBe(100);

    // 3) split.unreliable=true（split.llmMs=0）且有 subagentDurationMs > 0：扣全部 untimedOutputTokens
    const unreliableMainWithSub = resolveTurnTiming(
      {
        subagentDurationMs: 5_000,
        usage: { outputTokens: 1_200, untimedOutputTokens: 1_000, untimedSubagentOutputTokens: 0 },
      },
      { llmMs: 0 },
    );
    expect(unreliableMainWithSub.genMs).toBe(5_000);
    expect(unreliableMainWithSub.untimedOutput).toBe(1_000);
    expect(unreliableMainWithSub.timedOutput(1_200)).toBe(200);
  });

  it('无 LLM 耗时（拆分不可靠）或无下行 → 速率缺省，不落 NaN/Infinity', () => {
    // 有工具调用但既无 apiDuration 也无工具卡耗时（老数据）→ 拆分不可靠，llmMs 记 0
    const noSplit = summarizeMessages([
      tool(1, 'tc-1', T + 1_000),
      end(1, 'te-1', T + 20_000, { durationMs: 20_000, usage: { inputTokens: 10, outputTokens: 100 } }),
    ]);
    expect(noSplit.llmMs).toBe(0);
    expect(mergeSessionUsageTotals(noSplit, { ledger: ledgerOf({ calls: 1 }) }).tokensPerSec).toBeUndefined();
    const noOutput = summarizeMessages([
      end(1, 'te-1', T + 20_000, { durationMs: 20_000, apiDurationMs: 10_000, usage: { inputTokens: 10 } }),
    ]);
    expect(mergeSessionUsageTotals(noOutput).tokensPerSec).toBeUndefined();
  });
});

describe('tracker → turn_end → 面板汇总集成', () => {
  it('派生流经 subagentDurationMs 进入 genMs，面板不采用 tracker 的 outputDurationMs', () => {
    let now = 0;
    const tracker = new TurnOutputDurationTracker(() => now);
    tracker.observe({ type: 'turn.started', turnId: 1 });
    now = 3_000;
    tracker.observe({ type: 'text.delta', turnId: 1, text: 'done' });
    tracker.observeUsageSubagentDuration({ type: 'usage.subagent-duration', turnId: 1, durationMs: 12_000 });
    tracker.observeUsageSubagentDuration({ type: 'usage.subagent-duration', turnId: 1, durationMs: 8_000 });
    now = 5_000;
    const ended: EngineEvent = {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      durationMs: 5_000,
      usage: { inputTokens: 100, outputTokens: 2_300 },
    };
    const tracked = tracker.observe(ended) as Extract<EngineEvent, { type: 'turn.ended' }>;
    expect(tracked.outputDurationMs).toBe(23_000);
    // subagentDurationMs 由 K3 UsageKernel + TurnSettlementKernel 产出，tracker 不再附加
    expect(tracked.subagentDurationMs).toBeUndefined();

    const messages = foldMessages([], { ...tracked, subagentDurationMs: 20_000 });
    const turnEnd = messages.find((m) => m.kind === 'turn_end');
    expect(turnEnd).toMatchObject({ outputDurationMs: 23_000, subagentDurationMs: 20_000 });

    const summary = summarizeMessages(messages);
    expect(summary.llmMs).toBe(5_000);
    expect(summary.subagentMs).toBe(20_000);
    expect(summary.genMs).toBe(25_000);
    expect(summary.rateMs).toBe(25_000);
    expect(summary.rateOutput).toBe(2_300);
    expect(summary.tokensPerSec).toBe(92); // 2300 / 25s；若用 outputDurationMs 则得 100

    const panel = mergeSessionUsageTotals(summary, {
      ledger: { calls: 0, input: 0, output: 200, cached: 0, genMs: 5_000, toolCalls: 0, rateMs: 5_000, rateOutput: 200, wallMs: 6_000 },
    });
    expect(panel.genMs).toBe(30_000);
    expect(panel.wallMs).toBe(11_000);
    expect(panel.output).toBe(2_500);
    expect(panel.rateMs).toBe(30_000);
    expect(panel.rateOutput).toBe(2_500);
    expect(panel.tokensPerSec).toBeCloseTo(2_500 / 30, 6);

    const untimedLedgerPanel = mergeSessionUsageTotals(summary, {
      ledger: { calls: 0, input: 0, output: 200, cached: 0, genMs: 0, toolCalls: 0 },
    });
    expect(untimedLedgerPanel.tokensPerSec).toBe(92);
  });
});
