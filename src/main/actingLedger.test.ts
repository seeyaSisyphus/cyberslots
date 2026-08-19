import { describe, expect, it, vi } from 'vitest';

import { ActingLedger } from './actingLedger';

describe('ActingLedger', () => {
  it('跨 key 聚合，首尾边沿回调各一次', () => {
    const onEdge = vi.fn();
    const ledger = new ActingLedger(onEdge);

    const g1 = ledger.begin('s1');
    const g2 = ledger.begin('s2');
    expect(ledger.active).toBe(true);
    expect(onEdge).toHaveBeenCalledTimes(1);

    ledger.end('s1', g1);
    expect(ledger.active).toBe(true);
    expect(onEdge).toHaveBeenCalledTimes(1);

    ledger.end('s2', g2);
    expect(ledger.active).toBe(false);
    expect(onEdge).toHaveBeenCalledTimes(2);
  });

  it('reset 只清该 key，并作废迟到 end（不误扣新回合）', () => {
    const onEdge = vi.fn();
    const ledger = new ActingLedger(onEdge);

    const zombie = ledger.begin('s1');
    const g2 = ledger.begin('s2');
    ledger.reset('s1');
    expect(ledger.active).toBe(true);

    // 僵尸执行迟到结束：generation 已作废，不得扣掉 s2 的计数。
    ledger.end('s1', zombie);
    expect(ledger.active).toBe(true);

    ledger.end('s2', g2);
    expect(ledger.active).toBe(false);

    // 新回合照常重新点亮/熄灭。
    const fresh = ledger.begin('s1');
    expect(ledger.active).toBe(true);
    ledger.end('s1', fresh);
    expect(ledger.active).toBe(false);
    expect(onEdge).toHaveBeenCalledTimes(4);
  });

  it('clear 后 active=false', () => {
    const ledger = new ActingLedger(vi.fn());
    ledger.begin('s1');
    ledger.clear();
    expect(ledger.active).toBe(false);
  });
});
