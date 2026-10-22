/**
 * racesForSession 单测：宿主 / 角色会话归属与 updatedAt 降序。
 *
 * 桌面（RaceGroup）与手机（RemoteRaceGroup）共用本函数，故这里只锁判据本身：
 * 归属 = 宿主会话 **或** 任一角色会话；输出按 updatedAt 降序；空列表安全。
 */

import { describe, expect, it } from 'vitest';

import { racesForSession } from './raceSelect';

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
