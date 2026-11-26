/**
 * racesForSession 单测：宿主 / 角色会话归属与 updatedAt 降序。
 *
 * 桌面（RaceGroup）与手机（RemoteRaceGroup）共用本函数，故这里只锁判据本身：
 * 归属 = 宿主会话 **或** 任一角色会话；输出按 updatedAt 降序；空列表安全。
 */

import { describe, expect, it } from 'vitest';

import { racesForSession, summarizeHostRacesForDelete } from './raceSelect';

interface TestRace {
  id: string;
  parentSessionId?: string;
  sessions: Partial<Record<'racerA' | 'racerB' | 'judge' | 'builder', string>>;
  updatedAt: number;
}

function race(overrides: Partial<TestRace> & Pick<TestRace, 'id'>): TestRace {
  return {
    sessions: {},
    updatedAt: 1,
    ...overrides,
  };
}

describe('racesForSession · 归属过滤', () => {
  it('宿主会话归属：parentSessionId 命中', () => {
    const host = race({ id: 'host', parentSessionId: 's-host', updatedAt: 5 });
    const other = race({ id: 'other', parentSessionId: 's-other', updatedAt: 9 });
    expect(racesForSession([host, other], 's-host').map((r) => r.id)).toEqual(['host']);
  });

  it('角色会话归属：sessions 任一角色命中（选手 / 裁判 / 执行者同权）', () => {
    const r = race({
      id: 'r',
      sessions: { racerA: 's-a', racerB: 's-b', judge: 's-judge', builder: 's-builder' },
    });
    for (const sid of ['s-a', 's-b', 's-judge', 's-builder']) {
      expect(racesForSession([r], sid).map((x) => x.id)).toEqual(['r']);
    }
  });

  it('宿主与角色同场时两边都归属，无关会话不命中', () => {
    const r = race({ id: 'r', parentSessionId: 's-host', sessions: { racerA: 's-a' } });
    expect(racesForSession([r], 's-host').map((x) => x.id)).toEqual(['r']);
    expect(racesForSession([r], 's-a').map((x) => x.id)).toEqual(['r']);
    expect(racesForSession([r], 's-else')).toEqual([]);
  });

  it('无宿主且无会话的赛马不归属任何会话', () => {
    const orphan = race({ id: 'orphan', updatedAt: 3 });
    expect(racesForSession([orphan], 's-host')).toEqual([]);
  });
});

describe('racesForSession · 排序与空列表', () => {
  it('按 updatedAt 降序，不改变原数组顺序', () => {
    const a = race({ id: 'a', parentSessionId: 's-host', updatedAt: 3 });
    const b = race({ id: 'b', parentSessionId: 's-host', updatedAt: 9 });
    const c = race({ id: 'c', parentSessionId: 's-host', updatedAt: 6 });
    const input = [a, b, c];
    expect(racesForSession(input, 's-host').map((r) => r.id)).toEqual(['b', 'c', 'a']);
    expect(input.map((r) => r.id)).toEqual(['a', 'b', 'c']);
  });

  it('空列表返回空数组', () => {
    expect(racesForSession([], 's-host')).toEqual([]);
  });
});

describe('summarizeHostRacesForDelete · 删除宿主会话前未收官赛马统计', () => {
  it('区分进行中与未交付待处理，忽略 config / 已交付 / 已人工放行 / 已中止及非宿主场次', () => {
    const active = { id: 'a1', parentSessionId: 'host-1', stage: 'building' as const };
    const undeliveredByFlag = {
      id: 'u1',
      parentSessionId: 'host-1',
      stage: 'done' as const,
      needsAttention: true,
      outcome: 'undelivered' as const,
      delivered: false,
    };
    const undeliveredByOutcome = {
      id: 'u2',
      parentSessionId: 'host-1',
      stage: 'done' as const,
      outcomeKind: 'undelivered' as const,
      delivered: false,
    };
    const configDraft = { id: 'c1', parentSessionId: 'host-1', stage: 'config' as const };
    const delivered = {
      id: 'd1',
      parentSessionId: 'host-1',
      stage: 'done' as const,
      outcome: 'delivered' as const,
      delivered: true,
    };
    const overridden = {
      id: 'o1',
      parentSessionId: 'host-1',
      stage: 'done' as const,
      outcome: 'undelivered' as const,
      auditOverridden: true,
      delivered: false,
    };
    const aborted = {
      id: 'ab1',
      parentSessionId: 'host-1',
      stage: 'done' as const,
      outcome: 'aborted' as const,
      delivered: false,
    };
    const otherHost = { id: 'other', parentSessionId: 'host-2', stage: 'planning' as const };

    const summary = summarizeHostRacesForDelete(
      [active, undeliveredByFlag, undeliveredByOutcome, configDraft, delivered, overridden, aborted, otherHost],
      'host-1',
    );
    expect(summary.activeRaces.map((r) => r.id)).toEqual(['a1']);
    expect(summary.interruptedRaces.map((r) => r.id)).toEqual(['u1', 'u2']);
    expect(summary.activeCount).toBe(1);
    expect(summary.interruptedCount).toBe(2);
    expect(summary.totalUnfinished).toBe(3);

    expect(summarizeHostRacesForDelete([], 'host-1')).toEqual({
      activeRaces: [],
      interruptedRaces: [],
      activeCount: 0,
      interruptedCount: 0,
      totalUnfinished: 0,
    });
  });

  it('P2-3：未终结且 interrupted: true 的赛马归入 interruptedRaces 而非 activeRaces', () => {
    const running = { id: 'run-1', parentSessionId: 'host-1', stage: 'planning' as const, interrupted: false };
    const halted = { id: 'halt-1', parentSessionId: 'host-1', stage: 'building' as const, interrupted: true };
    const undelivered = {
      id: 'undel-1',
      parentSessionId: 'host-1',
      stage: 'done' as const,
      outcome: 'undelivered' as const,
      delivered: false,
      interrupted: true,
    };

    const summary = summarizeHostRacesForDelete([running, halted, undelivered], 'host-1');
    expect(summary.activeRaces.map((r) => r.id)).toEqual(['run-1']);
    expect(summary.interruptedRaces.map((r) => r.id)).toEqual(['halt-1', 'undel-1']);
    expect(summary.activeCount).toBe(1);
    expect(summary.interruptedCount).toBe(2);
    expect(summary.totalUnfinished).toBe(3);
  });
});
