import { describe, expect, it, vi } from 'vitest';

import { ActingLedger, InFlightSummaryTracker } from './actingLedger';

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

  it('clear 后 active=false 且单调代次阻止旧僵尸 end 误扣新回合，重复 end 不扣负 total', () => {
    const onEdge = vi.fn();
    const onChange = vi.fn();
    const ledger = new ActingLedger(onEdge, onChange);

    const beforeStop = ledger.begin('s1');
    expect(onChange).toHaveBeenCalledWith({ key: 's1', active: true, globalEdge: true });
    ledger.clear();
    expect(ledger.active).toBe(false);

    // clear 后重开同会话：旧代次迟到 end 或重复 end 绝不扣到新回合计数。
    const afterRestart = ledger.begin('s1');
    expect(afterRestart).not.toBe(beforeStop);
    ledger.end('s1', beforeStop);
    expect(ledger.active).toBe(true);
    expect(ledger.activeByKey.get('s1')).toBe(1);

    ledger.end('s1', afterRestart);
    ledger.end('s1', afterRestart);
    expect(ledger.active).toBe(false);
    expect(ledger.activeByKey.size).toBe(0);
    expect(onEdge).toHaveBeenCalledTimes(3);
  });
});

describe('InFlightSummaryTracker', () => {
  it('同会话并发跟踪并在先结束时回退其余在途摘要；clearKey/clear 彻底清空', () => {
    const tracker = new InFlightSummaryTracker();
    const t1 = tracker.begin('s1', '截图');
    expect(tracker.summaries.get('s1')).toBe('截图');

    const t2 = tracker.begin('s1', '点击 (10, 20)');
    expect(tracker.summaries.get('s1')).toBe('点击 (10, 20)');

    // 后发的 t2 尚未结束而 t1 先结束：保留 t2 摘要
    tracker.end('s1', t1);
    expect(tracker.summaries.get('s1')).toBe('点击 (10, 20)');

    // 全部结束后清空
    tracker.end('s1', t2);
    expect(tracker.summaries.has('s1')).toBe(false);

    // clearKey 与 clear
    tracker.begin('s1', 'A');
    tracker.begin('s2', 'B');
    tracker.clearKey('s1');
    expect(tracker.summaries.has('s1')).toBe(false);
    expect(tracker.summaries.get('s2')).toBe('B');
    tracker.clear();
    expect(tracker.summaries.size).toBe(0);
  });
});
