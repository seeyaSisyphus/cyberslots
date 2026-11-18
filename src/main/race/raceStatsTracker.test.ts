/**
 * RaceStatsTracker 单测（契约 448：状态所有权唯一）。
 *
 * 计时口径与并集语义从 RaceOrchestrator 整体迁入后，这里锁住六条边界：
 *  T1 并发窗按并集只记一次（重叠墙钟不是两倍），且**最后**一个窗关闭才停表。
 *  T2 跨阶段兜底：增量落进忙区间开窗时的阶段，不污染被推走后的新阶段。
 *  T3 approx / 零 token 不记账（costUsd 不单独成账）。
 *  T4 cachedTokens clamp 到 inputTokens。
 *  T5 clearStageClock 不清在飞窗（表针与结算归窗口所有）。
 *  T6 settleStage / resetAll / beginStage 的收尾与作废语义。
 *
 * 切面：假时钟（Date 由 vitest fakeTimers 接管）+ 罐装 RaceStatsHost，
 * 不依赖 electron / SessionManager / 引擎适配器（叶子纪律）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RaceEvent, RaceGroup, RaceRoleConfigs } from '@shared/race';

import { RaceStatsTracker, type RaceStatsHost } from './raceStatsTracker';

const ROLES: RaceRoleConfigs = {
  racerA: { engine: 'codex', modelId: 'm' },
  racerB: { engine: 'codex', modelId: 'm' },
  judge: { engine: 'codex', modelId: 'm' },
  builder: { engine: 'codex', modelId: 'm' },
  auditor: { engine: 'codex', modelId: 'm' },
};

function makeGroup(extra: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'race-stats',
    prompt: '把 X 改成 Y',
    cwd: 'D:/repo',
    roles: ROLES,
    stage: 'planning',
    sessions: {},
    finalPlanVersion: 1,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

interface Harness {
  tracker: RaceStatsTracker;
  events: RaceEvent[];
  touched: () => number;
}

function makeTracker(): Harness {
  const events: RaceEvent[] = [];
  let touched = 0;
  const host: RaceStatsHost = {
    emit: (_raceId, event) => {
      events.push(event);
    },
    touch: () => {
      touched += 1;
    },
  };
  return { tracker: new RaceStatsTracker(host), events, touched: () => touched };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('RaceStatsTracker 计时口径', () => {
  it('T1 并发窗按并集只记一次，最后一个窗关闭才停表', () => {
    const g = makeGroup();
    const h = makeTracker();

    vi.setSystemTime(1_000);
    const closeA = h.tracker.openTurn(g);
    const closeB = h.tracker.openTurn(g);
    // 首窗起表；第二个窗挂靠同一忙区间，不重复记起点。
    expect(g.stageAt).toBe(1_000);
    const started = h.events.filter((e) => e.type === 'race.timer');
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ type: 'race.timer', stageAt: 1_000 });

    // A 先收尾：还有 B 在飞 → 忙区间继续，不落账、不停表。
    vi.setSystemTime(1_100);
    closeA();
    expect(g.stats?.planning).toBeUndefined();
    expect(g.stageAt).toBe(1_000);

    // B 收尾（最后一个窗）→ 整段忙区间一次结算：1200-1000=200，而不是 100+200=300。
    vi.setSystemTime(1_200);
    closeB();
    expect(g.stats?.planning?.durationMs).toBe(200);
    expect(g.stageAt).toBeUndefined();

    const statsEvents = h.events.filter((e) => e.type === 'race.stats');
    expect(statsEvents).toHaveLength(1);
    expect(statsEvents[0]).toMatchObject({ type: 'race.stats', stats: { planning: { durationMs: 200 } } });
    const stopped = h.events.filter((e) => e.type === 'race.timer' && e.stageAt === undefined);
    expect(stopped).toHaveLength(1);
  });

  it('T2 跨阶段兜底：增量落进开窗时的阶段，不污染新阶段', () => {
    const g = makeGroup({ stage: 'judging' });
    const h = makeTracker();

    vi.setSystemTime(2_000);
    const close = h.tracker.openTurn(g);
    // 模拟阶段被外部推走（正常路径 setStage 会先 settleStage；这里测兜底）。
    g.stage = 'building';
    vi.setSystemTime(2_300);
    close();

    expect(g.stats?.judging?.durationMs).toBe(300);
    expect(g.stats?.building).toBeUndefined();
    expect(g.stageAt).toBeUndefined();
  });

  it('T6a settleStage 就地结算在飞窗并停表，重复结算不双计', () => {
    const g = makeGroup({ stage: 'repairing' });
    const h = makeTracker();

    vi.setSystemTime(4_000);
    const close = h.tracker.openTurn(g);
    vi.setSystemTime(4_400);
    h.tracker.settleStage(g);
    expect(g.stats?.repairing?.durationMs).toBe(400);
    expect(g.stageAt).toBeUndefined();

    // 窗已作废：晚到的关窗与再次结算都不再记账。
    vi.setSystemTime(4_900);
    close();
    h.tracker.settleStage(g);
    expect(g.stats?.repairing?.durationMs).toBe(400);
  });

  it('T6b resetAll 清空内存窗并落空持久化表针，旧窗晚到关窗不记账', () => {
    const g = makeGroup({ stageAt: 1_234 });
    const h = makeTracker();

    vi.setSystemTime(5_000);
    const close = h.tracker.openTurn(g);
    expect(g.stageAt).toBe(5_000);

    h.tracker.resetAll([g]);
    expect(g.stageAt).toBeUndefined();
    vi.setSystemTime(5_500);
    close();
    expect(g.stats).toBeUndefined();
  });

  it('T6c beginStage 作废旧阶段窗并落空表针，新阶段由随后开窗起表', () => {
    const g = makeGroup({ stage: 'planning' });
    const h = makeTracker();

    vi.setSystemTime(6_000);
    const closeOld = h.tracker.openTurn(g);
    g.stage = 'rebuttal';
    h.tracker.beginStage(g);
    expect(g.stageAt).toBeUndefined();
    // 旧窗作废：增量不记到新阶段头上。
    vi.setSystemTime(6_100);
    closeOld();
    expect(g.stats).toBeUndefined();

    vi.setSystemTime(6_200);
    const closeNew = h.tracker.openTurn(g);
    expect(g.stageAt).toBe(6_200);
    vi.setSystemTime(6_300);
    closeNew();
    expect(g.stats?.rebuttal?.durationMs).toBe(100);
  });

  it('T6d settleStage 兜底清残留 stageAt（无在飞窗/忙区间时只清表针，不落账）', () => {
    // 持久化恢复可能留下上一进程的 stageAt，而本进程没有在飞回合。settleStage
    // 的「无窗兜底」必须把它清掉（否则界面按「AI 在跑」永远走针），且绝不能
    // 凭空结出一段时长。删掉 settleStage 里 `if (!turnWindows.has(id) && stageAt
    // !== undefined) stageAt = undefined` 这一支 → stageAt 停在 9999，本用例红。
    const g = makeGroup({ stageAt: 9_999 });
    const h = makeTracker();

    h.tracker.settleStage(g);

    expect(g.stageAt).toBeUndefined();
    expect(g.stats).toBeUndefined();
    expect(h.events).toHaveLength(0);
    expect(h.touched()).toBe(0);
  });

  it('T6e beginStage 一并清忙区间：开窗后切阶段，等待期绝不结算进旧阶段', () => {
    // 只清 turnWindows 不清 busySince 的退化路径：beginStage 之后没有新窗，
    // 随后 settleStage 的 closeWindows 会读到旧忙区间（6000, planning），
    // 把 6000→6800 这段「无 AI 在跑」的等待期结进 planning —— 删掉 beginStage
    // 里的 `this.busySince.delete(g.id)` → g.stats 不再是 undefined，本用例红。
    const g = makeGroup({ stage: 'planning' });
    const h = makeTracker();

    vi.setSystemTime(6_000);
    h.tracker.openTurn(g);
    expect(g.stageAt).toBe(6_000);

    g.stage = 'rebuttal';
    h.tracker.beginStage(g);
    expect(g.stageAt).toBeUndefined();

    // 不再开新窗，直接收尾：等待期不归任何阶段。
    vi.setSystemTime(6_800);
    h.tracker.settleStage(g);
    expect(g.stats).toBeUndefined();
    expect(g.stageAt).toBeUndefined();
    // 只有 openTurn 的起表事件；没有 race.stats。
    expect(h.events.map((e) => e.type)).toEqual(['race.timer']);
  });

  it('非工作阶段（config / done）不开窗、不计时', () => {
    const g = makeGroup({ stage: 'done' });
    const h = makeTracker();
    const close = h.tracker.openTurn(g);
    expect(g.stageAt).toBeUndefined();
    expect(h.events).toHaveLength(0);
    close();
    expect(g.stats).toBeUndefined();
  });

  it('T5 clearStageClock 不清在飞窗；无在飞窗时才落空表针', () => {
    const g = makeGroup();
    const h = makeTracker();

    vi.setSystemTime(3_000);
    const close = h.tracker.openTurn(g);
    vi.setSystemTime(3_100);
    h.tracker.clearStageClock(g);
    // 在飞窗归窗口自己所有：表针不被外部清理抢写为空。
    expect(g.stageAt).toBe(3_000);
    vi.setSystemTime(3_250);
    close();
    expect(g.stats?.planning?.durationMs).toBe(250);
    expect(g.stageAt).toBeUndefined();

    // 已无在飞窗：恢复续跑可以清掉持久化残留表针。
    g.stageAt = 9_999;
    h.tracker.clearStageClock(g);
    expect(g.stageAt).toBeUndefined();
  });
});

describe('RaceStatsTracker 用量记账', () => {
  it('T3 approx 与零 token 不记账（costUsd 不单独成账）', () => {
    const g = makeGroup({ stage: 'building' });
    const h = makeTracker();

    h.tracker.recordUsage(g, { inputTokens: 100, outputTokens: 10, approx: true });
    h.tracker.recordUsage(g, { inputTokens: 0, outputTokens: 0 });
    h.tracker.recordUsage(g, { inputTokens: 0, outputTokens: 0 }, 0.5);
    h.tracker.recordUsage(g);

    expect(g.stats).toBeUndefined();
    expect(h.events).toHaveLength(0);
    expect(h.touched()).toBe(0);
  });

  it('T4 cachedTokens clamp 到 inputTokens', () => {
    const g = makeGroup({ stage: 'auditing' });
    const h = makeTracker();

    h.tracker.recordUsage(g, { inputTokens: 100, outputTokens: 20, cachedInputTokens: 500 }, 0.02, 'auditing');
    expect(g.stats?.auditing).toMatchObject({
      durationMs: 0,
      inputTokens: 100,
      outputTokens: 20,
      cachedTokens: 100,
      costUsd: 0.02,
    });
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({ type: 'race.stats' });
  });

  it('归属阶段以起跑快照为准（stage 参数优先于结算时刻的 g.stage）', () => {
    const g = makeGroup({ stage: 'planning' });
    const h = makeTracker();

    h.tracker.recordUsage(g, { inputTokens: 10, outputTokens: 2 }, undefined, 'judging');
    expect(g.stats?.judging?.inputTokens).toBe(10);
    expect(g.stats?.planning).toBeUndefined();
  });

  it('同阶段多笔用量与用时累加（重试/回炉不丢前段）', () => {
    const g = makeGroup({ stage: 'repairing' });
    const h = makeTracker();

    h.tracker.recordUsage(g, { inputTokens: 10, outputTokens: 1, cachedInputTokens: 4 }, 0.01, 'repairing');
    h.tracker.bump(g, 'repairing', { durationMs: 30 });
    h.tracker.recordUsage(g, { inputTokens: 20, outputTokens: 2, cachedInputTokens: 8 }, 0.02, 'repairing');
    h.tracker.bump(g, 'repairing', { durationMs: 40 });

    expect(g.stats?.repairing).toMatchObject({
      durationMs: 70,
      inputTokens: 30,
      outputTokens: 3,
      cachedTokens: 12,
    });
    expect(g.stats?.repairing?.costUsd).toBeCloseTo(0.03, 10);
  });

  it('未匹配费率的回合（costUsd=undefined）不写成 0；混合已计价与未计价回合标记 costPartial=true', () => {
    const g = makeGroup({ stage: 'planning' });
    const h = makeTracker();

    // 只有 token、costUsd 未知：不得把 costUsd 强转成 0
    h.tracker.recordUsage(g, { inputTokens: 1000, outputTokens: 200 }, undefined, 'planning');
    expect(g.stats?.planning?.inputTokens).toBe(1000);
    expect(g.stats?.planning?.costUsd).toBeUndefined();
    expect(g.stats?.planning?.costPartial).toBeUndefined();

    // 同阶段紧接着一个已计价回合：累计成正费用，同时因前段有未计价 token 而标记 costPartial=true
    h.tracker.recordUsage(g, { inputTokens: 500, outputTokens: 100 }, 0.25, 'planning');
    expect(g.stats?.planning?.costUsd).toBeCloseTo(0.25, 10);
    expect(g.stats?.planning?.costPartial).toBe(true);

    // 单回合内部混合了无费率 byModel 分段：首个回合直接带上 costPartial=true
    h.tracker.recordUsage(g, { inputTokens: 500, outputTokens: 100 }, 0.3, 'auditing', true);
    expect(g.stats?.auditing?.costUsd).toBeCloseTo(0.3, 10);
    expect(g.stats?.auditing?.costPartial).toBe(true);
  });
});

  it('T7 openRoleTurn 独立累加单角色本阶段用时，并发/多次恢复均不双计阶段并集时长', () => {
    const g = makeGroup({ stage: 'planning', sessions: { racerA: 'sA', racerB: 'sB' } });
    const h = makeTracker();

    vi.setSystemTime(1_000);
    const closeStageA = h.tracker.openTurn(g);
    const closeRoleA = h.tracker.openRoleTurn(g, 'sA');
    const closeStageB = h.tracker.openTurn(g);
    const closeRoleB = h.tracker.openRoleTurn(g, 'sB');

    // A 在 +300ms 先收尾：立刻写入 roleDurations.racerA = 300，阶段墙钟仍继续跑。
    vi.setSystemTime(1_300);
    closeRoleA();
    closeStageA();
    expect(g.stats?.planning?.roleDurations?.racerA).toBe(300);
    expect(g.stats?.planning?.durationMs).toBe(0);

    // B 在 +700ms 收尾：阶段总墙钟并集为 700ms，B 角色为 700ms。
    vi.setSystemTime(1_700);
    closeRoleB();
    closeStageB();
    expect(g.stats?.planning?.durationMs).toBe(700);
    expect(g.stats?.planning?.roleDurations).toEqual({ racerA: 300, racerB: 700 });
  });

  it('T8 openRoleTurn 在 beginStage/resetAll 作废后晚到关窗不落账；settleStage 可就地落账', () => {
    const g = makeGroup({ stage: 'building', sessions: { builder: 'sBuild' } });
    const h = makeTracker();

    vi.setSystemTime(2_000);
    const closeRole1 = h.tracker.openRoleTurn(g, 'sBuild');
    vi.setSystemTime(2_450);
    h.tracker.settleStage(g);
    expect(g.stats?.building?.roleDurations?.builder).toBe(450);

    // 重复关窗不双计
    vi.setSystemTime(3_000);
    closeRole1();
    expect(g.stats?.building?.roleDurations?.builder).toBe(450);

    // beginStage 作废旧窗
    vi.setSystemTime(4_000);
    const closeRole2 = h.tracker.openRoleTurn(g, 'sBuild');
    g.stage = 'auditing';
    h.tracker.beginStage(g);
    vi.setSystemTime(4_500);
    closeRole2();
    expect(g.stats?.auditing).toBeUndefined();
    expect(g.stats?.building?.roleDurations?.builder).toBe(450);
  });

  it('T9 openRoleTurn 实时维护 g.roleAt（含 preJudge），关窗/settleStage/beginStage/resetAll 同步清除且不污染 race.timer', () => {
    const g = makeGroup({
      stage: 'rebuttal',
      sessions: { racerA: 'sA', racerB: 'sB', preJudge: 'sPre' },
      roleAt: { racerA: 999 },
    });
    const h = makeTracker();
    h.tracker.resetAll([g]);
    expect(g.roleAt).toBeUndefined();

    vi.setSystemTime(10_000);
    const closeA = h.tracker.openRoleTurn(g, 'sA');
    vi.setSystemTime(10_200);
    const closeB = h.tracker.openRoleTurn(g, 'sB');
    expect(g.roleAt).toEqual({ racerA: 10_000, racerB: 10_200 });
    expect(h.events.filter((e) => e.type === 'race.timer')).toHaveLength(0);
    expect(h.events.filter((e) => e.type === 'race.roleTimer')).toHaveLength(2);

    // A 收尾落账：g.roleAt 移除 racerA，同时通过 race.stats 原子携带剩余 roleAt
    vi.setSystemTime(10_500);
    closeA();
    expect(g.roleAt).toEqual({ racerB: 10_200 });
    expect(g.stats?.rebuttal?.roleDurations?.racerA).toBe(500);
    const lastStats = h.events.filter((e) => e.type === 'race.stats').at(-1);
    expect(lastStats).toMatchObject({ type: 'race.stats', roleAt: { racerB: 10_200 } });

    // B 收尾落账：g.roleAt 清空为 undefined
    vi.setSystemTime(10_900);
    closeB();
    expect(g.roleAt).toBeUndefined();
    expect(g.stats?.rebuttal?.roleDurations).toEqual({ racerA: 500, racerB: 700 });

    // preJudge 内部角色同样纳入 roleAt 与 roleDurations
    g.stage = 'judging';
    h.tracker.beginStage(g);
    vi.setSystemTime(20_000);
    const closePre = h.tracker.openRoleTurn(g, 'sPre');
    expect(g.roleAt).toEqual({ preJudge: 20_000 });
    vi.setSystemTime(21_500);
    closePre();
    expect(g.roleAt).toBeUndefined();
    expect(g.stats?.judging?.roleDurations?.preJudge).toBe(1_500);
  });
