/**
 * ClaudeAdapter 逐 result 增量用量（`model_usage_since_last_result`）回归。
 *
 * 2.1.311 的 `result` 新增该字段（二进制 schema 原文：本进程自上一个 result 以来
 * 各模型用量与费用；对话内对 results 求和，不要拿累计 `modelUsage` 相减；字段缺席
 * 表示不支持 / 非 stream-json / 错误 result；`{}` 表示本 result 没有计数）。
 *
 * 纪律：删掉「优先消费增量」的实现必须让本文件转红 —— 尤其是「累计 modelUsage
 * 停更/被代理剥掉、只有增量含子代理条目」这一形态（差分路径会把子代理整笔丢掉）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, UsageInfo } from '@shared/types';
import { ClaudeAdapter, type ClaudeAdapterOptions } from './ClaudeAdapter';
import { compatAudit } from '../compatAudit';
import {
  createFakeClaudeSession,
  type FakeClaudeSession,
} from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

type Json = Record<string, unknown>;

interface Harness {
  session: FakeClaudeSession;
  adapter: ClaudeAdapter;
  events: EngineEvent[];
  handleLine(line: string): void;
  startTurn(text?: string): Promise<void>;
  takeBackgroundUsage(): UsageInfo | undefined;
  snapshotInFlightUsage(): { inputTokens: number } | null;
}

const sessions: FakeClaudeSession[] = [];

function makeAdapter(opts: Partial<ClaudeAdapterOptions> = {}): Harness {
  const session = createFakeClaudeSession(opts);
  sessions.push(session);
  return {
    session,
    adapter: session.adapter,
    events: session.events,
    handleLine: (raw) => session.adapter.ingestStreamLine(raw),
    startTurn: async (text = 'go') => {
      void session.adapter.prompt(text);
      await Promise.resolve();
      await Promise.resolve();
    },
    takeBackgroundUsage: () => session.adapter.takeBackgroundUsage(),
    snapshotInFlightUsage: () => session.adapter.snapshotInFlightUsage(),
  };
}

const line = (ev: Json): string => JSON.stringify(ev);

const turnEnded = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
const endedUsage = (events: EngineEvent[], index: number): UsageInfo => {
  const ended = turnEnded(events);
  expect(ended.length).toBeGreaterThan(index);
  return ended[index]!.usage!;
};

const resultFrame = (over: Json): Json => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  num_turns: 1,
  duration_ms: 10,
  usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 },
  ...over,
});

beforeEach(() => {
  vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
});

afterEach(async () => {
  for (const s of sessions.splice(0)) {
    await s.dispose().catch(() => undefined);
  }
  vi.restoreAllMocks();
});

describe('ClaudeAdapter 逐 result 增量用量', () => {
  it('★ 累计 modelUsage 停更/被剥时，增量仍是唯一真源（子代理条目不得丢失）', async () => {
    const as = makeAdapter();
    const { events } = as;
    await as.startTurn('turn 1');
    as.handleLine(line(resultFrame({
      // 第 1 轮：累计与增量相同（基线建立）
      modelUsage: {
        main: { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 1_000_000 },
      },
      model_usage_since_last_result: {
        main: { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 1_000_000 },
      },
      usage: { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10 },
    })));
    expect(endedUsage(events, 0).inputTokens).toBe(100);
    expect(endedUsage(events, 0).outputTokens).toBe(10);

    await as.startTurn('turn 2');
    as.handleLine(line(resultFrame({
      // 第 2 轮：累计**停更**（仍是 100/10），增量带主线程 + 子代理两条
      modelUsage: {
        main: { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 1_000_000 },
      },
      model_usage_since_last_result: {
        main: { inputTokens: 50, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 1_000_000 },
        sub: { inputTokens: 200, outputTokens: 20, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 256_000 },
      },
      usage: { input_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 5 },
    })));

    const u = endedUsage(events, 1);
    // 差分路径只会得到 0 → 回退 result.usage（50/5）并把子代理整笔丢掉。
    expect(u.inputTokens).toBe(250);
    expect(u.outputTokens).toBe(25);
    expect(u.byModel?.map((s) => s.model).sort()).toEqual(['main', 'sub']);
    expect((u.byModel ?? []).reduce((a, s) => a + s.inputTokens, 0)).toBe(u.inputTokens);
  });

  it('★ resume 首帧：增量只含本进程新调用，历史累计不得记成本回合', async () => {
    const as = makeAdapter({ resumeSessionId: 'sess-resume-1' });
    const { events } = as;
    await as.startTurn();
    as.handleLine(line(resultFrame({
      modelUsage: {
        main: { inputTokens: 1_000_000, outputTokens: 50_000, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 1_000_000 },
        sub: { inputTokens: 800_000, outputTokens: 40_000, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 256_000 },
      },
      model_usage_since_last_result: {
        main: { inputTokens: 120, outputTokens: 8, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 1_000_000 },
        sub: { inputTokens: 300, outputTokens: 30, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 256_000 },
      },
      // result.usage 只含主线程 —— 旧兜底会把子代理那 330 整笔丢掉
      usage: { input_tokens: 120, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 8 },
    })));

    const u = endedUsage(events, 0);
    expect(u.inputTokens).toBe(420);
    expect(u.outputTokens).toBe(38);
    expect(u.byModel?.map((s) => s.model).sort()).toEqual(['main', 'sub']);
  });

  it('字段缺席：累计差分路径保持不变（旧版 CLI 回归）', async () => {
    const as = makeAdapter();
    const { events } = as;
    await as.startTurn('turn 1');
    as.handleLine(line(resultFrame({
      modelUsage: {
        main: { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 1_000_000 },
      },
      usage: { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10 },
    })));
    await as.startTurn('turn 2');
    as.handleLine(line(resultFrame({
      modelUsage: {
        main: { inputTokens: 160, outputTokens: 14, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 1_000_000 },
      },
      usage: { input_tokens: 60, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 4 },
    })));
    const u = endedUsage(events, 1);
    expect(u.inputTokens).toBe(60);
    expect(u.outputTokens).toBe(4);
  });

  it('`{}` + result.usage：回退主线程用量并留审计，绝不回落累计差分', async () => {
    const as = makeAdapter();
    const { events } = as;
    await as.startTurn('turn 1');
    as.handleLine(line(resultFrame({
      modelUsage: {
        main: { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 1_000_000 },
      },
      usage: { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10 },
    })));
    await as.startTurn('turn 2');
    as.handleLine(line(resultFrame({
      modelUsage: {
        main: { inputTokens: 1160, outputTokens: 114, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 1_000_000 },
      },
      model_usage_since_last_result: {},
      usage: { input_tokens: 60, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 4 },
    })));

    const u = endedUsage(events, 1);
    expect(u.inputTokens).toBe(60);
    expect(u.outputTokens).toBe(4);
    const details = vi.mocked(compatAudit.record).mock.calls.map((c) => String(c[2]));
    expect(details).toContain('usage:delta-empty-with-result-usage');
  });

  it('挂起（后台子代理）多 result：增量逐笔累加，且在途帧不残留双计', async () => {
    const as = makeAdapter();
    const { events } = as;
    await as.startTurn();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bg-1', name: 'Agent', input: { description: '后台探索', run_in_background: true } }] } }));
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 'tk-bg-1', tool_use_id: 'bg-1' }));
    // 逐调用帧先进在途槽；下一帧 result.usage 为零、但增量非空 —— 必须视为
    // 「本帧已汇报」清槽，否则挂起态快照会把它（5）与增量（10）各记一遍。
    as.handleLine(line({
      type: 'assistant',
      message: { id: 'm-inflight', model: 'main', usage: { input_tokens: 5, output_tokens: 1 }, content: [{ type: 'text', text: '…' }] },
    }));
    expect(as.snapshotInFlightUsage()?.inputTokens).toBe(5);
    as.handleLine(line(resultFrame({
      modelUsage: {
        main: { inputTokens: 10, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 1_000_000 },
      },
      model_usage_since_last_result: {
        main: { inputTokens: 10, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 1_000_000 },
      },
      usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 },
    })));
    expect(turnEnded(events)).toHaveLength(0); // 后台子代理未消停 → 挂起
    // held 为 10，在途 5 已被清槽（若未清会读到 15）。
    expect(as.snapshotInFlightUsage()?.inputTokens).toBe(10);

    as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 'tk-bg-1', tool_use_id: 'bg-1', status: 'completed', summary: 'ok' }));
    as.handleLine(line(resultFrame({
      modelUsage: {
        main: { inputTokens: 30, outputTokens: 3, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 1_000_000 },
      },
      model_usage_since_last_result: {
        main: { inputTokens: 20, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 1_000_000 },
      },
      usage: { input_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 2 },
    })));

    const u = endedUsage(events, 0);
    expect(u.inputTokens).toBe(30);
    expect(u.outputTokens).toBe(3);
  });

  it('resume 首帧不带增量：仍按「基线未立」结算，不把历史累计记成本回合', async () => {
    const as = makeAdapter({ resumeSessionId: 'sess-resume-2' });
    const { events } = as;
    await as.startTurn();
    as.handleLine(line(resultFrame({
      modelUsage: {
        main: { inputTokens: 1_000_000, outputTokens: 50_000, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 1_000_000 },
      },
      usage: { input_tokens: 120, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 8 },
    })));
    const u = endedUsage(events, 0);
    expect(u.inputTokens).toBe(120);
    expect(u.outputTokens).toBe(8);
  });

  it('挂起 + 增量 `{}` + 逐调用帧：帧兜底后同点清槽，快照不双计', async () => {
    const as = makeAdapter();
    const { events } = as;
    await as.startTurn();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bg-empty-delta', name: 'Agent', input: { description: '探索', run_in_background: true } }] } }));
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 'tk-empty', tool_use_id: 'bg-empty-delta' }));
    as.handleLine(line({
      type: 'assistant',
      message: { id: 'm-empty-delta', model: 'main', usage: { input_tokens: 10, output_tokens: 1 }, content: [{ type: 'text', text: '…' }] },
    }));
    as.handleLine(line(resultFrame({
      modelUsage: {
        main: { inputTokens: 10, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 1_000_000 },
      },
      model_usage_since_last_result: {},
      usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 },
    })));
    expect(turnEnded(events)).toHaveLength(0);
    // held 已有帧流那份；在途若未清，这里会读到 20。
    expect(as.snapshotInFlightUsage()?.inputTokens).toBe(10);
  });

  it('内部命令/迟到回执的增量转入后台携带池（吞帧不丢账）', async () => {
    const as = makeAdapter({ effort: 'high' });
    await as.session.start();
    const { events } = as;
    void as.adapter.prompt('hi', undefined, 'max');
    await Promise.resolve();
    as.handleLine(line(resultFrame({
      num_turns: 0,
      result: 'Set effort level to max',
      modelUsage: {
        main: { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 1_000_000 },
      },
      model_usage_since_last_result: {
        main: { inputTokens: 7, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 1_000_000 },
      },
      usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 },
    })));
    expect(turnEnded(events)).toHaveLength(0);
    const bg = as.takeBackgroundUsage();
    expect(bg?.inputTokens).toBe(7);
    expect(bg?.outputTokens).toBe(1);
  });

  it('累计 modelUsage 被代理剥掉时，增量仍提供 contextWindow（ContextRing 不塌）', async () => {
    const as = makeAdapter();
    const { events } = as;
    await as.startTurn();
    as.handleLine(line(resultFrame({
      modelUsage: {},
      model_usage_since_last_result: {
        main: { inputTokens: 10, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 1_000_000 },
      },
      total_cost_usd: 0.01,
      usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 },
    })));

    const update = events.filter((e): e is Extract<EngineEvent, { type: 'usage.update' }> => e.type === 'usage.update').pop();
    expect(update?.size).toBe(1_000_000);
    expect(endedUsage(events, 0).inputTokens).toBe(10);
  });
});
