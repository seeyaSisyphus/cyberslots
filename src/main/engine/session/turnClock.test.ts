/**
 * TurnClock 单测（Phase 1 从 SessionManager 抽出的本轮计时台账）。
 *
 * 钉住语义：
 *  ① 非活跃会话不盖章；活跃（running/awaiting/dispatching）才盖章；
 *  ② 已忙碌不重盖（steer / 排队续发 / 后台续跑不得把起点越推越晚）；
 *  ③ 同回合单调（时钟回拨也不得让已上屏时长倒退）、换回合换 id；
 *  ④ clear 双删；delete 语义（forgetSession）与 disposeAll 语义（clearAll）
 *     只删起点、保留已上屏台账 —— 用注入 now/newId 显式断言。
 */
import { describe, expect, it } from 'vitest';

import { TurnClock } from './turnClock';

interface Harness {
  clock: TurnClock;
  now: { t: number };
  active: Set<string>;
}

/** 注入确定性时钟与回合号：ids 依次取用，耗尽后固定返回最后一个。 */
function makeClock(activeIds: string[] = [], start = 1_000, ids: string[] = ['t1', 't2', 't3']): Harness {
  const now = { t: start };
  const active = new Set(activeIds);
  let seq = 0;
  const clock = new TurnClock({
    isActiveTurn: (id) => active.has(id),
    now: () => now.t,
    newId: () => ids[Math.min(seq++, ids.length - 1)]!,
  });
  return { clock, now, active };
}

describe('TurnClock', () => {
  it('非活跃会话不盖章：elapsed 返回 undefined（含未知会话）', () => {
    const { clock } = makeClock([]);
    clock.stamp('s1');
    expect(clock.elapsed('s1')).toBeUndefined();
    expect(clock.elapsed('nope')).toBeUndefined();
  });

  it('活跃三态（running/awaiting/dispatching）均盖章', () => {
    const states = new Map<string, 'running' | 'awaiting' | 'dispatching'>([
      ['s-running', 'running'],
      ['s-awaiting', 'awaiting'],
      ['s-dispatching', 'dispatching'],
    ]);
    const now = { t: 5_000 };
    let seq = 0;
    const clock = new TurnClock({
      isActiveTurn: (id) => {
        const state = states.get(id);
        return state === 'running' || state === 'awaiting' || state === 'dispatching';
      },
      now: () => now.t,
      newId: () => `id-${++seq}`,
    });
    for (const id of states.keys()) {
      clock.stamp(id);
      expect(clock.elapsed(id), id).toEqual({ id: `id-${seq}`, ms: 0 });
    }
    expect(seq).toBe(3);
  });

  it('已盖章不重盖：忙碌期间重复 stamp 不推后起点（即使活跃态已回落）', () => {
    const { clock, now, active } = makeClock(['s1'], 1_000);
    clock.stamp('s1');
    now.t = 5_000;
    clock.stamp('s1');
    expect(clock.elapsed('s1')).toEqual({ id: 't1', ms: 4_000 });
    // 起点存在时不再查询活跃态：漏了 clear 的路径也不会被重复盖章推后。
    active.delete('s1');
    clock.stamp('s1');
    expect(clock.elapsed('s1')).toEqual({ id: 't1', ms: 4_000 });
  });

  it('同回合单调：时钟回拨（乱序旧帧）时返回已上屏值且 id 不变', () => {
    const { clock, now } = makeClock(['s1'], 1_000);
    clock.stamp('s1');
    now.t = 5_000;
    const first = clock.elapsed('s1')!;
    expect(first).toEqual({ id: 't1', ms: 4_000 });
    now.t = 3_000;
    const second = clock.elapsed('s1')!;
    expect(second).toEqual(first);
    expect(second.ms).toBeGreaterThanOrEqual(first.ms);
  });

  it('换回合换 id：clear 后重新盖章取新 id 并从新起点起表', () => {
    const { clock, now } = makeClock(['s1'], 1_000);
    clock.stamp('s1');
    now.t = 5_000;
    expect(clock.elapsed('s1')!.id).toBe('t1');
    clock.clear('s1');
    expect(clock.elapsed('s1')).toBeUndefined();
    now.t = 6_000;
    clock.stamp('s1');
    const next = clock.elapsed('s1')!;
    expect(next.id).toBe('t2');
    expect(next.ms).toBe(0);
  });

  it('clear 双删：已上屏台账一并清除（同 id 重盖章也不回显旧值）', () => {
    const { clock, now } = makeClock(['s1'], 1_000, ['same']);
    clock.stamp('s1');
    now.t = 5_000;
    expect(clock.elapsed('s1')).toEqual({ id: 'same', ms: 4_000 });
    clock.clear('s1');
    now.t = 2_000;
    clock.stamp('s1');
    expect(clock.elapsed('s1')).toEqual({ id: 'same', ms: 0 });
  });

  it('forgetSession（delete 语义）只删起点：已上屏台账保留，同 id 重盖章回显旧值', () => {
    const { clock, now } = makeClock(['s1'], 1_000, ['same']);
    clock.stamp('s1');
    now.t = 5_000;
    expect(clock.elapsed('s1')).toEqual({ id: 'same', ms: 4_000 });
    clock.forgetSession('s1');
    expect(clock.elapsed('s1')).toBeUndefined();
    // 时钟回拨后重盖章：若 shownMs 被删会返回 0，返回 4000 即证明台账保留。
    now.t = 2_000;
    clock.stamp('s1');
    expect(clock.elapsed('s1')).toEqual({ id: 'same', ms: 4_000 });
  });

  it('clearAll（disposeAll 语义）同样保留已上屏台账', () => {
    const { clock, now } = makeClock(['s1'], 1_000, ['same']);
    clock.stamp('s1');
    now.t = 5_000;
    expect(clock.elapsed('s1')).toEqual({ id: 'same', ms: 4_000 });
    clock.clearAll();
    expect(clock.elapsed('s1')).toBeUndefined();
    now.t = 2_000;
    clock.stamp('s1');
    expect(clock.elapsed('s1')).toEqual({ id: 'same', ms: 4_000 });
  });

  it('时钟早于起点时钳到 0（不产生负数时长）', () => {
    const { clock, now } = makeClock(['s1'], 5_000);
    clock.stamp('s1');
    now.t = 4_000;
    expect(clock.elapsed('s1')).toEqual({ id: 't1', ms: 0 });
  });
});
