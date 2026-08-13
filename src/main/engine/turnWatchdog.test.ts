import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TurnWatchdog } from './turnWatchdog';

describe('TurnWatchdog 回合活性看门狗', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('持续活性不火灾：每次 feed 重排计时', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    for (let i = 0; i < 10; i++) {
      vi.advanceTimersByTime(29 * 60_000);
      wd.feed();
    }
    vi.advanceTimersByTime(29 * 60_000);
    expect(calls).toEqual([]);
    wd.disarm();
  });

  it('连续 N 分钟零事件火灾：先 onFire，宽限后 onKill', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    vi.advanceTimersByTime(30 * 60_000);
    expect(calls).toEqual(['fire']);
    vi.advanceTimersByTime(15_000);
    expect(calls).toEqual(['fire', 'kill']);
  });

  it('火灾后活性恢复（假僵死）：feed 取消待发强杀并重排，再静默可二次火灾', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    vi.advanceTimersByTime(30 * 60_000);
    expect(calls).toEqual(['fire']);
    vi.advanceTimersByTime(10_000);
    wd.feed();
    vi.advanceTimersByTime(15_000);
    expect(calls).toEqual(['fire']); // 强杀已取消
    // 重排后再静默 → 二次火灾，且宽限后强杀照旧
    vi.advanceTimersByTime(30 * 60_000 - 15_000);
    expect(calls).toEqual(['fire', 'fire']);
    vi.advanceTimersByTime(15_000);
    expect(calls).toEqual(['fire', 'fire', 'kill']);
  });

  it('disarm 撤防：火灾后 disarm 取消待发强杀', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    vi.advanceTimersByTime(30 * 60_000);
    wd.disarm();
    vi.advanceTimersByTime(60 * 60_000);
    expect(calls).toEqual(['fire']);
  });

  it('分钟数 0 = 关闭：arm 后永不火灾', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 0, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    wd.feed();
    vi.advanceTimersByTime(120 * 60_000);
    expect(calls).toEqual([]);
  });

  it('未 arm 时 feed 不武装（回合外事件不启动看门狗）', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.feed();
    vi.advanceTimersByTime(60 * 60_000);
    expect(calls).toEqual([]);
  });

  it('分钟数热更新：重排时读最新值', () => {
    let min = 60;
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => min, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    min = 1; // 调小到 1 分钟，feed 重排后生效
    wd.feed();
    vi.advanceTimersByTime(61_000);
    expect(calls).toEqual(['fire']);
  });

  it('pause 停表不火灾：等用户期间静默远超 N 分钟零事件也不超时', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    wd.pause();
    vi.advanceTimersByTime(180 * 60_000); // 3 倍超时档仍静默
    expect(calls).toEqual([]);
  });

  it('resume 后重新从零计时：再静默 N 分钟才火灾', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    wd.pause();
    vi.advanceTimersByTime(90 * 60_000);
    wd.resume();
    vi.advanceTimersByTime(29 * 60_000);
    expect(calls).toEqual([]); // 恢复后不足 N 分钟不火灾
    vi.advanceTimersByTime(1 * 60_000);
    expect(calls).toEqual(['fire']);
  });

  it('pause 期间 feed 空转：等用户时迟到事件不重启倒计时，再久也不火灾', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    wd.pause();
    wd.feed(); // 等待用户期间的迟到协议事件（usage 回声/状态更新）——不得重启倒计时
    vi.advanceTimersByTime(180 * 60_000); // 远超 N 分钟仍静默
    expect(calls).toEqual([]);
  });

  it('pause 后 resume 解除挂起：feed 恢复重排续跑', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    wd.pause();
    wd.feed();
    vi.advanceTimersByTime(90 * 60_000);
    expect(calls).toEqual([]);
    wd.resume(); // 用户应答
    wd.feed(); // 应答后的协议事件正常重排
    vi.advanceTimersByTime(29 * 60_000);
    expect(calls).toEqual([]);
    vi.advanceTimersByTime(1 * 60_000);
    expect(calls).toEqual(['fire']);
  });

  it('火灾后 pause 取消待发强杀：不误杀', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    vi.advanceTimersByTime(30 * 60_000);
    expect(calls).toEqual(['fire']);
    wd.pause(); // 强杀宽限计时被清
    vi.advanceTimersByTime(60 * 60_000);
    expect(calls).toEqual(['fire']); // 无 kill
  });
});
