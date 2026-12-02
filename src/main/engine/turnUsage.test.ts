/**
 * turnUsage 单测 —— 回合用量口径的**唯一真源**回归锚点。
 *
 * 覆盖三类：
 *  ① 纯算术：三桶归一 / 缓存语义双向容错 / 幂等 / 差分下限 0；
 *  ② 构造纪律：`totalTokens` 重算、零值不建键、估算必带 `approx`；
 *  ③ 累积器：`snapshot()` 与 `finish()` **同源**（这是原本只靠注释保证的那条）、
 *     挂起池并入与清空、调用计数两条来源（累计 vs 显式覆盖）。
 *
 * 迁移等价判据来自各适配器既有测试（见 04-257 §七）；本文件把口径固化在提取物内，
 * 适配器只留「接线断言」。
 */

import { describe, expect, it } from 'vitest';

import {
  addBreakdown,
  approxUsage,
  breakdownOf,
  bucketsToBreakdown,
  cumulativeOf,
  diffBreakdown,
  diffCumulative,
  estimateApiCalls,
  estimateTokens,
  isZeroBreakdown,
  normalizeBreakdown,
  snapshotFromBreakdown,
  TurnUsageAccumulator,
  usageFromBreakdown,
} from './turnUsage';

const timing = { untimed: 'engine-no-signal' } as const;

describe('turnUsage 纯算术', () => {
  it('三桶相加：billed 总上行 = input + cacheRead + cacheWrite，cached 只等于 cacheRead', () => {
    // 对齐 DshAdapter.snapshot.test.ts:41-50 的既有判据（100+30+10 = 140）。
    expect(bucketsToBreakdown({ input: 100, cacheRead: 30, cacheWrite: 10, output: 20 })).toEqual({
      inputTokens: 140,
      cachedInputTokens: 30,
      outputTokens: 20,
    });
  });

  it('cacheWrite 计入总上行但不计入 cached 子集', () => {
    const b = bucketsToBreakdown({ input: 0, cacheRead: 0, cacheWrite: 50 });
    expect(b.inputTokens).toBe(50);
    expect(b.cachedInputTokens).toBe(0);
  });

  it('cached > input → input += cached（端点把缓存单列，codex 第三方老坑）', () => {
    // 对齐 CodexAdapter.test.ts:277-304 的第三方端点归一判据。
    expect(normalizeBreakdown(breakdownOf(100, 500, 20))).toEqual(breakdownOf(600, 500, 20));
  });

  it('cached ≤ input → 原样（已含缓存的正常路径不触发）', () => {
    expect(normalizeBreakdown(breakdownOf(600, 500, 20))).toEqual(breakdownOf(600, 500, 20));
  });

  it('归一幂等：重复应用结果不变（适配器出口 + 读时归一叠加不双计）', () => {
    const once = normalizeBreakdown(breakdownOf(100, 500, 20));
    expect(normalizeBreakdown(once)).toEqual(once);
    // 三桶路径亦然：已经是「含缓存」语义的输入再过一次 bucketsToBreakdown 会
    // 被当成三桶相加 —— 这是 API 边界（已归一值请走 addBreakdown / add）。
    expect(normalizeBreakdown(normalizeBreakdown(breakdownOf(0, 7, 0)))).toEqual(breakdownOf(7, 7, 0));
  });

  it('归一对加法不成立：两个已归一的量相加不再触发；掺入未归一的量会多加一份 cache', () => {
    // 这条是 codex 跨回合子代理池的契约由来（见 CodexAdapter.closeSubagentCard 注释）：
    // 池里存归一后的量 → 出口那次归一必不触发；存原始量 → 父线程已含的 cache 被再加一遍。
    const a = breakdownOf(600, 500, 20); // 已归一（cached ≤ input）
    const b = breakdownOf(600, 500, 20);
    const sumOfNormalized = addBreakdown(a, b);
    expect(normalizeBreakdown(sumOfNormalized)).toEqual(sumOfNormalized); // 不触发

    const raw = breakdownOf(100, 500, 20); // 未归一（第三方端点 raw diff）
    // 先加后归一：700 → cached(1000) > input(700) → 1700（把 a 已含的 500 又加一遍）
    expect(normalizeBreakdown(addBreakdown(a, raw)).inputTokens).toBe(1700);
    // 先归一再加：600 + 600 = 1200（正确）
    expect(addBreakdown(a, normalizeBreakdown(raw)).inputTokens).toBe(1200);
    expect(normalizeBreakdown(addBreakdown(a, normalizeBreakdown(raw))).inputTokens).toBe(1200); // 出口归一不触发
  });

  it('差分逐字段下限 0：乱序 / 重放导致的回退不产生负数', () => {
    expect(diffBreakdown(breakdownOf(100, 50, 10), breakdownOf(300, 20, 40))).toEqual(breakdownOf(0, 30, 0));
  });

  it('相加与零元组：undefined 视同零元组，且不共享引用', () => {
    const a = breakdownOf(1, 2, 3);
    const sum = addBreakdown(a, undefined);
    expect(sum).toEqual(a);
    expect(sum).not.toBe(a);
    expect(addBreakdown(undefined, undefined)).toEqual({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 });
    expect(isZeroBreakdown(undefined)).toBe(true);
    expect(isZeroBreakdown(breakdownOf(0, 1, 0))).toBe(false);
  });

  it('估算：chars/1.7 取整且下限 1；请求次数 = 1 + 去重工具数', () => {
    // 对齐 ClaudeAdapter.test.ts / OmpAdapter.test.ts:1042-1062 的估算口径。
    expect(estimateTokens(0)).toBe(1);
    expect(estimateTokens(170)).toBe(100);
    expect(estimateTokens(1)).toBe(1);
    expect(estimateApiCalls(0)).toBe(1);
    expect(estimateApiCalls(2)).toBe(3);
  });
});

describe('turnUsage 构造纪律', () => {
  it('totalTokens 恒重算为 input+output（不沿用引擎值，KAP 从不设也不再是缺口）', () => {
    expect(usageFromBreakdown(breakdownOf(100, 30, 20)).totalTokens).toBe(120);
    // 引擎报的 totalTokens 可能含 cacheWrite 之类的其它桶 —— 一律不采信。
    expect(usageFromBreakdown(bucketsToBreakdown({ input: 100, cacheWrite: 5, output: 20 })).totalTokens).toBe(125);
  });

  it('零值不建键：cached / totalTokens / apiCalls / contextMax 为 0 或缺省时键不存在', () => {
    const u = usageFromBreakdown(breakdownOf(0, 0, 0), { apiCalls: 0, contextMax: 0 });
    expect('cachedInputTokens' in u).toBe(false);
    expect('totalTokens' in u).toBe(false);
    expect('apiCalls' in u).toBe(false);
    expect('contextMax' in u).toBe(false);
    expect(u.inputTokens).toBe(0);
    expect(u.outputTokens).toBe(0);
  });

  it('input / output 恒为数字，cached 有值才建键', () => {
    const u = usageFromBreakdown(breakdownOf(50, 0, 0));
    expect(u.inputTokens).toBe(50);
    expect(u.outputTokens).toBe(0);
    expect('cachedInputTokens' in u).toBe(false);
  });

  it('附加字段：apiCallsEstimated / contextUsed / contextMax 按有值才建键', () => {
    const u = usageFromBreakdown(breakdownOf(1, 0, 1), {
      apiCalls: 3,
      apiCallsEstimated: true,
      contextUsed: 42,
      contextMax: 200,
    });
    expect(u).toMatchObject({ apiCalls: 3, apiCallsEstimated: true, contextUsed: 42, contextMax: 200 });
  });

  it('估算兜底必带 approx —— 估算值绝不能当真实数据入账', () => {
    // 反例锚点：OmpAdapter 的 usage_update 兜底分支曾漏标 approx（:713-720），
    // 令 chars/1.7 估算被当成真实 token 计进统计。
    const u = approxUsage(170, { contextUsed: 50, contextMax: 200, apiCalls: 2, apiCallsEstimated: true });
    expect(u.approx).toBe(true);
    expect(u.outputTokens).toBe(100);
    expect(u.contextUsed).toBe(50);
  });
});

describe('TurnUsageAccumulator', () => {
  it('快照与结算行同源：同一累计下逐字段一致（原本只靠注释保证的那条）', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.addRaw({ input: 100, cacheRead: 30, cacheWrite: 10, output: 20 }, { timing, calls: 1 });
    acc.setContext({ used: 140, max: 1000 });
    const snap = acc.snapshot()!;
    const row = acc.finish()!;
    expect(row.inputTokens).toBe(snap.inputTokens);
    expect(row.outputTokens).toBe(snap.outputTokens);
    expect(row.cachedInputTokens).toBe(snap.cachedInputTokens);
    expect(row.apiCalls).toBe(snap.apiCalls);
    expect(row.contextUsed).toBe(snap.contextUsed);
  });

  it('snapshot 纯只读：调用不消费挂起池，也不清本回合账', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.hold(breakdownOf(10, 0, 5), { timing, calls: 2 });
    expect(acc.snapshot()!.inputTokens).toBe(10);
    expect(acc.snapshot()!.apiCalls).toBe(2);
    expect(acc.peekHeld()).toEqual(breakdownOf(10, 0, 5));
  });

  it('includeHeld:false 只读本回合账（claude 挂起期快照不得读 result 累计）', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.add(breakdownOf(100, 0, 0), { timing });
    acc.hold(breakdownOf(7, 0, 3), { timing });
    expect(acc.snapshot({ includeHeld: false })!.inputTokens).toBe(100);
    expect(acc.snapshot()!.inputTokens).toBe(107);
  });

  it('finish 默认并入并清空挂起池；重复 finish 不双计', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.add(breakdownOf(100, 0, 10), { timing });
    acc.hold(breakdownOf(5, 0, 1), { timing, calls: 3 });
    expect(acc.finish()).toMatchObject({ inputTokens: 105, outputTokens: 11, apiCalls: 3 });
    // 挂起池已清：再取为 undefined。
    expect(acc.takeHeld()).toBeUndefined();
  });

  it('finish(takeHeld:false) 保留挂起池（跨回合待结算池场景）', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.hold(breakdownOf(5, 0, 1), { timing });
    acc.finish({ takeHeld: false });
    expect(acc.peekHeld()).toEqual(breakdownOf(5, 0, 1));
  });

  it('显式 apiCalls 覆盖累计值（claude 用引擎 num_turns，不是逐 step 加）', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.bumpCalls(4);
    acc.add(breakdownOf(100, 0, 10), { timing });
    expect(acc.finish({ apiCalls: 7 })!.apiCalls).toBe(7);
  });

  it('估算标记随累计保留，也可由 finish 覆盖', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.bumpCalls(3, { estimated: true });
    acc.add(breakdownOf(1, 0, 1), { timing });
    expect(acc.finish()!.apiCallsEstimated).toBe(true);

    const acc2 = new TurnUsageAccumulator();
    acc2.reset();
    acc2.add(breakdownOf(1, 0, 1), { timing });
    expect(acc2.finish({ apiCalls: 2, apiCallsEstimated: false })!.apiCallsEstimated).toBeUndefined();
  });

  it('零累计：snapshot 返回 null、finish 返回 undefined', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    expect(acc.snapshot()).toBeNull();
    expect(acc.finish()).toBeUndefined();
  });

  it('只有调用计数、无 token 的回合仍产出统计行（omp fallback 路径口径）', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.bumpCalls(2, { estimated: true });
    acc.setContext({ used: 50, max: 200 });
    const u = acc.finish()!;
    expect(u).toMatchObject({ apiCalls: 2, apiCallsEstimated: true, contextUsed: 50, contextMax: 200 });
    expect(u.approx).toBeUndefined();
  });

  it('★ add 仅计数带模型：零 token 段带 calls 进 byModel（claude workflow 成员调用数估算口径）', () => {
    // 反例锚点：workflow 成员 token 已由引擎进程级累计帧收账，携带池只补 calls ——
    // 若 modelSegments 滤掉零 token 段，模型归属与 calls 会整笔消失（退化成无分账）。
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.add(undefined, { timing, calls: 3, callsEstimated: true, model: 'kimi/k3' });
    acc.add(undefined, { timing, calls: 5, callsEstimated: true, model: 'kimi/k3' });
    expect(acc.isEmpty()).toBe(false);
    const u = acc.finish()!;
    expect(u.inputTokens).toBe(0); // input/output 恒为数字（usageFromBreakdown 纪律）
    expect(u.totalTokens).toBeUndefined(); // 零 token 不建键
    expect(u.apiCalls).toBe(8);
    expect(u.apiCallsEstimated).toBe(true);
    expect(u.byModel).toHaveLength(1);
    expect(u.byModel![0]).toMatchObject({ model: 'kimi/k3', calls: 8, inputTokens: 0, outputTokens: 0 });
  });

  it('★ 零 token 有 calls 的段与有 token 的段并存（混合携带池不丢任何一段）', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.add(breakdownOf(100, 0, 10), { timing, calls: 1, model: 'wb/g:deepseek-flash' });
    acc.add(undefined, { timing, calls: 4, callsEstimated: true, model: 'kimi/k3' });
    const u = acc.finish()!;
    expect(u.apiCalls).toBe(5);
    const seg = Object.fromEntries((u.byModel ?? []).map((s) => [s.model, s.calls ?? 0]));
    expect(seg).toEqual({ 'wb/g:deepseek-flash': 1, 'kimi/k3': 4 });
  });

  it('reset 彻底归零（含挂起池与估算标记）', () => {
    const acc = new TurnUsageAccumulator();
    acc.add(breakdownOf(9, 0, 9), { timing, calls: 1, callsEstimated: true });
    acc.hold(breakdownOf(1, 0, 1), { timing, calls: 1 });
    acc.setContext({ used: 5 });
    acc.reset();
    expect(acc.isEmpty()).toBe(true);
    expect(acc.snapshot()).toBeNull();
    expect(acc.finish()).toBeUndefined();
  });

  it('add 对已归一值幂等：cached ⊆ input 不被重复相加', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.add(breakdownOf(600, 500, 20), { timing });
    acc.add(breakdownOf(600, 500, 20), { timing });
    expect(acc.finish()).toMatchObject({ inputTokens: 1200, cachedInputTokens: 1000, outputTokens: 40 });
  });

  it('addRaw 对 omp 语义（input 不含缓存）补回 cache —— 消息行与检查点行口径就此一致', () => {
    // 反例锚点：omp 至今未归一，SessionManager.ts:5834 直取 u.inputTokens 建检查点行，
    // 同回合比消息行少一份 cache read。
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.addRaw({ input: 1000, cacheRead: 11800, output: 200 }, { timing });
    expect(acc.finish()!.inputTokens).toBe(12800);
  });
});

/**
 * `add` / `hold` 的**入口归一**锚点（2026-09-20 对抗评审 M1）。
 *
 * 模块卖点是「让双计 cache 在结构上不可表达」，而 `add()` 的 JSDoc 承诺「内部再过一次
 * 幂等归一」—— 旧实现只有 `addBreakdown`，没有归一。后果：喂进**未归一**的原始差值
 * （第三方端点 `cached > input`，codex 差分与 opencode 消息级兜底都可能产出这种值）时
 * 与已归一的历史相加，出口归一会把对方已含的 cache 再加一遍；而 `snapshot()` 不走出口
 * 归一 → 快照与结算行口径分叉。
 */
describe('turnUsage 入口归一（add / hold / snapshotFromBreakdown）', () => {
  it('★ add 喂半归一值不双计，且 snapshot 与 finish 同口径', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.add(breakdownOf(600, 500, 20), { timing }); // 已归一（cached ≤ input）
    acc.add(breakdownOf(100, 500, 20), { timing }); // 未归一（第三方端点 raw diff）
    const snap = acc.snapshot()!;
    const row = acc.finish()!;
    // 正确总量 = 已归一的 600 + 归一后的 600 = 1200（不归一会得到 1700）
    expect(row.inputTokens).toBe(1200);
    expect(snap.inputTokens).toBe(1200);
    expect(snap.inputTokens).toBe(row.inputTokens);
    expect(snap.cachedInputTokens).toBe(row.cachedInputTokens);
  });

  it('★ hold 同样入口归一（池里只存已归一的量）', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.hold(breakdownOf(600, 500, 20), { timing });
    acc.hold(breakdownOf(100, 500, 20), { timing }); // 未归一
    acc.add(breakdownOf(0, 0, 0), { timing });
    expect(acc.finish()!.inputTokens).toBe(1200);
  });

  it('★ snapshotFromBreakdown 入口归一：与 usageFromBreakdown 同口径', () => {
    const raw = breakdownOf(100, 500, 20); // 未归一
    expect(snapshotFromBreakdown(raw, 1)!.inputTokens).toBe(usageFromBreakdown(raw).inputTokens);
  });
});

/**
 * **按模型分账**（`byModel`）锚点 —— 2026-09-20 真机实测坐实的那条口径。
 *
 * 事实来源：`scripts/probe-claude-subagent-usage.mjs` 对 claude CLI 2.1.274 单次
 * 实测（`.dev/probe-subagent-usage/stream.jsonl`）——
 *   · 主线程 2 次 API 调用 = `result.usage` = `modelUsage['k3-256k[1m]']`
 *     = in+cr 39321 / out 171；
 *   · 子代理（`run_in_background:false` 的 Explore）3 次调用**不在** `result.usage` 里，
 *     只出现在 `modelUsage['k3-256k[1M]']` = in+cr 38646 / out 526；
 *   · 两笔合计 77967 / 697 才是这个回合真实烧掉的量。
 * 故本文件钉两条：①多模型喂法下**各段之和 ≡ 总量**（结构性，不靠调用方自觉）；
 * ②`takeHeld` 语义扩展后分账挂起槽与总量槽**同步增减**（否则 Σ段 ≠ 总量）。
 */
describe('turnUsage 按模型分账', () => {
  it('★ 多模型回合：段各带模型名，且 Σ段 ≡ 总量（实测两笔：39321/171 + 38646/526）', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.add(breakdownOf(39321, 25856, 171), { timing, model: 'k3-256k[1m]', calls: 2 });
    acc.add(breakdownOf(38646, 32512, 526), { timing, model: 'k3-256k[1M]', calls: 3 });
    const row = acc.finish()!;
    expect(row.inputTokens).toBe(77967);
    expect(row.outputTokens).toBe(697);
    expect(row.byModel).toEqual([
      { model: 'k3-256k[1M]', inputTokens: 38646, outputTokens: 526, cachedInputTokens: 32512, calls: 3 },
      { model: 'k3-256k[1m]', inputTokens: 39321, outputTokens: 171, cachedInputTokens: 25856, calls: 2 },
    ]);
    const sum = (row.byModel ?? []).reduce(
      (a, s) => ({ i: a.i + s.inputTokens, o: a.o + s.outputTokens, c: a.c + (s.cachedInputTokens ?? 0) }),
      { i: 0, o: 0, c: 0 },
    );
    expect(sum).toEqual({ i: row.inputTokens, o: row.outputTokens, c: row.cachedInputTokens ?? 0 });
  });

  it('单模型回合不建 byModel 键（零值/单段不建键的同一纪律）', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.add(breakdownOf(100, 20, 5), { timing });
    const row = acc.finish()!;
    expect('byModel' in row).toBe(false);
  });

  it('同名模型多次进账合成一段（大小写变体不在此合并 —— 归一在统计侧读时做）', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.add(breakdownOf(100, 0, 10), { timing, model: 'm-a', calls: 1 });
    acc.add(breakdownOf(50, 0, 5), { timing, model: 'm-a', calls: 2 });
    acc.add(breakdownOf(7, 0, 1), { timing, model: 'm-b' });
    const row = acc.finish()!;
    expect(row.byModel).toEqual([
      { model: 'm-a', inputTokens: 150, outputTokens: 15, calls: 3 },
      { model: 'm-b', inputTokens: 7, outputTokens: 1 },
    ]);
  });

  it('★ 挂起池分账：finish 默认并入并清空挂起段；takeHeld:false 「并入但保留」——段同样含且池不清', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.add(breakdownOf(100, 0, 10), { timing, model: 'main', calls: 1 });
    acc.hold(breakdownOf(900, 0, 90), { timing, model: 'sub', calls: 4 });
    const taken = acc.finish()!;
    expect(taken.inputTokens).toBe(1000);
    expect(taken.byModel?.map((s) => s.model)).toEqual(['main', 'sub']);

    const acc2 = new TurnUsageAccumulator();
    acc2.reset();
    acc2.add(breakdownOf(100, 0, 10), { timing, model: 'main', calls: 1 });
    acc2.hold(breakdownOf(900, 0, 90), { timing, model: 'sub', calls: 4 });
    // takeHeld:false = 「并入总量但保留池」（peekHeld 进总量，既有语义），
    // 段必须照抄：否则 Σ段 < 总量（口径分叉）。池保留 → 再 finish 仍是同一笔。
    const kept = acc2.finish({ takeHeld: false })!;
    expect(kept.inputTokens).toBe(1000);
    expect(kept.byModel).toEqual([
      { model: 'main', inputTokens: 100, outputTokens: 10, calls: 1 },
      { model: 'sub', inputTokens: 900, outputTokens: 90, calls: 4 },
    ]);
    expect(acc2.peek()).toEqual(breakdownOf(100, 0, 10));
    expect(acc2.finish()!.inputTokens).toBe(1000);
  });

  it('takeHeld 取走后分账挂起槽同步清空（再 finish 不重复带上子代理那笔）', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.add(breakdownOf(100, 0, 10), { timing, model: 'main' });
    acc.hold(breakdownOf(900, 0, 90), { timing, model: 'sub' });
    acc.takeHeld();
    const row = acc.finish()!;
    expect(row.inputTokens).toBe(100);
    expect(row.byModel).toEqual([{ model: 'main', inputTokens: 100, outputTokens: 10 }]);
  });

  it('snapshot 与 finish 同口径含分账（检查点行同样按真模型计费）', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.add(breakdownOf(100, 0, 10), { timing, model: 'main', calls: 1 });
    acc.hold(breakdownOf(900, 0, 90), { timing, model: 'sub', calls: 4 });
    const snap = acc.snapshot()!;
    const row = acc.finish()!;
    expect(snap.byModel).toEqual(row.byModel);
    expect(snap.inputTokens).toBe(row.inputTokens);
  });

  it('reset 清空分账（跨回合不残留）', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.add(breakdownOf(100, 0, 10), { timing, model: 'm-a' });
    acc.hold(breakdownOf(50, 0, 5), { timing, model: 'm-b' });
    acc.reset();
    acc.add(breakdownOf(3, 0, 1), { timing, model: 'm-c' });
    expect(acc.finish()!.byModel).toEqual([{ model: 'm-c', inputTokens: 3, outputTokens: 1 }]);
  });

  it('★ 第三方端点逐条目归一：B 段（cached > input）先归一再相加，Σ段 ≡ 总量且不双计', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    // A：已归一（cached ≤ input）；B：端点把缓存单列（raw input=0 / cacheRead=500）
    acc.add(breakdownOf(1000, 0, 10), { timing, model: 'm-a' });
    acc.add(breakdownOf(0, 500, 20), { timing, model: 'm-b' });
    const row = acc.finish()!;
    // 正确总量 = 1000 + (0+500) = 1500（若先合成总量再归一会得到错误的 1000）
    expect(row.inputTokens).toBe(1500);
    expect(row.byModel).toEqual([
      { model: 'm-a', inputTokens: 1000, outputTokens: 10 },
      { model: 'm-b', inputTokens: 500, cachedInputTokens: 500, outputTokens: 20 },
    ]);
    expect((row.byModel ?? []).reduce((a, s) => a + s.inputTokens, 0)).toBe(row.inputTokens);
  });
});

/**
 * 对抗评审 S4/S5 回归（2026-09-21）：
 *  · S4 — `hold` 缺 `callsEstimated` 透传，挂起池并入时会静默丢掉「calls 是估算值」，
 *    估算数字被当真实数据（与「估算必带 approx」同一契约）；
 *  · S5 — `finish()` 对 `models`/`heldModels` 同名键直接拼接会产出**同名重复段**
 *    （落盘 JSON 重复键名，看着像两笔不同模型的账）。
 */
describe('turnUsage 分账评审修复（S4/S5）', () => {
  it('★ hold 的 callsEstimated 跟到结算行（估算标记不被挂起池吞掉）', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.add(breakdownOf(10, 0, 1), { timing, calls: 1 });
    acc.hold(breakdownOf(90, 0, 9), { timing, calls: 2, callsEstimated: true, model: 'sub' });
    const row = acc.finish()!;
    expect(row.apiCalls).toBe(3);
    expect(row.apiCallsEstimated).toBe(true);
  });

  it('★ estimated 与 calls 口径对称：takeHeld:false 也让挂起池的估算标记跟到结算行', () => {
    // calls 两种模式下都含挂起池（`this.calls + (takeHeld ? heldCalls : this.heldCalls)`），
    // 故 estimated 也必须对称 —— 否则 `takeHeld:false` 会把估算值当真实数据
    // （Opus 复核指出；当前无生产调用方，属潜伏不一致）。
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.hold(breakdownOf(90, 0, 9), { timing, calls: 2, callsEstimated: true });
    const kept = acc.finish({ takeHeld: false })!;
    expect(kept.apiCalls).toBe(2); // 挂起池的调用数照记
    expect(kept.apiCallsEstimated).toBe(true); // 估算标记也要跟着记
  });

  it('★ 同名模型的两槽合并成一段（add 一笔 + hold 一笔 → 一条段）', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.add(breakdownOf(100, 10, 10), { timing, calls: 1, model: 'm-a' });
    acc.hold(breakdownOf(50, 5, 5), { timing, calls: 2, model: 'm-a' });
    const row = acc.finish()!;
    expect(row.byModel).toEqual([{ model: 'm-a', inputTokens: 150, outputTokens: 15, cachedInputTokens: 15, calls: 3 }]);
    expect(row.inputTokens).toBe(150); // Σ段 ≡ 总量
  });

  it('snapshot 同样合并同名段（检查点行不出现重复键）', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.add(breakdownOf(100, 0, 10), { timing, calls: 1, model: 'm-a' });
    acc.hold(breakdownOf(50, 0, 5), { timing, calls: 2, model: 'm-a' });
    const snap = acc.snapshot()!;
    expect(snap.byModel?.filter((s) => s.model === 'm-a')).toHaveLength(1);
  });
});

/**
 * `diffCumulative` —— 会话累计型口径 → 逐回合增量（claude `result.modelUsage` 实测
 * 为进程累计：同一进程内帧2 = 帧1 + 自身，见 `ClaudeAdapter.handleResult` 注释）。
 */
describe('diffCumulative（累计口径差分）', () => {
  it('首帧（无上一帧）整份计入 —— 该模型累计从进程起跑归零', () => {
    expect(diffCumulative(undefined, cumulativeOf(19_136, 0, 92))).toEqual({ inputTokens: 19_136, cachedInputTokens: 0, outputTokens: 92 });
  });

  it('★ 逐帧差分：帧2 只留自身增量（累计值相减）', () => {
    // 实测：帧1 in:19136 out:92 → 帧2 in:19332 out:95（帧2 自身 196/3）
    expect(diffCumulative(cumulativeOf(19_136, 0, 92), cumulativeOf(19_332, 0, 95))).toEqual({
      inputTokens: 196,
      cachedInputTokens: 0,
      outputTokens: 3,
    });
  });

  it('缓存桶同样差分，且不参与「重置」判定（它是 input 的子集，会自然波动）', () => {
    // 缓存从 19_072 涨到 19_300、input/output 都在涨 ⇒ 正常增量，不判重置
    const d = diffCumulative(cumulativeOf(19_000, 18_000, 50), cumulativeOf(19_500, 19_300, 60));
    expect(d).toEqual({ inputTokens: 500, cachedInputTokens: 1_300, outputTokens: 10 });
  });

  it('★ 计数器回退（input 与 output 同时变小）= 进程内重置 → 整份计入，不夹成 0', () => {
    // 若按普通差分会被夹成 0（少计整段）；重置语义下必须整份入账
    expect(diffCumulative(cumulativeOf(500_000, 0, 2_000), cumulativeOf(1_200, 0, 30))).toEqual({
      inputTokens: 1_200,
      cachedInputTokens: 0,
      outputTokens: 30,
    });
  });

  it('单桶回退（乱序/重放）仍走普通差分 —— 不误判成重置', () => {
    // output 回退但 input 前进：属噪声，按下限 0 收敛
    const d = diffCumulative(cumulativeOf(19_000, 0, 92), cumulativeOf(19_500, 0, 40));
    expect(d).toEqual({ inputTokens: 500, cachedInputTokens: 0, outputTokens: 0 });
  });
});

describe('turnUsage 在途槽（回合中途被杀的账源）', () => {
  it('★ acc 与在途槽相加：累计帧汇报过的部分 + 之后新到的帧（不重不漏）', () => {
    // 场景：回合跑了一半（acc 已有 result 汇报的 100/20），之后又发生一次调用
    // （帧流在途槽 50/5）。中途被杀时快照必须给出 150/25 —— 修复前只有 acc 的
    // 100/20（若 acc 尚未有值则整笔 0），该回合消耗丢失。
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.add(breakdownOf(100, 0, 20), { timing, calls: 1, model: 'm1' });
    acc.addInFlight(breakdownOf(50, 0, 5), { calls: 1, model: 'm2' });
    const snap = acc.snapshot()!;
    expect(snap.inputTokens).toBe(150);
    expect(snap.outputTokens).toBe(25);
    expect(snap.apiCalls).toBe(2);
    expect(snap.byModel?.map((s) => s.model).sort()).toEqual(['m1', 'm2']);
  });

  it('★ 累计帧到达 → clearInFlight：同一批调用不被算两遍', () => {
    // 帧流先到（在途 150/25），随后 result 累计帧汇报同量（acc 150/25）并清在途槽。
    // 快照必须仍是 150/25 —— 不清就是 300/50 的双计。
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.addInFlight(breakdownOf(150, 0, 25), { calls: 2 });
    acc.add(breakdownOf(150, 0, 25), { timing, calls: 2 });
    acc.clearInFlight();
    const snap = acc.snapshot()!;
    expect(snap.inputTokens).toBe(150);
    expect(snap.outputTokens).toBe(25);
    expect(snap.apiCalls).toBe(2);
  });

  it('★ 结算行不含在途槽：finish() 的口径恒为引擎汇报值', () => {
    // 在途槽是帧流视角，结算行是引擎汇报口径 —— 掺进去就是双计（契约见 addInFlight）。
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.add(breakdownOf(100, 0, 20), { timing, calls: 1 });
    acc.addInFlight(breakdownOf(999, 0, 999), { calls: 9 });
    const row = acc.finish()!;
    expect(row.inputTokens).toBe(100);
    expect(row.outputTokens).toBe(20);
    expect(row.apiCalls).toBe(1);
  });

  it('★ 在途槽是快照的独立账源：acc 为空时快照不再返回 null', () => {
    // 这正是修复的靶心 —— 修复前 result 未到 → acc 空 → snapshot() === null →
    // SessionManager 检查点扫描 `if (!snap …) continue` 直接跳过，整笔丢失。
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.addInFlight(breakdownOf(70, 10, 15), { calls: 3, model: 'm1' });
    const snap = acc.snapshot();
    expect(snap).not.toBeNull();
    expect(snap!.inputTokens).toBe(70);
    expect(snap!.cachedInputTokens).toBe(10);
    expect(snap!.outputTokens).toBe(15);
    expect(snap!.apiCalls).toBe(3);
  });

  it('在途槽分账：段之和 ≡ 总量（Σ段 恒等式不因新槽破坏）', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.addInFlight(breakdownOf(40, 0, 4), { calls: 1, model: 'a' });
    acc.addInFlight(breakdownOf(60, 0, 6), { calls: 1, model: 'b' });
    const snap = acc.snapshot()!;
    const segSum = (snap.byModel ?? []).reduce((a, s) => a + s.inputTokens, 0);
    expect(segSum).toBe(snap.inputTokens);
    expect(segSum).toBe(100);
  });

  it('reset 清空在途槽（跨回合不残留）', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.addInFlight(breakdownOf(500, 0, 50), { calls: 1 });
    acc.reset();
    expect(acc.snapshot()).toBeNull();
  });

  it('clearInFlight 幂等：重复调用无副作用', () => {
    const acc = new TurnUsageAccumulator();
    acc.reset();
    acc.addInFlight(breakdownOf(10, 0, 1), { calls: 1 });
    acc.clearInFlight();
    acc.clearInFlight();
    expect(acc.snapshot()).toBeNull();
  });
});
