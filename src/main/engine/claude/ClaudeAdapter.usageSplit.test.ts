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
import { afterEach, describe, expect, it } from 'vitest';

import type { EngineEvent, UsageInfo } from '@shared/types';
import {
  createFakeClaudeSession,
  type FakeClaudeSession,
} from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

type Json = Record<string, unknown>;

type StreamDriver = { handleLine(line: string): void };

const sessions: FakeClaudeSession[] = [];

afterEach(async () => {
  for (const s of sessions.splice(0)) await s.dispose();
});

function makeAdapter() {
  const session = createFakeClaudeSession();
  sessions.push(session);
  return {
    session,
    adapter: session.adapter,
    as: { handleLine: (raw: string) => session.adapter.ingestStreamLine(raw) },
    events: session.events,
  };
}

const line = (ev: Json) => JSON.stringify(ev);
const turnEnded = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
const usageUpdates = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'usage.update' }> => e.type === 'usage.update');

/** 用公开 `prompt` 起真实回合。 */
async function startTurn(session: FakeClaudeSession, text = 'hi'): Promise<{ promise: Promise<void> }> {
  const promise = session.adapter.prompt(text);
  await Promise.resolve();
  await Promise.resolve();
  return { promise };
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
function driveProbeFrames(as: StreamDriver): void {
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
    const { session, as, events } = makeAdapter();
    const t = await startTurn(session);
    driveProbeFrames(as);
    as.handleLine(line(PROBE_RESULT));
    await t.promise;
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
  });

  it('★ 主/子模型不同（用户真实场景）：子代理模型在分账里独立成段，并带上自己的调用次数', async () => {
    const { session, as, events } = makeAdapter();
    const t = await startTurn(session);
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
    await t.promise;
    const u = turnEnded(events)[0]!.usage!;
    expect(u.inputTokens).toBe(800);
    expect(u.byModel).toEqual([
      { model: 'deepseek-flash[1M]', inputTokens: 200, outputTokens: 20, calls: 2 },
      { model: 'k3-256k[1M]', inputTokens: 600, outputTokens: 60, calls: 3 },
    ]);
  });

  it('★ 网关混排前缀（2026-09-28 实测）：帧自报裸名、modelUsage 键带 wb/g: 分段仍认领到调用次数', async () => {
    // 事故形态：帧 message.model = 'deepseek-flash'（裸名），result.modelUsage 的键
    // = 'wb/g:deepseek-flash[1M]'（cc-switch/relay 网关分段）。旧 callMatchKey 只剥
    // 斜杠前缀 → 键算成 'g:deepseek-flash' ≠ 'deepseek-flash'，次数认领落空 →
    // 统计侧残差把次数全补给裸名、token 留在 wb/g: 行，按模型表撕成两行
    // （一行 0 次有费用、一行有次数 0 token）。
    const { session, as, events } = makeAdapter();
    const t = await startTurn(session);
    as.handleLine(line(frame('deepseek-flash', 'g1', null, { input_tokens: 100, output_tokens: 10 })));
    as.handleLine(line(frame('deepseek-flash', 'g2', null, { input_tokens: 100, output_tokens: 10 })));
    as.handleLine(line({
      type: 'result', subtype: 'success', is_error: false, num_turns: 2, duration_ms: 1000,
      usage: { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10 },
      modelUsage: {
        'wb/g:deepseek-flash[1M]': { inputTokens: 200, outputTokens: 20, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 1_000_000 },
      },
    }));
    await t.promise;
    const u = turnEnded(events)[0]!.usage!;
    expect(u.byModel).toEqual([
      { model: 'wb/g:deepseek-flash[1M]', inputTokens: 200, outputTokens: 20, calls: 2 },
    ]);
  });

  it('modelUsage 缺失（反向代理剥字段）→ 退回 result.usage（仅主线程，修复前口径）', async () => {
    const { session, as, events } = makeAdapter();
    const t = await startTurn(session);
    as.handleLine(line(frame('m', 'msg-1', null, { input_tokens: 100, output_tokens: 10 })));
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, usage: { input_tokens: 100, cache_read_input_tokens: 20, cache_creation_input_tokens: 0, output_tokens: 10 } }));
    await t.promise;
    const u = turnEnded(events)[0]!.usage!;
    expect(u.inputTokens).toBe(120);
    expect(u.outputTokens).toBe(10);
    expect('byModel' in u).toBe(false);
    expect(u.apiCalls).toBe(1);
  });

  it('modelUsage 只有全零条目 → 同样退回 result.usage（不吃零条目造出空分账）', async () => {
    const { session, as, events } = makeAdapter();
    const t = await startTurn(session);
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, usage: { input_tokens: 100, output_tokens: 10 }, modelUsage: { m: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } } }));
    await t.promise;
    const u = turnEnded(events)[0]!.usage!;
    expect(u.inputTokens).toBe(100);
    expect('byModel' in u).toBe(false);
  });

  it('无逐调用帧（CLI 不转发 / 帧无 message.id）→ 调用次数回退 num_turns，分账仍在', async () => {
    const { session, as, events } = makeAdapter();
    const t = await startTurn(session);
    as.handleLine(line({
      type: 'result', subtype: 'success', is_error: false, num_turns: 4, usage: { input_tokens: 100, output_tokens: 10 },
      modelUsage: {
        main: { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
        sub: { inputTokens: 900, outputTokens: 90, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      },
    }));
    await t.promise;
    const u = turnEnded(events)[0]!.usage!;
    expect(u.apiCalls).toBe(4);
    expect(u.byModel).toEqual([
      { model: 'main', inputTokens: 100, outputTokens: 10, calls: 4 },
      { model: 'sub', inputTokens: 900, outputTokens: 90 },
    ]);
  });

  it('★ usage.update 的 used 仍是**主线程最后一次调用**的上下文占用（不被 Σ 分账污染）', async () => {
    const { session, adapter, as, events } = makeAdapter();
    adapter.setContextWindow(1_000_000);
    const t = await startTurn(session);
    driveProbeFrames(as);
    as.handleLine(line(PROBE_RESULT));
    await t.promise;
    const ups = usageUpdates(events);
    expect(ups).toHaveLength(1);
    // 主线程最后一次调用的单次上行 = 682 + 19200 = 19882（不是 Σ=77967）
    expect(ups[0]!.used).toBe(19882);
    expect(ups[0]!.size).toBe(1_000_000);
  });

  it('挂起期（后台子代理）的分账同样并入最终总账 —— 分账入池不丢模型归属', async () => {
    const { session, as, events } = makeAdapter();
    const t = await startTurn(session);
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-1', name: 'Agent', input: { description: '探索' } }] } }));
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-1', tool_use_id: 'agent-1' }));
    as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-1', content: 'Async agent launched successfully.' }] } }));
    // 主回合 result（进程累计快照 #1：主线程 100/10 + 子代理 5000/500）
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
    // 注入回合收尾 result：`modelUsage` 是**进程累计**（2026-09-24 实测），故这里是
    // 快照 #2 = 快照 #1 + 本段自身（主线程 +7/+1、子代理 +3/+1）。
    as.handleLine(line({
      type: 'result', subtype: 'success', is_error: false, num_turns: 1, duration_ms: 500,
      usage: { input_tokens: 7, output_tokens: 1 },
      modelUsage: {
        main: { inputTokens: 107, outputTokens: 11, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
        'sub-model': { inputTokens: 5003, outputTokens: 501, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      },
    }));
    await t.promise;
    const ended = turnEnded(events);
    expect(ended).toHaveLength(1);
    const u = ended[0]!.usage as UsageInfo;
    // 两段自身量之和（= 末帧累计快照），**不是**两帧相加（那是 5210/522 的虚高）
    expect(u.inputTokens).toBe(100 + 5000 + 7 + 3);
    expect(u.outputTokens).toBe(10 + 500 + 1 + 1);
    // 逐调用帧缺席 → 主模型条目按 num_turns 兜底（两次 result 各 1 次主线程调用），
    // 子代理条目没有调用信号则**不臆造**（calls 键不存在），token 照常计入。
    expect(u.byModel).toEqual([
      { model: 'main', inputTokens: 107, outputTokens: 11, calls: 2 },
      { model: 'sub-model', inputTokens: 5003, outputTokens: 501 },
    ]);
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
    const { session, as, events } = makeAdapter();
    const t = await startTurn(session);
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
    await t.promise;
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
    const { session, as, events } = makeAdapter();
    const t = await startTurn(session);
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-1', model: 'deepseek-flash[1M]' }));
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
    await t.promise;
    const ups = usageUpdates(events);
    expect(ups).toHaveLength(1);
    expect(ups[0]!.size).toBe(1_000_000);
  });
});

describe('ClaudeAdapter 在途用量（回合中途被杀的账源）', () => {
  it('★ result 未到也能取到在途量：帧流已见 usage → snapshotInFlightUsage 非空', async () => {
    // 靶心（2026-09-26 实证）：claude 的 `result` 只在回合正常收尾时到达，
    // 而检查点扫描每 30s 取一次快照。修复前 `turnUsage` 只由 result 喂 →
    // 中途快照恒 null → 进程被杀时该回合消耗整笔丢失（实测三回合 1.35 亿上行无账）。
    const { session, adapter, as } = makeAdapter();
    await startTurn(session);
    driveProbeFrames(as);
    // 注意：**没有** result 帧 —— 模拟回合中途。
    const snap = adapter.snapshotInFlightUsage();
    expect(snap).not.toBeNull();
    // 去重后 = 5 次调用（主线程 2 个 id + 子代理 3 个 id；每对重复帧只算一次）
    expect(snap!.apiCalls).toBe(5);
    // 上行 = 19437 + 12595 + 12869 + 13181 + (682 + 19200) = 77964
    expect(snap!.inputTokens).toBe(77964);
  });

  it('★ 帧去重：同一 message.id 的多条帧只计一次（否则翻数倍）', async () => {
    const { session, adapter, as } = makeAdapter();
    await startTurn(session);
    // 同一次调用产出 5 条帧（thinking/text/tool_use 多块共用同一份 usage）
    for (let i = 0; i < 5; i++) {
      as.handleLine(line(frame('k3-256k', 'msg_dup', null, { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10 })));
    }
    const snap = adapter.snapshotInFlightUsage();
    expect(snap!.apiCalls).toBe(1);
    expect(snap!.inputTokens).toBe(1000);
    expect(snap!.outputTokens).toBe(10);
  });

  it('★ result 到达后清在途槽：回合挂起（后台子代理）时同一批调用不被算两遍', async () => {
    // 用 held 路径让回合在 result 之后**仍然存活**（`finishTurn` 未跑、`reset()` 未跑），
    // 这样快照仍可读 —— 才能观察到「清槽」本身。删掉 `clearInFlight` 时本用例必红：
    // 快照会变成 acc(汇报值) + inFlight(帧流) 的叠加。
    const { session, adapter, as } = makeAdapter();
    await startTurn(session);
    // 登记后台子代理 → 后续 result 走 turnHeld（回合不收尾）。
    // `is_backgrounded: true` 是 2026-09-26 真机收窄后的**必需**判据（CLI 对任何
    // 跑得久的工具都发 task_started，含前台 —— 缺该字段不会被收进 asyncTaskIds）。
    as.handleLine(line({ type: 'system', subtype: 'task_started', tool_use_id: 'agent-1', task_id: 'task-1', is_backgrounded: true }));
    as.handleLine(line(frame('k3-256k', 'msg_h', null, { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 100 })));
    expect(adapter.snapshotInFlightUsage()!.inputTokens).toBe(1000); // 帧流在途
    // 累计帧汇报同一批调用 → 清在途槽
    as.handleLine(line({
      type: 'result', subtype: 'success', is_error: false, num_turns: 1,
      usage: { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 100 },
      modelUsage: { 'k3-256k': { inputTokens: 1000, outputTokens: 100, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
    }));
    const after = adapter.snapshotInFlightUsage()!;
    // 恰为 1000（不是 2000 = 帧流 + 汇报值）
    expect(after.inputTokens).toBe(1000);
    expect(after.outputTokens).toBe(100);
    // 挂起期新帧照常进在途槽（清槽不是关闸）
    as.handleLine(line(frame('k3-256k', 'msg_h2', null, { input_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 50 })));
    expect(adapter.snapshotInFlightUsage()!.inputTokens).toBe(1500);
  });

  it('在途快照按模型分账：子代理模型独立成段', async () => {
    const { session, adapter, as } = makeAdapter();
    await startTurn(session);
    as.handleLine(line(frame('k3-256k', 'm1', null, { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10 })));
    as.handleLine(line(frame('stealth/union-alpha', 'm2', 'tool_x', { input_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 20 })));
    const snap = adapter.snapshotInFlightUsage()!;
    const models = (snap.byModel ?? []).map((s) => s.model).sort();
    expect(models).toEqual(['k3-256k', 'stealth/union-alpha']);
    const segSum = (snap.byModel ?? []).reduce((a, s) => a + s.inputTokens, 0);
    expect(segSum).toBe(snap.inputTokens);
  });
});

describe('ClaudeAdapter 非 result 收尾的终态用量（kill 路径）', () => {
  it('★ 回合中途被杀：turn.ended.usage 取本回合帧流量，不是上一回合的 lastUsage', async () => {
    // 靶心（2026-09-26 审阅实证）：`finishTurn('error')`（子进程 exit / 看门狗）不传
    // `usage` 参数，修复前回落到 `lastUsage` —— 那是**上一个已汇报回合**的值，
    // 会把上一回合的用量写到本回合的 turn.ended 上；而 SessionManager 按
    // `turn:<id>` 去重，这条错值还会顶掉 30s 扫描刚记下的正确检查点行。
    const { session, as, events } = makeAdapter();
    // 第 1 回合正常结束，建立 lastUsage = 100/10
    const t1 = await startTurn(session, 'turn-1');
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, usage: { input_tokens: 100, output_tokens: 10 } }));
    await t1.promise;

    // 第 2 回合帧流已见（真消耗 5000/500），但 result 未到即被杀
    const t2 = await startTurn(session, 'turn-2');
    as.handleLine(line(frame('k3-256k', 'msg_kill', null, { input_tokens: 5000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 500 })));
    session.process()!.emitExit(1, null);
    await t2.promise;

    const ended = turnEnded(events).at(-1)!;
    expect(ended.usage).toBeDefined();
    // 必须是本回合的 5000/500，而不是上一回合的 100/10
    expect(ended.usage!.inputTokens).toBe(5000);
    expect(ended.usage!.outputTokens).toBe(500);
  });

  it('★ 无帧流可依时仍回落 lastUsage（不因新优先级而丢兜底）', async () => {
    const { session, as, events } = makeAdapter();
    const t1 = await startTurn(session, 'turn-1');
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, usage: { input_tokens: 100, output_tokens: 10 } }));
    await t1.promise;

    const t2 = await startTurn(session, 'turn-2');
    session.process()!.emitExit(1, null);
    await t2.promise;

    const ended = turnEnded(events).at(-1)!;
    expect(ended.usage!.inputTokens).toBe(100);
    expect(ended.usage!.outputTokens).toBe(10);
  });
});

describe('ClaudeAdapter 内部静默命令与在途槽的隔离', () => {
  it('★ 内部命令的帧不进在途槽（早返回在喂入之前，槽不污染）', async () => {
    // 契约（2026-09-26 两位审阅者共同点名的唯一残余面）：`handleMessage` 的
    // `internalCommandDone` 早返回在**在途喂入之前**，所以内部静默命令
    // （/effort、/goal clear 等）的帧不会进在途槽。
    const { session, adapter, as } = makeAdapter();
    await session.start();
    // 走真实 /goal clear 内部命令通道：置位 internalCommandDone。
    as.handleLine(line({ type: 'active_goal', session_id: 's-1', value: { condition: '目标A', iterations: 1 } }));
    const clr = adapter.controlGoal!('clear');
    await Promise.resolve();
    await Promise.resolve();

    as.handleLine(line(frame('k3-256k', 'msg_internal', null, { input_tokens: 9999, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 999 })));
    // 帧被抑制：在途槽必须为空
    expect(adapter.snapshotInFlightUsage()).toBeNull();

    // 内部命令结束（result 到）后另起真实回合 → 正常进槽（隔离是通道级，不是永久关闭）
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await clr;
    await startTurn(session);
    as.handleLine(line(frame('k3-256k', 'msg_real', null, { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10 })));
    expect(adapter.snapshotInFlightUsage()!.inputTokens).toBe(100);
  });
});

describe('ClaudeAdapter 无 usage 的终态 result 不清在途槽', () => {
  it('★ usage 缺失/全零的 error result：本回合帧流记录存活到收尾（不被上一回合值顶替）', async () => {
    // 2026-09-26 Kimi K3 审阅点名：清槽的语义是「这批调用已由累计帧汇报」，而
    // usage 缺失的终态 result **什么都没汇报** —— 此时清槽会毁掉帧流这份唯一记录，
    // 随后 finishTurn 回落到 lastUsage（上一回合的值）并顶掉检查点行。
    // 可观察面：turn.ended.usage 必须是本回合的 5000/500，不是上一回合的 100/10。
    const { session, as, events } = makeAdapter();
    // 第 1 回合正常结束，建立上一回合残留 lastUsage = 100/10
    const t1 = await startTurn(session, 'turn-1');
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, usage: { input_tokens: 100, output_tokens: 10 } }));
    await t1.promise;

    const t2 = await startTurn(session, 'turn-2');
    as.handleLine(line(frame('k3-256k', 'msg_x', null, { input_tokens: 5000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 500 })));
    // 无 usage 的终态 result（error 类）—— 它自己把回合收尾
    as.handleLine(line({ type: 'result', subtype: 'error_during_execution', is_error: true, usage: undefined }));
    await t2.promise;
    const ended = turnEnded(events).at(-1);
    expect(ended).toBeDefined();
    expect(ended!.usage).toBeDefined();
    expect(ended!.usage!.inputTokens).toBe(5000);
    expect(ended!.usage!.outputTokens).toBe(500);
  });

  it('★ 带 usage 的 result 照常清槽（守卫不放宽正常路径）', async () => {
    const { session, adapter, as } = makeAdapter();
    const t = await startTurn(session);
    as.handleLine(line(frame('k3-256k', 'msg_y', null, { input_tokens: 700, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 70 })));
    expect(adapter.snapshotInFlightUsage()!.inputTokens).toBe(700);
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, usage: { input_tokens: 700, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 70 }, modelUsage: { 'k3-256k': { inputTokens: 700, outputTokens: 70, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } } }));
    await t.promise;
    // 回合正常收尾 → 槽已清（快照为 null，回合已结束）
    expect(adapter.snapshotInFlightUsage()).toBeNull();
  });
});
