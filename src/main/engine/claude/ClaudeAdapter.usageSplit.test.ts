/**
 * ClaudeAdapter 回合用量**按模型分账**回归 —— 2026-09-21 用户报障的根因锚点。
 *
 * 事故：用户当天大量使用子代理（子代理模型 `k3-256k[1M]`，主模型另一路），
 * 全局「总计」里该模型**一行都没有**。根因不在统计侧：claude 适配器的回合账
 * 取的是最后那条 `result.usage`，而**实测（2.1.274）`result.usage` 只含主线程调用** ——
 * 子代理的每一次 API 调用在 `result.modelUsage` 里是**另一条模型条目**。
 * 证据与原始报文：`scripts/probe-claude-subagent-usage.mjs` 单次真机运行
 * （`.dev/probe-subagent-usage/stream.jsonl`），一个 Explore 子代理：
 *
 *   · 主线程 2 次调用 → `result.usage` = `modelUsage['k3-256k[1m]']`
 *     = in 13465 / cacheRead 25856 / out 171（逐字段相同，共 39321 上行）；
 *   · 子代理 3 次调用 → `modelUsage['k3-256k[1M]']` = in 6134 / cacheRead 32512 / out 526
 *     （共 38646 上行）—— **完全不在** `result.usage` 里；
 *   · 同一模型名只因 `[1m]` / `[1M]` 大小写分列两条（模型名是 CLI 按上报字符串做键）。
 *
 * 本文件把三条口径钉死：①回合账 = Σ 各条目（子代理**进账**）；
 * ②逐模型调用次数来自帧去重（`message.id`：一次调用产多条帧但同 id）；
 * ③`usage.update` 的 `used`（ContextRing 上下文占用）**不**被 Σ 污染。
 */
import { describe, expect, it } from 'vitest';

import type { EngineEvent, UsageInfo } from '@shared/types';
import { ClaudeAdapter } from './ClaudeAdapter';

type Json = Record<string, unknown>;

type AdapterInternals = {
  handleLine(line: string): void;
  promptActive: boolean;
  turnDone: (() => void) | undefined;
  turnId: number;
  injectedTurnActive: boolean;
  lastContextSize: number;
};

function makeAdapter(): { adapter: ClaudeAdapter; as: AdapterInternals; events: EngineEvent[] } {
  const events: EngineEvent[] = [];
  const adapter = new ClaudeAdapter({ cwd: '.' }, (e) => events.push(e));
  return { adapter, as: adapter as unknown as AdapterInternals, events };
}

const line = (ev: Json) => JSON.stringify(ev);
const turnEnded = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
const usageUpdates = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'usage.update' }> => e.type === 'usage.update');

/** 起回合（promptActive + turnId>0 + turnDone 兑现）。 */
function armTurn(as: AdapterInternals): void {
  as.promptActive = true;
  if (as.turnId < 1) as.turnId = 1;
  as.turnDone = () => {
    as.turnDone = undefined;
    as.promptActive = false;
  };
}

/**
 * 一次 API 调用的 assistant 帧：一次调用会产出**多条**帧（thinking 块一条、
 * tool_use 块一条），`message.id` 相同、`usage` 相同（实测）。
 * 逐模型调用次数按 `message.id` 去重，故这些帧只算一次调用。
 */
const frame = (model: string, msgId: string, parent: string | null, usage: Json): Json => ({
  type: 'assistant',
  ...(parent ? { parent_tool_use_id: parent } : {}),
  message: { id: msgId, model, usage, content: [{ type: 'text', text: '…' }] },
});

/** 实测帧：主线程 2 次调用（3 条帧）+ 子代理 3 次调用（5 条帧，2 对 + 1 条）。 */
function driveProbeFrames(as: AdapterInternals): void {
  as.handleLine(line(frame('k3-256k', 'msg_main_1', null, { input_tokens: 19437, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 })));
  as.handleLine(line(frame('k3-256k', 'msg_main_1', null, { input_tokens: 19437, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 })));
  as.handleLine(line(frame('k3-256k', 'msg_sub_1', 'tool_4yfw', { input_tokens: 12595, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 })));
  as.handleLine(line(frame('k3-256k', 'msg_sub_1', 'tool_4yfw', { input_tokens: 12595, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 })));
  as.handleLine(line(frame('k3-256k', 'msg_sub_2', 'tool_4yfw', { input_tokens: 12869, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 })));
  as.handleLine(line(frame('k3-256k', 'msg_sub_2', 'tool_4yfw', { input_tokens: 12869, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 })));
  as.handleLine(line(frame('k3-256k', 'msg_sub_3', 'tool_4yfw', { input_tokens: 13181, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 })));
  as.handleLine(line(frame('k3-256k', 'msg_main_2', null, { input_tokens: 682, cache_read_input_tokens: 19200, cache_creation_input_tokens: 0, output_tokens: 0 })));
}

/** 实测 result 帧（含 modelUsage 两条：主 39321/171 + 子 38646/526）。 */
const PROBE_RESULT: Json = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  num_turns: 2,
  total_cost_usd: 0.144604,
  duration_ms: 51026,
  usage: { input_tokens: 13465, cache_read_input_tokens: 25856, cache_creation_input_tokens: 0, output_tokens: 171 },
  modelUsage: {
    'k3-256k[1m]': { inputTokens: 13465, outputTokens: 171, cacheReadInputTokens: 25856, cacheCreationInputTokens: 0, costUSD: 0.084528, contextWindow: 1_000_000 },
    'k3-256k[1M]': { inputTokens: 6134, outputTokens: 526, cacheReadInputTokens: 32512, cacheCreationInputTokens: 0, costUSD: 0.060076, contextWindow: 1_000_000 },
  },
};

describe('ClaudeAdapter 回合用量按模型分账（子代理进账）', () => {
  it('★ 实测帧：回合账 = Σ modelUsage 各条目（子代理那 3 次调用不再丢失）', async () => {
    const { adapter, as, events } = makeAdapter();
    armTurn(as);
    driveProbeFrames(as);
    as.handleLine(line(PROBE_RESULT));
    const ended = turnEnded(events);
    expect(ended).toHaveLength(1);
    const u = ended[0]!.usage!;
    // Σ = 39321 + 38646 = 77967；out = 171 + 526 = 697
    expect(u.inputTokens).toBe(77967);
    expect(u.outputTokens).toBe(697);
    expect(u.cachedInputTokens).toBe(25856 + 32512);
    expect(u.totalTokens).toBe(77967 + 697);
    // 分账两段（按模型名升序：'k3-256k[1M]' < 'k3-256k[1m]'）
    expect(u.byModel?.map((s) => s.model)).toEqual(['k3-256k[1M]', 'k3-256k[1m]']);
    const sum = (u.byModel ?? []).reduce((a, s) => a + s.inputTokens, 0);
    expect(sum).toBe(u.inputTokens); // Σ段 ≡ 总量
    // 请求数：num_turns=2 与「帧去重 = 5」取大者 —— 子代理的 3 次调用同样计费
    expect(u.apiCalls).toBe(5);
    await adapter.dispose();
  });

  it('★ 主/子模型不同（用户真实场景）：子代理模型在分账里独立成段，并带上自己的调用次数', async () => {
    const { adapter, as, events } = makeAdapter();
    armTurn(as);
    // 主线程 2 次调用（deepseek-flash[1M]），子代理 3 次调用（k3-256k[1M]）
    as.handleLine(line(frame('deepseek-flash[1M]', 'm1', null, { input_tokens: 100, output_tokens: 10 })));
    as.handleLine(line(frame('deepseek-flash[1M]', 'm2', null, { input_tokens: 100, output_tokens: 10 })));
    as.handleLine(line(frame('k3-256k[1M]', 's1', 'tool-a', { input_tokens: 200, output_tokens: 20 })));
    as.handleLine(line(frame('k3-256k[1M]', 's2', 'tool-a', { input_tokens: 200, output_tokens: 20 })));
    as.handleLine(line(frame('k3-256k[1M]', 's3', 'tool-a', { input_tokens: 200, output_tokens: 20 })));
    as.handleLine(line({
      type: 'result', subtype: 'success', is_error: false, num_turns: 2, duration_ms: 1000,
      usage: { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 20 },
      modelUsage: {
        'deepseek-flash[1M]': { inputTokens: 200, outputTokens: 20, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 1_000_000 },
        'k3-256k[1M]': { inputTokens: 600, outputTokens: 60, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 256_000 },
      },
    }));
    const u = turnEnded(events)[0]!.usage!;
    expect(u.inputTokens).toBe(800);
    expect(u.byModel).toEqual([
      { model: 'deepseek-flash[1M]', inputTokens: 200, outputTokens: 20, calls: 2 },
      { model: 'k3-256k[1M]', inputTokens: 600, outputTokens: 60, calls: 3 },
    ]);
    await adapter.dispose();
  });

  it('modelUsage 缺失（反向代理剥字段）→ 退回 result.usage（仅主线程，修复前口径）', async () => {
    const { adapter, as, events } = makeAdapter();
    armTurn(as);
    as.handleLine(line(frame('m', 'msg-1', null, { input_tokens: 100, output_tokens: 10 })));
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, usage: { input_tokens: 100, cache_read_input_tokens: 20, cache_creation_input_tokens: 0, output_tokens: 10 } }));
    const u = turnEnded(events)[0]!.usage!;
    expect(u.inputTokens).toBe(120);
    expect(u.outputTokens).toBe(10);
    expect('byModel' in u).toBe(false);
    expect(u.apiCalls).toBe(1);
    await adapter.dispose();
  });

  it('modelUsage 只有全零条目 → 同样退回 result.usage（不吃零条目造出空分账）', async () => {
    const { adapter, as, events } = makeAdapter();
    armTurn(as);
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, usage: { input_tokens: 100, output_tokens: 10 }, modelUsage: { m: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } } }));
    const u = turnEnded(events)[0]!.usage!;
    expect(u.inputTokens).toBe(100);
    expect('byModel' in u).toBe(false);
    await adapter.dispose();
  });

  it('无逐调用帧（CLI 不转发 / 帧无 message.id）→ 调用次数回退 num_turns，分账仍在', async () => {
    const { adapter, as, events } = makeAdapter();
    armTurn(as);
    as.handleLine(line({
      type: 'result', subtype: 'success', is_error: false, num_turns: 4, usage: { input_tokens: 100, output_tokens: 10 },
      modelUsage: {
        main: { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
        sub: { inputTokens: 900, outputTokens: 90, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      },
    }));
    const u = turnEnded(events)[0]!.usage!;
    expect(u.apiCalls).toBe(4);
    expect(u.byModel).toEqual([
      { model: 'main', inputTokens: 100, outputTokens: 10, calls: 4 },
      { model: 'sub', inputTokens: 900, outputTokens: 90 },
    ]);
    await adapter.dispose();
  });

  it('★ usage.update 的 used 仍是**主线程最后一次调用**的上下文占用（不被 Σ 分账污染）', async () => {
    const { adapter, as, events } = makeAdapter();
    const t = as as unknown as { lastContextSize: number };
    t.lastContextSize = 1_000_000;
    armTurn(as);
    driveProbeFrames(as);
    as.handleLine(line(PROBE_RESULT));
    const ups = usageUpdates(events);
    expect(ups).toHaveLength(1);
    // 主线程最后一次调用的单次上行 = 682 + 19200 = 19882（不是 Σ=77967）
    expect(ups[0]!.used).toBe(19882);
    expect(ups[0]!.size).toBe(1_000_000);
    await adapter.dispose();
  });

  it('挂起期（后台子代理）的分账同样并入最终总账 —— 分账入池不丢模型归属', async () => {
    const { adapter, as, events } = makeAdapter();
    armTurn(as);
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-1', name: 'Agent', input: { description: '探索' } }] } }));
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-1', tool_use_id: 'agent-1' }));
    as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-1', content: 'Async agent launched successfully.' }] } }));
    // 主回合 result：主线程调用 + 子代理调用（同帧携带 modelUsage 两条）
    as.handleLine(line({
      type: 'result', subtype: 'success', is_error: false, num_turns: 1, duration_ms: 1000,
      usage: { input_tokens: 100, output_tokens: 10 },
      modelUsage: {
        main: { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
        'sub-model': { inputTokens: 5000, outputTokens: 500, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      },
    }));
    expect(turnEnded(events)).toHaveLength(0); // 挂起：Agent 仍在跑
    as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-1', tool_use_id: 'agent-1', status: 'completed', summary: '报告' }));
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-1' }));
    // 注入回合收尾 result：又是一笔（主线程 7/1 + 子代理 3/1）
    as.handleLine(line({
      type: 'result', subtype: 'success', is_error: false, num_turns: 1, duration_ms: 500,
      usage: { input_tokens: 7, output_tokens: 1 },
      modelUsage: {
        main: { inputTokens: 7, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
        'sub-model': { inputTokens: 3, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      },
    }));
    const ended = turnEnded(events);
    expect(ended).toHaveLength(1);
    const u = ended[0]!.usage as UsageInfo;
    expect(u.inputTokens).toBe(100 + 5000 + 7 + 3);
    expect(u.outputTokens).toBe(10 + 500 + 1 + 1);
    // 逐调用帧缺席 → 主模型条目按 num_turns 兜底（两次 result 各 1 次主线程调用），
    // 子代理条目没有调用信号则**不臆造**（calls 键不存在），token 照常计入。
    expect(u.byModel).toEqual([
      { model: 'main', inputTokens: 107, outputTokens: 11, calls: 2 },
      { model: 'sub-model', inputTokens: 5003, outputTokens: 501 },
    ]);
    await adapter.dispose();
  });
});

/**
 * ★ 挂起期**多条 result** 的调用次数必须报增量（2026-09-21 自查发现并修掉的双计）。
 *
 * `apiCallIdsByModel` 是**本回合累计**的逐模型调用集（一次 API 调用产多条帧、同
 * `message.id`）。挂起期（后台子代理在跑）一个回合会有多条 result，若每条 result
 * 都报累计值，挂起池相加会把调用次数**重复计**（两条 result 各报 2、3 → 合计 5，
 * 而真实是 3）。修法：逐模型报「累计 − 已报」（`apiCallsReportedByModel`），
 * 于是池的和 = 全程真实调用数。
 */
describe('ClaudeAdapter 挂起期多 result 的调用计数', () => {
  it('★ 两条 result 各报增量：最终 apiCalls = 全程去重调用数（不是累计值之和）', async () => {
    const { adapter, as, events } = makeAdapter();
    armTurn(as);
    // 后台 Agent 派发 → 回合挂起
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-1', name: 'Agent', input: { description: '探索' } }] } }));
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-1', tool_use_id: 'agent-1' }));
    as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-1', content: 'Async agent launched successfully.' }] } }));
    // 第 1 次调用（2 条帧同 id）+ 子代理 1 次调用（1 条帧）
    as.handleLine(line(frame('main-model', 'id-1', null, { input_tokens: 100, output_tokens: 10 })));
    as.handleLine(line(frame('main-model', 'id-1', null, { input_tokens: 100, output_tokens: 10 })));
    as.handleLine(line(frame('sub-model', 'id-s1', 'agent-1', { input_tokens: 50, output_tokens: 5 })));
    as.handleLine(line({
      type: 'result', subtype: 'success', is_error: false, num_turns: 1, usage: { input_tokens: 100, output_tokens: 10 },
      modelUsage: {
        'main-model': { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
        'sub-model': { inputTokens: 50, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      },
    }));
    expect(turnEnded(events)).toHaveLength(0); // 挂起中
    // 注入回合：又 1 次主线程调用 + 子代理 1 次调用
    as.handleLine(line(frame('main-model', 'id-2', null, { input_tokens: 20, output_tokens: 2 })));
    as.handleLine(line(frame('sub-model', 'id-s2', 'agent-1', { input_tokens: 30, output_tokens: 3 })));
    as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-1', tool_use_id: 'agent-1', status: 'completed', summary: '报告' }));
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-1' }));
    as.handleLine(line({
      type: 'result', subtype: 'success', is_error: false, num_turns: 1, usage: { input_tokens: 20, output_tokens: 2 },
      modelUsage: {
        'main-model': { inputTokens: 20, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
        'sub-model': { inputTokens: 30, outputTokens: 3, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      },
    }));
    const ended = turnEnded(events);
    expect(ended).toHaveLength(1);
    const u = ended[0]!.usage!;
    // 真实调用数 = 主线程 2（id-1、id-2）+ 子代理 2（id-s1、id-s2）= 4；
    // 报累计值再相加会得到 (2+3) + (2+2) = 9 → 池和虚高，这条钉住不再回退。
    expect(u.apiCalls).toBe(4);
    expect(u.byModel).toEqual([
      { model: 'main-model', inputTokens: 120, outputTokens: 12, calls: 2 },
      { model: 'sub-model', inputTokens: 80, outputTokens: 8, calls: 2 },
    ]);
    // 总量照常是两笔之和
    expect(u.inputTokens).toBe(200);
    expect(u.outputTokens).toBe(20);
    await adapter.dispose();
  });
});

/**
 * ★ ContextRing 窗口仍以**主模型条目**为准（2026-09-21 分账改造后的口径锚点）。
 *
 * `result.modelUsage` 同时带主模型与子代理条目（子代理窗口常更小），旧实现「末位
 * wins」曾把 ContextRing 打成子代理窗口（实测 1000k 被后置的 200k 覆盖）。改造把
 * 匹配键从 `claudeModelBaseId` 换成 `callMatchKey`（多去 provider 前缀 + 转小写），
 * 这条钉住「换了键口径后主模型仍认得出」—— 大小写变体（实测 `[1m]` vs `[1M]`）也在内。
 */
describe('ClaudeAdapter 窗口归属（分账改造后）', () => {
  it('★ 主模型条目优先：子代理窗口更小也不覆盖 ContextRing', async () => {
    const { adapter, as, events } = makeAdapter();
    (as as unknown as { resolvedModel: string }).resolvedModel = 'deepseek-flash[1M]';
    as.lastContextSize = 0;
    armTurn(as);
    as.handleLine(line({
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 1,
      total_cost_usd: 0.01,
      usage: { input_tokens: 100, output_tokens: 10 },
      modelUsage: {
        // 主模型：大小写变体（实测形态）→ 仍须认得出
        'deepseek-flash[1m]': { inputTokens: 100, outputTokens: 10, contextWindow: 1_000_000 },
        // 子代理：窗口更小且排在后面 → 绝不覆盖主模型
        'k3-256k[1M]': { inputTokens: 500, outputTokens: 50, contextWindow: 256_000 },
      },
    }));
    expect(as.lastContextSize).toBe(1_000_000);
    const ups = usageUpdates(events);
    expect(ups).toHaveLength(1);
    expect(ups[0]!.size).toBe(1_000_000);
    await adapter.dispose();
  });
});
