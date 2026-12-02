import { describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { TurnOutputDurationTracker } from './outputDuration';

function ended(turnId: number, outputDurationMs?: number): Extract<EngineEvent, { type: 'turn.ended' }> {
  return { type: 'turn.ended', turnId, stopReason: 'end_turn', ...(outputDurationMs === undefined ? {} : { outputDurationMs }) };
}

function observeEnded(t: TurnOutputDurationTracker, turnId = 1, outputDurationMs?: number): Extract<EngineEvent, { type: 'turn.ended' }> {
  return t.observe(ended(turnId, outputDurationMs)) as Extract<EngineEvent, { type: 'turn.ended' }>;
}

/**
 * 分母口径（2026-09-24 收口）：**段的起止 = 引擎把回合交给 LLM 的区间**
 * （起点 = 上一个边界结束时刻，终点 = 末个 token / 边界）。
 *
 * 旧口径是「首个 delta 到达 → 末个 delta」，在**突发投递**的引擎上会塌缩成毫秒级
 * ——实测 omp 18.1.18：一个 437 字符 thinking 块 `durationMs=97ms`，该回合 10 次
 * API 调用共 73.5s，tracker 只量到 939ms，于是 2829 tokens 被算成 3012.8 t/s
 * （同一回合按调用区间只有 ~47 t/s）。突发投递下「首 token 延迟」与「生成时间」
 * 在到达时刻上不可分，故段长一律取调用区间（含 TTFT）——只会把分母变大、
 * 率更保守，不会再造虚高。
 */
describe('TurnOutputDurationTracker', () => {
  it('纯文本回合：段长 = 回合起跑 → 末个 token（含首 token 等待）', () => {
    let now = 0;
    const t = new TurnOutputDurationTracker(() => now);

    now = 1_000;
    t.observe({ type: 'turn.started', turnId: 1 });
    now = 3_000;
    t.observe({ type: 'text.delta', turnId: 1, text: 'a' });
    now = 5_000;
    t.observe({ type: 'thinking.delta', turnId: 1, text: 'think' });
    now = 9_000;
    const ev = observeEnded(t);

    // 1_000 → 5_000（3_000 的首 token 等待 + 2_000 生成）；收尾间隙 5_000→9_000 不计。
    expect(ev.outputDurationMs).toBe(4_000);
  });

  it('工具循环：多段输出求和，工具执行时间不计入', () => {
    let now = 0;
    const t = new TurnOutputDurationTracker(() => now);

    now = 0;
    t.observe({ type: 'turn.started', turnId: 1 });
    now = 1_000;
    t.observe({ type: 'text.delta', turnId: 1, text: 'a' });
    now = 3_000;
    t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: 't1', status: 'in_progress' });
    now = 5_000;
    t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: 't1', status: 'completed' });
    now = 8_000;
    t.observe({ type: 'text.delta', turnId: 1, text: 'b' });
    now = 9_000;
    t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: 't2', status: 'in_progress' });
    now = 10_000;
    const ev = observeEnded(t);

    // 段1 = 0→3_000（首次见到 t1 即该次调用结束）；段2 = 5_000（t1 完成）→9_000。
    // t1 执行的 3_000→5_000 与 t2 执行的 9_000→10_000 都在段外。
    expect(ev.outputDurationMs).toBe(7_000);
  });

  it('★ 突发投递：整段生成只在末尾一次到达，段长仍覆盖整次调用（不塌缩成毫秒）', () => {
    let now = 0;
    const t = new TurnOutputDurationTracker(() => now);

    now = 0;
    t.observe({ type: 'turn.started', turnId: 1 });
    // 这一次调用实际跑了 60s，但引擎把整段思考一次性投递（d1f08f89 turn7 实测形态）
    now = 60_000;
    t.observe({ type: 'thinking.delta', turnId: 1, text: '…437 字符…' });
    now = 60_050;
    t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: 't1', status: 'in_progress' });
    now = 61_000;
    const ev = observeEnded(t);

    // 旧口径（首个 delta 到达才开段）只量到 50ms —— 2829 tokens 会被算成 5.6 万 t/s。
    expect(ev.outputDurationMs).toBe(60_050);
  });

  it('既有工具卡的过程更新不会切断仍在流动的正文', () => {
    let now = 0;
    const t = new TurnOutputDurationTracker(() => now);

    now = 0;
    t.observe({ type: 'turn.started', turnId: 1 });
    now = 1_000;
    t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: 'bg', status: 'in_progress' });
    now = 2_000;
    t.observe({ type: 'text.delta', turnId: 1, text: 'a' });
    now = 3_000;
    t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: 'bg', content: { progress: { line: 'x' } } });
    now = 5_000;
    t.observe({ type: 'text.delta', turnId: 1, text: 'b' });
    const ev = observeEnded(t);

    // 过程更新（无终态）不关段。0→1_000 是产出该工具卡的纯工具调用（计入），
    // 随后文本段 1_000→5_000 不被 3_000 的进度帧切断：合计 5_000。
    expect(ev.outputDurationMs).toBe(5_000);
  });

  it('★ 纯工具调用循环：每次调用区间都入账，分母不再塌缩（omp+gemini 实测形态）', () => {
    let now = 0;
    const t = new TurnOutputDurationTracker(() => now);
    t.observe({ type: 'turn.started', turnId: 1 });
    // 3 次「只产出 tool_call、没有任何 delta」的调用，各 2s；工具各执行 0.2s。
    for (let i = 1; i <= 3; i++) {
      now += 2_000;
      t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: `t${i}`, status: 'in_progress' });
      now += 200;
      t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: `t${i}`, status: 'completed' });
    }
    now += 500;
    const ev = observeEnded(t);

    // 旧口径：0（undefined）；现在 3 × 2_000，工具执行与收尾间隙不计。
    expect(ev.outputDurationMs).toBe(6_000);
  });

  it('同一次调用的并行多工具只记一次调用区间', () => {
    let now = 0;
    const t = new TurnOutputDurationTracker(() => now);
    t.observe({ type: 'turn.started', turnId: 1 });
    now = 3_000;
    t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: 'a', status: 'in_progress' });
    t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: 'b', status: 'in_progress' });
    now = 3_100;
    t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: 'a', status: 'completed' });
    t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: 'b', status: 'completed' });
    const ev = observeEnded(t);

    expect(ev.outputDurationMs).toBe(3_000);
  });

  it('★ 单帧即终态的工具卡（claude / kimi 压缩行）立刻起算下一次调用', () => {
    let now = 0;
    const t = new TurnOutputDurationTracker(() => now);
    t.observe({ type: 'turn.started', turnId: 1 });
    // 首帧即 completed：该卡不会再有后续帧，其区间入账后必须立刻把记账位
    // 交还给「下一次调用」。
    now = 1_000;
    t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: 'c1', status: 'completed' });
    // 下一次纯工具调用：没有任何 delta，靠工具卡首见入账。
    now = 4_000;
    t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: 'c2', status: 'in_progress' });
    const ev = observeEnded(t);

    // 旧口径：1_000 + 0（第二次调用因 callAccounted 残留被整段漏掉）＝ 1_000。
    expect(ev.outputDurationMs).toBe(4_000);
  });

  it('同一工具卡的迟到重复终态帧不顶掉边界（下一次调用的区间不被截短）', () => {
    let now = 0;
    const t = new TurnOutputDurationTracker(() => now);
    t.observe({ type: 'turn.started', turnId: 1 });
    now = 1_000;
    t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: 't1', status: 'in_progress' });
    now = 1_200;
    t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: 't1', status: 'completed' });
    // 迟到重复终态帧（历史行加载 / 引擎重发）：不得推进边界。
    now = 1_300;
    t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: 't1', status: 'completed' });
    now = 3_000;
    t.observe({ type: 'text.delta', turnId: 1, text: 'a' });
    const ev = observeEnded(t);

    // 1_000（纯工具调用）+ 1_200→3_000（文本段）；重复帧若顶掉边界会少算 100ms。
    expect(ev.outputDurationMs).toBe(2_800);
  });

  it('★ 审批之后的纯工具调用也入账（答复 → 工具卡首见，无 delta）', () => {
    let now = 0;
    const t = new TurnOutputDurationTracker(() => now);
    t.observe({ type: 'turn.started', turnId: 1 });
    now = 1_000;
    t.observe({ type: 'text.delta', turnId: 1, text: 'a' });
    now = 2_000;
    t.observe({
      type: 'permission.request',
      turnId: 1,
      requestId: 'p1',
      isQuestion: false,
      title: 'run tool',
      options: [],
    });
    now = 7_500;
    t.observe({ type: 'permission.resolved', requestId: 'p1', optionId: 'allow' });
    // 答复后的下一次调用只产出工具卡（没有任何 delta）：仍须整段入账。
    now = 9_000;
    t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: 't1', status: 'in_progress' });
    const ev = observeEnded(t);

    // 段1 = 0→2_000；调用2 = 7_500→9_000；审批等待 2_000→7_500 在段外。
    expect(ev.outputDurationMs).toBe(3_500);
  });

  it('审批等待前后各成一段，等待时间不计入', () => {
    let now = 0;
    const t = new TurnOutputDurationTracker(() => now);

    now = 0;
    t.observe({ type: 'turn.started', turnId: 1 });
    now = 1_000;
    t.observe({ type: 'text.delta', turnId: 1, text: 'a' });
    now = 2_000;
    t.observe({
      type: 'permission.request',
      turnId: 1,
      requestId: 'p1',
      isQuestion: false,
      title: 'run tool',
      options: [],
    });
    // 用户 5.5s 后答复：等待结束即下一段起点（不答则整段等待会被计入 —— 保守方向）
    now = 7_500;
    t.observe({ type: 'permission.resolved', requestId: 'p1', optionId: 'allow' });
    now = 8_000;
    t.observe({ type: 'text.delta', turnId: 1, text: 'b' });
    now = 9_000;
    t.observe({ type: 'text.delta', turnId: 1, text: 'c' });
    const ev = observeEnded(t);

    // 段1 = 0→2_000；段2 = 7_500→9_000；审批等待 2_000→7_500 在段外。
    expect(ev.outputDurationMs).toBe(3_500);
  });

  it('适配器已给 outputDurationMs 时保持原值', () => {
    const t = new TurnOutputDurationTracker(() => 0);
    t.observe({ type: 'turn.started', turnId: 1 });
    const ev = observeEnded(t, 1, 1234);
    expect(ev.outputDurationMs).toBe(1234);
  });

  it('★ 卡无终态帧（折叠兜底收敛）：过程帧推进边界，工具执行不漏进分母', () => {
    let now = 0;
    const t = new TurnOutputDurationTracker(() => now);
    t.observe({ type: 'turn.started', turnId: 1 });
    // 子代理卡：首见即派发，此后只有过程帧，永无终态帧（折叠侧在回合收尾兜底收敛）。
    now = 1_000;
    t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: 'sub', status: 'in_progress' });
    now = 5_000;
    t.observe({ type: 'tool.upsert', turnId: 1, toolCallId: 'sub', content: { progress: { line: 'x', tail: ['x'] } } });
    now = 6_000;
    t.observe({ type: 'text.delta', turnId: 1, text: 'a' });
    now = 7_000;
    const ev = observeEnded(t);

    // 旧口径：边界停在工具首见 1_000 ⇒ 段 = 1_000→6_000，工具执行的 1_000→5_000
    // 整段漏进 t/s 分母（合计 6_000，率被压低）。新口径：5_000 的过程帧推进边界
    // ⇒ 段 = 5_000→6_000，加上首段 0→1_000 的纯工具调用 = 2_000。
    expect(ev.outputDurationMs).toBe(2_000);
  });

  it('后台卡（content.background）的过程帧不推进边界（不阻塞 LLM，截短会虚高）', () => {
    let now = 0;
    const t = new TurnOutputDurationTracker(() => now);
    t.observe({ type: 'turn.started', turnId: 1 });
    now = 1_000;
    t.observe({
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'bg',
      status: 'in_progress',
      content: { background: true },
    });
    now = 3_000;
    t.observe({
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'bg',
      content: { background: true, progress: { line: 'y', tail: ['y'] } },
    });
    now = 5_000;
    t.observe({ type: 'text.delta', turnId: 1, text: 'a' });
    now = 6_000;
    const ev = observeEnded(t);

    // 后台工具与 LLM 并行：进度帧不是调用起点证据。段 = 0→1_000（派发该卡的调用）
    // + 1_000→5_000（下一次调用，含首 token 等待）；若被 3_000 的进度帧推进则只剩 3_000。
    expect(ev.outputDurationMs).toBe(5_000);
  });
});

/**
 * K3 单一生产者分离（S2）：TurnOutputDurationTracker 消费 `usage.subagent-duration`
 * 仅计入单回合底栏 `outputDurationMs`（TurnStats t/s），绝不再附加或覆写
 * `subagentDurationMs`（`subagentDurationMs` 由 K3 UsageKernel 唯一产出）。
 */
describe('TurnOutputDurationTracker 只计 outputDurationMs（不再附加 subagentDurationMs）', () => {
  function sub(turnId: number, durationMs: number): Extract<EngineEvent, { type: 'usage.subagent-duration' }> {
    return { type: 'usage.subagent-duration', turnId, durationMs };
  }

  it('★ 派生流时长累计进 outputDurationMs，但 turn.ended 不再附加 subagentDurationMs', () => {
    let now = 0;
    const t = new TurnOutputDurationTracker(() => now);
    t.observe({ type: 'turn.started', turnId: 1 });
    now = 3_000;
    t.observe({ type: 'text.delta', turnId: 1, text: 'a' });
    t.observeUsageSubagentDuration(sub(1, 12_000));
    t.observeUsageSubagentDuration(sub(1, 8_000));
    now = 5_000;
    const ev = observeEnded(t);

    // 父级段 0→3_000 = 3s；派生流 20s 计入单回合 outputDurationMs = 23s，但不生成 subagentDurationMs。
    expect(ev.outputDurationMs).toBe(23_000);
    expect(ev.subagentDurationMs).toBeUndefined();
    expect('subagentDurationMs' in ev).toBe(false);
  });

  it('保留 K3 已经写入 turn.ended 的 subagentDurationMs（即使适配器已给 outputDurationMs）', () => {
    const t = new TurnOutputDurationTracker(() => 0);
    t.observe({ type: 'turn.started', turnId: 1 });
    t.observeUsageSubagentDuration(sub(1, 7_000));
    const withSub: Extract<EngineEvent, { type: 'turn.ended' }> = {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      outputDurationMs: 1234,
      subagentDurationMs: 7_000,
    };
    const ev = t.observe(withSub) as Extract<EngineEvent, { type: 'turn.ended' }>;

    expect(ev.outputDurationMs).toBe(1234);
    expect(ev.subagentDurationMs).toBe(7_000);

    // 未传入 subagentDurationMs 时即使累计过派生流事件也不会补写该字段
    const t2 = new TurnOutputDurationTracker(() => 0);
    t2.observe({ type: 'turn.started', turnId: 1 });
    t2.observeUsageSubagentDuration(sub(1, 7_000));
    const ev2 = observeEnded(t2, 1, 1234);
    expect(ev2.outputDurationMs).toBe(1234);
    expect(ev2.subagentDurationMs).toBeUndefined();
  });

  it('回合号不匹配的派生流事件不入账（防串回合双计）', () => {
    let now = 0;
    const t = new TurnOutputDurationTracker(() => now);
    t.observe({ type: 'turn.started', turnId: 1 });
    now = 1_000;
    t.observe({ type: 'text.delta', turnId: 1, text: 'a' });
    t.observeUsageSubagentDuration(sub(2, 9_000)); // 别的回合的派生流
    const ev = observeEnded(t);

    expect(ev.outputDurationMs).toBe(1_000);
    expect(ev.subagentDurationMs).toBeUndefined();
  });
});
