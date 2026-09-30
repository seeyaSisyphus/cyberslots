/**
 * goalDuration 单测 —— 暂停感知计时。
 *
 * 核心场景（用户提问「中途停了继续，怎么办」）：
 *   跑 3 分钟 → 暂停 1 小时 → 继续 2 分钟
 *   正确读数 = 5 分钟（3+2），**不含**那 1 小时暂停。
 *   反例（只用 now − createdAt）会给出 1:05:00。
 */

import { describe, expect, it } from 'vitest';

import { advanceGoalClock } from './goalDuration';

const MIN = 60_000;
const T0 = 1_790_000_000_000; // 绝对基准（真实量级的 ms epoch）

describe('advanceGoalClock（暂停感知计时）', () => {
  it('无 createdAtMs（codex/kimi/claude/agy）→ null，调用方维持自走表', () => {
    expect(advanceGoalClock(undefined, { status: 'active' }).seconds).toBeNull();
    expect(advanceGoalClock(undefined, { status: 'active' }).clock).toBeNull();
  });

  it('活跃：随墙钟推进', () => {
    const g = { status: 'active', createdAtMs: T0, updatedAtMs: T0 };
    const a = advanceGoalClock(undefined, g, T0 + 10_000)!;
    expect(a.seconds).toBe(10);
    const b = advanceGoalClock(a.clock!, g, T0 + 65_000)!;
    expect(b.seconds).toBe(65);
  });

  it('★ 暂停 1 小时不计入：跑 3 分 → 暂停 → 继续 2 分 = 5 分钟', () => {
    const created = T0;
    // 段 1：跑 3 分钟
    const g1 = { status: 'active', createdAtMs: created, updatedAtMs: created };
    const s1 = advanceGoalClock(undefined, g1, created + 3 * MIN)!;
    expect(s1.seconds).toBe(180);

    // 进入暂停：updatedAt 落在暂停那一刻（= 跑满 3 分钟处）
    const pausedAt = created + 3 * MIN;
    const g2 = { status: 'paused', createdAtMs: created, updatedAtMs: pausedAt };
    const s2 = advanceGoalClock(s1.clock!, g2, pausedAt + 60 * MIN)!;
    // 暂停期读数**冻结**在 3:00（不随墙钟跑）
    expect(s2.seconds).toBe(180);
    const s2b = advanceGoalClock(s2.clock!, g2, pausedAt + 120 * MIN)!;
    expect(s2b.seconds).toBe(180);

    // 继续：resume 的 mutation 时刻 = pausedAt + 1h
    const resumedAt = pausedAt + 60 * MIN;
    const g3 = { status: 'active', createdAtMs: created, updatedAtMs: resumedAt };
    const s3 = advanceGoalClock(s2b.clock!, g3, resumedAt)!;
    // 关键断言：**不带**那 1 小时
    expect(s3.seconds).toBe(180);

    // 再跑 2 分钟 → 5 分钟
    const s4 = advanceGoalClock(s3.clock!, g3, resumedAt + 2 * MIN)!;
    expect(s4.seconds).toBe(300);
    // 与「只用 createdAt」的错误算法对比：那会给 65 分钟
    expect(s4.seconds).not.toBe(65 * 60);
  });

  it('★ 多次暂停/继续累计正确', () => {
    const c = T0;
    let clk = advanceGoalClock(undefined, { status: 'active', createdAtMs: c, updatedAtMs: c }, c + 60_000)!.clock;
    expect(clk!.shownSec).toBe(60);
    // 暂停 → 继续（各一次）
    const p1 = { status: 'paused', createdAtMs: c, updatedAtMs: c + 60_000 };
    clk = advanceGoalClock(clk!, p1, c + 600_000)!.clock; // 暂停 9 分钟
    const r1 = { status: 'active', createdAtMs: c, updatedAtMs: c + 600_000 };
    clk = advanceGoalClock(clk!, r1, c + 600_000)!.clock;
    expect(clk!.shownSec).toBe(60); // 暂停期间不涨
    clk = advanceGoalClock(clk!, r1, c + 660_000)!.clock; // 再跑 1 分钟
    expect(clk!.shownSec).toBe(120);
    // 第二段暂停
    const p2 = { status: 'paused', createdAtMs: c, updatedAtMs: c + 660_000 };
    clk = advanceGoalClock(clk!, p2, c + 3_600_000)!.clock;
    expect(clk!.shownSec).toBe(120);
    // 第二段继续 + 半分钟
    const r2 = { status: 'active', createdAtMs: c, updatedAtMs: c + 3_600_000 };
    clk = advanceGoalClock(clk!, r2, c + 3_630_000)!.clock;
    expect(clk!.shownSec).toBe(150);
  });

  it('★ 暂停后重挂载（重进会话）：冻结值不归零（修「重进从 0 开始」）', () => {
    const c = T0;
    // 跑 5 分钟 → 暂停
    const first = advanceGoalClock(undefined, { status: 'active', createdAtMs: c, updatedAtMs: c }, c + 5 * MIN)!;
    expect(first.seconds).toBe(300);
    const paused = { status: 'paused', createdAtMs: c, updatedAtMs: c + 5 * MIN };
    const p = advanceGoalClock(first.clock!, paused, c + 5 * MIN)!;
    // 重挂载 = 台账丢失（prev 传 undefined）→ 仍应为 ~5 分钟，而不是 0
    const afterRemount = advanceGoalClock(undefined, paused, c + 5 * MIN)!;
    expect(afterRemount.seconds).toBe(300);
    expect(afterRemount.seconds).not.toBe(0);
  });

  it('★ 活跃中重挂载：不归零（走 createdAt 锚），但暂停缺口无法恢复 → 至少有底', () => {
    const c = T0;
    // 无暂停历史的活跃 goal：重挂载后 = now − createdAt（正确）
    const g = { status: 'active', createdAtMs: c, updatedAtMs: c };
    expect(advanceGoalClock(undefined, g, c + 7 * MIN)!.seconds).toBe(420);
    // 有暂停历史且跨进程重载：只能退回 now − createdAt（含暂停，读数偏大，
    // 这是引擎未提供累计活跃时长导致的**已知降级**，但绝不为 0）
    const resumed = { status: 'active', createdAtMs: c, updatedAtMs: c + 3 * MIN };
    const resumedLater = { ...resumed, updatedAtMs: c + 63 * MIN };
    const v = advanceGoalClock(undefined, resumedLater, c + 65 * MIN)!.seconds;
    expect(v).toBe(65 * 60); // = now − createdAt（含 1h 暂停；降级但不清零）
    expect(v).toBeGreaterThan(0);
  });

  it('换 goal（同名目标重建 → createdAt 不同）→ 台账重置，不带旧值', () => {
    const a = advanceGoalClock(undefined, { status: 'active', createdAtMs: T0, updatedAtMs: T0 }, T0 + 600_000)!;
    expect(a.seconds).toBe(600);
    // 同名 objective 的**新** goal：createdAt 不同
    const b = advanceGoalClock(a.clock!, { status: 'active', createdAtMs: T0 + 700_000, updatedAtMs: T0 + 700_000 }, T0 + 700_000)!;
    expect(b.seconds).toBe(0); // 重置，不沿用 600
    expect(b.clock!.shownSec).toBe(0);
  });

  it('blocked 同暂停：冻结读数', () => {
    const c = T0;
    const g = { status: 'blocked', createdAtMs: c, updatedAtMs: c + 2 * MIN };
    expect(advanceGoalClock(undefined, g, c + 90 * MIN)!.seconds).toBe(120);
  });

  it('缺 updatedAtMs（旧载荷）→ 退化为 now − createdAt（不清零）', () => {
    const g = { status: 'active', createdAtMs: T0 };
    expect(advanceGoalClock(undefined, g, T0 + 42_000)!.seconds).toBe(42);
  });
});
