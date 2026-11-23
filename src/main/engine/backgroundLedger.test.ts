/**
 * backgroundLedger 单测 —— 后台账本口径的唯一真源回归锚点。
 *
 * 覆盖三类：
 *  ① **不变量**：每次计数变化必有一条快照；地板不为负；清账路径必广播
 *     （`quietReset` 除外，它是断连期的显式静默）；tombstone 拒绝迟到残帧；
 *  ② **动词语义**：`rollback` 只会发 `reset`（类型上不具备发 `terminated` 的能力）、
 *     `drain` 发 `timeout` 且**不清 key 集**、`settleOnContinuation` 归零补发 `reset`；
 *  ③ **A 级迁移等价判据**（原各适配器逐条断言，现同一套跑共享件）：
 *     下溢补偿、双到只减一次、TTL 到期清零、认领后定时器不动作。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { BackgroundLedger, type BackgroundStatusSnapshot } from './backgroundLedger';

function makeLedger(opts?: ConstructorParameters<typeof BackgroundLedger>[1]) {
  const events: BackgroundStatusSnapshot[] = [];
  const ledger = new BackgroundLedger({ emit: (s) => events.push(s) }, opts);
  const changes = () => events.map((e) => `${e.change}:${e.alive}:${e.pending}`);
  return { ledger, events, changes };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('backgroundLedger 不变量', () => {
  it('登记/结算/清账各发一条快照 —— 不存在「改了计数不发事件」的路径', () => {
    const { ledger, events } = makeLedger({ pendingChannel: true });
    ledger.register('a');
    ledger.settle({ key: 'a', onUnderflow: 'compensate' });
    ledger.rollback();
    expect(events.map((e) => e.change)).toEqual(['started', 'terminated', 'reset']);
  });

  it('★ expectContinuation:false：终态只减 alive、透传 expectContinuation:false 并继承 register 标题', () => {
    const { ledger, events } = makeLedger({ pendingChannel: true, pendingTtlMs: 30_000 });
    ledger.register('m', { title: 'Monitor 观察' });
    ledger.settle({ key: 'm', onUnderflow: 'ignore', expectContinuation: false });
    expect(ledger.alive).toBe(0);
    expect(ledger.pending).toBe(0);
    expect(events.at(-1)).toMatchObject({
      change: 'terminated',
      alive: 0,
      pending: 0,
      title: 'Monitor 观察',
      expectContinuation: false,
    });

    // 缺省档不变：普通后台任务终态仍进 pending（等引擎自起的接续回合认领），且不带 expectContinuation: false。
    ledger.register('a', { title: '后台编译' });
    ledger.settle({ key: 'a', onUnderflow: 'ignore' });
    expect(ledger.pending).toBe(1);
    expect(events.at(-1)).toMatchObject({ change: 'terminated', alive: 0, pending: 1, title: '后台编译' });
    expect('expectContinuation' in events.at(-1)!).toBe(false);
  });

  it('alive 地板不为负：重复终态 / 无登记终态都不产生负数', () => {
    const { ledger, events } = makeLedger({ pendingChannel: true });
    // 无登记终态：补偿档照减不下溢
    ledger.settle({ onUnderflow: 'compensate' });
    expect(ledger.alive).toBe(0);
    ledger.settle({ onUnderflow: 'compensate' });
    expect(ledger.alive).toBe(0);
    expect(events.every((e) => e.alive >= 0 && e.pending >= 0)).toBe(true);
  });

  it('登记去重：同 key 存活期间重复登记被拒（重复帧不重复计数）', () => {
    const { ledger, events } = makeLedger();
    expect(ledger.register('a')).toBe(true);
    expect(ledger.register('a')).toBe(false);
    expect(ledger.alive).toBe(1);
    expect(events).toHaveLength(1);
  });

  it('tombstone：已结算 key 拒绝再次登记（迟到残帧不得重新记上假账）', () => {
    const { ledger, changes } = makeLedger();
    ledger.register('a');
    ledger.settle({ key: 'a', onUnderflow: 'compensate' });
    // 结果早已随原调用前台返回，running 回执此刻才到 —— 登记了就是永远等不到终态的假账。
    expect(ledger.register('a')).toBe(false);
    expect(ledger.alive).toBe(0);
    expect(changes()).toEqual(['started:1:0', 'terminated:0:0']);
  });

  it('tombstone 有上限，超出淘汰最旧（防无界增长）', () => {
    const { ledger } = makeLedger({ retiredMax: 2 });
    for (const k of ['a', 'b', 'c']) {
      ledger.register(k);
      ledger.settle({ key: k, onUnderflow: 'compensate' });
    }
    expect(ledger.register('a')).toBe(true); // a 已被淘汰 → 可重申
    expect(ledger.register('c')).toBe(false); // c 仍留档
  });

  it('无 key 的登记不做去重（引擎侧事件唯一时由调用方负责）', () => {
    const { ledger } = makeLedger();
    expect(ledger.register()).toBe(true);
    expect(ledger.register()).toBe(true);
    expect(ledger.alive).toBe(2);
  });

  it('settle 按 key 幂等：key 未存活则整体空转，不广播', () => {
    const { ledger, events } = makeLedger();
    ledger.register('a');
    ledger.settle({ key: 'a', onUnderflow: 'compensate' });
    events.length = 0;
    ledger.settle({ key: 'a', onUnderflow: 'compensate' }); // 双到
    expect(events).toHaveLength(0);
    expect(ledger.alive).toBe(0);
  });

  it('快照只在有标题时建 title 键（不写显式 undefined）', () => {
    const { ledger, events } = makeLedger();
    ledger.register('a');
    expect('title' in events[0]!).toBe(false);
    ledger.register('b', { title: '跑测试' });
    expect(events.at(-1)!.title).toBe('跑测试');
  });

  it('revoke：派发失败出位并广播 reset（计数自愈，绝不播完成公告）', () => {
    // 04-256 §1.7 事故形态：回滚发 terminated 会播一次「后台任务已完成」假报喜。
    const { ledger, changes } = makeLedger({ pendingChannel: true });
    ledger.register('a');
    ledger.register('b');
    expect(ledger.revoke('a')).toBe(true);
    expect(changes()).toEqual(['started:1:0', 'started:2:0', 'reset:1:0']);
    expect(ledger.revoke('a')).toBe(false); // 已出位 → 空转
    expect(ledger.isAlive('b')).toBe(true); // 其余 key 不受影响
  });

  it('revoke 后该 key 进 tombstone：迟到 started 不得复活它', () => {
    const { ledger } = makeLedger();
    ledger.register('a');
    ledger.revoke('a');
    expect(ledger.register('a')).toBe(false);
  });
});

describe('backgroundLedger 动词语义', () => {
  it('rollback 只发 reset：类型上不具备发 terminated 的能力（回滚不得播完成公告）', () => {
    const { ledger, events } = makeLedger({ pendingChannel: true });
    ledger.register('a');
    ledger.settle({ key: 'a', onUnderflow: 'compensate' }); // pending 1
    events.length = 0;
    ledger.rollback();
    expect(events).toEqual([{ change: 'reset', alive: 0, pending: 0 }]);
  });

  it('rollback 清 tombstone：新事件代级里同 key 可重新登记', () => {
    const { ledger } = makeLedger();
    ledger.register('a');
    ledger.settle({ key: 'a', onUnderflow: 'compensate' });
    ledger.rollback();
    expect(ledger.register('a')).toBe(true);
  });

  it('drain：清零 + timeout；alive 已为 0 则完全静默', () => {
    const { ledger, events, changes } = makeLedger();
    ledger.register('a');
    events.length = 0;
    ledger.drain();
    expect(changes()).toEqual(['timeout:0:0']);
    events.length = 0;
    ledger.drain();
    expect(events).toHaveLength(0);
  });

  it('★ drain 刻意不清 key 集：同 key 的迟到 started 不得重新记上假账', () => {
    // 契约方向「只向少计容错」：清了 key，迟到 started 会记上一笔永远等不到终态
    // 的假账 → 完成语义永久抑制（正是这条路径踩出过死锁）。
    const { ledger } = makeLedger();
    ledger.register('a');
    ledger.drain();
    expect(ledger.register('a')).toBe(false);
    expect(ledger.alive).toBe(0);
  });

  it('quietReset 清账不广播（断连期）', () => {
    const { ledger, events } = makeLedger();
    ledger.register('a');
    events.length = 0;
    ledger.quietReset();
    expect(events).toHaveLength(0);
    expect(ledger.alive).toBe(0);
  });

  it('settleOnContinuation：认领 pending，归零补发 reset（徽章不滞留）', () => {
    const { ledger, changes } = makeLedger({ pendingChannel: true });
    ledger.register('a');
    ledger.settle({ key: 'a', onUnderflow: 'compensate' }); // pending 1
    ledger.settleOnContinuation();
    expect(changes()).toEqual(['started:1:0', 'terminated:0:1', 'reset:0:0']);
  });

  it('settleOnContinuation：无 pending 可领时把存活任务一并清掉（接续回合即完成信号）', () => {
    const { ledger, changes } = makeLedger({ pendingChannel: true });
    ledger.register('a');
    ledger.settleOnContinuation();
    expect(changes()).toEqual(['started:1:0', 'terminated:0:0']);
  });

  it('claimPending：中间档保持静默，pending 归零必须补发 reset（KAP 徽章不滞留）', () => {
    const { ledger, events } = makeLedger({ pendingChannel: true });
    ledger.register('a');
    ledger.settle({ key: 'a', onUnderflow: 'compensate' });
    ledger.register('b');
    ledger.settle({ key: 'b', onUnderflow: 'compensate' });
    events.length = 0;
    ledger.claimPending();
    expect(ledger.pending).toBe(1);
    expect(events).toHaveLength(0);
    ledger.claimPending();
    expect(ledger.pending).toBe(0);
    expect(events).toEqual([expect.objectContaining({ change: 'reset', alive: 0, pending: 0 })]);
  });

  it('无 pending 通道时 pending 恒 0（codex / opencode）', () => {
    const { ledger, events } = makeLedger();
    ledger.register('a');
    ledger.settle({ key: 'a', onUnderflow: 'compensate' });
    expect(events.every((e) => e.pending === 0)).toBe(true);
    expect(ledger.pending).toBe(0);
  });
});

describe('backgroundLedger A 级迁移等价判据', () => {
  it('下溢补偿（KAP:480）：已为 0 不减，pending 照加并广播 terminated', () => {
    const { ledger, changes } = makeLedger({ pendingChannel: true });
    ledger.settle({ onUnderflow: 'compensate' });
    expect(changes()).toEqual(['terminated:0:1']);
  });

  it('ignore 档（opencode:491）：alive 已 0 的孤儿终态整体空转，不误熄别人徽章', () => {
    const { ledger, events, changes } = makeLedger();
    ledger.register('a');
    ledger.settle({ onUnderflow: 'ignore' }); // 真终态：1 → 0
    expect(changes()).toEqual(['started:1:0', 'terminated:0:0']);
    events.length = 0;
    // 账本已零（如已被兜底清零）时注入才到达：不该再发事件，也不该变负。
    ledger.settle({ onUnderflow: 'ignore' });
    expect(events).toHaveLength(0);
    expect(ledger.alive).toBe(0);
  });

  it('双到只减一次（codex:605）：重复终态按 key 幂等', () => {
    const { ledger, changes } = makeLedger();
    ledger.register('s1');
    ledger.register('s2');
    ledger.settle({ key: 's1', onUnderflow: 'ignore' });
    ledger.settle({ key: 's1', onUnderflow: 'ignore' });
    ledger.settle({ key: 's2', onUnderflow: 'ignore' });
    expect(changes()).toEqual(['started:1:0', 'started:2:0', 'terminated:1:0', 'terminated:0:0']);
    expect(ledger.hasPending()).toBe(false);
  });

  it('减记后同 key 可重新登记 —— 但仅当该 key 已被 rollback 清出 tombstone', () => {
    const { ledger, changes } = makeLedger();
    ledger.register('s1');
    ledger.settle({ key: 's1', onUnderflow: 'ignore' });
    ledger.rollback();
    ledger.register('s1');
    expect(changes()).toEqual(['started:1:0', 'terminated:0:0', 'reset:0:0', 'started:1:0']);
  });

  it('pending TTL（KAP:538）：到期无人认领 → 清零 + timeout，且只发一次', () => {
    vi.useFakeTimers();
    const { ledger, changes } = makeLedger({ pendingChannel: true, pendingTtlMs: 30_000 });
    ledger.register('a');
    ledger.settle({ key: 'a', onUnderflow: 'compensate' }); // pending 1 → 武装
    vi.advanceTimersByTime(30_000);
    expect(changes().at(-1)).toBe('timeout:0:0');
    vi.advanceTimersByTime(60_000);
    expect(changes().filter((c) => c.startsWith('timeout'))).toHaveLength(1);
  });

  it('pending TTL：认领后定时器到点不动作（KAP:556）', () => {
    vi.useFakeTimers();
    const { ledger, changes } = makeLedger({ pendingChannel: true, pendingTtlMs: 30_000 });
    ledger.register('a');
    ledger.settle({ key: 'a', onUnderflow: 'compensate' });
    ledger.claimPending();
    vi.advanceTimersByTime(60_000);
    expect(changes()).toEqual(['started:1:0', 'terminated:0:1', 'reset:0:0']);
  });

  it('pending TTL：每次终态重挂窗口（不看首次起算）', () => {
    vi.useFakeTimers();
    const { ledger, changes } = makeLedger({ pendingChannel: true, pendingTtlMs: 30_000 });
    for (const k of ['a', 'b']) {
      ledger.register(k);
      ledger.settle({ key: k, onUnderflow: 'compensate' });
      vi.advanceTimersByTime(20_000);
    }
    // 距第二个终态只过了 20s → 未到期
    vi.advanceTimersByTime(9_000);
    expect(changes().some((c) => c.startsWith('timeout'))).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect(changes().at(-1)).toBe('timeout:0:0');
  });

  it('rollback 拆掉 pending 定时器：到点不动作', () => {
    vi.useFakeTimers();
    const { ledger, changes } = makeLedger({ pendingChannel: true, pendingTtlMs: 30_000 });
    ledger.register('a');
    ledger.settle({ key: 'a', onUnderflow: 'compensate' });
    ledger.rollback();
    vi.advanceTimersByTime(60_000);
    expect(changes()).toEqual(['started:1:0', 'terminated:0:1', 'reset:0:0']);
  });
});

describe('backgroundLedger 断连期', () => {
  it('suspendPendingTtl：停表但不动计数（断连不该把「仍在跑」误报成消停）', () => {
    vi.useFakeTimers();
    const { ledger, events } = makeLedger({ pendingChannel: true, pendingTtlMs: 30_000 });
    ledger.register('a');
    ledger.settle({ key: 'a', onUnderflow: 'compensate' });
    ledger.suspendPendingTtl();
    vi.advanceTimersByTime(120_000);
    expect(events.map((e) => e.change)).toEqual(['started', 'terminated']);
    expect(ledger.pending).toBe(1);
    // 重新武装：下一次终态照常起算
    ledger.settle({ onUnderflow: 'compensate' });
    vi.advanceTimersByTime(30_000);
    expect(events.at(-1)!.change).toBe('timeout');
  });
});
